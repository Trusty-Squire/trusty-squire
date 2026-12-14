import { parse, type AnyNode } from "acorn";
import { simple } from "acorn-walk";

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
  /\btspb_[a-zA-Z0-9_-]{43}/g,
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

export function sensitiveCategory(values: string[], source = false): string | undefined {
  for (const value of values) {
    for (const text of new Set([value, decoded(value)])) {
      for (const [category, pattern] of rules) {
        // Identifier assignments are checked against the parsed literal on the right.
        if (source && (category === "password" || category === "secret")) continue;
        if (pattern.test(text)) return category;
      }
      if (
        source &&
        /(?:password|passwd|pwd)[^\n]{0,120}(?:\.fill\(|\.type\(|,|\.value\s*=)\s*["'`][^"'`]/i.test(
          text,
        )
      )
        return "password";
      if (TOKEN_PATTERNS.some((re) => text.search(re) >= 0)) return "token";
      if (HTML_SECRET_PATTERNS.some(([re]) => text.search(re) >= 0)) return "secret";
    }
  }
  return undefined;
}

// Parse as a REPL body without ever compiling or invoking submitted code.
export function inspectSnippet(code: string): {
  category?: string;
  strings: string[];
  valid: boolean;
} {
  const strings: string[] = [];
  const assignments: string[] = [];
  const category = sensitiveCategory([code], true);
  if (category) return { category, strings, valid: false };
  try {
    const program = parse(code, {
      ecmaVersion: "latest",
      allowAwaitOutsideFunction: true,
      allowReturnOutsideFunction: true,
      onComment: (_block, text) => strings.push(text),
    });
    // The walker visits children first. Reuse their values and bound the
    // intermediate text produced by chains of concatenations.
    const combined = new Map<AnyNode, string>();
    let combinedLength = 0;
    function value(node: AnyNode): string | undefined {
      if (node.type === "Literal" && node.value != null) return String(node.value);
      if (node.type === "TemplateLiteral" && !node.expressions.length)
        return node.quasis[0]?.value.cooked ?? undefined;
      return combined.get(node);
    }
    function assignment(key: AnyNode, rhs: AnyNode) {
      if (key.type === "MemberExpression") key = key.property;
      const name =
        key.type === "Identifier" || key.type === "PrivateIdentifier" ? key.name : value(key);
      const literal =
        rhs.type === "TemplateLiteral"
          ? rhs.quasis.map((part) => part.value.cooked ?? part.value.raw).join("")
          : value(rhs);
      if (name && literal) assignments.push(name + "=" + literal);
    }
    simple(program, {
      Literal(node) {
        if (typeof node.value === "string") strings.push(node.value);
      },
      TemplateLiteral(node) {
        for (const part of node.quasis) strings.push(part.value.cooked ?? part.value.raw);
      },
      BinaryExpression(node) {
        if (node.operator !== "+") return;
        const left = value(node.left);
        const right = value(node.right);
        if (left === undefined || right === undefined) return;
        const literal = left + right;
        combinedLength += literal.length;
        if (combinedLength > 256 * 1024) throw new Error("Too much combined literal text");
        combined.set(node, literal);
        strings.push(literal);
      },
      AssignmentExpression(node) {
        assignment(node.left, node.right);
      },
      AssignmentPattern(node) {
        assignment(node.left, node.right);
      },
      VariableDeclarator(node) {
        if (node.init) assignment(node.id, node.init);
      },
      PropertyDefinition(node) {
        if (node.value) assignment(node.key, node.value);
      },
      Property(node) {
        assignment(node.key, node.value);
      },
    });
    const match = sensitiveCategory([...strings, ...assignments]);
    return match ? { category: match, strings, valid: false } : { strings, valid: true };
  } catch {
    return { strings, valid: false };
  }
}
