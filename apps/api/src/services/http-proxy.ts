// Hardened server-side HTTP proxy for use_credential (multi-field).
//
// The agent describes an outbound call with ${SECRET} / ${SECRET.<field>}
// / ${SECRET_JSON[.field]} placeholders; the server injects the
// credential's decrypted fields and dispatches. The secret never crosses
// back to the agent, and never appears in any audit row or log line.
//
// ${SECRET}            → the field named "value", or the sole field
// ${SECRET.access_key} → that named field
// ${SECRET_JSON[.f]}   → JSON-escaped variant
//
// Guards (unchanged from the single-secret version, applied per field):
//   - placeholders rejected in url / method / header keys
//   - resolved values rejected if they contain CR/LF/NUL
//   - resulting header value capped at 8KB
//   - https-only, hostname resolved once + IP pinned (no rebinding),
//     post-resolution IP checked against private/link-local/CGNAT/NAT64
//   - MIME allowlist (skipped for a status that carries no body), Set-Cookie
//     stripped. execute() buffers for use_credential, so maxResponseBytes bounds
//     it on BOTH sides of any decoder — declared length, wire bytes, and
//     inflated output. executeStream() holds nothing, so it forwards headers and
//     body bytes as they arrive with no size gate at all.

import { lookup as dnsLookup } from "node:dns";
import { request as httpsRequest } from "node:https";
import { request as httpRequest } from "node:http";
import { isIP } from "node:net";
import { PassThrough, Transform, pipeline } from "node:stream";
import type { Readable } from "node:stream";
import {
  isBlockedVaultFetchAddress,
  isBlockedVaultFetchHostname,
  isVaultFetchHostAllowed,
  matchesVaultFetchRoutePrefix,
} from "@trusty-squire/skill-schema";
import { isRegistrableDomain, proxyErrorClass, type ProxyBodyOutcome } from "@trusty-squire/vault";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

// node:https/node:http send no User-Agent by default, and some providers
// (e.g. Zenodo) reject a header-less request with 403 as suspected scraping.
// Send a default UA on every proxied call; callers may still override it.
const DEFAULT_USER_AGENT = "trusty-squire/1.0 (+https://trustysquire.ai)";

export interface ProxyHttpRequest {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
  // Query params injected server-side AFTER the host allowlist check. This
  // is the sanctioned channel for APIs that authenticate via a query-string
  // key (FRED's `api_key`, some gov/weather APIs) — a `${SECRET}` is allowed
  // in a query VALUE here but still banned in `url` itself, so the secret
  // never appears in the agent-supplied URL that gets host-checked + audited.
  // Values are substituted + appended to the URL's searchParams at dispatch.
  query?: Record<string, string>;
}

export interface ProxyResult {
  status: number;
  headers: Record<string, string>;
  body: string;
  truncated: boolean;
}

// Headers are sanitised and ready to forward; `body` is the live upstream
// byte stream (already decompressed when we decoded).
export interface StreamedProxyResult {
  status: number;
  headers: Record<string, string>;
  body: Readable;
  truncated: boolean;
  // Settles once the pass-through ends or is torn down: the count of bytes
  // forwarded to the caller — decompressed, when a decoder ran, so it matches
  // what the buffered path records — plus, when the body did not finish, what
  // cut it short. The audit store records the completed outcome.
  bodyComplete: Promise<ProxyBodyOutcome>;
}

export type ProxyErrorCode =
  | "secret_in_url"
  | "secret_in_method"
  | "secret_in_header_key"
  | "secret_unsafe_chars"
  | "secret_field_missing"
  | "secret_ambiguous"
  | "header_too_large"
  | "not_https"
  | "invalid_url"
  | "blocked_address"
  | "dns_failed"
  | "host_not_allowed"
  | "route_not_allowed"
  | "method_not_allowed"
  | "redirect_not_allowed"
  | "too_many_redirects"
  | "response_too_large"
  | "request_too_large"
  | "unsupported_response_type"
  | "upstream_error"
  | "timeout";

export interface ProxyRouteRule {
  readonly host: string;
  readonly paths?: readonly string[];
  readonly pathPrefixes?: readonly string[];
  readonly methods?: readonly string[];
}

export interface ProxyDestinationPolicy {
  readonly allowedHosts?: readonly string[];
  readonly allowedHostLayers?: readonly (readonly string[])[];
  readonly routes?: readonly ProxyRouteRule[];
  readonly routeLayers?: readonly (readonly ProxyRouteRule[])[];
  readonly allowedMethods?: readonly string[];
  readonly maxRedirects?: number;
  readonly crossOriginRedirectPolicy?: "refuse" | "strip_auth";
  readonly maxResponseBytes?: number;
  readonly timeoutMs?: number;
  readonly strictAddressBlocking?: boolean;
}

export class ProxyError extends Error {
  constructor(
    public readonly code: ProxyErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ProxyError";
  }
}

// Field name is everything up to the closing brace, so credentials
// whose field labels contain spaces / hyphens / dots (the vault UI
// allows them, e.g. "Api key") can still be referenced as
// ${SECRET.Api key}. The `}` terminator bounds the match (it can't span
// a real brace), and the resolved VALUE is still CR/LF/NUL-checked, so
// widening the NAME class is safe. Previously [A-Za-z0-9_]+ silently
// failed to match such names → the literal placeholder shipped upstream.
const TOKEN_SRC = "\\$\\{SECRET(_JSON|_BASIC)?(?:\\.([^}]+))?\\}";
const MAX_HEADER_VALUE_BYTES = 8 * 1024;
const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024;
// Hop-by-hop headers plus content-length: a streamed reply is chunked, so a
// forwarded Content-Length would lie about (or race) the bytes we actually send.
const STREAM_RESPONSE_DROP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
]);

// ── Pure: secret substitution ──────────────────────────────────

export function jsonEscapeSecret(secret: string): string {
  const quoted = JSON.stringify(secret);
  return quoted.slice(1, -1);
}

function hasToken(s: string): boolean {
  return new RegExp(TOKEN_SRC).test(s);
}

