// Real-Chromium (Patchright) tests for Plan 2: isolated-world WeakMap touched
// tracking replacing the live-DOM `data-ts-touched` attribute.
//
// Proves:
// 1. Zero `data-ts-touched` (and zero unexpected attribute) DOM mutations in
//    both main frame and iframe, plus isolated-world invisibility from page JS.
// 2. Pinned handle + post-handler commit verification in both selectOptionInner
//    and selectInFrame (replacement during selection defaulting to "", handler
//    revert in iframe, replacement after selection).
// 3. Per-BrowserController run-scoped lifetime (second controller reusing the
//    same open page sees interactedThisRun: false), navigation reset, and
//    preservation of prior interactedThisRun: true on a later failed re-select.
// 4. Public end-to-end select -> observe -> next planner decision flow for an
//    empty-value <select> ("No workspace", value="") in main frame and iframe.

import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium as patchrightChromium, type Browser, type Frame, type Page } from "patchright";
import { chromium as playwrightChromium, type Page as PlaywrightPage } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BrowserController } from "../browser.js";
import { finishProvisionSession, startHarnessProvisionSession } from "../provision-session.js";
import { sessionForCall } from "../session/lifecycle.js";
import {
  operateClickTool,
  operateSelectTool,
  provisionObserveTool,
} from "../../tools/provision-drive.js";

// Main-world probe: observes attribute mutations inside `#probe-scope` and
// publishes results into sibling `<output>` nodes so Patchright's isolated
// world can read them via the DOM without crossing worlds.
function probeDoc(scopeBody: string): string {
  return (
    `<!doctype html><html><meta charset="utf-8"><body style="margin:0;padding:20px">` +
    `<div id="probe-scope">${scopeBody}</div>` +
    `<output id="probe-mutations" hidden>[]</output>` +
    `<output id="probe-symbol" hidden>unknown</output>` +
    `<output id="probe-submitted" hidden>0</output>` +
    `<script>` +
    `  const mutations = [];` +
    `  const scope = document.getElementById("probe-scope");` +
    `  const mutOut = document.getElementById("probe-mutations");` +
    `  const symOut = document.getElementById("probe-symbol");` +
    `  const sync = () => {` +
    `    mutOut.textContent = JSON.stringify(mutations);` +
    `    const hasSym = Object.getOwnPropertySymbols(globalThis).some(` +
    `      (s) => s === Symbol.for("ts.touchedControls")` +
    `    );` +
    `    symOut.textContent = String(hasSym);` +
    `  };` +
    `  new MutationObserver((records) => {` +
    `    for (const r of records) {` +
    `      if (r.type === "attributes" && r.attributeName) mutations.push(r.attributeName);` +
    `    }` +
    `    sync();` +
    `  }).observe(scope, { attributes: true, subtree: true });` +
    `  document.addEventListener("probe-sync", sync);` +
    `  sync();` +
    `</script></body></html>`
  );
}

async function readProbe(target: Page | Frame): Promise<{
  mutations: string[];
  mainWorldHasSymbol: boolean;
  submitted: number;
}> {
  return await target.evaluate(() => {
    document.dispatchEvent(new Event("probe-sync"));
    const mutText = document.getElementById("probe-mutations")?.textContent ?? "[]";
    const symText = document.getElementById("probe-symbol")?.textContent ?? "unknown";
    const subText = document.getElementById("probe-submitted")?.textContent ?? "0";
    return {
      mutations: JSON.parse(mutText) as string[],
      mainWorldHasSymbol: symText === "true",
      submitted: Number.parseInt(subText, 10),
    };
  });
}

let server: Server;
let port: number;
let browser: Browser;

