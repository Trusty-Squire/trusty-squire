import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { issueAgentSession } from "../auth/agent.js";
import { issueSession, SESSION_COOKIE_NAME, signSessionJwt } from "../auth/session.js";
import { buildInMemoryDeps, type ApiDeps } from "../services/deps.js";
import type { EmailForwarder } from "../services/email-forwarder.js";
import { buildServer } from "../server.js";

const SESSION_SECRET = "onboarding-channels-test-secret";

interface SentEmail {
  to: string;
  subject: string;
  text?: string;
}

describe("web-first onboarding, handoff security, default-allow mutations, and email fallback", () => {
  let app: FastifyInstance;
  let deps: ApiDeps;
  let nowMs: number;
  let sentEmails: SentEmail[];

  beforeEach(async () => {
    nowMs = Date.parse("2026-12-12T02:00:00.000Z");
    sentEmails = [];
    const emailForwarder = {
      sendDirect: vi.fn(async (params: SentEmail) => {
        sentEmails.push(params);
        return { success: true };
      }),
    } as unknown as EmailForwarder;

    deps = buildInMemoryDeps({
      sessionSecret: SESSION_SECRET,
      now: () => new Date(nowMs),
      emailForwarder,
    });
    app = await buildServer({ deps, vouchVerifier: async () => ({}) });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await app.close();
  });

  async function webCookieFor(accountId: string): Promise<string> {
    const ws = issueSession({
      account_id: accountId,
      ip: null,
      user_agent: null,
      now: new Date(nowMs),
    });
    await deps.sessionStore.insert(ws.record);
    return `${SESSION_COOKIE_NAME}=${signSessionJwt(ws.jwt, SESSION_SECRET)}`;
  }

  async function agentTokenFor(accountId: string): Promise<string> {
    const as = issueAgentSession({
      account_id: accountId,
      agent_identity: "claude-code",
      agent_version: "1.0",
      now: new Date(nowMs),
    });
    await deps.agentSessionStore.insert(as.record);
    return as.raw_token;
  }

  it("persists ToS and onboarding permissions on claim and exchanges single-use handoff for 0-device accounts", async () => {
    const account = await deps.accountStore.createAccount("fresh@example.test", "Fresh User");
    const cookie = await webCookieFor(account.id);

    const init = await app.inject({
      method: "POST",
      url: "/v1/mcp/install/initiate",
      payload: {},
    });
    const { setup_code } = init.json() as { setup_code: string };

    const claim = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${setup_code}/claim`,
      headers: { cookie },
      payload: {
        tos_version: "2026-12",
        consent_operator_inbox_otp: true,
        consent_captcha_solver: true,
      },
    });
    expect(claim.statusCode).toBe(200);

    const saved = await deps.accountStore.findAccountById(account.id);
    expect(saved?.tos_version).toBe("2026-12");
    expect(saved?.tos_accepted_at?.toISOString()).toBe(new Date(nowMs).toISOString());
    expect(saved?.consent_inbox_otp).toBe(true);
    expect(saved?.consent_captcha_solver).toBe(true);

    const finish = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${setup_code}/finish`,
    });
    expect(finish.statusCode).toBe(200);
    const { handoff_url } = finish.json() as { ok: boolean; handoff_url: string };
    const handoffToken = new URL(handoff_url).searchParams.get("handoff")!;
    expect(handoffToken.length).toBeGreaterThan(16);

    // First exchange on the user's real browser sets the session cookie.
    const exchange = await app.inject({
      method: "POST",
      url: "/v1/mcp/install/handoff/exchange",
      payload: { token: handoffToken },
    });
    expect(exchange.statusCode).toBe(200);
    expect(exchange.json()).toEqual({
      ok: true,
      requires_login: false,
      account_id: account.id,
      email: "fresh@example.test",
      telegram_connected: false,
      vouchflow_enrolled: false,
    });
    expect(exchange.headers["set-cookie"]).toBeDefined();

    // Replay is rejected (strictly single-use).
    const replay = await app.inject({
      method: "POST",
      url: "/v1/mcp/install/handoff/exchange",
      payload: { token: handoffToken },
    });
    expect(replay.statusCode).toBe(410);
  });

  it("refuses auto-session handoff when the account already has an enrolled Vouchflow device", async () => {
    const account = await deps.accountStore.createAccount("paired@example.test", "Paired User");
    await deps.vouchflowDeviceStore.register(account.id, "dev_existing_token", new Date(nowMs));
    const cookie = await webCookieFor(account.id);

    const init = await app.inject({ method: "POST", url: "/v1/mcp/install/initiate", payload: {} });
    const { setup_code } = init.json() as { setup_code: string };
    await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${setup_code}/claim`,
      headers: { cookie },
      payload: {},
    });
    const finish = await app.inject({ method: "POST", url: `/v1/mcp/install/${setup_code}/finish` });
    const handoffToken = new URL((finish.json() as { handoff_url: string }).handoff_url).searchParams.get("handoff")!;

    const exchange = await app.inject({
      method: "POST",
      url: "/v1/mcp/install/handoff/exchange",
      payload: { token: handoffToken },
    });
    expect(exchange.statusCode).toBe(200);
    expect(exchange.json()).toEqual({
      ok: false,
      requires_login: true,
      email: "paired@example.test",
    });
    expect(exchange.headers["set-cookie"]).toBeUndefined();
  });

  it("rejects expired handoff tokens after 5 minutes", async () => {
    const account = await deps.accountStore.createAccount("slow@example.test", "Slow User");
    const cookie = await webCookieFor(account.id);

    const init = await app.inject({ method: "POST", url: "/v1/mcp/install/initiate", payload: {} });
    const { setup_code } = init.json() as { setup_code: string };
    await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${setup_code}/claim`,
      headers: { cookie },
      payload: {},
    });
    const finish = await app.inject({ method: "POST", url: `/v1/mcp/install/${setup_code}/finish` });
    const handoffToken = new URL((finish.json() as { handoff_url: string }).handoff_url).searchParams.get("handoff")!;

    nowMs += 5 * 60 * 1000 + 1;
    const exchange = await app.inject({
      method: "POST",
      url: "/v1/mcp/install/handoff/exchange",
      payload: { token: handoffToken },
    });
    expect(exchange.statusCode).toBe(410);
  });

  it("auto-commits credential mutations with an email alert when zero Vouchflow devices are enrolled, while keeping payments and secret fetches gated", async () => {
    const account = await deps.accountStore.createAccount("dev@example.test", "Dev User");
    const agentToken = await agentTokenFor(account.id);

    // Store a credential — also verifies vault lifecycle email fallback.
    const storeRes = await app.inject({
      method: "POST",
      url: "/v1/vault/credentials",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: { service: "Resend", label: "default", value: "re_secret_123" },
    });
    expect(storeRes.statusCode).toBe(201);
    const { reference } = storeRes.json() as { reference: string };

    // Wait a tick for fire-and-forget vault notification email fallback.
    await new Promise((r) => setTimeout(r, 15));
    expect(sentEmails.some((e) => e.to === "dev@example.test" && e.subject.includes("Resend"))).toBe(true);

    sentEmails.length = 0;

    // With 0 enrolled devices, credential metadata edit auto-commits immediately.
    const editRes = await app.inject({
      method: "POST",
      url: "/v1/vault/mutation-approvals",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        operation: "edit",
        reference,
        changes: {
          allowed_hosts: { mode: "add", hosts: ["api.resend.com"] },
        },
      },
    });
    expect(editRes.statusCode).toBe(201);
    expect(editRes.json()).toMatchObject({
      status: "approved",
      auto_approved: true,
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(
      sentEmails.some(
        (e) =>
          e.to === "dev@example.test" &&
          e.subject.includes("no approval device paired"),
      ),
    ).toBe(true);

    // Raw secret fetch MUST stay pending (Vouchflow-gated) even with 0 devices,
    // and falls back to email for notification delivery.
    sentEmails.length = 0;
    const fetchRes = await app.inject({
      method: "POST",
      url: "/v1/vault/fetch-approvals",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: { reference, reason: "debug local script" },
    });
    expect(fetchRes.statusCode).toBe(201);
    expect(fetchRes.json()).toMatchObject({ status: "pending" });
    await new Promise((r) => setTimeout(r, 15));
    expect(
      sentEmails.some(
        (e) => e.to === "dev@example.test" && e.subject.includes("Approve secret reveal"),
      ),
    ).toBe(true);

    // Payment approvals MUST stay pending (Vouchflow-gated) even with 0 devices,
    // and fall back to email when Telegram is not linked.
    sentEmails.length = 0;
    const payRes = await app.inject({
      method: "POST",
      url: "/v1/pay/approvals",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        merchant: "Railway",
        checkout_origin: "https://railway.app",
        amount_cents: 2000,
        currency: "usd",
        item: "Pro plan",
        reason: "Deploy staging app",
        operator_pubkey: "c3ludGhldGljLW9wZXJhdG9yLWtleQ",
      },
    });
    expect(payRes.statusCode).toBe(201);
    expect(
      sentEmails.some(
        (e) => e.to === "dev@example.test" && e.subject.includes("Approve payment"),
      ),
    ).toBe(true);
  });
});
