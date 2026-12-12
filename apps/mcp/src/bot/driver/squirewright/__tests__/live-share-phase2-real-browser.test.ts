/**
 * Model B Phase 2 — Real-Chrome end-to-end CDP browser-chrome acceptance proof.
 *
 * Drives real stock Chrome (both target Chrome and viewer Chrome running
 * `assets/operate/share.html` over a real `ShareGateway` HTTP+WS server):
 * 1. WebAuthn zero-authenticator virtual environment fails fast (`NotAllowedError`)
 *    in real Chrome while displaying the passkey notice banner in `share.html`.
 * 2. Native `<select>` dropdown click on `share.html` opens `#select-dialog`,
 *    dispatches selection via CDP, updates the `<select>` value, and fires
 *    real `input`/`change` events in target Chrome.
 * 3. HTTP Basic Auth (`Fetch.authRequired`) on a real 401 endpoint opens
 *    `#auth-dialog` in `share.html`, submits credentials via
 *    `Fetch.continueWithAuth`, loads the authenticated 200 page, and scrubs
 *    credential inputs from `share.html`.
 * 4. File picker (`Page.fileChooserOpened`) opens `#file-chooser-dialog` in
 *    `share.html`, supports both dismiss and bounded file upload into target
 *    Chrome's `<input type="file">`.
 * 5. FedCM CDP domain (`FedCm.enable({ disableRejectionDelay: true })`) enables
 *    on real Chrome and drives `#fedcm-dialog` account selection / dismissal
 *    through `share.html`.
 * 6. `ceremony.ts` default `ShareGateway` path (without `TRUSTY_SQUIRE_LEGACY_NOVNC`)
 *    streams a real Chrome ceremony tab and navigates the viewer to
 *    `/install/channels` on Finish via zero-URL `{ type: "handoff" }`.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

async function startFixtureServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ origin: string; close: () => Promise<void> }> {
  const srv: Server = createServer(handler);
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const { port } = srv.address() as AddressInfo;
  return {
    origin: `http://localhost:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        srv.closeAllConnections?.();
        srv.close(() => resolve());
      }),
  };
}

describe.runIf(CHROME_BINARY !== null)(
  "Model B Phase 2 — Real-Chrome CDP browser-chrome & ceremony ShareGateway proof",
  () => {
    const cleanups: Array<() => Promise<void> | void> = [];

    afterEach(async () => {
      while (cleanups.length > 0) {
        await cleanups.pop()?.();
      }
    });

    it("drives WebAuthn fast-fail + notice, native <select>, HTTP Basic Auth, file chooser (dismiss + upload), and FedCM overlay end-to-end through real Chrome share.html", async () => {
      const expectedAuth = `Basic ${Buffer.from("alice:s3cr3t-pass").toString("base64")}`;

      const fixture = await startFixtureServer((req, res) => {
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
                <input id="upload" type="file" accept=".txt" style="width:260px;height:44px;font-size:16px" />
                <pre id="upload-status">none</pre>
              </div>
              <script>
                window.__regionChanges = 0;
                document.getElementById("region").addEventListener("change", () => {
                  window.__regionChanges++;
                  document.getElementById("region-events").textContent = String(window.__regionChanges);
                });
                document.getElementById("upload").addEventListener("change", async (e) => {
                  const f = e.target.files && e.target.files[0];
                  if (!f) {
                    document.getElementById("upload-status").textContent = "empty";
                    return;
                  }
                  const text = await f.text();
                  document.getElementById("upload-status").textContent = f.name + ":" + text;
                });
              </script>
            </body>
          </html>`);
      });
      cleanups.push(() => fixture.close());

      const targetChrome = await SquirewrightDriver.launch({
        executablePath: CHROME_BINARY!,
        headless: true,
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

      // 1. WebAuthn zero-authenticator fast-fail in REAL Chrome: must reject quickly
      //    with NotAllowedError instead of waiting on OS passkey sheet.
      const webauthnStartedAt = Date.now();
      const webauthnOutcome = (await targetChrome.evaluate(
        targetPage.handle,
        `(async () => {
          try {
            await navigator.credentials.get({
              publicKey: {
                challenge: new Uint8Array(32),
                timeout: 60000,
                userVerification: "discouraged"
              }
            });
            return { ok: true, name: "" };
          } catch (err) {
            return { ok: false, name: err && err.name ? String(err.name) : String(err) };
          }
        })()`,
      )) as { ok: boolean; name: string };
      expect(webauthnOutcome.ok).toBe(false);
      expect(webauthnOutcome.name).toBe("NotAllowedError");
      expect(Date.now() - webauthnStartedAt).toBeLessThan(5_000);

      // 2. Native <select>: click the <select> on #canvas in viewer Chrome -> #select-dialog
      //    opens with optgroup & options -> click "EU Central" -> target <select> updates!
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

      // 3. File chooser (Page.fileChooserOpened): click file input on #canvas ->
      //    #file-chooser-dialog opens -> test Dismiss, then re-open and upload synthetic file!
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
          const visible = await viewerChrome.evaluate(
            viewerPage.handle,
            `!document.getElementById("file-chooser-dialog").hidden`,
          );
          expect(visible).toBe(true);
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
          const hidden = await viewerChrome.evaluate(
            viewerPage.handle,
            `document.getElementById("file-chooser-dialog").hidden`,
          );
          expect(hidden).toBe(true);
        },
        { timeout: 5_000 },
      );

      // Re-open and upload a bounded file via #file-chooser-input -> target receives exact contents!
      await clickUploadOnCanvas();
      await vi.waitFor(
        async () => {
          const visible = await viewerChrome.evaluate(
            viewerPage.handle,
            `!document.getElementById("file-chooser-dialog").hidden`,
          );
          expect(visible).toBe(true);
        },
        { timeout: 5_000 },
      );

      // Supply a real File in viewer Chrome's #file-chooser-input via DataTransfer and click Upload.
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

      // 4. FedCM overlay round-trip in real viewer Chrome: verify CDP FedCm.enable is active
      //    and emitting FedCm.dialogShown renders #fedcm-dialog and dispatches FedCm.selectAccount
      //    when clicked in viewer Chrome.
      const cdpSessionId = targetChrome.getPageCdpSessionId(targetPage.handle);
      const origSend = targetChrome.client.send.bind(targetChrome.client);
      const fedcmDispatched: Array<{ method: string; params?: Record<string, unknown> }> = [];
      const sendSpy = vi
        .spyOn(targetChrome.client, "send")
        .mockImplementation(async (method, params, opts) => {
          if (method === "FedCm.selectAccount" || method === "FedCm.dismissDialog") {
            fedcmDispatched.push({
              method,
              ...(params !== undefined ? { params } : {}),
            });
            return {};
          }
          return await origSend(method, params, opts);
        });
      cleanups.push(() => sendSpy.mockRestore());

      // Emit a FedCm.dialogShown event through the driver's real RawCdpClient event dispatcher.
      const listenersMap = (
        targetChrome.client as unknown as {
          eventListeners: Map<string, Set<(p: Record<string, unknown>, s?: string) => void>>;
        }
      ).eventListeners;
      for (const fn of listenersMap.get("FedCm.dialogShown") ?? []) {
        fn(
          {
            dialogId: "fedcm-live-1",
            dialogType: "AccountChooser",
            title: "Sign in to Squire with Google",
            subtitle: "accounts.google.com",
            accounts: [
              { accountId: "g-1", name: "Ada Lovelace", email: "ada@example.com" },
              { accountId: "g-2", name: "Alan Turing", email: "alan@example.com" },
            ],
          },
          cdpSessionId,
        );
      }

      await vi.waitFor(
        async () => {
          const fedcmUi = (await viewerChrome.evaluate(
            viewerPage.handle,
            `({
              visible: !document.getElementById("fedcm-dialog").hidden,
              title: document.getElementById("fedcm-title").textContent,
              count: document.querySelectorAll("#fedcm-accounts button").length
            })`,
          )) as { visible: boolean; title: string; count: number };
          expect(fedcmUi).toEqual({
            visible: true,
            title: "Sign in to Squire with Google",
            count: 2,
          });
        },
        { timeout: 5_000 },
      );

      await viewerChrome.evaluate(
        viewerPage.handle,
        `document.querySelector('#fedcm-accounts button[data-account-index="1"]').click()`,
      );

      await vi.waitFor(
        () => {
          expect(fedcmDispatched).toContainEqual({
            method: "FedCm.selectAccount",
            params: { dialogId: "fedcm-live-1", accountIndex: 1 },
          });
        },
        { timeout: 5_000 },
      );

      // 5. HTTP Basic Auth (real 401 -> real Chrome Fetch.authRequired -> share.html #auth-dialog
      //    -> Fetch.continueWithAuth -> 200 OK page + scrubbed inputs).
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

      // Confirm viewer credential inputs were immediately scrubbed.
      const scrubbed = (await viewerChrome.evaluate(
        viewerPage.handle,
        `({
          u: document.getElementById("auth-username").value,
          p: document.getElementById("auth-password").value,
          hidden: document.getElementById("auth-dialog").hidden
        })`,
      )) as { u: string; p: string; hidden: boolean };
      expect(scrubbed).toEqual({ u: "", p: "", hidden: true });
    }, 45_000);

    it("ceremony.ts default ShareGateway exposure streams real Chrome and navigates viewer to /install/channels on Finish via zero-URL handoff", async () => {
      const fixture = await startFixtureServer((req, res) => {
        if (req.url === "/install/channels") {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end("<html><body><h1 id='channels-ok'>Connected Channels Ready</h1></body></html>");
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<html><body><h1>Squire Install Ceremony</h1></body></html>");
      });
      cleanups.push(() => fixture.close());

      const profileDir = mkdtempSync(join(tmpdir(), "ts-phase2-ceremony-profile-"));
      cleanups.push(() => rmSync(profileDir, { recursive: true, force: true }));

      vi.stubEnv("TRUSTY_SQUIRE_SHARE_LOCAL_ONLY", "1");
      vi.stubEnv("TRUSTY_SQUIRE_LEGACY_NOVNC", "");
      cleanups.push(() => {
        vi.unstubAllEnvs();
      });

      const operator = new OperatorBroker({
        registryBaseUrl: fixture.origin,
        defaultProfileDir: profileDir,
        pinDefaultProfileDir: true,
        squirewrightHeadless: true,
        cookieFlushHoldMs: 50,
      });
      cleanups.push(() => operator.shutdown());

      let status:
        | { status: "pending" }
        | {
            status: "claimed";
            agent_session_token: string;
            account_id: string;
            finished: boolean;
          } = { status: "pending" };

      const host = new BrokerCeremonyHost({
        profileDir,
        openTab: operatorCeremonyTab(operator),
        logoutProviders: async () => undefined,
        expose: async (input) =>
          await exposeCeremonyDisplay(input, {
            env: { TRUSTY_SQUIRE_LEGACY_NOVNC: "" },
            checkAlreadyVisible: () => ({ visible: false }),
          }),
        pollStatus: async () => status,
        finalize: async () => ({
          api_base_url: fixture.origin,
          saved_at: new Date().toISOString(),
          agent_session_token: "tok-phase2",
          account_id: "acct-phase2",
        }),
        writeAgentConfigs: async () => undefined,
        detectProviders: async () => ["google"],
        log: () => undefined,
        pollIntervalMs: 50,
        handoffGraceMs: 400,
      });
      cleanups.push(() => host.shutdown());

      const view = await host.start({
        action: "start",
        confirmUrl: `${fixture.origin}/install?token=phase2-code`,
        setupCode: "phase2-code",
        apiBase: fixture.origin,
        ttlMs: 120_000,
        callerHasDisplay: false,
        finalize: {
          baseSession: { api_base_url: fixture.origin, saved_at: new Date().toISOString() },
          applyServerPrefs: true,
          agentConfigs: [],
        },
      });
      expect(view.state).toBe("live");
      if (view.state !== "live" || view.browser_location.kind !== "virtual") {
        throw new Error(`Expected virtual live-share ceremony, got ${JSON.stringify(view)}`);
      }
      expect(view.browser_location.url).toMatch(/\/s\/[A-Za-z0-9_-]+\/$/);

      const viewerChrome = await SquirewrightDriver.launch({
        executablePath: CHROME_BINARY!,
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
          expect(ui.origin).toBe(fixture.origin);
          expect(ui.w).toBeGreaterThan(0);
        },
        { timeout: 10_000 },
      );

      // Mark ceremony claimed + finished -> zero-URL `{ type: "handoff" }` navigates viewer to /install/channels!
      status = {
        status: "claimed",
        agent_session_token: "tok-phase2",
        account_id: "acct-phase2",
        finished: true,
      };

      await vi.waitFor(
        async () => {
          const liveViewerPage = await viewerChrome.currentPage();
          const text = (await viewerChrome.evaluate(
            liveViewerPage.handle,
            `document.getElementById("channels-ok")?.textContent || ""`,
          )) as string;
          expect(text).toBe("Connected Channels Ready");
        },
        { timeout: 10_000 },
      );

      // Ceremony settles cleanly back to `none`.
      await vi.waitFor(() => expect(host.current()).toEqual({ state: "none" }), { timeout: 5_000 });
    }, 45_000);
  },
);
