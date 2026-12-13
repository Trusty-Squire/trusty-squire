// Postgres-backed EgressGrantStore.
//
// Same wiring pattern as PrismaVaultAuditStore — the egress-grant module owns
// the contract + pure logic, this module owns persistence. One row per minted
// grant in the EgressGrant table on the API auth DB. Only the token HASH is
// stored; the token itself is shown to the caller exactly once at mint.
//
// The pure EgressGrant model uses ISO-string timestamps (so mint/verify stay
// deterministic in tests); Prisma stores DateTime. This store is the single
// conversion boundary between the two.

import { randomUUID as cryptoRandomUUID } from "node:crypto";
import type { VaultAuditEventInput } from "@trusty-squire/vault";
import type { ApiPrismaClient } from "./api-prisma-client.js";
import {
  EgressGrantStoreUnavailableError,
  grantIsLive,
  type EgressGrant,
  type EgressGrantChanges,
  type EgressGrantStore,
  type EgressGrantUpdate,
} from "./egress-grant.js";
import { PrismaVaultAuditStore } from "./prisma-vault-audit-store.js";

interface EgressGrantRow {
  id: string;
  account_id: string;
  credential_ref: string;
  token_hash: string;
  label: string | null;
  rate_limit_per_hour: number;
  spend_cap_usd: number | null;
  created_at: Date;
  revoked_at: Date | null;
  expires_at: Date | null;
}

function toGrant(row: EgressGrantRow): EgressGrant {
  return {
    id: row.id,
    account_id: row.account_id,
    credential_ref: row.credential_ref,
    token_hash: row.token_hash,
    label: row.label,
    rate_limit_per_hour: row.rate_limit_per_hour,
    spend_cap_usd: row.spend_cap_usd,
    created_at: row.created_at.toISOString(),
    revoked_at: row.revoked_at === null ? null : row.revoked_at.toISOString(),
    expires_at: row.expires_at?.toISOString() ?? null,
  };
}

function toGrantRow(grant: EgressGrant) {
  return {
    ...grant,
    created_at: new Date(grant.created_at),
    revoked_at: grant.revoked_at === null ? null : new Date(grant.revoked_at),
    expires_at: grant.expires_at === null ? null : new Date(grant.expires_at),
  };
}

export class PrismaEgressGrantStore implements EgressGrantStore {
  private readonly cache = new Map<string, { grant: EgressGrant | null; expiresAt: number }>();
  private readonly pendingReads = new Map<string, Promise<EgressGrant | null>>();
  private readonly liveTtlMs: number;
  private readonly revokedTtlMs: number;

  constructor(
    private readonly prisma: ApiPrismaClient,
    opts: {
      liveTtlMs?: number;
      revokedTtlMs?: number;
      now?: () => number;
      randomUUID?: () => string;
    } = {},
  ) {
    this.liveTtlMs = opts.liveTtlMs ?? 30_000;
    this.revokedTtlMs = opts.revokedTtlMs ?? 1_000;
    this.now = opts.now ?? (() => Date.now());
    this.randomUUID = opts.randomUUID ?? cryptoRandomUUID;
  }

  private readonly now: () => number;
  private readonly randomUUID: () => string;

  async create(grant: EgressGrant): Promise<void> {
    await this.prisma.egressGrant.create({ data: toGrantRow(grant) });
    this.cacheGrant(grant.id, grant);
  }

  async createWithAudit(grant: EgressGrant, event: VaultAuditEventInput): Promise<void> {
    const transaction = () =>
      this.prisma.$transaction(async (tx) => {
        await tx.egressGrant.create({ data: toGrantRow(grant) });
        await new PrismaVaultAuditStore(tx).record(event);
      });

    try {
      await transaction();
    } catch (err) {
      if (!isRetryablePrismaConnectionError(err) && !isPrismaUniqueConstraintError(err)) {
        throw err;
      }
      if (isRetryablePrismaConnectionError(err)) {
        await disconnectPrisma(this.prisma);
      }
      if (await this.createWasCommitted(grant)) {
        this.cacheGrant(grant.id, grant);
        return;
      }
      if (isPrismaUniqueConstraintError(err)) throw err;

      try {
        await transaction();
      } catch (retryErr) {
        if (
          !isRetryablePrismaConnectionError(retryErr) &&
          !isPrismaUniqueConstraintError(retryErr)
        ) {
          throw retryErr;
        }
        if (isRetryablePrismaConnectionError(retryErr)) {
          await disconnectPrisma(this.prisma);
        }
        if (await this.createWasCommitted(grant)) {
          this.cacheGrant(grant.id, grant);
          return;
        }
        if (isRetryablePrismaConnectionError(retryErr)) {
          throw new EgressGrantStoreUnavailableError(
            `create egress grant ${grant.id} with audit: ${prismaErrorMessage(retryErr)}`,
          );
        }
        throw retryErr;
      }
    }
    this.cacheGrant(grant.id, grant);
  }

