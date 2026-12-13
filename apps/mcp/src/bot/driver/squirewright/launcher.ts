// Stock Chrome launcher & remote CDP connector for Squirewright.
//
// Zero Patchright/Playwright imports.
// Local launches always use `--remote-debugging-pipe` (stdio FDs 3/4, zero
// localhost TCP port), clean launch flags without `--enable-automation`,
// exit-IP-coherent timezone + locale alignment (automatically probed through
// the effective proxy when proxied), sticky profile proxies preserving proxy
// authentication, and full CSS/font/image loading enabled by default.

import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import {
  BASE_OPERATOR_LAUNCH_ARGS,
  BROWSER_QUIT_SIGNAL,
  buildBackgroundBrowserLaunchArgs,
  buildBackgroundBrowserSpawnOptions,
  buildEgressGeoEnvironment,
  parseEgressGeoWithLocale,
  parseProxyUrl,
  resolvePlaywrightChromiumExecutable,
  type EgressGeo,
  type EgressGeoWithLocale,
  type ProxySettings,
} from "../../browser-process-runtime.js";
import { OPERATOR_BROWSER_MARKER_ENV } from "../../browser-launch-marker.js";
import { brokerBrowserCustody } from "../../broker/custody.js";
import {
  classifyHostDisplayMode,
  drawsWindowsNatively,
  hostDisplayAcceptsConnections,
} from "../../display-env.js";
import { trackOwnerBrowserLaunch, untrackOwnerBrowserLaunch } from "../../owner-process-reaper.js";
import {
  createXvfbDisplayRig,
  remoteLoginEnvironment,
  startRemoteLoginDisplay,
  teardownRemoteLoginRig,
  type RemoteLoginRig,
} from "../../remote-login-display.js";
import {
  acquireProfileOperationGuard,
  currentProfileHolderPid,
  OPERATOR_BROWSER_MARKER_FLAG,
  profileProcessIdentity,
  readLockHolder,
  type ProfileProcessIdentity,
} from "../../profile.js";
import { connectWebSocketTransport, PipeCdpTransport, RawCdpClient } from "./cdp-client.js";

const DEFAULT_WINDOW_SIZE = { width: 1280, height: 1024 };
const STICKY_PROXY_FILENAME = "squirewright-sticky-proxy.json";
const DEFAULT_EGRESS_GEO_PROBE_URL = "http://ipinfo.io/json";

const SYSTEM_CHROME_CANDIDATES: Readonly<Record<string, readonly string[]>> = {
  linux: [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium",
  ],
  darwin: [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
  ],
  win32: [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  ],
};

/** Resolve a local stock Chrome/Chromium executable without importing Playwright/Patchright. */
export function resolveSquirewrightChromeBinary(
  explicitPath?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (explicitPath !== undefined && explicitPath.trim().length > 0) {
    return existsSync(explicitPath) ? explicitPath : null;
  }
  const envPath = env.SQUIRE_CHROME_PATH ?? env.CHROME_PATH;
  if (envPath !== undefined && envPath.trim().length > 0 && existsSync(envPath)) {
    return envPath;
  }
  const platformCandidates = SYSTEM_CHROME_CANDIDATES[process.platform] ?? [];
  for (const candidate of platformCandidates) {
    if (existsSync(candidate)) return candidate;
  }
  return resolvePlaywrightChromiumExecutable(env);
}

export interface StickyProfileProxyRecord {
  server: string;
  username?: string;
  password?: string;
  pinnedAt: string;
}

/**
 * Pure read-only lookup of a durable profile's persisted sticky proxy (never
 * mutates disk; safe to call before admitting or rejecting a session).
 */
export function peekStickyProxyForProfile(profileDir: string): ProxySettings | null {
  const markerPath = join(profileDir, STICKY_PROXY_FILENAME);
  if (!existsSync(markerPath)) return null;
  try {
    const parsed = JSON.parse(
      readFileSync(markerPath, "utf8"),
    ) as Partial<StickyProfileProxyRecord>;
    if (typeof parsed.server === "string" && parsed.server.length > 0) {
      const base = parseProxyUrl(parsed.server);
      return {
        ...base,
        ...(typeof parsed.username === "string" ? { username: parsed.username } : {}),
        ...(typeof parsed.password === "string" ? { password: parsed.password } : {}),
      };
    }
  } catch {
    // Malformed sticky proxy file falls back to direct egress.
  }
  return null;
}

/** Canonical proxy comparison key (`server|username|password`) for cell reuse checks. */
export function canonicalProxyKey(proxy: ProxySettings | string | null | undefined): string | null {
  if (proxy === null || proxy === undefined) return null;
  const parsed = typeof proxy === "string" ? parseProxyUrl(proxy) : proxy;
  return `${parsed.server}|${parsed.username ?? ""}|${parsed.password ?? ""}`;
}

