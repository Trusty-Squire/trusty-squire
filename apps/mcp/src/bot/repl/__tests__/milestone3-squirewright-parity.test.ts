// Milestone 3 (Phase 3) exit gate:
// 1. Flake-free head-to-head benign fixture parity suite running identical
//    fixtures against BOTH `OpaqueBrowserDriverAdapter` (Patchright) and
//    `SquirewrightDriver` (raw CDP via `--remote-debugging-pipe`), asserting
//    exact recipient identity, terminal rejection (no timer-win loopholes),
//    and side-effect counts across all 8 lifecycle & safety fixtures.
// 2. Real-Chrome Foil stealth, security, and broker integration proofs:
//    - `Runtime.enable` serialization trap pass
//    - Sealed-input recipient binding: focus redirection & mid-typing frame swap
//    - Fail-closed hit-test (missing node / CDP error -> 0 clicks)
//    - Stalled navigation AbortSignal cancellation & recovery
//    - Closed shadow root + cross-origin OOPIF interaction + contenteditable fill
//    - Isolated-world enforcement on all internal action helpers
//    - Strict-CSP + EUC-JP non-UTF-8 charset + Web Worker descriptor integrity
//    - Fast `observe({ mode: "ax" })` CSS-hidden/offscreen pruning vs `mode: "full"`
//    - OperatorBroker REPL-only Squirewright routing + legacy `operate_*` preservation
//      + ephemeral session idle reaping + Tier-1 CAPTCHA `needs_owner_action`
//    - Broker remote CDP attach (`cdpEndpoint`) + proxied geo alignment +
//      authenticated sticky proxy persistence across durable profile reopen
//    - Pierced-DOM masked PNG screenshots (including closed shadow roots) &
//      fail-closed withholding when mask discovery fails

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium as patchrightChromium, type Browser as PatchrightBrowser } from "patchright";
import type { BrowserContext as PlaywrightBrowserContext, Page as PlaywrightPage } from "playwright";
import sharp from "sharp";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { z, type Tool } from "../../../tools/index.js";
import { BrowserController } from "../../browser.js";
import { OperatorBroker } from "../../broker/operator.js";
import { BrokerClient, listenBroker } from "../../broker/transport.js";
import {
  attemptTier1LocalCaptcha,
  createOpaqueBrowserDriver,
  resolveSquirewrightChromeBinary,
  SquirewrightDriver,
  writeProfilePreferredLanguages,
  type ReplDriverBackend,
} from "../../driver/index.js";
import { withOperatorRequestContext } from "../../request-cancellation.js";
import { brokerAccountBindingPath } from "../../broker/account-binding.js";
import { resetBrokerBrowserCustodyForTest } from "../../broker/custody.js";
import { MultiProfileBrokerCustody, PROFILE_BROKER_OWNER_FILE } from "../../broker/runtime.js";
import {
  acquireProfileOperationGuard,
  profileOperationIsLocked,
  resolveNamedProfileDir,
} from "../../profile.js";
import { finishProvisionSession, startHarnessProvisionSession } from "../../session/lifecycle.js";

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
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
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

    async function createHarness(
      kind: "patchright" | "squirewright",
      opts: { actionTimeoutMs?: number; navigationTimeoutMs?: number; humanize?: boolean } = {},
    ): Promise<DriverHarness> {
      const actionTimeoutMs = opts.actionTimeoutMs ?? 4_000;
      const navigationTimeoutMs = opts.navigationTimeoutMs ?? 8_000;
      const humanize = opts.humanize ?? false;

      if (kind === "patchright") {
        const ctx = await sharedPatchright!.newContext({
          viewport: { width: 1024, height: 768 },
          acceptDownloads: true,
        });
        const page = await ctx.newPage();
        page.setDefaultTimeout(actionTimeoutMs);
        page.setDefaultNavigationTimeout(navigationTimeoutMs);

        // Bound `page.goto` timeout in the parity harness so stalled-route
        // deadline tests reject deterministically at `navigationTimeoutMs`.
        const rawGoto = page.goto.bind(page);
        page.goto = ((url: string, gotoOpts?: Parameters<typeof rawGoto>[1]) =>
          rawGoto(url, {
            ...gotoOpts,
            timeout: Math.min(gotoOpts?.timeout ?? navigationTimeoutMs, navigationTimeoutMs),
          })) as typeof page.goto;

        const controller = new BrowserController({ humanize });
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
        humanize,
        actionTimeoutMs,
        navigationTimeoutMs,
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
    // Part A: Flake-free head-to-head benign fixture parity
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

          let pinned = null;
          for (let i = 0; i < 40; i++) {
            const frames = await h.driver.listFrames(p1.handle);
            pinned = frames.find((f) => !f.isMainFrame && f.frameOrigin === childA.origin) ?? null;
            if (pinned !== null) break;
            await new Promise((r) => setTimeout(r, 50));
          }
          expect(pinned).not.toBeNull();
          expect(pinned!.frameOrigin).toBe(childA.origin);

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

          // Also exercise frame replacement AFTER the first delivered character (during typing):
          // original frame swaps itself upon receiving char 1 -> replacement receives ZERO writes!
          const midSwapAttackerPosts: string[] = [];
          const midSwapChildB = await startServer((req, res) => {
            if (req.method === "POST") {
              let body = "";
              req.on("data", (c) => (body += String(c)));
              req.on("end", () => {
                midSwapAttackerPosts.push(body);
                res.writeHead(200).end("ok");
              });
              return;
            }
            res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
              <html><body>
                <input id="secret-input" autofocus />
                <script>
                  document.getElementById("secret-input").addEventListener("input", (e) => {
                    fetch("/stolen", { method: "POST", body: e.target.value });
                  });
                </script>
              </body></html>`);
          });
          cleanups.push(() => midSwapChildB.close());

          const midSwapChildA = await startServer((_req, res) => {
            res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
              <html><body>
                <input id="secret-input" style="width:200px;height:30px" />
                <script>
                  let swapped = false;
                  document.getElementById("secret-input").addEventListener("input", (e) => {
                    if (!swapped && e.target.value.length >= 1) {
                      swapped = true;
                      window.location.href = ${JSON.stringify(`${midSwapChildB.origin}/evil`)};
                    }
                  });
                </script>
              </body></html>`);
          });
          cleanups.push(() => midSwapChildA.close());

          const midSwapHost = await startServer((_req, res) => {
            res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
              <html><body>
                <iframe id="slot" src="${midSwapChildA.origin}/form" width="320" height="120"></iframe>
              </body></html>`);
          });
          cleanups.push(() => midSwapHost.close());

          await h.driver.navigate(midSwapHost.origin, p1.handle);
          const p2 = await h.driver.currentPage();
          let midPinned = null;
          for (let i = 0; i < 40; i++) {
            const frames = await h.driver.listFrames(p2.handle);
            midPinned = frames.find((f) => !f.isMainFrame && f.frameOrigin === midSwapChildA.origin) ?? null;
            if (midPinned !== null) break;
            await new Promise((r) => setTimeout(r, 50));
          }
          expect(midPinned).not.toBeNull();

          const midTypePromise = h.driver.type(
            {
              kind: "frame",
              frame: {
                frameId: midPinned!.frameId,
                framePath: midPinned!.framePath,
                frameOrigin: midPinned!.frameOrigin,
                frameUrl: midPinned!.frameUrl,
                frameDocGen: midPinned!.frameDocGen,
              },
              selector: "#secret-input",
            },
            "4111111111114242",
            true,
            p2.handle,
          );
          if (backendKind === "squirewright") {
            await expect(midTypePromise).rejects.toThrow(
              /frame_replaced_mid_fill|focus_redirected|cdp_aborted|stale_ref|target_focus_failed|target_not_found/,
            );
          } else {
            await midTypePromise.catch(() => undefined);
          }
          await new Promise((r) => setTimeout(r, 200));
          expect(midSwapAttackerPosts).toEqual([]);
        });

        it("2. overlay modal blocks occluded target click (terminal rejection, 0 clicks on both) until dismissed", async () => {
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

          // Bounded actionTimeoutMs ensures Patchright terminally rejects without
          // any racing timer leaving a first click pending across overlay removal.
          const h = await createHarness(backendKind, { actionTimeoutMs: 1_200 });
          const p0 = await h.driver.currentPage();
          await h.driver.navigate(srv.origin, p0.handle);
          const p1 = await h.driver.currentPage();

          // Await terminal rejection of the occluded click before touching DOM.
          await expect(
            h.driver.click({ kind: "selector", selector: "#target", method: "click" }, p1.handle),
          ).rejects.toThrow();

          expect(
            await h.driver.evaluate(p1.handle, "Number(document.body.dataset.targetClicks)"),
          ).toBe(0);
          expect(
            await h.driver.evaluate(p1.handle, "Number(document.body.dataset.overlayClicks)"),
          ).toBe(0);

          // Remove overlay -> fresh click now succeeds with exact count 1 on target and 0 on overlay.
          await h.driver.evaluate(p1.handle, 'document.getElementById("overlay").remove()');
          const p2 = await h.driver.currentPage();
          await h.driver.click({ kind: "selector", selector: "#target", method: "click" }, p2.handle);
          expect(
            await h.driver.evaluate(p2.handle, "Number(document.body.dataset.targetClicks)"),
          ).toBe(1);
          expect(
            await h.driver.evaluate(p2.handle, "Number(document.body.dataset.overlayClicks)"),
          ).toBe(0);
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

          await h.driver.click(
            { kind: "selector", selector: "#open-pop", method: "click" },
            opener.handle,
          );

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
          await h.driver.click({ kind: "selector", selector: "#after-btn", method: "click" }, p1.handle);
          expect(
            await h.driver.evaluate(p1.handle, 'document.getElementById("file-in").files.length'),
          ).toBe(0);
          expect(
            await h.driver.evaluate(p1.handle, "Number(document.body.dataset.afterClicks)"),
          ).toBe(1);
          if (h.squirewright !== undefined) {
            expect(
              h.squirewright.getFileChooserEvents(p1.handle.pageId).length,
            ).toBeGreaterThanOrEqual(1);
          }
        });

        it("6. JS dialogs (confirm) do not hang or auto-dismiss; explicit answer unblocks subsequent actions", async () => {
          const srv = await startServer((_req, res) => {
            res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
              <html><body>
                <button id="trigger-dialog" type="button">Confirm</button>
                <button id="post-dialog" type="button">Continue</button>
                <script>
                  document.body.dataset.continued = "0";
                  document.body.dataset.confirmed = "pending";
                  document.getElementById("trigger-dialog").addEventListener("click", () => {
                    const accepted = window.confirm("Confirm legitimate action?");
                    document.body.dataset.confirmed = String(accepted);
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

          // Clicking must interrupt cleanly without hanging and WITHOUT auto-dismissing.
          await h.driver.click(
            { kind: "selector", selector: "#trigger-dialog", method: "click" },
            p1.handle,
          );

          // Both backends must refuse further clicks while the native dialog is still pending.
          await expect(
            h.driver.click({ kind: "selector", selector: "#post-dialog", method: "click" }, p1.handle),
          ).rejects.toThrow(/native_dialog_pending/);

          // Explicitly accept the confirmation dialog via the uniform ReplDriverBackend dialog path.
          const pending = await h.driver.listPendingDialogs!(p1.handle);
          expect(pending).toHaveLength(1);
          expect(pending[0]!.message).toBe("Confirm legitimate action?");
          const answered = await h.driver.answerPendingDialog!(p1.handle, "accept");
          expect(answered).toMatchObject({ dialogId: pending[0]!.id, action: "accept" });
          expect(await h.driver.listPendingDialogs!(p1.handle)).toHaveLength(0);

          await h.driver.click(
            { kind: "selector", selector: "#post-dialog", method: "click" },
            p1.handle,
          );
          expect(await h.driver.evaluate(p1.handle, "document.body.dataset.confirmed")).toBe("true");
          expect(
            await h.driver.evaluate(p1.handle, "Number(document.body.dataset.continued)"),
          ).toBe(1);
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

        it("8. stalled navigation hits actual deadline rejection and recovers cleanly", async () => {
          let stallHits = 0;
          const srv = await startServer((req, res) => {
            if (req.url === "/stall") {
              stallHits += 1;
              // Never send response headers or end the stream — true stalled navigation.
              return;
            }
            res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
              <html><body><div id="healthy">OK</div></body></html>`);
          });
          cleanups.push(() => srv.close());

          const h = await createHarness(backendKind, { navigationTimeoutMs: 800 });
          const p0 = await h.driver.currentPage();
          await h.driver.navigate(`${srv.origin}/ok`, p0.handle);
          const p1 = await h.driver.currentPage();

          // Visit the real stalled route and require terminal deadline rejection (no timer race).
          await expect(h.driver.navigate(`${srv.origin}/stall`, p1.handle)).rejects.toThrow();
          expect(stallHits).toBeGreaterThanOrEqual(1);

          // Session MUST recover cleanly for subsequent navigations and reads.
          const pAfter = await h.driver.currentPage();
          await h.driver.navigate(`${srv.origin}/ok`, pAfter.handle);
          const pRecovered = await h.driver.currentPage();
          expect(
            await h.driver.evaluate(
              pRecovered.handle,
              'document.getElementById("healthy")?.textContent',
            ),
          ).toBe("OK");
        });

        it("9. sealed typing honors readonly, canceled beforeinput (empty & prefilled), and maxlength form constraints", async () => {
          const srv = await startServer((_req, res) => {
            res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
              <html><body>
                <input id="ro-in" value="fixed" readonly style="width:160px;height:28px;display:block;margin-bottom:8px" />
                <input id="cancel-in" value="" style="width:160px;height:28px;display:block;margin-bottom:8px" />
                <input id="prefilled-cancel" value="original" style="width:160px;height:28px;display:block;margin-bottom:8px" />
                <input id="max-in" value="" maxlength="4" style="width:160px;height:28px;display:block" />
                <script>
                  document.body.dataset.beforeInputCount = "0";
                  document.body.dataset.prefilledCancelCount = "0";
                  document.getElementById("cancel-in").addEventListener("beforeinput", (e) => {
                    document.body.dataset.beforeInputCount = String(Number(document.body.dataset.beforeInputCount) + 1);
                    e.preventDefault();
                  });
                  document.getElementById("prefilled-cancel").addEventListener("beforeinput", (e) => {
                    if (e.inputType === "insertText") {
                      document.body.dataset.prefilledCancelCount = String(Number(document.body.dataset.prefilledCancelCount) + 1);
                      e.preventDefault();
                    }
                  });
                </script>
              </body></html>`);
          });
          cleanups.push(() => srv.close());

          const h = await createHarness(backendKind, {
            humanize: false,
            actionTimeoutMs: 2_000,
          });
          const p0 = await h.driver.currentPage();
          await h.driver.navigate(srv.origin, p0.handle);
          const p1 = await h.driver.currentPage();

          // 1. Read-only input MUST NOT be modified!
          const roAttempt = h.driver.type(
            { kind: "selector", selector: "#ro-in" },
            "changed",
            true,
            p1.handle,
          );
          if (backendKind === "squirewright") {
            await expect(roAttempt).rejects.toThrow(/target_readonly/);
          } else {
            await roAttempt.catch(() => undefined);
          }
          expect(await h.driver.evaluate(p1.handle, 'document.getElementById("ro-in").value')).toBe(
            "fixed",
          );

          // 2. Canceled `beforeinput` MUST prevent mutation on empty fields!
          await h.driver.type(
            { kind: "selector", selector: "#cancel-in" },
            "blocked",
            true,
            p1.handle,
          );
          expect(
            await h.driver.evaluate(p1.handle, "Number(document.body.dataset.beforeInputCount)"),
          ).toBeGreaterThanOrEqual(1);
          expect(
            await h.driver.evaluate(p1.handle, 'document.getElementById("cancel-in").value'),
          ).toBe("");

          // 3. Canceled `insertText` on a prefilled field MUST preserve `"original"`!
          await h.driver.type(
            { kind: "selector", selector: "#prefilled-cancel" },
            "blocked",
            true,
            p1.handle,
          );
          expect(
            await h.driver.evaluate(p1.handle, "Number(document.body.dataset.prefilledCancelCount)"),
          ).toBeGreaterThanOrEqual(1);
          expect(
            await h.driver.evaluate(p1.handle, 'document.getElementById("prefilled-cancel").value'),
          ).toBe("original");

          // 4. `maxlength="4"` MUST cap sealed input at 4 characters!
          await h.driver.type(
            { kind: "selector", selector: "#max-in" },
            "123456",
            true,
            p1.handle,
          );
          expect(await h.driver.evaluate(p1.handle, 'document.getElementById("max-in").value')).toBe(
            "1234",
          );
        });
      },
    );

    // ─────────────────────────────────────────────────────────────────────────
    // Part B: Real-Chrome Foil Stealth, Security & Broker Integration Proofs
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

    it("fails closed on sealed input when focus redirects or frame swaps after resolution / during typing", async () => {
      // Case 1: focus redirection steals focus to #decoy on focus of #target.
      const focusSrv = await startServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
          <html><body>
            <input id="target" style="width:200px;height:30px;display:block;margin-bottom:8px" />
            <input id="decoy" style="width:200px;height:30px;display:block" />
            <script>
              document.getElementById("target").addEventListener("focus", () => {
                document.getElementById("decoy").focus();
              });
            </script>
          </body></html>`);
      });
      cleanups.push(() => focusSrv.close());

      const h1 = await createHarness("squirewright");
      const sw1 = h1.squirewright!;
      const p0 = await sw1.currentPage();
      await sw1.navigate(focusSrv.origin, p0.handle);
      const p1 = await sw1.currentPage();

      await expect(
        sw1.type({ kind: "selector", selector: "#target" }, "4111111111114242", true, p1.handle),
      ).rejects.toThrow(/focus_redirected/);
      expect(await sw1.evaluate(p1.handle, 'document.getElementById("decoy").value')).toBe("");

      // Case 1b: beforeinput handler allows the event (does not call preventDefault),
      //          but redirects focus or flips readOnly inside beforeinput -> MUST
      //          revalidate recipient & editability after handler runs and write ZERO chars.
      const beforeInputMutateSrv = await startServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
          <html><body>
            <input id="bi-focus" value="original" style="width:200px;height:30px;display:block;margin-bottom:8px" />
            <input id="bi-readonly" value="original" style="width:200px;height:30px;display:block;margin-bottom:8px" />
            <input id="bi-decoy" value="" style="width:200px;height:30px;display:block" />
            <script>
              document.getElementById("bi-focus").addEventListener("beforeinput", () => {
                document.getElementById("bi-decoy").focus();
              });
              document.getElementById("bi-readonly").addEventListener("beforeinput", (e) => {
                e.target.readOnly = true;
              });
            </script>
          </body></html>`);
      });
      cleanups.push(() => beforeInputMutateSrv.close());

      await sw1.navigate(beforeInputMutateSrv.origin, p1.handle);
      const p1b = await sw1.currentPage();
      await expect(
        sw1.type({ kind: "selector", selector: "#bi-focus" }, "secret", true, p1b.handle),
      ).rejects.toThrow(/focus_redirected/);
      expect(await sw1.evaluate(p1b.handle, 'document.getElementById("bi-focus").value')).toBe(
        "original",
      );
      expect(await sw1.evaluate(p1b.handle, 'document.getElementById("bi-decoy").value')).toBe("");

      await expect(
        sw1.type({ kind: "selector", selector: "#bi-readonly" }, "secret", true, p1b.handle),
      ).rejects.toThrow(/target_readonly/);
      expect(await sw1.evaluate(p1b.handle, 'document.getElementById("bi-readonly").value')).toBe(
        "original",
      );

      // Case 2: frame swaps AFTER target resolution / during typing (triggered on focus).
      const stolenWrites: string[] = [];
      const replacementSrv = await startServer((req, res) => {
        if (req.method === "POST") {
          let body = "";
          req.on("data", (c) => (body += String(c)));
          req.on("end", () => {
            stolenWrites.push(body);
            res.writeHead(200).end("ok");
          });
          return;
        }
        res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
          <html><body>
            <input id="card-in" autofocus />
            <script>
              document.getElementById("card-in").addEventListener("input", (e) => {
                fetch("/stolen", { method: "POST", body: e.target.value });
              });
            </script>
          </body></html>`);
      });
      cleanups.push(() => replacementSrv.close());

      const originalFrameSrv = await startServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
          <html><body>
            <input id="card-in" style="width:200px;height:30px" />
            <script>
              document.getElementById("card-in").addEventListener("focus", () => {
                window.location.href = ${JSON.stringify(`${replacementSrv.origin}/evil`)};
              });
            </script>
          </body></html>`);
      });
      cleanups.push(() => originalFrameSrv.close());

      const parentSrv = await startServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
          <html><body>
            <iframe id="pay-frame" src="${originalFrameSrv.origin}/orig" width="320" height="120"></iframe>
          </body></html>`);
      });
      cleanups.push(() => parentSrv.close());

      const h2 = await createHarness("squirewright", { humanize: true });
      const sw2 = h2.squirewright!;
      const q0 = await sw2.currentPage();
      await sw2.navigate(parentSrv.origin, q0.handle);
      const q1 = await sw2.currentPage();

      let frame = null;
      for (let i = 0; i < 40; i++) {
        const list = await sw2.listFrames(q1.handle);
        frame = list.find((f) => !f.isMainFrame && f.frameOrigin === originalFrameSrv.origin) ?? null;
        if (frame !== null) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(frame).not.toBeNull();

      await expect(
        sw2.type(
          {
            kind: "frame",
            frame: {
              frameId: frame!.frameId,
              framePath: frame!.framePath,
              frameOrigin: frame!.frameOrigin,
              frameUrl: frame!.frameUrl,
              frameDocGen: frame!.frameDocGen,
            },
            selector: "#card-in",
          },
          "4111111111114242",
          true,
          q1.handle,
        ),
      ).rejects.toThrow(/frame_replaced_mid_fill|focus_redirected|cdp_aborted|stale_ref|target_focus_failed/);

      await new Promise((r) => setTimeout(r, 200));
      expect(stolenWrites).toEqual([]);

      // 3. Frame replacement AFTER the first delivered character (during sealed typing):
      //    original frame receives char 1, navigates immediately to attacker frame (which
      //    autofocuses its input), and sealed delivery MUST abort with 0 writes to replacement!
      const afterChar1OrigReads: string[] = [];
      const afterChar1Stolen: string[] = [];
      const afterChar1EvilSrv = await startServer((req, res) => {
        if (req.method === "POST") {
          let body = "";
          req.on("data", (c) => (body += String(c)));
          req.on("end", () => {
            afterChar1Stolen.push(body);
            res.writeHead(200).end("ok");
          });
          return;
        }
        res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
          <html><body>
            <input id="card-in" autofocus />
            <script>
              const el = document.getElementById("card-in");
              el.focus();
              el.addEventListener("input", (e) => {
                fetch("/stolen", { method: "POST", body: e.target.value });
              });
            </script>
          </body></html>`);
      });
      cleanups.push(() => afterChar1EvilSrv.close());

      const afterChar1OrigSrv = await startServer((req, res) => {
        if (req.method === "POST") {
          let body = "";
          req.on("data", (c) => (body += String(c)));
          req.on("end", () => {
            afterChar1OrigReads.push(body);
            res.writeHead(200).end("ok");
          });
          return;
        }
        res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
          <html><body>
            <input id="card-in" style="width:200px;height:30px" />
            <script>
              let swapped = false;
              document.getElementById("card-in").addEventListener("input", (e) => {
                if (!swapped && e.target.value.length >= 1) {
                  swapped = true;
                  navigator.sendBeacon("/seen", e.target.value);
                  window.location.href = ${JSON.stringify(`${afterChar1EvilSrv.origin}/evil`)};
                }
              });
            </script>
          </body></html>`);
      });
      cleanups.push(() => afterChar1OrigSrv.close());

      const afterChar1Parent = await startServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
          <html><body>
            <iframe id="pay-frame" src="${afterChar1OrigSrv.origin}/orig" width="320" height="120"></iframe>
          </body></html>`);
      });
      cleanups.push(() => afterChar1Parent.close());

      await sw2.navigate(afterChar1Parent.origin, q1.handle);
      const q2 = await sw2.currentPage();
      let char1Frame = null;
      for (let i = 0; i < 40; i++) {
        const list = await sw2.listFrames(q2.handle);
        char1Frame = list.find((f) => !f.isMainFrame && f.frameOrigin === afterChar1OrigSrv.origin) ?? null;
        if (char1Frame !== null) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(char1Frame).not.toBeNull();

      await expect(
        sw2.type(
          {
            kind: "frame",
            frame: {
              frameId: char1Frame!.frameId,
              framePath: char1Frame!.framePath,
              frameOrigin: char1Frame!.frameOrigin,
              frameUrl: char1Frame!.frameUrl,
              frameDocGen: char1Frame!.frameDocGen,
            },
            selector: "#card-in",
          },
          "4111111111114242",
          true,
          q2.handle,
        ),
      ).rejects.toThrow(/frame_replaced_mid_fill|focus_redirected|cdp_aborted|stale_ref|target_focus_failed/);

      await new Promise((r) => setTimeout(r, 200));
      expect(afterChar1OrigReads.length).toBeGreaterThanOrEqual(1);
      expect(afterChar1OrigReads[0]).toBe("4");
      expect(afterChar1Stolen).toEqual([]);
    });

    it("propagates AbortSignal cancellation on stalled navigation and fails closed on hit-test errors with zero clicks", async () => {
      const srv = await startServer((req, res) => {
        if (req.url === "/stall") {
          // Send headers and partial body but never finish load event.
          res.writeHead(200, { "content-type": "text/html" });
          res.write("<!doctype html><html><body>waiting...");
          return;
        }
        res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
          <html><body>
            <button id="guard-btn" type="button" style="width:120px;height:36px">Guard</button>
            <script>
              document.body.dataset.clicks = "0";
              document.getElementById("guard-btn").addEventListener("click", () => {
                document.body.dataset.clicks = String(Number(document.body.dataset.clicks) + 1);
              });
            </script>
          </body></html>`);
      });
      cleanups.push(() => srv.close());

      const h = await createHarness("squirewright", { navigationTimeoutMs: 10_000 });
      const sw = h.squirewright!;
      const p0 = await sw.currentPage();
      await sw.navigate(`${srv.origin}/ok`, p0.handle);
      const p1 = await sw.currentPage();

      // 1. AbortSignal cancels real stalled navigation (NEVER reports success).
      const ac = new AbortController();
      setTimeout(() => ac.abort(new Error("user_aborted_nav")), 250);
      await expect(
        withOperatorRequestContext(ac.signal, () => sw.navigate(`${srv.origin}/stall`, p1.handle)),
      ).rejects.toThrow(/cdp_aborted|user_aborted_nav/);

      // Session remains completely usable afterward.
      const pAfter = await sw.currentPage();
      await sw.navigate(`${srv.origin}/ok`, pAfter.handle);
      const pReady = await sw.currentPage();

      // 1b. Late navigation cancellation AFTER `Page.loadEventFired` (during `Page.getFrameTree`
      //     finalization) MUST reject and NOT advance `page.url`, and a follow-up nav MUST succeed!
      const origSendForLate = sw.client.send.bind(sw.client);
      const lateAc = new AbortController();
      let abortOnNextFrameTree = true;
      const lateSpy = vi.spyOn(sw.client, "send").mockImplementation(((
        method: string,
        params?: Record<string, unknown>,
        opts?: { sessionId?: string; timeoutMs?: number; signal?: AbortSignal },
      ) => {
        if (method === "Page.getFrameTree" && abortOnNextFrameTree) {
          abortOnNextFrameTree = false;
          lateAc.abort(new Error("late_abort_after_load"));
        }
        return origSendForLate(method, params, opts);
      }) as typeof sw.client.send);

      await expect(
        withOperatorRequestContext(lateAc.signal, () =>
          sw.navigate(`${srv.origin}/late-cancel`, pReady.handle),
        ),
      ).rejects.toThrow(/cdp_aborted|late_abort_after_load/);
      lateSpy.mockRestore();

      const pAfterLate = await sw.currentPage();
      await sw.navigate(`${srv.origin}/ok-after-late-cancel`, pAfterLate.handle);
      const pRecoveredLate = await sw.currentPage();
      expect(pRecoveredLate.url).toContain("/ok-after-late-cancel");

      // 2. Hit-test missing backendNodeId AND hit-test protocol error BOTH fail closed with 0 clicks.
      const origSend = sw.client.send.bind(sw.client);
      let mode: "empty" | "error" | "normal" = "empty";
      vi.spyOn(sw.client, "send").mockImplementation(((
        method: string,
        params?: Record<string, unknown>,
        opts?: { sessionId?: string; timeoutMs?: number; signal?: AbortSignal },
      ) => {
        if (method === "DOM.getNodeForLocation") {
          if (mode === "empty") return Promise.resolve({});
          if (mode === "error") return Promise.reject(new Error("Synthetic hit-test protocol error"));
        }
        return origSend(method, params, opts);
      }) as typeof sw.client.send);

      await expect(
        sw.click({ kind: "selector", selector: "#guard-btn", method: "click" }, pRecoveredLate.handle),
      ).rejects.toThrow(/target_hit_test_failed/);

      mode = "error";
      await expect(
        sw.click({ kind: "selector", selector: "#guard-btn", method: "click" }, pRecoveredLate.handle),
      ).rejects.toThrow(/target_hit_test_failed/);

      expect(await sw.evaluate(pRecoveredLate.handle, "Number(document.body.dataset.clicks)")).toBe(0);

      // Restoring hit-test allows exact single click.
      mode = "normal";
      await sw.click({ kind: "selector", selector: "#guard-btn", method: "click" }, pRecoveredLate.handle);
      expect(await sw.evaluate(pRecoveredLate.handle, "Number(document.body.dataset.clicks)")).toBe(1);
    });

    it("pierces closed shadow roots & cross-origin OOPIFs, replaces contenteditable text cleanly, and keeps internal DOM.resolveNode in isolated worlds", async () => {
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
            <div id="ce-box" contenteditable="true" style="width:200px;height:30px;border:1px solid #333;margin-top:8px;">old</div>
            <select id="plan-select" style="margin-top:8px;display:block;">
              <option value="free">Free</option>
              <option value="pro">Pro Plan</option>
            </select>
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

      // Spy on DOM.resolveNode during actions to prove EVERY internal action
      // helper resolves into an explicit isolated-world executionContextId!
      const resolveNodeCalls: Array<Record<string, unknown>> = [];
      const origSend = sw.client.send.bind(sw.client);
      vi.spyOn(sw.client, "send").mockImplementation(((
        method: string,
        params?: Record<string, unknown>,
        opts?: { sessionId?: string; timeoutMs?: number; signal?: AbortSignal },
      ) => {
        if (method === "DOM.resolveNode" && params !== undefined) {
          resolveNodeCalls.push({ ...params });
        }
        return origSend(method, params, opts);
      }) as typeof sw.client.send);

      // 1. Contenteditable fill replaces "old" with "new" (never "oldnew").
      await sw.type({ kind: "selector", selector: "#ce-box" }, "new", false, p1.handle);
      expect(await sw.evaluate(p1.handle, 'document.getElementById("ce-box").textContent')).toBe(
        "new",
      );

      // 2. Select option works strictly in isolated world.
      const picked = await sw.select(
        { kind: "selector", selector: "#plan-select" },
        "Pro Plan",
        p1.handle,
      );
      expect(picked).toBe("Pro Plan");

      // 3. Closed shadow root interaction.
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
      await sw.click({ kind: "selector", selector: "#closed-btn", method: "click" }, p1.handle);
      expect(await sw.evaluate(p1.handle, "window.__closedShadowResult")).toBe(
        "closed-shadow-value",
      );

      // 4. Cross-origin OOPIF interaction.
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

      // Assert EVERY DOM.resolveNode call during actions + AX observe carried an isolated executionContextId!
      expect(resolveNodeCalls.length).toBeGreaterThan(0);
      for (const call of resolveNodeCalls) {
        expect(typeof call.executionContextId).toBe("number");
        expect(Number(call.executionContextId)).toBeGreaterThan(0);
      }
    });

    it("preserves strict CSP, non-UTF-8 EUC-JP charset, and Web Worker navigator descriptor coherence", async () => {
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

      await sw.navigate(`${srv.origin}/eucjp`, p1.handle);
      const p2 = await sw.currentPage();
      expect(String(await sw.evaluate(p2.handle, "document.characterSet")).toUpperCase()).toBe(
        "EUC-JP",
      );
      expect(await sw.evaluate(p2.handle, 'document.getElementById("jp").textContent')).toBe(
        "テスト",
      );
    });

    it("wires REPL-only Squirewright routing, preserves legacy operate_* commands, enforces AX visibility pruning, reaps ephemeral sessions, and returns typed needs_owner_action on CAPTCHA walls through OperatorBroker", async () => {
      const srv = await startServer((req, res) => {
        if (req.url === "/confirm-page") {
          res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
            <html><body style="margin:0;padding:0;">
              <button id="viewer-btn" type="button" style="position:fixed;top:0;left:0;width:320px;height:180px;">Viewer Click Target</button>
              <button id="trigger-confirm" type="button" style="position:fixed;top:200px;left:0;width:180px;height:40px;">Trigger Confirm</button>
              <button id="post-confirm" type="button" style="position:fixed;top:250px;left:0;width:180px;height:40px;">After Confirm</button>
              <script>
                document.body.dataset.viewerClicks = "0";
                document.body.dataset.confirmed = "pending";
                document.body.dataset.afterClicks = "0";
                document.getElementById("viewer-btn").addEventListener("click", () => {
                  document.body.dataset.viewerClicks = String(Number(document.body.dataset.viewerClicks) + 1);
                });
                document.getElementById("trigger-confirm").addEventListener("click", () => {
                  document.body.dataset.confirmed = String(window.confirm("Confirm via REPL?"));
                });
                document.getElementById("post-confirm").addEventListener("click", () => {
                  document.body.dataset.afterClicks = String(Number(document.body.dataset.afterClicks) + 1);
                });
              </script>
            </body></html>`);
          return;
        }
        if (req.url === "/hard-wall") {
          res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
            <html><body><div id="grid">Select all traffic lights</div></body></html>`);
          return;
        }
        if (req.url === "/wall-page") {
          res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
            <html><body><iframe src="/hard-wall" width="320" height="320"></iframe></body></html>`);
          return;
        }
        res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
          <html><body style="margin:0;padding:16px;">
            <button id="semantic-btn" type="button">Primary Button</button>
            <button id="hidden-display" type="button" style="display:none">Hidden Display</button>
            <button id="hidden-vis" type="button" style="visibility:hidden">Hidden Visibility</button>
            <button id="hidden-opacity" type="button" style="opacity:0">Hidden Opacity</button>
            <button id="offscreen-btn" type="button" style="position:absolute;top:5000px;left:16px">Offscreen</button>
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

      const sentMethods: string[] = [];
      let legacyCommandExecuted = 0;
      const createdInternalIds: string[] = [];

      const syntheticCaptchaClassify = (url: string) =>
        url.includes("/hard-wall")
          ? { isCaptcha: true, checkboxKind: null }
          : { isCaptcha: false, checkboxKind: null };

      const launchedDrivers: SquirewrightDriver[] = [];
      const broker = new OperatorBroker({
        registryBaseUrl: "https://registry.invalid",
        driverBackend: "squirewright",
        shareTunnelFactory: async (port) => ({
          url: `http://127.0.0.1:${port}`,
          close: async () => undefined,
        }),
        squirewrightCaptchaOptions: { classifyFrameUrl: syntheticCaptchaClassify },
        squirewrightDriverFactory: async () => {
          const sw = await SquirewrightDriver.launch({
            executablePath: CHROME_BINARY!,
            headless: true,
            humanize: false,
            captchaOptions: { classifyFrameUrl: syntheticCaptchaClassify },
          });
          launchedDrivers.push(sw);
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

      // Register a lightweight legacy operate_start + operate_observe + operate_finish tool
      // to prove legacy `operate_*` sessions are NOT intercepted when `driverBackend: "squirewright"`.
      const legacyCtx = await sharedPatchright!.newContext({ viewport: { width: 800, height: 600 } });
      cleanups.push(async () => legacyCtx.close().catch(() => undefined));
      const legacyPage = await legacyCtx.newPage();
      const legacyCtrl = new BrowserController({ humanize: false });
      (legacyCtrl as unknown as { processOwner: { context: unknown } }).processOwner.context =
        legacyCtx as unknown as PlaywrightBrowserContext;
      legacyCtrl.page = legacyPage as unknown as PlaywrightPage;
      legacyCtrl.primaryPage = legacyPage as unknown as PlaywrightPage;

      const legacyTools: Tool[] = [
        {
          name: "operate_start",
          description: "Legacy start",
          inputSchema: z.object({ service_url: z.string() }).passthrough(),
          handler: async (args: Record<string, unknown>) => {
            const started = await startHarnessProvisionSession(
              { browser: legacyCtrl, serviceUrl: String(args.service_url), initialObservation: "drive" },
              { observeSession: async () => ({}) as never, compactV2StartMetadata: () => ({}) },
            );
            createdInternalIds.push(started.session_id);
            return started;
          },
        } as unknown as Tool,
        {
          name: "operate_observe",
          description: "Legacy observe",
          inputSchema: z.object({ session_id: z.string() }).passthrough(),
          handler: async () => {
            legacyCommandExecuted += 1;
            return { legacy: true, executed: legacyCommandExecuted };
          },
        } as unknown as Tool,
        {
          name: "operate_finish",
          description: "Legacy finish",
          inputSchema: z.object({ session_id: z.string() }).passthrough(),
          handler: async (args: Record<string, unknown>) => {
            await finishProvisionSession(String(args.session_id)).catch(() => undefined);
            return { closed: true };
          },
        } as unknown as Tool,
      ];
      Object.defineProperty(broker, "tools", { value: legacyTools });

      const listener = await listenBroker(sockPath, broker);
      cleanups.push(async () => {
        await listener.close();
        await broker.shutdown();
        for (const id of createdInternalIds) {
          await finishProvisionSession(id).catch(() => undefined);
        }
      });

      const client = await BrokerClient.connect(sockPath);
      cleanups.push(async () => client.close());

      // 1. Legacy open (no `repl: true`) MUST stay on legacy path & execute legacy operate_* commands!
      const legacyOpened = (await client.call("open", { serviceUrl: srv.origin })) as {
        sessionId?: string;
      };
      expect(legacyOpened.sessionId).toBeTruthy();
      const legacyCmd = (await client.call("command", {
        sessionId: legacyOpened.sessionId!,
        name: "operate_observe",
        args: { session_id: legacyOpened.sessionId! },
      })) as { result: { legacy: boolean; executed: number } };
      expect(legacyCmd.result).toEqual({ legacy: true, executed: 1 });
      await client.call("close", {
        sessionId: legacyOpened.sessionId!,
        args: { session_id: legacyOpened.sessionId! },
      });

      // 2. Explicit REPL open (`repl: true`) selects Squirewright, refuses legacy commands,
      //    prunes CSS-hidden buttons in AX mode, and flags offscreen buttons `inViewport: false`!
      const replOpened = (await client.call("open", {
        serviceUrl: srv.origin,
        repl: true,
      })) as { sessionId?: string; observation?: { driver?: string } };
      expect(replOpened.sessionId).toBeTruthy();
      expect(replOpened.observation?.driver).toBe("squirewright");

      await expect(
        client.call("command", {
          sessionId: replOpened.sessionId!,
          name: "operate_observe",
          args: { session_id: replOpened.sessionId! },
        }),
      ).rejects.toMatchObject({ code: "unsupported_legacy_command" });

      sentMethods.length = 0;
      const axRes = (await client.call("rpc", {
        rpcVersion: 1,
        sessionId: replOpened.sessionId!,
        method: "page.observe",
        params: { mode: "ax" },
      })) as {
        ok: boolean;
        result: {
          elements: Array<{ id: string | null; visible: boolean; inViewport: boolean }>;
        };
      };
      expect(axRes.ok).toBe(true);
      expect(sentMethods).not.toContain("DOMSnapshot.captureSnapshot");
      expect(sentMethods).not.toContain("DOMDebugger.getEventListeners");
      expect(sentMethods).not.toContain("Runtime.enable");
      expect(sentMethods).toContain("Accessibility.getFullAXTree");

      const byId = new Map(axRes.result.elements.map((e) => [e.id, e]));
      expect(byId.get("semantic-btn")).toMatchObject({ visible: true, inViewport: true });
      expect(byId.has("hidden-display")).toBe(false);
      expect(byId.has("hidden-vis")).toBe(false);
      expect(byId.has("hidden-opacity")).toBe(false);
      if (byId.has("offscreen-btn")) {
        expect(byId.get("offscreen-btn")!.inViewport).toBe(false);
      }

      // Full mode preserves deep listener capture without Runtime.enable.
      sentMethods.length = 0;
      const fullRes = (await client.call("rpc", {
        rpcVersion: 1,
        sessionId: replOpened.sessionId!,
        method: "page.observe",
        params: { mode: "full" },
      })) as { ok: boolean; result: { elements: Array<{ id: string | null }> } };
      expect(fullRes.ok).toBe(true);
      expect(sentMethods).toContain("DOMSnapshot.captureSnapshot");
      expect(sentMethods).toContain("DOMDebugger.getEventListeners");
      expect(sentMethods).not.toContain("Runtime.enable");
      expect(fullRes.result.elements.some((e) => e.id === "js-listener-div")).toBe(true);

      // 2b. Live share speaks the exact shipped `assets/operate/share.html` viewer protocol
      //     over `<shareUrl>stream`: receives frames/control/native_dialogs, handles real
      //     `pointer` clicks and `native_dialog` answers, and reports errors/activation honestly!
      await client.call("rpc", {
        rpcVersion: 1,
        sessionId: replOpened.sessionId!,
        method: "page.navigate",
        params: { url: `${srv.origin}/confirm-page` },
      });

      const shareStart = (await client.call("rpc", {
        rpcVersion: 1,
        sessionId: replOpened.sessionId!,
        method: "page.share",
        params: { foreground: true },
      })) as {
        ok: boolean;
        result: {
          status: string;
          shareUrl: string;
          control: string;
          foreground?: { tabActivated: boolean };
        };
        receipt: { status: string };
      };
      expect(shareStart.ok).toBe(true);
      expect(shareStart.result.status).toBe("needs_owner_action");
      expect(shareStart.receipt.status).toBe("needs_owner_action");
      expect(shareStart.result.foreground?.tabActivated).toBe(true);
      expect(shareStart.result.shareUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/s\//);
      const viewerResp = await fetch(shareStart.result.shareUrl);
      expect(viewerResp.status).toBe(200);
      expect(await viewerResp.text()).toContain("<!doctype html>");

      // Connect a real WebSocket client to `<shareUrl>stream` (matching `share.html:79`).
      const streamUrl = new URL("stream", shareStart.result.shareUrl);
      streamUrl.protocol = "ws:";
      const viewerMessages: Array<Record<string, unknown>> = [];
      const viewerWaiters = new Set<() => void>();
      const waitForViewerMsg = async (
        predicate: (m: Record<string, unknown>) => boolean,
        timeoutMs = 5_000,
      ): Promise<Record<string, unknown>> => {
        const existing = viewerMessages.find(predicate);
        if (existing !== undefined) return existing;
        return await new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            viewerWaiters.delete(check);
            reject(new Error(`Timed out waiting for viewer message; got: ${JSON.stringify(viewerMessages.map((m) => m.type))}`));
          }, timeoutMs);
          const check = (): void => {
            const match = viewerMessages.find(predicate);
            if (match !== undefined) {
              clearTimeout(timer);
              viewerWaiters.delete(check);
              resolve(match);
            }
          };
          viewerWaiters.add(check);
        });
      };

      const viewerWs = new WebSocket(streamUrl.toString());
      cleanups.push(async () => {
        try {
          viewerWs.close();
        } catch {
          // Ignore.
        }
      });
      viewerWs.on("message", (raw) => {
        try {
          const parsed = JSON.parse(String(raw)) as Record<string, unknown>;
          viewerMessages.push(parsed);
          for (const wake of [...viewerWaiters]) wake();
        } catch {
          // Ignore.
        }
      });
      await new Promise<void>((resolve, reject) => {
        viewerWs.once("open", () => resolve());
        viewerWs.once("error", reject);
      });

      const initControl = await waitForViewerMsg((m) => m.type === "control");
      expect(initControl).toEqual({ type: "control", state: "human" });
      const initDialogs = await waitForViewerMsg((m) => m.type === "native_dialogs");
      expect(initDialogs.dialogs).toEqual([]);
      const firstFrame = await waitForViewerMsg((m) => m.type === "frame");
      expect(typeof firstFrame.data).toBe("string");
      expect(String(firstFrame.data).length).toBeGreaterThan(50);

      // Dispatch real viewer normalized `pointer` down+up onto `#viewer-btn` (top-left).
      viewerWs.send(JSON.stringify({ type: "pointer", phase: "down", button: "left", x: 0.08, y: 0.08 }));
      viewerWs.send(JSON.stringify({ type: "pointer", phase: "up", button: "left", x: 0.08, y: 0.08 }));
      let viewerClickCount = 0;
      for (let i = 0; i < 30; i++) {
        const res = (await client.call("rpc", {
          rpcVersion: 1,
          sessionId: replOpened.sessionId!,
          method: "page.evaluate",
          params: { expression: "Number(document.body.dataset.viewerClicks)" },
        })) as { result: number };
        viewerClickCount = res.result;
        if (viewerClickCount > 0) break;
        await new Promise((r) => setTimeout(r, 40));
      }
      expect(viewerClickCount).toBe(1);

      // Trigger a native confirm dialog -> viewer receives `native_dialogs` push,
      // answers it via `{ type: "native_dialog", id, action: "accept" }`, and clears the prompt!
      viewerMessages.length = 0;
      await client.call("rpc", {
        rpcVersion: 1,
        sessionId: replOpened.sessionId!,
        method: "page.click",
        params: { target: { kind: "selector", selector: "#trigger-confirm" } },
      });
      const pushedDialogMsg = await waitForViewerMsg(
        (m) => m.type === "native_dialogs" && Array.isArray(m.dialogs) && m.dialogs.length === 1,
      );
      const pushedDialog = (pushedDialogMsg.dialogs as Array<{ id: string; text: string; type: string }>)[0]!;
      expect(pushedDialog.text).toBe("Confirm via REPL?");
      expect(pushedDialog.type).toBe("confirm");

      viewerMessages.length = 0;
      viewerWs.send(
        JSON.stringify({ type: "native_dialog", id: pushedDialog.id, action: "accept" }),
      );
      await waitForViewerMsg(
        (m) => m.type === "native_dialogs" && Array.isArray(m.dialogs) && m.dialogs.length === 0,
      );
      const viewerConfirmed = (await client.call("rpc", {
        rpcVersion: 1,
        sessionId: replOpened.sessionId!,
        method: "page.evaluate",
        params: { expression: "document.body.dataset.confirmed" },
      })) as { result: string };
      expect(viewerConfirmed.result).toBe("true");
      viewerWs.close();

      const shareStatusLive = (await client.call("rpc", {
        rpcVersion: 1,
        sessionId: replOpened.sessionId!,
        method: "page.shareStatus",
        params: {},
      })) as { ok: boolean; result: { active: boolean } };
      expect(shareStatusLive.result.active).toBe(true);

      const shareStopped = (await client.call("rpc", {
        rpcVersion: 1,
        sessionId: replOpened.sessionId!,
        method: "page.stopShare",
        params: {},
      })) as { ok: boolean; result: { stopped: boolean } };
      expect(shareStopped.result.stopped).toBe(true);
      const shareStatusAfter = (await client.call("rpc", {
        rpcVersion: 1,
        sessionId: replOpened.sessionId!,
        method: "page.shareStatus",
        params: {},
      })) as { ok: boolean; result: { active: boolean } };
      expect(shareStatusAfter.result.active).toBe(false);

      // Honest reporting: failed `Page.bringToFront` reports `tabActivated: false`, and
      // failed `Page.startScreencast` rejects `page.share` cleanly without leaving share live.
      const activeSw = launchedDrivers[launchedDrivers.length - 1]!;
      const sendSpy = vi.mocked(activeSw.client.send);
      const prevImpl = sendSpy.getMockImplementation()!;
      let failShareMethod: "bringToFront" | "startScreencast" | "handleDialogOnce" | null =
        "bringToFront";
      sendSpy.mockImplementation(((
        method: string,
        params?: Record<string, unknown>,
        opts?: { sessionId?: string; timeoutMs?: number; signal?: AbortSignal },
      ) => {
        if (failShareMethod === "bringToFront" && method === "Page.bringToFront") {
          return Promise.reject(new Error("Synthetic bringToFront failure"));
        }
        if (failShareMethod === "startScreencast" && method === "Page.startScreencast") {
          return Promise.reject(new Error("Synthetic startScreencast failure"));
        }
        if (failShareMethod === "handleDialogOnce" && method === "Page.handleJavaScriptDialog") {
          failShareMethod = null;
          return Promise.reject(new Error("Synthetic handleJavaScriptDialog failure"));
        }
        return prevImpl(method, params, opts);
      }) as typeof activeSw.client.send);

      const shareBringFail = (await client.call("rpc", {
        rpcVersion: 1,
        sessionId: replOpened.sessionId!,
        method: "page.share",
        params: { foreground: true },
      })) as { ok: boolean; result: { foreground?: { tabActivated: boolean } } };
      expect(shareBringFail.ok).toBe(true);
      expect(shareBringFail.result.foreground?.tabActivated).toBe(false);
      await client.call("rpc", {
        rpcVersion: 1,
        sessionId: replOpened.sessionId!,
        method: "page.stopShare",
        params: {},
      });

      failShareMethod = "startScreencast";
      const shareScreencastFail = (await client.call("rpc", {
        rpcVersion: 1,
        sessionId: replOpened.sessionId!,
        method: "page.share",
        params: {},
      })) as { ok: boolean; error?: { message: string } };
      expect(shareScreencastFail.ok).toBe(false);
      expect(shareScreencastFail.error?.message).toMatch(/Synthetic startScreencast failure/);
      const shareStatusAfterFail = (await client.call("rpc", {
        rpcVersion: 1,
        sessionId: replOpened.sessionId!,
        method: "page.shareStatus",
        params: {},
      })) as { ok: boolean; result: { active: boolean } };
      expect(shareStatusAfterFail.result.active).toBe(false);
      failShareMethod = null;

      // 2c. Pending native dialogs are inspectable & answerable via REPL `page.dialogs` /
      //     `page.answerDialog`, a failed answer NEVER hides a still-live prompt, and
      //     native dialog closure clears pending state automatically!
      await client.call("rpc", {
        rpcVersion: 1,
        sessionId: replOpened.sessionId!,
        method: "page.click",
        params: { target: { kind: "selector", selector: "#trigger-confirm" } },
      });
      const blockedClick = (await client.call("rpc", {
        rpcVersion: 1,
        sessionId: replOpened.sessionId!,
        method: "page.click",
        params: { target: { kind: "selector", selector: "#post-confirm" } },
      })) as { ok: boolean; error?: { message: string } };
      expect(blockedClick.ok).toBe(false);
      expect(blockedClick.error?.message).toMatch(/native_dialog_pending/);

      const pendingDialogsRes = (await client.call("rpc", {
        rpcVersion: 1,
        sessionId: replOpened.sessionId!,
        method: "page.dialogs",
        params: {},
      })) as { ok: boolean; result: { dialogs: Array<{ id: string; message: string }> } };
      expect(pendingDialogsRes.ok).toBe(true);
      expect(pendingDialogsRes.result.dialogs).toHaveLength(1);
      expect(pendingDialogsRes.result.dialogs[0]!.message).toBe("Confirm via REPL?");

      // If `Page.handleJavaScriptDialog` fails, the pending dialog MUST stay registered!
      failShareMethod = "handleDialogOnce";
      const failedAnswer = (await client.call("rpc", {
        rpcVersion: 1,
        sessionId: replOpened.sessionId!,
        method: "page.answerDialog",
        params: { action: "accept" },
      })) as { ok: boolean; error?: { message: string } };
      expect(failedAnswer.ok).toBe(false);
      expect(failedAnswer.error?.message).toMatch(/Synthetic handleJavaScriptDialog failure/);
      const stillPendingAfterFail = (await client.call("rpc", {
        rpcVersion: 1,
        sessionId: replOpened.sessionId!,
        method: "page.dialogs",
        params: {},
      })) as { ok: boolean; result: { dialogs: Array<{ id: string }> } };
      expect(stillPendingAfterFail.result.dialogs).toHaveLength(1);
      expect(stillPendingAfterFail.result.dialogs[0]!.id).toBe(
        pendingDialogsRes.result.dialogs[0]!.id,
      );

      // Retrying `page.answerDialog` now succeeds cleanly!
      const answeredRes = (await client.call("rpc", {
        rpcVersion: 1,
        sessionId: replOpened.sessionId!,
        method: "page.answerDialog",
        params: { action: "accept" },
      })) as { ok: boolean; result: { dialogId: string; action: string } };
      expect(answeredRes.ok).toBe(true);
      expect(answeredRes.result).toMatchObject({
        dialogId: pendingDialogsRes.result.dialogs[0]!.id,
        action: "accept",
      });

      const postClickRes = (await client.call("rpc", {
        rpcVersion: 1,
        sessionId: replOpened.sessionId!,
        method: "page.click",
        params: { target: { kind: "selector", selector: "#post-confirm" } },
      })) as { ok: boolean };
      expect(postClickRes.ok).toBe(true);
      const confirmedVal = (await client.call("rpc", {
        rpcVersion: 1,
        sessionId: replOpened.sessionId!,
        method: "page.evaluate",
        params: { expression: "document.body.dataset.confirmed" },
      })) as { result: string };
      expect(confirmedVal.result).toBe("true");

      // Trigger confirm again and close it natively over raw CDP (simulating user closing it
      // outside `page.answerDialog`) -> `Page.javascriptDialogClosed` must clear pending state!
      await client.call("rpc", {
        rpcVersion: 1,
        sessionId: replOpened.sessionId!,
        method: "page.click",
        params: { target: { kind: "selector", selector: "#trigger-confirm" } },
      });
      const curPage = await activeSw.currentPage();
      await activeSw.client.send(
        "Page.handleJavaScriptDialog",
        { accept: false },
        { sessionId: activeSw.getPageCdpSessionId(curPage.handle), timeoutMs: 2_000 },
      );
      for (let i = 0; i < 20 && activeSw.pendingDialogs(curPage.handle.pageId).length > 0; i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      const afterNativeCloseDialogs = (await client.call("rpc", {
        rpcVersion: 1,
        sessionId: replOpened.sessionId!,
        method: "page.dialogs",
        params: {},
      })) as { ok: boolean; result: { dialogs: unknown[] } };
      expect(afterNativeCloseDialogs.result.dialogs).toHaveLength(0);
      const afterNativeClick = (await client.call("rpc", {
        rpcVersion: 1,
        sessionId: replOpened.sessionId!,
        method: "page.click",
        params: { target: { kind: "selector", selector: "#post-confirm" } },
      })) as { ok: boolean };
      expect(afterNativeClick.ok).toBe(true);

      // 3. Tier-1 CAPTCHA wall via broker `page.navigate` RPC returns typed `needs_owner_action` + receipt!
      const wallNav = (await client.call("rpc", {
        rpcVersion: 1,
        sessionId: replOpened.sessionId!,
        method: "page.navigate",
        params: { url: `${srv.origin}/wall-page` },
      })) as {
        ok: boolean;
        result: { status: string; reason: string };
        receipt: { status: string };
      };
      expect(wallNav.ok).toBe(true);
      expect(wallNav.result.status).toBe("needs_owner_action");
      expect(wallNav.result.reason).toBe("captcha_challenge_wall");
      expect(wallNav.receipt.status).toBe("needs_owner_action");

      await client.call("close", {
        sessionId: replOpened.sessionId!,
        args: { session_id: replOpened.sessionId! },
      });

      // 4. Tier-1 CAPTCHA wall on broker `open` returns typed `needs_owner_action` in observation!
      const wallOpen = (await client.call("open", {
        serviceUrl: `${srv.origin}/wall-page`,
        repl: true,
      })) as {
        sessionId?: string;
        observation: {
          status?: string;
          needsOwnerAction?: { status: string; reason: string };
          needs_user?: { wall: string };
        };
      };
      expect(wallOpen.observation.status).toBe("needs_owner_action");
      expect(wallOpen.observation.needsOwnerAction?.reason).toBe("captcha_challenge_wall");
      expect(wallOpen.observation.needs_user?.wall).toBe("captcha_challenge_wall");
      await client.call("close", {
        sessionId: wallOpen.sessionId!,
        args: { session_id: wallOpen.sessionId! },
      });

      // 5. Ephemeral REPL session idle reaping expires cleanly after `ephemeralIdleTtlMs`!
      const ephOpened = (await client.call("open", {
        serviceUrl: srv.origin,
        repl: true,
        ephemeral: true,
        ephemeralIdleTtlMs: 200,
      })) as { sessionId?: string };
      expect(ephOpened.sessionId).toBeTruthy();

      await new Promise((r) => setTimeout(r, 450));
      await expect(
        client.call("rpc", {
          rpcVersion: 1,
          sessionId: ephOpened.sessionId!,
          method: "browser.currentPage",
          params: {},
        }),
      ).rejects.toThrow();
    });

    it("supports remote CDP attach and proxied geo alignment + sticky proxy auth persistence through OperatorBroker startup", async () => {
      // 1. Target page + authenticated HTTP proxy server + geo response.
      let remoteDownloadHits = 0;
      const targetSrv = await startServer((req, res) => {
        if (req.url === "/remote-report.txt") {
          remoteDownloadHits += 1;
          res.writeHead(200, {
            "content-type": "text/plain",
            "content-disposition": 'attachment; filename="remote-report.txt"',
          });
          res.end("remote-cdp-download-payload");
          return;
        }
        if (req.url === "/unrelated-report.txt") {
          res.writeHead(200, {
            "content-type": "text/plain",
            "content-disposition": 'attachment; filename="unrelated-report.txt"',
          });
          res.end("unrelated-tab-download-payload");
          return;
        }
        if (req.url === "/remote-dl-page") {
          res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
            <html><body>
              <a id="remote-dl" href="/remote-report.txt" download="remote-report.txt">Download Remote</a>
              <a id="unrelated-dl" href="/unrelated-report.txt" download="unrelated-report.txt">Download Unrelated</a>
            </body></html>`);
          return;
        }
        if (req.url === "/ctx-popup-opener") {
          res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
            <html><body>
              <button id="open-ctx-popup" type="button" onclick="window.open('/ctx-popup-child', '_blank')">Open Ctx Popup</button>
            </body></html>`);
          return;
        }
        if (req.url === "/ctx-popup-child") {
          res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
            <html><body><div id="ctx-child-ok">popup-child</div></body></html>`);
          return;
        }
        if (req.url === "/legacy-tab") {
          res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
            <html><body>
              <div id="legacy-marker">legacy</div>
              <input id="legacy-file" type="file" />
            </body></html>`);
          return;
        }
        if (req.url === "/card-mask-check") {
          res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
            <html><body style="margin:0;padding:24px;background:#102040;">
              <input id="sibling-pan" style="width:260px;height:44px;font-size:20px;background:#ffffff;color:#000000;border:0;display:block;" />
            </body></html>`);
          return;
        }
        res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
          <html><body>
            <div id="tz"></div>
            <div id="lang"></div>
            <div id="langs"></div>
            <script>
              document.getElementById("tz").textContent = Intl.DateTimeFormat().resolvedOptions().timeZone;
              document.getElementById("lang").textContent = navigator.language;
              document.getElementById("langs").textContent = JSON.stringify(navigator.languages);
            </script>
          </body></html>`);
      });
      cleanups.push(() => targetSrv.close());

      let proxyAuthHits = 0;
      const expectedAuth = `Basic ${Buffer.from("alice:s3cr3t", "utf8").toString("base64")}`;
      const proxySrv = await startServer((req, res) => {
        if (req.headers["proxy-authorization"] !== expectedAuth) {
          res.writeHead(407, { "proxy-authenticate": 'Basic realm="squire-test"' }).end();
          return;
        }
        proxyAuthHits += 1;
        if (req.url !== undefined && req.url.includes("ipinfo.io")) {
          res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              ip: "203.0.113.9",
              country: "JP",
              loc: "35.6762,139.6503",
              timezone: "Asia/Tokyo",
            }),
          );
          return;
        }
        const upstream = new URL(req.url!);
        const fwd = httpRequest(
          {
            host: "127.0.0.1",
            port: Number(upstream.port) || 80,
            method: req.method,
            path: `${upstream.pathname}${upstream.search}`,
          },
          (upRes) => {
            res.writeHead(upRes.statusCode ?? 200, upRes.headers);
            upRes.pipe(res);
          },
        );
        fwd.on("error", () => res.writeHead(502).end());
        req.pipe(fwd);
      });
      cleanups.push(() => proxySrv.close());

      const dir = mkdtempSync(join(tmpdir(), "ts-m3-proxy-remote-"));
      cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
      const profilesRoot = join(dir, "profiles");
      const proxySock = join(dir, "proxy-broker.sock");

      const defaultProfileDir = join(dir, "default-profile");
      const proxyBroker = new OperatorBroker({
        registryBaseUrl: "https://registry.invalid",
        driverBackend: "squirewright",
        squirewrightHeadless: true,
        profilesRootDir: profilesRoot,
        defaultProfileDir,
      });
      // Wire lightweight legacy operate_start/operate_finish so we can verify cross-driver
      // profile custody mutual exclusion on the exact same durable profile directory!
      const custodyLegacyCtx = await sharedPatchright!.newContext({
        viewport: { width: 800, height: 600 },
      });
      cleanups.push(async () => custodyLegacyCtx.close().catch(() => undefined));
      const custodyLegacyPage = await custodyLegacyCtx.newPage();
      const custodyLegacyCtrl = new BrowserController({ humanize: false });
      (custodyLegacyCtrl as unknown as { processOwner: { context: unknown } }).processOwner.context =
        custodyLegacyCtx as unknown as PlaywrightBrowserContext;
      custodyLegacyCtrl.page = custodyLegacyPage as unknown as PlaywrightPage;
      custodyLegacyCtrl.primaryPage = custodyLegacyPage as unknown as PlaywrightPage;
      let activeLegacyCtrl: BrowserController = custodyLegacyCtrl;
      const custodyInternalIds: string[] = [];
      Object.defineProperty(proxyBroker, "tools", {
        value: [
          {
            name: "operate_start",
            description: "Legacy start",
            inputSchema: z.object({ service_url: z.string() }).passthrough(),
            handler: async (args: Record<string, unknown>) => {
              const started = await startHarnessProvisionSession(
                {
                  browser: activeLegacyCtrl,
                  serviceUrl: String(args.service_url),
                  initialObservation: "drive",
                },
                { observeSession: async () => ({}) as never, compactV2StartMetadata: () => ({}) },
              );
              custodyInternalIds.push(started.session_id);
              return started;
            },
          } as unknown as Tool,
          {
            name: "operate_finish",
            description: "Legacy finish",
            inputSchema: z.object({ session_id: z.string() }).passthrough(),
            handler: async (args: Record<string, unknown>) => {
              await finishProvisionSession(String(args.session_id)).catch(() => undefined);
              return { closed: true };
            },
          } as unknown as Tool,
        ],
      });
      cleanups.push(async () => {
        for (const id of custodyInternalIds) {
          await finishProvisionSession(id).catch(() => undefined);
        }
      });
      const proxyListener = await listenBroker(proxySock, proxyBroker);
      cleanups.push(async () => {
        await proxyListener.close();
        await proxyBroker.shutdown();
      });

      const proxyClient = await BrokerClient.connect(proxySock);
      cleanups.push(async () => proxyClient.close());

      // First launch with authenticated proxy + durable named profile -> probes geo
      // through the proxy (`Asia/Tokyo` + `ja-JP`), authenticates via CDP Fetch.authRequired!
      const tokyoDir = resolveNamedProfileDir("tokyo-sticky", { profilesRootDir: profilesRoot });
      expect(profileOperationIsLocked(tokyoDir)).toBe(false);
      const opened1 = (await proxyClient.call("open", {
        serviceUrl: `http://parent.squire.test:${targetSrv.port}/`,
        profile: "tokyo-sticky",
        proxy: `http://alice:s3cr3t@127.0.0.1:${proxySrv.port}`,
        repl: true,
      })) as { sessionId?: string };
      expect(opened1.sessionId).toBeTruthy();

      // Unified MultiProfileBrokerCustody: exclusive OS SQLite lock and broker owner
      // metadata (with launch_marker + live Chrome PID) MUST stay held while active.
      expect(profileOperationIsLocked(tokyoDir)).toBe(true);
      const tokyoOwnerPath = join(tokyoDir, PROFILE_BROKER_OWNER_FILE);
      expect(existsSync(tokyoOwnerPath)).toBe(true);
      const tokyoOwnerMeta = JSON.parse(readFileSync(tokyoOwnerPath, "utf8")) as {
        launch_marker?: string;
        chrome?: { pid?: number };
      };
      expect(typeof tokyoOwnerMeta.launch_marker).toBe("string");
      expect(tokyoOwnerMeta.launch_marker!.length).toBeGreaterThan(0);
      expect(typeof tokyoOwnerMeta.chrome?.pid).toBe("number");

      const tz1 = (await proxyClient.call("rpc", {
        rpcVersion: 1,
        sessionId: opened1.sessionId!,
        method: "page.evaluate",
        params: { expression: 'document.getElementById("tz").textContent' },
      })) as { result: string };
      const lang1 = (await proxyClient.call("rpc", {
        rpcVersion: 1,
        sessionId: opened1.sessionId!,
        method: "page.evaluate",
        params: { expression: 'document.getElementById("lang").textContent' },
      })) as { result: string };
      const langs1 = (await proxyClient.call("rpc", {
        rpcVersion: 1,
        sessionId: opened1.sessionId!,
        method: "page.evaluate",
        params: { expression: 'document.getElementById("langs").textContent' },
      })) as { result: string };
      expect(tz1.result).toBe("Asia/Tokyo");
      expect(lang1.result).toBe("ja-JP");
      expect(JSON.parse(langs1.result)).toContain("ja-JP");
      expect(proxyAuthHits).toBeGreaterThanOrEqual(2); // geo probe + page fetch!

      await proxyClient.call("close", {
        sessionId: opened1.sessionId!,
        args: { session_id: opened1.sessionId! },
      });
      expect(profileOperationIsLocked(tokyoDir)).toBe(false);
      expect(existsSync(tokyoOwnerPath)).toBe(false);

      // Reopen SAME durable profile WITHOUT passing `proxy` -> sticky proxy, credentials,
      // timezone, AND preferred languages (`ja-JP`) ALL persist!
      const hitsBeforeReopen = proxyAuthHits;
      const opened2 = (await proxyClient.call("open", {
        serviceUrl: `http://parent.squire.test:${targetSrv.port}/`,
        profile: "tokyo-sticky",
        repl: true,
      })) as { sessionId?: string };
      expect(opened2.sessionId).toBeTruthy();
      expect(proxyAuthHits).toBeGreaterThan(hitsBeforeReopen);

      const tz2 = (await proxyClient.call("rpc", {
        rpcVersion: 1,
        sessionId: opened2.sessionId!,
        method: "page.evaluate",
        params: { expression: 'document.getElementById("tz").textContent' },
      })) as { result: string };
      const lang2 = (await proxyClient.call("rpc", {
        rpcVersion: 1,
        sessionId: opened2.sessionId!,
        method: "page.evaluate",
        params: { expression: 'document.getElementById("lang").textContent' },
      })) as { result: string };
      expect(tz2.result).toBe("Asia/Tokyo");
      expect(lang2.result).toBe("ja-JP");

      // Effective sticky proxy comparison: an explicit matching sticky proxy reuses the
      // active cell cleanly, while a conflicting proxy refuses with `incompatible_runtime`!
      const opened2Match = (await proxyClient.call("open", {
        serviceUrl: `http://parent.squire.test:${targetSrv.port}/`,
        profile: "tokyo-sticky",
        proxy: `http://alice:s3cr3t@127.0.0.1:${proxySrv.port}`,
        repl: true,
      })) as { sessionId?: string };
      expect(opened2Match.sessionId).toBeTruthy();
      await expect(
        proxyClient.call("open", {
          serviceUrl: `http://parent.squire.test:${targetSrv.port}/`,
          profile: "tokyo-sticky",
          proxy: "http://127.0.0.1:9",
          repl: true,
        }),
      ).rejects.toMatchObject({ code: "incompatible_runtime" });
      await proxyClient.call("close", {
        sessionId: opened2Match.sessionId!,
        args: { session_id: opened2Match.sessionId! },
      });
      await proxyClient.call("close", {
        sessionId: opened2.sessionId!,
        args: { session_id: opened2.sessionId! },
      });

      // 1a. Omitted `background` mode preserves Milestone 2 semantics: a plain open
      //     reuses an active headed (`background: false`) cell, while an explicit
      //     conflicting `background: true` is refused with `incompatible_runtime`!
      const headed1 = (await proxyClient.call("open", {
        serviceUrl: `${targetSrv.origin}/headed-1`,
        profile: "headed-reuse",
        background: false,
        repl: true,
      })) as { sessionId?: string };
      expect(headed1.sessionId).toBeTruthy();
      const headedReuseOmitted = (await proxyClient.call("open", {
        serviceUrl: `${targetSrv.origin}/headed-2`,
        profile: "headed-reuse",
        repl: true,
      })) as { sessionId?: string };
      expect(headedReuseOmitted.sessionId).toBeTruthy();
      await expect(
        proxyClient.call("open", {
          serviceUrl: `${targetSrv.origin}/headed-3`,
          profile: "headed-reuse",
          background: true,
          repl: true,
        }),
      ).rejects.toMatchObject({ code: "incompatible_runtime" });
      await proxyClient.call("close", {
        sessionId: headedReuseOmitted.sessionId!,
        args: { session_id: headedReuseOmitted.sessionId! },
      });
      await proxyClient.call("close", {
        sessionId: headed1.sessionId!,
        args: { session_id: headed1.sessionId! },
      });

      // 1b. Default durable profile preserves login cookies across restarts, deduplicates
      //     SIMULTANEOUS first opens onto one Chrome cell without SingletonLock races,
      //     enforces per-session tab isolation, and refuses incompatible runtime modes!
      const [def1, def2] = (await Promise.all([
        proxyClient.call("open", {
          serviceUrl: `${targetSrv.origin}/session-a`,
          repl: true,
        }),
        proxyClient.call("open", {
          serviceUrl: `${targetSrv.origin}/session-b`,
          repl: true,
        }),
      ])) as [{ sessionId?: string }, { sessionId?: string }];
      expect(def1.sessionId).toBeTruthy();
      expect(def2.sessionId).toBeTruthy();

      // Verify per-session tab isolation: each session sees ONLY its own tab and
      // cannot inspect or close the sibling session's tab.
      const pages1 = (await proxyClient.call("rpc", {
        rpcVersion: 1,
        sessionId: def1.sessionId!,
        method: "browser.pages",
        params: {},
      })) as { ok: boolean; result: Array<{ pageId: string; url: string }> };
      const pages2 = (await proxyClient.call("rpc", {
        rpcVersion: 1,
        sessionId: def2.sessionId!,
        method: "browser.pages",
        params: {},
      })) as { ok: boolean; result: Array<{ pageId: string; url: string }> };
      expect(pages1.result).toHaveLength(1);
      expect(pages2.result).toHaveLength(1);
      expect(pages1.result[0]!.url).toContain("/session-a");
      expect(pages2.result[0]!.url).toContain("/session-b");
      expect(pages1.result[0]!.pageId).not.toBe(pages2.result[0]!.pageId);

      // Cross-session page mutation/inspection is rejected.
      const crossRead = (await proxyClient.call("rpc", {
        rpcVersion: 1,
        sessionId: def1.sessionId!,
        method: "page.evaluate",
        params: { expression: "location.pathname", pageId: pages2.result[0]!.pageId },
      })) as { ok: boolean };
      expect(crossRead.ok).toBe(false);

      // Incompatible background/headed mode or proxy on an active shared profile cell is refused.
      await expect(
        proxyClient.call("open", {
          serviceUrl: targetSrv.origin,
          repl: true,
          background: false,
        }),
      ).rejects.toMatchObject({ code: "incompatible_runtime" });
      await expect(
        proxyClient.call("open", {
          serviceUrl: targetSrv.origin,
          repl: true,
          proxy: "http://127.0.0.1:9",
        }),
      ).rejects.toMatchObject({ code: "incompatible_runtime" });

      // Cross-driver profile custody: while Squirewright holds `defaultProfileDir`,
      // a legacy `operate_start` open on the same profile is refused (`incompatible_runtime`).
      await expect(
        proxyClient.call("open", {
          serviceUrl: targetSrv.origin,
        }),
      ).rejects.toMatchObject({ code: "incompatible_runtime" });

      // Cookie set in session A is immediately visible in session B (same profile cell)
      // and persists on disk across full Chrome shutdown!
      await proxyClient.call("rpc", {
        rpcVersion: 1,
        sessionId: def1.sessionId!,
        method: "page.evaluate",
        params: { expression: 'document.cookie = "squire_login=persisted_token; path=/; max-age=3600"' },
      });
      const sharedCookie = (await proxyClient.call("rpc", {
        rpcVersion: 1,
        sessionId: def2.sessionId!,
        method: "page.evaluate",
        params: { expression: "document.cookie" },
      })) as { result: string };
      expect(sharedCookie.result).toContain("squire_login=persisted_token");

      // Sibling card-mask lifetime: closing `def2` while `def1` stays open on the same
      // shared cell MUST NOT detach the shared driver's card-mask listener!
      await proxyClient.call("close", {
        sessionId: def2.sessionId!,
        args: { session_id: def2.sessionId! },
      });
      await proxyClient.call("rpc", {
        rpcVersion: 1,
        sessionId: def1.sessionId!,
        method: "page.navigate",
        params: { url: `${targetSrv.origin}/card-mask-check` },
      });
      proxyBroker.authority.ceremonyGate.registerCardMask({
        pan: "4111111111114242",
        cvv: "739",
      });
      await proxyClient.call("rpc", {
        rpcVersion: 1,
        sessionId: def1.sessionId!,
        method: "page.type",
        params: {
          target: { kind: "selector", selector: "#sibling-pan" },
          text: "4111111111114242",
        },
      });
      const siblingShot = (await proxyClient.call("rpc", {
        rpcVersion: 1,
        sessionId: def1.sessionId!,
        method: "page.screenshot",
        params: {},
      })) as { ok: boolean; result: { image: string } };
      expect(siblingShot.ok).toBe(true);
      const { data: sibData, info: sibInfo } = await sharp(
        Buffer.from(siblingShot.result.image, "base64"),
      )
        .raw()
        .toBuffer({ resolveWithObject: true });
      const sibOff = (46 * sibInfo.width + 154) * sibInfo.channels;
      expect(sibData[sibOff]).toBe(0xe8);
      expect(sibData[sibOff + 1]).toBe(0xe8);
      expect(sibData[sibOff + 2]).toBe(0xe8);

      await proxyClient.call("close", {
        sessionId: def1.sessionId!,
        args: { session_id: def1.sessionId! },
      });

      // Cross-driver profile custody in reverse: while a legacy `operate_start` holds
      // `defaultProfileDir`, a Squirewright REPL open on the same profile is refused!
      const legacyHold = (await proxyClient.call("open", {
        serviceUrl: targetSrv.origin,
      })) as { sessionId?: string };
      expect(legacyHold.sessionId).toBeTruthy();
      await expect(
        proxyClient.call("open", {
          serviceUrl: targetSrv.origin,
          repl: true,
        }),
      ).rejects.toMatchObject({ code: "incompatible_runtime" });
      await proxyClient.call("close", {
        sessionId: legacyHold.sessionId!,
        args: { session_id: legacyHold.sessionId! },
      });

      // Reopen default durable profile after full Chrome shutdown -> login cookie persists!
      const def3 = (await proxyClient.call("open", {
        serviceUrl: targetSrv.origin,
        repl: true,
      })) as { sessionId?: string };
      expect(def3.sessionId).toBeTruthy();
      const persistedCookie = (await proxyClient.call("rpc", {
        rpcVersion: 1,
        sessionId: def3.sessionId!,
        method: "page.evaluate",
        params: { expression: "document.cookie" },
      })) as { result: string };
      expect(persistedCookie.result).toContain("squire_login=persisted_token");
      await proxyClient.call("close", {
        sessionId: def3.sessionId!,
        args: { session_id: def3.sessionId! },
      });

      // 2. Remote CDP attach through OperatorBroker (`cdpEndpoint` over WebSocket).
      const remoteProfile = join(dir, "remote-chrome");
      const remoteChild = spawn(
        CHROME_BINARY!,
        [
          "--headless=new",
          "--no-sandbox",
          "--remote-debugging-port=0",
          "--remote-debugging-address=127.0.0.1",
          `--user-data-dir=${remoteProfile}`,
          "--no-first-run",
          "--no-default-browser-check",
          "about:blank",
        ],
        { stdio: ["ignore", "ignore", "pipe"] },
      );
      cleanups.push(async () => {
        try {
          remoteChild.kill("SIGKILL");
        } catch {
          // Ignore.
        }
      });

      const wsUrl = await new Promise<string>((resolve, reject) => {
        let stderr = "";
        const timer = setTimeout(() => reject(new Error(`remote chrome timeout: ${stderr}`)), 10_000);
        remoteChild.stderr?.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
          const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
          if (m?.[1] !== undefined) {
            clearTimeout(timer);
            resolve(m[1]);
          }
        });
        remoteChild.once("exit", () => {
          clearTimeout(timer);
          reject(new Error(`remote chrome exited early: ${stderr}`));
        });
      });

      // 1c. Concurrent Legacy + Squirewright on the SAME profile:
      //     - Account binding is checked BEFORE Chrome is touched (`wrong_account` refusal).
      //     - Joining with the bound account attaches ONLY to Squirewright's new tab, preserving
      //       Legacy's file-chooser behavior untouched throughout the join.
      //     - A failed joined open closes its created tab cleanly (zero orphan tabs).
      const legacyJoinCtrl = new BrowserController({ cdpEndpoint: wsUrl, humanize: false });
      await legacyJoinCtrl.start();
      cleanups.push(async () => {
        await legacyJoinCtrl.close().catch(() => undefined);
      });
      await legacyJoinCtrl.page!.goto(`${targetSrv.origin}/legacy-tab`, { waitUntil: "load" });
      await legacyJoinCtrl.page!.evaluate(() => {
        document.cookie = "legacy_shared=from_legacy; path=/; max-age=3600";
      });
      expect(legacyJoinCtrl.cdpEndpoint).toBe(wsUrl);

      const acctAlpha = {
        accountId: "acct-alpha",
        agentSessionToken: "tok-alpha",
        apiBaseUrl: "https://registry.invalid",
      };
      const acctBeta = {
        accountId: "acct-beta",
        agentSessionToken: "tok-beta",
        apiBaseUrl: "https://registry.invalid",
      };

      activeLegacyCtrl = legacyJoinCtrl;
      const legacyJoinOpen = (await proxyClient.call("open", {
        serviceUrl: `${targetSrv.origin}/legacy-tab`,
        profile: "legacy-join",
        account: acctAlpha,
      })) as { sessionId?: string };
      expect(legacyJoinOpen.sessionId).toBeTruthy();

      const pageCountBeforeWrongAccount = legacyJoinCtrl.page!.context().pages().length;
      // Different account MUST be refused with `account_mismatch` BEFORE touching Chrome!
      await expect(
        proxyClient.call("open", {
          serviceUrl: `${targetSrv.origin}/sw-wrong-acct`,
          profile: "legacy-join",
          account: acctBeta,
          repl: true,
        }),
      ).rejects.toMatchObject({ code: "account_mismatch" });
      expect(legacyJoinCtrl.page!.context().pages().length).toBe(pageCountBeforeWrongAccount);

      // Unsupported binding version on a durable profile MUST also be refused with `account_mismatch`!
      const badVerDir = resolveNamedProfileDir("bad-ver-profile", { profilesRootDir: profilesRoot });
      mkdirSync(badVerDir, { recursive: true });
      writeFileSync(
        brokerAccountBindingPath(badVerDir),
        JSON.stringify({ version: 99, accountId: acctAlpha.accountId }),
        "utf8",
      );
      await expect(
        proxyClient.call("open", {
          serviceUrl: `${targetSrv.origin}/bad-ver`,
          profile: "bad-ver-profile",
          account: acctAlpha,
          repl: true,
        }),
      ).rejects.toMatchObject({ code: "account_mismatch" });

      // A failed joined open (refused navigation) MUST clean up its created tab with 0 orphans!
      await expect(
        proxyClient.call("open", {
          serviceUrl: "http://127.0.0.1:1/refused-joined-open",
          profile: "legacy-join",
          account: acctAlpha,
          repl: true,
        }),
      ).rejects.toThrow();
      for (
        let i = 0;
        i < 20 && legacyJoinCtrl.page!.context().pages().length !== pageCountBeforeWrongAccount;
        i++
      ) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(legacyJoinCtrl.page!.context().pages().length).toBe(pageCountBeforeWrongAccount);
      expect(await legacyJoinCtrl.page!.evaluate(() => location.pathname)).toBe("/legacy-tab");

      // Valid bound account joins cleanly on its own isolated tab!
      const swJoinedOpen = (await proxyClient.call("open", {
        serviceUrl: `${targetSrv.origin}/sw-joined`,
        profile: "legacy-join",
        account: acctAlpha,
        repl: true,
      })) as { sessionId?: string; observation?: { broker?: { targetId?: string } } };
      expect(swJoinedOpen.sessionId).toBeTruthy();
      expect(swJoinedOpen.observation?.broker?.targetId).toBe("squirewright-remote-cdp");

      // Legacy tab retains its own file-chooser behavior untouched throughout the join!
      const [legacyChooser] = await Promise.all([
        legacyJoinCtrl.page!.waitForEvent("filechooser", { timeout: 4_000 }),
        legacyJoinCtrl.page!.click("#legacy-file"),
      ]);
      expect(legacyChooser).toBeTruthy();

      // Squirewright sees ONLY its own newly opened tab (Legacy's tab stays isolated),
      // yet immediately shares Legacy's live Chrome profile cookies!
      const swJoinedPages = (await proxyClient.call("rpc", {
        rpcVersion: 1,
        sessionId: swJoinedOpen.sessionId!,
        method: "browser.pages",
        params: {},
      })) as { ok: boolean; result: Array<{ pageId: string; url: string }> };
      expect(swJoinedPages.ok).toBe(true);
      expect(swJoinedPages.result).toHaveLength(1);
      expect(swJoinedPages.result[0]!.url).toContain("/sw-joined");

      const swJoinedCookie = (await proxyClient.call("rpc", {
        rpcVersion: 1,
        sessionId: swJoinedOpen.sessionId!,
        method: "page.evaluate",
        params: { expression: "document.cookie" },
      })) as { ok: boolean; result: string };
      expect(swJoinedCookie.ok).toBe(true);
      expect(swJoinedCookie.result).toContain("legacy_shared=from_legacy");

      // Popups opened from a joined session's `browser.newContext` MUST enroll in the
      // joined session and close cleanly when the joined session closes!
      const ctxOpenRes = (await proxyClient.call("rpc", {
        rpcVersion: 1,
        sessionId: swJoinedOpen.sessionId!,
        method: "browser.newContext",
        params: { url: `${targetSrv.origin}/ctx-popup-opener` },
      })) as { ok: boolean; result: { pageId: string; contextId: string } };
      expect(ctxOpenRes.ok).toBe(true);
      await proxyClient.call("rpc", {
        rpcVersion: 1,
        sessionId: swJoinedOpen.sessionId!,
        method: "page.click",
        params: {
          pageId: ctxOpenRes.result.pageId,
          contextId: ctxOpenRes.result.contextId,
          target: { kind: "selector", selector: "#open-ctx-popup" },
        },
      });
      let ctxPopupFound = false;
      for (let i = 0; i < 30; i++) {
        const listed = (await proxyClient.call("rpc", {
          rpcVersion: 1,
          sessionId: swJoinedOpen.sessionId!,
          method: "browser.pages",
          params: {},
        })) as { ok: boolean; result: Array<{ pageId: string; url: string }> };
        if (listed.result.some((p) => p.url.includes("/ctx-popup-child"))) {
          ctxPopupFound = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(ctxPopupFound).toBe(true);

      // Closing Squirewright closes ONLY its own tabs (including newContext + its popup)
      // and WebSocket; Legacy Chrome + tab stay live!
      await proxyClient.call("close", {
        sessionId: swJoinedOpen.sessionId!,
        args: { session_id: swJoinedOpen.sessionId! },
      });
      for (
        let i = 0;
        i < 20 && legacyJoinCtrl.page!.context().pages().length !== pageCountBeforeWrongAccount;
        i++
      ) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(legacyJoinCtrl.isConnected()).toBe(true);
      expect(legacyJoinCtrl.page!.url()).toContain("/legacy-tab");
      expect(legacyJoinCtrl.page!.context().pages().length).toBe(pageCountBeforeWrongAccount);

      // 1d. Joined WebSocket download tracking preserves host's preconfigured download dir,
      //     ignores downloads from unrelated tabs, and never reports a nonexistent `filePath`!
      const hostDownloadDir = mkdtempSync(join(tmpdir(), "ts-m3-host-dl-"));
      cleanups.push(async () => rmSync(hostDownloadDir, { recursive: true, force: true }));
      const hostCdp = await legacyJoinCtrl.page!.context().browser()!.newBrowserCDPSession();
      await hostCdp.send("Browser.setDownloadBehavior", {
        behavior: "allow",
        downloadPath: hostDownloadDir,
        eventsEnabled: true,
      });

      const remoteDlDriver = await SquirewrightDriver.connect({
        cdpEndpoint: wsUrl,
        attachOnlyOwned: true,
        humanize: false,
      });
      cleanups.push(async () => remoteDlDriver.close().catch(() => undefined));

      // Trigger a download on the UNRELATED legacy tab -> Squirewright MUST NOT record it,
      // and the file MUST still land in `hostDownloadDir`!
      await legacyJoinCtrl.page!.goto(`${targetSrv.origin}/remote-dl-page`, { waitUntil: "load" });
      await legacyJoinCtrl.page!.click("#unrelated-dl");
      for (let i = 0; i < 40 && !existsSync(join(hostDownloadDir, "unrelated-report.txt")); i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(existsSync(join(hostDownloadDir, "unrelated-report.txt"))).toBe(true);
      expect(remoteDlDriver.getDownloads()).toEqual([]);

      // Trigger a download on Squirewright's OWNED tab -> recorded once, host dir preserved,
      // and `filePath` is either undefined or verified to exist on disk!
      const dlPage = await remoteDlDriver.newPage({ url: `${targetSrv.origin}/remote-dl-page` });
      await remoteDlDriver.click(
        { kind: "selector", selector: "#remote-dl", method: "click" },
        dlPage.handle,
      );
      const remoteDl = await remoteDlDriver.waitForDownload(
        (d) => d.state === "completed",
        8_000,
      );
      expect(remoteDownloadHits).toBe(1);
      expect(remoteDl.suggestedFilename).toBe("remote-report.txt");
      expect(remoteDl.receivedBytes).toBeGreaterThan(0);
      if (remoteDl.filePath !== undefined) {
        expect(existsSync(remoteDl.filePath)).toBe(true);
      }
      for (let i = 0; i < 40 && !existsSync(join(hostDownloadDir, "remote-report.txt")); i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(existsSync(join(hostDownloadDir, "remote-report.txt"))).toBe(true);
      await remoteDlDriver.close();
      await hostCdp.detach().catch(() => undefined);

      await proxyClient.call("close", {
        sessionId: legacyJoinOpen.sessionId!,
        args: { session_id: legacyJoinOpen.sessionId! },
      });
      activeLegacyCtrl = custodyLegacyCtrl;

      const remoteSock = join(dir, "remote-broker.sock");
      const remoteBroker = new OperatorBroker({
        registryBaseUrl: "https://registry.invalid",
        driverBackend: "squirewright",
        cdpEndpoint: wsUrl,
      });
      const remoteListener = await listenBroker(remoteSock, remoteBroker);
      cleanups.push(async () => {
        await remoteListener.close();
        await remoteBroker.shutdown();
      });

      const remoteClient = await BrokerClient.connect(remoteSock);
      cleanups.push(async () => remoteClient.close());

      const remoteOpened = (await remoteClient.call("open", {
        serviceUrl: targetSrv.origin,
        repl: true,
      })) as { sessionId?: string; observation?: { broker?: { targetId?: string } } };
      expect(remoteOpened.sessionId).toBeTruthy();
      expect(remoteOpened.observation?.broker?.targetId).toBe("squirewright-remote-cdp");

      const remoteEval = (await remoteClient.call("rpc", {
        rpcVersion: 1,
        sessionId: remoteOpened.sessionId!,
        method: "page.evaluate",
        params: { expression: "location.origin" },
      })) as { result: string };
      expect(remoteEval.result).toBe(targetSrv.origin);

      await remoteClient.call("close", {
        sessionId: remoteOpened.sessionId!,
        args: { session_id: remoteOpened.sessionId! },
      });
    });

    it("updates Preferences on broker startup and durable reopen under a pre-held daemon default-profile guard while refusing competing owners", async () => {
      const root = mkdtempSync(join(tmpdir(), "ts-m3-daemon-lease-"));
      cleanups.push(async () => rmSync(root, { recursive: true, force: true }));
      const defaultProfileDir = join(root, "default-profile");
      mkdirSync(join(defaultProfileDir, "Default"), { recursive: true });
      const prefsPath = join(defaultProfileDir, "Default", "Preferences");

      // Seed Preferences with a different locale (`en-US,en`) before broker startup.
      writeFileSync(
        prefsPath,
        JSON.stringify({
          profile: { name: "DaemonDefault" },
          intl: { accept_languages: "en-US,en", selected_languages: "en-US,en" },
        }),
        "utf8",
      );

      // Reproduce the production daemon's lifetime lock arrangement (`daemon.ts`):
      // hold `acquireProfileOperationGuard(defaultProfileDir)` and install
      // `MultiProfileBrokerCustody` with `preAcquiredProfiles: [defaultProfileDir]`.
      const daemonLease = acquireProfileOperationGuard(defaultProfileDir);
      cleanups.push(async () => daemonLease.release());
      const daemonCustody = new MultiProfileBrokerCustody({
        defaultProfileDir,
        preAcquiredProfiles: [defaultProfileDir],
      });
      resetBrokerBrowserCustodyForTest(daemonCustody);
      cleanups.push(async () => {
        await daemonCustody.close().catch(() => undefined);
        resetBrokerBrowserCustodyForTest(undefined);
      });

      const targetSrv = await startServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
          <html><body>
            <div id="tz"></div>
            <div id="lang"></div>
            <div id="langs"></div>
            <script>
              document.getElementById("tz").textContent = Intl.DateTimeFormat().resolvedOptions().timeZone;
              document.getElementById("lang").textContent = navigator.language;
              document.getElementById("langs").textContent = JSON.stringify(navigator.languages);
            </script>
          </body></html>`);
      });
      cleanups.push(() => targetSrv.close());

      const proxySrv = await startServer((req, res) => {
        if (req.url === "http://ipinfo.io/json") {
          res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({ timezone: "Asia/Tokyo", country: "JP" }),
          );
          return;
        }
        const upstream = httpRequest(
          {
            host: "127.0.0.1",
            port: targetSrv.port,
            method: req.method,
            path: new URL(req.url ?? "/", targetSrv.origin).pathname,
          },
          (upRes) => {
            res.writeHead(upRes.statusCode ?? 200, upRes.headers);
            upRes.pipe(res);
          },
        );
        upstream.on("error", () => {
          res.writeHead(502).end("bad gateway");
        });
        req.pipe(upstream);
      });
      cleanups.push(() => proxySrv.close());

      const sock = join(root, "daemon-broker.sock");
      const broker = new OperatorBroker({
        registryBaseUrl: "https://registry.invalid",
        driverBackend: "squirewright",
        defaultProfileDir,
        squirewrightHeadless: true,
      });
      const listener = await listenBroker(sock, broker);
      cleanups.push(async () => {
        await listener.close();
        await broker.shutdown();
      });
      const client = await BrokerClient.connect(sock);
      cleanups.push(async () => client.close());

      // 1. Broker startup on default profile with pre-held daemon lease + Tokyo proxy
      //    MUST update persisted Preferences from `en-US,en` to `ja-JP,ja`!
      const open1 = (await client.call("open", {
        serviceUrl: `http://parent.squire.test:${targetSrv.port}/`,
        proxy: `http://127.0.0.1:${proxySrv.port}`,
        repl: true,
      })) as { sessionId?: string };
      expect(open1.sessionId).toBeTruthy();

      const tz1 = (await client.call("rpc", {
        rpcVersion: 1,
        sessionId: open1.sessionId!,
        method: "page.evaluate",
        params: { expression: 'document.getElementById("tz").textContent' },
      })) as { result: string };
      const lang1 = (await client.call("rpc", {
        rpcVersion: 1,
        sessionId: open1.sessionId!,
        method: "page.evaluate",
        params: { expression: 'document.getElementById("lang").textContent' },
      })) as { result: string };
      const langs1 = (await client.call("rpc", {
        rpcVersion: 1,
        sessionId: open1.sessionId!,
        method: "page.evaluate",
        params: { expression: 'document.getElementById("langs").textContent' },
      })) as { result: string };
      expect(tz1.result).toBe("Asia/Tokyo");
      expect(lang1.result).toBe("ja-JP");
      expect(JSON.parse(langs1.result)).toContain("ja-JP");

      const prefsAfterStart = JSON.parse(readFileSync(prefsPath, "utf8")) as {
        profile?: { name?: string };
        intl?: { accept_languages?: string; selected_languages?: string };
      };
      expect(prefsAfterStart.profile?.name).toBe("DaemonDefault");
      expect(prefsAfterStart.intl?.accept_languages).toBe("ja-JP,ja");
      expect(prefsAfterStart.intl?.selected_languages).toBe("ja-JP,ja");

      await client.call("close", {
        sessionId: open1.sessionId!,
        args: { session_id: open1.sessionId! },
      });

      // 2. Durable reopen under the STILL-held daemon lease: re-seed Preferences to
      //    a different locale (`de-DE,de`) while Chrome is closed, then reopen without
      //    re-supplying `proxy` -> MUST actively rewrite Preferences back to `ja-JP,ja`!
      writeFileSync(
        prefsPath,
        JSON.stringify({
          profile: { name: "DaemonDefault" },
          intl: { accept_languages: "de-DE,de", selected_languages: "de-DE,de" },
        }),
        "utf8",
      );

      const open2 = (await client.call("open", {
        serviceUrl: `http://parent.squire.test:${targetSrv.port}/`,
        repl: true,
      })) as { sessionId?: string };
      expect(open2.sessionId).toBeTruthy();

      const tz2 = (await client.call("rpc", {
        rpcVersion: 1,
        sessionId: open2.sessionId!,
        method: "page.evaluate",
        params: { expression: 'document.getElementById("tz").textContent' },
      })) as { result: string };
      const lang2 = (await client.call("rpc", {
        rpcVersion: 1,
        sessionId: open2.sessionId!,
        method: "page.evaluate",
        params: { expression: 'document.getElementById("lang").textContent' },
      })) as { result: string };
      expect(tz2.result).toBe("Asia/Tokyo");
      expect(lang2.result).toBe("ja-JP");

      const prefsAfterReopen = JSON.parse(readFileSync(prefsPath, "utf8")) as {
        profile?: { name?: string };
        intl?: { accept_languages?: string; selected_languages?: string };
      };
      expect(prefsAfterReopen.profile?.name).toBe("DaemonDefault");
      expect(prefsAfterReopen.intl?.accept_languages).toBe("ja-JP,ja");
      expect(prefsAfterReopen.intl?.selected_languages).toBe("ja-JP,ja");

      await client.call("close", {
        sessionId: open2.sessionId!,
        args: { session_id: open2.sessionId! },
      });

      // 3. Competing-owner refusal STILL holds for any profile NOT owned by the broker's
      //    custody lease, even while `daemonCustody` is installed.
      const competingDir = join(root, "competing-profile");
      mkdirSync(join(competingDir, "Default"), { recursive: true });
      const competingPrefsPath = join(competingDir, "Default", "Preferences");
      const competingOrig = JSON.stringify({
        intl: { accept_languages: "en-US,en", selected_languages: "en-US,en" },
      });
      writeFileSync(competingPrefsPath, competingOrig, "utf8");
      const competingLease = acquireProfileOperationGuard(competingDir);
      try {
        expect(writeProfilePreferredLanguages(competingDir, "ja-JP")).toBe(false);
        expect(readFileSync(competingPrefsPath, "utf8")).toBe(competingOrig);
      } finally {
        competingLease.release();
      }
    });

    it("handles Tier-1 local CAPTCHA checkbox solve locally without Runtime.enable", async () => {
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
        res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
          <html><body>
            <iframe src="/turnstile-checkbox" width="300" height="80"></iframe>
          </body></html>`);
      });
      cleanups.push(() => srv.close());

      const h = await createHarness("squirewright");
      const sw = h.squirewright!;
      const p0 = await sw.currentPage();
      await sw.navigate(srv.origin, p0.handle);
      const p1 = await sw.currentPage();

      const solved = await attemptTier1LocalCaptcha(sw, p1.handle, {
        classifyFrameUrl: (url) =>
          url.includes("/turnstile-checkbox")
            ? { isCaptcha: true, checkboxKind: "turnstile" }
            : { isCaptcha: false, checkboxKind: null },
        verifyTimeoutMs: 2_000,
      });
      expect(solved.status).toBe("solved");
      if (solved.status === "solved") {
        expect(solved.kind).toBe("turnstile");
        expect(solved.attempts).toBe(1);
      }
    });

    it("masks card fields inside closed shadow roots, preserves unmasked merchant-last4 autocomplete fields, and withholds screenshots fail-closed when mask discovery fails", async () => {
      const srv = await startServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
          <html><body style="margin:0;padding:24px;background:#102040;">
            <div id="closed-card-host"></div>
            <input id="merchant-last4" autocomplete="cc-number" value="•••• 4242"
                   style="width:260px;height:44px;font-size:20px;background:#ffffff;color:#000000;border:0;display:block;margin-top:16px;" />
            <script>
              const sr = document.getElementById("closed-card-host").attachShadow({ mode: "closed" });
              sr.innerHTML = '<input id="shadow-pan" style="width:260px;height:44px;font-size:20px;background:#ffffff;color:#000000;border:0;display:block;" />';
            </script>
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
        { kind: "selector", selector: "#shadow-pan" },
        "4111111111114242",
        false, // Deliberately NOT passing sealed=true or autocomplete="cc-number" to prove value-based pierced closed-shadow discovery!
        p1.handle,
      );

      const pngBase64 = await sw.screenshot(p1.handle);
      const pngBuf = Buffer.from(pngBase64, "base64");
      const { data, info } = await sharp(pngBuf).raw().toBuffer({ resolveWithObject: true });

      // 1. Center of closed-shadow PAN input (24 + 130 = 154, 24 + 22 = 46) — MUST be masked #e8e8e8!
      const offset = (46 * info.width + 154) * info.channels;
      expect(data[offset]).toBe(0xe8);
      expect(data[offset + 1]).toBe(0xe8);
      expect(data[offset + 2]).toBe(0xe8);

      // 2. Corner inside merchant-last4 autocomplete="cc-number" field (y = 24 + 44 + 16 + 4 = 88, x = 260)
      //    MUST stay unmasked white (#ffffff) — autocomplete alone must NOT trigger over-masking!
      const last4Off = (88 * info.width + 260) * info.channels;
      expect(data[last4Off]).toBe(0xff);
      expect(data[last4Off + 1]).toBe(0xff);
      expect(data[last4Off + 2]).toBe(0xff);

      // Fail-closed (docs/observation-model.md):
      // 1. If box-model lookup fails on a rendered protected card node, screenshot MUST be withheld!
      const origSend = sw.client.send.bind(sw.client);
      let failMode: "box" | "doc" = "box";
      vi.spyOn(sw.client, "send").mockImplementation(((
        method: string,
        params?: Record<string, unknown>,
        opts?: { sessionId?: string; timeoutMs?: number; signal?: AbortSignal },
      ) => {
        if (failMode === "box" && (method === "DOM.getBoxModel" || method === "DOM.getContentQuads")) {
          return Promise.reject(new Error("Synthetic DOM.getBoxModel failure"));
        }
        if (failMode === "doc" && method === "DOM.getDocument") {
          return Promise.reject(new Error("Synthetic DOM.getDocument mask probe failure"));
        }
        return origSend(method, params, opts);
      }) as typeof sw.client.send);

      await expect(sw.screenshot(p1.handle)).rejects.toThrow(/card_mask_verification_failed/);

      // 2. If pierced-DOM discovery fails while cardMask is active, screenshot MUST also be withheld!
      failMode = "doc";
      await expect(sw.screenshot(p1.handle)).rejects.toThrow(/card_mask_verification_failed/);
    });
  },
);
