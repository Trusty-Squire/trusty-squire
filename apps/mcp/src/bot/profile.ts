// profile.ts — the bot's persistent Chrome profile location.
//
// One canonical path, shared by two callers: google-login.ts writes the
// user's Google session into this profile, and BrowserController
// launches signup runs from it — so an OAuth signup reuses that
// session instead of starting logged-out. Override with
// TRUSTY_SQUIRE_PROFILE_DIR.

import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readlinkSync, readdirSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join, win32 as win32Path } from "node:path";
import {
  CHROME_PROFILE_DIR,
  NAMED_PROFILE_SLUG_PATTERN,
  currentProfileDir,
  ensureProfileDeviceAnchor,
  isSystemChromeDefaultProfileDir,
  namedProfilesRootDir,
  profileDeviceAnchor,
  profileDeviceIdentity,
  profilePathIdentity,
  resolveNamedProfileDir,
  validateNamedProfileSlug,
} from "./profile-path.js";
import { loadBetterSqlite3 } from "./sqlite-native.js";

export {
  CHROME_PROFILE_DIR,
  NAMED_PROFILE_SLUG_PATTERN,
  currentProfileDir,
  ensureProfileDeviceAnchor,
  isSystemChromeDefaultProfileDir,
  namedProfilesRootDir,
  profileDeviceAnchor,
  profileDeviceIdentity,
  profilePathIdentity,
  resolveNamedProfileDir,
  validateNamedProfileSlug,
};
export type { ProfileDeviceAnchor } from "./profile-path.js";

// Chrome's SingletonLock is a symlink whose target is "<hostname>-<pid>".
// It belongs to Chrome; Squire reads it for diagnostics and never unlinks it.

// Thrown when the operation guard or Chrome's SingletonLock proves that a
// live process already owns the profile. Interactive CLI/MCP entry points
// fail immediately with PROFILE_BUSY_MESSAGE instead of waiting or exposing
// a raw Playwright SingletonLock stack trace.
export class ProfileBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProfileBusyError";
  }
}

export const PROFILE_BUSY_MESSAGE =
  "another Trusty Squire session is already using the browser — close it first";

export interface ProfileOperationLease {
  release(): void;
}

export interface ProfileProcessIdentity {
  host: string;
  pid: number;
  start_time: string;
  user_data_dir: string;
  process_group_id?: number | "unknown";
  // Diagnostic marker retained for the portable process-group fallback.
  process_marker?: string;
}

export type ProcessIdentityState = "matching" | "stale" | "unknown";
export type ProfileCloseState = "closed" | "force_closed_unproven" | "unknown";

export type ProcessStartTimeRead =
  | { state: "present"; startTime: string }
  | { state: "missing" }
  | { state: "unknown" };

/**
 * Canonical environment for macOS `/bin/ps` invocations:
 * - Clears all inherited `LC_*` overrides so an invalid category previously masked by `LC_ALL`
 *   cannot cause Apple's `setlocale(LC_ALL, "")` to roll back all categories to `C`.
 * - Sets `LANG=C` as a valid baseline for all remaining categories.
 * - Pins `LC_CTYPE=UTF-8` so Apple's `ps`/`vis(3)` keeps non-ASCII UTF-8 profile paths unescaped.
 * - Pins `LC_TIME=C` and `TZ=UTC` so `lstart` always uses the stable POSIX UTC format.
 */
export function darwinPsEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of Object.keys(env)) {
    if (key.startsWith("LC_")) {
      delete env[key];
    }
  }
  env.LANG = "C";
  env.LC_CTYPE = "UTF-8";
  env.LC_TIME = "C";
  env.TZ = "UTC";
  return env;
}

export interface ProcessInspectionDeps {
  platform?: NodeJS.Platform;
  exec?: (
    command: string,
    args: readonly string[],
    options?: { env?: NodeJS.ProcessEnv },
  ) => string;
  env?: NodeJS.ProcessEnv;
  readStartTime?: (pid: number) => ProcessStartTimeRead;
  existsState?: (pid: number) => ProcessStartTimeRead;
}

function defaultExecProcessInspect(
  command: string,
  args: readonly string[],
  options?: { env?: NodeJS.ProcessEnv },
): string {
  return execFileSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 5_000,
    ...(options?.env !== undefined ? { env: options.env } : {}),
  });
}

export function readProcessStartTime(
  pid: number,
  deps: ProcessInspectionDeps = {},
): ProcessStartTimeRead {
  if (!Number.isSafeInteger(pid) || pid <= 0) return { state: "unknown" };
  const platform = deps.platform ?? process.platform;
  const exec = deps.exec ?? defaultExecProcessInspect;
  const existsState = deps.existsState ?? processExistenceState;
  if (platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const close = stat.lastIndexOf(")");
      const startTime = close < 0 ? undefined : stat.slice(close + 2).split(" ")[19];
      return startTime === undefined ? { state: "unknown" } : { state: "present", startTime };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      return code === "ENOENT" || code === "ESRCH" ? { state: "missing" } : { state: "unknown" };
    }
  }
  try {
    if (platform === "darwin") {
      const startTime = exec("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
        env: darwinPsEnv(deps.env),
      })
        .trim()
        .replace(/\s+/g, " ");
      return startTime.length > 0
        ? { state: "present", startTime: `darwin:${startTime}` }
        : existsState(pid);
    }
    if (platform === "win32") {
      const command =
        `$p=Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}';` +
        `if ($null -eq $p) { exit 3 };` +
        `$p.CreationDate.ToUniversalTime().ToString('O')`;
      const startTime = exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command]).trim();
      return startTime.length > 0
        ? { state: "present", startTime: `win32:${startTime}` }
        : existsState(pid);
    }
  } catch (err) {
    const status = (err as { status?: number }).status;
    if (platform === "win32" && status === 3) return { state: "missing" };
    return existsState(pid);
  }
  return { state: "unknown" };
}