// Resolve a single placeholder to its field value (throws on missing /
// ambiguous). `name` undefined → ${SECRET}: the "value" field, or the
// sole field if there's exactly one.
function resolveField(fields: Record<string, string>, name: string | undefined): string {
  if (name !== undefined) {
    const v = fields[name];
    if (v === undefined) {
      throw new ProxyError("secret_field_missing", `credential has no field '${name}'`);
    }
    return v;
  }
  if (fields.value !== undefined) return fields.value;
  const keys = Object.keys(fields);
  if (keys.length === 1) return fields[keys[0]!]!;
  // Multiple fields, no "value": prefer the ONE whose name reads as the secret
  // (api_key/secret/token/key/password), excluding metadata (id/name/label). This
  // lets a bare ${SECRET} — e.g. an egress grant's `Bearer ${SECRET}` — resolve on
  // a multi-field credential (Deepgram id/name/secret) instead of erroring.
  const SECRETISH =
    /(?:secret|api[_-]?key|access[_-]?key|auth[_-]?token|\btoken\b|password|private[_-]?key|\bkey\b)/i;
  const NON_SECRET =
    /^(?:id|name|label|username|user|email|public[_-]?key|client[_-]?id|account[_-]?id)$/i;
  const secretish = keys.filter((k) => SECRETISH.test(k) && !NON_SECRET.test(k));
  if (secretish.length === 1) return fields[secretish[0]!]!;
  throw new ProxyError(
    "secret_ambiguous",
    "credential has multiple fields — use ${SECRET.<field>}",
  );
}

function substituteAll(s: string, fields: Record<string, string>): string {
  return s.replace(
    new RegExp(TOKEN_SRC, "g"),
    (_m, variant: string | undefined, name: string | undefined) => {
      if (variant === "_BASIC") {
        // Basic auth: base64("<username>:<secret>"), or base64("<secret>:") when
        // no username (key-as-username, blank-password). The username rides in the
        // `.` slot — ${SECRET_BASIC} vs ${SECRET_BASIC.<username>} — so the secret
        // itself is always the default field, never a named one.
        const secret = resolveField(fields, undefined);
        const userpass = name !== undefined ? `${name}:${secret}` : `${secret}:`;
        return Buffer.from(userpass, "utf8").toString("base64");
      }
      const value = resolveField(fields, name);
      return variant === "_JSON" ? jsonEscapeSecret(value) : value;
    },
  );
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Collect exact secret spellings (raw, JSON-escaped, URL-encoded, and any
 * Basic-auth base64 tokens) for credential values actually substituted into
 * the outbound HTTP request so upstream responses cannot echo injected
 * credentials back to `vault.fetch` / `mcp fetch` callers without dropping
 * successful upstream replies.
 */
export function collectProxyRedactionNeedles(
  http: ProxyHttpRequest,
  fields: Record<string, string>,
  opts: { bodyVerbatim?: boolean } = {},
): string[] {
  const needles = new Set<string>();
  const addSecretVariants = (raw: string): void => {
    if (raw.length === 0) return;
    needles.add(raw);
    const escaped = jsonEscapeSecret(raw);
    if (escaped.length > 0) needles.add(escaped);
    try {
      const encoded = encodeURIComponent(raw);
      if (encoded.length > 0) {
        needles.add(encoded);
        if (encoded !== raw) {
          needles.add(encoded.toLowerCase());
        }
      }
    } catch {
      // Ignore malformed surrogate sequences.
    }
  };
  const scanTemplate = (source: string | undefined): void => {
    if (source === undefined) return;
    const re = new RegExp(TOKEN_SRC, "g");
    let match: RegExpExecArray | null;
    while ((match = re.exec(source)) !== null) {
      try {
        if (match[1] === "_BASIC") {
          const secret = resolveField(fields, undefined);
          addSecretVariants(secret);
          const userpass = match[2] !== undefined ? `${match[2]}:${secret}` : `${secret}:`;
          needles.add(Buffer.from(userpass, "utf8").toString("base64"));
        } else {
          const value = resolveField(fields, match[2]);
          addSecretVariants(value);
        }
      } catch {
        // Resolution errors are handled in substituteSecret.
      }
    }
  };
  for (const value of Object.values(http.headers ?? {})) scanTemplate(value);
  for (const value of Object.values(http.query ?? {})) scanTemplate(value);
  if (opts.bodyVerbatim !== true) scanTemplate(http.body);
  return [...needles].sort((a, b) => b.length - a.length);
}

function redactCaseInsensitive(text: string, needles: readonly string[], replacement: string): string {
  if (text.length === 0 || needles.length === 0) return text;
  let scrubbed = text;
  for (const needle of needles) {
    const pattern = new RegExp(escapeRegExp(needle), "gi");
    if (pattern.test(scrubbed)) {
      scrubbed = scrubbed.replace(pattern, replacement);
    }
  }
  return scrubbed;
}

export function redactProxyText(text: string, needles: readonly string[]): string {
  if (text.length === 0 || needles.length === 0) return text;
  let scrubbed = text;
  for (const needle of needles) {
    if (scrubbed.includes(needle)) {
      scrubbed = scrubbed.split(needle).join("[REDACTED]");
    }
  }
  return scrubbed;
}

const JSON_TOKEN_RE =
  /\s+|[{}\[\]:,]|"(?:\\.|[^"\\])*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/gy;

