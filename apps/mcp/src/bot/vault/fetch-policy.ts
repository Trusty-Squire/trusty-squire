import { lookup as dnsLookupCallback } from "node:dns";
import { lookup as dnsLookupPromises } from "node:dns/promises";
import { existsSync, readFileSync } from "node:fs";
import * as https from "node:https";
import { isIP } from "node:net";
import { dirname, join } from "node:path";
import {
  isBlockedVaultFetchAddress,
  isVaultFetchHostAllowed,
  matchesVaultFetchRoutePrefix,
} from "@trusty-squire/skill-schema";
import { getDomain } from "tldts";
import { z } from "zod";
import { REDACTED_SECRET_MARKER, type CeremonyGate } from "../broker/ceremony-gate.js";
import { BrokerRefusal } from "../broker/refusal.js";
import { assertSafeVaultFetchUrl } from "../repl/broker-bridge.js";
import type { VaultFetchResult, VaultProviderId } from "./types.js";

const RFC7230_METHOD_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,16}$/;
const VALID_HTTP_HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
export const DEFAULT_VAULT_FETCH_ALLOWED_METHODS = [
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
] as const;
const DEFAULT_ALLOWED_METHOD_SET: ReadonlySet<string> = new Set(
  DEFAULT_VAULT_FETCH_ALLOWED_METHODS,
);
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_AUTH_HEADERS: ReadonlySet<string> = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "x-api-key",
]);
const SECRET_PLACEHOLDER_PATTERN = /\$\{(SECRET(?:_JSON|_BASIC)?)(?:\.([A-Za-z0-9_.-]+))?\}/g;
const JSON_TOKEN_RE =
  /\s+|[{}\[\]:,]|"(?:\\.|[^"\\])*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/gy;
const EXACT_DECIMAL_RE = /^([+-])?(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;

export const DEFAULT_VAULT_FETCH_MAX_REDIRECTS = 5;
export const DEFAULT_VAULT_FETCH_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_VAULT_FETCH_TIMEOUT_MS = 30_000;

export interface DnsResolvedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

export type DnsLookupFn = (hostname: string) => Promise<readonly DnsResolvedAddress[]>;

export interface VaultFetchRouteRule {
  /** Allowed host or `*.domain` wildcard (same rules as `hostAllowedByCredential`). */
  readonly host: string;
  /** Optional exact allowed URL pathnames (e.g. `["/v1/charges"]`). */
  readonly paths?: readonly string[];
  /** Optional allowed URL path prefixes (e.g. `["/v1/", "/api/user"]`). */
  readonly pathPrefixes?: readonly string[];
  /** Optional allowed HTTP methods for this route (uppercase normalized). */
  readonly methods?: readonly string[];
}

export interface VaultFetchPolicyConfig {
  /** Host allowlist (exact host or `*.registrable-domain`). */
  readonly allowedHosts?: readonly string[];
  /** Fine-grained host/route/method allowlist rules. */
  readonly routes?: readonly VaultFetchRouteRule[];
  /** Global allowed HTTP methods (if omitted, defaults to standard REST methods). */
  readonly allowedMethods?: readonly string[];
  /** Maximum redirect hops to follow (default 5). */
  readonly maxRedirects?: number;
  /** Cross-origin redirect behavior: `"refuse"` (default) or `"strip_auth"`. */
  readonly crossOriginRedirectPolicy?: "refuse" | "strip_auth";
  /** Maximum response body size in bytes before truncation (default 1 MiB). */
  readonly maxResponseBytes?: number;
  /** Upstream request timeout in ms (default 30s). */
  readonly timeoutMs?: number;
}

export interface WireCloudVaultFetchRouteRule {
  readonly host: string;
  readonly paths?: readonly string[];
  readonly path_prefixes?: readonly string[];
  readonly methods?: readonly string[];
}

export interface WireCloudVaultFetchPolicy {
  readonly routes?: ReadonlyArray<WireCloudVaultFetchRouteRule>;
  readonly route_layers?: ReadonlyArray<ReadonlyArray<WireCloudVaultFetchRouteRule>>;
  readonly allowed_host_layers?: ReadonlyArray<readonly string[]>;
  readonly allowed_methods?: readonly string[];
  readonly max_redirects?: number;
  readonly cross_origin_redirect_policy?: "refuse" | "strip_auth";
  readonly max_response_bytes?: number;
  readonly timeout_ms?: number;
  readonly strict_address_blocking: true;
}

export interface ValidatedVaultFetchTarget {
  readonly url: URL;
  readonly method: string;
  readonly resolvedAddresses: readonly DnsResolvedAddress[];
}

export interface VaultFetchHttpRequest {
  readonly url: URL;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body?: string;
  readonly resolvedAddress?: DnsResolvedAddress;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  readonly tlsCa?: string | Buffer | readonly (string | Buffer)[];
  readonly signal?: AbortSignal;
}

export interface VaultFetchHttpResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: string;
  readonly truncated: boolean;
}

export type VaultFetchHttpExecutor = (
  request: VaultFetchHttpRequest,
) => Promise<VaultFetchHttpResponse>;

export interface LocalVaultFetchPolicyOptions {
  readonly dnsLookup?: DnsLookupFn;
  readonly httpExecutor?: VaultFetchHttpExecutor;
  readonly ceremonyGate?: CeremonyGate;
  readonly defaultPolicy?: VaultFetchPolicyConfig;
  readonly tlsCa?: string | Buffer | readonly (string | Buffer)[];
  /**
   * Whether `validateRequest` should run broker-side DNS resolution when invoked
   * with `mode: "cloud"` (default: `true` when custom `dnsLookup` is provided,
   * `false` otherwise because the cloud proxy itself resolves and pins DNS at
   * egress). Local broker-executed `executeFetch` ALWAYS enforces DNS resolution.
   */
  readonly resolveDnsOnCloud?: boolean;
  /** Optional deferred policy-load error surfaced as a typed refusal on `vault.fetch()`. */
  readonly configError?: BrokerRefusal;
}

export interface ExecuteLocalVaultFetchParams {
  readonly url: string;
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
  readonly secrets: Readonly<Record<string, string>>;
  readonly primarySecret?: string;
  readonly username?: string;
  readonly password?: string;
  readonly autoInjectAuth?: boolean;
  readonly policy?: VaultFetchPolicyConfig | readonly VaultFetchPolicyConfig[];
  readonly signal?: AbortSignal;
}

export interface ExecuteCloudVaultFetchParams {
  readonly url: string;
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
  readonly policy?: VaultFetchPolicyConfig | readonly VaultFetchPolicyConfig[];
  readonly signal?: AbortSignal;
  readonly dispatchCloudHop: (hop: {
    readonly method: string;
    readonly url: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
    readonly wirePolicy: WireCloudVaultFetchPolicy;
  }) => Promise<VaultFetchResult>;
}

/**
 * Reuse canonical shared host-allowlist semantics (`@trusty-squire/skill-schema`)
 * backed by the Public Suffix List via `tldts`.
 */