type LinuxProcessGroupIdRead = number | "stale" | "unknown";

function readLinuxProcessGroupId(pid: number): LinuxProcessGroupIdRead {
  if (process.platform !== "linux" || !Number.isSafeInteger(pid) || pid <= 0) return "unknown";
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    const processGroup = close < 0 ? undefined : Number(stat.slice(close + 2).split(" ")[2]);
    return processGroup !== undefined && Number.isSafeInteger(processGroup) && processGroup > 0
      ? processGroup
      : "unknown";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ESRCH" ? "stale" : "unknown";
  }
}

function processExistenceState(pid: number): ProcessStartTimeRead {
  try {
    process.kill(pid, 0);
    return { state: "unknown" };
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ESRCH"
      ? { state: "missing" }
      : { state: "unknown" };
  }
}

export function processBirthIdentity(
  pid: number,
  deps: ProcessInspectionDeps = {},
): Pick<ProfileProcessIdentity, "pid" | "start_time"> | null {
  const read = readProcessStartTime(pid, deps);
  return read.state === "present" ? { pid, start_time: read.startTime } : null;
}

export function processBirthIdentityState(
  identity: Pick<ProfileProcessIdentity, "pid" | "start_time">,
  readStartTime: (pid: number) => ProcessStartTimeRead = readProcessStartTime,
): ProcessIdentityState {
  if (identity.start_time === "unknown") return "unknown";
  const actual = readStartTime(identity.pid);
  if (actual.state === "missing") return "stale";
  if (actual.state === "unknown") return "unknown";
  return actual.startTime === identity.start_time ? "matching" : "stale";
}

function normalizeProfileDirForPlatform(dir: string, platform: NodeJS.Platform): string {
  if (platform === "win32") {
    const normalized = win32Path.normalize(dir).replace(/\\/g, "/").toLowerCase();
    return /^[a-z]:\/+$/.test(normalized) ? normalized.slice(0, 3) : normalized.replace(/\/+$/, "");
  }
  return profilePathIdentity(dir);
}

/**
 * Parse a Windows command line into argv tokens following Windows
 * `CommandLineToArgvW` / MSVC CRT quoting and backslash-escaping rules.
 */
export function parseWindowsCommandLine(commandLine: string): string[] {
  const args: string[] = [];
  let i = 0;
  const len = commandLine.length;

  while (i < len) {
    while (i < len && (commandLine[i] === " " || commandLine[i] === "\t")) {
      i++;
    }
    if (i >= len) break;

    let current = "";
    let inQuotes = false;

    while (i < len) {
      const ch = commandLine[i]!;
      if (!inQuotes && (ch === " " || ch === "\t")) {
        break;
      }
      if (ch === "\\") {
        let backslashes = 0;
        while (i < len && commandLine[i] === "\\") {
          backslashes++;
          i++;
        }
        if (i < len && commandLine[i] === '"') {
          current += "\\".repeat(Math.floor(backslashes / 2));
          if (backslashes % 2 === 1) {
            current += '"';
            i++;
          } else if (inQuotes && i + 1 < len && commandLine[i + 1] === '"') {
            current += '"';
            i += 2;
          } else {
            inQuotes = !inQuotes;
            i++;
          }
        } else {
          current += "\\".repeat(backslashes);
        }
        continue;
      }
      if (ch === '"') {
        if (inQuotes && i + 1 < len && commandLine[i + 1] === '"') {
          current += '"';
          i += 2;
        } else {
          inQuotes = !inQuotes;
          i++;
        }
        continue;
      }
      current += ch;
      i++;
    }
    args.push(current);
  }
  return args;
}

function extractUserDataDirFromTokens(tokens: readonly string[]): string | undefined {
  for (let i = 0; i < tokens.length; i++) {
    const arg = tokens[i]!;
    if (arg.startsWith("--user-data-dir=")) {
      return arg.slice("--user-data-dir=".length);
    }
    if (arg === "--user-data-dir" && i + 1 < tokens.length) {
      return tokens[i + 1]!;
    }
  }
  return undefined;
}

function extractUserDataDirFromCommandLine(
  raw: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform === "win32") {
    return extractUserDataDirFromTokens(parseWindowsCommandLine(raw));
  }
  const nulTokens = raw.includes("\0")
    ? raw.split("\0").filter((arg) => arg.length > 0)
    : [];
  if (nulTokens.length > 1) {
    return extractUserDataDirFromTokens(nulTokens);
  }
  const single = nulTokens.length === 1 ? nulTokens[0]! : raw;
  const wholeQuoted = /(?:^|\s)(?:"--user-data-dir=([^"]+)"|'--user-data-dir=([^']+)')(?=\s|$)/.exec(
    single,
  );
  if (wholeQuoted !== null) {
    return wholeQuoted[1] ?? wholeQuoted[2];
  }
  const match =
    /(?:^|\s)--user-data-dir=(?:"([^"]+)"|'([^']+)'|(.+?))(?=\s--|\sabout:blank|\s*$)/.exec(
      single,
    );
  return match?.[1] ?? match?.[2] ?? match?.[3];
}