  private cacheGrant(id: string, grant: EgressGrant | null): void {
    const now = this.now();
    const live = grant !== null && grantIsLive(grant, now);
    const ttlDeadline = now + (live ? this.liveTtlMs : this.revokedTtlMs);
    const expiresAt =
      live && grant.expires_at !== null
        ? Math.min(ttlDeadline, Date.parse(grant.expires_at))
        : ttlDeadline;
    this.cache.set(id, { grant, expiresAt });
  }

  private invalidate(id: string): void {
    this.cache.delete(id);
    this.pendingReads.delete(id);
  }

  async getById(id: string, options?: { fresh: true }): Promise<EgressGrant | null> {
    // A cached row or an in-flight lookup could predate a PATCH on another instance.
    if (options?.fresh) return this.readById(id);

    const cached = this.cache.get(id);
    if (cached !== undefined && cached.expiresAt > this.now()) return cached.grant;

    const pending = this.pendingReads.get(id);
    if (pending !== undefined) return pending;

    const read: Promise<EgressGrant | null> = this.readById(id).then((grant) => {
      // A mutation invalidated this read while it was in flight.
      if (this.pendingReads.get(id) !== read) return this.getById(id);
      this.cacheGrant(id, grant);
      return grant;
    });
    this.pendingReads.set(id, read);
    try {
      return await read;
    } finally {
      if (this.pendingReads.get(id) === read) this.pendingReads.delete(id);
    }
  }

  private async readById(id: string): Promise<EgressGrant | null> {
    const row = await this.withConnectionRetry(
      () => this.prisma.egressGrant.findUnique({ where: { id } }),
      `get egress grant ${id}`,
    );
    return row === null ? null : toGrant(row);
  }

  async listByAccount(accountId: string): Promise<EgressGrant[]> {
    const rows = await this.prisma.egressGrant.findMany({
      where: { account_id: accountId },
      orderBy: { created_at: "desc" },
    });
    return rows.map(toGrant);
  }

  async update(
    id: string,
    accountId: string,
    changes: EgressGrantChanges,
    now: number,
  ): Promise<EgressGrantUpdate> {
    const { expires_at, ...fields } = changes;
    try {
      const row = await this.prisma.egressGrant.update({
        where: {
          id,
          account_id: accountId,
          revoked_at: null,
          OR: [{ expires_at: null }, { expires_at: { gt: new Date(now) } }],
        },
        data: {
          ...fields,
          ...(expires_at !== undefined
            ? { expires_at: expires_at === null ? null : new Date(expires_at) }
            : {}),
        },
      });
      return { status: "active", grant: toGrant(row) };
    } catch (err) {
      if (!hasPrismaErrorCode(err, "P2025")) throw err;
      const row = await this.findForReconciliation(id, `get egress grant ${id} after update miss`);
      if (row === null || row.account_id !== accountId) return { status: "not_found" };
      return { status: row.revoked_at === null ? "expired" : "revoked" };
    } finally {
      this.invalidate(id);
    }
  }

  async revoke(id: string, accountId: string, at: string): Promise<boolean> {
    const result = await this.withConnectionRetry(
      () =>
        this.prisma.egressGrant.updateMany({
          where: { id, account_id: accountId, revoked_at: null },
          data: { revoked_at: new Date(at) },
        }),
      `revoke egress grant ${id}`,
    );
    this.invalidate(id);
    return result.count > 0;
  }

  async revokeWithAudit(
    id: string,
    accountId: string,
    at: string,
    event: VaultAuditEventInput,
  ): Promise<boolean> {
    const attemptNonce = this.randomUUID();
    const attributedEvent: VaultAuditEventInput = {
      ...event,
      payload: {
        ...event.payload,
        revoke_attempt_nonce: attemptNonce,
      },
    };
    this.invalidate(id);
    const before = await this.findForReconciliation(
      id,
      `reconcile egress grant ${id} before revoke`,
    );
    if (before === null || before.account_id !== accountId || before.revoked_at !== null) {
      return false;
    }

    const transaction = () =>
      this.prisma.$transaction(async (tx) => {
        const result = await tx.egressGrant.updateMany({
          where: { id, account_id: accountId, revoked_at: null },
          data: { revoked_at: new Date(at) },
        });
        if (result.count === 0) return false;
        await new PrismaVaultAuditStore(tx).record(attributedEvent);
        return true;
      });

    try {
      return await transaction();
    } catch (err) {
      if (!isRetryablePrismaConnectionError(err)) throw err;
      await disconnectPrisma(this.prisma);
      const reconciled = await this.findForReconciliation(
        id,
        `reconcile egress grant ${id} after revoke`,
      );
      if (
        await this.revokeWasCommitted(
          reconciled,
          id,
          accountId,
          attemptNonce,
          `reconcile egress grant ${id} audit after revoke`,
        )
      ) {
        return true;
      }
      if (reconciled?.revoked_at !== null && reconciled?.revoked_at !== undefined) return false;

      try {
        return await transaction();
      } catch (retryErr) {
        if (!isRetryablePrismaConnectionError(retryErr)) throw retryErr;
        await disconnectPrisma(this.prisma);
        const retried = await this.findForReconciliation(
          id,
          `reconcile egress grant ${id} after revoke retry`,
        );
        if (
          await this.revokeWasCommitted(
            retried,
            id,
            accountId,
            attemptNonce,
            `reconcile egress grant ${id} audit after revoke retry`,
          )
        ) {
          return true;
        }
        if (retried?.revoked_at !== null && retried?.revoked_at !== undefined) return false;
        throw new EgressGrantStoreUnavailableError(
          `revoke egress grant ${id} with audit: ${prismaErrorMessage(retryErr)}`,
        );
      }
    } finally {
      this.invalidate(id);
    }
  }