const EXACT_DECIMAL_RE = /^([+-])?(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;

/**
 * Canonicalize any exact decimal literal to `(sign)(significantDigits)e(exp10)`
 * using arbitrary-precision string + BigInt math (zero IEEE-754 float rounding).
 */
export function canonicalDecimalValue(raw: string): string | null {
  const match = EXACT_DECIMAL_RE.exec(raw);
  if (match === null) return null;
  const sign = match[1] === "-" ? "-" : "";
  const intPart = match[2]!;
  const fracPart = match[3] ?? "";
  const expRaw = match[4] !== undefined ? BigInt(match[4]) : 0n;
  const digits = intPart + fracPart;
  let firstNonZero = -1;
  for (let i = 0; i < digits.length; i += 1) {
    if (digits.charCodeAt(i) !== 48 /* '0' */) {
      firstNonZero = i;
      break;
    }
  }
  if (firstNonZero === -1) return "0";
  let lastNonZero = digits.length - 1;
  while (lastNonZero > firstNonZero && digits.charCodeAt(lastNonZero) === 48) {
    lastNonZero -= 1;
  }
  const sig = digits.slice(firstNonZero, lastNonZero + 1);
  const normalizedExp = expRaw + BigInt(intPart.length - firstNonZero - 1);
  return `${sign}${sig}e${normalizedExp.toString()}`;
}

function redactValidJsonTokens(body: string, needles: readonly string[]): string | null {
  const numericNeedleSet = new Set<string>();
  for (const needle of needles) {
    const canonical = canonicalDecimalValue(needle);
    if (canonical !== null) numericNeedleSet.add(canonical);
  }
  JSON_TOKEN_RE.lastIndex = 0;
  const parts: string[] = [];
  let consumed = 0;
  let match: RegExpExecArray | null;
  while ((match = JSON_TOKEN_RE.exec(body)) !== null) {
    consumed = JSON_TOKEN_RE.lastIndex;
    const token = match[0];
    const first = token.charCodeAt(0);
    if (first === 34 /* " */) {
      const decoded = JSON.parse(token) as string;
      const scrubbed = redactProxyText(decoded, needles);
      parts.push(scrubbed === decoded ? token : JSON.stringify(scrubbed));
    } else if (
      (first >= 48 && first <= 57) /* 0-9 */ ||
      first === 45 /* - */
    ) {
      const canonical = canonicalDecimalValue(token);
      parts.push(canonical !== null && numericNeedleSet.has(canonical) ? '"[REDACTED]"' : token);
    } else if (token === "true" || token === "false" || token === "null") {
      parts.push(needles.includes(token) ? '"[REDACTED]"' : token);
    } else {
      parts.push(token);
    }
  }
  if (consumed !== body.length) return null;
  return parts.join("");
}

/**
 * Redact echoed secret values in an upstream response body while preserving
 * valid JSON and unrelated scalar values (strings, keys, numbers of any
 * precision, booleans, null).
 */
export function redactProxyBody(
  body: string,
  needles: readonly string[],
  contentType?: string,
): string {
  if (body.length === 0 || needles.length === 0) return body;
  const trimmed = body.trimStart();
  const isJsonLike =
    (contentType !== undefined && /json/i.test(contentType)) ||
    trimmed.startsWith("{") ||
    trimmed.startsWith("[") ||
    trimmed.startsWith('"');
  if (isJsonLike) {
    try {
      JSON.parse(body);
      const scrubbed = redactValidJsonTokens(body, needles);
      if (scrubbed !== null) return scrubbed;
    } catch {
      // Fall back to text scrubbing when body is not valid JSON.
    }
  }
  return redactProxyText(body, needles);
}

const VALID_HTTP_HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export function redactProxyHeaders(
  headers: Record<string, string>,
  needles: readonly string[],
): Record<string, string> {
  if (needles.length === 0) return headers;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const safeKey = redactCaseInsensitive(k, needles, "redacted");
    if (!VALID_HTTP_HEADER_NAME.test(safeKey)) {
      continue;
    }
    const safeVal = redactProxyText(v, needles);
    out[safeKey] = out[safeKey] !== undefined ? `${out[safeKey]}, ${safeVal}` : safeVal;
  }
  return out;
}

export function substituteSecret(
  http: ProxyHttpRequest,
  fields: Record<string, string>,
  opts: { bodyVerbatim?: boolean } = {},
): ProxyHttpRequest {
  for (const v of Object.values(fields)) {
    if (/[\r\n\0]/.test(v)) {
      throw new ProxyError("secret_unsafe_chars", "a credential field contains CR/LF/NUL");
    }
  }
  if (hasToken(http.url)) {
    throw new ProxyError("secret_in_url", "secret placeholder not allowed in url");
  }
  if (hasToken(http.method)) {
    throw new ProxyError("secret_in_method", "secret placeholder not allowed in method");
  }

  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(http.headers ?? {})) {
    if (hasToken(key)) {
      throw new ProxyError(
        "secret_in_header_key",
        "secret placeholder not allowed in a header key",
      );
    }
    const resolved = substituteAll(value, fields);
    if (Buffer.byteLength(resolved, "utf8") > MAX_HEADER_VALUE_BYTES) {
      throw new ProxyError(
        "header_too_large",
        `header ${key} exceeds ${MAX_HEADER_VALUE_BYTES} bytes`,
      );
    }
    headers[key] = resolved;
  }

  let query: Record<string, string> | undefined;
  if (http.query !== undefined) {
    query = {};
    for (const [key, value] of Object.entries(http.query)) {
      // A secret in a query KEY makes no sense and would be a smuggling
      // vector — block it like header keys. Values may carry ${SECRET}.
      if (hasToken(key)) {
        throw new ProxyError(
          "secret_in_header_key",
          "secret placeholder not allowed in a query-param key",
        );
      }
      query[key] = substituteAll(value, fields);
    }
  }

  return {
    method: http.method,
    url: http.url,
    headers,
    ...(query !== undefined ? { query } : {}),
    ...(http.body !== undefined
      ? { body: opts.bodyVerbatim === true ? http.body : substituteAll(http.body, fields) }
      : {}),
  };
}

// ── Pure: SSRF address blocking ────────────────────────────────

const DEFAULT_STRICT_ALLOWED_METHODS: ReadonlySet<string> = new Set([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
]);
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_REDIRECT_HEADERS: ReadonlySet<string> = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "x-api-key",
]);
function ipv4ToParts(ip: string): number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return nums;
}

function isLegacyBlockedIpv4(ip: string): boolean {
  const p = ipv4ToParts(ip);
  if (p === null) return true;
  const [a, b] = p as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / metadata
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  return false;
}

export function isBlockedAddress(addr: string, opts: { strict?: boolean } = {}): boolean {
  if (opts.strict === true) {
    return isBlockedVaultFetchAddress(addr);
  }
  const kind = isIP(addr);
  if (kind === 4) return isLegacyBlockedIpv4(addr);
  if (kind !== 6) return true;
  const ip = addr.toLowerCase();
  if (ip === "::1" || ip === "::") return true;
  if (ip.startsWith("::ffff:")) {
    const tail = ip.slice("::ffff:".length);
    if (isIP(tail) === 4) return isLegacyBlockedIpv4(tail);
    return true;
  }
  if (ip.startsWith("64:ff9b:")) return true;
  if (/^f[cd][0-9a-f]{0,2}:/.test(ip)) return true;
  if (/^fe[89ab][0-9a-f]?:/.test(ip)) return true;
  return false;
}

// ── Executor ───────────────────────────────────────────────────

export interface DispatchInput {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: string | undefined;
  bodyStream?: Readable;
  maxRequestBytes?: number;
  pinnedAddress: string;
  family: number;
  headersTimeoutMs: number;
  bodyTimeoutMs: number;
  signal?: AbortSignal;
}

export interface DispatchResult {
  status: number;
  headers: Record<string, string | string[]>;
  truncated: boolean;
  // The live upstream body. A dispatcher resolves as soon as headers arrive,
  // so every response — buffered or streamed — is read from here.
  bodyStream: Readable;
}

