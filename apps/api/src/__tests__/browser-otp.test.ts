import type { FastifyInstance } from "fastify";
import { constants, generateKeyPairSync, privateDecrypt } from "node:crypto";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { VAULT_AUDIT_TYPES, generateTotpCode } from "@trusty-squire/vault";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { issueAgentSession } from "../auth/agent.js";
import { issueSession, SESSION_COOKIE_NAME, signSessionJwt } from "../auth/session.js";
import { buildInMemoryDeps, type ApiDeps } from "../services/deps.js";
import {
  CREDENTIAL_FETCH_VOUCH_CONTEXT,
  CREDENTIAL_MUTATION_VOUCH_CONTEXT,
  TOTP_RELEASE_VOUCH_CONTEXT,
  createVouchMandateVerifier,
  hashVouchPayload,
  type VouchMandateVerifier,
} from "../services/vouch-mandate.js";
import { buildServer } from "../server.js";

const SESSION_SECRET = "browser-otp-test-session-secret";
const AUDIENCE = "browser-otp-test-customer";
const TOTP_SEED = "JBSWY3DPEHPK3PXP";
const OWNER_DEVICE_TOKEN = "dev_owner_totp_device";
const FOREIGN_DEVICE_TOKEN = "dev_foreign_totp_device";

type SigningKey = Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];

