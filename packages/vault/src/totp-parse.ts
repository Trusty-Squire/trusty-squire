// Isomorphic RFC 6238 TOTP parser and validator.
// Zero Node built-in imports so both `apps/web` (browser bundle) and `apps/api`
// share one canonical validation boundary.

export const TOTP_FIELD_NAMES = ["totp_secret", "otp_secret", "otpauth", "totp"] as const;
export type TotpFieldName = (typeof TOTP_FIELD_NAMES)[number];

const TOTP_FIELD_SET: ReadonlySet<string> = new Set(TOTP_FIELD_NAMES);

export function isTotpFieldName(name: string): boolean {
  return TOTP_FIELD_SET.has(name.trim().toLowerCase());
}

export function hasTotpField(fieldNames: readonly string[]): boolean {
  return fieldNames.some((name) => isTotpFieldName(name));
}

export type TotpAlgorithm = "sha1" | "sha256" | "sha512";

export interface ParsedTotpConfig {
  /** Normalized uppercase Base32 secret (whitespace/hyphens/padding stripped). */
  secret: string;
  secretBytes: Uint8Array;
  digits: number;
  period: number;
  algorithm: TotpAlgorithm;
  issuer?: string;
  accountName?: string;
}

export type TotpValidationResult =
  | { ok: true; normalized: string; config: ParsedTotpConfig }
  | { ok: false; error: "invalid_totp_secret" | "unsupported_otp_type" };

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
// Minimum 80-bit (10 decoded bytes = 16 Base32 chars) secret per RFC 4226 §4
// recommendation — catches accidental short strings/passwords while accepting
// all standard authenticator keys (16+ Base32 chars).
const MIN_SECRET_BYTES = 10;

export function decodeBase32(input: string): Uint8Array | null {
  const compact = input.toUpperCase().replace(/[\s-]+/g, "");
  if (compact.length === 0) return null;

  let unpadded = compact;
  const firstPad = compact.indexOf("=");
  if (firstPad !== -1) {
    // RFC 4648 §6: padding may only appear at the end, total length must be a
    // multiple of 8, and only 1, 3, 4, or 6 '=' characters are legal.
    if (compact.length % 8 !== 0) return null;
    for (let i = firstPad; i < compact.length; i += 1) {
      if (compact[i] !== "=") return null;
    }
    const padLen = compact.length - firstPad;
    if (padLen !== 1 && padLen !== 3 && padLen !== 4 && padLen !== 6) return null;
    unpadded = compact.slice(0, firstPad);
  }

  // Legal unpadded Base32 lengths mod 8 are 0, 2, 4, 5, 7 (1, 3, 6 cannot form valid bytes).
  const rem = unpadded.length % 8;
  if (unpadded.length === 0 || rem === 1 || rem === 3 || rem === 6) return null;

  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (let i = 0; i < unpadded.length; i += 1) {
    const idx = BASE32_ALPHABET.indexOf(unpadded[i]!);
    if (idx < 0) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  // RFC 4648 §3.5 canonical encoding: unused trailing bits in the final symbol must be 0.
  if (bits > 0 && (value & ((1 << bits) - 1)) !== 0) return null;

  if (out.length < MIN_SECRET_BYTES) return null;
  return new Uint8Array(out);
}

function parseStrictInt(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const value = Number.parseInt(raw, 10);
  return Number.isSafeInteger(value) ? value : null;
}

export function validateTotpSecret(input: string): TotpValidationResult {
  const trimmed = input.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: "invalid_totp_secret" };
  }

  let rawSecret = trimmed;
  let digits = 6;
  let period = 30;
  let algorithm: TotpAlgorithm = "sha1";
  let issuer: string | undefined;
  let accountName: string | undefined;
  let isUri = false;

  if (/^otpauth:\/\//i.test(trimmed)) {
    isUri = true;
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return { ok: false, error: "invalid_totp_secret" };
    }
    const kind = parsed.hostname.toLowerCase();
    if (kind !== "totp") {
      return { ok: false, error: "unsupported_otp_type" };
    }
    const secretParam = parsed.searchParams.get("secret");
    if (secretParam === null || secretParam.trim().length === 0) {
      return { ok: false, error: "invalid_totp_secret" };
    }
    rawSecret = secretParam;

    const digitsParam = parsed.searchParams.get("digits");
    if (digitsParam !== null && digitsParam.trim().length > 0) {
      const parsedDigits = parseStrictInt(digitsParam.trim());
      if (parsedDigits === null || parsedDigits < 4 || parsedDigits > 10) {
        return { ok: false, error: "invalid_totp_secret" };
      }
      digits = parsedDigits;
    }

    const periodParam = parsed.searchParams.get("period");
    if (periodParam !== null && periodParam.trim().length > 0) {
      const parsedPeriod = parseStrictInt(periodParam.trim());
      if (parsedPeriod === null || parsedPeriod < 5 || parsedPeriod > 300) {
        return { ok: false, error: "invalid_totp_secret" };
      }
      period = parsedPeriod;
    }

    const algParam = parsed.searchParams.get("algorithm");
    if (algParam !== null && algParam.trim().length > 0) {
      const alg = algParam.trim().toLowerCase();
      if (alg !== "sha1" && alg !== "sha256" && alg !== "sha512") {
        return { ok: false, error: "invalid_totp_secret" };
      }
      algorithm = alg;
    }

    const issuerParam = parsed.searchParams.get("issuer")?.trim();
    if (issuerParam) issuer = issuerParam;

    let rawLabel: string;
    try {
      rawLabel = decodeURIComponent(parsed.pathname.replace(/^\/+/, "")).trim();
    } catch {
      return { ok: false, error: "invalid_totp_secret" };
    }
    if (rawLabel.length > 0) {
      const colonIdx = rawLabel.indexOf(":");
      if (colonIdx > 0) {
        if (!issuer) issuer = rawLabel.slice(0, colonIdx).trim() || undefined;
        accountName = rawLabel.slice(colonIdx + 1).trim() || undefined;
      } else {
        accountName = rawLabel;
      }
    }
  }

  const secretBytes = decodeBase32(rawSecret);
  if (secretBytes === null) {
    return { ok: false, error: "invalid_totp_secret" };
  }
  const normalizedSecret = rawSecret.toUpperCase().replace(/[\s-]+/g, "").replace(/=+$/, "");

  const config: ParsedTotpConfig = {
    secret: normalizedSecret,
    secretBytes,
    digits,
    period,
    algorithm,
    ...(issuer !== undefined ? { issuer } : {}),
    ...(accountName !== undefined ? { accountName } : {}),
  };

  return {
    ok: true,
    normalized: isUri ? trimmed : normalizedSecret,
    config,
  };
}

export function parseTotpConfig(input: string): ParsedTotpConfig | null {
  const result = validateTotpSecret(input);
  return result.ok ? result.config : null;
}