/**
 * Resolve or persist a sticky proxy (including proxy authentication when
 * present) per durable profile directory so reopening a durable profile keeps
 * both the proxy endpoint and its credentials coherent.
 */
export function resolveStickyProxyForProfile(
  profileDir: string,
  explicitProxy?: ProxySettings | string | null,
): ProxySettings | null {
  const parsedExplicit =
    typeof explicitProxy === "string" ? parseProxyUrl(explicitProxy) : (explicitProxy ?? null);

  const markerPath = join(profileDir, STICKY_PROXY_FILENAME);
  if (parsedExplicit !== null) {
    try {
      mkdirSync(profileDir, { recursive: true });
      const record: StickyProfileProxyRecord = {
        server: parsedExplicit.server,
        ...(parsedExplicit.username !== undefined ? { username: parsedExplicit.username } : {}),
        ...(parsedExplicit.password !== undefined ? { password: parsedExplicit.password } : {}),
        pinnedAt: new Date().toISOString(),
      };
      writeFileSync(markerPath, JSON.stringify(record, null, 2), { encoding: "utf8", mode: 0o600 });
    } catch {
      // Best-effort persistence for durable profiles.
    }
    return parsedExplicit;
  }

  return peekStickyProxyForProfile(profileDir);
}

/**
 * Format a proxy server URL for Chrome's `--proxy-server` flag.
 *
 * Chrome rejects `socks5h://` with `ERR_NO_SUPPORTED_PROXIES`, whereas its
 * `socks5://` handler already performs remote DNS resolution over SOCKS5.
 */
export function formatChromeProxyServerArg(server: string): string {
  return server.replace(/^socks5h:\/\//i, "socks5://");
}

/**
 * Resolve the effective proxy for a Squirewright Chrome launch without
 * persisting non-explicit defaults or overrides into `squirewright-sticky-proxy.json`.
 *
 * Precedence:
 *  1. Explicit `proxy` (still persisted to `squirewright-sticky-proxy.json` on durable profiles)
 *  2. Host-local `overrideProxy` (`"direct"` opts out of sticky + default; URL overrides without persisting)
 *  3. Durable profile's existing `squirewright-sticky-proxy.json`
 *  4. Account/fallback `defaultProxy` (never persisted as sticky)
 */
export function resolveLaunchProxy(options: {
  profileDir: string;
  ephemeralProfile: boolean;
  proxy?: ProxySettings | string | null;
  overrideProxy?: ProxySettings | "direct" | null;
  defaultProxy?: ProxySettings | null;
}): ProxySettings | null {
  if (options.ephemeralProfile) {
    const explicit =
      typeof options.proxy === "string" ? parseProxyUrl(options.proxy) : (options.proxy ?? null);
    if (explicit !== null) return explicit;
    if (options.overrideProxy === "direct") return null;
    return options.overrideProxy ?? options.defaultProxy ?? null;
  }
  if (options.proxy !== undefined && options.proxy !== null) {
    return resolveStickyProxyForProfile(options.profileDir, options.proxy);
  }
  if (options.overrideProxy === "direct") {
    return null;
  }
  if (options.overrideProxy !== undefined && options.overrideProxy !== null) {
    return options.overrideProxy;
  }
  return peekStickyProxyForProfile(options.profileDir) ?? options.defaultProxy ?? null;
}

/**
 * Probe exit-IP timezone + locale through the effective HTTP proxy (forwarding
 * `Proxy-Authorization` when proxy credentials exist). Returns `null` on probe
 * failure or non-HTTP proxy schemes without throwing.
 */
export async function probeSquirewrightEgressGeo(
  proxy: ProxySettings | null,
  options: { probeUrl?: string; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<EgressGeoWithLocale | null> {
  if (proxy === null) return null;
  const probeUrl = options.probeUrl ?? DEFAULT_EGRESS_GEO_PROBE_URL;
  const timeoutMs = options.timeoutMs ?? 4_000;

  let proxyUrl: URL;
  try {
    proxyUrl = new URL(proxy.server);
  } catch {
    return null;
  }
  if (proxyUrl.protocol !== "http:") {
    return null;
  }

  let targetUrl: URL;
  try {
    targetUrl = new URL(probeUrl);
  } catch {
    return null;
  }

  const headers: Record<string, string> = {
    Host: targetUrl.host,
    Accept: "application/json",
    "User-Agent": "trusty-squire/geo-probe",
  };
  if (proxy.username !== undefined) {
    const token = Buffer.from(`${proxy.username}:${proxy.password ?? ""}`, "utf8").toString(
      "base64",
    );
    headers["Proxy-Authorization"] = `Basic ${token}`;
  }

  return await new Promise<EgressGeoWithLocale | null>((resolve) => {
    if (options.signal?.aborted) {
      resolve(null);
      return;
    }
    let settled = false;
    const done = (geo: EgressGeoWithLocale | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve(geo);
    };

    const req = httpRequest(
      {
        host: proxyUrl.hostname,
        port: Number(proxyUrl.port) || 80,
        method: "GET",
        path: targetUrl.toString(),
        headers,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          done(null);
          return;
        }
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          body += chunk;
          if (body.length > 64 * 1024) {
            req.destroy();
            done(null);
          }
        });
        res.on("end", () => {
          done(parseEgressGeoWithLocale(body));
        });
        res.on("error", () => done(null));
      },
    );

    const onAbort = (): void => {
      req.destroy();
      done(null);
    };
    const timer = setTimeout(() => {
      req.destroy();
      done(null);
    }, timeoutMs);

    options.signal?.addEventListener("abort", onAbort, { once: true });
    req.on("error", () => done(null));
    req.end();
  });
}

