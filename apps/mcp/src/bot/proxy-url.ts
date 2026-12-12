// Browser proxy URL validation and host-local env override helpers for the broker.

import { parseProxyUrl, type ProxySettings } from "./browser-process-runtime.js";
import { BrokerRefusal } from "./broker/refusal.js";

const ALLOWED_PROXY_SCHEMES = new Set([
  "http:",
  "https:",
  "socks4:",
  "socks5:",
  "socks5h:",
]);

export type EnvProxyOverride =
  | { kind: "unset" }
  | { kind: "direct" }
  | { kind: "proxy"; proxy: ProxySettings };

/**
 * Validate a proxy URL's syntax and scheme without echoing credentials in errors.
 */
export function validateProxyUrl(raw: string): ProxySettings {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error(
      "Proxy URL cannot be empty. Use a full URL like http://host:8080 or socks5://host:1080.",
    );
  }
  let parsed: ProxySettings;
  try {
    parsed = parseProxyUrl(trimmed);
  } catch {
    throw new Error(
      "Invalid proxy URL. Include a scheme and host, e.g. http://host:8080 or socks5://host:1080.",
    );
  }
  let protocol: string;
  try {
    protocol = new URL(parsed.server).protocol.toLowerCase();
  } catch {
    throw new Error(
      "Invalid proxy URL. Include a scheme and host, e.g. http://host:8080 or socks5://host:1080.",
    );
  }
  if (!ALLOWED_PROXY_SCHEMES.has(protocol)) {
    throw new Error(
      `Unsupported proxy scheme "${protocol}". Allowed schemes: http, https, socks4, socks5, socks5h.`,
    );
  }
  return parsed;
}

/**
 * Reconstruct a URL string from parsed `ProxySettings` (including encoded credentials).
 */
export function proxySettingsToUrl(proxy: ProxySettings): string {
  const u = new URL(proxy.server);
  let auth = "";
  if (proxy.username !== undefined && proxy.password !== undefined) {
    auth = `${encodeURIComponent(proxy.username)}:${encodeURIComponent(proxy.password)}@`;
  } else if (proxy.username !== undefined) {
    auth = `${encodeURIComponent(proxy.username)}@`;
  } else if (proxy.password !== undefined) {
    auth = `:${encodeURIComponent(proxy.password)}@`;
  }
  return `${u.protocol}//${auth}${u.host}`;
}

/**
 * Parse the host-local `TRUSTY_SQUIRE_PROXY_URL` environment override.
 *
 * - Unset / blank -> `{ kind: "unset" }` (fall through to sticky / account default)
 * - `"direct"` or `"none"` (case-insensitive) -> `{ kind: "direct" }` (bypass account default)
 * - Valid proxy URL -> `{ kind: "proxy", proxy }`
 * - Malformed URL -> throws fail-closed `BrokerRefusal("invalid_proxy_config", ...)`
 */
export function parseEnvProxyOverride(
  raw: string | undefined = process.env.TRUSTY_SQUIRE_PROXY_URL,
): EnvProxyOverride {
  if (raw === undefined) return { kind: "unset" };
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { kind: "unset" };
  const lowered = trimmed.toLowerCase();
  if (lowered === "direct" || lowered === "none") {
    return { kind: "direct" };
  }
  try {
    return { kind: "proxy", proxy: validateProxyUrl(trimmed) };
  } catch (err) {
    throw new BrokerRefusal(
      "invalid_proxy_config",
      `Invalid TRUSTY_SQUIRE_PROXY_URL (${
        err instanceof Error ? err.message : "malformed URL"
      }); refusing direct egress.`,
    );
  }
}