function commandLineHasLaunchMarker(
  raw: string,
  marker: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const expected = `${OPERATOR_BROWSER_MARKER_FLAG}${marker}`;
  if (platform === "win32") {
    return parseWindowsCommandLine(raw).includes(expected);
  }
  if (raw.includes("\0")) {
    const tokens = raw.split("\0").filter((entry) => entry.length > 0);
    if (tokens.includes(expected)) return true;
    if (tokens.length !== 1) return false;
    raw = tokens[0]!;
  }
  const escaped = expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|\\s)["']?${escaped}["']?(?=\\s|$)`).test(raw);
}

const DARWIN_SINGLE_SNAPSHOT_RE =
  /^\s*(\S+\s+\S+\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/;
const DARWIN_LIST_SNAPSHOT_RE =
  /^\s*(\d+)\s+(\S+\s+\S+\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/;

type ProcessSnapshotRead =
  | { state: "present"; pid: number; startTime: string; commandLine: string }
  | { state: "missing" }
  | { state: "unknown" };

/**
 * Read `(pid, startTime, commandLine)` bound to a single live process instance:
 * - Linux: brackets `/proc/<pid>/cmdline` with two `/proc/<pid>/stat` start-time reads.
 * - macOS: single `/bin/ps -p <pid> -ww -o lstart=,args=` snapshot.
 * - Windows: single `Win32_Process` CIM query emitting `CreationDate` and `CommandLine` together.
 */
function readProcessSnapshot(
  pid: number,
  deps: ProcessInspectionDeps = {},
): ProcessSnapshotRead {
  if (!Number.isSafeInteger(pid) || pid <= 0) return { state: "unknown" };
  const platform = deps.platform ?? process.platform;
  const exec = deps.exec ?? defaultExecProcessInspect;
  const existsState = deps.existsState ?? processExistenceState;
  if (platform === "linux") {
    const readStart = deps.readStartTime ?? readProcessStartTime;
    const startBefore = readStart(pid);
    if (startBefore.state !== "present") {
      return { state: startBefore.state };
    }
    let commandLine: string;
    try {
      commandLine = readFileSync(`/proc/${pid}/cmdline`, "utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      return code === "ENOENT" || code === "ESRCH" ? { state: "missing" } : { state: "unknown" };
    }
    const startAfter = readStart(pid);
    if (startAfter.state === "missing") return { state: "missing" };
    if (startAfter.state !== "present" || startAfter.startTime !== startBefore.startTime) {
      return { state: "unknown" };
    }
    return { state: "present", pid, startTime: startBefore.startTime, commandLine };
  }
  try {
    if (platform === "darwin") {
      const out = exec("/bin/ps", ["-p", String(pid), "-ww", "-o", "lstart=,args="], {
        env: darwinPsEnv(deps.env),
      });
      const line = out.split(/\r?\n/).find((entry) => entry.trim().length > 0);
      if (line !== undefined) {
        const match = DARWIN_SINGLE_SNAPSHOT_RE.exec(line);
        if (match !== null) {
          const lstart = match[1]!.trim().replace(/\s+/g, " ");
          const commandLine = match[2]!;
          if (lstart.length > 0 && commandLine.length > 0) {
            return { state: "present", pid, startTime: `darwin:${lstart}`, commandLine };
          }
        }
      }
      return existsState(pid).state === "missing" ? { state: "missing" } : { state: "unknown" };
    }
    if (platform === "win32") {
      const command =
        `$p=Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}';` +
        `if ($null -eq $p) { exit 3 };` +
        `if ($null -ne $p.CreationDate -and $null -ne $p.CommandLine) { ` +
        `Write-Output "$($p.CreationDate.ToUniversalTime().ToString('O'))\`t$($p.CommandLine)" }`;
      const out = exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command]);
      const line = out.split(/\r?\n/).find((entry) => entry.trim().length > 0);
      if (line !== undefined) {
        const tab = line.indexOf("\t");
        if (tab > 0) {
          const creationDate = line.slice(0, tab).trim();
          const commandLine = line.slice(tab + 1);
          if (creationDate.length > 0 && commandLine.length > 0) {
            return { state: "present", pid, startTime: `win32:${creationDate}`, commandLine };
          }
        }
      }
      return existsState(pid).state === "missing" ? { state: "missing" } : { state: "unknown" };
    }
  } catch (err) {
    const status = (err as { status?: number }).status;
    if (platform === "win32" && status === 3) return { state: "missing" };
    return existsState(pid).state === "missing" ? { state: "missing" } : { state: "unknown" };
  }
  return { state: "unknown" };
}

export type ProcessProfileArgumentState = ProcessIdentityState | "missing";

export function processProfileArgumentState(
  pid: number,
  profileDir: string,
  deps: ProcessInspectionDeps = {},
): ProcessProfileArgumentState {
  const platform = deps.platform ?? process.platform;
  const read = readProcessSnapshot(pid, deps);
  if (read.state === "missing") return "stale";
  if (read.state === "unknown") return "unknown";
  const candidate = extractUserDataDirFromCommandLine(read.commandLine, platform);
  if (candidate === undefined) return "missing";
  return normalizeProfileDirForPlatform(candidate, platform) ===
    normalizeProfileDirForPlatform(profileDir, platform)
    ? "matching"
    : "stale";
}

export function processProfileState(
  pid: number,
  profileDir: string,
  deps: ProcessInspectionDeps = {},
): ProcessIdentityState {
  const state = processProfileArgumentState(pid, profileDir, deps);
  return state === "missing" ? "stale" : state;
}

export function profileProcessIdentity(
  pid: number,
  profileDir: string,
  deps: ProcessInspectionDeps = {},
): ProfileProcessIdentity | null {
  const platform = deps.platform ?? process.platform;
  const snap = readProcessSnapshot(pid, deps);
  if (snap.state !== "present") return null;
  const candidate = extractUserDataDirFromCommandLine(snap.commandLine, platform);
  if (
    candidate === undefined ||
    normalizeProfileDirForPlatform(candidate, platform) !==
      normalizeProfileDirForPlatform(profileDir, platform)
  ) {
    return null;
  }
  let processGroupId: LinuxProcessGroupIdRead = "unknown";
  if (platform === "linux") {
    processGroupId = readLinuxProcessGroupId(pid);
    const verifyStart = (deps.readStartTime ?? readProcessStartTime)(pid);
    if (verifyStart.state !== "present" || verifyStart.startTime !== snap.startTime) {
      return null;
    }
  }
  return {
    host: hostname(),
    pid,
    start_time: snap.startTime,
    user_data_dir: platform === "win32" ? profileDir : profilePathIdentity(profileDir),
    ...(platform === "linux"
      ? { process_group_id: processGroupId === pid ? processGroupId : "unknown" }
      : {}),
  };
}

interface ProfileProcessIdentityReaders {
  readBirthState?: (identity: ProfileProcessIdentity) => ProcessIdentityState;
  readGroupMarkerState?: (identity: ProfileProcessIdentity) => ProcessIdentityState;
}

export const OPERATOR_BROWSER_MARKER_FLAG = "--trusty-squire-launch-marker=";

function linuxEnvironHasMarkerForStartTime(
  pid: number,
  marker: string,
  expectedStartTime: string,
  deps: ProcessInspectionDeps = {},
): ProcessIdentityState {
  let matched = false;
  try {
    const entries = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
    matched = entries.includes(`TRUSTY_SQUIRE_OPERATOR_BROWSER_MARKER=${marker}`);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ESRCH" ? "stale" : "unknown";
  }
  const verifyStart = (deps.readStartTime ?? readProcessStartTime)(pid);
  if (verifyStart.state === "missing") return "stale";
  if (verifyStart.state !== "present") return "unknown";
  if (verifyStart.startTime !== expectedStartTime) return "stale";
  return matched ? "matching" : "stale";
}

function linuxOperatorMarkerState(
  pid: number,
  marker: string,
  deps: ProcessInspectionDeps = {},
): ProcessIdentityState {
  const snap = readProcessSnapshot(pid, { ...deps, platform: "linux" });
  if (snap.state === "missing") return "stale";
  if (snap.state === "present") {
    if (commandLineHasLaunchMarker(snap.commandLine, marker, "linux")) {
      return "matching";
    }
    const envState = linuxEnvironHasMarkerForStartTime(pid, marker, snap.startTime, deps);
    return envState === "unknown" ? "stale" : envState;
  }
  try {
    const entries = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
    return entries.includes(`TRUSTY_SQUIRE_OPERATOR_BROWSER_MARKER=${marker}`)
      ? "matching"
      : "unknown";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ESRCH" ? "stale" : "unknown";
  }
}

/** Check whether a live process carries a specific broker launch marker across Linux, macOS, and Windows. */
export function processHasOperatorMarker(
  pid: number,
  marker: string,
  deps: ProcessInspectionDeps = {},
): ProcessIdentityState {
  const platform = deps.platform ?? process.platform;
  if (platform === "linux") {
    return linuxOperatorMarkerState(pid, marker, deps);
  }
  const read = readProcessSnapshot(pid, deps);
  if (read.state === "missing") return "stale";
  if (read.state === "unknown") return "unknown";
  return commandLineHasLaunchMarker(read.commandLine, marker, platform) ? "matching" : "stale";
}

export type MarkedProfileIdentityRead =
  | { state: "matching"; identity: ProfileProcessIdentity }
  | { state: "stale" }
  | { state: "unknown" };

/**
 * Atomically bind a live PID's start time, `--user-data-dir`, and launch marker
 * to a single process instance across Linux, macOS, and Windows.
 */
export function markedProfileProcessIdentity(
  pid: number,
  profileDir: string,
  marker: string,
  deps: ProcessInspectionDeps = {},
): MarkedProfileIdentityRead {
  const platform = deps.platform ?? process.platform;
  const snap = readProcessSnapshot(pid, deps);
  if (snap.state === "missing") return { state: "stale" };
  if (snap.state === "unknown") return { state: "unknown" };
  const candidate = extractUserDataDirFromCommandLine(snap.commandLine, platform);
  if (
    candidate === undefined ||
    normalizeProfileDirForPlatform(candidate, platform) !==
      normalizeProfileDirForPlatform(profileDir, platform)
  ) {
    return { state: "stale" };
  }
  let markerMatches = commandLineHasLaunchMarker(snap.commandLine, marker, platform);
  if (!markerMatches && platform === "linux") {
    const envState = linuxEnvironHasMarkerForStartTime(pid, marker, snap.startTime, deps);
    if (envState === "unknown") return { state: "unknown" };
    markerMatches = envState === "matching";
  }
  if (!markerMatches) return { state: "stale" };
  let processGroupId: LinuxProcessGroupIdRead = "unknown";
  if (platform === "linux") {
    processGroupId = readLinuxProcessGroupId(pid);
    const verifyStart = (deps.readStartTime ?? readProcessStartTime)(pid);
    if (verifyStart.state === "missing") return { state: "stale" };
    if (verifyStart.state !== "present" || verifyStart.startTime !== snap.startTime) {
      return { state: "unknown" };
    }
  }
  return {
    state: "matching",
    identity: {
      host: hostname(),
      pid,
      start_time: snap.startTime,
      user_data_dir: platform === "win32" ? profileDir : profilePathIdentity(profileDir),
      ...(platform === "linux"
        ? { process_group_id: processGroupId === pid ? processGroupId : "unknown" }
        : {}),
      process_marker: marker,
    },
  };
}

/** Find live Chrome processes carrying BOTH `marker` and `--user-data-dir=<profileDir>` bound to the same process instance across Linux, macOS, and Windows. */
export function findMarkedProfileProcesses(
  profileDir: string,
  marker: string,
  deps: ProcessInspectionDeps = {},
): ProfileProcessIdentity[] {
  const platform = deps.platform ?? process.platform;
  const exec = deps.exec ?? defaultExecProcessInspect;
  const found: ProfileProcessIdentity[] = [];
  if (platform === "linux") {
    try {
      for (const entry of readdirSync("/proc")) {
        if (!/^\d+$/.test(entry)) continue;
        const pid = Number(entry);
        const match = markedProfileProcessIdentity(pid, profileDir, marker, deps);
        if (match.state === "matching") {
          found.push(match.identity);
        }
      }
    } catch {
      return found;
    }
    return found;
  }

  const expectedProfile = normalizeProfileDirForPlatform(profileDir, platform);
  const inspectCandidate = (pid: number, startTime: string, cmdline: string): void => {
    if (!Number.isSafeInteger(pid) || pid <= 0 || startTime.length === 0) return;
    if (!commandLineHasLaunchMarker(cmdline, marker, platform)) return;
    const candidateDir = extractUserDataDirFromCommandLine(cmdline, platform);
    if (
      candidateDir === undefined ||
      normalizeProfileDirForPlatform(candidateDir, platform) !== expectedProfile
    ) {
      return;
    }
    found.push({
      host: hostname(),
      pid,
      start_time: startTime,
      user_data_dir: platform === "win32" ? profileDir : profilePathIdentity(profileDir),
      process_marker: marker,
    });
  };

  try {
    if (platform === "darwin") {
      const out = exec("/bin/ps", ["-axo", "pid=,lstart=,args=", "-ww"], {
        env: darwinPsEnv(deps.env),
      });
      for (const line of out.split(/\r?\n/)) {
        const match = DARWIN_LIST_SNAPSHOT_RE.exec(line);
        if (match === null) continue;
        const pid = Number(match[1]);
        const lstart = match[2]!.trim().replace(/\s+/g, " ");
        inspectCandidate(pid, `darwin:${lstart}`, match[3]!);
      }
    } else if (platform === "win32") {
      const command =
        `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${OPERATOR_BROWSER_MARKER_FLAG}*' -and $null -ne $_.CreationDate } | ` +
        `ForEach-Object { "$($_.ProcessId)\`t$($_.CreationDate.ToUniversalTime().ToString('O'))\`t$($_.CommandLine)" }`;
      const out = exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command]);
      for (const line of out.split(/\r?\n/)) {
        const firstTab = line.indexOf("\t");
        if (firstTab <= 0) continue;
        const secondTab = line.indexOf("\t", firstTab + 1);
        if (secondTab <= firstTab + 1) continue;
        const pid = Number(line.slice(0, firstTab).trim());
        const creationDate = line.slice(firstTab + 1, secondTab).trim();
        if (creationDate.length === 0) continue;
        inspectCandidate(pid, `win32:${creationDate}`, line.slice(secondTab + 1));
      }
    }
  } catch {
    return found;
  }
  return found;
}

