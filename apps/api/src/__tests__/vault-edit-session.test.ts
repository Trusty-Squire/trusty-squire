import type { FastifyInstance } from "fastify";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { VAULT_AUDIT_TYPES } from "@trusty-squire/vault";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { issueAgentSession } from "../auth/agent.js";
import { issueSession, SESSION_COOKIE_NAME, signSessionJwt } from "../auth/session.js";
import { buildServer } from "../server.js";
import { EDIT_TOKEN_TTL_MS } from "../services/credential-edit-token.js";
import { buildInMemoryDeps, type ApiDeps } from "../services/deps.js";
import {
  CREDENTIAL_FETCH_VOUCH_CONTEXT,
  createVouchMandateVerifier,
  type VouchMandateVerifier,
} from "../services/vouch-mandate.js";

const SESSION_SECRET = "vault-edit-session-test-secret";
const AUDIENCE = "vault-edit-session-customer";
const OWNER_DEVICE_TOKEN = "dev_owner_edit_session";
const OWNER_SIGNING_DEVICE_ID = "sdev_owner_edit_faceid";

type SigningKey = Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];

describe("single-ceremony edit_token and unified PATCH /v1/vault/credentials/:id", () => {
  let server: FastifyInstance;
  let deps: ApiDeps;
  let nowMs: number;
  let signingKey: SigningKey;
  let vouchVerifier: VouchMandateVerifier;
  let accountId: string;
  let cookie: string;

  beforeEach(async () => {
    nowMs = Date.parse("2026-10-01T12:00:00.000Z");
    vi.stubEnv("VOUCHFLOW_CUSTOMER_ID", AUDIENCE);
    const keys = await generateKeyPair("ES256");
    signingKey = keys.privateKey;
    const publicJwk = await exportJWK(keys.publicKey);
    publicJwk.kid = "vault-edit-test-key";
    deps = buildInMemoryDeps({ sessionSecret: SESSION_SECRET, now: () => new Date(nowMs) });
    vouchVerifier = createVouchMandateVerifier(
      async () => Response.json({ keys: [publicJwk] }),
      "https://vouchflow.test",
    );
    server = await buildServer({ deps, vouchVerifier });
    const account = await deps.accountStore.createAccount("editor@example.test", "Editor");
    accountId = account.id;
    cookie = await makeWebCookie(accountId);
    const reg = await server.inject({
      method: "POST",
      url: "/v1/vouchflow/devices",
      headers: { cookie, "content-type": "application/json" },
      payload: { device_token: OWNER_DEVICE_TOKEN },
    });
    expect(reg.statusCode).toBe(204);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await server.close();
  });

  async function makeWebCookie(account: string): Promise<string> {
    const { record, jwt } = issueSession({
      account_id: account,
      ip: null,
      user_agent: null,
      now: new Date(nowMs),
    });
    await deps.sessionStore.insert(record);
    return `${SESSION_COOKIE_NAME}=${signSessionJwt(jwt, SESSION_SECRET)}`;
  }

  async function makeAgentToken(account: string): Promise<string> {
    const session = issueAgentSession({
      account_id: account,
      agent_identity: "codex",
      agent_version: "test",
      now: new Date(nowMs),
    });
    await deps.agentSessionStore.insert(session.record);
    return session.raw_token;
  }

  async function createCred(
    webCookie: string,
    payload: Record<string, unknown>,
  ): Promise<{ id: string; reference: string }> {
    const res = await server.inject({
      method: "POST",
      url: "/v1/vault/credentials/manual",
      headers: { cookie: webCookie, "content-type": "application/json" },
      payload,
    });
    expect(res.statusCode).toBe(201);
    const reference = (res.json() as { reference: string }).reference;
    const list = await server.inject({
      method: "GET",
      url: "/v1/vault/credentials",
      headers: { cookie: webCookie },
    });
    const creds = (list.json() as { credentials: Array<{ id: string; reference: string }> })
      .credentials;
    return creds.find((c) => c.reference === reference)!;
  }

  async function completeFetchApproval(
    authHeader: { cookie: string } | { authorization: string },
    reference: string,
    deviceToken = OWNER_DEVICE_TOKEN,
    signingDeviceId = OWNER_SIGNING_DEVICE_ID,
  ): Promise<{ approvalId: string; fields: Record<string, string>; editToken?: string }> {
    const created = await server.inject({
      method: "POST",
      url: "/v1/vault/fetch-approvals",
      headers: { ...authHeader, "content-type": "application/json" },
      payload: { reference, reason: "Edit credential" },
    });
    expect([200, 201]).toContain(created.statusCode);
    const approvalId = (created.json() as { approval_id: string }).approval_id;

    const ceremonyRes = await server.inject({
      method: "GET",
      url: `/v1/vault/fetch-approvals/${encodeURIComponent(approvalId)}/ceremony`,
    });
    expect(ceremonyRes.statusCode).toBe(200);
    const { payload_sha256 } = ceremonyRes.json() as { payload_sha256: string };

    const jws = await new SignJWT({
      context: CREDENTIAL_FETCH_VOUCH_CONTEXT,
      payload_sha256,
      confidence: "low",
      mandate_id: `mandate_${approvalId}`,
      device_token: deviceToken,
      signing_device_id: signingDeviceId,
    })
      .setProtectedHeader({ alg: "ES256", kid: "vault-edit-test-key" })
      .setIssuer("https://vouchflow.dev")
      .setAudience(AUDIENCE)
      .setIssuedAt()
      .setExpirationTime("10m")
      .sign(signingKey);

    const approveRes = await server.inject({
      method: "POST",
      url: `/v1/vault/fetch-approvals/${encodeURIComponent(approvalId)}/approve`,
      headers: { "content-type": "application/json" },
      payload: { jws },
    });
    expect(approveRes.statusCode).toBe(200);

    const consumed = await server.inject({
      method: "GET",
      url: `/v1/vault/fetch-approvals/${encodeURIComponent(approvalId)}`,
      headers: authHeader,
    });
    expect(consumed.statusCode).toBe(200);
    const body = consumed.json() as {
      fields: Record<string, string>;
      edit_token?: string;
    };
    return {
      approvalId,
      fields: body.fields,
      ...(body.edit_token !== undefined ? { editToken: body.edit_token } : {}),
    };
  }

  it("mints edit_token on web fetch-approval claim, commits fields + metadata in one PATCH, audits signingDeviceId, and consumes token", async () => {
    const cred = await createCred(cookie, {
      service: "lulu.com",
      fields: { username: "ops@whitejade.xyz", password: "old-password" },
      observed_hosts: ["lulu.com"],
    });

    const opened = await completeFetchApproval({ cookie }, cred.reference);
    expect(opened.fields).toEqual({
      username: "ops@whitejade.xyz",
      password: "old-password",
    });
    expect(opened.editToken).toMatch(/^cet1\./);

    const patch = await server.inject({
      method: "PATCH",
      url: `/v1/vault/credentials/${cred.id}`,
      headers: { cookie, "content-type": "application/json" },
      payload: {
        edit_token: opened.editToken,
        label: "prod",
        allowed_hosts: ["lulu.com", "api.lulu.com"],
        fields: {
          username: "ops@whitejade.xyz",
          client_key: "lulu_live_9a4f8c21",
        },
      },
    });
    expect(patch.statusCode).toBe(200);
    const patchBody = patch.json() as {
      rotated_at: string;
      label: string;
      allowed_hosts: string[];
      field_names: string[];
    };
    expect(typeof patchBody.rotated_at).toBe("string");
    expect(patchBody.label).toBe("prod");
    expect(patchBody.allowed_hosts).toEqual(["lulu.com", "api.lulu.com"]);
    expect(patchBody.field_names).toEqual(["username", "client_key"]);

    // Verify stored credential + decrypted fields reflect both edits.
    const stored = await deps.credentialStore.findActive(cred.reference);
    expect(stored?.label).toBe("prod");
    expect(stored?.allowed_hosts).toEqual(["lulu.com", "api.lulu.com"]);
    expect(stored?.field_names).toEqual(["username", "client_key"]);

    const revealedAfter = await completeFetchApproval({ cookie }, cred.reference);
    expect(revealedAfter.fields).toEqual({
      username: "ops@whitejade.xyz",
      client_key: "lulu_live_9a4f8c21",
    });

    // Single attributed Activity audit row carries signingDeviceId, approvalId, and updated label.
    const audits = await deps.vaultAuditStore.list(accountId, { reference: cred.reference });
    const rotatedAudit = audits.find(
      (e) =>
        e.type === VAULT_AUDIT_TYPES.rotated && e.payload.approval_id === opened.approvalId,
    );
    expect(rotatedAudit).toBeDefined();
    expect(rotatedAudit?.payload.signing_device_id).toBe(OWNER_SIGNING_DEVICE_ID);
    expect(rotatedAudit?.payload.label).toBe("prod");
    expect(rotatedAudit?.payload.service).toBe("lulu.com");

    // Reusing the same edit_token fails with 409 edit_token_consumed.
    const replay = await server.inject({
      method: "PATCH",
      url: `/v1/vault/credentials/${cred.id}`,
      headers: { cookie, "content-type": "application/json" },
      payload: {
        edit_token: opened.editToken,
        label: "staging",
      },
    });
    expect(replay.statusCode).toBe(409);
    expect(replay.json()).toEqual({ error: "edit_token_consumed" });
  });

  it("does not mint edit_token for agent fetch-approval claims", async () => {
    const cred = await createCred(cookie, {
      service: "OpenAI",
      value: "sk-agent-test",
    });
    const agentToken = await makeAgentToken(accountId);
    const opened = await completeFetchApproval(
      { authorization: `Bearer ${agentToken}` },
      cred.reference,
    );
    expect(opened.fields).toEqual({ value: "sk-agent-test" });
    expect(opened.editToken).toBeUndefined();
  });

  it("rejects metadata modification without edit_token (403 edit_token_required) and leaves credential unchanged", async () => {
    const cred = await createCred(cookie, {
      service: "Stripe",
      value: "sk_live_initial",
      observed_hosts: ["api.stripe.com"],
    });

    const res = await server.inject({
      method: "PATCH",
      url: `/v1/vault/credentials/${cred.id}`,
      headers: { cookie, "content-type": "application/json" },
      payload: {
        label: "tampered",
        allowed_hosts: ["evil.example.com"],
        fields: { value: "sk_live_tampered" },
      },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: "edit_token_required" });

    const stored = await deps.credentialStore.findActive(cred.reference);
    expect(stored?.label).toBe("default");
    expect(stored?.allowed_hosts).toEqual(["api.stripe.com"]);
    const revealed = await completeFetchApproval({ cookie }, cred.reference);
    expect(revealed.fields).toEqual({ value: "sk_live_initial" });
  });

  it("rejects edit_token from another credential, another account, tampered token, or expired token with 401 edit_token_invalid", async () => {
    const credA = await createCred(cookie, { service: "ServiceA", value: "secret-a" });
    const credB = await createCred(cookie, { service: "ServiceB", value: "secret-b" });

    const openedA = await completeFetchApproval({ cookie }, credA.reference);
    expect(openedA.editToken).toBeDefined();

    // 1. Token minted for credA used on credB.
    const wrongCred = await server.inject({
      method: "PATCH",
      url: `/v1/vault/credentials/${credB.id}`,
      headers: { cookie, "content-type": "application/json" },
      payload: { edit_token: openedA.editToken, label: "hijack" },
    });
    expect(wrongCred.statusCode).toBe(401);
    expect(wrongCred.json()).toEqual({ error: "edit_token_invalid" });

    // 2. Account B uses Account A's token on Account B's own credential.
    const otherAccount = await deps.accountStore.createAccount("other@example.test", "Other");
    const otherCookie = await makeWebCookie(otherAccount.id);
    const otherCred = await createCred(otherCookie, { service: "OtherSvc", value: "secret-o" });
    const wrongAccount = await server.inject({
      method: "PATCH",
      url: `/v1/vault/credentials/${otherCred.id}`,
      headers: { cookie: otherCookie, "content-type": "application/json" },
      payload: { edit_token: openedA.editToken, label: "cross-account" },
    });
    expect(wrongAccount.statusCode).toBe(401);
    expect(wrongAccount.json()).toEqual({ error: "edit_token_invalid" });

    // 3. Tampered token.
    const tampered = await server.inject({
      method: "PATCH",
      url: `/v1/vault/credentials/${credA.id}`,
      headers: { cookie, "content-type": "application/json" },
      payload: { edit_token: `${openedA.editToken!.slice(0, -4)}AAAA`, label: "tamper" },
    });
    expect(tampered.statusCode).toBe(401);
    expect(tampered.json()).toEqual({ error: "edit_token_invalid" });

    // 4. Expired token (advance past 10m TTL).
    nowMs += EDIT_TOKEN_TTL_MS + 1000;
    const expired = await server.inject({
      method: "PATCH",
      url: `/v1/vault/credentials/${credA.id}`,
      headers: { cookie, "content-type": "application/json" },
      payload: { edit_token: openedA.editToken, label: "late" },
    });
    expect(expired.statusCode).toBe(401);
    expect(expired.json()).toEqual({ error: "edit_token_invalid" });
  });

  it("leaves edit_token unconsumed and writes nothing on 400 invalid host or 409 label conflict, allowing retry without re-auth", async () => {
    const cred1 = await createCred(cookie, {
      service: "lulu.com",
      label: "default",
      fields: { username: "a@example.test", password: "pw1" },
      auth_strategy: "username_password",
      login_hosts: ["lulu.com"],
    });
    await createCred(cookie, {
      service: "lulu.com",
      label: "staging",
      fields: { username: "b@example.test", password: "pw2" },
      auth_strategy: "username_password",
      login_hosts: ["lulu.com"],
    });

    const opened = await completeFetchApproval({ cookie }, cred1.reference);

    // 1. Invalid login host -> 400; neither fields nor metadata written; token stays valid.
    const badHost = await server.inject({
      method: "PATCH",
      url: `/v1/vault/credentials/${cred1.id}`,
      headers: { cookie, "content-type": "application/json" },
      payload: {
        edit_token: opened.editToken,
        login_hosts: ["not a valid host"],
        fields: { username: "a@example.test", password: "pw-changed" },
      },
    });
    expect(badHost.statusCode).toBe(400);
    expect(badHost.json()).toEqual({ error: "invalid_login_host" });

    // 2. Colliding label -> 409; neither fields nor metadata written; token stays valid.
    const conflict = await server.inject({
      method: "PATCH",
      url: `/v1/vault/credentials/${cred1.id}`,
      headers: { cookie, "content-type": "application/json" },
      payload: {
        edit_token: opened.editToken,
        label: "staging",
        login_hosts: ["lulu.com"],
        fields: { username: "a@example.test", password: "pw-changed" },
      },
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toEqual({ error: "credential_name_conflict" });

    // 3. Empty fields object -> 400; token stays valid.
    const emptyFields = await server.inject({
      method: "PATCH",
      url: `/v1/vault/credentials/${cred1.id}`,
      headers: { cookie, "content-type": "application/json" },
      payload: {
        edit_token: opened.editToken,
        fields: {},
      },
    });
    expect(emptyFields.statusCode).toBe(400);

    // Verify original fields were NEVER modified by the failed attempts.
    const checkMid = await completeFetchApproval({ cookie }, cred1.reference);
    expect(checkMid.fields).toEqual({ username: "a@example.test", password: "pw1" });

    // 4. Retry with the ORIGINAL edit_token after fixing typo -> 200 without second Face ID!
    const retry = await server.inject({
      method: "PATCH",
      url: `/v1/vault/credentials/${cred1.id}`,
      headers: { cookie, "content-type": "application/json" },
      payload: {
        edit_token: opened.editToken,
        label: "prod",
        login_hosts: ["lulu.com", "account.lulu.com"],
        fields: { username: "a@example.test", password: "pw-changed" },
      },
    });
    expect(retry.statusCode).toBe(200);
    const stored = await deps.credentialStore.findActive(cred1.reference);
    expect(stored?.label).toBe("prod");
    expect(stored?.metadata.login_hosts).toEqual(["lulu.com", "account.lulu.com"]);
  });

  it("preserves backward-compatible field-only PATCH names without edit_token and rejects __proto__", async () => {
    const cred = await createCred(cookie, {
      service: "Anthropic",
      fields: { api_key: "sk-ant-1" },
    });

    const longLegacyName = ` ${"x".repeat(130)} `;
    const patch = await server.inject({
      method: "PATCH",
      url: `/v1/vault/credentials/${cred.id}`,
      headers: { cookie, "content-type": "application/json" },
      payload: { fields: { [longLegacyName]: "sk-ant-2" } },
    });
    expect(patch.statusCode).toBe(200);
    expect(typeof (patch.json() as { rotated_at: string }).rotated_at).toBe("string");

    const revealed = await completeFetchApproval({ cookie }, cred.reference);
    expect(revealed.fields).toEqual({ [longLegacyName]: "sk-ant-2" });

    // Rejects __proto__ explicitly in unified Edit instead of silently dropping it.
    const protoRes = await server.inject({
      method: "PATCH",
      url: `/v1/vault/credentials/${cred.id}`,
      headers: { cookie, "content-type": "application/json" },
      payload: JSON.stringify({
        edit_token: revealed.editToken,
        fields: JSON.parse('{"__proto__":"evil","api_key":"ok"}'),
      }),
    });
    expect([400]).toContain(protoRes.statusCode);
  });

  it("rolls back both fields and metadata if Activity audit fails and allows retry with the same edit_token", async () => {
    const cred = await createCred(cookie, {
      service: "lulu.com",
      label: "default",
      fields: { username: "ops@whitejade.xyz", password: "original-password" },
      observed_hosts: ["lulu.com"],
    });

    const opened = await completeFetchApproval({ cookie }, cred.reference);
    expect(opened.editToken).toBeDefined();

    // Force the Activity audit write to fail during the unified Save.
    const origRecord = deps.vaultAuditStore.record.bind(deps.vaultAuditStore);
    const spy = vi.spyOn(deps.vaultAuditStore, "record").mockImplementationOnce(async () => {
      throw new Error("simulated_audit_outage");
    });

    const failedSave = await server.inject({
      method: "PATCH",
      url: `/v1/vault/credentials/${cred.id}`,
      headers: { cookie, "content-type": "application/json" },
      payload: {
        edit_token: opened.editToken,
        label: "prod",
        allowed_hosts: ["lulu.com", "api.lulu.com"],
        fields: { username: "ops@whitejade.xyz", password: "mutated-password" },
      },
    });
    expect(failedSave.statusCode).toBe(500);
    spy.mockRestore();

    // Original credential MUST remain completely intact (fields, field_names, rotated_at, label, hosts).
    const afterFailure = await deps.credentialStore.findActive(cred.reference);
    expect(afterFailure?.label).toBe("default");
    expect(afterFailure?.allowed_hosts).toEqual(["lulu.com"]);
    expect(afterFailure?.field_names).toEqual(["username", "password"]);
    expect(afterFailure?.rotated_at).toBeNull();

    const checkOriginal = await completeFetchApproval({ cookie }, cred.reference);
    expect(checkOriginal.fields).toEqual({
      username: "ops@whitejade.xyz",
      password: "original-password",
    });

    // The SAME original edit_token remains valid and commits cleanly on retry.
    const retrySave = await server.inject({
      method: "PATCH",
      url: `/v1/vault/credentials/${cred.id}`,
      headers: { cookie, "content-type": "application/json" },
      payload: {
        edit_token: opened.editToken,
        label: "prod",
        allowed_hosts: ["lulu.com", "api.lulu.com"],
        fields: { username: "ops@whitejade.xyz", password: "mutated-password" },
      },
    });
    expect(retrySave.statusCode).toBe(200);
    expect(origRecord).toBeTypeOf("function");

    const afterRetry = await deps.credentialStore.findActive(cred.reference);
    expect(afterRetry?.label).toBe("prod");
    expect(afterRetry?.allowed_hosts).toEqual(["lulu.com", "api.lulu.com"]);
    expect(afterRetry?.rotated_at).not.toBeNull();

    const checkUpdated = await completeFetchApproval({ cookie }, cred.reference);
    expect(checkUpdated.fields).toEqual({
      username: "ops@whitejade.xyz",
      password: "mutated-password",
    });

    const audits = await deps.vaultAuditStore.list(accountId, { reference: cred.reference });
    const editAudit = audits.find(
      (e) => e.type === VAULT_AUDIT_TYPES.rotated && e.payload.approval_id === opened.approvalId,
    );
    expect(editAudit).toBeDefined();
    expect(editAudit?.payload.signing_device_id).toBe(OWNER_SIGNING_DEVICE_ID);
  });

  it("does not erase a newer Save that returned 200 when an overlapping Save fails at Activity write", async () => {
    const cred = await createCred(cookie, {
      service: "lulu.com",
      label: "default",
      fields: { password: "initial-value" },
      observed_hosts: ["lulu.com"],
    });

    const opened1 = await completeFetchApproval({ cookie }, cred.reference);
    const opened2 = await completeFetchApproval({ cookie }, cred.reference);

    const origRecord = deps.vaultAuditStore.record.bind(deps.vaultAuditStore);
    const origFind = deps.credentialStore.findByIdForAccount.bind(deps.credentialStore);
    let rejectFirstAudit!: (err: Error) => void;
    let firstAuditEntered!: () => void;
    const firstAuditReady = new Promise<void>((resolve) => {
      firstAuditEntered = resolve;
    });
    let secondSnapshotEntered!: () => void;
    const secondSnapshotReady = new Promise<void>((resolve) => {
      secondSnapshotEntered = resolve;
    });

    let findCalls = 0;
    const findSpy = vi
      .spyOn(deps.credentialStore, "findByIdForAccount")
      .mockImplementation(async (id, acctId) => {
        const res = await origFind(id, acctId);
        findCalls += 1;
        if (findCalls === 2) {
          secondSnapshotEntered();
        }
        return res;
      });

    let interceptedFirst = false;
    const spy = vi.spyOn(deps.vaultAuditStore, "record").mockImplementation(async (event) => {
      if (!interceptedFirst && event.payload.approval_id === opened1.approvalId) {
        interceptedFirst = true;
        firstAuditEntered();
        return await new Promise<void>((_, reject) => {
          rejectFirstAudit = reject;
        });
      }
      return await origRecord(event);
    });

    // 1. Start Save 1 and pause inside its Activity write.
    const save1Promise = server.inject({
      method: "PATCH",
      url: `/v1/vault/credentials/${cred.id}`,
      headers: { cookie, "content-type": "application/json" },
      payload: {
        edit_token: opened1.editToken,
        label: "save-1-label",
        fields: { password: "save-1-value" },
      },
    });
    await firstAuditReady;

    // 2. Start Save 2 concurrently while Save 1 is paused; wait until Save 2
    //    has read the pre-commit snapshot and queued behind the commit lock.
    const save2Promise = server.inject({
      method: "PATCH",
      url: `/v1/vault/credentials/${cred.id}`,
      headers: { cookie, "content-type": "application/json" },
      payload: {
        edit_token: opened2.editToken,
        label: "save-2-label",
        fields: { password: "save-2-value" },
      },
    });
    await secondSnapshotReady;
    await new Promise((resolve) => setImmediate(resolve));

    // 3. Fail Save 1's paused Activity write -> Save 1 returns 500 and Save 2 commits 200.
    rejectFirstAudit(new Error("simulated_audit_failure_after_overlap"));
    const [save1, save2] = await Promise.all([save1Promise, save2Promise]);
    expect(save1.statusCode).toBe(500);
    expect(save2.statusCode).toBe(200);
    spy.mockRestore();
    findSpy.mockRestore();

    // 4. Save 2's committed value and metadata MUST still be intact, with only Save 2's Activity!
    const stored = await deps.credentialStore.findActive(cred.reference);
    expect(stored?.label).toBe("save-2-label");
    const revealed = await completeFetchApproval({ cookie }, cred.reference);
    expect(revealed.fields).toEqual({ password: "save-2-value" });
    const audits = await deps.vaultAuditStore.list(accountId, { reference: cred.reference });
    const rotations = audits.filter((e) => e.type === VAULT_AUDIT_TYPES.rotated);
    expect(rotations).toHaveLength(1);
    expect(rotations[0]?.payload.approval_id).toBe(opened2.approvalId);
  });

  it("leaves the original credential intact when two overlapping Saves both fail at Activity write", async () => {
    const cred = await createCred(cookie, {
      service: "lulu.com",
      label: "default",
      fields: { password: "initial-value" },
      observed_hosts: ["lulu.com"],
    });

    const opened1 = await completeFetchApproval({ cookie }, cred.reference);
    const opened2 = await completeFetchApproval({ cookie }, cred.reference);

    const origRecord = deps.vaultAuditStore.record.bind(deps.vaultAuditStore);
    const origFind = deps.credentialStore.findByIdForAccount.bind(deps.credentialStore);
    let rejectFirstAudit!: (err: Error) => void;
    let rejectSecondAudit!: (err: Error) => void;
    let firstAuditEntered!: () => void;
    let secondAuditEntered!: () => void;
    let secondSnapshotEntered!: () => void;
    const firstAuditReady = new Promise<void>((resolve) => {
      firstAuditEntered = resolve;
    });
    const secondAuditReady = new Promise<void>((resolve) => {
      secondAuditEntered = resolve;
    });
    const secondSnapshotReady = new Promise<void>((resolve) => {
      secondSnapshotEntered = resolve;
    });

    let findCalls = 0;
    const findSpy = vi
      .spyOn(deps.credentialStore, "findByIdForAccount")
      .mockImplementation(async (id, acctId) => {
        const res = await origFind(id, acctId);
        findCalls += 1;
        if (findCalls === 2) {
          secondSnapshotEntered();
        }
        return res;
      });

    let interceptedFirst = false;
    let interceptedSecond = false;
    const spy = vi.spyOn(deps.vaultAuditStore, "record").mockImplementation(async (event) => {
      if (!interceptedFirst && event.payload.approval_id === opened1.approvalId) {
        interceptedFirst = true;
        firstAuditEntered();
        return await new Promise<void>((_, reject) => {
          rejectFirstAudit = reject;
        });
      }
      if (!interceptedSecond && event.payload.approval_id === opened2.approvalId) {
        interceptedSecond = true;
        secondAuditEntered();
        return await new Promise<void>((_, reject) => {
          rejectSecondAudit = reject;
        });
      }
      return await origRecord(event);
    });

    // 1. Start Save 1 and pause at its Activity write.
    const save1Promise = server.inject({
      method: "PATCH",
      url: `/v1/vault/credentials/${cred.id}`,
      headers: { cookie, "content-type": "application/json" },
      payload: {
        edit_token: opened1.editToken,
        label: "save-1-label",
        fields: { password: "save-1-value" },
      },
    });
    await firstAuditReady;

    // 2. Start Save 2 concurrently while Save 1 is paused and wait until Save 2
    //    has read its snapshot so both Saves overlap.
    const save2Promise = server.inject({
      method: "PATCH",
      url: `/v1/vault/credentials/${cred.id}`,
      headers: { cookie, "content-type": "application/json" },
      payload: {
        edit_token: opened2.editToken,
        label: "save-2-label",
        fields: { password: "save-2-value" },
      },
    });
    await secondSnapshotReady;
    await new Promise((resolve) => setImmediate(resolve));

    // 3. Fail the earlier Save, then fail the later Save once it enters Activity; both return 500.
    rejectFirstAudit(new Error("simulated_audit_failure_1"));
    const save1 = await save1Promise;
    expect(save1.statusCode).toBe(500);

    await secondAuditReady;
    rejectSecondAudit(new Error("simulated_audit_failure_2"));
    const save2 = await save2Promise;
    expect(save2.statusCode).toBe(500);
    spy.mockRestore();
    findSpy.mockRestore();

    // 4. Neither failed Save may remain in the Vault or Activity.
    const stored = await deps.credentialStore.findActive(cred.reference);
    expect(stored?.label).toBe("default");
    expect(stored?.rotated_at).toBeNull();
    const revealed = await completeFetchApproval({ cookie }, cred.reference);
    expect(revealed.fields).toEqual({ password: "initial-value" });
    const audits = await deps.vaultAuditStore.list(accountId, { reference: cred.reference });
    expect(audits.filter((e) => e.type === VAULT_AUDIT_TYPES.rotated)).toHaveLength(0);

    // 5. Retrying with an aborted edit_token succeeds cleanly once Activity recovers.
    const retrySave = await server.inject({
      method: "PATCH",
      url: `/v1/vault/credentials/${cred.id}`,
      headers: { cookie, "content-type": "application/json" },
      payload: {
        edit_token: opened1.editToken,
        label: "retry-label",
        fields: { password: "retry-value" },
      },
    });
    expect(retrySave.statusCode).toBe(200);
    const afterRetry = await completeFetchApproval({ cookie }, cred.reference);
    expect(afterRetry.fields).toEqual({ password: "retry-value" });
  });

  it("leaves no Activity entry and keeps edit_token usable when an overlapping Save is rejected with 409", async () => {
    const cred = await createCred(cookie, {
      service: "lulu.com",
      label: "default",
      fields: { password: "initial-value" },
      observed_hosts: ["lulu.com"],
    });

    const opened1 = await completeFetchApproval({ cookie }, cred.reference);
    const opened2 = await completeFetchApproval({ cookie }, cred.reference);

    const origRecord = deps.vaultAuditStore.record.bind(deps.vaultAuditStore);
    const origFind = deps.credentialStore.findByIdForAccount.bind(deps.credentialStore);

    let firstAuditEntered!: () => void;
    let releaseFirstAudit!: () => void;
    const firstAuditReady = new Promise<void>((resolve) => {
      firstAuditEntered = resolve;
    });
    const firstAuditGate = new Promise<void>((resolve) => {
      releaseFirstAudit = resolve;
    });

    let secondSnapshotEntered!: () => void;
    const secondSnapshotReady = new Promise<void>((resolve) => {
      secondSnapshotEntered = resolve;
    });

    let findCalls = 0;
    const findSpy = vi
      .spyOn(deps.credentialStore, "findByIdForAccount")
      .mockImplementation(async (id, acctId) => {
        const res = await origFind(id, acctId);
        findCalls += 1;
        if (findCalls === 2) {
          secondSnapshotEntered();
        }
        return res;
      });

    let interceptedFirst = false;
    const recordSpy = vi.spyOn(deps.vaultAuditStore, "record").mockImplementation(async (event) => {
      if (!interceptedFirst && event.payload.approval_id === opened1.approvalId) {
        interceptedFirst = true;
        firstAuditEntered();
        await firstAuditGate;
      }
      return await origRecord(event);
    });

    // 1. Start Save 1 and pause at its Activity write.
    const save1Promise = server.inject({
      method: "PATCH",
      url: `/v1/vault/credentials/${cred.id}`,
      headers: { cookie, "content-type": "application/json" },
      payload: {
        edit_token: opened1.editToken,
        label: "save-1-label",
        fields: { password: "save-1-value" },
      },
    });
    await firstAuditReady;

    // 2. Start Save 2 concurrently while Save 1 is in flight and wait until Save 2
    //    has read the pre-commit snapshot so both Saves truly overlap.
    const save2Promise = server.inject({
      method: "PATCH",
      url: `/v1/vault/credentials/${cred.id}`,
      headers: { cookie, "content-type": "application/json" },
      payload: {
        edit_token: opened2.editToken,
        label: "save-2-label",
        fields: { password: "save-2-value" },
      },
    });
    await secondSnapshotReady;
    await new Promise((resolve) => setImmediate(resolve));

    // 3. Resume Save 1 and wait for both overlapping Saves to settle.
    releaseFirstAudit();
    const [save1, save2] = await Promise.all([save1Promise, save2Promise]);
    recordSpy.mockRestore();
    findSpy.mockRestore();

    expect(save1.statusCode).toBe(200);
    expect(save2.statusCode).toBe(409);
    expect((save2.json() as { error: string }).error).toBe("credential_metadata_changed");

    // 4. Vault holds Save 1's edit, and Activity has ONLY Save 1's rotation (zero for rejected Save 2).
    const stored = await deps.credentialStore.findActive(cred.reference);
    expect(stored?.label).toBe("save-1-label");
    const revealed = await completeFetchApproval({ cookie }, cred.reference);
    expect(revealed.fields).toEqual({ password: "save-1-value" });

    const audits = await deps.vaultAuditStore.list(accountId, { reference: cred.reference });
    const rotations = audits.filter((e) => e.type === VAULT_AUDIT_TYPES.rotated);
    expect(rotations).toHaveLength(1);
    expect(rotations[0]?.payload.approval_id).toBe(opened1.approvalId);

    // 5. Rejected Save 2's edit_token remains usable for retry.
    const retrySave2 = await server.inject({
      method: "PATCH",
      url: `/v1/vault/credentials/${cred.id}`,
      headers: { cookie, "content-type": "application/json" },
      payload: {
        edit_token: opened2.editToken,
        label: "save-2-label",
        fields: { password: "save-2-value" },
      },
    });
    expect(retrySave2.statusCode).toBe(200);
    const afterRetry = await completeFetchApproval({ cookie }, cred.reference);
    expect(afterRetry.fields).toEqual({ password: "save-2-value" });
  });

  it("coordinates concurrent credential creation with in-memory Edit so no rejected Edit records Activity and its token remains usable", async () => {
    const cred = await createCred(cookie, {
      service: "lulu.com",
      label: "default",
      fields: { password: "initial-value" },
      observed_hosts: ["lulu.com"],
    });

    // Case A: Edit is paused at its Activity write while a concurrent Create
    // requests the same (service, label). Because Create participates in the
    // same per-account lock, Create cannot invalidate Edit's label check mid-commit.
    const openedA = await completeFetchApproval({ cookie }, cred.reference);
    const origRecord = deps.vaultAuditStore.record.bind(deps.vaultAuditStore);
    let editAuditEntered!: () => void;
    let releaseEditAudit!: () => void;
    const editAuditReady = new Promise<void>((resolve) => {
      editAuditEntered = resolve;
    });
    const editAuditGate = new Promise<void>((resolve) => {
      releaseEditAudit = resolve;
    });

    let interceptedEdit = false;
    const recordSpy = vi.spyOn(deps.vaultAuditStore, "record").mockImplementation(async (event) => {
      if (!interceptedEdit && event.payload.approval_id === openedA.approvalId) {
        interceptedEdit = true;
        editAuditEntered();
        await editAuditGate;
      }
      return await origRecord(event);
    });

    const editPromiseA = server.inject({
      method: "PATCH",
      url: `/v1/vault/credentials/${cred.id}`,
      headers: { cookie, "content-type": "application/json" },
      payload: {
        edit_token: openedA.editToken,
        label: "prod",
        fields: { password: "edited-value" },
      },
    });
    await editAuditReady;

    const createPromiseA = server.inject({
      method: "POST",
      url: "/v1/vault/credentials/manual",
      headers: { cookie, "content-type": "application/json" },
      payload: {
        service: "lulu.com",
        label: "prod",
        fields: { password: "created-value" },
        observed_hosts: ["lulu.com"],
      },
    });
    // Give Create enough ticks to clear auth and either complete (if unlocked)
    // or block on the shared per-account lock while Edit is paused at Activity.
    await new Promise((resolve) => setTimeout(resolve, 25));

    releaseEditAudit();
    const [editResA, createResA] = await Promise.all([editPromiseA, createPromiseA]);
    recordSpy.mockRestore();

    // Edit must NOT return 409 with an orphan rotation in Activity; Create
    // acquires the lock after Edit commits "prod" and is rejected with 409.
    expect(editResA.statusCode).toBe(200);
    expect(createResA.statusCode).toBe(409);
    expect((createResA.json() as { error: string }).error).toBe("credential_already_exists");

    // Case B: Create acquires the lock first and pauses before inserting the
    // new (service, label); Edit passes its pre-lock check and queues on the
    // lock. Once Create finishes, Edit must be rejected with 409
    // credential_name_conflict BEFORE Activity, leaving zero Activity entry for
    // the rejected Edit and keeping its edit_token usable for retry.
    const openedB = await completeFetchApproval({ cookie }, cred.reference);
    const origEncrypt = deps.kms.encrypt.bind(deps.kms);
    let createEncryptEntered!: () => void;
    let releaseCreateEncrypt!: () => void;
    const createEncryptReady = new Promise<void>((resolve) => {
      createEncryptEntered = resolve;
    });
    const createEncryptGate = new Promise<void>((resolve) => {
      releaseCreateEncrypt = resolve;
    });

    let encryptCalls = 0;
    const encryptSpy = vi.spyOn(deps.kms, "encrypt").mockImplementation(async (plaintext) => {
      encryptCalls += 1;
      if (encryptCalls === 1) {
        createEncryptEntered();
        await createEncryptGate;
      }
      return await origEncrypt(plaintext);
    });

    const createPromiseB = server.inject({
      method: "POST",
      url: "/v1/vault/credentials/manual",
      headers: { cookie, "content-type": "application/json" },
      payload: {
        service: "lulu.com",
        label: "staging",
        fields: { password: "staging-created" },
        observed_hosts: ["lulu.com"],
      },
    });
    await createEncryptReady;

    const editPromiseB = server.inject({
      method: "PATCH",
      url: `/v1/vault/credentials/${cred.id}`,
      headers: { cookie, "content-type": "application/json" },
      payload: {
        edit_token: openedB.editToken,
        label: "staging",
        fields: { password: "should-not-land" },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 25));

    releaseCreateEncrypt();
    const [createResB, editResB] = await Promise.all([createPromiseB, editPromiseB]);
    encryptSpy.mockRestore();

    expect(createResB.statusCode).toBe(201);
    expect(editResB.statusCode).toBe(409);
    expect((editResB.json() as { error: string }).error).toBe("credential_name_conflict");

    // Original credential stays untouched and rejected Edit leaves ZERO Activity entry.
    const storedAfterConflict = await deps.credentialStore.findActive(cred.reference);
    expect(storedAfterConflict?.label).toBe("prod");
    const auditsAfterConflict = await deps.vaultAuditStore.list(accountId, {
      reference: cred.reference,
    });
    expect(
      auditsAfterConflict.filter(
        (e) =>
          (e.type === VAULT_AUDIT_TYPES.rotated || e.type === VAULT_AUDIT_TYPES.metadataEdited) &&
          e.payload.approval_id === openedB.approvalId,
      ),
    ).toHaveLength(0);

    // Rejected Edit's edit_token remains usable for retry with a free label.
    const retryAfterConflict = await server.inject({
      method: "PATCH",
      url: `/v1/vault/credentials/${cred.id}`,
      headers: { cookie, "content-type": "application/json" },
      payload: {
        edit_token: openedB.editToken,
        label: "canary",
        fields: { password: "retried-value" },
      },
    });
    expect(retryAfterConflict.statusCode).toBe(200);
    const revealedRetry = await completeFetchApproval({ cookie }, cred.reference);
    expect(revealedRetry.fields).toEqual({ password: "retried-value" });
  });

  it("coordinates account deletion with an in-memory Edit so purge leaves Activity empty", async () => {
    const cred = await createCred(cookie, {
      service: "lulu.com",
      label: "default",
      fields: { password: "initial-value" },
      observed_hosts: ["lulu.com"],
    });

    const opened = await completeFetchApproval({ cookie }, cred.reference);
    const origRecord = deps.vaultAuditStore.record.bind(deps.vaultAuditStore);
    let editAuditEntered!: () => void;
    let releaseEditAudit!: () => void;
    const editAuditReady = new Promise<void>((resolve) => {
      editAuditEntered = resolve;
    });
    const editAuditGate = new Promise<void>((resolve) => {
      releaseEditAudit = resolve;
    });

    let interceptedEdit = false;
    const recordSpy = vi.spyOn(deps.vaultAuditStore, "record").mockImplementation(async (event) => {
      if (!interceptedEdit && event.payload.approval_id === opened.approvalId) {
        interceptedEdit = true;
        editAuditEntered();
        await editAuditGate;
      }
      return await origRecord(event);
    });

    // 1. Start Edit and pause at its Activity write.
    const editPromise = server.inject({
      method: "PATCH",
      url: `/v1/vault/credentials/${cred.id}`,
      headers: { cookie, "content-type": "application/json" },
      payload: {
        edit_token: opened.editToken,
        label: "prod",
        fields: { password: "edited-value" },
      },
    });
    await editAuditReady;

    // 2. Delete the account concurrently while Edit is paused at Activity.
    const deletePromise = server.inject({
      method: "DELETE",
      url: "/v1/vault/account",
      headers: { cookie, "content-type": "application/json" },
      payload: { confirm: true },
    });
    await new Promise((resolve) => setTimeout(resolve, 25));

    // 3. Resume Edit and wait for both to finish.
    releaseEditAudit();
    const [editRes, deleteRes] = await Promise.all([editPromise, deletePromise]);
    recordSpy.mockRestore();

    expect(deleteRes.statusCode).toBe(200);
    expect([200, 404, 409]).toContain(editRes.statusCode);

    // 4. After account deletion completes, both credentials and Activity MUST be empty.
    expect(await deps.credentialStore.listByAccountIncludingDeleted(accountId)).toHaveLength(0);
    expect(await deps.vaultAuditStore.list(accountId)).toHaveLength(0);
  });

  it("rejects a queued Create after account deletion so neither credentials nor Activity are repopulated", async () => {
    const origPurge = deps.vault.purgeAccount.bind(deps.vault);
    let purgeEntered!: () => void;
    let releasePurge!: () => void;
    const purgeReady = new Promise<void>((resolve) => {
      purgeEntered = resolve;
    });
    const purgeGate = new Promise<void>((resolve) => {
      releasePurge = resolve;
    });

    const purgeSpy = vi.spyOn(deps.vault, "purgeAccount").mockImplementationOnce(async (acctId) => {
      purgeEntered();
      await purgeGate;
      return await origPurge(acctId);
    });

    // 1. Start account deletion and pause right before purging the Vault.
    const deletePromise = server.inject({
      method: "DELETE",
      url: "/v1/vault/account",
      headers: { cookie, "content-type": "application/json" },
      payload: { confirm: true },
    });
    await purgeReady;

    // 2. Submit a credential Create while deletion holds the account lock.
    const createPromise = server.inject({
      method: "POST",
      url: "/v1/vault/credentials/manual",
      headers: { cookie, "content-type": "application/json" },
      payload: {
        service: "lulu.com",
        label: "after-delete",
        fields: { password: "should-not-persist" },
        observed_hosts: ["lulu.com"],
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 25));

    // 3. Resume account deletion and await both requests.
    releasePurge();
    const [deleteRes, createRes] = await Promise.all([deletePromise, createPromise]);
    purgeSpy.mockRestore();

    expect(deleteRes.statusCode).toBe(200);
    expect(createRes.statusCode).toBe(401);

    // 4. The deleted account MUST remain empty in both CredentialStore and Activity.
    expect(await deps.credentialStore.listByAccountIncludingDeleted(accountId)).toHaveLength(0);
    expect(await deps.vaultAuditStore.list(accountId)).toHaveLength(0);
  });

  it("preserves untouched existing field names with surrounding whitespace during unified Edit", async () => {
    const cred = await createCred(cookie, {
      service: "LegacySvc",
      fields: { " padded_key ": "secret-1" },
    });

    const opened = await completeFetchApproval({ cookie }, cred.reference);
    const patch = await server.inject({
      method: "PATCH",
      url: `/v1/vault/credentials/${cred.id}`,
      headers: { cookie, "content-type": "application/json" },
      payload: {
        edit_token: opened.editToken,
        fields: { " padded_key ": "secret-2", extra_key: "secret-3" },
      },
    });
    expect(patch.statusCode).toBe(200);

    const revealed = await completeFetchApproval({ cookie }, cred.reference);
    expect(revealed.fields).toEqual({ " padded_key ": "secret-2", extra_key: "secret-3" });
  });

  it("validates and normalizes totp_secret on unified Edit without consuming edit_token on 400, and supports removing 2FA", async () => {
    const cred = await createCred(cookie, {
      service: "github.com",
      type: "username_password",
      login_hosts: ["github.com"],
      fields: { login: "alice@example.com", password: "pw-1" },
    });

    const opened = await completeFetchApproval({ cookie }, cred.reference);

    // Invalid HOTP key is rejected with 400 and leaves edit_token usable.
    const badPatch = await server.inject({
      method: "PATCH",
      url: `/v1/vault/credentials/${cred.id}`,
      headers: { cookie, "content-type": "application/json" },
      payload: {
        edit_token: opened.editToken,
        fields: {
          login: "alice@example.com",
          password: "pw-1",
          totp_secret: "otpauth://hotp/GitHub?secret=JBSWY3DPEHPK3PXP&counter=1",
        },
      },
    });
    expect(badPatch.statusCode).toBe(400);
    expect(badPatch.json().error).toBe("unsupported_otp_type");

    // Retrying with a valid spaced/lowercase Base32 key succeeds with the same edit_token and normalizes it.
    const goodPatch = await server.inject({
      method: "PATCH",
      url: `/v1/vault/credentials/${cred.id}`,
      headers: { cookie, "content-type": "application/json" },
      payload: {
        edit_token: opened.editToken,
        fields: {
          login: "alice@example.com",
          password: "pw-2",
          totp_secret: "jbsw y3dp ehpk 3pxp",
        },
        login_hosts: ["github.com", "auth.github.com"],
      },
    });
    expect(goodPatch.statusCode).toBe(200);
    expect(goodPatch.json().has_totp).toBe(true);
    expect(goodPatch.json().field_names).toEqual(["login", "password", "totp_secret"]);

    const revealed = await completeFetchApproval({ cookie }, cred.reference);
    expect(revealed.fields).toEqual({
      login: "alice@example.com",
      password: "pw-2",
      totp_secret: "JBSWY3DPEHPK3PXP",
    });

    // Removing totp_secret in a follow-up Edit clears 2FA atomically.
    const removePatch = await server.inject({
      method: "PATCH",
      url: `/v1/vault/credentials/${cred.id}`,
      headers: { cookie, "content-type": "application/json" },
      payload: {
        edit_token: revealed.editToken,
        fields: {
          login: "alice@example.com",
          password: "pw-2",
        },
      },
    });
    expect(removePatch.statusCode).toBe(200);
    expect(removePatch.json().has_totp).toBe(false);
    expect(removePatch.json().field_names).toEqual(["login", "password"]);
  });
});
