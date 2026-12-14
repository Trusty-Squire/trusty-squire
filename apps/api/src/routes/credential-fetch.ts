// fetch_credential — approval-gated raw credential disclosure.
//
//   POST /v1/vault/fetch-approvals            → mint an approval, NO value
//   GET  /v1/vault/fetch-approvals/:id        → resume; value ONLY once approved
//   GET  /v1/vault/fetch-approvals/:id/ceremony → the exact payload to sign
//   POST /v1/vault/fetch-approvals/:id/approve  → passkey mandate lands here
//   POST /v1/vault/fetch-approvals/:id/deny     → the human refuses
//   POST /v1/vault/fetch-approvals/:id/claim    → SDK: the value, sealed to the
//                                                 requesting app's key, once
//
// The three human-facing endpoints are SESSIONLESS, exactly like the payment
// approval path: the Vouchflow passkey assertion is the authentication, not a
// signed-in web session. Release still requires an assertion signed over THIS
// approval's payload AND signed by a device the owning account has registered
// (resolveApprovalMandateSigner) — so the link alone authorizes nothing, and
// neither does a stranger's own entirely genuine passkey.
//
// The vault is otherwise a write-only sink: `use_credential` spends a secret
// server-side and `extract { store }` puts one in without either ever crossing
// to the agent. This route is the ONE exception, and every property that makes
// it safe is enforced here, not in the client:
//
//   * disclosure runs only on a Vouchflow assertion signed over THIS approval's
//     payload under the fetch-only context — a mutation or payment mandate
//     hashes differently AND carries a different context, so neither can land;
//   * the assertion that settles the approval is signed over THIS approval's
//     payload, and those signed bytes carry an opaque binding to the owning
//     account — verification rejects anything signed over a different payload;
//   * and the DEVICE that signed it is one the owning account claimed from a
//     signed-in browser — a genuine assertion from a stranger's passkey names
//     a signer this account never registered, and is refused;
//   * the approval is bound to (account, credential, field) at mint, and the
//     resume re-checks the account, so an approval minted by one account is
//     invisible to another;
//   * delivery is single-use — the store's approved → consumed transition is
//     what authorizes the decrypt, so a replayed approval_id yields nothing;
//   * expiry closes both halves: an unapproved and an approved-but-unclaimed
//     approval both go dead at expires_at.
//
// Every terminal outcome is audited under purpose `reveal` with the credential
// reference, the approval id, the approving account where a human settled it —
// and never the value. Outcomes reached after the decrypt (`success`,
// `field_set_changed`, `missing_credential`) are written by the vault; the
// rest go through recordCredentialFetchOutcome, which the retention cron
// shares so a lapsed approval swept from the table is still settled first.

import { createHash, randomBytes } from "node:crypto";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { waitForApprovalStatus } from "./approval-status-wait.js";
import {
  CredentialFieldsChangedError,
  CredentialNotFoundError,
  VAULT_AUDIT_TYPES,
  VaultRateLimitError,
  isTotpFieldName,
  unattributedVaultAuditAttribution,
} from "@trusty-squire/vault";
import type { ApiDeps } from "../services/deps.js";
import { resolveCredentialForAccount } from "../services/credential-resolution.js";
import type { CredentialFetchApprovalRecord } from "../services/credential-fetch-approval-store.js";
import {
  recordCredentialFetchOutcome,
  type CredentialFetchTerminalOutcome,
} from "../services/credential-fetch-audit.js";
import {
  approvalPageUrl,
  resolveApprovalMandateSigner,
  sendResolutionFailure,
  verifyApprovalMandate,
} from "../services/approval-ceremony.js";
import { credentialFields, credentialName, requesterName } from "../services/approval-display.js";
import { telegramApprovalPrompt } from "../services/telegram.js";
import { notifyAccountUser } from "../services/user-notify.js";
import { sealToRecipient } from "@trusty-squire/vault/hpke";
import {
  isRecipientPublicKey,
  recipientPublicKeyHash,
  revealSealAad,
  type SealedClaimBinding,
} from "../services/sealed-claims.js";
import { credentialFetchApprovalCard } from "../services/approval-card.js";
import { authenticatedRequester } from "../services/requesting-agent.js";
import {
  CREDENTIAL_FETCH_VOUCH_CONTEXT,
  createVouchMandateVerifier,
  hashVouchPayload,
  type VouchMandateVerifier,
} from "../services/vouch-mandate.js";

