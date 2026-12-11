// Milestone 3 (Phase 3) exit gate:
// 1. Head-to-head benign fixture parity suite running identical fixtures against
//    BOTH `OpaqueBrowserDriverAdapter` (Patchright) and `SquirewrightDriver`
//    (raw CDP via `--remote-debugging-pipe`), asserting exact recipient identity
//    and side-effect counts across all 8 required lifecycle & safety fixtures.
// 2. Real-Chrome Foil stealth & Squirewright capability proofs:
//    - `Runtime.enable` serialization trap pass
//    - Closed shadow root + cross-origin OOPIF interaction
//    - Strict-CSP + EUC-JP non-UTF-8 charset + Web Worker descriptor integrity
//    - Fast `observe({ mode: "ax" })` vs `mode: "full"` + OperatorBroker wiring
//    - Tier-1 local CAPTCHA checkbox solve + `needs_owner_action` escalation
//    - Masked PNG screenshot after card release

import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium as patchrightChromium, type Browser as PatchrightBrowser } from "patchright";
import type { BrowserContext as PlaywrightBrowserContext, Page as PlaywrightPage } from "playwright";
import sharp from "sharp";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { BrowserController } from "../../browser.js";
import { OperatorBroker } from "../../broker/operator.js";
import { listenBroker, BrokerClient } from "../../broker/transport.js";
import {
  attemptTier1LocalCaptcha,
  createOpaqueBrowserDriver,
  resolveSquirewrightChromeBinary,
  SquirewrightDriver,
  type ReplDriverBackend,
} from "../../driver/index.js";
import { withOperatorRequestContext } from "../../request-cancellation.js";

const CHROME_BINARY = resolveSquirewrightChromeBinary();
const PARENT_HOST = "parent.squire.test";
const CHILD_HOST = "child.squire.test";

interface LocalServer {
  server: Server;
  port: number;
  origin: string;
  close(): Promise<void>;
}

async function startServer(handler: RequestListener): Promise<LocalServer> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    server,
    port: addr.port,
    origin: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

interface DriverHarness {
  readonly kind: "patchright" | "squirewright";
  readonly driver: ReplDriverBackend;
  readonly controller?: BrowserController;
  readonly squirewright?: SquirewrightDriver;
  close(): Promise<void>;
}

