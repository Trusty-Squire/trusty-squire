import { accessSync, constants as fsConstants } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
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
export const MACOS_MESSAGES_OTP_ACCOUNT_ID_ENV = "TRUSTY_SQUIRE_MACOS_MESSAGES_ACCOUNT_ID";
export const MACOS_MESSAGES_OTP_ACCOUNT_IDENTIFIERS_ENV =
  "TRUSTY_SQUIRE_MACOS_MESSAGES_ACCOUNT_IDENTIFIERS";
export const MACOS_MESSAGES_OTP_TRUSTED_SENDERS_ENV =
  "TRUSTY_SQUIRE_MACOS_MESSAGES_TRUSTED_SENDERS";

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
  readonly origin: string | null;
  readonly host: string | null;
}

function parseOriginInfo(origin: string): ParsedOriginInfo {
  try {
    const url = new URL(origin);
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    const normalizedOrigin = url.origin.toLowerCase();
    return {
      origin: normalizedOrigin !== "null" ? normalizedOrigin : null,
      host: host.length > 0 ? host : null,
    };
  } catch {
    return { origin: null, host: null };
  }
}

function normalizeTrustedSenderOrigins(
  raw: Readonly<Record<string, readonly string[]>> | undefined,
): ReadonlyMap<string, ReadonlySet<string>> {
  const map = new Map<string, Set<string>>();
  if (raw === undefined) return map;
  for (const [senderKey, origins] of Object.entries(raw)) {
    const normalizedSender = senderKey.trim().toLowerCase();
    if (normalizedSender.length === 0 || !Array.isArray(origins)) continue;
    let allowed = map.get(normalizedSender);
    for (const candidateOrigin of origins) {
      if (typeof candidateOrigin !== "string") continue;
      const parsed = parseOriginInfo(candidateOrigin);
      if (parsed.origin === null) continue;
      if (allowed === undefined) {
        allowed = new Set<string>();
        map.set(normalizedSender, allowed);
      }
      allowed.add(parsed.origin);
    }
  }
  return map;
}

