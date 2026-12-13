// Release-command migration for PairingToken.share_short_code DB uniqueness.
//
// `apps/api/fly.toml` runs flag-less `prisma db push`, which refuses to add a
// `@unique` constraint on an existing table without `--accept-data-loss`.
// Following the same pattern as `ensureActiveCredentialSlotIndex`, this script
// creates a partial unique index concurrently right after `prisma db push` so
// Postgres enforces short-code uniqueness atomically across concurrent writers.

import process from "node:process";
import { getApiPrismaClient, type ApiPrismaClient } from "../services/api-prisma-client.js";

export const PAIRING_SHARE_SHORT_CODE_INDEX = "PairingToken_share_short_code_key";

interface IndexState {
  indisvalid: boolean;
  indisready: boolean;
  indisunique: boolean;
}

function isUniqueIndexBuildConflict(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; meta?: { code?: unknown } };
  return candidate.code === "23505" || candidate.meta?.code === "23505";
}

async function pairingShareIndexState(prisma: ApiPrismaClient): Promise<IndexState | null> {
  const rows = await prisma.$queryRaw<IndexState[]>`
    SELECT index_state.indisvalid, index_state.indisready, index_state.indisunique
    FROM pg_class AS index_class
    JOIN pg_index AS index_state ON index_state.indexrelid = index_class.oid
    WHERE index_class.relname = ${PAIRING_SHARE_SHORT_CODE_INDEX}
      AND pg_table_is_visible(index_class.oid)
    LIMIT 1
  `;
  return rows[0] ?? null;
}

export async function clearDuplicateShareShortCodes(prisma: ApiPrismaClient): Promise<number> {
  // Keep the most recent row per duplicate short code (if any existed prior to
  // the unique index) and clear older conflicting codes so index build succeeds.
  return await prisma.$executeRawUnsafe(
    `WITH ranked AS (` +
      ` SELECT "token", ROW_NUMBER() OVER (` +
      `   PARTITION BY "share_short_code" ORDER BY "created_at" DESC, "token" DESC` +
      ` ) AS rn` +
      ` FROM "PairingToken"` +
      ` WHERE "share_short_code" IS NOT NULL` +
      `) ` +
      `UPDATE "PairingToken" AS pt ` +
      `SET "share_short_code" = NULL, "share_upstream_url" = NULL ` +
      `FROM ranked ` +
      `WHERE pt."token" = ranked."token" AND ranked.rn > 1`,
  );
}

export async function ensurePairingShareShortCodeIndex(
  prisma: ApiPrismaClient,
): Promise<"created" | "already_present"> {
  const state = await pairingShareIndexState(prisma);
  if (state?.indisvalid && state.indisready && state.indisunique) {
    return "already_present";
  }
  if (state !== null) {
    await prisma.$executeRawUnsafe(
      `DROP INDEX CONCURRENTLY IF EXISTS "${PAIRING_SHARE_SHORT_CODE_INDEX}"`,
    );
  }
  try {
    await prisma.$executeRawUnsafe(
      `CREATE UNIQUE INDEX CONCURRENTLY "${PAIRING_SHARE_SHORT_CODE_INDEX}" ` +
        `ON "PairingToken" ("share_short_code") ` +
        `WHERE "share_short_code" IS NOT NULL`,
    );
  } catch (error) {
    const failed = await pairingShareIndexState(prisma);
    if (failed !== null && (!failed.indisvalid || !failed.indisready)) {
      await prisma.$executeRawUnsafe(
        `DROP INDEX CONCURRENTLY IF EXISTS "${PAIRING_SHARE_SHORT_CODE_INDEX}"`,
      );
    }
    throw error;
  }
  const created = await pairingShareIndexState(prisma);
  if (!created?.indisvalid || !created.indisready || !created.indisunique) {
    throw new Error("pairing share_short_code unique index was not created successfully");
  }
  return "created";
}

export async function rolloutPairingShareShortCodeIndex(
  prisma: ApiPrismaClient,
): Promise<{ duplicatesCleared: number; index: "created" | "already_present" }> {
  let duplicatesCleared = 0;
  let lastConflict: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const index = await ensurePairingShareShortCodeIndex(prisma);
      return { duplicatesCleared, index };
    } catch (error) {
      if (!isUniqueIndexBuildConflict(error)) throw error;
      lastConflict = error;
      duplicatesCleared += await clearDuplicateShareShortCodes(prisma);
    }
  }
  throw lastConflict;
}

export async function main(): Promise<void> {
  const databaseUrl = process.env.AUTH_DATABASE_URL;
  if (databaseUrl === undefined || databaseUrl.length === 0) {
    console.error("[pairing-share-index] AUTH_DATABASE_URL is not set; refusing to run.");
    process.exit(2);
  }
  const prisma = getApiPrismaClient(databaseUrl);
  const result = await rolloutPairingShareShortCodeIndex(prisma);
  console.warn(
    `[pairing-share-index] done. index=${result.index} duplicates_cleared=${result.duplicatesCleared}`,
  );
}
