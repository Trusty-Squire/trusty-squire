// Stock Chrome launcher & remote CDP connector for Squirewright.
//
// Zero Patchright/Playwright imports.
// Local launches always use `--remote-debugging-pipe` (stdio FDs 3/4, zero
// localhost TCP port), clean launch flags without `--enable-automation`,
// exit-IP-coherent timezone + locale alignment, sticky profile proxies, and
// full CSS/font/image loading enabled by default.

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import {
  BASE_OPERATOR_LAUNCH_ARGS,
  BROWSER_QUIT_SIGNAL,
  buildBackgroundBrowserLaunchArgs,
  buildBackgroundBrowserSpawnOptions,
  buildEgressGeoEnvironment,
  parseProxyUrl,
  resolvePlaywrightChromiumExecutable,
  type EgressGeo,
  type EgressGeoWithLocale,
  type ProxySettings,
} from "../../browser-process-runtime.js";
import {
  connectWebSocketTransport,
  PipeCdpTransport,
  RawCdpClient,
} from "./cdp-client.js";

const DEFAULT_WINDOW_SIZE = { width: 1280, height: 1024 };
const STICKY_PROXY_FILENAME = "squirewright-sticky-proxy.json";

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
  pinnedAt: string;
  timezoneId?: string;
  locale?: string;
}

/**
 * Resolve or persist a sticky proxy per durable profile directory so a durable
 * profile never silently rotates proxies across sessions unless explicitly
 * overridden.
 */
export function resolveStickyProxyForProfile(
  profileDir: string,
  explicitProxy?: ProxySettings | string | null,
): ProxySettings | null {
  const parsedExplicit =
    typeof explicitProxy === "string"
      ? parseProxyUrl(explicitProxy)
      : (explicitProxy ?? null);

  const markerPath = join(profileDir, STICKY_PROXY_FILENAME);
  if (parsedExplicit !== null) {
    try {
      mkdirSync(profileDir, { recursive: true });
      const record: StickyProfileProxyRecord = {
        server: parsedExplicit.server,
        pinnedAt: new Date().toISOString(),
      };
      writeFileSync(markerPath, JSON.stringify(record, null, 2), "utf8");
    } catch {
      // Best-effort persistence for durable profiles.
    }
    return parsedExplicit;
  }

  if (existsSync(markerPath)) {
    try {
      const parsed = JSON.parse(readFileSync(markerPath, "utf8")) as Partial<StickyProfileProxyRecord>;
      if (typeof parsed.server === "string" && parsed.server.length > 0) {
        return parseProxyUrl(parsed.server);
      }
    } catch {
      // Malformed sticky proxy file falls back to direct egress.
    }
  }
  return null;
}

export interface SquirewrightLaunchArgOptions {
  profileDir: string;
  headless?: boolean;
  background?: boolean;
  windowSize?: { width: number; height: number };
  locale?: string;
  egressGeo?: EgressGeoWithLocale | EgressGeo | null;
  proxy?: ProxySettings | null;
  extraArgs?: readonly string[];
  platform?: NodeJS.Platform;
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
  const headless = options.headless ?? background;
  const windowSize = options.windowSize ?? DEFAULT_WINDOW_SIZE;
  const geoEnv = buildEgressGeoEnvironment(options.egressGeo);
  const locale = options.locale ?? geoEnv.locale;

  const baseArgs = background
    ? buildBackgroundBrowserLaunchArgs({
        platform,
        mode: "background",
        headlessNew: headless,
      })
    : [...BASE_OPERATOR_LAUNCH_ARGS];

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
    "--no-first-run",
    "--no-default-browser-check",
    ...(platform === "darwin" ? [] : ["--password-store=basic"]),
    ...(background ? [] : ["--window-position=0,0"]),
    `--window-size=${windowSize.width},${windowSize.height}`,
    `--lang=${locale}`,
    ...dedupedBase,
    ...extraSafe,
    ...(options.proxy !== null && options.proxy !== undefined
      ? [`--proxy-server=${options.proxy.server}`]
      : []),
    "about:blank",
  ];
}

