import { createServer, type RequestListener, type Server } from "node:http";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { openSession } from "../../../../client.js";
import { OperatorBroker } from "../../../broker/operator.js";
import { InProcessOperatorPrincipal } from "../../../broker/mcp-principal.js";
import { loadCookieJournal } from "../../../cookie-journal.js";
import { resolveSquirewrightChromeBinary, SquirewrightDriver } from "../../index.js";
import { createSquirewrightLiveShareProvider } from "../live-share.js";
import { ShareGateway } from "../share-gateway.js";
import type { SessionGuard } from "../../../../session-guard.js";

const CHROME_BINARY = resolveSquirewrightChromeBinary();

async function startServer(
  handler: RequestListener,
  host: "127.0.0.1" | "localhost" = "127.0.0.1",
): Promise<{ server: Server; origin: string; close: () => Promise<void> }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  return {
    server,
    origin: `http://${host}:${addr.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error("condition not reached in time");
}

describe.runIf(CHROME_BINARY !== null)(
  "Model B Phase 3 — Real-Chrome allowedCookieOrigins, generic warm-session escalation & ShareGateway OAuth/2FA parity",
  () => {
    const cleanups: Array<() => Promise<void> | void> = [];

    afterEach(async () => {
      vi.unstubAllEnvs();
      for (const fn of cleanups.splice(0).reverse()) {
        try {
          await fn();
        } catch {
          // Best-effort cleanup.
        }
      }
    }, 30_000);

    it(
      "enforces per-session allowedCookieOrigins in real Chrome (navigations, subresources, iframes, redirects, popups, and across live-share teardown) while preserving a single physical Chrome profile",
      { timeout: 60_000 },
      async () => {
        const seenA: Array<{ url: string; cookie: string | null }> = [];
        const seenB: Array<{ url: string; cookie: string | null }> = [];
        let originA = "";
        let originB = "";

        const srvA = await startServer((req, res) => {
          const url = req.url ?? "/";
          if (url === "/seed") {
            res.writeHead(200, {
              "Set-Cookie": "a_sid=alpha_secret_token; Path=/; HttpOnly",
              "Content-Type": "text/html",
            });
            res.end("<h1>Origin A seeded</h1>");
            return;
          }
          if (url === "/page") {
            seenA.push({ url, cookie: req.headers.cookie ?? null });
            res.writeHead(200, { "Content-Type": "text/html" });
            res.end(`
              <h1>Origin A page</h1>
              <img src="${originB}/pixel.png" />
              <iframe src="${originB}/embed"></iframe>
              <button id="open-popup" onclick="window.open('${originB}/popup', '_blank')">Open Popup</button>
              <script>fetch("${originB}/api", { credentials: "include" }).catch(() => {});</script>
            `);
            return;
          }
          if (url === "/redirect-to-b") {
            seenA.push({ url, cookie: req.headers.cookie ?? null });
            res.writeHead(302, { Location: `${originB}/after-redirect` });
            res.end();
            return;
          }
          seenA.push({ url, cookie: req.headers.cookie ?? null });
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("ok-a");
        }, "127.0.0.1");
        cleanups.push(() => srvA.close());
        originA = srvA.origin;

        const srvB = await startServer((req, res) => {
          const url = req.url ?? "/";
          if (url === "/seed") {
            res.writeHead(200, {
              "Set-Cookie": "b_sid=beta_secret_token; Path=/; HttpOnly",
              "Content-Type": "text/html",
            });
            res.end("<h1>Origin B seeded</h1>");
            return;
          }
          seenB.push({ url, cookie: req.headers.cookie ?? null });
          res.writeHead(200, {
            "Content-Type": "text/html",
            "Access-Control-Allow-Origin": originA,
            "Access-Control-Allow-Credentials": "true",
          });
          if (url === "/post-share-check") {
            res.end(`
              <h1>Origin B ${url}</h1>
              <script>
                window.addEventListener("pagehide", () => {
                  fetch("${originB}/teardown-beacon", { credentials: "include", keepalive: true }).catch(() => {});
                });
              </script>
            `);
            return;
          }
          res.end(`<h1>Origin B ${url}</h1>`);
        }, "localhost");
        cleanups.push(() => srvB.close());
        originB = srvB.origin;

        const profileDir = mkdtempSync(join(tmpdir(), "ts-phase3-cookie-scope-"));
        cleanups.push(() => rmSync(profileDir, { recursive: true, force: true }));
        vi.stubEnv("TRUSTY_SQUIRE_SHARE_LOCAL_ONLY", "1");

        const operator = new OperatorBroker({
          registryBaseUrl: originA,
          defaultProfileDir: profileDir,
          pinDefaultProfileDir: true,
          squirewrightHeadless: true,
          cookieFlushHoldMs: 50,
        });
        cleanups.push(() => operator.shutdown());

        const guard = { bind: async () => null } as unknown as SessionGuard;
        const transportSeed = new InProcessOperatorPrincipal(
          { agentId: "seed-agent", clientId: "seed-1" },
          operator,
          guard,
        );
        cleanups.push(() => transportSeed.close());

        // Seed cookies on BOTH Origin A and Origin B in the single shared Chrome profile.
        const seedSession = await openSession({ url: `${originA}/seed`, transport: transportSeed });
        await seedSession.navigate(`${originB}/seed`);
        await seedSession.close();
        seenA.length = 0;
        seenB.length = 0;

        // Open Session 1 scoped ONLY to Origin A.
        const transportScoped = new InProcessOperatorPrincipal(
          { agentId: "scoped-agent", clientId: "scoped-1" },
          operator,
          guard,
        );
        cleanups.push(() => transportScoped.close());
        const scopedSession = await openSession({
          url: `${originA}/page`,
          allowedCookieOrigins: [originA],
          transport: transportScoped,
        });

        await waitFor(
          () =>
            seenB.some((r) => r.url === "/pixel.png") &&
            seenB.some((r) => r.url === "/embed") &&
            seenB.some((r) => r.url === "/api"),
        );

        // Click button to open a popup to Origin B — popup inherits allowedCookieOrigins before resuming.
        await scopedSession.click({ kind: "selector", selector: "#open-popup" });
        await waitFor(() => seenB.some((r) => r.url === "/popup"));

        // Redirect from allowed Origin A -> disallowed Origin B.
        await scopedSession.navigate(`${originA}/redirect-to-b`);
        await waitFor(() => seenB.some((r) => r.url === "/after-redirect"));

        // Start and stop a live share on the scoped session — stopping share must NOT disable allowedCookieOrigins!
        const shared = await scopedSession.share({ mode: "takeover", notify: "none" });
        expect(shared.ok).toBe(true);
        const stopped = await scopedSession.stopShare();
        expect(stopped.ok).toBe(true);

        await scopedSession.navigate(`${originB}/post-share-check`);
        await waitFor(() => seenB.some((r) => r.url === "/post-share-check"));

        // Origin A received its warm cookie; EVERY request to Origin B from Session 1 had ZERO cookie values!
        expect(
          seenA.some((r) => r.url === "/page" && r.cookie?.includes("a_sid=alpha_secret_token")),
        ).toBe(true);
        expect(
          seenA.some(
            (r) => r.url === "/redirect-to-b" && r.cookie?.includes("a_sid=alpha_secret_token"),
          ),
        ).toBe(true);
        for (const req of seenB) {
          expect(req.cookie ?? "", `Origin B ${req.url} leaked cookies`).not.toContain(
            "beta_secret_token",
          );
          expect(req.cookie ?? "", `Origin B ${req.url} leaked cookies`).toBe("");
        }

        // Open a concurrent unscoped Session 2 on the SAME physical Chrome profile -> Origin B DOES receive its cookie.
        const countBeforeUnscoped = seenB.length;
        const transportUnscoped = new InProcessOperatorPrincipal(
          { agentId: "unscoped-agent", clientId: "unscoped-1" },
          operator,
          guard,
        );
        cleanups.push(() => transportUnscoped.close());
        const unscopedSession = await openSession({
          url: `${originB}/unscoped-check`,
          transport: transportUnscoped,
        });
        await waitFor(() =>
          seenB.slice(countBeforeUnscoped).some((r) => r.url === "/unscoped-check"),
        );
        const unscopedHit = seenB
          .slice(countBeforeUnscoped)
          .find((r) => r.url === "/unscoped-check");
        expect(unscopedHit?.cookie).toContain("b_sid=beta_secret_token");

        // Confirm single physical Chrome profile (only 1 Chrome main process using profileDir).
        const psOut = execFileSync("ps", ["-ww", "-eo", "pid,args"], { encoding: "utf8" });
        const chromeMainProcs = psOut
          .split("\n")
          .filter((l) => l.includes(`--user-data-dir=${profileDir}`) && !l.includes("--type="));
        expect(chromeMainProcs).toHaveLength(1);

        await unscopedSession.close();
        const countBeforeScopedClose = seenB.length;
        await scopedSession.close();
        await new Promise((r) => setTimeout(r, 150));
        // Any teardown/pagehide request fired by the closing scoped session MUST carry zero cookies.
        for (const req of seenB.slice(countBeforeScopedClose)) {
          expect(req.cookie ?? "", `Teardown Origin B ${req.url} leaked cookies`).toBe("");
        }
      },
    );

    it(
      "runs generic warm-session escalation on a non-Google site (zero Google cookies -> vault miss -> lazy authenticated takeover relay -> encrypted cookie journal -> warm reuse across Chrome restart)",
      { timeout: 60_000 },
      async () => {
        const takeoverNotifies: Array<Record<string, unknown>> = [];
        const revokedAttempts: string[] = [];

        // Mock Trusty Squire API server handling authenticated takeover relay registration & revocation.
        const apiSrv = await startServer((req, res) => {
          const url = req.url ?? "/";
          const chunks: Buffer[] = [];
          req.on("data", (c: Buffer) => chunks.push(c));
          req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            const body = raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {};
            if (req.method === "POST" && url === "/v1/notify/heightened-auth") {
              takeoverNotifies.push(body);
              const attemptId = String(body.attempt_id ?? "att_phase3");
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  sent: true,
                  deduped: false,
                  attempt_id: attemptId,
                  relay_url: `https://trustysquire.ai/t/${attemptId}`,
                  expires_at: String(
                    body.expires_at ?? new Date(Date.now() + 600_000).toISOString(),
                  ),
                }),
              );
              return;
            }
            const revokeMatch = /^\/v1\/takeovers\/([^/]+)\/revoke$/.exec(url);
            if (req.method === "POST" && revokeMatch !== null) {
              revokedAttempts.push(revokeMatch[1]!);
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ revoked: true }));
              return;
            }
            if (req.method === "GET" && url.startsWith("/v1/vault/credentials")) {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ credentials: [] }));
              return;
            }
            res.writeHead(404);
            res.end();
          });
        });
        cleanups.push(() => apiSrv.close());

        // Non-Google SaaS app requiring a session-only cookie (no Max-Age / Expires).
        const appSrv = await startServer((req, res) => {
          const url = req.url ?? "/";
          const authed = (req.headers.cookie ?? "").includes("acme_sess=warm_ok_123");
          if (url === "/do-login") {
            res.writeHead(302, {
              "Set-Cookie": "acme_sess=warm_ok_123; Path=/; HttpOnly",
              Location: "/dashboard",
            });
            res.end();
            return;
          }
          if (url === "/dashboard") {
            if (!authed) {
              res.writeHead(302, { Location: "/login" });
              res.end();
              return;
            }
            res.writeHead(200, { "Content-Type": "text/html" });
            res.end("<h1>Acme Dashboard</h1><p>Welcome back, warm session!</p>");
            return;
          }
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`
            <style>html,body{margin:0;padding:0;width:100vw;height:100vh;}</style>
            <a id="human-signin" href="/do-login" style="display:block;width:100vw;height:100vh;font-size:24px;">Sign in to Acme</a>
          `);
        });
        cleanups.push(() => appSrv.close());

        const profileDir = mkdtempSync(join(tmpdir(), "ts-phase3-escalation-"));
        cleanups.push(() => rmSync(profileDir, { recursive: true, force: true }));
        vi.stubEnv("TRUSTY_SQUIRE_SHARE_LOCAL_ONLY", "1");

        const account = {
          accountId: "acc_phase3",
          agentSessionToken: "ast_phase3",
          apiBaseUrl: apiSrv.origin,
          machineToken: "tsm_phase3",
        };
        const guard = {
          bind: async () => ({
            account_id: account.accountId,
            agent_session_token: account.agentSessionToken,
            api_base_url: account.apiBaseUrl,
            machine_token: account.machineToken,
            registry_base_url: apiSrv.origin,
            agent_identity: "phase3-test",
            paired_at: new Date().toISOString(),
            saved_at: new Date().toISOString(),
          }),
        } as unknown as SessionGuard;

        // Broker instance #1: ZERO Google cookies in profileDir.
        const operator1 = new OperatorBroker({
          registryBaseUrl: apiSrv.origin,
          defaultProfileDir: profileDir,
          pinDefaultProfileDir: true,
          squirewrightHeadless: true,
          cookieFlushHoldMs: 50,
        });
        cleanups.push(() => operator1.shutdown());

        const transport1 = new InProcessOperatorPrincipal(
          { agentId: "agent-1", clientId: "c-1" },
          operator1,
          guard,
        );
        cleanups.push(() => transport1.close());

        // 1. Open non-Google site directly with ZERO Google cookies (no proactive googleSessionGate!).
        const session1 = await openSession({
          url: `${appSrv.origin}/dashboard`,
          transport: transport1,
          account,
        });
        const obs1 = await session1.observe();
        expect(obs1.ok).toBe(true);
        expect(obs1.result?.url).toContain("/login");

        // 2. Check vault -> empty -> escalate lazily via authenticated takeover relay (`trustysquire.ai/t/<attempt_id>`).
        const vaultList = await session1.vaultList({ origin: appSrv.origin });
        expect(vaultList.ok).toBe(true);
        expect(vaultList.result).toEqual([]);

        const shareReply = await session1.share({
          mode: "takeover",
          notify: "auto",
          reason: "Sign in to Acme",
        });
        expect(shareReply.ok).toBe(true);
        const shareResult = shareReply.result as {
          shareUrl: string;
          relayUrl?: string;
          attemptId?: string;
          notified?: boolean;
        };
        expect(shareResult.relayUrl).toMatch(/^https:\/\/trustysquire\.ai\/t\/.+$/);
        expect(shareResult.notified).toBe(true);
        expect(takeoverNotifies).toHaveLength(1);
        expect(takeoverNotifies[0]).toMatchObject({
          prompt_kind: "human_takeover",
          real_origin: appSrv.origin,
        });

        // 3. Human viewer redeems ticket, connects WS, signs in (setting session-only cookie), and clicks handback.
        const pageRes = await fetch(shareResult.shareUrl);
        expect(pageRes.status).toBe(200);
        const setCookie = pageRes.headers.get("set-cookie");
        expect(setCookie).toContain("ts_share_session=");
        const cookieHeader = setCookie!.split(";")[0]!;
        const wsUrl = shareResult.shareUrl.replace(/^http/, "ws") + "stream";
        const ws = new WebSocket(wsUrl, {
          headers: {
            Origin: new URL(shareResult.shareUrl).origin,
            Cookie: cookieHeader,
          },
        });
        await new Promise<void>((resolve, reject) => {
          ws.once("open", () => resolve());
          ws.once("error", reject);
        });
        // Click the Sign in link inside the streamed browser via normalized pointer click, then hand back.
        ws.send(JSON.stringify({ type: "pointer", phase: "down", x: 0.5, y: 0.5, button: "left" }));
        ws.send(JSON.stringify({ type: "pointer", phase: "up", x: 0.5, y: 0.5, button: "left" }));
        // Wait for the browser to land on /dashboard before handback.
        await new Promise((r) => setTimeout(r, 600));
        ws.send(JSON.stringify({ type: "handback" }));
        await waitFor(() => {
          const journal = loadCookieJournal(profileDir);
          return (
            journal !== null &&
            journal.cookies.some((c) => c.name === "acme_sess" && c.value === "warm_ok_123")
          );
        });
        ws.close();
        await waitFor(() => revokedAttempts.length >= 1);

        await session1.close();
        await operator1.shutdown();

        // 4. Restart a brand-new OperatorBroker + fresh Chrome on the same profileDir:
        //    session-only `acme_sess` cookie MUST be restored from the encrypted cookie journal,
        //    so opening `/dashboard` reuses the warm session directly with ZERO login wall!
        const operator2 = new OperatorBroker({
          registryBaseUrl: apiSrv.origin,
          defaultProfileDir: profileDir,
          pinDefaultProfileDir: true,
          squirewrightHeadless: true,
          cookieFlushHoldMs: 50,
        });
        cleanups.push(() => operator2.shutdown());
        const transport2 = new InProcessOperatorPrincipal(
          { agentId: "agent-2", clientId: "c-2" },
          operator2,
          guard,
        );
        cleanups.push(() => transport2.close());

        const session2 = await openSession({
          url: `${appSrv.origin}/dashboard`,
          transport: transport2,
          account,
        });
        const obs2 = await session2.observe();
        expect(obs2.ok).toBe(true);
        expect(obs2.result?.url).toBe(`${appSrv.origin}/dashboard`);
        await session2.close();
      },
    );

    it(
      "proves headed-Xvfb GitHub-style OAuth popup adoption + 2FA app-switch WS drop/reconnect grace on ShareGateway with zero x11vnc/websockify processes",
      { timeout: 60_000 },
      async () => {
        const oauthSrv = await startServer((req, res) => {
          const url = req.url ?? "/";
          if (url === "/app") {
            res.writeHead(200, { "Content-Type": "text/html" });
            res.end(`
              <style>html,body{margin:0;padding:0;width:100vw;height:100vh;}</style>
              <button id="gh-oauth" style="position:fixed;inset:0;width:100vw;height:100vh;"
                onclick="window.open('/github/oauth', 'gh', 'width=600,height=700')">Continue with GitHub</button>
              <div id="status">signed_out</div>
              <script>
                window.addEventListener('message', (e) => {
                  if (e.data === 'gh_ok') document.getElementById('status').textContent = 'github_connected';
                });
              </script>
            `);
            return;
          }
          if (url === "/github/oauth") {
            res.writeHead(200, { "Content-Type": "text/html" });
            res.end(`
              <style>html,body{margin:0;padding:0;width:100vw;height:100vh;}</style>
              <input id="otp" style="position:fixed;top:0;left:0;width:100vw;height:45vh;" />
              <button id="verify" style="position:fixed;bottom:0;left:0;width:100vw;height:45vh;"
                onclick="if (document.getElementById('otp').value === '654321') { window.opener.postMessage('gh_ok', '*'); window.close(); }">Verify</button>
            `);
            return;
          }
          res.writeHead(404);
          res.end();
        });
        cleanups.push(() => oauthSrv.close());

        const profileDir = mkdtempSync(join(tmpdir(), "ts-phase3-oauth-parity-"));
        cleanups.push(() => rmSync(profileDir, { recursive: true, force: true }));

        // Launch headed Chrome under private internal Xvfb (zero x11vnc/websockify!).
        const driver = await SquirewrightDriver.launch({
          executablePath: CHROME_BINARY!,
          profileDir,
          headless: false,
          env: { ...process.env, DISPLAY: "", WAYLAND_DISPLAY: "" },
        });
        cleanups.push(() => driver.close());

        const psOut = execFileSync("ps", ["-ww", "-eo", "pid,args"], { encoding: "utf8" });
        const lines = psOut.split("\n");
        const xvfbLine = lines.find((l) => /\bXvfb\b/.test(l) && l.includes(profileDir));
        expect(xvfbLine).toBeDefined();
        expect(xvfbLine).toContain("-nolisten tcp");
        expect(lines.some((l) => /\bx11vnc\b/.test(l) && l.includes(profileDir))).toBe(false);
        expect(lines.some((l) => l.includes("websockify") && l.includes(profileDir))).toBe(false);

        // Verify the live Xvfb process has no TCP listening socket (zero X11 TCP exposure).
        const xvfbPid = Number(xvfbLine!.trim().split(/\s+/)[0]);
        expect(Number.isInteger(xvfbPid) && xvfbPid > 0).toBe(true);
        const ssOut = execFileSync("ss", ["-ltnp"], { encoding: "utf8" });
        expect(ssOut).not.toContain(`pid=${xvfbPid},`);

        const initialPage = await driver.currentPage();
        await driver.navigate(`${oauthSrv.origin}/app`, initialPage.handle);
        const page = await driver.currentPage();

        const gateway = new ShareGateway({ env: { TRUSTY_SQUIRE_SHARE_LOCAL_ONLY: "1" } });
        cleanups.push(() => gateway.close());

        const provider = createSquirewrightLiveShareProvider(driver, {
          gateway,
          disconnectGraceMs: 5_000,
        });
        const started = await provider.startShare({ handle: page.handle, mode: "takeover" });
        cleanups.push(async () => {
          await provider.stopShare();
        });

        // Redeem single-use ticket -> HttpOnly viewer cookie.
        const pageRes = await fetch(started.url);
        expect(pageRes.status).toBe(200);
        const cookieHeader = pageRes.headers.get("set-cookie")!.split(";")[0]!;
        const wsUrl = started.url.replace(/^http/, "ws") + "stream";
        const wsOrigin = new URL(started.url).origin;

        const connectViewer = async () => {
          const messages: Array<Record<string, unknown>> = [];
          const ws = new WebSocket(wsUrl, {
            headers: { Origin: wsOrigin, Cookie: cookieHeader },
          });
          ws.on("message", (data) => {
            try {
              messages.push(JSON.parse(String(data)) as Record<string, unknown>);
            } catch {
              // Ignore non-JSON.
            }
          });
          await new Promise<void>((resolve, reject) => {
            ws.once("open", () => resolve());
            ws.once("error", reject);
          });
          return { ws, messages };
        };

        // 1. Viewer clicks "Continue with GitHub" -> ShareGateway adopts the OAuth popup.
        const v1 = await connectViewer();
        v1.ws.send(
          JSON.stringify({ type: "pointer", phase: "down", x: 0.5, y: 0.5, button: "left" }),
        );
        v1.ws.send(
          JSON.stringify({ type: "pointer", phase: "up", x: 0.5, y: 0.5, button: "left" }),
        );
        await waitFor(() =>
          v1.messages.some(
            (m) => m.type === "navigation" && String(m.url ?? "").includes("/github/oauth"),
          ),
        );

        // 2. Simulate mobile 2FA app-switch: drop WebSocket, confirm control stays "human" during grace window.
        v1.ws.close();
        await new Promise((r) => setTimeout(r, 250));
        expect(provider.getControlState()).toBe("human");

        // 3. Reconnect with the same HttpOnly cookie, focus OTP input (top half), paste 2FA code, click Verify (bottom half).
        const v2 = await connectViewer();
        v2.ws.send(
          JSON.stringify({ type: "pointer", phase: "down", x: 0.5, y: 0.2, button: "left" }),
        );
        v2.ws.send(
          JSON.stringify({ type: "pointer", phase: "up", x: 0.5, y: 0.2, button: "left" }),
        );
        await new Promise((r) => setTimeout(r, 150));
        v2.ws.send(JSON.stringify({ type: "text", text: "654321" }));
        await new Promise((r) => setTimeout(r, 150));
        v2.ws.send(
          JSON.stringify({ type: "pointer", phase: "down", x: 0.5, y: 0.8, button: "left" }),
        );
        v2.ws.send(
          JSON.stringify({ type: "pointer", phase: "up", x: 0.5, y: 0.8, button: "left" }),
        );

        // Popup closes and ShareGateway automatically returns to opener; opener shows github_connected.
        await waitFor(
          async () =>
            (await driver.evaluate(
              page.handle,
              "document.getElementById('status').textContent",
            )) === "github_connected",
        );

        // Explicit handback returns control to agent.
        v2.ws.send(JSON.stringify({ type: "handback" }));
        await waitFor(() => provider.getControlState() === "agent");
        v2.ws.close();
      },
    );

    it(
      "never exports cookies from an externally attached Chrome CDP session into the local broker profile's cookie journal",
      { timeout: 60_000 },
      async () => {
        const extSrv = await startServer((req, res) => {
          if (req.url === "/set-ext") {
            res.writeHead(200, {
              "Content-Type": "text/html",
              "Set-Cookie": "ext_only=do_not_leak_to_local_journal; Path=/; HttpOnly",
            });
            res.end("<h1>external chrome</h1>");
            return;
          }
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end("ok");
        });
        cleanups.push(() => extSrv.close());

        const localProfileDir = mkdtempSync(join(tmpdir(), "ts-phase3-local-profile-"));
        const externalProfileDir = mkdtempSync(join(tmpdir(), "ts-phase3-ext-chrome-"));
        cleanups.push(() => rmSync(localProfileDir, { recursive: true, force: true }));
        cleanups.push(() => rmSync(externalProfileDir, { recursive: true, force: true }));

        // Spawn a separate external Chrome on its own remote debugging port.
        const extChrome = spawn(
          CHROME_BINARY!,
          [
            "--headless=new",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-gpu",
            "--remote-debugging-port=0",
            `--user-data-dir=${externalProfileDir}`,
            "about:blank",
          ],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        cleanups.push(async () => {
          extChrome.kill("SIGTERM");
          await new Promise<void>((resolve) => {
            if (extChrome.exitCode !== null) {
              resolve();
              return;
            }
            const t = setTimeout(() => {
              extChrome.kill("SIGKILL");
              resolve();
            }, 2_000);
            extChrome.once("exit", () => {
              clearTimeout(t);
              resolve();
            });
          });
        });

        let cdpWsUrl = "";
        extChrome.stderr?.on("data", (chunk: Buffer) => {
          const match = chunk.toString().match(/DevTools listening on (ws:\/\/[^\s]+)/);
          if (match !== null) cdpWsUrl = match[1]!;
        });
        await waitFor(() => cdpWsUrl.length > 0, 15_000);

        const operator = new OperatorBroker({
          registryBaseUrl: "http://127.0.0.1:1",
          cdpEndpoint: cdpWsUrl,
          defaultProfileDir: localProfileDir,
          pinDefaultProfileDir: true,
          squirewrightHeadless: true,
        });
        cleanups.push(() => operator.shutdown());

        const guard = { bind: async () => null } as unknown as SessionGuard;
        const transport = new InProcessOperatorPrincipal(
          { agentId: "ext-agent", clientId: "ext-1" },
          operator,
          guard,
        );
        cleanups.push(() => transport.close());

        const session = await openSession({
          url: `${extSrv.origin}/set-ext`,
          transport,
        });
        const obs = await session.observe();
        expect(obs.ok).toBe(true);
        // Confirm no local broker Chrome was launched on localProfileDir (we attached to external CDP).
        const psOut = execFileSync("ps", ["-ww", "-eo", "pid,args"], { encoding: "utf8" });
        expect(psOut).not.toContain(`--user-data-dir=${localProfileDir}`);

        await session.close();
        await operator.shutdown();

        // Local broker profile MUST have no cookie journal created from the external Chrome!
        expect(loadCookieJournal(localProfileDir)).toBeNull();
      },
    );
  },
);
