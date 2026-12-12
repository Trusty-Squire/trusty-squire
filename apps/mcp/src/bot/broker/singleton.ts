// Machine-wide broker singleton lock and version handover.
//
// Only one Trusty Squire broker may run for a user on a machine at a time,
// whichever is the newest installed version. A kernel-released SQLite
// exclusive lock at a user-scoped path independent of HOME/XDG_CONFIG_HOME
// enforces mutual exclusion across config dirs and profiles. A companion
// owner.json record (written atomically while holding the lock) carries the
// running broker's version, PID, and process birth identity so a newer broker
// can gracefully supersede an older one and an older/duplicate broker refuses
// immediately.

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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
const OWNER_WAIT_MS = 2_000;
const DEFAULT_TAKEOVER_WAIT_MS = 10_000;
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
  singletonDir?: string;
  env?: NodeJS.ProcessEnv;
  takeoverWaitMs?: number;
  checkLegacyBrokers?: boolean;
}

/** User-scoped singleton directory, shared across config dirs and profiles.
 * Tests may isolate parallel test files via TRUSTY_SQUIRE_BROKER_SINGLETON_DIR. */
export function brokerSingletonDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.TRUSTY_SQUIRE_BROKER_SINGLETON_DIR?.trim();
  if (override && override.length > 0) return override;
  return join("/tmp", `trusty-squire-broker-singleton-${process.getuid?.() ?? "local"}`);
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

export function isBrokerCommand(command: string): boolean {
  return (
    /(?:^|\s)(?:broker|--squire-broker)(?:\s|$)/.test(command) ||
    /broker[^\s]*daemon\.(?:ts|js)(?:\s|$)/.test(command)
  );
}

/** Determine a broker's package version from its entry path or durable broker directory. */
export function versionFromBrokerEntry(entry: string): string | null {
  const cleaned = entry.trim().replace(/^["']|["']$/g, "");
  if (cleaned.length === 0) return null;
  const pkgPath = join(dirname(dirname(cleaned)), "package.json");
  if (existsSync(pkgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
      if (typeof parsed.version === "string" && parsed.version.trim().length > 0) {
        return parsed.version.trim();
      }
    } catch {
      /* fall through to path match */
    }
  }
  const match = /\.trusty-squire[/\\]broker[/\\]([^/"'<\s]+)[/\\]node_modules/.exec(cleaned);
  return match?.[1] ?? null;
}

/** Extract a broker's version from a command line string (e.g. `node .../bin.js broker`). */
export function versionFromBrokerCommand(command: string): string | null {
  const direct = /\.trusty-squire[/\\]broker[/\\]([^/"'<\s]+)[/\\]node_modules/.exec(command);
  if (direct?.[1]) return direct[1];
  const tokens = command.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
  for (const token of tokens) {
    const cleaned = token.replace(/^["']|["']$/g, "");
    if (/(?:^|[/\\])bin\.(?:js|ts)$/.test(cleaned) || /daemon\.(?:js|ts)$/.test(cleaned)) {
      const found = versionFromBrokerEntry(cleaned);
      if (found !== null) return found;
    }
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

function readProcessCommand(pid: number): string | null {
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

function readLinuxProcessEnv(pid: number): Record<string, string> | null {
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

async function stopIncumbentProcess(
  pid: number,
  startTime: string | null,
  isDone: () => boolean,
  waitMs: number,
): Promise<boolean> {
  if (pid === process.pid || pid <= 0) return false;
  const cmd = readProcessCommand(pid);
  if (cmd === null || !isBrokerCommand(cmd)) return isDone();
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

interface LegacyBrokerProcess {
  pid: number;
  startTime: string | null;
  version: string | null;
  profileDir: string | null;
  managedByService: boolean;
}

function findLegacyBrokerProcesses(): LegacyBrokerProcess[] {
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
    if (!isBrokerCommand(command)) continue;
    const env = readLinuxProcessEnv(pid);
    // Never disturb isolated test-harness brokers running with their own singleton dir.
    if (env?.TRUSTY_SQUIRE_BROKER_SINGLETON_DIR) continue;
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
 * Acquire the machine-wide broker singleton lock for this user.
 * - If no broker is running, takes ownership immediately.
 * - If an older broker is running, gracefully hands over via SIGTERM (with SIGKILL fallback).
 * - If a newer or equal-version broker is running, refuses with `BrokerRefusal("broker_unavailable")`.
 */
export async function acquireBrokerSingleton(
  candidate: BrokerSingletonCandidate,
  options: AcquireBrokerSingletonOptions = {},
): Promise<BrokerSingletonLease> {
  const env = options.env ?? process.env;
  const dir = options.singletonDir ?? brokerSingletonDir(env);
  const takeoverWaitMs = options.takeoverWaitMs ?? DEFAULT_TAKEOVER_WAIT_MS;
  const checkLegacy =
    options.checkLegacyBrokers ?? !(env.TRUSTY_SQUIRE_BROKER_SINGLETON_DIR?.trim());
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
      // Lock might have freed during the wait; retry the outer loop once before refusing.
      const quickCheck = tryAcquireExclusiveSqliteLock(lockPath);
      if (quickCheck !== null) {
        quickCheck.release();
        continue;
      }
      throw new BrokerRefusal(
        "broker_unavailable",
        "Another Trusty Squire broker holds the machine singleton lock; refusing to start a second broker",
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
        `Incumbent broker (v${holder.version}, pid ${holder.pid}) did not release the machine singleton lock`,
      );
    }
    supersededPids.push(holder.pid);
  }

  throw new BrokerRefusal(
    "broker_unavailable",
    "Could not acquire the machine broker singleton lock after repeated handovers",
  );
}
