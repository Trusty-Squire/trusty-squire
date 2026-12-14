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
  createVouchMandateVerifier,
  hashVouchPayload,
  type VouchMandateVerifier,
} from "../services/vouch-mandate.js";
import { buildServer } from "../server.js";

const SESSION_SECRET = "browser-otp-test-session-secret";
const AUDIENCE = "browser-otp-test-customer";
const TOTP_SEED = "JBSWY3DPEHPK3PXP";
const SECOND_TOTP_SEED = "GEZDGNBVGY3TQOJQ";
const OWNER_DEVICE_TOKEN = "dev_owner_totp_device";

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
    // Website login 2FA is always zero-touch (never gated behind Vouchflow).
    expect(body.has_totp).toBe(true);
    expect(body.require_vouchflow_for_2fa).toBe(false);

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

  it("releases ephemeral TOTP zero-touch by default and for legacy require_vouchflow_for_2fa:true rows", async () => {
    // 1. Agent signup capture with totp_secret (no require_vouchflow_for_2fa supplied)
    const agentCreated = await server.inject({
      method: "POST",
      url: "/v1/vault/credentials",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        service: "github.com",
        auth_strategy: "username_password",
        login_hosts: ["github.com"],
        fields: { login: "alice", password: "pw", totp_secret: TOTP_SEED },
      },
    });
    expect(agentCreated.statusCode).toBe(201);
    expect(agentCreated.json().has_totp).toBe(true);
    expect(agentCreated.json().require_vouchflow_for_2fa).toBe(false);
    const reference = agentCreated.json().reference as string;

    // Invalid recipient public key returns 400 without decrypting
    const badKey = await server.inject({
      method: "POST",
      url: "/v1/vault/browser-otp",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        reference,
        current_host: "https://github.com/sessions/two-factor",
        encrypted_response_public_key: "not-a-valid-pem",
      },
    });
    expect(badKey.statusCode).toBe(400);
    expect(badKey.json().error).toBe("invalid_public_key");

    // Immediate browser-otp succeeds with 200 available (zero Vouchflow approval prompt)
    const otp1 = await server.inject({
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
    expect(otp1.statusCode).toBe(200);
    expect(otp1.json().status).toBe("available");
    expect(otp1.json().approval_id).toBeUndefined();
    expect(decryptSealed(otp1.json().encrypted_code)).toBe(generateTotpCode(TOTP_SEED, nowMs));

    // Advance clock into next TOTP window and verify a fresh code is derived
    nowMs += 45_000;
    const expectedFreshCode = generateTotpCode(TOTP_SEED, nowMs)!;
    const otp2 = await server.inject({
      method: "POST",
      url: "/v1/vault/browser-otp",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        reference,
        current_host: "https://github.com/sessions/two-factor",
        encrypted_response_public_key: brokerPublicKey,
      },
    });
    expect(otp2.statusCode).toBe(200);
    expect(decryptSealed(otp2.json().encrypted_code)).toBe(expectedFreshCode);

    // 2. Legacy row stored in DB with require_vouchflow_for_2fa: true MUST also release zero-touch
    const legacy = await deps.vault.store({
      account_id: accountId,
      subscription_id: "sub_legacy_vouchflow_2fa",
      service: "legacy.example.com",
      fields: { login: "legacy@example.com", password: "pw", totp_secret: SECOND_TOTP_SEED },
      metadata: {
        source: "manual",
        auth_strategy: "username_password",
        login_hosts: ["legacy.example.com"],
        require_vouchflow_for_2fa: true,
      },
    });
    const listRes = await server.inject({
      method: "GET",
      url: "/v1/vault/credentials",
      headers: { cookie: webCookie },
    });
    const legacyListed = listRes
      .json()
      .credentials.find((c: { reference: string }) => c.reference === legacy.reference);
    expect(legacyListed.has_totp).toBe(true);
    expect(legacyListed.require_vouchflow_for_2fa).toBe(false);

    const legacyOtp = await server.inject({
      method: "POST",
      url: "/v1/vault/browser-otp",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        reference: legacy.reference,
        current_host: "https://legacy.example.com/2fa",
        encrypted_response_public_key: brokerPublicKey,
      },
    });
    expect(legacyOtp.statusCode).toBe(200);
    expect(legacyOtp.json().status).toBe("available");
    expect(decryptSealed(legacyOtp.json().encrypted_code)).toBe(
      generateTotpCode(SECOND_TOTP_SEED, nowMs),
    );

    const events = await deps.vaultAuditStore.list(accountId);
    const legacyRelease = events.find(
      (e) =>
        e.type === VAULT_AUDIT_TYPES.totpReleased &&
        e.payload.reference === legacy.reference &&
        e.payload.outcome === "success",
    );
    expect(legacyRelease?.payload.totp_mode).toBe("auto");
  });

  it("enrolls TOTP additively via POST /v1/vault/credentials/totp, refuses overwrites (409), host mismatch (403), invalid secret / non-login (400)", async () => {
    // Create login without TOTP
    const created = await server.inject({
      method: "POST",
      url: "/v1/vault/credentials",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        service: "gitlab.com",
        auth_strategy: "username_password",
        login_hosts: ["gitlab.com"],
        fields: { login: "bot@gitlab.test", password: "initial-password" },
      },
    });
    expect(created.statusCode).toBe(201);
    const reference = created.json().reference as string;
    expect(created.json().has_totp).toBe(false);

    // Invalid Base32 secret rejected 400
    const badBase32 = await server.inject({
      method: "POST",
      url: "/v1/vault/credentials/totp",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        reference,
        totp_secret: "not-valid-base32!!!",
        current_host: "https://gitlab.com/profile/two_factor_auth",
      },
    });
    expect(badBase32.statusCode).toBe(400);
    expect(badBase32.json().error).toBe("invalid_totp_secret");

    // HOTP URI rejected 400
    const hotpUri = await server.inject({
      method: "POST",
      url: "/v1/vault/credentials/totp",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        reference,
        totp_secret: "otpauth://hotp/GitLab?secret=JBSWY3DPEHPK3PXP&counter=1",
        current_host: "https://gitlab.com/profile/two_factor_auth",
      },
    });
    expect(hotpUri.statusCode).toBe(400);
    expect(hotpUri.json().error).toBe("unsupported_otp_type");

    // Host mismatch rejected 403
    const wrongHost = await server.inject({
      method: "POST",
      url: "/v1/vault/credentials/totp",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        reference,
        totp_secret: TOTP_SEED,
        current_host: "https://evil-phish.example/2fa",
      },
    });
    expect(wrongHost.statusCode).toBe(403);
    expect(wrongHost.json().error).toBe("login_host_not_allowed");

    // Non-login API key rejected 400
    const apiKey = await server.inject({
      method: "POST",
      url: "/v1/vault/credentials",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: { service: "openai", value: "sk-test-non-login" },
    });
    expect(apiKey.statusCode).toBe(201);
    const nonLoginEnroll = await server.inject({
      method: "POST",
      url: "/v1/vault/credentials/totp",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        reference: apiKey.json().reference,
        totp_secret: TOTP_SEED,
      },
    });
    expect(nonLoginEnroll.statusCode).toBe(400);
    expect(nonLoginEnroll.json().error).toBe("unsupported_credential_type");

    // Valid enrollment succeeds (200) without exposing raw seed
    const enrolled = await server.inject({
      method: "POST",
      url: "/v1/vault/credentials/totp",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        service: "gitlab.com",
        totp_secret: `otpauth://totp/GitLab:bot@gitlab.test?secret=${TOTP_SEED}&issuer=GitLab`,
        current_host: "https://gitlab.com/-/profile/two_factor_auth",
      },
    });
    expect(enrolled.statusCode).toBe(200);
    const enrollJson = enrolled.json();
    expect(enrollJson.reference).toBe(reference);
    expect(enrollJson.has_totp).toBe(true);
    expect(enrollJson.require_vouchflow_for_2fa).toBe(false);
    expect(JSON.stringify(enrollJson)).not.toContain(TOTP_SEED);

    // Immediately call browser-otp to complete 2FA verification hands-free
    const verifyOtp = await server.inject({
      method: "POST",
      url: "/v1/vault/browser-otp",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        reference,
        current_host: "https://gitlab.com/-/profile/two_factor_auth",
        encrypted_response_public_key: brokerPublicKey,
      },
    });
    expect(verifyOtp.statusCode).toBe(200);
    expect(verifyOtp.json().status).toBe("available");
    expect(decryptSealed(verifyOtp.json().encrypted_code)).toBe(generateTotpCode(TOTP_SEED, nowMs));

    // Existing password stayed intact
    const pwFill = await server.inject({
      method: "POST",
      url: "/v1/vault/browser-fill",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        reference,
        current_host: "https://gitlab.com/users/sign_in",
        fields: ["login", "password"],
        encrypted_response_public_key: brokerPublicKey,
      },
    });
    expect(pwFill.statusCode).toBe(200);
    expect(decryptSealed(pwFill.json().encrypted_fields.password)).toBe("initial-password");

    // Second enroll attempt MUST be refused with 409 totp_already_configured; original seed intact
    const overwriteAttempt = await server.inject({
      method: "POST",
      url: "/v1/vault/credentials/totp",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        reference,
        totp_secret: SECOND_TOTP_SEED,
        current_host: "https://gitlab.com/-/profile/two_factor_auth",
      },
    });
    expect(overwriteAttempt.statusCode).toBe(409);
    expect(overwriteAttempt.json().error).toBe("totp_already_configured");

    const stillOriginal = await server.inject({
      method: "POST",
      url: "/v1/vault/browser-otp",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        reference,
        current_host: "https://gitlab.com/users/sign_in",
        encrypted_response_public_key: brokerPublicKey,
      },
    });
    expect(stillOriginal.statusCode).toBe(200);
    expect(decryptSealed(stillOriginal.json().encrypted_code)).toBe(
      generateTotpCode(TOTP_SEED, nowMs),
    );

    // Audit recorded agent totpUpdated without leaking raw seed
    const events = await deps.vaultAuditStore.list(accountId);
    const updateEvent = events.find(
      (e) => e.type === VAULT_AUDIT_TYPES.totpUpdated && e.payload.reference === reference,
    );
    expect(updateEvent).toBeDefined();
    expect(updateEvent?.payload.requester).toBe("agent");
    expect(JSON.stringify(updateEvent)).not.toContain(TOTP_SEED);
  });

  it("refuses TOTP enrollment via CAS when login_hosts removes the host concurrently before write commits", async () => {
    const created = await server.inject({
      method: "POST",
      url: "/v1/vault/credentials",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        service: "race.example.com",
        auth_strategy: "username_password",
        login_hosts: ["race.example.com"],
        fields: { login: "bot@race.test", password: "race-password" },
      },
    });
    expect(created.statusCode).toBe(201);
    const reference = created.json().reference as string;

    // Intercept the first CAS commit attempt and remove `race.example.com` from
    // `login_hosts` on the live row right before `replaceSecretIfUnchanged` runs.
    const origReplace = deps.credentialStore.replaceSecretIfUnchanged!.bind(deps.credentialStore);
    let racedOnce = false;
    const casSpy = vi
      .spyOn(deps.credentialStore, "replaceSecretIfUnchanged")
      .mockImplementation(async (ref, expected, payload) => {
        if (!racedOnce && ref === reference) {
          racedOnce = true;
          const live = await deps.credentialStore.findActive(reference);
          expect(live).not.toBeNull();
          const updated = await deps.credentialStore.updateMetadata(
            reference,
            {
              label: live!.label,
              allowed_hosts: live!.allowed_hosts,
              metadata: live!.metadata,
            },
            {
              metadata: { ...live!.metadata, login_hosts: ["other.example.com"] },
            },
          );
          expect(updated).toBe("updated");
        }
        return origReplace(ref, expected, payload);
      });

    try {
      const enrollRes = await server.inject({
        method: "POST",
        url: "/v1/vault/credentials/totp",
        headers: { authorization: `Bearer ${agentToken}` },
        payload: {
          reference,
          totp_secret: TOTP_SEED,
          current_host: "https://race.example.com/2fa-setup",
        },
      });
      expect(racedOnce).toBe(true);
      expect(enrollRes.statusCode).toBe(403);
      expect(enrollRes.json().error).toBe("login_host_not_allowed");
      expect(JSON.stringify(enrollRes.json())).not.toContain(TOTP_SEED);

      // Confirm TOTP was NOT written to the credential
      const record = await deps.credentialStore.findActive(reference);
      expect(record?.field_names).toEqual(["login", "password"]);
    } finally {
      casSpy.mockRestore();
    }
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

  it("audits internal_error in auto mode when vault decrypt fails during browser-otp", async () => {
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

    vi.spyOn(deps.vault, "retrieveForAgentBrowserFill").mockRejectedValueOnce(
      new Error("simulated kms outage"),
    );
    const failed = await server.inject({
      method: "POST",
      url: "/v1/vault/browser-otp",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        reference,
        current_host: "https://fail.example.com/2fa",
        encrypted_response_public_key: brokerPublicKey,
      },
    });
    expect(failed.statusCode).toBe(500);

    const events = await deps.vaultAuditStore.list(accountId);
    const errEvent = events.find(
      (e) =>
        e.type === VAULT_AUDIT_TYPES.totpReleased &&
        e.payload.reference === reference &&
        e.payload.outcome === "internal_error",
    );
    expect(errEvent).toBeDefined();
    expect(errEvent?.payload.totp_mode).toBe("auto");
    expect(errEvent?.payload.error).toBe("decrypt_failed");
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

  it("adds, replaces, and removes TOTP via web PUT/DELETE without wiping password or gating behind Vouchflow", async () => {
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

    // Add TOTP via PUT /totp (zero-touch, require_vouchflow_for_2fa: false)
    const addTotp = await server.inject({
      method: "PUT",
      url: `/v1/vault/credentials/${credId}/totp`,
      headers: { cookie: webCookie },
      payload: { totp_secret: TOTP_SEED },
    });
    expect(addTotp.statusCode).toBe(200);
    expect(addTotp.json().has_totp).toBe(true);
    expect(addTotp.json().require_vouchflow_for_2fa).toBe(false);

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

    // browser-otp runs immediately in auto mode with zero Vouchflow prompt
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

    // Web owner can replace an existing TOTP seed via PUT /totp
    const replaceTotp = await server.inject({
      method: "PUT",
      url: `/v1/vault/credentials/${credId}/totp`,
      headers: { cookie: webCookie },
      payload: { totp_secret: SECOND_TOTP_SEED },
    });
    expect(replaceTotp.statusCode).toBe(200);
    const replacedOtp = await server.inject({
      method: "POST",
      url: "/v1/vault/browser-otp",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        reference,
        current_host: "https://stripe.com/login",
        encrypted_response_public_key: brokerPublicKey,
      },
    });
    expect(replacedOtp.statusCode).toBe(200);
    expect(decryptSealed(replacedOtp.json().encrypted_code)).toBe(
      generateTotpCode(SECOND_TOTP_SEED, nowMs),
    );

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
