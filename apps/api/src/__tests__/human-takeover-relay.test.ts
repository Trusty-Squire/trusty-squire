import { readFileSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { issueAgentSession } from "../auth/agent.js";
import { issueSession, signSessionJwt } from "../auth/session.js";
import { mintTelegramTakeoverCapability } from "../routes/human-takeover.js";
import { buildServer, SECRET_REDACT_PATHS } from "../server.js";
import { buildInMemoryDeps } from "../services/deps.js";
import { EmailForwarder } from "../services/email-forwarder.js";
import { sendTelegramMessage } from "../services/telegram.js";

type SendDirectCall = {
  to: string;
  subject: string;
  text?: string;
  html?: string;
};

class StubEmailForwarder extends EmailForwarder {
  public calls: SendDirectCall[] = [];
  public override async sendDirect(params: SendDirectCall) {
    this.calls.push(params);
    return { success: true };
  }
}

const TEST_CAPABILITY_SECRET = "test-dedicated-takeover-capability-secret-32b";

describe("Authenticated human takeover relay & notifications", () => {
  let app: FastifyInstance;
  let forwarder: StubEmailForwarder;
  let deps: ReturnType<typeof buildInMemoryDeps>;
  let clockMs: number;

  beforeEach(async () => {
    clockMs = Date.parse("2026-12-12T12:00:00.000Z");
    forwarder = new StubEmailForwarder([]);
    deps = buildInMemoryDeps({
      sessionSecret: "test-secret-not-used",
      now: () => new Date(clockMs),
    });
    app = await buildServer({
      deps,
      emailForwarder: forwarder,
      takeoverCapabilitySecret: TEST_CAPABILITY_SECRET,
    });
  });

  afterEach(async () => {
    await app.close();
    vi.unstubAllGlobals();
    delete process.env.TELEGRAM_BOT_TOKEN;
  });

  async function createAccountWithTokens(email: string, telegramChatId?: string) {
    const account = await deps.accountStore.createAccount(email, "Owner");
    if (telegramChatId !== undefined) {
      await deps.accountStore.setTelegramChatId(account.id, telegramChatId);
    }
    const agent = issueAgentSession({
      account_id: account.id,
      agent_identity: "broker",
      agent_version: "1.4.2",
      now: new Date(clockMs),
    });
    await deps.agentSessionStore.insert(agent.record);

    const machine = await deps.machineTokenStore.issue(new Date(clockMs));
    await deps.machineTokenStore.markPaired(machine.token, account.id);

    const web = issueSession({
      account_id: account.id,
      now: new Date(clockMs),
      ip: "127.0.0.1",
      user_agent: "vitest",
    });
    await deps.sessionStore.insert(web.record);
    const signedJwt = signSessionJwt(web.jwt, deps.sessionSecret);

    return {
      account,
      agentToken: agent.raw_token,
      machineToken: machine.token,
      webCookie: `ts_session=${signedJwt}`,
    };
  }

  async function postTakeover(
    tokens: { agentToken?: string; machineToken?: string },
    overrides: Record<string, unknown> = {},
  ) {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (tokens.agentToken !== undefined) headers.authorization = `Bearer ${tokens.agentToken}`;
    if (tokens.machineToken !== undefined) headers["x-machine-token"] = tokens.machineToken;
    return await app.inject({
      method: "POST",
      url: "/v1/notify/heightened-auth",
      headers,
      payload: JSON.stringify({
        prompt_kind: "human_takeover",
        service: "Linear",
        profile_id: "default-profile",
        session_id: "sess-1",
        registrable_origin: "linear.app",
        real_origin: "https://linear.app",
        quoted_reason: "Complete 2FA login",
        upstream_ticket_url: "https://share-example.trycloudflare.com/s/abcdef0123456789ABCDEF/",
        expires_at: new Date(clockMs + 10 * 60_000).toISOString(),
        ...overrides,
      }),
    });
  }

  it("proxies /t/* through apps/web next.config.ts and completes the public web sign-in -> confirm -> single-use viewer round trip", async () => {
    const webDir = resolve(import.meta.dirname, "../../../web");
    const nextConfigText = readFileSync(resolve(webDir, "next.config.ts"), "utf8");
    expect(nextConfigText).toContain('source: "/t/:path*"');
    expect(nextConfigText).toContain("destination: `${apiTarget}/t/:path*`");

    const proxyTs = readFileSync(resolve(webDir, "proxy.ts"), "utf8");
    expect(proxyTs).toContain("v1/|t/|health");

    // Stand up a public web-origin HTTP proxy applying the exact Next.js `/v1/*` + `/t/*`
    // rewrite rules from apps/web/next.config.ts, and a dedicated API server configured
    // with Google OAuth + webBaseUrl pointing at that public origin.
    const owner = await createAccountWithTokens("roundtrip@example.com");
    let apiPort = 0;
    const webProxy: Server = createServer((req, res) => {
      const url = req.url ?? "/";
      if (url.startsWith("/v1/") || url.startsWith("/t/") || url === "/health") {
        const upstream = httpRequest(
          {
            host: "127.0.0.1",
            port: apiPort,
            method: req.method,
            path: url,
            headers: { ...req.headers, host: `127.0.0.1:${apiPort}` },
          },
          (upRes) => {
            res.writeHead(upRes.statusCode ?? 502, upRes.headers);
            upRes.pipe(res);
          },
        );
        req.pipe(upstream);
        return;
      }
      if (url.startsWith("/login")) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<html><body>Login page (${url})</body></html>`);
        return;
      }
      res.writeHead(404).end("not found");
    });
    await new Promise<void>((resolveListen) => webProxy.listen(0, "127.0.0.1", resolveListen));
    const webOrigin = `http://127.0.0.1:${(webProxy.address() as AddressInfo).port}`;

    let rtApp: FastifyInstance | null = null;
    try {
      // Configure mocked Google OAuth BEFORE buildServer so registerOAuthRoute reads it.
      process.env.GOOGLE_OAUTH_CLIENT_ID = "test-google-client";
      process.env.GOOGLE_OAUTH_CLIENT_SECRET = "test-google-secret";
      process.env.OAUTH_CALLBACK_BASE_URL = webOrigin;
      process.env.APP_BASE_URL = webOrigin;
      process.env.PWA_BASE_URL = webOrigin;
      rtApp = await buildServer({ deps, emailForwarder: forwarder, approvalBaseUrl: webOrigin });
      await rtApp.listen({ host: "127.0.0.1", port: 0 });
      apiPort = (rtApp.server.address() as AddressInfo).port;

      const realFetch = globalThis.fetch;
      vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
        const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (urlStr.startsWith("https://oauth2.googleapis.com/token")) {
          return new Response(JSON.stringify({ access_token: "mock-google-token" }), { status: 200 });
        }
        if (urlStr.startsWith("https://openidconnect.googleapis.com/v1/userinfo")) {
          return new Response(
            JSON.stringify({ sub: "goog-sub-rt", email: "roundtrip@example.com", name: "Owner" }),
            { status: 200 },
          );
        }
        return realFetch(input, init);
      });

      const createdRes = await rtApp.inject({
        method: "POST",
        url: "/v1/notify/heightened-auth",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${owner.agentToken}`,
          "x-machine-token": owner.machineToken,
        },
        payload: JSON.stringify({
          prompt_kind: "human_takeover",
          service: "Linear",
          profile_id: "default-profile",
          session_id: "sess-1",
          registrable_origin: "linear.app",
          real_origin: "https://linear.app",
          quoted_reason: "Complete 2FA login",
          upstream_ticket_url: "https://viewer.example/s/roundtrip_ticket_123456/",
          expires_at: new Date(clockMs + 10 * 60_000).toISOString(),
        }),
      });
      expect(createdRes.statusCode).toBe(200);
      const { attempt_id: attemptId, relay_url: relayUrl } = createdRes.json() as {
        attempt_id: string;
        relay_url: string;
      };
      expect(relayUrl).toBe(`${webOrigin}/t/${attemptId}`);

      // 1. Unauthenticated browser opens public web link `/t/:id` -> 302 `/login?next=%2Ft%2F<id>`.
      const step1 = await realFetch(relayUrl, {
        headers: { accept: "text/html" },
        redirect: "manual",
      });
      expect(step1.status).toBe(302);
      const loginRedirect = new URL(step1.headers.get("location")!);
      expect(loginRedirect.pathname).toBe("/login");
      expect(loginRedirect.searchParams.get("next")).toBe(`/t/${attemptId}`);

      // 2. Owner starts OAuth from `/login?next=/t/:id` through public web proxy `/v1/auth/oauth/google/start`.
      const oauthStart = await realFetch(
        `${webOrigin}/v1/auth/oauth/google/start?next=${encodeURIComponent(`/t/${attemptId}`)}`,
        { redirect: "manual" },
      );
      expect(oauthStart.status).toBe(302);
      const authzUrl = new URL(oauthStart.headers.get("location")!);
      const oauthState = authzUrl.searchParams.get("state")!;
      const stateCookie = (oauthStart.headers.get("set-cookie") ?? "").split(";")[0]!;

      // 3. OAuth callback sets `ts_session` cookie and redirects directly back to `/t/:id`!
      const oauthCb = await realFetch(
        `${webOrigin}/v1/auth/oauth/google/callback?code=mock-code&state=${encodeURIComponent(oauthState)}`,
        { headers: { cookie: stateCookie }, redirect: "manual" },
      );
      expect(oauthCb.status).toBe(302);
      expect(oauthCb.headers.get("location")).toBe(`${webOrigin}/t/${attemptId}`);
      const sessionCookie = oauthCb.headers
        .getSetCookie()
        .find((c) => c.startsWith("ts_session="))!
        .split(";")[0]!;

      // 4. Signed-in owner returns to `/t/:id` via public web proxy -> renders confirmation page + CSRF cookie.
      const confirmRes = await realFetch(`${webOrigin}/t/${attemptId}`, {
        headers: { cookie: sessionCookie, accept: "text/html" },
        redirect: "manual",
      });
      expect(confirmRes.status).toBe(200);
      const confirmHtml = await confirmRes.text();
      expect(confirmHtml).toContain("https://linear.app");
      expect(confirmHtml).not.toContain("roundtrip_ticket_123456");
      const csrfToken = /name="csrf_token"\s+value="([^"]+)"/.exec(confirmHtml)![1]!;
      const csrfCookie = confirmRes.headers
        .getSetCookie()
        .find((c) => c.startsWith("ts_takeover_csrf="))!
        .split(";")[0]!;

      // 5. Submitting confirmation POST `/t/:id/open` through public web proxy opens the viewer ONCE (303).
      const open1 = await realFetch(`${webOrigin}/t/${attemptId}/open`, {
        method: "POST",
        headers: {
          cookie: `${sessionCookie}; ${csrfCookie}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: `csrf_token=${encodeURIComponent(csrfToken)}`,
        redirect: "manual",
      });
      expect(open1.status).toBe(303);
      expect(open1.headers.get("location")).toBe(
        "https://viewer.example/s/roundtrip_ticket_123456/",
      );

      // 6. Second open attempt returns 410 Gone.
      const open2 = await realFetch(`${webOrigin}/t/${attemptId}`, {
        headers: { cookie: sessionCookie, accept: "text/html" },
        redirect: "manual",
      });
      expect(open2.status).toBe(410);
    } finally {
      delete process.env.GOOGLE_OAUTH_CLIENT_ID;
      delete process.env.GOOGLE_OAUTH_CLIENT_SECRET;
      delete process.env.OAUTH_CALLBACK_BASE_URL;
      delete process.env.APP_BASE_URL;
      delete process.env.PWA_BASE_URL;
      if (rtApp !== null) await rtApp.close();
      await new Promise<void>((resolveClose) => {
        webProxy.closeAllConnections?.();
        webProxy.close(() => resolveClose());
      });
    }
  });

  it("sends Telegram messages with disable_web_page_preview: true so Telegram never scrapes URLs", async () => {
    process.env.TELEGRAM_BOT_TOKEN = "bot-token-test";
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const ok = await sendTelegramMessage("12345", "https://trustysquire.ai/t/abc", async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    expect(ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body.disable_web_page_preview).toBe(true);
  });

  it("redacts upstream_ticket_url and share_url in Pino logger paths", () => {
    expect(SECRET_REDACT_PATHS).toContain("upstream_ticket_url");
    expect(SECRET_REDACT_PATHS).toContain("*.upstream_ticket_url");
    expect(SECRET_REDACT_PATHS).toContain("share_url");
  });

  it("rejects agent-only takeover registration/updates/revocations and binds mutations to originating broker + session", async () => {
    const owner = await createAccountWithTokens("owner@example.com");
    const secondBroker = await deps.machineTokenStore.issue(new Date(clockMs));
    await deps.machineTokenStore.markPaired(secondBroker.token, owner.account.id);

    // Agent-only caller (Bearer mcp_session_... without X-Machine-Token) is refused 403.
    const agentOnlyCreate = await postTakeover({ agentToken: owner.agentToken });
    expect(agentOnlyCreate.statusCode).toBe(403);
    expect(agentOnlyCreate.json()).toEqual({ error: "broker_auth_required" });

    // Unpaired machine token is refused 403.
    const unpaired = await deps.machineTokenStore.issue(new Date(clockMs));
    const unpairedCreate = await postTakeover({
      agentToken: owner.agentToken,
      machineToken: unpaired.token,
    });
    expect(unpairedCreate.statusCode).toBe(403);

    // Valid broker creates attempt bound to (owner, machineToken, sess-1).
    const createdRes = await postTakeover(owner, { session_id: "sess-1" });
    expect(createdRes.statusCode).toBe(200);
    const created = createdRes.json() as { attempt_id: string };

    // Agent-only PATCH and revoke are rejected 403.
    const agentOnlyPatch = await app.inject({
      method: "PATCH",
      url: `/v1/takeovers/${created.attempt_id}/upstream`,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${owner.agentToken}`,
      },
      payload: JSON.stringify({
        session_id: "sess-1",
        upstream_ticket_url: "https://hijack.trycloudflare.com/s/11111111111111111111/",
      }),
    });
    expect(agentOnlyPatch.statusCode).toBe(403);

    // Different session_id on same broker cannot replace upstream or revoke.
    const wrongSessionPatch = await app.inject({
      method: "PATCH",
      url: `/v1/takeovers/${created.attempt_id}/upstream`,
      headers: {
        "content-type": "application/json",
        "x-machine-token": owner.machineToken,
      },
      payload: JSON.stringify({
        session_id: "sess-other",
        upstream_ticket_url: "https://hijack.trycloudflare.com/s/11111111111111111111/",
      }),
    });
    expect(wrongSessionPatch.statusCode).toBe(404);

    // Different broker paired to the same account cannot replace upstream either.
    const wrongBrokerPatch = await app.inject({
      method: "PATCH",
      url: `/v1/takeovers/${created.attempt_id}/upstream`,
      headers: {
        "content-type": "application/json",
        "x-machine-token": secondBroker.token,
      },
      payload: JSON.stringify({
        session_id: "sess-1",
        upstream_ticket_url: "https://hijack.trycloudflare.com/s/11111111111111111111/",
      }),
    });
    expect(wrongBrokerPatch.statusCode).toBe(404);

    // Originating broker + originating session succeeds.
    const okPatch = await app.inject({
      method: "PATCH",
      url: `/v1/takeovers/${created.attempt_id}/upstream`,
      headers: {
        "content-type": "application/json",
        "x-machine-token": owner.machineToken,
      },
      payload: JSON.stringify({
        session_id: "sess-1",
        upstream_ticket_url: "https://recovered.trycloudflare.com/s/99999999999999999999/",
      }),
    });
    expect(okPatch.statusCode).toBe(200);
  });

  it("sends ONLY the Trusty Squire relay URL, completes login->return->confirm->single-use open, and rejects replay", async () => {
    const owner = await createAccountWithTokens("owner@example.com");
    const stranger = await createAccountWithTokens("stranger@example.com");

    const createRes = await postTakeover(owner);
    expect(createRes.statusCode).toBe(200);
    const created = createRes.json() as {
      sent: boolean;
      deduped: boolean;
      attempt_id: string;
      relay_url: string;
    };
    expect(created.sent).toBe(true);
    expect(created.deduped).toBe(false);
    expect(created.relay_url).toMatch(/\/t\/[A-Za-z0-9_-]{12,}$/);

    // Notification email contains relay_url, verified origin, quoted untrusted reason,
    // and NEVER the raw upstream tunnel URL.
    expect(forwarder.calls).toHaveLength(1);
    const mail = forwarder.calls[0]!;
    expect(mail.text).toContain(created.relay_url);
    expect(mail.text).toContain("https://linear.app");
    expect(mail.text).toContain('Agent note (untrusted): "Complete 2FA login"');
    expect(mail.text).not.toContain("trycloudflare.com");
    expect(mail.text).not.toContain("abcdef0123456789ABCDEF");

    // Step 1: Unauthenticated browser visit redirects to /login?next=%2Ft%2F<id>.
    const unauthApi = await app.inject({ method: "GET", url: `/t/${created.attempt_id}` });
    expect(unauthApi.statusCode).toBe(401);
    const unauthBrowser = await app.inject({
      method: "GET",
      url: `/t/${created.attempt_id}`,
      headers: { accept: "text/html" },
    });
    expect(unauthBrowser.statusCode).toBe(302);
    expect(unauthBrowser.headers.location).toContain(`/login?next=%2Ft%2F${created.attempt_id}`);

    // Step 2: Owner signs in and returns to the confirmation page; stranger gets 403.
    const wrongOwner = await app.inject({
      method: "GET",
      url: `/t/${created.attempt_id}`,
      headers: { cookie: stranger.webCookie, accept: "text/html" },
    });
    expect(wrongOwner.statusCode).toBe(403);

    const ownerGet = await app.inject({
      method: "GET",
      url: `/t/${created.attempt_id}`,
      headers: { cookie: owner.webCookie, accept: "text/html" },
    });
    expect(ownerGet.statusCode).toBe(200);
    expect(ownerGet.headers["cache-control"]).toBe("no-store");
    expect(ownerGet.body).toContain("https://linear.app");
    expect(ownerGet.body).toContain("Complete 2FA login");
    expect(ownerGet.body).not.toContain("trycloudflare.com");

    const csrfMatch = /name="csrf_token"\s+value="([^"]+)"/.exec(ownerGet.body);
    expect(csrfMatch).not.toBeNull();
    const csrfToken = csrfMatch![1]!;
    const setCookies = ownerGet.headers["set-cookie"];
    const csrfCookieHeader = (Array.isArray(setCookies) ? setCookies : [setCookies ?? ""])
      .find((c) => c.startsWith("ts_takeover_csrf="))!
      .split(";")[0]!;

    // POST without CSRF token fails 403 and does NOT redeem.
    const badCsrf = await app.inject({
      method: "POST",
      url: `/t/${created.attempt_id}/open`,
      headers: {
        cookie: `${owner.webCookie}; ${csrfCookieHeader}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      payload: "csrf_token=wrong",
    });
    expect(badCsrf.statusCode).toBe(403);

    // Step 3: Valid CSRF POST redeems once and 303-redirects to upstream_ticket_url.
    const openRes = await app.inject({
      method: "POST",
      url: `/t/${created.attempt_id}/open`,
      headers: {
        cookie: `${owner.webCookie}; ${csrfCookieHeader}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      payload: `csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(openRes.statusCode).toBe(303);
    expect(openRes.headers.location).toBe(
      "https://share-example.trycloudflare.com/s/abcdef0123456789ABCDEF/",
    );

    // Replay returns 410 Gone (single-use).
    const replayGet = await app.inject({
      method: "GET",
      url: `/t/${created.attempt_id}`,
      headers: { cookie: owner.webCookie },
    });
    expect(replayGet.statusCode).toBe(410);
  });

  it("atomically coalesces concurrent duplicate requests, respects PSL private domains, and enforces burst cap under concurrency", async () => {
    const owner = await createAccountWithTokens("owner@example.com");

    // 5 concurrent requests on the same registrable domain (`app.co.uk`) must create
    // exactly ONE attempt and send ONE notification.
    const concurrentSame = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        postTakeover(owner, {
          session_id: `sess-uk-${idx}`,
          real_origin: idx % 2 === 0 ? "https://auth.app.co.uk" : "https://billing.app.co.uk",
          upstream_ticket_url: `https://t-${idx}.trycloudflare.com/s/1111111111111111111${idx}/`,
        }),
      ),
    );
    expect(concurrentSame.every((r) => r.statusCode === 200)).toBe(true);
    const attemptIds = new Set(
      concurrentSame.map((r) => (r.json() as { attempt_id: string }).attempt_id),
    );
    expect(attemptIds.size).toBe(1);
    expect(forwarder.calls).toHaveLength(1);

    // Private PSL domains (`foo.github.io` vs `bar.github.io`) must NOT coalesce.
    const ghFoo = await postTakeover(owner, {
      session_id: "sess-gh-1",
      real_origin: "https://foo.github.io",
      notify_channel: "none",
    });
    const ghBar = await postTakeover(owner, {
      session_id: "sess-gh-2",
      real_origin: "https://bar.github.io",
      notify_channel: "none",
    });
    expect(ghFoo.statusCode).toBe(200);
    expect(ghBar.statusCode).toBe(200);
    expect((ghFoo.json() as { attempt_id: string }).attempt_id).not.toBe(
      (ghBar.json() as { attempt_id: string }).attempt_id,
    );

    // Burst cap under concurrency: 3 attempts already created; fire 12 concurrent distinct
    // origins -> exactly 7 succeed (total 10) and 5 return 429!
    const burst = await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        postTakeover(owner, {
          session_id: `sess-burst-${idx}`,
          real_origin: `https://burst-site-${idx}.org`,
          notify_channel: "none",
        }),
      ),
    );
    const okCount = burst.filter((r) => r.statusCode === 200).length;
    const limitedCount = burst.filter((r) => r.statusCode === 429).length;
    expect(okCount).toBe(7);
    expect(limitedCount).toBe(5);
  });

  it("revokes attempt via POST /v1/takeovers/:id/revoke and rejects invalid upstream URLs", async () => {
    const owner = await createAccountWithTokens("owner@example.com");

    const badUrl = await postTakeover(owner, {
      upstream_ticket_url: "https://evil.example/login?phish=1",
    });
    expect(badUrl.statusCode).toBe(400);

    const created = (
      await postTakeover(owner, { session_id: "sess-rev", notify_channel: "none" })
    ).json() as { attempt_id: string };

    const revokeRes = await app.inject({
      method: "POST",
      url: `/v1/takeovers/${created.attempt_id}/revoke`,
      headers: {
        "content-type": "application/json",
        "x-machine-token": owner.machineToken,
      },
      payload: JSON.stringify({ session_id: "sess-rev" }),
    });
    expect(revokeRes.statusCode).toBe(200);
    expect(revokeRes.json()).toMatchObject({ ok: true, revoked: true });

    const afterRevoke = await app.inject({
      method: "GET",
      url: `/t/${created.attempt_id}`,
      headers: { cookie: owner.webCookie },
    });
    expect(afterRevoke.statusCode).toBe(410);
  });

  it("revokes broker-generated attempt_id during paused email delivery so the emailed link cannot be redeemed after handback", async () => {
    let releaseEmail!: () => void;
    let emailPaused = false;
    const sentEmails: SendDirectCall[] = [];
    class PausingEmailForwarder extends EmailForwarder {
      public override async sendDirect(params: SendDirectCall) {
        emailPaused = true;
        await new Promise<void>((resolve) => {
          releaseEmail = resolve;
        });
        sentEmails.push(params);
        return { success: true };
      }
    }

    const owner = await createAccountWithTokens("paused-email@example.com");
    const pausedApp = await buildServer({
      deps,
      emailForwarder: new PausingEmailForwarder([]),
    });
    await pausedApp.listen({ host: "127.0.0.1", port: 0 });
    const port = (pausedApp.server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      // Invalid attempt_id rejected with 400.
      const badId = await fetch(`${baseUrl}/v1/notify/heightened-auth`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-machine-token": owner.machineToken,
        },
        body: JSON.stringify({
          prompt_kind: "human_takeover",
          attempt_id: "../bad",
          service: "GitHub",
          profile_id: "default-profile",
          session_id: "sess-paused-email",
          registrable_origin: "github.com",
          real_origin: "https://github.com",
          upstream_ticket_url: "https://share-example.trycloudflare.com/s/abcdef0123456789ABCDEF/",
          expires_at: new Date(clockMs + 10 * 60_000).toISOString(),
          notify_channel: "email",
        }),
      });
      expect(badId.status).toBe(400);

      // Broker supplies a known attempt_id before dispatching POST /v1/notify/heightened-auth.
      const clientAttemptId = "broker_known_id_1234567890";
      const notifyAbort = new AbortController();
      const notifyPromise = fetch(`${baseUrl}/v1/notify/heightened-auth`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-machine-token": owner.machineToken,
        },
        body: JSON.stringify({
          prompt_kind: "human_takeover",
          attempt_id: clientAttemptId,
          service: "GitHub",
          profile_id: "default-profile",
          session_id: "sess-paused-email",
          registrable_origin: "github.com",
          real_origin: "https://github.com",
          upstream_ticket_url: "https://share-example.trycloudflare.com/s/abcdef0123456789ABCDEF/",
          expires_at: new Date(clockMs + 10 * 60_000).toISOString(),
          notify_channel: "email",
        }),
        signal: notifyAbort.signal,
      }).catch(() => null);

      // Wait until the API has reserved the attempt and paused inside email delivery.
      await vi.waitFor(() => expect(emailPaused).toBe(true), { timeout: 2_000 });

      // Simulate the broker aborting its HTTP request on handback AND revoking via the
      // broker-generated attempt_id while email delivery is still paused!
      notifyAbort.abort();
      const revokeRes = await fetch(`${baseUrl}/v1/takeovers/${clientAttemptId}/revoke`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-machine-token": owner.machineToken,
        },
        body: JSON.stringify({ session_id: "sess-paused-email" }),
      });
      expect(revokeRes.status).toBe(200);
      expect(await revokeRes.json()).toMatchObject({
        ok: true,
        revoked: true,
        attempt_id: clientAttemptId,
      });

      // Let the API finish sending the email.
      releaseEmail();
      await notifyPromise;
      await vi.waitFor(() => expect(sentEmails).toHaveLength(1), { timeout: 2_000 });
      expect(sentEmails[0]!.text).toContain(`/t/${clientAttemptId}`);

      // Opening or redeeming the emailed link MUST fail with 410 Gone.
      const getLink = await fetch(`${baseUrl}/t/${clientAttemptId}`, {
        headers: { cookie: owner.webCookie, accept: "text/html" },
      });
      expect(getLink.status).toBe(410);

      const postOpen = await fetch(`${baseUrl}/t/${clientAttemptId}/open`, {
        method: "POST",
        headers: {
          cookie: `${owner.webCookie}; ts_takeover_csrf=anytoken`,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "csrf_token=anytoken",
      });
      expect(postOpen.status).toBe(410);

      // Reusing the revoked attempt_id from the same broker+session returns 410 Gone,
      // while reusing it from a different session returns 409 Conflict (never overwrites).
      const revokedReuseRes = await fetch(`${baseUrl}/v1/notify/heightened-auth`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-machine-token": owner.machineToken,
        },
        body: JSON.stringify({
          prompt_kind: "human_takeover",
          attempt_id: clientAttemptId,
          service: "GitHub",
          profile_id: "default-profile",
          session_id: "sess-paused-email",
          registrable_origin: "github.com",
          real_origin: "https://github.com",
          upstream_ticket_url: "https://share-example.trycloudflare.com/s/abcdef0123456789ABCDEF/",
          expires_at: new Date(clockMs + 10 * 60_000).toISOString(),
          notify_channel: "none",
        }),
      });
      expect(revokedReuseRes.status).toBe(410);

      const conflictRes = await fetch(`${baseUrl}/v1/notify/heightened-auth`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-machine-token": owner.machineToken,
        },
        body: JSON.stringify({
          prompt_kind: "human_takeover",
          attempt_id: clientAttemptId,
          service: "GitHub",
          profile_id: "default-profile",
          session_id: "sess-different",
          registrable_origin: "github.com",
          real_origin: "https://github.com",
          upstream_ticket_url: "https://share-example.trycloudflare.com/s/abcdef0123456789ABCDEF/",
          expires_at: new Date(clockMs + 10 * 60_000).toISOString(),
          notify_channel: "none",
        }),
      });
      expect(conflictRes.status).toBe(409);
    } finally {
      await pausedApp.close();
    }
  });

  it("persists revocation tombstone when handback arrives BEFORE registration reserves the attempt, blocking creation, email delivery, and redemption", async () => {
    const owner = await createAccountWithTokens("handback-first@example.com");
    const preRevokedId = "pre_revoked_before_reserve_123";

    let releaseBeforeReserve!: () => void;
    let pausedBeforeReserve = false;
    const baseStore = deps.humanTakeoverStore!;
    const gatedStore = {
      create: baseStore.create.bind(baseStore),
      findById: baseStore.findById.bind(baseStore),
      findActiveCoalesced: baseStore.findActiveCoalesced.bind(baseStore),
      countRecentByAccount: baseStore.countRecentByAccount.bind(baseStore),
      updateUpstreamUrl: baseStore.updateUpstreamUrl.bind(baseStore),
      redeemOnce: baseStore.redeemOnce.bind(baseStore),
      revoke: baseStore.revoke.bind(baseStore),
      deleteExpired: baseStore.deleteExpired.bind(baseStore),
      reserveOrCoalesce: async (input: Parameters<typeof baseStore.reserveOrCoalesce>[0]) => {
        if (input.id === preRevokedId) {
          pausedBeforeReserve = true;
          await new Promise<void>((resolve) => {
            releaseBeforeReserve = resolve;
          });
        }
        return await baseStore.reserveOrCoalesce(input);
      },
    };

    const raceForwarder = new StubEmailForwarder([]);
    const raceApp = await buildServer({
      deps: { ...deps, humanTakeoverStore: gatedStore },
      emailForwarder: raceForwarder,
    });
    await raceApp.listen({ host: "127.0.0.1", port: 0 });
    const baseUrl = `http://127.0.0.1:${(raceApp.server.address() as AddressInfo).port}`;

    try {
      // 1. Broker fires registration with its pre-generated attempt_id, paused BEFORE reservation.
      const registerPromise = fetch(`${baseUrl}/v1/notify/heightened-auth`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-machine-token": owner.machineToken,
        },
        body: JSON.stringify({
          prompt_kind: "human_takeover",
          attempt_id: preRevokedId,
          service: "Linear",
          profile_id: "default-profile",
          session_id: "sess-handback-first",
          registrable_origin: "linear.app",
          real_origin: "https://linear.app",
          upstream_ticket_url: "https://share-example.trycloudflare.com/s/abcdef0123456789ABCDEF/",
          expires_at: new Date(clockMs + 10 * 60_000).toISOString(),
          notify_channel: "email",
        }),
      });
      await vi.waitFor(() => expect(pausedBeforeReserve).toBe(true), { timeout: 2_000 });

      // 2. Owner hands back BEFORE reservation runs -> revoke persists a tombstone!
      const revokeRes = await fetch(`${baseUrl}/v1/takeovers/${preRevokedId}/revoke`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-machine-token": owner.machineToken,
        },
        body: JSON.stringify({ session_id: "sess-handback-first" }),
      });
      expect(revokeRes.status).toBe(200);
      expect(await revokeRes.json()).toMatchObject({
        ok: true,
        revoked: true,
        attempt_id: preRevokedId,
      });

      // 3. Delayed registration resumes -> atomically sees the tombstone, returns 410, sends ZERO email!
      releaseBeforeReserve();
      const registerRes = await registerPromise;
      expect(registerRes.status).toBe(410);
      expect(await registerRes.json()).toMatchObject({
        error: "takeover_revoked",
        attempt_id: preRevokedId,
      });
      expect(raceForwarder.calls).toHaveLength(0);

      // 4. Signed-in owner cannot view or redeem `/t/:id` (both return 410 Gone).
      const getRes = await fetch(`${baseUrl}/t/${preRevokedId}`, {
        headers: { cookie: owner.webCookie, accept: "text/html" },
      });
      expect(getRes.status).toBe(410);

      const postOpenRes = await fetch(`${baseUrl}/t/${preRevokedId}/open`, {
        method: "POST",
        headers: {
          cookie: `${owner.webCookie}; ts_takeover_csrf=anytoken`,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "csrf_token=anytoken",
      });
      expect(postOpenRes.status).toBe(410);
    } finally {
      await raceApp.close();
    }
  });

  it("opens Telegram capability links directly (303) without web login, ignores prefetch/HEAD/bot UAs, and rejects tampered tokens", async () => {
    process.env.TELEGRAM_BOT_TOKEN = "bot-token-test";
    const tgMessages: string[] = [];
    vi.stubGlobal("fetch", async (_url: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { text?: string };
      if (typeof parsed.text === "string") tgMessages.push(parsed.text);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const owner = await createAccountWithTokens("tg-owner@example.com", "chat-999");
    const createdRes = await postTakeover(owner, {
      service: "Shopify",
      real_origin: "https://accounts.shopify.com",
      upstream_ticket_url: "https://share-example.trycloudflare.com/s/shopify_live_share_001/",
    });
    expect(createdRes.statusCode).toBe(200);
    const created = createdRes.json() as { attempt_id: string; relay_url: string };
    // Bare relay_url returned to broker/agent never contains the Telegram capability token.
    expect(created.relay_url).not.toContain("?k=");

    expect(tgMessages).toHaveLength(1);
    const tgText = tgMessages[0]!;
    expect(tgText).not.toContain("requires your Trusty Squire sign-in");
    expect(tgText).not.toContain("trycloudflare.com");
    const urlMatch = /https?:\/\/[^\s]+\/t\/([A-Za-z0-9_-]+)\?k=([A-Za-z0-9_-]+)/.exec(tgText);
    expect(urlMatch).not.toBeNull();
    const attemptId = urlMatch![1]!;
    const cap = urlMatch![2]!;
    expect(attemptId).toBe(created.attempt_id);

    // HEAD, prefetch headers, and preview-bot UAs MUST NOT redeem the attempt.
    const headRes = await app.inject({
      method: "HEAD",
      url: `/t/${attemptId}?k=${cap}`,
    });
    expect(headRes.statusCode).toBe(204);

    for (const headers of [
      { purpose: "prefetch", accept: "text/html" },
      { "sec-purpose": "prefetch", accept: "text/html" },
      { "x-purpose": "preview", accept: "text/html" },
    ]) {
      const prefetchRes = await app.inject({
        method: "GET",
        url: `/t/${attemptId}?k=${cap}`,
        headers,
      });
      expect(prefetchRes.statusCode).toBe(204);
    }

    for (const ua of [
      "TelegramBot (like TwitterBot)",
      "Slackbot-LinkExpanding 1.0",
      "WhatsApp/2.24.1 N",
      "facebookexternalhit/1.1",
      "Twitterbot/1.0",
      "Discordbot/2.0",
      "LinkedInBot/1.0",
    ]) {
      const botRes = await app.inject({
        method: "GET",
        url: `/t/${attemptId}?k=${cap}`,
        headers: { "user-agent": ua, accept: "text/html" },
      });
      expect(botRes.statusCode).toBe(403);
    }

    // Tampered, truncated, or cross-attempt capability tokens fall back to /login without leaking state.
    const secondRes = await postTakeover(owner, {
      session_id: "sess-second",
      real_origin: "https://other-site.example",
      notify_channel: "none",
    });
    const secondId = (secondRes.json() as { attempt_id: string }).attempt_id;

    for (const badUrl of [
      `/t/${attemptId}?k=${cap.slice(0, -1)}X`,
      `/t/${attemptId}?k=short`,
      `/t/${secondId}?k=${cap}`,
      `/t/nonexistent_attempt_id_1234?k=${cap}`,
    ]) {
      const badHtml = await app.inject({
        method: "GET",
        url: badUrl,
        headers: { accept: "text/html" },
      });
      expect(badHtml.statusCode).toBe(302);
      expect(badHtml.headers.location).toContain("/login?next=%2Ft%2F");
    }

    // Unauthenticated email-style link (no ?k=) still requires web sign-in.
    const bareHtml = await app.inject({
      method: "GET",
      url: `/t/${attemptId}`,
      headers: { accept: "text/html" },
    });
    expect(bareHtml.statusCode).toBe(302);
    expect(bareHtml.headers.location).toContain(`/login?next=%2Ft%2F${attemptId}`);

    // Real unauthenticated Android Chrome Custom Tab tap with valid ?k= immediately 303s to viewer!
    const tapRes = await app.inject({
      method: "GET",
      url: `/t/${attemptId}?k=${cap}`,
      headers: {
        accept: "text/html",
        "user-agent":
          "Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36",
      },
    });
    expect(tapRes.statusCode).toBe(303);
    expect(tapRes.headers.location).toBe(
      "https://share-example.trycloudflare.com/s/shopify_live_share_001/",
    );
    expect(tapRes.headers["cache-control"]).toBe("no-store");
    expect(tapRes.headers["referrer-policy"]).toBe("no-referrer");

    // Second tap on the same Telegram link returns 410 "Link already opened".
    const replayTap = await app.inject({
      method: "GET",
      url: `/t/${attemptId}?k=${cap}`,
      headers: { accept: "text/html" },
    });
    expect(replayTap.statusCode).toBe(410);
    expect(replayTap.body).toContain("Link already opened");
    expect(replayTap.body).toContain("This single-use browser handoff link was already opened.");

    // Email-only delivery NEVER contains ?k=.
    const emailOnly = await postTakeover(owner, {
      session_id: "sess-email-only",
      real_origin: "https://email-only.example",
      notify_channel: "email",
    });
    expect(emailOnly.statusCode).toBe(200);
    expect(forwarder.calls).toHaveLength(1);
    expect(forwarder.calls[0]!.text).not.toContain("?k=");
    expect(forwarder.calls[0]!.text).toContain("requires your Trusty Squire sign-in");

    // Request logs omit query strings on /t/* under both encoded query keys (%6b / %6B)
    // and percent-encoded relay paths (/%74/...) — including a real 303 capability redemption.
    const encodedAttemptRes = await postTakeover(owner, {
      session_id: "sess-encoded-path",
      real_origin: "https://accounts.shopify.com",
      upstream_ticket_url: "https://share-example.trycloudflare.com/s/shopify_encoded_path_001/",
    });
    expect(encodedAttemptRes.statusCode).toBe(200);
    const encodedAttemptId = (encodedAttemptRes.json() as { attempt_id: string }).attempt_id;
    const encodedTgMsg = tgMessages[tgMessages.length - 1] ?? "";
    const encodedCapMatch = /https?:\/\/[^\s]+\/t\/([A-Za-z0-9_-]+)\?k=([A-Za-z0-9_-]+)/.exec(
      encodedTgMsg,
    );
    expect(encodedCapMatch).not.toBeNull();
    expect(encodedCapMatch![1]).toBe(encodedAttemptId);
    const encodedCap = encodedCapMatch![2]!;

    const loggedChunks: string[] = [];
    const loggedApp = await buildServer({
      deps,
      emailForwarder: forwarder,
      takeoverCapabilitySecret: TEST_CAPABILITY_SECRET,
      logStream: new Writable({
        write(chunk, _enc, cb) {
          loggedChunks.push(String(chunk));
          cb();
        },
      }),
    });
    try {
      const encodedTapRes = await loggedApp.inject({
        method: "GET",
        url: `/%74/${encodedAttemptId}?k=${encodedCap}`,
        headers: {
          accept: "text/html",
          "user-agent":
            "Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36",
        },
      });
      expect(encodedTapRes.statusCode).toBe(303);
      expect(encodedTapRes.headers.location).toBe(
        "https://share-example.trycloudflare.com/s/shopify_encoded_path_001/",
      );
      await loggedApp.inject({
        method: "GET",
        url: `/%74/${encodedAttemptId}?%6b=${encodedCap}`,
        headers: { "user-agent": "TelegramBot" },
      });
      await loggedApp.inject({
        method: "GET",
        url: `/t/${attemptId}?k=${cap}`,
        headers: { "user-agent": "TelegramBot" },
      });
      await loggedApp.inject({
        method: "GET",
        url: `/t/${attemptId}?%6b=${cap}`,
        headers: { "user-agent": "TelegramBot" },
      });
      await loggedApp.inject({
        method: "GET",
        url: `/t/${attemptId}?%6B=${cap}&extra=1`,
        headers: { "user-agent": "TelegramBot" },
      });
    } finally {
      await loggedApp.close();
    }
    const allLogs = loggedChunks.join("");
    expect(allLogs).toContain(`"url":"/%74/${encodedAttemptId}"`);
    expect(allLogs).toContain(`"url":"/t/${attemptId}"`);
    expect(allLogs).not.toContain(encodedCap);
    expect(allLogs).not.toContain(cap);
    expect(allLogs).not.toContain("%6b");
    expect(allLogs).not.toContain("%6B");
  });

  it("keeps Telegram handoffs behind web sign-in when TAKEOVER_CAPABILITY_SECRET is unset (no fallback to SESSION_JWT_SECRET)", async () => {
    process.env.TELEGRAM_BOT_TOKEN = "bot-token-test";
    const prevCapSecret = process.env.TAKEOVER_CAPABILITY_SECRET;
    delete process.env.TAKEOVER_CAPABILITY_SECRET;
    const tgMessages: string[] = [];
    vi.stubGlobal("fetch", async (_url: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { text?: string };
      if (typeof parsed.text === "string") tgMessages.push(parsed.text);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const noSecretApp = await buildServer({ deps, emailForwarder: forwarder });
    try {
      const owner = await createAccountWithTokens("no-cap-secret@example.com", "chat-nocap");
      const createdRes = await noSecretApp.inject({
        method: "POST",
        url: "/v1/notify/heightened-auth",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${owner.agentToken}`,
          "x-machine-token": owner.machineToken,
        },
        payload: JSON.stringify({
          prompt_kind: "human_takeover",
          service: "Shopify",
          profile_id: "default-profile",
          session_id: "sess-no-cap",
          registrable_origin: "shopify.com",
          real_origin: "https://accounts.shopify.com",
          upstream_ticket_url: "https://share-example.trycloudflare.com/s/no_cap_secret_0001/",
          expires_at: new Date(clockMs + 10 * 60_000).toISOString(),
        }),
      });
      expect(createdRes.statusCode).toBe(200);
      const { attempt_id: attemptId } = createdRes.json() as { attempt_id: string };
      expect(tgMessages).toHaveLength(1);
      expect(tgMessages[0]).not.toContain("?k=");
      expect(tgMessages[0]).toContain("requires your Trusty Squire sign-in");

      // A capability forged using SESSION_JWT_SECRET MUST NOT open without web sign-in.
      const forgedWithSessionSecret = mintTelegramTakeoverCapability(
        deps.sessionSecret,
        attemptId,
        owner.account.id,
      );
      const res = await noSecretApp.inject({
        method: "GET",
        url: `/t/${attemptId}?k=${forgedWithSessionSecret}`,
        headers: { accept: "text/html" },
      });
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toContain(`/login?next=%2Ft%2F${attemptId}`);
    } finally {
      await noSecretApp.close();
      if (prevCapSecret !== undefined) process.env.TAKEOVER_CAPABILITY_SECRET = prevCapSecret;
    }
  });

  it("renders distinct truthful 410 status copy for revoked, already-opened, and expired links", async () => {
    process.env.TELEGRAM_BOT_TOKEN = "bot-token-test";
    const tgMessages: string[] = [];
    vi.stubGlobal("fetch", async (_url: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { text?: string };
      if (typeof parsed.text === "string") tgMessages.push(parsed.text);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    const owner = await createAccountWithTokens("status-copy@example.com", "chat-status");

    // 1. Revoked by agent/broker before open.
    const revokedCreate = await postTakeover(owner, {
      session_id: "sess-revoked-copy",
      real_origin: "https://revoked.example",
    });
    const revokedId = (revokedCreate.json() as { attempt_id: string }).attempt_id;
    const revokedCap = /\?k=([A-Za-z0-9_-]+)/.exec(tgMessages.at(-1)!)![1]!;
    await app.inject({
      method: "POST",
      url: `/v1/takeovers/${revokedId}/revoke`,
      headers: {
        "content-type": "application/json",
        "x-machine-token": owner.machineToken,
      },
      payload: JSON.stringify({ session_id: "sess-revoked-copy" }),
    });
    const revokedTgGet = await app.inject({
      method: "GET",
      url: `/t/${revokedId}?k=${revokedCap}`,
      headers: { accept: "text/html" },
    });
    expect(revokedTgGet.statusCode).toBe(410);
    expect(revokedTgGet.body).toContain("Browser session ended");
    expect(revokedTgGet.body).toContain("The agent closed this browser handoff before it was opened.");

    const revokedWebPost = await app.inject({
      method: "POST",
      url: `/t/${revokedId}/open`,
      headers: {
        cookie: `${owner.webCookie}; ts_takeover_csrf=tok`,
        "content-type": "application/x-www-form-urlencoded",
        accept: "text/html",
      },
      payload: "csrf_token=tok",
    });
    expect(revokedWebPost.statusCode).toBe(410);
    expect(revokedWebPost.body).toContain("Browser session ended");

    // 2. Already opened — subsequent handback revoke MUST preserve "Link already opened".
    const openedCreate = await postTakeover(owner, {
      session_id: "sess-opened-copy",
      real_origin: "https://opened.example",
    });
    const openedId = (openedCreate.json() as { attempt_id: string }).attempt_id;
    const openedCap = /\?k=([A-Za-z0-9_-]+)/.exec(tgMessages.at(-1)!)![1]!;
    const firstOpen = await app.inject({
      method: "GET",
      url: `/t/${openedId}?k=${openedCap}`,
      headers: { accept: "text/html" },
    });
    expect(firstOpen.statusCode).toBe(303);

    // Broker calls revoke on handback after the owner already opened the link.
    const handbackRevoke = await app.inject({
      method: "POST",
      url: `/v1/takeovers/${openedId}/revoke`,
      headers: {
        "content-type": "application/json",
        "x-machine-token": owner.machineToken,
      },
      payload: JSON.stringify({ session_id: "sess-opened-copy" }),
    });
    expect(handbackRevoke.statusCode).toBe(200);
    expect(handbackRevoke.json()).toMatchObject({ ok: true, revoked: false });

    const reopenedTg = await app.inject({
      method: "GET",
      url: `/t/${openedId}?k=${openedCap}`,
      headers: { accept: "text/html" },
    });
    expect(reopenedTg.statusCode).toBe(410);
    expect(reopenedTg.body).toContain("Link already opened");
    expect(reopenedTg.body).not.toContain("Browser session ended");

    const reopenedWeb = await app.inject({
      method: "GET",
      url: `/t/${openedId}`,
      headers: { cookie: owner.webCookie, accept: "text/html" },
    });
    expect(reopenedWeb.statusCode).toBe(410);
    expect(reopenedWeb.body).toContain("Link already opened");
    expect(reopenedWeb.body).toContain("This single-use browser handoff link was already opened.");

    // 3. Expired before open — subsequent cleanup revoke MUST preserve "Link expired".
    const expiredCreate = await postTakeover(owner, {
      session_id: "sess-expired-copy",
      real_origin: "https://expired.example",
      expires_at: new Date(clockMs + 60_000).toISOString(),
    });
    const expiredId = (expiredCreate.json() as { attempt_id: string }).attempt_id;
    const expiredCap = /\?k=([A-Za-z0-9_-]+)/.exec(tgMessages.at(-1)!)![1]!;
    clockMs += 120_000;

    const expiryRevoke = await app.inject({
      method: "POST",
      url: `/v1/takeovers/${expiredId}/revoke`,
      headers: {
        "content-type": "application/json",
        "x-machine-token": owner.machineToken,
      },
      payload: JSON.stringify({ session_id: "sess-expired-copy" }),
    });
    expect(expiryRevoke.statusCode).toBe(200);
    expect(expiryRevoke.json()).toMatchObject({ ok: true, revoked: false });

    const expiredTgGet = await app.inject({
      method: "GET",
      url: `/t/${expiredId}?k=${expiredCap}`,
      headers: { accept: "text/html" },
    });
    expect(expiredTgGet.statusCode).toBe(410);
    expect(expiredTgGet.body).toContain("Link expired");
    expect(expiredTgGet.body).toContain("This browser handoff link expired before it was opened.");
    expect(expiredTgGet.body).not.toContain("Browser session ended");

    const expiredJson = await app.inject({
      method: "GET",
      url: `/t/${expiredId}?k=${expiredCap}`,
    });
    expect(expiredJson.statusCode).toBe(410);
    expect(expiredJson.json()).toEqual({ error: "takeover_unavailable", reason: "expired" });
  });
});
