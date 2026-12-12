// Encrypted local cookie journal & 30-second flush hold for warm Chrome profiles.
//
// Why this exists:
// 1. Chrome drops session-only cookies (no Expires/Max-Age — common on SSO
//    providers and banks) across process restarts when `session.restore_on_startup`
//    is unset. Persistent cookies remain owned by Chrome's own SQLite Cookies DB
//    so a logout/clear in Chrome is never resurrected by a stale journal.
// 2. Chrome batches SQLite cookie writes roughly every 30 seconds, so a crash,
//    idle teardown, or SIGINT -> SIGKILL right after a human finishes logging in
//    can wipe freshly earned cookies.
//
// On every human handback (and graceful broker Chrome shutdown), we snapshot
// session-only cookies via CDP `Storage.getCookies` into an AES-256-GCM
// encrypted file beside the profile (mode 0600, atomic rename, local key —
// never exported off-machine). An empty session-cookie snapshot replaces the
// journal so logged-out sessions stay cleared. On the next Chrome launch for
// that profile, we restore only those session-only cookies via `Storage.setCookies`.

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CdpCookie } from "./driver/squirewright/driver.js";

export const COOKIE_FLUSH_HOLD_MS = 30_000;
const JOURNAL_KEY_FILENAME = ".squire-cookie-journal.key";
const JOURNAL_DATA_FILENAME = ".squire-cookie-journal.enc";
const FLUSH_HOLD_FILENAME = ".squire-cookie-flush-hold";
const JOURNAL_VERSION = 1;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;

export interface CookieJournalSnapshot {
  readonly version: number;
  readonly savedAt: string;
  readonly cookies: readonly CdpCookie[];
}

/**
 * True when a CDP cookie is session-scoped (dropped by Chrome on process exit).
 * Persistent cookies are owned by Chrome's own SQLite DB and must NOT be
 * replayed from the journal so logouts and cookie clears are respected.
 */
export function isSessionOnlyCookie(cookie: CdpCookie): boolean {
  if (cookie.session === true) return true;
  if (cookie.expires === undefined || !Number.isFinite(cookie.expires) || cookie.expires <= 0) {
    return true;
  }
  return false;
}

function loadOrCreateProfileKey(profileDir: string): Buffer {
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  const keyPath = join(profileDir, JOURNAL_KEY_FILENAME);
  if (existsSync(keyPath)) {
    const existing = readFileSync(keyPath);
    if (existing.length === 32) {
      return existing;
    }
  }
  const key = randomBytes(32);
  const tmpPath = `${keyPath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  writeFileSync(tmpPath, key, { mode: 0o600 });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, keyPath);
  return key;
}

/**
 * Encrypt and atomically persist a profile's session-only cookie snapshot to
 * disk (mode 0600). Always overwrites the journal even when the filtered list
 * is empty so clearing/logging out removes previously journaled session cookies.
 */
export function saveCookieJournal(
  profileDir: string,
  cookies: readonly CdpCookie[],
  now: Date = new Date(),
): void {
  const sessionCookies = cookies.filter(isSessionOnlyCookie);
  const key = loadOrCreateProfileKey(profileDir);
  const iv = randomBytes(IV_BYTES);
  const payload: CookieJournalSnapshot = {
    version: JOURNAL_VERSION,
    savedAt: now.toISOString(),
    cookies: sessionCookies,
  };
  const aad = Buffer.from(`squire-cookie-journal:v${JOURNAL_VERSION}`, "utf8");
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();

  const header = Buffer.from([JOURNAL_VERSION]);
  const out = Buffer.concat([header, iv, authTag, ciphertext]);

  const dataPath = join(profileDir, JOURNAL_DATA_FILENAME);
  const tmpPath = `${dataPath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  writeFileSync(tmpPath, out, { mode: 0o600 });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, dataPath);
}

/**
 * Decrypt and verify a profile's encrypted cookie journal, returning only
 * session-only cookies (defense in depth against older journal snapshots).
 * Returns `null` if absent, corrupt, or tampered (fail-safe).
 */