export interface HttpProxyExecutorOptions {
  lookup?: (hostname: string) => Promise<{ address: string; family: number }>;
  lookupAll?: (hostname: string) => Promise<readonly { address: string; family: number }[]>;
  dispatch?: (input: DispatchInput) => Promise<DispatchResult>;
  blockPrivate?: boolean;
  allowInsecureHttp?: boolean;
  maxResponseBytes?: number;
  headersTimeoutMs?: number;
  bodyTimeoutMs?: number;
}

export class HttpProxyExecutor {
  private readonly lookup: (hostname: string) => Promise<{ address: string; family: number }>;
  private readonly lookupAll: (
    hostname: string,
  ) => Promise<readonly { address: string; family: number }[]>;
  private readonly dispatch: (input: DispatchInput) => Promise<DispatchResult>;
  private readonly blockPrivate: boolean;
  private readonly allowInsecureHttp: boolean;
  private readonly maxResponseBytes: number;
  private readonly headersTimeoutMs: number;
  private readonly bodyTimeoutMs: number;

  constructor(opts: HttpProxyExecutorOptions = {}) {
    this.lookup =
      opts.lookup ??
      (opts.lookupAll !== undefined
        ? async (hostname) => {
            const entries = await opts.lookupAll!(hostname);
            if (entries.length === 0) throw new Error(`no DNS entries for ${hostname}`);
            return entries[0]!;
          }
        : defaultLookup);
    this.lookupAll =
      opts.lookupAll ??
      (opts.lookup !== undefined
        ? async (hostname) => [await opts.lookup!(hostname)]
        : defaultLookupAll);
    this.dispatch = opts.dispatch ?? defaultDispatch;
    this.blockPrivate = opts.blockPrivate ?? true;
    this.allowInsecureHttp = opts.allowInsecureHttp ?? false;
    this.maxResponseBytes = opts.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.headersTimeoutMs = opts.headersTimeoutMs ?? 5000;
    this.bodyTimeoutMs = opts.bodyTimeoutMs ?? 5000;
  }

