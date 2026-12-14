// Server-derived TOTP release for browser automation (`vault.otp`).
//
//   POST /v1/vault/browser-otp                → agent: compute & seal ephemeral TOTP code
//   GET  /v1/vault/otp-approvals/:id          → web+agent: poll approval status
//   GET  /v1/vault/otp-approvals/:id/ceremony → sessionless: payload to sign on phone
//   POST /v1/vault/otp-approvals/:id/approve  → sessionless: passkey mandate lands here
//   POST /v1/vault/otp-approvals/:id/deny     → sessionless: human refuses
//
// Security boundary:
//   * Long-lived TOTP seeds NEVER leave the API vault. Only a single ephemeral
//     code for the current RFC 6238 window is RSA-OAEP encrypted to the broker's
//     ephemeral public key.
//   * `login_hosts` is enforced on every request.
//   * When `require_vouchflow_for_2fa` is true (default ON for logins with TOTP),
//     release requires a single-use Vouchflow passkey approval under the isolated
//     `vault_totp_release` context, bound to (account, credential, target_host).
//     The live code is computed at resume time after approval so the code is fresh.

import { createHash, randomBytes } from "node:crypto";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  CredentialNotFoundError,
  TOTP_FIELD_NAMES,
  VAULT_AUDIT_TYPES,
  generateTotp,
  hasTotpField,
  type CredentialRecord,
} from "@trusty-squire/vault";
import type { ApiDeps } from "../services/deps.js";
import { resolveCredentialForAccount } from "../services/credential-resolution.js";
import type { TotpReleaseApprovalRecord } from "../services/totp-release-approval-store.js";
import {
  approvalPageUrl,
  resolveApprovalMandateSigner,
  sendResolutionFailure,
  verifyApprovalMandate,
} from "../services/approval-ceremony.js";
import { credentialName, requesterName } from "../services/approval-display.js";
import { telegramApprovalPrompt } from "../services/telegram.js";
import { notifyAccountUser } from "../services/user-notify.js";
import { authenticatedRequester } from "../services/requesting-agent.js";
import {
  TOTP_RELEASE_VOUCH_CONTEXT,
  createVouchMandateVerifier,
  hashVouchPayload,
  type VouchMandateVerifier,
} from "../services/vouch-mandate.js";
import { waitForApprovalStatus } from "./approval-status-wait.js";
import {
  encryptBrowserFillField,
  isUsernamePasswordCredential,
  loginHostMatches,
  metadataStringArray,
  normaliseHost,
} from "./vault-access.js";

const APPROVAL_TTL_MS = 5 * 60 * 1000;
const REASON_MAX_CHARS = 200;

const browserOtpBody = z
  .object({
    reference: z.string().min(1).max(400).optional(),
    service: z.string().min(1).max(120).optional(),
    name: z.string().min(1).max(60).optional(),
    current_host: z.string().min(1).max(2048),
    encrypted_response_public_key: z.string().min(1).max(4096),
    approval_id: z.string().min(1).max(64).optional(),
    reason: z.string().max(REASON_MAX_CHARS).optional(),
  })
  .strict();

const approveBody = z.object({ jws: z.string().min(1).max(8192) }).strict();

function approvalUrl(id: string): string {
  return approvalPageUrl("otp", id);
}

function statedReason(value: string | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed.length === 0 ? null : trimmed;
}

function accountBinding(accountId: string): string {
  return createHash("sha256")
    .update("trusty-squire/totp-release/account/v1\n")
    .update(accountId)
    .digest("base64url");
}

export function totpReleasePayload(record: TotpReleaseApprovalRecord): unknown {
  return {
    account_binding: accountBinding(record.accountId),
    agent: record.agent,
    approval_id: record.id,
    credential: {
      label: record.credentialLabel,
      reference: record.credentialReference,
      service: record.credentialService,
    },
    nonce: record.nonce,
    purpose: "totp_release",
    target_host: record.targetHost,
  };
}