export function hostAllowedByCredential(
  targetHost: string,
  allowedHosts: readonly string[],
): boolean {
  return isVaultFetchHostAllowed(
    targetHost,
    allowedHosts,
    (suffix) => getDomain(suffix, { allowPrivateDomains: true }) !== null,
  );
}

/**
 * Check whether an IPv4 or IPv6 address (including IPv4-mapped IPv6 and NAT64)
 * belongs to a blocked private, loopback, link-local, metadata, or reserved range
 * using the canonical validator shared with cloud egress (`@trusty-squire/skill-schema`).
 */
export function isBlockedIpAddress(rawIp: string): boolean {
  return isBlockedVaultFetchAddress(rawIp);
}

export function matchesRoutePrefix(pathname: string, rawPrefix: string): boolean {
  return matchesVaultFetchRoutePrefix(pathname, rawPrefix);
}

export const VAULT_FETCH_ROUTES_ENV = "TRUSTY_SQUIRE_VAULT_FETCH_ROUTES";
export const VAULT_FETCH_POLICY_PATH_ENV = "TRUSTY_SQUIRE_VAULT_FETCH_POLICY_PATH";

/** Canonical JSON policy path inside the broker's private state directory. */
export function brokerVaultFetchPolicyPath(profileDir: string): string {
  return join(dirname(profileDir), "vault-fetch-policy.json");
}

const routeRuleConfigSchema = z
  .object({
    host: z.string().trim().min(1).max(255),
    paths: z.array(z.string().trim().min(1).max(512)).optional(),
    pathPrefixes: z.array(z.string().trim().min(1).max(512)).optional(),
    path_prefixes: z.array(z.string().trim().min(1).max(512)).optional(),
    methods: z.array(z.string().trim().min(1).max(16)).optional(),
  })
  .strict()
  .refine(
    (r) =>
      (r.paths !== undefined && r.paths.length > 0) ||
      (r.pathPrefixes !== undefined && r.pathPrefixes.length > 0) ||
      (r.path_prefixes !== undefined && r.path_prefixes.length > 0),
    { message: "each vault.fetch route rule must declare non-empty paths or pathPrefixes" },
  );

const singlePolicyConfigSchema = z
  .object({
    allowedHosts: z.array(z.string().trim().min(1).max(255)).optional(),
    allowed_hosts: z.array(z.string().trim().min(1).max(255)).optional(),
    routes: z.array(routeRuleConfigSchema).optional(),
    allowedMethods: z.array(z.string().trim().min(1).max(16)).optional(),
    allowed_methods: z.array(z.string().trim().min(1).max(16)).optional(),
    maxRedirects: z.number().int().min(0).max(10).optional(),
    max_redirects: z.number().int().min(0).max(10).optional(),
    crossOriginRedirectPolicy: z.enum(["refuse", "strip_auth"]).optional(),
    cross_origin_redirect_policy: z.enum(["refuse", "strip_auth"]).optional(),
    maxResponseBytes: z.number().int().positive().optional(),
    max_response_bytes: z.number().int().positive().optional(),
    timeoutMs: z.number().int().positive().optional(),
    timeout_ms: z.number().int().positive().optional(),
  })
  .strict();

const fullPolicyDocumentSchema = z.union([
  z.array(routeRuleConfigSchema).min(1),
  singlePolicyConfigSchema
    .extend({
      providers: z
        .object({
          squire: singlePolicyConfigSchema.optional(),
          "1password": singlePolicyConfigSchema.optional(),
          bitwarden: singlePolicyConfigSchema.optional(),
        })
        .strict()
        .optional(),
    })
    .strict(),
]);