describe("server-derived browser-otp & TOTP vault lifecycle", () => {
  let server: FastifyInstance;
  let deps: ApiDeps;
  let nowMs: number;
  let accountId: string;
  let agentToken: string;
  let webCookie: string;
  let signingKey: SigningKey;
  let vouchVerifier: VouchMandateVerifier;
  let brokerPublicKey: string;
  let brokerPrivateKey: string;

  beforeEach(async () => {
    nowMs = Date.now();
    vi.stubEnv("VOUCHFLOW_CUSTOMER_ID", AUDIENCE);
    const keys = await generateKeyPair("ES256");
    signingKey = keys.privateKey;
    const publicJwk = await exportJWK(keys.publicKey);
    publicJwk.kid = "browser-otp-test-key";

    const rsa = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    brokerPublicKey = rsa.publicKey;
    brokerPrivateKey = rsa.privateKey;

    deps = buildInMemoryDeps({ sessionSecret: SESSION_SECRET, now: () => new Date(nowMs) });
    vouchVerifier = createVouchMandateVerifier(
      async () => Response.json({ keys: [publicJwk] }),
      "https://vouchflow.test",
    );
    server = await buildServer({ deps, vouchVerifier });

    const account = await deps.accountStore.createAccount("totp@example.test", "Totp User");
    accountId = account.id;

    const agentSession = issueAgentSession({
      account_id: accountId,
      agent_identity: "codex",
      agent_version: "test",
      now: new Date(nowMs),
    });
    await deps.agentSessionStore.insert(agentSession.record);
    agentToken = agentSession.raw_token;

    const webSession = issueSession({
      account_id: accountId,
      now: new Date(nowMs),
      ip: "127.0.0.1",
      user_agent: "vitest",
    });
    await deps.sessionStore.insert(webSession.record);
    const jwt = signSessionJwt(webSession.jwt, SESSION_SECRET);
    webCookie = `${SESSION_COOKIE_NAME}=${jwt}`;

    const reg = await server.inject({
      method: "POST",
      url: "/v1/vouchflow/devices",
      headers: { cookie: webCookie },
      payload: { device_token: OWNER_DEVICE_TOKEN },
    });
    expect(reg.statusCode).toBe(204);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await server.close();
  });

  function decryptSealed(ciphertext: string): string {
    return privateDecrypt(
      {
        key: brokerPrivateKey,
        padding: constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: "sha256",
      },
      Buffer.from(ciphertext, "base64"),
    ).toString("utf8");
  }

  async function signMandate(
    payload: unknown,
    context: string,
    deviceToken = OWNER_DEVICE_TOKEN,
  ): Promise<string> {
    const hash = hashVouchPayload(payload).toString("base64url");
    return await new SignJWT({
      context,
      payload_sha256: hash,
      confidence: "high",
      device_token: deviceToken,
      signing_device_id: "sdev_owner_1",
    })
      .setProtectedHeader({ alg: "ES256", kid: "browser-otp-test-key" })
      .setIssuer("https://vouchflow.dev")
      .setAudience(AUDIENCE)
      .setJti(`jti_${Math.random().toString(36).slice(2)}`)
      .setIssuedAt(Math.floor(nowMs / 1000))
      .setExpirationTime(Math.floor(nowMs / 1000) + 300)
      .sign(signingKey);
  }

  it("refuses raw TOTP seeds on /v1/vault/browser-fill and validates seeds on store", async () => {
    const bad = await server.inject({
      method: "POST",
      url: "/v1/vault/credentials/manual",
      headers: { cookie: webCookie },
      payload: {
        service: "github.com",
        auth_strategy: "username_password",
        login_hosts: ["github.com"],
        fields: { login: "alice", password: "pw", totp_secret: "otpauth://hotp/Test?secret=JBSWY3DPEHPK3PXP" },
      },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBe("unsupported_otp_type");

    const created = await server.inject({
      method: "POST",
      url: "/v1/vault/credentials/manual",
      headers: { cookie: webCookie },
      payload: {
        service: "github.com",
        auth_strategy: "username_password",
        login_hosts: ["github.com"],
        fields: { login: "alice", password: "pw", totp_secret: TOTP_SEED },
      },
    });
    expect(created.statusCode).toBe(201);
    const body = created.json();
    // Defaults to Vouchflow ON by default!
    expect(body.has_totp).toBe(true);
    expect(body.require_vouchflow_for_2fa).toBe(true);

    // browser-fill MUST refuse raw TOTP fields
    const fillAttempt = await server.inject({
      method: "POST",
      url: "/v1/vault/browser-fill",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        reference: body.reference,
        current_host: "https://github.com/login",
        fields: ["totp_secret"],
        encrypted_response_public_key: brokerPublicKey,
      },
    });
    expect(fillAttempt.statusCode).toBe(400);
    expect(fillAttempt.json().error).toBe("totp_must_use_browser_otp");
  });

  it("computes ephemeral TOTP server-side in auto mode and audits without leaking seed or code", async () => {
    const created = await server.inject({
      method: "POST",
      url: "/v1/vault/credentials/manual",
      headers: { cookie: webCookie },
      payload: {
        service: "dev.example.com",
        auth_strategy: "username_password",
        login_hosts: ["dev.example.com"],
        require_vouchflow_for_2fa: false,
        fields: { login: "bot@example.com", password: "pw", totp_secret: TOTP_SEED },
      },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().require_vouchflow_for_2fa).toBe(false);

    // Off-host must be refused
    const wrongHost = await server.inject({
      method: "POST",
      url: "/v1/vault/browser-otp",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        reference: created.json().reference,
        current_host: "https://evil-phish.example/login",
        encrypted_response_public_key: brokerPublicKey,
      },
    });
    expect(wrongHost.statusCode).toBe(403);
    expect(wrongHost.json().error).toBe("login_host_not_allowed");

    // Origin-matched request with no explicit reference resolves automatically
    const otpRes = await server.inject({
      method: "POST",
      url: "/v1/vault/browser-otp",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        current_host: "https://dev.example.com/2fa",
        encrypted_response_public_key: brokerPublicKey,
      },
    });
    expect(otpRes.statusCode).toBe(200);
    const otpJson = otpRes.json();
    expect(otpJson.status).toBe("available");
    expect(JSON.stringify(otpJson)).not.toContain(TOTP_SEED);

    const expectedCode = generateTotpCode(TOTP_SEED, nowMs)!;
    expect(JSON.stringify(otpJson)).not.toContain(expectedCode);
    expect(decryptSealed(otpJson.encrypted_code)).toBe(expectedCode);

    const events = await deps.vaultAuditStore.list(accountId);
    const releaseEvent = events.find((e) => e.type === VAULT_AUDIT_TYPES.totpReleased);
    expect(releaseEvent).toBeDefined();
    expect(releaseEvent?.payload.totp_mode).toBe("auto");
    expect(releaseEvent?.payload.target_host).toBe("dev.example.com");
    expect(JSON.stringify(releaseEvent)).not.toContain(TOTP_SEED);
    expect(JSON.stringify(releaseEvent)).not.toContain(expectedCode);
  });

  it("gates TOTP behind Vouchflow by default, rejects wrong context/device, and computes a fresh code on resume", async () => {
    const created = await server.inject({
      method: "POST",
      url: "/v1/vault/credentials/manual",
      headers: { cookie: webCookie },
      payload: {
        service: "github.com",
        auth_strategy: "username_password",
        login_hosts: ["github.com"],
        fields: { login: "alice", password: "pw", totp_secret: TOTP_SEED },
      },
    });
    const reference = created.json().reference as string;

    // 1. Start returns 202 approval_pending (never leaks code or seed)
    const start = await server.inject({
      method: "POST",
      url: "/v1/vault/browser-otp",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        reference,
        current_host: "https://github.com/sessions/two-factor",
        encrypted_response_public_key: brokerPublicKey,
        reason: "Complete GitHub 2FA sign-in",
      },
    });
    expect(start.statusCode).toBe(202);
    const approvalId = start.json().approval_id as string;
    expect(start.json().status).toBe("approval_pending");
    expect(start.json().approval_url).toContain(`/vault/otp/${approvalId}`);

    // 2. Fetch ceremony payload
    const ceremonyRes = await server.inject({
      method: "GET",
      url: `/v1/vault/otp-approvals/${approvalId}/ceremony`,
    });
    expect(ceremonyRes.statusCode).toBe(200);
    const ceremony = ceremonyRes.json();
    expect(ceremony.target_host).toBe("github.com");
    expect(ceremony.reason).toBe("Complete GitHub 2FA sign-in");

    // Wrong Vouchflow context is rejected
    const wrongContextJws = await signMandate(ceremony.payload, CREDENTIAL_FETCH_VOUCH_CONTEXT);
    const wrongContextApprove = await server.inject({
      method: "POST",
      url: `/v1/vault/otp-approvals/${approvalId}/approve`,
      payload: { jws: wrongContextJws },
    });
    expect(wrongContextApprove.statusCode).toBe(403);
    expect(wrongContextApprove.json().error).toBe("invalid_mandate_context");

    // Stranger's device is rejected
    const foreignDeviceJws = await signMandate(
      ceremony.payload,
      TOTP_RELEASE_VOUCH_CONTEXT,
      FOREIGN_DEVICE_TOKEN,
    );
    const foreignApprove = await server.inject({
      method: "POST",
      url: `/v1/vault/otp-approvals/${approvalId}/approve`,
      payload: { jws: foreignDeviceJws },
    });
    expect(foreignApprove.statusCode).toBe(403);
    expect(foreignApprove.json().error).toBe("mandate_signer_not_authorized");

    // Owner device with correct context succeeds
    const ownerJws = await signMandate(ceremony.payload, TOTP_RELEASE_VOUCH_CONTEXT);
    const approveRes = await server.inject({
      method: "POST",
      url: `/v1/vault/otp-approvals/${approvalId}/approve`,
      payload: { jws: ownerJws },
    });
    expect(approveRes.statusCode).toBe(200);
    expect(approveRes.json().status).toBe("approved");

    // Advance clock 45s into a NEW TOTP window before broker resumes!
    nowMs += 45_000;
    const expectedFreshCode = generateTotpCode(TOTP_SEED, nowMs)!;
    const oldCode = generateTotpCode(TOTP_SEED, nowMs - 45_000)!;
    expect(expectedFreshCode).not.toBe(oldCode);

    // 2b. A different agent on the SAME account cannot redeem or burn codex's approval
    const otherAgent = issueAgentSession({
      account_id: accountId,
      agent_identity: "claude-code",
      agent_version: "test",
      now: new Date(nowMs),
    });
    await deps.agentSessionStore.insert(otherAgent.record);
    const otherAgentAttempt = await server.inject({
      method: "POST",
      url: "/v1/vault/browser-otp",
      headers: { authorization: `Bearer ${otherAgent.raw_token}` },
      payload: {
        reference,
        current_host: "https://github.com/sessions/two-factor",
        encrypted_response_public_key: brokerPublicKey,
        approval_id: approvalId,
      },
    });
    expect(otherAgentAttempt.statusCode).toBe(403);
    expect(otherAgentAttempt.json().error).toBe("approval_binding_mismatch");

    // 2c. An invalid recipient public key returns 400 WITHOUT burning the approval
    const badKeyAttempt = await server.inject({
      method: "POST",
      url: "/v1/vault/browser-otp",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        reference,
        current_host: "https://github.com/sessions/two-factor",
        encrypted_response_public_key: "not-a-valid-pem",
        approval_id: approvalId,
      },
    });
    expect(badKeyAttempt.statusCode).toBe(400);
    expect(badKeyAttempt.json().error).toBe("invalid_public_key");

    // 3. Original agent resumes with valid key and gets fresh live code
    const resume = await server.inject({
      method: "POST",
      url: "/v1/vault/browser-otp",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        reference,
        current_host: "https://github.com/sessions/two-factor",
        encrypted_response_public_key: brokerPublicKey,
        approval_id: approvalId,
      },
    });
    expect(resume.statusCode).toBe(200);
    expect(resume.json().status).toBe("available");
    expect(decryptSealed(resume.json().encrypted_code)).toBe(expectedFreshCode);

    // Verify signing_device_id is persisted and recorded on the successful release audit event
    const events = await deps.vaultAuditStore.list(accountId);
    const successRelease = events.find(
      (e) =>
        e.type === VAULT_AUDIT_TYPES.totpReleased &&
        e.payload.approval_id === approvalId &&
        e.payload.outcome === "success",
    );
    expect(successRelease).toBeDefined();
    expect(successRelease?.payload.signing_device_id).toBe("sdev_owner_1");

    // 4. Replay of single-use approval_id is refused
    const replay = await server.inject({
      method: "POST",
      url: "/v1/vault/browser-otp",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        reference,
        current_host: "https://github.com/sessions/two-factor",
        encrypted_response_public_key: brokerPublicKey,
        approval_id: approvalId,
      },
    });
    expect(replay.statusCode).toBe(409);
    expect(replay.json().error).toBe("approval_already_consumed");
  });

  it("excludes TOTP aliases from agent fetch_credential (new & in-flight) while still allowing ordinary login fields", async () => {
    const created = await server.inject({
      method: "POST",
      url: "/v1/vault/credentials/manual",
      headers: { cookie: webCookie },
      payload: {
        service: "gitlab.com",
        auth_strategy: "username_password",
        login_hosts: ["gitlab.com"],
        fields: { login: "alice@gitlab.test", password: "ordinary-password", totp_secret: TOTP_SEED },
      },
    });
    expect(created.statusCode).toBe(201);
    const reference = created.json().reference as string;

    // 1. Named TOTP alias request is rejected at creation
    for (const alias of ["totp_secret", "otp_secret", "otpauth", "totp"]) {
      const blocked = await server.inject({
        method: "POST",
        url: "/v1/vault/fetch-approvals",
        headers: { authorization: `Bearer ${agentToken}` },
        payload: { reference, field: alias },
      });
      expect(blocked.statusCode).toBe(400);
      expect(blocked.json().error).toBe("totp_must_use_browser_otp");
    }

    // 2. Whole-credential agent reveal excludes totp_secret and returns ordinary login fields
    const wholeStart = await server.inject({
      method: "POST",
      url: "/v1/vault/fetch-approvals",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: { reference },
    });
    expect(wholeStart.statusCode).toBe(201);
    expect(wholeStart.json().field_names).toEqual(["login", "password"]);
    const wholeId = wholeStart.json().approval_id as string;
    const wholeCeremony = (
      await server.inject({
        method: "GET",
        url: `/v1/vault/fetch-approvals/${wholeId}/ceremony`,
      })
    ).json();
    const wholeJws = await signMandate(wholeCeremony.payload, CREDENTIAL_FETCH_VOUCH_CONTEXT);
    expect(
      (
        await server.inject({
          method: "POST",
          url: `/v1/vault/fetch-approvals/${wholeId}/approve`,
          payload: { jws: wholeJws },
        })
      ).statusCode,
    ).toBe(200);
    const wholeClaim = await server.inject({
      method: "GET",
      url: `/v1/vault/fetch-approvals/${wholeId}`,
      headers: { authorization: `Bearer ${agentToken}` },
    });
    expect(wholeClaim.statusCode).toBe(200);
    expect(wholeClaim.json().fields).toEqual({
      login: "alice@gitlab.test",
      password: "ordinary-password",
    });
    expect(JSON.stringify(wholeClaim.json())).not.toContain(TOTP_SEED);

    // 3. In-flight whole-credential approval (pre-existing with totp_secret in fieldNames) excludes totp_secret on claim
    const inflightWholeId = await deps.credentialFetchApprovalStore.create(accountId, {
      credentialReference: reference,
      credentialService: "gitlab.com",
      credentialLabel: "default",
      field: null,
      fieldNames: ["login", "password", "totp_secret"],
      nonce: "nonce_inflight_whole",
      agent: "codex",
      requesterKind: "agent",
      reason: null,
      intentHash: "intent_inflight_whole",
      expiresAt: new Date(nowMs + 60_000),
    });
    await deps.credentialFetchApprovalStore.approve(inflightWholeId, "m_inflight_1");
    const inflightWholeClaim = await server.inject({
      method: "GET",
      url: `/v1/vault/fetch-approvals/${inflightWholeId}`,
      headers: { authorization: `Bearer ${agentToken}` },
    });
    expect(inflightWholeClaim.statusCode).toBe(200);
    expect(inflightWholeClaim.json().fields).toEqual({
      login: "alice@gitlab.test",
      password: "ordinary-password",
    });
    expect(JSON.stringify(inflightWholeClaim.json())).not.toContain(TOTP_SEED);

    // 4. In-flight named totp_secret approval is refused on claim
    const inflightNamedId = await deps.credentialFetchApprovalStore.create(accountId, {
      credentialReference: reference,
      credentialService: "gitlab.com",
      credentialLabel: "default",
      field: "totp_secret",
      fieldNames: ["login", "password", "totp_secret"],
      nonce: "nonce_inflight_named",
      agent: "codex",
      requesterKind: "agent",
      reason: null,
      intentHash: "intent_inflight_named",
      expiresAt: new Date(nowMs + 60_000),
    });
    await deps.credentialFetchApprovalStore.approve(inflightNamedId, "m_inflight_2");
    const inflightNamedClaim = await server.inject({
      method: "GET",
      url: `/v1/vault/fetch-approvals/${inflightNamedId}`,
      headers: { authorization: `Bearer ${agentToken}` },
    });
    expect(inflightNamedClaim.statusCode).toBe(400);
    expect(inflightNamedClaim.json().error).toBe("totp_must_use_browser_otp");
    expect(JSON.stringify(inflightNamedClaim.json())).not.toContain(TOTP_SEED);
  });

  it("refuses PUT/DELETE /totp on non-login API key credentials", async () => {
    const apiKey = await server.inject({
      method: "POST",
      url: "/v1/vault/credentials/manual",
      headers: { cookie: webCookie },
      payload: {
        service: "openai",
        value: "sk-test-api-key-value",
      },
    });
    expect(apiKey.statusCode).toBe(201);
    const list = (
      await server.inject({
        method: "GET",
        url: "/v1/vault/credentials",
        headers: { cookie: webCookie },
      })
    ).json();
    const apiKeyId = list.credentials[0].id as string;

    const putRes = await server.inject({
      method: "PUT",
      url: `/v1/vault/credentials/${apiKeyId}/totp`,
      headers: { cookie: webCookie },
      payload: { totp_secret: TOTP_SEED },
    });
    expect(putRes.statusCode).toBe(400);
    expect(putRes.json().error).toBe("unsupported_credential_type");

    const delRes = await server.inject({
      method: "DELETE",
      url: `/v1/vault/credentials/${apiKeyId}/totp`,
      headers: { cookie: webCookie },
    });
    expect(delRes.statusCode).toBe(400);
    expect(delRes.json().error).toBe("unsupported_credential_type");
  });

  it("marks approval failed (not consumed) and audits error when post-claim decrypt fails", async () => {
    const created = await server.inject({
      method: "POST",
      url: "/v1/vault/credentials/manual",
      headers: { cookie: webCookie },
      payload: {
        service: "fail.example.com",
        auth_strategy: "username_password",
        login_hosts: ["fail.example.com"],
        fields: { login: "alice", password: "pw", totp_secret: TOTP_SEED },
      },
    });
    const reference = created.json().reference as string;

    const start = await server.inject({
      method: "POST",
      url: "/v1/vault/browser-otp",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        reference,
        current_host: "https://fail.example.com/2fa",
        encrypted_response_public_key: brokerPublicKey,
      },
    });
    const approvalId = start.json().approval_id as string;
    const ceremony = (
      await server.inject({
        method: "GET",
        url: `/v1/vault/otp-approvals/${approvalId}/ceremony`,
      })
    ).json();
    const jws = await signMandate(ceremony.payload, TOTP_RELEASE_VOUCH_CONTEXT);
    expect(
      (
        await server.inject({
          method: "POST",
          url: `/v1/vault/otp-approvals/${approvalId}/approve`,
          payload: { jws },
        })
      ).statusCode,
    ).toBe(200);

    // Simulate a decrypt/KMS failure happening right after claim
    vi.spyOn(deps.vault, "retrieveForAgentBrowserFill").mockRejectedValueOnce(
      new Error("simulated kms outage"),
    );
    const failedResume = await server.inject({
      method: "POST",
      url: "/v1/vault/browser-otp",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        reference,
        current_host: "https://fail.example.com/2fa",
        encrypted_response_public_key: brokerPublicKey,
        approval_id: approvalId,
      },
    });
    expect(failedResume.statusCode).toBe(500);

    // Ceremony status MUST report "failed", NEVER "consumed"!
    const afterCeremony = (
      await server.inject({
        method: "GET",
        url: `/v1/vault/otp-approvals/${approvalId}/ceremony`,
      })
    ).json();
    expect(afterCeremony.status).toBe("failed");

    const events = await deps.vaultAuditStore.list(accountId);
    const errEvent = events.find(
      (e) =>
        e.type === VAULT_AUDIT_TYPES.totpReleased &&
        e.payload.approval_id === approvalId &&
        e.payload.outcome === "internal_error",
    );
    expect(errEvent).toBeDefined();
    expect(errEvent?.payload.signing_device_id).toBe("sdev_owner_1");
  });

  it("withholds TOTP seed when an agent claims a web-created fetch approval while preserving ordinary login fields", async () => {
    const created = await server.inject({
      method: "POST",
      url: "/v1/vault/credentials/manual",
      headers: { cookie: webCookie },
      payload: {
        service: "bitbucket.org",
        auth_strategy: "username_password",
        login_hosts: ["bitbucket.org"],
        fields: { login: "alice@bb.test", password: "bb-password", totp_secret: TOTP_SEED },
      },
    });
    expect(created.statusCode).toBe(201);
    const reference = created.json().reference as string;

    // 1. Web user creates a whole-credential approval (which includes totp_secret for the web owner)
    const webWholeStart = await server.inject({
      method: "POST",
      url: "/v1/vault/fetch-approvals",
      headers: { cookie: webCookie },
      payload: { reference },
    });
    expect(webWholeStart.statusCode).toBe(201);
    const webWholeId = webWholeStart.json().approval_id as string;
    const webWholeCeremony = (
      await server.inject({
        method: "GET",
        url: `/v1/vault/fetch-approvals/${webWholeId}/ceremony`,
      })
    ).json();
    const webWholeJws = await signMandate(webWholeCeremony.payload, CREDENTIAL_FETCH_VOUCH_CONTEXT);
    expect(
      (
        await server.inject({
          method: "POST",
          url: `/v1/vault/fetch-approvals/${webWholeId}/approve`,
          payload: { jws: webWholeJws },
        })
      ).statusCode,
    ).toBe(200);

    // Agent claims that web-created approval: seed MUST be withheld, login+password preserved!
    const agentClaimWhole = await server.inject({
      method: "GET",
      url: `/v1/vault/fetch-approvals/${webWholeId}`,
      headers: { authorization: `Bearer ${agentToken}` },
    });
    expect(agentClaimWhole.statusCode).toBe(200);
    expect(agentClaimWhole.json().fields).toEqual({
      login: "alice@bb.test",
      password: "bb-password",
    });
    expect(JSON.stringify(agentClaimWhole.json())).not.toContain(TOTP_SEED);

    // 2. Web user creates a named totp_secret approval; agent trying to claim it is refused!
    const webNamedStart = await server.inject({
      method: "POST",
      url: "/v1/vault/fetch-approvals",
      headers: { cookie: webCookie },
      payload: { reference, field: "totp_secret" },
    });
    expect(webNamedStart.statusCode).toBe(201);
    const webNamedId = webNamedStart.json().approval_id as string;
    const webNamedCeremony = (
      await server.inject({
        method: "GET",
        url: `/v1/vault/fetch-approvals/${webNamedId}/ceremony`,
      })
    ).json();
    const webNamedJws = await signMandate(webNamedCeremony.payload, CREDENTIAL_FETCH_VOUCH_CONTEXT);
    expect(
      (
        await server.inject({
          method: "POST",
          url: `/v1/vault/fetch-approvals/${webNamedId}/approve`,
          payload: { jws: webNamedJws },
        })
      ).statusCode,
    ).toBe(200);

    const agentClaimNamed = await server.inject({
      method: "GET",
      url: `/v1/vault/fetch-approvals/${webNamedId}`,
      headers: { authorization: `Bearer ${agentToken}` },
    });
    expect(agentClaimNamed.statusCode).toBe(400);
    expect(agentClaimNamed.json().error).toBe("totp_must_use_browser_otp");
    expect(JSON.stringify(agentClaimNamed.json())).not.toContain(TOTP_SEED);
  });

  it("does not report consumed while release is paused in flight or when success audit fails", async () => {
    const created = await server.inject({
      method: "POST",
      url: "/v1/vault/credentials/manual",
      headers: { cookie: webCookie },
      payload: {
        service: "pause.example.com",
        auth_strategy: "username_password",
        login_hosts: ["pause.example.com"],
        fields: { login: "alice", password: "pw", totp_secret: TOTP_SEED },
      },
    });
    const reference = created.json().reference as string;

    // --- Part A: Poll during a paused release ---
    const start1 = await server.inject({
      method: "POST",
      url: "/v1/vault/browser-otp",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        reference,
        current_host: "https://pause.example.com/2fa",
        encrypted_response_public_key: brokerPublicKey,
      },
    });
    const approvalId1 = start1.json().approval_id as string;
    const ceremony1 = (
      await server.inject({
        method: "GET",
        url: `/v1/vault/otp-approvals/${approvalId1}/ceremony`,
      })
    ).json();
    expect(
      (
        await server.inject({
          method: "POST",
          url: `/v1/vault/otp-approvals/${approvalId1}/approve`,
          payload: { jws: await signMandate(ceremony1.payload, TOTP_RELEASE_VOUCH_CONTEXT) },
        })
      ).statusCode,
    ).toBe(200);

    let releaseDecrypt!: () => void;
    let decryptEntered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      decryptEntered = resolve;
    });
    const origRetrieve = deps.vault.retrieveForAgentBrowserFill.bind(deps.vault);
    const retrieveSpy = vi
      .spyOn(deps.vault, "retrieveForAgentBrowserFill")
      .mockImplementationOnce(async (...args) => {
        decryptEntered();
        await new Promise<void>((resolve) => {
          releaseDecrypt = resolve;
        });
        return origRetrieve(...args);
      });

    const inFlightResume = server.inject({
      method: "POST",
      url: "/v1/vault/browser-otp",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        reference,
        current_host: "https://pause.example.com/2fa",
        encrypted_response_public_key: brokerPublicKey,
        approval_id: approvalId1,
      },
    });
    await enteredPromise;

    // While paused mid-release, polling MUST NOT report consumed and deliveredAt MUST be null!
    const pollDuring = (
      await server.inject({
        method: "GET",
        url: `/v1/vault/otp-approvals/${approvalId1}`,
        headers: { authorization: `Bearer ${agentToken}` },
      })
    ).json();
    const ceremonyDuring = (
      await server.inject({
        method: "GET",
        url: `/v1/vault/otp-approvals/${approvalId1}/ceremony`,
      })
    ).json();
    expect(pollDuring.status).toBe("approved");
    expect(ceremonyDuring.status).toBe("approved");
    expect((await deps.totpReleaseApprovalStore.getById(approvalId1))?.deliveredAt).toBeNull();

    // A concurrent duplicate resume while claiming is still rejected 409!
    const dupResume = await server.inject({
      method: "POST",
      url: "/v1/vault/browser-otp",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        reference,
        current_host: "https://pause.example.com/2fa",
        encrypted_response_public_key: brokerPublicKey,
        approval_id: approvalId1,
      },
    });
    expect(dupResume.statusCode).toBe(409);

    // Unblock release -> now completes and reports consumed!
    releaseDecrypt();
    const completed = await inFlightResume;
    expect(completed.statusCode).toBe(200);
    expect(completed.json().status).toBe("available");
    expect(
      (
        await server.inject({
          method: "GET",
          url: `/v1/vault/otp-approvals/${approvalId1}/ceremony`,
        })
      ).json().status,
    ).toBe("consumed");
    expect((await deps.totpReleaseApprovalStore.getById(approvalId1))?.deliveredAt).not.toBeNull();
    retrieveSpy.mockRestore();

    // --- Part B: Audit failure during release marks approval failed, NOT consumed ---
    const start2 = await server.inject({
      method: "POST",
      url: "/v1/vault/browser-otp",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        reference,
        current_host: "https://pause.example.com/2fa",
        encrypted_response_public_key: brokerPublicKey,
      },
    });
    const approvalId2 = start2.json().approval_id as string;
    const ceremony2 = (
      await server.inject({
        method: "GET",
        url: `/v1/vault/otp-approvals/${approvalId2}/ceremony`,
      })
    ).json();
    expect(
      (
        await server.inject({
          method: "POST",
          url: `/v1/vault/otp-approvals/${approvalId2}/approve`,
          payload: { jws: await signMandate(ceremony2.payload, TOTP_RELEASE_VOUCH_CONTEXT) },
        })
      ).statusCode,
    ).toBe(200);

    const origRecord = deps.vaultAuditStore.record.bind(deps.vaultAuditStore);
    const auditSpy = vi
      .spyOn(deps.vaultAuditStore, "record")
      .mockImplementation(async (event) => {
        if (event.type === VAULT_AUDIT_TYPES.totpReleased && event.payload.outcome === "success") {
          throw new Error("simulated audit store outage");
        }
        return origRecord(event);
      });

    const auditFailRes = await server.inject({
      method: "POST",
      url: "/v1/vault/browser-otp",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        reference,
        current_host: "https://pause.example.com/2fa",
        encrypted_response_public_key: brokerPublicKey,
        approval_id: approvalId2,
      },
    });
    expect(auditFailRes.statusCode).toBe(500);
    auditSpy.mockRestore();

    const pollAfterAuditFail = (
      await server.inject({
        method: "GET",
        url: `/v1/vault/otp-approvals/${approvalId2}`,
        headers: { authorization: `Bearer ${agentToken}` },
      })
    ).json();
    const ceremonyAfterAuditFail = (
      await server.inject({
        method: "GET",
        url: `/v1/vault/otp-approvals/${approvalId2}/ceremony`,
      })
    ).json();
    expect(pollAfterAuditFail.status).toBe("failed");
    expect(ceremonyAfterAuditFail.status).toBe("failed");
    const rec2 = await deps.totpReleaseApprovalStore.getById(approvalId2);
    expect(rec2?.deliveredAt).toBeNull();
    expect(rec2?.failureCode).toBe("audit_failed");
  });

  it("expires abandoned claiming reservations consistently across polling, resume, and late workers", async () => {
    const created = await server.inject({
      method: "POST",
      url: "/v1/vault/credentials/manual",
      headers: { cookie: webCookie },
      payload: {
        service: "abandoned.example.com",
        auth_strategy: "username_password",
        login_hosts: ["abandoned.example.com"],
        fields: { login: "alice", password: "pw", totp_secret: TOTP_SEED },
        require_vouchflow_for_2fa: true,
      },
    });
    const reference = created.json().reference as string;

    const makeApproved = async (): Promise<string> => {
      const started = await server.inject({
        method: "POST",
        url: "/v1/vault/browser-otp",
        headers: { authorization: `Bearer ${agentToken}` },
        payload: {
          reference,
          current_host: "https://abandoned.example.com/2fa",
          encrypted_response_public_key: brokerPublicKey,
        },
      });
      const id = started.json().approval_id as string;
      const ceremony = (
        await server.inject({ method: "GET", url: `/v1/vault/otp-approvals/${id}/ceremony` })
      ).json();
      expect(
        (
          await server.inject({
            method: "POST",
            url: `/v1/vault/otp-approvals/${id}/approve`,
            payload: { jws: await signMandate(ceremony.payload, TOTP_RELEASE_VOUCH_CONTEXT) },
          })
        ).statusCode,
      ).toBe(200);
      return id;
    };

    // Case 1: Worker reserves approval (approved -> claiming) and dies; clock advances past expiry.
    // Poll first, then retry — both must report "expired", never "approved" or 409 already_consumed.
    const id1 = await makeApproved();
    const claim1 = await deps.totpReleaseApprovalStore.claim(id1, accountId);
    expect(claim1.kind).toBe("claimed");
    const id2 = await makeApproved();
    const claim2 = await deps.totpReleaseApprovalStore.claim(id2, accountId);
    expect(claim2.kind).toBe("claimed");

    // Advance past the 5-minute approval TTL.
    nowMs += 6 * 60 * 1000;

    const poll1 = await server.inject({
      method: "GET",
      url: `/v1/vault/otp-approvals/${id1}`,
      headers: { authorization: `Bearer ${agentToken}` },
    });
    expect(poll1.statusCode).toBe(200);
    expect(poll1.json().status).toBe("expired");
    const ceremony1 = await server.inject({
      method: "GET",
      url: `/v1/vault/otp-approvals/${id1}/ceremony`,
    });
    expect(ceremony1.statusCode).toBe(200);
    expect(ceremony1.json().status).toBe("expired");
    const retry1 = await server.inject({
      method: "POST",
      url: "/v1/vault/browser-otp",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        reference,
        current_host: "https://abandoned.example.com/2fa",
        encrypted_response_public_key: brokerPublicKey,
        approval_id: id1,
      },
    });
    expect(retry1.statusCode).toBe(200);
    expect(retry1.json().status).toBe("expired");
    expect(retry1.json().encrypted_code).toBeUndefined();
    const rec1 = await deps.totpReleaseApprovalStore.getById(id1);
    expect(rec1?.status).toBe("failed");
    expect(rec1?.failureCode).toBe("expired");
    expect(rec1?.deliveredAt).toBeNull();

    // Case 2: Retry first on an abandoned claiming row past expiry, then poll.
    const retry2 = await server.inject({
      method: "POST",
      url: "/v1/vault/browser-otp",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        reference,
        current_host: "https://abandoned.example.com/2fa",
        encrypted_response_public_key: brokerPublicKey,
        approval_id: id2,
      },
    });
    expect(retry2.statusCode).toBe(200);
    expect(retry2.json().status).toBe("expired");
    expect(retry2.json().encrypted_code).toBeUndefined();
    const poll2 = await server.inject({
      method: "GET",
      url: `/v1/vault/otp-approvals/${id2}`,
      headers: { authorization: `Bearer ${agentToken}` },
    });
    expect(poll2.statusCode).toBe(200);
    expect(poll2.json().status).toBe("expired");

    // Case 3: Worker pauses during the audit write until AFTER expiry, so completeDelivery()
    // itself rejects finalization (row expired) and no code is returned.
    const id3 = await makeApproved();
    const origRecord = deps.vaultAuditStore.record.bind(deps.vaultAuditStore);
    let releaseAudit!: () => void;
    let enteredAudit!: () => void;
    const auditPaused = new Promise<void>((resolve) => {
      enteredAudit = resolve;
    });
    const auditGate = new Promise<void>((resolve) => {
      releaseAudit = resolve;
    });
    const auditSpy = vi
      .spyOn(deps.vaultAuditStore, "record")
      .mockImplementation(async (event) => {
        if (event.type === VAULT_AUDIT_TYPES.totpReleased && event.payload.outcome === "success") {
          enteredAudit();
          await auditGate;
        }
        return origRecord(event);
      });

    const lateWorkerPromise = server.inject({
      method: "POST",
      url: "/v1/vault/browser-otp",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        reference,
        current_host: "https://abandoned.example.com/2fa",
        encrypted_response_public_key: brokerPublicKey,
        approval_id: id3,
      },
    });
    await auditPaused;
    nowMs += 6 * 60 * 1000;
    releaseAudit();
    const lateWorkerRes = await lateWorkerPromise;
    auditSpy.mockRestore();

    expect(lateWorkerRes.statusCode).toBe(200);
    expect(lateWorkerRes.json().status).toBe("expired");
    expect(lateWorkerRes.json().encrypted_code).toBeUndefined();
    const rec3 = await deps.totpReleaseApprovalStore.getById(id3);
    expect(rec3?.status).toBe("failed");
    expect(rec3?.failureCode).toBe("expired");
    expect(rec3?.deliveredAt).toBeNull();
    const audits3 = (await deps.vaultAuditStore.list(accountId)).filter(
      (e) => e.payload.approval_id === id3,
    );
    expect(audits3.some((e) => e.payload.outcome === "success")).toBe(false);
    expect(audits3.filter((e) => e.payload.outcome === "expired")).toHaveLength(1);

    // Case 4: Worker pauses during vault decryption until AFTER expiry (and a poller expires it
    // first); resuming worker neither logs a success audit nor returns a code.
    const id4 = await makeApproved();
    const origRetrieve = deps.vault.retrieveForAgentBrowserFill.bind(deps.vault);
    let releaseDecrypt!: () => void;
    let enteredDecrypt!: () => void;
    const decryptPaused = new Promise<void>((resolve) => {
      enteredDecrypt = resolve;
    });
    const decryptGate = new Promise<void>((resolve) => {
      releaseDecrypt = resolve;
    });
    const decryptSpy = vi
      .spyOn(deps.vault, "retrieveForAgentBrowserFill")
      .mockImplementation(async (...args) => {
        enteredDecrypt();
        await decryptGate;
        return origRetrieve(...args);
      });

    const lateDecryptPromise = server.inject({
      method: "POST",
      url: "/v1/vault/browser-otp",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        reference,
        current_host: "https://abandoned.example.com/2fa",
        encrypted_response_public_key: brokerPublicKey,
        approval_id: id4,
      },
    });
    await decryptPaused;
    nowMs += 6 * 60 * 1000;
    const poll4 = await server.inject({
      method: "GET",
      url: `/v1/vault/otp-approvals/${id4}`,
      headers: { authorization: `Bearer ${agentToken}` },
    });
    expect(poll4.json().status).toBe("expired");
    releaseDecrypt();
    const lateDecryptRes = await lateDecryptPromise;
    decryptSpy.mockRestore();

    expect(lateDecryptRes.statusCode).toBe(200);
    expect(lateDecryptRes.json().status).toBe("expired");
    expect(lateDecryptRes.json().encrypted_code).toBeUndefined();
    const audits4 = (await deps.vaultAuditStore.list(accountId)).filter(
      (e) => e.payload.approval_id === id4,
    );
    expect(audits4.some((e) => e.payload.outcome === "success")).toBe(false);
    expect(audits4.filter((e) => e.payload.outcome === "expired")).toHaveLength(1);
  });

  it("does not block third-party external vault reveals for fields named otp_secret or totp", async () => {
    const extServer = await buildServer({
      deps,
      vouchVerifier,
      enableThirdPartyVaults: true,
    });
    try {
      const start = await extServer.inject({
        method: "POST",
        url: "/v1/vault/fetch-approvals",
        headers: { authorization: `Bearer ${agentToken}` },
        payload: {
          external_provider: "1password",
          reference: "op://Private/GitHub/otp_secret",
          field: "otp_secret",
        },
      });
      expect(start.statusCode).toBe(201);
      const id = start.json().approval_id as string;
      const ceremony = (
        await extServer.inject({
          method: "GET",
          url: `/v1/vault/fetch-approvals/${id}/ceremony`,
        })
      ).json();
      expect(
        (
          await extServer.inject({
            method: "POST",
            url: `/v1/vault/fetch-approvals/${id}/approve`,
            payload: { jws: await signMandate(ceremony.payload, CREDENTIAL_FETCH_VOUCH_CONTEXT) },
          })
        ).statusCode,
      ).toBe(200);
      const claimed = await extServer.inject({
        method: "GET",
        url: `/v1/vault/fetch-approvals/${id}`,
        headers: { authorization: `Bearer ${agentToken}` },
      });
      expect(claimed.statusCode).toBe(200);
      expect(claimed.json().status).toBe("consumed");
    } finally {
      await extServer.close();
    }
  });

  it("adds, replaces, toggles Vouchflow policy via signed mutation, and removes TOTP without wiping password", async () => {
    const created = await server.inject({
      method: "POST",
      url: "/v1/vault/credentials/manual",
      headers: { cookie: webCookie },
      payload: {
        service: "stripe.com",
        auth_strategy: "username_password",
        login_hosts: ["stripe.com"],
        fields: { login: "alice@stripe.test", password: "super-secret-password" },
      },
    });
    expect(created.statusCode).toBe(201);
    const listBefore = await server.inject({
      method: "GET",
      url: "/v1/vault/credentials",
      headers: { cookie: webCookie },
    });
    const credId = listBefore.json().credentials[0].id as string;
    const reference = listBefore.json().credentials[0].reference as string;
    expect(listBefore.json().credentials[0].has_totp).toBe(false);

    // Add TOTP via PUT /totp (defaults to require_vouchflow_for_2fa: true)
    const addTotp = await server.inject({
      method: "PUT",
      url: `/v1/vault/credentials/${credId}/totp`,
      headers: { cookie: webCookie },
      payload: { totp_secret: TOTP_SEED },
    });
    expect(addTotp.statusCode).toBe(200);
    expect(addTotp.json().has_totp).toBe(true);
    expect(addTotp.json().require_vouchflow_for_2fa).toBe(true);

    // Password is still intact via browser-fill
    const pwFill = await server.inject({
      method: "POST",
      url: "/v1/vault/browser-fill",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        reference,
        current_host: "https://stripe.com/login",
        fields: ["login", "password"],
        encrypted_response_public_key: brokerPublicKey,
      },
    });
    expect(pwFill.statusCode).toBe(200);
    expect(decryptSealed(pwFill.json().encrypted_fields.password)).toBe("super-secret-password");

    // Toggle require_vouchflow_for_2fa OFF via signed credential mutation approval
    const mutStart = await server.inject({
      method: "POST",
      url: "/v1/vault/mutation-approvals",
      headers: { cookie: webCookie },
      payload: {
        operation: "edit",
        reference,
        changes: { require_vouchflow_for_2fa: false },
      },
    });
    expect(mutStart.statusCode).toBe(201);
    const mutId = mutStart.json().approval_id as string;
    const mutCeremony = (
      await server.inject({
        method: "GET",
        url: `/v1/vault/mutation-approvals/${mutId}/ceremony`,
      })
    ).json();
    const mutJws = await signMandate(mutCeremony.payload, CREDENTIAL_MUTATION_VOUCH_CONTEXT);
    const mutApprove = await server.inject({
      method: "POST",
      url: `/v1/vault/mutation-approvals/${mutId}/approve`,
      payload: { jws: mutJws },
    });
    expect(mutApprove.statusCode).toBe(200);

    // Now browser-otp runs in auto mode!
    const autoOtp = await server.inject({
      method: "POST",
      url: "/v1/vault/browser-otp",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        reference,
        current_host: "https://stripe.com/login",
        encrypted_response_public_key: brokerPublicKey,
      },
    });
    expect(autoOtp.statusCode).toBe(200);
    expect(decryptSealed(autoOtp.json().encrypted_code)).toBe(generateTotpCode(TOTP_SEED, nowMs));

    // Delete TOTP keeps password intact
    const delTotp = await server.inject({
      method: "DELETE",
      url: `/v1/vault/credentials/${credId}/totp`,
      headers: { cookie: webCookie },
    });
    expect(delTotp.statusCode).toBe(200);
    expect(delTotp.json().removed).toBe(true);
    expect(delTotp.json().has_totp).toBe(false);
  });
});
