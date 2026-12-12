import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { issueAgentSession } from "../auth/agent.js";
import { issueSession, signSessionJwt } from "../auth/session.js";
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
    app = await buildServer({ deps, emailForwarder: forwarder });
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

    const web = issueSession({
      account_id: account.id,
      now: new Date(clockMs),
      ip: "127.0.0.1",
      user_agent: "vitest",
    });
    await deps.sessionStore.insert(web.record);
    const signedJwt = signSessionJwt(web.jwt, deps.sessionSecret);

    return { account, agentToken: agent.raw_token, webCookie: `ts_session=${signedJwt}` };
  }

  async function postTakeover(agentToken: string, overrides: Record<string, unknown> = {}) {
    return await app.inject({
      method: "POST",
      url: "/v1/notify/heightened-auth",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${agentToken}`,
      },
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

  it("sends ONLY the Trusty Squire relay URL (never upstream_ticket_url), requires owner web auth + CSRF POST, and is single-use", async () => {
    const owner = await createAccountWithTokens("owner@example.com");
    const stranger = await createAccountWithTokens("stranger@example.com");

    const createRes = await postTakeover(owner.agentToken);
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

    // Unauthenticated GET / HEAD (e.g. Proofpoint / Safe Links / Telegram preview) is rejected
    // and does NOT consume or leak the attempt.
    const unauthApi = await app.inject({ method: "GET", url: `/t/${created.attempt_id}` });
    expect(unauthApi.statusCode).toBe(401);
    const unauthBrowser = await app.inject({
      method: "GET",
      url: `/t/${created.attempt_id}`,
      headers: { accept: "text/html" },
    });
    expect(unauthBrowser.statusCode).toBe(302);
    expect(unauthBrowser.headers.location).toContain(`/login?next=%2Ft%2F${created.attempt_id}`);

    // Another authenticated account is refused 403.
    const wrongOwner = await app.inject({
      method: "GET",
      url: `/t/${created.attempt_id}`,
      headers: { cookie: stranger.webCookie, accept: "text/html" },
    });
    expect(wrongOwner.statusCode).toBe(403);

    // Real owner gets the confirmation HTML + CSRF cookie; upstream URL still not in HTML.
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

    // Valid CSRF POST redeems once and 303-redirects to upstream_ticket_url.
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

  it("coalesces per (account, profile, registrable_origin), updates upstream on tunnel restart, and enforces burst cap", async () => {
    const owner = await createAccountWithTokens("owner@example.com");

    const first = await postTakeover(owner.agentToken, {
      session_id: "sess-a",
      registrable_origin: "google.com",
      real_origin: "https://accounts.google.com",
      upstream_ticket_url: "https://old-tunnel.trycloudflare.com/s/11111111111111111111/",
    });
    expect(first.statusCode).toBe(200);
    const firstBody = first.json() as { attempt_id: string; relay_url: string; deduped: boolean };
    expect(firstBody.deduped).toBe(false);
    expect(forwarder.calls).toHaveLength(1);

    // Second concurrent session on the same (profile, registrable_origin) coalesces AND updates upstream URL!
    const second = await postTakeover(owner.agentToken, {
      session_id: "sess-b",
      registrable_origin: "google.com",
      real_origin: "https://accounts.google.com",
      upstream_ticket_url: "https://new-tunnel.trycloudflare.com/s/22222222222222222222/",
    });
    expect(second.statusCode).toBe(200);
    const secondBody = second.json() as { attempt_id: string; relay_url: string; deduped: boolean };
    expect(secondBody.deduped).toBe(true);
    expect(secondBody.attempt_id).toBe(firstBody.attempt_id);
    expect(secondBody.relay_url).toBe(firstBody.relay_url);
    expect(forwarder.calls).toHaveLength(1);

    // Explicit PATCH /v1/takeovers/:id/upstream also rotates upstream URL cleanly.
    const patchRes = await app.inject({
      method: "PATCH",
      url: `/v1/takeovers/${firstBody.attempt_id}/upstream`,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${owner.agentToken}`,
      },
      payload: JSON.stringify({
        upstream_ticket_url: "https://third-tunnel.trycloudflare.com/s/33333333333333333333/",
      }),
    });
    expect(patchRes.statusCode).toBe(200);

    // Redeeming the original relay link lands on the latest rotated upstream URL.
    const getRes = await app.inject({
      method: "GET",
      url: `/t/${firstBody.attempt_id}`,
      headers: { cookie: owner.webCookie, accept: "text/html" },
    });
    const csrfToken = /name="csrf_token"\s+value="([^"]+)"/.exec(getRes.body)![1]!;
    const setCookies = getRes.headers["set-cookie"];
    const csrfCookieHeader = (Array.isArray(setCookies) ? setCookies : [setCookies ?? ""])
      .find((c) => c.startsWith("ts_takeover_csrf="))!
      .split(";")[0]!;
    const openRes = await app.inject({
      method: "POST",
      url: `/t/${firstBody.attempt_id}/open`,
      headers: {
        cookie: `${owner.webCookie}; ${csrfCookieHeader}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      payload: `csrf_token=${encodeURIComponent(csrfToken)}`,
    });
    expect(openRes.statusCode).toBe(303);
    expect(openRes.headers.location).toBe(
      "https://third-tunnel.trycloudflare.com/s/33333333333333333333/",
    );

    // Burst cap: 10 distinct attempts in 15 min succeed, 11th returns 429.
    for (let i = 1; i < 10; i++) {
      const r = await postTakeover(owner.agentToken, {
        registrable_origin: `site-${i}.example`,
        real_origin: `https://site-${i}.example`,
        notify_channel: "none",
      });
      expect(r.statusCode).toBe(200);
    }
    const eleventh = await postTakeover(owner.agentToken, {
      registrable_origin: "site-10.example",
      real_origin: "https://site-10.example",
      notify_channel: "none",
    });
    expect(eleventh.statusCode).toBe(429);
    expect(eleventh.json()).toEqual({ error: "takeover_rate_limited" });
  });

  it("revokes attempt via POST /v1/takeovers/:id/revoke and rejects invalid upstream URLs", async () => {
    const owner = await createAccountWithTokens("owner@example.com");

    const badUrl = await postTakeover(owner.agentToken, {
      upstream_ticket_url: "https://evil.example/login?phish=1",
    });
    expect(badUrl.statusCode).toBe(400);

    const created = (
      await postTakeover(owner.agentToken, { notify_channel: "none" })
    ).json() as { attempt_id: string };

    const revokeRes = await app.inject({
      method: "POST",
      url: `/v1/takeovers/${created.attempt_id}/revoke`,
      headers: { authorization: `Bearer ${owner.agentToken}` },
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
});
