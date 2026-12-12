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
      headers: { cookie },
    });
    expect(finish.statusCode).toBe(200);
    const { handoff_url } = finish.json() as { ok: boolean; handoff_url: string };
    const handoffToken = new URL(handoff_url).searchParams.get("handoff")!;
    expect(handoffToken.length).toBeGreaterThan(16);

    // Claim preserves default-on registry preference.
    const statusRes = await app.inject({
      method: "GET",
      url: `/v1/mcp/install/${setup_code}/status`,
    });
    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.json()).toMatchObject({
      status: "claimed",
      install_preferences: { registry_enabled: true, consent_operator_inbox_otp: true },
    });
    expect(statusRes.json()).not.toHaveProperty("handoff_url");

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
      payload: { tos_version: "2026-12", consent_captcha_solver: true },
    });
    const finish = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${setup_code}/finish`,
      headers: { cookie },
    });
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
      payload: { tos_version: "2026-12", consent_captcha_solver: true },
    });
    const finish = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${setup_code}/finish`,
      headers: { cookie },
    });
    const handoffToken = new URL((finish.json() as { handoff_url: string }).handoff_url).searchParams.get("handoff")!;

    nowMs += 5 * 60 * 1000 + 1;
    const exchange = await app.inject({
      method: "POST",
      url: "/v1/mcp/install/handoff/exchange",
      payload: { token: handoffToken },
    });
    expect(exchange.statusCode).toBe(410);
  });

  it("rejects finish and handoff after the install window expires and enforces terms consent on legacy claims", async () => {
    const freshAccount = await deps.accountStore.createAccount("unaccepted@example.test", "Unaccepted");
    const freshCookie = await webCookieFor(freshAccount.id);

    const init1 = await app.inject({ method: "POST", url: "/v1/mcp/install/initiate", payload: {} });
    const code1 = (init1.json() as { setup_code: string }).setup_code;

    // Legacy claim {} with no prior acceptance is refused and never fabricates consent.
    const rejectedLegacy = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${code1}/claim`,
      headers: { cookie: freshCookie },
      payload: {},
    });
    expect(rejectedLegacy.statusCode).toBe(400);
    expect(rejectedLegacy.json()).toMatchObject({ error: "terms_acceptance_required" });
    const untouched = await deps.accountStore.findAccountById(freshAccount.id);
    expect(untouched?.tos_accepted_at).toBeNull();
    expect(untouched?.consent_captcha_solver).toBeNull();

    // Explicitly accept current terms with inbox OTP disabled; verify persisted BEFORE claim.
    const order: string[] = [];
    const origRecordConsent = deps.accountStore.recordOnboardingConsent!.bind(deps.accountStore);
    const origClaim = deps.pairingTokenStore.claim.bind(deps.pairingTokenStore);
    deps.accountStore.recordOnboardingConsent = async (...args) => {
      order.push("consent");
      return await origRecordConsent(...args);
    };
    deps.pairingTokenStore.claim = async (...args) => {
      order.push("claim");
      return await origClaim(...args);
    };

    const accepted = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${code1}/claim`,
      headers: { cookie: freshCookie },
      payload: {
        tos_version: "2026-12",
        consent_operator_inbox_otp: false,
        consent_captcha_solver: true,
      },
    });
    expect(accepted.statusCode).toBe(200);
    expect(order).toEqual(["consent", "claim"]);

    // Subsequent legacy claim preserves previously recorded choices (does not flip inbox OTP back to true).
    const acceptedAt = (await deps.accountStore.findAccountById(freshAccount.id))!.tos_accepted_at!;
    nowMs += 60_000;
    const init2 = await app.inject({ method: "POST", url: "/v1/mcp/install/initiate", payload: {} });
    const code2 = (init2.json() as { setup_code: string }).setup_code;
    const legacyAfterAccept = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${code2}/claim`,
      headers: { cookie: freshCookie },
      payload: {},
    });
    expect(legacyAfterAccept.statusCode).toBe(200);
    const preserved = await deps.accountStore.findAccountById(freshAccount.id);
    expect(preserved?.tos_accepted_at?.getTime()).toBe(acceptedAt.getTime());
    expect(preserved?.consent_inbox_otp).toBe(false);

    // Advance past the 10-minute install window: Finish & /handoff must refuse 410 and mint nothing.
    const statusBeforeExpiry = await app.inject({
      method: "GET",
      url: `/v1/mcp/install/${code2}/status`,
    });
    const agentTok = (statusBeforeExpiry.json() as { agent_session_token: string }).agent_session_token;
    nowMs += 11 * 60 * 1000;
    const expiredFinish = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${code2}/finish`,
      headers: { cookie: freshCookie },
    });
    expect(expiredFinish.statusCode).toBe(410);
    const expiredHandoff = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${code2}/handoff`,
      headers: { authorization: `Bearer ${agentTok}` },
    });
    expect(expiredHandoff.statusCode).toBe(410);
  });

  it("forces biometric approval when a Vouchflow device enrolls before an auto-commit finishes", async () => {
    const account = await deps.accountStore.createAccount("race@example.test", "Race User");
    const agentToken = await agentTokenFor(account.id);

    const storeRes = await app.inject({
      method: "POST",
      url: "/v1/vault/credentials",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: { service: "Stripe", label: "default", value: "sk_test_123" },
    });
    const { reference } = storeRes.json() as { reference: string };

    // Intercept approval creation to simulate a Vouchflow device enrolling
    // after the initial 0-device check and right before commit executes.
    const origCreate = deps.credentialMutationApprovalStore.create.bind(
      deps.credentialMutationApprovalStore,
    );
    deps.credentialMutationApprovalStore.create = async (...args) => {
      const id = await origCreate(...args);
      await deps.vouchflowDeviceStore.register(account.id, "dev_raced_token", new Date(nowMs));
      return id;
    };

    const deleteRes = await app.inject({
      method: "POST",
      url: "/v1/vault/mutation-approvals",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: { operation: "delete", reference },
    });
    expect(deleteRes.statusCode).toBe(201);
    const body = deleteRes.json() as { status: string; auto_approved?: boolean };
    expect(body.status).toBe("pending");
    expect(body.auto_approved).toBeUndefined();
    // Credential must remain intact (not deleted).
    const stillThere = await deps.credentialStore.findByReferenceIncludingDeleted(reference);
    expect(stillThere).not.toBeNull();
    expect(stillThere?.deleted_at).toBeNull();
  });

  it("delivers both number-match and tap-to-confirm Google challenges through the shared router with Telegram failure falling back to email", async () => {
    const telegramFetch = vi.fn(async () => new Response("{}", { status: 503 }));
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "test-bot-token");
    vi.stubGlobal("fetch", telegramFetch);
    const account = await deps.accountStore.createAccount("challenge@example.test", "Challenge User");
    await deps.accountStore.setTelegramChatId(account.id, "tg-chat-99");
    const agentToken = await agentTokenFor(account.id);

    try {
      // 1. Number-match challenge
      const numRes = await app.inject({
        method: "POST",
        url: "/v1/notify/heightened-auth",
        headers: { authorization: `Bearer ${agentToken}` },
        payload: {
          service: "Vercel",
          digit: "42",
          prompt_kind: "number_match",
          attempt_id: "att-num-1",
          challenge_revision: "rev-1",
          observed_at: new Date(nowMs).toISOString(),
          window_seconds: 120,
        },
      });
      expect(numRes.statusCode).toBe(200);
      expect(numRes.json()).toMatchObject({
        sent: true,
        deduped: false,
        delivery: { channel: "email", status: "sent" },
      });
      expect(telegramFetch).toHaveBeenCalledTimes(1);
      expect(sentEmails.at(-1)?.subject).toContain("tap 42");

      // Duplicate of same number-match is deduped.
      const dupRes = await app.inject({
        method: "POST",
        url: "/v1/notify/heightened-auth",
        headers: { authorization: `Bearer ${agentToken}` },
        payload: {
          service: "Vercel",
          digit: "42",
          prompt_kind: "number_match",
          attempt_id: "att-num-1",
          challenge_revision: "rev-1",
          observed_at: new Date(nowMs).toISOString(),
          window_seconds: 120,
        },
      });
      expect(dupRes.statusCode).toBe(200);
      expect(dupRes.json()).toMatchObject({ sent: false, deduped: true });
      expect(telegramFetch).toHaveBeenCalledTimes(1);

      // 2. Tap-to-confirm challenge ("verify it's you")
      const tapRes = await app.inject({
        method: "POST",
        url: "/v1/notify/heightened-auth",
        headers: { authorization: `Bearer ${agentToken}` },
        payload: {
          service: "Vercel",
          digit: null,
          prompt_kind: "tap_confirm",
          attempt_id: "att-tap-1",
          challenge_revision: "rev-2",
          observed_at: new Date(nowMs).toISOString(),
          window_seconds: 120,
        },
      });
      expect(tapRes.statusCode).toBe(200);
      expect(tapRes.json()).toMatchObject({
        sent: true,
        deduped: false,
        delivery: { channel: "email", status: "sent" },
      });
      expect(telegramFetch).toHaveBeenCalledTimes(2);
      expect(sentEmails.at(-1)?.subject).toContain("confirm it's you");
    } finally {
      vi.unstubAllGlobals();
    }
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