  async execute(input: {
    accountId: string;
    http: ProxyHttpRequest;
    fields: Record<string, string>;
    // Egress-grant forwarding only: the body is the client workload's opaque
    // application payload (e.g. an LLM chat body), not an agent-authored
    // ${SECRET} template — it must reach upstream byte-for-byte, never
    // scanned or substituted. use_credential leaves this unset.
    bodyVerbatim?: boolean;
    // Opt-in for the new `vault.fetch` / `mcp fetch` path so existing
    // `use_credential` callers keep their exact upstream response behavior.
    redactEchoes?: boolean;
    /** Optional unified destination/redirect policy enforced directly at cloud egress. */
    policy?: ProxyDestinationPolicy;
  }): Promise<ProxyResult> {
    const policy = input.policy;
    const maxRedirects = policy !== undefined ? Math.max(0, policy.maxRedirects ?? 5) : 0;
    const crossOriginRedirectPolicy = policy?.crossOriginRedirectPolicy ?? "refuse";
    const effectiveMaxResponseBytes =
      policy?.maxResponseBytes !== undefined &&
      Number.isFinite(policy.maxResponseBytes) &&
      policy.maxResponseBytes >= 1
        ? Math.min(this.maxResponseBytes, Math.floor(policy.maxResponseBytes))
        : this.maxResponseBytes;
    const serverTotalTimeoutMs = this.headersTimeoutMs + this.bodyTimeoutMs;
    const effectiveTimeoutMs =
      policy?.timeoutMs !== undefined &&
      Number.isFinite(policy.timeoutMs) &&
      policy.timeoutMs >= 1
        ? Math.min(serverTotalTimeoutMs, Math.floor(policy.timeoutMs))
        : undefined;
    const deadlineMs = effectiveTimeoutMs !== undefined ? Date.now() + effectiveTimeoutMs : undefined;
    const deadlineController = deadlineMs !== undefined ? new AbortController() : undefined;

    const abortForTimeout = (): void => {
      if (deadlineController !== undefined && !deadlineController.signal.aborted) {
        deadlineController.abort(new ProxyError("timeout", "upstream timed out"));
      }
    };

    const remainingTimeoutMs = (): number | undefined => {
      if (deadlineMs === undefined) return undefined;
      return Math.max(0, deadlineMs - Date.now());
    };

    const awaitWithDeadline = async <T>(
      promise: Promise<T>,
      onTimeout?: () => void,
    ): Promise<T> => {
      if (deadlineMs === undefined) return await promise;
      const remaining = deadlineMs - Date.now();
      if (remaining <= 0) {
        abortForTimeout();
        onTimeout?.();
        void promise.catch(() => undefined);
        throw new ProxyError("timeout", "upstream timed out");
      }
      return await new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          abortForTimeout();
          onTimeout?.();
          reject(new ProxyError("timeout", "upstream timed out"));
        }, remaining);
        promise.then(
          (val) => {
            clearTimeout(timer);
            resolve(val);
          },
          (err) => {
            clearTimeout(timer);
            reject(err);
          },
        );
      });
    };

    let currentHttp: ProxyHttpRequest = {
      method: input.http.method,
      url: input.http.url,
      ...(input.http.headers !== undefined ? { headers: { ...input.http.headers } } : {}),
      ...(input.http.body !== undefined ? { body: input.http.body } : {}),
      ...(input.http.query !== undefined ? { query: { ...input.http.query } } : {}),
    };
    const initialOrigin = (() => {
      try {
        return new URL(currentHttp.url).origin;
      } catch {
        return null;
      }
    })();

    const allRedactionNeedles = new Set<string>(
      input.redactEchoes === true
        ? collectProxyRedactionNeedles(input.http, input.fields, {
            ...(input.bodyVerbatim !== undefined ? { bodyVerbatim: input.bodyVerbatim } : {}),
          })
        : [],
    );

    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      const remainingBeforeHop = remainingTimeoutMs();
      if (remainingBeforeHop !== undefined && remainingBeforeHop <= 0) {
        throw new ProxyError("timeout", "upstream timed out");
      }
      const dispatchInput = await awaitWithDeadline(
        this.buildDispatchInput({
          ...input,
          http: currentHttp,
          ...(remainingBeforeHop !== undefined ? { timeoutBudgetMs: remainingBeforeHop } : {}),
          ...(deadlineController !== undefined ? { signal: deadlineController.signal } : {}),
        }),
      );
      let dispatchTimedOut = false;
      const dispatchPromise = this.dispatch(dispatchInput);
      void dispatchPromise.then(
        (res) => {
          if (dispatchTimedOut) res.bodyStream.destroy();
        },
        () => undefined,
      );
      const dispatched = await awaitWithDeadline(dispatchPromise, () => {
        dispatchTimedOut = true;
      });
      const canHaveBody = responseCanHaveBody(dispatchInput.method, dispatched);
      try {
        const locationHeader = headerValue(dispatched.headers, "location");
        if (
          policy !== undefined &&
          REDIRECT_STATUSES.has(dispatched.status) &&
          typeof locationHeader === "string" &&
          locationHeader.length > 0
        ) {
          dispatched.bodyStream.destroy();
          if (hop >= maxRedirects) {
            throw new ProxyError(
              "too_many_redirects",
              `vault.fetch exceeded maximum redirect hops (${maxRedirects})`,
            );
          }
          let nextUrl: URL;
          try {
            nextUrl = new URL(locationHeader, dispatchInput.url);
          } catch {
            throw new ProxyError("invalid_url", "redirect location header is not parseable");
          }
          const isSameOrigin =
            nextUrl.origin === dispatchInput.url.origin &&
            (initialOrigin === null || nextUrl.origin === initialOrigin);

          if (!isSameOrigin) {
            if (crossOriginRedirectPolicy === "refuse") {
              throw new ProxyError(
                "redirect_not_allowed",
                `refused cross-origin redirect from ${dispatchInput.url.origin} to ${nextUrl.origin}`,
              );
            }
            const bodyHasSecret =
              input.bodyVerbatim !== true &&
              currentHttp.body !== undefined &&
              hasToken(currentHttp.body);
            const queryHasSecret = Object.values(currentHttp.query ?? {}).some((v) => hasToken(v));
            if (bodyHasSecret || queryHasSecret) {
              throw new ProxyError(
                "redirect_not_allowed",
                "refused cross-origin redirect for a request carrying injected secrets in body or query",
              );
            }
            const nextUrlStr = nextUrl.toString();
            for (const needle of allRedactionNeedles) {
              if (needle.length > 0 && nextUrlStr.includes(needle)) {
                throw new ProxyError(
                  "redirect_not_allowed",
                  "refused cross-origin redirect whose target URL contains secret material",
                );
              }
            }
            if (currentHttp.headers !== undefined) {
              const stripped: Record<string, string> = {};
              for (const [k, v] of Object.entries(currentHttp.headers)) {
                if (SENSITIVE_REDIRECT_HEADERS.has(k.toLowerCase()) || hasToken(v)) continue;
                stripped[k] = v;
              }
              currentHttp = { ...currentHttp, headers: stripped };
            }
          }

          let nextMethod = dispatchInput.method;
          let nextBody = currentHttp.body;
          let nextHeaders = currentHttp.headers !== undefined ? { ...currentHttp.headers } : undefined;
          if (
            dispatched.status === 303 ||
            ((dispatched.status === 301 || dispatched.status === 302) &&
              dispatchInput.method === "POST")
          ) {
            nextMethod = "GET";
            nextBody = undefined;
            if (nextHeaders !== undefined) {
              for (const k of Object.keys(nextHeaders)) {
                const lower = k.toLowerCase();
                if (lower === "content-length" || lower === "content-type") {
                  delete nextHeaders[k];
                }
              }
            }
          }

          currentHttp = {
            method: nextMethod,
            url: nextUrl.toString(),
            ...(nextHeaders !== undefined ? { headers: nextHeaders } : {}),
            ...(nextBody !== undefined ? { body: nextBody } : {}),
            ...(isSameOrigin && currentHttp.query !== undefined ? { query: currentHttp.query } : {}),
          };
          continue;
        }

        // A declared length over the cap is knowable before a byte is read; the
        // meters below catch the undeclared and the compressed cases.
        const declared = Number(headerValue(dispatched.headers, "content-length") ?? "0");
        if (Number.isFinite(declared) && declared > effectiveMaxResponseBytes) {
          throw new ProxyError("response_too_large", "upstream Content-Length exceeds cap");
        }
        const headers = this.sanitiseHeaders(dispatched.headers, { canHaveBody });
        const piped = pipeResponseBody(dispatched.bodyStream, headers, effectiveMaxResponseBytes);
        const body = await awaitWithDeadline(readBodyStream(piped.body), () => {
          dispatched.bodyStream.destroy(new ProxyError("timeout", "upstream timed out"));
        });
        if (input.redactEchoes !== true) {
          return { status: dispatched.status, headers, body, truncated: dispatched.truncated };
        }
        const needles = [...allRedactionNeedles].sort((a, b) => b.length - a.length);
        const safeHeaders = redactProxyHeaders(headers, needles);
        const safeBody = redactProxyBody(body, needles, headers["content-type"]);
        return {
          status: dispatched.status,
          headers: safeHeaders,
          body: safeBody,
          truncated: dispatched.truncated,
        };
      } catch (err) {
        dispatched.bodyStream.destroy();
        throw err;
      }
    }

    throw new ProxyError(
      "too_many_redirects",
      `vault.fetch exceeded maximum redirect hops (${maxRedirects})`,
    );
  }

  // Resolves as soon as upstream headers arrive so a caller can start
  // forwarding bytes. use_credential keeps `execute` (buffered); egress
  // uses this so SSE / chat streams are not held until generation ends.
  // Nothing is buffered here, so no response-size gate applies — a long
  // generation must not be truncated mid-body by a cap that only ever
  // existed to bound memory.
  async executeStream(input: {
    accountId: string;
    http: ProxyHttpRequest;
    fields: Record<string, string>;
    bodyVerbatim?: boolean;
    bodyStream?: Readable;
    maxRequestBytes?: number;
  }): Promise<StreamedProxyResult> {
    const dispatchInput = await this.buildDispatchInput(input);
    const dispatched = await this.dispatch(dispatchInput);
    try {
      const headers = this.headersForStream(dispatched.headers, {
        canHaveBody: responseCanHaveBody(dispatchInput.method, dispatched),
      });
      const piped = pipeResponseBody(dispatched.bodyStream, headers, Number.POSITIVE_INFINITY);
      return {
        status: dispatched.status,
        headers,
        body: piped.body,
        truncated: dispatched.truncated,
        bodyComplete: piped.bodyComplete,
      };
    } catch (err) {
      dispatched.bodyStream.destroy();
      throw err;
    }
  }

  private async buildDispatchInput(input: {
    accountId: string;
    http: ProxyHttpRequest;
    fields: Record<string, string>;
    bodyVerbatim?: boolean;
    bodyStream?: Readable;
    maxRequestBytes?: number;
    policy?: ProxyDestinationPolicy;
    timeoutBudgetMs?: number;
    signal?: AbortSignal;
  }): Promise<DispatchInput> {
    const resolved = substituteSecret(input.http, input.fields, {
      ...(input.bodyVerbatim !== undefined ? { bodyVerbatim: input.bodyVerbatim } : {}),
    });

    let url: URL;
    try {
      url = new URL(resolved.url);
    } catch {
      throw new ProxyError("invalid_url", "url is not parseable");
    }
    if (url.protocol !== "https:" && !(this.allowInsecureHttp && url.protocol === "http:")) {
      throw new ProxyError("not_https", "only https:// targets are permitted");
    }

    const policy = input.policy;
    const method = policy !== undefined ? resolved.method.trim().toUpperCase() : resolved.method;
    if (policy !== undefined) {
      if (url.username.length > 0 || url.password.length > 0) {
        throw new ProxyError("invalid_url", "url must not contain embedded credentials");
      }
      if (this.blockPrivate && isBlockedVaultFetchHostname(url.hostname)) {
        throw new ProxyError("blocked_address", `target host ${url.hostname} is in a blocked range`);
      }

      const routeLayers: Array<readonly ProxyRouteRule[]> = [
        ...(policy.routes !== undefined && policy.routes.length > 0 ? [policy.routes] : []),
        ...(policy.routeLayers !== undefined
          ? policy.routeLayers.filter((layer) => layer.length > 0)
          : []),
      ];

      const hasExplicitMethods =
        (policy.allowedMethods !== undefined && policy.allowedMethods.length > 0) ||
        routeLayers.some((layer) =>
          layer.some((r) => r.methods !== undefined && r.methods.length > 0),
        );
      if (policy.allowedMethods !== undefined && policy.allowedMethods.length > 0) {
        const allowed = new Set(policy.allowedMethods.map((m) => m.trim().toUpperCase()));
        if (!allowed.has(method)) {
          throw new ProxyError("method_not_allowed", `HTTP method ${method} is not allowed by policy`);
        }
      } else if (!hasExplicitMethods && !DEFAULT_STRICT_ALLOWED_METHODS.has(method)) {
        throw new ProxyError("method_not_allowed", `HTTP method ${method} is not allowed by default policy`);
      }

      const hostLayers: Array<readonly string[]> = [
        ...(policy.allowedHosts !== undefined ? [policy.allowedHosts] : []),
        ...(policy.allowedHostLayers !== undefined ? policy.allowedHostLayers : []),
      ];
      for (const hosts of hostLayers) {
        if (hosts.length === 0 || !isVaultFetchHostAllowed(url.hostname, hosts, isRegistrableDomain)) {
          throw new ProxyError("host_not_allowed", `target host ${url.hostname} is not allowed`);
        }
      }

      // Enforce every configured route layer monotonically (intersection across layers).
      // When no route layers are configured, host-only credentials continue to work on
      // their allowlisted hosts (preserving Milestone 1 / main compatibility).
      for (const layerRoutes of routeLayers) {
        const hostMatches = layerRoutes.filter((r) =>
          isVaultFetchHostAllowed(url.hostname, [r.host], isRegistrableDomain),
        );
        if (hostMatches.length === 0) {
          throw new ProxyError("host_not_allowed", `target host ${url.hostname} is not permitted by route allowlist`);
        }
        const pathMatches = hostMatches.filter((r) => {
          const hasExact = r.paths !== undefined && r.paths.length > 0;
          const hasPrefixes = r.pathPrefixes !== undefined && r.pathPrefixes.length > 0;
          if (!hasExact && !hasPrefixes) return true;
          const exactMatch = hasExact && r.paths!.some((p) => url.pathname === p.trim());
          const prefixMatch =
            hasPrefixes && r.pathPrefixes!.some((p) => matchesVaultFetchRoutePrefix(url.pathname, p));
          return exactMatch || prefixMatch;
        });
        if (pathMatches.length === 0) {
          throw new ProxyError("route_not_allowed", `target path ${url.pathname} is not permitted by route allowlist`);
        }
        const methodMatches = pathMatches.filter(
          (r) =>
            r.methods === undefined ||
            r.methods.length === 0 ||
            r.methods.some((m) => m.trim().toUpperCase() === method),
        );
        if (methodMatches.length === 0) {
          throw new ProxyError("method_not_allowed", `HTTP method ${method} is not permitted for ${url.pathname}`);
        }
      }
    }

    // Inject the substituted query params AFTER the URL is parsed (and after
    // the caller's host allowlist check, which ran on the secret-free url).
    // searchParams.set handles encoding; the secret lands only in the
    // dispatched URL, never the audited/logged one.
    if (resolved.query !== undefined) {
      for (const [key, value] of Object.entries(resolved.query)) {
        url.searchParams.set(key, value);
      }
    }

    const { address, family } = await this.resolveAndPin(url.hostname, {
      checkAllAddresses: policy !== undefined,
      strict: policy?.strictAddressBlocking === true,
    });

    const hasUserAgent = Object.keys(resolved.headers ?? {}).some(
      (k) => k.toLowerCase() === "user-agent",
    );
    const cappedBudgetMs =
      input.timeoutBudgetMs !== undefined
        ? Math.min(this.headersTimeoutMs + this.bodyTimeoutMs, Math.max(1, Math.floor(input.timeoutBudgetMs)))
        : undefined;
    const headersTimeoutMs =
      cappedBudgetMs !== undefined
        ? Math.min(this.headersTimeoutMs, cappedBudgetMs)
        : this.headersTimeoutMs;
    const bodyTimeoutMs =
      cappedBudgetMs !== undefined
        ? Math.max(0, cappedBudgetMs - headersTimeoutMs)
        : this.bodyTimeoutMs;

    return {
      method,
      url,
      headers: {
        ...(hasUserAgent ? {} : { "User-Agent": DEFAULT_USER_AGENT }),
        ...resolved.headers,
        host: url.host,
      },
      body: resolved.body,
      ...(input.bodyStream !== undefined ? { bodyStream: input.bodyStream } : {}),
      ...(input.maxRequestBytes !== undefined ? { maxRequestBytes: input.maxRequestBytes } : {}),
      pinnedAddress: address,
      family,
      headersTimeoutMs,
      bodyTimeoutMs,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    };
  }

  private async resolveAndPin(
    hostname: string,
    opts: { checkAllAddresses: boolean; strict: boolean } = {
      checkAllAddresses: false,
      strict: false,
    },
  ): Promise<{ address: string; family: number }> {
    if (!opts.checkAllAddresses) {
      if (isIP(hostname) !== 0) {
        if (this.blockPrivate && isBlockedAddress(hostname)) {
          throw new ProxyError("blocked_address", `target ${hostname} is in a blocked range`);
        }
        return { address: hostname, family: isIP(hostname) };
      }
      let resolved: { address: string; family: number };
      try {
        resolved = await this.lookup(hostname);
      } catch {
        throw new ProxyError("dns_failed", `could not resolve ${hostname}`);
      }
      if (this.blockPrivate && isBlockedAddress(resolved.address)) {
        throw new ProxyError("blocked_address", `${hostname} resolves to a blocked address`);
      }
      return resolved;
    }

    const bare = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
    if (isIP(bare) !== 0) {
      if (this.blockPrivate && isBlockedAddress(bare, { strict: opts.strict })) {
        throw new ProxyError("blocked_address", `target ${bare} is in a blocked range`);
      }
      return { address: bare, family: isIP(bare) };
    }
    let resolved: readonly { address: string; family: number }[];
    try {
      resolved = await this.lookupAll(bare);
    } catch {
      throw new ProxyError("dns_failed", `could not resolve ${bare}`);
    }
    if (resolved.length === 0) {
      throw new ProxyError("dns_failed", `could not resolve ${bare}`);
    }
    for (const entry of resolved) {
      if (this.blockPrivate && isBlockedAddress(entry.address, { strict: opts.strict })) {
        throw new ProxyError("blocked_address", `${bare} resolves to a blocked address`);
      }
    }
    return resolved[0]!;
  }

  private sanitiseHeaders(
    raw: Record<string, string | string[]>,
    opts: { canHaveBody: boolean },
  ): Record<string, string> {
    const headers: Record<string, string> = {};
    let contentType = "";
    for (const [k, v] of Object.entries(raw)) {
      const key = k.toLowerCase();
      if (key === "set-cookie") continue;
      const value = Array.isArray(v) ? v.join(", ") : v;
      if (key === "content-type") contentType = value.toLowerCase();
      headers[key] = value;
    }
    // A 204, a 304, or a reply to HEAD carries no content-type because it
    // carries no content — there is nothing to type-check, and refusing it
    // would turn an ordinary DELETE through a grant into a 502.
    if (!opts.canHaveBody) return headers;
    // GitHub's raw contents response is file text despite its +json suffix.
    // Admit its exact media type and forward the existing body unchanged.
    const mediaType = contentType.split(";", 1)[0]!.trim();
    const ok =
      contentType.startsWith("application/json") || contentType.startsWith("text/") ||
      mediaType === "application/vnd.github.raw+json";
    if (!ok) {
      throw new ProxyError(
        "unsupported_response_type",
        `response content-type '${contentType}' not permitted`,
      );
    }
    return headers;
  }

  private headersForStream(
    raw: Record<string, string | string[]>,
    opts: { canHaveBody: boolean },
  ): Record<string, string> {
    const headers = this.sanitiseHeaders(raw, opts);
    for (const key of STREAM_RESPONSE_DROP_HEADERS) {
      delete headers[key];
    }
    return headers;
  }
}

