export const TOKEN_PATTERNS: ReadonlyArray<RegExp> = [
  /\bsk-or-v1-[a-f0-9]{40,80}/gi,
  /\bsk-ant-[a-zA-Z0-9_\-]{40,120}/g,
  /\bsk-proj-[a-zA-Z0-9_\-]{40,200}/g,
  /\bsk-[a-zA-Z0-9]{40,60}/g,
  /\bsk_(?:live|test)_[a-zA-Z0-9]{20,}/g,
  /\bre_[a-zA-Z0-9_]{20,}/g,
  /\bSG\.[a-zA-Z0-9_\-]{20,}\.[a-zA-Z0-9_\-]{20,}/g,
  /\bkey-[a-f0-9]{32}/g,
  /\bsntr[su]_[A-Za-z0-9_=\-]{20,}/g,
  /\brnd_[a-zA-Z0-9]{20,}/g,
  /\bpscale_tkn_[A-Za-z0-9]{30,}/gi,
  /\bsbp_[A-Za-z0-9]{30,}/gi,
  /\bnapi_[a-zA-Z0-9]{30,80}/g,
  /\br8_[a-zA-Z0-9]{30,60}/g,
  /\b[A-Za-z0-9]{6,12}\.[A-Za-z0-9]{30,50}\b/g,
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\|[A-Za-z0-9_\-]{30,80}\b/gi,
  /\beyJ[A-Za-z0-9_\-]{20,}\.eyJ[A-Za-z0-9_\-]{20,}\.[A-Za-z0-9_\-]{20,}\b/g,
  /\btsm_[A-Za-z0-9]{30,}/g,
  /\bddp_[A-Za-z0-9]{30,}/g,
  /\bwhsec_[A-Za-z0-9+/=]{20,}/g,
  /\bcfut_[A-Za-z0-9]{40,}/g,
  /\bcfat_[A-Za-z0-9]{40,}/g,
  /\bnpm_[A-Za-z0-9]{30,}/g,
];

export const HTML_SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(\bname=["'](?:cf-turnstile-response|g-recaptcha-response|h-captcha-response)["'][^>]*\bvalue=["'])[^"']{16,}(["'])/gi,
    "$1REDACTED$2",
  ],
  [
    /(["']?(?:cf-turnstile-response|g-recaptcha-response|h-captcha-response)["']?\s*[:=]\s*["'])[^"']{16,}(["'])/gi,
    "$1REDACTED$2",
  ],
  [
    /(["']?(?:authorization|cookie|set-cookie|x-api-key|x-auth-token)["']?\s*[:=]\s*["'])[^"'\n]{12,}(["'])/gi,
    "$1REDACTED$2",
  ],
  [/(\bBearer\s+)[A-Za-z0-9._\-]{16,}/gi, "$1REDACTED"],
  [/(<input\b[^>]*\btype=["']password["'][^>]*\bvalue=["'])[^"']+(["'])/gi, "$1REDACTED$2"],
  [/(<input\b[^>]*\bvalue=["'])[^"']+(["'][^>]*\btype=["']password["'])/gi, "$1REDACTED$2"],
];

// Inspect common source escapes as text. Never evaluate submitted JavaScript.
export function decoded(text: string) {
  return text.replace(
    /\\(?:u\{([\da-f]{1,6})\}|u([\da-f]{4})|x([\da-f]{2})|([/@.:"'\\]))|%([\da-f]{2})/gi,
    (match, wide, unicode, hex, literal, percent) => {
      if (literal) return literal;
      const point = parseInt(wide ?? unicode ?? hex ?? percent, 16);
      return point <= 0x10ffff ? String.fromCodePoint(point) : match;
    },
  );
}

const rules: [string, RegExp][] = [
  ["email", /[^\s@"'<>]{1,64}@[^\s@"'<>]+\.[\p{L}]{2,}/u],
  ["card", /(?:\d[ -]?){13,19}/],
  ["phone", /\+\d(?:[ ().-]*\d){9,14}|\b\d{3}[-. ]\d{3}[-. ]\d{4}\b/],
  [
    "personal_data",
    /(?:first[-_ ]?name|last[-_ ]?name|full[-_ ]?name|address|phone|birthdate|username)[^\n]{0,80}(?:\.fill\(|\.type\(|,|\.value\s*=)\s*["'`][^"'`]/i,
  ],
  ["ssn", /\b\d{3}-\d{2}-\d{4}\b/],
  [
    "password",
    /(?:password|passwd|pwd|passphrase)["'`\s]*[:=]\s*["'`]?[^\s"'`]|(?:password|passwd|pwd)[^\n]{0,120}(?:\.fill\(|\.type\(|,|\.value\s*=)\s*["'`][^"'`]/i,
  ],
  [
    "token",
    /\b(?:sk[-_]|re_|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{6,}|\bBearer\s+\S+|eyJ[\w-]+\.[\w-]+\.[\w-]+|\bAKIA[A-Z0-9]{16}\b|-----BEGIN [\w ]*PRIVATE KEY/i,
  ],
  [
    "secret",
    /(?:\bapi[-_]?key|token|secret|authorization|cookie|session[-_]?id|otp|cvv|\bpin|first[-_ ]?name|last[-_ ]?name|full[-_ ]?name|address|username|birthdate|phone|[?&](?:key|code|session|signature|auth))["'`\s]*[:=]\s*["'`]?[^\s"'`]|https?:\/\/[^/\s]+@/i,
  ],
];

export function sensitiveCategory(values: string[]): string | undefined {
  for (const value of values) {
    for (const text of new Set([value, decoded(value)])) {
      for (const [category, pattern] of rules) if (pattern.test(text)) return category;
      if (TOKEN_PATTERNS.some((re) => text.search(re) >= 0)) return "token";
      if (HTML_SECRET_PATTERNS.some(([re]) => text.search(re) >= 0)) return "secret";
    }
  }
  return undefined;
}