export function loadCookieJournal(profileDir: string): CookieJournalSnapshot | null {
  const keyPath = join(profileDir, JOURNAL_KEY_FILENAME);
  const dataPath = join(profileDir, JOURNAL_DATA_FILENAME);
  if (!existsSync(keyPath) || !existsSync(dataPath)) return null;
  try {
    const key = readFileSync(keyPath);
    if (key.length !== 32) return null;
    const raw = readFileSync(dataPath);
    if (raw.length < 1 + IV_BYTES + AUTH_TAG_BYTES + 2) return null;
    const version = raw[0]!;
    if (version !== JOURNAL_VERSION) return null;
    const iv = raw.subarray(1, 1 + IV_BYTES);
    const authTag = raw.subarray(1 + IV_BYTES, 1 + IV_BYTES + AUTH_TAG_BYTES);
    const ciphertext = raw.subarray(1 + IV_BYTES + AUTH_TAG_BYTES);

    const aad = Buffer.from(`squire-cookie-journal:v${JOURNAL_VERSION}`, "utf8");
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(authTag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    const parsed = JSON.parse(plaintext) as Partial<CookieJournalSnapshot>;
    if (parsed.version !== JOURNAL_VERSION || !Array.isArray(parsed.cookies)) {
      return null;
    }
    return {
      version: JOURNAL_VERSION,
      savedAt: typeof parsed.savedAt === "string" ? parsed.savedAt : "",
      cookies: (parsed.cookies as CdpCookie[]).filter(isSessionOnlyCookie),
    };
  } catch {
    return null;
  }
}

/**
 * Persist a profile-local flush-hold deadline file (mode 0600) so out-of-process
 * orphan reapers and restart paths also defer SIGKILL during Chrome's cookie
 * SQLite flush window.
 */
export function writeCookieFlushHold(
  profileDir: string,
  holdMs: number = COOKIE_FLUSH_HOLD_MS,
  nowMs: number = Date.now(),
): void {
  try {
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    const holdPath = join(profileDir, FLUSH_HOLD_FILENAME);
    const tmpPath = `${holdPath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
    const holdUntilMs = nowMs + Math.max(0, holdMs);
    writeFileSync(tmpPath, JSON.stringify({ holdUntilMs }), { mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, holdPath);
  } catch {
    // Best-effort marker write.
  }
}

/**
 * Read any persisted flush-hold remaining duration (ms) for `profileDir`,
 * clamped to `COOKIE_FLUSH_HOLD_MS` so a corrupt future timestamp cannot stall
 * shutdown indefinitely.
 */
export function readCookieFlushHoldRemainingMs(
  profileDir: string,
  nowMs: number = Date.now(),
  maxHoldMs: number = COOKIE_FLUSH_HOLD_MS,
): number {
  const holdPath = join(profileDir, FLUSH_HOLD_FILENAME);
  if (!existsSync(holdPath)) return 0;
  try {
    const raw = JSON.parse(readFileSync(holdPath, "utf8")) as { holdUntilMs?: unknown };
    if (typeof raw.holdUntilMs !== "number" || !Number.isFinite(raw.holdUntilMs)) return 0;
    return Math.max(0, Math.min(maxHoldMs, raw.holdUntilMs - nowMs));
  } catch {
    return 0;
  }
}

/**
 * Tracks recent human handbacks per profile so the broker avoids premature
 * idle shutdown or aggressive `SIGKILL` during Chrome's ~30s cookie flush window.
 */
export class CookieFlushHoldTracker {
  private readonly holdMs: number;
  private readonly now: () => number;
  private readonly holdUntilByProfile = new Map<string, number>();
  private globalHoldUntilMs = 0;

  constructor(options: { readonly holdMs?: number; readonly now?: () => number } = {}) {
    this.holdMs = Math.max(0, options.holdMs ?? COOKIE_FLUSH_HOLD_MS);
    this.now = options.now ?? (() => Date.now());
  }

  markHandback(profileDir?: string): void {
    const nowMs = this.now();
    const until = nowMs + this.holdMs;
    this.globalHoldUntilMs = Math.max(this.globalHoldUntilMs, until);
    if (profileDir !== undefined && profileDir.length > 0) {
      this.holdUntilByProfile.set(profileDir, until);
      writeCookieFlushHold(profileDir, this.holdMs, nowMs);
    }
  }

  remainingHoldMs(profileDir?: string): number {
    const nowMs = this.now();
    let until =
      profileDir !== undefined && profileDir.length > 0
        ? (this.holdUntilByProfile.get(profileDir) ?? 0)
        : this.globalHoldUntilMs;
    if (profileDir !== undefined && profileDir.length > 0) {
      const diskRemaining = readCookieFlushHoldRemainingMs(profileDir, nowMs, this.holdMs);
      until = Math.max(until, nowMs + diskRemaining);
    }
    return Math.max(0, until - nowMs);
  }

  isHoldActive(profileDir?: string): boolean {
    return this.remainingHoldMs(profileDir) > 0;
  }

  /** Effective graceful SIGINT timeout extended while a recent handback flush hold is active. */
  effectiveGracefulQuitTimeoutMs(baseTimeoutMs = 3_000, profileDir?: string): number {
    return Math.max(baseTimeoutMs, this.remainingHoldMs(profileDir));
  }
}
