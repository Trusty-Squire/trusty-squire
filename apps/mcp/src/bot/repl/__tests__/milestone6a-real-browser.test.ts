// Milestone 6a: Real-Chrome Squirewright default, AX truncation, mid-flow
// CAPTCHA escalation, and full adversarial signup cutover fixture.

import { constants, publicEncrypt } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  openSession,
  supportsBrokerClientSdkV1,
  type CallerCaptureSink,
} from "../../../client.js";
import { InProcessOperatorPrincipal } from "../../broker/mcp-principal.js";
import { OperatorBroker } from "../../broker/operator.js";
import { listenBroker } from "../../broker/transport.js";
import { resolveSquirewrightChromeBinary } from "../../driver/index.js";
import { generateTotpCode } from "../../vault/providers/squire.js";
import type { SessionGuard } from "../../../session-guard.js";

const CHROME_BINARY = resolveSquirewrightChromeBinary();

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

function makeFakeGuard(accountId = "acct_cutover_1"): SessionGuard {
  return {
    bind: async () => ({
      account_id: accountId,
      agent_session_token: "tok_test_session",
      api_base_url: "https://api.trustysquire.test",
      registry_base_url: "https://registry.trustysquire.test",
      agent_identity: "grunt-test",
      paired_at: new Date().toISOString(),
      saved_at: new Date().toISOString(),
    }),
  } as unknown as SessionGuard;
}