function toVaultFetchPolicyConfig(
  parsed: z.infer<typeof singlePolicyConfigSchema>,
): VaultFetchPolicyConfig {
  const allowedHosts = parsed.allowedHosts ?? parsed.allowed_hosts;
  const allowedMethods = parsed.allowedMethods ?? parsed.allowed_methods;
  const maxRedirects = parsed.maxRedirects ?? parsed.max_redirects;
  const crossOriginRedirectPolicy =
    parsed.crossOriginRedirectPolicy ?? parsed.cross_origin_redirect_policy;
  const routes = parsed.routes?.map((r): VaultFetchRouteRule => {
    const prefixes = r.pathPrefixes ?? r.path_prefixes;
    return {
      host: r.host,
      ...(r.paths !== undefined ? { paths: r.paths } : {}),
      ...(prefixes !== undefined ? { pathPrefixes: prefixes } : {}),
      ...(r.methods !== undefined ? { methods: r.methods } : {}),
    };
  });
  const maxResponseBytes = parsed.maxResponseBytes ?? parsed.max_response_bytes;
  const timeoutMs = parsed.timeoutMs ?? parsed.timeout_ms;
  return {
    ...(allowedHosts !== undefined ? { allowedHosts } : {}),
    ...(routes !== undefined ? { routes } : {}),
    ...(allowedMethods !== undefined ? { allowedMethods } : {}),
    ...(maxRedirects !== undefined ? { maxRedirects } : {}),
    ...(crossOriginRedirectPolicy !== undefined ? { crossOriginRedirectPolicy } : {}),
    ...(maxResponseBytes !== undefined ? { maxResponseBytes } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

export interface LoadedBrokerVaultFetchPolicies {
  readonly defaultPolicy?: VaultFetchPolicyConfig;
  readonly providerPolicies?: Partial<Record<VaultProviderId, VaultFetchPolicyConfig>>;
}

export function parseVaultFetchPolicyJson(
  rawJson: string,
  sourceLabel: string,
): LoadedBrokerVaultFetchPolicies {
  let raw: unknown;
  try {
    raw = JSON.parse(rawJson);
  } catch {
    throw new BrokerRefusal(
      "invalid_vault_fetch_policy",
      `Failed to parse vault.fetch route policy JSON from ${sourceLabel}`,
    );
  }
  const parsed = fullPolicyDocumentSchema.safeParse(raw);
  if (!parsed.success) {
    throw new BrokerRefusal(
      "invalid_vault_fetch_policy",
      `Invalid vault.fetch route policy in ${sourceLabel}: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
    );
  }
  if (Array.isArray(parsed.data)) {
    return {
      defaultPolicy: {
        routes: parsed.data.map((r) => {
          const prefixes = r.pathPrefixes ?? r.path_prefixes;
          return {
            host: r.host,
            ...(r.paths !== undefined ? { paths: r.paths } : {}),
            ...(prefixes !== undefined ? { pathPrefixes: prefixes } : {}),
            ...(r.methods !== undefined ? { methods: r.methods } : {}),
          };
        }),
      },
    };
  }
  const { providers, ...baseFields } = parsed.data;
  const defaultPolicy = toVaultFetchPolicyConfig(baseFields);
  const providerPolicies: Partial<Record<VaultProviderId, VaultFetchPolicyConfig>> = {};
  if (providers !== undefined) {
    for (const id of ["squire", "1password", "bitwarden"] as const) {
      const cfg = providers[id];
      if (cfg !== undefined) {
        providerPolicies[id] = toVaultFetchPolicyConfig(cfg);
      }
    }
  }
  return {
    ...(Object.keys(defaultPolicy).length > 0 ? { defaultPolicy } : {}),
    ...(Object.keys(providerPolicies).length > 0 ? { providerPolicies } : {}),
  };
}

/**
 * Load supported production broker `vault.fetch()` route policies from the
 * broker policy file (`vault-fetch-policy.json` / `TRUSTY_SQUIRE_VAULT_FETCH_POLICY_PATH`)
 * and/or `TRUSTY_SQUIRE_VAULT_FETCH_ROUTES` env var.
 */
export function loadBrokerVaultFetchPolicyConfig(options: {
  readonly env?: NodeJS.ProcessEnv;
  readonly policyPath?: string;
} = {}): LoadedBrokerVaultFetchPolicies {
  const env = options.env ?? process.env;
  const explicitEnvPath = env[VAULT_FETCH_POLICY_PATH_ENV]?.trim();
  const resolvedPath =
    explicitEnvPath !== undefined && explicitEnvPath.length > 0
      ? explicitEnvPath
      : options.policyPath?.trim();

  let fromFile: LoadedBrokerVaultFetchPolicies | undefined;
  if (resolvedPath !== undefined && resolvedPath.length > 0) {
    if (existsSync(resolvedPath)) {
      const contents = readFileSync(resolvedPath, "utf8");
      fromFile = parseVaultFetchPolicyJson(contents, resolvedPath);
    } else if (explicitEnvPath !== undefined && explicitEnvPath.length > 0) {
      throw new BrokerRefusal(
        "invalid_vault_fetch_policy",
        `${VAULT_FETCH_POLICY_PATH_ENV} points to missing file: ${resolvedPath}`,
      );
    }
  }

  const rawEnvRoutes = env[VAULT_FETCH_ROUTES_ENV]?.trim();
  const fromEnv =
    rawEnvRoutes !== undefined && rawEnvRoutes.length > 0
      ? parseVaultFetchPolicyJson(rawEnvRoutes, VAULT_FETCH_ROUTES_ENV)
      : undefined;

  if (fromFile === undefined && fromEnv === undefined) return {};
  if (fromEnv === undefined) return fromFile!;
  if (fromFile === undefined) return fromEnv;

  const mergedDefault: VaultFetchPolicyConfig = {
    ...(fromFile.defaultPolicy ?? {}),
    ...(fromEnv.defaultPolicy ?? {}),
  };
  const mergedProviders: Partial<Record<VaultProviderId, VaultFetchPolicyConfig>> = {
    ...(fromFile.providerPolicies ?? {}),
    ...(fromEnv.providerPolicies ?? {}),
  };
  return {
    ...(Object.keys(mergedDefault).length > 0 ? { defaultPolicy: mergedDefault } : {}),
    ...(Object.keys(mergedProviders).length > 0 ? { providerPolicies: mergedProviders } : {}),
  };
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasSecretPlaceholder(value: string | undefined): boolean {
  if (value === undefined) return false;
  SECRET_PLACEHOLDER_PATTERN.lastIndex = 0;
  return SECRET_PLACEHOLDER_PATTERN.test(value);
}

function canonicalDecimalValue(raw: string): string | null {
  const match = EXACT_DECIMAL_RE.exec(raw);
  if (match === null) return null;
  const sign = match[1] === "-" ? "-" : "";
  const intPart = match[2]!;
  const fracPart = match[3] ?? "";
  const expRaw = match[4] !== undefined ? BigInt(match[4]) : 0n;
  const digits = intPart + fracPart;
  let firstNonZero = -1;
  for (let i = 0; i < digits.length; i += 1) {
    if (digits.charCodeAt(i) !== 48) {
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

function scrubTextWithNeedles(text: string, needles: readonly string[]): string {
  if (text.length === 0 || needles.length === 0) return text;
  let out = text;
  for (const needle of needles) {
    if (needle.length > 0 && out.includes(needle)) {
      out = out.split(needle).join(REDACTED_SECRET_MARKER);
    }
  }
  return out;
}

function scrubJsonTokens(body: string, needles: readonly string[]): string | null {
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
    if (first === 34) {
      const decoded = JSON.parse(token) as string;
      const scrubbed = scrubTextWithNeedles(decoded, needles);
      parts.push(scrubbed === decoded ? token : JSON.stringify(scrubbed));
    } else if ((first >= 48 && first <= 57) || first === 45) {
      const canonical = canonicalDecimalValue(token);
      parts.push(
        canonical !== null && numericNeedleSet.has(canonical)
          ? JSON.stringify(REDACTED_SECRET_MARKER)
          : token,
      );
    } else if (token === "true" || token === "false" || token === "null") {
      parts.push(needles.includes(token) ? JSON.stringify(REDACTED_SECRET_MARKER) : token);
    } else {
      parts.push(token);
    }
  }
  if (consumed !== body.length) return null;
  return parts.join("");
}

function scrubResponseBody(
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
      const scrubbed = scrubJsonTokens(body, needles);
      if (scrubbed !== null) return scrubbed;
    } catch {
      // Fall through to plain text scrubbing.
    }
  }
  return scrubTextWithNeedles(body, needles);
}

function scrubResponseHeaders(
  headers: Record<string, string>,
  needles: readonly string[],
): Record<string, string> {
  if (needles.length === 0) return headers;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    let safeKey = k;
    for (const needle of needles) {
      if (needle.length === 0) continue;
      const pattern = new RegExp(escapeRegExp(needle), "gi");
      if (pattern.test(safeKey)) {
        safeKey = safeKey.replace(pattern, "redacted");
      }
    }
    if (!VALID_HTTP_HEADER_NAME.test(safeKey)) continue;
    const safeVal = scrubTextWithNeedles(v, needles);
    out[safeKey] = out[safeKey] !== undefined ? `${out[safeKey]}, ${safeVal}` : safeVal;
  }
  return out;
}

function scrubLiteralSecrets<T>(value: T, secrets: readonly string[]): T {
  if (secrets.length === 0) return value;
  if (typeof value === "string") {
    return scrubTextWithNeedles(value, secrets) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubLiteralSecrets(item, secrets)) as T;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[scrubLiteralSecrets(k, secrets)] = scrubLiteralSecrets(v, secrets);
    }
    return out as T;
  }
  return value;
}

const defaultDnsLookup: DnsLookupFn = async (hostname) => {
  const results = await dnsLookupPromises(hostname, { all: true, verbatim: true });
  return results.map((entry) => ({
    address: entry.address,
    family: entry.family === 6 ? 6 : 4,
  }));
};

/**
 * Default broker HTTPS executor: pins the TCP connection to the pre-validated
 * DNS IP while preserving TLS SNI (`servername`) for certificate verification,
 * strips caller-supplied `Host` overrides, never follows redirects automatically,
 * and enforces byte & timeout ceilings.
 */
export const defaultPinnedHttpsExecutor: VaultFetchHttpExecutor = (request) => {
  if (request.signal?.aborted) {
    return Promise.reject(new BrokerRefusal("cancelled", "vault.fetch request cancelled"));
  }

  return new Promise<VaultFetchHttpResponse>((resolve, reject) => {
    let settled = false;
    const finishResolve = (res: VaultFetchHttpResponse): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(res);
    };
    const finishReject = (err: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const pinned = request.resolvedAddress;
    const pinnedLookup: typeof dnsLookupCallback | undefined =
      pinned !== undefined
        ? (((
            _hostname: string,
            options: unknown,
            callback?: unknown,
          ) => {
            const cb =
              typeof options === "function"
                ? (options as (err: NodeJS.ErrnoException | null, address: unknown, family?: number) => void)
                : (callback as (err: NodeJS.ErrnoException | null, address: unknown, family?: number) => void);
            const wantsAll =
              typeof options === "object" &&
              options !== null &&
              (options as { all?: boolean }).all === true;
            if (wantsAll) {
              cb(null, [{ address: pinned.address, family: pinned.family }]);
            } else {
              cb(null, pinned.address, pinned.family);
            }
          }) as unknown as typeof dnsLookupCallback)
        : undefined;

    const sanitizedHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(request.headers)) {
      if (k.toLowerCase() === "host") continue;
      sanitizedHeaders[k] = v;
    }

    const tlsCa: string | Buffer | Array<string | Buffer> | undefined =
      request.tlsCa === undefined
        ? undefined
        : Array.isArray(request.tlsCa)
          ? [...(request.tlsCa as readonly (string | Buffer)[])]
          : (request.tlsCa as string | Buffer);

    const req = https.request(
      {
        protocol: request.url.protocol,
        hostname: request.url.hostname,
        port: request.url.port ? Number(request.url.port) : 443,
        path: `${request.url.pathname}${request.url.search}`,
        method: request.method,
        headers: sanitizedHeaders,
        servername: isIP(request.url.hostname) === 0 ? request.url.hostname : undefined,
        timeout: request.timeoutMs,
        ...(tlsCa !== undefined ? { ca: tlsCa } : {}),
        ...(pinnedLookup !== undefined ? { lookup: pinnedLookup } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        let truncated = false;

        res.on("data", (chunk: Buffer) => {
          if (truncated) return;
          const remaining = request.maxResponseBytes - totalBytes;
          if (chunk.byteLength <= remaining) {
            chunks.push(chunk);
            totalBytes += chunk.byteLength;
          } else {
            if (remaining > 0) {
              chunks.push(chunk.subarray(0, remaining));
              totalBytes += remaining;
            }
            truncated = true;
            res.resume();
          }
        });

        res.on("end", () => {
          const responseHeaders: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            if (v === undefined) continue;
            responseHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;
          }
          finishResolve({
            status: res.statusCode ?? 0,
            headers: responseHeaders,
            body: Buffer.concat(chunks).toString("utf8"),
            truncated,
          });
        });

        res.on("error", (err) => {
          finishReject(new BrokerRefusal("vault_fetch_failed", `Upstream response error: ${err.message}`));
        });
      },
    );

    const onAbort = (): void => {
      req.destroy(new BrokerRefusal("cancelled", "vault.fetch request cancelled"));
    };

    const cleanup = (): void => {
      request.signal?.removeEventListener("abort", onAbort);
    };

    request.signal?.addEventListener("abort", onAbort, { once: true });

    req.on("timeout", () => {
      req.destroy(new BrokerRefusal("vault_fetch_timeout", "vault.fetch upstream request timed out"));
    });

    req.on("error", (err) => {
      if (err instanceof BrokerRefusal) {
        finishReject(err);
      } else {
        finishReject(
          new BrokerRefusal("vault_fetch_failed", `vault.fetch network error: ${err.message}`),
        );
      }
    });

    if (request.body !== undefined) {
      req.write(request.body, "utf8");
    }
    req.end();
  });
};

function enforceSinglePolicyLayer(
  parsedUrl: URL,
  method: string,
  layer: VaultFetchPolicyConfig | undefined,
): boolean {
  if (layer === undefined) return false;

  if (layer.allowedMethods !== undefined && layer.allowedMethods.length > 0) {
    const allowed = new Set(layer.allowedMethods.map((m) => m.trim().toUpperCase()));
    if (!allowed.has(method)) {
      throw new BrokerRefusal(
        "method_not_allowed",
        `HTTP method ${method} is not allowed by vault.fetch policy`,
      );
    }
  }

  if (layer.allowedHosts !== undefined) {
    if (
      layer.allowedHosts.length === 0 ||
      !hostAllowedByCredential(parsedUrl.hostname, layer.allowedHosts)
    ) {
      throw new BrokerRefusal(
        "host_not_allowed",
        `Target host ${parsedUrl.hostname} is not on credential allowed_hosts`,
      );
    }
  }

  if (layer.routes !== undefined && layer.routes.length > 0) {
    const hostMatches = layer.routes.filter((rule) =>
      hostAllowedByCredential(parsedUrl.hostname, [rule.host]),
    );
    if (hostMatches.length === 0) {
      throw new BrokerRefusal(
        "host_not_allowed",
        `Target host ${parsedUrl.hostname} is not permitted by vault.fetch route allowlist`,
      );
    }
    const pathMatches = hostMatches.filter((rule) => {
      const hasExact = rule.paths !== undefined && rule.paths.length > 0;
      const hasPrefixes = rule.pathPrefixes !== undefined && rule.pathPrefixes.length > 0;
      if (!hasExact && !hasPrefixes) return true;
      const exactMatch = hasExact && rule.paths!.some((p) => parsedUrl.pathname === p.trim());
      const prefixMatch =
        hasPrefixes && rule.pathPrefixes!.some((prefix) => matchesRoutePrefix(parsedUrl.pathname, prefix));
      return exactMatch || prefixMatch;
    });
    if (pathMatches.length === 0) {
      throw new BrokerRefusal(
        "route_not_allowed",
        `Target path ${parsedUrl.pathname} on ${parsedUrl.hostname} is not permitted by vault.fetch route allowlist`,
      );
    }
    const methodMatches = pathMatches.filter(
      (rule) =>
        rule.methods === undefined ||
        rule.methods.length === 0 ||
        rule.methods.some((m) => m.trim().toUpperCase() === method),
    );
    if (methodMatches.length === 0) {
      throw new BrokerRefusal(
        "method_not_allowed",
        `HTTP method ${method} is not permitted for ${parsedUrl.hostname}${parsedUrl.pathname}`,
      );
    }
    return methodMatches.some(
      (rule) =>
        (rule.paths !== undefined && rule.paths.length > 0) ||
        (rule.pathPrefixes !== undefined && rule.pathPrefixes.length > 0),
    );
  }
  return false;
}

function normalizePolicyLayers(
  policy: VaultFetchPolicyConfig | readonly VaultFetchPolicyConfig[] | undefined,
): readonly VaultFetchPolicyConfig[] {
  if (policy === undefined) return [];
  return Array.isArray(policy)
    ? (policy as readonly VaultFetchPolicyConfig[])
    : [policy as VaultFetchPolicyConfig];
}

function hasExplicitMethodPolicy(layers: readonly VaultFetchPolicyConfig[]): boolean {
  return layers.some(
    (layer) =>
      (layer.allowedMethods !== undefined && layer.allowedMethods.length > 0) ||
      (layer.routes !== undefined &&
        layer.routes.some((r) => r.methods !== undefined && r.methods.length > 0)),
  );
}

function resolveTransportLimits(
  base: VaultFetchPolicyConfig | undefined,
  overrides: readonly VaultFetchPolicyConfig[],
): {
  readonly maxRedirects: number;
  readonly maxResponseBytes: number;
  readonly timeoutMs: number;
  readonly crossOriginRedirectPolicy: "refuse" | "strip_auth";
} {
  const all = [...(base !== undefined ? [base] : []), ...overrides];
  let maxRedirects: number | undefined;
  let maxResponseBytes: number | undefined;
  let timeoutMs: number | undefined;
  let crossOriginRedirectPolicy: "refuse" | "strip_auth" | undefined;

  for (const layer of all) {
    if (layer.maxRedirects !== undefined) {
      maxRedirects =
        maxRedirects === undefined ? layer.maxRedirects : Math.min(maxRedirects, layer.maxRedirects);
    }
    if (layer.maxResponseBytes !== undefined) {
      maxResponseBytes =
        maxResponseBytes === undefined
          ? layer.maxResponseBytes
          : Math.min(maxResponseBytes, layer.maxResponseBytes);
    }
    if (layer.timeoutMs !== undefined) {
      timeoutMs = timeoutMs === undefined ? layer.timeoutMs : Math.min(timeoutMs, layer.timeoutMs);
    }
    if (layer.crossOriginRedirectPolicy === "refuse") {
      crossOriginRedirectPolicy = "refuse";
    } else if (
      crossOriginRedirectPolicy === undefined &&
      layer.crossOriginRedirectPolicy !== undefined
    ) {
      crossOriginRedirectPolicy = layer.crossOriginRedirectPolicy;
    }
  }

  return {
    maxRedirects: Math.max(0, maxRedirects ?? DEFAULT_VAULT_FETCH_MAX_REDIRECTS),
    maxResponseBytes: Math.max(1, maxResponseBytes ?? DEFAULT_VAULT_FETCH_MAX_RESPONSE_BYTES),
    timeoutMs: Math.max(1, timeoutMs ?? DEFAULT_VAULT_FETCH_TIMEOUT_MS),
    crossOriginRedirectPolicy: crossOriginRedirectPolicy ?? "refuse",
  };
}

function lookupSecretField(
  secrets: Readonly<Record<string, string>>,
  fieldName: string,
): string | undefined {
  if (Object.prototype.hasOwnProperty.call(secrets, fieldName)) return secrets[fieldName];
  const normalized = fieldName.toLowerCase().replace(/[^a-z0-9]+/g, "_");
  for (const [k, v] of Object.entries(secrets)) {
    if (k.toLowerCase() === fieldName.toLowerCase()) return v;
    if (k.toLowerCase().replace(/[^a-z0-9]+/g, "_") === normalized) return v;
  }
  return undefined;
}

function pickPrimarySecret(params: ExecuteLocalVaultFetchParams): string | undefined {
  if (params.primarySecret !== undefined && params.primarySecret.length > 0) {
    return params.primarySecret;
  }
  for (const key of [
    "value",
    "api_key",
    "apiKey",
    "token",
    "access_token",
    "credential",
    "secret",
    "password",
  ]) {
    const candidate = lookupSecretField(params.secrets, key);
    if (candidate !== undefined && candidate.length > 0) {
      return candidate;
    }
  }
  if (params.password !== undefined && params.password.length > 0) {
    return params.password;
  }
  const values = Object.values(params.secrets).filter((v) => v.length > 0);
  return values.length === 1 ? values[0] : undefined;
}

function addSecretVariants(target: Set<string>, raw: string | undefined, minLen: number): void {
  if (typeof raw !== "string" || raw.length < minLen) return;
  target.add(raw);
  const jsonEscaped = JSON.stringify(raw).slice(1, -1);
  if (jsonEscaped.length >= minLen) target.add(jsonEscaped);
  try {
    const encoded = encodeURIComponent(raw);
    if (encoded.length >= minLen) {
      target.add(encoded);
      if (encoded !== raw) {
        target.add(encoded.toLowerCase());
      }
    }
  } catch {
    // Ignore malformed surrogate sequences.
  }
}

function collectSecretsToScrub(
  params: ExecuteLocalVaultFetchParams,
  injectedSecrets: readonly string[],
): string[] {
  const seen = new Set<string>();
  // Injected secrets of ANY length (>= 1 char, including short 1-3 char secrets) are ALWAYS scrubbed.
  for (const v of injectedSecrets) {
    addSecretVariants(seen, v, 1);
  }
  // Sibling credential fields >= 3 chars are also scrubbed defensively.
  addSecretVariants(seen, params.primarySecret, 3);
  addSecretVariants(seen, params.password, 3);
  for (const v of Object.values(params.secrets)) {
    addSecretVariants(seen, v, 3);
  }
  return [...seen].sort((a, b) => b.length - a.length);
}

/**
 * Unified HTTPS / DNS-resolved-IP SSRF / host / route / method / redirect / scrubbing
 * policy shared across BOTH local 3rd-party vault `vault.fetch()` and Squire Cloud `vault.fetch()`.
 */
export class LocalVaultFetchPolicy {
  private readonly dnsLookup: DnsLookupFn;
  private readonly httpExecutor: VaultFetchHttpExecutor;
  private readonly ceremonyGate?: CeremonyGate;
  private readonly defaultPolicy?: VaultFetchPolicyConfig;
  private readonly tlsCa?: string | Buffer | readonly (string | Buffer)[];
  private readonly resolveDnsOnCloud: boolean;
  private readonly configError?: BrokerRefusal;

  constructor(options: LocalVaultFetchPolicyOptions = {}) {
    this.dnsLookup = options.dnsLookup ?? defaultDnsLookup;
    this.httpExecutor = options.httpExecutor ?? defaultPinnedHttpsExecutor;
    if (options.ceremonyGate !== undefined) this.ceremonyGate = options.ceremonyGate;
    if (options.defaultPolicy !== undefined) this.defaultPolicy = options.defaultPolicy;
    if (options.tlsCa !== undefined) this.tlsCa = options.tlsCa;
    this.resolveDnsOnCloud = options.resolveDnsOnCloud ?? options.dnsLookup !== undefined;
    if (options.configError !== undefined) this.configError = options.configError;
  }

  /** Throw the deferred broker policy-load refusal when the fetch-policy file/env is invalid. */
  assertConfigValid(): void {
    if (this.configError !== undefined) {
      throw this.configError;
    }
  }

  /**
   * Returns true when this policy instance already carries a default host or route allowlist
   * (for example, loaded from broker `vault-fetch-policy.json` or `TRUSTY_SQUIRE_VAULT_FETCH_ROUTES`).
   */
  hasConfiguredAllowlist(): boolean {
    return (
      (this.defaultPolicy?.allowedHosts !== undefined &&
        this.defaultPolicy.allowedHosts.length > 0) ||
      (this.defaultPolicy?.routes !== undefined && this.defaultPolicy.routes.length > 0)
    );
  }

  /**
   * Build the wire policy payload sent to Squire Cloud `/v1/vault/use` so the
   * cloud proxy enforces the exact same route/method/redirect/IP rules at egress.
   */
  toWireCloudPolicy(
    policy?: VaultFetchPolicyConfig | readonly VaultFetchPolicyConfig[],
  ): WireCloudVaultFetchPolicy {
    const layers = [
      ...(this.defaultPolicy !== undefined ? [this.defaultPolicy] : []),
      ...normalizePolicyLayers(policy),
    ];
    const limits = resolveTransportLimits(this.defaultPolicy, normalizePolicyLayers(policy));

    // Intersect global allowedMethods across layers if multiple specify them.
    let intersectedMethods: Set<string> | undefined;
    for (const layer of layers) {
      if (layer.allowedMethods !== undefined && layer.allowedMethods.length > 0) {
        const next = new Set(layer.allowedMethods.map((m) => m.trim().toUpperCase()));
        intersectedMethods =
          intersectedMethods === undefined
            ? next
            : new Set([...intersectedMethods].filter((m) => next.has(m)));
      }
    }

    const routeLayers: WireCloudVaultFetchRouteRule[][] = [];
    const allowedHostLayers: Array<readonly string[]> = [];
    for (const layer of layers) {
      if (layer.allowedHosts !== undefined) {
        allowedHostLayers.push([...layer.allowedHosts]);
      }
      if (layer.routes !== undefined && layer.routes.length > 0) {
        routeLayers.push(
          layer.routes.map((r) => ({
            host: r.host,
            ...(r.paths !== undefined ? { paths: r.paths } : {}),
            ...(r.pathPrefixes !== undefined ? { path_prefixes: r.pathPrefixes } : {}),
            ...(r.methods !== undefined ? { methods: r.methods } : {}),
          })),
        );
      }
    }

    return {
      ...(routeLayers.length > 0 ? { route_layers: routeLayers } : {}),
      ...(allowedHostLayers.length > 0 ? { allowed_host_layers: allowedHostLayers } : {}),
      ...(intersectedMethods !== undefined
        ? { allowed_methods: [...intersectedMethods] }
        : !hasExplicitMethodPolicy(layers)
          ? { allowed_methods: [...DEFAULT_VAULT_FETCH_ALLOWED_METHODS] }
          : {}),
      max_redirects: limits.maxRedirects,
      cross_origin_redirect_policy: limits.crossOriginRedirectPolicy,
      max_response_bytes: limits.maxResponseBytes,
      timeout_ms: limits.timeoutMs,
      strict_address_blocking: true,
    };
  }

  /**
   * Validate a `vault.fetch()` destination against HTTPS, secret-in-URL, literal IP,
   * host/route/method allowlist, and (when enabled) DNS resolved-IP SSRF checks.
   */
  async validateRequest(
    input: { readonly url: string; readonly method?: string },
    policy?: VaultFetchPolicyConfig | readonly VaultFetchPolicyConfig[],
    options: { readonly mode?: "local" | "cloud"; readonly resolveDns?: boolean } = {},
  ): Promise<ValidatedVaultFetchTarget> {
    this.assertConfigValid();
    const parsedUrl = assertSafeVaultFetchUrl(input.url);
    const method = (input.method ?? "GET").trim().toUpperCase();
    if (!RFC7230_METHOD_TOKEN.test(method)) {
      throw new BrokerRefusal(
        "method_not_allowed",
        `vault.fetch refuses invalid HTTP method ${method}`,
      );
    }

    const extraLayers = normalizePolicyLayers(policy);
    const allLayers = [
      ...(this.defaultPolicy !== undefined ? [this.defaultPolicy] : []),
      ...extraLayers,
    ];

    // Default strict method allowlist when neither broker default nor credential policy
    // explicitly specifies an allowed method set.
    if (!hasExplicitMethodPolicy(allLayers) && !DEFAULT_ALLOWED_METHOD_SET.has(method)) {
      throw new BrokerRefusal(
        "method_not_allowed",
        `HTTP method ${method} is not allowed by default vault.fetch policy`,
      );
    }

    // Enforce BOTH broker-wide defaultPolicy AND every per-credential policy layer monotonically:
    // a credential rule can narrow permissions but can never weaken broker policy.
    // When no layer configures explicit `routes`, host-only credentials remain allowed on
    // their allowlisted hosts (preserving Milestone 1 `vault.fetch` compatibility).
    enforceSinglePolicyLayer(parsedUrl, method, this.defaultPolicy);
    for (const layer of extraLayers) {
      enforceSinglePolicyLayer(parsedUrl, method, layer);
    }

    const mode = options.mode ?? "local";
    const shouldResolveDns =
      options.resolveDns !== undefined
        ? options.resolveDns
        : mode === "local"
          ? true
          : this.resolveDnsOnCloud;

    const bareHost = parsedUrl.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
    const ipKind = isIP(bareHost);
    if (ipKind !== 0) {
      if (isBlockedIpAddress(bareHost)) {
        throw new BrokerRefusal(
          "blocked_address",
          `vault.fetch refuses private, loopback, or metadata IP address: ${bareHost}`,
        );
      }
      return {
        url: parsedUrl,
        method,
        resolvedAddresses: [{ address: bareHost, family: ipKind as 4 | 6 }],
      };
    }

    if (!shouldResolveDns) {
      return { url: parsedUrl, method, resolvedAddresses: [] };
    }

    let resolved: readonly DnsResolvedAddress[];
    try {
      resolved = await this.dnsLookup(bareHost);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new BrokerRefusal(
        "dns_resolution_failed",
        `vault.fetch could not resolve target host ${bareHost}: ${msg}`,
      );
    }
    if (resolved.length === 0) {
      throw new BrokerRefusal(
        "dns_resolution_failed",
        `vault.fetch DNS lookup returned no addresses for ${bareHost}`,
      );
    }
    for (const entry of resolved) {
      if (isBlockedIpAddress(entry.address)) {
        throw new BrokerRefusal(
          "blocked_address",
          `vault.fetch refuses target host ${bareHost} resolving to private, loopback, or metadata IP ${entry.address}`,
        );
      }
    }

    return {
      url: parsedUrl,
      method,
      resolvedAddresses: resolved,
    };
  }

  /** Scrub secret values using both `CeremonyGate` and local literal scrubbing. */
  scrubOutput<T>(value: T, extraSecrets: readonly string[] = []): T {
    const localScrubbed = scrubLiteralSecrets(value, extraSecrets);
    return this.ceremonyGate !== undefined
      ? this.ceremonyGate.scrubValue(localScrubbed)
      : localScrubbed;
  }

  /**
   * Execute a Squire Cloud proxied `vault.fetch()` through the shared policy &
   * redirect loop while also passing the strict policy down to cloud egress.
   */
  async executeCloudFetch(params: ExecuteCloudVaultFetchParams): Promise<VaultFetchResult> {
    this.assertConfigValid();
    const policyLayers = normalizePolicyLayers(params.policy);
    const { maxRedirects, crossOriginRedirectPolicy } = resolveTransportLimits(
      this.defaultPolicy,
      policyLayers,
    );
    const wirePolicy = this.toWireCloudPolicy(policyLayers);

    const currentHeaders: Record<string, string> = { ...(params.headers ?? {}) };
    let currentBody = params.body;
    let bodyHasSecret = hasSecretPlaceholder(currentBody);
    let currentUrl = params.url;
    let currentMethod = (params.method ?? "GET").trim().toUpperCase();
    let initialOrigin: string | null = null;

    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      const validated = await this.validateRequest(
        { url: currentUrl, method: currentMethod },
        policyLayers,
        { mode: "cloud" },
      );
      if (initialOrigin === null) {
        initialOrigin = validated.url.origin;
      }

      const response = await params.dispatchCloudHop({
        method: validated.method,
        url: validated.url.toString(),
        ...(Object.keys(currentHeaders).length > 0 ? { headers: { ...currentHeaders } } : {}),
        ...(currentBody !== undefined ? { body: currentBody } : {}),
        wirePolicy,
      });

      const locationHeader = response.headers?.["location"];
      if (
        REDIRECT_STATUSES.has(response.status) &&
        typeof locationHeader === "string" &&
        locationHeader.length > 0
      ) {
        if (hop >= maxRedirects) {
          throw new BrokerRefusal(
            "too_many_redirects",
            `vault.fetch exceeded maximum redirect hops (${maxRedirects})`,
          );
        }
        let nextUrl: URL;
        try {
          nextUrl = new URL(locationHeader, validated.url);
        } catch {
          throw new BrokerRefusal("invalid_url", "vault.fetch received an invalid redirect Location header");
        }
        const isSameOrigin =
          nextUrl.origin === validated.url.origin && nextUrl.origin === initialOrigin;
        if (!isSameOrigin) {
          if (crossOriginRedirectPolicy === "refuse") {
            throw new BrokerRefusal(
              "redirect_not_allowed",
              `vault.fetch refused cross-origin redirect from ${validated.url.origin} to ${nextUrl.origin}`,
            );
          }
          if (bodyHasSecret) {
            throw new BrokerRefusal(
              "redirect_not_allowed",
              "vault.fetch refused cross-origin redirect for a request whose body contains an injected secret",
            );
          }
          for (const headerName of Object.keys(currentHeaders)) {
            const lower = headerName.toLowerCase();
            if (
              SENSITIVE_AUTH_HEADERS.has(lower) ||
              hasSecretPlaceholder(currentHeaders[headerName])
            ) {
              delete currentHeaders[headerName];
            }
          }
        }

        if (
          response.status === 303 ||
          ((response.status === 301 || response.status === 302) && validated.method === "POST")
        ) {
          currentMethod = "GET";
          currentBody = undefined;
          bodyHasSecret = false;
          for (const headerName of Object.keys(currentHeaders)) {
            const lower = headerName.toLowerCase();
            if (lower === "content-length" || lower === "content-type") {
              delete currentHeaders[headerName];
            }
          }
        }

        currentUrl = nextUrl.toString();
        continue;
      }

      return this.scrubOutput(response);
    }

    throw new BrokerRefusal(
      "too_many_redirects",
      `vault.fetch exceeded maximum redirect hops (${maxRedirects})`,
    );
  }

  /**
   * Execute a broker-local authenticated HTTPS request for a 3rd-party vault:
   * - Registers secret markers in `CeremonyGate` immediately
   * - Validates URL, DNS resolved IPs, host, route, and method before connecting
   * - Injects secrets ONLY inside broker egress headers/body
   * - Revalidates every redirect hop and never forwards secret-bearing headers,
   *   body, or URL values cross-origin
   * - Scrubs response body, headers (names + values), and errors including short secrets
   */
  async executeFetch(params: ExecuteLocalVaultFetchParams): Promise<VaultFetchResult> {
    this.assertConfigValid();
    const primarySecret = pickPrimarySecret(params);
    const basicValue =
      params.username !== undefined && params.password !== undefined
        ? Buffer.from(`${params.username}:${params.password}`, "utf8").toString("base64")
        : undefined;

    const injectedSecretValues: string[] = [];
    const recordInjectedSecret = (val: string | undefined): void => {
      if (typeof val === "string" && val.length > 0) {
        injectedSecretValues.push(val);
        this.ceremonyGate?.registerSecretMarker(val);
      }
    };

    // Pre-register known >=3-char secrets before anything runs.
    for (const secret of collectSecretsToScrub(
      params,
      basicValue !== undefined ? [basicValue] : [],
    )) {
      this.ceremonyGate?.registerSecretMarker(secret);
    }

    const scrubError = (err: unknown): never => {
      const allSecrets = collectSecretsToScrub(params, injectedSecretValues);
      if (err instanceof BrokerRefusal) {
        throw new BrokerRefusal(err.code, this.scrubOutput(err.message, allSecrets));
      }
      const message = this.scrubOutput(
        err instanceof Error ? err.message : String(err),
        allSecrets,
      );
      throw new BrokerRefusal("vault_fetch_failed", message);
    };

    try {
      const policyLayers = normalizePolicyLayers(params.policy);
      const { maxRedirects, maxResponseBytes, timeoutMs, crossOriginRedirectPolicy } =
        resolveTransportLimits(this.defaultPolicy, policyLayers);

      const interpolate = (raw: string): { value: string; injected: boolean } => {
        let injected = false;
        SECRET_PLACEHOLDER_PATTERN.lastIndex = 0;
        const value = raw.replace(
          SECRET_PLACEHOLDER_PATTERN,
          (_match, kindRaw: string, fieldName?: string) => {
            const kind = kindRaw.toUpperCase();
            injected = true;
            if (kind === "SECRET_BASIC") {
              if (basicValue === undefined) {
                throw new BrokerRefusal(
                  "credential_field_not_found",
                  "Credential does not provide username and password for ${SECRET_BASIC}",
                );
              }
              recordInjectedSecret(params.password);
              recordInjectedSecret(basicValue);
              return basicValue;
            }
            const resolved =
              fieldName !== undefined
                ? lookupSecretField(params.secrets, fieldName)
                : primarySecret;
            if (resolved === undefined || resolved.length === 0) {
              throw new BrokerRefusal(
                "credential_field_not_found",
                fieldName !== undefined
                  ? `Credential does not contain secret field "${fieldName}"`
                  : "Credential does not contain a primary secret value",
              );
            }
            recordInjectedSecret(resolved);
            if (kind === "SECRET_JSON") {
              return JSON.stringify(resolved).slice(1, -1);
            }
            return resolved;
          },
        );
        return { value, injected };
      };

      const injectedHeaderNames = new Set<string>();
      let anySecretInjected = false;
      const currentHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(params.headers ?? {})) {
        const lower = k.toLowerCase();
        const out = interpolate(v);
        currentHeaders[k] = out.value;
        if (out.injected || SENSITIVE_AUTH_HEADERS.has(lower)) {
          injectedHeaderNames.add(lower);
        }
        if (out.injected) {
          anySecretInjected = true;
        }
      }

      let currentBody: string | undefined;
      let bodyHasInjectedSecret = false;
      if (params.body !== undefined) {
        const out = interpolate(params.body);
        currentBody = out.value;
        if (out.injected) {
          anySecretInjected = true;
          bodyHasInjectedSecret = true;
        }
      }

      const hasAuthHeader = Object.keys(currentHeaders).some(
        (k) => k.toLowerCase() === "authorization",
      );
      if (!anySecretInjected && params.autoInjectAuth !== false && !hasAuthHeader) {
        if (
          primarySecret !== undefined &&
          primarySecret.length > 0 &&
          params.password !== primarySecret
        ) {
          recordInjectedSecret(primarySecret);
          currentHeaders["Authorization"] = `Bearer ${primarySecret}`;
          injectedHeaderNames.add("authorization");
        } else if (basicValue !== undefined) {
          recordInjectedSecret(params.password);
          recordInjectedSecret(basicValue);
          currentHeaders["Authorization"] = `Basic ${basicValue}`;
          injectedHeaderNames.add("authorization");
        } else if (primarySecret !== undefined && primarySecret.length > 0) {
          recordInjectedSecret(primarySecret);
          currentHeaders["Authorization"] = `Bearer ${primarySecret}`;
          injectedHeaderNames.add("authorization");
        }
      }

      const secretsToScrub = collectSecretsToScrub(params, injectedSecretValues);

      let currentUrl = params.url;
      let currentMethod = (params.method ?? "GET").trim().toUpperCase();
      let initialOrigin: string | null = null;

      for (let hop = 0; hop <= maxRedirects; hop += 1) {
        const validated = await this.validateRequest(
          { url: currentUrl, method: currentMethod },
          params.policy,
          { mode: "local", resolveDns: true },
        );
        if (initialOrigin === null) {
          initialOrigin = validated.url.origin;
        }

        const response = await this.httpExecutor({
          url: validated.url,
          method: validated.method,
          headers: { ...currentHeaders },
          ...(currentBody !== undefined ? { body: currentBody } : {}),
          ...(validated.resolvedAddresses[0] !== undefined
            ? { resolvedAddress: validated.resolvedAddresses[0] }
            : {}),
          timeoutMs,
          maxResponseBytes,
          ...(this.tlsCa !== undefined ? { tlsCa: this.tlsCa } : {}),
          ...(params.signal !== undefined ? { signal: params.signal } : {}),
        });

        const locationHeader = response.headers["location"];
        if (
          REDIRECT_STATUSES.has(response.status) &&
          typeof locationHeader === "string" &&
          locationHeader.length > 0
        ) {
          if (hop >= maxRedirects) {
            throw new BrokerRefusal(
              "too_many_redirects",
              `vault.fetch exceeded maximum redirect hops (${maxRedirects})`,
            );
          }

          let nextUrl: URL;
          try {
            nextUrl = new URL(locationHeader, validated.url);
          } catch {
            throw new BrokerRefusal(
              "invalid_url",
              "vault.fetch received an invalid redirect Location header",
            );
          }

          const isSameOrigin =
            nextUrl.origin === validated.url.origin && nextUrl.origin === initialOrigin;
          if (!isSameOrigin) {
            if (crossOriginRedirectPolicy === "refuse") {
              throw new BrokerRefusal(
                "redirect_not_allowed",
                `vault.fetch refused cross-origin redirect from ${validated.url.origin} to ${nextUrl.origin}`,
              );
            }
            if (bodyHasInjectedSecret) {
              throw new BrokerRefusal(
                "redirect_not_allowed",
                "vault.fetch refused cross-origin redirect for a request whose body contains an injected secret",
              );
            }
            const nextUrlString = nextUrl.toString();
            for (const secret of secretsToScrub) {
              if (secret.length > 0 && nextUrlString.includes(secret)) {
                throw new BrokerRefusal(
                  "redirect_not_allowed",
                  "vault.fetch refused cross-origin redirect whose target URL contains secret material",
                );
              }
            }
            // Strip every injected/sensitive header before cross-origin hop.
            for (const headerName of Object.keys(currentHeaders)) {
              const lower = headerName.toLowerCase();
              if (injectedHeaderNames.has(lower) || SENSITIVE_AUTH_HEADERS.has(lower)) {
                delete currentHeaders[headerName];
              }
            }
          }

          // RFC 9110 redirect method/body downgrade rules.
          if (
            response.status === 303 ||
            ((response.status === 301 || response.status === 302) && validated.method === "POST")
          ) {
            currentMethod = "GET";
            currentBody = undefined;
            bodyHasInjectedSecret = false;
            for (const headerName of Object.keys(currentHeaders)) {
              const lower = headerName.toLowerCase();
              if (lower === "content-length" || lower === "content-type") {
                delete currentHeaders[headerName];
              }
            }
          }

          currentUrl = nextUrl.toString();
          continue;
        }

        const headerScrubbed = scrubResponseHeaders(response.headers, secretsToScrub);
        const bodyScrubbed = scrubResponseBody(
          response.body,
          secretsToScrub,
          response.headers["content-type"],
        );
        const finalHeaders =
          this.ceremonyGate !== undefined
            ? this.ceremonyGate.scrubValue(headerScrubbed)
            : headerScrubbed;
        const finalBody =
          this.ceremonyGate !== undefined
            ? this.ceremonyGate.scrubValue(bodyScrubbed)
            : bodyScrubbed;

        return {
          status: response.status,
          headers: finalHeaders,
          body: finalBody,
          ...(response.truncated ? { truncated: true } : {}),
        };
      }

      throw new BrokerRefusal(
        "too_many_redirects",
        `vault.fetch exceeded maximum redirect hops (${maxRedirects})`,
      );
    } catch (err) {
      return scrubError(err);
    }
  }
}