function linuxProcessUidState(pid: number): ProcessIdentityState {
  const currentUid = typeof process.getuid === "function" ? process.getuid() : null;
  if (currentUid === null) return "unknown";
  try {
    const match = /^Uid:\s+(.+)$/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
    if (match === null) return "unknown";
    const uids = match[1]!.trim().split(/\s+/).map(Number).filter(Number.isSafeInteger);
    return uids.includes(currentUid) ? "matching" : "stale";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ESRCH" ? "stale" : "unknown";
  }
}

export interface ProfileGroupReaders {
  processIds?: () => number[];
  groupId?: (pid: number) => LinuxProcessGroupIdRead;
  markerState?: (pid: number, marker: string) => ProcessIdentityState;
  uidState?: (pid: number) => ProcessIdentityState;
  profileState?: (pid: number, profileDir: string) => ProcessIdentityState;
}

export function profileProcessGroupMarkerState(
  identity: ProfileProcessIdentity,
  readers: ProfileGroupReaders = {},
): ProcessIdentityState {
  if (process.platform !== "linux" || identity.process_marker === undefined) return "stale";
  if (identity.process_group_id === undefined || identity.process_group_id === "unknown")
    return "unknown";
  let unknown = false;
  try {
    const pids =
      readers.processIds?.() ??
      readdirSync("/proc")
        .filter((entry) => /^\d+$/.test(entry))
        .map(Number);
    for (const pid of pids) {
      const groupId = (readers.groupId ?? readLinuxProcessGroupId)(pid);
      // This is a GROUP proof. An unreadable marker on a process in a proven
      // different group cannot keep this dead owner's reaper alive forever.
      if (groupId !== "unknown" && groupId !== identity.process_group_id) continue;
      const markerState = (readers.markerState ?? linuxOperatorMarkerState)(
        pid,
        identity.process_marker,
      );
      if (markerState === "stale") continue;
      if (markerState === "unknown") {
        if ((readers.uidState ?? linuxProcessUidState)(pid) !== "stale") unknown = true;
        continue;
      }
      const profileState = (readers.profileState ?? processProfileState)(
        pid,
        identity.user_data_dir,
      );
      if (profileState !== "matching") {
        unknown = true;
        continue;
      }
      if (groupId === identity.process_group_id) return "matching";
      if (groupId === "unknown") unknown = true;
    }
  } catch {
    return "unknown";
  }
  return unknown ? "unknown" : "stale";
}

