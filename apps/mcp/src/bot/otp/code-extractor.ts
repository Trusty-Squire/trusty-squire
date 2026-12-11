/**
 * Narrow macOS Messages OTP parsing helpers:
 * - Apple CoreData timestamp normalization (nanosecond and second scales since 2001-01-01T00:00:00Z)
 * - macOS Ventura/Sonoma/Sequoia `attributedBody` (`streamtyped` `NSAttributedString`) UTF-8 extraction
 * - Verification-code extraction (strictly requires an explicit verification cue tied to the value)
 */

/** Apple CoreData epoch (`2001-01-01T00:00:00.000Z`) in Unix epoch milliseconds. */
export const APPLE_COREDATA_EPOCH_MS = Date.UTC(2001, 0, 1, 0, 0, 0, 0);

/** Threshold separating Apple CoreData seconds (< 1e12) from nanoseconds (>= 1e12). */
const APPLE_NANOSECOND_THRESHOLD_BIGINT = 1_000_000_000_000n;
const APPLE_NANOSECOND_THRESHOLD_NUM = 1_000_000_000_000;

/**
 * Normalize an Apple CoreData timestamp from `message.date` into Unix epoch
 * milliseconds. Supports both:
 * - macOS High Sierra+ nanosecond timestamps since `2001-01-01T00:00:00Z`
 * - Legacy macOS second timestamps since `2001-01-01T00:00:00Z`
 */
export function normalizeAppleCoreDataTimestampMs(
  rawDate: number | bigint | null | undefined,
): number | null {
  if (rawDate === null || rawDate === undefined) {
    return null;
  }
  if (typeof rawDate === "bigint") {
    const abs = rawDate < 0n ? -rawDate : rawDate;
    if (abs >= APPLE_NANOSECOND_THRESHOLD_BIGINT) {
      return APPLE_COREDATA_EPOCH_MS + Number(rawDate / 1_000_000n);
    }
    return APPLE_COREDATA_EPOCH_MS + Number(rawDate) * 1_000;
  }
  if (!Number.isFinite(rawDate)) {
    return null;
  }
  if (Math.abs(rawDate) >= APPLE_NANOSECOND_THRESHOLD_NUM) {
    return APPLE_COREDATA_EPOCH_MS + Math.trunc(rawDate / 1_000_000);
  }
  return APPLE_COREDATA_EPOCH_MS + Math.round(rawDate * 1_000);
}

/** Convert Unix epoch ms into an Apple CoreData nanosecond `bigint`. */
export function toAppleCoreDataNanoseconds(unixMs: number): bigint {
  return BigInt(Math.trunc(unixMs) - APPLE_COREDATA_EPOCH_MS) * 1_000_000n;
}

/** Convert Unix epoch ms into Apple CoreData integer seconds (floor). */
export function toAppleCoreDataSeconds(unixMs: number): number {
  return Math.floor((unixMs - APPLE_COREDATA_EPOCH_MS) / 1_000);
}

const NS_STRING_MARKER = Buffer.from("NSString", "ascii");
const NS_MUTABLE_STRING_MARKER = Buffer.from("NSMutableString", "ascii");
const NS_DICTIONARY_MARKER = Buffer.from("NSDictionary", "ascii");
const MAX_ATTRIBUTED_TEXT_BYTES = 65_536;

const TYPEDSTREAM_METADATA_RE =
  /^(?:streamtyped|NSAttributedString|NSMutableAttributedString|NSString|NSMutableString|NSObject|NSDictionary|NSMutableDictionary|NSNumber|NSValue|NSArray|__kIM[A-Za-z0-9_]+)$/;

function cleanExtractedMessageText(raw: string): string | null {
  // Strip Apple inline attachment object replacement chars and NUL bytes.
  const cleaned = raw.replace(/\uFFFC/g, "").replace(/\u0000/g, "").trim();
  if (cleaned.length === 0) return null;
  // Reject binary garbage with excessive non-whitespace control characters.
  let controlCount = 0;
  for (let i = 0; i < cleaned.length; i += 1) {
    const code = cleaned.charCodeAt(i);
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) {
      controlCount += 1;
    }
  }
  if (controlCount > 0 && controlCount / cleaned.length > 0.1) {
    return null;
  }
  return cleaned;
}

