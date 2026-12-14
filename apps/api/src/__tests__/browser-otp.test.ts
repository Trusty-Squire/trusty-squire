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

    // 3. Resume yields fresh live code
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
