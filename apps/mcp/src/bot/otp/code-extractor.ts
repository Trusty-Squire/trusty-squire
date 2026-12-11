/**
 * Narrow macOS Messages OTP parsing helpers:
 * - Apple CoreData timestamp normalization (nanosecond and second scales since 2001-01-01T00:00:00Z)
 * - macOS Ventura/Sonoma/Sequoia `attributedBody` (`streamtyped` `NSAttributedString`) UTF-8 extraction
 * - Verification-code extraction (strictly requires OTP/verification cues; rejects general texts)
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

const OTP_INTENT_CUE_RE =
  /\b(?:code|otp|passcode|pin|verif(?:y|ication)|authenticat(?:e|ion)|2fa|mfa|one[- ]?time|security|login|log[- ]?in|sign[- ]?in|confirm(?:ation)?|token|challenge|access)\b/i;

const WEB_OTP_RE =
  /(?:^|\s)@([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)\s+#([A-Za-z0-9]{3,4}[- ]?[A-Za-z0-9]{3,4}|[A-Za-z0-9]{4,10})\b/i;

const GOOGLE_PREFIX_RE = /\bG-(\d{6})\b/;

const KEYWORD_FOLLOWED_CODE_RE =
  /\b(?:(?:verification|security|login|log[- ]?in|sign[- ]?in|one[- ]?time|authentication|confirmation|access|2fa|mfa|sms|temporary|temp)\s+){0,2}(?:code|otp|passcode|pin)\b(?:\s+(?:is|for\s+[\w.-]+(?:\s+[\w.-]+)?\s+is))?\s*(?::|#|-|\s)\s*(\d{3}[- ]\d{3}|\d{4}[- ]\d{4}|\d{4,8}|(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{6,8})\b/i;

const CODE_PRECEDED_KEYWORD_RE =
  /\b(\d{3}[- ]\d{3}|\d{4}[- ]\d{4}|\d{4,8}|(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{6,8})\s+(?:is\s+your|is\s+the)\s+(?:[\w.-]+\s+){0,3}(?:verification|security|login|log[- ]?in|sign[- ]?in|one[- ]?time|authentication|confirmation|access|2fa|mfa)?\s*(?:code|otp|passcode|pin)\b/i;

const COLON_HASH_CODE_RE =
  /\b(?:code|otp|passcode|pin)\s*[:#]\s*(\d{3}[- ]\d{3}|\d{4}[- ]\d{4}|\d{4,8}|(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{6,8})\b/i;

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

function isLikelyCalendarYear(code: string): boolean {
  if (!/^\d{4}$/.test(code)) return false;
  const n = Number(code);
  return n >= 1900 && n <= 2099;
}

function stripNonOtpNumericNoise(text: string): string {
  return text
    // Strip URLs so path/query numbers aren't misread as OTPs.
    .replace(/https?:\/\/\S+/gi, " ")
    // Strip phone numbers (+1-800-555-0199, (555) 123-4567, 800-555-0199).
    .replace(/(?:\+\d{1,3}[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]\d{3}[\s.-]\d{4}\b/g, " ")
    // Strip currency values ($1234, $1,500.00, EUR 2000).
    .replace(/[$€£¥]\s*\d[\d,.]*/g, " ")
    // Strip durations ("10 minutes", "15 mins", "60 seconds", "24 hours").
    .replace(/\b\d+\s*(?:min(?:ute)?s?|sec(?:ond)?s?|hours?|hrs?|days?)\b/gi, " ");
}

/**
 * Extract a verification code from a single SMS/iMessage body.
 *
 * Strictly narrow: returns `null` unless the message contains explicit
 * OTP/verification cues (or Apple WebOTP `@domain #code` syntax) so regular
 * personal messages are never mistaken for login codes.
 */
export function extractOtpFromMessageText(text: string): ExtractedOtp | null {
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

  // Strictly require verification/OTP context cues for all non-WebOTP messages.
  if (!OTP_INTENT_CUE_RE.test(cleaned)) {
    return null;
  }

  // 2. Google `G-XXXXXX` verification code format.
  const googleMatch = GOOGLE_PREFIX_RE.exec(cleaned);
  if (googleMatch !== null) {
    return { code: googleMatch[1]!, format: "numeric" };
  }

  // 3. Explicitly labeled keyword-followed code (e.g., "Your verification code is 482910").
  const afterKeyword = KEYWORD_FOLLOWED_CODE_RE.exec(cleaned);
  if (afterKeyword !== null) {
    const normalized = normalizeCandidateCode(afterKeyword[1]!);
    if (normalized !== null) return normalized;
  }

  // 4. Code followed by explicit keyword (e.g., "482910 is your Stripe verification code").
  const beforeKeyword = CODE_PRECEDED_KEYWORD_RE.exec(cleaned);
  if (beforeKeyword !== null) {
    const normalized = normalizeCandidateCode(beforeKeyword[1]!);
    if (normalized !== null) return normalized;
  }

  // 5. Colon/hash labeled code ("Code: 482910", "OTP #A7K9P2").
  const colonHash = COLON_HASH_CODE_RE.exec(cleaned);
  if (colonHash !== null) {
    const normalized = normalizeCandidateCode(colonHash[1]!);
    if (normalized !== null) return normalized;
  }

  // 6. Fallback standalone numeric code in an OTP-cued message after stripping noise.
  const scrubbed = stripNonOtpNumericNoise(cleaned);
  const groupedNumeric = /\b(\d{3}[- ]\d{3})\b/.exec(scrubbed);
  if (groupedNumeric !== null) {
    const normalized = normalizeCandidateCode(groupedNumeric[1]!);
    if (normalized !== null) return normalized;
  }

  const standaloneMatches = Array.from(scrubbed.matchAll(/\b(\d{4,8})\b/g)).map((m) => m[1]!);
  // Prefer 6-digit codes, then 5/7/8-digit, then non-year 4-digit codes.
  const sixDigit = standaloneMatches.find((m) => m.length === 6);
  if (sixDigit !== undefined) return { code: sixDigit, format: "numeric" };

  const fiveToEight = standaloneMatches.find((m) => m.length >= 5 && m.length <= 8);
  if (fiveToEight !== undefined) return { code: fiveToEight, format: "numeric" };

  const fourDigit = standaloneMatches.find((m) => m.length === 4 && !isLikelyCalendarYear(m));
  if (fourDigit !== undefined) return { code: fourDigit, format: "numeric" };

  return null;
}
