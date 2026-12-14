// Internal vault types — the row shapes the CredentialStore /
// AuditStore implementations operate on.

import type { Buffer } from "node:buffer";

export type CredentialType = string;

export class CredentialSlotConflictError extends Error {
  constructor() {
    super("active credential service/label slot already occupied");
    this.name = "CredentialSlotConflictError";
  }
}

export class CredentialConcurrentModificationError extends Error {
  constructor(reference: string) {
    super(`credential modified concurrently: ${reference}`);
    this.name = "CredentialConcurrentModificationError";
  }
}

export interface CredentialRecord {
  id: string;
  reference: string;
  account_id: string;
  subscription_id: string;
  // A credential entry is unique per (account, service, label). `label`
  // defaults to "default" — one entry per app — but lets a user hold
  // prod/dev keys for the same service side by side.
  label: string;
  type: CredentialType | null;
  env_var_suggestion: string | null;
  // Plaintext names of the secret fields this entry holds (NOT secret —
  // like AWS_ACCESS_KEY_ID). The ciphertext encrypts a JSON object
  // { [field_name]: value }. A lone API key is just ["value"]. Powers
  // list/proxy-validation/the web field editor without decrypting.
  field_names: string[];
  // Enforced destination allowlist for the use_credential proxy.
  allowed_hosts: string[];
  ciphertext: Buffer;
  encrypted_dek: Buffer;
  account_kek_blob: Buffer;
  algorithm: string;
  metadata: Record<string, unknown>;
  rotated_at: Date | null;
  retrieval_count: number;
  last_retrieved_at: Date | null;
  deleted_at: Date | null;
  created_at: Date;
}

export interface CredentialStore {
  insert(record: CredentialRecord): Promise<void>;
  findActive(reference: string): Promise<CredentialRecord | null>;
  isActive(reference: string, accountId: string): Promise<boolean>;
  // Upsert lookup: the active entry for (account, service, label), or
  // null. `service` is matched case-insensitively against metadata.service.
  findActiveByServiceLabel(
    accountId: string,
    service: string,
    label: string,
  ): Promise<CredentialRecord | null>;
  markRetrieved(reference: string, retrievedAt: Date): Promise<void>;
  softDelete(reference: string, deletedAt: Date): Promise<void>;
  // Overwrite the encrypted payload (the upsert / web-edit path). The
  // envelope is replaced wholesale (fresh kek/dek) along with the
  // field-name list; allowed_hosts + label are left untouched.
  replaceSecret(
    reference: string,
    payload: {
      ciphertext: Buffer;
      encrypted_dek: Buffer;
      account_kek_blob: Buffer;
      field_names: string[];
      rotatedAt: Date;
    },
  ): Promise<void>;
  // Compare-and-swap secret (and optional metadata) replacement keyed on the
  // exact previously read ciphertext (and optional metadata). Prevents a
  // concurrent password rotation from being overwritten by a single-field edit
  // and commits initial TOTP seed + policy metadata atomically.
  replaceSecretIfUnchanged?(
    reference: string,
    expected: {
      ciphertext: Buffer;
      metadata?: Record<string, unknown>;
    },
    payload: {
      ciphertext: Buffer;
      encrypted_dek: Buffer;
      account_kek_blob: Buffer;
      field_names: string[];
      rotatedAt: Date;
      metadata?: Record<string, unknown>;
    },
  ): Promise<"updated" | "conflict">;
  listByAccount(accountId: string): Promise<CredentialRecord[]>;
  // Every credential the account ever held, soft-deleted included —
  // the complete-history read for GDPR export. Newest first.
  listByAccountIncludingDeleted(accountId: string): Promise<CredentialRecord[]>;
  findByIdForAccount(id: string, accountId: string): Promise<CredentialRecord | null>;
  // Lookups that ignore deleted_at — for the undelete/restore path.
  findByIdForAccountIncludingDeleted(
    id: string,
    accountId: string,
  ): Promise<CredentialRecord | null>;
  findByReferenceIncludingDeleted(reference: string): Promise<CredentialRecord | null>;
  // Clear deleted_at, bringing a soft-deleted credential back to active.
  restore(reference: string): Promise<void>;
  // Atomically replace only the explicitly supplied non-secret metadata.
  // The encrypted envelope and field names are intentionally absent from
  // this surface so an agent metadata edit cannot become a secret mutation.
  updateMetadata(
    reference: string,
    expected: {
      label: string;
      allowed_hosts: string[];
      metadata: Record<string, unknown>;
    },
    input: {
      label?: string;
      allowed_hosts?: string[];
      metadata?: Record<string, unknown>;
    },
  ): Promise<"updated" | "changed" | "conflict">;
  // Hard-delete every credential row (active + soft-deleted) for the
  // account — the irreversible offboarding purge. Returns rows removed.
  purgeAccount(accountId: string): Promise<number>;
}

export type VaultRequester = "agent" | "user" | "system";