function extractTotpSeed(fields: Record<string, string>): string | null {
  const lower = new Map<string, string>();
  for (const [k, v] of Object.entries(fields)) {
    lower.set(k.toLowerCase(), v);
  }
  for (const fieldName of TOTP_FIELD_NAMES) {
    const val = lower.get(fieldName);
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return null;
}

function requireVouchflowFor2fa(credential: CredentialRecord): boolean {
  if (typeof credential.metadata.require_vouchflow_for_2fa === "boolean") {
    return credential.metadata.require_vouchflow_for_2fa;
  }
  // Safe ON by default whenever a login credential holds a TOTP secret.
  return true;
}

async function settleExpiredIfNeeded(
  deps: ApiDeps,
  record: TotpReleaseApprovalRecord,
  now: Date,
): Promise<boolean> {
  if (record.expiresAt > now) return false;
  if (
    record.status !== "pending" &&
    record.status !== "approved" &&
    record.status !== "claiming"
  ) {
    return false;
  }
  const settled = await deps.totpReleaseApprovalStore.expire(record.id, now);
  if (settled === "expired") {
    await deps.vaultAuditStore.record({
      account_id: record.accountId,
      type: VAULT_AUDIT_TYPES.totpReleased,
      payload: {
        reference: record.credentialReference,
        requester: "agent",
        purpose: "agent:browser_otp_vouchflow",
        totp_mode: "vouchflow",
        target_host: record.targetHost,
        approval_id: record.id,
        ...(record.credentialService !== null ? { service: record.credentialService } : {}),
        label: record.credentialLabel,
        outcome: "expired",
      },
    });
  }
  return true;
}

export const registerBrowserOtpRoutes: FastifyPluginAsync<{
  deps: ApiDeps;
  requireAgent: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  requireAny: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  vouchVerifier?: VouchMandateVerifier;
}> = async (fastify, opts) => {
  const verifyMandate = opts.vouchVerifier ?? createVouchMandateVerifier();

  async function resolveLoginForOtp(
    accountId: string,
    data: z.infer<typeof browserOtpBody>,
    currentHost: string,
    reply: FastifyReply,
  ): Promise<CredentialRecord | "replied"> {
    const hasExplicitSelector =
      data.reference !== undefined || data.service !== undefined || data.name !== undefined;

    if (hasExplicitSelector) {
      const resolution = await resolveCredentialForAccount(opts.deps.credentialStore, accountId, {
        ...(data.reference !== undefined ? { reference: data.reference } : {}),
        ...(data.service !== undefined ? { service: data.service } : {}),
        ...(data.name !== undefined ? { name: data.name } : {}),
      });
      if (sendResolutionFailure(resolution, reply)) return "replied";
      if (resolution.kind !== "found") return "replied";
      const selected = resolution.credential;
      if (!isUsernamePasswordCredential(selected)) {
        reply.code(400).send({ error: "unsupported_credential_type" });
        return "replied";
      }
      const loginHosts = metadataStringArray(selected.metadata.login_hosts);
      if (!loginHosts.some((pattern) => loginHostMatches(pattern, currentHost))) {
        reply.code(403).send({ error: "login_host_not_allowed", host: currentHost });
        return "replied";
      }
      if (!hasTotpField(selected.field_names)) {
        reply.code(200).send({
          status: "unavailable",
          reference: selected.reference,
          reason: "Matched credential does not have a TOTP authenticator configured",
        });
        return "replied";
      }
      return selected;
    }

    const all = await opts.deps.credentialStore.listByAccount(accountId);
    const candidates = all.filter((cred) => {
      if (!isUsernamePasswordCredential(cred)) return false;
      if (!hasTotpField(cred.field_names)) return false;
      const loginHosts = metadataStringArray(cred.metadata.login_hosts);
      return loginHosts.some((pattern) => loginHostMatches(pattern, currentHost));
    });
    if (candidates.length === 0) {
      reply.code(200).send({
        status: "unavailable",
        reason: `No TOTP source configured for ${currentHost}`,
      });
      return "replied";
    }
    if (candidates.length > 1) {
      reply.code(200).send({
        status: "ambiguous",
        candidate_count: candidates.length,
        reason: `Multiple TOTP sources (${candidates.length}) match ${currentHost}; specify sourceId`,
      });
      return "replied";
    }
    return candidates[0]!;
  }

  async function computeAndSealTotp(
    selected: CredentialRecord,
    accountId: string,
    currentHost: string,
    publicKeyPem: string,
    mode: "auto" | "vouchflow",
    reply: FastifyReply,
    approval?: TotpReleaseApprovalRecord,
  ): Promise<void> {
    const service = typeof selected.metadata.service === "string" ? selected.metadata.service : null;
    const recordFailure = async (
      failureCode: string,
      outcome: "missing_credential" | "internal_error",
    ): Promise<void> => {
      if (approval !== undefined) {
        await opts.deps.totpReleaseApprovalStore.markDeliveryFailed(approval.id, failureCode);
      }
      await opts.deps.vaultAuditStore.record({
        account_id: accountId,
        type: VAULT_AUDIT_TYPES.totpReleased,
        payload: {
          reference: selected.reference,
          requester: "agent",
          purpose: mode === "auto" ? "agent:browser_otp_auto" : "agent:browser_otp_vouchflow",
          totp_mode: mode,
          target_host: currentHost,
          ...(service !== null ? { service } : {}),
          label: selected.label,
          ...(approval !== undefined ? { approval_id: approval.id } : {}),
          ...(approval?.mandateId != null ? { mandate_id: approval.mandateId } : {}),
          ...(approval?.signingDeviceId != null
            ? { signing_device_id: approval.signingDeviceId }
            : {}),
          error: failureCode,
          outcome,
        },
      });
    };

    let fields: Record<string, string>;
    try {
      fields = await opts.deps.vault.retrieveForAgentBrowserFill(
        selected.reference,
        accountId,
        mode === "auto" ? "agent:browser_otp_auto" : "agent:browser_otp_vouchflow",
      );
    } catch (err) {
      if (err instanceof CredentialNotFoundError) {
        await recordFailure("credential_not_found", "missing_credential");
        reply.code(404).send({ error: "credential_not_found" });
        return;
      }
      await recordFailure("decrypt_failed", "internal_error");
      throw err;
    }
    const seed = extractTotpSeed(fields);
    if (seed === null) {
      await recordFailure("missing_totp_seed", "internal_error");
      reply.code(200).send({
        status: "unavailable",
        reference: selected.reference,
        reason: "No TOTP secret available in matched credential",
      });
      return;
    }
    const generated = generateTotp(seed, (opts.deps.now?.() ?? new Date()).getTime());
    if (generated === null) {
      await recordFailure("invalid_totp_secret", "internal_error");
      reply.code(200).send({
        status: "unavailable",
        reference: selected.reference,
        reason: "Stored TOTP secret is invalid",
      });
      return;
    }
    let encryptedCode: string;
    try {
      encryptedCode = encryptBrowserFillField(generated.code, publicKeyPem);
    } catch {
      await recordFailure("invalid_public_key", "internal_error");
      reply.code(400).send({ error: "invalid_public_key" });
      return;
    }
    if (approval !== undefined) {
      const preAuditNow = opts.deps.now?.() ?? new Date();
      if (approval.expiresAt <= preAuditNow) {
        await settleExpiredIfNeeded(opts.deps, approval, preAuditNow);
        reply.code(200).send({
          status: "expired",
          reference: selected.reference,
          approval_id: approval.id,
        });
        return;
      }
    }
    try {
      await opts.deps.vaultAuditStore.record({
        account_id: accountId,
        type: VAULT_AUDIT_TYPES.totpReleased,
        payload: {
          reference: selected.reference,
          requester: "agent",
          purpose: mode === "auto" ? "agent:browser_otp_auto" : "agent:browser_otp_vouchflow",
          totp_mode: mode,
          target_host: currentHost,
          ...(service !== null ? { service } : {}),
          label: selected.label,
          ...(approval !== undefined ? { approval_id: approval.id } : {}),
          ...(approval?.mandateId != null ? { mandate_id: approval.mandateId } : {}),
          ...(approval?.signingDeviceId != null
            ? { signing_device_id: approval.signingDeviceId }
            : {}),
          outcome: "success",
        },
      });
    } catch (err) {
      if (approval !== undefined) {
        await opts.deps.totpReleaseApprovalStore.markDeliveryFailed(approval.id, "audit_failed");
      }
      throw err;
    }
    // Only mark consumed + delivered_at AFTER the sealed response is ready AND
    // the success audit has landed, and confirm the live claiming row was updated
    // before returning any code.
    if (approval !== undefined) {
      const finalizeNow = opts.deps.now?.() ?? new Date();
      const finalized = await opts.deps.totpReleaseApprovalStore.completeDelivery(
        approval.id,
        finalizeNow,
      );
      if (!finalized) {
        const latest = await opts.deps.totpReleaseApprovalStore.getByIdForAccount(
          approval.id,
          accountId,
        );
        if (latest !== null && (await settleExpiredIfNeeded(opts.deps, latest, finalizeNow))) {
          reply.code(200).send({
            status: "expired",
            reference: selected.reference,
            approval_id: approval.id,
          });
          return;
        }
        if (latest !== null && latest.status === "failed" && latest.failureCode === "expired") {
          reply.code(200).send({
            status: "expired",
            reference: selected.reference,
            approval_id: approval.id,
          });
          return;
        }
        reply.code(409).send({
          error: "approval_not_finalized",
          status: latest?.status ?? "failed",
          approval_id: approval.id,
        });
        return;
      }
    }
    reply.code(200).send({
      status: "available",
      reference: selected.reference,
      encrypted_code: encryptedCode,
      valid_until: generated.validUntil.toISOString(),
      period: generated.period,
    });
  }

  // ── Agent TOTP request / resume ─────────────────────────────────
  fastify.post("/v1/vault/browser-otp", { preHandler: opts.requireAgent }, async (req, reply) => {
    const auth = req.auth!;
    if (auth.kind !== "agent") return;
    const parsed = browserOtpBody.safeParse(req.body);
    if (!parsed.success) {
      reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
      return;
    }
    const data = parsed.data;
    const currentHost = normaliseHost(data.current_host);
    if (currentHost === null) {
      reply.code(400).send({ error: "invalid_current_host" });
      return;
    }
    // Validate the broker's recipient RSA public key up front so a bad key
    // never burns an approval or triggers vault decryption.
    try {
      encryptBrowserFillField("000000", data.encrypted_response_public_key);
    } catch {
      reply.code(400).send({ error: "invalid_public_key" });
      return;
    }

    const selected = await resolveLoginForOtp(auth.account_id, data, currentHost, reply);
    if (selected === "replied") return;

    const gated = requireVouchflowFor2fa(selected);
    if (!gated) {
      await computeAndSealTotp(
        selected,
        auth.account_id,
        currentHost,
        data.encrypted_response_public_key,
        "auto",
        reply,
      );
      return;
    }

    const now = opts.deps.now?.() ?? new Date();
    const agent = authenticatedRequester(auth);
    const service = typeof selected.metadata.service === "string" ? selected.metadata.service : null;

    // Resume an existing Vouchflow 2FA approval.
    if (data.approval_id !== undefined) {
      const record = await opts.deps.totpReleaseApprovalStore.getByIdForAccount(
        data.approval_id,
        auth.account_id,
      );
      if (record === null) {
        reply.code(404).send({ error: "approval_not_found" });
        return;
      }
      if (
        record.credentialReference !== selected.reference ||
        record.targetHost !== currentHost ||
        record.agent !== agent
      ) {
        reply.code(403).send({ error: "approval_binding_mismatch" });
        return;
      }
      if (record.status === "pending") {
        if (await settleExpiredIfNeeded(opts.deps, record, now)) {
          reply.code(200).send({
            status: "expired",
            reference: selected.reference,
            approval_id: record.id,
          });
          return;
        }
        reply.code(202).send({
          status: "approval_pending",
          reference: selected.reference,
          approval_id: record.id,
          approval_url: approvalUrl(record.id),
          expires_at: record.expiresAt.toISOString(),
        });
        return;
      }
      if (record.status === "denied") {
        reply.code(200).send({
          status: "denied",
          reference: selected.reference,
          approval_id: record.id,
        });
        return;
      }
      if (record.status === "failed") {
        reply.code(200).send({
          status: record.failureCode === "expired" ? "expired" : "failed",
          reference: selected.reference,
          approval_id: record.id,
          ...(record.failureCode !== null ? { failure_code: record.failureCode } : {}),
        });
        return;
      }
      if (record.status === "claiming") {
        if (await settleExpiredIfNeeded(opts.deps, record, now)) {
          reply.code(200).send({
            status: "expired",
            reference: selected.reference,
            approval_id: record.id,
          });
          return;
        }
        reply.code(409).send({
          error: "approval_already_consumed",
          status: record.status,
          approval_id: record.id,
        });
        return;
      }
      if (record.status === "consumed") {
        reply.code(409).send({
          error: "approval_already_consumed",
          status: record.status,
          approval_id: record.id,
        });
        return;
      }

      // Single-use atomic reservation (approved → claiming), then derive a fresh code NOW.
      // completeDelivery() transitions claiming → consumed only after sealing and audit succeed.
      const claim = await opts.deps.totpReleaseApprovalStore.claim(record.id, auth.account_id);
      if (claim.kind === "not_found") {
        reply.code(404).send({ error: "approval_not_found" });
        return;
      }
      if (claim.kind === "already_consumed") {
        reply.code(409).send({
          error: "approval_already_consumed",
          status: claim.record.status,
          approval_id: record.id,
        });
        return;
      }
      if (claim.kind === "expired") {
        await settleExpiredIfNeeded(opts.deps, claim.record, now);
        reply.code(200).send({
          status: "expired",
          reference: selected.reference,
          approval_id: record.id,
        });
        return;
      }
      if (claim.kind !== "claimed") {
        if (claim.record.status === "denied") {
          reply.code(200).send({
            status: "denied",
            reference: selected.reference,
            approval_id: record.id,
          });
          return;
        }
        if (claim.record.status === "failed") {
          reply.code(200).send({
            status: claim.record.failureCode === "expired" ? "expired" : "failed",
            reference: selected.reference,
            approval_id: record.id,
            ...(claim.record.failureCode !== null
              ? { failure_code: claim.record.failureCode }
              : {}),
          });
          return;
        }
        reply.code(202).send({
          status: "approval_pending",
          reference: selected.reference,
          approval_id: record.id,
          approval_url: approvalUrl(record.id),
          expires_at: record.expiresAt.toISOString(),
        });
        return;
      }

      await computeAndSealTotp(
        selected,
        auth.account_id,
        currentHost,
        data.encrypted_response_public_key,
        "vouchflow",
        reply,
        claim.record,
      );
      return;
    }

    // Start (or reuse) a pending Vouchflow 2FA approval.
    const reason = statedReason(data.reason);
    const intentHash = hashVouchPayload({
      account_id: auth.account_id,
      agent,
      credential_reference: selected.reference,
      target_host: currentHost,
    }).toString("base64url");

    const reusable = await opts.deps.totpReleaseApprovalStore.findReusablePending(
      auth.account_id,
      intentHash,
      now,
    );
    if (reusable !== null) {
      const refreshed =
        reason === null
          ? reusable
          : ((await opts.deps.totpReleaseApprovalStore.restateReason(reusable.id, reason)) ??
            reusable);
      reply.code(202).send({
        status: "approval_pending",
        reference: selected.reference,
        approval_id: refreshed.id,
        approval_url: approvalUrl(refreshed.id),
        expires_at: refreshed.expiresAt.toISOString(),
      });
      return;
    }

    const expiresAt = new Date(now.getTime() + APPROVAL_TTL_MS);
    const approvalId = await opts.deps.totpReleaseApprovalStore.create(auth.account_id, {
      credentialReference: selected.reference,
      credentialService: service,
      credentialLabel: selected.label,
      targetHost: currentHost,
      nonce: randomBytes(16).toString("hex"),
      agent,
      reason,
      intentHash,
      expiresAt,
    });
    const url = approvalUrl(approvalId);
    const targetName = credentialName(service, selected.label);
    const prompt = telegramApprovalPrompt(
      `Approve 2FA code for ${targetName}`,
      requesterName(agent, "agent"),
      url,
      { context: currentHost, ...(reason !== null ? { reason } : {}) },
    );
    const account = await opts.deps.accountStore.findAccountById(auth.account_id);
    if (account !== null) {
      await notifyAccountUser(
        {
          account,
          telegramText: prompt,
          emailSubject: `Trusty Squire: approve 2FA code for ${targetName}`,
          emailText: `${prompt}\n`,
        },
        {
          ...(opts.deps.emailForwarder !== undefined
            ? { emailForwarder: opts.deps.emailForwarder }
            : {}),
        },
      );
    }

    reply.code(202).send({
      status: "approval_pending",
      reference: selected.reference,
      approval_id: approvalId,
      approval_url: url,
      expires_at: expiresAt.toISOString(),
    });
  });

  // ── Poll approval status (agent or web) ─────────────────────────
  fastify.get<{ Params: { id: string }; Querystring: { wait?: string; timeout_ms?: string } }>(
    "/v1/vault/otp-approvals/:id",
    { preHandler: opts.requireAny },
    async (req, reply) => {
      const auth = req.auth!;
      const readRecord = () =>
        opts.deps.totpReleaseApprovalStore.getByIdForAccount(req.params.id, auth.account_id);
      let record = await readRecord();
      if (record === null) {
        reply.code(404).send({ error: "approval_not_found" });
        return;
      }
      if (req.query.wait === "1" && record.status === "pending") {
        const settled = await waitForApprovalStatus(
          async () => {
            const current = await readRecord();
            if (current === null) return null;
            const currentNow = opts.deps.now?.() ?? new Date();
            if (await settleExpiredIfNeeded(opts.deps, current, currentNow)) {
              return (await readRecord()) ?? current;
            }
            return current;
          },
          () => opts.deps.now?.() ?? new Date(),
          true,
          req.query.timeout_ms,
        );
        if (settled !== null) record = settled;
      }
      const now = opts.deps.now?.() ?? new Date();
      if (await settleExpiredIfNeeded(opts.deps, record, now)) {
        record = (await readRecord()) ?? record;
      }
      const effectiveStatus =
        record.status === "failed" && record.failureCode === "expired"
          ? "expired"
          : record.status === "claiming"
            ? "approved"
            : record.status;
      reply.header("cache-control", "no-store, private");
      return reply.code(200).send({
        approval_id: record.id,
        status: effectiveStatus,
        reference: record.credentialReference,
        target_host: record.targetHost,
        expires_at: record.expiresAt.toISOString(),
      });
    },
  );

  // ── Human ceremony payload (sessionless) ────────────────────────
  fastify.get<{ Params: { id: string } }>(
    "/v1/vault/otp-approvals/:id/ceremony",
    async (req, reply) => {
      const record = await opts.deps.totpReleaseApprovalStore.getById(req.params.id);
      if (record === null) {
        reply.code(404).send({ error: "approval_not_found" });
        return;
      }
      const now = opts.deps.now?.() ?? new Date();
      const expired = await settleExpiredIfNeeded(opts.deps, record, now);
      const current = expired
        ? ((await opts.deps.totpReleaseApprovalStore.getById(record.id)) ?? record)
        : record;
      const effectiveStatus =
        current.status === "failed" && current.failureCode === "expired"
          ? "expired"
          : current.status === "claiming"
            ? "approved"
            : current.status;
      const payload = totpReleasePayload(current);
      const payloadSha256 = hashVouchPayload(payload).toString("base64url");
      reply.header("cache-control", "no-store, private");
      return reply.code(200).send({
        approval_id: current.id,
        status: effectiveStatus,
        credential: {
          reference: current.credentialReference,
          service: current.credentialService,
          name: credentialName(current.credentialService, current.credentialLabel),
        },
        target_host: current.targetHost,
        agent: current.agent,
        requested_by: requesterName(current.agent, "agent"),
        reason: current.reason,
        expires_at: current.expiresAt.toISOString(),
        payload,
        payload_sha256: payloadSha256,
      });
    },
  );

  // ── Human passkey approval (sessionless) ────────────────────────
  fastify.post<{ Params: { id: string } }>(
    "/v1/vault/otp-approvals/:id/approve",
    async (req, reply) => {
      const parsed = approveBody.safeParse(req.body);
      if (!parsed.success) {
        reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
        return;
      }
      const record = await opts.deps.totpReleaseApprovalStore.getById(req.params.id);
      if (record === null) {
        reply.code(404).send({ error: "approval_not_found" });
        return;
      }
      const now = opts.deps.now?.() ?? new Date();
      if (await settleExpiredIfNeeded(opts.deps, record, now)) {
        reply.code(410).send({ error: "approval_expired" });
        return;
      }
      if (
        record.status === "approved" ||
        record.status === "claiming" ||
        record.status === "consumed"
      ) {
        reply.code(200).send({
          approval_id: record.id,
          status: record.status === "claiming" ? "approved" : record.status,
        });
        return;
      }
      if (record.status !== "pending") {
        reply.code(409).send({ error: "approval_not_pending", status: record.status });
        return;
      }

      const payload = totpReleasePayload(record);
      const expectedPayloadHash = hashVouchPayload(payload);
      const expectedAudience = process.env.VOUCHFLOW_CUSTOMER_ID?.trim() ?? "";
      const claims = await verifyApprovalMandate(
        verifyMandate,
        {
          jws: parsed.data.jws,
          expectedPayloadHash,
          expectedContext: TOTP_RELEASE_VOUCH_CONTEXT,
          expectedAudience,
        },
        reply,
      );
      if (claims === null) return;

      const signer = await resolveApprovalMandateSigner(
        opts.deps.vouchflowDeviceStore,
        claims,
        record.accountId,
        reply,
      );
      if (signer === null) return;

      const mandateId = typeof claims.jti === "string" && claims.jti.length > 0 ? claims.jti : null;
      const result = await opts.deps.totpReleaseApprovalStore.approve(
        record.id,
        mandateId,
        signer.signingDeviceId,
      );
      if (result === "expired") {
        await settleExpiredIfNeeded(opts.deps, record, opts.deps.now?.() ?? new Date());
        reply.code(410).send({ error: "approval_expired" });
        return;
      }
      if (result === "not_pending") {
        reply.code(409).send({ error: "approval_not_pending" });
        return;
      }
      if (result === "approved") {
        await opts.deps.vaultAuditStore.record({
          account_id: record.accountId,
          type: VAULT_AUDIT_TYPES.totpReleased,
          payload: {
            reference: record.credentialReference,
            requester: "user",
            purpose: "user:browser_otp_approve",
            totp_mode: "vouchflow",
            target_host: record.targetHost,
            approval_id: record.id,
            approver_account_id: record.accountId,
            ...(signer.signingDeviceId !== null
              ? { signing_device_id: signer.signingDeviceId }
              : {}),
            ...(mandateId !== null ? { mandate_id: mandateId } : {}),
            ...(record.credentialService !== null ? { service: record.credentialService } : {}),
            label: record.credentialLabel,
            outcome: "approved",
          },
        });
      }
      return reply.code(200).send({ approval_id: record.id, status: "approved" });
    },
  );

  // ── Human refusal (sessionless, open denial) ────────────────────
  fastify.post<{ Params: { id: string } }>(
    "/v1/vault/otp-approvals/:id/deny",
    async (req, reply) => {
      const record = await opts.deps.totpReleaseApprovalStore.getById(req.params.id);
      if (record === null) {
        reply.code(404).send({ error: "approval_not_found" });
        return;
      }
      const now = opts.deps.now?.() ?? new Date();
      if (await settleExpiredIfNeeded(opts.deps, record, now)) {
        reply.code(410).send({ error: "approval_expired" });
        return;
      }
      const result = await opts.deps.totpReleaseApprovalStore.deny(record.id, now);
      if (result === "expired") {
        await settleExpiredIfNeeded(opts.deps, record, now);
        reply.code(410).send({ error: "approval_expired" });
        return;
      }
      if (result === "not_pending") {
        reply.code(409).send({
          error: "approval_not_pending",
          status: record.status === "claiming" ? "approved" : record.status,
        });
        return;
      }
      if (result === "denied") {
        await opts.deps.vaultAuditStore.record({
          account_id: record.accountId,
          type: VAULT_AUDIT_TYPES.totpReleased,
          payload: {
            reference: record.credentialReference,
            requester: "user",
            purpose: "user:browser_otp_deny",
            totp_mode: "vouchflow",
            target_host: record.targetHost,
            approval_id: record.id,
            ...(record.credentialService !== null ? { service: record.credentialService } : {}),
            label: record.credentialLabel,
            outcome: "denied",
          },
        });
      }
      return reply.code(200).send({ approval_id: record.id, status: "denied" });
    },
  );
};
