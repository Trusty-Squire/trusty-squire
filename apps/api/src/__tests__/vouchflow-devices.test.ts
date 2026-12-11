// Vouchflow signing device listing + removal (with atomic last-device lockout
// protection and cross-account isolation).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { issueAgentSession } from "../auth/agent.js";
import { issueSession, SESSION_COOKIE_NAME, signSessionJwt } from "../auth/session.js";
import { buildServer } from "../server.js";
import type { ApiPrismaClient } from "../services/api-prisma-client.js";
import { buildInMemoryDeps, type ApiDeps } from "../services/deps.js";
import {
  hashVouchflowDeviceToken,
  PrismaVouchflowDeviceStore,
  type VouchflowDeviceRecord,
} from "../services/vouchflow-device-store.js";

const SESSION_SECRET = "synthetic-vf-devices-secret";

async function makeWebSession(deps: ApiDeps, accountId: string, now: Date): Promise<string> {
  const { record, jwt } = issueSession({
    account_id: accountId,
    ip: null,
    user_agent: null,
    now,
  });
  await deps.sessionStore.insert(record);
  return `${SESSION_COOKIE_NAME}=${signSessionJwt(jwt, SESSION_SECRET)}`;
}

describe("vouchflow devices API", () => {
  let server: FastifyInstance;
  let deps: ApiDeps;
  let nowMs: number;
  let accountId: string;
  let otherAccountId: string;
  let webCookie: string;
  let otherWebCookie: string;
  let agentToken: string;

  beforeEach(async () => {
    nowMs = Date.parse("2026-07-23T12:00:00.000Z");
    deps = buildInMemoryDeps({
      sessionSecret: SESSION_SECRET,
      now: () => new Date(nowMs),
    });
    server = await buildServer({ deps });
    const account = await deps.accountStore.createAccount("owner@example.test", "Owner");
    const other = await deps.accountStore.createAccount("other@example.test", "Other");
    accountId = account.id;
    otherAccountId = other.id;
    webCookie = await makeWebSession(deps, accountId, new Date(nowMs));
    otherWebCookie = await makeWebSession(deps, otherAccountId, new Date(nowMs));
    const agent = issueAgentSession({
      account_id: accountId,
      agent_identity: "claude-code",
      agent_version: "1.0.0",
      now: new Date(nowMs),
    });
    await deps.agentSessionStore.insert(agent.record);
    agentToken = agent.raw_token;
  });

  afterEach(async () => {
    await server.close();
  });

  it("lists claimed devices with sha256 id and suffix without echoing raw device tokens", async () => {
    const tokenA = "vf_device_secret_alpha_111111";
    const tokenB = "vf_device_secret_bravo_222222";
    await deps.vouchflowDeviceStore.register(accountId, tokenA, new Date(nowMs));
    nowMs += 60_000;
    await deps.vouchflowDeviceStore.register(accountId, tokenB, new Date(nowMs));
    await deps.vouchflowDeviceStore.register(
      otherAccountId,
      "vf_device_stranger_999999",
      new Date(nowMs),
    );

    const res = await server.inject({
      method: "GET",
      url: "/v1/vouchflow/devices",
      headers: { cookie: webCookie },
    });
    expect(res.statusCode).toBe(200);
    const rawBody = res.body;
    expect(rawBody).not.toContain(tokenA);
    expect(rawBody).not.toContain(tokenB);
    expect(rawBody).not.toContain("vf_device_stranger_999999");

    const parsed = res.json() as Array<{
      id: string;
      token_suffix: string;
      first_seen_at: string;
      last_seen_at: string;
    }>;
    expect(parsed).toEqual([
      {
        id: hashVouchflowDeviceToken(tokenB),
        token_suffix: "222222",
        first_seen_at: "2026-07-23T12:01:00.000Z",
        last_seen_at: "2026-07-23T12:01:00.000Z",
      },
      {
        id: hashVouchflowDeviceToken(tokenA),
        token_suffix: "111111",
        first_seen_at: "2026-07-23T12:00:00.000Z",
        last_seen_at: "2026-07-23T12:00:00.000Z",
      },
    ]);
  });

  it("requires a web session for GET and DELETE (rejects anonymous and agent tokens)", async () => {
    const tokenA = "vf_device_secret_alpha_111111";
    await deps.vouchflowDeviceStore.register(accountId, tokenA, new Date(nowMs));
    const idA = hashVouchflowDeviceToken(tokenA);

    const anonGet = await server.inject({ method: "GET", url: "/v1/vouchflow/devices" });
    expect(anonGet.statusCode).toBe(401);

    const agentGet = await server.inject({
      method: "GET",
      url: "/v1/vouchflow/devices",
      headers: { authorization: `Bearer ${agentToken}` },
    });
    expect([401, 403]).toContain(agentGet.statusCode);

    const agentDel = await server.inject({
      method: "DELETE",
      url: `/v1/vouchflow/devices/${idA}`,
      headers: { authorization: `Bearer ${agentToken}` },
    });
    expect([401, 403]).toContain(agentDel.statusCode);
  });

  it("refuses deleting the last enrolled device with 409 and allows deleting when 2+ exist", async () => {
    const tokenA = "vf_device_secret_alpha_111111";
    const tokenB = "vf_device_secret_bravo_222222";
    const idA = hashVouchflowDeviceToken(tokenA);
    const idB = hashVouchflowDeviceToken(tokenB);

    await deps.vouchflowDeviceStore.register(accountId, tokenA, new Date(nowMs));

    // Only one device -> 409 lockout guard.
    const singleDel = await server.inject({
      method: "DELETE",
      url: `/v1/vouchflow/devices/${idA}`,
      headers: { cookie: webCookie },
    });
    expect(singleDel.statusCode).toBe(409);
    expect(singleDel.json()).toEqual({ error: "cannot_remove_last_vouchflow_device" });
    expect(await deps.vouchflowDeviceStore.listTokensByAccount(accountId)).toEqual([tokenA]);

    // Add second device -> deleting first succeeds (204).
    await deps.vouchflowDeviceStore.register(accountId, tokenB, new Date(nowMs));
    const removeFirst = await server.inject({
      method: "DELETE",
      url: `/v1/vouchflow/devices/${idA}`,
      headers: { cookie: webCookie },
    });
    expect(removeFirst.statusCode).toBe(204);
    expect(await deps.vouchflowDeviceStore.listTokensByAccount(accountId)).toEqual([tokenB]);

    // Deleting the remaining device is now blocked -> 409.
    const removeLast = await server.inject({
      method: "DELETE",
      url: `/v1/vouchflow/devices/${idB}`,
      headers: { cookie: webCookie },
    });
    expect(removeLast.statusCode).toBe(409);
    expect(removeLast.json()).toEqual({ error: "cannot_remove_last_vouchflow_device" });
  });

  it("keeps 1 device intact when two concurrent DELETE requests race", async () => {
    const tokenA = "vf_device_secret_alpha_111111";
    const tokenB = "vf_device_secret_bravo_222222";
    const idA = hashVouchflowDeviceToken(tokenA);
    const idB = hashVouchflowDeviceToken(tokenB);
    await deps.vouchflowDeviceStore.register(accountId, tokenA, new Date(nowMs));
    await deps.vouchflowDeviceStore.register(accountId, tokenB, new Date(nowMs));

    const [resA, resB] = await Promise.all([
      server.inject({
        method: "DELETE",
        url: `/v1/vouchflow/devices/${idA}`,
        headers: { cookie: webCookie },
      }),
      server.inject({
        method: "DELETE",
        url: `/v1/vouchflow/devices/${idB}`,
        headers: { cookie: webCookie },
      }),
    ]);

    const statuses = [resA.statusCode, resB.statusCode].sort((a, b) => a - b);
    expect(statuses).toEqual([204, 409]);
    const remaining = await deps.vouchflowDeviceStore.listTokensByAccount(accountId);
    expect(remaining).toHaveLength(1);
  });

  it("isolates devices across accounts and returns 404 without leaking existence", async () => {
    const ownerToken = "vf_device_owner_111111";
    const otherToken = "vf_device_other_222222";
    await deps.vouchflowDeviceStore.register(accountId, ownerToken, new Date(nowMs));
    await deps.vouchflowDeviceStore.register(otherAccountId, otherToken, new Date(nowMs));

    // Owner tries to delete otherAccount's device (even while owner only has 1 device!).
    const crossRes = await server.inject({
      method: "DELETE",
      url: `/v1/vouchflow/devices/${hashVouchflowDeviceToken(otherToken)}`,
      headers: { cookie: webCookie },
    });
    expect(crossRes.statusCode).toBe(404);
    expect(crossRes.json()).toEqual({ error: "device_not_found" });

    // Malformed ID -> 404 device_not_found.
    const badIdRes = await server.inject({
      method: "DELETE",
      url: "/v1/vouchflow/devices/not-a-sha256",
      headers: { cookie: webCookie },
    });
    expect(badIdRes.statusCode).toBe(404);
    expect(badIdRes.json()).toEqual({ error: "device_not_found" });

    // Other account's device is untouched.
    const otherList = await server.inject({
      method: "GET",
      url: "/v1/vouchflow/devices",
      headers: { cookie: otherWebCookie },
    });
    expect(otherList.statusCode).toBe(200);
    expect(otherList.json() as unknown[]).toHaveLength(1);
  });

  it("preserves automatic first-time claims but refuses auto-reclaiming a removed device", async () => {
    const tokenA = "vf_device_first_111111";
    const tokenB = "vf_device_second_222222";
    const idA = hashVouchflowDeviceToken(tokenA);

    // Account has 0 devices -> automatic first-time claim succeeds.
    const firstAuto = await server.inject({
      method: "POST",
      url: "/v1/vouchflow/devices",
      headers: { cookie: webCookie },
      payload: { device_token: tokenA, auto: true },
    });
    expect(firstAuto.statusCode).toBe(204);
    expect(await deps.vouchflowDeviceStore.listTokensByAccount(accountId)).toEqual([tokenA]);

    // Refreshing an already-claimed device via auto claim also succeeds.
    nowMs += 30_000;
    const refreshAuto = await server.inject({
      method: "POST",
      url: "/v1/vouchflow/devices",
      headers: { cookie: webCookie },
      payload: { device_token: tokenA, auto: true },
    });
    expect(refreshAuto.statusCode).toBe(204);

    // Explicitly enroll a second device, then remove the first device.
    const enrollB = await server.inject({
      method: "POST",
      url: "/v1/vouchflow/devices",
      headers: { cookie: webCookie },
      payload: { device_token: tokenB },
    });
    expect(enrollB.statusCode).toBe(204);

    const removeA = await server.inject({
      method: "DELETE",
      url: `/v1/vouchflow/devices/${idA}`,
      headers: { cookie: webCookie },
    });
    expect(removeA.statusCode).toBe(204);

    // Opening an approval page in the removed browser sends auto: true -> refused 409,
    // and the removed device stays unclaimed.
    const autoAfterRemove = await server.inject({
      method: "POST",
      url: "/v1/vouchflow/devices",
      headers: { cookie: webCookie },
      payload: { device_token: tokenA, auto: true },
    });
    expect(autoAfterRemove.statusCode).toBe(409);
    expect(autoAfterRemove.json()).toEqual({ error: "device_enrollment_required" });
    expect(await deps.vouchflowDeviceStore.listTokensByAccount(accountId)).toEqual([tokenB]);

    // Explicit re-enrollment (without auto: true) succeeds and restores Device A.
    const explicitReenroll = await server.inject({
      method: "POST",
      url: "/v1/vouchflow/devices",
      headers: { cookie: webCookie },
      payload: { device_token: tokenA },
    });
    expect(explicitReenroll.statusCode).toBe(204);
    expect((await deps.vouchflowDeviceStore.listTokensByAccount(accountId)).sort()).toEqual(
      [tokenA, tokenB].sort(),
    );
  });
});