function defaultLookup(hostname: string): Promise<{ address: string; family: number }> {
  return new Promise((resolve, reject) => {
    dnsLookup(hostname, (err, address, family) => {
      if (err !== null) reject(err);
      else resolve({ address, family });
    });
  });
}

function defaultLookupAll(
  hostname: string,
): Promise<readonly { address: string; family: number }[]> {
  return new Promise((resolve, reject) => {
    dnsLookup(hostname, { all: true, verbatim: true }, (err, addresses) => {
      if (err !== null) reject(err);
      else resolve(addresses.map((entry) => ({ address: entry.address, family: entry.family })));
    });
  });
}

function defaultDispatch(input: DispatchInput): Promise<DispatchResult> {
  const signalTimeoutError = (): ProxyError =>
    input.signal?.reason instanceof ProxyError
      ? input.signal.reason
      : new ProxyError("timeout", "upstream timed out");
  if (input.signal?.aborted) {
    return Promise.reject(signalTimeoutError());
  }
  const requestFn = input.url.protocol === "http:" ? httpRequest : httpsRequest;
  return new Promise<DispatchResult>((resolve, reject) => {
    const req = requestFn(
      {
        method: input.method,
        hostname: input.url.hostname,
        servername: input.url.hostname,
        port: input.url.port !== "" ? Number(input.url.port) : undefined,
        path: `${input.url.pathname}${input.url.search}`,
        headers: input.headers,
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
        // We resolve + SSRF-validate ONE address and pin it here. Happy
        // Eyeballs (autoSelectFamily, default true since Node 20) calls
        // a custom lookup with { all: true } and expects an ARRAY of
        // {address, family} back. The legacy single-address callback
        // form then trips ERR_INVALID_IP_ADDRESS ("Invalid IP address:
        // undefined"), which surfaced as upstream_error on EVERY proxied
        // call. Honor both callback contracts so it works regardless of
        // the autoSelectFamily default.
        lookup: (_h, opts, cb) => {
          if (opts.all === true) {
            cb(null, [{ address: input.pinnedAddress, family: input.family }]);
          } else {
            cb(null, input.pinnedAddress, input.family);
          }
        },
      },
      (res) => {
        // The promise settles here, so a request-side failure after this point —
        // the socket timeout below, above all — has nowhere to reject to. Carry
        // it onto the body instead, or a body-phase stall reaches the caller as
        // Node's generic "aborted" (502) rather than as the timeout (504) the
        // budget exists to report.
        req.once("error", (err) => {
          const mapped =
            err instanceof ProxyError
              ? err
              : input.signal?.aborted
                ? signalTimeoutError()
                : err;
          res.destroy(mapped);
        });
        // Resolve on headers so executeStream can start forwarding. IncomingMessage
        // stays paused until the consumer attaches; decode + metering happen there,
        // which is also where the buffered path's size bound lives — one owner.
        resolve({
          status: res.statusCode ?? 0,
          headers: { ...res.headers } as Record<string, string | string[]>,
          truncated: false,
          bodyStream: res,
        });
      },
    );
    req.setTimeout(input.headersTimeoutMs + input.bodyTimeoutMs, () => {
      req.destroy(new ProxyError("timeout", "upstream timed out"));
    });
    req.on("error", (err) => {
      if (err instanceof ProxyError) {
        reject(err);
      } else if (input.signal?.aborted) {
        reject(signalTimeoutError());
      } else {
        reject(new ProxyError("upstream_error", err.message));
      }
    });
    if (input.bodyStream !== undefined) {
      const source = input.bodyStream;
      let bytes = 0;
      const meter = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          bytes += chunk.length;
          if (bytes > (input.maxRequestBytes ?? Number.POSITIVE_INFINITY)) {
            done(new ProxyError("request_too_large", "egress request body exceeds cap"));
          } else {
            done(null, chunk);
          }
        },
      });
      source.once("error", (err) => req.destroy(err));
      meter.once("error", (err) => {
        source.unpipe(meter);
        // Leave the client socket usable long enough to send the 413. Bytes
        // beyond the cap are discarded, never forwarded or retained.
        source.resume();
        req.destroy(err);
      });
      source.pipe(meter).pipe(req);
    } else {
      if (input.body !== undefined) req.write(input.body);
      req.end();
    }
  });
}