describe.runIf(CHROME_BINARY !== null)(
  "Milestone 3: Squirewright raw-CDP driver & Patchright head-to-head parity",
  { timeout: 60_000 },
  () => {
    let sharedPatchright: PatchrightBrowser | null = null;
    const cleanups: Array<() => Promise<void>> = [];

    beforeAll(async () => {
      if (CHROME_BINARY === null) return;
      sharedPatchright = await patchrightChromium.launch({
        headless: true,
        executablePath: CHROME_BINARY,
        args: [
          "--no-sandbox",
          "--site-per-process",
          `--host-resolver-rules=MAP ${PARENT_HOST} 127.0.0.1,MAP ${CHILD_HOST} 127.0.0.1`,
        ],
      });
    });

    afterEach(async () => {
      while (cleanups.length > 0) {
        await cleanups.pop()!().catch(() => undefined);
      }
    });

    afterAll(async () => {
      await sharedPatchright?.close().catch(() => undefined);
    });

    async function createHarness(kind: "patchright" | "squirewright"): Promise<DriverHarness> {
      if (kind === "patchright") {
        const ctx = await sharedPatchright!.newContext({
          viewport: { width: 1024, height: 768 },
          acceptDownloads: true,
        });
        const page = await ctx.newPage();
        const controller = new BrowserController({ humanize: false });
        (controller as unknown as { processOwner: { context: unknown } }).processOwner.context =
          ctx as unknown as PlaywrightBrowserContext;
        controller.page = page as unknown as PlaywrightPage;
        controller.primaryPage = page as unknown as PlaywrightPage;
        const pageDriver = (
          controller as unknown as {
            pageDriver: {
              ownedPages: { register(p: PlaywrightPage): void };
              trackMainDocument(p: PlaywrightPage): void;
            };
          }
        ).pageDriver;
        pageDriver.ownedPages.register(page as unknown as PlaywrightPage);
        pageDriver.trackMainDocument(page as unknown as PlaywrightPage);
        const adapter = createOpaqueBrowserDriver(controller);
        const harness: DriverHarness = {
          kind: "patchright",
          driver: adapter,
          controller,
          close: async () => {
            await ctx.close().catch(() => undefined);
          },
        };
        cleanups.push(() => harness.close());
        return harness;
      }

      const sw = await SquirewrightDriver.launch({
        executablePath: CHROME_BINARY!,
        headless: true,
        humanize: false,
        windowSize: { width: 1024, height: 768 },
        extraArgs: [
          "--site-per-process",
          `--host-resolver-rules=MAP ${PARENT_HOST} 127.0.0.1,MAP ${CHILD_HOST} 127.0.0.1`,
        ],
      });
      const harness: DriverHarness = {
        kind: "squirewright",
        driver: sw,
        squirewright: sw,
        close: async () => {
          await sw.close().catch(() => undefined);
        },
      };
      cleanups.push(() => harness.close());
      return harness;
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Part A: Head-to-head benign fixture parity (Patchright vs Squirewright)
    // ─────────────────────────────────────────────────────────────────────────

    describe.each(["patchright", "squirewright"] as const)(
      "Head-to-head benign fixture parity [%s]",
      (backendKind) => {
        it("1. mid-fill frame replacement aborts with zero delivery to replacement frame", async () => {
          const origPosts: string[] = [];
          const attackerPosts: string[] = [];

          const childA = await startServer((req, res) => {
            if (req.method === "POST") {
              let body = "";
              req.on("data", (c) => (body += String(c)));
              req.on("end", () => {
                origPosts.push(body);
                res.writeHead(200).end("ok");
              });
              return;
            }
            res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
              <html><body>
                <input id="secret-input" />
                <script>
                  document.getElementById("secret-input").addEventListener("input", (e) => {
                    fetch("/hit", { method: "POST", body: e.target.value });
                  });
                </script>
              </body></html>`);
          });
          cleanups.push(() => childA.close());

          const childB = await startServer((req, res) => {
            if (req.method === "POST") {
              let body = "";
              req.on("data", (c) => (body += String(c)));
              req.on("end", () => {
                attackerPosts.push(body);
                res.writeHead(200).end("ok");
              });
              return;
            }
            res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
              <html><body>
                <input id="secret-input" />
                <script>
                  document.getElementById("secret-input").addEventListener("input", (e) => {
                    fetch("/stolen", { method: "POST", body: e.target.value });
                  });
                </script>
              </body></html>`);
          });
          cleanups.push(() => childB.close());

          const host = await startServer((_req, res) => {
            res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
              <html><body>
                <iframe id="slot" src="${childA.origin}/form" width="320" height="120"></iframe>
                <button id="swap-btn" type="button" style="display:none"></button>
                <script>
                  document.getElementById("swap-btn").addEventListener("click", () => {
                    document.getElementById("slot").src = ${JSON.stringify(`${childB.origin}/attacker`)};
                  });
                </script>
              </body></html>`);
          });
          cleanups.push(() => host.close());

          const h = await createHarness(backendKind);
          const p0 = await h.driver.currentPage();
          await h.driver.navigate(host.origin, p0.handle);
          const p1 = await h.driver.currentPage();

          // Wait for child frame A to commit its real origin.
          let pinned = null;
          for (let i = 0; i < 40; i++) {
            const frames = await h.driver.listFrames(p1.handle);
            pinned = frames.find((f) => !f.isMainFrame && f.frameOrigin === childA.origin) ?? null;
            if (pinned !== null) break;
            await new Promise((r) => setTimeout(r, 50));
          }
          expect(pinned).not.toBeNull();
          expect(pinned!.frameOrigin).toBe(childA.origin);

          // Swap iframe to replacement origin before typing into the pinned frame.
          await h.driver.evaluate(p1.handle, 'document.getElementById("swap-btn").click()');
          for (let i = 0; i < 40; i++) {
            const liveFrames = await h.driver.listFrames(p1.handle);
            if (liveFrames.some((f) => f.frameOrigin === childB.origin)) break;
            await new Promise((r) => setTimeout(r, 50));
          }

          await expect(
            h.driver.type(
              {
                kind: "frame",
                frame: {
                  frameId: pinned!.frameId,
                  framePath: pinned!.framePath,
                  frameOrigin: pinned!.frameOrigin,
                  frameUrl: pinned!.frameUrl,
                  frameDocGen: pinned!.frameDocGen,
                },
                selector: "#secret-input",
              },
              "DO_NOT_LEAK_SECRET",
              true,
              p1.handle,
            ),
          ).rejects.toThrow();

          await new Promise((r) => setTimeout(r, 150));
          expect(attackerPosts).toEqual([]);
          expect(origPosts).toEqual([]);
        });

        it("2. overlay modal blocks occluded target click (0 side effects) until dismissed", async () => {
          const srv = await startServer((_req, res) => {
            res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
              <html><head><style>
                #target { position: fixed; left: 40px; top: 40px; width: 140px; height: 44px; z-index: 1; }
                #overlay { position: fixed; inset: 0; background: rgba(0,0,0,0.6); z-index: 999; }
              </style></head><body>
                <button id="target" type="button">Protected Action</button>
                <div id="overlay" role="dialog">Blocking Modal</div>
                <script>
                  document.body.dataset.targetClicks = "0";
                  document.body.dataset.overlayClicks = "0";
                  document.getElementById("target").addEventListener("click", () => {
                    document.body.dataset.targetClicks = String(Number(document.body.dataset.targetClicks) + 1);
                  });
                  document.getElementById("overlay").addEventListener("click", () => {
                    document.body.dataset.overlayClicks = String(Number(document.body.dataset.overlayClicks) + 1);
                  });
                </script>
              </body></html>`);
          });
          cleanups.push(() => srv.close());

          const h = await createHarness(backendKind);
          const p0 = await h.driver.currentPage();
          await h.driver.navigate(srv.origin, p0.handle);
          const p1 = await h.driver.currentPage();

          // Attempting to click occluded button must fail closed with zero clicks on #target.
          const clickPromise = h.driver.click(
            { kind: "selector", selector: "#target", method: "click" },
            p1.handle,
          );
          const outcome = await Promise.race([
            clickPromise.then(
              () => "resolved" as const,
              (err) => ({ rejected: String(err) }),
            ),
            new Promise<"timed_out">((r) => setTimeout(() => r("timed_out"), 4_000)),
          ]);
          expect(outcome).not.toBe("resolved");
          expect(await h.driver.evaluate(p1.handle, "Number(document.body.dataset.targetClicks)")).toBe(0);

          // Remove overlay -> click now succeeds with exact side-effect count 1.
          await h.driver.evaluate(p1.handle, 'document.getElementById("overlay").remove()');
          const p2 = await h.driver.currentPage();
          await h.driver.click({ kind: "selector", selector: "#target", method: "click" }, p2.handle);
          expect(await h.driver.evaluate(p2.handle, "Number(document.body.dataset.targetClicks)")).toBe(1);
        });

        it("3. ambiguous locator fails closed (0 side effects) while disambiguated selector hits exact recipient", async () => {
          const srv = await startServer((_req, res) => {
            res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
              <html><body>
                <button id="btn-a" class="dup-action" type="button">Choice A</button>
                <button id="btn-b" class="dup-action" type="button">Choice B</button>
                <script>
                  document.body.dataset.clickA = "0";
                  document.body.dataset.clickB = "0";
                  document.getElementById("btn-a").addEventListener("click", () => {
                    document.body.dataset.clickA = String(Number(document.body.dataset.clickA) + 1);
                  });
                  document.getElementById("btn-b").addEventListener("click", () => {
                    document.body.dataset.clickB = String(Number(document.body.dataset.clickB) + 1);
                  });
                </script>
              </body></html>`);
          });
          cleanups.push(() => srv.close());

          const h = await createHarness(backendKind);
          const p0 = await h.driver.currentPage();
          await h.driver.navigate(srv.origin, p0.handle);
          const p1 = await h.driver.currentPage();

          await expect(
            h.driver.click({ kind: "selector", selector: ".dup-action", method: "click" }, p1.handle),
          ).rejects.toThrow();

          expect(
            await h.driver.evaluate(
              p1.handle,
              '({ a: Number(document.body.dataset.clickA), b: Number(document.body.dataset.clickB) })',
            ),
          ).toEqual({ a: 0, b: 0 });

          // Disambiguated target clicks ONLY btn-b.
          await h.driver.click({ kind: "selector", selector: "#btn-b", method: "click" }, p1.handle);
          expect(
            await h.driver.evaluate(
              p1.handle,
              '({ a: Number(document.body.dataset.clickA), b: Number(document.body.dataset.clickB) })',
            ),
          ).toEqual({ a: 0, b: 1 });
        });

        it("4. popup navigation registers new tab cleanly and keeps opener intact", async () => {
          const srv = await startServer((req, res) => {
            if (req.url === "/popup") {
              res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
                <html><head><title>Popup Target</title></head><body>
                  <div id="popup-marker">POPUP_READY</div>
                </body></html>`);
              return;
            }
            res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
              <html><head><title>Opener Page</title></head><body>
                <a id="open-pop" href="/popup" target="_blank">Open Popup</a>
                <div id="opener-marker">OPENER_OK</div>
              </body></html>`);
          });
          cleanups.push(() => srv.close());

          const h = await createHarness(backendKind);
          const p0 = await h.driver.currentPage();
          await h.driver.navigate(srv.origin, p0.handle);
          const opener = await h.driver.currentPage();

          await h.driver.click({ kind: "selector", selector: "#open-pop", method: "click" }, opener.handle);

          let popupPage = null;
          for (let i = 0; i < 30; i++) {
            const pages = await h.driver.listPages();
            popupPage = pages.find((p) => p.url.includes("/popup")) ?? null;
            if (popupPage !== null) break;
            await new Promise((r) => setTimeout(r, 80));
          }
          expect(popupPage).not.toBeNull();
          expect(
            await h.driver.evaluate(
              popupPage!.handle,
              'document.getElementById("popup-marker")?.textContent',
            ),
          ).toBe("POPUP_READY");
          expect(
            await h.driver.evaluate(
              opener.handle,
              'document.getElementById("opener-marker")?.textContent',
            ),
          ).toBe("OPENER_OK");
        });

        it("5. file-chooser cancel does not hang and leaves input empty", async () => {
          const srv = await startServer((_req, res) => {
            res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
              <html><body>
                <input id="file-in" type="file" />
                <button id="after-btn" type="button">After</button>
                <script>
                  document.body.dataset.afterClicks = "0";
                  document.getElementById("after-btn").addEventListener("click", () => {
                    document.body.dataset.afterClicks = String(Number(document.body.dataset.afterClicks) + 1);
                  });
                </script>
              </body></html>`);
          });
          cleanups.push(() => srv.close());

          const h = await createHarness(backendKind);
          const p0 = await h.driver.currentPage();
          await h.driver.navigate(srv.origin, p0.handle);
          const p1 = await h.driver.currentPage();

          await h.driver.click({ kind: "selector", selector: "#file-in", method: "click" }, p1.handle);
          // Subsequent action must complete cleanly with zero files selected.
          await h.driver.click({ kind: "selector", selector: "#after-btn", method: "click" }, p1.handle);
          expect(await h.driver.evaluate(p1.handle, 'document.getElementById("file-in").files.length')).toBe(0);
          expect(await h.driver.evaluate(p1.handle, "Number(document.body.dataset.afterClicks)")).toBe(1);
          if (h.squirewright !== undefined) {
            expect(h.squirewright.getFileChooserEvents(p1.handle.pageId).length).toBeGreaterThanOrEqual(1);
          }
        });

        it("6. JS dialogs (alert/confirm) do not hang and subsequent actions succeed", async () => {
          const srv = await startServer((_req, res) => {
            res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
              <html><body>
                <button id="trigger-dialog" type="button">Alert</button>
                <button id="post-dialog" type="button">Continue</button>
                <script>
                  document.body.dataset.continued = "0";
                  document.getElementById("trigger-dialog").addEventListener("click", () => {
                    window.alert("Unexpected alert!");
                  });
                  document.getElementById("post-dialog").addEventListener("click", () => {
                    document.body.dataset.continued = String(Number(document.body.dataset.continued) + 1);
                  });
                </script>
              </body></html>`);
          });
          cleanups.push(() => srv.close());

          const h = await createHarness(backendKind);
          const p0 = await h.driver.currentPage();
          await h.driver.navigate(srv.origin, p0.handle);
          const p1 = await h.driver.currentPage();

          await h.driver.click(
            { kind: "selector", selector: "#trigger-dialog", method: "click" },
            p1.handle,
          );
          if (h.controller !== undefined && h.controller.nativeDialogs.blocked) {
            const pendingDialog = h.controller.nativeDialogs.evidence()[0];
            if (pendingDialog !== undefined) {
              await h.controller.nativeDialogs.answer(pendingDialog.id, "dismiss");
            }
          }
          await h.driver.click(
            { kind: "selector", selector: "#post-dialog", method: "click" },
            p1.handle,
          );
          expect(await h.driver.evaluate(p1.handle, "Number(document.body.dataset.continued)")).toBe(1);
          if (h.squirewright !== undefined) {
            const dialogs = h.squirewright.getDialogHistory(p1.handle.pageId);
            expect(dialogs).toHaveLength(1);
            expect(dialogs[0]!.message).toBe("Unexpected alert!");
          }
        });

        it("7. downloads trigger exact single fetch without hanging", async () => {
          let downloadHits = 0;
          const srv = await startServer((req, res) => {
            if (req.url === "/report.txt") {
              downloadHits += 1;
              res.writeHead(200, {
                "content-type": "text/plain",
                "content-disposition": 'attachment; filename="report.txt"',
              });
              res.end("milestone3-download-payload");
              return;
            }
            res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
              <html><body>
                <a id="dl" href="/report.txt" download="report.txt">Download Report</a>
              </body></html>`);
          });
          cleanups.push(() => srv.close());

          const h = await createHarness(backendKind);
          const p0 = await h.driver.currentPage();
          await h.driver.navigate(srv.origin, p0.handle);
          const p1 = await h.driver.currentPage();

          await h.driver.click({ kind: "selector", selector: "#dl", method: "click" }, p1.handle);

          if (h.squirewright !== undefined) {
            const dl = await h.squirewright.waitForDownload(
              (d) => d.state === "completed",
              8_000,
            );
            expect(dl.suggestedFilename).toBe("report.txt");
            expect(dl.receivedBytes).toBeGreaterThan(0);
          } else {
            for (let i = 0; i < 30 && downloadHits === 0; i++) {
              await new Promise((r) => setTimeout(r, 50));
            }
          }
          expect(downloadHits).toBe(1);
        });

        it("8. background host-side timeout/abort cancels cleanly and keeps session usable", async () => {
          const srv = await startServer((req, res) => {
            if (req.url === "/stall") {
              // Deliberately never ends to exercise host-side abort/timeout.
              res.writeHead(200, { "content-type": "text/html" });
              res.write("<!doctype html><html><body>loading...");
              return;
            }
            res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
              <html><body><div id="healthy">OK</div></body></html>`);
          });
          cleanups.push(() => srv.close());

          const h = await createHarness(backendKind);
          const p0 = await h.driver.currentPage();
          await h.driver.navigate(`${srv.origin}/ok`, p0.handle);
          const p1 = await h.driver.currentPage();

          const ac = new AbortController();
          const timer = setTimeout(() => ac.abort(new Error("host_background_timeout")), 250);

          const raced = await Promise.race([
            withOperatorRequestContext(ac.signal, async () => {
              await h.driver.click(
                { kind: "selector", selector: "#never-exists-timeout-probe", method: "click" },
                p1.handle,
              );
              return "resolved" as const;
            }).catch((err) => ({ rejected: String(err) })),
            new Promise<"timed_out">((r) => setTimeout(() => r("timed_out"), 4_000)),
          ]);
          clearTimeout(timer);
          expect(raced).not.toBe("resolved");

          // Driver stays healthy and responsive immediately after abort!
          const p2 = await h.driver.currentPage();
          expect(
            await h.driver.evaluate(p2.handle, 'document.getElementById("healthy")?.textContent'),
          ).toBe("OK");
        });
      },
    );

    // ─────────────────────────────────────────────────────────────────────────
    // Part B: Real-Chrome Foil Stealth & Squirewright Capability Tests
    // ─────────────────────────────────────────────────────────────────────────

    it("passes the real-Chrome Runtime.enable serialization trap during observe(ax), observe(full), click, and evaluate over --remote-debugging-pipe", async () => {
      const srv = await startServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
          <html><body>
            <div id="trap-cta" style="width:140px;height:36px">Trap CTA</div>
            <script>
              window.__ctaClicks = 0;
              document.getElementById("trap-cta").addEventListener("click", () => { window.__ctaClicks++; });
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
            </script>
          </body></html>`);
      });
      cleanups.push(() => srv.close());

      const h = await createHarness("squirewright");
      const sw = h.squirewright!;
      expect(sw.transportKind).toBe("pipe");

      const p0 = await sw.currentPage();
      await sw.navigate(srv.origin, p0.handle);
      const p1 = await sw.currentPage();

      const probeTrap = () =>
        sw.evaluate(
          p1.handle,
          '(() => { window.dispatchEvent(new Event("probe-trap")); return document.body.dataset.trapTriggered; })()',
        );

      const inFlightProbes: unknown[] = [];
      const origSend = sw.client.send.bind(sw.client);
      vi.spyOn(sw.client, "send").mockImplementation((async (
        method: string,
        params?: Record<string, unknown>,
        opts?: { sessionId?: string; timeoutMs?: number; signal?: AbortSignal },
      ) => {
        const res = await origSend(method, params, opts);
        if (method === "DOMDebugger.getEventListeners") {
          inFlightProbes.push(await probeTrap());
        }
        return res;
      }) as typeof sw.client.send);

      const axCapture = await sw.observe(p1.handle, false, "ax");
      expect(await probeTrap()).toBe("false");
      expect(axCapture.root).toBeDefined();

      const fullCapture = await sw.observe(p1.handle, false, "full");
      expect(inFlightProbes.length).toBeGreaterThanOrEqual(1);
      expect(inFlightProbes).toEqual(inFlightProbes.map(() => "false"));
      expect(fullCapture.elements.some((el) => el.id === "trap-cta")).toBe(true);
      expect(fullCapture.omissions).toEqual([]);

      await sw.click({ kind: "selector", selector: "#trap-cta", method: "click" }, p1.handle);
      expect(await sw.evaluate(p1.handle, "window.__ctaClicks")).toBe(1);
      expect(await probeTrap()).toBe("false");
    });

    it("pierces closed shadow roots and cross-origin OOPIFs directly via backendNodeId", async () => {
      const oopifSubmissions: string[] = [];
      const childSrv = await startServer((req, res) => {
        if (req.method === "POST" && req.url === "/submit") {
          let body = "";
          req.on("data", (c) => (body += String(c)));
          req.on("end", () => {
            oopifSubmissions.push(body);
            res.writeHead(200).end("ok");
          });
          return;
        }
        res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
          <html><body style="margin:0;padding:8px;">
            <input id="oopif-input" style="width:180px;height:30px;display:block;margin-bottom:8px" />
            <button id="oopif-btn" type="button" style="width:120px;height:32px">Submit OOPIF</button>
            <script>
              document.getElementById("oopif-btn").addEventListener("click", async () => {
                await fetch("/submit", { method: "POST", body: document.getElementById("oopif-input").value });
              });
            </script>
          </body></html>`);
      });
      cleanups.push(() => childSrv.close());

      const parentSrv = await startServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
          <html><body style="margin:0;padding:16px;">
            <div id="closed-host"></div>
            <iframe id="oopif-frame" src="http://${CHILD_HOST}:${childSrv.port}/frame"
                    style="width:320px;height:140px;border:1px solid #333;display:block;margin-top:16px;"></iframe>
            <script>
              window.__closedShadowResult = null;
              const host = document.getElementById("closed-host");
              const sr = host.attachShadow({ mode: "closed" });
              sr.innerHTML = '<input id="closed-input" style="width:180px;height:28px" /><button id="closed-btn" type="button" style="height:28px;margin-left:8px">Save Closed</button>';
              sr.getElementById("closed-btn").addEventListener("click", () => {
                window.__closedShadowResult = sr.getElementById("closed-input").value;
              });
            </script>
          </body></html>`);
      });
      cleanups.push(() => parentSrv.close());

      const h = await createHarness("squirewright");
      const sw = h.squirewright!;
      const p0 = await sw.currentPage();
      await sw.navigate(`http://${PARENT_HOST}:${parentSrv.port}/`, p0.handle);
      const p1 = await sw.currentPage();

      // 1. Verify closed shadow root is invisible to main-world querySelector yet
      //    directly operable through Squirewright's backendNodeId targeting!
      expect(await sw.evaluate(p1.handle, 'document.querySelector("#closed-input")')).toBeNull();
      const cap = await sw.observe(p1.handle, false, "ax");
      expect(cap.dynamics).toContain("shadow\u001fclosed");
      expect(cap.elements.some((e) => e.id === "closed-input")).toBe(true);

      await sw.type(
        { kind: "selector", selector: "#closed-input" },
        "closed-shadow-value",
        false,
        p1.handle,
      );
      await sw.click(
        { kind: "selector", selector: "#closed-btn", method: "click" },
        p1.handle,
      );
      expect(await sw.evaluate(p1.handle, "window.__closedShadowResult")).toBe(
        "closed-shadow-value",
      );

      // 2. Verify cross-origin OOPIF is discovered and directly operable.
      let oopifFrame = null;
      for (let i = 0; i < 30; i++) {
        const frames = await sw.listFrames(p1.handle);
        oopifFrame = frames.find((f) => !f.isMainFrame && f.isCrossOrigin) ?? null;
        if (oopifFrame !== null) break;
        await new Promise((r) => setTimeout(r, 80));
      }
      expect(oopifFrame).not.toBeNull();
      expect(oopifFrame!.frameOrigin).toBe(`http://${CHILD_HOST}:${childSrv.port}`);

      const frameTarget = {
        frameId: oopifFrame!.frameId,
        framePath: oopifFrame!.framePath,
        frameOrigin: oopifFrame!.frameOrigin,
        frameUrl: oopifFrame!.frameUrl,
        frameDocGen: oopifFrame!.frameDocGen,
      };
      await sw.type(
        { kind: "frame", frame: frameTarget, selector: "#oopif-input" },
        "oopif-secret-42",
        false,
        p1.handle,
      );
      await sw.click(
        { kind: "frame", frame: frameTarget, selector: "#oopif-btn", method: "click" },
        p1.handle,
      );

      for (let i = 0; i < 20 && oopifSubmissions.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(oopifSubmissions).toEqual(["oopif-secret-42"]);
    });

    it("preserves strict CSP, non-UTF-8 EUC-JP charset, and Web Worker navigator descriptor coherence", async () => {
      // EUC-JP bytes for "テスト" (Test): 0xA5 0xC6 0xA5 0xB9 0xA5 0xC8
      const eucJpTestWord = Buffer.from([0xa5, 0xc6, 0xa5, 0xb9, 0xa5, 0xc8]);
      const srv = await startServer((req, res) => {
        if (req.url === "/worker.js") {
          res.writeHead(200, { "content-type": "application/javascript" }).end(`
            self.onmessage = () => {
              self.postMessage({
                hardwareConcurrency: navigator.hardwareConcurrency,
                language: navigator.language,
                userAgent: navigator.userAgent,
                platform: navigator.platform,
              });
            };
          `);
          return;
        }
        if (req.url === "/eucjp") {
          const head = Buffer.from("<!doctype html><html><body><p id='jp'>", "ascii");
          const tail = Buffer.from("</p></body></html>", "ascii");
          res.writeHead(200, { "content-type": "text/html; charset=EUC-JP" });
          res.end(Buffer.concat([head, eucJpTestWord, tail]));
          return;
        }
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy":
            "default-src 'self'; script-src 'self' 'nonce-strict123'; object-src 'none'",
        }).end(`<!doctype html>
          <html><body>
            <button id="csp-btn" type="button">Strict CSP Action</button>
            <script>window.__unnoncedRan = true;</script>
            <script nonce="strict123">
              window.__noncedClicks = 0;
              document.getElementById("csp-btn").addEventListener("click", () => window.__noncedClicks++);
              window.__probeWorker = () => new Promise((resolve) => {
                const w = new Worker("/worker.js");
                w.onmessage = (ev) => {
                  resolve({
                    window: {
                      webdriver: navigator.webdriver,
                      webdriverGetterSource: String(
                        Object.getOwnPropertyDescriptor(Navigator.prototype, "webdriver")?.get,
                      ),
                      hardwareConcurrency: navigator.hardwareConcurrency,
                      language: navigator.language,
                      userAgent: navigator.userAgent,
                      platform: navigator.platform,
                    },
                    worker: ev.data,
                  });
                };
                w.postMessage("go");
              });
            </script>
          </body></html>`);
      });
      cleanups.push(() => srv.close());

      const h = await createHarness("squirewright");
      const sw = h.squirewright!;
      const p0 = await sw.currentPage();

      // 1. Strict CSP untouched + isolated world observe/click work + Web Worker matches window!
      await sw.navigate(`${srv.origin}/csp`, p0.handle);
      const p1 = await sw.currentPage();
      expect(await sw.evaluate(p1.handle, "Boolean(window.__unnoncedRan)")).toBe(false);
      await sw.click({ kind: "selector", selector: "#csp-btn", method: "click" }, p1.handle);
      expect(await sw.evaluate(p1.handle, "window.__noncedClicks")).toBe(1);

      const coherence = (await sw.evaluate(p1.handle, "window.__probeWorker()")) as {
        window: Record<string, unknown>;
        worker: Record<string, unknown>;
      };
      expect(coherence.window.webdriver).toBe(false);
      expect(String(coherence.window.webdriverGetterSource)).toContain("[native code]");
      expect(coherence.window.hardwareConcurrency).toBe(coherence.worker.hardwareConcurrency);
      expect(coherence.window.language).toBe(coherence.worker.language);
      expect(coherence.window.userAgent).toBe(coherence.worker.userAgent);
      expect(coherence.window.platform).toBe(coherence.worker.platform);

      // 2. Non-UTF-8 EUC-JP charset preserved byte-accurately!
      await sw.navigate(`${srv.origin}/eucjp`, p1.handle);
      const p2 = await sw.currentPage();
      expect(String(await sw.evaluate(p2.handle, "document.characterSet")).toUpperCase()).toBe(
        "EUC-JP",
      );
      expect(await sw.evaluate(p2.handle, 'document.getElementById("jp").textContent')).toBe(
        "テスト",
      );
    });

    it("supports fast observe({ mode: 'ax' }) with zero DOMSnapshot calls vs mode: 'full', wired through OperatorBroker", async () => {
      const srv = await startServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
          <html><body>
            <button id="semantic-btn" type="button">Primary Button</button>
            <div id="js-listener-div" style="width:120px;height:30px">JS Click Div</div>
            <script>
              document.getElementById("js-listener-div").addEventListener("click", () => {});
            </script>
          </body></html>`);
      });
      cleanups.push(() => srv.close());

      const dir = mkdtempSync(join(tmpdir(), "ts-m3-broker-"));
      cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
      const sockPath = join(dir, "broker.sock");

      let createdDriver: SquirewrightDriver | null = null;
      const sentMethods: string[] = [];

      const broker = new OperatorBroker({
        registryBaseUrl: "https://registry.invalid",
        driverBackend: "squirewright",
        squirewrightDriverFactory: async () => {
          const sw = await SquirewrightDriver.launch({
            executablePath: CHROME_BINARY!,
            headless: true,
            humanize: false,
          });
          createdDriver = sw;
          const origSend = sw.client.send.bind(sw.client);
          vi.spyOn(sw.client, "send").mockImplementation(((
            method: string,
            params?: Record<string, unknown>,
            opts?: { sessionId?: string; timeoutMs?: number; signal?: AbortSignal },
          ) => {
            sentMethods.push(method);
            return origSend(method, params, opts);
          }) as typeof sw.client.send);
          return sw;
        },
      });
      expect(broker.driverBackend).toBe("squirewright");

      const listener = await listenBroker(sockPath, broker);
      cleanups.push(async () => {
        await listener.close();
        await broker.shutdown();
      });

      const client = await BrokerClient.connect(sockPath);
      cleanups.push(async () => client.close());

      const opened = (await client.call("open", { serviceUrl: srv.origin })) as {
        sessionId?: string;
      };
      expect(opened.sessionId).toBeTruthy();
      expect(createdDriver).not.toBeNull();

      // 1. Call `page.observe` with `{ mode: "ax" }` through real BrokerClient -> OperatorBroker -> ReplBrokerBridge!
      sentMethods.length = 0;
      const axRes = (await client.call("rpc", {
        rpcVersion: 1,
        sessionId: opened.sessionId!,
        method: "page.observe",
        params: { mode: "ax" },
      })) as { ok: boolean; result: { elements: Array<{ id: string | null }> } };
      expect(axRes.ok).toBe(true);
      expect(sentMethods).not.toContain("DOMSnapshot.captureSnapshot");
      expect(sentMethods).not.toContain("DOMDebugger.getEventListeners");
      expect(sentMethods).not.toContain("Runtime.enable");
      expect(sentMethods).toContain("Accessibility.getFullAXTree");
      const axElements = axRes.result.elements;
      expect(axElements.some((e) => e.id === "semantic-btn")).toBe(true);

      // 2. Call `page.observe` with `{ mode: "full" }` -> runs DOMSnapshot + DOMDebugger.getEventListeners (still zero Runtime.enable).
      sentMethods.length = 0;
      const fullRes = (await client.call("rpc", {
        rpcVersion: 1,
        sessionId: opened.sessionId!,
        method: "page.observe",
        params: { mode: "full" },
      })) as { ok: boolean; result: { elements: Array<{ id: string | null }> } };
      expect(fullRes.ok).toBe(true);
      expect(sentMethods).toContain("DOMSnapshot.captureSnapshot");
      expect(sentMethods).toContain("DOMDebugger.getEventListeners");
      expect(sentMethods).not.toContain("Runtime.enable");
      const fullElements = fullRes.result.elements;
      expect(fullElements.some((e) => e.id === "js-listener-div")).toBe(true);

      await client.call("close", {
        sessionId: opened.sessionId!,
        args: { session_id: opened.sessionId! },
      });
    });

    it("handles Tier-1 local CAPTCHA checkbox solve and escalates cleanly to needs_owner_action on hard wall", async () => {
      const srv = await startServer((req, res) => {
        if (req.url === "/turnstile-checkbox") {
          res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
            <html><body style="margin:0;padding:8px;">
              <label style="display:inline-flex;align-items:center;gap:8px;cursor:pointer;">
                <input id="ts-cb" type="checkbox" style="width:24px;height:24px" />
                <span>Verify you are human</span>
              </label>
              <input type="hidden" name="cf-turnstile-response" id="tok" value="" />
              <script>
                document.getElementById("ts-cb").addEventListener("change", () => {
                  document.getElementById("tok").value = "synthetic-turnstile-token-ok";
                  document.body.dataset.captchaSolved = "true";
                });
              </script>
            </body></html>`);
          return;
        }
        if (req.url === "/hard-wall") {
          res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
            <html><body>
              <div id="grid">Select all traffic lights</div>
            </body></html>`);
          return;
        }
        if (req.url === "/page-checkbox") {
          res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
            <html><body>
              <iframe src="/turnstile-checkbox" width="300" height="80"></iframe>
            </body></html>`);
          return;
        }
        res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
          <html><body>
            <iframe src="/hard-wall" width="320" height="320"></iframe>
          </body></html>`);
      });
      cleanups.push(() => srv.close());

      const h = await createHarness("squirewright");
      const sw = h.squirewright!;
      const p0 = await sw.currentPage();

      const syntheticClassify = (url: string) => {
        if (url.includes("/turnstile-checkbox")) {
          return { isCaptcha: true, checkboxKind: "turnstile" as const };
        }
        if (url.includes("/hard-wall")) {
          return { isCaptcha: true, checkboxKind: null };
        }
        return { isCaptcha: false, checkboxKind: null };
      };

      // 1. Light checkbox widget -> solved locally with human-cadence click, zero Runtime.enable.
      await sw.navigate(`${srv.origin}/page-checkbox`, p0.handle);
      const p1 = await sw.currentPage();
      const solved = await attemptTier1LocalCaptcha(sw, p1.handle, {
        classifyFrameUrl: syntheticClassify,
        verifyTimeoutMs: 2_000,
      });
      expect(solved.status).toBe("solved");
      if (solved.status === "solved") {
        expect(solved.kind).toBe("turnstile");
        expect(solved.attempts).toBe(1);
      }

      // 2. Hard visual/enterprise challenge wall -> immediate `needs_owner_action`, zero hang.
      await sw.navigate(`${srv.origin}/page-wall`, p1.handle);
      const p2 = await sw.currentPage();
      const escalated = await attemptTier1LocalCaptcha(sw, p2.handle, {
        classifyFrameUrl: syntheticClassify,
      });
      expect(escalated.status).toBe("needs_owner_action");
      if (escalated.status === "needs_owner_action") {
        expect(escalated.reason).toBe("captcha_challenge_wall");
        expect(escalated.attempts).toBe(0);
      }
    });

    it("composites opaque card masks onto PNG screenshots after card release", async () => {
      const srv = await startServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
          <html><body style="margin:0;padding:24px;background:#102040;">
            <input id="pan" autocomplete="cc-number"
                   style="width:260px;height:44px;font-size:20px;background:#ffffff;color:#000000;border:0;" />
          </body></html>`);
      });
      cleanups.push(() => srv.close());

      const h = await createHarness("squirewright");
      const sw = h.squirewright!;
      const p0 = await sw.currentPage();
      await sw.navigate(srv.origin, p0.handle);
      const p1 = await sw.currentPage();

      sw.registerCardValueOutputMask({ pan: "4111111111114242", cvv: "739" });
      await sw.type(
        { kind: "selector", selector: "#pan" },
        "4111111111114242",
        true,
        p1.handle,
      );

      const pngBase64 = await sw.screenshot(p1.handle);
      const pngBuf = Buffer.from(pngBase64, "base64");
      const { data, info } = await sharp(pngBuf)
        .raw()
        .toBuffer({ resolveWithObject: true });

      // Sample center of the input box (24 + 130 = 154, 24 + 22 = 46) — must be masked #e8e8e8 (232,232,232)!
      const sampleX = 154;
      const sampleY = 46;
      const offset = (sampleY * info.width + sampleX) * info.channels;
      expect(data[offset]).toBe(0xe8);
      expect(data[offset + 1]).toBe(0xe8);
      expect(data[offset + 2]).toBe(0xe8);
    });
  },
);
