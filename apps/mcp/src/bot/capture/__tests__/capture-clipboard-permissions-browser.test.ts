import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { chromium, type BrowserContext, type Page } from "playwright";
import { BrowserController } from "../../browser.js";
import * as lifecycle from "../../session/lifecycle.js";
import type { Session } from "../../session/model.js";
import {
  captureCredentialSource,
  copySourceClick,
  ensureCaptureClipboardPermission,
  extractCredentials,
  probeCaptureSource,
} from "../capture.js";

interface TestOriginServer {
  server: Server;
  origin: string;
  setHandler: (handler: (req: IncomingMessage, res: ServerResponse) => void) => void;
  close: () => Promise<void>;
}

async function startOriginServer(host: "127.0.0.1" | "localhost"): Promise<TestOriginServer> {
  let handler: (req: IncomingMessage, res: ServerResponse) => void = (_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><h1>Default</h1>");
  };
  const server = createServer((req, res) => handler(req, res));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => resolve());
  });
  const addr = server.address();
  if (addr === null || typeof addr === "string") {
    throw new Error("failed to bind test origin server");
  }
  const origin = `http://${host}:${addr.port}`;
  return {
    server,
    origin,
    setHandler: (next) => {
      handler = next;
    },
    close: async () =>
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

let profile: string;
let context: BrowserContext;
let originA: TestOriginServer;
let originB: TestOriginServer;
let basePage: Page;
let baseController: BrowserController;
let activePage: Page;
let activeController: BrowserController;

async function queryPermissionState(
  page: Page,
  name: "clipboard-read" | "clipboard-write" | "geolocation",
): Promise<string> {
  return await page.evaluate(
    async (permName) =>
      (await navigator.permissions.query({ name: permName as PermissionName })).state,
    name,
  );
}

beforeAll(async () => {
  originA = await startOriginServer("127.0.0.1");
  originB = await startOriginServer("localhost");
  profile = await mkdtemp(join(process.cwd(), ".capture-clipboard-perms-"));
  context = await chromium.launchPersistentContext(profile, {
    channel: "chrome",
    headless: true,
    args: ["--no-sandbox"],
  });
  basePage = context.pages()[0] ?? (await context.newPage());
  baseController = BrowserController.fromHarnessPage(basePage);
  activePage = basePage;
  activeController = baseController;
  vi.spyOn(lifecycle, "sessionForCall").mockImplementation(
    () => ({ browser: activeController }) as Session,
  );
});

beforeEach(async () => {
  vi.restoreAllMocks();
  vi.spyOn(lifecycle, "sessionForCall").mockImplementation(
    () => ({ browser: activeController }) as Session,
  );
  await context.clearPermissions();
  for (const extra of context.pages().filter((candidate) => candidate !== basePage)) {
    await extra.close().catch(() => undefined);
  }
  activePage = basePage;
  activeController = baseController;
  await activePage.bringToFront();
});

afterAll(async () => {
  vi.restoreAllMocks();
  await context?.close();
  await originA?.close();
  await originB?.close();
  if (profile !== undefined) await rm(profile, { recursive: true, force: true });
});

describe("Plan 3A — two-origin shared-context clipboard grant isolation", () => {
  it("keeps Origin A at prompt at cold load while Origin B gets per-origin grant during capture", async () => {
    const key = "plan3a_two_origin_Ab9Cd8Ef7Gh6Jk5Lm4Np3Qr2St1Uv0Wx9";
    originA.setHandler((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><h1>Cold Login Page</h1><input type='email'>");
    });
    originB.setHandler((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <div role="dialog" aria-label="API key created">
          <h2>API key created</h2>
          <div>Key: ********-****-****</div>
          <button type="button" id="copy-b" aria-label="Copy API key">Copy</button>
        </div>
        <script>
          document.getElementById('copy-b').addEventListener('click', () =>
            navigator.clipboard.writeText(${JSON.stringify(key)}));
        </script>`);
    });

    const pageA = activePage;
    await pageA.goto(`${originA.origin}/login`);
    expect(await queryPermissionState(pageA, "clipboard-read")).toBe("prompt");

    const pageB = await context.newPage();
    activePage = pageB;
    activeController = BrowserController.fromHarnessPage(pageB);
    await pageB.goto(`${originB.origin}/keys`);
    expect(await queryPermissionState(pageB, "clipboard-read")).toBe("prompt");

    const extracted = await extractCredentials("fixture-session");
    expect(extracted.credentials).toEqual({ api_key: key });

    expect(await queryPermissionState(pageB, "clipboard-read")).toBe("granted");
    expect(await queryPermissionState(pageB, "clipboard-write")).toBe("granted");
    // Unrelated Origin A in the same BrowserContext remains ungranted ("prompt").
    expect(await queryPermissionState(pageA, "clipboard-read")).toBe("prompt");
  });

  it("lazily grants per-origin permission in BrowserController.readClipboard without leaking to Origin A", async () => {
    originA.setHandler((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><h1>Origin A</h1>");
    });
    originB.setHandler((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><h1>Origin B</h1>");
    });

    const pageA = activePage;
    await pageA.goto(`${originA.origin}/`);
    const pageB = await context.newPage();
    await pageB.goto(`${originB.origin}/`);
    expect(await queryPermissionState(pageA, "clipboard-read")).toBe("prompt");
    expect(await queryPermissionState(pageB, "clipboard-read")).toBe("prompt");

    const controller = BrowserController.fromHarnessPage(pageB);
    await controller.readClipboard(pageB);

    expect(await queryPermissionState(pageB, "clipboard-read")).toBe("granted");
    expect(await queryPermissionState(pageB, "clipboard-write")).toBe("granted");
    expect(await queryPermissionState(pageA, "clipboard-read")).toBe("prompt");
  });
});

describe("Plan 3A — success fixture (delayed async writeText)", () => {
  it("vaults the exact newSyntheticValue after an authorized, focused delayed async Copy click", async () => {
    const newSyntheticValue = "plan3a_delayed_async_Zy9Xw8Vu7Ts6Rq5Po4Nm3Lk2Ji1Hg0";
    const vaulted: string[] = [];

    originB.setHandler((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <div role="dialog" aria-label="API key created">
          <h2>API key created</h2>
          <div>Key: ********-****-****</div>
          <button type="button" id="delayed-copy" aria-label="Copy API key">Copy</button>
        </div>
        <script>
          document.getElementById('delayed-copy').addEventListener('click', () => {
            setTimeout(() => {
              void navigator.clipboard.writeText(${JSON.stringify(newSyntheticValue)});
            }, 220);
          });
        </script>`);
    });

    await activePage.goto(`${originB.origin}/keys`);
    expect(await queryPermissionState(activePage, "clipboard-read")).toBe("prompt");

    // Path 1: extractCredentials -> copyFromSource with delayed async writeText()
    const extracted = await extractCredentials("fixture-session");
    expect(extracted.credentials).toEqual({ api_key: newSyntheticValue });
    if (extracted.credentials.api_key !== undefined) vaulted.push(extracted.credentials.api_key);
    expect(vaulted).toEqual([newSyntheticValue]);

    // Path 2: probeCaptureSource -> click -> captureCredentialSource({ clipboard: true })
    const secondSyntheticValue = "plan3a_delayed_probe_Aa1Bb2Cc3Dd4Ee5Ff6Gg7Hh8Ii9Jj0";
    originB.setHandler((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <div role="dialog" aria-label="API key created">
          <button type="button" id="delayed-copy-2" aria-label="Copy API key">Copy</button>
        </div>
        <script>
          document.getElementById('delayed-copy-2').addEventListener('click', () => {
            setTimeout(() => {
              void navigator.clipboard.writeText(${JSON.stringify(secondSyntheticValue)});
            }, 220);
          });
        </script>`);
    });
    await activePage.goto(`${originB.origin}/keys-2`);
    const pre = await probeCaptureSource("fixture-session", { clipboard: true });
    expect(pre.clipboard_baseline_ok).toBe(true);
    await activePage.locator("#delayed-copy-2").click();
    const captured = await captureCredentialSource("fixture-session", { clipboard: true }, { pre });
    expect(captured).toMatchObject({
      candidate_count: 1,
      value: secondSyntheticValue,
      resolved_from: "post_action",
    });
  });
});

describe("Plan 3A — failure fixtures (bounded completion, zero vault entry)", () => {
  it("(a) denied grant: aborts within bounded deadline with zero vault entry", async () => {
    const staleKey = "plan3a_stale_key_must_never_vault_1234567890abcdef";
    originB.setHandler((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <div role="dialog" aria-label="API key created">
          <h2>API key created</h2>
          <button type="button" id="copy-btn" aria-label="Copy API key">Copy</button>
        </div>
        <script>
          document.getElementById('copy-btn').addEventListener('click', () =>
            navigator.clipboard.writeText(${JSON.stringify(staleKey)}));
        </script>`);
    });

    await activePage.goto(`${originB.origin}/keys`);
    vi.spyOn(context, "grantPermissions").mockRejectedValue(new Error("permission denied"));

    const perm = await ensureCaptureClipboardPermission(activePage);
    expect(perm.granted).toBe(false);

    const startedAt = Date.now();
    const extracted = await extractCredentials("fixture-session");
    expect(Date.now() - startedAt).toBeLessThan(3_000);
    expect(extracted.credentials).toEqual({});

    const pre = await probeCaptureSource("fixture-session", { clipboard: true });
    expect(pre.clipboard_baseline_ok).toBe(false);
    expect(pre.clipboard_error).toBe("capture_clipboard_unreadable");

    const captured = await captureCredentialSource("fixture-session", { clipboard: true }, { pre });
    expect(captured).toEqual({
      candidate_count: 0,
      clipboard_error: "capture_clipboard_unreadable",
    });
  });

  it("(b) unreadable baseline vs. valid empty '': unreadable baseline aborts instead of collapsing to ''", async () => {
    const newKey = "plan3a_unreadable_baseline_key_Ab1Cd2Ef3Gh4Jk5Lm6";
    originB.setHandler((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <div role="dialog" aria-label="API key created">
          <h2>API key created</h2>
          <button type="button" id="copy-btn" aria-label="Copy API key">Copy</button>
        </div>
        <script>
          document.getElementById('copy-btn').addEventListener('click', () =>
            navigator.clipboard.writeText(${JSON.stringify(newKey)}));
        </script>`);
    });

    await activePage.goto(`${originB.origin}/keys`);

    // 1. Control: genuinely empty clipboard "" is a valid baseline and captures newKey.
    await ensureCaptureClipboardPermission(activePage);
    await activePage.evaluate(() => navigator.clipboard.writeText(""));
    const emptyRead = await activeController.readClipboardResult(activePage, {
      grantPermission: false,
      focusPage: true,
    });
    expect(emptyRead).toEqual({ ok: true, text: "" });
    const validPre = await probeCaptureSource("fixture-session", { clipboard: true });
    expect(validPre.clipboard_baseline_ok).toBe(true);
    expect(validPre.value).toBe("");
    await activePage.locator("#copy-btn").click();
    const validCapture = await captureCredentialSource(
      "fixture-session",
      { clipboard: true },
      { pre: validPre },
    );
    expect(validCapture).toMatchObject({ candidate_count: 1, value: newKey });

    // 2. Unreadable baseline (readClipboardResult returns ok:false): NEVER collapses to ""
    // and NEVER vaults even when the post-click clipboard holds newKey.
    const readSpy = vi
      .spyOn(activeController, "readClipboardResult")
      .mockResolvedValueOnce({ ok: false, reason: "timeout" });
    const unreadablePre = await probeCaptureSource("fixture-session", { clipboard: true });
    expect(unreadablePre.clipboard_baseline_ok).toBe(false);
    expect(unreadablePre.clipboard_error).toBe("capture_clipboard_unreadable");

    const blockedCapture = await captureCredentialSource(
      "fixture-session",
      { clipboard: true },
      { pre: unreadablePre },
    );
    expect(blockedCapture).toEqual({
      candidate_count: 0,
      clipboard_error: "capture_clipboard_unreadable",
    });

    // Also verify extractCredentials aborts on unreadable baseline without clicking/vaulting.
    readSpy.mockResolvedValueOnce({ ok: false, reason: "permission_denied" });
    const blockedExtract = await extractCredentials("fixture-session");
    expect(blockedExtract.credentials).toEqual({});
  });

  it("(c) focus loss between click and read: aborts within bounded deadline with zero vault entry", async () => {
    const newKey = "plan3a_focus_loss_key_Qr5St6Uv7Wx8Yz9Ab0Cd1Ef2Gh3";
    originA.setHandler((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><h1>Other Tab</h1>");
    });
    originB.setHandler((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <div role="dialog" aria-label="API key created">
          <button type="button" id="copy-btn" aria-label="Copy API key">Copy</button>
        </div>
        <script>
          document.getElementById('copy-btn').addEventListener('click', () =>
            navigator.clipboard.writeText(${JSON.stringify(newKey)}));
        </script>`);
    });

    const otherTab = await context.newPage();
    await otherTab.goto(`${originA.origin}/other`);

    await activePage.bringToFront();
    await activePage.goto(`${originB.origin}/keys`);
    await ensureCaptureClipboardPermission(activePage);
    await activePage.evaluate(() => navigator.clipboard.writeText(""));

    const pre = await probeCaptureSource("fixture-session", { clipboard: true });
    expect(pre.clipboard_baseline_ok).toBe(true);

    await activePage.locator("#copy-btn").click();
    // Disable Playwright's headless focus emulation so bringing another tab to
    // front triggers genuine Chromium focus loss (document.hasFocus() === false).
    const cdp = await context.newCDPSession(activePage);
    try {
      await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: false });
      await otherTab.bringToFront();
      expect(await activePage.evaluate(() => document.hasFocus())).toBe(false);

      const startedAt = Date.now();
      const captured = await captureCredentialSource(
        "fixture-session",
        { clipboard: true },
        { pre },
      );
      expect(Date.now() - startedAt).toBeLessThan(3_000);
      expect(captured).toEqual({
        candidate_count: 0,
        clipboard_error: "capture_clipboard_unreadable",
      });
      // Post-click capture must NOT steal focus back to the blurred tab.
      expect(await activePage.evaluate(() => document.hasFocus())).toBe(false);
      expect(await queryPermissionState(otherTab, "clipboard-read")).toBe("prompt");
    } finally {
      await cdp
        .send("Emulation.setFocusEmulationEnabled", { enabled: true })
        .catch(() => undefined);
      await cdp.detach().catch(() => undefined);
    }
  });

  it("(c) navigation between click and read: aborts immediately with zero vault entry and zero destination grant", async () => {
    const newKey = "plan3a_nav_between_click_and_read_Jk5Lm6Np7Qr8St9";
    originA.setHandler((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><h1>Destination Origin A</h1>");
    });
    originB.setHandler((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <div role="dialog" aria-label="API key created">
          <button type="button" id="copy-and-nav" aria-label="Copy API key">Copy</button>
        </div>
        <script>
          document.getElementById('copy-and-nav').addEventListener('click', () => {
            void navigator.clipboard.writeText(${JSON.stringify(newKey)});
            window.location.href = ${JSON.stringify(`${originA.origin}/landed`)};
          });
        </script>`);
    });

    await activePage.goto(`${originB.origin}/keys`);
    await ensureCaptureClipboardPermission(activePage);
    await activePage.evaluate(() => navigator.clipboard.writeText(""));

    const pre = await probeCaptureSource("fixture-session", { clipboard: true });
    expect(pre.clipboard_baseline_ok).toBe(true);

    await Promise.all([
      activePage.waitForURL(`${originA.origin}/landed`),
      activePage.locator("#copy-and-nav").click(),
    ]);

    const startedAt = Date.now();
    const captured = await captureCredentialSource("fixture-session", { clipboard: true }, { pre });
    expect(Date.now() - startedAt).toBeLessThan(3_000);
    expect(captured).toEqual({
      candidate_count: 0,
      clipboard_error: "capture_clipboard_unreadable",
    });
    // Destination origin must NEVER receive a fresh clipboard grant to continue the old attempt.
    expect(await queryPermissionState(activePage, "clipboard-read")).toBe("prompt");

    // Even if destination origin is granted externally, the old capture attempt still aborts.
    await context.grantPermissions(["clipboard-read", "clipboard-write"], {
      origin: originA.origin,
    });
    const retryAfterFreshGrant = await captureCredentialSource(
      "fixture-session",
      { clipboard: true },
      { pre },
    );
    expect(retryAfterFreshGrant).toEqual({
      candidate_count: 0,
      clipboard_error: "capture_clipboard_unreadable",
    });
  });

  it("(d) navigation during a failed copy: zero restore on destination document and zero continuation via fresh destination grant", async () => {
    const priorUserClipboard = "prior-user-clipboard-must-never-restore-on-destination";
    const destinationSecret = "destination_unrelated_key_Zz9Yy8Xx7Ww6Vv5Uu4Tt3Ss2";

    originA.setHandler((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <h1>Destination Origin A</h1>
        <script>
          window.__destinationWriteCalls = [];
          const origWrite = navigator.clipboard.writeText.bind(navigator.clipboard);
          navigator.clipboard.writeText = (value) => {
            window.__destinationWriteCalls.push(String(value));
            return origWrite(value);
          };
        </script>`);
    });

    originB.setHandler((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <div role="dialog" aria-label="API key created">
          <h2>API key created</h2>
          <button type="button" id="nav-on-copy" aria-label="Copy API key">Copy</button>
        </div>
        <script>
          document.getElementById('nav-on-copy').addEventListener('click', () => {
            // Fails to copy and navigates away to Origin A instead.
            window.location.href = ${JSON.stringify(`${originA.origin}/after-failed-copy`)};
          });
        </script>`);
    });

    // Subcase 1: Destination Origin A starts at prompt (ungranted).
    await activePage.goto(`${originB.origin}/keys`);
    await ensureCaptureClipboardPermission(activePage);
    await activePage.evaluate((value) => navigator.clipboard.writeText(value), priorUserClipboard);

    const startedAt = Date.now();
    const extracted = await extractCredentials("fixture-session");
    expect(Date.now() - startedAt).toBeLessThan(3_000);
    expect(extracted.credentials).toEqual({});
    await activePage.waitForURL(`${originA.origin}/after-failed-copy`);

    // Zero clipboard restoration onto destination document:
    const destWrites = await activePage.evaluate(
      () =>
        (window as Window & { __destinationWriteCalls?: string[] }).__destinationWriteCalls ?? [],
    );
    expect(destWrites).toEqual([]);
    // Zero fresh grant on destination origin:
    expect(await queryPermissionState(activePage, "clipboard-read")).toBe("prompt");

    // Subcase 2: Even when destination Origin A already has a fresh clipboard grant
    // (or receives one during navigation), a failed copy navigating from Origin B
    // MUST still abort with zero vault entry and zero clipboard restoration.
    await context.clearPermissions();
    await context.grantPermissions(["clipboard-read", "clipboard-write"], {
      origin: originA.origin,
    });
    await activePage.goto(`${originB.origin}/keys`);
    await ensureCaptureClipboardPermission(activePage);
    await activePage.evaluate((value) => navigator.clipboard.writeText(value), priorUserClipboard);
    // Also verify copySourceClick -> click navigation -> extractCredentials aborts without continuing.
    await activePage.evaluate(() => {
      (
        window as Window & { __tsDriveRegistry?: { nodes: Map<string, Element | null> } }
      ).__tsDriveRegistry = {
        nodes: new Map([["copy", document.getElementById("nav-on-copy")]]),
      };
    });
    expect(await copySourceClick(activePage, "copy")).toBe("source");
    await Promise.all([
      activePage.waitForURL(`${originA.origin}/after-failed-copy`),
      activePage.locator("#nav-on-copy").click(),
    ]);
    // Write an unrelated value onto the clipboard on the destination to prove
    // the old attempt from Origin B will NOT continue and vault it.
    await activePage.evaluate((value) => navigator.clipboard.writeText(value), destinationSecret);
    const afterNavExtract = await extractCredentials("fixture-session");
    expect(afterNavExtract.credentials).toEqual({});
    const destWritesSubcase2 = await activePage.evaluate(
      () =>
        (window as Window & { __destinationWriteCalls?: string[] }).__destinationWriteCalls ?? [],
    );
    // Only the test's own write of destinationSecret occurred; zero restore of priorUserClipboard.
    expect(destWritesSubcase2).toEqual([destinationSecret]);
  });

  it("captures a new page's Copy modal on the first extract after an earlier page's Copy click", async () => {
    const key1 = "plan3a_first_page_key_Aa1Bb2Cc3Dd4Ee5Ff6Gg7Hh8Ii9";
    const key2 = "plan3a_second_page_key_Zz9Yy8Xx7Ww6Vv5Uu4Tt3Ss2Rr1";
    const key3 = "plan3a_cross_origin_key_Mm5Nn6Pp7Qq8Rr9Ss0Tt1Uu2Vv";

    originA.setHandler((req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      if (req.url === "/keys1") {
        res.end(`<!doctype html>
          <div role="dialog" aria-label="API key created">
            <h2>API key created</h2>
            <button type="button" id="copy-1" aria-label="Copy API key">Copy</button>
          </div>
          <script>
            document.getElementById('copy-1').addEventListener('click', () =>
              navigator.clipboard.writeText(${JSON.stringify(key1)}));
          </script>`);
        return;
      }
      res.end(`<!doctype html>
        <div role="dialog" aria-label="API key created">
          <h2>API key created</h2>
          <button type="button" id="copy-2" aria-label="Copy API key">Copy</button>
        </div>
        <script>
          document.getElementById('copy-2').addEventListener('click', () =>
            navigator.clipboard.writeText(${JSON.stringify(key2)}));
        </script>`);
    });

    originB.setHandler((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <div role="dialog" aria-label="API key created">
          <h2>API key created</h2>
          <button type="button" id="copy-3" aria-label="Copy API key">Copy</button>
        </div>
        <script>
          document.getElementById('copy-3').addEventListener('click', () =>
            navigator.clipboard.writeText(${JSON.stringify(key3)}));
        </script>`);
    });

    // 1. Click Copy via copySourceClick on /keys1, then navigate same-origin to /keys2.
    await activePage.goto(`${originA.origin}/keys1`);
    await activePage.evaluate(() => {
      (
        window as Window & { __tsDriveRegistry?: { nodes: Map<string, Element | null> } }
      ).__tsDriveRegistry = {
        nodes: new Map([["copy1", document.getElementById("copy-1")]]),
      };
    });
    expect(await copySourceClick(activePage, "copy1")).toBe("source");
    await activePage.locator("#copy-1").click();

    await activePage.goto(`${originA.origin}/keys2`);
    const firstSameOrigin = await extractCredentials("fixture-session");
    expect(firstSameOrigin.credentials).toEqual({ api_key: key2 });

    // 2. Click Copy via copySourceClick on Origin A /keys1, then navigate cross-origin to Origin B.
    await activePage.goto(`${originA.origin}/keys1`);
    await activePage.evaluate(() => {
      (
        window as Window & { __tsDriveRegistry?: { nodes: Map<string, Element | null> } }
      ).__tsDriveRegistry = {
        nodes: new Map([["copy1", document.getElementById("copy-1")]]),
      };
    });
    expect(await copySourceClick(activePage, "copy1")).toBe("source");
    await activePage.locator("#copy-1").click();

    await activePage.goto(`${originB.origin}/keys3`);
    expect(await queryPermissionState(activePage, "clipboard-read")).toBe("prompt");
    const firstCrossOrigin = await extractCredentials("fixture-session");
    expect(firstCrossOrigin.credentials).toEqual({ api_key: key3 });
    expect(await queryPermissionState(activePage, "clipboard-read")).toBe("granted");
  });

  it("restores prior clipboard text when a post-click read fails while still on the same document", async () => {
    const priorClipboard = "prior-user-clipboard-restored-on-same-doc-timeout";
    originB.setHandler((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <div role="dialog" aria-label="API key created">
          <h2>API key created</h2>
          <button type="button" id="noop-copy" aria-label="Copy API key">Copy</button>
        </div>`);
    });

    await activePage.goto(`${originB.origin}/keys`);
    await ensureCaptureClipboardPermission(activePage);
    await activePage.evaluate((value) => navigator.clipboard.writeText(value), priorClipboard);

    const originalRead = activeController.readClipboardResult.bind(activeController);
    let calls = 0;
    vi.spyOn(activeController, "readClipboardResult").mockImplementation(async (target, opts) => {
      calls += 1;
      if (calls === 1) return await originalRead(target, opts);
      return { ok: false, reason: "timeout" };
    });

    const extracted = await extractCredentials("fixture-session");
    expect(extracted.credentials).toEqual({});
    expect(await activePage.evaluate(() => navigator.clipboard.readText())).toBe(priorClipboard);
  });
});
