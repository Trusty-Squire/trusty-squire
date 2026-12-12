import { issueAgentSession, hashToken } from "../auth/agent.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../server.js";
import { buildInMemoryDeps } from "../services/deps.js";
import { EmailForwarder } from "../services/email-forwarder.js";
import { _notifyInFlightJoinsForTests, _resetNotifyDedupeForTests } from "../routes/notify.js";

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

class FailingEmailForwarder extends EmailForwarder {
  public override async sendDirect() {
    return { success: false as const, error: "smtp_error" };
  }
}

class DeferredEmailForwarder extends StubEmailForwarder {
  release: (() => void) | null = null;
  public override async sendDirect(params: SendDirectCall) {
    this.calls.push(params);
    await new Promise<void>((resolve) => {
      this.release = resolve;
    });
    return { success: true };
  }
}

describe("POST /v1/notify/heightened-auth", () => {
  let app: FastifyInstance;
  let forwarder: StubEmailForwarder;
  let deps: ReturnType<typeof buildInMemoryDeps>;

  beforeEach(async () => {
    _resetNotifyDedupeForTests();
    forwarder = new StubEmailForwarder([]);
    deps = buildInMemoryDeps({
      sessionSecret: "test-secret-not-used",
    });
    app = await buildServer({ deps, emailForwarder: forwarder });
  });

  afterEach(async () => {
    await app.close();
    vi.unstubAllGlobals();
    delete process.env.TELEGRAM_BOT_TOKEN;
  });

  async function issueToken(): Promise<string> {
    const res = await app.inject({ method: "POST", url: "/v1/install" });
    return (res.json() as { machine_token: string }).machine_token;
  }

  async function issueAccountTokens(email: string): Promise<{
    agentToken: string;
    machineToken: string;
    accountId: string;
  }> {
    const account = await deps.accountStore.createAccount(email, "test user");
    const issued = issueAgentSession({
      account_id: account.id,
      agent_identity: "operator",
      agent_version: "test",
      now: new Date(),
    });
    await deps.agentSessionStore.insert(issued.record);
    const machine = await deps.machineTokenStore.issue(new Date());
    await deps.machineTokenStore.markPaired(machine.token, account.id);
    return {
      agentToken: issued.raw_token,
      machineToken: machine.token,
      accountId: account.id,
    };
  }

  async function issueAccountToken(email: string): Promise<string> {
    return (await issueAccountTokens(email)).agentToken;
  }

  async function post(
    token: string | null,
    body: unknown,
    extraHeaders: Record<string, string> = {},
  ) {
    const payload =
      body !== null && typeof body === "object" && !Array.isArray(body)
        ? {
            attempt_id: "attempt-1",
            challenge_revision: "revision-1",
            observed_at: "2026-09-10T12:00:00.000Z",
            window_seconds: 120,
            ...body,
          }
        : body;
    return app.inject({
      method: "POST",
      url: "/v1/notify/heightened-auth",
      headers: {
        "content-type": "application/json",
        ...(token !== null ? { authorization: `Bearer ${token}` } : {}),
        ...extraHeaders,
      },
      payload: JSON.stringify(payload),
    });
  }

  it("rejects requests without a machine token", async () => {
    const res = await post(null, { service: "IPInfo", digit: "8" });
    expect(res.statusCode).toBe(401);
    expect(forwarder.calls).toHaveLength(0);
  });

  it("rejects unknown machine tokens", async () => {
    const res = await post("tsm_nonexistent", { service: "IPInfo", digit: "8" });
    expect(res.statusCode).toBe(401);
  });

  it("rejects legacy machine tokens without dispatching notifications", async () => {
    const token = await issueToken();
    const res = await post(token, { service: "IPInfo", digit: "8" });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ error: "agent_session_required" });
    expect(forwarder.calls).toHaveLength(0);
  });

  it("rejects revoked agent sessions and ignores caller account overrides", async () => {
    const token = await issueAccountToken("owner@example.com");
    const record = await deps.agentSessionStore.findActiveByHash(hashToken(token), new Date());
    const sent = await post(token, { service: "Example", digit: "8", account_id: "foreign" });
    expect(sent.statusCode).toBe(200);
    expect(forwarder.calls[0]?.to).toBe("owner@example.com");
    await deps.agentSessionStore.revoke(record!.id, "test");
    expect((await post(token, { service: "Example", digit: "8" })).statusCode).toBe(401);
    expect(forwarder.calls).toHaveLength(1);
  });

  it("sends to the account's email on a valid digit", async () => {
    const token = await issueAccountToken("user@example.com");
    const res = await post(token, { service: "IPInfo", digit: "8" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ sent: true });
    expect(forwarder.calls).toHaveLength(1);
    const call = forwarder.calls[0]!;
    expect(call.to).toBe("user@example.com");
    expect(call.subject).toContain("8");
    expect(call.subject).toContain("IPInfo");
    expect(call.text ?? "").toContain("Tap: 8");
    expect(call.text ?? "").toContain("Attempt: attempt-1 / revision-1");
  });

  it("uses a different subject when digit is null (unreadable)", async () => {
    const token = await issueAccountToken("user@example.com");
    const res = await post(token, { service: "IPInfo", digit: null });
    expect(res.statusCode).toBe(200);
    expect(forwarder.calls).toHaveLength(1);
    const call = forwarder.calls[0]!;
    expect(call.subject).toContain("unreadable");
    expect(call.subject).toContain("IPInfo");
  });

  it("dedupes the same attempt and challenge revision within the 5-min window", async () => {
    const token = await issueAccountToken("user@example.com");
    const first = await post(token, { service: "IPInfo", digit: "8" });
    const second = await post(token, { service: "IPInfo", digit: "8" });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ sent: true });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({ sent: false, deduped: true });
    expect(forwarder.calls).toHaveLength(1);
  });

  it("notifies again for a new revision or attempt even when the number is unchanged", async () => {
    const token = await issueAccountToken("user@example.com");
    await post(token, { service: "IPInfo", digit: "8" });
    await post(token, { service: "IPInfo", digit: "8", challenge_revision: "revision-2" });
    await post(token, { service: "IPInfo", digit: "8", attempt_id: "attempt-2" });
    expect(forwarder.calls).toHaveLength(3);
  });

  it("shares one in-flight delivery across concurrent retries", async () => {
    const deferred = new DeferredEmailForwarder([]);
    await app.close();
    app = await buildServer({ deps, emailForwarder: deferred });
    const token = await issueAccountToken("user@example.com");
    const first = post(token, { service: "IPInfo", digit: "8" });
    await vi.waitFor(() => expect(deferred.calls).toHaveLength(1));
    const second = post(token, { service: "IPInfo", digit: "8" });
    await vi.waitFor(() => expect(_notifyInFlightJoinsForTests()).toBe(1));
    expect(deferred.calls).toHaveLength(1);
    deferred.release?.();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult.json()).toMatchObject({ sent: true, deduped: false });
    expect(secondResult.json()).toMatchObject({ sent: true, deduped: true });
  });

  it("prefers the paired Telegram channel and does not also email", async () => {
    process.env.TELEGRAM_BOT_TOKEN = "test-token";
    const telegramFetch = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", telegramFetch);
    const token = await issueAccountToken("user@example.com");
    const tokenRow = await deps.agentSessionStore.findActiveByHash(hashToken(token), new Date());
    await deps.accountStore.setTelegramChatId(tokenRow!.account_id, "chat-42");

    const res = await post(token, { service: "IPInfo", digit: "8" });

    expect(res.json()).toMatchObject({
      sent: true,
      delivery: { channel: "telegram", status: "sent" },
    });
    expect(telegramFetch).toHaveBeenCalledOnce();
    expect(forwarder.calls).toHaveLength(0);
  });

  it("falls back to email when paired Telegram delivery fails", async () => {
    process.env.TELEGRAM_BOT_TOKEN = "test-token";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 503 })),
    );
    const token = await issueAccountToken("user@example.com");
    const tokenRow = await deps.agentSessionStore.findActiveByHash(hashToken(token), new Date());
    await deps.accountStore.setTelegramChatId(tokenRow!.account_id, "chat-42");

    const res = await post(token, { service: "IPInfo", digit: "8" });

    expect(res.json()).toMatchObject({
      sent: true,
      delivery: { channel: "email", status: "sent" },
    });
    expect(forwarder.calls).toHaveLength(1);
  });

  it("delivers a captcha hand-off via the authenticated relay (never raw viewer ticket) over Telegram, else email, and rejects agent-only callers", async () => {
    const shareUrl = "https://share.trustysquire.ai/s/captcha_token_12345678/";
    const { agentToken, machineToken, accountId } = await issueAccountTokens("user@example.com");

    // Agent-only request carrying a share_url is rejected 403.
    const agentOnly = await post(agentToken, {
      service: "beatapi.io",
      digit: null,
      prompt_kind: "captcha",
      share_url: shareUrl,
    });
    expect(agentOnly.statusCode).toBe(403);
    expect(agentOnly.json()).toEqual({ error: "broker_auth_required" });

    const emailed = await post(
      agentToken,
      {
        service: "beatapi.io",
        digit: null,
        prompt_kind: "captcha",
        share_url: shareUrl,
      },
      { "x-machine-token": machineToken },
    );
    expect(emailed.statusCode).toBe(200);
    const emailedJson = emailed.json() as { relay_url: string; takeover_attempt_id: string };
    expect(emailedJson.relay_url).toMatch(/\/t\/[A-Za-z0-9_-]{12,}$/);
    expect(forwarder.calls[0]?.subject).toBe(
      "Trusty Squire: complete a human check for beatapi.io",
    );
    expect(forwarder.calls[0]?.text ?? "").toContain(emailedJson.relay_url);
    expect(forwarder.calls[0]?.text ?? "").not.toContain(shareUrl);

    process.env.TELEGRAM_BOT_TOKEN = "test-token";
    const telegramFetch = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", telegramFetch);
    await deps.accountStore.setTelegramChatId(accountId, "chat-42");
    const sent = await post(
      agentToken,
      {
        service: "beatapi.io",
        digit: null,
        prompt_kind: "captcha",
        share_url: shareUrl,
        challenge_revision: "revision-2",
      },
      { "x-machine-token": machineToken },
    );
    const sentJson = sent.json() as { sent: boolean; relay_url: string; delivery: { channel: string } };
    expect(sentJson).toMatchObject({ sent: true, delivery: { channel: "telegram" } });
    const [, init] = telegramFetch.mock.calls[0] as unknown as [string, RequestInit];
    const tgText = (JSON.parse(String(init.body)) as { text: string }).text;
    expect(tgText).toContain(sentJson.relay_url);
    expect(tgText).not.toContain(shareUrl);
    expect(forwarder.calls).toHaveLength(1);
  });

  it("follows a delivered linkless captcha alert once with the relayed link-bearing alert", async () => {
    const { agentToken, machineToken } = await issueAccountTokens("user@example.com");
    const base = { service: "beatapi.io", digit: null, prompt_kind: "captcha" };
    const link = {
      ...base,
      share_url: "https://share.trustysquire.ai/s/late_captcha_token_1234/",
    };
    expect((await post(agentToken, base)).json()).toMatchObject({ sent: true });
    expect((await post(agentToken, base)).json()).toMatchObject({ sent: false, deduped: true });
    const withLink = await post(agentToken, link, { "x-machine-token": machineToken });
    const withLinkJson = withLink.json() as { sent: boolean; relay_url: string };
    expect(withLinkJson).toMatchObject({ sent: true });
    expect((await post(agentToken, link, { "x-machine-token": machineToken })).json()).toMatchObject({
      sent: false,
      deduped: true,
    });
    expect((await post(agentToken, base)).json()).toMatchObject({ sent: false, deduped: true });
    expect(forwarder.calls).toHaveLength(2);
    expect(forwarder.calls[1]?.text ?? "").toContain(withLinkJson.relay_url);
    expect(forwarder.calls[1]?.text ?? "").not.toContain("late_captcha_token_1234");
  });

  it("delivers a replacement captcha share link via relay once and dedupes its repeats", async () => {
    const { agentToken, machineToken } = await issueAccountTokens("user@example.com");
    const base = { service: "beatapi.io", digit: null, prompt_kind: "captcha" };
    const first = {
      ...base,
      share_url: "https://share.trustysquire.ai/s/first_captcha_token_123/",
    };
    const replaced = {
      ...base,
      share_url: "https://share.trustysquire.ai/s/replaced_captcha_token1/",
    };
    const r1 = await post(agentToken, first, { "x-machine-token": machineToken });
    const r2 = await post(agentToken, replaced, { "x-machine-token": machineToken });
    expect(r1.json()).toMatchObject({ sent: true });
    expect(r2.json()).toMatchObject({ sent: true });
    expect(
      (await post(agentToken, replaced, { "x-machine-token": machineToken })).json(),
    ).toMatchObject({ sent: false, deduped: true });
    expect(
      (await post(agentToken, first, { "x-machine-token": machineToken })).json(),
    ).toMatchObject({ sent: false, deduped: true });
    expect((await post(agentToken, base)).json()).toMatchObject({ sent: false, deduped: true });
    expect(forwarder.calls).toHaveLength(2);
    expect(forwarder.calls[1]?.text ?? "").toContain((r2.json() as { relay_url: string }).relay_url);
    expect(forwarder.calls[1]?.text ?? "").not.toContain("replaced_captcha_token1");
  });

  it("rejects a non-http(s) share link", async () => {
    const { agentToken, machineToken } = await issueAccountTokens("user@example.com");
    const res = await post(
      agentToken,
      {
        service: "beatapi.io",
        prompt_kind: "captcha",
        share_url: "javascript:alert(1)",
      },
      { "x-machine-token": machineToken },
    );
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "invalid_share_url" });
    expect(forwarder.calls).toHaveLength(0);
  });

  it("rejects missing service", async () => {
    const token = await issueAccountToken("user@example.com");
    const res = await post(token, { digit: "8" });
    expect(res.statusCode).toBe(400);
    expect(forwarder.calls).toHaveLength(0);
  });

  it("rejects missing or unbounded challenge identity", async () => {
    const token = await issueAccountToken("user@example.com");
    const res = await post(token, {
      service: "IPInfo",
      digit: "8",
      attempt_id: "",
      challenge_revision: "x".repeat(161),
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "invalid_challenge_identity" });
    expect(forwarder.calls).toHaveLength(0);
  });

  it("returns 503 when SMTP send fails", async () => {
    const failing = new FailingEmailForwarder([]);
    await app.close();
    app = await buildServer({ deps, emailForwarder: failing });
    const token = await issueAccountToken("user@example.com");
    const res = await post(token, { service: "IPInfo", digit: "8" });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ sent: false });
  });

  it("treats non-numeric digit as unreadable rather than rejecting", async () => {
    const token = await issueAccountToken("user@example.com");
    const res = await post(token, { service: "IPInfo", digit: "abc" });
    expect(res.statusCode).toBe(200);
    expect(forwarder.calls[0]?.subject).toContain("unreadable");
  });
});