export interface SquirewrightLaunchArgOptions {
  profileDir: string;
  headless?: boolean;
  background?: boolean;
  /**
   * Whether the caller that requested this browser session has a local display
   * (e.g. `false` when an SSH CLI talks to a desktop broker daemon). When
   * `false`, the launcher never pops a window onto the broker host's monitor.
   */
  callerHasDisplay?: boolean;
  windowSize?: { width: number; height: number };
  locale?: string;
  egressGeo?: EgressGeoWithLocale | EgressGeo | null;
  proxy?: ProxySettings | null;
  launchMarker?: string;
  extraArgs?: readonly string[];
  platform?: NodeJS.Platform;
}

/** Build Chrome preferred-languages list (e.g. `"ja-JP"` -> `"ja-JP,ja"`). */
export function buildAcceptLanguagesHeader(locale: string): string {
  const clean = locale.trim();
  if (clean.length === 0) return "en-US,en";
  const base = clean.split("-")[0]?.trim();
  if (base !== undefined && base.length > 0 && base.toLowerCase() !== clean.toLowerCase()) {
    return `${clean},${base}`;
  }
  return clean;
}

export interface WriteProfilePreferredLanguagesOptions {
  /**
   * Optional profile-custody wrapper supplied by a broker that already holds
   * the profile's operation guard (e.g. daemon election `preAcquiredProfiles`).
   */
  withProfileLease?: <T>(profileDir: string, fn: () => T) => T;
}

/**
 * Persist Chrome's native preferred-languages settings (`intl.accept_languages`
 * and `intl.selected_languages`) into `<profileDir>/Default/Preferences` before
 * spawn so `navigator.language`, `navigator.languages`, and `Accept-Language`
 * align with the resolved egress locale across Linux/macOS/Windows without JS spoofing.
 *
 * Safety invariants:
 * - Requires exclusive profile custody: runs under the broker's existing custody
 *   lease (`withProfileLease` or installed `brokerBrowserCustody().withProfileOperationLease`)
 *   when this broker owns the profile, and otherwise acquires/releases
 *   `acquireProfileOperationGuard(profileDir)` (refusing competing owners).
 * - Also refuses if a live Chrome already holds `SingletonLock`.
 * - Never discards or overwrites an unreadable or non-JSON/non-object existing Preferences file.
 * - Uses atomic write-to-temp + rename so readers never observe a half-written file.
 */
export function writeProfilePreferredLanguages(
  profileDir: string,
  locale: string,
  options: WriteProfilePreferredLanguagesOptions = {},
): boolean {
  const executeWrite = (): boolean => {
    const holder = readLockHolder(profileDir);
    if (holder !== null && !holder.stale) {
      return false;
    }
    const acceptLang = buildAcceptLanguagesHeader(locale);
    const defaultDir = join(profileDir, "Default");
    const prefsPath = join(defaultDir, "Preferences");
    let tmpPath: string | null = null;
    try {
      mkdirSync(defaultDir, { recursive: true });
      let prefs: Record<string, unknown> = {};
      if (existsSync(prefsPath)) {
        const raw = readFileSync(prefsPath, "utf8");
        const parsed = JSON.parse(raw) as unknown;
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          return false;
        }
        prefs = parsed as Record<string, unknown>;
      }
      const existingIntl =
        prefs.intl !== null && typeof prefs.intl === "object" && !Array.isArray(prefs.intl)
          ? (prefs.intl as Record<string, unknown>)
          : {};
      prefs.intl = {
        ...existingIntl,
        accept_languages: acceptLang,
        selected_languages: acceptLang,
      };
      tmpPath = `${prefsPath}.tmp-${process.pid}-${randomUUID()}`;
      writeFileSync(tmpPath, JSON.stringify(prefs), { encoding: "utf8", mode: 0o600 });
      renameSync(tmpPath, prefsPath);
      tmpPath = null;
      return true;
    } catch {
      if (tmpPath !== null) {
        try {
          unlinkSync(tmpPath);
        } catch {
          // Ignore cleanup failure.
        }
      }
      return false;
    }
  };

  try {
    if (options.withProfileLease !== undefined) {
      return options.withProfileLease(profileDir, executeWrite);
    }
    const custody = brokerBrowserCustody();
    if (custody?.withProfileOperationLease !== undefined) {
      return custody.withProfileOperationLease(profileDir, executeWrite);
    }
    const lease = acquireProfileOperationGuard(profileDir);
    try {
      return executeWrite();
    } finally {
      lease.release();
    }
  } catch {
    return false;
  }
}