export function profileProcessIdentityState(
  identity: ProfileProcessIdentity,
  profileDir: string,
  readers: ProfileProcessIdentityReaders = {},
  deps: ProcessInspectionDeps = {},
): ProcessIdentityState {
  const platform = deps.platform ?? process.platform;
  if (identity.host !== hostname()) return "unknown";
  if (
    normalizeProfileDirForPlatform(identity.user_data_dir, platform) !==
    normalizeProfileDirForPlatform(profileDir, platform)
  ) {
    return "stale";
  }
  if (readers.readBirthState !== undefined) {
    const birth = readers.readBirthState(identity);
    if (birth === "matching") {
      const profState = processProfileState(identity.pid, profileDir, deps);
      if (profState !== "matching") return profState;
      if (identity.process_marker !== undefined) {
        return processHasOperatorMarker(identity.pid, identity.process_marker, deps);
      }
      return "matching";
    }
    if (birth === "unknown") return "unknown";
    if (
      platform !== "linux" ||
      identity.process_marker === undefined ||
      typeof identity.process_group_id !== "number"
    ) {
      return "stale";
    }
    return readers.readGroupMarkerState?.(identity) ?? profileProcessGroupMarkerState(identity);
  }

  if (identity.start_time === "unknown") return "unknown";
  const snap = readProcessSnapshot(identity.pid, deps);
  if (snap.state === "unknown") return "unknown";
  if (snap.state === "present" && snap.startTime === identity.start_time) {
    const candidateDir = extractUserDataDirFromCommandLine(snap.commandLine, platform);
    if (
      candidateDir === undefined ||
      normalizeProfileDirForPlatform(candidateDir, platform) !==
        normalizeProfileDirForPlatform(profileDir, platform)
    ) {
      return "stale";
    }
    if (identity.process_marker !== undefined) {
      if (commandLineHasLaunchMarker(snap.commandLine, identity.process_marker, platform)) {
        return "matching";
      }
      if (platform === "linux") {
        return linuxEnvironHasMarkerForStartTime(
          identity.pid,
          identity.process_marker,
          identity.start_time,
          deps,
        );
      }
      return "stale";
    }
    return "matching";
  }

  if (
    platform !== "linux" ||
    identity.process_marker === undefined ||
    typeof identity.process_group_id !== "number"
  ) {
    return "stale";
  }
  return readers.readGroupMarkerState?.(identity) ?? profileProcessGroupMarkerState(identity);
}