function decoderForEncoding(enc: string): Transform | undefined {
  if (enc.includes("br")) return createBrotliDecompress();
  if (enc.includes("gzip") || enc.includes("x-gzip")) return createGunzip();
  if (enc.includes("deflate")) return createInflate();
  return undefined;
}

function headerValue(raw: Record<string, string | string[]>, name: string): string | undefined {
  const value = raw[name];
  return Array.isArray(value) ? value[0] : value;
}

// 204/304 and any response to HEAD carry no body by definition, and a declared
// zero length says the same.
function responseCanHaveBody(
  method: string,
  dispatched: Pick<DispatchResult, "status" | "headers">,
): boolean {
  if (method.toUpperCase() === "HEAD") return false;
  const { status } = dispatched;
  if (status === 204 || status === 304) return false;
  return headerValue(dispatched.headers, "content-length") !== "0";
}

interface PipedResponseBody {
  body: Readable;
  bodyComplete: Promise<ProxyBodyOutcome>;
}

// Counts what passes and aborts past `maxBytes`, tearing the source down with
// it. `onTotal` reports the running count for the caller to read once settled.
function meter(source: Readable, maxBytes: number, onTotal?: (bytes: number) => void): Transform {
  let seen = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, cb) {
      seen += chunk.length;
      if (seen > maxBytes) {
        source.destroy();
        cb(new ProxyError("response_too_large", "upstream body exceeded cap mid-stream"));
        return;
      }
      onTotal?.(seen);
      cb(null, chunk);
    },
  });
}