beforeAll(async () => {
  server = createServer((req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    const url = req.url ?? "/";

    if (url === "/main-and-iframe") {
      res.end(
        probeDoc(
          `<main>` +
            `<label for="workspace">Workspace</label>` +
            `<select id="workspace" data-testid="main-workspace">` +
            `<option value="">No workspace</option>` +
            `<option value="team-a">Team A</option>` +
            `<option value="team-b">Team B</option>` +
            `</select>` +
            `<button id="submit-main" type="button" onclick="const o=document.getElementById('probe-submitted');o.textContent=String(Number(o.textContent)+1)">Continue</button>` +
            `<iframe src="http://127.0.0.1:${port}/iframe-workspace" title="workspace-frame" width="320" height="160"></iframe>` +
            `</main>`,
        ),
      );
      return;
    }

    if (url === "/iframe-workspace") {
      res.end(
        probeDoc(
          `<label for="frame-workspace">Frame Workspace</label>` +
            `<select id="frame-workspace" data-testid="frame-workspace">` +
            `<option value="">No workspace</option>` +
            `<option value="team-a">Team A</option>` +
            `<option value="team-b">Team B</option>` +
            `</select>` +
            `<button id="submit-frame" type="button" onclick="const o=document.getElementById('probe-submitted');o.textContent=String(Number(o.textContent)+1)">Save frame</button>`,
        ),
      );
      return;
    }

    if (url === "/main-replace-during-select") {
      res.end(
        probeDoc(
          `<label for="workspace">Workspace</label>` +
            `<select id="workspace" data-testid="main-workspace">` +
            `<option value="">No workspace</option>` +
            `<option value="team-a">Team A</option>` +
            `</select>` +
            `<script>` +
            `  const el = document.getElementById("workspace");` +
            `  el.addEventListener("change", () => {` +
            `    const replacement = el.cloneNode(true);` +
            `    replacement.value = "";` +
            `    el.replaceWith(replacement);` +
            `  });` +
            `</script>`,
        ),
      );
      return;
    }

    if (url === "/iframe-revert-parent") {
      res.end(
        probeDoc(
          `<iframe src="http://127.0.0.1:${port}/iframe-revert" title="revert-frame" width="320" height="160"></iframe>`,
        ),
      );
      return;
    }

    if (url === "/iframe-revert") {
      res.end(
        probeDoc(
          `<label for="shipping">Shipping</label>` +
            `<select id="shipping" data-testid="shipping-select">` +
            `<option value="">Choose...</option>` +
            `<option value="std">Standard</option>` +
            `<option value="exp">Express</option>` +
            `</select>` +
            `<script>` +
            `  const el = document.getElementById("shipping");` +
            `  el.addEventListener("change", () => { el.value = ""; });` +
            `</script>`,
        ),
      );
      return;
    }

    if (url === "/iframe-replace-parent") {
      res.end(
        probeDoc(
          `<iframe src="http://127.0.0.1:${port}/iframe-replace" title="replace-frame" width="320" height="160"></iframe>`,
        ),
      );
      return;
    }

    if (url === "/iframe-replace") {
      res.end(
        probeDoc(
          `<label for="frame-ws">Workspace</label>` +
            `<select id="frame-ws" data-testid="frame-replace-select">` +
            `<option value="">No workspace</option>` +
            `<option value="team-a">Team A</option>` +
            `</select>` +
            `<script>` +
            `  const el = document.getElementById("frame-ws");` +
            `  el.addEventListener("change", () => {` +
            `    const replacement = el.cloneNode(true);` +
            `    replacement.value = "";` +
            `    el.replaceWith(replacement);` +
            `  });` +
            `</script>`,
        ),
      );
      return;
    }

    if (url === "/page-a" || url === "/page-b") {
      res.end(
        probeDoc(
          `<label for="workspace">Workspace</label>` +
            `<select id="workspace" data-testid="nav-workspace">` +
            `<option value="">No workspace</option>` +
            `<option value="team-a">Team A</option>` +
            `</select>`,
        ),
      );
      return;
    }

    res.statusCode = 404;
    res.end("not found");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  port = (server.address() as AddressInfo).port;

  const playwrightExecutable = playwrightChromium.executablePath();
  browser = await patchrightChromium.launch({
    headless: true,
    args: ["--no-sandbox"],
    ...(existsSync(playwrightExecutable)
      ? { executablePath: playwrightExecutable }
      : { channel: "chrome" }),
  });
});

afterAll(async () => {
  await browser?.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function attachController(page: Page): BrowserController {
  const ctrl = new BrowserController({ humanize: false });
  (ctrl as unknown as { page: PlaywrightPage }).page = page as unknown as PlaywrightPage;
  return ctrl;
}

async function openPage(path: string): Promise<{ ctrl: BrowserController; page: Page }> {
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${port}${path}`, { waitUntil: "networkidle" });
  return { ctrl: attachController(page), page };
}

describe("select touched-state tracking without live DOM attributes (Patchright)", () => {
  it("records zero data-ts-touched DOM mutations across main frame and iframe while preserving isolated-world continuity", async () => {
    const { ctrl, page } = await openPage("/main-and-iframe");
    try {
      const before = await ctrl.extractInteractiveElements();
      const mainBefore = before.find((e) => e.testId === "main-workspace");
      const frameBefore = before.find((e) => e.testId === "frame-workspace");
      expect(mainBefore?.interactedThisRun).toBe(false);
      expect(frameBefore?.interactedThisRun).toBe(false);

      // Commit empty-value option ("No workspace", value="") in main frame and iframe.
      await ctrl.select({ kind: "selector", selector: "#workspace" }, "No workspace");
      await ctrl.selectInFrame(
        {
          frameUrl: frameBefore!.frameUrl!,
          frameOrigin: frameBefore!.frameOrigin!,
          framePath: frameBefore!.framePath!,
        },
        frameBefore!.selector,
        "No workspace",
      );

      // Zero DOM attribute mutations, null data-ts-touched, and main-world symbol invisibility.
      expect(await page.locator("#workspace").getAttribute("data-ts-touched")).toBeNull();
      const mainProbe = await readProbe(page);
      expect(mainProbe.mutations).toEqual([]);
      expect(mainProbe.mainWorldHasSymbol).toBe(false);

      const childFrame = page.frames().find((f) => f.url().endsWith("/iframe-workspace"));
      expect(childFrame).toBeDefined();
      expect(
        await childFrame!.evaluate(() =>
          document.querySelector("#frame-workspace")?.getAttribute("data-ts-touched"),
        ),
      ).toBeNull();
      const frameProbe = await readProbe(childFrame!);
      expect(frameProbe.mutations).toEqual([]);
      expect(frameProbe.mainWorldHasSymbol).toBe(false);

      // Patchright isolated-world continuity: extractInteractiveElements sees
      // interactedThisRun: true on both main-frame and iframe controls.
      const after = await ctrl.extractInteractiveElements();
      expect(after.find((e) => e.testId === "main-workspace")?.interactedThisRun).toBe(true);
      expect(after.find((e) => e.testId === "frame-workspace")?.interactedThisRun).toBe(true);
    } finally {
      await page.close();
    }
  }, 30_000);

  it("rejects and does not credit a main-frame select replaced during selection by an identical empty-value node", async () => {
    const { ctrl, page } = await openPage("/main-replace-during-select");
    try {
      await expect(
        ctrl.select({ kind: "selector", selector: "#workspace" }, "No workspace"),
      ).rejects.toThrow(/did not stick/i);

      expect(await page.locator("#workspace").getAttribute("data-ts-touched")).toBeNull();
      const els = await ctrl.extractInteractiveElements();
      expect(els.find((e) => e.testId === "main-workspace")?.interactedThisRun).toBe(false);
    } finally {
      await page.close();
    }
  }, 30_000);

  it("rejects and does not credit an iframe select when a change handler reverts its value", async () => {
    const { ctrl, page } = await openPage("/iframe-revert-parent");
    try {
      const els = await ctrl.extractInteractiveElements();
      const sel = els.find((e) => e.testId === "shipping-select");
      expect(sel).toBeDefined();

      await expect(
        ctrl.selectInFrame(
          {
            frameUrl: sel!.frameUrl!,
            frameOrigin: sel!.frameOrigin!,
            framePath: sel!.framePath!,
          },
          sel!.selector,
          "Express",
        ),
      ).rejects.toThrow(/did not stick/i);

      const childFrame = page.frames().find((f) => f.url().endsWith("/iframe-revert"));
      expect(
        await childFrame!.evaluate(() =>
          document.querySelector("#shipping")?.getAttribute("data-ts-touched"),
        ),
      ).toBeNull();
      const after = await ctrl.extractInteractiveElements();
      expect(after.find((e) => e.testId === "shipping-select")?.interactedThisRun).toBe(false);
    } finally {
      await page.close();
    }
  }, 30_000);

  it("rejects and does not credit an iframe select replaced during selection by an identical empty-value node", async () => {
    const { ctrl, page } = await openPage("/iframe-replace-parent");
    try {
      const els = await ctrl.extractInteractiveElements();
      const sel = els.find((e) => e.testId === "frame-replace-select");
      expect(sel).toBeDefined();

      await expect(
        ctrl.selectInFrame(
          {
            frameUrl: sel!.frameUrl!,
            frameOrigin: sel!.frameOrigin!,
            framePath: sel!.framePath!,
          },
          sel!.selector,
          "No workspace",
        ),
      ).rejects.toThrow(/did not stick/i);

      const after = await ctrl.extractInteractiveElements();
      expect(after.find((e) => e.testId === "frame-replace-select")?.interactedThisRun).toBe(false);
    } finally {
      await page.close();
    }
  }, 30_000);

  it("resets interactedThisRun to false when a select is replaced after selection (main frame and iframe)", async () => {
    const { ctrl, page } = await openPage("/main-and-iframe");
    try {
      const initial = await ctrl.extractInteractiveElements();
      const frameSel = initial.find((e) => e.testId === "frame-workspace")!;

      await ctrl.select({ kind: "selector", selector: "#workspace" }, "Team A");
      await ctrl.selectInFrame(
        {
          frameUrl: frameSel.frameUrl!,
          frameOrigin: frameSel.frameOrigin!,
          framePath: frameSel.framePath!,
        },
        frameSel.selector,
        "Team A",
      );

      const committed = await ctrl.extractInteractiveElements();
      expect(committed.find((e) => e.testId === "main-workspace")?.interactedThisRun).toBe(true);
      expect(committed.find((e) => e.testId === "frame-workspace")?.interactedThisRun).toBe(true);

      // Replace both nodes with visually identical clones after selection.
      await page.evaluate(() => {
        const el = document.querySelector("#workspace")!;
        el.replaceWith(el.cloneNode(true));
      });
      const childFrame = page.frames().find((f) => f.url().endsWith("/iframe-workspace"))!;
      await childFrame.evaluate(() => {
        const el = document.querySelector("#frame-workspace")!;
        el.replaceWith(el.cloneNode(true));
      });

      const replaced = await ctrl.extractInteractiveElements();
      expect(replaced.find((e) => e.testId === "main-workspace")?.interactedThisRun).toBe(false);
      expect(replaced.find((e) => e.testId === "frame-workspace")?.interactedThisRun).toBe(false);
    } finally {
      await page.close();
    }
  }, 30_000);

  it("preserves prior interactedThisRun: true when a later re-select on the same control fails", async () => {
    const { ctrl, page } = await openPage("/main-and-iframe");
    try {
      const initial = await ctrl.extractInteractiveElements();
      const frameSel = initial.find((e) => e.testId === "frame-workspace")!;

      // First selection succeeds on both main frame and iframe.
      await ctrl.select({ kind: "selector", selector: "#workspace" }, "Team A");
      await ctrl.selectInFrame(
        {
          frameUrl: frameSel.frameUrl!,
          frameOrigin: frameSel.frameOrigin!,
          framePath: frameSel.framePath!,
        },
        frameSel.selector,
        "Team A",
      );

      // Attach a change listener that reverts subsequent changes, then try failing re-selects.
      await page.evaluate(() => {
        const el = document.querySelector<HTMLSelectElement>("#workspace")!;
        el.addEventListener("change", () => {
          el.value = "team-a";
        });
      });
      const childFrame = page.frames().find((f) => f.url().endsWith("/iframe-workspace"))!;
      await childFrame.evaluate(() => {
        const el = document.querySelector<HTMLSelectElement>("#frame-workspace")!;
        el.addEventListener("change", () => {
          el.value = "team-a";
        });
      });

      // Both unmatched-option failure and revert failure preserve prior interactedThisRun: true.
      await expect(
        ctrl.select({ kind: "selector", selector: "#workspace" }, "No Such Option"),
      ).rejects.toThrow(/no option matched/i);
      await expect(
        ctrl.select({ kind: "selector", selector: "#workspace" }, "Team B"),
      ).rejects.toThrow(/did not stick/i);
      await expect(
        ctrl.selectInFrame(
          {
            frameUrl: frameSel.frameUrl!,
            frameOrigin: frameSel.frameOrigin!,
            framePath: frameSel.framePath!,
          },
          frameSel.selector,
          "Team B",
        ),
      ).rejects.toThrow(/did not stick/i);

      const after = await ctrl.extractInteractiveElements();
      expect(after.find((e) => e.testId === "main-workspace")?.interactedThisRun).toBe(true);
      expect(after.find((e) => e.testId === "frame-workspace")?.interactedThisRun).toBe(true);
    } finally {
      await page.close();
    }
  }, 30_000);

  it("resets interactedThisRun across navigation and scopes touched state to each BrowserController run", async () => {
    const { ctrl: ctrl1, page } = await openPage("/main-and-iframe");
    try {
      const initial = await ctrl1.extractInteractiveElements();
      const frameSel = initial.find((e) => e.testId === "frame-workspace")!;

      await ctrl1.select({ kind: "selector", selector: "#workspace" }, "No workspace");
      await ctrl1.selectInFrame(
        {
          frameUrl: frameSel.frameUrl!,
          frameOrigin: frameSel.frameOrigin!,
          framePath: frameSel.framePath!,
        },
        frameSel.selector,
        "No workspace",
      );

      // Run 1 sees both controls as touched.
      const run1Els = await ctrl1.extractInteractiveElements();
      expect(run1Els.find((e) => e.testId === "main-workspace")?.interactedThisRun).toBe(true);
      expect(run1Els.find((e) => e.testId === "frame-workspace")?.interactedThisRun).toBe(true);

      // Run 2 reusing the exact same open page sees interactedThisRun: false for both.
      const ctrl2 = attachController(page);
      const run2Els = await ctrl2.extractInteractiveElements();
      expect(run2Els.find((e) => e.testId === "main-workspace")?.interactedThisRun).toBe(false);
      expect(run2Els.find((e) => e.testId === "frame-workspace")?.interactedThisRun).toBe(false);

      // Run 1 still sees its own touched state intact while Run 2 stays false.
      const run1Again = await ctrl1.extractInteractiveElements();
      expect(run1Again.find((e) => e.testId === "main-workspace")?.interactedThisRun).toBe(true);
      expect(run1Again.find((e) => e.testId === "frame-workspace")?.interactedThisRun).toBe(true);

      // Navigating to another document resets touched state even for Run 1.
      await page.goto(`http://127.0.0.1:${port}/page-b`, { waitUntil: "networkidle" });
      const afterNav = await ctrl1.extractInteractiveElements();
      expect(afterNav.find((e) => e.testId === "nav-workspace")?.interactedThisRun).toBe(false);
    } finally {
      await page.close();
    }
  }, 30_000);

  it("public select -> observe -> next planner decision flow suppresses empty-value dropdown loops in main frame and iframe", async () => {
    const page = await browser.newPage();
    let sessionId: string | undefined;
    try {
      const url = `http://127.0.0.1:${port}/main-and-iframe`;
      const controller = BrowserController.fromHarnessPage(page as unknown as PlaywrightPage);
      const started = await startHarnessProvisionSession({
        browser: controller,
        serviceUrl: url,
        format: "compact",
      });
      sessionId = started.session_id;

      const rowsOf = (obs: unknown): string[][] =>
        (obs as { safe_table?: string[][] }).safe_table ?? [];
      const refFor = (rows: string[][], label: string): string => {
        const row = rows.find((r) => r[2]?.split("|")[0] === label);
        expect(row, `expected row for ${label}`).toBeDefined();
        return row![0]!;
      };

      const initialObs = await provisionObserveTool.handler(
        { session_id: sessionId, format: "compact" },
        null,
      );
      const initialRows = rowsOf(initialObs);
      const mainSelectRef = refFor(initialRows, "@workspace");
      const mainSubmitRef = refFor(initialRows, "@continue");
      const frameSelectRef = refFor(initialRows, "@frame-workspace");
      const frameSubmitRef = refFor(initialRows, "@save-frame");

      // Before selecting: both empty-value selects are untouched in retained session state.
      const session = sessionForCall(sessionId)!;
      const mainSelectBefore = session.lastElements.find(
        (e) => e.tag === "select" && e.framePath === null,
      );
      const frameSelectBefore = session.lastElements.find(
        (e) => e.tag === "select" && e.framePath === "0",
      );
      expect(mainSelectBefore?.interactedThisRun).toBe(false);
      expect(frameSelectBefore?.interactedThisRun).toBe(false);

      // Planner step 1: select the intentional empty-value option in main frame & iframe.
      await operateSelectTool.handler(
        { session_id: sessionId, ref: mainSelectRef, values: ["No workspace"] },
        null,
      );
      await operateSelectTool.handler(
        { session_id: sessionId, ref: frameSelectRef, values: ["No workspace"] },
        null,
      );

      // Planner step 2: re-observe through the public observe tool.
      await provisionObserveTool.handler({ session_id: sessionId, format: "compact" }, null);

      const mainAfter = session.lastElements.find(
        (e) => e.tag === "select" && e.framePath === null,
      );
      const frameAfter = session.lastElements.find(
        (e) => e.tag === "select" && e.framePath === "0",
      );
      expect(mainAfter?.interactedThisRun).toBe(true);
      expect(frameAfter?.interactedThisRun).toBe(true);

      // Zero DOM attribute injections on either document.
      expect(await page.locator("#workspace").getAttribute("data-ts-touched")).toBeNull();
      const mainProbe = await readProbe(page);
      expect(mainProbe.mutations).toEqual([]);
      expect(mainProbe.mainWorldHasSymbol).toBe(false);

      const childFrame = page.frames().find((f) => f.url().endsWith("/iframe-workspace"))!;
      expect(
        await childFrame.evaluate(() =>
          document.querySelector("#frame-workspace")?.getAttribute("data-ts-touched"),
        ),
      ).toBeNull();
      const frameProbe = await readProbe(childFrame);
      expect(frameProbe.mutations).toEqual([]);
      expect(frameProbe.mainWorldHasSymbol).toBe(false);

      // Planner step 3: next decision checks interactedThisRun on the empty-value
      // selects, sees both are already satisfied (no re-select loop), and advances
      // to submitting both forms.
      expect(mainAfter?.interactedThisRun !== true).toBe(false);
      expect(frameAfter?.interactedThisRun !== true).toBe(false);

      await operateClickTool.handler({ session_id: sessionId, ref: mainSubmitRef }, null);
      await operateClickTool.handler({ session_id: sessionId, ref: frameSubmitRef }, null);

      expect((await readProbe(page)).submitted).toBe(1);
      expect((await readProbe(childFrame)).submitted).toBe(1);
    } finally {
      if (sessionId !== undefined) await finishProvisionSession(sessionId);
      await page.close();
    }
  }, 60_000);
});