export function profileProcessMatches(
  identity: ProfileProcessIdentity,
  profileDir: string,
  deps: ProcessInspectionDeps = {},
): boolean {
  return profileProcessIdentityState(identity, profileDir, {}, deps) === "matching";
}

export function signalProfileProcess(
  identity: ProfileProcessIdentity,
  profileDir: string,
  signal: NodeJS.Signals,
  kill: (pid: number, signal: NodeJS.Signals) => unknown = process.kill,
  deps: ProcessInspectionDeps = {},
): boolean {
  const platform = deps.platform ?? process.platform;
  const leaderMatches = profileProcessMatches(identity, profileDir, deps);
  const currentProcessGroupId =
    leaderMatches && platform === "linux" ? readLinuxProcessGroupId(identity.pid) : "stale";
  const markedGroupSurvives =
    !leaderMatches &&
    platform === "linux" &&
    typeof identity.process_group_id === "number" &&
    identity.process_group_id === identity.pid &&
    identity.process_marker !== undefined &&
    linuxProcessGroupHasMarker(identity.process_group_id, identity.process_marker);
  if (!leaderMatches && !markedGroupSurvives) return false;
  const signalTarget =
    platform === "linux" &&
    identity.process_group_id === identity.pid &&
    (currentProcessGroupId === identity.pid || markedGroupSurvives)
      ? -identity.pid
      : identity.pid;
  try {
    kill(signalTarget, signal);
    return true;
  } catch {
    return false;
  }
}

function linuxProcessGroupHasMarker(processGroupId: number, marker: string): boolean {
  if (process.platform !== "linux") return false;
  const prefix = "TRUSTY_SQUIRE_OPERATOR_BROWSER_MARKER=";
  try {
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      if (readLinuxProcessGroupId(pid) !== processGroupId) continue;
      const environ = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
      if (environ.some((value) => value === `${prefix}${marker}`)) return true;
    }
  } catch {
    return false;
  }
  return false;
}

