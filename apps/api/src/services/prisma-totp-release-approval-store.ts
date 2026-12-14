import { ulid } from "ulid";
import { attributedVaultAuditPayload, type VaultAuditEventInput } from "@trusty-squire/vault";
import type { ApiPrismaClient } from "./api-prisma-client.js";
import type {
  TotpReleaseApprovalInput,
  TotpReleaseApprovalRecord,
  TotpReleaseApprovalStatus,
  TotpReleaseApprovalStore,
  TotpReleaseApproveResult,
  TotpReleaseClaimResult,
  TotpReleaseDenyResult,
  TotpReleaseExpireResult,
} from "./totp-release-approval-store.js";

export class PrismaTotpReleaseApprovalStore implements TotpReleaseApprovalStore {
  constructor(
    private readonly prisma: ApiPrismaClient,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async create(accountId: string, input: TotpReleaseApprovalInput): Promise<string> {
    const row = await this.prisma.totpReleaseApproval.create({
      data: {
        id: ulid(),
        account_id: accountId,
        credential_reference: input.credentialReference,
        credential_service: input.credentialService,
        credential_label: input.credentialLabel,
        target_host: input.targetHost,
        nonce: input.nonce,
        agent: input.agent,
        reason: input.reason,
        intent_hash: input.intentHash,
        status: "pending",
        expires_at: input.expiresAt,
      },
      select: { id: true },
    });
    return row.id;
  }

  async findReusablePending(
    accountId: string,
    intentHash: string,
    now: Date,
  ): Promise<TotpReleaseApprovalRecord | null> {
    const row = await this.prisma.totpReleaseApproval.findFirst({
      where: {
        account_id: accountId,
        intent_hash: intentHash,
        status: "pending",
        expires_at: { gt: now },
      },
      orderBy: { created_at: "desc" },
    });
    return row === null ? null : toRecord(row);
  }

  async restateReason(id: string, reason: string): Promise<TotpReleaseApprovalRecord | null> {
    const updated = await this.prisma.totpReleaseApproval.updateMany({
      where: { id, status: "pending" },
      data: { reason },
    });
    return updated.count === 1 ? await this.getById(id) : null;
  }

  async getById(id: string): Promise<TotpReleaseApprovalRecord | null> {
    const row = await this.prisma.totpReleaseApproval.findFirst({ where: { id } });
    return row === null ? null : toRecord(row);
  }

  async getByIdForAccount(
    id: string,
    accountId: string,
  ): Promise<TotpReleaseApprovalRecord | null> {
    const row = await this.prisma.totpReleaseApproval.findFirst({
      where: { id, account_id: accountId },
    });
    return row === null ? null : toRecord(row);
  }

  async approve(
    id: string,
    mandateId: string | null,
    signingDeviceId: string | null = null,
  ): Promise<TotpReleaseApproveResult> {
    const now = this.now();
    const claimed = await this.prisma.totpReleaseApproval.updateMany({
      where: { id, status: "pending", expires_at: { gt: now } },
      data: {
        status: "approved",
        mandate_id: mandateId,
        signing_device_id: signingDeviceId,
        approved_at: now,
      },
    });
    if (claimed.count === 1) return "approved";
    const current = await this.getById(id);
    if (current === null) return "not_pending";
    if (current.status === "approved") return "already_approved";
    if (current.status === "pending") return "expired";
    return "not_pending";
  }

  async deny(id: string, now: Date): Promise<TotpReleaseDenyResult> {
    const denied = await this.prisma.totpReleaseApproval.updateMany({
      where: { id, status: "pending", expires_at: { gt: now } },
      data: { status: "denied", failure_code: "denied_by_user" },
    });
    if (denied.count === 1) return "denied";
    const current = await this.getById(id);
    if (current === null) return "not_pending";
    if (current.status === "denied") return "already_denied";
    return current.status === "pending" ? "expired" : "not_pending";
  }

  async expire(id: string, now: Date): Promise<TotpReleaseExpireResult> {
    const settled = await this.prisma.totpReleaseApproval.updateMany({
      where: {
        id,
        status: { in: ["pending", "approved", "claiming"] },
        expires_at: { lte: now },
      },
      data: { status: "failed", failure_code: "expired" },
    });
    return settled.count === 1 ? "expired" : "already_terminal";
  }

  async claim(id: string, accountId: string): Promise<TotpReleaseClaimResult> {
    const now = this.now();
    // Atomically reserve approved → claiming without setting delivered_at;
    // delivered_at and status="consumed" are written only in completeDelivery()
    // once the sealed code is ready and the success audit has succeeded.
    const claimed = await this.prisma.totpReleaseApproval.updateMany({
      where: { id, account_id: accountId, status: "approved", expires_at: { gt: now } },
      data: { status: "claiming" },
    });
    const current = await this.getByIdForAccount(id, accountId);
    if (current === null) return { kind: "not_found" };
    if (claimed.count === 1) return { kind: "claimed", record: current };
    if (current.status === "consumed") {
      return { kind: "already_consumed", record: current };
    }
    if (current.status === "claiming") {
      if (current.expiresAt <= now) {
        return { kind: "expired", record: current };
      }
      return { kind: "already_consumed", record: current };
    }
    if (current.status === "approved") return { kind: "expired", record: current };
    return { kind: "not_approved", record: current };
  }

  async completeDelivery(
    id: string,
    auditEvent: VaultAuditEventInput,
    now?: Date,
  ): Promise<boolean> {
    class DeliveryNotFinalizedError extends Error {}
    try {
      await this.prisma.$transaction(async (tx) => {
        const startNow = now ?? this.now();
        const existing = await tx.totpReleaseApproval.findFirst({
          where: { id, status: "claiming", expires_at: { gt: startNow } },
        });
        if (existing === null) {
          throw new DeliveryNotFinalizedError();
        }
        const eventId = auditEvent.idempotency_key ?? ulid();
        const attributed = attributedVaultAuditPayload(
          auditEvent.payload,
          auditEvent.type,
          eventId,
        );
        await tx.vaultAuditEvent.create({
          data: {
            id: eventId,
            account_id: auditEvent.account_id,
            type: auditEvent.type,
            payload: attributed as unknown as Record<string, unknown>,
          },
        });
        const commitNow = now ?? this.now();
        const updated = await tx.totpReleaseApproval.updateMany({
          where: { id, status: "claiming", expires_at: { gt: commitNow } },
          data: { status: "consumed", delivered_at: commitNow },
        });
        if (updated.count !== 1) {
          // Throw inside $transaction so the vaultAuditEvent insert rolls back too.
          throw new DeliveryNotFinalizedError();
        }
      });
      return true;
    } catch (err) {
      if (err instanceof DeliveryNotFinalizedError) return false;
      throw err;
    }
  }

  async markDeliveryFailed(id: string, failureCode: string): Promise<void> {
    await this.prisma.totpReleaseApproval.updateMany({
      where: { id, status: { in: ["claiming", "approved"] } },
      data: { status: "failed", failure_code: failureCode },
    });
  }
}

interface TotpReleaseApprovalRow {
  id: string;
  account_id: string;
  credential_reference: string;
  credential_service: string | null;
  credential_label: string;
  target_host: string;
  nonce: string;
  agent: string;
  reason: string | null;
  intent_hash: string;
  status: string;
  failure_code: string | null;
  mandate_id: string | null;
  signing_device_id: string | null;
  created_at: Date;
  expires_at: Date;
  approved_at: Date | null;
  delivered_at: Date | null;
}

function toRecord(row: TotpReleaseApprovalRow): TotpReleaseApprovalRecord {
  return {
    id: row.id,
    accountId: row.account_id,
    credentialReference: row.credential_reference,
    credentialService: row.credential_service,
    credentialLabel: row.credential_label,
    targetHost: row.target_host,
    nonce: row.nonce,
    agent: row.agent,
    reason: row.reason ?? null,
    intentHash: row.intent_hash,
    status: row.status as TotpReleaseApprovalStatus,
    failureCode: row.failure_code,
    mandateId: row.mandate_id,
    signingDeviceId: row.signing_device_id,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    approvedAt: row.approved_at,
    deliveredAt: row.delivered_at,
  };
}
