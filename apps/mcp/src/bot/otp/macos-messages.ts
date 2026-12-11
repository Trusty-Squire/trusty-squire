import { accessSync, constants as fsConstants } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getDomain } from "tldts";
import type Database from "better-sqlite3";
import { BrokerRefusal } from "../broker/refusal.js";
import { loadBetterSqlite3 } from "../sqlite-native.js";
import {
  extractOtpFromMessageText,
  normalizeAppleCoreDataTimestampMs,
  resolveMessageText,
  toAppleCoreDataNanoseconds,
  toAppleCoreDataSeconds,
} from "./code-extractor.js";
import { InMemoryOtpLedger, SqliteOtpLedger } from "./ledger.js";
import {
  MacOsMessagesOtpError,
  type AmbiguousOtpCandidate,
  type MacOsMessagesOtpConfig,
  type MacOsMessagesOtpMatch,
  type MacOsMessagesOtpRequest,
  type OtpConsumptionLedger,
} from "./types.js";

export const MACOS_MESSAGES_OTP_OPT_IN_ENV = "TRUSTY_SQUIRE_MACOS_MESSAGES_OTP";
export const MACOS_MESSAGES_OTP_DB_PATH_ENV = "TRUSTY_SQUIRE_MACOS_MESSAGES_DB_PATH";

const FULL_DISK_ACCESS_REMEDIATION =
  "Grant Full Disk Access in macOS System Settings > Privacy & Security > Full Disk Access to the terminal or Trusty Squire broker process, and verify ~/Library/Messages/chat.db exists.";

const CHANNEL_ALIAS_SOURCE_IDS = new Set(["macos_messages", "messages", "imessage", "sms"]);

const GENERIC_HOST_LABELS = new Set([
  "www",
  "login",
  "auth",
  "signin",
  "sign-in",
  "sso",
  "accounts",
  "account",
  "app",
  "id",
  "my",
  "portal",
  "m",
  "web",
  "api",
  "secure",
  "verify",
]);

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_POLL_INTERVAL_MS = 250;
const DEFAULT_MAX_BUSY_RETRIES = 6;
const DEFAULT_BUSY_RETRY_BUDGET_MS = 1_500;
const DEFAULT_BUSY_RETRY_BASE_MS = 25;
const DEFAULT_CHALLENGE_LOOKBACK_MS = 60_000;

export function isMacOsMessagesOtpEnvEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[MACOS_MESSAGES_OTP_OPT_IN_ENV]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

export function defaultMacOsMessagesDbPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[MACOS_MESSAGES_OTP_DB_PATH_ENV]?.trim();
  if (override !== undefined && override.length > 0) {
    return override;
  }
  return join(homedir(), "Library", "Messages", "chat.db");
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) {
    return Promise.reject(new BrokerRefusal("cancelled", "OTP lookup cancelled"));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new BrokerRefusal("cancelled", "OTP lookup cancelled"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function errorCodeOf(err: unknown): string {
  if (err !== null && typeof err === "object" && "code" in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return "";
}

function errorMessageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function isSqliteBusyError(err: unknown): boolean {
  const code = errorCodeOf(err).toUpperCase();
  if (code.startsWith("SQLITE_BUSY") || code.startsWith("SQLITE_LOCKED")) {
    return true;
  }
  const msg = errorMessageOf(err);
  return /SQLITE_BUSY|SQLITE_LOCKED|database (?:is|table is) locked/i.test(msg);
}

export function isMessagesPermissionError(err: unknown): boolean {
  const code = errorCodeOf(err).toUpperCase();
  if (
    code === "EPERM" ||
    code === "EACCES" ||
    code === "ENOENT" ||
    code === "ENOTDIR" ||
    code === "SQLITE_CANTOPEN" ||
    code === "SQLITE_PERM" ||
    code === "SQLITE_AUTH" ||
    code === "SQLITE_READONLY"
  ) {
    return true;
  }
  const msg = errorMessageOf(err);
  return /EPERM|EACCES|ENOENT|SQLITE_CANTOPEN|SQLITE_PERM|unable to open database file|permission denied|operation not permitted/i.test(
    msg,
  );
}

interface RawMessageRow {
  readonly rowId: number;
  readonly guid: string | null;
  readonly text: string | null;
  readonly attributedBody: Buffer | Uint8Array | null;
  readonly rawDate: bigint | number | null;
  readonly messageService: string | null;
  readonly messageAccount: string | null;
  readonly handleId: string | null;
  readonly chatIdentifier: string | null;
  readonly chatDisplayName: string | null;
  readonly chatAccountLogin: string | null;
}

interface ParsedOriginInfo {
  readonly host: string | null;
  readonly registrableDomain: string | null;
  readonly brandStem: string | null;
}

function parseOriginInfo(origin: string): ParsedOriginInfo {
  try {
    const url = new URL(origin);
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    if (host.length === 0 || host === "localhost" || /^[\d.]+$/.test(host) || host.includes(":")) {
      return { host: host || null, registrableDomain: null, brandStem: null };
    }
    const registrableDomain = getDomain(host, { allowPrivateDomains: true })?.toLowerCase() ?? null;
    let brandStem: string | null = null;
    if (registrableDomain !== null) {
      const firstLabel = registrableDomain.split(".")[0] ?? "";
      if (firstLabel.length >= 3 && !GENERIC_HOST_LABELS.has(firstLabel)) {
        brandStem = firstLabel;
      }
    } else {
      const candidateLabel = host
        .split(".")
        .find((part) => part.length >= 3 && !GENERIC_HOST_LABELS.has(part));
      brandStem = candidateLabel ?? null;
    }
    return { host, registrableDomain, brandStem };
  } catch {
    return { host: null, registrableDomain: null, brandStem: null };
  }
}

function hasWordMatch(haystackLower: string, needleLower: string): boolean {
  if (needleLower.length === 0) return false;
  const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(needleLower)}(?:$|[^a-z0-9])`, "i");
  return re.test(haystackLower);
}

function sanitizeSenderLabel(raw: RawMessageRow, forbiddenCodes: ReadonlySet<string>): string {
  const candidates = [raw.chatDisplayName, raw.handleId, raw.chatIdentifier];
  for (const value of candidates) {
    if (typeof value !== "string") continue;
    const trimmed = value.replace(/[\r\n\t]+/g, " ").trim();
    if (trimmed.length === 0) continue;
    let safe = trimmed.slice(0, 64);
    for (const code of forbiddenCodes) {
      if (code.length >= 3 && safe.includes(code)) {
        safe = "unknown_sender";
        break;
      }
    }
    return safe;
  }
  return "unknown_sender";
}

function formatRelativeAge(ageMs: number): string {
  const seconds = Math.max(0, Math.round(ageMs / 1_000));
  if (seconds < 60) return `${String(seconds)}s ago`;
  const minutes = Math.round(seconds / 60);
  return `${String(minutes)}m ago`;
}

/**
 * Normalize a macOS Messages account column value (e.g. `E:alice@example.com`,
 * `P:+14155550100`) to its underlying identifier, ignoring opaque slot tags
 * like `p:0` or `p:1`.
 */
function normalizeMacOsAccountIdentifier(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (/^[pP]:\d+$/.test(trimmed)) return null;
  const stripped = trimmed.replace(/^[eEpP]:/, "").trim().toLowerCase();
  return stripped.length > 0 ? stripped : null;
}

const EMAIL_IN_TEXT_RE = /\b([a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})\b/gi;

function messageMismatchesBoundAccount(
  row: RawMessageRow,
  text: string,
  boundAccountIdentifiers: ReadonlySet<string>,
): boolean {
  if (boundAccountIdentifiers.size === 0) return false;

  // Check macOS `message.account` and `chat.account_login` columns when populated.
  for (const rawAccount of [row.messageAccount, row.chatAccountLogin]) {
    const normalized = normalizeMacOsAccountIdentifier(rawAccount);
    if (normalized !== null && !boundAccountIdentifiers.has(normalized)) {
      return true;
    }
  }

  // If the SMS explicitly addresses one or more email accounts, require at least
  // one of them to match a broker-verified bound account identifier.
  const mentionedEmails = Array.from(text.matchAll(EMAIL_IN_TEXT_RE)).map((m) =>
    m[1]!.toLowerCase(),
  );
  if (mentionedEmails.length > 0) {
    const anyMatches = mentionedEmails.some((email) => boundAccountIdentifiers.has(email));
    if (!anyMatches) {
      return true;
    }
  }

  return false;
}

/**
 * Strict WebOTP / Apple Associated Domains host matching:
 * - Exact host match (`@login.acme.example` matches `login.acme.example`), OR
 * - Parent domain match (`@acme.example` matches `login.acme.example`).
 *
 * Sibling hosts (`@billing.acme.example` vs `login.acme.example`) and narrower
 * subdomains (`@sub.login.acme.example` vs `login.acme.example`) are strictly
 * rejected.
 */
function webOtpDomainMatchesHost(boundDomain: string, liveHost: string): boolean {
  const bound = boundDomain.toLowerCase().replace(/\.$/, "");
  const host = liveHost.toLowerCase().replace(/\.$/, "");
  if (bound.length === 0 || host.length === 0) return false;
  return bound === host || host.endsWith(`.${bound}`);
}

interface ScoredOtpCandidate {
  readonly row: RawMessageRow;
  readonly messageId: string;
  readonly code: string;
  readonly receivedAtMs: number;
  readonly senderKey: string;
  readonly score: number;
}

function scoreCandidate(
  row: RawMessageRow,
  text: string,
  webOtpDomain: string | undefined,
  request: MacOsMessagesOtpRequest,
  originInfo: ParsedOriginInfo,
  boundAccountIdentifiers: ReadonlySet<string>,
): { excluded: boolean; score: number } {
  // 0. Broker-verified account mismatch exclusion (never grants eligibility on its own).
  if (messageMismatchesBoundAccount(row, text, boundAccountIdentifiers)) {
    return { excluded: true, score: -1000 };
  }

  const textLower = text.toLowerCase();
  const senderPieces = [row.chatDisplayName, row.handleId, row.chatIdentifier]
    .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    .map((s) => s.trim().toLowerCase());
  const senderJoined = senderPieces.join(" ");

  let score = 0;

  // 1. Explicit sourceId filter (ignores generic channel aliases like "macos_messages").
  const rawSourceId = request.sourceId?.trim();
  if (rawSourceId !== undefined && rawSourceId.length > 0) {
    const normalizedSource = rawSourceId.toLowerCase();
    if (!CHANNEL_ALIAS_SOURCE_IDS.has(normalizedSource)) {
      const msgId = `msg:${String(row.rowId)}`;
      const matchesSource =
        normalizedSource === msgId ||
        normalizedSource === String(row.rowId) ||
        (row.guid !== null && row.guid.toLowerCase() === normalizedSource) ||
        senderPieces.some((p) => p === normalizedSource || p.includes(normalizedSource));
      if (!matchesSource) {
        return { excluded: true, score: -1000 };
      }
      score += 100;
    }
  }

  // 2. WebOTP / Apple Associated Domains `@domain #code` strict host binding.
  if (webOtpDomain !== undefined) {
    if (originInfo.host === null || !webOtpDomainMatchesHost(webOtpDomain, originInfo.host)) {
      return { excluded: true, score: -1000 };
    }
    score += 80;
  }

  // 3. Target service matching (full phrase + significant tokens).
  if (request.service !== undefined && request.service.trim().length > 0) {
    const svcLower = request.service.trim().toLowerCase();
    if (hasWordMatch(textLower, svcLower) || hasWordMatch(senderJoined, svcLower)) {
      score += 50;
    } else {
      const tokens = svcLower
        .split(/[^a-z0-9]+/)
        .filter((t) => t.length >= 3 && !GENERIC_HOST_LABELS.has(t));
      if (tokens.some((t) => hasWordMatch(textLower, t) || hasWordMatch(senderJoined, t))) {
        score += 35;
      }
    }
  }

  // 4. Target origin host / registrable domain / brand stem matching.
  if (originInfo.host !== null && originInfo.registrableDomain !== null) {
    if (textLower.includes(originInfo.host) || senderJoined.includes(originInfo.host)) {
      score += 50;
    } else if (
      textLower.includes(originInfo.registrableDomain) ||
      senderJoined.includes(originInfo.registrableDomain)
    ) {
      score += 45;
    }
  }
  if (originInfo.brandStem !== null) {
    if (
      hasWordMatch(textLower, originInfo.brandStem) ||
      hasWordMatch(senderJoined, originInfo.brandStem)
    ) {
      score += 35;
    }
  }

  return { excluded: false, score };
}

function tableHasColumn(db: Database.Database, table: string, column: string): boolean {
  const rows = db.pragma(`table_info(${table})`) as Array<{ name?: string }>;
  return rows.some((row) => row.name === column);
}

/**
 * Narrow, opt-in macOS Messages (`~/Library/Messages/chat.db`) OTP helper.
 *
 * - Disabled by default (explicit opt-in required).
 * - Queries live WAL state directly via short read-only SQLite transactions
 *   (`readonly: true`, `fileMustExist: true`, `PRAGMA query_only = ON`) and
 *   closes the handle immediately after each poll.
 * - Retries transient `SQLITE_BUSY` / `SQLITE_LOCKED` within bounded retry/time
 *   budgets and never outlives the caller's absolute `timeoutMs` deadline.
 * - Enforces broker-verified `(account, service, origin, challengeStart)`
 *   binding, positive match evidence, strict timestamp cutoffs bounded to the
 *   replay-protection window, and atomic two-phase single-use reservation.
 * - Never returns SMS body text or exposes OTP digits in error taxonomy.
 */
export class MacOsMessagesOtpHelper {
  private readonly enabled: boolean;
  private readonly explicitDbPath?: string;
  private readonly platform: NodeJS.Platform;
  private readonly boundAccountId?: string;
  private readonly boundAccountIdentifiers: ReadonlySet<string>;
  private readonly ledger: OtpConsumptionLedger;
  private readonly ownsLedger: boolean;
  private readonly defaultTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly maxBusyRetries: number;
  private readonly busyRetryBudgetMs: number;
  private readonly busyRetryBaseMs: number;
  private readonly maxRowsPerPoll?: number;
  private readonly defaultChallengeLookbackMs: number;
  private readonly maxChallengeAgeMs?: number;
  private readonly onPollEmpty?: (attempt: number) => void;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly random: () => number;

  constructor(config: MacOsMessagesOtpConfig) {
    this.enabled = config.enabled === true;
    if (config.dbPath !== undefined && config.dbPath.trim().length > 0) {
      this.explicitDbPath = config.dbPath.trim();
    }
    this.platform = config.platform ?? process.platform;
    if (config.boundAccountId !== undefined && config.boundAccountId.trim().length > 0) {
      this.boundAccountId = config.boundAccountId.trim();
    }
    const normalizedIds = new Set<string>();
    for (const id of config.boundAccountIdentifiers ?? []) {
      const normalized = normalizeMacOsAccountIdentifier(id);
      if (normalized !== null) normalizedIds.add(normalized);
    }
    this.boundAccountIdentifiers = normalizedIds;
    if (config.ledger !== undefined) {
      this.ledger = config.ledger;
      this.ownsLedger = false;
    } else if (config.ledgerPath !== undefined) {
      this.ledger = new SqliteOtpLedger(config.ledgerPath);
      this.ownsLedger = true;
    } else {
      this.ledger = new InMemoryOtpLedger({
        ...(config.now !== undefined ? { now: config.now } : {}),
      });
      this.ownsLedger = true;
    }
    this.defaultTimeoutMs = Math.max(0, config.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS);
    this.pollIntervalMs = Math.max(5, config.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    this.maxBusyRetries = Math.max(0, config.maxBusyRetries ?? DEFAULT_MAX_BUSY_RETRIES);
    this.busyRetryBudgetMs = Math.max(0, config.busyRetryBudgetMs ?? DEFAULT_BUSY_RETRY_BUDGET_MS);
    this.busyRetryBaseMs = Math.max(1, config.busyRetryBaseMs ?? DEFAULT_BUSY_RETRY_BASE_MS);
    if (config.maxRowsPerPoll !== undefined) {
      this.maxRowsPerPoll = Math.max(1, config.maxRowsPerPoll);
    }
    if (config.maxChallengeAgeMs !== undefined) {
      this.maxChallengeAgeMs = Math.max(1_000, config.maxChallengeAgeMs);
    }
    const rawLookback = Math.max(0, config.defaultChallengeLookbackMs ?? DEFAULT_CHALLENGE_LOOKBACK_MS);
    this.defaultChallengeLookbackMs =
      this.maxChallengeAgeMs !== undefined
        ? Math.min(this.maxChallengeAgeMs, rawLookback)
        : rawLookback;
    if (config.onPollEmpty !== undefined) {
      this.onPollEmpty = config.onPollEmpty;
    }
    this.now = config.now ?? (() => Date.now());
    this.sleep = config.sleep ?? defaultSleep;
    this.random = config.random ?? (() => Math.random());
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  close(): void {
    if (this.ownsLedger) {
      this.ledger.close?.();
    }
  }

  /**
   * Resolve and atomically reserve a single fresh, unconsumed OTP code matching
   * the active login challenge. Plaintext `code` is returned ONLY to the
   * calling broker so it can inject directly into the target field and never
   * expose the code to JS.
   */
  async resolveOtp(request: MacOsMessagesOtpRequest): Promise<MacOsMessagesOtpMatch> {
    if (!this.enabled) {
      throw new MacOsMessagesOtpError(
        "otp_opt_in_required",
        "macOS Messages OTP reading is disabled by default. Opt in explicitly via TRUSTY_SQUIRE_MACOS_MESSAGES_OTP=1 (or broker config) before calling vault.otp.",
        {
          remediation:
            "Set TRUSTY_SQUIRE_MACOS_MESSAGES_OTP=1 on macOS and grant Full Disk Access to enable opt-in SMS verification code lookup.",
        },
      );
    }

    if (this.platform !== "darwin" && this.explicitDbPath === undefined) {
      throw new BrokerRefusal(
        "vault_otp_not_supported",
        `macOS Messages OTP is only supported on macOS (current platform: ${this.platform})`,
      );
    }

    const activeAccount = request.accountId?.trim() ?? "";
    const unknownAccountOnBoundHelper =
      this.boundAccountId !== undefined && activeAccount.length === 0;
    if (
      this.boundAccountId !== undefined &&
      activeAccount.length > 0 &&
      activeAccount !== this.boundAccountId
    ) {
      throw new MacOsMessagesOtpError(
        "permission_denied",
        "Active broker account is not authorized for this macOS Messages OTP source",
      );
    }

    const dbPath = this.explicitDbPath ?? defaultMacOsMessagesDbPath();
    const startMs = this.now();
    const minAllowedChallengeStart = Math.max(
      0,
      this.maxChallengeAgeMs !== undefined ? startMs - this.maxChallengeAgeMs : 0,
      this.ledger.getReplayHorizonMs(startMs),
    );

    let effectiveChallengeStart: number;
    if (request.challengeStart !== undefined) {
      if (request.challengeStart < minAllowedChallengeStart) {
        throw new BrokerRefusal(
          "invalid_arguments",
          `challengeStart (${new Date(request.challengeStart).toISOString()}) predates the OTP replay protection window (earliest allowed: ${new Date(minAllowedChallengeStart).toISOString()})`,
        );
      }
      effectiveChallengeStart = request.challengeStart;
    } else {
      effectiveChallengeStart = Math.max(
        minAllowedChallengeStart,
        startMs - this.defaultChallengeLookbackMs,
      );
    }

    const timeoutMs = Math.max(0, request.timeoutMs ?? this.defaultTimeoutMs);
    const pollDeadline = startMs + timeoutMs;
    const originInfo = parseOriginInfo(request.origin);
    let pollAttempt = 0;

    while (true) {
      if (request.signal?.aborted) {
        throw new BrokerRefusal("cancelled", "OTP lookup cancelled");
      }

      pollAttempt += 1;
      const rows = await this.readSnapshotWithBusyRetries(
        dbPath,
        effectiveChallengeStart,
        pollDeadline,
        request.signal,
      );

      const selection = this.selectBestCandidate(
        rows,
        request,
        originInfo,
        effectiveChallengeStart,
        this.now(),
        unknownAccountOnBoundHelper,
      );

      if (selection.kind === "matched") {
        const chosen = selection.candidate;
        const reserved = this.ledger.reserve({
          messageRowId: chosen.row.rowId,
          code: chosen.code,
          accountId: request.accountId ?? null,
          ...(request.service !== undefined ? { service: request.service } : {}),
          origin: request.origin,
          consumedAtMs: this.now(),
        });
        if (reserved) {
          const forbidden = new Set<string>([chosen.code]);
          const rowId = chosen.row.rowId;
          const code = chosen.code;
          return {
            code,
            messageId: chosen.messageId,
            messageRowId: rowId,
            senderLabel: sanitizeSenderLabel(chosen.row, forbidden),
            receivedAtMs: chosen.receivedAtMs,
            markDelivering: () => {
              this.ledger.markDelivering(rowId, code);
            },
            commit: () => {
              this.ledger.commit(rowId, code);
            },
            release: () => {
              this.ledger.release(rowId, code);
            },
          };
        }
        // Lost an exact single-use race against another concurrent caller; continue polling.
      }

      if (selection.kind === "ambiguous") {
        throw new MacOsMessagesOtpError("ambiguous_match", selection.message, {
          candidates: selection.candidates,
          remediation:
            "Specify `service` or `sourceId` in vault.otp() to select the intended sender.",
        });
      }

      this.onPollEmpty?.(pollAttempt);

      const remainingMs = pollDeadline - this.now();
      if (remainingMs <= 0) {
        throw new MacOsMessagesOtpError(
          "no_new_code",
          `No new unconsumed verification code received since ${new Date(effectiveChallengeStart).toISOString()} for ${request.service ?? originInfo.host ?? request.origin}`,
        );
      }

      await this.sleep(Math.min(this.pollIntervalMs, remainingMs), request.signal);
    }
  }

  private async readSnapshotWithBusyRetries(
    dbPath: string,
    challengeStartMs: number,
    pollDeadlineMs: number,
    signal?: AbortSignal,
  ): Promise<readonly RawMessageRow[]> {
    const busyStartMs = this.now();
    let attempt = 0;

    while (true) {
      if (signal?.aborted) {
        throw new BrokerRefusal("cancelled", "OTP lookup cancelled");
      }
      try {
        return this.queryLiveWalSnapshot(dbPath, challengeStartMs);
      } catch (err) {
        if (err instanceof MacOsMessagesOtpError || err instanceof BrokerRefusal) {
          throw err;
        }
        if (isSqliteBusyError(err)) {
          const nowMs = this.now();
          const elapsedBusyMs = nowMs - busyStartMs;
          const remainingBudgetMs = this.busyRetryBudgetMs - elapsedBusyMs;
          const remainingDeadlineMs = pollDeadlineMs - nowMs;
          const allowedWaitMs = Math.min(remainingBudgetMs, remainingDeadlineMs);

          if (attempt >= this.maxBusyRetries || allowedWaitMs <= 0) {
            throw new MacOsMessagesOtpError(
              "db_busy",
              `macOS Messages database remained busy (SQLITE_BUSY) after ${String(attempt + 1)} attempts`,
            );
          }

          const rawBackoff = Math.min(250, this.busyRetryBaseMs * Math.pow(1.6, attempt));
          const jitterFactor = 0.75 + this.random() * 0.5;
          const delayMs = Math.max(
            1,
            Math.min(Math.round(rawBackoff * jitterFactor), allowedWaitMs),
          );
          attempt += 1;
          await this.sleep(delayMs, signal);
          continue;
        }
        if (isMessagesPermissionError(err)) {
          const reason = errorCodeOf(err) || errorMessageOf(err);
          throw new MacOsMessagesOtpError(
            "permission_denied",
            `Cannot read macOS Messages database (${reason}). ${FULL_DISK_ACCESS_REMEDIATION}`,
            { remediation: FULL_DISK_ACCESS_REMEDIATION },
          );
        }
        throw new BrokerRefusal(
          "otp_read_failed",
          `Failed reading macOS Messages database: ${errorCodeOf(err) || "sqlite_error"}`,
        );
      }
    }
  }

  /**
   * Execute one short, atomic read-only SQLite transaction against live WAL
   * state and immediately close the database handle so Messages.app is never
   * blocked from checkpointing.
   */
  private queryLiveWalSnapshot(dbPath: string, challengeStartMs: number): readonly RawMessageRow[] {
    // Check filesystem readability first so EPERM/EACCES/ENOENT surface cleanly
    // with macOS Full Disk Access guidance before opening SQLite.
    try {
      accessSync(dbPath, fsConstants.R_OK);
    } catch (fsErr) {
      if (isMessagesPermissionError(fsErr)) {
        const code = errorCodeOf(fsErr) || "EPERM";
        throw new MacOsMessagesOtpError(
          "permission_denied",
          `Cannot access macOS Messages database (${code}). ${FULL_DISK_ACCESS_REMEDIATION}`,
          { remediation: FULL_DISK_ACCESS_REMEDIATION },
        );
      }
      throw fsErr;
    }

    const Sqlite = loadBetterSqlite3();
    let db: Database.Database | undefined;
    try {
      db = new Sqlite(dbPath, {
        readonly: true,
        fileMustExist: true,
        timeout: 0,
      });
      db.pragma("query_only = ON");
      db.pragma("busy_timeout = 0");

      const runReadTx = db.transaction((): readonly RawMessageRow[] => {
        const hasAssociatedType = tableHasColumn(db!, "message", "associated_message_type");
        const hasIsFromMe = tableHasColumn(db!, "message", "is_from_me");
        const hasAttributedBody = tableHasColumn(db!, "message", "attributedBody");
        const hasMessageService = tableHasColumn(db!, "message", "service");
        const hasMessageAccount = tableHasColumn(db!, "message", "account");
        const hasChatAccountLogin = tableHasColumn(db!, "chat", "account_login");

        const minAppleNs = toAppleCoreDataNanoseconds(challengeStartMs);
        const minAppleSec = BigInt(toAppleCoreDataSeconds(challengeStartMs));

        const whereClauses: string[] = [
          hasIsFromMe ? "COALESCE(m.is_from_me, 0) = 0" : "1 = 1",
          hasAssociatedType ? "COALESCE(m.associated_message_type, 0) = 0" : "1 = 1",
          hasAttributedBody
            ? "(m.text IS NOT NULL OR m.attributedBody IS NOT NULL)"
            : "m.text IS NOT NULL",
          `((ABS(m.date) >= 1000000000000 AND m.date >= ?) OR (ABS(m.date) < 1000000000000 AND m.date >= ?))`,
        ];

        const limitClause = this.maxRowsPerPoll !== undefined ? "LIMIT ?" : "";
        const sql = `
          SELECT
            m.ROWID AS rowId,
            m.guid AS guid,
            m.text AS text,
            ${hasAttributedBody ? "m.attributedBody" : "NULL"} AS attributedBody,
            m.date AS rawDate,
            ${hasMessageService ? "m.service" : "NULL"} AS messageService,
            ${hasMessageAccount ? "m.account" : "NULL"} AS messageAccount,
            h.id AS handleId,
            c.chat_identifier AS chatIdentifier,
            c.display_name AS chatDisplayName,
            ${hasChatAccountLogin ? "c.account_login" : "NULL"} AS chatAccountLogin
          FROM message m
          LEFT JOIN handle h ON m.handle_id = h.ROWID
          LEFT JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
          LEFT JOIN chat c ON c.ROWID = cmj.chat_id
          WHERE ${whereClauses.join(" AND ")}
          ORDER BY m.date DESC, m.ROWID DESC
          ${limitClause}
        `;

        const stmt = db!.prepare(sql);
        stmt.safeIntegers(true);
        const queryArgs: bigint[] =
          this.maxRowsPerPoll !== undefined
            ? [minAppleNs, minAppleSec, BigInt(this.maxRowsPerPoll)]
            : [minAppleNs, minAppleSec];
        const rawRows = stmt.all(...queryArgs) as Array<{
          rowId: bigint | number;
          guid: string | null;
          text: string | null;
          attributedBody: Buffer | Uint8Array | null;
          rawDate: bigint | number | null;
          messageService: string | null;
          messageAccount: string | null;
          handleId: string | null;
          chatIdentifier: string | null;
          chatDisplayName: string | null;
          chatAccountLogin: string | null;
        }>;

        const deduped = new Map<number, RawMessageRow>();
        for (const r of rawRows) {
          const rowId = typeof r.rowId === "bigint" ? Number(r.rowId) : r.rowId;
          if (deduped.has(rowId)) continue;
          deduped.set(rowId, {
            rowId,
            guid: r.guid,
            text: r.text,
            attributedBody: r.attributedBody,
            rawDate: r.rawDate,
            messageService: r.messageService,
            messageAccount: r.messageAccount,
            handleId: r.handleId,
            chatIdentifier: r.chatIdentifier,
            chatDisplayName: r.chatDisplayName,
            chatAccountLogin: r.chatAccountLogin,
          });
        }
        return Array.from(deduped.values());
      });

      return runReadTx();
    } finally {
      if (db !== undefined && db.open) {
        try {
          db.close();
        } catch {
          // Best-effort close on RO connection.
        }
      }
    }
  }

  private selectBestCandidate(
    rows: readonly RawMessageRow[],
    request: MacOsMessagesOtpRequest,
    originInfo: ParsedOriginInfo,
    challengeStartMs: number,
    nowMs: number,
    requireExplicitOwnerChoice = false,
  ):
    | { readonly kind: "matched"; readonly candidate: ScoredOtpCandidate }
    | {
        readonly kind: "ambiguous";
        readonly candidates: readonly AmbiguousOtpCandidate[];
        readonly message: string;
      }
    | { readonly kind: "none" } {
    const candidates: ScoredOtpCandidate[] = [];

    for (const row of rows) {
      const receivedAtMs = normalizeAppleCoreDataTimestampMs(row.rawDate);
      // Strict freshness cutoff: normalized timestamp MUST be >= challengeStartMs
      // across both nanosecond and legacy second scales.
      if (receivedAtMs === null || receivedAtMs < challengeStartMs) {
        continue;
      }
      const text = resolveMessageText({
        text: row.text,
        attributedBody: row.attributedBody,
      });
      if (text === null) continue;

      const extracted = extractOtpFromMessageText(text);
      if (extracted === null) continue;

      if (this.ledger.isConsumed(row.rowId, extracted.code)) {
        continue;
      }

      const { excluded, score } = scoreCandidate(
        row,
        text,
        extracted.webOtpDomain,
        request,
        originInfo,
        this.boundAccountIdentifiers,
      );
      if (excluded) continue;

      const rawSender = (row.chatDisplayName ?? row.handleId ?? row.chatIdentifier ?? "")
        .trim()
        .toLowerCase();
      const senderKey = rawSender.length > 0 ? rawSender : `unknown:${String(row.rowId)}`;
      const messageId =
        row.guid !== null && row.guid.length > 0 ? row.guid : `msg:${String(row.rowId)}`;

      candidates.push({
        row,
        messageId,
        code: extracted.code,
        receivedAtMs,
        senderKey,
        score,
      });
    }

    if (candidates.length === 0) {
      return { kind: "none" };
    }

    // Sort by descending score, then newest timestamp, then highest ROWID.
    candidates.sort(
      (a, b) =>
        b.score - a.score || b.receivedAtMs - a.receivedAtMs || b.row.rowId - a.row.rowId,
    );

    // Require positive match evidence (`score > 0`) before selecting any code.
    // When the active broker account is unknown on an account-bound helper and
    // the owner has not explicitly picked a `sourceId`, route through sanitized
    // owner selection instead of blocking or silently auto-injecting.
    const rawSourceId = request.sourceId?.trim().toLowerCase();
    const hasExplicitSourceSelection =
      rawSourceId !== undefined &&
      rawSourceId.length > 0 &&
      !CHANNEL_ALIAS_SOURCE_IDS.has(rawSourceId);

    const matched = candidates.filter((c) => c.score > 0);
    if (matched.length > 0) {
      if (requireExplicitOwnerChoice && !hasExplicitSourceSelection) {
        return this.buildAmbiguousResult(matched, nowMs);
      }
      const topScore = matched[0]!.score;
      const topTier = matched.filter((c) => c.score === topScore);
      const distinctSenders = new Set(topTier.map((c) => c.senderKey));
      if (distinctSenders.size === 1) {
        return { kind: "matched", candidate: topTier[0]! };
      }
      return this.buildAmbiguousResult(topTier, nowMs);
    }

    // Zero positive `(service, origin, sourceId)` evidence:
    // Never auto-inject without positive evidence. Instead surface sanitized
    // owner-selection metadata (`ambiguous_match` with selectable `messageId`,
    // sender label, and relative age — never the OTP digits) so a legitimate
    // generic code that omits its service name can still be chosen explicitly
    // via `sourceId` while unrelated codes are refused unless chosen.
    return this.buildAmbiguousResult(candidates, nowMs);
  }

  private buildAmbiguousResult(
    candidates: readonly ScoredOtpCandidate[],
    nowMs: number,
  ): {
    readonly kind: "ambiguous";
    readonly candidates: readonly AmbiguousOtpCandidate[];
    readonly message: string;
  } {
    const forbiddenCodes = new Set(candidates.map((c) => c.code));
    // Keep at most one (newest) representative per distinct sender for concise metadata.
    const bySender = new Map<string, ScoredOtpCandidate>();
    for (const c of candidates) {
      if (!bySender.has(c.senderKey)) {
        bySender.set(c.senderKey, c);
      }
    }
    const sanitized: AmbiguousOtpCandidate[] = Array.from(bySender.values()).map((c) => ({
      messageId: c.messageId,
      senderLabel: sanitizeSenderLabel(c.row, forbiddenCodes),
      relativeAgeMs: Math.max(0, nowMs - c.receivedAtMs),
    }));

    const summary = sanitized
      .map(
        (c) =>
          `${c.senderLabel} [sourceId=${c.messageId}, ${formatRelativeAge(c.relativeAgeMs)}]`,
      )
      .join(", ");

    let message =
      sanitized.length === 1
        ? `Unmatched verification code candidate requires owner selection: ${summary}. Retry vault.otp with sourceId="${sanitized[0]!.messageId}" to approve injection.`
        : `Ambiguous verification codes from ${String(sanitized.length)} senders: ${summary}. Retry vault.otp with the chosen sourceId to disambiguate.`;
    // Defense-in-depth: guarantee no candidate OTP digits ever appear in the error message.
    for (const code of forbiddenCodes) {
      if (code.length >= 3 && message.includes(code)) {
        message = message.replace(new RegExp(escapeRegExp(code), "g"), "[redacted]");
      }
    }

    return {
      kind: "ambiguous",
      candidates: sanitized,
      message,
    };
  }
}
