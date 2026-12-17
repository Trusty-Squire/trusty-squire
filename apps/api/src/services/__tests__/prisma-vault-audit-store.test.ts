// PrismaVaultAuditStore — unit tests against a faked ApiPrismaClient.
//
// We don't spin up a real Postgres here; the goal is to lock in the
// shape of the writes (one row per event with the right type +
// payload) and the rate-limiter query the vault calls 100x/hour.
// Behaviour at the DB layer is exercised in apps/api integration tests.

import { describe, expect, it } from "vitest";
import { VAULT_AUDIT_TYPES, type VaultAuditEventInput } from "@trusty-squire/vault";
import type { ApiPrismaClient } from "../api-prisma-client.js";
import { PrismaVaultAuditStore } from "../prisma-vault-audit-store.js";

interface CreatedRow {
  id: string;
  account_id: string;
  type: string;
  payload: unknown;
}

interface CountCall {
  where: { account_id: string; type: string; emitted_at: { gte: Date } };
}

interface Fake {
  prisma: ApiPrismaClient;
  created: CreatedRow[];
  countCalls: CountCall[];
  countResult: number;
  dailyWrites: unknown[][];
}

function fakePrisma(): Fake {
  const created: CreatedRow[] = [];
  const countCalls: CountCall[] = [];
  const dailyWrites: unknown[][] = [];
  const state = { countResult: 0 };
  const vaultAuditEvent = {
    async create(args: { data: Record<string, unknown> }) {
      const d = args.data;
      const row: CreatedRow = {
        id: d.id as string,
        account_id: d.account_id as string,
        type: d.type as string,
        payload: d.payload,
      };
      created.push(row);
      return { ...row, emitted_at: new Date() };
    },
    async upsert(args: {
      where: { id: string };
      create: Record<string, unknown>;
    }): Promise<unknown> {
      return (
        created.find((row) => row.id === args.where.id) ??
        (await this.create({ data: args.create }))
      );
    },
    async count(args: CountCall) {
      countCalls.push(args);
      return state.countResult;
    },
    async findMany() {
      return [];
    },
  };
  const prisma = {
    vaultAuditEvent,
    $transaction: async (fn: (tx: ApiPrismaClient) => Promise<unknown>) =>
      fn(prisma as ApiPrismaClient),
    $executeRawUnsafe: async (sql: string, ...values: unknown[]) => {
      if (sql.includes('INSERT INTO "VaultAuditEvent"')) {
        const [id, account_id, type, payload] = values as [string, string, string, string];
        if (created.some((row) => row.id === id)) return 0;
        created.push({ id, account_id, type, payload: JSON.parse(payload) });
        return 1;
      }
      dailyWrites.push(values);
      return 1;
    },
  } as unknown as ApiPrismaClient;
  return {
    prisma,
    created,
    countCalls,
    dailyWrites,
    get countResult() {
      return state.countResult;
    },
    set countResult(n: number) {
      state.countResult = n;
    },
  } as Fake;
}

const ACCOUNT = "01HACCOUNTAAAAAAAAAAAAAAAA";

