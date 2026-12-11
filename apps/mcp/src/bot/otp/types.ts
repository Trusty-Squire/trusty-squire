import { BrokerRefusal } from "../broker/refusal.js";

/**
 * Typed error taxonomy for the opt-in macOS Messages OTP helper.
 *
 * Every error is a `BrokerRefusal` so `ReplBrokerBridge` propagates the exact
 * typed `code` to callers and receipts without exposing SMS body text or OTP
 * digits.
 */
export type MacOsMessagesOtpErrorCode =
  | "permission_denied"
  | "otp_opt_in_required"
  | "db_busy"
  | "ambiguous_match"
  | "no_new_code";

/**
 * Sanitized candidate metadata attached to `ambiguous_match` errors so the
 * owner or caller can disambiguate by service/sourceId.
 *
 * Security invariant: MUST NEVER contain OTP digits or raw SMS body text.
 */
export interface AmbiguousOtpCandidate {
  readonly messageId: string;
  readonly senderLabel: string;
  readonly relativeAgeMs: number;
}

export class MacOsMessagesOtpError extends BrokerRefusal {
  readonly candidates?: readonly AmbiguousOtpCandidate[];
  readonly remediation?: string;

  constructor(
    override readonly code: MacOsMessagesOtpErrorCode,
    message: string,
    options?: {
      readonly candidates?: readonly AmbiguousOtpCandidate[];
      readonly remediation?: string;
    },
  ) {
    super(code, message);
    this.name = "MacOsMessagesOtpError";
    if (options?.candidates !== undefined) {
      this.candidates = options.candidates;
    }
    if (options?.remediation !== undefined) {
      this.remediation = options.remediation;
    }
  }
}

export interface BrokerApprovedOtpSelection {
  /** Trusted `CeremonyJournal` approval ID authorized by `broker_authority`. */
  readonly approvalId: string;
  /** Exact `messageId` chosen by the authenticated owner for this pinned challenge. */
  readonly messageId: string;
}

export interface MacOsMessagesOtpRequest {
  /** Broker-verified account identifier (enforced against `boundAccountId` when set). */
  readonly accountId?: string | null;
  /** Optional service hint (tie-breaker only; never grants eligibility without broker-verified origin evidence). */
  readonly service?: string;
  /** Broker-verified target page top origin (e.g., "https://login.stripe.com"). */
  readonly origin: string;
  /** Optional narrowing filter (never grants eligibility or bypasses owner approval). */
  readonly sourceId?: string;
  /**
   * Broker-verified owner selection bound to the active pinned challenge via
   * `CeremonyJournal` (`authorizedBy: "broker_authority"`). NEVER populated from
   * unprivileged REPL parameters.
   */
  readonly ownerApprovedSelection?: BrokerApprovedOtpSelection;
  /**
   * Earliest message timestamp (Unix epoch ms) eligible for this login
   * challenge. Messages whose normalized timestamp predates `challengeStart`
   * are strictly ignored, and `challengeStart` must fall within the ledger's
   * replay-protection window.
   */
  readonly challengeStart?: number;
  /** Maximum time in ms to wait/poll for a fresh code before returning `no_new_code`. */
  readonly timeoutMs?: number;
  /** Optional cancellation signal (e.g., REPL turn timeout or broker abort). */
  readonly signal?: AbortSignal;
}

export interface MacOsMessagesOtpMatch {
  /** Plaintext verification code (consumed ONLY by broker; never returned to REPL JS). */
  readonly code: string;
  /** Stable identifier of the matched Messages row (`msg:<rowid>` or guid). */
  readonly messageId: string;
  /** SQLite `message.ROWID` of the matched row. */
  readonly messageRowId: number;
  /** Sanitized sender label (never contains the OTP code). */
  readonly senderLabel: string;
  /** Message received timestamp normalized to Unix epoch ms. */
  readonly receivedAtMs: number;
  /**
   * Record that delivery (`driver.type`) is starting so a broker crash during
   * or after typing is treated as consumed on startup rather than replayed.
   */
  readonly markDelivering: () => void;
  /**
   * Permanently finalize consumption of this OTP after `driver.type` succeeds.
   */
  readonly commit: () => void;
  /**
   * Release an uncommitted reservation after a caught pre-injection or fill
   * failure so a valid retry can still use the code. No-op once `commit()` has
   * been called.
   */
  readonly release: () => void;
}

export type OtpLedgerEntryStatus = "reserved" | "delivering" | "consumed";

export interface OtpConsumptionRecord {
  readonly messageRowId: number;
  readonly codeHash: string;
  readonly status: OtpLedgerEntryStatus;
  readonly accountId: string | null;
  readonly service: string | null;
  readonly origin: string;
  readonly consumedAtMs: number;
}

export interface OtpLedgerClaimInput {
  readonly messageRowId: number;
  readonly code: string;
  readonly accountId?: string | null;
  readonly service?: string;
  readonly origin: string;
  readonly consumedAtMs?: number;
}