// Decode (when we know the encoding) and meter what leaves. Mutates `headers` so
// they describe the bytes that leave this pipe. `maxBytes` is the caller's own
// memory bound — Infinity when it streams and therefore holds nothing.
function pipeResponseBody(
  source: Readable,
  headers: Record<string, string>,
  maxBytes: number,
): PipedResponseBody {
  const enc = (headers["content-encoding"] ?? "").trim().toLowerCase();
  const decoder = enc !== "" && enc !== "identity" ? decoderForEncoding(enc) : undefined;
  if (decoder !== undefined) {
    // Body will be plaintext; these headers no longer describe it.
    delete headers["content-encoding"];
    delete headers["content-length"];
  }

  let total = 0;
  const outMeter = meter(source, maxBytes, (bytes) => {
    total = bytes;
  });

  const dest = new PassThrough();
  // A consumer (execute / Fastify) attaches its own error handler; this one
  // only prevents a late socket teardown after the body already ended from
  // becoming an unhandled exception.
  dest.on("error", () => undefined);
  let settle: (outcome: ProxyBodyOutcome) => void = () => undefined;
  const bodyComplete = new Promise<ProxyBodyOutcome>((resolve) => {
    settle = resolve;
  });
  // Which end ended the transfer early, recorded as that end acts rather than
  // read back afterwards. First writer wins, and cause precedes effect: the
  // consumer's own destroy of `dest` necessarily happens before anything
  // propagates from it, and an upstream failure lands on `source` before `dest`
  // is torn down in response. Inspecting settled stream state instead would
  // rest on how `pipeline` chooses to propagate, and a runtime change there
  // would silently relabel every caller cancellation as our own failure.
  const bodyError = (err: Error) => ({ error: err.message, errorClass: proxyErrorClass(err) });
  let cause: ReturnType<typeof bodyError> | { clientClosed: true } | undefined;
  source.once("error", (err: Error) => {
    cause ??= bodyError(err);
  });
  dest.once("close", () => {
    if (!dest.writableFinished) cause ??= { clientClosed: true };
  });
  const onDone = (err: Error | null | undefined): void => {
    if (err == null) {
      settle({ bytes: total });
      return;
    }
    settle({ bytes: total, ...(cause ?? bodyError(err)) });
  };

  let started = false;
  const start = (decode: boolean): void => {
    if (started) return;
    started = true;
    if (decode && decoder !== undefined) {
      // The meter above sees only inflated output, so the wire gets its own —
      // otherwise a hostile upstream can make the buffered path read unbounded
      // bytes (concatenated empty gzip members inflate to nothing) for a
      // result that stays under the cap.
      pipeline(source, meter(source, maxBytes), decoder, outMeter, dest, onDone);
    } else {
      pipeline(source, outMeter, dest, onDone);
    }
  };

  if (decoder === undefined) {
    start(false);
  } else {
    // A decompressor handed zero bytes fails with "unexpected end of file", and
    // an empty body is empty under every framing — a bodyless status, a declared
    // zero length, or a chunked body that never produced a chunk. So the decoder
    // is chosen from the first read rather than from the header alone. Headers
    // are already on their way out, so this waits only on bytes that do not
    // exist yet anyway.
    const startFromFirstRead = (): boolean => {
      const first: Buffer | string | null = source.read();
      if (first === null) return false;
      source.unshift(first);
      start(true);
      return true;
    };
    if (!startFromFirstRead()) {
      source.once("end", () => start(false));
      source.once("error", () => start(false));
      dest.once("close", () => start(false));
      source.once("readable", () => {
        if (!startFromFirstRead()) start(false);
      });
    }
  }
  return { body: dest, bodyComplete };
}

async function readBodyStream(stream: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
    }
  } catch (err) {
    throw err instanceof ProxyError
      ? err
      : new ProxyError("upstream_error", err instanceof Error ? err.message : String(err));
  }
  return Buffer.concat(chunks).toString("utf8");
}
