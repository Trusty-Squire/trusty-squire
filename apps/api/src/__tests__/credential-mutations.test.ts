import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { InMemoryVaultAuditStore, VAULT_AUDIT_TYPES } from "@trusty-squire/vault";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { issueAgentSession } from "../auth/agent.js";
import { issueSession, SESSION_COOKIE_NAME, signSessionJwt } from "../auth/session.js";
import { credentialMutationPayload } from "../routes/credential-mutations.js";
import { buildInMemoryDeps, type ApiDeps } from "../services/deps.js";
import { InMemoryCredentialMutationApprovalStore } from "../services/credential-mutation-approval-store.js";
import {
  CREDENTIAL_MUTATION_VOUCH_CONTEXT,
  PAYMENT_VOUCH_CONTEXT,
  createVouchMandateVerifier,
  hashVouchPayload,
  type VouchMandateVerifier,
} from "../services/vouch-mandate.js";
import { buildServer } from "../server.js";

const SESSION_SECRET = "credential-mutation-test-session-secret";
const AUDIENCE = "credential-mutation-test-customer";
// The ceremony is sessionless, so the SIGNER is what ties an assertion to the
// owning account: Vouchflow names the device in the signed claims, and the
// owner claims that device from a signed-in browser.
const OWNER_DEVICE_TOKEN = "dev_owner_device_token";
const OWNER_SIGNING_DEVICE_ID = "sdev_owner_signing_device";
const FOREIGN_DEVICE_TOKEN = "dev_stranger_device_token";

type SigningKey = Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];

