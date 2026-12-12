// Encrypted local cookie journal & 30-second flush hold for warm Chrome profiles.
//
// Why this exists:
// 1. Chrome drops session-only cookies (no Expires/Max-Age — common on SSO
//    providers and banks) across process restarts when `session.restore_on_startup`
//    is unset.
// 2. Chrome batches SQLite cookie writes roughly every 30 seconds, so a crash or
//    SIGINT -> SIGKILL teardown right after a human finishes logging in can wipe
//    freshly earned cookies.
//
// On every human handback (and graceful broker Chrome shutdown), we snapshot
// cookies via CDP `Storage.getCookies` into an AES-256-GCM encrypted file
// beside the profile (mode 0600, atomic rename, machine/profile-local key —
// never exported off-machine). On the next Chrome launch for that profile, we
// restore those cookies via CDP `Storage.setCookies` before admitting sessions.

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CdpCookie } from "./driver/squirewright/driver.js";

export const COOKIE_FLUSH_HOLD_MS = 30_000;
const JOURNAL_KEY_FILENAME = ".squire-cookie-journal.key";
const JOURNAL_DATA_FILENAME = ".squire-cookie-journal.enc";
const JOURNAL_VERSION = 1;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;

export interface CookieJournalSnapshot {
  readonly version: number;
  readonly savedAt: string;
  readonly cookies: readonly CdpCookie[];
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
 * Encrypt and atomically persist a profile's cookie snapshot to disk (mode 0600).
 * Preserves both persistent and session-only cookies (no `expires`).
 */
export function saveCookieJournal(
  profileDir: string,
  cookies: readonly CdpCookie[],
  now: Date = new Date(),
): void {
  const key = loadOrCreateProfileKey(profileDir);
  const iv = randomBytes(IV_BYTES);
  const payload: CookieJournalSnapshot = {
    version: JOURNAL_VERSION,
    savedAt: now.toISOString(),
    cookies,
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
 * Decrypt and verify a profile's encrypted cookie journal.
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
      cookies: parsed.cookies as CdpCookie[],
    };
  } catch {
    return null;
  }
}

/**
 * Tracks recent human handbacks per profile so the broker avoids premature
 * idle shutdown or aggressive `SIGKILL` during Chrome's ~30s cookie flush window.
 */
export class CookieFlushHoldTracker {
  private readonly holdMs: number;
  private readonly now: () => number;
  private lastHandbackAtMs: number | null = null;

  constructor(options: { readonly holdMs?: number; readonly now?: () => number } = {}) {
    this.holdMs = Math.max(0, options.holdMs ?? COOKIE_FLUSH_HOLD_MS);
    this.now = options.now ?? (() => Date.now());
  }

  markHandback(): void {
    this.lastHandbackAtMs = this.now();
  }

  remainingHoldMs(): number {
    if (this.lastHandbackAtMs === null) return 0;
    const elapsed = this.now() - this.lastHandbackAtMs;
    return Math.max(0, this.holdMs - elapsed);
  }

  isHoldActive(): boolean {
    return this.remainingHoldMs() > 0;
  }

  /** Effective graceful SIGINT timeout extended while a recent handback flush hold is active. */
  effectiveGracefulQuitTimeoutMs(baseTimeoutMs = 3_000): number {
    return Math.max(baseTimeoutMs, this.remainingHoldMs());
  }
}