export async function closeProfileWithProof(opts: {
  profileDir: string;
  identity: ProfileProcessIdentity | null;
  close: () => Promise<void>;
  forceClose: () => unknown;
  closeTimeoutMs?: number;
  proofTimeoutMs?: number;
  pollMs?: number;
  identityState?: () => ProcessIdentityState;
}): Promise<ProfileCloseState> {
  const closeTimeoutMs = opts.closeTimeoutMs ?? 15_000;
  const proofTimeoutMs = opts.proofTimeoutMs ?? 2_000;
  const pollMs = opts.pollMs ?? 25;
  let timer: NodeJS.Timeout | undefined;
  const outcome = await Promise.race([
    Promise.resolve()
      .then(opts.close)
      .then(
        () => "resolved" as const,
        () => "rejected" as const,
      ),
    new Promise<"timeout">((resolveTimeout) => {
      timer = setTimeout(() => resolveTimeout("timeout"), closeTimeoutMs);
    }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
  if (outcome !== "resolved") {
    try {
      opts.forceClose();
    } catch {
      return "force_closed_unproven";
    }
    return "force_closed_unproven";
  }
  if (opts.identity === null) return "unknown";
  const identityState =
    opts.identityState ?? (() => profileProcessIdentityState(opts.identity!, opts.profileDir));
  const deadline = Date.now() + proofTimeoutMs;
  let state = identityState();
  while (state !== "stale" && Date.now() < deadline) {
    await new Promise((resolveWait) => setTimeout(resolveWait, pollMs));
    state = identityState();
  }
  if (state === "stale") {
    return "closed";
  }
  if (state === "unknown") return "unknown";
  try {
    opts.forceClose();
  } catch {
    return "force_closed_unproven";
  }
  return "force_closed_unproven";
}

const Database = loadBetterSqlite3();
const profileOperationContext = new AsyncLocalStorage<ReadonlySet<string>>();

/** A stable SQLite file is only the lock's inode; it contains no owner record. It
 * must stay outside the profile directory because --force-relogin may replace
 * that directory while custody is held. Its NAME derives from the profile's
 * device identity (parent dev/ino + profile name), so two paths to one physical
 * profile share a lock and a replaced profile directory keeps the same lock. */
export function profileOperationLockPath(profileDir: string): string {
  // Provision the parent first so the device anchor is stable from the very
  // first call (a fresh machine gets the same name as a machine in use).
  ensureProfileDeviceAnchor(profileDir);
  const parent = dirname(profilePathIdentity(profileDir));
  const digest = createHash("sha256")
    .update(profileDeviceIdentity(profileDir))
    .digest("hex")
    .slice(0, 24);
  return join(parent, `.trusty-squire-profile-${digest}.lock.sqlite`);
}

/** BEGIN EXCLUSIVE holds SQLite's OS byte-range lock on the open connection.
 * The kernel drops it on every exit path, including SIGKILL. The file itself
 * contains no owner record and is never unlinked. */
export function acquireProfileOperationGuard(
  profileDir: string = CHROME_PROFILE_DIR,
): ProfileOperationLease {
  const path = profileOperationLockPath(profileDir);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  let db: InstanceType<typeof Database> | undefined;
  try {
    db = new Database(path, { timeout: 0 });
    db.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    db?.close();
    if ((error as { code?: string }).code === "SQLITE_BUSY" ||
        (error as { code?: string }).code === "SQLITE_LOCKED") {
      throw new ProfileBusyError(PROFILE_BUSY_MESSAGE);
    }
    throw error;
  }
  let released = false;
  return {
    release(): void {
      if (released) return;
      released = true;
      try { db!.exec("ROLLBACK"); } finally { db!.close(); }
    },
  };
}

export function profileOperationIsLocked(profileDir: string = CHROME_PROFILE_DIR): boolean {
  try {
    const lease = acquireProfileOperationGuard(profileDir);
    lease.release();
    return false;
  } catch (error) {
    if (error instanceof ProfileBusyError) return true;
    throw error;
  }
}

export async function acquireFreeProfileOperationGuard(
  profileDir: string = CHROME_PROFILE_DIR,
): Promise<ProfileOperationLease> {
  const lease = acquireProfileOperationGuard(profileDir);
  if (await waitForProfileFree(profileDir, { deadlineMs: 0 })) return lease;
  lease.release();
  throw new ProfileBusyError(PROFILE_BUSY_MESSAGE);
}

export async function withProfileOperationGuard<T>(
  profileDir: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = profilePathIdentity(profileDir);
  const active = profileOperationContext.getStore();
  if (active?.has(key) === true) return await fn();
  const lease = await acquireFreeProfileOperationGuard(profileDir);
  try {
    return await profileOperationContext.run(new Set([...(active ?? []), key]), fn);
  } finally {
    lease.release();
  }
}

// process.kill(pid, 0) is a liveness probe — it sends no signal, it only
// asks "does this pid exist and am I allowed to signal it". ESRCH = the
// process is gone (stale lock). EPERM = it exists but isn't ours (still
// alive — do NOT treat as stale). Any other error: assume alive, because
// yanking a live profile's lock corrupts it.
export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface LockHolder {
  host: string;
  pid: number;
  // True when the holder is a dead pid on THIS host — i.e. reclaimable.
  // A live pid, or any pid on another machine (shared profile), is not.
  stale: boolean;
}

// Read + parse Chrome's SingletonLock symlink ("<host>-<pid>"). null when
// there is no lock (the profile is free) or the link is malformed. A pure
// read: it never removes a lock, sweeps an owner, or signals a process.
export function readLockHolder(profileDir: string): LockHolder | null {
  const lockPath = join(profileDir, "SingletonLock");
  let target: string;
  try {
    if (!lstatSync(lockPath).isSymbolicLink()) return null;
    target = readlinkSync(lockPath);
  } catch {
    return null;
  }
  // The host may itself contain hyphens, so split on the LAST one.
  const dash = target.lastIndexOf("-");
  if (dash < 0) return null;
  const host = target.slice(0, dash);
  const pid = Number(target.slice(dash + 1));
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const onThisHost = host === hostname();
  return { host, pid, stale: onThisHost && !isPidAlive(pid) };
}

// The pid currently holding the profile's SingletonLock, IF it is on this
// host. Read right after a successful launch, this is unambiguously the
// Chrome WE just started (it created the lock). Stored by the caller so
// close() can verify the same process and reap it if it leaks. null when
// there's no lock or the holder is on another machine.
export function currentProfileHolderPid(profileDir: string = CHROME_PROFILE_DIR): number | null {
  const holder = readLockHolder(profileDir);
  if (holder === null || holder.host !== hostname()) return null;
  return holder.pid;
}

export function signalProfileHolderIfOwned(
  profileDir: string,
  identity: ProfileProcessIdentity | null,
  kill: (pid: number, signal: NodeJS.Signals) => unknown = process.kill,
): boolean {
  if (identity === null) return false;
  const holder = readLockHolder(profileDir);
  if (holder === null || holder.host !== hostname() || holder.pid !== identity.pid) return false;
  if (holder.stale) return false;
  signalProfileProcess(identity, profileDir, "SIGKILL", kill);
  return false;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export interface WaitForProfileOptions {
  // Max time to wait for a LIVE cross-process holder to release.
  deadlineMs?: number;
  pollMs?: number;
  // Fired once, the first time we actually have to wait on a live holder
  // (so the caller can print "another run is using the browser — waiting…").
  onWait?: (holder: LockHolder) => void;
}

// Cross-process serialization gate for the shared Chrome profile.
//
// The signup bot (in the MCP server) and a separate `mcp connect` process
// both open the one profile, and Chrome single-instances it. Rather than
// run a parallel lock system, this waits on Chrome's OWN SingletonLock as
// the semaphore:
//   - no lock              → free, return immediately
//   - lock, holder dead    → let Chrome decide how to handle its own symlink
//   - lock, holder alive   → poll for release, up to deadlineMs
//
// Returns true once the profile is free to open, or false if a live
// holder never released within the deadline (caller surfaces ProfileBusyError).
// Interactive entry points pass a zero deadline: they await bounded owner
// recovery but do not poll a remaining live holder. Internal probes may wait.
export async function waitForProfileFree(
  profileDir: string = CHROME_PROFILE_DIR,
  opts: WaitForProfileOptions = {},
): Promise<boolean> {
  const deadlineMs = opts.deadlineMs ?? 120_000;
  const pollMs = opts.pollMs ?? 1_000;
  const deadline = Date.now() + deadlineMs;
  let warned = false;
  for (;;) {
    const holder = readLockHolder(profileDir);
    if (holder === null || holder.stale) return true;
    // Live holder (or a pid on another host we can't reclaim).
    if (!warned) {
      warned = true;
      opts.onWait?.(holder);
    }
    if (Date.now() >= deadline) return false; // never freed → busy
    await sleep(pollMs);
  }
}

// True when the error is Chrome/Playwright refusing to open the profile
// because the single-instance lock already exists.
function isSingletonCollision(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /ProcessSingleton|SingletonLock/i.test(msg);
}

// Open the profile, retrying on the free→launch race.
//
// waitForProfileFree closes the long window, but there is still a
// sub-second gap between "lock is absent" and Chrome creating it where a
// second process can win — launchPersistentContext then throws
// "Failed to create a ProcessSingleton". This wraps the launch: on that
// specific collision, `failFast` maps it immediately to the standard busy
// error. Legacy callers without `failFast` re-wait for the new holder
// (reclaiming it if it died) and relaunch up to `retries` times. Any other
// error, or a holder that never releases, propagates.
export async function launchWithProfileGate<T>(
  profileDir: string,
  launch: () => Promise<T>,
  opts: { retries?: number; reWaitMs?: number; failFast?: boolean } = {},
): Promise<T> {
  const retries = opts.retries ?? 3;
  for (let attempt = 0; ; attempt++) {
    try {
      return await launch();
    } catch (err) {
      if (!isSingletonCollision(err)) throw err;
      if (opts.failFast === true) throw new ProfileBusyError(PROFILE_BUSY_MESSAGE);
      if (attempt >= retries) throw err;
      const free = await waitForProfileFree(profileDir, {
        deadlineMs: opts.reWaitMs ?? 30_000,
        pollMs: 500,
      });
      if (!free) {
        throw new ProfileBusyError(
          "bot Chrome profile stayed locked across launch retries — another run isn't releasing it",
        );
      }
    }
  }
}