function readTypedStreamLength(
  buf: Buffer,
  offset: number,
): { length: number; dataStart: number } | null {
  if (offset >= buf.length) return null;
  const tag = buf[offset]!;
  if (tag < 0x80) {
    return { length: tag, dataStart: offset + 1 };
  }
  // Apple typedstream multi-byte integer tags:
  // 0x81 => 2-byte little-endian unsigned int
  // 0x82 / 0x83 => 4-byte little-endian unsigned int
  if (tag === 0x81 && offset + 3 <= buf.length) {
    return { length: buf.readUInt16LE(offset + 1), dataStart: offset + 3 };
  }
  if ((tag === 0x82 || tag === 0x83) && offset + 5 <= buf.length) {
    return { length: buf.readUInt32LE(offset + 1), dataStart: offset + 5 };
  }
  return null;
}

function tryDecodeAfterPlusMarker(buf: Buffer, plusIndex: number): string | null {
  const lenInfo = readTypedStreamLength(buf, plusIndex + 1);
  if (lenInfo === null) return null;
  if (lenInfo.length <= 0 || lenInfo.length > MAX_ATTRIBUTED_TEXT_BYTES) return null;
  const end = lenInfo.dataStart + lenInfo.length;
  if (end > buf.length) return null;
  const decoded = buf.subarray(lenInfo.dataStart, end).toString("utf8");
  const cleaned = cleanExtractedMessageText(decoded);
  if (cleaned === null || TYPEDSTREAM_METADATA_RE.test(cleaned)) {
    return null;
  }
  return cleaned;
}

/**
 * Extract the UTF-8 message string from a macOS Messages `message.attributedBody`
 * binary blob (`NSArchiver` / `streamtyped` serialized `NSAttributedString`,
 * used on macOS Ventura / Sonoma / Sequoia when `message.text IS NULL`).
 */
export function extractTextFromAttributedBody(
  blob: Buffer | Uint8Array | null | undefined,
): string | null {
  if (blob === null || blob === undefined || blob.byteLength === 0) {
    return null;
  }
  const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength);

  // Strategy 1: Standard Apple `streamtyped` layout:
  // `NSString` (or `NSMutableString`) ... `\x01+` (0x01 0x2b) + typedstream length + UTF-8 bytes
  for (const marker of [NS_STRING_MARKER, NS_MUTABLE_STRING_MARKER]) {
    let searchFrom = 0;
    while (searchFrom < buf.length) {
      const idx = buf.indexOf(marker, searchFrom);
      if (idx === -1) break;
      const scanStart = idx + marker.length;
      const scanEnd = Math.min(buf.length - 2, scanStart + 64);
      // Prefer the canonical `\x01+` sequence first.
      for (let i = scanStart; i < scanEnd; i += 1) {
        if (buf[i] === 0x01 && buf[i + 1] === 0x2b) {
          const decoded = tryDecodeAfterPlusMarker(buf, i + 1);
          if (decoded !== null) return decoded;
        }
      }
      // Fallback: standalone `+` (0x2b) inside the header window.
      for (let i = scanStart; i <= scanEnd; i += 1) {
        if (buf[i] === 0x2b) {
          const decoded = tryDecodeAfterPlusMarker(buf, i);
          if (decoded !== null) return decoded;
        }
      }
      searchFrom = idx + marker.length;
    }
  }

  // Strategy 2: Scan for any `\x01+` marker in case class name was archived via back-reference.
  for (let i = 0; i < buf.length - 2; i += 1) {
    if (buf[i] === 0x01 && buf[i + 1] === 0x2b) {
      const decoded = tryDecodeAfterPlusMarker(buf, i + 1);
      if (decoded !== null) return decoded;
    }
  }

  // Strategy 3: Bounded printable UTF-8 run between `NSString` and `NSDictionary` / `0x86` terminator.
  const nsIdx = buf.indexOf(NS_STRING_MARKER);
  if (nsIdx !== -1) {
    const sliceStart = nsIdx + NS_STRING_MARKER.length;
    const dictIdx = buf.indexOf(NS_DICTIONARY_MARKER, sliceStart);
    const sliceEnd = dictIdx !== -1 ? dictIdx : Math.min(buf.length, sliceStart + 4096);
    const region = buf.subarray(sliceStart, sliceEnd);
    const endMarker = region.indexOf(0x86);
    const candidateBytes = endMarker !== -1 ? region.subarray(0, endMarker) : region;
    const text = candidateBytes.toString("utf8");
    const runs = text
      .split(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\uFFFD]+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 4 && !TYPEDSTREAM_METADATA_RE.test(s));
    if (runs.length > 0) {
      runs.sort((a, b) => b.length - a.length);
      return cleanExtractedMessageText(runs[0]!);
    }
  }

  return null;
}

