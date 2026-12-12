// Per-OS-user broker singleton lock, installer serialization lock, and version handover.
//
// Only one Trusty Squire broker may run per OS user at a time, whichever is the
// newest installed version. Separate OS users on the same host each keep their
// own singleton lock and broker.
//
// The singleton directory is derived solely from OS user identity (ignoring
// HOME, XDG_CONFIG_HOME, TMPDIR, and any custom env overrides) so the service
// manager and every launcher of the same user meet at one lock — including
// across PrivateTmp mounts. A kernel-released SQLite exclusive lock enforces
// mutual exclusion, while an atomically written owner.json carries the live
// broker's version, PID, and process birth identity.

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { compareVersions, parseVersion } from "../../install/version-check.js";
import {
  isPidAlive,
  processBirthIdentity,
  processBirthIdentityState,
  profileDeviceIdentity,
} from "../profile.js";
import { loadBetterSqlite3 } from "../sqlite-native.js";
import { BrokerRefusal } from "./refusal.js";

const Database = loadBetterSqlite3();

const SINGLETON_LOCK_FILE = "singleton.lock.sqlite";
const SINGLETON_OWNER_FILE = "owner.json";
const INSTALL_LOCK_FILE = "install.lock.sqlite";
const OWNER_WAIT_MS = 2_000;
const DEFAULT_TAKEOVER_WAIT_MS = 10_000;
const DEFAULT_INSTALL_LOCK_WAIT_MS = 30_000;
const KILL_WAIT_MS = 5_000;
const MAX_ELECTION_ROUNDS = 6;

export interface BrokerSingletonOwner {
  version: string;
  pid: number;
  startTime: string | null;
  profileDir: string;
  socket: string;
  mcpSocket: string;
  entry: string;
  managedByService: boolean;
  startedAt: number;
}

export interface BrokerSingletonCandidate {
  version: string;
  profileDir: string;
  socket: string;
  mcpSocket: string;
  entry: string;
  managedByService: boolean;
}

export interface BrokerSingletonLease {
  readonly dir: string;
  readonly owner: BrokerSingletonOwner;
  readonly supersededPids: readonly number[];
  release(): void;
}

export type BrokerElectionDecision =
  | { action: "supersede"; reason: string }
  | { action: "refuse"; reason: string };

export interface AcquireBrokerSingletonOptions {
  /** Programmatic override for isolated unit tests only (never read from env). */
  singletonDir?: string;
  takeoverWaitMs?: number;
  checkLegacyBrokers?: boolean;
}

