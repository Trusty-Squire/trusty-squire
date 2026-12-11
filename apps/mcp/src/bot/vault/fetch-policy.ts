import { lookup as dnsLookupCallback } from "node:dns";
import { lookup as dnsLookupPromises } from "node:dns/promises";
import * as https from "node:https";
import { isIP } from "node:net";
import { getDomain } from "tldts";
import { REDACTED_SECRET_MARKER, type CeremonyGate } from "../broker/ceremony-gate.js";
import { BrokerRefusal } from "../broker/refusal.js";
import {
  assertSafeVaultFetchUrl,
  isBlockedIpv4,
  isBlockedIpv6,
} from "../repl/broker-bridge.js";
import type { VaultFetchResult } from "./types.js";

const RFC7230_METHOD_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,16}$/;
const UNCONDITIONALLY_BLOCKED_METHODS: ReadonlySet<string> = new Set(["TRACE", "CONNECT"]);
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_AUTH_HEADERS: ReadonlySet<string> = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "x-api-key",
]);
const SECRET_PLACEHOLDER_PATTERN = /\$\{(SECRET(?:_JSON|_BASIC)?)(?:\.([A-Za-z0-9_.-]+))?\}/g;

export const DEFAULT_VAULT_FETCH_MAX_REDIRECTS = 5;
export const DEFAULT_VAULT_FETCH_MAX_RESPONSE_BYTES = 1024 * 1024;
export const DEFAULT_VAULT_FETCH_TIMEOUT_MS = 30_000;

export interface DnsResolvedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

export type DnsLookupFn = (hostname: string) => Promise<readonly DnsResolvedAddress[]>;

