// Verifies the single-tier install handshake plumbing:
//
//   1. /v1/install issues a machine token, counts usage
//   2. /v1/mcp/install/initiate accepts a machine_token and stores it
//      on the setup-token record
//   3. /v1/mcp/install/<>/claim (when it runs) calls markPaired
//   4. Quota applies uniformly — paying is the only way past it
//
// We don't simulate the PWA web-auth path here — that's covered by
// the existing install/claim tests. Instead we exercise the setup-
// token store + machine-token store wiring directly so a regression
// is caught even if the route's auth boilerplate changes.

import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { buildServer } from "../server.js";
import { buildInMemoryDeps } from "../services/deps.js";
import type { FastifyInstance } from "fastify";
import type { ApiDeps } from "../services/deps.js";
import { issueSession, signSessionJwt, SESSION_COOKIE_NAME } from "../auth/session.js";

const mockOAuth = vi.hoisted(() => ({
  identity: {
    provider: "google" as "google" | "github",
    provider_user_id: "g-default",
    email: "lower-slot@gmail.com",
    display_name: "Lower Slot",
  },
}));

vi.mock("../auth/oauth-providers.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth/oauth-providers.js")>();
  return {
    ...actual,
    exchangeCode: async (): Promise<string> => "fake-access-token",
    fetchIdentity: async (): Promise<typeof mockOAuth.identity> => mockOAuth.identity,
  };
});

const JSON_HEADERS = { "content-type": "application/json" };
const SESSION_SECRET = "test-secret-not-used";

async function makeWebSession(deps: ApiDeps, accountId: string): Promise<string> {
  const { record, jwt } = issueSession({
    account_id: accountId,
    ip: null,
    user_agent: null,
    now: new Date(),
  });
  await deps.sessionStore.insert(record);
  return `${SESSION_COOKIE_NAME}=${signSessionJwt(jwt, SESSION_SECRET)}`;
}

