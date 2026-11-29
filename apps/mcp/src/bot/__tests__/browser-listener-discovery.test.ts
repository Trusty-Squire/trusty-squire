// Real-Chromium tests for Runtime.enable-free click/pointer listener discovery
// in captureBrowserUseDOM:
// - Verifies zero CDP Runtime.enable calls across main and OOPIF sessions and
//   clean CDP session detachment.
// - Verifies exact 6-control parity on fixtures/browser-use/pages/shopify.html.
// - Verifies listener-only controls past 10,000+ inert nodes, inside open shadow
//   roots, inside same-origin child frames, and inside cross-origin OOPIFs.
// - Verifies intentional cap-truncation and CDP-error fixtures retain earlier
//   matches and surface incomplete coverage explicitly (distinct from empty).

import { existsSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { chromium as patchrightChromium } from "patchright";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type CDPSession,
  type Frame,
  type Page,
} from "playwright";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  captureBrowserUseDOM,
  DEFAULT_MAX_LISTENER_MATCHES,
  type BrowserUseCapture,
} from "../browser-use-capture.js";
import type { BrowserUseNode } from "../browser-use-serializer.js";

const PARENT_HOST = "example.com";
const CHILD_HOST = "example.org";
const SHOPIFY_FIXTURE_PATH = fileURLToPath(
  new URL("../../../../../fixtures/browser-use/pages/shopify.html", import.meta.url),
);

function resolveChromeExecutable(): string | undefined {
  for (const candidate of [
    process.env.UNIVERSAL_BOT_CHROME_BINARY,
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
  ]) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return undefined;
}

let available = false;
let executablePath: string | undefined;
try {
  if (existsSync(chromium.executablePath())) {
    available = true;
  } else {
    executablePath = resolveChromeExecutable();
    available = executablePath !== undefined;
  }
} catch {
  executablePath = resolveChromeExecutable();
  available = executablePath !== undefined;
}

const chromeExecutable = resolveChromeExecutable();

let server: Server;
let port: number;
let browser: Browser | undefined;

function framePathFor(page: Page): (frame: Frame) => string | null {
  return (frame: Frame) => {
    const path: string[] = [];
    let current: Frame | null = frame;
    while (current !== null && current !== page.mainFrame()) {
      path.unshift(String(current.parentFrame()?.childFrames().indexOf(current) ?? -1));
      current = current.parentFrame();
    }
    return path.length === 0 ? null : path.join("/");
  };
}

function findNodeById(root: BrowserUseNode, id: string): BrowserUseNode | undefined {
  if (root.attributes.id === id) return root;
  for (const child of root.children) {
    const found = findNodeById(child, id);
    if (found) return found;
  }
  if (root.contentDocument) return findNodeById(root.contentDocument, id);
  return undefined;
}