/**
 * Build clean stock-Chrome launch arguments for `--remote-debugging-pipe`.
 *
 * Stealth invariants enforced:
 * - Uses `--remote-debugging-pipe` (stdio FDs 3/4) — ZERO TCP debugging port.
 * - Never includes `--enable-automation`.
 * - Aligns `--lang=<locale>` with `egressGeo` when proxied.
 * - Never disables CSS, fonts, or images.
 */
export function buildSquirewrightLaunchArgs(options: SquirewrightLaunchArgOptions): string[] {
  const platform = options.platform ?? process.platform;
  const background = options.background ?? options.headless ?? true;
  const headless = options.headless ?? false;
  const windowSize = options.windowSize ?? DEFAULT_WINDOW_SIZE;
  const geoEnv = buildEgressGeoEnvironment(options.egressGeo);
  const locale = options.locale ?? geoEnv.locale;

  const baseArgs = background
    ? buildBackgroundBrowserLaunchArgs({
        platform,
        mode: "background",
        headlessNew: headless,
      })
    : [...BASE_OPERATOR_LAUNCH_ARGS, ...(headless ? ["--headless=new"] : [])];

  const dedupedBase = baseArgs.filter(
    (flag) =>
      flag !== "--no-first-run" &&
      flag !== "--no-default-browser-check" &&
      flag !== "--password-store=basic" &&
      !flag.startsWith("--remote-debugging-port") &&
      !flag.startsWith("--remote-debugging-address") &&
      flag !== "--enable-automation",
  );

  const extraSafe = (options.extraArgs ?? []).filter(
    (flag) =>
      !flag.startsWith("--remote-debugging-port") &&
      !flag.startsWith("--remote-debugging-address") &&
      flag !== "--enable-automation",
  );

  return [
    "--remote-debugging-pipe",
    `--user-data-dir=${options.profileDir}`,
    ...(options.launchMarker !== undefined && options.launchMarker.length > 0
      ? [`${OPERATOR_BROWSER_MARKER_FLAG}${options.launchMarker}`]
      : []),
    "--no-first-run",
    "--no-default-browser-check",
    ...(platform === "darwin" ? [] : ["--password-store=basic"]),
    ...(background ? [] : ["--window-position=0,0"]),
    `--window-size=${windowSize.width},${windowSize.height}`,
    `--lang=${locale}`,
    `--accept-lang=${buildAcceptLanguagesHeader(locale)}`,
    ...dedupedBase,
    ...extraSafe,
    ...(options.proxy !== null && options.proxy !== undefined
      ? [`--proxy-server=${formatChromeProxyServerArg(options.proxy.server)}`]
      : []),
    "about:blank",
  ];
}

