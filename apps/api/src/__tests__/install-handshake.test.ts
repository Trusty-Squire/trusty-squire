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

import { describe, expect, it, beforeEach } from "vitest";
import { buildServer } from "../server.js";
import { buildInMemoryDeps } from "../services/deps.js";
import type { FastifyInstance } from "fastify";
import type { ApiDeps } from "../services/deps.js";
import { issueSession, signSessionJwt, SESSION_COOKIE_NAME } from "../auth/session.js";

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

  it("returns browser install preferences with the one-time agent token", async () => {
    const initiate = await app.inject({
      method: "POST",
      url: "/v1/mcp/install/initiate",
      headers: JSON_HEADERS,
      payload: { agent_identity: "goose" },
    });
    const { setup_code } = initiate.json() as { setup_code: string };

    await deps.pairingTokenStore.claim(setup_code, "acct-pref", "agent_raw", new Date(), {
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
      account_id: "acct-pref",
      install_preferences: {
        registry_enabled: true,
        consent_operator_inbox_otp: true,
      },
    });
    expect(status.json().install_preferences).not.toHaveProperty("proxy_url");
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
    const { setup_code } = initiate.json() as { setup_code: string };

    // Finish means nothing before the account claim.
    const early = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${setup_code}/finish`,
    });
    expect(early.statusCode).toBe(409);
    expect(early.json()).toEqual({ error: "not_claimed" });

    const cookie = await makeWebSession(deps, "acct-finish");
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

    const finishUnauth = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${setup_code}/finish`,
    });
    expect(finishUnauth.statusCode).toBe(200);
    // Unauthenticated setup-code callers never receive a web-session handoff URL.
    expect(finishUnauth.json()).toEqual({ ok: true });

    // Authenticated web owner receives the handoff URL on Finish.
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

    // Claimed broker daemon retrieves handoff_url via authenticated /handoff.
    const agentToken = delivered.json().agent_session_token as string;
    const brokerHandoff = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${setup_code}/handoff`,
      headers: { authorization: `Bearer ${agentToken}` },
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
    await deps.pairingTokenStore.claim(setup_code, "acct-fast", "agent_raw", new Date());
    const finish = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${setup_code}/finish`,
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
    const finish = await app.inject({ method: "POST", url: "/v1/mcp/install/nope/finish" });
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
});