export interface OtpConsumptionLedger {
  /** Returns true if `(messageRowId, sha256(code))` is currently reserved or consumed. */
  isConsumed(messageRowId: number, code: string): boolean;
  /**
   * Atomically reserve `(messageRowId, sha256(code))` for an in-flight
   * injection so concurrent callers cannot reuse it. Returns `false` if already
   * reserved, delivering, or consumed.
   */
  reserve(entry: OtpLedgerClaimInput): boolean;
  /**
   * Ownership-checked transition of a `reserved` `(messageRowId, sha256(code))`
   * entry to `delivering` immediately before typing. Returns `true` ONLY when
   * this ledger handle still owns the `reserved` row and updated it; returns
   * `false` otherwise so typing fails closed.
   */
  markDelivering(messageRowId: number, code: string): boolean;
  /** Permanently transition a `reserved` or `delivering` entry to `consumed`. */
  commit(messageRowId: number, code: string): void;
  /**
   * Release an uncommitted `reserved` or `delivering` entry after a caught
   * failure in the live process. Never removes an already-committed `consumed`
   * entry.
   */
  release(messageRowId: number, code: string): void;
  /**
   * Atomically record `(messageRowId, sha256(code))` directly as consumed.
   * Returns `true` if newly consumed, or `false` if already reserved/consumed.
   */
  markConsumed(entry: OtpLedgerClaimInput): boolean;
  /**
   * Oldest Unix epoch ms for which this ledger guarantees replay protection.
   * Any `challengeStart` older than this horizon must be rejected so pruned
   * codes can never be replayed.
   */
  getReplayHorizonMs(nowMs: number): number;
  /** Optional cleanup hook (e.g. closing SQLite ledger handle). */
  close?(): void;
}

export interface MacOsMessagesOtpConfig {
  /**
   * Explicit opt-in gate. Disabled (`false`) by default; must be explicitly
   * set to `true` before touching `chat.db`.
   */
  readonly enabled: boolean;
  /** Path to macOS Messages `chat.db` (defaults to `~/Library/Messages/chat.db`). */
  readonly dbPath?: string;
  /** Override platform check (defaults to `process.platform`). */
  readonly platform?: NodeJS.Platform;
  /**
   * Broker-verified account ID authorized for automatic matching against this
   * Messages DB. Requests naming a different account are refused with
   * `permission_denied`; requests with no broker account require authenticated
   * owner selection bound to the active challenge.
   */
  readonly boundAccountId?: string;
  /**
   * Optional broker-verified account identifiers (e.g., email/phone) owned by
   * the authorized account. Used strictly to reject messages explicitly
   * addressed to a different account; never grants eligibility on its own.
   */
  readonly boundAccountIdentifiers?: readonly string[];
  /**
   * Optional broker-trusted mapping from sender handle/chat identifier (e.g.
   * short code `"729725"` or E.164 `"+14155550199"`) to exact allowed origins
   * (e.g. `["https://login.acme-cloud.example"]`). Automatic injection requires
   * EITHER exact WebOTP host binding (`@exact-host #code`) OR a matching
   * broker-trusted sender-to-origin entry — never brand mentions or hostname
   * substrings in free-form message text.
   */
  readonly trustedSenderOrigins?: Readonly<Record<string, readonly string[]>>;
  /** Single-use consumption ledger (defaults to an in-memory hashed ledger). */
  readonly ledger?: OtpConsumptionLedger;
  /** Optional durable SQLite path for the single-use consumption ledger. */
  readonly ledgerPath?: string;
  /** Default poll timeout in ms when caller omits `timeoutMs` (default 10_000). */
  readonly defaultTimeoutMs?: number;
  /** Poll interval in ms between live WAL reads (default 250). */
  readonly pollIntervalMs?: number;
  /** Maximum bounded retries per poll when SQLite returns `SQLITE_BUSY`/`SQLITE_LOCKED` (default 6). */
  readonly maxBusyRetries?: number;
  /** Maximum total ms spent retrying `SQLITE_BUSY`/`SQLITE_LOCKED` within a poll (default 1_500). */
  readonly busyRetryBudgetMs?: number;
  /** Base backoff in ms for jittered `SQLITE_BUSY` retries (default 25). */
  readonly busyRetryBaseMs?: number;
  /**
   * Optional maximum rows inspected per read-only transaction. Omitted by
   * default (unbounded within the active `challengeStart` time window) so a
   * busy inbox cannot hide a fresh verification code.
   */
  readonly maxRowsPerPoll?: number;
  /** Default lookback window in ms when caller omits `challengeStart` (default 60_000). */
  readonly defaultChallengeLookbackMs?: number;
  /** Optional maximum age in ms accepted for caller-provided `challengeStart`. */
  readonly maxChallengeAgeMs?: number;
  /** Optional test/observability hook invoked after a live WAL poll finds no eligible match. */
  readonly onPollEmpty?: (attempt: number) => void;
  /** Optional test/observability hook invoked immediately before each SQLite read attempt. */
  readonly onReadAttempt?: (nowMs: number) => void;
  /** Clock function override for deterministic testing. */
  readonly now?: () => number;
  /** Sleep function override for deterministic testing. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Jitter random source override (`[0, 1)`) for deterministic testing. */
  readonly random?: () => number;
}