describe("PrismaVaultAuditStore", () => {
  it("writes only the daily counter for a successful proxy call", async () => {
    const fake = fakePrisma();
    const store = new PrismaVaultAuditStore(fake.prisma);
    const base: VaultAuditEventInput = {
      account_id: ACCOUNT,
      type: VAULT_AUDIT_TYPES.proxyExecuted,
      payload: {
        reference: "vault://ref",
        target_host: "api.example.com",
        requester: "agent",
        grant_id: "grant-1",
        response_status: 200,
        response_size: 42,
      },
    };
    await store.record(base);
    expect(fake.dailyWrites).toHaveLength(1);
    expect(fake.dailyWrites[0]?.slice(0, 8)).toEqual([
      ACCOUNT,
      expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      "vault://ref",
      "api.example.com",
      "agent",
      "grant-1",
      "200",
      42,
    ]);
    expect(fake.created).toEqual([]);
  });

  it("samples each failure kind per grant, host and UTC day while counting every call", async () => {
    const fake = fakePrisma();
    const store = new PrismaVaultAuditStore(fake.prisma);
    const failure: VaultAuditEventInput = {
      account_id: ACCOUNT,
      emitted_at: new Date("2026-12-16T23:59:59Z"),
      type: VAULT_AUDIT_TYPES.proxyExecuted,
      payload: {
        reference: "vault://ref",
        target_host: "api.example.com",
        requester: "agent",
        grant_id: "grant-1",
        response_status: 429,
      },
    };
    await Promise.all([
      store.record(failure),
      new PrismaVaultAuditStore(fake.prisma).record(failure),
    ]);
    expect(fake.created).toHaveLength(1);
    expect(fake.dailyWrites).toHaveLength(2);
    await store.record({ ...failure, payload: { ...failure.payload, response_status: 302 } });
    await store.record({ ...failure, payload: { ...failure.payload, grant_id: "grant-2" } });
    await store.record({ ...failure, payload: { ...failure.payload, target_host: "other.example.com" } });
    await store.record({
      ...failure,
      emitted_at: new Date("2026-12-17T00:00:00Z"),
    });
    expect(fake.created).toHaveLength(5);
    expect(fake.dailyWrites).toHaveLength(6);
    expect(fake.created[0]?.payload).toMatchObject({
      response_status: 429,
      proxy_counted_in_daily: true,
    });
  });

  it("repairs retries through one durable audit identity", async () => {
    const fake = fakePrisma();
    const store = new PrismaVaultAuditStore(fake.prisma);
    const event: VaultAuditEventInput = {
      idempotency_key: "capture-audit-identity",
      account_id: ACCOUNT,
      type: VAULT_AUDIT_TYPES.stored,
      payload: { reference: "vault://capture", requester: "system" },
    };
    await Promise.all([store.record(event), store.record(event)]);
    await new PrismaVaultAuditStore(fake.prisma).record(event);
    expect(fake.created).toHaveLength(1);
    expect(fake.created[0]).toMatchObject({
      id: event.idempotency_key,
      account_id: ACCOUNT,
      type: VAULT_AUDIT_TYPES.stored,
    });
  });
  it("record() writes a row with a ULID, the event type, and the payload as JSON", async () => {
    const fake = fakePrisma();
    const store = new PrismaVaultAuditStore(fake.prisma);

    const event: VaultAuditEventInput = {
      account_id: ACCOUNT,
      type: VAULT_AUDIT_TYPES.retrieved,
      payload: {
        reference: "vault://acct/sub/abc",
        requester: "user",
        purpose: "user:read",
        signing_device_id: "01HDEVICE",
        outcome: "success",
      },
    };
    await store.record(event);

    expect(fake.created).toHaveLength(1);
    const row = fake.created[0]!;
    expect(row.account_id).toBe(ACCOUNT);
    expect(row.type).toBe("vault.credential_retrieved");
    expect(row.payload).toMatchObject({
      reference: "vault://acct/sub/abc",
      outcome: "success",
    });
    // ULID: 26 chars, Crockford base32.
    expect(row.id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  });

  it("record() writes the mutation event types unchanged", async () => {
    const fake = fakePrisma();
    const store = new PrismaVaultAuditStore(fake.prisma);

    for (const type of [
      VAULT_AUDIT_TYPES.stored,
      VAULT_AUDIT_TYPES.rotated,
      VAULT_AUDIT_TYPES.deleted,
    ]) {
      await store.record({
        account_id: ACCOUNT,
        type,
        payload: { reference: "vault://acct/sub/x", requester: "system" },
      });
    }

    expect(fake.created.map((r) => r.type)).toEqual([
      "vault.credential_stored",
      "vault.credential_rotated",
      "vault.credential_deleted",
    ]);
  });

  it("countRecentRetrievals() filters by account + retrieved type + emitted_at window", async () => {
    const fake = fakePrisma();
    fake.countResult = 7;
    const store = new PrismaVaultAuditStore(fake.prisma);

    const since = new Date("2026-05-29T14:00:00.000Z");
    const n = await store.countRecentRetrievals(ACCOUNT, since);

    expect(n).toBe(7);
    expect(fake.countCalls).toHaveLength(1);
    expect(fake.countCalls[0]!.where).toEqual({
      account_id: ACCOUNT,
      type: "vault.credential_retrieved",
      emitted_at: { gte: since },
    });
  });
});
