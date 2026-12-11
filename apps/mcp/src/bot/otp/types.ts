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

export interface MacOsMessagesOtpRequest {
  /** Bound account identifier (recorded in the single-use ledger). */
  readonly accountId?: string | null;
  /** Optional account hint (e.g., email/handle/username) for disambiguation scoring. */
  readonly accountHint?: string;
  /** Target service name (e.g., "Stripe", "GitHub", "Acme"). */
  readonly service?: string;
  /** Target page top origin (e.g., "https://login.stripe.com"). */
  readonly origin: string;
  /** Optional sender/source selector for explicit disambiguation. */
  readonly sourceId?: string;
  /**
   * Earliest message timestamp (Unix epoch ms) eligible for this login
   * challenge. Messages received before `challengeStart` are ignored as stale.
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
}

export interface OtpConsumptionRecord {
  readonly messageRowId: number;
  readonly codeHash: string;
  readonly accountId: string | null;
  readonly service: string | null;
  readonly origin: string;
  readonly consumedAtMs: number;
}

export interface OtpConsumptionLedger {
  /** Returns true if `(messageRowId, sha256(code))` has already been consumed. */
  isConsumed(messageRowId: number, code: string): boolean;
  /**
   * Atomically records `(messageRowId, sha256(code))` as consumed.
   * Returns `true` if newly consumed, or `false` if already consumed.
   */
  markConsumed(entry: {
    readonly messageRowId: number;
    readonly code: string;
    readonly accountId?: string | null;
    readonly service?: string;
    readonly origin: string;
    readonly consumedAtMs?: number;
  }): boolean;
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
  /** Maximum rows inspected per short read-only transaction (default 50). */
  readonly maxRowsPerPoll?: number;
  /** Default lookback window in ms when caller omits `challengeStart` (default 60_000). */
  readonly defaultChallengeLookbackMs?: number;
  /** Clock function override for deterministic testing. */
  readonly now?: () => number;
  /** Sleep function override for deterministic testing. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Jitter random source override (`[0, 1)`) for deterministic testing. */
  readonly random?: () => number;
}
