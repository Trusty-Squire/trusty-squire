import { describe, expect, it } from "vitest";
import { VAULT_AUDIT_TYPES, type VaultAuditEventInput } from "@trusty-squire/vault";
import type { ApiPrismaClient } from "../api-prisma-client.js";
import { PrismaTotpReleaseApprovalStore } from "../prisma-totp-release-approval-store.js";

interface MockTotpRow {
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

function makeRow(overrides: Partial<MockTotpRow> = {}): MockTotpRow {
  return {
    id: "totp_appr_1",
    account_id: "acct_1",
    credential_reference: "vault://acct_1/github/login",
    credential_service: "github.com",
    credential_label: "default",
    target_host: "github.com",
    nonce: "nonce_1",
    agent: "codex",
    reason: null,
    intent_hash: "intent_1",
    status: "claiming",
    failure_code: null,
    mandate_id: "jti_1",
    signing_device_id: "sdev_1",
    created_at: new Date("2026-12-14T10:00:00.000Z"),
    expires_at: new Date("2026-12-14T10:05:00.000Z"),
    approved_at: new Date("2026-12-14T10:01:00.000Z"),
    delivered_at: null,
    ...overrides,
  };
}

const SAMPLE_SUCCESS_AUDIT: VaultAuditEventInput = {
  account_id: "acct_1",
  type: VAULT_AUDIT_TYPES.totpReleased,
  payload: {
    reference: "vault://acct_1/github/login",
    requester: "agent",
    purpose: "agent:browser_otp_vouchflow",
    totp_mode: "vouchflow",
    target_host: "github.com",
    approval_id: "totp_appr_1",
    outcome: "success",
  },
};

describe("PrismaTotpReleaseApprovalStore", () => {
  it("expires stale claiming reservations past expires_at", async () => {
    const row = makeRow({ status: "claiming" });
    let capturedWhere: Record<string, unknown> | undefined;
    const prisma = {
      totpReleaseApproval: {
        async updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }) {
          capturedWhere = args.where;
          const statuses = (args.where.status as { in: string[] }).in;
          const cutoff = (args.where.expires_at as { lte: Date }).lte;
          if (statuses.includes(row.status) && row.expires_at <= cutoff) {
            row.status = String(args.data.status);
            row.failure_code = String(args.data.failure_code);
            return { count: 1 };
          }
          return { count: 0 };
        },
      },
    } as unknown as ApiPrismaClient;

    const store = new PrismaTotpReleaseApprovalStore(
      prisma,
      () => new Date("2026-12-14T10:06:00.000Z"),
    );
    const result = await store.expire(row.id, new Date("2026-12-14T10:06:00.000Z"));
    expect(result).toBe("expired");
    expect(capturedWhere).toEqual({
      id: row.id,
      status: { in: ["pending", "approved", "claiming"] },
      expires_at: { lte: new Date("2026-12-14T10:06:00.000Z") },
    });
    expect(row.status).toBe("failed");
    expect(row.failure_code).toBe("expired");
  });

  it("reports expired vs already_consumed on claim() for stale vs live claiming rows", async () => {
    let now = new Date("2026-12-14T10:03:00.000Z");
    const row = makeRow({ status: "claiming" });
    const prisma = {
      totpReleaseApproval: {
        async updateMany() {
          return { count: 0 };
        },
        async findFirst() {
          return { ...row };
        },
      },
    } as unknown as ApiPrismaClient;

    const store = new PrismaTotpReleaseApprovalStore(prisma, () => now);
    const live = await store.claim(row.id, row.account_id);
    expect(live.kind).toBe("already_consumed");

    now = new Date("2026-12-14T10:06:00.000Z");
    const stale = await store.claim(row.id, row.account_id);
    expect(stale.kind).toBe("expired");
  });

  it("commits the audit event and consumed transition atomically, rolling back on expiry or audit error", async () => {
    let row = makeRow({ status: "claiming" });
    let committedAudits: Array<Record<string, unknown>> = [];
    let now = new Date("2026-12-14T10:04:00.000Z");
    let onAuditCreate: (() => void) | null = null;

    const prisma = {
      async $transaction<T>(fn: (tx: ApiPrismaClient) => Promise<T>): Promise<T> {
        // Snapshot row + audits so any thrown error rolls back just like Postgres.
        const txRow: MockTotpRow = { ...row };
        const txAudits: Array<Record<string, unknown>> = [...committedAudits];
        const tx = {
          totpReleaseApproval: {
            async findFirst(args: { where: { id: string; status: string; expires_at: { gt: Date } } }) {
              if (
                txRow.id === args.where.id &&
                txRow.status === args.where.status &&
                txRow.expires_at > args.where.expires_at.gt
              ) {
                return { ...txRow };
              }
              return null;
            },
            async updateMany(args: {
              where: { id: string; status: string; expires_at: { gt: Date } };
              data: { status: string; delivered_at: Date };
            }) {
              if (
                txRow.id === args.where.id &&
                txRow.status === args.where.status &&
                txRow.expires_at > args.where.expires_at.gt
              ) {
                txRow.status = args.data.status;
                txRow.delivered_at = args.data.delivered_at;
                return { count: 1 };
              }
              return { count: 0 };
            },
          },
          vaultAuditEvent: {
            async create(args: { data: Record<string, unknown> }) {
              onAuditCreate?.();
              txAudits.push(args.data);
            },
          },
        } as unknown as ApiPrismaClient;
        const result = await fn(tx);
        row = txRow;
        committedAudits = txAudits;
        return result;
      },
    } as unknown as ApiPrismaClient;

    const store = new PrismaTotpReleaseApprovalStore(prisma, () => now);

    // 1. Already expired before start -> no audit committed, returns false
    now = new Date("2026-12-14T10:06:00.000Z");
    expect(await store.completeDelivery(row.id, SAMPLE_SUCCESS_AUDIT)).toBe(false);
    expect(row.status).toBe("claiming");
    expect(row.delivered_at).toBeNull();
    expect(committedAudits).toHaveLength(0);

    // 2. Clock crosses expiry DURING the audit insert -> transaction rolls back audit too
    now = new Date("2026-12-14T10:04:00.000Z");
    onAuditCreate = () => {
      now = new Date("2026-12-14T10:06:00.000Z");
    };
    expect(await store.completeDelivery(row.id, SAMPLE_SUCCESS_AUDIT)).toBe(false);
    expect(row.status).toBe("claiming");
    expect(row.delivered_at).toBeNull();
    expect(committedAudits).toHaveLength(0);

    // 3. Audit insert throws -> transaction rolls back and error propagates (fail-closed)
    now = new Date("2026-12-14T10:04:00.000Z");
    onAuditCreate = () => {
      throw new Error("db audit failure");
    };
    await expect(store.completeDelivery(row.id, SAMPLE_SUCCESS_AUDIT)).rejects.toThrow(
      "db audit failure",
    );
    expect(row.status).toBe("claiming");
    expect(row.delivered_at).toBeNull();
    expect(committedAudits).toHaveLength(0);

    // 4. Live unexpired commit -> consumes row and commits exactly one audit event;
    // second call returns false with no duplicate audit event.
    onAuditCreate = null;
    expect(await store.completeDelivery(row.id, SAMPLE_SUCCESS_AUDIT)).toBe(true);
    expect(row.status).toBe("consumed");
    expect(row.delivered_at).toEqual(now);
    expect(committedAudits).toHaveLength(1);
    expect(await store.completeDelivery(row.id, SAMPLE_SUCCESS_AUDIT)).toBe(false);
    expect(committedAudits).toHaveLength(1);
  });
});
