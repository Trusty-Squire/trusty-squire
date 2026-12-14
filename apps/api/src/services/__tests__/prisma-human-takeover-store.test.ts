import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getApiPrismaClient, type ApiPrismaClient } from "../api-prisma-client.js";
import { PrismaHumanTakeoverStore } from "../human-takeover-store.js";

describe("PrismaHumanTakeoverStore — advisory lock query & Postgres concurrency", () => {
  it("selects a Prisma-supported int4 column when acquiring pg_advisory_xact_lock", async () => {
    const queries: Array<{ sql: string; values: unknown[] }> = [];
    const fakeTx = {
      $queryRawUnsafe: vi.fn(async (sql: string, ...values: unknown[]) => {
        queries.push({ sql, values });
        return [{ locked: 1 }];
      }),
      humanTakeoverAttempt: {
        findMany: vi.fn(async () => []),
        findUnique: vi.fn(async () => null),
        count: vi.fn(async () => 0),
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
          ...data,
          redeemed_at: null,
          revoked_at: null,
        })),
      },
    };
    const fakePrisma = {
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(fakeTx)),
    } as unknown as ApiPrismaClient;

    const store = new PrismaHumanTakeoverStore(fakePrisma);
    const now = new Date("2026-12-12T12:00:00.000Z");
    const res = await store.reserveOrCoalesce({
      id: "att_unit_12345678",
      accountId: "acct_1",
      brokerTokenHash: "hash_1",
      profileId: "prof_1",
      sessionId: "sess_1",
      registrableOrigin: "linear.app",
      realOrigin: "https://linear.app",
      service: "Linear",
      quotedReason: null,
      upstreamTicketUrl: "https://share.example/s/11111111111111111111/",
      expiresAt: new Date(now.getTime() + 600_000),
      now,
      dedupeWindowMs: 300_000,
      burstWindowMs: 900_000,
      burstCap: 10,
    });

    expect(res.kind).toBe("created");
    expect(queries).toHaveLength(1);
    expect(queries[0]!.sql).toContain("SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext($1))");
    expect(queries[0]!.values).toEqual(["human_takeover:acct_1"]);
  });

  it("preserves already-redeemed and expired rows in Prisma revoke() without overwriting revoked_at", async () => {
    const updateManyCalls: unknown[] = [];
    const fakeTx = {
      $queryRawUnsafe: vi.fn(async () => [{ locked: 1 }]),
      humanTakeoverAttempt: {
        updateMany: vi.fn(async (arg: unknown) => {
          updateManyCalls.push(arg);
          return { count: 0 };
        }),
        findUnique: vi.fn(async () => ({
          id: "att_redeemed_123456",
          redeemed_at: new Date("2026-12-12T12:01:00.000Z"),
          revoked_at: null,
        })),
        create: vi.fn(),
      },
    };
    const fakePrisma = {
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(fakeTx)),
    } as unknown as ApiPrismaClient;

    const store = new PrismaHumanTakeoverStore(fakePrisma);
    const now = new Date("2026-12-12T12:02:00.000Z");
    const revoked = await store.revoke({
      id: "att_redeemed_123456",
      accountId: "acct_1",
      brokerTokenHash: "hash_1",
      sessionId: "sess_1",
      now,
    });
    expect(revoked).toBe(false);
    expect(fakeTx.humanTakeoverAttempt.create).not.toHaveBeenCalled();
    expect(updateManyCalls).toEqual([
      {
        where: {
          id: "att_redeemed_123456",
          account_id: "acct_1",
          broker_token_hash: "hash_1",
          session_id: "sess_1",
          revoked_at: null,
          redeemed_at: null,
          expires_at: { gt: now },
        },
        data: { revoked_at: now },
      },
    ]);
  });
});

const databaseUrl = process.env.TAKEOVER_TEST_DATABASE_URL;
const runPostgresTests = databaseUrl !== undefined && databaseUrl.length > 0;