  private async revokeWasCommitted(
    grant: EgressGrantRow | null,
    grantId: string,
    accountId: string,
    attemptNonce: string,
    label: string,
  ): Promise<boolean> {
    if (grant === null || grant.account_id !== accountId || grant.revoked_at === null) return false;
    const rows = await this.withConnectionRetry(
      () =>
        this.prisma.vaultAuditEvent.findMany({
          where: {
            account_id: accountId,
            type: "vault.grant_revoked",
            payload: { path: ["revoke_attempt_nonce"], equals: attemptNonce },
          },
          take: 1,
        }),
      label,
    );
    return rows.some((row) => {
      if (row.payload === null || typeof row.payload !== "object") return false;
      return (row.payload as Record<string, unknown>).grant_id === grantId;
    });
  }

  private async createWasCommitted(grant: EgressGrant): Promise<boolean> {
    const row = await this.findForReconciliation(
      grant.id,
      `reconcile egress grant ${grant.id} after create`,
    );
    return row !== null && rowsDescribeSameGrant(row, grant);
  }

  private async findForReconciliation(id: string, label: string): Promise<EgressGrantRow | null> {
    try {
      return await this.prisma.egressGrant.findUnique({ where: { id } });
    } catch (err) {
      if (!isRetryablePrismaConnectionError(err)) throw err;
      await disconnectPrisma(this.prisma);
      try {
        return await this.prisma.egressGrant.findUnique({ where: { id } });
      } catch (retryErr) {
        if (isRetryablePrismaConnectionError(retryErr)) {
          throw new EgressGrantStoreUnavailableError(`${label}: ${prismaErrorMessage(retryErr)}`);
        }
        throw retryErr;
      }
    }
  }

  private async withConnectionRetry<T>(op: () => Promise<T>, label: string): Promise<T> {
    try {
      return await op();
    } catch (err) {
      if (!isRetryablePrismaConnectionError(err)) throw err;
      await disconnectPrisma(this.prisma);
      try {
        return await op();
      } catch (retryErr) {
        if (isRetryablePrismaConnectionError(retryErr)) {
          throw new EgressGrantStoreUnavailableError(`${label}: ${prismaErrorMessage(retryErr)}`);
        }
        throw retryErr;
      }
    }
  }
}

export function isRetryablePrismaConnectionError(err: unknown): boolean {
  if (err === null || typeof err !== "object") return false;
  const code = "code" in err ? String((err as { code?: unknown }).code ?? "") : "";
  if (code === "P1017" || code === "P1001" || code === "P1002") return true;
  const message = prismaErrorMessage(err).toLowerCase();
  return (
    message.includes("server has closed the connection") ||
    message.includes("connection terminated") ||
    message.includes("connection pool") ||
    message.includes("can't reach database server")
  );
}

function isPrismaUniqueConstraintError(err: unknown): boolean {
  return hasPrismaErrorCode(err, "P2002");
}

function hasPrismaErrorCode(err: unknown, code: string): boolean {
  return (
    err !== null &&
    typeof err === "object" &&
    "code" in err &&
    (err as { code?: unknown }).code === code
  );
}

function rowsDescribeSameGrant(row: EgressGrantRow, grant: EgressGrant): boolean {
  return (
    row.id === grant.id &&
    row.account_id === grant.account_id &&
    row.credential_ref === grant.credential_ref &&
    row.token_hash === grant.token_hash &&
    row.label === grant.label &&
    row.rate_limit_per_hour === grant.rate_limit_per_hour &&
    row.spend_cap_usd === grant.spend_cap_usd &&
    row.created_at.toISOString() === grant.created_at &&
    (row.revoked_at === null ? null : row.revoked_at.toISOString()) === grant.revoked_at &&
    (row.expires_at?.toISOString() ?? null) === grant.expires_at
  );
}

function prismaErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function disconnectPrisma(prisma: ApiPrismaClient): Promise<void> {
  const maybeDisconnect = (prisma as { $disconnect?: () => Promise<void> }).$disconnect;
  if (maybeDisconnect === undefined) return;
  try {
    await maybeDisconnect.call(prisma);
  } catch {
    // A failed disconnect should not prevent the retry; Prisma reconnects lazily
    // on the next query when possible.
  }
}
