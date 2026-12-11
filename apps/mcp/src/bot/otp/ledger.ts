import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type Database from "better-sqlite3";
import { loadBetterSqlite3 } from "../sqlite-native.js";
import type {
  OtpConsumptionLedger,
  OtpConsumptionRecord,
  OtpLedgerClaimInput,
  OtpLedgerEntryStatus,
} from "./types.js";

/** Compute a SHA-256 hex digest of an OTP code so plaintext digits are never persisted. */
export function hashOtpCode(code: string): string {
  return createHash("sha256").update(code, "utf8").digest("hex");
}

function ledgerKey(messageRowId: number, codeHash: string): string {
  return `${String(messageRowId)}:${codeHash}`;
}

const DEFAULT_MAX_MEMORY_ENTRIES = 10_000;
const DEFAULT_RETENTION_MS = 24 * 60 * 60 * 1000;

/**
 * Active `SqliteOtpLedger` handles within the current OS process. Used during
 * startup recovery so opening a second handle in the same process never clears
 * a live reservation held by another handle in this process.
 */
const LIVE_SQLITE_LEDGER_INSTANCES = new Set<string>();

/**
 * In-memory single-use OTP consumption ledger keyed by `(messageRowId, sha256(code))`.
 * Supports atomic `reserve` -> `markDelivering` -> `commit` / `release`
 * transitions and tracks the replay protection horizon so pruned entries can
 * never be replayed. Never stores plaintext OTP digits.
 */
export class InMemoryOtpLedger implements OtpConsumptionLedger {
  private readonly entries = new Map<string, OtpConsumptionRecord>();
  private readonly maxEntries: number;
  private readonly retentionMs: number;
  private readonly now: () => number;
  private evictedUpToMs = 0;

  constructor(options?: {
    readonly maxEntries?: number;
    readonly retentionMs?: number;
    readonly now?: () => number;
  }) {
    this.maxEntries = Math.max(1, options?.maxEntries ?? DEFAULT_MAX_MEMORY_ENTRIES);
    this.retentionMs = Math.max(1_000, options?.retentionMs ?? DEFAULT_RETENTION_MS);
    this.now = options?.now ?? (() => Date.now());
  }

  private prune(currentMs: number): void {
    const cutoff = currentMs - this.retentionMs;
    for (const [key, record] of this.entries) {
      // Never evict an active in-flight reservation by age.
      if (record.status === "consumed" && record.consumedAtMs < cutoff) {
        if (record.consumedAtMs > this.evictedUpToMs) {
          this.evictedUpToMs = record.consumedAtMs;
        }
        this.entries.delete(key);
      }
    }
    while (this.entries.size > this.maxEntries) {
      let evictKey: string | undefined;
      let evictRecord: OtpConsumptionRecord | undefined;
      for (const [key, record] of this.entries) {
        if (record.status === "consumed") {
          evictKey = key;
          evictRecord = record;
          break;
        }
      }
      if (evictKey === undefined || evictRecord === undefined) break;
      if (evictRecord.consumedAtMs > this.evictedUpToMs) {
        this.evictedUpToMs = evictRecord.consumedAtMs;
      }
      this.entries.delete(evictKey);
    }
  }

  getReplayHorizonMs(nowMs: number): number {
    return Math.max(0, nowMs - this.retentionMs, this.evictedUpToMs);
  }

  isConsumed(messageRowId: number, code: string): boolean {
    const codeHash = hashOtpCode(code);
    return this.entries.has(ledgerKey(messageRowId, codeHash));
  }

  private claim(entry: OtpLedgerClaimInput, status: OtpLedgerEntryStatus): boolean {
    const nowMs = entry.consumedAtMs ?? this.now();
    this.prune(nowMs);
    const codeHash = hashOtpCode(entry.code);
    const key = ledgerKey(entry.messageRowId, codeHash);
    if (this.entries.has(key)) {
      return false;
    }
    this.entries.set(key, {
      messageRowId: entry.messageRowId,
      codeHash,
      status,
      accountId: entry.accountId ?? null,
      service: entry.service ?? null,
      origin: entry.origin,
      consumedAtMs: nowMs,
    });
    return true;
  }

  reserve(entry: OtpLedgerClaimInput): boolean {
    return this.claim(entry, "reserved");
  }

  markDelivering(messageRowId: number, code: string): boolean {
    const codeHash = hashOtpCode(code);
    const key = ledgerKey(messageRowId, codeHash);
    const existing = this.entries.get(key);
    if (existing === undefined || existing.status !== "reserved") {
      return false;
    }
    this.entries.set(key, { ...existing, status: "delivering" });
    return true;
  }

