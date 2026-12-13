import { describe, expect, it, beforeEach, afterEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../server.js";
import { buildInMemoryDeps, type ApiDeps } from "../services/deps.js";
import { HANDOFF_CAPABILITY_HEADER } from "../routes/mcp-install.js";
import { PrismaPairingTokenStore } from "../auth/prisma-pairing-token.js";
import { issuePairingToken } from "../auth/pairing-token.js";
import type { ApiPrismaClient } from "../services/api-prisma-client.js";
import {
  PAIRING_SHARE_SHORT_CODE_INDEX,
  ensurePairingShareShortCodeIndex,
  rolloutPairingShareShortCodeIndex,
} from "../scripts/ensure-pairing-share-index.js";

const JSON_HEADERS = { "content-type": "application/json" };
const UPSTREAM_1 =
  "https://bundle-utah-libraries-porcelain.trycloudflare.com/s/xzQwvznvazBc5kR7_7MTHeMDAvLus12kCQbEHxsJdY4/";
const UPSTREAM_2 =
  "https://cobalt-river-lantern-maple.trycloudflare.com/s/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdefg/";

describe("short ceremony redirect (/v1/mcp/install/:code/share-url & /c/:shortCode)", () => {
  let app: FastifyInstance;
  let deps: ApiDeps;
  let clock: Date;

  beforeEach(async () => {
    clock = new Date("2026-12-13T18:00:00.000Z");
    deps = buildInMemoryDeps({
      sessionSecret: "test-secret",
      now: () => clock,
    });
    app = await buildServer({
      deps,
      installBaseUrl: "https://trustysquire.ai/install",
    });
  });

  afterEach(async () => {
    await app.close();
  });

  async function initiateInstall(): Promise<{ setup_code: string; handoff_capability: string }> {
    const res = await app.inject({
      method: "POST",
      url: "/v1/mcp/install/initiate",
      headers: JSON_HEADERS,
      payload: { agent_identity: "claude-code" },
    });
    expect(res.statusCode).toBe(201);
    return res.json() as { setup_code: string; handoff_capability: string };
  }

  it("registers a validated ShareGateway URL, returns a 36-char /c/<code> short URL, and redirects GET with 303 + no-store + no-referrer", async () => {
    const { setup_code, handoff_capability } = await initiateInstall();

    const reg = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${encodeURIComponent(setup_code)}/share-url`,
      headers: {
        ...JSON_HEADERS,
        [HANDOFF_CAPABILITY_HEADER]: handoff_capability,
      },
      payload: { upstream_url: UPSTREAM_1 },
    });

    expect(reg.statusCode).toBe(200);
    const body = reg.json() as { short_code: string; short_url: string };
    expect(body.short_code).toMatch(/^[A-Za-z0-9]{10}$/);
    expect(body.short_url).toBe(`https://trustysquire.ai/c/${body.short_code}`);
    expect(body.short_url.length).toBe(36);

    const getRes = await app.inject({
      method: "GET",
      url: `/c/${body.short_code}`,
    });
    expect(getRes.statusCode).toBe(303);
    expect(getRes.headers.location).toBe(UPSTREAM_1);
    expect(getRes.headers["cache-control"]).toBe("no-store");
    expect(getRes.headers["referrer-policy"]).toBe("no-referrer");
  });

  it("rejects HEAD /c/:shortCode with 405 without redirecting so prefetchers cannot burn the upstream ticket", async () => {
    const { setup_code, handoff_capability } = await initiateInstall();

    const reg = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${encodeURIComponent(setup_code)}/share-url`,
      headers: {
        ...JSON_HEADERS,
        [HANDOFF_CAPABILITY_HEADER]: handoff_capability,
      },
      payload: { upstream_url: UPSTREAM_1 },
    });
    const { short_code } = reg.json() as { short_code: string };

    const headRes = await app.inject({
      method: "HEAD",
      url: `/c/${short_code}`,
    });
    expect(headRes.statusCode).toBe(405);
    expect(headRes.headers.location).toBeUndefined();
    expect(headRes.headers.allow).toBe("GET");
    expect(headRes.headers["cache-control"]).toBe("no-store");

    // Subsequent GET still redirects cleanly.
    const getRes = await app.inject({ method: "GET", url: `/c/${short_code}` });
    expect(getRes.statusCode).toBe(303);
    expect(getRes.headers.location).toBe(UPSTREAM_1);
  });

  it("updates share_upstream_url under the same short_code when re-POSTed after tunnel recovery", async () => {
    const { setup_code, handoff_capability } = await initiateInstall();

    const first = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${encodeURIComponent(setup_code)}/share-url`,
      headers: { ...JSON_HEADERS, [HANDOFF_CAPABILITY_HEADER]: handoff_capability },
      payload: { upstream_url: UPSTREAM_1 },
    });
    expect(first.statusCode).toBe(200);
    const firstBody = first.json() as { short_code: string; short_url: string };

    const second = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${encodeURIComponent(setup_code)}/share-url`,
      headers: { ...JSON_HEADERS, [HANDOFF_CAPABILITY_HEADER]: handoff_capability },
      payload: { upstream_url: UPSTREAM_2 },
    });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(firstBody);

    const getRes = await app.inject({ method: "GET", url: `/c/${firstBody.short_code}` });
    expect(getRes.statusCode).toBe(303);
    expect(getRes.headers.location).toBe(UPSTREAM_2);
  });

  it("rejects missing capability (401), invalid capability (403), unknown setup code (404), and invalid upstream URLs (400)", async () => {
    const { setup_code, handoff_capability } = await initiateInstall();

    const missingCap = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${encodeURIComponent(setup_code)}/share-url`,
      headers: JSON_HEADERS,
      payload: { upstream_url: UPSTREAM_1 },
    });
    expect(missingCap.statusCode).toBe(401);

    const wrongCap = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${encodeURIComponent(setup_code)}/share-url`,
      headers: { ...JSON_HEADERS, [HANDOFF_CAPABILITY_HEADER]: "wrong-capability" },
      payload: { upstream_url: UPSTREAM_1 },
    });
    expect(wrongCap.statusCode).toBe(403);

    const unknownCode = await app.inject({
      method: "POST",
      url: "/v1/mcp/install/nonexistent-code/share-url",
      headers: { ...JSON_HEADERS, [HANDOFF_CAPABILITY_HEADER]: handoff_capability },
      payload: { upstream_url: UPSTREAM_1 },
    });
    expect(unknownCode.statusCode).toBe(404);

    for (const badUrl of [
      "https://evil.example.com/phish",
      // Unrelated HTTPS host with a valid-shaped 43-char ShareGateway ticket path
      "https://evil.example.com/s/xzQwvznvazBc5kR7_7MTHeMDAvLus12kCQbEHxsJdY4/",
      "https://not-trycloudflare.com/s/xzQwvznvazBc5kR7_7MTHeMDAvLus12kCQbEHxsJdY4/",
      "https://foo.trycloudflare.com.evil.com/s/xzQwvznvazBc5kR7_7MTHeMDAvLus12kCQbEHxsJdY4/",
      "https://a.b.trycloudflare.com/s/xzQwvznvazBc5kR7_7MTHeMDAvLus12kCQbEHxsJdY4/",
      "https://bundle-utah.trycloudflare.com:8443/s/xzQwvznvazBc5kR7_7MTHeMDAvLus12kCQbEHxsJdY4/",
      "https://evil.example.com/s/short/",
      "https://user:pass@example.trycloudflare.com/s/abcdefghijklmnopqrst/",
      "https://example.trycloudflare.com/s/abcdefghijklmnopqrst/?q=1",
      "https://example.trycloudflare.com/s/abcdefghijklmnopqrst/#frag",
      "javascript:alert(1)",
      "http://example.trycloudflare.com/s/abcdefghijklmnopqrst/",
    ]) {
      const bad = await app.inject({
        method: "POST",
        url: `/v1/mcp/install/${encodeURIComponent(setup_code)}/share-url`,
        headers: { ...JSON_HEADERS, [HANDOFF_CAPABILITY_HEADER]: handoff_capability },
        payload: { upstream_url: badUrl },
      });
      expect(bad.statusCode, `expected 400 for ${badUrl}`).toBe(400);
    }

    // First-party trustysquire.ai ShareGateway host is permitted.
    const firstParty = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${encodeURIComponent(setup_code)}/share-url`,
      headers: { ...JSON_HEADERS, [HANDOFF_CAPABILITY_HEADER]: handoff_capability },
      payload: {
        upstream_url:
          "https://share.trustysquire.ai/s/xzQwvznvazBc5kR7_7MTHeMDAvLus12kCQbEHxsJdY4/",
      },
    });
    expect(firstParty.statusCode).toBe(200);
  });

  it("allows operator-configured named tunnel hosts while still rejecting unrelated hosts", async () => {
    const customApp = await buildServer({
      deps,
      installBaseUrl: "https://trustysquire.ai/install",
      allowedShareHosts: ["share.corp-tunnel.example"],
    });
    try {
      const init = await customApp.inject({
        method: "POST",
        url: "/v1/mcp/install/initiate",
        headers: JSON_HEADERS,
        payload: { agent_identity: "claude-code" },
      });
      const { setup_code, handoff_capability } = init.json() as {
        setup_code: string;
        handoff_capability: string;
      };

      const allowed = await customApp.inject({
        method: "POST",
        url: `/v1/mcp/install/${encodeURIComponent(setup_code)}/share-url`,
        headers: { ...JSON_HEADERS, [HANDOFF_CAPABILITY_HEADER]: handoff_capability },
        payload: {
          upstream_url:
            "https://share.corp-tunnel.example/s/xzQwvznvazBc5kR7_7MTHeMDAvLus12kCQbEHxsJdY4/",
        },
      });
      expect(allowed.statusCode).toBe(200);

      const rejected = await customApp.inject({
        method: "POST",
        url: `/v1/mcp/install/${encodeURIComponent(setup_code)}/share-url`,
        headers: { ...JSON_HEADERS, [HANDOFF_CAPABILITY_HEADER]: handoff_capability },
        payload: {
          upstream_url:
            "https://other.corp-tunnel.example/s/xzQwvznvazBc5kR7_7MTHeMDAvLus12kCQbEHxsJdY4/",
        },
      });
      expect(rejected.statusCode).toBe(400);
    } finally {
      await customApp.close();
    }
  });

  it("returns 410 Gone (no-store) on unknown, expired, or finished ceremonies", async () => {
    const unknown = await app.inject({ method: "GET", url: "/c/Unknown000" });
    expect(unknown.statusCode).toBe(410);
    expect(unknown.headers["cache-control"]).toBe("no-store");

    // Finished ceremony
    const fin = await initiateInstall();
    const finReg = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${encodeURIComponent(fin.setup_code)}/share-url`,
      headers: { ...JSON_HEADERS, [HANDOFF_CAPABILITY_HEADER]: fin.handoff_capability },
      payload: { upstream_url: UPSTREAM_1 },
    });
    const { short_code: finCode } = finReg.json() as { short_code: string };

    await deps.pairingTokenStore.claim(fin.setup_code, "acct-1", "raw-token", clock);
    await deps.pairingTokenStore.markFinished(fin.setup_code, clock);

    const getAfterFinish = await app.inject({ method: "GET", url: `/c/${finCode}` });
    expect(getAfterFinish.statusCode).toBe(410);
    expect(getAfterFinish.headers["cache-control"]).toBe("no-store");

    const postAfterFinish = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${encodeURIComponent(fin.setup_code)}/share-url`,
      headers: { ...JSON_HEADERS, [HANDOFF_CAPABILITY_HEADER]: fin.handoff_capability },
      payload: { upstream_url: UPSTREAM_2 },
    });
    expect(postAfterFinish.statusCode).toBe(410);

    // Expired ceremony
    const exp = await initiateInstall();
    const expReg = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${encodeURIComponent(exp.setup_code)}/share-url`,
      headers: { ...JSON_HEADERS, [HANDOFF_CAPABILITY_HEADER]: exp.handoff_capability },
      payload: { upstream_url: UPSTREAM_1 },
    });
    const { short_code: expCode } = expReg.json() as { short_code: string };

    clock = new Date(clock.getTime() + 11 * 60 * 1000);

    const getAfterExpiry = await app.inject({ method: "GET", url: `/c/${expCode}` });
    expect(getAfterExpiry.statusCode).toBe(410);
    expect(getAfterExpiry.headers["cache-control"]).toBe("no-store");

    const postAfterExpiry = await app.inject({
      method: "POST",
      url: `/v1/mcp/install/${encodeURIComponent(exp.setup_code)}/share-url`,
      headers: { ...JSON_HEADERS, [HANDOFF_CAPABILITY_HEADER]: exp.handoff_capability },
      payload: { upstream_url: UPSTREAM_2 },
    });
    expect(postAfterExpiry.statusCode).toBe(410);
  });

  it("PrismaPairingTokenStore persists share_short_code and preserves it on tunnel recovery refresh", async () => {
    const rows = new Map<string, Record<string, unknown>>();
    const fakePrisma = {
      pairingToken: {
        create: async ({ data }: { data: Record<string, unknown> }) => {
          rows.set(String(data.token), { ...data });
          return data;
        },
        findUnique: async ({ where }: { where: { token: string } }) =>
          rows.get(where.token) ?? null,
        findFirst: async ({ where }: { where: Record<string, unknown> }) => {
          for (const row of rows.values()) {
            if (where.share_short_code !== undefined && row.share_short_code === where.share_short_code) {
              return row;
            }
          }
          return null;
        },
        updateMany: async ({
          where,
          data,
        }: {
          where: Record<string, unknown>;
          data: Record<string, unknown>;
        }) => {
          let count = 0;
          for (const row of rows.values()) {
            if (where.token !== undefined && row.token !== where.token) continue;
            if (where.finished_at === null && row.finished_at !== null) continue;
            const expCond = where.expires_at as { gt?: Date } | undefined;
            if (expCond?.gt !== undefined && !(row.expires_at as Date > expCond.gt)) continue;
            if (where.share_short_code === null && row.share_short_code !== null) continue;
            const scNotNull = where.share_short_code as { not?: null } | undefined;
            if (scNotNull?.not === null && row.share_short_code === null) continue;
            Object.assign(row, data);
            count += 1;
          }
          return { count };
        },
      },
    } as unknown as ApiPrismaClient;

    const store = new PrismaPairingTokenStore(fakePrisma);
    const record = issuePairingToken(clock, "claude-code", null, "cap-hash");
    await store.insert(record);

    const first = await store.setShareUrl(record.token, UPSTREAM_1, "Short12345", clock);
    expect(first).toEqual({ status: "ok", short_code: "Short12345" });

    const found1 = await store.findByShareShortCode("Short12345");
    expect(found1?.share_upstream_url).toBe(UPSTREAM_1);

    // Tunnel recovery refresh keeps original short_code and swaps upstream URL.
    const refreshed = await store.setShareUrl(record.token, UPSTREAM_2, "Ignored999", clock);
    expect(refreshed).toEqual({ status: "ok", short_code: "Short12345" });

    const found2 = await store.findByShareShortCode("Short12345");
    expect(found2?.share_upstream_url).toBe(UPSTREAM_2);
  });

  it("retries on DB unique constraint violation (P2002/23505) under concurrent short-code allocation", async () => {
    const rows = new Map<string, Record<string, unknown>>();
    // Simulate a PostgreSQL partial unique index on share_short_code WHERE share_short_code IS NOT NULL.
    const uniqueIndex = new Map<string, string>();
    const uniquePrisma = {
      pairingToken: {
        create: async ({ data }: { data: Record<string, unknown> }) => {
          rows.set(String(data.token), { ...data });
          return data;
        },
        findUnique: async ({ where }: { where: { token: string } }) => {
          const r = rows.get(where.token);
          return r === undefined ? null : { ...r };
        },
        findFirst: async ({ where }: { where: Record<string, unknown> }) => {
          for (const row of rows.values()) {
            if (where.share_short_code !== undefined && row.share_short_code === where.share_short_code) {
              return { ...row };
            }
          }
          return null;
        },
        updateMany: async ({
          where,
          data,
        }: {
          where: Record<string, unknown>;
          data: Record<string, unknown>;
        }) => {
          let count = 0;
          for (const row of rows.values()) {
            if (where.token !== undefined && row.token !== where.token) continue;
            if (where.finished_at === null && row.finished_at !== null) continue;
            const expCond = where.expires_at as { gt?: Date } | undefined;
            if (expCond?.gt !== undefined && !(row.expires_at as Date > expCond.gt)) continue;
            if (where.share_short_code === null && row.share_short_code !== null) continue;
            const scNotNull = where.share_short_code as { not?: null } | undefined;
            if (scNotNull?.not === null && row.share_short_code === null) continue;

            if (typeof data.share_short_code === "string") {
              const existingOwner = uniqueIndex.get(data.share_short_code);
              if (existingOwner !== undefined && existingOwner !== row.token) {
                throw Object.assign(new Error("Unique constraint failed on share_short_code"), {
                  code: "P2002",
                  meta: { code: "23505" },
                });
              }
              uniqueIndex.set(data.share_short_code, String(row.token));
            }
            Object.assign(row, data);
            count += 1;
          }
          return { count };
        },
      },
    } as unknown as ApiPrismaClient;

    const prismaStore = new PrismaPairingTokenStore(uniquePrisma);
    // Both concurrent callers receive the same colliding code first, then distinct fallback codes.
    const scriptedCodes = ["Collide001", "Collide001", "Unique0002", "Unique0003"];
    let codeCursor = 0;
    const concurrentDeps = {
      ...buildInMemoryDeps({ sessionSecret: "test-secret", now: () => clock }),
      pairingTokenStore: prismaStore,
    };
    const concurrentApp = await buildServer({
      deps: concurrentDeps,
      installBaseUrl: "https://trustysquire.ai/install",
      generateShareShortCode: () => scriptedCodes[codeCursor++] ?? `Fallback${codeCursor}`,
    });

    try {
      const [initA, initB] = await Promise.all([
        concurrentApp.inject({
          method: "POST",
          url: "/v1/mcp/install/initiate",
          headers: JSON_HEADERS,
          payload: { agent_identity: "claude-code" },
        }),
        concurrentApp.inject({
          method: "POST",
          url: "/v1/mcp/install/initiate",
          headers: JSON_HEADERS,
          payload: { agent_identity: "codex" },
        }),
      ]);
      const a = initA.json() as { setup_code: string; handoff_capability: string };
      const b = initB.json() as { setup_code: string; handoff_capability: string };

      const [resA, resB] = await Promise.all([
        concurrentApp.inject({
          method: "POST",
          url: `/v1/mcp/install/${encodeURIComponent(a.setup_code)}/share-url`,
          headers: { ...JSON_HEADERS, [HANDOFF_CAPABILITY_HEADER]: a.handoff_capability },
          payload: { upstream_url: UPSTREAM_1 },
        }),
        concurrentApp.inject({
          method: "POST",
          url: `/v1/mcp/install/${encodeURIComponent(b.setup_code)}/share-url`,
          headers: { ...JSON_HEADERS, [HANDOFF_CAPABILITY_HEADER]: b.handoff_capability },
          payload: { upstream_url: UPSTREAM_2 },
        }),
      ]);

      expect(resA.statusCode).toBe(200);
      expect(resB.statusCode).toBe(200);
      const bodyA = resA.json() as { short_code: string };
      const bodyB = resB.json() as { short_code: string };
      expect(bodyA.short_code).not.toBe(bodyB.short_code);
      expect(new Set([bodyA.short_code, bodyB.short_code])).toEqual(
        new Set(["Collide001", "Unique0002"]),
      );

      // Verify both short links redirect to their own distinct ceremonies.
      const redirA = await concurrentApp.inject({ method: "GET", url: `/c/${bodyA.short_code}` });
      const redirB = await concurrentApp.inject({ method: "GET", url: `/c/${bodyB.short_code}` });
      expect(redirA.statusCode).toBe(303);
      expect(redirB.statusCode).toBe(303);
      expect(redirA.headers.location).toBe(UPSTREAM_1);
      expect(redirB.headers.location).toBe(UPSTREAM_2);
    } finally {
      await concurrentApp.close();
    }
  });

  it("ensurePairingShareShortCodeIndex creates a concurrent partial unique index and clears duplicates on 23505", async () => {
    const executedSql: string[] = [];
    let indexExists = false;
    let failFirstCreateWith23505 = true;
    const fakePrisma = {
      $queryRaw: async () =>
        indexExists
          ? [{ indisvalid: true, indisready: true, indisunique: true }]
          : [],
      $executeRawUnsafe: async (sql: string) => {
        executedSql.push(sql);
        if (sql.startsWith("CREATE UNIQUE INDEX CONCURRENTLY")) {
          if (failFirstCreateWith23505) {
            failFirstCreateWith23505 = false;
            throw Object.assign(new Error("duplicate key value violates unique constraint"), {
              code: "23505",
            });
          }
          indexExists = true;
          return 0;
        }
        if (sql.includes('UPDATE "PairingToken"')) {
          return 1;
        }
        return 0;
      },
    } as unknown as ApiPrismaClient;

    const rollout = await rolloutPairingShareShortCodeIndex(fakePrisma);
    expect(rollout).toEqual({ duplicatesCleared: 1, index: "created" });
    expect(
      executedSql.some(
        (sql) =>
          sql.includes(`CREATE UNIQUE INDEX CONCURRENTLY "${PAIRING_SHARE_SHORT_CODE_INDEX}"`) &&
          sql.includes('WHERE "share_short_code" IS NOT NULL'),
      ),
    ).toBe(true);

    // Second run is a no-op when the valid unique index is already present.
    await expect(ensurePairingShareShortCodeIndex(fakePrisma)).resolves.toBe("already_present");
  });
});