export interface VaultFetchRouteRule {
  /** Allowed host or `*.domain` wildcard (same rules as `hostAllowedByCredential`). */
  readonly host: string;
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
  /** Global allowed HTTP methods (if omitted, allows valid RFC 7230 tokens except TRACE/CONNECT). */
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
  /**
   * Whether `validateRequest` should run DNS resolution when invoked with
   * `mode: "cloud"` (default: `true` when custom `dnsLookup` is provided,
   * `false` otherwise so cloud proxy requests don't fail on mock/internal DNS).
   * Local broker-executed `executeFetch` ALWAYS enforces DNS resolution.
   */
  readonly resolveDnsOnCloud?: boolean;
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

/**
 * Reuse exact vault allowlist semantics (`packages/vault/src/credential-vault.ts`):
 * bare hosts match strictly; `*.domain` admits both the apex `domain` and its
 * subdomains when `domain` is a valid registrable domain (not a public suffix).
 */
export function hostAllowedByCredential(
  targetHost: string,
  allowedHosts: readonly string[],
): boolean {
  const normalizedTarget = targetHost.toLowerCase().replace(/\.$/, "");
  return allowedHosts.some((rawEntry) => {
    const entry = rawEntry.trim().toLowerCase().replace(/\.$/, "");
    if (entry.length === 0) return false;
    if (entry === normalizedTarget) return true;
    if (entry.startsWith("*.")) {
      const suffix = entry.slice(2);
      return (
        getDomain(suffix, { allowPrivateDomains: true }) !== null &&
        (normalizedTarget === suffix || normalizedTarget.endsWith(`.${suffix}`))
      );
    }
    return false;
  });
}

/**
 * Check whether an IPv4 or IPv6 address (including IPv4-mapped IPv6 and NAT64)
 * belongs to a blocked private, loopback, link-local, metadata, or reserved range.
 */
export function isBlockedIpAddress(rawIp: string): boolean {
  const normalized = rawIp.trim().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  const kind = isIP(normalized);
  if (kind === 4) return isBlockedIpv4(normalized);
  if (kind === 6) return isBlockedIpv6(normalized);
  return true;
}

export function matchesRoutePrefix(pathname: string, rawPrefix: string): boolean {
  const prefix = rawPrefix.trim();
  if (prefix.length === 0 || !prefix.startsWith("/")) return false;
  if (prefix === "/") return true;
  if (prefix.endsWith("/")) {
    return pathname.startsWith(prefix) || pathname === prefix.slice(0, -1);
  }
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function scrubLiteralSecrets<T>(value: T, secrets: readonly string[]): T {
  if (secrets.length === 0) return value;
  if (typeof value === "string") {
    let out: string = value;
    for (const secret of secrets) {
      if (secret.length >= 3 && out.includes(secret)) {
        out = out.replace(new RegExp(escapeRegExp(secret), "g"), REDACTED_SECRET_MARKER);
      }
    }
    return out as T;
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
 * never follows redirects automatically, and enforces byte & timeout ceilings.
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
): void {
  if (layer === undefined) return;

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
    const pathMatches = hostMatches.filter(
      (rule) =>
        rule.pathPrefixes === undefined ||
        rule.pathPrefixes.length === 0 ||
        rule.pathPrefixes.some((prefix) => matchesRoutePrefix(parsedUrl.pathname, prefix)),
    );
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
  }
}

function normalizePolicyLayers(
  policy: VaultFetchPolicyConfig | readonly VaultFetchPolicyConfig[] | undefined,
): readonly VaultFetchPolicyConfig[] {
  if (policy === undefined) return [];
  return Array.isArray(policy)
    ? (policy as readonly VaultFetchPolicyConfig[])
    : [policy as VaultFetchPolicyConfig];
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
      maxRedirects = maxRedirects === undefined ? layer.maxRedirects : Math.min(maxRedirects, layer.maxRedirects);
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
    } else if (crossOriginRedirectPolicy === undefined && layer.crossOriginRedirectPolicy !== undefined) {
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
  if (fieldName in secrets) return secrets[fieldName];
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
  for (const key of ["value", "api_key", "apiKey", "token", "access_token", "credential", "secret", "password"]) {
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

function collectSecretsToScrub(
  params: ExecuteLocalVaultFetchParams,
  extra: readonly string[],
): string[] {
  const seen = new Set<string>();
  const add = (value: string | undefined): void => {
    if (typeof value === "string" && value.length >= 3) {
      seen.add(value);
      const encoded = encodeURIComponent(value);
      if (encoded !== value && encoded.length >= 3) {
        seen.add(encoded);
      }
    }
  };
  add(params.primarySecret);
  add(params.password);
  for (const v of Object.values(params.secrets)) {
    add(v);
  }
  for (const v of extra) {
    add(v);
  }
  // Scrub longer secrets first so substrings don't break longer matches.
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
  private readonly resolveDnsOnCloud: boolean;

  constructor(options: LocalVaultFetchPolicyOptions = {}) {
    this.dnsLookup = options.dnsLookup ?? defaultDnsLookup;
    this.httpExecutor = options.httpExecutor ?? defaultPinnedHttpsExecutor;
    if (options.ceremonyGate !== undefined) this.ceremonyGate = options.ceremonyGate;
    if (options.defaultPolicy !== undefined) this.defaultPolicy = options.defaultPolicy;
    this.resolveDnsOnCloud = options.resolveDnsOnCloud ?? options.dnsLookup !== undefined;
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
    const parsedUrl = assertSafeVaultFetchUrl(input.url);
    const method = (input.method ?? "GET").trim().toUpperCase();
    if (!RFC7230_METHOD_TOKEN.test(method) || UNCONDITIONALLY_BLOCKED_METHODS.has(method)) {
      throw new BrokerRefusal(
        "method_not_allowed",
        `vault.fetch refuses HTTP method ${method}`,
      );
    }

    // Enforce BOTH broker-wide defaultPolicy AND every per-credential policy layer monotonically:
    // a credential rule can narrow permissions but can never weaken broker policy.
    enforceSinglePolicyLayer(parsedUrl, method, this.defaultPolicy);
    for (const layer of normalizePolicyLayers(policy)) {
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
   * Execute a broker-local authenticated HTTPS request for a 3rd-party vault:
   * - Registers all secret markers in `CeremonyGate` immediately
   * - Validates URL, DNS resolved IPs, host, route, and method before connecting
   * - Injects secrets ONLY inside broker egress headers/body
   * - Revalidates every redirect hop and never forwards injected headers cross-origin
   * - Scrubs response body, headers, and errors so zero plaintext secrets escape
   */
  async executeFetch(params: ExecuteLocalVaultFetchParams): Promise<VaultFetchResult> {
    const primarySecret = pickPrimarySecret(params);
    const basicValue =
      params.username !== undefined && params.password !== undefined
        ? Buffer.from(`${params.username}:${params.password}`, "utf8").toString("base64")
        : undefined;

    const secretsToScrub = collectSecretsToScrub(
      params,
      basicValue !== undefined ? [basicValue] : [],
    );
    for (const secret of secretsToScrub) {
      this.ceremonyGate?.registerSecretMarker(secret);
    }

    const scrubError = (err: unknown): never => {
      if (err instanceof BrokerRefusal) {
        throw new BrokerRefusal(err.code, this.scrubOutput(err.message, secretsToScrub));
      }
      const message = this.scrubOutput(
        err instanceof Error ? err.message : String(err),
        secretsToScrub,
      );
      throw new BrokerRefusal("vault_fetch_failed", message);
    };

    try {
      const policyLayers = normalizePolicyLayers(params.policy);
      const { maxRedirects, maxResponseBytes, timeoutMs, crossOriginRedirectPolicy } =
        resolveTransportLimits(this.defaultPolicy, policyLayers);

      const interpolate = (raw: string): { value: string; injected: boolean } => {
        let injected = false;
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
      if (params.body !== undefined) {
        const out = interpolate(params.body);
        currentBody = out.value;
        if (out.injected) {
          anySecretInjected = true;
        }
      }

      const hasAuthHeader = Object.keys(currentHeaders).some(
        (k) => k.toLowerCase() === "authorization",
      );
      if (!anySecretInjected && params.autoInjectAuth !== false && !hasAuthHeader) {
        if (primarySecret !== undefined && primarySecret.length > 0 && params.password !== primarySecret) {
          currentHeaders["Authorization"] = `Bearer ${primarySecret}`;
          injectedHeaderNames.add("authorization");
        } else if (basicValue !== undefined) {
          currentHeaders["Authorization"] = `Basic ${basicValue}`;
          injectedHeaderNames.add("authorization");
        } else if (primarySecret !== undefined && primarySecret.length > 0) {
          currentHeaders["Authorization"] = `Bearer ${primarySecret}`;
          injectedHeaderNames.add("authorization");
        }
      }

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
          ...(params.signal !== undefined ? { signal: params.signal } : {}),
        });

        const locationHeader = response.headers["location"];
        if (REDIRECT_STATUSES.has(response.status) && typeof locationHeader === "string" && locationHeader.length > 0) {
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

        const scrubbedHeaders = this.scrubOutput(response.headers, secretsToScrub);
        const scrubbedBody = this.scrubOutput(response.body, secretsToScrub);
        return {
          status: response.status,
          headers: scrubbedHeaders,
          body: scrubbedBody,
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