beforeAll(async () => {
  const shopifyHtml = readFileSync(SHOPIFY_FIXTURE_PATH, "utf8");
  server = createServer((req, res) => {
    res.setHeader("content-type", "text/html");
    const host = (req.headers.host ?? "").split(":")[0];
    const url = (req.url ?? "").split("?")[0];

    if (host === PARENT_HOST && url === "/shopify") {
      res.end(shopifyHtml);
    } else if (host === PARENT_HOST && url === "/empty") {
      res.end("<!doctype html><html><body><p>Static document without listeners</p></body></html>");
    } else if (host === PARENT_HOST && url === "/large-inert") {
      const inertNodes = Array.from(
        { length: 10_500 },
        (_, i) => `<div class="inert-item" inert>Row ${i}</div>`,
      ).join("");
      res.end(
        `<!doctype html><html><body>` +
          `${inertNodes}` +
          `<div id="late-cta" style="width:160px;height:40px">Late CTA</div>` +
          `<script>document.getElementById("late-cta").addEventListener("click", () => {});</script>` +
          `</body></html>`,
      );
    } else if (host === PARENT_HOST && url === "/shadow") {
      res.end(
        `<!doctype html><html><body>` +
          `<div id="shadow-host"></div>` +
          `<script>` +
          `const s1 = document.getElementById("shadow-host").attachShadow({ mode: "open" });` +
          `s1.innerHTML = '<div id="shadow-cta" style="width:140px;height:36px">Shadow Action</div><div id="nested-host"></div>';` +
          `s1.getElementById("shadow-cta").addEventListener("click", () => {});` +
          `const s2 = s1.getElementById("nested-host").attachShadow({ mode: "open" });` +
          `s2.innerHTML = '<div id="nested-shadow-cta" style="width:140px;height:36px">Nested Shadow Action</div>';` +
          `s2.getElementById("nested-shadow-cta").addEventListener("pointerdown", () => {});` +
          `</script></body></html>`,
      );
    } else if (host === PARENT_HOST && url === "/same-origin-parent") {
      res.end(
        `<!doctype html><html><body>` +
          `<div id="parent-cta" style="width:140px;height:36px">Parent CTA</div>` +
          `<iframe id="same-frame" src="http://${PARENT_HOST}:${port}/same-origin-child" ` +
          `style="width:320px;height:140px;border:0"></iframe>` +
          `<script>document.getElementById("parent-cta").addEventListener("click", () => {});</script>` +
          `</body></html>`,
      );
    } else if (host === PARENT_HOST && url === "/same-origin-child") {
      res.end(
        `<!doctype html><html><body>` +
          `<div id="same-frame-cta" style="width:160px;height:36px">Same Frame CTA</div>` +
          `<script>document.getElementById("same-frame-cta").addEventListener("click", () => {});</script>` +
          `</body></html>`,
      );
    } else if (host === PARENT_HOST && url === "/oopif-parent") {
      res.end(
        `<!doctype html><html><body>` +
          `<div id="main-cta" style="width:140px;height:36px">Main CTA</div>` +
          `<iframe id="oopif-frame" src="http://${CHILD_HOST}:${port}/oopif-child" ` +
          `style="width:320px;height:140px;border:0"></iframe>` +
          `<script>document.getElementById("main-cta").addEventListener("click", () => {});</script>` +
          `</body></html>`,
      );
    } else if (host === CHILD_HOST && url === "/oopif-child") {
      res.end(
        `<!doctype html><html><body>` +
          `<div id="oopif-cta" style="width:160px;height:36px">OOPIF CTA</div>` +
          `<script>document.getElementById("oopif-cta").addEventListener("mousedown", () => {});</script>` +
          `</body></html>`,
      );
    } else if (host === PARENT_HOST && url === "/cap-truncation") {
      const hiddenCount = DEFAULT_MAX_LISTENER_MATCHES + 50;
      const hiddenDivs = Array.from(
        { length: hiddenCount },
        (_, i) =>
          `<div id="hidden-${i}" class="hidden-listener" style="display:none">Hidden ${i}</div>`,
      ).join("");
      res.end(
        `<!doctype html><html><body>` +
          `<div id="early-visible-cta" style="width:140px;height:36px">Early Visible CTA</div>` +
          `${hiddenDivs}` +
          `<div id="late-visible-cta" style="width:140px;height:36px">Late Visible CTA</div>` +
          `<script>` +
          `document.getElementById("early-visible-cta").addEventListener("click", () => {});` +
          `for (const el of document.querySelectorAll(".hidden-listener")) el.addEventListener("click", () => {});` +
          `document.getElementById("late-visible-cta").addEventListener("click", () => {});` +
          `</script></body></html>`,
      );
    } else {
      res.statusCode = 404;
      res.end("not found");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  port = (server.address() as AddressInfo).port;

  if (available) {
    browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
      args: [
        "--site-per-process",
        `--host-resolver-rules=MAP ${PARENT_HOST} 127.0.0.1,MAP ${CHILD_HOST} 127.0.0.1`,
      ],
    });
  }
});

afterAll(async () => {
  await browser?.close();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function newPage(): Promise<{ context: BrowserContext; page: Page }> {
  if (browser === undefined) throw new Error("Chromium unavailable");
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  return { context, page: await context.newPage() };
}

function instrumentCdpSessions(
  context: BrowserContext,
  options?: {
    failListenerScan?: (target: Page | Frame) => Error | null;
  },
) {
  const sentMethods: Array<{ targetUrl: string; method: string }> = [];
  const createdSessions: Array<{ targetUrl: string; detached: boolean }> = [];
  const origNewCDPSession = context.newCDPSession.bind(context);

  const spy = vi.spyOn(context, "newCDPSession").mockImplementation(async (target) => {
    const session = (await origNewCDPSession(target)) as CDPSession;
    const record = { targetUrl: target.url(), detached: false };
    createdSessions.push(record);
    const origSend = session.send.bind(session);
    const origDetach = session.detach.bind(session);

    vi.spyOn(session, "send").mockImplementation((async (
      method: string,
      params?: Record<string, unknown>,
    ) => {
      sentMethods.push({ targetUrl: target.url(), method });
      if (method === "DOMDebugger.getEventListeners" && options?.failListenerScan) {
        const failure = options.failListenerScan(target);
        if (failure) throw failure;
      }
      return (origSend as (m: string, p?: Record<string, unknown>) => Promise<unknown>)(
        method,
        params,
      );
    }) as CDPSession["send"]);

    vi.spyOn(session, "detach").mockImplementation(async () => {
      record.detached = true;
      return origDetach();
    });

    return session;
  });

  return { spy, sentMethods, createdSessions };
}

describe("Runtime.enable-free listener discovery (real Chromium)", () => {
  it.skipIf(!available)(
    "preserves exact 6-control parity on shopify.html with zero Runtime.enable calls",
    { timeout: 30_000 },
    async () => {
      const { context, page } = await newPage();
      try {
        await page.goto(`http://${PARENT_HOST}:${port}/shopify`, { waitUntil: "networkidle" });
        const { sentMethods, createdSessions } = instrumentCdpSessions(context);

        const capture: BrowserUseCapture = await captureBrowserUseDOM(page, [], framePathFor(page));

        expect(sentMethods.filter((m) => m.method === "Runtime.enable")).toEqual([]);
        expect(createdSessions.length).toBeGreaterThan(0);
        expect(createdSessions.every((s) => s.detached)).toBe(true);
        expect(capture.omissions).toEqual([]);
        expect(capture.listenerScan).toEqual({
          complete: true,
          truncated: false,
          failed: false,
          retained: 1,
          total: 1,
          cap: DEFAULT_MAX_LISTENER_MATCHES,
          errors: [],
        });

        // Exact 6 baseline controls on fixtures/browser-use/pages/shopify.html:
        // 4 product add-to-cart buttons + buy-now-component + form-buy-component.
        expect(capture.elements).toHaveLength(6);
        expect(capture.elements.filter((e) => e.tag === "button" && e.name === "add")).toHaveLength(
          4,
        );
        expect(capture.elements.some((e) => e.tag === "buy-now-component")).toBe(true);
        expect(capture.elements.some((e) => e.tag === "form-buy-component")).toBe(true);
        expect(capture.elements.some((e) => e.tag === "search-decoration")).toBe(false);
      } finally {
        await context.close();
      }
    },
  );

  it.skipIf(!available)(
    "discovers a listener-only div late in document order past 10,500 inert nodes",
    { timeout: 30_000 },
    async () => {
      const { context, page } = await newPage();
      try {
        await page.goto(`http://${PARENT_HOST}:${port}/large-inert`, { waitUntil: "networkidle" });
        const { sentMethods } = instrumentCdpSessions(context);

        const capture = await captureBrowserUseDOM(page, [], framePathFor(page));

        expect(sentMethods.filter((m) => m.method === "Runtime.enable")).toEqual([]);
        expect(capture.omissions).toEqual([]);
        expect(capture.listenerScan?.complete).toBe(true);
        expect(capture.listenerScan?.retained).toBe(1);

        const lateNode = findNodeById(capture.root, "late-cta");
        expect(lateNode?.clickListener).toBe(true);
        const lateEl = capture.elements.find((e) => e.id === "late-cta");
        expect(lateEl).toBeDefined();
        expect(lateEl?.visibleText).toContain("Late CTA");
      } finally {
        await context.close();
      }
    },
  );

  it.skipIf(!available)(
    "discovers listener-only controls inside open and nested shadow roots",
    { timeout: 30_000 },
    async () => {
      const { context, page } = await newPage();
      try {
        await page.goto(`http://${PARENT_HOST}:${port}/shadow`, { waitUntil: "networkidle" });
        const { sentMethods } = instrumentCdpSessions(context);

        const capture = await captureBrowserUseDOM(page, [], framePathFor(page));

        expect(sentMethods.filter((m) => m.method === "Runtime.enable")).toEqual([]);
        expect(capture.omissions).toEqual([]);
        expect(capture.listenerScan?.complete).toBe(true);

        expect(findNodeById(capture.root, "shadow-cta")?.clickListener).toBe(true);
        expect(findNodeById(capture.root, "nested-shadow-cta")?.clickListener).toBe(true);
        expect(capture.elements.map((e) => e.id)).toEqual(
          expect.arrayContaining(["shadow-cta", "nested-shadow-cta"]),
        );
      } finally {
        await context.close();
      }
    },
  );

  it.skipIf(!available)(
    "discovers a listener-only control inside a same-origin child iframe",
    { timeout: 30_000 },
    async () => {
      const { context, page } = await newPage();
      try {
        await page.goto(`http://${PARENT_HOST}:${port}/same-origin-parent`, {
          waitUntil: "networkidle",
        });
        const { sentMethods } = instrumentCdpSessions(context);

        const capture = await captureBrowserUseDOM(page, [], framePathFor(page));

        expect(sentMethods.filter((m) => m.method === "Runtime.enable")).toEqual([]);
        expect(capture.omissions).toEqual([]);
        expect(capture.listenerScan?.complete).toBe(true);

        expect(findNodeById(capture.root, "same-frame-cta")?.clickListener).toBe(true);
        const childEl = capture.elements.find((e) => e.id === "same-frame-cta");
        expect(childEl).toBeDefined();
        expect(childEl?.framePath).toBe("0");
        expect(capture.elements.some((e) => e.id === "parent-cta")).toBe(true);
      } finally {
        await context.close();
      }
    },
  );

  it.skipIf(!available)(
    "discovers a listener-only control inside a real cross-origin OOPIF without Runtime.enable",
    { timeout: 30_000 },
    async () => {
      const { context, page } = await newPage();
      try {
        await page.goto(`http://${PARENT_HOST}:${port}/oopif-parent`, { waitUntil: "networkidle" });

        // Precondition: verify the child frame is genuinely site-isolated (OOPIF).
        const probe = await context.newCDPSession(page);
        const targets = await probe.send("Target.getTargets");
        const topTree = await probe.send("Page.getFrameTree");
        await probe.detach();
        expect(
          targets.targetInfos.some(
            (t) => t.type === "iframe" && t.url.includes(`${CHILD_HOST}:${port}/oopif-child`),
          ),
        ).toBe(true);
        expect(topTree.frameTree.childFrames ?? []).toHaveLength(0);

        const { sentMethods, createdSessions } = instrumentCdpSessions(context);

        const capture = await captureBrowserUseDOM(page, [], framePathFor(page));

        expect(sentMethods.filter((m) => m.method === "Runtime.enable")).toEqual([]);
        expect(createdSessions.length).toBeGreaterThanOrEqual(2);
        expect(createdSessions.every((s) => s.detached)).toBe(true);
        expect(capture.omissions).toEqual([]);
        expect(capture.listenerScan?.complete).toBe(true);

        expect(findNodeById(capture.root, "main-cta")?.clickListener).toBe(true);
        expect(findNodeById(capture.root, "oopif-cta")?.clickListener).toBe(true);
        const oopifEl = capture.elements.find((e) => e.id === "oopif-cta");
        expect(oopifEl).toBeDefined();
        expect(oopifEl?.framePath).toBe("0");
        expect(oopifEl?.frameOrigin).toBe(`http://${CHILD_HOST}:${port}`);
      } finally {
        await context.close();
      }
    },
  );

  it.skipIf(!available)(
    "retains prioritized partial matches and reports explicit truncation on cap overflow (distinct from empty)",
    { timeout: 30_000 },
    async () => {
      const { context, page } = await newPage();
      try {
        // Control: genuinely empty listener page has complete: true and no omissions.
        await page.goto(`http://${PARENT_HOST}:${port}/empty`, { waitUntil: "networkidle" });
        const emptyCapture = await captureBrowserUseDOM(page, [], framePathFor(page));
        expect(emptyCapture.omissions).toEqual([]);
        expect(emptyCapture.listenerScan).toEqual({
          complete: true,
          truncated: false,
          failed: false,
          retained: 0,
          total: 0,
          cap: DEFAULT_MAX_LISTENER_MATCHES,
          errors: [],
        });

        // Overflow: 550 hidden listeners + 2 visible CTAs (early + late) hits the
        // production default cap (500). Both visible CTAs must be prioritized and
        // retained, earlier matches kept, and truncation surfaced explicitly.
        await page.goto(`http://${PARENT_HOST}:${port}/cap-truncation`, {
          waitUntil: "networkidle",
        });
        const truncated = await captureBrowserUseDOM(page, [], framePathFor(page));
        const expectedTotal = DEFAULT_MAX_LISTENER_MATCHES + 52;

        expect(truncated.listenerScan).toEqual({
          complete: false,
          truncated: true,
          failed: false,
          retained: DEFAULT_MAX_LISTENER_MATCHES,
          total: expectedTotal,
          cap: DEFAULT_MAX_LISTENER_MATCHES,
          errors: [],
        });
        expect(truncated.omissions).toEqual([
          {
            kind: "listener_scan_truncated",
            framePath: null,
            url: `http://${PARENT_HOST}:${port}/cap-truncation`,
            listenerScan: {
              status: "truncated",
              retained: DEFAULT_MAX_LISTENER_MATCHES,
              total: expectedTotal,
              cap: DEFAULT_MAX_LISTENER_MATCHES,
            },
          },
        ]);
        expect(truncated.elements.some((e) => e.id === "early-visible-cta")).toBe(true);
        expect(truncated.elements.some((e) => e.id === "late-visible-cta")).toBe(true);
        expect(findNodeById(truncated.root, "hidden-0")?.clickListener).toBe(true);
      } finally {
        await context.close();
      }
    },
  );

  it.skipIf(!available)(
    "surfaces CDP listener-scan errors explicitly while retaining matches from unaffected frames",
    { timeout: 30_000 },
    async () => {
      const { context, page } = await newPage();
      try {
        await page.goto(`http://${PARENT_HOST}:${port}/oopif-parent`, { waitUntil: "networkidle" });

        // Fail listener scan ONLY on the OOPIF child frame; main frame matches must be retained.
        const { createdSessions } = instrumentCdpSessions(context, {
          failListenerScan: (target) =>
            target.url().includes("/oopif-child")
              ? new Error("Protocol error (DOMDebugger.getEventListeners): Target closed")
              : null,
        });

        const partialFailure = await captureBrowserUseDOM(page, [], framePathFor(page));

        expect(createdSessions.every((s) => s.detached)).toBe(true);
        expect(partialFailure.elements.some((e) => e.id === "main-cta")).toBe(true);
        expect(partialFailure.listenerScan).toEqual({
          complete: false,
          truncated: false,
          failed: true,
          retained: 1,
          total: 1,
          cap: DEFAULT_MAX_LISTENER_MATCHES,
          errors: [
            {
              framePath: "0",
              url: `http://${CHILD_HOST}:${port}/oopif-child`,
              message: "Protocol error (DOMDebugger.getEventListeners): Target closed",
            },
          ],
        });
        expect(partialFailure.omissions).toEqual([
          {
            kind: "listener_scan_failed",
            framePath: "0",
            url: `http://${CHILD_HOST}:${port}/oopif-child`,
            listenerScan: {
              status: "failed",
              retained: 0,
              error: "Protocol error (DOMDebugger.getEventListeners): Target closed",
            },
          },
        ]);
      } finally {
        await context.close();
      }
    },
  );

  it.skipIf(!chromeExecutable)(
    "passes the shield CDP Runtime.enable serialization trap in real Chrome via patchright",
    { timeout: 30_000 },
    async () => {
      const prBrowser = await patchrightChromium.launch({
        headless: true,
        executablePath: chromeExecutable!,
        args: [
          "--site-per-process",
          `--host-resolver-rules=MAP ${PARENT_HOST} 127.0.0.1,MAP ${CHILD_HOST} 127.0.0.1`,
        ],
      });
      try {
        const context = await prBrowser.newContext();
        const page = await context.newPage();
        await page.setContent(`<!doctype html><html><body>
          <div id="trap-cta" style="width:120px;height:36px">Trap CTA</div>
          <script>
            window.addEventListener("probe-trap", function () {
              var triggered = false;
              try {
                var orig = Error.prepareStackTrace;
                Error.prepareStackTrace = function (err, sites) {
                  triggered = true;
                  return typeof orig === "function" ? orig(err, sites) : "";
                };
                console.debug(new Error("shield-cdp-probe"));
                Error.prepareStackTrace = orig;
              } catch (e) {}
              try {
                var e1 = new Error();
                Object.defineProperty(e1, "stack", {
                  configurable: true,
                  get: function () { triggered = true; return ""; },
                });
                console.debug(e1);
              } catch (e) {}
              document.body.dataset.trapTriggered = String(triggered);
            });
            document.getElementById("trap-cta").addEventListener("click", () => {});
          </script>
        </body></html>`);

        const probeTrap = () =>
          page.evaluate(() => {
            window.dispatchEvent(new Event("probe-trap"));
            return document.body.dataset.trapTriggered;
          });

        // Probe while the capture CDP session is still attached — right after
        // DOMDebugger.getEventListeners returns — because the trap only fires
        // while a session with Runtime enabled is still open.
        const inFlightProbes: Array<string | undefined> = [];
        const origNewCdpSession = context.newCDPSession.bind(context);
        vi.spyOn(context, "newCDPSession").mockImplementation(async (target) => {
          const session = await origNewCdpSession(target);
          const origSend = session.send.bind(session);
          vi.spyOn(session, "send").mockImplementation((async (
            method: string,
            params?: Record<string, unknown>,
          ) => {
            const result = await (
              origSend as (m: string, p?: Record<string, unknown>) => Promise<unknown>
            )(method, params);
            if (method === "DOMDebugger.getEventListeners") {
              inFlightProbes.push(await probeTrap());
            }
            return result;
          }) as typeof session.send);
          return session;
        });

        const capture = await captureBrowserUseDOM(
          page as unknown as Page,
          [],
          framePathFor(page as unknown as Page),
        );

        expect(inFlightProbes.length).toBeGreaterThanOrEqual(1);
        expect(inFlightProbes).toEqual(inFlightProbes.map(() => "false"));
        expect(capture.elements.some((e) => e.id === "trap-cta")).toBe(true);
        expect(capture.omissions).toEqual([]);

        // Positive control: prove the trap actually fires inside Patchright
        // while a CDP session with Runtime.enable is attached.
        const controlSession = await origNewCdpSession(page);
        try {
          await controlSession.send("Runtime.enable");
          expect(await probeTrap()).toBe("true");
        } finally {
          await controlSession.detach().catch(() => undefined);
        }
        await context.close();
      } finally {
        await prBrowser.close();
      }
    },
  );
});
