// Approval records for Vouchflow-gated server-derived TOTP release.
//
// Deliberately separate from CredentialMutationApproval and CredentialFetchApproval:
// a signed mutation, payment, or reveal mandate has nowhere to land here, and
// claiming this approval computes and releases ONLY one ephemeral TOTP code for
// the bound (account, credential, target_host) — never the underlying seed.

import { ulid } from "ulid";
import {
  InMemoryVaultAuditStore,
  type VaultAuditEventInput,
  type VaultAuditStore,
} from "@trusty-squire/vault";

export type TotpReleaseApprovalStatus =
  | "pending"
  | "approved"
  | "claiming"
  | "consumed"
  | "denied"
  | "failed";

export interface TotpReleaseApprovalInput {
  credentialReference: string;
  credentialService: string | null;
  credentialLabel: string;
  targetHost: string;
  nonce: string;
  agent: string;
  reason: string | null;
  intentHash: string;
  expiresAt: Date;
}

export interface TotpReleaseApprovalRecord extends TotpReleaseApprovalInput {
  id: string;
  accountId: string;
  status: TotpReleaseApprovalStatus;
  failureCode: string | null;
  mandateId: string | null;
  signingDeviceId: string | null;
  createdAt: Date;
  approvedAt: Date | null;
  deliveredAt: Date | null;
}

export type TotpReleaseApproveResult =
  | "approved"
  | "already_approved"
  | "expired"
  | "not_pending";

export type TotpReleaseDenyResult = "denied" | "already_denied" | "expired" | "not_pending";

export type TotpReleaseExpireResult = "expired" | "already_terminal";

export type TotpReleaseClaimResult =
  | { kind: "claimed"; record: TotpReleaseApprovalRecord }
  | { kind: "not_found" }
  | { kind: "not_approved"; record: TotpReleaseApprovalRecord }
  | { kind: "already_consumed"; record: TotpReleaseApprovalRecord }
  | { kind: "expired"; record: TotpReleaseApprovalRecord };

export interface TotpReleaseApprovalStore {
  create(accountId: string, input: TotpReleaseApprovalInput): Promise<string>;
  findReusablePending(
    accountId: string,
    intentHash: string,
    now: Date,
  ): Promise<TotpReleaseApprovalRecord | null>;
  restateReason(id: string, reason: string): Promise<TotpReleaseApprovalRecord | null>;
  getById(id: string): Promise<TotpReleaseApprovalRecord | null>;
  getByIdForAccount(id: string, accountId: string): Promise<TotpReleaseApprovalRecord | null>;
  approve(
    id: string,
    mandateId: string | null,
    signingDeviceId?: string | null,
  ): Promise<TotpReleaseApproveResult>;
  deny(id: string, now: Date): Promise<TotpReleaseDenyResult>;
  /** Atomically reserve approved → claiming, exactly once (does not set deliveredAt). */
  claim(id: string, accountId: string): Promise<TotpReleaseClaimResult>;
  /**
   * Atomically finalize claiming → consumed AND persist the successful release
   * audit event together. Returns true only when the live unexpired claiming row
   * updated and the audit event committed; if expiry or another transition
   * occurs before commit, neither the consumed transition nor the success audit
   * event is committed.
   */
  completeDelivery(
    id: string,
    auditEvent: VaultAuditEventInput,
    now?: Date,
  ): Promise<boolean>;
  /** Record a post-claim delivery failure so the approval never appears consumed. */
  markDeliveryFailed(id: string, failureCode: string): Promise<void>;
  expire(id: string, now: Date): Promise<TotpReleaseExpireResult>;
}

export class InMemoryTotpReleaseApprovalStore implements TotpReleaseApprovalStore {
  private readonly records = new Map<string, TotpReleaseApprovalRecord>();

  constructor(
    private readonly now: () => Date = () => new Date(),
    private readonly vaultAuditStore?: VaultAuditStore,
    private readonly inMemoryAuditStore?: InMemoryVaultAuditStore,
  ) {}

  async create(accountId: string, input: TotpReleaseApprovalInput): Promise<string> {
    const id = ulid();
    this.records.set(id, {
      id,
      accountId,
      ...cloneInput(input),
      status: "pending",
      failureCode: null,
      mandateId: null,
      signingDeviceId: null,
      createdAt: this.now(),
      approvedAt: null,
      deliveredAt: null,
    });
    return id;
  }

  async findReusablePending(
    accountId: string,
    intentHash: string,
    now: Date,
  ): Promise<TotpReleaseApprovalRecord | null> {
    const record = [...this.records.values()].find(
      (candidate) =>
        candidate.accountId === accountId &&
        candidate.intentHash === intentHash &&
        candidate.status === "pending" &&
        candidate.expiresAt > now,
    );
    return record === undefined ? null : cloneRecord(record);
  }