export interface SquirewrightLaunchOptions {
  executablePath?: string;
  profileDir?: string;
  headless?: boolean;
  background?: boolean;
  /**
   * Whether the caller that requested this browser session has a local display
   * (e.g. `false` when an SSH CLI talks to a desktop broker daemon). When
   * `false`, the launcher never pops a window onto the broker host's monitor.
   */
  callerHasDisplay?: boolean;
  windowSize?: { width: number; height: number };
  locale?: string;
  egressGeo?: EgressGeoWithLocale | EgressGeo | null;
  /** Optional custom geo prober (defaults to `probeSquirewrightEgressGeo` when proxied). */
  probeEgressGeo?: (
    proxy: ProxySettings,
    signal?: AbortSignal,
  ) => Promise<EgressGeoWithLocale | EgressGeo | null>;
  /** Optional profile-custody wrapper for pre-spawn `Default/Preferences` updates. */
  withProfileLease?: <T>(profileDir: string, fn: () => T) => T;
  /** Optional launch marker attached to Chrome argv (`--trusty-squire-launch-marker=<marker>`) for crash-recovery fencing. */
  launchMarker?: string;
  /** Optional hook invoked synchronously right after spawn with an OS process exit/close handle. */
  onProcessSpawned?: (handle: {
    isProcessExited: () => boolean;
    closeProcess: () => Promise<void>;
  }) => void;
  /** Optional hook invoked right after spawn with Chrome's OS process identity. */
  onChromeSpawned?: (identity: ProfileProcessIdentity) => void | Promise<void>;
  proxy?: ProxySettings | string | null;
  /** Host-local override proxy (e.g. TRUSTY_SQUIRE_PROXY_URL or "direct"); wins over sticky/default and is never persisted as sticky. */
  overrideProxy?: ProxySettings | "direct" | null;
  /** Fallback proxy (e.g. account default); used only when no explicit, override, or sticky proxy applies and never persisted as sticky. */
  defaultProxy?: ProxySettings | null;
  extraArgs?: readonly string[];
  env?: NodeJS.ProcessEnv;
  launchTimeoutMs?: number;
  /** How long to wait after `SIGINT` before escalating to `SIGKILL` during close (default 3000ms). */
  gracefulQuitTimeoutMs?: number | (() => number);
  /** How long to wait after `SIGKILL` for OS process exit confirmation before failing close (default 1000ms). */
  forceKillTimeoutMs?: number;
  signal?: AbortSignal;
}

export interface LaunchedSquirewrightChrome {
  client: RawCdpClient;
  process: ChildProcess | null;
  profileDir: string | null;
  chromeIdentity?: ProfileProcessIdentity | null;
  launchMarker?: string;
  locale: string;
  timezoneId: string;
  egressGeo: EgressGeoWithLocale | EgressGeo | null;
  proxy: ProxySettings | null;
  transportKind: "pipe" | "websocket";
  /** True only once the owned OS Chrome process has confirmed exit (or the remote WS closed). */
  isProcessExited(): boolean;
  close(): Promise<void>;
}

export interface ResolvedSquirewrightDisplayLaunch {
  effectiveHeadless: boolean;
  effectiveBaseEnv: NodeJS.ProcessEnv;
  ownedDisplayRig: RemoteLoginRig | null;
  fellBackToHeadless: boolean;
}

export interface SquirewrightDisplayLaunchDeps {
  platform?: NodeJS.Platform;
  hostDisplayAcceptsConnections?: typeof hostDisplayAcceptsConnections;
  createXvfbDisplayRig?: typeof createXvfbDisplayRig;
  startRemoteLoginDisplay?: typeof startRemoteLoginDisplay;
  teardownRemoteLoginRig?: typeof teardownRemoteLoginRig;
  onFallbackDiagnostic?: (message: string) => void;
}

/**
 * Resolve the effective headless flag and display environment for a local
 * Squirewright Chrome launch.
 *
 * - Honors explicit `headless: true` / `headless: false` strictly.
 * - Defaults `headless === undefined` to headed-offscreen (`false`) to avoid
 *   the `HeadlessChrome` UA hard tell, auto-starting a private Xvfb on headless
 *   Linux and gracefully falling back to `--headless=new` only when Xvfb is
 *   unavailable or fails to start.
 */