/**
 * Resolve message text from a `message` row, preferring `message.text` and
 * falling back to `message.attributedBody` when `text` is null/empty.
 */
export function resolveMessageText(row: {
  readonly text: string | null | undefined;
  readonly attributedBody: Buffer | Uint8Array | null | undefined;
}): string | null {
  if (typeof row.text === "string") {
    const cleaned = cleanExtractedMessageText(row.text);
    if (cleaned !== null) return cleaned;
  }
  return extractTextFromAttributedBody(row.attributedBody);
}

export interface ExtractedOtp {
  readonly code: string;
  readonly format: "numeric" | "alphanumeric";
  /** Domain bound via Apple Associated Domains / WebOTP (`@example.com #123456`). */
  readonly webOtpDomain?: string;
}

const CODE_TOKEN =
  "(\\d{3}[- ]\\d{3}|\\d{4}[- ]\\d{4}|\\d{4,8}|(?=[A-Z0-9]*\\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{6,8})";

const WEB_OTP_RE =
  /(?:^|\s)@([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)\s+#([A-Za-z0-9]{3,4}[- ]?[A-Za-z0-9]{3,4}|[A-Za-z0-9]{4,10})\b/i;

/**
 * Google `G-XXXXXX` verification codes MUST have a verification cue directly
 * tied to the `G-XXXXXX` token so employee/badge IDs like `Employee ID G-482910`
 * are never extracted as OTPs.
 */
const GOOGLE_CODE_BEFORE_CUE_RE =
  /\bG-(\d{6})\s+is\s+(?:your|the)\s+(?:google\s+)?(?:verification|security|login|log[- ]?in|sign[- ]?in|one[- ]?time|authentication|auth)\s+(?:code|otp|passcode)\b/i;

const GOOGLE_CUE_BEFORE_CODE_RE =
  /\b(?:google\s+)?(?:verification|security|login|log[- ]?in|sign[- ]?in|one[- ]?time|authentication|auth)\s+(?:code|otp|passcode)\b(?:\s+is)?\s*(?::|#|-|\s)\s*G-(\d{6})\b/i;

/**
 * Explicit OTP/verification compound cue directly preceding the value:
 * e.g. "Your Stripe verification code is 482910", "One-time passcode: A7K9P2",
 * "2FA code #482-910", "Your security code is 394817".
 *
 * Bare `code` without an explicit verification/OTP modifier (e.g. "Your Acme
 * locker code is 274819") is intentionally NOT matched here.
 */
const EXPLICIT_CUE_BEFORE_CODE_RE = new RegExp(
  `\\b(?:(?:verification|security|login|log[- ]?in|sign[- ]?in|one[- ]?time|authentication|auth|2fa|mfa|sms|temporary|temp)\\s+(?:code|otp|passcode|pin|password)|one[- ]?time\\s+password|otp|passcode)\\b(?:\\s+(?:is|for\\s+[\\w.-]+(?:\\s+[\\w.-]+)?\\s+is))?\\s*(?::|#|-|\\s)\\s*${CODE_TOKEN}\\b`,
  "i",
);

/**
 * Code value immediately preceding an explicit verification cue:
 * e.g. "482910 is your Stripe verification code", "482-910 is your login code",
 * "482910 is your one-time passcode".
 *
 * Bare `code` without a verification cue (e.g. "274819 is your Acme locker code")
 * and generic booking `confirmation code` are intentionally NOT matched.
 */
const CODE_BEFORE_CUE_RE = new RegExp(
  `\\b${CODE_TOKEN}\\s+is\\s+(?:your|the)\\s+(?:[\\w.-]+\\s+){0,3}(?:(?:verification|security|login|log[- ]?in|sign[- ]?in|one[- ]?time|authentication|auth|2fa|mfa|sms|temporary|temp)\\s+(?:code|otp|passcode|pin|password)|one[- ]?time\\s+password|otp|passcode)\\b`,
  "i",
);

/**
 * Action-tied verification phrasing:
 * e.g. "Use 849201 to verify your login", "Enter 482-910 to sign in to Acme".
 */
const ACTION_TIED_CODE_RE = new RegExp(
  `\\b(?:enter|use)\\s+(?:code\\s+)?${CODE_TOKEN}\\s+(?:to\\s+(?:verify|authenticate|sign[- ]?in|log[- ]?in|complete\\s+(?:your\\s+)?(?:sign[- ]?in|log[- ]?in|verification))|as\\s+your\\s+(?:[\\w.-]+\\s+){0,2}(?:verification|security|login|sign[- ]?in|one[- ]?time|authentication)\\s*(?:code|otp|passcode|pin))\\b`,
  "i",
);

/**
 * Reject matches whose immediately preceding token is a non-OTP identifier noun
 * (order/reference/invoice/ticket/badge/employee/billing/etc.).
 */
const NON_OTP_PRECEDING_LABEL_RE =
  /\b(?:order|invoice|ticket|ref(?:erence)?|case|receipt|booking|reservation|flight|badge|employee|emp|staff|tracking|shipment|account|acct|card|ending(?:\s+in)?|ext(?:ension)?|suite|apt|unit|room|po|claim|policy|member|customer|client|vendor|billing|zip|postal|deposit|amount|balance|total|id)\s*[:#-]?\s*$/i;

/**
 * Reject non-OTP compound nouns immediately preceding a bare `code`/`pin`
 * match (e.g. "zip code 94105", "billing code 551290", "employee code 123456").
 */
const NON_OTP_CODE_MODIFIER_RE =
  /\b(?:zip|postal|area|country|promo(?:tional)?|coupon|discount|referral|gift|voucher|error|status|exit|tracking|booking|reservation|flight|door|gate|building|product|item|sku|bar|qr|color|sort|routing|swift|iban|mcc|hs|billing|invoice|employee|emp|staff|client|customer|vendor|project|department|dept|service|services|account|acct|cost|gl|tax|vat|contract|reference|ref|case|claim|member|badge|access)\s+$/i;

/**
 * Commercial/HR/administrative message cues that disqualify loose bare `code`
 * matches (e.g. "Invoice #482910 for Acme Security Services (billing code: 551290)").
 */
const NON_OTP_COMMERCIAL_CONTEXT_RE =
  /\b(?:invoice|billing|payment\s+due|amount\s+due|payroll|salary|employee\s+id|employee\s+badge|security\s+services|security\s+deposit|security\s+guard|purchase\s+order)\b/i;

function normalizeCandidateCode(raw: string): ExtractedOtp | null {
  const trimmed = raw.trim();
  // Normalize `482-910`, `482 910`, `1234-5678` numeric groups into contiguous digits.
  if (/^\d{3}[- ]\d{3}$/.test(trimmed) || /^\d{4}[- ]\d{4}$/.test(trimmed)) {
    const digits = trimmed.replace(/[- ]/g, "");
    return { code: digits, format: "numeric" };
  }
  if (/^\d{4,8}$/.test(trimmed)) {
    return { code: trimmed, format: "numeric" };
  }
  // Alphanumeric codes must be 6–8 uppercase/digit chars containing at least one digit and one letter.
  if (/^[A-Z0-9]{6,8}$/.test(trimmed) && /\d/.test(trimmed) && /[A-Z]/.test(trimmed)) {
    return { code: trimmed, format: "alphanumeric" };
  }
  return null;
}

function hasNonOtpPrefixBeforeCapture(fullText: string, match: RegExpExecArray): boolean {
  const beforeMatch = fullText.slice(Math.max(0, match.index - 24), match.index);
  if (NON_OTP_CODE_MODIFIER_RE.test(beforeMatch)) return true;
  const captured = match[1];
  if (captured === undefined) return false;
  const captureOffset = match[0].indexOf(captured);
  if (captureOffset < 0) return false;
  const absoluteStart = match.index + captureOffset;
  const beforeCapture = fullText.slice(Math.max(0, absoluteStart - 32), absoluteStart);
  if (NON_OTP_PRECEDING_LABEL_RE.test(beforeCapture)) return true;
  // Also inspect the modifier immediately before the word `code` inside the match itself.
  const codeWordIdx = match[0].toLowerCase().indexOf("code");
  if (codeWordIdx > 0) {
    const beforeCodeWord = fullText.slice(
      Math.max(0, match.index + codeWordIdx - 24),
      match.index + codeWordIdx,
    );
    if (NON_OTP_CODE_MODIFIER_RE.test(beforeCodeWord)) return true;
  }
  return false;
}

function isPartOfPhoneOrCurrency(fullText: string, match: RegExpExecArray): boolean {
  const captured = match[1];
  if (captured === undefined) return false;
  const captureOffset = match[0].indexOf(captured);
  if (captureOffset < 0) return false;
  const start = match.index + captureOffset;
  const end = start + captured.length;
  const before = fullText.slice(Math.max(0, start - 6), start);
  const after = fullText.slice(end, Math.min(fullText.length, end + 6));
  if (/[$€£¥]\s*$/.test(before)) return true;
  if (/^\s*[-.]\d{3,4}\b/.test(after) && /\d{3}\s*[-.]\s*$/.test(before)) return true;
  return false;
}

/**
 * Extract a verification code from a single SMS/iMessage body.
 *
 * Strictly narrow: requires Apple/WebOTP `@domain #code` syntax, an explicit
 * verification/OTP cue syntactically tied to the extracted value (including
 * for `G-XXXXXX` Google codes), or an optional broker-configured trusted sender
 * template. Bare `code` without a verification cue (e.g. locker/billing/promo
 * codes), employee IDs, and invoices are rejected.
 */
export function extractOtpFromMessageText(
  text: string,
  options?: { readonly trustedSenderTemplates?: readonly RegExp[] },
): ExtractedOtp | null {
  const cleaned = cleanExtractedMessageText(text);
  if (cleaned === null) return null;

  // 1. Apple / WebOTP domain-bound format (`@example.com #482910`).
  const webOtp = WEB_OTP_RE.exec(cleaned);
  if (webOtp !== null) {
    const domain = webOtp[1]!.toLowerCase();
    const rawCode = webOtp[2]!.toUpperCase();
    const normalized = normalizeCandidateCode(rawCode);
    if (normalized !== null) {
      return { ...normalized, webOtpDomain: domain };
    }
  }

  // 2. Google `G-XXXXXX` format ONLY when tied directly to a verification cue.
  for (const googlePattern of [GOOGLE_CODE_BEFORE_CUE_RE, GOOGLE_CUE_BEFORE_CODE_RE]) {
    const googleMatch = googlePattern.exec(cleaned);
    if (googleMatch !== null && !hasNonOtpPrefixBeforeCapture(cleaned, googleMatch)) {
      return { code: googleMatch[1]!, format: "numeric" };
    }
  }

  // 3. Explicit verification-cue anchored patterns (always require cue tied to value).
  const isCommercialOrHrText = NON_OTP_COMMERCIAL_CONTEXT_RE.test(cleaned);
  for (const { pattern, disallowCommercial } of [
    { pattern: EXPLICIT_CUE_BEFORE_CODE_RE, disallowCommercial: false },
    { pattern: CODE_BEFORE_CUE_RE, disallowCommercial: true },
    { pattern: ACTION_TIED_CODE_RE, disallowCommercial: false },
  ]) {
    if (disallowCommercial && isCommercialOrHrText) continue;
    const match = pattern.exec(cleaned);
    if (match === null) continue;
    if (hasNonOtpPrefixBeforeCapture(cleaned, match)) continue;
    if (isPartOfPhoneOrCurrency(cleaned, match)) continue;
    const normalized = normalizeCandidateCode(match[1]!);
    if (normalized !== null) return normalized;
  }

  // 4. Optional broker-configured trusted sender templates (never enabled for arbitrary senders).
  if (options?.trustedSenderTemplates !== undefined) {
    for (const template of options.trustedSenderTemplates) {
      const match = template.exec(cleaned);
      if (match === null || match[1] === undefined) continue;
      if (hasNonOtpPrefixBeforeCapture(cleaned, match)) continue;
      if (isPartOfPhoneOrCurrency(cleaned, match)) continue;
      const normalized = normalizeCandidateCode(match[1]);
      if (normalized !== null) return normalized;
    }
  }

  return null;
}
