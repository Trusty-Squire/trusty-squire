// End-to-end vault flows the product depends on.
//
// E2E #1 — "install → signup → vault" data path:
//   The bot, after a successful signup, POSTs the captured credential
//   to /v1/vault/credentials with its account-bound agent_session_token.
//   The user then reads /v1/vault/credentials from the web app with
//   their web session cookie and sees the credential. Both directions
//   of the read (agent + web) must work — the agent reads to dedupe a
//   future signup; the human reads to see / reveal the key.
//
// E2E #2 — vault persistence across web sessions:
//   The user signs out (web session destroyed), signs back in (new
//   web session), and the vault still contains the previously captured
//   credentials. This is the "is the vault actually persistent or did
//   it just hide" test.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { issueAgentSession } from "../auth/agent.js";
import { issueSession, signSessionJwt, SESSION_COOKIE_NAME } from "../auth/session.js";
import { buildInMemoryDeps, type ApiDeps } from "../services/deps.js";
import { buildServer } from "../server.js";
import { createFetchApprovalTestSigner, type FetchApprovalTestSigner } from "./fetch-approval-helper.js";

const SESSION_SECRET = "dev-test-secret-do-not-use-anywhere-else";

interface Harness {
  server: FastifyInstance;
  deps: ApiDeps;
  signer: FetchApprovalTestSigner;
}

async function setup(): Promise<Harness> {
  const signer = await createFetchApprovalTestSigner();
  const deps = buildInMemoryDeps({
    sessionSecret: SESSION_SECRET,
  });
  const server = await buildServer({ deps, vouchVerifier: signer.vouchVerifier });
  return { server, deps, signer };
}

// Mint a web session for `accountId` and return the cookie string the
// fastify.inject() call needs to send, plus the jti (for revocation
// in the sign-out test).
async function makeWebSession(
  deps: ApiDeps,
  accountId: string,
): Promise<{ cookie: string; jti: string }> {
  const { record, jwt } = issueSession({
    account_id: accountId,
    ip: null,
    user_agent: null,
    now: new Date(),
  });
  const token = signSessionJwt(jwt, SESSION_SECRET);
  const cookie = `${SESSION_COOKIE_NAME}=${token}`;
  await deps.sessionStore.insert(record);
  return { cookie, jti: record.jwt_id };
}

// Mint an agent-session bearer token for `accountId` and return the raw
// value to put in an Authorization header.
async function makeAgentToken(deps: ApiDeps, accountId: string): Promise<string> {
  const { raw_token, record } = issueAgentSession({
    account_id: accountId,
    agent_identity: "claude-code",
    agent_version: "e2e-test",
    now: new Date(),
  });
  await deps.agentSessionStore.insert(record);
  return raw_token;
}

