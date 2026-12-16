import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { issueAgentSession } from "../auth/agent.js";
import { issueSession, SESSION_COOKIE_NAME, signSessionJwt } from "../auth/session.js";
import { buildInMemoryDeps, type ApiDeps } from "../services/deps.js";
import type { EmailForwarder } from "../services/email-forwarder.js";
import type { ApiPrismaClient } from "../services/api-prisma-client.js";
import { PrismaAccountStore } from "../services/prisma-account-store.js";
import { issuePairingToken } from "../auth/pairing-token.js";
import { PrismaPairingTokenStore } from "../auth/prisma-pairing-token.js";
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
      payload: {
        agent_identity: "grunt",
        app_name: "Grunt",
        app_domain: "grunt.dev",
      },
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

    // Fresh install omits registry_enabled: contribution stays OFF by default.
    const statusRes = await app.inject({
      method: "GET",
      url: `/v1/mcp/install/${setup_code}/status`,
    });
    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.json()).toMatchObject({
      status: "claimed",
      install_preferences: { registry_enabled: false, consent_operator_inbox_otp: true },
    });
    expect(statusRes.json()).not.toHaveProperty("handoff_url");
    expect((await deps.accountStore.findAccountById(account.id))?.consent_registry_enabled).toBeNull();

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
      agent_identity: "grunt",
      app_name: "Grunt",
      app_domain: "grunt.dev",
      app_icon: null,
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

  it("mints a web session and reports vouchflow_enrolled=true on ceremony-finish handoff even when a device is already enrolled", async () => {
    const account = await deps.accountStore.createAccount("paired@example.test", "Paired User");
    const otherAccount = await deps.accountStore.createAccount("other-tab@example.test", "Other");
    await deps.vouchflowDeviceStore.register(account.id, "dev_existing_token", new Date(nowMs));
    const cookie = await webCookieFor(account.id);
    const otherCookie = await webCookieFor(otherAccount.id);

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

    // Even if the target browser holds another account's cookie, the ceremony
    // handoff overwrites it with a fresh session for the connected account.
    const exchange = await app.inject({
      method: "POST",
      url: "/v1/mcp/install/handoff/exchange",
      headers: { cookie: otherCookie },
      payload: { token: handoffToken },
    });
    expect(exchange.statusCode).toBe(200);
    expect(exchange.json()).toEqual({
      ok: true,
      requires_login: false,
      account_id: account.id,
      email: "paired@example.test",
      telegram_connected: false,
      vouchflow_enrolled: true,
      agent_identity: null,
      app_name: null,
      app_domain: null,
      app_icon: null,
    });
    const setCookie = exchange.headers["set-cookie"];
    expect(setCookie).toBeDefined();
    const mintedCookie = (Array.isArray(setCookie) ? setCookie[0]! : setCookie!).split(";")[0]!;

    const whoami = await app.inject({
      method: "GET",
      url: "/v1/auth/whoami",
      headers: { cookie: mintedCookie },
    });
    expect(whoami.statusCode).toBe(200);
    expect(whoami.json()).toMatchObject({
      signed_in: true,
      account_id: account.id,
      email: "paired@example.test",
    });

    // Ceremony handoff token remains strictly single-use.
    const replay = await app.inject({
      method: "POST",
      url: "/v1/mcp/install/handoff/exchange",
      payload: { token: handoffToken },
    });
    expect(replay.statusCode).toBe(410);
  });

  it("keeps requires_login=true with no session cookie for synthetic /handoff/phone QR tokens when a device is enrolled", async () => {
    const account = await deps.accountStore.createAccount("qr-paired@example.test", "QR Paired");
    const cookie = await webCookieFor(account.id);

    // Mint a phone QR handoff while 0 devices are enrolled.
    const phoneQr = await app.inject({
      method: "POST",
      url: "/v1/mcp/install/handoff/phone",
      headers: { cookie },
    });
    expect(phoneQr.statusCode).toBe(201);
    const qrToken = new URL((phoneQr.json() as { url: string }).url).searchParams.get("handoff")!;

    // Enroll a Vouchflow device before the phone QR is exchanged.
    await deps.vouchflowDeviceStore.register(account.id, "dev_enrolled_later", new Date(nowMs));

    // Subsequent /handoff/phone requests refuse to mint a session-granting token.
    const refusedMint = await app.inject({
      method: "POST",
      url: "/v1/mcp/install/handoff/phone",
      headers: { cookie },
    });
    expect(refusedMint.statusCode).toBe(200);
    expect(refusedMint.json()).toMatchObject({ requires_login: true });
    expect((refusedMint.json() as { url: string }).url).not.toContain("handoff=");

    // Exchanging the earlier synthetic phone QR token MUST still require login
    // and MUST NOT mint a web session cookie.
    const exchange = await app.inject({
      method: "POST",
      url: "/v1/mcp/install/handoff/exchange",
      payload: { token: qrToken },
    });
    expect(exchange.statusCode).toBe(200);
    expect(exchange.json()).toEqual({
      ok: false,
      requires_login: true,
      email: "qr-paired@example.test",
      agent_identity: null,
      app_name: null,
      app_domain: null,
      app_icon: null,
    });
    expect(exchange.headers["set-cookie"]).toBeUndefined();

    // Verify PrismaPairingTokenStore distinguishes ceremony vs synthetic QR rows identically.
    const rows = new Map<string, Record<string, unknown>>();
    const fakePrisma = {
      pairingToken: {
        create: async ({ data }: { data: Record<string, unknown> }) => {
          rows.set(String(data.token), { ...data });
          return data;
        },
        findFirst: async ({ where }: { where: Record<string, unknown> }) => {
          for (const row of rows.values()) {
            if (
              row.handoff_token === where.handoff_token &&
              row.handoff_consumed_at === null &&
              row.handoff_expires_at instanceof Date &&
              row.handoff_expires_at > (where.handoff_expires_at as { gt: Date }).gt
            ) {
              return { ...row };
            }
          }
          return null;
        },
        updateMany: async ({
          where,
          data,
        }: {
          where: Record<string, unknown>;
          data: Record<string, unknown>;
        }) => {
          const row = rows.get(String(where.token));
          if (!row || row.handoff_consumed_at !== null) return { count: 0 };
          Object.assign(row, data);
          return { count: 1 };
        },
      },
    } as unknown as ApiPrismaClient;
    const prismaPairingStore = new PrismaPairingTokenStore(fakePrisma);
    const now = new Date(nowMs);
    const exp = new Date(nowMs + 60_000);

    const ceremonyRow = issuePairingToken(now, "claude-code", null, "sha256-cap-hash", {
      app_name: "Claude Code",
      app_domain: "claude.ai",
      app_icon: "data:image/png;base64,iVBORw0KGgo=",
    });
    ceremonyRow.status = "delivered";
    ceremonyRow.account_id = account.id;
    ceremonyRow.finished_at = now;
    ceremonyRow.handoff_token = "hf_prisma_ceremony_token";
    ceremonyRow.handoff_expires_at = exp;
    await prismaPairingStore.insert(ceremonyRow);

    const qrRow = issuePairingToken(now, null, null);
    qrRow.status = "delivered";
    qrRow.account_id = account.id;
    qrRow.finished_at = now;
    qrRow.handoff_token = "hf_prisma_qr_token";
    qrRow.handoff_expires_at = exp;
    await prismaPairingStore.insert(qrRow);

    expect(await prismaPairingStore.consumeHandoffToken("hf_prisma_ceremony_token", now)).toEqual({
      account_id: account.id,
      is_ceremony_finish: true,
      agent_identity: "claude-code",
      app_name: "Claude Code",
      app_domain: "claude.ai",
      app_icon: "data:image/png;base64,iVBORw0KGgo=",
    });
    expect(await prismaPairingStore.consumeHandoffToken("hf_prisma_qr_token", now)).toEqual({
      account_id: account.id,
      is_ceremony_finish: false,
      agent_identity: null,
      app_name: null,
      app_domain: null,
      app_icon: null,
    });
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
    const init2Body = init2.json() as { setup_code: string; handoff_capability: string };
    await app.inject({
      method: "GET",
      url: `/v1/mcp/install/${code2}/status`,
    });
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
      headers: { cookie: freshCookie, "x-handoff-capability": init2Body.handoff_capability },
    });
    expect(expiredHandoff.statusCode).toBe(410);
  });

  it("denies arbitrary install initiators, other web accounts, and ordinary agent sessions on /handoff while allowing the broker inside the owning web session", async () => {
    const account = await deps.accountStore.createAccount("cap@example.test", "Cap User");
    const otherAccount = await deps.accountStore.createAccount("other@example.test", "Other User");
    const ownerCookie = await webCookieFor(account.id);
    const otherCookie = await webCookieFor(otherAccount.id);
    const existingAgentToken = await agentTokenFor(account.id);

    // An arbitrary unauthenticated caller initiates an install and receives capA.
    const initA = await app.inject({ method: "POST", url: "/v1/mcp/install/initiate", payload: {} });
    const { setup_code: codeA, handoff_capability: capA } = initA.json() as {
      setup_code: string;
      handoff_capability: string;
    };
    const initB = await app.inject({ method: "POST", url: "/v1/mcp/install/initiate", payload: {} });
    const { handoff_capability: capB } = initB.json() as {
      setup_code: string;
      handoff_capability: string;
    };

    // The owner completes pairing and presses Finish in their own browser.
    const claimRes = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${codeA}/claim`,
      headers: { cookie: ownerCookie },
      payload: { tos_version: "2026-12", consent_captcha_solver: true },
    });
    expect(claimRes.statusCode).toBe(200);

    const statusRes = await app.inject({
      method: "GET",
      url: `/v1/mcp/install/${codeA}/status`,
    });
    const newlyMintedAgentToken = (statusRes.json() as { agent_session_token: string })
      .agent_session_token;

    // Unauthenticated, agent-session, and non-owning web calls to /finish are all denied.
    expect(
      (await app.inject({ method: "POST", url: `/v1/mcp/install/${codeA}/finish` })).statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/v1/mcp/install/${codeA}/finish`,
          headers: { authorization: `Bearer ${existingAgentToken}` },
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/v1/mcp/install/${codeA}/finish`,
          headers: { cookie: otherCookie },
        })
      ).statusCode,
    ).toBe(403);

    // Owning web session records Finish.
    const finishRes = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${codeA}/finish`,
      headers: { cookie: ownerCookie },
    });
    expect(finishRes.statusCode).toBe(200);
    const { handoff_url } = finishRes.json() as { ok: boolean; handoff_url: string };

    // 1. Arbitrary install initiator holding setup_code + handoff_capability (no owner cookie) is DENIED.
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/v1/mcp/install/${codeA}/handoff`,
          headers: { "x-handoff-capability": capA },
        })
      ).statusCode,
    ).toBe(401);
    // 2. Arbitrary install initiator who also has their OWN web session cookie is DENIED.
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/v1/mcp/install/${codeA}/handoff`,
          headers: { cookie: otherCookie, "x-handoff-capability": capA },
        })
      ).statusCode,
    ).toBe(403);
    // 3. Ordinary agent sessions (pre-existing or newly minted, even with capA) are DENIED.
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/v1/mcp/install/${codeA}/handoff`,
          headers: { authorization: `Bearer ${existingAgentToken}`, "x-handoff-capability": capA },
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/v1/mcp/install/${codeA}/handoff`,
          headers: {
            authorization: `Bearer ${newlyMintedAgentToken}`,
            "x-handoff-capability": capA,
          },
        })
      ).statusCode,
    ).toBe(401);
    // 4. Owning web session WITHOUT capA or with another install's capB is DENIED.
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/v1/mcp/install/${codeA}/handoff`,
          headers: { cookie: ownerCookie },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/v1/mcp/install/${codeA}/handoff`,
          headers: { cookie: ownerCookie, "x-handoff-capability": capB },
        })
      ).statusCode,
    ).toBe(403);

    // Only the broker executing inside the owning web session tab with capA succeeds.
    const brokerRes = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${codeA}/handoff`,
      headers: { cookie: ownerCookie, "x-handoff-capability": capA },
    });
    expect(brokerRes.statusCode).toBe(200);
    expect(brokerRes.json()).toEqual({ handoff_url });
  });

  it("keeps registry contribution off on fresh install and preserves opt-out and opt-in on re-pair", async () => {
    const fresh = await deps.accountStore.createAccount("fresh-reg@example.test", "Fresh Reg");
    const freshCookie = await webCookieFor(fresh.id);

    // 1. Fresh install omitting registry_enabled stays OFF (false).
    const initFresh = await app.inject({
      method: "POST",
      url: "/v1/mcp/install/initiate",
      payload: {},
    });
    const freshCode = (initFresh.json() as { setup_code: string }).setup_code;
    const freshClaim = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${freshCode}/claim`,
      headers: { cookie: freshCookie },
      payload: {
        tos_version: "2026-12",
        consent_operator_inbox_otp: true,
        consent_captcha_solver: true,
      },
    });
    expect(freshClaim.statusCode).toBe(200);
    const freshStatus = await app.inject({
      method: "GET",
      url: `/v1/mcp/install/${freshCode}/status`,
    });
    expect(freshStatus.json().install_preferences).toEqual({
      registry_enabled: false,
      consent_operator_inbox_otp: true,
      revision: 0,
    });

    // 2. Explicit opt-out followed by a re-pair omitting registry_enabled preserves OFF.
    const optedOut = await deps.accountStore.createAccount("optout@example.test", "Opt Out");
    const optOutCookie = await webCookieFor(optedOut.id);

    const initOut1 = await app.inject({
      method: "POST",
      url: "/v1/mcp/install/initiate",
      payload: {},
    });
    const codeOut1 = (initOut1.json() as { setup_code: string }).setup_code;
    await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${codeOut1}/claim`,
      headers: { cookie: optOutCookie },
      payload: {
        tos_version: "2026-12",
        registry_enabled: false,
        consent_captcha_solver: true,
      },
    });
    expect((await deps.accountStore.findAccountById(optedOut.id))?.consent_registry_enabled).toBe(
      false,
    );

    const initOut2 = await app.inject({
      method: "POST",
      url: "/v1/mcp/install/initiate",
      payload: {},
    });
    const codeOut2 = (initOut2.json() as { setup_code: string }).setup_code;
    const repairOut = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${codeOut2}/claim`,
      headers: { cookie: optOutCookie },
      payload: {
        tos_version: "2026-12",
        consent_operator_inbox_otp: true,
        consent_captcha_solver: true,
      },
    });
    expect(repairOut.statusCode).toBe(200);
    const repairOutStatus = await app.inject({
      method: "GET",
      url: `/v1/mcp/install/${codeOut2}/status`,
    });
    expect(repairOutStatus.json().install_preferences.registry_enabled).toBe(false);
    expect((await deps.accountStore.findAccountById(optedOut.id))?.consent_registry_enabled).toBe(
      false,
    );

    // 3. Explicit opt-in followed by a re-pair omitting registry_enabled preserves ON.
    const optedIn = await deps.accountStore.createAccount("optin@example.test", "Opt In");
    const optInCookie = await webCookieFor(optedIn.id);

    const initIn1 = await app.inject({
      method: "POST",
      url: "/v1/mcp/install/initiate",
      payload: {},
    });
    const codeIn1 = (initIn1.json() as { setup_code: string }).setup_code;
    await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${codeIn1}/claim`,
      headers: { cookie: optInCookie },
      payload: {
        tos_version: "2026-12",
        registry_enabled: true,
        consent_captcha_solver: true,
      },
    });
    const initIn2 = await app.inject({
      method: "POST",
      url: "/v1/mcp/install/initiate",
      payload: {},
    });
    const codeIn2 = (initIn2.json() as { setup_code: string }).setup_code;
    await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${codeIn2}/claim`,
      headers: { cookie: optInCookie },
      payload: {
        tos_version: "2026-12",
        consent_operator_inbox_otp: true,
        consent_captcha_solver: true,
      },
    });
    const repairInStatus = await app.inject({
      method: "GET",
      url: `/v1/mcp/install/${codeIn2}/status`,
    });
    expect(repairInStatus.json().install_preferences.registry_enabled).toBe(true);

    // 4. Ordinary agent sessions CANNOT enable registry or inbox OTP permissions,
    //    but CAN attenuate (opt out) with atomic expected_revision CAS.
    const inAgentTok = (repairInStatus.json() as { agent_session_token: string })
      .agent_session_token;
    const revBeforeOptOut = repairInStatus.json().install_preferences.revision as number;
    expect(revBeforeOptOut).toBeGreaterThanOrEqual(1);

    // Missing expected_revision is rejected with 400.
    const missingRev = await app.inject({
      method: "PUT",
      url: "/v1/mcp/install/preferences",
      headers: { authorization: `Bearer ${inAgentTok}` },
      payload: { registry_enabled: false },
    });
    expect(missingRev.statusCode).toBe(400);

    // Agent trying to pass consent_operator_inbox_otp: true alongside registry_enabled: false is denied.
    const mixedAgentAttempt = await app.inject({
      method: "PUT",
      url: "/v1/mcp/install/preferences",
      headers: { authorization: `Bearer ${inAgentTok}` },
      payload: {
        expected_revision: revBeforeOptOut,
        registry_enabled: false,
        consent_operator_inbox_otp: true,
      },
    });
    expect(mixedAgentAttempt.statusCode).toBe(403);
    expect(mixedAgentAttempt.json()).toEqual({ error: "owner_authorization_required" });

    // Agent opting out strictly (false only) with matching expected_revision succeeds.
    const prefUpdate = await app.inject({
      method: "PUT",
      url: "/v1/mcp/install/preferences",
      headers: { authorization: `Bearer ${inAgentTok}` },
      payload: { expected_revision: revBeforeOptOut, registry_enabled: false },
    });
    expect(prefUpdate.statusCode).toBe(200);
    expect(prefUpdate.json()).toEqual({
      ok: true,
      revision: revBeforeOptOut + 1,
      preferences: {
        registry_enabled: false,
        consent_operator_inbox_otp: true,
        revision: revBeforeOptOut + 1,
      },
    });

    // Stale expected_revision is rejected atomically with 409 and returns current snapshot.
    const staleWrite = await app.inject({
      method: "PUT",
      url: "/v1/mcp/install/preferences",
      headers: { authorization: `Bearer ${inAgentTok}` },
      payload: { expected_revision: revBeforeOptOut, consent_operator_inbox_otp: false },
    });
    expect(staleWrite.statusCode).toBe(409);
    expect(staleWrite.json()).toEqual({
      error: "revision_conflict",
      preferences: {
        registry_enabled: false,
        consent_operator_inbox_otp: true,
        revision: revBeforeOptOut + 1,
      },
    });

    // Agent trying to turn registry_enabled or consent_operator_inbox_otp back ON is denied.
    const enableRegistryAsAgent = await app.inject({
      method: "PUT",
      url: "/v1/mcp/install/preferences",
      headers: { authorization: `Bearer ${inAgentTok}` },
      payload: { expected_revision: revBeforeOptOut + 1, registry_enabled: true },
    });
    expect(enableRegistryAsAgent.statusCode).toBe(403);
    expect(enableRegistryAsAgent.json()).toEqual({ error: "owner_authorization_required" });

    // Opt out of inbox OTP via agent at current revision, then verify agent cannot re-enable it.
    const disableOtpAsAgent = await app.inject({
      method: "PUT",
      url: "/v1/mcp/install/preferences",
      headers: { authorization: `Bearer ${inAgentTok}` },
      payload: { expected_revision: revBeforeOptOut + 1, consent_operator_inbox_otp: false },
    });
    expect(disableOtpAsAgent.statusCode).toBe(200);
    expect(disableOtpAsAgent.json()).toEqual({
      ok: true,
      revision: revBeforeOptOut + 2,
      preferences: {
        registry_enabled: false,
        consent_operator_inbox_otp: false,
        revision: revBeforeOptOut + 2,
      },
    });

    const enableOtpAsAgent = await app.inject({
      method: "PUT",
      url: "/v1/mcp/install/preferences",
      headers: { authorization: `Bearer ${inAgentTok}` },
      payload: { expected_revision: revBeforeOptOut + 2, consent_operator_inbox_otp: true },
    });
    expect(enableOtpAsAgent.statusCode).toBe(403);
    expect(enableOtpAsAgent.json()).toEqual({ error: "owner_authorization_required" });

    // Owner web session CAN re-enable either permission with expected_revision.
    const ownerEnable = await app.inject({
      method: "PUT",
      url: "/v1/mcp/install/preferences",
      headers: { cookie: optInCookie },
      payload: {
        expected_revision: revBeforeOptOut + 2,
        registry_enabled: true,
        consent_operator_inbox_otp: true,
      },
    });
    expect(ownerEnable.statusCode).toBe(200);
    expect(ownerEnable.json()).toEqual({
      ok: true,
      revision: revBeforeOptOut + 3,
      preferences: {
        registry_enabled: true,
        consent_operator_inbox_otp: true,
        revision: revBeforeOptOut + 3,
      },
    });

    // GET /v1/mcp/install/preferences returns live account preferences for both
    // web session cookies and agent bearer tokens, and rejects unauthenticated
    // callers with 401 and missing accounts with 404.
    const unauthGet = await app.inject({
      method: "GET",
      url: "/v1/mcp/install/preferences",
    });
    expect(unauthGet.statusCode).toBe(401);

    const webGet = await app.inject({
      method: "GET",
      url: "/v1/mcp/install/preferences",
      headers: { cookie: optInCookie },
    });
    expect(webGet.statusCode).toBe(200);
    expect(webGet.headers["cache-control"]).toBe("no-store");
    expect(webGet.json()).toEqual({
      preferences: {
        registry_enabled: true,
        consent_operator_inbox_otp: true,
        revision: revBeforeOptOut + 3,
      },
    });

    const agentGet = await app.inject({
      method: "GET",
      url: "/v1/mcp/install/preferences",
      headers: { authorization: `Bearer ${inAgentTok}` },
    });
    expect(agentGet.statusCode).toBe(200);
    expect(agentGet.json()).toEqual(webGet.json());

    const origFindAccountById = deps.accountStore.findAccountById.bind(deps.accountStore);
    deps.accountStore.findAccountById = async () => null;
    try {
      const missingGet = await app.inject({
        method: "GET",
        url: "/v1/mcp/install/preferences",
        headers: { authorization: `Bearer ${inAgentTok}` },
      });
      expect(missingGet.statusCode).toBe(404);
      expect(missingGet.json()).toEqual({ error: "account_not_found" });
    } finally {
      deps.accountStore.findAccountById = origFindAccountById;
    }

    // 5. Opt-out BETWEEN /claim and /status: /status MUST return values and revision
    //    from the SAME live account snapshot (never stale registry_enabled: true with the
    //    newer revision).
    const initRace = await app.inject({
      method: "POST",
      url: "/v1/mcp/install/initiate",
      payload: {},
    });
    const raceCode = (initRace.json() as { setup_code: string }).setup_code;
    const raceClaim = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${raceCode}/claim`,
      headers: { cookie: optInCookie },
      payload: {
        tos_version: "2026-12",
        consent_operator_inbox_otp: true,
        consent_captcha_solver: true,
      },
    });
    expect(raceClaim.statusCode).toBe(200);

    // Opt out AFTER /claim succeeded and BEFORE broker polls /status.
    const optOutBetween = await app.inject({
      method: "PUT",
      url: "/v1/mcp/install/preferences",
      headers: { authorization: `Bearer ${inAgentTok}` },
      payload: { expected_revision: revBeforeOptOut + 3, registry_enabled: false },
    });
    expect(optOutBetween.statusCode).toBe(200);

    const raceStatus = await app.inject({
      method: "GET",
      url: `/v1/mcp/install/${raceCode}/status`,
    });
    expect(raceStatus.statusCode).toBe(200);
    expect(raceStatus.json().install_preferences).toEqual({
      registry_enabled: false,
      consent_operator_inbox_otp: true,
      revision: revBeforeOptOut + 4,
    });

    // 6. PrismaAccountStore enforces atomic revision CAS via updateMany and
    //    returns the latest snapshot when a concurrent writer wins the race.
    let dbRow = {
      id: "acct_prisma_cas",
      email: "cas@example.test",
      display_name: "CAS",
      created_at: new Date(nowMs),
      consent_registry_enabled: true,
      consent_inbox_otp: true,
      preferences_revision: 4,
    };
    const updateManyCalls: Array<{ where: Record<string, unknown>; data: Record<string, unknown> }> =
      [];
    const fakePrisma = {
      account: {
        findUnique: vi.fn(async () => ({ ...dbRow })),
        updateMany: vi.fn(
          async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
            updateManyCalls.push(args);
            // Simulate a concurrent owner update landing between findUnique and updateMany.
            if (args.where.preferences_revision === 4 && updateManyCalls.length === 1) {
              dbRow = {
                ...dbRow,
                consent_registry_enabled: true,
                consent_inbox_otp: false,
                preferences_revision: 5,
              };
              return { count: 0 };
            }
            if (args.where.preferences_revision !== dbRow.preferences_revision) {
              return { count: 0 };
            }
            dbRow = {
              ...dbRow,
              ...(typeof args.data.consent_registry_enabled === "boolean"
                ? { consent_registry_enabled: args.data.consent_registry_enabled }
                : {}),
              ...(typeof args.data.consent_inbox_otp === "boolean"
                ? { consent_inbox_otp: args.data.consent_inbox_otp }
                : {}),
              ...(args.data.preferences_revision !== undefined
                ? { preferences_revision: dbRow.preferences_revision + 1 }
                : {}),
            };
            return { count: 1 };
          },
        ),
        update: vi.fn(),
      },
    } as unknown as ApiPrismaClient;
    const prismaStore = new PrismaAccountStore(fakePrisma);

    const raced = await prismaStore.updatePreferences(
      "acct_prisma_cas",
      { consent_registry_enabled: false },
      4,
    );
    expect(raced).toEqual({
      ok: false,
      current: {
        registry_enabled: true,
        consent_operator_inbox_otp: false,
        revision: 5,
      },
    });
    const succeeded = await prismaStore.updatePreferences(
      "acct_prisma_cas",
      { consent_registry_enabled: false },
      5,
    );
    expect(succeeded).toEqual({
      ok: true,
      preferences: {
        registry_enabled: false,
        consent_operator_inbox_otp: false,
        revision: 6,
      },
    });

    // 7. recordOnboardingConsent uses the same atomic revision CAS guard and
    //    leaves omitted preferences untouched. When an opt-out lands while a
    //    claim is in progress, /claim retries against the latest revision
    //    without overwriting the newer preferences so onboarding completes and
    //    the CLI receives its session with the surviving opt-out.
    //    (a) Live HTTP /claim race: opt-out lands after /claim reads the account
    //        and before recordOnboardingConsent commits.
    const claimRaceRev = (await deps.accountStore.findAccountById(optedIn.id))!
      .preferences_revision!;
    const initClaimRace = await app.inject({
      method: "POST",
      url: "/v1/mcp/install/initiate",
      payload: {},
    });
    const claimRaceCode = (initClaimRace.json() as { setup_code: string }).setup_code;
    const origRecordOnboarding = deps.accountStore.recordOnboardingConsent!.bind(deps.accountStore);
    const consentCalls: Array<{
      expectedRevision: number;
      hasInbox: boolean;
      hasRegistry: boolean;
    }> = [];
    let racedOnce = false;
    deps.accountStore.recordOnboardingConsent = async (accountId, patch, expectedRevision) => {
      if (accountId === optedIn.id) {
        consentCalls.push({
          expectedRevision,
          hasInbox: patch.consent_inbox_otp !== undefined,
          hasRegistry: patch.consent_registry_enabled !== undefined,
        });
      }
      if (!racedOnce && accountId === optedIn.id) {
        racedOnce = true;
        // Concurrent opt-out lands while /claim is in progress.
        const concurrentOptOut = await app.inject({
          method: "PUT",
          url: "/v1/mcp/install/preferences",
          headers: { authorization: `Bearer ${inAgentTok}` },
          payload: { expected_revision: expectedRevision, consent_operator_inbox_otp: false },
        });
        expect(concurrentOptOut.statusCode).toBe(200);
      }
      return origRecordOnboarding(accountId, patch, expectedRevision);
    };
    try {
      const racedClaim = await app.inject({
        method: "POST",
        url: `/v1/mcp/install/${claimRaceCode}/claim`,
        headers: { cookie: optInCookie },
        payload: {
          tos_version: "2026-12",
          consent_operator_inbox_otp: true,
          consent_captcha_solver: true,
        },
      });
      expect(racedClaim.statusCode).toBe(200);
      expect(racedClaim.json()).toMatchObject({ ok: true, account_id: optedIn.id });
    } finally {
      deps.accountStore.recordOnboardingConsent = origRecordOnboarding;
    }
    // Attempt 1 lost the CAS race; attempt 2 retried at the opt-out's revision
    // with both preference fields omitted so the concurrent opt-out survived.
    expect(consentCalls).toEqual([
      { expectedRevision: claimRaceRev, hasInbox: true, hasRegistry: false },
      { expectedRevision: claimRaceRev + 1, hasInbox: false, hasRegistry: false },
    ]);
    const accountAfterClaimRace = await deps.accountStore.findAccountById(optedIn.id);
    expect(accountAfterClaimRace?.consent_inbox_otp).toBe(false);
    expect(accountAfterClaimRace?.consent_registry_enabled).toBe(false);
    expect(accountAfterClaimRace?.preferences_revision).toBe(claimRaceRev + 1);
    const statusAfterClaimRace = await app.inject({
      method: "GET",
      url: `/v1/mcp/install/${claimRaceCode}/status`,
    });
    expect(statusAfterClaimRace.statusCode).toBe(200);
    expect(statusAfterClaimRace.json()).toMatchObject({
      status: "claimed",
      account_id: optedIn.id,
      install_preferences: {
        registry_enabled: false,
        consent_operator_inbox_otp: false,
        revision: claimRaceRev + 1,
      },
    });
    expect(typeof statusAfterClaimRace.json().agent_session_token).toBe("string");

    //    (b) PrismaAccountStore.recordOnboardingConsent: opt-out lands between
    //        findUnique and updateMany, AND omitted preferences are absent from data.
    dbRow = {
      ...dbRow,
      consent_registry_enabled: true,
      consent_inbox_otp: true,
      preferences_revision: 6,
    };
    const consentRaceCalls: Array<{
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    }> = [];
    const fakePrismaConsent = {
      account: {
        findUnique: vi.fn(async () => ({ ...dbRow })),
        updateMany: vi.fn(
          async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
            consentRaceCalls.push(args);
            // Concurrent opt-out lands between findUnique (rev 6) and updateMany.
            if (args.where.preferences_revision === 6 && consentRaceCalls.length === 1) {
              dbRow = {
                ...dbRow,
                consent_inbox_otp: false,
                preferences_revision: 7,
              };
              return { count: 0 };
            }
            if (args.where.preferences_revision !== dbRow.preferences_revision) {
              return { count: 0 };
            }
            dbRow = {
              ...dbRow,
              ...(typeof args.data.consent_registry_enabled === "boolean"
                ? { consent_registry_enabled: args.data.consent_registry_enabled }
                : {}),
              ...(typeof args.data.consent_inbox_otp === "boolean"
                ? { consent_inbox_otp: args.data.consent_inbox_otp }
                : {}),
              ...(args.data.preferences_revision !== undefined
                ? { preferences_revision: dbRow.preferences_revision + 1 }
                : {}),
            };
            return { count: 1 };
          },
        ),
        update: vi.fn(),
      },
    } as unknown as ApiPrismaClient;
    const prismaConsentStore = new PrismaAccountStore(fakePrismaConsent);

    // First attempt races with the opt-out (rev 6 -> 7): must fail closed and
    // never overwrite consent_inbox_otp back to true under rev 7.
    const consentRaced = await prismaConsentStore.recordOnboardingConsent(
      "acct_prisma_cas",
      {
        tos_accepted_at: new Date(nowMs),
        tos_version: "2026-12",
        consent_inbox_otp: true,
        consent_captcha_solver: true,
      },
      6,
    );
    expect(consentRaced).toEqual({
      ok: false,
      current: {
        registry_enabled: true,
        consent_operator_inbox_otp: false,
        revision: 7,
      },
    });
    expect(consentRaceCalls[0]?.where).toEqual({
      id: "acct_prisma_cas",
      preferences_revision: 6,
    });
    // Omitted consent_registry_enabled must not appear in update data.
    expect(consentRaceCalls[0]?.data).not.toHaveProperty("consent_registry_enabled");
    expect(dbRow.consent_inbox_otp).toBe(false);
    expect(dbRow.preferences_revision).toBe(7);

    // Subsequent ToS-only consent write omitting both preferences leaves both
    // preference columns untouched and does not advance preferences_revision.
    const tosOnly = await prismaConsentStore.recordOnboardingConsent(
      "acct_prisma_cas",
      {
        tos_accepted_at: new Date(nowMs),
        tos_version: "2026-12",
        consent_captcha_solver: true,
      },
      7,
    );
    expect(tosOnly).toEqual({
      ok: true,
      preferences: {
        registry_enabled: true,
        consent_operator_inbox_otp: false,
        revision: 7,
      },
    });
    expect(consentRaceCalls[1]?.data).not.toHaveProperty("consent_inbox_otp");
    expect(consentRaceCalls[1]?.data).not.toHaveProperty("consent_registry_enabled");
    expect(consentRaceCalls[1]?.data).not.toHaveProperty("preferences_revision");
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
