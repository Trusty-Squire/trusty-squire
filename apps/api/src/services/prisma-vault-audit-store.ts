// Postgres-backed VaultAuditStore for @trusty-squire/vault.
//
// Same wiring pattern as PrismaCredentialStore — the vault package
// owns the contract, this module owns persistence. Proxy calls increment a
// daily counter and each failure kind keeps one sample per grant, host and day.

import { createHash } from "node:crypto";
import { ulid } from "ulid";
import type {
  VaultAuditEventInput,
  VaultAuditListOptions,
  VaultAuditPayload,
  VaultAuditRecord,
  VaultAuditStore,
  VaultAuditType,
  VaultProxyDailyTotal,
} from "@trusty-squire/vault";
import { VAULT_AUDIT_TYPES, attributedVaultAuditPayload } from "@trusty-squire/vault";
import type { ApiPrismaClient } from "./api-prisma-client.js";
import { incrementProxyDailyTotal, proxyDailyCall } from "./proxy-daily-totals.js";

const AUDIT_LIST_MAX = 200;

interface ProxyDailyRow {
  day: Date;
  reference: string;
  target_host: string;
  requester: string;
  grant_id: string;
  calls: number;
  status_breakdown: Record<string, number>;
  total_bytes: bigint;
  first_at: Date;
  last_at: Date;
}

function asProxyDailyTotal(row: ProxyDailyRow): VaultProxyDailyTotal {
  const statusBreakdown: Record<string, number> = {};
  const rejectedCount = row.status_breakdown.rejected ?? 0;
  let errorCount = 0;
  let anomalyCount = 0;
  for (const [bucket, count] of Object.entries(row.status_breakdown)) {
    if (bucket === "rejected") continue;
    const [kind, status] = bucket.split(":");
    if (kind === "error") errorCount += count;
    if (status !== undefined) anomalyCount += count;
    const key = status ?? bucket;
    statusBreakdown[key] = (statusBreakdown[key] ?? 0) + count;
  }
  return {
    day: row.day.toISOString().slice(0, 10),
    reference: row.reference,
    target_host: row.target_host,
    requester: row.requester,
    grant_id: row.grant_id,
    calls: row.calls - rejectedCount,
    status_breakdown: statusBreakdown,
    ...(errorCount > 0 ? { error_count: errorCount } : {}),
    ...(anomalyCount > 0 ? { anomaly_count: anomalyCount } : {}),
    ...(rejectedCount > 0 ? { rejected_count: rejectedCount } : {}),
    total_bytes: Number(row.total_bytes),
    first_at: row.first_at.toISOString(),
    last_at: row.last_at.toISOString(),
  };
}

export class PrismaVaultAuditStore implements VaultAuditStore {
  constructor(private readonly prisma: ApiPrismaClient) {}

  async record(event: VaultAuditEventInput): Promise<void> {
    if (
      event.type === VAULT_AUDIT_TYPES.proxyExecuted ||
      event.type === VAULT_AUDIT_TYPES.proxyRejected
    ) {
      await this.recordProxy(event);
      return;
    }
    const id = event.idempotency_key ?? ulid();
    const data = {
      id,
      account_id: event.account_id,
      type: event.type,
      // Cast through Record<string, unknown> so Prisma's Json column
      // accepts the structural payload without complaining about
      // the optional-field surface area.
      payload: attributedVaultAuditPayload(event.payload, event.type, id) as unknown as Record<
        string,
        unknown
      >,
    };
    if (event.idempotency_key)
      await this.prisma.vaultAuditEvent.upsert({ where: { id }, create: data, update: {} });
    else await this.prisma.vaultAuditEvent.create({ data });
  }

  private async recordProxy(event: VaultAuditEventInput): Promise<void> {
    const at = event.emitted_at ?? new Date();
    const call = proxyDailyCall(event, at);
    if (call.failureKind === null) {
      await incrementProxyDailyTotal(this.prisma, call);
      return;
    }
    const id = createHash("sha256")
      .update(
        JSON.stringify([
          event.account_id,
          call.grant_id,
          call.grant_id === "" ? call.reference : null,
          call.target_host,
          call.failureKind,
          at.toISOString().slice(0, 10),
        ]),
      )
      .digest("base64url")
      .slice(0, 26);
    const payload = attributedVaultAuditPayload(
      { ...event.payload, proxy_counted_in_daily: true },
      event.type,
      id,
    );
    await this.prisma.$transaction(async (tx) => {
      await incrementProxyDailyTotal(tx, call);
      // The primary key arbitrates concurrent writers without scanning the audit table.
      await tx.$executeRawUnsafe(
        `INSERT INTO "VaultAuditEvent" (id, account_id, type, payload, emitted_at)
         VALUES ($1, $2, $3, $4::jsonb, $5) ON CONFLICT (id) DO NOTHING`,
        id,
        event.account_id,
        event.type,
        JSON.stringify(payload),
        at,
      );
    });
  }

