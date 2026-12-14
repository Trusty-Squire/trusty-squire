import { describe, expect, it } from "vitest";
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

  it("completeDelivery confirms the claiming row is still live and unexpired before marking consumed", async () => {
    const row = makeRow({ status: "claiming" });
    let capturedWhere: Record<string, unknown> | undefined;
    const prisma = {
      totpReleaseApproval: {
        async updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }) {
          capturedWhere = args.where;
          const cutoff = (args.where.expires_at as { gt: Date }).gt;
          if (row.status === args.where.status && row.expires_at > cutoff) {
            row.status = String(args.data.status);
            row.delivered_at = args.data.delivered_at as Date;
            return { count: 1 };
          }
          return { count: 0 };
        },
      },
    } as unknown as ApiPrismaClient;

    const store = new PrismaTotpReleaseApprovalStore(prisma);
    // After expiry -> refuses to finalize
    const expiredOk = await store.completeDelivery(row.id, new Date("2026-12-14T10:06:00.000Z"));
    expect(expiredOk).toBe(false);
    expect(capturedWhere).toEqual({
      id: row.id,
      status: "claiming",
      expires_at: { gt: new Date("2026-12-14T10:06:00.000Z") },
    });
    expect(row.status).toBe("claiming");
    expect(row.delivered_at).toBeNull();

    // Before expiry -> finalizes once, second call returns false
    const liveTime = new Date("2026-12-14T10:04:00.000Z");
    expect(await store.completeDelivery(row.id, liveTime)).toBe(true);
    expect(row.status).toBe("consumed");
    expect(row.delivered_at).toEqual(liveTime);
    expect(await store.completeDelivery(row.id, liveTime)).toBe(false);
  });
});
