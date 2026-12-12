// Which Vouchflow signing devices belong to which account.
//
// Vouchflow enrollment runs browser → Vouchflow and never reaches our API, so
// an assertion's `device_token` claim names a signer we would otherwise have
// no way to attribute. A signed-in browser claims its enrolled device here;
// the passkey-gated approval ceremonies — which are sessionless — then refuse
// an assertion whose signer is not one of the owning account's devices.
//
// In-memory for tests/local dev; Postgres-backed when AUTH_DATABASE_URL is
// set. Same interface+both-impls-in-one-file shape as oauth-identity-store.

import { createHash } from "node:crypto";
import type { ApiPrismaClient } from "./api-prisma-client.js";

export interface VouchflowDeviceRecord {
  device_token: string;
  account_id: string;
  first_seen_at: Date;
  last_seen_at: Date;
}

export type RemoveVouchflowDeviceResult = "removed" | "not_found" | "last_device";
export type RegisterAutoClaimResult = "claimed" | "requires_explicit_enrollment";

/** Deterministic hex digest exposed to the web console in place of raw signing tokens. */
export function hashVouchflowDeviceToken(deviceToken: string): string {
  return createHash("sha256").update(deviceToken, "utf8").digest("hex");
}

// Per-(account, device) removal tombstone stored in `vouchflow_devices` so no
// schema migration is needed and removed raw tokens are never retained. The
// 256-zero pad makes every tombstone strictly longer than the 256-char API
// `device_token` limit, making collisions with real tokens impossible.
const REMOVED_TOMBSTONE_PREFIX = `revoked:${"0".repeat(256)}:`;

export function removedVouchflowDeviceTombstone(deviceIdHash: string): string {
  return `${REMOVED_TOMBSTONE_PREFIX}${deviceIdHash}`;
}

export function isRemovedVouchflowDeviceTombstone(deviceToken: string): boolean {
  return deviceToken.startsWith(REMOVED_TOMBSTONE_PREFIX);
}

function sortRecords(records: VouchflowDeviceRecord[]): VouchflowDeviceRecord[] {
  return [...records].sort((a, b) => {
    const lastDiff = b.last_seen_at.getTime() - a.last_seen_at.getTime();
    if (lastDiff !== 0) return lastDiff;
    const firstDiff = b.first_seen_at.getTime() - a.first_seen_at.getTime();
    if (firstDiff !== 0) return firstDiff;
    return a.device_token.localeCompare(b.device_token);
  });
}

export interface VouchflowDeviceStore {
  // Explicit enrollment (Settings, CardEntry, PasskeySetup): idempotent and
  // additive. Clears any prior removal tombstone for this (account, device)
  // pair so a user can explicitly re-enroll a previously removed browser.
  register(accountId: string, deviceToken: string, now: Date): Promise<void>;
  // Automatic mount-time/action claim: succeeds for first-time unseen browsers
  // and refreshes already-claimed browsers, but refuses any (account, device)
  // pair that was explicitly removed until explicit `register(...)` runs.
  registerAutoClaim(
    accountId: string,
    deviceToken: string,
    now: Date,
  ): Promise<RegisterAutoClaimResult>;
  listTokensByAccount(accountId: string): Promise<string[]>;
  listRecordsByAccount(accountId: string): Promise<VouchflowDeviceRecord[]>;
  // Atomically remove the account's matching device if and only if at least one
  // other device remains enrolled for that account, recording a per-(account,
  // device) removal tombstone so automatic claims will not silently undo it.
  removeIfNotLast(
    accountId: string,
    deviceIdHash: string,
    now?: Date,
  ): Promise<RemoveVouchflowDeviceResult>;
  // Optional per-account critical section used by in-memory stores to coordinate
  // device enrollment with zero-device auto-commits (Postgres coordinates via
  // `pg_advisory_xact_lock(hashtext('vouchflow_devices'), hashtext(accountId))`).
  withAccountLock?<T>(accountId: string, fn: () => Promise<T>): Promise<T>;
}

export class InMemoryVouchflowDeviceStore implements VouchflowDeviceStore {
  // Keyed by the same pair the table is keyed by. Account ids are ULIDs, so
  // the first colon is always the separator.
  private readonly rows = new Map<string, VouchflowDeviceRecord>();
  // Per-(account, deviceIdHash) removal tombstones.
  private readonly removed = new Set<string>();
  private readonly accountLocks = new Map<string, Promise<void>>();

  async withAccountLock<T>(accountId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.accountLocks.get(accountId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.accountLocks.set(accountId, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.accountLocks.get(accountId) === tail) {
        this.accountLocks.delete(accountId);
      }
    }
  }

  async register(accountId: string, deviceToken: string, now: Date): Promise<void> {
    await this.withAccountLock(accountId, async () => {
      const deviceIdHash = hashVouchflowDeviceToken(deviceToken);
      this.removed.delete(`${accountId}:${deviceIdHash}`);
      const key = `${accountId}:${deviceToken}`;
      const existing = this.rows.get(key);
      if (existing !== undefined) {
        existing.last_seen_at = now;
        return;
      }
      this.rows.set(key, {
        device_token: deviceToken,
        account_id: accountId,
        first_seen_at: now,
        last_seen_at: now,
      });
    });
  }

  async registerAutoClaim(
    accountId: string,
    deviceToken: string,
    now: Date,
  ): Promise<RegisterAutoClaimResult> {
    return await this.withAccountLock(accountId, async () => {
      const deviceIdHash = hashVouchflowDeviceToken(deviceToken);
      if (this.removed.has(`${accountId}:${deviceIdHash}`)) {
        return "requires_explicit_enrollment";
      }
      const key = `${accountId}:${deviceToken}`;
      const existing = this.rows.get(key);
      if (existing !== undefined) {
        existing.last_seen_at = now;
        return "claimed";
      }
      this.rows.set(key, {
        device_token: deviceToken,
        account_id: accountId,
        first_seen_at: now,
        last_seen_at: now,
      });
      return "claimed";
    });
  }