function isWritableOwnedDir(dir: string, uid: number | undefined): boolean {
  try {
    const st = lstatSync(dir);
    if (!st.isDirectory()) return false;
    if (uid !== undefined && st.uid !== uid) return false;
    accessSync(dir, constants.W_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Per-OS-user singleton directory shared by the OS service manager and every
 * launcher of that user, regardless of HOME/XDG/TMPDIR overrides or PrivateTmp:
 *   1. Linux `/run/user/<uid>/trusty-squire-broker` when `/run/user/<uid>` is
 *      owned by the user and writable.
 *   2. Passwd home `<pw_home>/.trusty-squire/broker-singleton` (macOS launchd
 *      and Linux containers without `/run/user/<uid>`, immune to `$HOME`).
 *   3. `/tmp/trusty-squire-broker-singleton-<uid>` only when both runtime dir
 *      and passwd home are read-only/unavailable (e.g. read-only bwrap sandbox).
 */
export function brokerSingletonDir(): string {
  const uid = process.getuid?.();
  if (process.platform === "linux" && uid !== undefined) {
    const runtimeDir = `/run/user/${uid}`;
    if (isWritableOwnedDir(runtimeDir, uid)) {
      return join(runtimeDir, "trusty-squire-broker");
    }
  }
  try {
    const pwHome = userInfo().homedir;
    if (pwHome && isWritableOwnedDir(pwHome, uid)) {
      const squireDir = join(pwHome, ".trusty-squire");
      if (!existsSync(squireDir) || isWritableOwnedDir(squireDir, uid)) {
        return join(squireDir, "broker-singleton");
      }
    }
  } catch {
    /* userInfo unavailable */
  }
  return join("/tmp", `trusty-squire-broker-singleton-${uid ?? "local"}`);
}

function ensureSingletonDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  const uid = process.getuid?.();
  if (
    !stat.isDirectory() ||
    (stat.mode & 0o077) !== 0 ||
    (uid !== undefined && stat.uid !== uid)
  ) {
    throw new Error("Broker singleton directory must be owned by this user with mode 0700");
  }
}

function tokenizeCommand(command: string): string[] {
  return (command.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []).map((token) =>
    token.replace(/^["']|["']$/g, ""),
  );
}

function packageMetadataForEntry(entry: string): { name: string | null; version: string | null } {
  const cleaned = entry.trim().replace(/^["']|["']$/g, "");
  if (cleaned.length === 0) return { name: null, version: null };
  const pkgPath = join(dirname(dirname(cleaned)), "package.json");
  if (!existsSync(pkgPath)) return { name: null, version: null };
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as {
      name?: unknown;
      version?: unknown;
    };
    return {
      name: typeof parsed.name === "string" && parsed.name.trim().length > 0 ? parsed.name.trim() : null,
      version:
        typeof parsed.version === "string" && parsed.version.trim().length > 0
          ? parsed.version.trim()
          : null,
    };
  } catch {
    return { name: null, version: null };
  }
}

/** Extract the broker entry script path (`.../bin.js`, `.../bin.ts`, `.../daemon.js`) from a command line. */
export function extractBrokerEntryFromCommand(command: string): string | null {
  const tokens = tokenizeCommand(command);
  for (const token of tokens) {
    if (/(?:^|[/\\])(?:bin\.(?:js|ts)|daemon\.(?:js|ts))$/.test(token)) {
      return token;
    }
  }
  return null;
}

/**
 * Positively identify whether a process command line (and optional environment)
 * is a Trusty Squire broker daemon. Unrelated commands that happen to carry a
 * `broker` argument (e.g. MQTT, Kafka, or custom tools) MUST return false.
 */
export function isSquireBrokerProcess(
  command: string,
  env?: Record<string, string> | null,
): boolean {
  const tokens = tokenizeCommand(command);
  if (tokens.length === 0) return false;
  if (tokens.includes("--squire-broker")) return true;
  if (!tokens.includes("broker")) return false;
  for (const token of tokens) {
    if (!/(?:^|[/\\])(?:bin\.(?:js|ts)|daemon\.(?:js|ts))$/.test(token)) continue;
    if (
      /(?:^|[/\\])@trusty-squire[/\\]mcp[/\\]/.test(token) ||
      /\.trusty-squire[/\\]broker[/\\]/.test(token) ||
      /(?:^|[/\\])trusty-squire[/\\].*apps[/\\]mcp[/\\](?:dist|src)[/\\]bin\.(?:js|ts)$/.test(token)
    ) {
      return true;
    }
    if (packageMetadataForEntry(token).name === "@trusty-squire/mcp") {
      return true;
    }
    if (
      env &&
      (env.TRUSTY_SQUIRE_BROKER_UNIT === "1" ||
        Boolean(env.TRUSTY_SQUIRE_BROKER_VERSION) ||
        Boolean(env.TRUSTY_SQUIRE_BROKER_SOCKET))
    ) {
      return true;
    }
  }
  return false;
}

/** Determine a broker's package version from its entry path or durable broker directory. */
export function versionFromBrokerEntry(entry: string): string | null {
  const cleaned = entry.trim().replace(/^["']|["']$/g, "");
  if (cleaned.length === 0) return null;
  const meta = packageMetadataForEntry(cleaned);
  if (meta.version !== null) return meta.version;
  const match = /\.trusty-squire[/\\]broker[/\\]([^/"'<\s]+)[/\\]node_modules/.exec(cleaned);
  return match?.[1] ?? null;
}

/** Extract a broker's version from a command line string (e.g. `node .../bin.js broker`). */
export function versionFromBrokerCommand(command: string): string | null {
  const direct = /\.trusty-squire[/\\]broker[/\\]([^/"'<\s]+)[/\\]node_modules/.exec(command);
  if (direct?.[1]) return direct[1];
  const entry = extractBrokerEntryFromCommand(command);
  if (entry !== null) {
    const found = versionFromBrokerEntry(entry);
    if (found !== null) return found;
  }
  return null;
}

/**
 * Compare candidate vs incumbent broker versions.
 * - Returns 1 if candidate is strictly newer (including when incumbent version is unknown).
 * - Returns -1 if candidate is strictly older (or candidate is unparseable while incumbent is valid).
 * - Returns 0 if equal (or both unparseable).
 */
export function compareBrokerVersions(candidate: string, incumbent: string | null): -1 | 0 | 1 {
  if (incumbent !== null) {
    const cmp = compareVersions(candidate, incumbent);
    if (cmp !== null) return cmp;
  }
  const candidateValid = parseVersion(candidate) !== null;
  const incumbentValid = incumbent !== null && parseVersion(incumbent) !== null;
  if (candidateValid && !incumbentValid) return 1;
  if (!candidateValid && incumbentValid) return -1;
  return 0;
}

export function decideBrokerElection(
  candidate: Pick<BrokerSingletonCandidate, "version" | "profileDir" | "managedByService">,
  incumbent: {
    version: string | null;
    pid: number;
    profileDir: string | null;
    managedByService: boolean;
  },
): BrokerElectionDecision {
  const cmp = compareBrokerVersions(candidate.version, incumbent.version);
  if (cmp > 0) {
    return {
      action: "supersede",
      reason: `Newer broker v${candidate.version} supersedes v${incumbent.version ?? "unknown"} (pid ${incumbent.pid})`,
    };
  }
  if (cmp < 0) {
    return {
      action: "refuse",
      reason:
        `Another newer Trusty Squire broker (v${incumbent.version ?? "unknown"}, pid ${incumbent.pid}) ` +
        `is already running; refusing to start older broker (v${candidate.version})`,
    };
  }
  if (
    candidate.managedByService &&
    !incumbent.managedByService &&
    incumbent.profileDir !== null &&
    profileDeviceIdentity(candidate.profileDir) === profileDeviceIdentity(incumbent.profileDir)
  ) {
    return {
      action: "supersede",
      reason: `Managed broker service (v${candidate.version}) supersedes unmanaged broker (pid ${incumbent.pid}) on the same profile`,
    };
  }
  return {
    action: "refuse",
    reason:
      `A Trusty Squire broker (v${incumbent.version ?? "unknown"}, pid ${incumbent.pid}) ` +
      `is already running; refusing to start a second broker`,
  };
}

function ownerPath(dir: string): string {
  return join(dir, SINGLETON_OWNER_FILE);
}

function isOwnerRecord(value: unknown): value is BrokerSingletonOwner {
  if (value === null || typeof value !== "object") return false;
  const rec = value as Record<string, unknown>;
  return (
    typeof rec.version === "string" &&
    rec.version.length > 0 &&
    typeof rec.pid === "number" &&
    Number.isSafeInteger(rec.pid) &&
    rec.pid > 0 &&
    (rec.startTime === null || typeof rec.startTime === "string") &&
    typeof rec.profileDir === "string" &&
    typeof rec.socket === "string" &&
    typeof rec.mcpSocket === "string" &&
    typeof rec.entry === "string" &&
    typeof rec.managedByService === "boolean" &&
    typeof rec.startedAt === "number"
  );
}

export function readBrokerSingletonOwner(dir = brokerSingletonDir()): BrokerSingletonOwner | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(ownerPath(dir), "utf8"));
    return isOwnerRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeBrokerSingletonOwner(dir: string, owner: BrokerSingletonOwner): void {
  const target = ownerPath(dir);
  const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(owner, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, target);
  } finally {
    rmSync(tmp, { force: true });
  }
}

function removeOwnSingletonRecord(dir: string, owner: BrokerSingletonOwner): void {
  const current = readBrokerSingletonOwner(dir);
  if (current !== null && current.pid === owner.pid && current.startTime === owner.startTime) {
    rmSync(ownerPath(dir), { force: true });
  }
}

export function readProcessCommand(pid: number): string | null {
  try {
    if (process.platform === "linux") {
      return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ").trim();
    }
    return execFileSync("ps", ["-ww", "-p", String(pid), "-o", "command="], {
      encoding: "utf8",
      timeout: 3_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

export function readLinuxProcessEnv(pid: number): Record<string, string> | null {
  if (process.platform !== "linux") return null;
  try {
    const raw = readFileSync(`/proc/${pid}/environ`, "utf8");
    const env: Record<string, string> = {};
    for (const entry of raw.split("\0")) {
      const eq = entry.indexOf("=");
      if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1);
    }
    return env;
  } catch {
    return null;
  }
}

function isOwnerAlive(owner: BrokerSingletonOwner): boolean {
  if (owner.pid === process.pid) return true;
  if (owner.startTime !== null) {
    const state = processBirthIdentityState({ pid: owner.pid, start_time: owner.startTime });
    if (state === "stale") return false;
    if (state === "matching") return true;
  }
  return isPidAlive(owner.pid);
}

interface ExclusiveSqliteLock {
  release(): void;
}

function tryAcquireExclusiveSqliteLock(lockPath: string): ExclusiveSqliteLock | null {
  let db: InstanceType<typeof Database> | undefined;
  try {
    db = new Database(lockPath, { timeout: 0 });
    try {
      chmodSync(lockPath, 0o600);
    } catch {
      /* best effort */
    }
    db.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    db?.close();
    const code = (error as { code?: string }).code;
    if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") return null;
    throw error;
  }
  let released = false;
  return {
    release(): void {
      if (released) return;
      released = true;
      try {
        db!.exec("ROLLBACK");
      } finally {
        db!.close();
      }
    },
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Serialize concurrent broker service installs/upgrades for the same OS user so
 * overlapping installs cannot overwrite a newer registration with an older one.
 */
export async function acquireBrokerInstallLock(options: {
  singletonDir?: string;
  waitMs?: number;
} = {}): Promise<{ release(): void }> {
  const dir = options.singletonDir ?? brokerSingletonDir();
  ensureSingletonDir(dir);
  const lockPath = join(dir, INSTALL_LOCK_FILE);
  const deadline = Date.now() + (options.waitMs ?? DEFAULT_INSTALL_LOCK_WAIT_MS);
  for (;;) {
    const lock = tryAcquireExclusiveSqliteLock(lockPath);
    if (lock !== null) return lock;
    if (Date.now() >= deadline) {
      throw new Error(
        "Timed out waiting for another Trusty Squire broker service installation to finish",
      );
    }
    await sleep(50);
  }
}

async function stopIncumbentProcess(
  pid: number,
  startTime: string | null,
  isDone: () => boolean,
  waitMs: number,
): Promise<boolean> {
  if (pid === process.pid || pid <= 0) return false;
  const cmd = readProcessCommand(pid);
  const env = readLinuxProcessEnv(pid);
  if (cmd === null || !isSquireBrokerProcess(cmd, env)) return isDone();
  const identity =
    startTime !== null ? { pid, start_time: startTime } : processBirthIdentity(pid);
  if (identity === null) return isDone();
  const stillMatching = () => processBirthIdentityState(identity) === "matching";
  if (!stillMatching()) return isDone();
  try {
    process.kill(pid, "SIGTERM");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
    return false;
  }
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (isDone() || !stillMatching()) return true;
    await sleep(100);
  }
  if (stillMatching()) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already exited */
    }
    const killDeadline = Date.now() + KILL_WAIT_MS;
    while (Date.now() < killDeadline) {
      if (isDone() || !stillMatching()) return true;
      await sleep(50);
    }
  }
  return isDone() || !stillMatching();
}

export interface LegacyBrokerProcess {
  pid: number;
  startTime: string | null;
  version: string | null;
  profileDir: string | null;
  managedByService: boolean;
}

export function findLegacyBrokerProcesses(): LegacyBrokerProcess[] {
  const uid = process.getuid?.();
  if (uid === undefined) return [];
  let output: string;
  try {
    output = execFileSync("ps", ["-u", String(uid), "-o", "pid=,args="], {
      encoding: "utf8",
      timeout: 3_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return [];
  }
  const found: LegacyBrokerProcess[] = [];
  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const space = trimmed.search(/\s/);
    if (space <= 0) continue;
    const pid = Number(trimmed.slice(0, space));
    const command = trimmed.slice(space + 1).trim();
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) continue;
    const env = readLinuxProcessEnv(pid);
    if (!isSquireBrokerProcess(command, env)) continue;
    const version = env?.TRUSTY_SQUIRE_BROKER_VERSION?.trim() || versionFromBrokerCommand(command);
    const profileDir =
      env?.TRUSTY_SQUIRE_PROFILE_DIR?.trim() ||
      (env?.HOME ? join(env.HOME, ".trusty-squire", "chrome-profile") : null);
    const managedByService = env?.TRUSTY_SQUIRE_BROKER_UNIT === "1" || Boolean(env?.INVOCATION_ID);
    const startTime = processBirthIdentity(pid)?.start_time ?? null;
    found.push({ pid, startTime, version, profileDir, managedByService });
  }
  return found;
}

/**
 * Acquire the per-OS-user broker singleton lock.
 * - If no broker is running, takes ownership immediately (and supersedes any
 *   positively-identified legacy pre-singleton Squire broker).
 * - If an older broker is running, gracefully hands over via SIGTERM (with
 *   SIGKILL fallback).
 * - If a newer or equal-version broker is running, refuses with
 *   `BrokerRefusal("broker_unavailable")`.
 */
export async function acquireBrokerSingleton(
  candidate: BrokerSingletonCandidate,
  options: AcquireBrokerSingletonOptions = {},
): Promise<BrokerSingletonLease> {
  const dir = options.singletonDir ?? brokerSingletonDir();
  const takeoverWaitMs = options.takeoverWaitMs ?? DEFAULT_TAKEOVER_WAIT_MS;
  const checkLegacy = options.checkLegacyBrokers ?? options.singletonDir === undefined;
  ensureSingletonDir(dir);
  const lockPath = join(dir, SINGLETON_LOCK_FILE);
  const supersededPids: number[] = [];

  for (let round = 0; round < MAX_ELECTION_ROUNDS; round++) {
    const sqliteLock = tryAcquireExclusiveSqliteLock(lockPath);
    if (sqliteLock !== null) {
      const owner: BrokerSingletonOwner = {
        version: candidate.version,
        pid: process.pid,
        startTime: processBirthIdentity(process.pid)?.start_time ?? null,
        profileDir: candidate.profileDir,
        socket: candidate.socket,
        mcpSocket: candidate.mcpSocket,
        entry: candidate.entry,
        managedByService: candidate.managedByService,
        startedAt: Date.now(),
      };
      writeBrokerSingletonOwner(dir, owner);
      const release = () => {
        removeOwnSingletonRecord(dir, owner);
        sqliteLock.release();
      };
      if (checkLegacy) {
        try {
          const legacy = findLegacyBrokerProcesses();
          for (const proc of legacy) {
            const decision = decideBrokerElection(candidate, {
              version: proc.version,
              pid: proc.pid,
              profileDir: proc.profileDir,
              managedByService: proc.managedByService,
            });
            if (decision.action === "refuse") {
              throw new BrokerRefusal("broker_unavailable", decision.reason);
            }
            const stopped = await stopIncumbentProcess(
              proc.pid,
              proc.startTime,
              () => !isPidAlive(proc.pid),
              takeoverWaitMs,
            );
            if (!stopped) {
              throw new BrokerRefusal(
                "broker_unavailable",
                `Existing broker (pid ${proc.pid}) did not exit during handover`,
              );
            }
            supersededPids.push(proc.pid);
          }
        } catch (error) {
          release();
          throw error;
        }
      }
      return { dir, owner, supersededPids, release };
    }

    // Another broker holds the exclusive SQLite lock. Wait briefly for its owner
    // record to be published (or for it to exit if it was shutting down).
    let holder: BrokerSingletonOwner | null = null;
    const ownerDeadline = Date.now() + OWNER_WAIT_MS;
    while (Date.now() < ownerDeadline) {
      const read = readBrokerSingletonOwner(dir);
      if (read !== null && read.pid !== process.pid && isOwnerAlive(read)) {
        holder = read;
        break;
      }
      await sleep(50);
      const retry = tryAcquireExclusiveSqliteLock(lockPath);
      if (retry !== null) {
        retry.release();
        break;
      }
    }
    if (holder === null) {
      const quickCheck = tryAcquireExclusiveSqliteLock(lockPath);
      if (quickCheck !== null) {
        quickCheck.release();
        continue;
      }
      throw new BrokerRefusal(
        "broker_unavailable",
        "Another Trusty Squire broker holds the user singleton lock; refusing to start a second broker",
      );
    }

    const decision = decideBrokerElection(candidate, {
      version: holder.version,
      pid: holder.pid,
      profileDir: holder.profileDir,
      managedByService: holder.managedByService,
    });
    if (decision.action === "refuse") {
      throw new BrokerRefusal("broker_unavailable", decision.reason);
    }

    process.stderr.write(`[browser-broker] ${decision.reason}; handing over\n`);
    const stopped = await stopIncumbentProcess(
      holder.pid,
      holder.startTime,
      () => {
        const probe = tryAcquireExclusiveSqliteLock(lockPath);
        if (probe !== null) {
          probe.release();
          return true;
        }
        return !isOwnerAlive(holder!);
      },
      takeoverWaitMs,
    );
    if (!stopped) {
      throw new BrokerRefusal(
        "broker_unavailable",
        `Incumbent broker (v${holder.version}, pid ${holder.pid}) did not release the user singleton lock`,
      );
    }
    supersededPids.push(holder.pid);
  }

  throw new BrokerRefusal(
    "broker_unavailable",
    "Could not acquire the user broker singleton lock after repeated handovers",
  );
}