describe.skipIf(!runPostgresTests)("PrismaHumanTakeoverStore (real Postgres)", () => {
  const root = fileURLToPath(new URL("../../../../../", import.meta.url));
  const schema = `takeover_test_${process.pid}_${Date.now()}`;
  const scopedUrl = new URL(databaseUrl ?? "postgresql://skipped.invalid/test");
  scopedUrl.searchParams.set("schema", schema);
  let prisma: ApiPrismaClient | undefined;
  let store: PrismaHumanTakeoverStore;

  beforeAll(() => {
    const prismaBin = join(root, "apps/api/node_modules/.bin/prisma");
    const prismaSchema = join(root, "apps/api/prisma/schema.prisma");
    const prismaEnv = { ...process.env, AUTH_DATABASE_URL: scopedUrl.toString() };
    execFileSync(prismaBin, ["generate", "--schema", prismaSchema], {
      cwd: root,
      env: prismaEnv,
      stdio: "pipe",
    });
    execFileSync(prismaBin, ["db", "push", "--schema", prismaSchema, "--skip-generate"], {
      cwd: root,
      env: prismaEnv,
      stdio: "pipe",
    });
    prisma = getApiPrismaClient(scopedUrl.toString());
    store = new PrismaHumanTakeoverStore(prisma);
  }, 60_000);

  afterAll(async () => {
    if (prisma !== undefined) {
      await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
    }
  });

  it("serializes concurrent duplicate reservations and burst limits cleanly in Postgres without P2010", async () => {
    const now = new Date("2026-12-12T12:00:00.000Z");
    const expiresAt = new Date(now.getTime() + 600_000);

    // 1. 6 concurrent requests for the same (account, profile, registrableOrigin) create ONE row.
    const dupes = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        store.reserveOrCoalesce({
          id: `att_dup_${i}_12345678`,
          accountId: "acct_pg_1",
          brokerTokenHash: "broker_hash_a",
          profileId: "/profiles/default",
          sessionId: `sess_${i}`,
          registrableOrigin: "google.com",
          realOrigin: "https://accounts.google.com",
          service: "Google",
          quotedReason: "2FA",
          upstreamTicketUrl: `https://t-${i}.trycloudflare.com/s/1111111111111111111${i}/`,
          expiresAt,
          now,
          dedupeWindowMs: 300_000,
          burstWindowMs: 900_000,
          burstCap: 10,
        }),
      ),
    );
    const createdDupes = dupes.filter((r) => r.kind === "created");
    const coalescedDupes = dupes.filter((r) => r.kind === "coalesced");
    expect(createdDupes).toHaveLength(1);
    expect(coalescedDupes).toHaveLength(5);
    const winnerId = createdDupes[0]!.kind === "created" ? createdDupes[0]!.attempt.id : "";
    for (const c of coalescedDupes) {
      expect(c.kind === "coalesced" ? c.attempt.id : "").toBe(winnerId);
    }

    // 2. 15 concurrent distinct origins hit the 10-attempt burst cap (1 already created + 9 more = 10; 6 rate-limited).
    const burst = await Promise.all(
      Array.from({ length: 15 }, (_, i) =>
        store.reserveOrCoalesce({
          id: `att_burst_${i}_123456`,
          accountId: "acct_pg_1",
          brokerTokenHash: "broker_hash_a",
          profileId: "/profiles/default",
          sessionId: `sess_burst_${i}`,
          registrableOrigin: `site-${i}.org`,
          realOrigin: `https://site-${i}.org`,
          service: `Site ${i}`,
          quotedReason: null,
          upstreamTicketUrl: `https://b-${i}.trycloudflare.com/s/222222222222222222${String(i).padStart(2, "0")}/`,
          expiresAt,
          now,
          dedupeWindowMs: 300_000,
          burstWindowMs: 900_000,
          burstCap: 10,
        }),
      ),
    );
    expect(burst.filter((r) => r.kind === "created")).toHaveLength(9);
    expect(burst.filter((r) => r.kind === "rate_limited")).toHaveLength(6);

    // 3. Single-use redemption and session-bound upstream update / revoke work in Postgres.
    const updatedOk = await store.updateUpstreamUrl({
      id: winnerId,
      accountId: "acct_pg_1",
      brokerTokenHash: "broker_hash_a",
      sessionId: createdDupes[0]!.kind === "created" ? createdDupes[0]!.attempt.session_id : "",
      upstreamTicketUrl: "https://recovered.trycloudflare.com/s/99999999999999999999/",
      now,
    });
    expect(updatedOk).toBe(true);

    const redeemed1 = await store.redeemOnce({ id: winnerId, accountId: "acct_pg_1", now });
    const redeemed2 = await store.redeemOnce({ id: winnerId, accountId: "acct_pg_1", now });
    expect(redeemed1?.upstream_ticket_url).toBe(
      "https://recovered.trycloudflare.com/s/99999999999999999999/",
    );
    expect(redeemed2).toBeNull();

    // 4. Pre-revocation tombstone in Postgres: revoking before registration persists a tombstone
    //    that atomically blocks reservation and redemption without consuming a burst slot.
    const preRevokedId = "att_pg_pre_revoked_001";
    const preRevoked = await store.revoke({
      id: preRevokedId,
      accountId: "acct_pg_tombstone",
      brokerTokenHash: "broker_hash_t",
      sessionId: "sess_t",
      now,
    });
    expect(preRevoked).toBe(true);
    const lateReserve = await store.reserveOrCoalesce({
      id: preRevokedId,
      accountId: "acct_pg_tombstone",
      brokerTokenHash: "broker_hash_t",
      profileId: "/profiles/default",
      sessionId: "sess_t",
      registrableOrigin: "linear.app",
      realOrigin: "https://linear.app",
      service: "Linear",
      quotedReason: null,
      upstreamTicketUrl: "https://t.trycloudflare.com/s/11111111111111111111/",
      expiresAt,
      now,
      dedupeWindowMs: 300_000,
      burstWindowMs: 900_000,
      burstCap: 1,
    });
    expect(lateReserve).toEqual({ kind: "revoked" });
    expect(await store.redeemOnce({ id: preRevokedId, accountId: "acct_pg_tombstone", now })).toBeNull();
    // Tombstone MUST NOT consume a burst slot for a fresh attempt on the same account!
    const freshAfterTombstone = await store.reserveOrCoalesce({
      id: "att_pg_fresh_after_tombstone",
      accountId: "acct_pg_tombstone",
      brokerTokenHash: "broker_hash_t",
      profileId: "/profiles/default",
      sessionId: "sess_t2",
      registrableOrigin: "linear.app",
      realOrigin: "https://linear.app",
      service: "Linear",
      quotedReason: null,
      upstreamTicketUrl: "https://t.trycloudflare.com/s/22222222222222222222/",
      expiresAt,
      now,
      dedupeWindowMs: 300_000,
      burstWindowMs: 900_000,
      burstCap: 1,
    });
    expect(freshAfterTombstone.kind).toBe("created");
  }, 30_000);
});
