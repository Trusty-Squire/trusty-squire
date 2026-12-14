import { createHash, randomBytes } from "node:crypto";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { waitForApprovalStatus } from "./approval-status-wait.js";
import type { ApiDeps } from "../services/deps.js";
import {
  applyCredentialMetadataChanges,
  credentialLabelSchema,
  editableMetadata,
} from "../services/credential-metadata.js";
import { resolveCredentialForAccount } from "../services/credential-resolution.js";
import {
  approvalPageUrl,
  resolveApprovalMandateSigner,
  sendResolutionFailure,
  verifyApprovalMandate,
} from "../services/approval-ceremony.js";
import {
  mutationAuditEvent,
  type CredentialMutationApprovalRecord,
} from "../services/credential-mutation-approval-store.js";
import { credentialMetadataDiff, credentialName, requesterName } from "../services/approval-display.js";
import { telegramApprovalPrompt } from "../services/telegram.js";
import { notifyAccountUser } from "../services/user-notify.js";
import { credentialMutationApprovalCard } from "../services/approval-card.js";
import { notifyVaultAuditAfterCommit } from "../services/vault-notify.js";
import { authenticatedRequester } from "../services/requesting-agent.js";
import {
  CREDENTIAL_MUTATION_VOUCH_CONTEXT,
  createVouchMandateVerifier,
  hashVouchPayload,
  type VouchMandateVerifier,
} from "../services/vouch-mandate.js";

const selector = {
  reference: z.string().min(1).max(400).optional(),
  service: z.string().min(1).max(120).optional(),
  name: z.string().min(1).max(60).optional(),
};

const allowedHostEdit = z
  .object({
    mode: z.enum(["add", "remove", "replace"]),
    hosts: z.array(z.string().min(1).max(256)).max(50),
  })
  .strict();

const loginHostEdit = z
  .object({
    mode: z.enum(["add", "remove", "replace"]),
    hosts: z.array(z.string().min(1).max(253)).max(20),
  })
  .strict();

const metadataChanges = z
  .object({
    label: credentialLabelSchema.optional(),
    allowed_hosts: allowedHostEdit.optional(),
    login_hosts: loginHostEdit.optional(),
    require_vouchflow_for_2fa: z.boolean().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: "at least one editable metadata field is required",
  });

const editBody = z
  .object({
    operation: z.literal("edit"),
    ...selector,
    changes: metadataChanges,
  })
  .strict()
  .refine(
    (value) =>
      value.reference !== undefined || value.service !== undefined || value.name !== undefined,
    { message: "one of reference, service, or name is required" },
  );

const deleteBody = z
  .object({
    operation: z.literal("delete"),
    ...selector,
  })
  .strict()
  .refine(
    (value) =>
      value.reference !== undefined || value.service !== undefined || value.name !== undefined,
    { message: "one of reference, service, or name is required" },
  );

const createBody = z.union([editBody, deleteBody]);
const approveBody = z.object({ jws: z.string().min(1).max(8192) }).strict();
const TELEGRAM_METADATA_LIST_LIMIT = 600;

function accountBinding(accountId: string): string {
  return createHash("sha256")
    .update("trusty-squire/credential-mutation/account/v1\n")
    .update(accountId)
    .digest("base64url");
}

export function credentialMutationPayload(record: CredentialMutationApprovalRecord): unknown {
  return {
    account_binding: accountBinding(record.accountId),
    agent: record.agent,
    requester_kind: record.requesterKind,
    approval_id: record.id,
    credential: {
      label: record.credentialLabel,
      reference: record.credentialReference,
      service: record.credentialService,
    },
    mutation: {
      after: record.after,
      before: record.before,
      operation: `credential.${record.operation}`,
    },
    nonce: record.nonce,
  };
}

function mutationStatus(record: CredentialMutationApprovalRecord, now: Date): string {
  return record.status === "pending" && record.expiresAt <= now ? "expired" : record.status;
}

function approvalResponse(record: CredentialMutationApprovalRecord, now: Date) {
  return {
    approval_id: record.id,
    approval_url: approvalPageUrl("mutate", record.id),
    status: mutationStatus(record, now),
    operation: record.operation,
    credential: {
      reference: record.credentialReference,
      service: record.credentialService,
      name: record.credentialLabel,
    },
    before: record.before,
    after: record.after,
    expires_at: record.expiresAt.toISOString(),
    ...(record.failureCode !== null ? { error: record.failureCode } : {}),
  };
}