export interface VaultAuditAttribution {
  /** Stable host-task identifier; callers may group multiple tool calls under it. */
  task_id: string | null;
  /** Authenticated caller identity, never a caller-overridable display header. */
  agent_identity: string | null;
  /** One MCP/API invocation, approval, or standing egress grant. */
  invocation_id: string | null;
  /** Standing egress grant when the invocation is workload traffic. */
  grant_id?: string;
  /** Human-readable reason this caller touched the credential. */
  purpose: string;
  /** The producer had no authenticated caller context. */
  caller_missing?: boolean;
}

export interface VaultAuditPayload {
  reference: string;
  requester: VaultRequester;
  // Optional only because historical JSON rows predate write-side provenance.
  // Every new proxy/mutation/fetch event supplies both fields.
  attribution?: VaultAuditAttribution;
  purpose?: string;
  signing_device_id?: string | null;
  ip?: string;
  user_agent?: string;
  // The vault's own retrieval outcomes. `denied` and `expired` belong to the
  // approval-gated agent reveal (fetch_credential): the human refused the
  // disclosure, or the signed approval aged out before it was claimed. Both
  // are recorded with NO value having been decrypted.
  // `approved`, `denied`, `expired`, `approver_rejected`, `field_set_changed`
  // and `internal_error` belong to the approval-gated agent reveal
  // (fetch_credential), whose ledger records EVERY terminal outcome: the human
  // approved, refused, or let it lapse; the credential's field set changed
  // under a signed approval; or the decrypt failed after the approval was
  // already spent. None of them decrypted a value, and none of them may ever
  // carry one. `approver_rejected` is historical: rows predating the removal
  // of the web-session gate recorded foreign approval attempts, and the union
  // keeps those ledger rows representable.
  outcome?:
    | "success"
    | "rate_limited"
    | "stale_assertion"
    | "missing_credential"
    | "approved"
    | "denied"
    | "expired"
    | "approver_rejected"
    | "field_set_changed"
    | "internal_error";
  // The account whose passkey settled an approval-gated reveal. It is the
  // credential owner on every accepted approval — the approve endpoint only
  // accepts an assertion over the approval's account-bound payload, signed by
  // a device that account registered. A refusal carries no assertion, so
  // denial rows name nobody.
  approver_account_id?: string;
  credential_type?: string;
  service?: string;
  label?: string;
  // use_credential proxy forensics (no secret value, ever).
  target_host?: string;
  response_status?: number;
  response_size?: number;
  upstream_duration_ms?: number;
  proxy_error?: string;
  // A streamed body the CALLER stopped before it finished. Distinct from
  // proxy_error: nothing failed, so the ledger records it without treating it
  // as actionable.
  client_closed?: boolean;
  // Backlog-dedup forensics. `reference` is the row that was
  // soft-deleted; `collapsed_into` is the surviving (kept) reference
  // its duplicates were merged into. Set together by the one-time
  // dedup-credentials migration so the collapse is auditable + reversible.
  collapsed_into?: string;
  // Payment-card + payment forensics (card_* / payment_executed events,
  // including caller-placed order attempts).
  // Display metadata only — `last4` is exactly the four digits the E2E
  // card row stores for display; a full PAN or CVV never reaches an
  // audit payload (the server can't read them out of the sealed blob).
  brand?: string;
  last4?: string;
  merchant?: string;
  amount_cents?: number;
  currency?: string;
  mandate_id?: string;
  card_ref?: string;
  approval_id?: string;
  // The approval's item line. Non-secret display text; it also carries the
  // "total not readable" marker so the trail can present an unknown total.
  item?: string;
  // Delivery metadata for payment approval requests. This records the
  // notification path and failure category without carrying payment data.
  channel?: string;
  error?: string;
  // Free-form processor status ("approved" / "declined" / …) — distinct
  // from `outcome`, whose union is the vault's own retrieval outcomes.
  payment_status?: string;
  // Egress-grant lifecycle (grant_minted / grant_revoked events).
  grant_id?: string;
  revoke_attempt_nonce?: string;
  // Server-derived TOTP release mode (metadata only — never a seed or code).
  totp_mode?: "auto" | "vouchflow";
}

/** Complete new writes and make pre-attribution JSON rows legible on read. */
export function attributedVaultAuditPayload(
  payload: VaultAuditPayload,
  type: VaultAuditType,
  _rowId: string,
): VaultAuditPayload {
  const purpose = payload.purpose ?? type.replace(/^vault\./, "");
  const attribution = payload.attribution ?? unattributedVaultAuditAttribution(purpose);
  return {
    ...payload,
    purpose,
    attribution: { ...attribution, purpose: attribution.purpose ?? purpose },
  };
}

export function unattributedVaultAuditAttribution(purpose: string): VaultAuditAttribution {
  return {
    task_id: null,
    agent_identity: null,
    invocation_id: null,
    purpose,
    caller_missing: true,
  };
}