describe("E2E #1 — install → signup → vault data path", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await setup();
  });
  afterEach(async () => {
    await h.server.close();
  });

  it("bot writes a Resend key via agent auth; web AND agent reads both surface it", async () => {
    // Set up: an account exists (the install handshake's /claim step
    // creates it; we shortcut that by creating it directly).
    const account = await h.deps.accountStore.createAccount("user@example.test", "Test User");
    const agentToken = await makeAgentToken(h.deps, account.id);
    const { cookie: webCookie } = await makeWebSession(h.deps, account.id);

    // ── The bot stores the key it captured during signup ───────
    // This mirrors what apps/mcp/src/tools/provision-any.ts does on a
    // successful Resend signup — POST /v1/vault/credentials with the
    // bot's agent_session_token, the captured value, and the env-var
    // suggestion the LLM should surface.
    const captured = "re_FAKE_TEST_KEY_BUT_VALID_SHAPE_xxxxx";
    const storeRes = await h.server.inject({
      method: "POST",
      url: "/v1/vault/credentials",
      headers: {
        authorization: `Bearer ${agentToken}`,
        "content-type": "application/json",
      },
      payload: {
        service: "Resend",
        value: captured,
        env_var_suggestion: "RESEND_API_KEY",
        type: "api_key",
      },
    });
    expect(storeRes.statusCode).toBe(201);
    const stored = storeRes.json() as { reference: string; field_names: string[] };
    expect(stored.reference).toMatch(/^vault:\/\//);
    expect(stored.field_names).toEqual(["value"]);

    // ── The web user reads their vault and sees the new key ────
    const webList = await h.server.inject({
      method: "GET",
      url: "/v1/vault/credentials",
      headers: { cookie: webCookie },
    });
    expect(webList.statusCode).toBe(200);
    const webBody = webList.json() as { credentials: Array<Record<string, unknown>> };
    expect(webBody.credentials).toHaveLength(1);
    expect(webBody.credentials[0]).toMatchObject({
      service: "Resend",
      key_name: "RESEND_API_KEY",
      type: "api_key",
      reference: stored.reference,
    });

    // ── The agent reads its own vault and also sees the new key ─
    // This is the "agent dedupes a future signup by listing what's
    // already there" path — list_credentials in the MCP server.
    const agentList = await h.server.inject({
      method: "GET",
      url: "/v1/vault/credentials",
      headers: { authorization: `Bearer ${agentToken}` },
    });
    expect(agentList.statusCode).toBe(200);
    const agentBody = agentList.json() as { credentials: Array<Record<string, unknown>> };
    expect(agentBody.credentials).toHaveLength(1);
    expect(agentBody.credentials[0]).toMatchObject({
      service: "Resend",
      reference: stored.reference,
    });

    // ── Legacy cookie-only /reveal is retired (410 Gone) ─────
    const credId = webBody.credentials[0]?.id as string;
    const retiredReveal = await h.server.inject({
      method: "POST",
      url: `/v1/vault/credentials/${encodeURIComponent(credId)}/reveal`,
      headers: { cookie: webCookie },
    });
    expect(retiredReveal.statusCode).toBe(410);
    expect(retiredReveal.json()).toEqual({
      error: "reveal_requires_vouchflow_approval",
      use: "/v1/vault/fetch-approvals",
    });

    // ── The web user reveals the secret via Vouchflow fetch-approval ─
    const revealedFields = await h.signer.revealViaFetchApproval(
      h.server,
      webCookie,
      stored.reference,
    );
    expect(revealedFields.value).toBe(captured);
  });

  it("a different account's web session sees an empty vault", async () => {
    // Tenant isolation: the bot from account A cannot leak into
    // account B's vault view.
    const accountA = await h.deps.accountStore.createAccount("a@example.test", "A");
    const accountB = await h.deps.accountStore.createAccount("b@example.test", "B");
    const tokenA = await makeAgentToken(h.deps, accountA.id);
    const { cookie: cookieB } = await makeWebSession(h.deps, accountB.id);

    await h.server.inject({
      method: "POST",
      url: "/v1/vault/credentials",
      headers: {
        authorization: `Bearer ${tokenA}`,
        "content-type": "application/json",
      },
      payload: { service: "Resend", value: "re_account_A_secret", type: "api_key" },
    });

    const listB = await h.server.inject({
      method: "GET",
      url: "/v1/vault/credentials",
      headers: { cookie: cookieB },
    });
    expect(listB.statusCode).toBe(200);
    const bodyB = listB.json() as { credentials: unknown[] };
    expect(bodyB.credentials).toHaveLength(0);
  });

  it("reports another entry with an identical field while preserving stores and rotations", async () => {
    const account = await h.deps.accountStore.createAccount("duplicate@example.test", "Duplicate");
    const other = await h.deps.accountStore.createAccount("other@example.test", "Other");
    const token = await makeAgentToken(h.deps, account.id);
    const otherToken = await makeAgentToken(h.deps, other.id);
    const save = async (bearer: string, payload: Record<string, unknown>) =>
      h.server.inject({
        method: "POST",
        url: "/v1/vault/credentials",
        headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
        payload,
      });

    const original = (
      await save(token, {
        service: "Openrouter",
        fields: { api_key: "shared-test-value", other: "original-only" },
      })
    ).json() as { reference: string; duplicate_of?: unknown };
    expect(original.duplicate_of).toBeUndefined();

    const sameSlotResponse = await save(token, {
      service: "Openrouter",
      fields: { api_key: "shared-test-value", other: "original-only" },
    });
    expect(sameSlotResponse.statusCode).toBe(409);
    expect(sameSlotResponse.json()).toMatchObject({
      error: "credential_already_exists",
      service: "Openrouter",
      label: "default",
    });

    const distinct = (await save(token, { service: "Distinct", value: "different-value" })).json();
    expect(distinct.duplicate_of).toBeUndefined();

    const crossAccount = (
      await save(otherToken, {
        service: "Other account",
        value: "shared-test-value",
      })
    ).json();
    expect(crossAccount.duplicate_of).toBeUndefined();

    const copyResponse = await save(token, {
      service: "Beeline agents",
      value: "shared-test-value",
    });
    expect(copyResponse.statusCode).toBe(201);
    const copy = copyResponse.json() as {
      reference: string;
      duplicate_of: Array<{ service: string; label: string; reference: string }>;
      hint: string;
    };
    expect(copy.reference).not.toBe(original.reference);
    expect(copy.duplicate_of).toEqual([
      { service: "Openrouter", label: "default", reference: original.reference },
    ]);
    expect(copy.hint).toContain("grant_app_access");
    expect(copy.hint).toContain("use_credential");
    expect(JSON.stringify(copy)).not.toContain("shared-test-value");

    const distinctLabel = await save(token, {
      service: "Openrouter",
      label: "rotated",
      value: "new-value",
    });
    expect(distinctLabel.statusCode).toBe(201);
    const createdDistinct = distinctLabel.json() as {
      reference: string;
      updated: boolean;
      duplicate_of?: unknown;
    };
    expect(createdDistinct.reference).not.toBe(original.reference);
    expect(createdDistinct.updated).toBe(false);
    expect(createdDistinct.duplicate_of).toBeUndefined();

    const lookup = vi
      .spyOn(h.deps.credentialStore, "listByAccount")
      .mockRejectedValueOnce(new Error("candidate list unavailable"));
    const stillStored = await save(token, { service: "Advisory failure", value: "new-value" });
    expect(stillStored.statusCode).toBe(201);
    expect(stillStored.json()).not.toHaveProperty("duplicate_of");
    lookup.mockRestore();
  });

  it("ignores shared login identifiers but reports a shared password", async () => {
    const account = await h.deps.accountStore.createAccount("logins@example.test", "Logins");
    const token = await makeAgentToken(h.deps, account.id);
    const save = async (service: string, fields: Record<string, string>) =>
      h.server.inject({
        method: "POST",
        url: "/v1/vault/credentials",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        payload: { service, fields },
      });

    const first = (
      await save("Login A", {
        email: "shared@example.test",
        password: "first-password-123",
      })
    ).json() as { reference: string };
    const second = await save("Login B", {
      username: "shared@example.test",
      password: "second-password-456",
    });
    expect(second.statusCode).toBe(201);
    expect(second.json()).not.toHaveProperty("duplicate_of");

    const matchingPassword = await save("Login B (shared)", {
      email: "shared@example.test",
      password: "first-password-123",
    });
    expect(matchingPassword.statusCode).toBe(201);
    expect(matchingPassword.json().duplicate_of).toEqual([
      { service: "Login A", label: "default", reference: first.reference },
    ]);

    const shortSecret = await save("Login C", { password: "short" });
    expect(shortSecret.json()).not.toHaveProperty("duplicate_of");
    const sameShortSecret = await save("Login D", { password: "short" });
    expect(sameShortSecret.json()).not.toHaveProperty("duplicate_of");
  });
});