describe("PrismaVouchflowDeviceStore.removeIfNotLast", () => {
  it("locks account rows FOR UPDATE inside a transaction and enforces not_found / last_device / removed", async () => {
    const rows: VouchflowDeviceRecord[] = [
      {
        device_token: "vf_prisma_token_111111",
        account_id: "acct_1",
        first_seen_at: new Date("2026-07-23T12:00:00.000Z"),
        last_seen_at: new Date("2026-07-23T12:00:00.000Z"),
      },
      {
        device_token: "vf_prisma_token_222222",
        account_id: "acct_1",
        first_seen_at: new Date("2026-07-23T12:01:00.000Z"),
        last_seen_at: new Date("2026-07-23T12:01:00.000Z"),
      },
    ];
    const queryRaw = vi.fn(async (_strings: TemplateStringsArray, accountId: unknown) =>
      rows.filter((r) => r.account_id === accountId),
    );
    const deleteMany = vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
      const idx = rows.findIndex(
        (r) => r.account_id === where.account_id && r.device_token === where.device_token,
      );
      if (idx >= 0) {
        rows.splice(idx, 1);
        return { count: 1 };
      }
      return { count: 0 };
    });

    const prisma = {
      $transaction: async <T,>(fn: (tx: ApiPrismaClient) => Promise<T>) => fn(prisma),
      $queryRaw: queryRaw,
      vouchflowDevice: {
        upsert: vi.fn(),
        findMany: vi.fn(),
        deleteMany,
      },
    } as unknown as ApiPrismaClient;

    const store = new PrismaVouchflowDeviceStore(prisma);
    const id1 = hashVouchflowDeviceToken("vf_prisma_token_111111");
    const id2 = hashVouchflowDeviceToken("vf_prisma_token_222222");
    const missingId = hashVouchflowDeviceToken("vf_prisma_missing");

    expect(await store.removeIfNotLast("acct_1", missingId)).toBe("not_found");
    expect(deleteMany).not.toHaveBeenCalled();

    expect(await store.removeIfNotLast("acct_1", id1)).toBe("removed");
    expect(deleteMany).toHaveBeenCalledTimes(1);
    expect(rows).toHaveLength(1);

    expect(await store.removeIfNotLast("acct_1", id2)).toBe("last_device");
    expect(deleteMany).toHaveBeenCalledTimes(1);
    expect(rows).toHaveLength(1);

    // Ensure SQL included FOR UPDATE lock.
    const sqlText = (queryRaw.mock.calls[0]![0] as TemplateStringsArray).join(" ");
    expect(sqlText).toContain("FOR UPDATE");

    // Auto-claim refuses an unknown/removed token while another device remains enrolled,
    // and refreshes an already-claimed token.
    const upsert = vi.fn(async () => rows[0]!);
    (prisma.vouchflowDevice as { upsert: unknown }).upsert = upsert;
    expect(await store.registerAutoClaim("acct_1", "vf_prisma_token_111111", new Date())).toBe(
      "requires_explicit_enrollment",
    );
    expect(upsert).not.toHaveBeenCalled();

    expect(await store.registerAutoClaim("acct_1", "vf_prisma_token_222222", new Date())).toBe(
      "claimed",
    );
    expect(upsert).toHaveBeenCalledTimes(1);
  });
});