  async listProxyDailyTotals(
    accountId: string,
    opts: { before?: Date; reference?: string; limit?: number } = {},
  ): Promise<VaultProxyDailyTotal[]> {
    const rows = await this.prisma.$queryRawUnsafe<ProxyDailyRow[]>(
      `SELECT day, reference, target_host, requester, grant_id, calls, status_breakdown,
                  total_bytes, first_at, last_at FROM "VaultProxyDailyTotal"
             WHERE account_id = $1 AND ($2::timestamp IS NULL OR last_at < $2::timestamp)
               AND ($3::text IS NULL OR reference = $3)
             ORDER BY last_at DESC LIMIT $4`,
      accountId,
      opts.before ?? null,
      opts.reference ?? null,
      Math.min(Math.max(opts.limit ?? 200, 1), 2000),
    );
    return rows.map(asProxyDailyTotal);
  }

  async exportProxyDailyTotals(accountId: string): Promise<VaultProxyDailyTotal[]> {
    const rows = await this.prisma.$queryRawUnsafe<ProxyDailyRow[]>(
      `SELECT day, reference, target_host, requester, grant_id, calls,
              status_breakdown, total_bytes, first_at, last_at
         FROM "VaultProxyDailyTotal" WHERE account_id = $1 ORDER BY last_at DESC`,
      accountId,
    );
    return rows.map(asProxyDailyTotal);
  }

  async countRecentRetrievals(accountId: string, since: Date): Promise<number> {
    return this.prisma.vaultAuditEvent.count({
      where: {
        account_id: accountId,
        type: VAULT_AUDIT_TYPES.retrieved,
        emitted_at: { gte: since },
      },
    });
  }

  async list(accountId: string, opts: VaultAuditListOptions = {}): Promise<VaultAuditRecord[]> {
    const take = Math.min(Math.max(opts.limit ?? 50, 1), AUDIT_LIST_MAX);
    const rows = await this.prisma.vaultAuditEvent.findMany({
      where: {
        account_id: accountId,
        ...(opts.type !== undefined ? { type: opts.type } : {}),
        ...(opts.before !== undefined ? { emitted_at: { lt: opts.before } } : {}),
        // `reference` lives in the JSON payload; Postgres JSON path filter
        // keeps the single-credential history query in the DB.
        ...(opts.reference !== undefined
          ? { payload: { path: ["reference"], equals: opts.reference } }
          : {}),
      },
      orderBy: { emitted_at: "desc" },
      take,
    });
    return rows.map((row) => ({
      id: row.id,
      account_id: row.account_id,
      type: row.type as VaultAuditType,
      payload: attributedVaultAuditPayload(
        (row.payload ?? {}) as unknown as VaultAuditPayload,
        row.type as VaultAuditType,
        row.id,
      ),
      emitted_at: row.emitted_at,
    }));
  }

  async exportAll(accountId: string): Promise<VaultAuditRecord[]> {
    const rows = await this.prisma.vaultAuditEvent.findMany({
      where: { account_id: accountId },
      orderBy: { emitted_at: "desc" },
    });
    return rows.map((row) => ({
      id: row.id,
      account_id: row.account_id,
      type: row.type as VaultAuditType,
      payload: attributedVaultAuditPayload(
        (row.payload ?? {}) as unknown as VaultAuditPayload,
        row.type as VaultAuditType,
        row.id,
      ),
      emitted_at: row.emitted_at,
    }));
  }

  async purgeAccount(accountId: string): Promise<number> {
    await this.prisma.$executeRawUnsafe(
      'DELETE FROM "VaultProxyDailyTotal" WHERE account_id = $1',
      accountId,
    );
    const r = await this.prisma.vaultAuditEvent.deleteMany({ where: { account_id: accountId } });
    return r.count;
  }
}
