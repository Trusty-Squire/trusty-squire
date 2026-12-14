// In-memory implementations of CredentialStore + VaultAuditStore.
// Used by tests + early dev; production wires Prisma-backed equivalents.

import { Buffer } from "node:buffer";
import { ulid } from "ulid";
import { CAPTURE_CREATION_DIGEST_KEY } from "./credential-vault.js";
import type {
  CredentialRecord,
  CredentialStore,
  VaultAuditEventInput,
  VaultAuditListOptions,
  VaultAuditPayload,
  VaultAuditRecord,
  VaultAuditStore,
} from "./types.js";
import { attributedVaultAuditPayload } from "./types.js";
import { CredentialSlotConflictError } from "./types.js";

const AUDIT_LIST_MAX = 200;

export class InMemoryCredentialStore implements CredentialStore {
  private readonly byReference = new Map<string, CredentialRecord>();

  async insert(record: CredentialRecord): Promise<void> {
    if (this.byReference.has(record.reference)) {
      throw new Error(`credential already exists at ${record.reference}`);
    }
    if (hasSlotConflict(this.byReference.values(), record)) {
      throw new CredentialSlotConflictError();
    }
    this.byReference.set(record.reference, clone(record));
  }

  async findActive(reference: string): Promise<CredentialRecord | null> {
    const r = this.byReference.get(reference);
    if (r === undefined || r.deleted_at !== null) return null;
    return clone(r);
  }

  async isActive(reference: string, accountId: string): Promise<boolean> {
    const r = this.byReference.get(reference);
    return r !== undefined && r.account_id === accountId && r.deleted_at === null;
  }

  async findActiveByServiceLabel(
    accountId: string,
    service: string,
    label: string,
  ): Promise<CredentialRecord | null> {
    const want = service.toLowerCase();
    const matches = [...this.byReference.values()].filter(
      (r) =>
        r.account_id === accountId &&
        r.deleted_at === null &&
        r.label === label &&
        typeof r.metadata.service === "string" &&
        (r.metadata.service as string).toLowerCase() === want,
    );
    matches.sort((a, b) => b.created_at.getTime() - a.created_at.getTime());
    return matches[0] === undefined ? null : clone(matches[0]);
  }

  async markRetrieved(reference: string, retrievedAt: Date): Promise<void> {
    const r = this.byReference.get(reference);
    if (r === undefined) return;
    r.retrieval_count += 1;
    r.last_retrieved_at = retrievedAt;
  }

  async softDelete(reference: string, deletedAt: Date): Promise<void> {
    const r = this.byReference.get(reference);
    if (r === undefined) return;
    r.deleted_at = deletedAt;
  }

  async replaceSecret(
    reference: string,
    payload: {
      ciphertext: Buffer;
      encrypted_dek: Buffer;
      account_kek_blob: Buffer;
      field_names: string[];
      rotatedAt: Date;
    },
  ): Promise<void> {
    const r = this.byReference.get(reference);
    if (r === undefined) throw new Error(`credential not found: ${reference}`);
    r.ciphertext = Buffer.from(payload.ciphertext);
    r.encrypted_dek = Buffer.from(payload.encrypted_dek);
    r.account_kek_blob = Buffer.from(payload.account_kek_blob);
    r.field_names = [...payload.field_names];
    r.rotated_at = payload.rotatedAt;
  }

  async replaceSecretIfUnchanged(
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
  ): Promise<"updated" | "conflict"> {
    const r = this.byReference.get(reference);
    if (
      r === undefined ||
      r.deleted_at !== null ||
      !r.ciphertext.equals(expected.ciphertext) ||
      (expected.metadata !== undefined &&
        JSON.stringify(r.metadata) !== JSON.stringify(expected.metadata))
    ) {
      return "conflict";
    }
    r.ciphertext = Buffer.from(payload.ciphertext);
    r.encrypted_dek = Buffer.from(payload.encrypted_dek);
    r.account_kek_blob = Buffer.from(payload.account_kek_blob);
    r.field_names = [...payload.field_names];
    r.rotated_at = payload.rotatedAt;
    if (payload.metadata !== undefined) {
      r.metadata = { ...payload.metadata };
    }
    return "updated";
  }

  async listByAccount(accountId: string): Promise<CredentialRecord[]> {
    return [...this.byReference.values()]
      .filter((r) => r.account_id === accountId && r.deleted_at === null)
      .sort((a, b) => b.created_at.getTime() - a.created_at.getTime())
      .map((r) => clone(r));
  }

  async listByAccountIncludingDeleted(accountId: string): Promise<CredentialRecord[]> {
    return [...this.byReference.values()]
      .filter((r) => r.account_id === accountId)
      .sort((a, b) => b.created_at.getTime() - a.created_at.getTime())
      .map((r) => clone(r));
  }

  async findByIdForAccount(id: string, accountId: string): Promise<CredentialRecord | null> {
    const r = [...this.byReference.values()].find(
      (c) => c.id === id && c.account_id === accountId && c.deleted_at === null,
    );
    return r === undefined ? null : clone(r);
  }

  async findByIdForAccountIncludingDeleted(
    id: string,
    accountId: string,
  ): Promise<CredentialRecord | null> {
    const r = [...this.byReference.values()].find((c) => c.id === id && c.account_id === accountId);
    return r === undefined ? null : clone(r);
  }

  async findByReferenceIncludingDeleted(reference: string): Promise<CredentialRecord | null> {
    const r = this.byReference.get(reference);
    return r === undefined ? null : clone(r);
  }

  async restore(reference: string): Promise<void> {
    const r = this.byReference.get(reference);
    if (r === undefined) return;
    if (hasSlotConflict(this.byReference.values(), { ...r, deleted_at: null })) {
      throw new CredentialSlotConflictError();
    }
    r.deleted_at = null;
  }