describe("vouch-gated credential mutations", () => {
  let server: FastifyInstance;
  let deps: ApiDeps;
  let nowMs: number;
  let agentToken: string;
  let accountId: string;
  let webCookie: string;
  let signingKey: SigningKey;
  let vouchVerifier: VouchMandateVerifier;

  beforeEach(async () => {
    nowMs = Date.parse("2026-08-22T12:00:00.000Z");
    vi.stubEnv("VOUCHFLOW_CUSTOMER_ID", AUDIENCE);
    const keys = await generateKeyPair("ES256");
    signingKey = keys.privateKey;
    const publicJwk = await exportJWK(keys.publicKey);
    publicJwk.kid = "credential-mutation-test-key";
    deps = buildInMemoryDeps({
      sessionSecret: SESSION_SECRET,
      now: () => new Date(nowMs),
    });
    vouchVerifier = createVouchMandateVerifier(
      async () => Response.json({ keys: [publicJwk] }),
      "https://vouchflow.test",
    );
    server = await buildServer({ deps, vouchVerifier });
    const account = await deps.accountStore.createAccount("mutator@example.test", "Mutator");
    accountId = account.id;
    const session = issueAgentSession({
      account_id: account.id,
      agent_identity: "codex",
      agent_version: "test",
      now: new Date(nowMs),
    });
    await deps.agentSessionStore.insert(session.record);
    agentToken = session.raw_token;
    const webSession = issueSession({
      account_id: account.id,
      ip: null,
      user_agent: null,
      now: new Date(nowMs),
    });
    await deps.sessionStore.insert(webSession.record);
    webCookie = `${SESSION_COOKIE_NAME}=${signSessionJwt(webSession.jwt, SESSION_SECRET)}`;
    expect((await registerDevice(OWNER_DEVICE_TOKEN)).statusCode).toBe(204);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await server.close();
  });

  async function registerDevice(deviceToken: string, cookie: string | null = webCookie) {
    return await server.inject({
      method: "POST",
      url: "/v1/vouchflow/devices",
      ...(cookie !== null ? { headers: { cookie } } : {}),
      payload: { device_token: deviceToken },
    });
  }

  async function storeCredential(
    service = "OpenAI",
    label = "default",
    value = "sk-secret-never-returned",
  ): Promise<string> {
    const response = await server.inject({
      method: "POST",
      url: "/v1/vault/credentials",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: { service, label, value },
    });
    expect(response.statusCode).toBe(201);
    return (response.json() as { reference: string }).reference;
  }

  async function createMutation(payload: Record<string, unknown>) {
    return await server.inject({
      method: "POST",
      url: "/v1/vault/mutation-approvals",
      headers: {
        authorization: `Bearer ${agentToken}`,
        "x-squire-agent-identity": "Codex",
      },
      payload,
    });
  }

  async function mutationCeremony(id: string, cookie = webCookie) {
    const response = await server.inject({
      method: "GET",
      url: `/v1/vault/mutation-approvals/${id}/ceremony`,
      headers: { cookie },
    });
    expect(response.statusCode).toBe(200);
    return response.json() as {
      payload: unknown;
      payload_sha256: string;
      operation: "edit" | "delete";
    };
  }

  async function signHash(
    hash: string,
    context: string,
    mandateId: string,
    expiration: string | number = "10m",
    device: { device_token?: string; signing_device_id?: string } = {
      device_token: OWNER_DEVICE_TOKEN,
      signing_device_id: OWNER_SIGNING_DEVICE_ID,
    },
  ): Promise<string> {
    return await new SignJWT({
      context,
      payload_sha256: hash,
      confidence: "low",
      mandate_id: mandateId,
      ...device,
    })
      .setProtectedHeader({ alg: "ES256", kid: "credential-mutation-test-key" })
      .setIssuer("https://vouchflow.dev")
      .setAudience(AUDIENCE)
      .setIssuedAt()
      .setExpirationTime(expiration)
      .sign(signingKey);
  }

  async function approveMutation(id: string, context = CREDENTIAL_MUTATION_VOUCH_CONTEXT) {
    const ceremony = await mutationCeremony(id);
    const jws = await signHash(ceremony.payload_sha256, context, `mandate_${id}`);
    return await server.inject({
      method: "POST",
      url: `/v1/vault/mutation-approvals/${id}/approve`,
      headers: { cookie: webCookie },
      payload: { jws },
    });
  }

  async function captureTelegramMessages(): Promise<string[]> {
    const messages: string[] = [];
    await deps.accountStore.setTelegramChatId(accountId, "123456789");
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "synthetic-telegram-token");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { text: string };
        messages.push(body.text);
        return Response.json({ ok: true });
      }),
    );
    return messages;
  }

  it("holds the status read until the mutation decision", async () => {
    const reference = await storeCredential();
    const created = await createMutation({ operation: "delete", reference });
    const id = (created.json() as { approval_id: string }).approval_id;
    let settled = false;
    const waiting = server
      .inject({
        method: "GET",
        url: `/v1/vault/mutation-approvals/${id}?wait_for_decision=1&wait_ms=2000`,
        headers: { authorization: `Bearer ${agentToken}` },
      })
      .then((response) => {
        settled = true;
        return response;
      });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(settled).toBe(false);
    expect((await approveMutation(id)).statusCode).toBe(200);
    expect(((await waiting).json() as { status: string }).status).toBe("approved");
  });

  it("binds ceremony and settlement to the account-bound payload, sessionless", async () => {
    const reference = await storeCredential();
    const created = await createMutation({ operation: "delete", reference });
    const id = (created.json() as { approval_id: string }).approval_id;
    const ownerCeremony = await mutationCeremony(id);
    expect(ownerCeremony.payload).toMatchObject({
      account_binding: createHash("sha256")
        .update("trusty-squire/credential-mutation/account/v1\n")
        .update(accountId)
        .digest("base64url"),
    });
    const jws = await signHash(
      ownerCeremony.payload_sha256,
      CREDENTIAL_MUTATION_VOUCH_CONTEXT,
      `mandate_${id}`,
    );

    // The human half is sessionless, like the payment path: no web session is
    // needed to read the ceremony, and an agent token cannot settle anything
    // without an assertion (an unsigned body is not one).
    const anonymousCeremony = await server.inject({
      method: "GET",
      url: `/v1/vault/mutation-approvals/${id}/ceremony`,
    });
    expect(anonymousCeremony.statusCode, anonymousCeremony.body).toBe(200);
    const agentAttempt = await server.inject({
      method: "POST",
      url: `/v1/vault/mutation-approvals/${id}/approve`,
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {},
    });
    expect(agentAttempt.statusCode, agentAttempt.body).toBe(400);
    expect((await deps.credentialMutationApprovalStore.getById(id))?.status).toBe("pending");

    // A valid assertion over the account-bound payload settles it with no
    // web session at all.
    const anonymousApprove = await server.inject({
      method: "POST",
      url: `/v1/vault/mutation-approvals/${id}/approve`,
      payload: { jws },
    });
    expect(anonymousApprove.statusCode, anonymousApprove.body).toBe(200);
    expect(await deps.credentialStore.findActive(reference)).toBeNull();
  });

  // With the web-session gate gone, the payload-hash binding is the gate that
  // stops one approval's genuine assertion from settling a different one.
  it("refuses an assertion signed over a DIFFERENT approval's payload", async () => {
    const reference = await storeCredential();
    const target = (
      (await createMutation({ operation: "delete", reference })).json() as { approval_id: string }
    ).approval_id;
    const otherReference = await storeCredential("Stripe", "default", "sk-other");
    const other = (
      (await createMutation({ operation: "delete", reference: otherReference })).json() as {
        approval_id: string;
      }
    ).approval_id;

    const otherCeremony = await mutationCeremony(other);
    const jws = await signHash(
      otherCeremony.payload_sha256,
      CREDENTIAL_MUTATION_VOUCH_CONTEXT,
      `mandate_${other}`,
    );
    const crossed = await server.inject({
      method: "POST",
      url: `/v1/vault/mutation-approvals/${target}/approve`,
      payload: { jws },
    });
    expect(crossed.statusCode, crossed.body).toBe(403);
    expect(crossed.json()).toEqual({ error: "payload_hash_mismatch" });
    expect((await deps.credentialMutationApprovalStore.getById(target))?.status).toBe("pending");
    expect(await deps.credentialStore.findActive(reference)).not.toBeNull();
    expect(await deps.credentialStore.findActive(otherReference)).not.toBeNull();
  });

  // A genuine assertion proves SOMEONE signed; only the device registry says
  // it was this account. Without that, any enrolled passkey could commit a
  // stranger's delete now that the ceremony takes no session.
  it("refuses a correctly-bound assertion from a device the account never registered", async () => {
    const reference = await storeCredential();
    const id = (
      (await createMutation({ operation: "delete", reference })).json() as { approval_id: string }
    ).approval_id;
    const ceremony = await mutationCeremony(id);

    const strangerJws = await signHash(
      ceremony.payload_sha256,
      CREDENTIAL_MUTATION_VOUCH_CONTEXT,
      `mandate_${id}`,
      "10m",
      { device_token: FOREIGN_DEVICE_TOKEN, signing_device_id: "sdev_stranger" },
    );
    const stranger = await server.inject({
      method: "POST",
      url: `/v1/vault/mutation-approvals/${id}/approve`,
      payload: { jws: strangerJws },
    });
    expect(stranger.statusCode, stranger.body).toBe(403);
    expect(stranger.json()).toEqual({ error: "mandate_signer_not_authorized" });

    const anonymousJws = await signHash(
      ceremony.payload_sha256,
      CREDENTIAL_MUTATION_VOUCH_CONTEXT,
      `mandate_${id}`,
      "10m",
      {},
    );
    const anonymous = await server.inject({
      method: "POST",
      url: `/v1/vault/mutation-approvals/${id}/approve`,
      payload: { jws: anonymousJws },
    });
    expect(anonymous.statusCode, anonymous.body).toBe(403);
    expect(anonymous.json()).toEqual({ error: "missing_device_token" });

    // Neither attempt moved the approval or the credential.
    expect((await deps.credentialMutationApprovalStore.getById(id))?.status).toBe("pending");
    expect(await deps.credentialStore.findActive(reference)).not.toBeNull();

    // Once the stranger's device IS the account's, the same assertion settles.
    expect((await registerDevice(FOREIGN_DEVICE_TOKEN)).statusCode).toBe(204);
    const accepted = await server.inject({
      method: "POST",
      url: `/v1/vault/mutation-approvals/${id}/approve`,
      payload: { jws: strangerJws },
    });
    expect(accepted.statusCode, accepted.body).toBe(200);
    expect(await deps.credentialStore.findActive(reference)).toBeNull();
  });

  it("registers a signing device only for a signed-in web caller, idempotently", async () => {
    const anonymous = await registerDevice("dev_anonymous_attempt", null);
    expect(anonymous.statusCode).toBe(401);

    const agentAttempt = await server.inject({
      method: "POST",
      url: "/v1/vouchflow/devices",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: { device_token: "dev_agent_attempt" },
    });
    expect(agentAttempt.statusCode).toBe(401);

    expect(await deps.vouchflowDeviceStore.listTokensByAccount(accountId)).toEqual([
      OWNER_DEVICE_TOKEN,
    ]);

    expect((await registerDevice(OWNER_DEVICE_TOKEN)).statusCode).toBe(204);
    expect((await registerDevice(OWNER_DEVICE_TOKEN)).statusCode).toBe(204);
    expect(await deps.vouchflowDeviceStore.listTokensByAccount(accountId)).toEqual([
      OWNER_DEVICE_TOKEN,
    ]);
  });

  it("requires a valid signed vouch and changes only allowed_hosts metadata", async () => {
    const reference = await storeCredential();
    const before = await deps.credentialStore.findActive(reference);
    expect(before).not.toBeNull();

    const created = await createMutation({
      operation: "edit",
      reference,
      changes: {
        allowed_hosts: { mode: "replace", hosts: ["api.example.test", "API.EXAMPLE.TEST"] },
      },
    });
    expect(created.statusCode).toBe(201);
    const approval = created.json() as { approval_id: string; before: unknown; after: unknown };
    expect(created.body).not.toContain("sk-secret-never-returned");

    // Creating/polling an approval is not authority to mutate.
    expect((await deps.credentialStore.findActive(reference))?.allowed_hosts).toEqual([
      "api.openai.com",
    ]);
    const unsigned = await server.inject({
      method: "POST",
      url: `/v1/vault/mutation-approvals/${approval.approval_id}/approve`,
      headers: { cookie: webCookie },
      payload: {},
    });
    expect(unsigned.statusCode).toBe(400);
    const badSignature = await server.inject({
      method: "POST",
      url: `/v1/vault/mutation-approvals/${approval.approval_id}/approve`,
      headers: { cookie: webCookie },
      payload: { jws: "not.a.valid-jws" },
    });
    expect(badSignature.statusCode).toBe(403);
    expect((await deps.credentialStore.findActive(reference))?.allowed_hosts).toEqual([
      "api.openai.com",
    ]);

    const wrongContext = await approveMutation(approval.approval_id, PAYMENT_VOUCH_CONTEXT);
    expect(wrongContext.statusCode).toBe(403);
    expect(wrongContext.json()).toEqual({ error: "invalid_mandate_context" });
    const ceremony = await mutationCeremony(approval.approval_id);
    const expiredJws = await signHash(
      ceremony.payload_sha256,
      CREDENTIAL_MUTATION_VOUCH_CONTEXT,
      "expired_mandate",
      1,
    );
    const expiredMandate = await server.inject({
      method: "POST",
      url: `/v1/vault/mutation-approvals/${approval.approval_id}/approve`,
      headers: { cookie: webCookie },
      payload: { jws: expiredJws },
    });
    expect(expiredMandate.statusCode).toBe(403);
    expect((await deps.credentialStore.findActive(reference))?.allowed_hosts).toEqual([
      "api.openai.com",
    ]);

    const approved = await approveMutation(approval.approval_id);
    expect(approved.statusCode).toBe(200);
    expect(approved.body).not.toContain("sk-secret-never-returned");
    const after = await deps.credentialStore.findActive(reference);
    expect(after?.allowed_hosts).toEqual(["api.example.test"]);
    expect(after?.field_names).toEqual(before?.field_names);
    expect(after?.ciphertext.equals(before!.ciphertext)).toBe(true);
    expect(after?.encrypted_dek.equals(before!.encrypted_dek)).toBe(true);
    expect(after?.account_kek_blob.equals(before!.account_kek_blob)).toBe(true);

    const immutableField = await createMutation({
      operation: "edit",
      reference,
      changes: { value: "attempted-secret-overwrite" },
    });
    expect(immutableField.statusCode).toBe(400);
    expect(
      (await deps.credentialStore.findActive(reference))?.ciphertext.equals(before!.ciphertext),
    ).toBe(true);

    const addCreated = await createMutation({
      operation: "edit",
      reference,
      changes: { allowed_hosts: { mode: "add", hosts: ["uploads.example.test"] } },
    });
    expect(
      (await approveMutation((addCreated.json() as { approval_id: string }).approval_id))
        .statusCode,
    ).toBe(200);
    expect((await deps.credentialStore.findActive(reference))?.allowed_hosts).toEqual([
      "api.example.test",
      "uploads.example.test",
    ]);

    const removeCreated = await createMutation({
      operation: "edit",
      reference,
      changes: { allowed_hosts: { mode: "remove", hosts: ["api.example.test"] } },
    });
    expect(
      (await approveMutation((removeCreated.json() as { approval_id: string }).approval_id))
        .statusCode,
    ).toBe(200);
    expect((await deps.credentialStore.findActive(reference))?.allowed_hosts).toEqual([
      "uploads.example.test",
    ]);
    expect(
      (await deps.credentialStore.findActive(reference))?.ciphertext.equals(before!.ciphertext),
    ).toBe(true);
  });

  it("binds the derived auth strategy to the signed login-host edit", async () => {
    const reference = await storeCredential();
    const created = await createMutation({
      operation: "edit",
      reference,
      changes: { login_hosts: { mode: "add", hosts: ["app.example.test"] } },
    });
    expect(created.statusCode).toBe(201);
    const approval = created.json() as {
      approval_id: string;
      before: { auth_strategy: string | null };
      after: { auth_strategy: string | null };
    };
    expect(approval.before.auth_strategy).toBeNull();
    expect(approval.after.auth_strategy).toBe("username_password");

    const unsigned = await server.inject({
      method: "POST",
      url: `/v1/vault/mutation-approvals/${approval.approval_id}/approve`,
      headers: { cookie: webCookie },
      payload: {},
    });
    expect(unsigned.statusCode).toBe(400);
    expect(
      (await deps.credentialStore.findActive(reference))?.metadata.auth_strategy,
    ).toBeUndefined();

    expect((await approveMutation(approval.approval_id)).statusCode).toBe(200);
    const current = await deps.credentialStore.findActive(reference);
    expect(current?.metadata.auth_strategy).toBe("username_password");
    expect(current?.metadata.login_hosts).toEqual(["app.example.test"]);
  });

  it("rejects unknown nested host-edit fields", async () => {
    const reference = await storeCredential();
    const response = await createMutation({
      operation: "edit",
      reference,
      changes: {
        allowed_hosts: {
          mode: "add",
          hosts: ["uploads.example.test"],
          unexpected: true,
        },
      },
    });
    expect(response.statusCode).toBe(400);
  });

  it("deletes only after approval and repeats the approved approval idempotently", async () => {
    const reference = await storeCredential("Resend");
    const created = await createMutation({ operation: "delete", reference });
    expect(created.statusCode).toBe(201);
    const id = (created.json() as { approval_id: string }).approval_id;
    expect(await deps.credentialStore.findActive(reference)).not.toBeNull();

    const approved = await approveMutation(id);
    expect(approved.statusCode).toBe(200);
    expect(await deps.credentialStore.findActive(reference)).toBeNull();
    expect(await deps.credentialStore.findByReferenceIncludingDeleted(reference)).not.toBeNull();

    const repeated = await approveMutation(id);
    expect(repeated.statusCode).toBe(200);
    expect(repeated.json()).toEqual({ status: "approved", operation: "delete" });

    const invalidRetry = await server.inject({
      method: "POST",
      url: `/v1/vault/mutation-approvals/${id}/approve`,
      headers: { cookie: webCookie },
      payload: { jws: "not.a.valid-jws" },
    });
    expect(invalidRetry.statusCode).toBe(403);
    expect(await deps.credentialStore.findActive(reference)).toBeNull();
  });

  it("sends a three-line delete approval to Telegram", async () => {
    const reference = await storeCredential("Resend");
    const messages = await captureTelegramMessages();

    const created = await createMutation({ operation: "delete", reference });

    expect(created.statusCode).toBe(201);
    expect(messages).toHaveLength(1);
    expect(messages[0]!.split("\n")).toEqual([
      "Approve credential delete · Resend",
      "By codex",
      `https://trustysquire.ai/vault/mutate/${created.json().approval_id}`,
    ]);
    expect(messages[0]).not.toContain(reference);
  });

  it("shows a rename to an em dash alongside a host change in Telegram and the approval card", async () => {
    const reference = await storeCredential("Stripe");
    const messages = await captureTelegramMessages();

    const created = await createMutation({
      operation: "edit",
      reference,
      changes: { label: "—", allowed_hosts: { mode: "add", hosts: ["files.stripe.com"] } },
    });

    expect(created.statusCode).toBe(201);
    const { approval, approval_id } = created.json();
    const hosts = "api.stripe.com → api.stripe.com, files.stripe.com";
    expect(approval.details).toEqual([
      { label: "Credential", value: "Stripe" },
      { label: "Name", value: "Unnamed → “—”" },
      { label: "Allowed hosts", value: hosts },
      { label: "Requested by", value: "codex" },
    ]);
    expect(messages).toEqual([
      `Approve credential edit · Stripe\nName: Unnamed → “—” · Hosts: ${hosts} · By codex\nhttps://trustysquire.ai/vault/mutate/${approval_id}`,
    ]);
  });

  it("summarizes only changed hosts within Telegram's limit and preserves the final URL", async () => {
    const reference = await storeCredential();
    const messages = await captureTelegramMessages();
    const hosts = Array.from(
      { length: 50 },
      (_, index) =>
        `${"a".repeat(50)}.${"b".repeat(50)}.${"c".repeat(50)}.host-${index}.example.test`,
    );

    const created = await createMutation({
      operation: "edit",
      reference,
      changes: { allowed_hosts: { mode: "replace", hosts } },
    });

    expect(created.statusCode).toBe(201);
    expect(messages).toHaveLength(1);
    expect(messages[0]!.length).toBeLessThanOrEqual(4096);
    const [heading, context, url, ...extra] = messages[0]!.split("\n");
    expect(heading).toBe("Approve credential edit · OpenAI");
    expect(context).toMatch(/^Hosts: api\.openai\.com → .+more\) · By codex$/);
    expect(url).toBe(`https://trustysquire.ai/vault/mutate/${created.json().approval_id}`);
    expect(extra).toEqual([]);
    expect(messages[0]).not.toContain(reference);
    expect(messages[0]).not.toContain("Login hosts");
    expect(messages[0]).not.toContain("Authentication");
    expect(messages[0]).not.toContain("Name");
  });

  it("fails closed after expiry and when signed metadata drifts before execution", async () => {
    const reference = await storeCredential();
    const expiredCreated = await createMutation({ operation: "delete", reference });
    const expiredId = (expiredCreated.json() as { approval_id: string }).approval_id;
    nowMs += 11 * 60 * 1000;
    const expired = await approveMutation(expiredId);
    expect(expired.statusCode).toBe(409);
    expect(expired.json()).toEqual({ error: "credential_mutation_approval_expired" });
    expect(await deps.credentialStore.findActive(reference)).not.toBeNull();

    nowMs -= 11 * 60 * 1000;
    const editCreated = await createMutation({
      operation: "edit",
      reference,
      changes: { allowed_hosts: { mode: "add", hosts: ["new.example.test"] } },
    });
    const editId = (editCreated.json() as { approval_id: string }).approval_id;
    const current = (await deps.credentialStore.findActive(reference))!;
    await deps.credentialStore.updateMetadata(
      reference,
      {
        label: current.label,
        allowed_hosts: current.allowed_hosts,
        metadata: current.metadata,
      },
      { allowed_hosts: ["drift.example.test"] },
    );
    const drifted = await approveMutation(editId);
    expect(drifted.statusCode).toBe(409);
    expect(drifted.json()).toEqual({ error: "credential_metadata_changed" });
    expect((await deps.credentialStore.findActive(reference))?.allowed_hosts).toEqual([
      "drift.example.test",
    ]);
  });

  it("refuses a signed delete after an approved metadata edit", async () => {
    const reference = await storeCredential();
    const deleteCreated = await createMutation({ operation: "delete", reference });
    const deleteId = (deleteCreated.json() as { approval_id: string }).approval_id;
    const editCreated = await createMutation({
      operation: "edit",
      reference,
      changes: { allowed_hosts: { mode: "replace", hosts: ["edited.example.test"] } },
    });
    const editId = (editCreated.json() as { approval_id: string }).approval_id;

    expect((await approveMutation(editId)).statusCode).toBe(200);
    const staleDelete = await approveMutation(deleteId);

    expect(staleDelete.statusCode).toBe(409);
    expect(staleDelete.json()).toEqual({ error: "credential_metadata_changed" });
    expect((await deps.credentialStore.findActive(reference))?.allowed_hosts).toEqual([
      "edited.example.test",
    ]);
  });

  it("rechecks approval expiry after mandate verification", async () => {
    const reference = await storeCredential();
    const created = await createMutation({ operation: "delete", reference });
    const id = (created.json() as { approval_id: string }).approval_id;
    await server.close();
    server = await buildServer({
      deps,
      vouchVerifier: async () => {
        nowMs += 11 * 60 * 1000;
        return { mandate_id: "mandate_slow_verification", device_token: OWNER_DEVICE_TOKEN };
      },
    });

    const response = await server.inject({
      method: "POST",
      url: `/v1/vault/mutation-approvals/${id}/approve`,
      headers: { cookie: webCookie },
      payload: { jws: "synthetic-valid-mandate" },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ error: "credential_mutation_approval_expired" });
    expect(await deps.credentialStore.findActive(reference)).not.toBeNull();
  });

  it("normalizes store and edit labels with the same semantics", async () => {
    const reference = await storeCredential("OpenAI", "  production  ");
    expect((await deps.credentialStore.findActive(reference))?.label).toBe("production");

    const created = await createMutation({
      operation: "edit",
      reference,
      changes: { label: "  primary  " },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ after: { label: "primary" } });
    const id = (created.json() as { approval_id: string }).approval_id;
    expect((await approveMutation(id)).statusCode).toBe(200);
    expect((await deps.credentialStore.findActive(reference))?.label).toBe("primary");

    const invalidStore = await server.inject({
      method: "POST",
      url: "/v1/vault/credentials",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: { service: "OpenAI", label: "   ", value: "sk-invalid" },
    });
    expect(invalidStore.statusCode).toBe(400);
    const invalidEdit = await createMutation({
      operation: "edit",
      reference,
      changes: { label: "   " },
    });
    expect(invalidEdit.statusCode).toBe(400);
  });

  it("does not reuse a pending approval across requesting agents", async () => {
    const reference = await storeCredential();
    const first = await createMutation({ operation: "delete", reference });
    const accountId = (await deps.credentialStore.findActive(reference))!.account_id;
    const secondSession = issueAgentSession({
      account_id: accountId,
      agent_identity: "claude",
      agent_version: "test",
      now: new Date(nowMs),
    });
    await deps.agentSessionStore.insert(secondSession.record);
    const second = await server.inject({
      method: "POST",
      url: "/v1/vault/mutation-approvals",
      headers: {
        authorization: `Bearer ${secondSession.raw_token}`,
        "x-squire-agent-identity": "Claude",
      },
      payload: { operation: "delete", reference },
    });

    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    const firstId = (first.json() as { approval_id: string }).approval_id;
    const secondId = (second.json() as { approval_id: string }).approval_id;
    expect(secondId).not.toBe(firstId);
    expect((await deps.credentialMutationApprovalStore.getById(firstId))?.agent).toBe("codex");
    expect((await deps.credentialMutationApprovalStore.getById(secondId))?.agent).toBe("claude");
  });

  it("does not classify an agent with a web-session identity as a human", async () => {
    const reference = await storeCredential();
    const collisionSession = issueAgentSession({
      account_id: accountId,
      agent_identity: "web-session:collision",
      agent_version: "test",
      now: new Date(nowMs),
    });
    await deps.agentSessionStore.insert(collisionSession.record);
    const created = await server.inject({
      method: "POST",
      url: "/v1/vault/mutation-approvals",
      headers: { authorization: `Bearer ${collisionSession.raw_token}` },
      payload: {
        operation: "edit",
        reference,
        changes: { allowed_hosts: { mode: "add", hosts: ["collision.example.test"] } },
      },
    });
    const id = (created.json() as { approval_id: string }).approval_id;

    expect(created.statusCode).toBe(201);
    expect(await deps.credentialMutationApprovalStore.getById(id)).toMatchObject({
      agent: "web-session:collision",
      requesterKind: "agent",
    });
    expect((await approveMutation(id)).statusCode).toBe(200);
    const audits = await deps.vaultAuditStore.list(accountId, {
      type: VAULT_AUDIT_TYPES.metadataEdited,
      reference,
    });
    expect(audits.find((event) => event.payload.approval_id === id)?.payload.requester).toBe(
      "agent",
    );
  });

  it("requires the signed chokepoint and attributes web metadata edits to the user", async () => {
    const reference = await storeCredential();
    const credential = (await deps.credentialStore.findActive(reference))!;
    const { record, jwt } = issueSession({
      account_id: credential.account_id,
      ip: null,
      user_agent: null,
      now: new Date(nowMs),
    });
    await deps.sessionStore.insert(record);
    const cookie = `${SESSION_COOKIE_NAME}=${signSessionJwt(jwt, SESSION_SECRET)}`;

    const ungated = await server.inject({
      method: "PATCH",
      url: `/v1/vault/credentials/${credential.id}/allowed-hosts`,
      headers: { cookie },
      payload: { hosts: ["unsigned.example.test"] },
    });
    expect(ungated.statusCode).toBe(404);
    expect((await deps.credentialStore.findActive(reference))?.allowed_hosts).toEqual([
      "api.openai.com",
    ]);

    const created = await server.inject({
      method: "POST",
      url: "/v1/vault/mutation-approvals",
      headers: { cookie, "x-squire-agent-identity": "forged-agent" },
      payload: {
        operation: "edit",
        reference,
        changes: {
          allowed_hosts: { mode: "replace", hosts: ["https://münich.example/path"] },
        },
      },
    });
    expect(created.statusCode).toBe(201);
    const id = (created.json() as { approval_id: string }).approval_id;
    expect((await deps.credentialMutationApprovalStore.getById(id))?.agent).toBe(
      `web-session:${record.id}`,
    );
    expect((await deps.credentialMutationApprovalStore.getById(id))?.requesterKind).toBe("web");
    expect((await deps.credentialStore.findActive(reference))?.allowed_hosts).toEqual([
      "api.openai.com",
    ]);

    expect((await approveMutation(id)).statusCode).toBe(200);
    expect((await deps.credentialStore.findActive(reference))?.allowed_hosts).toEqual([
      "xn--mnich-kva.example",
    ]);
    const audits = await deps.vaultAuditStore.list(credential.account_id, {
      type: VAULT_AUDIT_TYPES.metadataEdited,
      reference,
    });
    expect(audits.find((event) => event.payload.approval_id === id)?.payload.requester).toBe(
      "user",
    );
  });

  it("leaves approval and metadata pending when the atomic audit write fails", async () => {
    const reference = await storeCredential();
    await server.close();
    const audit = new InMemoryVaultAuditStore(() => new Date(nowMs));
    const originalRecord = audit.record.bind(audit);
    let failMetadataAudit = true;
    audit.record = async (event) => {
      if (failMetadataAudit && event.type === VAULT_AUDIT_TYPES.metadataEdited) {
        failMetadataAudit = false;
        throw new Error("synthetic audit outage");
      }
      await originalRecord(event);
    };
    deps.vaultAuditStore = audit;
    deps.credentialMutationApprovalStore = new InMemoryCredentialMutationApprovalStore(
      deps.credentialStore,
      audit,
      () => new Date(nowMs),
    );
    server = await buildServer({ deps, vouchVerifier });
    const created = await createMutation({
      operation: "edit",
      reference,
      changes: { allowed_hosts: { mode: "add", hosts: ["recovery.example.test"] } },
    });
    const id = (created.json() as { approval_id: string }).approval_id;
    const ceremony = await mutationCeremony(id);
    const jws = await signHash(
      ceremony.payload_sha256,
      CREDENTIAL_MUTATION_VOUCH_CONTEXT,
      "mandate_recovery",
    );
    const first = await server.inject({
      method: "POST",
      url: `/v1/vault/mutation-approvals/${id}/approve`,
      headers: { cookie: webCookie },
      payload: { jws },
    });
    expect(first.statusCode).toBe(500);
    expect((await deps.credentialStore.findActive(reference))?.allowed_hosts).not.toContain(
      "recovery.example.test",
    );
    expect((await deps.credentialMutationApprovalStore.getById(id))?.status).toBe("pending");

    const retried = await server.inject({
      method: "POST",
      url: `/v1/vault/mutation-approvals/${id}/approve`,
      headers: { cookie: webCookie },
      payload: { jws },
    });
    expect(retried.statusCode).toBe(200);
    expect((await deps.credentialMutationApprovalStore.getById(id))?.status).toBe("approved");
    expect((await deps.credentialStore.findActive(reference))?.allowed_hosts).toContain(
      "recovery.example.test",
    );
    const audits = await deps.vaultAuditStore.list(
      (await deps.credentialStore.findActive(reference))!.account_id,
      { type: VAULT_AUDIT_TYPES.metadataEdited, reference },
    );
    expect(audits.filter((event) => event.payload.approval_id === id)).toHaveLength(1);
  });

  it("atomically rejects concurrent renames into the same service label", async () => {
    const firstReference = await storeCredential("Stripe", "first", "sk-first");
    const secondReference = await storeCredential("Stripe", "second", "sk-second");
    const first = await createMutation({
      operation: "edit",
      reference: firstReference,
      changes: { label: "shared" },
    });
    const second = await createMutation({
      operation: "edit",
      reference: secondReference,
      changes: { label: "shared" },
    });
    const firstId = (first.json() as { approval_id: string }).approval_id;
    const secondId = (second.json() as { approval_id: string }).approval_id;
    const firstCeremony = await mutationCeremony(firstId);
    const secondCeremony = await mutationCeremony(secondId);
    const [firstJws, secondJws] = await Promise.all([
      signHash(firstCeremony.payload_sha256, CREDENTIAL_MUTATION_VOUCH_CONTEXT, "mandate_first"),
      signHash(secondCeremony.payload_sha256, CREDENTIAL_MUTATION_VOUCH_CONTEXT, "mandate_second"),
    ]);

    const responses = await Promise.all([
      server.inject({
        method: "POST",
        url: `/v1/vault/mutation-approvals/${firstId}/approve`,
        headers: { cookie: webCookie },
        payload: { jws: firstJws },
      }),
      server.inject({
        method: "POST",
        url: `/v1/vault/mutation-approvals/${secondId}/approve`,
        headers: { cookie: webCookie },
        payload: { jws: secondJws },
      }),
    ]);
    expect(responses.map((response) => response.statusCode).sort()).toEqual([200, 409]);
    expect(responses.find((response) => response.statusCode === 409)?.json()).toEqual({
      error: "credential_name_conflict",
    });
    const accountId = (await deps.credentialStore.findByReferenceIncludingDeleted(firstReference))!
      .account_id;
    const active = await deps.credentialStore.listByAccount(accountId);
    expect(active.filter((credential) => credential.label === "shared")).toHaveLength(1);
  });

  it("returns typed missing and ambiguous selector failures without creating an approval", async () => {
    await storeCredential("Stripe", "prod", "sk-prod");
    await storeCredential("Stripe", "dev", "sk-dev");
    const ambiguous = await createMutation({
      operation: "delete",
      service: "stripe",
    });
    expect(ambiguous.statusCode).toBe(409);
    const ambiguousBody = ambiguous.json() as { error: string; candidates: unknown[] };
    expect(ambiguousBody.error).toBe("ambiguous_credential");
    expect(ambiguousBody.candidates).toHaveLength(2);

    const missing = await createMutation({
      operation: "edit",
      reference: "vault://missing",
      changes: { allowed_hosts: { mode: "add", hosts: ["api.example.test"] } },
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ error: "credential_not_found" });
  });

  it("cannot replay a credential-mutation mandate as payment or a payment mandate as mutation", async () => {
    const reference = await storeCredential();
    const mutationCreated = await createMutation({ operation: "delete", reference });
    const mutationId = (mutationCreated.json() as { approval_id: string }).approval_id;
    const mutationCeremonyBody = await mutationCeremony(mutationId);
    const mutationJws = await signHash(
      mutationCeremonyBody.payload_sha256,
      CREDENTIAL_MUTATION_VOUCH_CONTEXT,
      "mandate_mutation",
    );

    const paymentCreated = await server.inject({
      method: "POST",
      url: "/v1/pay/approvals",
      headers: { authorization: `Bearer ${agentToken}`, "x-squire-agent-identity": "Codex" },
      payload: {
        merchant: "Example Shop",
        checkout_origin: "https://checkout.example.test",
        amount_cents: 1200,
        currency: "USD",
        card_ref: "card_synthetic",
        operator_pubkey: "c3ludGhldGljLW9wZXJhdG9yLWtleQ",
        item: "Example item",
        reason: "Replay isolation test",
      },
    });
    expect(paymentCreated.statusCode).toBe(201);
    const payment = paymentCreated.json() as {
      id: string;
      nonce: string;
      agent: string;
      account_binding: string;
    };
    const recipientHash = createHash("sha256")
      .update(Buffer.from("c3ludGhldGljLW9wZXJhdG9yLWtleQ", "base64url"))
      .digest("base64url");
    const paymentHash = hashVouchPayload({
      account_binding: payment.account_binding,
      agent: payment.agent,
      amount_cents: 1200,
      approval_id: payment.id,
      card_ref: "card_synthetic",
      checkout_origin: "https://checkout.example.test",
      currency: "USD",
      item: "Example item",
      merchant: "Example Shop",
      nonce: payment.nonce,
      reason: "Replay isolation test",
      recipient_pubkey_hash: recipientHash,
    }).toString("base64url");
    const paymentJws = await signHash(paymentHash, PAYMENT_VOUCH_CONTEXT, "mandate_payment");

    // Payments use the same verifier: matching claims with a corrupted
    // signature still fail before a candidate is stored.
    const paymentJwsParts = paymentJws.split(".");
    const paymentSignature = paymentJwsParts[2]!;
    const badPaymentJws = `${paymentJwsParts[0]}.${paymentJwsParts[1]}.${
      paymentSignature[0] === "A" ? "B" : "A"
    }${paymentSignature.slice(1)}`;
    const badPaymentSignature = await server.inject({
      method: "POST",
      url: `/v1/pay/approvals/${payment.id}/approve`,
      headers: { cookie: webCookie },
      payload: { jws: badPaymentJws, sealed_card: "c2VhbGVkLWNhcmQ" },
    });
    expect(badPaymentSignature.statusCode).toBe(403);
    expect((badPaymentSignature.json() as { error: string }).error).toBe(
      "mandate_verification_failed",
    );

    const paymentAsMutation = await server.inject({
      method: "POST",
      url: `/v1/vault/mutation-approvals/${mutationId}/approve`,
      headers: { cookie: webCookie },
      payload: { jws: paymentJws },
    });
    expect(paymentAsMutation.statusCode).toBe(403);
    expect(await deps.credentialStore.findActive(reference)).not.toBeNull();

    const mutationAsPayment = await server.inject({
      method: "POST",
      url: `/v1/pay/approvals/${payment.id}/approve`,
      headers: { cookie: webCookie },
      payload: { jws: mutationJws, sealed_card: "c2VhbGVkLWNhcmQ" },
    });
    expect(mutationAsPayment.statusCode).toBe(403);
    expect((mutationAsPayment.json() as { error: string }).error).toBe(
      "payment_approval_binding_mismatch",
    );

    const validPayment = await server.inject({
      method: "POST",
      url: `/v1/pay/approvals/${payment.id}/approve`,
      headers: { cookie: webCookie },
      payload: { jws: paymentJws, sealed_card: "c2VhbGVkLWNhcmQ" },
    });
    expect(validPayment.statusCode).toBe(202);

    const storedMutation = await deps.credentialMutationApprovalStore.getById(mutationId);
    expect(storedMutation).not.toBeNull();
    expect(hashVouchPayload(credentialMutationPayload(storedMutation!)).toString("base64url")).toBe(
      mutationCeremonyBody.payload_sha256,
    );
  });
});