export function parseTrustedSenderOriginsEnv(
  rawValue: string | undefined,
): Record<string, string[]> | undefined {
  const trimmed = rawValue?.trim();
  if (trimmed === undefined || trimmed.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }
    const out: Record<string, string[]> = {};
    for (const [sender, origins] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(origins)) continue;
      const list = origins.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
      if (sender.trim().length > 0 && list.length > 0) {
        out[sender.trim()] = list;
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

function matchesTrustedSenderOrigin(
  row: RawMessageRow,
  originInfo: ParsedOriginInfo,
  trustedSenderOrigins: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  if (originInfo.origin === null || trustedSenderOrigins.size === 0) return false;
  for (const rawHandle of [row.handleId, row.chatIdentifier]) {
    if (typeof rawHandle !== "string") continue;
    const normalized = rawHandle.trim().toLowerCase();
    if (normalized.length === 0) continue;
    const allowed = trustedSenderOrigins.get(normalized);
    if (allowed !== undefined && allowed.has(originInfo.origin)) {
      return true;
    }
  }
  return false;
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
 * Strict exact-host WebOTP / Apple Associated Domains matching:
 * ONLY an exact host match (`@login.acme.example` === `login.acme.example`)
 * is accepted. Lookalike hosts (`@login.acme.example.evil.test`,
 * `@evil-login.acme.example`), sibling hosts (`@billing.acme.example`),
 * parent domains (`@acme.example` on `login.acme.example`), and narrower
 * subdomains (`@sub.login.acme.example`) are strictly rejected.
 */
function webOtpDomainMatchesHost(boundDomain: string, liveHost: string): boolean {
  const bound = boundDomain.toLowerCase().replace(/\.$/, "");
  const host = liveHost.toLowerCase().replace(/\.$/, "");
  if (bound.length === 0 || host.length === 0) return false;
  return bound === host;
}

interface ScoredOtpCandidate {
  readonly row: RawMessageRow;
  readonly messageId: string;
  readonly code: string;
  readonly receivedAtMs: number;
  readonly senderKey: string;
  readonly originScore: number;
  readonly score: number;
  readonly ownerApproved: boolean;
}

function scoreCandidate(
  row: RawMessageRow,
  text: string,
  webOtpDomain: string | undefined,
  request: MacOsMessagesOtpRequest,
  originInfo: ParsedOriginInfo,
  boundAccountIdentifiers: ReadonlySet<string>,
  trustedSenderOrigins: ReadonlyMap<string, ReadonlySet<string>>,
): { excluded: boolean; originScore: number; score: number; ownerApproved: boolean } {
  // 0. Broker-verified account mismatch exclusion (never grants eligibility on its own).
  if (messageMismatchesBoundAccount(row, text, boundAccountIdentifiers)) {
    return { excluded: true, originScore: 0, score: -1000, ownerApproved: false };
  }

  // 1. WebOTP / Apple Associated Domains `@exact-host #code` strict host binding.
  //    A mismatched bound host is always excluded, even for owner-selected messages.
  let originScore = 0;
  if (webOtpDomain !== undefined) {
    if (originInfo.host === null || !webOtpDomainMatchesHost(webOtpDomain, originInfo.host)) {
      return { excluded: true, originScore: 0, score: -1000, ownerApproved: false };
    }
    originScore += 80;
  }

  const textLower = text.toLowerCase();
  const senderPieces = [row.chatDisplayName, row.handleId, row.chatIdentifier]
    .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    .map((s) => s.trim().toLowerCase());
  const senderJoined = senderPieces.join(" ");

  const rowMsgId = `msg:${String(row.rowId)}`;
  const canonicalMessageId = row.guid !== null && row.guid.length > 0 ? row.guid : rowMsgId;

  // 2. Broker-verified authenticated owner selection (from CeremonyJournal,
  //    never populated from unprivileged REPL parameters).
  let ownerApproved = false;
  if (request.ownerApprovedSelection !== undefined) {
    const approvedId = request.ownerApprovedSelection.messageId.trim();
    const matchesApproved =
      approvedId.length > 0 && (canonicalMessageId === approvedId || rowMsgId === approvedId);
    if (!matchesApproved) {
      return { excluded: true, originScore: 0, score: -1000, ownerApproved: false };
    }
    ownerApproved = true;
  }

  // 3. Optional caller `sourceId` narrowing filter (ignores generic channel aliases).
  //    Strictly narrows candidates; NEVER adds positive score or grants eligibility.
  const rawSourceId = request.sourceId?.trim();
  if (rawSourceId !== undefined && rawSourceId.length > 0) {
    const normalizedSource = rawSourceId.toLowerCase();
    if (!CHANNEL_ALIAS_SOURCE_IDS.has(normalizedSource)) {
      const matchesSource =
        normalizedSource === rowMsgId ||
        normalizedSource === String(row.rowId) ||
        (row.guid !== null && row.guid.toLowerCase() === normalizedSource) ||
        senderPieces.some((p) => p === normalizedSource || p.includes(normalizedSource));
      if (!matchesSource) {
        return { excluded: true, originScore: 0, score: -1000, ownerApproved: false };
      }
    }
  }

  // 4. Broker-trusted sender-to-origin mapping (exact origin equality on verified
  //    sender handle/chat identifier). Brand mentions and hostname substrings in
  //    free-form SMS text NEVER grant automatic origin eligibility.
  if (matchesTrustedSenderOrigin(row, originInfo, trustedSenderOrigins)) {
    originScore += 60;
  }

  // 5. Caller-supplied `service` acts ONLY as a tie-breaker when broker-verified
  //    origin evidence (`originScore > 0`, from exact WebOTP host binding or a
  //    trusted sender-to-origin mapping) is already present.
  let serviceBonus = 0;
  if (request.service !== undefined && request.service.trim().length > 0) {
    const svcLower = request.service.trim().toLowerCase();
    if (hasWordMatch(textLower, svcLower) || hasWordMatch(senderJoined, svcLower)) {
      serviceBonus = 20;
    } else {
      const tokens = svcLower
        .split(/[^a-z0-9]+/)
        .filter((t) => t.length >= 3 && !GENERIC_HOST_LABELS.has(t));
      if (tokens.some((t) => hasWordMatch(textLower, t) || hasWordMatch(senderJoined, t))) {
        serviceBonus = 15;
      }
    }
  }

  const score = originScore > 0 ? originScore + serviceBonus : 0;
  return { excluded: false, originScore, score, ownerApproved };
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
  private readonly trustedSenderOrigins: ReadonlyMap<string, ReadonlySet<string>>;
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
  private readonly onReadAttempt?: (nowMs: number) => void;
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
    this.trustedSenderOrigins = normalizeTrustedSenderOrigins(config.trustedSenderOrigins);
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
    if (config.onReadAttempt !== undefined) {
      this.onReadAttempt = config.onReadAttempt;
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
   * List sanitized, unconsumed OTP candidate metadata for the active challenge
   * so the broker's authenticated owner selection flow can present candidates
   * without ever exposing plaintext OTP digits or raw SMS bodies.
   */
  async listSanitizedCandidates(request: {
    readonly accountId?: string | null;
    readonly origin: string;
    readonly service?: string;
    readonly sourceId?: string;
    readonly challengeStart?: number;
    readonly signal?: AbortSignal;
  }): Promise<readonly AmbiguousOtpCandidate[]> {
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

    const rows = await this.readSnapshotWithBusyRetries(
      dbPath,
      effectiveChallengeStart,
      startMs + this.busyRetryBudgetMs,
      request.signal,
    );
    const originInfo = parseOriginInfo(request.origin);
    const scored = this.collectCandidates(
      rows,
      {
        origin: request.origin,
        ...(request.accountId !== undefined ? { accountId: request.accountId } : {}),
        ...(request.service !== undefined ? { service: request.service } : {}),
        ...(request.sourceId !== undefined ? { sourceId: request.sourceId } : {}),
        challengeStart: effectiveChallengeStart,
      },
      originInfo,
      effectiveChallengeStart,
    );
    if (scored.length === 0) return [];
    return this.buildAmbiguousResult(scored, this.now()).candidates;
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
    // Automatic injection requires an explicit inbox-to-account binding AND a
    // matching broker-verified session account. Unbound helpers or sessions
    // without an enrolled account fail closed to authenticated owner selection.
    const hasVerifiedAccountBinding =
      this.boundAccountId !== undefined &&
      activeAccount.length > 0 &&
      activeAccount === this.boundAccountId;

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
      // Enforce the absolute deadline strictly before every subsequent read so
      // a poll never starts at or after `pollDeadline`, while still retaining
      // the single immediate attempt when `timeoutMs === 0`.
      if (pollAttempt > 0 && this.now() >= pollDeadline) {
        throw new MacOsMessagesOtpError(
          "no_new_code",
          `No new unconsumed verification code received since ${new Date(effectiveChallengeStart).toISOString()} for ${request.service ?? originInfo.host ?? request.origin}`,
        );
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
        hasVerifiedAccountBinding,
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
              const transitioned = this.ledger.markDelivering(rowId, code);
              if (!transitioned) {
                throw new BrokerRefusal(
                  "otp_reservation_lost",
                  "OTP reservation was lost or already transitioned before typing",
                );
              }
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
            'Request owner selection via vault.grant({ kind: "otp", ... }) bound to the active page/frame, challengeStart, and target field, have the owner approve via `mcp otp pending` / `mcp otp approve <approvalId> <messageId>`, then pass the approvalId to vault.otp().',
        });
      }

      this.onPollEmpty?.(pollAttempt);

      const remainingMs = pollDeadline - this.now();
      if (remainingMs <= 1) {
        throw new MacOsMessagesOtpError(
          "no_new_code",
          `No new unconsumed verification code received since ${new Date(effectiveChallengeStart).toISOString()} for ${request.service ?? originInfo.host ?? request.origin}`,
        );
      }

      // Schedule a shorter wait whenever the remaining time before `pollDeadline`
      // is shorter than `pollIntervalMs`, so short timeouts still observe newly
      // arriving messages while the pre-read check prevents reads at/after deadline.
      const waitMs =
        this.pollIntervalMs < remainingMs
          ? this.pollIntervalMs
          : Math.max(1, Math.floor(remainingMs / 2));
      await this.sleep(waitMs, request.signal);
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
      // Enforce the absolute deadline and busy budget strictly before every
      // subsequent read so a retry never begins at or after `pollDeadlineMs`.
      if (
        attempt > 0 &&
        (this.now() >= pollDeadlineMs || this.now() - busyStartMs >= this.busyRetryBudgetMs)
      ) {
        throw new MacOsMessagesOtpError(
          "db_busy",
          `macOS Messages database remained busy (SQLITE_BUSY) after ${String(attempt)} attempts`,
        );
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

          if (attempt >= this.maxBusyRetries || allowedWaitMs <= 1) {
            throw new MacOsMessagesOtpError(
              "db_busy",
              `macOS Messages database remained busy (SQLITE_BUSY) after ${String(attempt + 1)} attempts`,
            );
          }

          const rawBackoff = Math.min(250, this.busyRetryBaseMs * Math.pow(1.6, attempt));
          const jitterFactor = 0.75 + this.random() * 0.5;
          const computedDelayMs = Math.max(1, Math.round(rawBackoff * jitterFactor));
          // Schedule a shorter wait when the computed backoff would meet or exceed
          // the remaining budget/deadline so lock release within a short window is
          // still detected while the pre-read check prevents reads at/after deadline.
          const delayMs =
            computedDelayMs < allowedWaitMs
              ? computedDelayMs
              : Math.max(1, Math.floor(allowedWaitMs / 2));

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
    this.onReadAttempt?.(this.now());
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

  private collectCandidates(
    rows: readonly RawMessageRow[],
    request: MacOsMessagesOtpRequest,
    originInfo: ParsedOriginInfo,
    challengeStartMs: number,
  ): ScoredOtpCandidate[] {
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

      const { excluded, originScore, score, ownerApproved } = scoreCandidate(
        row,
        text,
        extracted.webOtpDomain,
        request,
        originInfo,
        this.boundAccountIdentifiers,
        this.trustedSenderOrigins,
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
        originScore,
        score,
        ownerApproved,
      });
    }

    // Sort by descending score, then newest timestamp, then highest ROWID.
    candidates.sort(
      (a, b) =>
        b.score - a.score || b.receivedAtMs - a.receivedAtMs || b.row.rowId - a.row.rowId,
    );
    return candidates;
  }

  private selectBestCandidate(
    rows: readonly RawMessageRow[],
    request: MacOsMessagesOtpRequest,
    originInfo: ParsedOriginInfo,
    challengeStartMs: number,
    nowMs: number,
    hasVerifiedAccountBinding: boolean,
  ):
    | { readonly kind: "matched"; readonly candidate: ScoredOtpCandidate }
    | {
        readonly kind: "ambiguous";
        readonly candidates: readonly AmbiguousOtpCandidate[];
        readonly message: string;
      }
    | { readonly kind: "none" } {
    const candidates = this.collectCandidates(rows, request, originInfo, challengeStartMs);

    if (candidates.length === 0) {
      return { kind: "none" };
    }

    // 1. Authenticated owner selection (verified via CeremonyJournal against the
    //    pinned challenge, start time, and recipient field): selects strictly
    //    that exact candidate even if the SMS lacked WebOTP/trusted-sender or
    //    inbox-to-account automatic binding.
    if (request.ownerApprovedSelection !== undefined) {
      const approved = candidates.filter((c) => c.ownerApproved);
      if (approved.length === 1) {
        return { kind: "matched", candidate: approved[0]! };
      }
      return { kind: "none" };
    }

    // 2. Automatic injection requires BOTH verified inbox-to-account binding
    //    AND authoritative origin evidence (`originScore > 0`, strictly from
    //    exact WebOTP host binding or broker-trusted sender-to-origin mapping).
    const originMatched = candidates.filter((c) => c.originScore > 0);
    if (hasVerifiedAccountBinding && originMatched.length > 0) {
      const topScore = originMatched[0]!.score;
      const topTier = originMatched.filter((c) => c.score === topScore);
      const distinctSenders = new Set(topTier.map((c) => c.senderKey));
      if (distinctSenders.size === 1) {
        return { kind: "matched", candidate: topTier[0]! };
      }
      return this.buildAmbiguousResult(topTier, nowMs);
    }

    // Missing verified inbox-to-account binding or zero authoritative origin
    // evidence: never auto-inject and never allow unprivileged REPL
    // self-selection via `sourceId`. Surface sanitized candidate metadata
    // (never the OTP digits) for authenticated owner approval.
    return this.buildAmbiguousResult(originMatched.length > 0 ? originMatched : candidates, nowMs);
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
          `${c.senderLabel} [messageId=${c.messageId}, ${formatRelativeAge(c.relativeAgeMs)}]`,
      )
      .join(", ");

    let message =
      sanitized.length === 1
        ? `Verification code candidate requires authenticated owner selection: ${summary}. Approve via vault.grant({ kind: "otp", ... }) and pass the resulting approvalId to vault.otp().`
        : `Ambiguous verification codes from ${String(sanitized.length)} senders: ${summary}. Approve the intended candidate via vault.grant({ kind: "otp", ... }) and pass the resulting approvalId to vault.otp().`;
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