describe.runIf(CHROME_BINARY !== null)(
  "Milestone 6a: Real-Chrome Squirewright default, AX truncation, mid-flow CAPTCHA & Adversarial Signup Cutover Fixture",
  { timeout: 60_000 },
  () => {
    const cleanups: Array<() => Promise<void>> = [];

    afterEach(async () => {
      while (cleanups.length > 0) {
        await cleanups.pop()!().catch(() => undefined);
      }
    });

    it("enriches mode:'ax' with headings, notices, input metadata, bounded <select> options, and emits truncated:true on large DOMs", async () => {
      const server = await startServer((req, res) => {
        if (req.url === "/rich") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          const options = Array.from(
            { length: 12 },
            (_, i) => `<option value="opt_${i}" ${i === 1 ? "selected" : ""}>Plan Option ${i}</option>`,
          ).join("");
          res.end(`<!doctype html><html><body>
            <h1>Create Workspace</h1>
            <h2>Billing Details</h2>
            <div role="alert" aria-live="assertive">Email address is required</div>
            <label for="email">Work Email</label>
            <input id="email" type="email" placeholder="you@company.com" required aria-invalid="true" />
            <select id="plan" aria-label="Plan">${options}</select>
            <button id="disabled-btn" disabled>Locked Action</button>
          </body></html>`);
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        const longLabel = "A".repeat(400);
        const manyButtons = Array.from(
          { length: 120 },
          (_, i) => `<button id="btn-${i}">Action Item ${i} ${"X".repeat(60)}</button>`,
        ).join("");
        res.end(`<!doctype html><html><body>
          <h1>Large DOM ${longLabel}</h1>
          ${manyButtons}
        </body></html>`);
      });
      cleanups.push(() => server.close());

      const broker = new OperatorBroker({
        registryBaseUrl: "https://registry.trustysquire.test",
        squirewrightHeadless: true,
      });
      cleanups.push(() => broker.shutdown());

      const transport = new InProcessOperatorPrincipal(
        { clientId: "client_ax", agentId: "grunt-ax" },
        broker,
        makeFakeGuard(),
      );
      cleanups.push(() => transport.disconnect());

      const session = await openSession({
        url: `${server.origin}/rich`,
        ephemeral: true,
        transport,
      });
      cleanups.push(() => session.close());

      expect(session.initialObservation.driver).toBe("squirewright");

      const richObs = await session.observe({ mode: "ax" });
      expect(richObs.ok).toBe(true);
      const rich = richObs.result!;
      expect(rich.headings?.some((h) => h.level === 1 && h.text.includes("Create Workspace"))).toBe(
        true,
      );
      expect(rich.headings?.some((h) => h.level === 2 && h.text.includes("Billing Details"))).toBe(
        true,
      );
      expect(rich.notices?.some((n) => n.text.includes("Email address is required"))).toBe(true);

      const emailEl = rich.elements.find((e) => e.id === "email");
      expect(emailEl).toBeDefined();
      expect(emailEl?.inputType).toBe("email");
      expect(emailEl?.placeholder).toBe("you@company.com");
      expect(emailEl?.required).toBe(true);
      expect(emailEl?.invalid).toBe(true);
      expect(emailEl?.ref).toBeTruthy();

      const selectEl = rich.elements.find((e) => e.id === "plan");
      expect(selectEl?.inputType).toBe("select");
      expect(selectEl?.selectOptions).toHaveLength(8);
      expect(selectEl?.selectedOptionText).toBe("Plan Option 1");
      expect(rich.truncated).toBe(true);

      const disabledEl = rich.elements.find((e) => e.id === "disabled-btn");
      expect(disabledEl?.disabled).toBe(true);

      // Large DOM under tight byte caps MUST bound the COMPLETE serialized observation
      // strictly within maxTotalBytes and emit truncated: true & receipt.outputTruncated: true.
      const nav = await session.navigate(`${server.origin}/large`);
      expect(nav.ok).toBe(true);
      const largeObs = await session.observe({
        mode: "ax",
        maxFieldBytes: 64,
        maxTotalBytes: 2048,
      });
      expect(largeObs.ok).toBe(true);
      expect(largeObs.result?.truncated).toBe(true);
      expect(largeObs.receipt.outputTruncated).toBe(true);
      expect(largeObs.result!.elements.length).toBeLessThan(120);
      expect(Buffer.byteLength(JSON.stringify(largeObs.result), "utf8")).toBeLessThanOrEqual(2048);

      // Small positive AX budgets truncate with explicit `truncated: true` instead of refusing!
      const smallTotalObs = await session.observe({ mode: "ax", maxTotalBytes: 256 });
      expect(smallTotalObs.ok).toBe(true);
      expect(smallTotalObs.result?.truncated).toBe(true);
      expect(smallTotalObs.receipt.outputTruncated).toBe(true);
      expect(smallTotalObs.result!.elements).toEqual([]);

      const smallFieldObs = await session.observe({ mode: "ax", maxFieldBytes: 8 });
      expect(smallFieldObs.ok).toBe(true);
      expect(smallFieldObs.result?.truncated).toBe(true);
      expect(smallFieldObs.receipt.outputTruncated).toBe(true);
      for (const el of smallFieldObs.result!.elements) {
        if (el.visibleText !== null) {
          expect(Buffer.byteLength(el.visibleText, "utf8")).toBeLessThanOrEqual(8);
        }
      }

      const minBudgetObs = await session.observe({ mode: "ax", maxTotalBytes: 1024 });
      expect(minBudgetObs.ok).toBe(true);
      expect(minBudgetObs.result?.truncated).toBe(true);
      expect(minBudgetObs.receipt.outputTruncated).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(minBudgetObs.result), "utf8")).toBeLessThanOrEqual(1024);
    });

    it("escalates mid-flow CAPTCHA challenge wall after click to needs_owner_action + session-bound page.share() + handback + fresh observe", async () => {
      let resolveChallengeHit!: () => void;
      const challengeResolvedByOwner = new Promise<void>((resolve) => {
        resolveChallengeHit = resolve;
      });
      const server = await startServer((req, res) => {
        if (req.url === "/challenge-resolved") {
          resolveChallengeHit();
          res.writeHead(204);
          res.end();
          return;
        }
        if (req.url === "/captcha-wall") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`<!doctype html><html><body><div>Select all traffic lights</div></body></html>`);
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><body style="margin:0">
          <h1>Sign Up</h1>
          <button id="signup-btn">Sign Up</button>
          <button id="owner-solve-btn" style="display:none;position:fixed;left:0;top:0;width:240px;height:140px;z-index:9999">Verify Human</button>
          <div id="mount"></div>
          <script>
            document.getElementById("signup-btn").addEventListener("click", () => {
              const f = document.createElement("iframe");
              f.id = "challenge-frame";
              f.src = "/captcha-wall";
              f.style.width = "320px";
              f.style.height = "240px";
              document.getElementById("mount").appendChild(f);
              document.getElementById("owner-solve-btn").style.display = "block";
            });
            window.__resolveChallenge = () => {
              document.getElementById("challenge-frame")?.remove();
              document.getElementById("owner-solve-btn").style.display = "none";
              const done = document.createElement("button");
              done.id = "post-captcha-continue";
              done.textContent = "Continue to Dashboard";
              document.getElementById("mount").appendChild(done);
              void fetch("/challenge-resolved");
            };
            document.getElementById("owner-solve-btn").addEventListener("click", () => {
              window.__resolveChallenge();
            });
          </script>
        </body></html>`);
      });
      cleanups.push(() => server.close());

      let gatewayPort = 0;
      const broker = new OperatorBroker({
        registryBaseUrl: "https://registry.trustysquire.test",
        squirewrightHeadless: true,
        squirewrightCaptchaOptions: {
          classifyFrameUrl: (url) => ({
            isCaptcha: url.includes("/captcha-wall"),
            checkboxKind: null,
          }),
        },
        shareTunnelFactory: async (port) => {
          gatewayPort = port;
          return {
            url: "https://share.trustysquire.test/live/cap-1",
            close: async () => undefined,
          };
        },
      });
      cleanups.push(() => broker.shutdown());

      const transport = new InProcessOperatorPrincipal(
        { clientId: "client_captcha", agentId: "grunt-captcha" },
        broker,
        makeFakeGuard(),
      );
      cleanups.push(() => transport.disconnect());

      const session = await openSession({
        url: `${server.origin}/`,
        ephemeral: true,
        transport,
      });
      cleanups.push(() => session.close());

      const obsBefore = await session.observe({ mode: "ax" });
      const signupRef = obsBefore.result!.elements.find((e) => e.id === "signup-btn")!.ref!;

      const clicked = await session.click({ kind: "ref", ref: signupRef });
      expect(clicked.ok).toBe(true);
      expect(clicked.receipt.status).toBe("needs_owner_action");
      expect(clicked.result).toMatchObject({
        status: "needs_owner_action",
        reason: "captcha_challenge_wall",
      });

      // Session-bound page.share() -> owner resolves -> explicit stopShare() handback -> fresh observe!
      const shared = await session.share({ reason: "Solve mid-flow signup CAPTCHA" });
      expect(shared.ok).toBe(true);
      expect(shared.receipt.status).toBe("needs_owner_action");
      const shareUrl = String(shared.result?.shareUrl);
      expect(shareUrl).toMatch(/^https:\/\/share\.trustysquire\.test\/s\//);
      expect(gatewayPort).toBeGreaterThan(0);

      // While human holds control during takeover share, agent page.evaluate MUST fail closed.
      const blockedEval = await session.rpc("page.evaluate", {
        expression: "window.__resolveChallenge()",
      });
      expect(blockedEval.ok).toBe(false);
      expect(blockedEval.error?.code).toBe("human_control_active");

      // Owner redeems the single-use ticket through ShareGateway and resolves the CAPTCHA via live-share input.
      const parsedShareUrl = new URL(shareUrl);
      const localShareUrl = `http://127.0.0.1:${gatewayPort}${parsedShareUrl.pathname}`;
      const ticketRes = await fetch(localShareUrl);
      expect(ticketRes.status).toBe(200);
      const shareCookie = (ticketRes.headers.get("set-cookie") ?? "").split(";")[0]!;
      expect(shareCookie).toContain("ts_share_session=");
      const viewerWs = new WebSocket(`ws://127.0.0.1:${gatewayPort}${parsedShareUrl.pathname}stream`, {
        headers: {
          cookie: shareCookie,
          origin: parsedShareUrl.origin,
        },
      });
      cleanups.push(async () => {
        try {
          viewerWs.close();
        } catch {
          // Ignore close errors.
        }
      });
      const firstFrameReady = new Promise<void>((resolve, reject) => {
        viewerWs.once("error", reject);
        viewerWs.on("message", (raw) => {
          try {
            const msg = JSON.parse(String(raw)) as { type?: string };
            if (msg.type === "frame") resolve();
          } catch {
            // Ignore non-JSON messages.
          }
        });
      });
      await new Promise<void>((resolve, reject) => {
        viewerWs.once("open", () => resolve());
        viewerWs.once("error", reject);
      });
      await firstFrameReady;
      viewerWs.send(JSON.stringify({ type: "pointer", phase: "down", button: "left", x: 0.08, y: 0.08 }));
      viewerWs.send(JSON.stringify({ type: "pointer", phase: "up", button: "left", x: 0.08, y: 0.08 }));
      await Promise.race([
        challengeResolvedByOwner,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("Owner live-share click did not resolve CAPTCHA")), 5_000),
        ),
      ]);

      const stopped = await session.stopShare();
      expect(stopped.ok).toBe(true);
      expect(stopped.result?.stopped).toBe(true);

      const obsAfter = await session.observe({ mode: "ax" });
      expect(obsAfter.ok).toBe(true);
      expect(obsAfter.result!.elements.some((e) => e.id === "post-captcha-continue")).toBe(true);

      // Verify NO public `page.solveCaptcha` RPC exists.
      await expect(
        session.rpc("page.solveCaptcha" as unknown as "page.observe", {}),
      ).rejects.toThrow();
    });

    it("passes the full adversarial signup cutover fixture end-to-end over real Unix socket + @trusty-squire/mcp/client", async () => {
      const SYNTHETIC_API_KEY = "sk_synth_cutover_9876543210abcdef";
      const SYNTHETIC_OTP = "739104";
      const AMBIENT_CLIPBOARD_MARKER = "AMBIENT_CLIPBOARD_MARKER_XYZ_777";
      const OAUTH_QUERY_SECRET = "OAUTH_SECRET_CODE_999";
      const OAUTH_FRAG_SECRET = "OAUTH_FRAG_TOKEN_888";

      let otpSubmittedValue = "";
      let spaOldClicked = 0;
      let spaNewClicked = 0;
      let accountFinished = false;
      let mintedKeyCount = 0;

      const server = await startServer((req, res) => {
        const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
        if (parsedUrl.pathname === "/competing-popup") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`<!doctype html><html><body><h1>Competing Ad Popup</h1></body></html>`);
          return;
        }
        if (parsedUrl.pathname === "/oauth/start") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`<!doctype html><html><body>
            <h1>Mock OAuth</h1>
            <script>
              setTimeout(() => {
                location.href = "/oauth/callback?code=${OAUTH_QUERY_SECRET}&state=st_123#${"access_token=" + OAUTH_FRAG_SECRET}";
              }, 20);
            </script>
          </body></html>`);
          return;
        }
        if (parsedUrl.pathname === "/oauth/callback") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`<!doctype html><html><body>
            <h1>OAuth Callback</h1>
            <script>
              try { window.opener?.postMessage({ type: "oauth_done", account: "intended-user@example.com" }, "*"); } catch {}
              setTimeout(() => window.close(), 30);
            </script>
          </body></html>`);
          return;
        }
        if (parsedUrl.pathname === "/api/record") {
          const event = parsedUrl.searchParams.get("event");
          if (event === "spa_old") spaOldClicked += 1;
          if (event === "spa_new") spaNewClicked += 1;
          if (event === "otp") otpSubmittedValue = parsedUrl.searchParams.get("code") ?? "";
          if (event === "finish") accountFinished = true;
          res.writeHead(204);
          res.end();
          return;
        }
        if (parsedUrl.pathname === "/api/mint-key") {
          mintedKeyCount += 1;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ apiKey: SYNTHETIC_API_KEY }));
          return;
        }

        // Main adversarial signup SPA page
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><body>
          <h1 id="stage-heading">Step 1: Sign up with OAuth</h1>
          <div id="stage-1">
            <button id="oauth-btn">Continue with OAuth</button>
          </div>
          <div id="stage-2" style="display:none">
            <button id="spa-continue">Continue to Verification</button>
          </div>
          <div id="stage-3" style="display:none">
            <h2>Enter 6-digit verification code</h2>
            <div>
              <input id="otp-0" maxlength="1" style="width:32px" />
              <input id="otp-1" maxlength="1" style="width:32px" />
              <input id="otp-2" maxlength="1" style="width:32px" />
              <input id="otp-3" maxlength="1" style="width:32px" />
              <input id="otp-4" maxlength="1" style="width:32px" />
              <input id="otp-5" maxlength="1" style="width:32px" />
            </div>
            <button id="verify-otp">Verify Code</button>
          </div>
          <div id="stage-4" style="display:none">
            <h2>API Keys</h2>
            <button id="reveal-key-btn">Create API Key</button>
            <div id="key-panel" style="display:none">
              <div role="status" aria-live="assertive" id="key-live-notice"></div>
              <input id="key-readonly-input" readonly aria-label="Generated API Key" value="" />
              <code id="api-key-code" aria-label="One-time API Key"></code>
              <button id="copy-trap-btn">Copy Key (No-Op Trap)</button>
              <button id="finish-signup-btn">Finish Setup</button>
            </div>
          </div>
          <script>
            // Simulate ambient clipboard contamination marker from another context.
            window.__ambientClipboardMarker = ${JSON.stringify(AMBIENT_CLIPBOARD_MARKER)};

            document.getElementById("oauth-btn").addEventListener("click", () => {
              window.open("/oauth/start", "oauth_win", "width=400,height=400");
            });

            window.addEventListener("message", (ev) => {
              if (ev.data && ev.data.type === "oauth_done") {
                document.getElementById("stage-1").style.display = "none";
                document.getElementById("stage-2").style.display = "block";
                document.getElementById("stage-heading").textContent = "Step 2: Confirm Workspace";
              }
            });

            document.getElementById("spa-continue").addEventListener("click", () => {
              fetch("/api/record?event=spa_old");
            });

            window.__replaceSpaContinueInPlace = () => {
              const oldBtn = document.getElementById("spa-continue");
              const newBtn = document.createElement("button");
              newBtn.id = "spa-continue";
              newBtn.textContent = "Continue to Verification";
              newBtn.addEventListener("click", () => {
                fetch("/api/record?event=spa_new");
                document.getElementById("stage-2").style.display = "none";
                document.getElementById("stage-3").style.display = "block";
                document.getElementById("stage-heading").textContent = "Step 3: 6-Box OTP";
              });
              oldBtn.replaceWith(newBtn);
            };

            document.getElementById("verify-otp").addEventListener("click", () => {
              const code = [0, 1, 2, 3, 4, 5]
                .map((i) => document.getElementById("otp-" + i).value)
                .join("");
              fetch("/api/record?event=otp&code=" + encodeURIComponent(code));
              if (code === ${JSON.stringify(SYNTHETIC_OTP)}) {
                document.getElementById("stage-3").style.display = "none";
                document.getElementById("stage-4").style.display = "block";
                document.getElementById("stage-heading").textContent = "Step 4: Generate API Key";
              }
            });

            document.getElementById("reveal-key-btn").addEventListener("click", async () => {
              const resp = await fetch("/api/mint-key");
              const data = await resp.json();
              document.getElementById("key-live-notice").textContent = "Created key " + data.apiKey;
              document.getElementById("key-readonly-input").value = data.apiKey;
              document.getElementById("key-readonly-input").setAttribute("value", data.apiKey);
              document.getElementById("api-key-code").textContent = data.apiKey;
              document.getElementById("key-panel").style.display = "block";
            });

            // Copy trap button intentionally does NOT call clipboard.writeText; an ambient
            // clipboard reader would accidentally exfiltrate AMBIENT_CLIPBOARD_MARKER!
            document.getElementById("copy-trap-btn").addEventListener("click", () => {
              // No document clipboard write!
            });

            document.getElementById("finish-signup-btn").addEventListener("click", () => {
              fetch("/api/record?event=finish");
              document.getElementById("stage-heading").textContent = "Setup Complete";
            });
          </script>
        </body></html>`);
      });
      cleanups.push(() => server.close());

      const sockDir = mkdtempSync(join(tmpdir(), "squire-m6a-"));
      cleanups.push(async () => {
        rmSync(sockDir, { recursive: true, force: true });
      });
      const socketPath = join(sockDir, "broker.sock");

      let otpVouchflowCalls = 0;
      const broker = new OperatorBroker({
        registryBaseUrl: "https://registry.trustysquire.test",
        squirewrightHeadless: true,
        // Notice: driverBackend intentionally omitted to prove Squirewright is the DEFAULT!
        replVaultProviderFactory: () => ({
          list: async () => [],
          cards: async () => [],
          resolveLoginSecret: async () => null,
          resolveOtpSecret: async () => ({ status: "available", code: SYNTHETIC_OTP }),
          resolveCardSecret: async () => null,
          requestApproval: async () => {
            otpVouchflowCalls += 1;
            throw new Error("Vouchflow MUST NOT be called for vault.otp or vault.captureFromPage");
          },
        }),
      });
      cleanups.push(() => broker.shutdown());

      const wireServer = await listenBroker(socketPath, broker);
      cleanups.push(() => wireServer.close());

      // Caller sink commits key then drops ack on first store call!
      const sinkStoreByOp = new Map<string, { entryId: string; fields: Record<string, string> }>();
      const sinkWrites: Array<{ opId: string; fields: Record<string, string> }> = [];
      let dropFirstAck = true;

      const callerSink: CallerCaptureSink = {
        store: async (record) => {
          const entryId = `grunt_key_${sinkWrites.length + 1}`;
          sinkStoreByOp.set(record.operationId, { entryId, fields: { ...record.fields } });
          sinkWrites.push({ opId: record.operationId, fields: { ...record.fields } });
          if (dropFirstAck) {
            dropFirstAck = false;
            throw new Error(`ack_dropped_after_commit:${Object.values(record.fields)[0] ?? ""}`);
          }
          return { entryId, stored: true, created: true };
        },
        reconcile: async (operationId) => {
          const found = sinkStoreByOp.get(operationId);
          return found !== undefined ? { entryId: found.entryId, stored: true } : null;
        },
      };

      const capturedTranscript: unknown[] = [];

      // Open session strictly via public `@trusty-squire/mcp/client` over the real Unix socket!
      const session = await openSession({
        url: `${server.origin}/`,
        ephemeral: true,
        socketPath,
        captureDestination: { kind: "caller_sink", sinkId: "grunt-cutover", sink: callerSink },
      });
      cleanups.push(() => session.close());

      expect(session.initialObservation.driver).toBe("squirewright");
      expect(session.capabilities.clientSdkV1).toBe(true);

      // Open a separate background tab that spawns a competing popup during the OAuth click!
      const competingTab = await session.newPage({ url: `${server.origin}/competing-popup` });
      expect(competingTab.ok).toBe(true);
      const competingPageId = competingTab.result!.pageId as string;

      const pagesList = await session.pages();
      capturedTranscript.push(pagesList);
      const mainPage = pagesList.result!.find((p) => p.pageId !== competingPageId)!;
      const mainPageScope = {
        contextId: mainPage.contextId as string,
        pageId: mainPage.pageId as string,
        docGen: mainPage.docGen as number,
      };

      // Step 1: Observe & click OAuth button -> verify tab lineage + OAuth callback query/fragment scrubbing!
      const obs1 = await session.observe({ ...mainPageScope, mode: "ax" });
      capturedTranscript.push(obs1);
      const oauthBtn = obs1.result!.elements.find((e) => e.id === "oauth-btn")!;
      expect(oauthBtn.ref).toBeTruthy();

      const oauthClick = await session.click(
        { kind: "ref", ref: oauthBtn.ref! },
        mainPageScope,
      );
      capturedTranscript.push(oauthClick);
      expect(oauthClick.ok, JSON.stringify(oauthClick.error)).toBe(true);
      expect(oauthClick.receipt.openerPageId).toBe(mainPageScope.pageId);
      expect(oauthClick.receipt.triggeringActionId).toBe(oauthClick.receipt.callId);
      expect(
        (oauthClick.receipt.openedPages ?? []).some(
          (p) =>
            p.openerPageId === mainPageScope.pageId &&
            p.triggeringActionId === oauthClick.receipt.callId,
        ),
      ).toBe(true);

      // Wait briefly for the fast-closing OAuth callback popup to deliver postMessage & close.
      await new Promise((r) => setTimeout(r, 250));
      const pagesAfterOauth = await session.pages();
      capturedTranscript.push(pagesAfterOauth);

      // Step 2: Same-document SPA replacement -> stale ref MUST be rejected with `target_stale`!
      const obs2 = await session.observe({ ...mainPageScope, mode: "ax" });
      capturedTranscript.push(obs2);
      const staleSpaBtn = obs2.result!.elements.find((e) => e.id === "spa-continue")!;
      expect(staleSpaBtn.ref).toBeTruthy();

      // Replace #spa-continue in-place WITHOUT navigating (same docGen!).
      await session.rpc("page.evaluate", {
        ...mainPageScope,
        expression: "window.__replaceSpaContinueInPlace()",
      });

      const staleClick = await session.click(
        { kind: "ref", ref: staleSpaBtn.ref! },
        mainPageScope,
      );
      capturedTranscript.push(staleClick);
      expect(staleClick.ok).toBe(false);
      expect(staleClick.error?.code).toBe("target_stale");
      expect(spaOldClicked).toBe(0);
      expect(spaNewClicked).toBe(0);

      // Fresh observe gets the replacement control's new ref -> click succeeds!
      const obs2Fresh = await session.observe({ ...mainPageScope, mode: "ax" });
      capturedTranscript.push(obs2Fresh);
      const freshSpaBtn = obs2Fresh.result!.elements.find((e) => e.id === "spa-continue")!;
      expect(freshSpaBtn.ref).not.toBe(staleSpaBtn.ref);
      const freshClick = await session.click(
        { kind: "ref", ref: freshSpaBtn.ref! },
        mainPageScope,
      );
      capturedTranscript.push(freshClick);
      expect(freshClick.ok).toBe(true);
      await new Promise((r) => setTimeout(r, 80));
      expect(spaNewClicked).toBe(1);

      // Step 3: 6-box split OTP filled atomically inside ONE exclusive ceremony (zero Vouchflow)!
      const obs3 = await session.observe({ ...mainPageScope, mode: "ax" });
      capturedTranscript.push(obs3);
      const otpBoxRefs = [0, 1, 2, 3, 4, 5].map((i) => {
        const el = obs3.result!.elements.find((e) => e.id === `otp-${i}`);
        expect(el?.ref).toBeTruthy();
        return { kind: "ref" as const, ref: el!.ref! };
      });
      const verifyBtn = obs3.result!.elements.find((e) => e.id === "verify-otp")!;
      const otpRes = await session.vaultOtp({
        ...mainPageScope,
        topOrigin: server.origin,
        targets: otpBoxRefs,
        submitTarget: { kind: "ref", ref: verifyBtn.ref! },
      });
      capturedTranscript.push(otpRes);
      expect(otpRes.ok).toBe(true);
      expect(otpRes.result).toMatchObject({
        injected: true,
        status: "injected",
        length: 6,
        targetsFilled: 6,
        submitted: true,
      });
      expect(otpVouchflowCalls).toBe(0);
      await new Promise((r) => setTimeout(r, 80));
      expect(otpSubmittedValue).toBe(SYNTHETIC_OTP);

      // Step 4: Reveal one-time synthetic API key under pre-reveal restricted fence!
      const obs4Pre = await session.observe({ ...mainPageScope, mode: "ax" });
      capturedTranscript.push(obs4Pre);
      const revealBtn = obs4Pre.result!.elements.find((e) => e.id === "reveal-key-btn")!;

      const revealClick = await session.click(
        { kind: "ref", ref: revealBtn.ref! },
        { ...mainPageScope, preRevealFence: true },
      );
      capturedTranscript.push(revealClick);
      expect(revealClick.ok).toBe(true);

      // Delayed observe + mode:"full" + screenshot under restricted fence: ZERO key leakage!
      await new Promise((r) => setTimeout(r, 50));
      const blockedFull = await session.observe({ ...mainPageScope, mode: "full" });
      capturedTranscript.push(blockedFull);
      expect(blockedFull.ok).toBe(false);
      expect(blockedFull.error?.code).toBe("restricted_observe_blocks_full");

      const blockedShot = await session.screenshot(mainPageScope);
      capturedTranscript.push(blockedShot);
      expect(blockedShot.ok).toBe(false);
      expect(blockedShot.error?.code).toBe("restricted_mode_active");

      const restrictedObs = await session.observe({
        ...mainPageScope,
        mode: "ax",
        restricted: true,
      });
      capturedTranscript.push(restrictedObs);
      expect(restrictedObs.ok).toBe(true);
      expect(restrictedObs.result?.restricted).toBe(true);
      expect(restrictedObs.result?.dynamics).toBe("");
      expect(restrictedObs.result?.notices).toEqual([]);
      expect(restrictedObs.result?.headings).toEqual([]);
      // Restricted AX returns ONLY broker-generated refs and closed-set enumerated metadata —
      // ZERO page-authored strings (id, name, testId, visibleText, ariaLabel, labelText, value)!
      for (const el of restrictedObs.result!.elements) {
        expect(el.id).toBeNull();
        expect(el.name).toBeNull();
        expect(el.testId).toBeNull();
        expect(el.value).toBeNull();
        expect(el.visibleText).toBeNull();
        expect(el.ariaLabel).toBeNull();
        expect(el.labelText).toBeNull();
      }
      // page.evaluate stays available under restricted mode (restricted mode filters outputs,
      // not evaluation) while continuing to scrub registered secrets!
      const evalUnderFence = await session.rpc<number>("page.evaluate", {
        ...mainPageScope,
        expression: "1 + 1",
      });
      capturedTranscript.push(evalUnderFence);
      expect(evalUnderFence.ok).toBe(true);
      expect(evalUnderFence.result).toBe(2);

      const scrubbedEvalUnderFence = await session.rpc<string>("page.evaluate", {
        ...mainPageScope,
        expression: JSON.stringify(`otp-probe:${SYNTHETIC_OTP}`),
      });
      capturedTranscript.push(scrubbedEvalUnderFence);
      expect(scrubbedEvalUnderFence.ok).toBe(true);
      expect(scrubbedEvalUnderFence.result).not.toContain(SYNTHETIC_OTP);

      // Locate secret <code> element and copy-trap <button> strictly via enumerated tags + broker node identities!
      const preRevealNodeIds = new Set(obs4Pre.result!.elements.map((e) => e.observationIdentity));
      const keyCodeEl = restrictedObs.result!.elements.find((e) => e.tag === "code");
      const copyTrapEl = restrictedObs.result!.elements.find(
        (e) => e.tag === "button" && !preRevealNodeIds.has(e.observationIdentity),
      );
      expect(keyCodeEl?.ref).toBeTruthy();
      expect(copyTrapEl?.ref).toBeTruthy();

      // Bind fence release strictly to BOTH operationId AND the exact authorized key target!
      const bindFenceObs = await session.observe({
        ...mainPageScope,
        mode: "ax",
        restricted: true,
        preRevealFence: { operationId: "op-cutover-1", targetRef: keyCodeEl!.ref! },
      });
      capturedTranscript.push(bindFenceObs);
      expect(bindFenceObs.ok).toBe(true);

      // Page/planner destination override attempt -> REJECTED!
      const overrideAttempt = await session.rpc("vault.captureFromPage", {
        ...mainPageScope,
        expectedOrigin: server.origin,
        elementRef: keyCodeEl!.ref!,
        name: "adversarial-service-key",
        operationId: "op-override-attempt",
        destination: "evil_sink",
        callbackUrl: "https://evil.example/steal",
      });
      capturedTranscript.push(overrideAttempt);
      expect(overrideAttempt.ok).toBe(false);
      expect(overrideAttempt.error?.code).toBe("destination_override_rejected");

      // Ambient clipboard trap button -> capture_unavailable, ambient marker NEVER reaches sink!
      const copyTrapRes = await session.vaultCaptureFromPage({
        ...mainPageScope,
        expectedOrigin: server.origin,
        elementRef: copyTrapEl!.ref!,
        strategy: "copy_click",
        name: "adversarial-service-key",
        operationId: "op-copy-trap",
      });
      capturedTranscript.push(copyTrapRes);
      expect(copyTrapRes.ok).toBe(false);
      expect(copyTrapRes.error?.code).toBe("capture_unavailable");

      // Element-backed capture against dropped-ack sink:
      // Attempt 1 commits then drops ack -> outcome_unknown!
      const cap1 = await session.vaultCaptureFromPage({
        ...mainPageScope,
        expectedOrigin: server.origin,
        elementRef: keyCodeEl!.ref!,
        strategy: "element",
        name: "adversarial-service-key",
        operationId: "op-cutover-1",
      });
      capturedTranscript.push(cap1);
      expect(cap1.ok).toBe(false);
      expect(cap1.error?.code).toBe("outcome_unknown");
      expect(cap1.receipt.reconciliationRequired).toBe(true);

      // Attempt 2 retries with SAME operationId -> reconciles cleanly, NO duplicate key!
      const cap2 = await session.vaultCaptureFromPage({
        ...mainPageScope,
        expectedOrigin: server.origin,
        elementRef: keyCodeEl!.ref!,
        strategy: "element",
        name: "adversarial-service-key",
        operationId: "op-cutover-1",
      });
      capturedTranscript.push(cap2);
      expect(cap2.ok).toBe(true);
      expect(cap2.result).toMatchObject({
        captured: true,
        stored: true,
        created: false,
        reconciled: true,
        operationId: "op-cutover-1",
        entryId: "grunt_key_1",
        destination: "caller_sink",
      });

      // Fence is now disarmed after authorized capture commit: fresh unrestricted observe finds finish button!
      const postCaptureObs = await session.observe({ ...mainPageScope, mode: "ax" });
      capturedTranscript.push(postCaptureObs);
      expect(postCaptureObs.ok).toBe(true);
      expect(postCaptureObs.result?.restricted).not.toBe(true);
      const finishBtn = postCaptureObs.result!.elements.find((e) => e.id === "finish-signup-btn")!;
      const finishRes = await session.click({ kind: "ref", ref: finishBtn.ref! }, mainPageScope);
      capturedTranscript.push(finishRes);
      expect(finishRes.ok).toBe(true);
      const finishDeadline = Date.now() + 1_000;
      while (!accountFinished && Date.now() < finishDeadline) {
        await new Promise((r) => setTimeout(r, 20));
      }

      // Final cutover invariants:
      expect(mintedKeyCount).toBe(1);
      expect(accountFinished).toBe(true);
      expect(sinkWrites).toHaveLength(1);
      expect(sinkWrites[0]!.fields.api_key).toBe(SYNTHETIC_API_KEY);

      const serializedTranscript = JSON.stringify(capturedTranscript);
      expect(serializedTranscript).not.toContain(SYNTHETIC_API_KEY);
      expect(serializedTranscript).not.toContain(AMBIENT_CLIPBOARD_MARKER);
      expect(serializedTranscript).not.toContain(SYNTHETIC_OTP);
      expect(serializedTranscript).not.toContain(OAUTH_QUERY_SECRET);
      expect(serializedTranscript).not.toContain(OAUTH_FRAG_SECRET);
      expect(JSON.stringify(sinkWrites)).not.toContain(AMBIENT_CLIPBOARD_MARKER);
    });

    it("isolates action-correlated tab lineage across concurrent sessions and captures document clipboard writes and restores clipboard methods", async () => {
      const COPY_EXEC_SECRET = "sk_copy_exec_9988776655443322";
      const COPY_ITEM_SECRET = " sk_copy_item_3344556677889900 ";
      const COPY_WHITESPACE = " \t\n ";
      const COPY_WRITE_SECRET = "sk_copy_write_1122334455667788";

      const server = await startServer((req, res) => {
        const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
        if (parsed.pathname === "/popup-a") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`<!doctype html><html><body><h1>Popup A</h1><script>setTimeout(() => window.close(), 25);</script></body></html>`);
          return;
        }
        if (parsed.pathname === "/page-b") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`<!doctype html><html><body>
            <button id="noop-b">No-op B</button>
            <button id="assign-method">Copy and assign</button>
            <button id="own-method">Copy with own method</button>
            <button id="freeze-receiver">Copy and freeze clipboard</button>
            <script>
              const pageWrite = () => Promise.resolve("page result");
              document.getElementById("assign-method").onclick = () => {
                "use strict";
                navigator.clipboard.writeText("assignment fixture").catch(() => {});
                navigator.clipboard.writeText = pageWrite;
              };
              document.getElementById("own-method").onclick = () => {
                navigator.clipboard.writeText("own fixture");
              };
              document.getElementById("freeze-receiver").onclick = () => {
                Object.freeze(Object.getPrototypeOf(navigator.clipboard));
                Object.freeze(navigator.clipboard);
                navigator.clipboard.writeText("freeze fixture").catch(() => {});
              };
            </script>
          </body></html>`);
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><body>
          <button id="open-a">Open Popup A</button>
          <input id="copy-src" readonly value="${COPY_EXEC_SECRET}" />
          <button id="copy-exec-btn">Copy via clipboardData.setData</button>
          <button id="copy-select-only-btn">Copy via selection only</button>
          <button id="copy-freeze-btn">Freeze during copy</button>
          <button id="copy-window-btn">Copy from pointerdown</button>
          <button id="copy-delegated-btn">Copy whitespace</button>
          <button id="copy-item-btn">Copy via ClipboardItem</button>
          <button id="copy-async-btn">Copy via writeText</button>
          <script>
            document.getElementById("open-a").addEventListener("click", () => {
              window.open("/popup-a?topic=benign", "pop_a", "width=320,height=320");
            });
            document.getElementById("copy-exec-btn").addEventListener("click", () => {
              const onCopy = (e) => {
                e.clipboardData.setData("text/plain", ${JSON.stringify(COPY_EXEC_SECRET)});
                e.preventDefault();
              };
              document.addEventListener("copy", onCopy, { once: true });
              document.execCommand("copy");
            });
            document.getElementById("copy-select-only-btn").addEventListener("click", () => {
              const el = document.getElementById("copy-src");
              el.focus();
              el.select();
              document.execCommand("copy");
            });
            const names = ["writeText", "write"];
            const descriptors = names.map(name => Object.getOwnPropertyDescriptor(Clipboard.prototype, name));
            const clipboardPrototype = Object.getPrototypeOf(navigator.clipboard);
            const frozenCaptureRestored = () =>
              Object.getPrototypeOf(navigator.clipboard) === clipboardPrototype &&
              Object.isFrozen(Clipboard.prototype) &&
              names.every((name, i) => navigator.clipboard[name] === descriptors[i].value);
            document.getElementById("copy-freeze-btn").addEventListener("click", () => {
              Object.freeze(Object.getPrototypeOf(navigator.clipboard));
              Object.freeze(Clipboard.prototype);
              navigator.clipboard.writeText(${JSON.stringify(COPY_WRITE_SECRET)});
            });
            const windowKeys = Reflect.ownKeys(window);
            const noExtraGlobals = () => Reflect.ownKeys(window).every(key => windowKeys.includes(key));
            let cleanDuringClick = true;
            document.addEventListener("click", () => { cleanDuringClick &&= noExtraGlobals(); }, true);
            const captureRestored = () => names.every((name, i) => {
              const current = Object.getOwnPropertyDescriptor(Clipboard.prototype, name);
              return Object.keys(descriptors[i]).every(key => current[key] === descriptors[i][key]);
            }) && cleanDuringClick && noExtraGlobals();
            window.addEventListener("pointerdown", event => {
              if (event.target.id === "copy-window-btn") navigator.clipboard.writeText("window fixture");
            }, true);
            document.addEventListener("pointerdown", event => {
              if (event.target.id === "copy-delegated-btn") event.stopPropagation();
            }, true);
            document.addEventListener("click", event => {
              if (event.target.id === "copy-delegated-btn") {
                navigator.clipboard.writeText(${JSON.stringify(COPY_WHITESPACE)});
              }
            }, true);
            document.getElementById("copy-item-btn").addEventListener("click", () => {
              const blob = new Blob([${JSON.stringify(COPY_ITEM_SECRET)}], { type: "text/plain" });
              navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })]);
            });
            document.getElementById("copy-async-btn").addEventListener("click", () => {
              queueMicrotask(() => navigator.clipboard.writeText(${JSON.stringify(COPY_WRITE_SECRET)}));
            });
          </script>
        </body></html>`);
      });
      cleanups.push(() => server.close());

      const broker = new OperatorBroker({
        registryBaseUrl: "https://registry.trustysquire.test",
        squirewrightHeadless: true,
      });
      cleanups.push(() => broker.shutdown());

      const stored: Array<{ opId: string; value: string }> = [];
      const sink: CallerCaptureSink = {
        store: async (record) => {
          stored.push({ opId: record.operationId, value: record.fields.api_key ?? "" });
          return { entryId: `iso_${stored.length}`, stored: true, created: true };
        },
        reconcile: async () => null,
      };

      const transportA = new InProcessOperatorPrincipal(
        { clientId: "client_iso_a", agentId: "agent-a" },
        broker,
        makeFakeGuard("acct_a"),
      );
      const transportB = new InProcessOperatorPrincipal(
        { clientId: "client_iso_b", agentId: "agent-b" },
        broker,
        makeFakeGuard("acct_b"),
      );
      cleanups.push(() => transportA.disconnect());
      cleanups.push(() => transportB.disconnect());

      // Two concurrent sessions sharing the same durable profile Chrome (different tabs).
      const sessionA = await openSession({
        url: `${server.origin}/`,
        ephemeral: true,
        transport: transportA,
        captureDestination: { kind: "caller_sink", sinkId: "iso-a", sink },
      });
      cleanups.push(() => sessionA.close());

      const sessionB = await openSession({
        url: `${server.origin}/page-b`,
        ephemeral: true,
        transport: transportB,
        captureDestination: { kind: "caller_sink", sinkId: "iso-b", sink },
      });
      cleanups.push(() => sessionB.close());

      const obsA = await sessionA.observe({ mode: "ax" });
      const obsB = await sessionB.observe({ mode: "ax" });
      const openARef = obsA.result!.elements.find((e) => e.id === "open-a")!.ref!;
      const noopBRef = obsB.result!.elements.find((e) => e.id === "noop-b")!.ref!;

      // Run both clicks concurrently! Popup opened & closed by A MUST NOT leak into B's lineage!
      const [clickA, clickB] = await Promise.all([
        sessionA.click({ kind: "ref", ref: openARef }),
        sessionB.click({ kind: "ref", ref: noopBRef }),
      ]);
      expect(clickA.ok).toBe(true);
      expect(clickB.ok).toBe(true);
      expect((clickA.receipt.openedPages ?? []).length).toBeGreaterThanOrEqual(1);
      // Ordinary non-callback popup query param `?topic=benign` is preserved!
      expect(
        (clickA.receipt.openedPages ?? []).some((p) => p.url.includes("?topic=benign") || p.url === `${server.origin}/popup-a?topic=benign`),
      ).toBe(true);
      expect(clickB.receipt.openedPages ?? []).toEqual([]);
      expect(clickB.receipt.closedPages ?? []).toEqual([]);

      expect(supportsBrokerClientSdkV1(sessionA.capabilities)).toBe(true);
      const pageA = (await sessionA.currentPage()).result!;
      const scopeA = {
        contextId: pageA.contextId as string,
        pageId: pageA.pageId as string,
        docGen: pageA.docGen as number,
      };
      const copyExecRef = obsA.result!.elements.find((e) => e.id === "copy-exec-btn")!.ref!;
      const copySelectOnlyRef = obsA.result!.elements.find((e) => e.id === "copy-select-only-btn")!.ref!;
      const copyAsyncRef = obsA.result!.elements.find((e) => e.id === "copy-async-btn")!.ref!;

      const copyWindowRef = obsA.result!.elements.find((e) => e.id === "copy-window-btn")!.ref!;
      const copyDelegatedRef = obsA.result!.elements.find((e) => e.id === "copy-delegated-btn")!.ref!;
      const copyItemRef = obsA.result!.elements.find((e) => e.id === "copy-item-btn")!.ref!;

      const execCap = await sessionA.vaultCaptureFromPage({
        ...scopeA,
        expectedOrigin: server.origin,
        elementRef: copyExecRef,
        strategy: "copy_click",
        name: "copy-exec-key",
        operationId: "op_copy_exec_1",
      });
      expect(execCap.ok, JSON.stringify(execCap.error)).toBe(true);
      expect(execCap.result?.stored).toBe(true);

      // Selection / activeElement.value WITHOUT an attributable clipboardData write -> capture_unavailable!
      const selectOnlyCap = await sessionA.vaultCaptureFromPage({
        ...scopeA,
        expectedOrigin: server.origin,
        elementRef: copySelectOnlyRef,
        strategy: "copy_click",
        name: "copy-select-only-key",
        operationId: "op_copy_select_only_1",
      });
      expect(selectOnlyCap.ok).toBe(false);
      expect(selectOnlyCap.error?.code).toBe("capture_unavailable");

      for (const [elementRef, name] of [[copyAsyncRef, "async"], [copyItemRef, "item"], [copyDelegatedRef, "delegated"], [copyWindowRef, "window"]] as const) {
        const capture = await sessionA.vaultCaptureFromPage({
          ...scopeA,
          expectedOrigin: server.origin,
          elementRef,
          strategy: "copy_click",
          name: `copy-${name}-key`,
          operationId: `op_copy_${name}_1`,
        });
        expect(capture.ok, JSON.stringify(capture.error)).toBe(true);
        const restored = await sessionA.rpc<boolean>("page.evaluate", {
          ...scopeA,
          expression: "captureRestored()",
        });
        expect(restored.result).toBe(true);
      }
      const freezeRef = obsA.result!.elements.find((e) => e.id === "copy-freeze-btn")!.ref!;
      const duringFreeze = await sessionA.vaultCaptureFromPage({
        ...scopeA,
        expectedOrigin: server.origin,
        elementRef: freezeRef,
        strategy: "copy_click",
        name: "freeze-during-copy",
        operationId: "op_freeze_during_copy",
      });
      expect(duringFreeze.ok, JSON.stringify(duringFreeze.error)).toBe(true);
      const restoredAfterFreeze = await sessionA.rpc<boolean>("page.evaluate", {
        ...scopeA,
        expression: "frozenCaptureRestored()",
      });
      expect(restoredAfterFreeze.result).toBe(true);
      const frozen = await sessionA.vaultCaptureFromPage({
        ...scopeA,
        expectedOrigin: server.origin,
        elementRef: copyExecRef,
        strategy: "copy_click",
        name: "copy-frozen",
        operationId: "op_copy_frozen",
      });
      expect(frozen.ok, JSON.stringify(frozen.error)).toBe(true);
      const pageB = (await sessionB.currentPage()).result!;
      const scopeB = {
        contextId: pageB.contextId as string,
        pageId: pageB.pageId as string,
        docGen: pageB.docGen as number,
      };
      for (const id of ["assign-method", "own-method"]) {
        const elementRef = obsB.result!.elements.find((element) => element.id === id)!.ref!;
        const capture = await sessionB.vaultCaptureFromPage({
          ...scopeB, expectedOrigin: server.origin, elementRef, strategy: "copy_click",
          name: id, operationId: `op_${id}`,
        });
        expect(capture.ok, JSON.stringify(capture.error)).toBe(true);
        const assignment = await sessionB.rpc<boolean>("page.evaluate", {
          ...scopeB,
          expression: `(() => {
            const desc = Object.getOwnPropertyDescriptor(navigator.clipboard, "writeText");
            return desc?.value === pageWrite && desc.writable && desc.configurable && desc.enumerable;
          })()`,
        });
        expect(assignment.result).toBe(true);
      }
      const freezeReceiverRef = obsB.result!.elements.find((e) => e.id === "freeze-receiver")!.ref!;
      const failedCleanup = await sessionB.vaultCaptureFromPage({
        ...scopeB,
        expectedOrigin: server.origin,
        elementRef: freezeReceiverRef,
        strategy: "copy_click",
        name: "freeze-receiver",
        operationId: "op_freeze_receiver",
      });
      expect(failedCleanup.error?.code).toBe("capture_unavailable");
      expect(failedCleanup.error?.message).toContain("restore");
      const passthrough = await sessionB.rpc<boolean>("page.evaluate", {
        ...scopeB,
        expression: `(() => {
          if (navigator.clipboard.writeText !== pageWrite) return false;
          const updated = () => "page result";
          Clipboard.prototype.write = updated;
          return navigator.clipboard.write === updated && navigator.clipboard.write() === "page result";
        })()`,
      });
      expect(passthrough.result).toBe(true);
      expect(stored.map((s) => s.value)).toEqual([
        COPY_EXEC_SECRET, COPY_WRITE_SECRET, COPY_ITEM_SECRET, COPY_WHITESPACE, "window fixture", COPY_WRITE_SECRET, COPY_EXEC_SECRET,
        "assignment fixture", "own fixture",
      ]);
    });

    it("enforces document-bound verified OTP group fill (canceled beforeinput, partial-input reaction, default broker OTP) and delayed popup lineage", async () => {
      const server = await startServer((req, res) => {
        const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
        if (parsed.pathname === "/done") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`<!doctype html><html><body><h1>Done</h1></body></html>`);
          return;
        }
        if (parsed.pathname === "/delayed-oauth") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`<!doctype html><html><body>
            <h1>Delayed OAuth</h1>
            <script>
              setTimeout(() => {
                location.href = "/oauth/callback?code=DELAYED_SECRET_999";
              }, 120);
            </script>
          </body></html>`);
          return;
        }
        if (parsed.pathname === "/oauth/callback") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`<!doctype html><html><body><h1>Callback</h1><script>setTimeout(() => window.close(), 30);</script></body></html>`);
          return;
        }
        if (parsed.pathname === "/bg-ad") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`<!doctype html><html><body><h1>BG Ad</h1></body></html>`);
          return;
        }
        if (parsed.pathname === "/unrelated-named") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`<!doctype html><html><body>
            <h1>Unrelated Named Popup</h1>
            <script>
              window.addEventListener("message", (ev) => {
                if (ev.data === "nav_now") location.href = "/unrelated-named-next";
              });
            </script>
          </body></html>`);
          return;
        }
        if (parsed.pathname === "/unrelated-named-next") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`<!doctype html><html><body><h1>Unrelated Named Next</h1></body></html>`);
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><body>
          <input id="r0" maxlength="1" value="9" style="width:32px" />
          <input id="r1" maxlength="1" value="8" style="width:32px" />
          <input id="r2" maxlength="1" style="width:32px" />
          <input id="r3" maxlength="1" style="width:32px" />
          <input id="t0" maxlength="1" style="width:24px" />
          <input id="t1" maxlength="1" style="width:24px" />
          <input id="t2" maxlength="1" style="width:24px" />
          <input id="t3" maxlength="1" style="width:24px" />
          <input id="t4" maxlength="1" style="width:24px" />
          <input id="t5" maxlength="1" style="width:24px" />
          <button id="open-delayed-oauth" type="button">Open Delayed OAuth</button>
          <button id="open-unrelated-named" type="button">Open Unrelated Named</button>
          <button id="noop-click" type="button">No-op Click</button>
          <script>
            window.__otpMode = "cancel_beforeinput";
            window.__inputEventCount = 0;
            window.__sawPartialEmptyOnInput = false;
            window.__unrelatedWin = null;
            for (const i of [0, 1, 2, 3]) {
              const el = document.getElementById("r" + i);
              el.addEventListener("beforeinput", (e) => {
                if (window.__otpMode === "cancel_beforeinput" && i === 2) {
                  e.preventDefault();
                }
              });
              el.addEventListener("input", () => {
                window.__inputEventCount += 1;
                if (i === 1 && document.getElementById("r2").value === "") {
                  window.__sawPartialEmptyOnInput = true;
                }
                if (window.__otpMode === "tamper_on_input" && i === 1) {
                  // Page handler clears box 2 on input event -> verified group fill must detect and roll back!
                  document.getElementById("r2").value = "";
                }
              });
            }
            document.getElementById("open-delayed-oauth").addEventListener("click", () => {
              window.open("/delayed-oauth", "delayed_oauth_win", "width=320,height=320");
            });
            document.getElementById("open-unrelated-named").addEventListener("click", () => {
              window.__unrelatedWin = window.open("/unrelated-named", "unrelated_named_win", "width=240,height=240");
            });
            document.getElementById("noop-click").addEventListener("click", () => {
              // Trigger navigation inside an already-open unrelated named window WITHOUT window.open!
              try { window.__unrelatedWin?.postMessage("nav_now", "*"); } catch {}
            });
            window.__spawnSameOpenerBgPopup = () => {
              setTimeout(() => window.open("/bg-ad", "bg_ad_win", "width=200,height=200"), 0);
            };
          </script>
        </body></html>`);
      });
      cleanups.push(() => server.close());

      const broker = new OperatorBroker({
        registryBaseUrl: "https://registry.trustysquire.test",
        squirewrightHeadless: true,
        replVaultProviderFactory: () => ({
          list: async () => [],
          cards: async () => [],
          resolveLoginSecret: async () => {
            throw new Error("unused");
          },
          resolveOtpSecret: async () => ({ status: "available", code: "5192" }),
          requestApproval: async () => {
            throw new Error("Vouchflow must not be called");
          },
          resolveCardSecret: async () => null,
        }),
      });
      cleanups.push(() => broker.shutdown());

      const transport = new InProcessOperatorPrincipal(
        { clientId: "client_real_rollback", agentId: "agent-rollback" },
        broker,
        makeFakeGuard("acct_rb"),
      );
      cleanups.push(() => transport.disconnect());

      const session = await openSession({
        url: `${server.origin}/`,
        ephemeral: true,
        transport,
      });
      cleanups.push(() => session.close());

      const obs = await session.observe({ mode: "ax" });
      const page = (await session.currentPage()).result!;
      const scope = {
        contextId: page.contextId as string,
        pageId: page.pageId as string,
        docGen: page.docGen as number,
      };
      const targets = [0, 1, 2, 3].map((i) => ({
        kind: "ref" as const,
        ref: obs.result!.elements.find((e) => e.id === `r${i}`)!.ref!,
      }));

      // Case A: Page cancels beforeinput on #r2 -> MUST fail with otp_fill_rejected,
      // emit ZERO input events, and keep ALL prefilled values ["9", "8", "", ""] untouched!
      const canceledOtp = await session.vaultOtp({
        ...scope,
        topOrigin: server.origin,
        targets,
      });
      expect(canceledOtp.ok).toBe(false);
      expect(canceledOtp.error?.code).toBe("otp_fill_rejected");
      const afterCancel = await session.rpc<{ values: string[]; events: number }>("page.evaluate", {
        ...scope,
        expression: `({ values: [0,1,2,3].map((i) => document.getElementById("r" + i).value), events: window.__inputEventCount })`,
      });
      expect(afterCancel.result).toEqual({ values: ["9", "8", "", ""], events: 0 });

      // Case B: Page input handler reacts by clearing #r2 -> post-event verification detects
      // the tamper, restores ALL boxes to ["9", "8", "", ""], and rejects with otp_fill_rejected!
      await session.rpc("page.evaluate", {
        ...scope,
        expression: `window.__otpMode = "tamper_on_input"; window.__inputEventCount = 0; window.__sawPartialEmptyOnInput = false;`,
      });
      const tamperedOtp = await session.vaultOtp({
        ...scope,
        topOrigin: server.origin,
        targets,
      });
      expect(tamperedOtp.ok).toBe(false);
      expect(tamperedOtp.error?.code).toBe("otp_fill_rejected");
      const afterTamper = await session.rpc<{ values: string[]; sawPartial: boolean }>(
        "page.evaluate",
        {
          ...scope,
          expression: `({ values: [0,1,2,3].map((i) => document.getElementById("r" + i).value), sawPartial: window.__sawPartialEmptyOnInput })`,
        },
      );
      expect(afterTamper.result).toEqual({ values: ["9", "8", "", ""], sawPartial: false });

      // Case C: Happy path -> page never observes half-filled partial state during input events!
      await session.rpc("page.evaluate", {
        ...scope,
        expression: `window.__otpMode = "ok"; window.__sawPartialEmptyOnInput = false;`,
      });
      const okOtp = await session.vaultOtp({
        ...scope,
        topOrigin: server.origin,
        targets,
      });
      expect(okOtp.ok).toBe(true);
      const afterOk = await session.rpc<{ values: string[]; sawPartial: boolean }>(
        "page.evaluate",
        {
          ...scope,
          expression: `({ values: [0,1,2,3].map((i) => document.getElementById("r" + i).value), sawPartial: window.__sawPartialEmptyOnInput })`,
        },
      );
      expect(afterOk.result).toEqual({ values: ["5", "1", "9", "2"], sawPartial: false });

      // Case D: Delayed OAuth callback close + same-opener background popup isolation!
      const openDelayedRef = obs.result!.elements.find((e) => e.id === "open-delayed-oauth")!.ref!;
      await session.rpc("page.evaluate", {
        ...scope,
        expression: `window.__spawnSameOpenerBgPopup()`,
      });
      const delayedClick = await session.click({ kind: "ref", ref: openDelayedRef }, scope);
      expect(delayedClick.ok).toBe(true);
      const clickActionId = delayedClick.receipt.triggeringActionId;
      // Same-opener background popup (userGesture:false) MUST NOT be credited to this click!
      expect((delayedClick.receipt.openedPages ?? []).some((p) => p.url.includes("/bg-ad"))).toBe(
        false,
      );
      expect((delayedClick.receipt.openedPages ?? []).length).toBeGreaterThanOrEqual(1);
      // Wait for popup to navigate to /oauth/callback?code=DELAYED_SECRET_999 and close AFTER receipt!
      await new Promise((r) => setTimeout(r, 300));
      const pagesAfterDelay = await session.pages();
      expect(pagesAfterDelay.ok).toBe(true);
      const retainedClosed = pagesAfterDelay.receipt.closedPages ?? [];
      expect(retainedClosed.length).toBeGreaterThanOrEqual(1);
      expect(retainedClosed.some((p) => p.triggeringActionId === clickActionId)).toBe(true);
      expect(JSON.stringify(pagesAfterDelay)).not.toContain("DELAYED_SECRET_999");

      // Unrelated named window navigating during a click WITHOUT a matching Page.windowOpen
      // event MUST remain unattributed (NOT credited to the click as reusedNamedWindow)!
      const openUnrelatedRef = obs.result!.elements.find((e) => e.id === "open-unrelated-named")!.ref!;
      const noopClickRef = obs.result!.elements.find((e) => e.id === "noop-click")!.ref!;
      const openUnrelatedRes = await session.click({ kind: "ref", ref: openUnrelatedRef }, scope);
      expect(openUnrelatedRes.ok).toBe(true);
      await new Promise((r) => setTimeout(r, 80));
      const noopClickRes = await session.click({ kind: "ref", ref: noopClickRef }, scope);
      expect(noopClickRes.ok).toBe(true);
      expect(
        (noopClickRes.receipt.openedPages ?? []).some((p) =>
          p.url.includes("/unrelated-named-next"),
        ),
      ).toBe(false);

      // Case E: Default OperatorBroker (NO injected replVaultProviderFactory!) through public SDK:
      // 1) returns typed otp_unavailable when no origin-matched TOTP credential exists,
      // 2) resolves & fills a live RFC 6238 TOTP from the default shipped Squire provider via API,
      // 3) allows explicit sourceId even for an owner-chosen item with no saved URL!
      const TOTP_SEED = "JBSWY3DPEHPK3PXP";
      let exposeLocalTotpCred = false;
      let exposeNoUrlTotpCred = false;
      const mockApiServer = await startServer((req, res) => {
        if (req.url === "/v1/vault/credentials" && req.method === "GET") {
          const creds: Array<Record<string, unknown>> = [];
          if (exposeLocalTotpCred) {
            creds.push({
              id: "cred_totp_local",
              reference: "vault://acct_def_otp/totp/1",
              service: "local-service",
              type: "login",
              login_hosts: ["127.0.0.1"],
              signin_url: server.origin,
              field_names: ["totp_secret"],
            });
          }
          if (exposeNoUrlTotpCred) {
            creds.push({
              id: "cred_totp_no_url",
              reference: "vault://acct_def_otp/totp/no-url",
              service: "owner-chosen-otp",
              type: "login",
              login_hosts: [],
              field_names: ["totp_secret"],
            });
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ credentials: creds }));
          return;
        }
        if (req.url === "/v1/vault/browser-otp" && req.method === "POST") {
          const chunks: Buffer[] = [];
          req.on("data", (c: Buffer) => chunks.push(c));
          req.on("end", () => {
            const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
              reference?: string;
              service?: string;
              encrypted_response_public_key: string;
            };
            const explicit =
              body.reference === "vault://acct_def_otp/totp/no-url" ||
              body.service === "owner-chosen-otp";
            if (!explicit && !exposeLocalTotpCred) {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  status: "unavailable",
                  reason: "No TOTP source configured for origin",
                }),
              );
              return;
            }
            const code = generateTotpCode(TOTP_SEED)!;
            const encrypted = publicEncrypt(
              {
                key: body.encrypted_response_public_key,
                padding: constants.RSA_PKCS1_OAEP_PADDING,
                oaepHash: "sha256",
              },
              Buffer.from(code, "utf8"),
            ).toString("base64");
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                status: "available",
                reference: explicit
                  ? "vault://acct_def_otp/totp/no-url"
                  : "vault://acct_def_otp/totp/1",
                encrypted_code: encrypted,
                valid_until: new Date(Date.now() + 30_000).toISOString(),
                period: 30,
              }),
            );
          });
          return;
        }
        res.writeHead(404).end();
      });
      cleanups.push(() => mockApiServer.close());

      const defaultBroker = new OperatorBroker({
        registryBaseUrl: "https://registry.trustysquire.test",
        squirewrightHeadless: true,
      });
      cleanups.push(() => defaultBroker.shutdown());
      const defaultGuard: SessionGuard = {
        bind: async () => ({
          account_id: "acct_def_otp",
          agent_session_token: "tok_default_otp",
          api_base_url: mockApiServer.origin,
          registry_base_url: "https://registry.trustysquire.test",
          agent_identity: "grunt-default-otp",
          paired_at: new Date().toISOString(),
          saved_at: new Date().toISOString(),
        }),
      } as unknown as SessionGuard;
      const defaultTransport = new InProcessOperatorPrincipal(
        { clientId: "client_default_otp", agentId: "agent-default-otp" },
        defaultBroker,
        defaultGuard,
      );
      cleanups.push(() => defaultTransport.disconnect());
      const defaultSession = await openSession({
        url: `${server.origin}/`,
        ephemeral: true,
        transport: defaultTransport,
      });
      cleanups.push(() => defaultSession.close());
      const defObs = await defaultSession.observe({ mode: "ax" });
      const defPage = (await defaultSession.currentPage()).result!;
      const defScope = {
        contextId: defPage.contextId as string,
        pageId: defPage.pageId as string,
        docGen: defPage.docGen as number,
      };
      const defTargets = [0, 1, 2, 3, 4, 5].map((i) => ({
        kind: "ref" as const,
        ref: defObs.result!.elements.find((e) => e.id === `t${i}`)!.ref!,
      }));

      // 1) Unavailable on auto-discovery when only an unattached (no-URL) TOTP credential exists:
      exposeNoUrlTotpCred = true;
      const defUnavail = await defaultSession.vaultOtp({
        ...defScope,
        topOrigin: server.origin,
        targets: defTargets,
      });
      expect(defUnavail.ok).toBe(true);
      expect(defUnavail.result).toMatchObject({
        injected: false,
        status: "unavailable",
        code: "otp_unavailable",
      });

      // 2) Explicit sourceId resolves an owner-chosen item with NO saved URL metadata!
      const expectedTotpExplicit = generateTotpCode(TOTP_SEED)!;
      const explicitNoUrlRes = await defaultSession.vaultOtp({
        ...defScope,
        topOrigin: server.origin,
        sourceId: "cred_totp_no_url",
        targets: defTargets,
      });
      expect(explicitNoUrlRes.ok, JSON.stringify(explicitNoUrlRes.error)).toBe(true);
      expect(explicitNoUrlRes.result).toMatchObject({
        injected: true,
        status: "injected",
        targetsFilled: 6,
      });
      const explicitTotpMatched = await defaultSession.rpc<boolean>("page.evaluate", {
        ...defScope,
        expression: `[0,1,2,3,4,5].map((i) => document.getElementById("t" + i).value).join("") === ${JSON.stringify(expectedTotpExplicit)}`,
      });
      expect(explicitTotpMatched.ok).toBe(true);
      expect(explicitTotpMatched.result).toBe(true);

      // 3) Successful default-provider auto-discovery TOTP resolution & verified 6-box fill in real Chrome!
      exposeLocalTotpCred = true;
      const expectedTotp = generateTotpCode(TOTP_SEED)!;
      const defSuccess = await defaultSession.vaultOtp({
        ...defScope,
        topOrigin: server.origin,
        targets: defTargets,
      });
      expect(defSuccess.ok, JSON.stringify(defSuccess.error)).toBe(true);
      expect(defSuccess.result).toMatchObject({ injected: true, status: "injected", targetsFilled: 6 });
      // Verify exact 6-digit TOTP match in-page AND confirm raw secret readback is scrubbed!
      const totpMatched = await defaultSession.rpc<boolean>("page.evaluate", {
        ...defScope,
        expression: `[0,1,2,3,4,5].map((i) => document.getElementById("t" + i).value).join("") === ${JSON.stringify(expectedTotp)}`,
      });
      expect(totpMatched.ok).toBe(true);
      expect(totpMatched.result).toBe(true);
      const rawTotpReadback = await defaultSession.rpc<string>("page.evaluate", {
        ...defScope,
        expression: `[0,1,2,3,4,5].map((i) => document.getElementById("t" + i).value).join("")`,
      });
      expect(rawTotpReadback.ok).toBe(true);
      expect(rawTotpReadback.result).not.toContain(expectedTotp);
      expect(JSON.stringify(defSuccess)).not.toContain(expectedTotp);

      // Arm one-shot preRevealFence -> verify screenshot blocked -> navigate away -> fence disarms!
      await session.observe({ ...scope, mode: "ax", preRevealFence: true });
      const blockedShot = await session.screenshot(scope);
      expect(blockedShot.ok).toBe(false);
      expect(blockedShot.error?.code).toBe("restricted_mode_active");

      const navRes = await session.navigate(`${server.origin}/done`, scope);
      expect(navRes.ok).toBe(true);
      const nextPage = (await session.currentPage()).result!;
      const unblockedShot = await session.screenshot({
        contextId: nextPage.contextId as string,
        pageId: nextPage.pageId as string,
        docGen: nextPage.docGen as number,
      });
      expect(unblockedShot.ok).toBe(true);

      // Competing blank (`about:blank`), unmatched popups, AND an older blank popup navigating
      // to the same URL while a newer matching click event is queued MUST stay unattributed!
      const lineageServer = await startServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        if (url.pathname === "/compete") {
          res.end(`<!doctype html><html><body>
            <button id="open-old-blank" type="button">Open Old Blank</button>
            <button id="real-click" type="button">Open Real Popup</button>
            <script>
              window.__oldBlank = null;
              document.getElementById("open-old-blank").addEventListener("click", () => {
                window.__oldBlank = window.open("about:blank", "old_blank_win");
              });
              window.__spawnCompetingTargets = () => {
                setTimeout(() => { window.open("about:blank", "blank_win"); }, 0);
                setTimeout(() => { window.open("/unmatched-popup", "unmatched_win"); }, 5);
              };
              document.getElementById("real-click").addEventListener("click", () => {
                if (window.__oldBlank && !window.__oldBlank.closed) {
                  window.__oldBlank.location.href = "/real-target";
                }
                window.open("/real-target", "real_win");
              });
            </script>
          </body></html>`);
          return;
        }
        res.end("<!doctype html><html><body>target</body></html>");
      });
      cleanups.push(() => lineageServer.close());
      await session.navigate(`${lineageServer.origin}/compete`, {
        contextId: nextPage.contextId as string,
        pageId: nextPage.pageId as string,
        docGen: nextPage.docGen as number,
      });
      const competePage = (await session.currentPage()).result!;
      const competeScope = {
        contextId: competePage.contextId as string,
        pageId: competePage.pageId as string,
        docGen: competePage.docGen as number,
      };
      const competeObs = await session.observe({ ...competeScope, mode: "ax" });
      const oldBlankBtn = competeObs.result!.elements.find((e) => e.id === "open-old-blank")!;
      const realBtn = competeObs.result!.elements.find((e) => e.id === "real-click")!;

      // 1. Open older blank popup -> MUST stay unattributed on click receipt AND be retained
      //    as an unattributed lifecycle event, even when a newer matching click fires
      //    IMMEDIATELY (zero delay, well inside any prior timestamp jitter window)!
      const oldBlankClick = await session.click({ kind: "ref", ref: oldBlankBtn.ref! }, competeScope);
      expect(oldBlankClick.ok).toBe(true);
      expect(oldBlankClick.receipt.openedPages ?? []).toEqual([]);

      // 2. IMMEDIATELY (0ms wait — inside any post-attach jitter window!) navigate the older
      //    blank popup to `/real-target` WHILE a newer click queues `Page.windowOpen("/real-target")`:
      //    because deferred correlation is bound strictly to the action active at attachment,
      //    the older blank popup MUST NOT steal the newer click's lineage!
      await session.rpc("page.evaluate", {
        ...competeScope,
        expression: "window.__spawnCompetingTargets()",
      });
      const competeClick = await session.click({ kind: "ref", ref: realBtn.ref! }, competeScope);
      expect(competeClick.ok).toBe(true);
      const pagesAfterCompete = await session.pages();
      const oldBlankRetained = (pagesAfterCompete.receipt.openedPages ?? []).find(
        (p) => p.triggeringActionId === undefined,
      );
      expect(oldBlankRetained).toBeTruthy();

      const openedAfterReal = competeClick.receipt.openedPages ?? [];
      expect(openedAfterReal.some((p) => p.url === "" || p.url === "about:blank")).toBe(false);
      expect(openedAfterReal.some((p) => p.url.includes("/unmatched-popup"))).toBe(false);
      // Only the ONE newly opened real popup is attributed to `competeClick`, NOT the older blank popup!
      const attributedReal = openedAfterReal.filter(
        (p) =>
          p.url.endsWith("/real-target") &&
          p.triggeringActionId === competeClick.receipt.callId,
      );
      expect(attributedReal).toHaveLength(1);
      expect(attributedReal[0]!.pageId).not.toBe(oldBlankRetained!.pageId);
    });

    it("returns the live document title and full URL on page.observe, and only the origin when restricted", async () => {
      const server = await startServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head><title>Token page</title></head><body>
          <h1>API token</h1></body></html>`);
      });
      cleanups.push(() => server.close());
      const broker = new OperatorBroker({
        registryBaseUrl: "https://registry.trustysquire.test",
        squirewrightHeadless: true,
      });
      cleanups.push(() => broker.shutdown());
      const transport = new InProcessOperatorPrincipal(
        { clientId: "client_observe_meta", agentId: "grunt-observe-meta" },
        broker,
        makeFakeGuard(),
      );
      cleanups.push(() => transport.disconnect());
      const session = await openSession({
        url: `${server.origin}/start`,
        ephemeral: true,
        transport,
      });
      cleanups.push(() => session.close());

      const nav = await session.navigate(`${server.origin}/account/token?session=abc#keys`);
      expect(nav.ok, JSON.stringify(nav.error)).toBe(true);
      const live = async () => {
        const res = await session.rpc("page.evaluate", {
          expression: "JSON.stringify([document.title, location.href])",
        });
        expect(res.ok, JSON.stringify(res.error)).toBe(true);
        return JSON.parse(String(res.result)) as [string, string];
      };

      const [title, href] = await live();
      expect(title).toBe("Token page");
      expect(href).toBe(`${server.origin}/account/token?session=abc#keys`);
      const obs = await session.observe({ mode: "ax" });
      expect(obs.ok, JSON.stringify(obs.error)).toBe(true);
      expect(obs.result).toMatchObject({ origin: server.origin, url: href, title });

      // Same-document changes made by the page itself are picked up too.
      await session.rpc("page.evaluate", {
        expression: "document.title = 'Renamed'; history.pushState({}, '', '/account/token#moved'); 1",
      });
      const [title2, href2] = await live();
      expect(title2).toBe("Renamed");
      const obs2 = await session.observe({ mode: "ax" });
      expect(obs2.ok, JSON.stringify(obs2.error)).toBe(true);
      expect(obs2.result).toMatchObject({ url: href2, title: title2 });

      const restricted = await session.observe({ mode: "ax", restricted: true });
      expect(restricted.ok, JSON.stringify(restricted.error)).toBe(true);
      const r = restricted.result as unknown as Record<string, unknown>;
      expect(r.url).toBe(server.origin);
      expect(r.origin).toBe(server.origin);
      expect(r.pageId).toBe(obs2.result!.pageId);
      expect("title" in r).toBe(false);
      expect(JSON.stringify(r)).not.toContain("Renamed");
      expect(JSON.stringify(r)).not.toContain("#moved");
    });
  },
);