  async updateMetadata(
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
  ): Promise<"updated" | "changed" | "conflict"> {
    const r = this.byReference.get(reference);
    if (
      r === undefined ||
      r.deleted_at !== null ||
      r.label !== expected.label ||
      !sameArray(r.allowed_hosts, expected.allowed_hosts) ||
      JSON.stringify(r.metadata) !== JSON.stringify(expected.metadata)
    ) {
      return "changed";
    }
    const preservedDigest =
      typeof r.metadata[CAPTURE_CREATION_DIGEST_KEY] === "string"
        ? r.metadata[CAPTURE_CREATION_DIGEST_KEY]
        : undefined;
    const nextMetadata =
      input.metadata === undefined
        ? undefined
        : {
            ...input.metadata,
            ...(preservedDigest !== undefined
              ? { [CAPTURE_CREATION_DIGEST_KEY]: preservedDigest }
              : {}),
          };
    const replacement = {
      ...r,
      ...(input.label !== undefined ? { label: input.label } : {}),
      ...(nextMetadata !== undefined ? { metadata: nextMetadata } : {}),
    };
    if (hasSlotConflict(this.byReference.values(), replacement)) return "conflict";
    if (input.label !== undefined) r.label = input.label;
    if (input.allowed_hosts !== undefined) r.allowed_hosts = [...input.allowed_hosts];
    if (nextMetadata !== undefined) r.metadata = nextMetadata;
    return "updated";
  }

  async purgeAccount(accountId: string): Promise<number> {
    let removed = 0;
    for (const [ref, rec] of this.byReference) {
      if (rec.account_id === accountId) {
        this.byReference.delete(ref);
        removed += 1;
      }
    }
    return removed;
  }
}

function hasSlotConflict(records: Iterable<CredentialRecord>, target: CredentialRecord): boolean {
  if (target.deleted_at !== null || typeof target.metadata.service !== "string") return false;
  const service = target.metadata.service.toLowerCase();
  return [...records].some(
    (candidate) =>
      candidate.reference !== target.reference &&
      candidate.account_id === target.account_id &&
      candidate.deleted_at === null &&
      candidate.label === target.label &&
      typeof candidate.metadata.service === "string" &&
      candidate.metadata.service.toLowerCase() === service,
  );
}

export interface InMemoryAuditEvent extends VaultAuditEventInput {
  id: string;
  emitted_at: Date;
}

export class InMemoryVaultAuditStore implements VaultAuditStore {
  public readonly events: InMemoryAuditEvent[] = [];

  // Clock injectable so tests that drive the vault with a fixed now()
  // stamp audit events on the same timeline the rate-limit window reads.
  constructor(private readonly now: () => Date = () => new Date()) {}

  async record(event: VaultAuditEventInput): Promise<void> {
    const id = event.idempotency_key ?? ulid();
    if (this.events.some((entry) => entry.id === id)) return;
    this.events.push({
      id,
      emitted_at: this.now(),
      account_id: event.account_id,
      type: event.type,
      payload: clonePayload(attributedVaultAuditPayload(event.payload, event.type, id)),
    });
  }

  async amend(id: string, patch: Partial<VaultAuditPayload>): Promise<void> {
    const entry = this.events.find((e) => e.id === id);
    if (entry === undefined) return;
    entry.payload = clonePayload({ ...entry.payload, ...patch });
  }

  async countRecentRetrievals(accountId: string, since: Date): Promise<number> {
    return this.events.filter(
      (e) =>
        e.account_id === accountId &&
        e.type === "vault.credential_retrieved" &&
        e.emitted_at >= since,
    ).length;
  }

  async list(accountId: string, opts: VaultAuditListOptions = {}): Promise<VaultAuditRecord[]> {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), AUDIT_LIST_MAX);
    return this.events
      .filter(
        (e) =>
          e.account_id === accountId &&
          (opts.type === undefined || e.type === opts.type) &&
          (opts.reference === undefined || e.payload.reference === opts.reference) &&
          (opts.before === undefined || e.emitted_at < opts.before),
      )
      .sort((a, b) => b.emitted_at.getTime() - a.emitted_at.getTime())
      .slice(0, limit)
      .map((e) => ({
        id: e.id,
        account_id: e.account_id,
        type: e.type,
        payload: clonePayload(e.payload),
        emitted_at: e.emitted_at,
      }));
  }

  async exportAll(accountId: string): Promise<VaultAuditRecord[]> {
    return this.events
      .filter((e) => e.account_id === accountId)
      .sort((a, b) => b.emitted_at.getTime() - a.emitted_at.getTime())
      .map((e) => ({
        id: e.id,
        account_id: e.account_id,
        type: e.type,
        payload: clonePayload(e.payload),
        emitted_at: e.emitted_at,
      }));
  }

  async purgeAccount(accountId: string): Promise<number> {
    let removed = 0;
    for (let i = this.events.length - 1; i >= 0; i--) {
      if (this.events[i]!.account_id === accountId) {
        this.events.splice(i, 1);
        removed += 1;
      }
    }
    return removed;
  }
}

function clonePayload(p: VaultAuditPayload): VaultAuditPayload {
  return { ...p };
}

function sameArray(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function clone<T extends CredentialRecord>(r: T): T {
  return {
    ...r,
    field_names: [...r.field_names],
    allowed_hosts: [...r.allowed_hosts],
    ciphertext: Buffer.from(r.ciphertext),
    encrypted_dek: Buffer.from(r.encrypted_dek),
    account_kek_blob: Buffer.from(r.account_kek_blob),
    metadata: { ...r.metadata },
  };
}
