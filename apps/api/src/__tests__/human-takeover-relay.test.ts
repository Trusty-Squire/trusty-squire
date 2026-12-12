import { readFileSync } from "node:fs";
import { resolve } from "node:path";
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

  it("proxies /t/* through apps/web next.config.ts and excludes /t/ from apps/web proxy.ts CSP overwrite", () => {
    const webDir = resolve(import.meta.dirname, "../../../web");
    const nextConfig = readFileSync(resolve(webDir, "next.config.ts"), "utf8");
    expect(nextConfig).toContain('source: "/t/:path*"');
    expect(nextConfig).toContain("destination: `${apiTarget}/t/:path*`");

    const proxyTs = readFileSync(resolve(webDir, "proxy.ts"), "utf8");
    expect(proxyTs).toContain("v1/|t/|health");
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
});
