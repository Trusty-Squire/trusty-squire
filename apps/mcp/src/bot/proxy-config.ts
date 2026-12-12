// Machine-local browser proxy configuration store.
//
// Stored at `<configDir>/proxy.json` (`$XDG_CONFIG_HOME/trusty-squire/proxy.json`
// or `~/.config/trusty-squire/proxy.json`, mode 0600, atomic temp+rename) so it
// stays local to this machine, works across accounts and named/ephemeral profiles,
// and never leaks into per-account `session.json` or `apps/api`.

import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  parseProxyUrl,
  proxyHasCredentials,
  type ProxySettings,
} from "./browser-process-runtime.js";
import { BrokerRefusal } from "./broker/refusal.js";

const ALLOWED_PROXY_SCHEMES = new Set([
  "http:",
  "https:",
  "socks4:",
  "socks5:",
  "socks5h:",
]);

export interface ProxyConfigRecord {
  url: string;
  updated_at: string;
}

/**
 * Resolve `<configDir>/proxy.json` dynamically per call so test sandboxes that
 * override `XDG_CONFIG_HOME` or `HOME` never touch the user's real config.
 */
export function resolveProxyConfigPath(): string {
  const xdg = process.env.XDG_CONFIG_HOME;
  const base = xdg !== undefined && xdg.length > 0 ? xdg : path.join(os.homedir(), ".config");
  return path.join(base, "trusty-squire", "proxy.json");
}

/**
 * Validate proxy URL syntax and scheme without echoing credentials in errors.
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
 * Format a proxy for terminal summaries and logs without leaking credentials.
 */
export function formatProxyForDisplay(proxy: ProxySettings | null | undefined): string {
  if (proxy === null || proxy === undefined) {
    return "direct (none)";
  }
  return proxyHasCredentials(proxy) ? `${proxy.server} (authenticated)` : proxy.server;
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
 * Read the machine-local default proxy from `<configDir>/proxy.json`.
 *
 * Returns `null` when the file does not exist. Fails closed with a typed
 * `BrokerRefusal` when the file exists but cannot be parsed or validated so
 * a broken proxy config never silently drops to direct datacenter egress.
 */
export function readConfiguredProxy(configPath: string = resolveProxyConfigPath()): ProxySettings | null {
  let rawText: string;
  try {
    rawText = readFileSync(configPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw new BrokerRefusal(
      "invalid_proxy_config",
      `Failed to read proxy configuration at ${configPath}: ${
        err instanceof Error ? err.message : String(err)
      }. Fix or clear it with \`npx @trusty-squire/mcp settings --clear-proxy\`.`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText) as unknown;
  } catch {
    throw new BrokerRefusal(
      "invalid_proxy_config",
      `Proxy configuration at ${configPath} is not valid JSON. Fix or clear it with \`npx @trusty-squire/mcp settings --clear-proxy\`.`,
    );
  }

  if (
    parsed === null ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    typeof (parsed as { url?: unknown }).url !== "string"
  ) {
    throw new BrokerRefusal(
      "invalid_proxy_config",
      `Proxy configuration at ${configPath} is missing a valid "url" string. Fix or clear it with \`npx @trusty-squire/mcp settings --clear-proxy\`.`,
    );
  }

  try {
    return validateProxyUrl((parsed as { url: string }).url);
  } catch (err) {
    throw new BrokerRefusal(
      "invalid_proxy_config",
      `Proxy configuration at ${configPath} has an invalid proxy URL (${
        err instanceof Error ? err.message : String(err)
      }). Fix or clear it with \`npx @trusty-squire/mcp settings --clear-proxy\`.`,
    );
  }
}

/**
 * Validate and atomically write `<configDir>/proxy.json` with mode 0600.
 */
export function writeConfiguredProxy(
  raw: string,
  configPath: string = resolveProxyConfigPath(),
): ProxySettings {
  const parsed = validateProxyUrl(raw);
  const record: ProxyConfigRecord = {
    url: raw.trim(),
    updated_at: new Date().toISOString(),
  };

  mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
  const tmpPath = `${configPath}.tmp-${process.pid}-${randomUUID()}`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify(record, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    renameSync(tmpPath, configPath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore temporary file cleanup error.
    }
    throw err;
  }
  return parsed;
}

/**
 * Remove `<configDir>/proxy.json` if present (idempotent).
 * Returns `true` when an existing file was removed, `false` if already absent.
 */
export function clearConfiguredProxy(configPath: string = resolveProxyConfigPath()): boolean {
  try {
    unlinkSync(configPath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw err;
  }
}
