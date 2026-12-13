/**
 * Model B Phase 2 — Real-Chrome end-to-end CDP browser-chrome & Channels handoff proof.
 *
 * Drives real stock Chrome (target Chrome + fresh viewer Chrome running
 * `assets/operate/share.html` over a real `ShareGateway` HTTP+WS server):
 * 1. Headed Chrome under private Xvfb (`headless: false`, `DISPLAY=""`) proves:
 *    - Native `<select>` click on `#canvas` opens `#select-dialog` without OS popup
 *      interference, applies selection via CDP, and fires `input`/`change`.
 *    - Real Chrome-generated FedCM dialogs (`/.well-known/web-identity` + local IdP
 *      with zero stubs/spies) render `#fedcm-dialog` in `share.html` and prove BOTH
 *      real `FedCm.selectAccount` (returns IdP token) and real `FedCm.dismissDialog`.
 *    - WebAuthn virtual fast-fail rejects BOTH `credentials.get` and `credentials.create`
 *      across `required`/`preferred`/`discouraged` and `platform`/`cross-platform`
 *      in milliseconds with `NotAllowedError` (zero fake passkeys created) while
 *      displaying `#webauthn-banner` in `share.html`.
 *    - File picker (`Page.fileChooserOpened`) proves dismiss, over-limit combined
 *      file batch (> 10 MiB total across <= 5 MiB files) keeping the picker open
 *      with an actionable error, and a valid retry reaching `<input type="file">`.
 *    - HTTP Basic Auth (`Fetch.authRequired`) on a real 401 endpoint opens
 *      `#auth-dialog`, submits credentials via `Fetch.continueWithAuth`, loads 200 OK,
 *      and immediately scrubs `#auth-username` and `#auth-password`.
 * 2. Default `ceremony.ts` `ShareGateway` Finish handoff against real `apps/api` and
 *    real Next.js `apps/web`: proves a fresh Chrome viewer profile (zero cookies on
 *    `apps/web`) receives zero-URL `{ type: "handoff" }`, redeems the cookie-bound
 *    single-use `/s/<token>/handoff` redirect, exchanges the one-time handoff token
 *    at `/v1/mcp/install/handoff/exchange`, and renders the signed-in Channels page
 *    (`"Set up approvals"`, account email, never `"Sign in to continue"`).
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createSquirewrightLiveShareProvider,
  resolveSquirewrightChromeBinary,
  ShareGateway,
  SquirewrightDriver,
} from "../../index.js";
import {
  BrokerCeremonyHost,
  exposeCeremonyDisplay,
  operatorCeremonyTab,
} from "../../../broker/ceremony.js";
import { OperatorBroker } from "../../../broker/operator.js";

const CHROME_BINARY = resolveSquirewrightChromeBinary();
const HAS_XVFB = process.platform === "linux" && existsSync("/usr/bin/Xvfb");
const webDir = fileURLToPath(new URL("../../../../../../web/", import.meta.url));
const apiDir = fileURLToPath(new URL("../../../../../../api/src/", import.meta.url));

async function startFixtureServer(
  handler: (req: IncomingMessage, res: ServerResponse, origin: string) => void,
  hostname: "localhost" | "127.0.0.1" = "localhost",
): Promise<{ origin: string; port: number; close: () => Promise<void> }> {
  let origin = "";
  const srv: Server = createServer((req, res) => handler(req, res, origin));
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const { port } = srv.address() as AddressInfo;
  origin = `http://${hostname}:${port}`;
  return {
    origin,
    port,
    close: () =>
      new Promise<void>((resolve) => {
        srv.closeAllConnections?.();
        srv.close(() => resolve());
      }),
  };
}

async function unusedPort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const { port } = srv.address() as AddressInfo;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

async function stopChild(child: ChildProcess | undefined, timeoutMs = 4_000): Promise<void> {
  if (child === undefined || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore.
      }
      resolve();
    }, timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.kill("SIGTERM");
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

describe.runIf(CHROME_BINARY !== null)(
  "Model B Phase 2 — Real-Chrome CDP browser-chrome & signed-in Channels handoff proof",
  () => {
    const cleanups: Array<() => Promise<void> | void> = [];

    afterEach(async () => {
      while (cleanups.length > 0) {
        await cleanups.pop()?.();
      }
    });

    it("drives headed-Xvfb <select>, live Chrome FedCM (select + dismiss), WebAuthn get/create fast-fail + notice, over-limit file batch retry, and HTTP Basic Auth end-to-end through share.html", async () => {
      const expectedAuth = `Basic ${Buffer.from("alice:s3cr3t-pass").toString("base64")}`;

      const fixture = await startFixtureServer((req, res, origin) => {
        // Real local FedCM Identity Provider endpoints.
        if (req.url === "/.well-known/web-identity") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ provider_urls: [`${origin}/fedcm/config.json`] }));
          return;
        }
        if (req.url === "/fedcm/config.json") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              accounts_endpoint: "/fedcm/accounts",
              client_metadata_endpoint: "/fedcm/client_metadata",
              id_assertion_endpoint: "/fedcm/id_assertion",
              login_url: "/fedcm/login",
            }),
          );
          return;
        }
        if (req.url === "/fedcm/accounts") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              accounts: [
                { id: "acc-1", name: "Ada Lovelace", email: "ada@example.test", given_name: "Ada" },
                {
                  id: "acc-2",
                  name: "Alan Turing",
                  email: "alan@example.test",
                  given_name: "Alan",
                },
              ],
            }),
          );
          return;
        }
        if (req.url?.startsWith("/fedcm/client_metadata")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({}));
          return;
        }
        if (req.url === "/fedcm/id_assertion") {
          let body = "";
          req.on("data", (chunk: Buffer) => {
            body += chunk.toString("utf8");
          });
          req.on("end", () => {
            const params = new URLSearchParams(body);
            const accountId = params.get("account_id") ?? "unknown";
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ token: `fedcm-token-${accountId}` }));
          });
          return;
        }
        if (req.url === "/protected") {
          if (req.headers.authorization !== expectedAuth) {
            res.writeHead(401, {
              "WWW-Authenticate": 'Basic realm="Squire Staging"',
              "Content-Type": "text/plain",
            });
            res.end("Authentication required");
            return;
          }
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end("<html><body><h1 id='auth-ok'>Basic Auth Succeeded</h1></body></html>");
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
          <html>
            <body style="margin:0;padding:24px;background:#fff;color:#111;font:16px sans-serif">
              <div style="margin-bottom:20px">
                <label for="region">Region</label><br/>
                <select id="region" aria-label="Region" style="width:260px;height:44px;font-size:18px">
                  <option value="us-east">US East</option>
                  <optgroup label="Europe">
                    <option value="eu-west">EU West</option>
                    <option value="eu-central">EU Central</option>
                  </optgroup>
                </select>
                <span id="region-events">0</span>
              </div>
              <div style="margin-bottom:20px">
                <input id="upload" type="file" multiple accept=".txt" style="width:260px;height:44px;font-size:16px" />
                <pre id="upload-status">none</pre>
              </div>
              <script>
                window.__regionChanges = 0;
                document.getElementById("region").addEventListener("change", () => {
                  window.__regionChanges++;
                  document.getElementById("region-events").textContent = String(window.__regionChanges);
                });
                document.getElementById("upload").addEventListener("change", async (e) => {
                  const files = Array.from(e.target.files || []);
                  if (files.length === 0) {
                    document.getElementById("upload-status").textContent = "empty";
                    return;
                  }
                  const parts = await Promise.all(files.map(async (f) => f.name + ":" + (await f.text())));
                  document.getElementById("upload-status").textContent = parts.join("|");
                });
                window.startFedCm = (nonce) => {
                  window.__fedcmResult = null;
                  navigator.credentials
                    .get({
                      identity: {
                        providers: [
                          {
                            configURL: ${JSON.stringify(`${origin}/fedcm/config.json`)},
                            clientId: "squire-phase2-test",
                            nonce,
                          },
                        ],
                      },
                      mediation: "required",
                    })
                    .then((cred) => {
                      window.__fedcmResult = { ok: true, token: cred && cred.token ? String(cred.token) : "" };
                    })
                    .catch((err) => {
                      window.__fedcmResult = { ok: false, name: err && err.name ? String(err.name) : String(err) };
                    });
                };
              </script>
            </body>
          </html>`);
      });
      cleanups.push(() => fixture.close());

      // Launch TARGET Chrome HEADED under private Xvfb on Linux (so native `<select>`
      // exercises real headed Chrome OS-dropdown interception, not headless).
      const targetChrome = await SquirewrightDriver.launch({
        executablePath: CHROME_BINARY!,
        headless: !HAS_XVFB,
        env: { ...process.env, DISPLAY: "" },
        windowSize: { width: 800, height: 600 },
      });
      cleanups.push(() => targetChrome.close());
      const initialTargetPage = await targetChrome.currentPage();
      await targetChrome.navigate(`${fixture.origin}/`, initialTargetPage.handle);
      const targetPage = await targetChrome.currentPage();

      const gateway = new ShareGateway({ env: { TRUSTY_SQUIRE_SHARE_LOCAL_ONLY: "1" } });
      cleanups.push(() => gateway.close());

      const provider = createSquirewrightLiveShareProvider(targetChrome, {
        gateway,
        handoffBaseUrl: fixture.origin,
      });
      cleanups.push(async () => {
        await provider.stopShare();
      });

      const started = await provider.startShare({
        handle: targetPage.handle,
        mode: "takeover",
      });

      const viewerChrome = await SquirewrightDriver.launch({
        executablePath: CHROME_BINARY!,
        headless: true,
        windowSize: { width: 1024, height: 768 },
      });
      cleanups.push(() => viewerChrome.close());
      const initialViewerPage = await viewerChrome.currentPage();
      await viewerChrome.navigate(started.url, initialViewerPage.handle);
      const viewerPage = await viewerChrome.currentPage();

      // Wait until live stream and WebAuthn notice banner render in share.html.
      await vi.waitFor(
        async () => {
          const ui = (await viewerChrome.evaluate(
            viewerPage.handle,
            `({
              origin: document.getElementById("origin-bar")?.textContent || "",
              canvasW: document.getElementById("canvas")?.width || 0,
              bannerVisible: !document.getElementById("webauthn-banner")?.hidden,
              bannerText: document.getElementById("webauthn-banner-text")?.textContent || ""
            })`,
          )) as { origin: string; canvasW: number; bannerVisible: boolean; bannerText: string };
          expect(ui.origin).toBe(fixture.origin);
          expect(ui.canvasW).toBeGreaterThan(0);
          expect(ui.bannerVisible).toBe(true);
          expect(ui.bannerText).toContain("Try another way");
        },
        { timeout: 10_000 },
      );

      // 1. WebAuthn fast-fail across BOTH `credentials.get` AND `credentials.create`
      //    (covering required/preferred/discouraged and platform/cross-platform attachments).
      const targetCdpSid = targetChrome.getPageCdpSessionId(targetPage.handle);
      const webauthnStartedAt = Date.now();
      const webauthnMatrix = await targetChrome.client.send<{
        result?: { value?: Record<string, { ok: boolean; name: string }> };
      }>(
        "Runtime.evaluate",
        {
          userGesture: true,
          awaitPromise: true,
          returnByValue: true,
          expression: `(async () => {
            const run = async (fn) => {
              try {
                await fn();
                return { ok: true, name: "" };
              } catch (err) {
                return { ok: false, name: err && err.name ? String(err.name) : String(err) };
              }
            };
            const baseCreate = {
              challenge: new Uint8Array(32),
              rp: { name: "Test", id: "localhost" },
              user: { id: new Uint8Array(8), name: "u", displayName: "u" },
              pubKeyCredParams: [{ type: "public-key", alg: -7 }],
              timeout: 60000,
            };
            return {
              getRequired: await run(() => navigator.credentials.get({ publicKey: { challenge: new Uint8Array(32), userVerification: "required", timeout: 60000 } })),
              getPreferred: await run(() => navigator.credentials.get({ publicKey: { challenge: new Uint8Array(32), userVerification: "preferred", timeout: 60000 } })),
              getDiscouraged: await run(() => navigator.credentials.get({ publicKey: { challenge: new Uint8Array(32), userVerification: "discouraged", timeout: 60000 } })),
              createPlatformPreferred: await run(() => navigator.credentials.create({ publicKey: { ...baseCreate, authenticatorSelection: { authenticatorAttachment: "platform", userVerification: "preferred" } } })),
              createPlatformDiscouraged: await run(() => navigator.credentials.create({ publicKey: { ...baseCreate, authenticatorSelection: { authenticatorAttachment: "platform", userVerification: "discouraged" } } })),
              createCrossPlatform: await run(() => navigator.credentials.create({ publicKey: { ...baseCreate, authenticatorSelection: { authenticatorAttachment: "cross-platform", userVerification: "discouraged" } } })),
            };
          })()`,
        },
        { sessionId: targetCdpSid, timeoutMs: 8_000 },
      );
      expect(Date.now() - webauthnStartedAt).toBeLessThan(5_000);
      const results = webauthnMatrix.result?.value ?? {};
      for (const key of [
        "getRequired",
        "getPreferred",
        "getDiscouraged",
        "createPlatformPreferred",
        "createPlatformDiscouraged",
        "createCrossPlatform",
      ]) {
        expect(results[key], key).toEqual({ ok: false, name: "NotAllowedError" });
      }

      // 2. Native `<select>` in HEADED Chrome under Xvfb: click `<select>` on `#canvas` ->
      //    `#select-dialog` renders all options -> pick "EU Central" -> updates value & fires change!
      const selectBox = (await targetChrome.evaluate(
        targetPage.handle,
        `(() => {
          const r = document.getElementById("region").getBoundingClientRect();
          return {
            nx: (r.left + r.width / 2) / window.innerWidth,
            ny: (r.top + r.height / 2) / window.innerHeight
          };
        })()`,
      )) as { nx: number; ny: number };

      await viewerChrome.evaluate(
        viewerPage.handle,
        `(({ nx, ny }) => {
          const canvas = document.getElementById("canvas");
          const b = canvas.getBoundingClientRect();
          const imageRatio = canvas.width / canvas.height;
          const boxRatio = b.width / b.height;
          const width = boxRatio > imageRatio ? b.height * imageRatio : b.width;
          const height = boxRatio > imageRatio ? b.height : b.width / imageRatio;
          const left = b.left + (b.width - width) / 2;
          const top = b.top + (b.height - height) / 2;
          const clientX = left + nx * width;
          const clientY = top + ny * height;
          canvas.dispatchEvent(new PointerEvent("pointerdown", { clientX, clientY, button: 0, pointerId: 1, pointerType: "mouse", bubbles: true, cancelable: true }));
          canvas.dispatchEvent(new PointerEvent("pointerup", { clientX, clientY, button: 0, pointerId: 1, pointerType: "mouse", bubbles: true, cancelable: true }));
        })(${JSON.stringify(selectBox)})`,
      );

      await vi.waitFor(
        async () => {
          const selectUi = (await viewerChrome.evaluate(
            viewerPage.handle,
            `({
              visible: !document.getElementById("select-dialog").hidden,
              title: document.getElementById("select-title").textContent,
              options: Array.from(document.querySelectorAll("#select-options button")).map((b) => b.textContent)
            })`,
          )) as { visible: boolean; title: string; options: string[] };
          expect(selectUi.visible).toBe(true);
          expect(selectUi.title).toBe("Region");
          expect(selectUi.options).toEqual(["US East", "EU West", "EU Central"]);
        },
        { timeout: 5_000 },
      );

      await viewerChrome.evaluate(
        viewerPage.handle,
        `document.querySelector('#select-options button[data-option-index="2"]').click()`,
      );

      await vi.waitFor(
        async () => {
          const targetSelect = (await targetChrome.evaluate(
            targetPage.handle,
            `({
              value: document.getElementById("region").value,
              changes: window.__regionChanges
            })`,
          )) as { value: string; changes: number };
          expect(targetSelect).toEqual({ value: "eu-central", changes: 1 });
        },
        { timeout: 5_000 },
      );

      // 3. File chooser: prove dismiss, over-limit combined batch error (keeping picker open),
      //    and valid retry delivering exact file contents to `<input type="file">`.
      const uploadBox = (await targetChrome.evaluate(
        targetPage.handle,
        `(() => {
          const r = document.getElementById("upload").getBoundingClientRect();
          return {
            nx: (r.left + Math.min(40, r.width / 2)) / window.innerWidth,
            ny: (r.top + r.height / 2) / window.innerHeight
          };
        })()`,
      )) as { nx: number; ny: number };

      const clickUploadOnCanvas = async () => {
        await viewerChrome.evaluate(
          viewerPage.handle,
          `(({ nx, ny }) => {
            const canvas = document.getElementById("canvas");
            const b = canvas.getBoundingClientRect();
            const imageRatio = canvas.width / canvas.height;
            const boxRatio = b.width / b.height;
            const width = boxRatio > imageRatio ? b.height * imageRatio : b.width;
            const height = boxRatio > imageRatio ? b.height : b.width / imageRatio;
            const left = b.left + (b.width - width) / 2;
            const top = b.top + (b.height - height) / 2;
            const clientX = left + nx * width;
            const clientY = top + ny * height;
            canvas.dispatchEvent(new PointerEvent("pointerdown", { clientX, clientY, button: 0, pointerId: 1, pointerType: "mouse", bubbles: true, cancelable: true }));
            canvas.dispatchEvent(new PointerEvent("pointerup", { clientX, clientY, button: 0, pointerId: 1, pointerType: "mouse", bubbles: true, cancelable: true }));
          })(${JSON.stringify(uploadBox)})`,
        );
      };

      await clickUploadOnCanvas();
      await vi.waitFor(
        async () => {
          expect(
            await viewerChrome.evaluate(
              viewerPage.handle,
              `!document.getElementById("file-chooser-dialog").hidden`,
            ),
          ).toBe(true);
        },
        { timeout: 5_000 },
      );

      // Dismiss cleanly first.
      await viewerChrome.evaluate(
        viewerPage.handle,
        `document.getElementById("file-chooser-dismiss").click()`,
      );
      await vi.waitFor(
        async () => {
          expect(
            await viewerChrome.evaluate(
              viewerPage.handle,
              `document.getElementById("file-chooser-dialog").hidden`,
            ),
          ).toBe(true);
        },
        { timeout: 5_000 },
      );

      // Re-open, attempt an over-limit combined batch (3 x 4 MiB = 12 MiB > 10 MiB total,
      // while each individual file <= 5 MiB) -> picker MUST stay open with an actionable error!
      await clickUploadOnCanvas();
      await vi.waitFor(
        async () => {
          expect(
            await viewerChrome.evaluate(
              viewerPage.handle,
              `!document.getElementById("file-chooser-dialog").hidden`,
            ),
          ).toBe(true);
        },
        { timeout: 5_000 },
      );

      const overLimitUi = (await viewerChrome.evaluate(
        viewerPage.handle,
        `(() => {
          const dt = new DataTransfer();
          const fourMb = new Uint8Array(4 * 1024 * 1024);
          dt.items.add(new File([fourMb], "part1.txt", { type: "text/plain" }));
          dt.items.add(new File([fourMb], "part2.txt", { type: "text/plain" }));
          dt.items.add(new File([fourMb], "part3.txt", { type: "text/plain" }));
          const input = document.getElementById("file-chooser-input");
          input.files = dt.files;
          document.getElementById("file-chooser-upload").click();
          return {
            dialogStillOpen: !document.getElementById("file-chooser-dialog").hidden,
            errorVisible: !document.getElementById("file-chooser-error").hidden,
            errorText: document.getElementById("file-chooser-error").textContent || ""
          };
        })()`,
      )) as { dialogStillOpen: boolean; errorVisible: boolean; errorText: string };
      expect(overLimitUi.dialogStillOpen).toBe(true);
      expect(overLimitUi.errorVisible).toBe(true);
      expect(overLimitUi.errorText).toContain("10 MB");

      // Valid retry while the same picker stays open reaches `<input type="file">`.
      await viewerChrome.evaluate(
        viewerPage.handle,
        `(() => {
          const dt = new DataTransfer();
          dt.items.add(new File(["phase2-upload-ok"], "receipt.txt", { type: "text/plain" }));
          const input = document.getElementById("file-chooser-input");
          input.files = dt.files;
          document.getElementById("file-chooser-upload").click();
        })()`,
      );

      await vi.waitFor(
        async () => {
          const status = (await targetChrome.evaluate(
            targetPage.handle,
            `document.getElementById("upload-status").textContent`,
          )) as string;
          expect(status).toContain("receipt.txt:phase2-upload-ok");
        },
        { timeout: 5_000 },
      );
      await vi.waitFor(
        async () => {
          expect(
            await viewerChrome.evaluate(
              viewerPage.handle,
              `document.getElementById("file-chooser-dialog").hidden`,
            ),
          ).toBe(true);
        },
        { timeout: 5_000 },
      );

      // 4. Live Chrome-generated FedCM (ZERO stubs, ZERO injected events):
      //    4a. Account selection -> real `FedCm.dialogShown` -> `#fedcm-dialog` -> click Alan Turing
      //        -> real `FedCm.selectAccount` resolves `navigator.credentials.get` with real IdP token!
      await targetChrome.evaluate(targetPage.handle, `window.startFedCm("nonce-select")`);

      await vi.waitFor(
        async () => {
          const fedcmUi = (await viewerChrome.evaluate(
            viewerPage.handle,
            `({
              visible: !document.getElementById("fedcm-dialog").hidden,
              accounts: Array.from(document.querySelectorAll("#fedcm-accounts button")).map((b) => b.textContent)
            })`,
          )) as { visible: boolean; accounts: string[] };
          expect(fedcmUi.visible).toBe(true);
          expect(fedcmUi.accounts).toHaveLength(2);
          expect(fedcmUi.accounts[1]).toContain("Alan Turing");
        },
        { timeout: 8_000 },
      );

      await viewerChrome.evaluate(
        viewerPage.handle,
        `document.querySelector('#fedcm-accounts button[data-account-index="1"]').click()`,
      );

      await vi.waitFor(
        async () => {
          const res = (await targetChrome.evaluate(targetPage.handle, `window.__fedcmResult`)) as {
            ok: boolean;
            token?: string;
          } | null;
          expect(res).toEqual({ ok: true, token: "fedcm-token-acc-2" });
        },
        { timeout: 8_000 },
      );

      //    4b. Dismissal -> real `FedCm.dialogShown` -> click Cancel -> real `FedCm.dismissDialog`
      //        rejects `navigator.credentials.get` cleanly!
      await targetChrome.evaluate(targetPage.handle, `window.startFedCm("nonce-dismiss")`);

      await vi.waitFor(
        async () => {
          expect(
            await viewerChrome.evaluate(
              viewerPage.handle,
              `!document.getElementById("fedcm-dialog").hidden`,
            ),
          ).toBe(true);
        },
        { timeout: 8_000 },
      );

      await viewerChrome.evaluate(
        viewerPage.handle,
        `document.getElementById("fedcm-dismiss").click()`,
      );

      await vi.waitFor(
        async () => {
          const res = (await targetChrome.evaluate(targetPage.handle, `window.__fedcmResult`)) as {
            ok: boolean;
            name?: string;
          } | null;
          expect(res?.ok).toBe(false);
        },
        { timeout: 8_000 },
      );

      // 5. HTTP Basic Auth (real 401 -> real Chrome Fetch.authRequired -> share.html #auth-dialog
      //    -> Fetch.continueWithAuth -> 200 OK page + immediately scrubbed inputs).
      const navPromise = targetChrome.navigate(`${fixture.origin}/protected`, targetPage.handle);

      await vi.waitFor(
        async () => {
          const authUi = (await viewerChrome.evaluate(
            viewerPage.handle,
            `({
              visible: !document.getElementById("auth-dialog").hidden,
              subtitle: document.getElementById("auth-subtitle").textContent
            })`,
          )) as { visible: boolean; subtitle: string };
          expect(authUi.visible).toBe(true);
          expect(authUi.subtitle).toContain("Squire Staging");
        },
        { timeout: 8_000 },
      );

      await viewerChrome.evaluate(
        viewerPage.handle,
        `(() => {
          document.getElementById("auth-username").value = "alice";
          document.getElementById("auth-password").value = "s3cr3t-pass";
          document.getElementById("auth-submit").click();
        })()`,
      );

      await navPromise;

      await vi.waitFor(
        async () => {
          const liveTargetPage = await targetChrome.currentPage();
          const text = (await targetChrome.evaluate(
            liveTargetPage.handle,
            `document.getElementById("auth-ok")?.textContent || ""`,
          )) as string;
          expect(text).toBe("Basic Auth Succeeded");
        },
        { timeout: 8_000 },
      );

      const scrubbed = (await viewerChrome.evaluate(
        viewerPage.handle,
        `({
          u: document.getElementById("auth-username").value,
          p: document.getElementById("auth-password").value,
          hidden: document.getElementById("auth-dialog").hidden
        })`,
      )) as { u: string; p: string; hidden: boolean };
      expect(scrubbed).toEqual({ u: "", p: "", hidden: true });
    }, 60_000);

    it(
      "ceremony.ts default ShareGateway Finish establishes a signed-in session on real /install/channels in a fresh Chrome profile via zero-URL WS + single-use /handoff",
      { timeout: 120_000 },
      async () => {
        const SESSION_SECRET = "phase2-channels-handoff-secret";
        const { buildServer } = await import(`${apiDir}server.ts`);
        const { buildInMemoryDeps } = await import(`${apiDir}services/deps.ts`);
        const { issueSession, signSessionJwt, SESSION_COOKIE_NAME } = await import(
          `${apiDir}auth/session.ts`
        );

        const nextPort = await unusedPort();
        const nextOrigin = `http://127.0.0.1:${nextPort}`;
        const deps = buildInMemoryDeps({ sessionSecret: SESSION_SECRET });
        const account = await deps.accountStore.createAccount(
          "phase2-handoff@example.test",
          "Phase 2 User",
        );
        const { record, jwt } = issueSession({
          account_id: account.id,
          ip: null,
          user_agent: null,
          now: new Date(),
        });
        await deps.sessionStore.insert(record);
        const ownerCookieValue = signSessionJwt(jwt, SESSION_SECRET);
        const ownerCookieHeader = `${SESSION_COOKIE_NAME}=${ownerCookieValue}`;

        const app = await buildServer({
          deps,
          installBaseUrl: `${nextOrigin}/install`,
        });
        await app.listen({ host: "127.0.0.1", port: 0 });
        cleanups.push(async () => {
          app.server.closeAllConnections?.();
          await app.close();
        });
        const apiAddr = app.server.address();
        if (apiAddr === null || typeof apiAddr === "string") throw new Error("missing api addr");
        const apiOrigin = `http://127.0.0.1:${apiAddr.port}`;

        let exchangeCount = 0;
        const apiProxy = await startFixtureServer((req, res) => {
          const path = req.url ?? "/";
          const chunks: Buffer[] = [];
          req.on("data", (chunk: Buffer) => chunks.push(chunk));
          req.on("end", () => {
            const body = Buffer.concat(chunks);
            const run = async () => {
              const headers = new Headers();
              for (const [k, v] of Object.entries(req.headers)) {
                if (v === undefined || k === "host" || k === "content-length") continue;
                headers.set(k, Array.isArray(v) ? v.join(", ") : v);
              }
              const upstream = await fetch(`${apiOrigin}${path}`, {
                method: req.method ?? "GET",
                headers,
                ...(req.method !== "GET" && req.method !== "HEAD" && body.length > 0
                  ? { body }
                  : {}),
              });
              if (path === "/v1/mcp/install/handoff/exchange" && upstream.status === 200) {
                exchangeCount += 1;
              }
              const respBuf = Buffer.from(await upstream.arrayBuffer());
              const outHeaders: Record<string, string | string[]> = {};
              const setCookies =
                typeof upstream.headers.getSetCookie === "function"
                  ? upstream.headers.getSetCookie()
                  : [];
              upstream.headers.forEach((value, key) => {
                if (
                  key === "content-length" ||
                  key === "transfer-encoding" ||
                  key === "set-cookie"
                ) {
                  return;
                }
                outHeaders[key] = value;
              });
              if (setCookies.length > 0) outHeaders["set-cookie"] = setCookies;
              outHeaders["content-length"] = String(respBuf.length);
              res.writeHead(upstream.status, outHeaders);
              res.end(respBuf);
            };
            void run().catch((err) => {
              res.writeHead(502, { "content-type": "application/json" });
              res.end(JSON.stringify({ error: String(err) }));
            });
          });
        }, "127.0.0.1");
        cleanups.push(() => apiProxy.close());

        const requireWeb = createRequire(join(webDir, "package.json"));
        let webLogs = "";
        const webProc = spawn(
          process.execPath,
          [
            requireWeb.resolve("next/dist/bin/next"),
            "dev",
            "--hostname",
            "127.0.0.1",
            "--port",
            String(nextPort),
          ],
          {
            cwd: webDir,
            env: {
              ...process.env,
              NODE_ENV: "development",
              API_PROXY_TARGET: apiProxy.origin,
              NEXT_TELEMETRY_DISABLED: "1",
            },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        cleanups.push(() => stopChild(webProc));
        webProc.stdout!.on("data", (chunk) => {
          webLogs += String(chunk);
        });
        webProc.stderr!.on("data", (chunk) => {
          webLogs += String(chunk);
        });

        await vi.waitFor(
          async () => {
            if (webProc.exitCode !== null) throw new Error(`Next exited:\n${webLogs}`);
            const r = await fetch(`${nextOrigin}/install/channels`);
            expect(r.ok).toBe(true);
          },
          { timeout: 60_000, interval: 250 },
        );

        // Initiate a real install with a broker-held `handoff_capability`.
        const initRes = await app.inject({
          method: "POST",
          url: "/v1/mcp/install/initiate",
          payload: {},
        });
        expect(initRes.statusCode).toBe(201);
        const initBody = initRes.json() as {
          setup_code: string;
          confirm_url: string;
          handoff_capability: string;
        };
        expect(initBody.handoff_capability).toBeTruthy();

        const profileDir = mkdtempSync(join(tmpdir(), "ts-phase2-ceremony-profile-"));
        cleanups.push(() => rmSync(profileDir, { recursive: true, force: true }));

        vi.stubEnv("TRUSTY_SQUIRE_SHARE_LOCAL_ONLY", "1");
        vi.stubEnv("TRUSTY_SQUIRE_LEGACY_NOVNC", "");
        cleanups.push(() => {
          vi.unstubAllEnvs();
        });

        const operator = new OperatorBroker({
          registryBaseUrl: apiProxy.origin,
          defaultProfileDir: profileDir,
          pinDefaultProfileDir: true,
          squirewrightHeadless: true,
          cookieFlushHoldMs: 50,
        });
        cleanups.push(() => operator.shutdown());

        // Seed the broker's ceremony profile with the owner's web session cookie
        // (simulating the user having signed in inside the streamed ceremony browser).
        const baseOpenTab = operatorCeremonyTab(operator);
        const host = new BrokerCeremonyHost({
          profileDir,
          openTab: async (url, options) => {
            const tab = await baseOpenTab(url, options);
            // Set the owner's HttpOnly session cookie inside the broker Chrome so
            // `fetchInstallHandoffThroughTab` authenticates POST /handoff just like
            // a real Google sign-in inside the ceremony tab.
            const anyOp = operator as unknown as {
              replBridges: Map<string, { ceremonyDriver?: SquirewrightDriver }>;
            };
            const driver = [...anyOp.replBridges.values()].at(-1)?.ceremonyDriver;
            if (driver !== undefined) {
              await driver.client.send("Storage.setCookies", {
                cookies: [
                  {
                    name: SESSION_COOKIE_NAME,
                    value: ownerCookieValue,
                    domain: "127.0.0.1",
                    path: "/",
                    httpOnly: true,
                    secure: false,
                    sameSite: "Lax",
                  },
                ],
              });
            }
            return tab;
          },
          logoutProviders: async () => undefined,
          expose: async (input) =>
            await exposeCeremonyDisplay(input, {
              env: { TRUSTY_SQUIRE_LEGACY_NOVNC: "" },
              checkAlreadyVisible: () => ({ visible: false }),
            }),
          pollStatus: async () => {
            const r = await fetch(
              `${apiProxy.origin}/v1/mcp/install/${encodeURIComponent(initBody.setup_code)}/status`,
            );
            const b = (await r.json()) as Record<string, unknown>;
            if (b.status === "claimed" && typeof b.agent_session_token === "string") {
              return {
                status: "claimed",
                agent_session_token: b.agent_session_token,
                account_id: String(b.account_id ?? account.id),
                finished: b.finished === true,
              };
            }
            if (b.status === "delivered") {
              return { status: "delivered", finished: b.finished === true };
            }
            return { status: "pending" };
          },
          finalize: async () => ({
            api_base_url: apiProxy.origin,
            saved_at: new Date().toISOString(),
            agent_session_token: "tok-phase2",
            account_id: account.id,
          }),
          writeAgentConfigs: async () => undefined,
          detectProviders: async () => ["google"],
          log: () => undefined,
          pollIntervalMs: 80,
          handoffGraceMs: 1_500,
        });
        cleanups.push(() => host.shutdown());

        const view = await host.start({
          action: "start",
          confirmUrl: initBody.confirm_url,
          setupCode: initBody.setup_code,
          handoffCapability: initBody.handoff_capability,
          apiBase: apiProxy.origin,
          ttlMs: 120_000,
          callerHasDisplay: false,
          finalize: {
            baseSession: { api_base_url: apiProxy.origin, saved_at: new Date().toISOString() },
            applyServerPrefs: true,
            agentConfigs: [],
          },
        });
        expect(view.state).toBe("live");
        if (view.state !== "live" || view.browser_location.kind !== "virtual") {
          throw new Error(`Expected virtual live-share ceremony, got ${JSON.stringify(view)}`);
        }

        // Open the ShareGateway viewer in a COMPLETELY FRESH Chrome profile (zero cookies on web).
        const freshViewerProfile = mkdtempSync(join(tmpdir(), "ts-phase2-fresh-viewer-"));
        cleanups.push(() => rmSync(freshViewerProfile, { recursive: true, force: true }));
        const viewerChrome = await SquirewrightDriver.launch({
          executablePath: CHROME_BINARY!,
          profileDir: freshViewerProfile,
          headless: true,
        });
        cleanups.push(() => viewerChrome.close());
        const initialViewerPage = await viewerChrome.currentPage();
        await viewerChrome.navigate(view.browser_location.url, initialViewerPage.handle);
        const viewerPage = await viewerChrome.currentPage();

        await vi.waitFor(
          async () => {
            const ui = (await viewerChrome.evaluate(
              viewerPage.handle,
              `({
                origin: document.getElementById("origin-bar")?.textContent || "",
                w: document.getElementById("canvas")?.width || 0
              })`,
            )) as { origin: string; w: number };
            expect(ui.origin).toBe(nextOrigin);
            expect(ui.w).toBeGreaterThan(0);
          },
          { timeout: 10_000 },
        );

        // Claim and Finish the install on the real API -> broker fetches one-time handoff_url
        // through the ceremony tab, stores it server-side on ShareGateway, and broadcasts
        // zero-URL `{ type: "handoff" }` to the fresh viewer Chrome!
        const claimRes = await app.inject({
          method: "POST",
          url: `/v1/mcp/install/${initBody.setup_code}/claim`,
          headers: { cookie: ownerCookieHeader },
          payload: {
            tos_version: "2026-12",
            registry_enabled: true,
            consent_operator_inbox_otp: true,
            consent_captcha_solver: true,
          },
        });
        expect(claimRes.statusCode).toBe(200);
        const finishRes = await app.inject({
          method: "POST",
          url: `/v1/mcp/install/${initBody.setup_code}/finish`,
          headers: { cookie: ownerCookieHeader },
        });
        expect(finishRes.statusCode).toBe(200);

        // Fresh viewer Chrome MUST land signed-in on the real Channels page (zero second login!).
        await vi.waitFor(
          async () => {
            const liveViewerPage = await viewerChrome.currentPage();
            const state = (await viewerChrome.evaluate(
              liveViewerPage.handle,
              `({
                url: location.href,
                text: document.body?.innerText || ""
              })`,
            )) as { url: string; text: string };
            expect(state.url).toContain(`${nextOrigin}/install/channels`);
            expect(state.text).toContain("Set up approvals");
            expect(state.text).toContain("phase2-handoff@example.test");
            expect(state.text).not.toContain("Sign in to continue");
          },
          { timeout: 20_000, interval: 250 },
        );
        expect(exchangeCount).toBe(1);

        await vi.waitFor(() => expect(host.current()).toEqual({ state: "none" }), {
          timeout: 10_000,
        });
      },
    );

    it("SSH caller (callerHasDisplay=false) talking to a warm headed Xvfb desktop broker keeps the desktop tab active and focused while the remote ceremony opens and streams", async () => {
      const fixture = await startFixtureServer((req, res) => {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        if ((req.url ?? "/").startsWith("/install")) {
          res.end(
            `<!doctype html><html><body style="background:#0f172a;color:#f8fafc;font:20px sans-serif;padding:24px">` +
              `<h1 id="ceremony-heading">Remote SSH Ceremony Tab</h1>` +
              `<p>Streaming over ShareGateway without disturbing desktop focus</p>` +
              `</body></html>`,
          );
          return;
        }
        res.end(
          `<!doctype html><html><body style="background:#ffffff;color:#0f172a;font:20px sans-serif;padding:24px">` +
            `<h1 id="desktop-heading">Already Running Headed Desktop Broker</h1>` +
            `<script>` +
            `window.__focusLossEvents = [];` +
            `window.addEventListener('blur', () => window.__focusLossEvents.push('blur'));` +
            `document.addEventListener('visibilitychange', () => window.__focusLossEvents.push('visibility:' + document.visibilityState));` +
            `</script>` +
            `</body></html>`,
        );
      });
      cleanups.push(() => fixture.close());

      const profileDir = mkdtempSync(join(tmpdir(), "ts-phase2-ssh-desktop-broker-"));
      cleanups.push(() => rmSync(profileDir, { recursive: true, force: true }));

      const prevLocalOnly = process.env.TRUSTY_SQUIRE_SHARE_LOCAL_ONLY;
      const prevDisplay = process.env.DISPLAY;
      process.env.TRUSTY_SQUIRE_SHARE_LOCAL_ONLY = "1";
      // Clear host DISPLAY so Squirewright launches headed Chrome under a private Xvfb on Linux.
      if (HAS_XVFB) {
        process.env.DISPLAY = "";
      }
      cleanups.push(() => {
        if (prevLocalOnly === undefined) delete process.env.TRUSTY_SQUIRE_SHARE_LOCAL_ONLY;
        else process.env.TRUSTY_SQUIRE_SHARE_LOCAL_ONLY = prevLocalOnly;
        if (prevDisplay === undefined) delete process.env.DISPLAY;
        else process.env.DISPLAY = prevDisplay;
      });

      const operator = new OperatorBroker({
        registryBaseUrl: fixture.origin,
        defaultProfileDir: profileDir,
        pinDefaultProfileDir: true,
        squirewrightHeadless: !HAS_XVFB,
        cookieFlushHoldMs: 50,
      });
      cleanups.push(() => operator.shutdown());

      // 1. Broker already has an active HEADED desktop session running on its Chrome profile.
      const desktopPrincipal = { agentId: "desktop-agent", clientId: "desktop-client-1" };
      const existing = await operator.open(
        desktopPrincipal,
        { serviceUrl: `${fixture.origin}/existing`, repl: true, background: false },
        "req-existing-1",
      );
      expect(existing.sessionId).toBeTruthy();

      const bridges = (
        operator as unknown as {
          replBridges: Map<
            string,
            {
              ceremonyDriver?: SquirewrightDriver;
              ceremonySessionView?: { currentPage: () => Promise<{ handle: { pageId: string } }> };
            }
          >;
        }
      ).replBridges;
      const existingEntry = bridges.get(existing.sessionId!);
      const driver = existingEntry?.ceremonyDriver;
      expect(driver).toBeDefined();
      const existingPage = await existingEntry!.ceremonySessionView!.currentPage();
      const existingTargetId = driver!.getPageTargetId(existingPage.handle.pageId as never);
      const existingWindow = await driver!.client.send<{ windowId: number }>(
        "Browser.getWindowForTarget",
        { targetId: existingTargetId },
      );

      // Focus the desktop tab once (simulating an active desktop user on the headed Chrome
      // window under Xvfb; bare Xvfb has no window manager, so X11 FocusIn delivery to Blink
      // can settle asynchronously under parallel test load).
      const existingCdpSessionId = driver!.getPageCdpSessionId(existingPage.handle as never)!;
      await vi.waitFor(
        async () => {
          await driver!.client.send(
            "Target.activateTarget",
            { targetId: existingTargetId },
            { timeoutMs: 2_000 },
          );
          await driver!.client.send("Page.bringToFront", undefined, {
            sessionId: existingCdpSessionId,
            timeoutMs: 2_000,
          });
          await driver!.client.send(
            "Input.dispatchMouseEvent",
            { type: "mousePressed", x: 10, y: 10, button: "left", clickCount: 1 },
            { sessionId: existingCdpSessionId, timeoutMs: 2_000 },
          );
          await driver!.client.send(
            "Input.dispatchMouseEvent",
            { type: "mouseReleased", x: 10, y: 10, button: "left", clickCount: 1 },
            { sessionId: existingCdpSessionId, timeoutMs: 2_000 },
          );
          const ready = (await driver!.evaluate(
            existingPage.handle as never,
            `(() => {
              window.focus();
              return {
                userAgent: navigator.userAgent,
                visibilityState: document.visibilityState,
                hasFocus: document.hasFocus(),
              };
            })()`,
          )) as {
            userAgent: string;
            visibilityState: string;
            hasFocus: boolean;
          };
          if (HAS_XVFB) {
            expect(ready.userAgent).not.toContain("HeadlessChrome");
          }
          expect(ready.visibilityState).toBe("visible");
          expect(ready.hasFocus).toBe(true);
        },
        { timeout: 10_000, interval: 100 },
      );

      // Clear any focus/visibility transitions from initial window activation, then verify
      // the desktop tab starts visible and focused before the SSH ceremony begins.
      const beforeDesktopState = (await driver!.evaluate(
        existingPage.handle as never,
        `(() => {
          window.__focusLossEvents = [];
          return {
            visibilityState: document.visibilityState,
            hasFocus: document.hasFocus(),
            focusLossEvents: window.__focusLossEvents.slice(),
          };
        })()`,
      )) as {
        visibilityState: string;
        hasFocus: boolean;
        focusLossEvents: string[];
      };
      expect(beforeDesktopState.visibilityState).toBe("visible");
      expect(beforeDesktopState.hasFocus).toBe(true);
      expect(beforeDesktopState.focusLossEvents).toEqual([]);

      // 2. An SSH caller (`callerHasDisplay: false`) starts a ceremony on that same running
      // headed desktop broker and exposes it via ShareGateway.
      const sshTab = await operatorCeremonyTab(operator)(`${fixture.origin}/install`, {
        background: true,
        callerHasDisplay: false,
      });
      cleanups.push(() => sshTab.close());

      const ceremonyEntry = [...bridges.entries()].find(([id]) => id !== existing.sessionId)?.[1];
      expect(ceremonyEntry?.ceremonySessionView).toBeDefined();
      const ceremonyPage = await ceremonyEntry!.ceremonySessionView!.currentPage();
      const ceremonyTargetId = driver!.getPageTargetId(ceremonyPage.handle.pageId as never);
      const ceremonyWindow = await driver!.client.send<{ windowId: number }>(
        "Browser.getWindowForTarget",
        { targetId: ceremonyTargetId },
      );

      // Ceremony tab MUST open in the background of the existing window (NO new OS window popped!).
      expect(ceremonyWindow.windowId).toBe(existingWindow.windowId);

      // Expose the SSH ceremony tab over ShareGateway and attach a real viewer Chrome to stream it.
      const exposed = await exposeCeremonyDisplay(
        {
          tab: sshTab,
          profileDir,
          callerHasDisplay: false,
          confirmUrl: `${fixture.origin}/install`,
          ttlMs: 120_000,
          onExpired: () => undefined,
          windowControl: {
            showPhone: async () => ({ left: 0, top: 0, width: 1280, height: 800 }),
            restore: async () => undefined,
          },
        },
        {
          env: { TRUSTY_SQUIRE_LEGACY_NOVNC: "" },
        },
      );
      if (exposed.kind !== "exposed") {
        throw new Error(`Expected ShareGateway exposure, got ${JSON.stringify(exposed)}`);
      }
      expect(exposed.transport).toBe("live_share");
      cleanups.push(() => exposed.stop());

      const viewerProfile = mkdtempSync(join(tmpdir(), "ts-phase2-ssh-viewer-"));
      cleanups.push(() => rmSync(viewerProfile, { recursive: true, force: true }));
      const viewerChrome = await SquirewrightDriver.launch({
        executablePath: CHROME_BINARY!,
        profileDir: viewerProfile,
        headless: true,
      });
      cleanups.push(() => viewerChrome.close());
      const initialViewerPage = await viewerChrome.currentPage();
      await viewerChrome.navigate(exposed.url, initialViewerPage.handle);
      const viewerPage = await viewerChrome.currentPage();

      await vi.waitFor(
        async () => {
          const ui = (await viewerChrome.evaluate(
            viewerPage.handle,
            `(() => {
              const canvas = document.getElementById("canvas");
              const ctx = canvas?.getContext?.("2d");
              const px = ctx && canvas.width > 10 && canvas.height > 10
                ? Array.from(ctx.getImageData(4, 4, 1, 1).data)
                : null;
              return {
                origin: document.getElementById("origin-bar")?.textContent || "",
                w: canvas?.width || 0,
                h: canvas?.height || 0,
                px,
              };
            })()`,
          )) as { origin: string; w: number; h: number; px: number[] | null };
          expect(ui.origin).toBe(fixture.origin);
          expect(ui.w).toBeGreaterThan(0);
          expect(ui.h).toBeGreaterThan(0);
          // Pixel (4,4) must reflect the dark #0f172a ceremony page background (not blank white).
          expect(ui.px).not.toBeNull();
          expect(ui.px![0]!).toBeLessThan(40);
          expect(ui.px![1]!).toBeLessThan(50);
          expect(ui.px![2]!).toBeLessThan(70);
        },
        { timeout: 10_000 },
      );

      // 3. After the SSH ceremony tab opened AND streamed real frames to share.html, the
      // headed desktop tab MUST STILL be the active, visible, focused tab with zero focus-loss events!
      const afterDesktopState = (await driver!.evaluate(
        existingPage.handle as never,
        `({
          visibilityState: document.visibilityState,
          hasFocus: document.hasFocus(),
          focusLossEvents: window.__focusLossEvents.slice(),
        })`,
      )) as { visibilityState: string; hasFocus: boolean; focusLossEvents: string[] };
      expect(afterDesktopState.visibilityState).toBe("visible");
      expect(afterDesktopState.hasFocus).toBe(true);
      expect(afterDesktopState.focusLossEvents).toEqual([]);
    }, 30_000);
  },
);