export async function resolveSquirewrightDisplayLaunch(
  options: {
    headless?: boolean;
    background?: boolean;
    callerHasDisplay?: boolean;
    windowSize?: { width: number; height: number };
    profileDir: string;
    baseEnv: NodeJS.ProcessEnv;
  },
  deps: SquirewrightDisplayLaunchDeps = {},
): Promise<ResolvedSquirewrightDisplayLaunch> {
  const platform = deps.platform ?? process.platform;
  const checkHostDisplay = deps.hostDisplayAcceptsConnections ?? hostDisplayAcceptsConnections;
  const makeRig = deps.createXvfbDisplayRig ?? createXvfbDisplayRig;
  const startDisplay = deps.startRemoteLoginDisplay ?? startRemoteLoginDisplay;
  const teardownRig = deps.teardownRemoteLoginRig ?? teardownRemoteLoginRig;
  const logFallback =
    deps.onFallbackDiagnostic ??
    ((message: string) => {
      process.stderr.write(`${message}\n`);
    });

  const background = options.background ?? options.headless ?? true;
  let effectiveHeadless = options.headless ?? false;
  let ownedDisplayRig: RemoteLoginRig | null = null;
  let effectiveBaseEnv = options.baseEnv;
  let fellBackToHeadless = false;
  const callerAllowsHostDisplay = options.callerHasDisplay !== false;
  const hostHasDisplayForCaller =
    callerAllowsHostDisplay && (await checkHostDisplay(platform, options.baseEnv));

  if (!effectiveHeadless && drawsWindowsNatively(platform) && !hostHasDisplayForCaller) {
    if (options.headless === undefined) {
      const mode = !callerAllowsHostDisplay
        ? "remote_caller_no_display"
        : classifyHostDisplayMode(platform, options.baseEnv);
      effectiveHeadless = true;
      effectiveBaseEnv = options.baseEnv;
      fellBackToHeadless = true;
      logFallback(
        `[squirewright] No interactive desktop on ${platform} (${mode}); launching --headless=new instead of popping a window onto a remote or non-interactive session`,
      );
    }
  } else if (!effectiveHeadless && platform === "linux" && !hostHasDisplayForCaller) {
    try {
      ownedDisplayRig = makeRig(options.windowSize ?? DEFAULT_WINDOW_SIZE);
      await startDisplay(ownedDisplayRig, options.profileDir);
      const displayEnv = remoteLoginEnvironment(ownedDisplayRig, options.baseEnv);
      effectiveBaseEnv = !displayEnv.DBUS_SESSION_BUS_ADDRESS
        ? { ...displayEnv, DBUS_SESSION_BUS_ADDRESS: "/dev/null" }
        : displayEnv;
    } catch (err) {
      if (ownedDisplayRig !== null) {
        await teardownRig(ownedDisplayRig).catch(() => undefined);
        ownedDisplayRig = null;
      }
      if (options.headless === undefined && background) {
        effectiveHeadless = true;
        effectiveBaseEnv = options.baseEnv;
        fellBackToHeadless = true;
        const reason =
          err instanceof Error ? (err.message.split("\n")[0] ?? err.message) : String(err);
        logFallback(
          `[squirewright] Xvfb unavailable on headless Linux; falling back to --headless=new (${reason})`,
        );
      } else {
        throw err;
      }
    }
  }

  return {
    effectiveHeadless,
    effectiveBaseEnv,
    ownedDisplayRig,
    fellBackToHeadless,
  };
}

/**
 * Spawn stock Chrome locally attached via `--remote-debugging-pipe` (FDs 3/4)
 * with zero localhost TCP debugging port.
 */