const APPROVAL_TTL_MS = 10 * 60 * 1000;
const REASON_MAX_CHARS = 200;

const EXTERNAL_REVEAL_SCHEMES = {
  "1password": "op://",
  bitwarden: "bw://",
} as const;

function isExternalRevealReference(ref: string): boolean {
  return /^(?:op|bw):\/\//i.test(ref);
}

const createBody = z
  .object({
    reference: z.string().min(1).max(400).optional(),
    service: z.string().min(1).max(120).optional(),
    name: z.string().min(1).max(60).optional(),
    field: z.string().min(1).max(120).optional(),
    reason: z.string().max(REASON_MAX_CHARS).optional(),
    // Local 3rd-party vault providers (1Password, Bitwarden) use the
    // same Vouchflow passkey approval ceremony without storing the secret in
    // Squire's cloud vault. Absent for Squire Vault credentials.
    external_provider: z.enum(["1password", "bitwarden"]).optional(),
    // Optional local vault account selector bound into the signed ceremony
    // payload and pending-approval intent hash (valid only with external_provider).
    external_account: z.string().min(1).max(200).optional(),
    // SDK only: seal the value to this app key and let only the requesting
    // agent session claim it (POST /:id/claim). Absent, nothing changes.
    recipient_public_key: z.string().min(1).max(512).optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.reference !== undefined || value.service !== undefined || value.name !== undefined,
    { message: "one of reference, service, or name is required" },
  );

const approveBody = z.object({ jws: z.string().min(1).max(8192) }).strict();

function approvalUrl(id: string): string {
  return approvalPageUrl("fetch", id);
}

function statedReason(value: string | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed.length === 0 ? null : trimmed;
}

// An opaque, purpose-specific digest of the owning account. Putting it inside
// the signed bytes means the human's passkey attests to WHOSE secret is being
// revealed, not merely which credential — and it does so without an account id
// travelling through the browser.
function accountBinding(accountId: string): string {
  return createHash("sha256")
    .update("trusty-squire/credential-fetch/account/v1\n")
    .update(accountId)
    .digest("base64url");
}

// What the passkey signs. `purpose` is inside the signed bytes as well as in
// the context, so the human's device attests to a REVEAL specifically.
// A sealed (SDK) approval also signs the app key's hash, so the human approves
// delivery to that key. Broker approvals carry no such field and hash as before.
export function credentialFetchPayload(
  record: CredentialFetchApprovalRecord,
  sealed: SealedClaimBinding | null = null,
): unknown {
  return {
    account_binding: accountBinding(record.accountId),
    agent: record.agent,
    approval_id: record.id,
    credential: {
      label: record.credentialLabel,
      reference: record.credentialReference,
      service: record.credentialService,
    },
    fetch: {
      field: record.field,
      field_names: record.fieldNames,
      purpose: "credential.reveal",
    },
    nonce: record.nonce,
    ...(sealed !== null
      ? { recipient_pubkey_hash: recipientPublicKeyHash(sealed.recipientPublicKey) }
      : {}),
    requester_kind: record.requesterKind,
  };
}

export type CredentialFetchPublicStatus =
  | "pending"
  | "approved"
  | "consumed"
  | "denied"
  | "expired"
  | "failed";

function publicStatus(
  record: CredentialFetchApprovalRecord,
  now: Date,
): CredentialFetchPublicStatus {
  return (record.status === "pending" || record.status === "approved") && record.expiresAt <= now
    ? "expired"
    : record.status;
}

function approvalResponse(record: CredentialFetchApprovalRecord, now: Date) {
  return {
    approval_id: record.id,
    approval_url: approvalUrl(record.id),
    status: publicStatus(record, now),
    credential: {
      reference: record.credentialReference,
      service: record.credentialService,
      name: record.credentialLabel,
    },
    field: record.field,
    field_names: record.fieldNames,
    agent: record.agent,
    reason: record.reason,
    expires_at: record.expiresAt.toISOString(),
    ...(record.failureCode !== null ? { error: record.failureCode } : {}),
  };
}

function telegramPrompt(record: CredentialFetchApprovalRecord): string {
  const credential = credentialName(record.credentialService, record.credentialLabel);
  const fields = credentialFields(record.field, record.fieldNames).join(", ");
  return telegramApprovalPrompt(
    `Approve secret reveal · ${credential}${fields ? ` · ${fields}` : ""}`,
    requesterName(record.agent, record.requesterKind),
    approvalUrl(record.id),
    { reason: record.reason ?? "" },
  );
}

async function sendFetchTelegram(deps: ApiDeps, record: CredentialFetchApprovalRecord) {
  const account = await deps.accountStore.findAccountById(record.accountId);
  if (account === null) return;
  const credential = credentialName(record.credentialService, record.credentialLabel);
  const text = telegramPrompt(record);
  void notifyAccountUser(
    {
      account,
      telegramText: text,
      emailSubject: `Trusty Squire: Approve secret reveal (${credential})`,
      emailText: `${text}\n\n— Trusty Squire`,
    },
    { ...(deps.emailForwarder !== undefined ? { emailForwarder: deps.emailForwarder } : {}) },
  ).catch(() => {});
}

// A refused disclosure is as much a security event as a granted one: it says
// someone asked and was told no. Callers must have performed the state
// transition first, so a polling agent produces one row, not one per poll.
async function recordOutcome(
  deps: ApiDeps,
  record: CredentialFetchApprovalRecord,
  outcome: CredentialFetchTerminalOutcome,
  approver?: { accountId: string; signingDeviceId: string | null },
): Promise<void> {
  await recordCredentialFetchOutcome(deps.vaultAuditStore, record, outcome, approver);
}

async function settleExpired(
  deps: ApiDeps,
  record: CredentialFetchApprovalRecord,
  now: Date,
): Promise<void> {
  const settled = await deps.credentialFetchApprovalStore.expire(record.id, now);
  if (settled === "expired") await recordOutcome(deps, record, "expired");
}

// The raw value travels in this response body. Shared caches normally decline
// to store an authorized response, but "normally" is the wrong standard for a
// plaintext secret — say it explicitly on every reply the resume can produce.
function noStore(reply: FastifyReply): FastifyReply {
  return reply.header("cache-control", "no-store, private");
}

export const registerCredentialFetchRoutes: FastifyPluginAsync<{
  deps: ApiDeps;
  requireAny: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  requireAgent: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  vouchVerifier?: VouchMandateVerifier;
  enableThirdPartyVaults?: boolean;
}> = async (fastify, opts) => {
  const enableThirdPartyVaults =
    opts.enableThirdPartyVaults ??
    /^(1|true|yes)$/i.test(process.env.TRUSTY_SQUIRE_THIRD_PARTY_VAULTS?.trim() ?? "");
  const verifyVouch = opts.vouchVerifier ?? createVouchMandateVerifier();
  const vouchflowAudience = process.env.VOUCHFLOW_CUSTOMER_ID?.trim() ?? "";

  fastify.post("/v1/vault/fetch-approvals", { preHandler: opts.requireAny }, async (req, reply) => {
    const auth = req.auth!;
    const parsed = createBody.safeParse(req.body);
    if (!parsed.success) {
      reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
      return;
    }
    if (parsed.data.external_provider !== undefined && !enableThirdPartyVaults) {
      reply.code(403).send({
        error: "third_party_vaults_disabled",
        message: "Only Squire Vault is enabled.",
      });
      return;
    }
    const recipientPublicKey = parsed.data.recipient_public_key ?? null;
    if (recipientPublicKey !== null) {
      if (parsed.data.external_provider !== undefined) {
        reply.code(400).send({ error: "invalid_request" });
        return;
      }
      if (auth.kind !== "agent") {
        reply.code(403).send({ error: "sealed_reveal_requires_agent_session" });
        return;
      }
      if (!isRecipientPublicKey(recipientPublicKey)) {
        reply.code(400).send({ error: "invalid_recipient_public_key" });
        return;
      }
    }

    let credentialReference: string;
    let credentialService: string | null;
    let credentialLabel: string;
    let fieldNames: string[];
    const field = parsed.data.field ?? null;

    if (parsed.data.external_provider !== undefined) {
      const expectedScheme = EXTERNAL_REVEAL_SCHEMES[parsed.data.external_provider];
      const ref = parsed.data.reference?.trim() ?? "";
      if (ref.length <= expectedScheme.length || !ref.toLowerCase().startsWith(expectedScheme)) {
        reply.code(400).send({
          error: "invalid_request",
          message: `external_provider '${parsed.data.external_provider}' requires a ${expectedScheme} reference`,
        });
        return;
      }
      const trimmedExternalAccount = parsed.data.external_account?.trim();
      if (parsed.data.external_account !== undefined && (trimmedExternalAccount ?? "").length === 0) {
        reply.code(400).send({
          error: "invalid_request",
          message: "external_account must not be empty",
        });
        return;
      }
      credentialReference = ref;
      credentialService =
        trimmedExternalAccount !== undefined
          ? `${parsed.data.external_provider}:${trimmedExternalAccount}`
          : parsed.data.external_provider;
      credentialLabel = parsed.data.name ?? ref;
      fieldNames = field !== null ? [field] : [];
    } else {
      if (parsed.data.external_account !== undefined) {
        reply.code(400).send({
          error: "invalid_request",
          message: "external_account requires external_provider",
        });
        return;
      }
      // Long-lived TOTP seeds stored in Squire Vault never leave to an agent,
      // even via fetch_credential (3rd-party external reveals are unaffected).
      if (auth.kind === "agent" && field !== null && isTotpFieldName(field)) {
        reply.code(400).send({ error: "totp_must_use_browser_otp" });
        return;
      }
      const resolution = await resolveCredentialForAccount(
        opts.deps.credentialStore,
        auth.account_id,
        {
          ...(parsed.data.reference !== undefined ? { reference: parsed.data.reference } : {}),
          ...(parsed.data.service !== undefined ? { service: parsed.data.service } : {}),
          ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
        },
      );
      if (sendResolutionFailure(resolution, reply)) return;
      if (resolution.kind !== "found") return;

      const credential = resolution.credential;
      credentialReference = credential.reference;
      credentialService =
        typeof credential.metadata.service === "string" ? credential.metadata.service : null;
      credentialLabel = credential.label;
      fieldNames =
        auth.kind === "agent"
          ? credential.field_names.filter((name) => !isTotpFieldName(name))
          : [...credential.field_names];
      // Field selection is settled BEFORE the human is asked. With no named
      // field, the signed ceremony names every field that will be disclosed.
      if (auth.kind === "agent" && field === null && fieldNames.length === 0) {
        reply.code(400).send({ error: "totp_must_use_browser_otp" });
        return;
      }
      if (field !== null && !fieldNames.includes(field)) {
        reply.code(404).send({ error: "credential_field_not_found", field_names: fieldNames });
        return;
      }
    }
    const agent = authenticatedRequester(auth);
    const requesterKind = auth.kind;
    const intentHash = hashVouchPayload({
      agent,
      credential_reference: credentialReference,
      ...(parsed.data.external_provider !== undefined
        ? { credential_service: credentialService }
        : {}),
      field,
      purpose: "credential.reveal",
      requester_kind: requesterKind,
      // A sealed request never rides a broker approval, or another session's.
      ...(recipientPublicKey !== null && auth.kind === "agent"
        ? {
            agent_session_id: auth.agent_session_id,
            recipient_pubkey_hash: recipientPublicKeyHash(recipientPublicKey),
          }
        : {}),
    }).toString("base64url");
    const now = opts.deps.now?.() ?? new Date();
    const reusable = await opts.deps.credentialFetchApprovalStore.findReusablePending(
      auth.account_id,
      intentHash,
      now,
    );
    // A repeat call inside the TTL rides the SAME approval, so the human must
    // read the purpose THIS call stated, not the first one's. A call that
    // states none leaves the existing reason standing rather than erasing it.
    const reason = statedReason(parsed.data.reason);
    if (reusable !== null) {
      const restated =
        reason === null
          ? null
          : await opts.deps.credentialFetchApprovalStore.restateReason(reusable.id, reason);
      const current = restated ?? reusable;
      await sendFetchTelegram(opts.deps, current);
      return reply.code(200).send({
        ...approvalResponse(current, now),
        approval: credentialFetchApprovalCard(current, now),
      });
    }

    const id = await opts.deps.credentialFetchApprovalStore.create(auth.account_id, {
      credentialReference,
      credentialService,
      credentialLabel,
      field,
      fieldNames,
      nonce: randomBytes(16).toString("base64url"),
      agent,
      requesterKind,
      reason,
      intentHash,
      expiresAt: new Date(now.getTime() + APPROVAL_TTL_MS),
    });
    // Bound before anyone can see the approval, so the page never signs a
    // payload without the key hash.
    if (recipientPublicKey !== null && auth.kind === "agent") {
      await opts.deps.sealedClaimStore.create({
        approvalId: id,
        kind: "credential_fetch",
        accountId: auth.account_id,
        agentSessionId: auth.agent_session_id,
        recipientPublicKey,
      });
    }
    const record = await opts.deps.credentialFetchApprovalStore.getById(id);
    if (record === null) throw new Error("credential fetch approval disappeared after create");
    await sendFetchTelegram(opts.deps, record);
    await opts.deps.approvalWebhooks.track({
      kind: "credential_fetch",
      approvalId: record.id,
      accountId: auth.account_id,
      agentSessionId: auth.kind === "agent" ? auth.agent_session_id : null,
      expiresAt: record.expiresAt,
    });
    return reply.code(201).send({
      ...approvalResponse(record, now),
      approval: credentialFetchApprovalCard(record, now),
    });
  });

  // The single-use approved → consumed claim and the decrypt behind it, shared
  // by the broker's plaintext resume and the SDK's sealed claim. Returns null
  // once it has answered the request itself (no value, or a failure).
  const claimAndReveal = async (
    id: string,
    accountId: string,
    claimantKind: "web" | "agent",
    reply: FastifyReply,
    now: Date,
  ): Promise<{ record: CredentialFetchApprovalRecord; fields: Record<string, string> } | null> => {
    const claim = await opts.deps.credentialFetchApprovalStore.claim(id, accountId);
    if (claim.kind === "not_found") {
      reply.code(404).send({ error: "credential_fetch_approval_not_found" });
      return null;
    }
    if (claim.kind === "expired") {
      await settleExpired(opts.deps, claim.record, now);
      reply.code(409).send({
        ...approvalResponse(claim.record, now),
        status: "expired",
        error: "credential_fetch_approval_expired",
      });
      return null;
    }
    if (claim.kind === "already_consumed") {
      reply.code(409).send({
        ...approvalResponse(claim.record, now),
        error: "credential_fetch_already_delivered",
      });
      return null;
    }
    if (claim.kind === "not_approved") {
      const status = publicStatus(claim.record, now);
      // Still waiting on the human — not an error, just no value yet.
      if (status === "pending") {
        reply.code(200).send(approvalResponse(claim.record, now));
        return null;
      }
      // An unsigned approval that ran out the clock is an expiry, not a
      // "wrong state": the store only reports the stored status, so the
      // derived expiry has to be resolved here for both halves alike.
      if (status === "expired") {
        await settleExpired(opts.deps, claim.record, now);
        reply.code(409).send({
          ...approvalResponse(claim.record, now),
          error: "credential_fetch_approval_expired",
        });
        return null;
      }
      reply.code(409).send({
        ...approvalResponse(claim.record, now),
        error:
          status === "denied" ? "credential_fetch_denied" : "credential_fetch_approval_not_pending",
      });
      return null;
    }

    const record = claim.record;
    // External 3rd-party vault providers (1Password, Bitwarden) hold
    // their secret material locally in the broker; the API authorizes and
    // single-use-consumes the passkey approval without touching Squire's cloud vault.
    if (isExternalRevealReference(record.credentialReference)) {
      opts.deps.approvalWebhooks.notify(record.id);
      return { record, fields: {} };
    }
    // Exclude TOTP seed aliases whenever EITHER the approval requester OR the
    // authenticated claimant is an agent — including web-created approvals
    // claimed by an agent and approvals already in flight.
    const excludeTotpForAgent = record.requesterKind === "agent" || claimantKind === "agent";
    // Disclose EXACTLY what the human approved, never what the credential
    // happens to hold now. A field added (web "add a field") or renamed
    // (rotation) between the ceremony and the claim would otherwise widen or
    // hollow out a disclosure that was signed over a different field set. The
    // vault applies the filter and audits the result of THAT, so the ledger
    // cannot say `success` for a disclosure that turned out empty.
    const rawApprovedNames = record.field === null ? record.fieldNames : [record.field];
    const approvedNames = excludeTotpForAgent
      ? rawApprovedNames.filter((name) => !isTotpFieldName(name))
      : rawApprovedNames;
    if (excludeTotpForAgent && approvedNames.length === 0) {
      await recordOutcome(opts.deps, record, "denied");
      opts.deps.approvalWebhooks.notify(record.id);
      reply.code(400).send({ ...approvalResponse(record, now), error: "totp_must_use_browser_otp" });
      return null;
    }
    let fields: Record<string, string>;
    try {
      fields = await opts.deps.vault.revealForApprovedFetch(
        record.credentialReference,
        record.accountId,
        record.id,
        approvedNames,
        // Who released the secret. The approve endpoint accepts only an
        // assertion signed over this approval's account-bound payload by a
        // device registered to the record's account, so the approving
        // account is the record's own — the same value the `approved` row
        // carries. If approval on someone else's behalf is ever allowed, the
        // approver has to be persisted on the record and read from there.
        record.accountId,
        unattributedVaultAuditAttribution("reveal"),
      );
    } catch (error) {
      // Everything below this point has already BURNED the single-use
      // approval, so every branch has to leave a terminal row behind. The
      // vault writes its own (`missing_credential`, `field_set_changed`,
      // `rate_limited`); an unexpected decrypt/KMS/store failure has nobody
      // else to write it, and must not vanish into a bare 500.
      if (error instanceof CredentialNotFoundError) {
        reply.code(404).send({ error: "credential_not_found" });
        return null;
      }
      if (error instanceof CredentialFieldsChangedError) {
        reply.code(409).send({
          ...approvalResponse(record, now),
          error: "credential_fields_changed",
          field_names: error.fieldNames,
        });
        return null;
      }
      if (error instanceof VaultRateLimitError) {
        reply.code(429).send({ error: "rate_limited", scope: "vault_retrieval" });
        return null;
      }
      await recordOutcome(opts.deps, record, "internal_error");
      throw error;
    }
    opts.deps.approvalWebhooks.notify(record.id);
    return { record, fields };
  };

  // The resume. This is the only place a raw value leaves the vault for an
  // agent in plaintext, and it does so only on the store's single-use
  // approved → consumed claim. An SDK approval is sealed to its app's key and
  // never comes out here.
  fastify.get<{ Params: { id: string } }>(
    "/v1/vault/fetch-approvals/:id",
    { preHandler: opts.requireAny },
    async (req, reply) => {
      const auth = req.auth!;
      const now = opts.deps.now?.() ?? new Date();
      noStore(reply);
      const sealed = await opts.deps.sealedClaimStore.get(req.params.id);
      if (sealed !== null && sealed.accountId === auth.account_id) {
        const record = await opts.deps.credentialFetchApprovalStore.getByIdForAccount(
          req.params.id,
          auth.account_id,
        );
        if (record !== null) {
          reply
            .code(409)
            .send({ ...approvalResponse(record, now), error: "sealed_claim_required" });
          return;
        }
      }
      const revealed = await claimAndReveal(req.params.id, auth.account_id, auth.kind, reply, now);
      if (revealed === null) return;
      let editToken: string | undefined;
      if (auth.kind === "web" && !isExternalRevealReference(revealed.record.credentialReference)) {
        const credential = await opts.deps.credentialStore.findActive(
          revealed.record.credentialReference,
        );
        if (credential !== null && credential.account_id === auth.account_id) {
          let signingDeviceId: string | null = null;
          const remembered = opts.deps.credentialEditTokens.takeApprovalSigner(revealed.record.id);
          if (remembered.found) {
            signingDeviceId = remembered.signingDeviceId;
          } else {
            const recentAudits = await opts.deps.vaultAuditStore.list(auth.account_id, {
              reference: revealed.record.credentialReference,
              type: VAULT_AUDIT_TYPES.retrieved,
              limit: 20,
            });
            const approvedAudit = recentAudits.find(
              (entry) =>
                entry.payload.approval_id === revealed.record.id &&
                entry.payload.outcome === "approved",
            );
            signingDeviceId = approvedAudit?.payload.signing_device_id ?? null;
          }
          editToken = await opts.deps.credentialEditTokens.mint({
            approvalId: revealed.record.id,
            accountId: auth.account_id,
            credentialId: credential.id,
            reference: credential.reference,
            signingDeviceId,
          });
        }
      }
      return reply.code(200).send({
        ...approvalResponse(revealed.record, now),
        status: "consumed",
        fields: revealed.fields,
        ...(editToken !== undefined ? { edit_token: editToken } : {}),
        fetched_at: now.toISOString(),
      });
    },
  );

  // The SDK's claim: only the agent session that requested the reveal, only
  // once, and the value travels sealed to the app key the passkey signed over.
  // Before approval, and for a denied or expired approval, it carries no value.
  fastify.post<{ Params: { id: string } }>(
    "/v1/vault/fetch-approvals/:id/claim",
    { preHandler: opts.requireAgent },
    async (req, reply) => {
      const auth = req.auth!;
      if (auth.kind !== "agent") return;
      const now = opts.deps.now?.() ?? new Date();
      noStore(reply);
      const sealed = await opts.deps.sealedClaimStore.get(req.params.id);
      if (sealed === null || sealed.accountId !== auth.account_id) {
        const record = await opts.deps.credentialFetchApprovalStore.getByIdForAccount(
          req.params.id,
          auth.account_id,
        );
        reply.code(record === null ? 404 : 409).send({
          error: record === null ? "credential_fetch_approval_not_found" : "approval_not_sealed",
        });
        return;
      }
      if (sealed.kind !== "credential_fetch" || sealed.agentSessionId !== auth.agent_session_id) {
        reply.code(403).send({ error: "sealed_claim_forbidden" });
        return;
      }
      const revealed = await claimAndReveal(req.params.id, auth.account_id, auth.kind, reply, now);
      if (revealed === null) return;
      await opts.deps.sealedClaimStore.markClaimed(sealed.approvalId, auth.agent_session_id, now);
      const sealedValue = await sealToRecipient(
        sealed.recipientPublicKey,
        new TextEncoder().encode(JSON.stringify(revealed.fields)),
        revealSealAad(sealed.approvalId),
      );
      return reply.code(200).send({
        ...approvalResponse(revealed.record, now),
        status: "consumed",
        sealed: sealedValue,
        fetched_at: now.toISOString(),
      });
    },
  );

  // The exact bytes the owner's passkey will sign. Sessionless like the
  // payment ceremony: the payload names the owning account only through its
  // opaque account binding, and SIGNING it is what authorizes — reading it
  // authorizes nothing.
  fastify.get<{
    Params: { id: string };
    Querystring: { wait_for_decision?: string; wait_ms?: string };
  }>("/v1/vault/fetch-approvals/:id/ceremony", {}, async (req, reply) => {
    const record = await waitForApprovalStatus(
      () => opts.deps.credentialFetchApprovalStore.getById(req.params.id),
      () => opts.deps.now?.() ?? new Date(),
      req.query.wait_for_decision === "1",
      req.query.wait_ms,
    );
    if (record === null) {
      reply.code(404).send({ error: "credential_fetch_approval_not_found" });
      return;
    }
    const now = opts.deps.now?.() ?? new Date();
    const payload = credentialFetchPayload(record, await opts.deps.sealedClaimStore.get(record.id));
    return reply.code(200).send({
      ...approvalResponse(record, now),
      payload,
      requested_by: requesterName(record.agent, record.requesterKind),
      payload_sha256: hashVouchPayload(payload).toString("base64url"),
    });
  });

  // The human's YES, sessionless like the payment approve: the authority is
  // the Vouchflow assertion itself, and it must be signed over this exact
  // approval's account-bound payload — anything else fails verification.
  fastify.post<{ Params: { id: string } }>(
    "/v1/vault/fetch-approvals/:id/approve",
    {},
    async (req, reply) => {
      const parsed = approveBody.safeParse(req.body);
      if (!parsed.success) {
        reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
        return;
      }
      const record = await opts.deps.credentialFetchApprovalStore.getById(req.params.id);
      if (record === null) {
        reply.code(404).send({ error: "credential_fetch_approval_not_found" });
        return;
      }
      const now = opts.deps.now?.() ?? new Date();
      const status = publicStatus(record, now);
      if (status === "expired") {
        // Whoever notices the lapse first settles it, exactly once.
        await settleExpired(opts.deps, record, now);
        reply.code(409).send({ error: "credential_fetch_approval_expired" });
        return;
      }
      // `consumed` is deliberately absent: re-signing a delivered approval
      // must not look like it authorized a second delivery.
      if (status !== "pending" && status !== "approved") {
        reply.code(409).send({ error: "credential_fetch_approval_not_pending" });
        return;
      }

      const claims = await verifyApprovalMandate(
        verifyVouch,
        {
          jws: parsed.data.jws,
          expectedPayloadHash: hashVouchPayload(
            credentialFetchPayload(record, await opts.deps.sealedClaimStore.get(record.id)),
          ),
          expectedContext: CREDENTIAL_FETCH_VOUCH_CONTEXT,
          expectedAudience: vouchflowAudience,
        },
        reply,
      );
      if (claims === null) return;
      // A verified assertion says these bytes were signed; it does not say by
      // whom. Resolve the signer against the owner's registered devices BEFORE
      // the approval moves at all.
      const signer = await resolveApprovalMandateSigner(
        opts.deps.vouchflowDeviceStore,
        claims,
        record.accountId,
        reply,
      );
      if (signer === null) return;

      const mandateId = typeof claims.mandate_id === "string" ? claims.mandate_id : null;
      const result = await opts.deps.credentialFetchApprovalStore.approve(record.id, mandateId);
      if (result === "expired") {
        await settleExpired(opts.deps, record, now);
        reply.code(409).send({ error: "credential_fetch_approval_expired" });
        return;
      }
      if (result === "not_pending") {
        reply.code(409).send({ error: "credential_fetch_approval_not_pending" });
        return;
      }
      // The human said yes: an event in its own right, and the row that names
      // WHO said it. An approval that is never claimed would otherwise leave no
      // trace of the decision until it lapsed.
      if (result === "approved") {
        opts.deps.credentialEditTokens.rememberApprovalSigner(
          record.id,
          signer.signingDeviceId,
          record.expiresAt,
        );
        await recordOutcome(opts.deps, record, "approved", {
          accountId: record.accountId,
          signingDeviceId: signer.signingDeviceId,
        });
        opts.deps.approvalWebhooks.notify(record.id);
      }
      return reply.code(200).send({ status: "approved" });
    },
  );

  // The human's NO, sessionless like the rest of the ceremony and carrying no
  // assertion at all. Refusing is the conservative answer: it closes the
  // approval without ever moving a value, so it asks for no proof — and
  // therefore names nobody in the ledger.
  fastify.post<{ Params: { id: string } }>(
    "/v1/vault/fetch-approvals/:id/deny",
    {},
    async (req, reply) => {
      const record = await opts.deps.credentialFetchApprovalStore.getById(req.params.id);
      if (record === null) {
        reply.code(404).send({ error: "credential_fetch_approval_not_found" });
        return;
      }
      const now = opts.deps.now?.() ?? new Date();
      const result = await opts.deps.credentialFetchApprovalStore.deny(record.id, now);
      if (result === "denied") {
        await recordOutcome(opts.deps, record, "denied");
        opts.deps.approvalWebhooks.notify(record.id);
        return reply.code(200).send({ status: "denied" });
      }
      if (result === "already_denied") return reply.code(200).send({ status: "denied" });
      // Lapsed before the human answered: settle it as the expiry it is rather
      // than logging a refusal nobody made.
      if (result === "expired") {
        await settleExpired(opts.deps, record, now);
        reply.code(409).send({ error: "credential_fetch_approval_expired" });
        return;
      }
      reply.code(409).send({ error: "credential_fetch_approval_not_pending" });
      return;
    },
  );
};