export const VAULT_AUDIT_TYPES = {
  retrieved: "vault.credential_retrieved",
  stored: "vault.credential_stored",
  rotated: "vault.credential_rotated",
  deleted: "vault.credential_deleted",
  // A soft-deleted credential brought back to active (undelete). Distinct
  // from `stored` so a recovery is queryable on its own.
  restored: "vault.credential_restored",
  // A duplicate active row collapsed into a surviving one by the
  // one-time backlog-dedup migration. Distinct from `deleted` (a
  // user/agent revocation) so dedup soft-deletes are queryable on their own.
  collapsed: "vault.credential_collapsed",
  proxyExecuted: "vault.proxy_executed",
  proxyRejected: "vault.proxy_rejected",
  // Entry label changed (web rename). Non-secret metadata edit — distinct
  // from `rotated` (which re-encrypts the payload).
  renamed: "vault.credential_renamed",
  metadataEdited: "vault.credential_metadata_edited",
  // A new field added to an existing entry's encrypted blob (web). The
  // payload is re-encrypted to merge the field; distinct from `rotated`
  // (full replace) so an additive edit is queryable on its own.
  fieldAdded: "vault.credential_field_added",
  // Payment-card lifecycle (the E2E wallet). The payload carries only
  // display metadata (label/brand/last4) — the sealed blob is opaque to
  // the server, so nothing sensitive can land here by construction.
  cardStored: "vault.card_stored",
  cardDeleted: "vault.card_deleted",
  // A saved card's sealed blob + display metadata replaced behind a signed
  // passkey approval (edit_payment_card). Payload carries only display
  // metadata (label/brand/last4) — same boundary as card_stored.
  cardUpdated: "vault.card_updated",
  // A stored-card payment event: either operate_pay's outcome report or a
  // caller-placed order attempt. Metadata only — never a PAN.
  paymentExecuted: "vault.payment_executed",
  // An approval request was persisted; no card release or charge has occurred.
  paymentApprovalCreated: "vault.payment_approval_created",
  paymentApprovalExpired: "vault.payment_approval_expired",
  paymentApprovalDeliveryFailed: "vault.payment_approval_delivery_failed",
  // Egress-grant lifecycle — a standing token that lets a deployed app
  // spend the referenced credential through the injecting proxy.
  grantMinted: "vault.grant_minted",
  grantRevoked: "vault.grant_revoked",
  // Server-derived TOTP lifecycle (metadata only — never a seed or code).
  totpReleased: "vault.totp_released",
  totpUpdated: "vault.credential_totp_updated",
  totpRemoved: "vault.credential_totp_removed",
} as const;
export type VaultAuditType = (typeof VAULT_AUDIT_TYPES)[keyof typeof VAULT_AUDIT_TYPES];

export interface VaultAuditEventInput {
  // Caller-chosen row id, and therefore also the idempotency key: recording
  // the same key twice is a no-op. Pass one when the row must be `amend`-able
  // later (the streaming proxy does — see below).
  idempotency_key?: string;
  // A streamed response is recorded provisionally, then finalized by amend.
  // Its row is folded into daily totals only after the body succeeds.
  defer_proxy_rollup?: boolean;
  account_id: string;
  type: VaultAuditType;
  payload: VaultAuditPayload;
}

export interface VaultProxyDailyTotal {
  day: string;
  reference: string;
  target_host: string;
  requester: string;
  grant_id: string;
  calls: number;
  status_breakdown: Record<string, number>;
  total_bytes: number;
  first_at: string;
  last_at: string;
}

// A persisted audit row, as read back for the who-touched-my-keys
// timeline. The payload carries NO secret values (by construction) —
// only references, requesters, outcomes, and proxy forensics.
export interface VaultAuditRecord {
  id: string;
  account_id: string;
  type: VaultAuditType;
  payload: VaultAuditPayload;
  emitted_at: Date;
}

export interface VaultAuditListOptions {
  // Page size; the store clamps to a sane maximum.
  limit?: number;
  // Keyset cursor — return only events strictly older than this
  // (emitted_at < before). Pair with the last row's emitted_at to page.
  before?: Date;
  // Optional filters. `type` hits the indexed column; `reference`
  // narrows to a single credential's history.
  type?: VaultAuditType;
  reference?: string;
}

export interface VaultAuditStore {
  record(event: VaultAuditEventInput): Promise<void>;
  // Finalize a provisional streaming row with the true byte count and
  // time-to-last-byte. The persistence store folds successes into daily
  // totals and retains errored streams as rows. Unknown id: no-op.
  amend(id: string, patch: Partial<VaultAuditPayload>): Promise<void>;
  countRecentRetrievals(accountId: string, since: Date): Promise<number>;
  // Newest-first audit trail for an account, for the activity timeline.
  list(accountId: string, opts?: VaultAuditListOptions): Promise<VaultAuditRecord[]>;
  listProxyDailyTotals?(
    accountId: string,
    opts?: { before?: Date; reference?: string; limit?: number },
  ): Promise<VaultProxyDailyTotal[]>;
  exportProxyDailyTotals?(accountId: string): Promise<VaultProxyDailyTotal[]>;
  // The entire trail for an account, unpaginated — for GDPR export.
  exportAll(accountId: string): Promise<VaultAuditRecord[]>;
  // Hard-delete every audit row for the account — offboarding purge.
  purgeAccount(accountId: string): Promise<number>;
}
