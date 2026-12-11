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
  // Idempotent and ADDITIVE: a claim adds the (account, device) pair and never
  // takes one away. A device token identifies a browser profile, not a person,
  // so the same passkey can be claimed by every account its owner holds — and
  // a second account claiming it must not strip the first account's binding,
  // which would refuse that account's next approval for no reason a human did.
  register(accountId: string, deviceToken: string, now: Date): Promise<void>;
  // Automatic mount-time claim used by sessionless approval links: refreshes
  // an already-claimed device or claims a legacy browser only when the account
  // has no claimed devices yet. Refuses once the account already has another
  // enrolled device so removed browsers cannot silently re-enroll themselves.
  registerAutoClaim(
    accountId: string,
    deviceToken: string,
    now: Date,
  ): Promise<RegisterAutoClaimResult>;
  listTokensByAccount(accountId: string): Promise<string[]>;
  listRecordsByAccount(accountId: string): Promise<VouchflowDeviceRecord[]>;
  // Atomically remove the account's matching device if and only if at least one
  // other device remains enrolled for that account.
  removeIfNotLast(accountId: string, deviceIdHash: string): Promise<RemoveVouchflowDeviceResult>;
}

export class InMemoryVouchflowDeviceStore implements VouchflowDeviceStore {
  // Keyed by the same pair the table is keyed by. Account ids are ULIDs, so
  // the first colon is always the separator.
  private readonly rows = new Map<string, VouchflowDeviceRecord>();

  async register(accountId: string, deviceToken: string, now: Date): Promise<void> {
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
  }

  async registerAutoClaim(
    accountId: string,
    deviceToken: string,
    now: Date,
  ): Promise<RegisterAutoClaimResult> {
    const key = `${accountId}:${deviceToken}`;
    const existing = this.rows.get(key);
    if (existing !== undefined) {
      existing.last_seen_at = now;
      return "claimed";
    }
    const hasOtherDevice = [...this.rows.values()].some((row) => row.account_id === accountId);
    if (hasOtherDevice) {
      return "requires_explicit_enrollment";
    }
    this.rows.set(key, {
      device_token: deviceToken,
      account_id: accountId,
      first_seen_at: now,
      last_seen_at: now,
    });
    return "claimed";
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
    const owned = [...this.rows.values()].filter((row) => row.account_id === accountId);
    const target = owned.find((row) => hashVouchflowDeviceToken(row.device_token) === deviceIdHash);
    if (target === undefined) return "not_found";
    if (owned.length <= 1) return "last_device";
    this.rows.delete(`${accountId}:${target.device_token}`);
    return "removed";
  }
}

export class PrismaVouchflowDeviceStore implements VouchflowDeviceStore {
  constructor(private readonly prisma: ApiPrismaClient) {}

  async register(accountId: string, deviceToken: string, now: Date): Promise<void> {
    await this.prisma.vouchflowDevice.upsert({
      where: { device_token_account_id: { device_token: deviceToken, account_id: accountId } },
      create: {
        device_token: deviceToken,
        account_id: accountId,
        first_seen_at: now,
        last_seen_at: now,
      },
      update: { last_seen_at: now },
    });
  }

  async registerAutoClaim(
    accountId: string,
    deviceToken: string,
    now: Date,
  ): Promise<RegisterAutoClaimResult> {
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<VouchflowDeviceRecord[]>`
        SELECT device_token, account_id, first_seen_at, last_seen_at
        FROM vouchflow_devices
        WHERE account_id = ${accountId}
        FOR UPDATE
      `;
      const existing = rows.find((row) => row.device_token === deviceToken);
      if (existing === undefined && rows.length > 0) {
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
    return rows.map((row) => row.device_token);
  }

  async listRecordsByAccount(accountId: string): Promise<VouchflowDeviceRecord[]> {
    const rows = await this.prisma.vouchflowDevice.findMany({
      where: { account_id: accountId },
      orderBy: [{ last_seen_at: "desc" }, { first_seen_at: "desc" }],
    });
    return sortRecords(rows);
  }

  async removeIfNotLast(
    accountId: string,
    deviceIdHash: string,
  ): Promise<RemoveVouchflowDeviceResult> {
    return this.prisma.$transaction(async (tx) => {
      // Lock all device rows belonging to this account so concurrent DELETE
      // requests serialize and cannot race an account down to zero devices.
      const rows = await tx.$queryRaw<VouchflowDeviceRecord[]>`
        SELECT device_token, account_id, first_seen_at, last_seen_at
        FROM vouchflow_devices
        WHERE account_id = ${accountId}
        FOR UPDATE
      `;
      const target = rows.find(
        (row) => hashVouchflowDeviceToken(row.device_token) === deviceIdHash,
      );
      if (target === undefined) return "not_found";
      if (rows.length <= 1) return "last_device";
      await tx.vouchflowDevice.deleteMany({
        where: { account_id: accountId, device_token: target.device_token },
      });
      return "removed";
    });
  }
}