function summarizeMetadataList(values: readonly string[]): string {
  const shown: string[] = [];
  let length = 0;
  for (const value of values) {
    const added = value.length + (shown.length === 0 ? 0 : 2);
    if (length + added > TELEGRAM_METADATA_LIST_LIMIT) break;
    shown.push(value);
    length += added;
  }
  const omitted = values.length - shown.length;
  return `${shown.join(", ")}${omitted > 0 ? `${shown.length > 0 ? ", " : ""}… (+${omitted} more)` : ""}`;
}

function telegramPrompt(record: CredentialMutationApprovalRecord): string {
  const credential = credentialName(record.credentialService, record.credentialLabel);
  const changes = record.operation === "edit" && record.after !== null
    ? credentialMetadataDiff(record.before, record.after, summarizeMetadataList)
    : [];
  const context = changes
    .map(({ label, value }) => `${label === "Allowed hosts" ? "Hosts" : label}: ${value}`)
    .join(" · ");
  return telegramApprovalPrompt(
    `Approve credential ${record.operation} · ${credential}`,
    requesterName(record.agent, record.requesterKind),
    approvalPageUrl("mutate", record.id),
    { context },
  );
}

async function sendMutationNotification(deps: ApiDeps, record: CredentialMutationApprovalRecord) {
  const account = await deps.accountStore.findAccountById(record.accountId);
  if (account === null) return;
  const credential = credentialName(record.credentialService, record.credentialLabel);
  const text = telegramPrompt(record);
  void notifyAccountUser(
    {
      account,
      telegramText: text,
      emailSubject: `Trusty Squire: Approve credential ${record.operation} (${credential})`,
      emailText: `${text}\n\n— Trusty Squire`,
    },
    { ...(deps.emailForwarder !== undefined ? { emailForwarder: deps.emailForwarder } : {}) },
  ).catch(() => {});
}

async function sendAutoApprovedMutationNotice(
  deps: ApiDeps,
  record: CredentialMutationApprovalRecord,
) {
  const account = await deps.accountStore.findAccountById(record.accountId);
  if (account === null) return;
  const credential = credentialName(record.credentialService, record.credentialLabel);
  const actor = requesterName(record.agent, record.requesterKind);
  const action = record.operation === "delete" ? "deleted" : "updated";
  const settingsUrl = `${(process.env.PWA_BASE_URL ?? "https://trustysquire.ai").replace(/\/+$/, "")}/vault/settings`;
  const text = [
    `⚠️ Credential ${action} · ${credential}`,
    `By: ${actor}`,
    `Allowed automatically because no Vouchflow approval device is paired yet.`,
    `Pair a device to require biometric approval: ${settingsUrl}`,
  ].join("\n");
  void notifyAccountUser(
    {
      account,
      telegramText: text,
      emailSubject: `Trusty Squire: Credential ${action} (${credential}) — no approval device paired`,
      emailText: `${text}\n\n— Trusty Squire`,
    },
    { ...(deps.emailForwarder !== undefined ? { emailForwarder: deps.emailForwarder } : {}) },
  ).catch(() => {});
}