export async function launchSquirewrightChrome(
  options: SquirewrightLaunchOptions = {},
): Promise<LaunchedSquirewrightChrome> {
  const binary = resolveSquirewrightChromeBinary(options.executablePath, options.env);
  if (binary === null) {
    throw new Error("squirewright_chrome_not_found: unable to locate Chrome/Chromium executable");
  }

  const ephemeralRoot =
    options.profileDir === undefined ? mkdtempSync(join(tmpdir(), "squirewright-profile-")) : null;
  const ephemeralProfile = ephemeralRoot !== null;
  const profileDir = options.profileDir ?? join(ephemeralRoot!, "profile");
  mkdirSync(profileDir, { recursive: true });

  const proxy = resolveLaunchProxy({
    profileDir,
    ephemeralProfile,
    ...(options.proxy !== undefined ? { proxy: options.proxy } : {}),
    ...(options.overrideProxy !== undefined ? { overrideProxy: options.overrideProxy } : {}),
    ...(options.defaultProxy !== undefined ? { defaultProxy: options.defaultProxy } : {}),
  });

  // When a proxy is active and no explicit egressGeo was supplied, probe exit
  // IP geo through the effective proxy so TZ + --lang align automatically.
  let effectiveGeo: EgressGeoWithLocale | EgressGeo | null = options.egressGeo ?? null;
  if (effectiveGeo === null && proxy !== null) {
    const prober =
      options.probeEgressGeo ??
      ((p: ProxySettings, sig?: AbortSignal) =>
        probeSquirewrightEgressGeo(p, { ...(sig !== undefined ? { signal: sig } : {}) }));
    effectiveGeo = await prober(proxy, options.signal).catch(() => null);
  }

  const background = options.background ?? options.headless ?? true;
  const baseEnv = options.env ?? process.env;
  let effectiveHeadless: boolean;
  let effectiveBaseEnv: NodeJS.ProcessEnv;
  let ownedDisplayRig: RemoteLoginRig | null;
  try {
    const resolvedDisplay = await resolveSquirewrightDisplayLaunch({
      ...(options.headless !== undefined ? { headless: options.headless } : {}),
      background,
      ...(options.callerHasDisplay !== undefined
        ? { callerHasDisplay: options.callerHasDisplay }
        : {}),
      ...(options.windowSize !== undefined ? { windowSize: options.windowSize } : {}),
      profileDir,
      baseEnv,
    });
    effectiveHeadless = resolvedDisplay.effectiveHeadless;
    effectiveBaseEnv = resolvedDisplay.effectiveBaseEnv;
    ownedDisplayRig = resolvedDisplay.ownedDisplayRig;
  } catch (err) {
    if (ephemeralRoot !== null) rmSync(ephemeralRoot, { recursive: true, force: true });
    throw err;
  }

  const geoEnv = buildEgressGeoEnvironment(effectiveGeo, effectiveBaseEnv);
  const locale = options.locale ?? geoEnv.locale;
  if (options.locale !== undefined || effectiveGeo !== null) {
    writeProfilePreferredLanguages(profileDir, locale, {
      ...(options.withProfileLease !== undefined
        ? { withProfileLease: options.withProfileLease }
        : {}),
    });
  }
  const launchMarker =
    options.launchMarker !== undefined && options.launchMarker.length > 0
      ? options.launchMarker
      : undefined;
  const args = buildSquirewrightLaunchArgs({
    profileDir,
    headless: effectiveHeadless,
    background,
    ...(options.windowSize !== undefined ? { windowSize: options.windowSize } : {}),
    locale,
    egressGeo: effectiveGeo,
    proxy,
    ...(launchMarker !== undefined ? { launchMarker } : {}),
    ...(options.extraArgs !== undefined ? { extraArgs: options.extraArgs } : {}),
  });

  if (options.signal?.aborted) {
    if (ownedDisplayRig !== null) {
      await teardownRemoteLoginRig(ownedDisplayRig).catch(() => undefined);
    }
    if (ephemeralRoot !== null) rmSync(ephemeralRoot, { recursive: true, force: true });
    throw new Error("squirewright_launch_aborted");
  }

  const spawnEnv: NodeJS.ProcessEnv =
    launchMarker !== undefined
      ? { ...geoEnv.env, [OPERATOR_BROWSER_MARKER_ENV]: launchMarker }
      : geoEnv.env;

  const trackMarker = launchMarker ?? `squirewright-${randomUUID()}`;
  trackOwnerBrowserLaunch(trackMarker, profileDir, { env: spawnEnv });

  const spawnOpts = buildBackgroundBrowserSpawnOptions(process.platform);
  let child: ChildProcess;
  try {
    child = spawn(binary, args, {
      env: spawnEnv,
      // FD 0/1 ignored, FD 2 stderr diagnostics, FD 3 pipe write -> Chrome, FD 4 pipe read <- Chrome.
      stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
      detached: spawnOpts.detached,
      windowsHide: spawnOpts.windowsHide,
    });
  } catch (err) {
    untrackOwnerBrowserLaunch(trackMarker);
    if (ownedDisplayRig !== null) {
      await teardownRemoteLoginRig(ownedDisplayRig).catch(() => undefined);
    }
    if (ephemeralRoot !== null) rmSync(ephemeralRoot, { recursive: true, force: true });
    throw err;
  }

  let stderrTail = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-4_000);
  });

  let chromeIdentity: ProfileProcessIdentity | null = null;
  let client: RawCdpClient | null = null;

  const readChromeIdentity = (): ProfileProcessIdentity | null => {
    const pid = typeof child.pid === "number" ? child.pid : currentProfileHolderPid(profileDir);
    if (pid === null) return null;
    const identity = profileProcessIdentity(pid, profileDir);
    if (identity === null) return null;
    return launchMarker !== undefined ? { ...identity, process_marker: launchMarker } : identity;
  };

  const isProcessExited = (): boolean =>
    child.exitCode !== null || child.signalCode !== null || child.pid === undefined;

  let closePromise: Promise<void> | null = null;
  const close = (): Promise<void> => {
    if (closePromise !== null) return closePromise;
    let runClose: Promise<void> | null = null;
    runClose = (async (): Promise<void> => {
      try {
        if (client !== null && !client.isClosed) {
          await client
            .send("Browser.close", undefined, { timeoutMs: 2_000 })
            .catch(() => undefined);
        }
      } finally {
        if (client !== null) {
          await client.close().catch(() => undefined);
        }
      }
      if (!isProcessExited()) {
        try {
          child.kill(BROWSER_QUIT_SIGNAL);
        } catch {
          // Process may have already exited.
        }
        await new Promise<void>((resolve) => {
          if (isProcessExited()) {
            resolve();
            return;
          }
          let settled = false;
          let killTimer: ReturnType<typeof setTimeout> | undefined;
          const finish = (): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (killTimer !== undefined) clearTimeout(killTimer);
            child.removeListener("exit", finish);
            resolve();
          };
          const timer = setTimeout(
            () => {
              try {
                child.kill("SIGKILL");
              } catch {
                // Ignore.
              }
              killTimer = setTimeout(finish, options.forceKillTimeoutMs ?? 1_000);
              killTimer.unref?.();
            },
            typeof options.gracefulQuitTimeoutMs === "function"
              ? options.gracefulQuitTimeoutMs()
              : (options.gracefulQuitTimeoutMs ?? 3_000),
          );
          timer.unref?.();
          child.once("exit", finish);
        });
      }
      if (!isProcessExited()) {
        if (closePromise === runClose) closePromise = null;
        throw new Error(
          "squirewright_close_unproven: Chrome process did not exit within shutdown deadline",
        );
      }
      untrackOwnerBrowserLaunch(trackMarker);
      if (ownedDisplayRig !== null) {
        await teardownRemoteLoginRig(ownedDisplayRig).catch(() => undefined);
      }
      if (ephemeralRoot !== null) {
        rmSync(ephemeralRoot, { recursive: true, force: true });
      }
    })();
    closePromise = runClose;
    return runClose;
  };

  // Register the OS process exit/close handle immediately after spawn so
  // custody retains the profile lock and recovery metadata even if handshake
  // and shutdown fail before Chrome's process identity can be read.
  options.onProcessSpawned?.({
    isProcessExited,
    closeProcess: close,
  });

  let spawnedNotified = false;
  const notifyChromeSpawned = async (): Promise<void> => {
    if (spawnedNotified || options.onChromeSpawned === undefined) return;
    const identity = readChromeIdentity();
    if (identity === null) return;
    chromeIdentity = identity;
    spawnedNotified = true;
    await options.onChromeSpawned(identity);
  };

  try {
    await notifyChromeSpawned();

    const pipeWrite = child.stdio[3] as Writable | null;
    const pipeRead = child.stdio[4] as Readable | null;
    if (pipeWrite === null || pipeRead === null) {
      throw new Error("squirewright_pipe_unavailable: Chrome stdio FDs 3/4 were not opened");
    }

    const transport = new PipeCdpTransport(pipeWrite, pipeRead);
    client = new RawCdpClient(transport, {
      defaultTimeoutMs: options.launchTimeoutMs ?? 15_000,
    });

    await client.send("Browser.getVersion", undefined, {
      timeoutMs: options.launchTimeoutMs ?? 30_000,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });

    chromeIdentity = readChromeIdentity() ?? chromeIdentity;
    await notifyChromeSpawned();
  } catch (err) {
    let closeErr: unknown;
    try {
      await close();
    } catch (errOnClose) {
      closeErr = errOnClose;
    }
    const detail = err instanceof Error ? err.message : String(err);
    const closeDetail =
      closeErr !== undefined
        ? ` (cleanup failed: ${closeErr instanceof Error ? closeErr.message : String(closeErr)})`
        : "";
    throw new Error(
      `squirewright_launch_failed: ${detail}${closeDetail}${stderrTail ? `\nstderr: ${stderrTail}` : ""}`,
    );
  }

  return {
    client,
    process: child,
    profileDir,
    chromeIdentity,
    ...(launchMarker !== undefined ? { launchMarker } : {}),
    locale,
    timezoneId: geoEnv.timezoneId,
    egressGeo: effectiveGeo,
    proxy,
    transportKind: "pipe",
    isProcessExited,
    close,
  };
}