  async listTokensByAccount(accountId: string): Promise<string[]> {
    return [...this.rows.values()]
      .filter((row) => row.account_id === accountId)
      .map((row) => row.device_token);
  }

  async listRecordsByAccount(accountId: string): Promise<VouchflowDeviceRecord[]> {
    const owned = [...this.rows.values()]
      .filter((row) => row.account_id === accountId)
      .map((row) => ({ ...row }));
    return sortRecords(owned);
  }

  async removeIfNotLast(
    accountId: string,
    deviceIdHash: string,
  ): Promise<RemoveVouchflowDeviceResult> {
    return await this.withAccountLock(accountId, async () => {
      const owned = [...this.rows.values()].filter((row) => row.account_id === accountId);
      const target = owned.find(
        (row) => hashVouchflowDeviceToken(row.device_token) === deviceIdHash,
      );
      if (target === undefined) return "not_found";
      if (owned.length <= 1) return "last_device";
      this.rows.delete(`${accountId}:${target.device_token}`);
      this.removed.add(`${accountId}:${deviceIdHash}`);
      return "removed";
    });
  }
}

export class PrismaVouchflowDeviceStore implements VouchflowDeviceStore {
  constructor(private readonly prisma: ApiPrismaClient) {}

  // Transaction-scoped per-account lock that serializes concurrent claims and
  // removals even when the account has zero rows in `vouchflow_devices`.
  // `IS NOT NULL` converts PostgreSQL's `void` return into a boolean Prisma can
  // deserialize cleanly.
  private async lockAccount(tx: ApiPrismaClient, accountId: string): Promise<void> {
    await tx.$queryRaw`
      SELECT pg_advisory_xact_lock(hashtext('vouchflow_devices'), hashtext(${accountId})) IS NOT NULL AS locked
    `;
  }

  async register(accountId: string, deviceToken: string, now: Date): Promise<void> {
    const tombstone = removedVouchflowDeviceTombstone(hashVouchflowDeviceToken(deviceToken));
    await this.prisma.$transaction(async (tx) => {
      await this.lockAccount(tx, accountId);
      await tx.vouchflowDevice.deleteMany({
        where: { account_id: accountId, device_token: tombstone },
      });
      await tx.vouchflowDevice.upsert({
        where: { device_token_account_id: { device_token: deviceToken, account_id: accountId } },
        create: {
          device_token: deviceToken,
          account_id: accountId,
          first_seen_at: now,
          last_seen_at: now,
        },
        update: { last_seen_at: now },
      });
    });
  }

  async registerAutoClaim(
    accountId: string,
    deviceToken: string,
    now: Date,
  ): Promise<RegisterAutoClaimResult> {
    const tombstone = removedVouchflowDeviceTombstone(hashVouchflowDeviceToken(deviceToken));
    return this.prisma.$transaction(async (tx) => {
      await this.lockAccount(tx, accountId);
      const removedRows = await tx.vouchflowDevice.findMany({
        where: { account_id: accountId, device_token: tombstone },
      });
      if (removedRows.length > 0) {
        return "requires_explicit_enrollment";
      }
      await tx.vouchflowDevice.upsert({
        where: { device_token_account_id: { device_token: deviceToken, account_id: accountId } },
        create: {
          device_token: deviceToken,
          account_id: accountId,
          first_seen_at: now,
          last_seen_at: now,
        },
        update: { last_seen_at: now },
      });
      return "claimed";
    });
  }

  async listTokensByAccount(accountId: string): Promise<string[]> {
    const rows = await this.prisma.vouchflowDevice.findMany({
      where: { account_id: accountId },
    });
    return rows
      .filter((row) => !isRemovedVouchflowDeviceTombstone(row.device_token))
      .map((row) => row.device_token);
  }

  async listRecordsByAccount(accountId: string): Promise<VouchflowDeviceRecord[]> {
    const rows = await this.prisma.vouchflowDevice.findMany({
      where: { account_id: accountId },
      orderBy: [{ last_seen_at: "desc" }, { first_seen_at: "desc" }],
    });
    return sortRecords(rows.filter((row) => !isRemovedVouchflowDeviceTombstone(row.device_token)));
  }

  async removeIfNotLast(
    accountId: string,
    deviceIdHash: string,
    now: Date = new Date(),
  ): Promise<RemoveVouchflowDeviceResult> {
    const tombstone = removedVouchflowDeviceTombstone(deviceIdHash);
    return this.prisma.$transaction(async (tx) => {
      await this.lockAccount(tx, accountId);
      const rows = await tx.vouchflowDevice.findMany({
        where: { account_id: accountId },
      });
      const activeRows = rows.filter((row) => !isRemovedVouchflowDeviceTombstone(row.device_token));
      const target = activeRows.find(
        (row) => hashVouchflowDeviceToken(row.device_token) === deviceIdHash,
      );
      if (target === undefined) return "not_found";
      if (activeRows.length <= 1) return "last_device";
      await tx.vouchflowDevice.deleteMany({
        where: { account_id: accountId, device_token: target.device_token },
      });
      await tx.vouchflowDevice.upsert({
        where: { device_token_account_id: { device_token: tombstone, account_id: accountId } },
        create: {
          device_token: tombstone,
          account_id: accountId,
          first_seen_at: now,
          last_seen_at: now,
        },
        update: { last_seen_at: now },
      });
      return "removed";
    });
  }
}