describe("single-tier install handshake", () => {
  let app: FastifyInstance;
  let deps: ApiDeps;

  beforeEach(async () => {
    deps = buildInMemoryDeps({
      sessionSecret: SESSION_SECRET,
    });
    app = await buildServer({ deps });
  });

  afterEach(async () => {
    await app.close();
  });

  it("stores the machine_token on the setup-token record", async () => {
    const issue = await app.inject({ method: "POST", url: "/v1/install" });
    const { machine_token } = issue.json() as { machine_token: string };

    const initiate = await app.inject({
      method: "POST",
      url: "/v1/mcp/install/initiate",
      headers: JSON_HEADERS,
      payload: { agent_identity: "claude-code", machine_token },
    });
    expect(initiate.statusCode).toBe(201);
    const { setup_code } = initiate.json() as { setup_code: string };

    const record = await deps.pairingTokenStore.find(setup_code);
    expect(record).not.toBeNull();
    expect(record?.machine_token).toBe(machine_token);
  });

  it("returns browser install preferences and google_email (distinct from account email) with the one-time agent token", async () => {
    const account = await deps.accountStore.createAccount("squire-acct@company.com", "Squire Acct");
    await deps.oauthIdentityStore.create({
      account_id: account.id,
      provider: "google",
      provider_user_id: "g-lower",
      email: "lower-slot@gmail.com",
    });
    const initiate = await app.inject({
      method: "POST",
      url: "/v1/mcp/install/initiate",
      headers: JSON_HEADERS,
      payload: { agent_identity: "goose" },
    });
    const { setup_code } = initiate.json() as { setup_code: string };

    await deps.pairingTokenStore.claim(setup_code, account.id, "agent_raw", new Date(), {
      registry_enabled: true,
      consent_operator_inbox_otp: true,
    });

    const status = await app.inject({
      method: "GET",
      url: `/v1/mcp/install/${setup_code}/status`,
    });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toMatchObject({
      status: "claimed",
      agent_session_token: "agent_raw",
      account_id: account.id,
      google_email: "lower-slot@gmail.com",
      install_preferences: {
        registry_enabled: true,
        consent_operator_inbox_otp: true,
      },
    });
    expect(status.json()).not.toHaveProperty("account_email");
    expect(status.json().install_preferences).not.toHaveProperty("proxy_url");
  });

  it("does not consume the install token when identity lookup fails once, delivering it exactly once on retry", async () => {
    const account = await deps.accountStore.createAccount("squire-acct@company.com", "Squire Acct");
    await deps.oauthIdentityStore.create({
      account_id: account.id,
      provider: "google",
      provider_user_id: "g-retry",
      email: "retry-google@gmail.com",
    });
    const initiate = await app.inject({
      method: "POST",
      url: "/v1/mcp/install/initiate",
      headers: JSON_HEADERS,
      payload: { agent_identity: "codex" },
    });
    const { setup_code } = initiate.json() as { setup_code: string };
    await deps.pairingTokenStore.claim(setup_code, account.id, "agent_once_token", new Date(), {
      registry_enabled: true,
      consent_operator_inbox_otp: true,
    });

    const origListByAccount = deps.oauthIdentityStore.listByAccount.bind(deps.oauthIdentityStore);
    let failOnce = true;
    deps.oauthIdentityStore.listByAccount = async (accountId) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("transient identity lookup outage");
      }
      return await origListByAccount(accountId);
    };

    const first = await app.inject({
      method: "GET",
      url: `/v1/mcp/install/${setup_code}/status`,
    });
    expect(first.statusCode).toBe(500);

    // Retry must deliver the raw token exactly once.
    const retry = await app.inject({
      method: "GET",
      url: `/v1/mcp/install/${setup_code}/status`,
    });
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toMatchObject({
      status: "claimed",
      agent_session_token: "agent_once_token",
      account_id: account.id,
      google_email: "retry-google@gmail.com",
    });

    // Subsequent poll must report delivered without the raw token.
    const after = await app.inject({
      method: "GET",
      url: `/v1/mcp/install/${setup_code}/status`,
    });
    expect(after.statusCode).toBe(200);
    expect(after.json()).toEqual({
      status: "delivered",
      account_id: account.id,
      finished: false,
    });
    expect(after.json()).not.toHaveProperty("agent_session_token");
  });

  it("carries the Google OAuth email (not Trusty Squire account email) from OAuth callback through claim to /status", async () => {
    const savedGoogleId = process.env.GOOGLE_OAUTH_CLIENT_ID;
    const savedGoogleSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET;
    const savedGithubId = process.env.GITHUB_OAUTH_CLIENT_ID;
    const savedGithubSecret = process.env.GITHUB_OAUTH_CLIENT_SECRET;
    process.env.GOOGLE_OAUTH_CLIENT_ID = "test-google-id";
    process.env.GOOGLE_OAUTH_CLIENT_SECRET = "test-google-secret";
    process.env.GITHUB_OAUTH_CLIENT_ID = "test-github-id";
    process.env.GITHUB_OAUTH_CLIENT_SECRET = "test-github-secret";

    const oauthApp = await buildServer({ deps });
    try {
      // Account has a distinct Trusty Squire email and TWO linked Google identities.
      const account = await deps.accountStore.createAccount("squire-acct@company.com", "Squire Acct");
      await deps.oauthIdentityStore.create({
        account_id: account.id,
        provider: "google",
        provider_user_id: "g-higher",
        email: "higher-slot@gmail.com",
      });
      await deps.oauthIdentityStore.create({
        account_id: account.id,
        provider: "google",
        provider_user_id: "g-lower",
        email: "lower-slot@gmail.com",
      });

      // Step 1: User re-authenticates via Google OAuth as `lower-slot@gmail.com`.
      mockOAuth.identity = {
        provider: "google",
        provider_user_id: "g-lower",
        email: "lower-slot@gmail.com",
        display_name: "Lower Slot",
      };
      const googleCb = await oauthApp.inject({
        method: "GET",
        url: "/v1/auth/oauth/google/callback?code=code1&state=st1",
        headers: { cookie: `ts_oauth_state=google:st1:${encodeURIComponent("/install")}` },
      });
      expect(googleCb.statusCode).toBe(302);
      const googleSetCookie = [googleCb.headers["set-cookie"]].flat().find((c) =>
        String(c).startsWith(`${SESSION_COOKIE_NAME}=`),
      );
      expect(googleSetCookie).toBeDefined();
      const googleSessionCookie = String(googleSetCookie).split(";")[0]!;

      // Step 2: User also links GitHub on the same account; session must preserve the Google OAuth email.
      mockOAuth.identity = {
        provider: "github",
        provider_user_id: "gh-1",
        email: "gh-user@users.noreply.github.com",
        display_name: "GH User",
      };
      const githubCb = await oauthApp.inject({
        method: "GET",
        url: "/v1/auth/oauth/github/callback?code=code2&state=st2",
        headers: {
          cookie: `${googleSessionCookie}; ts_oauth_state=github:st2:${encodeURIComponent("/install")}`,
        },
      });
      expect(githubCb.statusCode).toBe(302);
      const githubSetCookie = [githubCb.headers["set-cookie"]].flat().find((c) =>
        String(c).startsWith(`${SESSION_COOKIE_NAME}=`),
      );
      expect(githubSetCookie).toBeDefined();
      const finalSessionCookie = String(githubSetCookie).split(";")[0]!;

      // /v1/auth/whoami exposes google_email separately from account email.
      const whoami = await oauthApp.inject({
        method: "GET",
        url: "/v1/auth/whoami",
        headers: { cookie: finalSessionCookie },
      });
      expect(whoami.json()).toMatchObject({
        signed_in: true,
        email: "squire-acct@company.com",
        google_email: "lower-slot@gmail.com",
      });

      // Step 3: Claim the setup token and verify /status carries the OAuth Google email.
      const initiate = await oauthApp.inject({
        method: "POST",
        url: "/v1/mcp/install/initiate",
        headers: JSON_HEADERS,
        payload: { agent_identity: "claude-code" },
      });
      const { setup_code } = initiate.json() as { setup_code: string };

      const claim = await oauthApp.inject({
        method: "POST",
        url: `/v1/mcp/install/${setup_code}/claim`,
        headers: { ...JSON_HEADERS, cookie: finalSessionCookie },
        payload: { tos_version: "2026-12", consent_captcha_solver: true },
      });
      expect(claim.statusCode).toBe(200);

      const status = await oauthApp.inject({
        method: "GET",
        url: `/v1/mcp/install/${setup_code}/status`,
      });
      expect(status.statusCode).toBe(200);
      expect(status.json()).toMatchObject({
        status: "claimed",
        account_id: account.id,
        google_email: "lower-slot@gmail.com",
      });
    } finally {
      await oauthApp.close();
      if (savedGoogleId === undefined) delete process.env.GOOGLE_OAUTH_CLIENT_ID;
      else process.env.GOOGLE_OAUTH_CLIENT_ID = savedGoogleId;
      if (savedGoogleSecret === undefined) delete process.env.GOOGLE_OAUTH_CLIENT_SECRET;
      else process.env.GOOGLE_OAUTH_CLIENT_SECRET = savedGoogleSecret;
      if (savedGithubId === undefined) delete process.env.GITHUB_OAUTH_CLIENT_ID;
      else process.env.GITHUB_OAUTH_CLIENT_ID = savedGithubId;
      if (savedGithubSecret === undefined) delete process.env.GITHUB_OAUTH_CLIENT_SECRET;
      else process.env.GITHUB_OAUTH_CLIENT_SECRET = savedGithubSecret;
    }
  });

  it("ignores legacy proxy preferences at the browser claim boundary", async () => {
    const initiate = await app.inject({
      method: "POST",
      url: "/v1/mcp/install/initiate",
      headers: JSON_HEADERS,
      payload: { agent_identity: "goose" },
    });
    const { setup_code } = initiate.json() as { setup_code: string };
    const cookie = await makeWebSession(deps, "acct-pref");

    const claim = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${setup_code}/claim`,
      headers: { ...JSON_HEADERS, cookie },
      payload: {
        registry_enabled: true,
        consent_operator_inbox_otp: true,
        proxy_url: "http://user:secret@proxy.test:8080",
      },
    });

    expect(claim.statusCode).toBe(200);
    const status = await app.inject({
      method: "GET",
      url: `/v1/mcp/install/${setup_code}/status`,
    });
    expect(status.json().install_preferences).not.toHaveProperty("proxy_url");
  });

  it("records Finish server-side and reports it on /status before and after delivery", async () => {
    const initiate = await app.inject({
      method: "POST",
      url: "/v1/mcp/install/initiate",
      headers: JSON_HEADERS,
      payload: { agent_identity: "codex" },
    });
    const { setup_code, handoff_capability } = initiate.json() as {
      setup_code: string;
      handoff_capability: string;
    };
    expect(handoff_capability.length).toBeGreaterThanOrEqual(32);

    const cookie = await makeWebSession(deps, "acct-finish");
    const otherCookie = await makeWebSession(deps, "acct-other");

    // Unauthenticated Finish is rejected.
    const unauthEarly = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${setup_code}/finish`,
    });
    expect(unauthEarly.statusCode).toBe(401);

    // Finish means nothing before the account claim.
    const early = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${setup_code}/finish`,
      headers: { cookie },
    });
    expect(early.statusCode).toBe(409);
    expect(early.json()).toEqual({ error: "not_claimed" });

    const claim = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${setup_code}/claim`,
      headers: { ...JSON_HEADERS, cookie },
      payload: {},
    });
    expect(claim.statusCode).toBe(200);

    const delivered = await app.inject({
      method: "GET",
      url: `/v1/mcp/install/${setup_code}/status`,
    });
    expect(delivered.json()).toMatchObject({ status: "claimed", finished: false });
    expect(delivered.json().agent_session_token).toEqual(expect.any(String));

    const waiting = await app.inject({
      method: "GET",
      url: `/v1/mcp/install/${setup_code}/status`,
    });
    expect(waiting.statusCode).toBe(200);
    expect(waiting.json()).toEqual({
      status: "delivered",
      account_id: "acct-finish",
      finished: false,
    });

    // Unauthenticated, agent-session, and non-owning web callers cannot record Finish.
    const finishUnauth = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${setup_code}/finish`,
    });
    expect(finishUnauth.statusCode).toBe(401);

    const agentToken = delivered.json().agent_session_token as string;
    const finishAsAgent = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${setup_code}/finish`,
      headers: { authorization: `Bearer ${agentToken}` },
    });
    expect(finishAsAgent.statusCode).toBe(401);

    const finishWrongOwner = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${setup_code}/finish`,
      headers: { cookie: otherCookie },
    });
    expect(finishWrongOwner.statusCode).toBe(403);

    // Authenticated owning web session records Finish and receives the handoff URL.
    const finishAuthed = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${setup_code}/finish`,
      headers: { cookie },
    });
    expect(finishAuthed.statusCode).toBe(200);
    const finishBody = finishAuthed.json() as { ok: boolean; handoff_url?: string };
    expect(finishBody.ok).toBe(true);
    expect(finishBody.handoff_url).toMatch(/\/install\/channels\?handoff=/);
    // A second press is harmless and returns the same handoff_url.
    const again = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${setup_code}/finish`,
      headers: { cookie },
    });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual(finishBody);

    // /status never leaks handoff_url to unauthenticated setup-code holders.
    const finished = await app.inject({
      method: "GET",
      url: `/v1/mcp/install/${setup_code}/status`,
    });
    expect(finished.json()).toEqual({
      status: "delivered",
      account_id: "acct-finish",
      finished: true,
    });
    expect(finished.json()).not.toHaveProperty("agent_session_token");
    expect(finished.json()).not.toHaveProperty("handoff_url");

    // Ordinary agent session tokens and unauthenticated install initiators are
    // denied on /handoff; only the broker inside the owning web session tab
    // (owning web cookie + install-scoped handoff_capability) can retrieve it.
    const agentHandoff = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${setup_code}/handoff`,
      headers: {
        authorization: `Bearer ${agentToken}`,
        "x-handoff-capability": handoff_capability,
      },
    });
    expect(agentHandoff.statusCode).toBe(401);

    const initiatorOnlyHandoff = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${setup_code}/handoff`,
      headers: { "x-handoff-capability": handoff_capability },
    });
    expect(initiatorOnlyHandoff.statusCode).toBe(401);

    const brokerHandoff = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${setup_code}/handoff`,
      headers: { cookie, "x-handoff-capability": handoff_capability },
    });
    expect(brokerHandoff.statusCode).toBe(200);
    expect(brokerHandoff.json()).toEqual({ handoff_url: finishBody.handoff_url });
  });

  it("reports a Finish pressed before the first poll alongside the token", async () => {
    const initiate = await app.inject({
      method: "POST",
      url: "/v1/mcp/install/initiate",
      headers: JSON_HEADERS,
      payload: {},
    });
    const { setup_code } = initiate.json() as { setup_code: string };
    const cookie = await makeWebSession(deps, "acct-fast");
    await deps.pairingTokenStore.claim(setup_code, "acct-fast", "agent_raw", new Date());
    const finish = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${setup_code}/finish`,
      headers: { cookie },
    });
    expect(finish.statusCode).toBe(200);

    const status = await app.inject({
      method: "GET",
      url: `/v1/mcp/install/${setup_code}/status`,
    });
    expect(status.json()).toMatchObject({
      status: "claimed",
      agent_session_token: "agent_raw",
      finished: true,
    });
  });

  it("answers Finish for an unknown setup code with not_found", async () => {
    const cookie = await makeWebSession(deps, "acct-unknown");
    const finish = await app.inject({
      method: "POST",
      url: "/v1/mcp/install/nope/finish",
      headers: { cookie },
    });
    expect(finish.statusCode).toBe(404);
  });

  it("install/status returns the bound account_id", async () => {
    const issue = await app.inject({ method: "POST", url: "/v1/install" });
    const { machine_token } = issue.json() as { machine_token: string };

    const beforeBind = await app.inject({
      method: "GET",
      url: "/v1/install/status",
      headers: { "x-machine-token": machine_token },
    });
    expect(beforeBind.json()).toMatchObject({
      account_id: null,
    });

    await deps.machineTokenStore.markPaired(machine_token, "acct-bound");

    const afterBind = await app.inject({
      method: "GET",
      url: "/v1/install/status",
      headers: { "x-machine-token": machine_token },
    });
    expect(afterBind.json()).toMatchObject({
      account_id: "acct-bound",
    });
  });

  it("persists validated app_name, app_domain, and PNG/WebP app_icon and exposes them on /state across pending, claimed, and delivered", async () => {
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);
    const pngUri = `data:image/png;base64,${pngBytes.toString("base64")}`;
    const webpBytes = Buffer.from([
      0x52, 0x49, 0x46, 0x46, 0x14, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38,
      0x20,
    ]);
    const webpUri = `data:image/webp;base64,${webpBytes.toString("base64")}`;

    const initPng = await app.inject({
      method: "POST",
      url: "/v1/mcp/install/initiate",
      headers: JSON_HEADERS,
      payload: {
        agent_identity: "grunt",
        app_name: "  Grunt  ",
        app_domain: "Grunt.Dev",
        app_icon: pngUri,
      },
    });
    expect(initPng.statusCode).toBe(201);
    const { setup_code } = initPng.json() as { setup_code: string };

    const pendingState = await app.inject({
      method: "GET",
      url: `/v1/mcp/install/${setup_code}/state`,
    });
    expect(pendingState.statusCode).toBe(200);
    expect(pendingState.json()).toEqual({
      status: "pending",
      agent_identity: "grunt",
      app_name: "Grunt",
      app_domain: "grunt.dev",
      app_icon: pngUri,
    });

    await deps.pairingTokenStore.claim(setup_code, "acct-brand", "agent_brand_tok", new Date());
    const claimedState = await app.inject({
      method: "GET",
      url: `/v1/mcp/install/${setup_code}/state`,
    });
    expect(claimedState.statusCode).toBe(200);
    expect(claimedState.json()).toEqual({
      status: "claimed",
      agent_identity: "grunt",
      app_name: "Grunt",
      app_domain: "grunt.dev",
      app_icon: pngUri,
    });

    // Deliver the one-time token via /status, then verify /state keeps branding on delivered.
    const statusRes = await app.inject({
      method: "GET",
      url: `/v1/mcp/install/${setup_code}/status`,
    });
    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.json().status).toBe("claimed");

    const deliveredState = await app.inject({
      method: "GET",
      url: `/v1/mcp/install/${setup_code}/state`,
    });
    expect(deliveredState.statusCode).toBe(200);
    expect(deliveredState.json()).toEqual({
      status: "delivered",
      agent_identity: "grunt",
      app_name: "Grunt",
      app_domain: "grunt.dev",
      app_icon: pngUri,
    });

    // WebP icon is also accepted and returned intact.
    const initWebp = await app.inject({
      method: "POST",
      url: "/v1/mcp/install/initiate",
      headers: JSON_HEADERS,
      payload: {
        agent_identity: "acme-agent",
        app_name: "Acme Agent",
        app_icon: webpUri,
      },
    });
    expect(initWebp.statusCode).toBe(201);
    const webpCode = (initWebp.json() as { setup_code: string }).setup_code;
    const webpState = await app.inject({
      method: "GET",
      url: `/v1/mcp/install/${webpCode}/state`,
    });
    expect(webpState.json()).toEqual({
      status: "pending",
      agent_identity: "acme-agent",
      app_name: "Acme Agent",
      app_domain: null,
      app_icon: webpUri,
    });
  });

  it("rejects malformed app_name, non-public app_domain, and unsafe or oversized app_icon with 400 invalid_request", async () => {
    const oversizedPng = Buffer.alloc(32_769);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(oversizedPng);
    const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    const validWebp = Buffer.from([
      0x52, 0x49, 0x46, 0x46, 0x04, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
    ]);

    const invalidPayloads: Array<Record<string, unknown>> = [
      { app_name: "" },
      { app_name: "   " },
      { app_name: "a".repeat(41) },
      { app_name: "Bad\nName" },
      { app_name: "Bad\u0000Name" },
      { app_name: "Acme\u0085Tools" },
      { app_name: "Acme\u009fTools" },
      { app_domain: "localhost" },
      { app_domain: "localhost.com" },
      { app_domain: "127.0.0.1" },
      { app_domain: "192.168.1.10" },
      { app_domain: "[::1]" },
      { app_domain: "https://grunt.dev" },
      { app_domain: "grunt.dev/icon.png" },
      { app_domain: "grunt.dev:443" },
      { app_domain: "grunt.local" },
      { app_domain: "service.internal" },
      { app_domain: "grunt" },
      { app_icon: "https://evil.example/pixel.png" },
      {
        app_icon: `data:image/svg+xml;base64,${Buffer.from("<svg onload=alert(1)/>").toString("base64")}`,
      },
      {
        app_icon: `data:text/html;base64,${Buffer.from("<script>alert(1)</script>").toString("base64")}`,
      },
      { app_icon: `data:image/png;base64,${oversizedPng.toString("base64")}` },
      // Spoofed magic bytes (HTML bytes labeled PNG, PNG bytes labeled WebP, WebP bytes labeled PNG)
      {
        app_icon: `data:image/png;base64,${Buffer.from("<svg></svg>").toString("base64")}`,
      },
      { app_icon: `data:image/webp;base64,${validPng.toString("base64")}` },
      { app_icon: `data:image/png;base64,${validWebp.toString("base64")}` },
    ];

    for (const payload of invalidPayloads) {
      const res = await app.inject({
        method: "POST",
        url: "/v1/mcp/install/initiate",
        headers: JSON_HEADERS,
        payload,
      });
      expect(res.statusCode, `expected 400 for ${JSON.stringify(payload).slice(0, 80)}`).toBe(400);
      expect(res.json()).toMatchObject({ error: "invalid_request" });
    }

    // Legacy agent_identity/target callers containing C1 control chars stay accepted at /initiate
    // (the web client filters control chars when resolving display branding).
    for (const legacyPayload of [
      { agent_identity: "Acme\u0085Tools" },
      { target: "Acme\u0085Tools" },
    ]) {
      const legacyRes = await app.inject({
        method: "POST",
        url: "/v1/mcp/install/initiate",
        headers: JSON_HEADERS,
        payload: legacyPayload,
      });
      expect(legacyRes.statusCode).toBe(201);
    }
  });
});
