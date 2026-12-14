// Server-side RFC 6238 TOTP code generator.
// Keeps long-lived TOTP seeds inside the API vault; callers receive only an
// ephemeral code bound to a single time window.

import { createHmac } from "node:crypto";
import { parseTotpConfig } from "./totp-parse.js";

export {
  TOTP_FIELD_NAMES,
  decodeBase32,
  hasTotpField,
  isTotpFieldName,
  parseTotpConfig,
  validateTotpSecret,
  type ParsedTotpConfig,
  type TotpAlgorithm,
  type TotpFieldName,
  type TotpValidationResult,
} from "./totp-parse.js";

export interface GeneratedTotp {
  code: string;
  period: number;
  validUntil: Date;
}

export function generateTotp(secretOrUri: string, nowMs = Date.now()): GeneratedTotp | null {
  const config = parseTotpConfig(secretOrUri);
  if (config === null) return null;

  const counter = Math.floor(nowMs / 1000 / config.period);
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  counterBuf.writeUInt32BE(counter >>> 0, 4);

  const hmac = createHmac(config.algorithm, config.secretBytes).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const binary =
    ((hmac[offset]! & 0x7f) << 24) |
    ((hmac[offset + 1]! & 0xff) << 16) |
    ((hmac[offset + 2]! & 0xff) << 8) |
    (hmac[offset + 3]! & 0xff);

  const code = String(binary % 10 ** config.digits).padStart(config.digits, "0");
  const validUntil = new Date((counter + 1) * config.period * 1000);
  return { code, period: config.period, validUntil };
}

export function generateTotpCode(secretOrUri: string, nowMs = Date.now()): string | null {
  return generateTotp(secretOrUri, nowMs)?.code ?? null;
}