describe("E2E #2 — vault persistence across web sessions", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await setup();
  });
  afterEach(async () => {
    await h.server.close();
  });

  it("credentials persist after sign-out and sign-back-in", async () => {
    const account = await h.deps.accountStore.createAccount("user@example.test", "Test");
    const agentToken = await makeAgentToken(h.deps, account.id);

    // First session: store a credential.
    const { cookie: firstCookie, jti: firstJti } = await makeWebSession(h.deps, account.id);
    await h.server.inject({
      method: "POST",
      url: "/v1/vault/credentials",
      headers: {
        authorization: `Bearer ${agentToken}`,
        "content-type": "application/json",
      },
      payload: { service: "Resend", value: "re_pre_signout_value", type: "api_key" },
    });

    const firstList = await h.server.inject({
      method: "GET",
      url: "/v1/vault/credentials",
      headers: { cookie: firstCookie },
    });
    expect(firstList.statusCode).toBe(200);
    expect((firstList.json() as { credentials: unknown[] }).credentials).toHaveLength(1);

    // Sign out: revoke the first session by its jti — modelling the
    // user clicking "sign out." After this, the first cookie is dead.
    await h.deps.sessionStore.revoke(firstJti, "user_signout");

    // Stale cookie now fails.
    const staleList = await h.server.inject({
      method: "GET",
      url: "/v1/vault/credentials",
      headers: { cookie: firstCookie },
    });
    expect(staleList.statusCode).toBe(401);

    // Sign back in: a fresh web session for the same account.
    const { cookie: secondCookie } = await makeWebSession(h.deps, account.id);

    // The vault still has the credential — persistence verified.
    const secondList = await h.server.inject({
      method: "GET",
      url: "/v1/vault/credentials",
      headers: { cookie: secondCookie },
    });
    expect(secondList.statusCode).toBe(200);
    const body = secondList.json() as { credentials: Array<Record<string, unknown>> };
    expect(body.credentials).toHaveLength(1);
    expect(body.credentials[0]).toMatchObject({
      service: "Resend",
      type: "api_key",
    });

    // And the passkey-approved reveal still works post-resignin — proves the
    // encrypted blob + KEK survived, not just the metadata row.
    const credRef = body.credentials[0]?.reference as string;
    const revealed = await h.signer.revealViaFetchApproval(h.server, secondCookie, credRef);
    expect(revealed.value).toBe("re_pre_signout_value");
  });
});