  commit(messageRowId: number, code: string): void {
    const codeHash = hashOtpCode(code);
    const key = ledgerKey(messageRowId, codeHash);
    const existing = this.entries.get(key);
    if (
      existing !== undefined &&
      (existing.status === "reserved" || existing.status === "delivering")
    ) {
      this.entries.set(key, { ...existing, status: "consumed" });
    }
  }

  release(messageRowId: number, code: string): void {
    const codeHash = hashOtpCode(code);
    const key = ledgerKey(messageRowId, codeHash);
    const existing = this.entries.get(key);
    if (
      existing !== undefined &&
      (existing.status === "reserved" || existing.status === "delivering")
    ) {
      this.entries.delete(key);
    }
  }

  markConsumed(entry: OtpLedgerClaimInput): boolean {
    return this.claim(entry, "consumed");
  }

  listRecords(): readonly OtpConsumptionRecord[] {
    return Array.from(this.entries.values());
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

/**
 * Durable SQLite-backed single-use OTP consumption ledger keyed by
 * `(message_row_id, code_hash)` so consumed SMS codes cannot be replayed
 * across broker restarts. Supports ownership-checked atomic `reserve` ->
 * `markDelivering` -> `commit` / `release` with PID- and instance-aware
 * startup recovery, and stores ONLY `sha256(code)` — never plaintext digits.
 */
export class SqliteOtpLedger implements OtpConsumptionLedger {
  private readonly db: Database.Database;
  private readonly ownerPid: number;
  private readonly ownerInstance: string;
  private readonly checkStmt: Database.Statement<[number, string], { found: number }>;
  private readonly insertStmt: Database.Statement<
    [number, string, string, number, string, string | null, string | null, string, number]
  >;
  private readonly deliveringStmt: Database.Statement<[number, string, number, string]>;
  private readonly commitStmt: Database.Statement<[number, string, number, string]>;
  private readonly releaseStmt: Database.Statement<[number, string, number, string]>;

  constructor(
    ledgerPath: string,
    options?: {
      readonly recoverStaleReservations?: boolean;
      readonly ownerPid?: number;
      readonly ownerInstance?: string;
    },
  ) {
    this.ownerPid = options?.ownerPid ?? process.pid;
    this.ownerInstance = options?.ownerInstance ?? randomUUID();
    if (ledgerPath !== ":memory:") {
      mkdirSync(dirname(ledgerPath), { recursive: true, mode: 0o700 });
    }
    const Sqlite = loadBetterSqlite3();
    this.db = new Sqlite(ledgerPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = NORMAL");
    this.db.pragma("busy_timeout = 1000");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS otp_consumed_ledger (
        message_row_id INTEGER NOT NULL,
        code_hash TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'consumed',
        owner_pid INTEGER,
        owner_instance TEXT,
        account_id TEXT,
        service TEXT,
        origin TEXT NOT NULL,
        consumed_at_ms INTEGER NOT NULL,
        PRIMARY KEY (message_row_id, code_hash)
      );
      CREATE INDEX IF NOT EXISTS idx_otp_consumed_at
        ON otp_consumed_ledger (consumed_at_ms);
    `);
    const columns = this.db.pragma("table_info(otp_consumed_ledger)") as Array<{ name?: string }>;
    if (!columns.some((col) => col.name === "status")) {
      this.db.exec(
        "ALTER TABLE otp_consumed_ledger ADD COLUMN status TEXT NOT NULL DEFAULT 'consumed'",
      );
    }
    if (!columns.some((col) => col.name === "owner_pid")) {
      this.db.exec("ALTER TABLE otp_consumed_ledger ADD COLUMN owner_pid INTEGER");
    }
    if (!columns.some((col) => col.name === "owner_instance")) {
      this.db.exec("ALTER TABLE otp_consumed_ledger ADD COLUMN owner_instance TEXT");
    }
    // Register this live handle BEFORE recovery so peer handles in the same
    // process always see active in-process reservations.
    LIVE_SQLITE_LEDGER_INSTANCES.add(this.ownerInstance);

    try {
      // Instance- and PID-aware startup recovery:
      // - Preserve entries owned by any currently open handle in this process.
      // - Preserve entries owned by another live broker process (`isPidAlive`).
      // - Promote dead `delivering` entries to `consumed` so a crash during or
      //   after `driver.type` can never replay a delivered code.
      // - Delete dead `reserved` entries that never started typing so an
      //   undelivered code is never stranded by a crash.
      if (options?.recoverStaleReservations !== false) {
        const recoverTx = this.db.transaction(() => {
          const pending = this.db
            .prepare(
              "SELECT message_row_id, code_hash, status, owner_pid, owner_instance FROM otp_consumed_ledger WHERE status IN ('reserved', 'delivering')",
            )
            .all() as Array<{
            message_row_id: number;
            code_hash: string;
            status: string;
            owner_pid: number | null;
            owner_instance: string | null;
          }>;
          const promoteStmt = this.db.prepare(
            "UPDATE otp_consumed_ledger SET status = 'consumed' WHERE message_row_id = ? AND code_hash = ? AND status = 'delivering'",
          );
          const deleteStmt = this.db.prepare(
            "DELETE FROM otp_consumed_ledger WHERE message_row_id = ? AND code_hash = ? AND status = 'reserved'",
          );
          for (const row of pending) {
            if (
              row.owner_instance !== null &&
              LIVE_SQLITE_LEDGER_INSTANCES.has(row.owner_instance)
            ) {
              continue;
            }
            if (
              row.owner_pid !== null &&
              row.owner_pid !== this.ownerPid &&
              isPidAlive(row.owner_pid)
            ) {
              continue;
            }
            if (row.status === "delivering") {
              promoteStmt.run(row.message_row_id, row.code_hash);
            } else if (row.status === "reserved") {
              deleteStmt.run(row.message_row_id, row.code_hash);
            }
          }
        });
        recoverTx();
      }

      this.checkStmt = this.db.prepare(
        "SELECT 1 AS found FROM otp_consumed_ledger WHERE message_row_id = ? AND code_hash = ? LIMIT 1",
      );
      this.insertStmt = this.db.prepare(
        `INSERT OR IGNORE INTO otp_consumed_ledger
          (message_row_id, code_hash, status, owner_pid, owner_instance, account_id, service, origin, consumed_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      this.deliveringStmt = this.db.prepare(
        `UPDATE otp_consumed_ledger
         SET status = 'delivering'
         WHERE message_row_id = ? AND code_hash = ? AND status = 'reserved'
           AND owner_pid = ? AND owner_instance = ?`,
      );
      this.commitStmt = this.db.prepare(
        `UPDATE otp_consumed_ledger
         SET status = 'consumed'
         WHERE message_row_id = ? AND code_hash = ? AND status IN ('reserved', 'delivering')
           AND owner_pid = ? AND owner_instance = ?`,
      );
      this.releaseStmt = this.db.prepare(
        `DELETE FROM otp_consumed_ledger
         WHERE message_row_id = ? AND code_hash = ? AND status IN ('reserved', 'delivering')
           AND owner_pid = ? AND owner_instance = ?`,
      );
    } catch (initErr) {
      LIVE_SQLITE_LEDGER_INSTANCES.delete(this.ownerInstance);
      if (this.db.open) {
        this.db.close();
      }
      throw initErr;
    }
  }

  getReplayHorizonMs(): number {
    // Durable SQLite ledger retains all consumed records indefinitely.
    return 0;
  }

  isConsumed(messageRowId: number, code: string): boolean {
    const codeHash = hashOtpCode(code);
    return this.checkStmt.get(messageRowId, codeHash) !== undefined;
  }

  private claim(entry: OtpLedgerClaimInput, status: OtpLedgerEntryStatus): boolean {
    const codeHash = hashOtpCode(entry.code);
    const result = this.insertStmt.run(
      entry.messageRowId,
      codeHash,
      status,
      this.ownerPid,
      this.ownerInstance,
      entry.accountId ?? null,
      entry.service ?? null,
      entry.origin,
      entry.consumedAtMs ?? Date.now(),
    );
    return result.changes > 0;
  }

  reserve(entry: OtpLedgerClaimInput): boolean {
    return this.claim(entry, "reserved");
  }

  markDelivering(messageRowId: number, code: string): boolean {
    const codeHash = hashOtpCode(code);
    const result = this.deliveringStmt.run(
      messageRowId,
      codeHash,
      this.ownerPid,
      this.ownerInstance,
    );
    return result.changes === 1;
  }

  commit(messageRowId: number, code: string): void {
    const codeHash = hashOtpCode(code);
    this.commitStmt.run(messageRowId, codeHash, this.ownerPid, this.ownerInstance);
  }

  release(messageRowId: number, code: string): void {
    const codeHash = hashOtpCode(code);
    this.releaseStmt.run(messageRowId, codeHash, this.ownerPid, this.ownerInstance);
  }

  markConsumed(entry: OtpLedgerClaimInput): boolean {
    return this.claim(entry, "consumed");
  }

  close(): void {
    LIVE_SQLITE_LEDGER_INSTANCES.delete(this.ownerInstance);
    if (this.db.open) {
      this.db.close();
    }
  }
}