export interface SquirewrightRemoteConnectOptions {
  cdpEndpoint?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** Connect Squirewright to an existing remote CDP endpoint over `ws` WebSocket. */
export async function connectSquirewrightRemote(
  options: SquirewrightRemoteConnectOptions = {},
): Promise<LaunchedSquirewrightChrome> {
  const endpoint = options.cdpEndpoint ?? process.env.BOT_CDP_ENDPOINT;
  if (endpoint === undefined || endpoint.trim().length === 0) {
    throw new Error(
      "squirewright_missing_cdp_endpoint: cdpEndpoint or BOT_CDP_ENDPOINT is required",
    );
  }
  const transport = await connectWebSocketTransport(endpoint, {
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });
  const client = new RawCdpClient(transport, {
    defaultTimeoutMs: options.timeoutMs ?? 15_000,
  });

  try {
    await client.send("Browser.getVersion", undefined, {
      timeoutMs: options.timeoutMs ?? 15_000,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
  } catch (err) {
    await client.close().catch(() => undefined);
    throw err;
  }

  return {
    client,
    process: null,
    profileDir: null,
    locale: "en-US",
    timezoneId: "America/New_York",
    egressGeo: null,
    proxy: null,
    transportKind: "websocket",
    isProcessExited: () => client.isClosed,
    close: async () => {
      await client.close().catch(() => undefined);
    },
  };
}