export interface SquirewrightLaunchOptions {
  executablePath?: string;
  profileDir?: string;
  headless?: boolean;
  background?: boolean;
  windowSize?: { width: number; height: number };
  locale?: string;
  egressGeo?: EgressGeoWithLocale | EgressGeo | null;
  proxy?: ProxySettings | string | null;
  extraArgs?: readonly string[];
  env?: NodeJS.ProcessEnv;
  launchTimeoutMs?: number;
  signal?: AbortSignal;
}

export interface LaunchedSquirewrightChrome {
  client: RawCdpClient;
  process: ChildProcess | null;
  profileDir: string | null;
  locale: string;
  timezoneId: string;
  proxy: ProxySettings | null;
  transportKind: "pipe" | "websocket";
  close(): Promise<void>;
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

  const ephemeralProfile = options.profileDir === undefined;
  const profileDir =
    options.profileDir ?? mkdtempSync(join(tmpdir(), "squirewright-profile-"));
  mkdirSync(profileDir, { recursive: true });

  const proxy = ephemeralProfile
    ? typeof options.proxy === "string"
      ? parseProxyUrl(options.proxy)
      : (options.proxy ?? null)
    : resolveStickyProxyForProfile(profileDir, options.proxy);

  const geoEnv = buildEgressGeoEnvironment(options.egressGeo, options.env ?? process.env);
  const locale = options.locale ?? geoEnv.locale;
  const args = buildSquirewrightLaunchArgs({
    profileDir,
    ...(options.headless !== undefined ? { headless: options.headless } : {}),
    ...(options.background !== undefined ? { background: options.background } : {}),
    ...(options.windowSize !== undefined ? { windowSize: options.windowSize } : {}),
    locale,
    ...(options.egressGeo !== undefined ? { egressGeo: options.egressGeo } : {}),
    proxy,
    ...(options.extraArgs !== undefined ? { extraArgs: options.extraArgs } : {}),
  });

  const spawnOpts = buildBackgroundBrowserSpawnOptions(process.platform);
  const child = spawn(binary, args, {
    env: geoEnv.env,
    // FD 0/1 ignored, FD 2 stderr diagnostics, FD 3 pipe write -> Chrome, FD 4 pipe read <- Chrome.
    stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
    detached: spawnOpts.detached,
    windowsHide: spawnOpts.windowsHide,
  });

  let stderrTail = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-4_000);
  });

  const pipeWrite = child.stdio[3] as Writable | null;
  const pipeRead = child.stdio[4] as Readable | null;
  if (pipeWrite === null || pipeRead === null) {
    child.kill("SIGKILL");
    if (ephemeralProfile) rmSync(profileDir, { recursive: true, force: true });
    throw new Error("squirewright_pipe_unavailable: Chrome stdio FDs 3/4 were not opened");
  }

  const transport = new PipeCdpTransport(pipeWrite, pipeRead);
  const client = new RawCdpClient(transport, {
    defaultTimeoutMs: options.launchTimeoutMs ?? 15_000,
  });

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    try {
      if (!client.isClosed) {
        await client.send("Browser.close", undefined, { timeoutMs: 2_000 }).catch(() => undefined);
      }
    } finally {
      await client.close().catch(() => undefined);
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill(BROWSER_QUIT_SIGNAL);
        } catch {
          // Process may have already exited.
        }
        await new Promise<void>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) {
            resolve();
            return;
          }
          const timer = setTimeout(() => {
            try {
              child.kill("SIGKILL");
            } catch {
              // Ignore.
            }
            resolve();
          }, 3_000);
          child.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      if (ephemeralProfile) {
        rmSync(profileDir, { recursive: true, force: true });
      }
    }
  };

  try {
    await client.send("Browser.getVersion", undefined, {
      timeoutMs: options.launchTimeoutMs ?? 15_000,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
  } catch (err) {
    await close();
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `squirewright_launch_failed: ${detail}${stderrTail ? `\nstderr: ${stderrTail}` : ""}`,
    );
  }

  return {
    client,
    process: child,
    profileDir,
    locale,
    timezoneId: geoEnv.timezoneId,
    proxy,
    transportKind: "pipe",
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
    throw new Error("squirewright_missing_cdp_endpoint: cdpEndpoint or BOT_CDP_ENDPOINT is required");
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
    proxy: null,
    transportKind: "websocket",
    close: async () => {
      await client.close().catch(() => undefined);
    },
  };
}
