import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type Database from "better-sqlite3";
import { loadBetterSqlite3 } from "../sqlite-native.js";
import type { OtpConsumptionLedger, OtpConsumptionRecord } from "./types.js";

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
 * In-memory single-use OTP consumption ledger keyed by `(messageRowId, sha256(code))`.
 * Never stores plaintext OTP digits.
 */
export class InMemoryOtpLedger implements OtpConsumptionLedger {
  private readonly entries = new Map<string, OtpConsumptionRecord>();
  private readonly maxEntries: number;
  private readonly retentionMs: number;
  private readonly now: () => number;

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
      if (record.consumedAtMs < cutoff) {
        this.entries.delete(key);
      }
    }
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
  }

  isConsumed(messageRowId: number, code: string): boolean {
    const codeHash = hashOtpCode(code);
    return this.entries.has(ledgerKey(messageRowId, codeHash));
  }

  markConsumed(entry: {
    readonly messageRowId: number;
    readonly code: string;
    readonly accountId?: string | null;
    readonly service?: string;
    readonly origin: string;
    readonly consumedAtMs?: number;
  }): boolean {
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
      accountId: entry.accountId ?? null,
      service: entry.service ?? null,
      origin: entry.origin,
      consumedAtMs: nowMs,
    });
    return true;
  }

  listRecords(): readonly OtpConsumptionRecord[] {
    return Array.from(this.entries.values());
  }
}

/**
 * Durable SQLite-backed single-use OTP consumption ledger keyed by
 * `(message_row_id, code_hash)` so consumed SMS codes cannot be replayed
 * across broker restarts. Stores ONLY `sha256(code)` — never plaintext digits.
 */
export class SqliteOtpLedger implements OtpConsumptionLedger {
  private readonly db: Database.Database;
  private readonly checkStmt: Database.Statement<[number, string], { found: number }>;
  private readonly insertStmt: Database.Statement<
    [number, string, string | null, string | null, string, number]
  >;

  constructor(ledgerPath: string) {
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
        account_id TEXT,
        service TEXT,
        origin TEXT NOT NULL,
        consumed_at_ms INTEGER NOT NULL,
        PRIMARY KEY (message_row_id, code_hash)
      );
      CREATE INDEX IF NOT EXISTS idx_otp_consumed_at
        ON otp_consumed_ledger (consumed_at_ms);
    `);
    this.checkStmt = this.db.prepare(
      "SELECT 1 AS found FROM otp_consumed_ledger WHERE message_row_id = ? AND code_hash = ? LIMIT 1",
    );
    this.insertStmt = this.db.prepare(
      `INSERT OR IGNORE INTO otp_consumed_ledger
        (message_row_id, code_hash, account_id, service, origin, consumed_at_ms)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
  }

  isConsumed(messageRowId: number, code: string): boolean {
    const codeHash = hashOtpCode(code);
    return this.checkStmt.get(messageRowId, codeHash) !== undefined;
  }

  markConsumed(entry: {
    readonly messageRowId: number;
    readonly code: string;
    readonly accountId?: string | null;
    readonly service?: string;
    readonly origin: string;
    readonly consumedAtMs?: number;
  }): boolean {
    const codeHash = hashOtpCode(entry.code);
    const result = this.insertStmt.run(
      entry.messageRowId,
      codeHash,
      entry.accountId ?? null,
      entry.service ?? null,
      entry.origin,
      entry.consumedAtMs ?? Date.now(),
    );
    return result.changes > 0;
  }

  close(): void {
    if (this.db.open) {
      this.db.close();
    }
  }
}