  async restateReason(id: string, reason: string): Promise<TotpReleaseApprovalRecord | null> {
    const record = this.records.get(id);
    if (record === undefined || record.status !== "pending") return null;
    record.reason = reason;
    return cloneRecord(record);
  }

  async getById(id: string): Promise<TotpReleaseApprovalRecord | null> {
    const record = this.records.get(id);
    return record === undefined ? null : cloneRecord(record);
  }

  async getByIdForAccount(
    id: string,
    accountId: string,
  ): Promise<TotpReleaseApprovalRecord | null> {
    const record = this.records.get(id);
    return record === undefined || record.accountId !== accountId ? null : cloneRecord(record);
  }

  async approve(
    id: string,
    mandateId: string | null,
    signingDeviceId: string | null = null,
  ): Promise<TotpReleaseApproveResult> {
    const record = this.records.get(id);
    if (record === undefined) return "not_pending";
    if (record.status === "approved") return "already_approved";
    if (record.status !== "pending") return "not_pending";
    const now = this.now();
    if (record.expiresAt <= now) return "expired";
    record.status = "approved";
    record.mandateId = mandateId;
    record.signingDeviceId = signingDeviceId;
    record.approvedAt = now;
    return "approved";
  }

  async deny(id: string, now: Date): Promise<TotpReleaseDenyResult> {
    const record = this.records.get(id);
    if (record === undefined) return "not_pending";
    if (record.status === "denied") return "already_denied";
    if (record.status !== "pending") return "not_pending";
    if (record.expiresAt <= now) return "expired";
    record.status = "denied";
    record.failureCode = "denied_by_user";
    return "denied";
  }

  async expire(id: string, now: Date): Promise<TotpReleaseExpireResult> {
    const record = this.records.get(id);
    if (record === undefined) return "already_terminal";
    if (
      record.status !== "pending" &&
      record.status !== "approved" &&
      record.status !== "claiming"
    ) {
      return "already_terminal";
    }
    if (record.expiresAt > now) return "already_terminal";
    record.status = "failed";
    record.failureCode = "expired";
    return "expired";
  }

  async claim(id: string, accountId: string): Promise<TotpReleaseClaimResult> {
    const record = this.records.get(id);
    if (record === undefined || record.accountId !== accountId) {
      return { kind: "not_found" };
    }
    if (record.status === "consumed") {
      return { kind: "already_consumed", record: cloneRecord(record) };
    }
    const now = this.now();
    if (record.status === "claiming") {
      if (record.expiresAt <= now) {
        return { kind: "expired", record: cloneRecord(record) };
      }
      return { kind: "already_consumed", record: cloneRecord(record) };
    }
    if (record.status !== "approved") {
      return { kind: "not_approved", record: cloneRecord(record) };
    }
    if (record.expiresAt <= now) {
      return { kind: "expired", record: cloneRecord(record) };
    }
    record.status = "claiming";
    return { kind: "claimed", record: cloneRecord(record) };
  }

  async completeDelivery(
    id: string,
    auditEvent: VaultAuditEventInput,
    now?: Date,
  ): Promise<boolean> {
    const record = this.records.get(id);
    const startNow = now ?? this.now();
    if (record === undefined || record.status !== "claiming" || record.expiresAt <= startNow) {
      return false;
    }
    const eventId = auditEvent.idempotency_key ?? ulid();
    if (this.vaultAuditStore !== undefined) {
      await this.vaultAuditStore.record({ ...auditEvent, idempotency_key: eventId });
    }
    // Re-check reservation status and live clock after the async audit write so
    // an expiry or concurrent transition rolls back the audit event just like
    // Prisma's transaction rollback.
    const commitNow = now ?? this.now();
    const current = this.records.get(id);
    if (current === undefined || current.status !== "claiming" || current.expiresAt <= commitNow) {
      if (this.inMemoryAuditStore !== undefined) {
        const idx = this.inMemoryAuditStore.events.findIndex((e) => e.id === eventId);
        if (idx !== -1) this.inMemoryAuditStore.events.splice(idx, 1);
      }
      return false;
    }
    current.status = "consumed";
    current.deliveredAt = commitNow;
    return true;
  }

  async markDeliveryFailed(id: string, failureCode: string): Promise<void> {
    const record = this.records.get(id);
    if (record === undefined) return;
    if (record.status !== "claiming" && record.status !== "approved") return;
    record.status = "failed";
    record.failureCode = failureCode;
  }
}

function cloneInput(input: TotpReleaseApprovalInput): TotpReleaseApprovalInput {
  return {
    ...input,
    expiresAt: new Date(input.expiresAt),
  };
}

function cloneRecord(record: TotpReleaseApprovalRecord): TotpReleaseApprovalRecord {
  return {
    ...record,
    createdAt: new Date(record.createdAt),
    expiresAt: new Date(record.expiresAt),
    approvedAt: record.approvedAt === null ? null : new Date(record.approvedAt),
    deliveredAt: record.deliveredAt === null ? null : new Date(record.deliveredAt),
  };
}