export const registerCredentialMutationRoutes: FastifyPluginAsync<{
  deps: ApiDeps;
  requireAny: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  vouchVerifier?: VouchMandateVerifier;
}> = async (fastify, opts) => {
  const verifyVouch = opts.vouchVerifier ?? createVouchMandateVerifier();
  const vouchflowAudience = process.env.VOUCHFLOW_CUSTOMER_ID?.trim() ?? "";

  fastify.post(
    "/v1/vault/mutation-approvals",
    { preHandler: opts.requireAny },
    async (req, reply) => {
      const auth = req.auth!;
      const parsed = createBody.safeParse(req.body);
      if (!parsed.success) {
        reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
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
      const agent = authenticatedRequester(auth);
      const requesterKind = auth.kind;
      const before = editableMetadata(credential);
      let after = null;
      if (parsed.data.operation === "edit") {
        const applied = applyCredentialMetadataChanges(before, {
          ...(parsed.data.changes.label !== undefined ? { label: parsed.data.changes.label } : {}),
          ...(parsed.data.changes.allowed_hosts !== undefined
            ? { allowed_hosts: parsed.data.changes.allowed_hosts }
            : {}),
          ...(parsed.data.changes.login_hosts !== undefined
            ? { login_hosts: parsed.data.changes.login_hosts }
            : {}),
          ...(parsed.data.changes.require_vouchflow_for_2fa !== undefined
            ? { require_vouchflow_for_2fa: parsed.data.changes.require_vouchflow_for_2fa }
            : {}),
        });
        if ("error" in applied) {
          reply.code(400).send({ error: applied.error });
          return;
        }
        after = applied;
      }
      const intentHash = hashVouchPayload({
        agent,
        requester_kind: requesterKind,
        after,
        before,
        credential_reference: credential.reference,
        operation: parsed.data.operation,
      }).toString("base64url");
      const now = opts.deps.now?.() ?? new Date();
      const enrolledDevices = await opts.deps.vouchflowDeviceStore.listTokensByAccount(
        auth.account_id,
      );
      if (enrolledDevices.length === 0) {
        // Default-allow credential edits/deletes when zero Vouchflow devices
        // are enrolled: coordinate enrollment with the commit so a device
        // enrolled before the commit still forces biometric approval.
        const id = await opts.deps.credentialMutationApprovalStore.create(auth.account_id, {
          operation: parsed.data.operation,
          credentialReference: credential.reference,
          credentialService:
            typeof credential.metadata.service === "string" ? credential.metadata.service : null,
          credentialLabel: credential.label,
          before,
          after,
          nonce: randomBytes(16).toString("base64url"),
          agent,
          requesterKind,
          intentHash,
          expiresAt: new Date(now.getTime() + 10 * 60 * 1000),
        });
        const commitResult = await opts.deps.credentialMutationApprovalStore.commit(id, null, null, {
          requireZeroEnrolledDevices: true,
        });
        if (commitResult === "vouchflow_device_enrolled") {
          const pendingRecord = await opts.deps.credentialMutationApprovalStore.getById(id);
          if (pendingRecord === null) {
            throw new Error("credential mutation approval disappeared after enrollment race");
          }
          await sendMutationNotification(opts.deps, pendingRecord);
          await opts.deps.approvalWebhooks.track({
            kind: "credential_mutation",
            approvalId: pendingRecord.id,
            accountId: auth.account_id,
            agentSessionId: auth.kind === "agent" ? auth.agent_session_id : null,
            expiresAt: pendingRecord.expiresAt,
          });
          return reply.code(201).send({
            ...approvalResponse(pendingRecord, now),
            approval: credentialMutationApprovalCard(pendingRecord, now),
          });
        }
        if (commitResult === "credential_not_found") {
          reply.code(404).send({ error: "credential_not_found" });
          return;
        }
        if (commitResult === "name_conflict") {
          reply.code(409).send({ error: "credential_name_conflict" });
          return;
        }
        if (commitResult === "metadata_changed") {
          reply.code(409).send({ error: "credential_metadata_changed" });
          return;
        }
        if (commitResult !== "approved" && commitResult !== "already_approved") {
          reply.code(409).send({ error: "credential_mutation_approval_not_pending" });
          return;
        }
        const committed = await opts.deps.credentialMutationApprovalStore.getById(id);
        if (committed === null) {
          throw new Error("credential mutation approval disappeared after auto-commit");
        }
        await sendAutoApprovedMutationNotice(opts.deps, committed);
        return reply.code(201).send({
          ...approvalResponse(committed, now),
          auto_approved: true,
          approval: credentialMutationApprovalCard(committed, now),
        });
      }

      const reusable = await opts.deps.credentialMutationApprovalStore.findReusablePending(
        auth.account_id,
        intentHash,
        now,
      );
      if (reusable !== null) {
        await sendMutationNotification(opts.deps, reusable);
        return reply.code(200).send({
          ...approvalResponse(reusable, now),
          approval: credentialMutationApprovalCard(reusable, now),
        });
      }

      const id = await opts.deps.credentialMutationApprovalStore.create(auth.account_id, {
        operation: parsed.data.operation,
        credentialReference: credential.reference,
        credentialService:
          typeof credential.metadata.service === "string" ? credential.metadata.service : null,
        credentialLabel: credential.label,
        before,
        after,
        nonce: randomBytes(16).toString("base64url"),
        agent,
        requesterKind,
        intentHash,
        expiresAt: new Date(now.getTime() + 10 * 60 * 1000),
      });
      const record = await opts.deps.credentialMutationApprovalStore.getById(id);
      if (record === null) throw new Error("credential mutation approval disappeared after create");
      await sendMutationNotification(opts.deps, record);
      await opts.deps.approvalWebhooks.track({
        kind: "credential_mutation",
        approvalId: record.id,
        accountId: auth.account_id,
        agentSessionId: auth.kind === "agent" ? auth.agent_session_id : null,
        expiresAt: record.expiresAt,
      });
      return reply.code(201).send({
        ...approvalResponse(record, now),
        approval: credentialMutationApprovalCard(record, now),
      });
    },
  );

  fastify.get<{
    Params: { id: string };
    Querystring: { wait_for_decision?: string; wait_ms?: string };
  }>("/v1/vault/mutation-approvals/:id", { preHandler: opts.requireAny }, async (req, reply) => {
    const auth = req.auth!;
    const record = await waitForApprovalStatus(
      () =>
        opts.deps.credentialMutationApprovalStore.getByIdForAccount(req.params.id, auth.account_id),
      () => opts.deps.now?.() ?? new Date(),
      req.query.wait_for_decision === "1",
      req.query.wait_ms,
    );
    if (record === null) {
      reply.code(404).send({ error: "credential_mutation_approval_not_found" });
      return;
    }
    return reply.code(200).send(approvalResponse(record, opts.deps.now?.() ?? new Date()));
  });

  // The exact bytes the owner's passkey will sign. Sessionless like the
  // payment ceremony: the payload names the owning account only through its
  // opaque account binding, and SIGNING it is what authorizes — reading it
  // authorizes nothing.
  fastify.get<{ Params: { id: string } }>(
    "/v1/vault/mutation-approvals/:id/ceremony",
    {},
    async (req, reply) => {
      const record = await opts.deps.credentialMutationApprovalStore.getById(req.params.id);
      if (record === null) {
        reply.code(404).send({ error: "credential_mutation_approval_not_found" });
        return;
      }
      const now = opts.deps.now?.() ?? new Date();
      return reply.code(200).send({
        ...approvalResponse(record, now),
        requested_by: requesterName(record.agent, record.requesterKind),
        payload: credentialMutationPayload(record),
        payload_sha256: hashVouchPayload(credentialMutationPayload(record)).toString("base64url"),
      });
    },
  );

  // The human's YES, sessionless like the payment approve: the authority is
  // the Vouchflow assertion itself. It must be signed over this exact
  // approval's account-bound payload, BY a device the owning account has
  // registered — anything else fails verification or signer resolution.
  fastify.post<{ Params: { id: string } }>(
    "/v1/vault/mutation-approvals/:id/approve",
    {},
    async (req, reply) => {
      const parsed = approveBody.safeParse(req.body);
      if (!parsed.success) {
        reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
        return;
      }
      const record = await opts.deps.credentialMutationApprovalStore.getById(req.params.id);
      if (record === null) {
        reply.code(404).send({ error: "credential_mutation_approval_not_found" });
        return;
      }
      const now = opts.deps.now?.() ?? new Date();
      if (record.status !== "pending" && record.status !== "approved") {
        reply.code(409).send({ error: "credential_mutation_approval_not_pending" });
        return;
      }
      if (record.status !== "approved" && record.expiresAt <= now) {
        reply.code(409).send({ error: "credential_mutation_approval_expired" });
        return;
      }

      const claims = await verifyApprovalMandate(
        verifyVouch,
        {
          jws: parsed.data.jws,
          expectedPayloadHash: hashVouchPayload(credentialMutationPayload(record)),
          expectedContext: CREDENTIAL_MUTATION_VOUCH_CONTEXT,
          expectedAudience: vouchflowAudience,
        },
        reply,
      );
      if (claims === null) return;
      // A verified assertion says these bytes were signed; it does not say by
      // whom. Resolve the signer against the owner's registered devices before
      // anything — including the idempotent replay below — treats it as a YES.
      const signer = await resolveApprovalMandateSigner(
        opts.deps.vouchflowDeviceStore,
        claims,
        record.accountId,
        reply,
      );
      if (signer === null) return;

      // Idempotent retries still prove possession of a valid mandate. The
      // mutation is not repeated, but an arbitrary string must never be
      // accepted as approval merely because execution already finished.
      if (record.status === "approved") {
        return reply.code(200).send({ status: "approved", operation: record.operation });
      }

      const mandateId = typeof claims.mandate_id === "string" ? claims.mandate_id : null;
      const result = await opts.deps.credentialMutationApprovalStore.commit(
        record.id,
        mandateId,
        signer.signingDeviceId,
      );
      if (result === "already_approved") {
        return reply.code(200).send({ status: "approved", operation: record.operation });
      }
      if (result === "expired") {
        reply.code(409).send({ error: "credential_mutation_approval_expired" });
        return;
      }
      if (result === "credential_not_found") {
        reply.code(404).send({ error: "credential_not_found" });
        return;
      }
      if (result === "metadata_changed") {
        reply.code(409).send({ error: "credential_metadata_changed" });
        return;
      }
      if (result === "name_conflict") {
        reply.code(409).send({ error: "credential_name_conflict" });
        return;
      }
      if (result !== "approved") {
        reply.code(409).send({ error: "credential_mutation_approval_not_pending" });
        return;
      }
      notifyVaultAuditAfterCommit(
        opts.deps.vaultAuditStore,
        mutationAuditEvent(record, signer.signingDeviceId),
      );
      opts.deps.approvalWebhooks.notify(record.id);
      return reply.code(200).send({ status: "approved", operation: record.operation });
    },
  );
};
