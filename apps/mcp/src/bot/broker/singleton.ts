// Per-OS-user broker singleton lock, installer serialization lock, and version handover.
//
// Only one Trusty Squire broker may run per OS user at a time, whichever is the
// newest installed version. Separate OS users on the same host each keep their
// own singleton lock and broker.
//
// The singleton directory is one canonical per-OS-user path derived solely from
// `os.userInfo().homedir` (`<pw_home>/.trusty-squire/broker-singleton`), ignoring
// HOME, XDG_CONFIG_HOME, XDG_RUNTIME_DIR, TMPDIR, and any custom env overrides.
// There is no fallback to `/tmp`: if the shared per-user lock is inaccessible
// (e.g. a read-only sandbox), startup fails closed so two brokers can never run
// in parallel under the same OS user.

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
import { basename, dirname, join } from "node:path";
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

const NODE_VALUE_FLAGS = new Set([
  "-r",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "-C",
  "--conditions",
  "--env-file",
  "--env-file-if-exists",
  "--inspect-port",
  "--max-old-space-size",
  "--title",
  "--redirect-warnings",
  "--diagnostic-dir",
  "--heapsnapshot-signal",
  "--input-type",
  "--cpu-prof-dir",
  "--cpu-prof-name",
  "--heap-prof-dir",
  "--heap-prof-name",
]);

const NODE_INLINE_CODE_FLAGS = new Set([
  "-e",
  "--eval",
  "-p",
  "--print",
  "-c",
  "--check",
  "-i",
  "--interactive",
]);

function isNodeInlineCodeFlag(arg: string): boolean {
  if (NODE_INLINE_CODE_FLAGS.has(arg)) return true;
  if (
    arg.startsWith("--eval=") ||
    arg.startsWith("--print=") ||
    arg.startsWith("--check=") ||
    arg.startsWith("-e=") ||
    arg.startsWith("-p=") ||
    arg.startsWith("-c=")
  ) {
    return true;
  }
  // Combined short flags like `-pe` or `-ep` (single dash, ASCII letters only).
  if (/^-[a-zA-Z]+$/.test(arg) && /[epci]/.test(arg.slice(1))) {
    return true;
  }
  return false;
}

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

export interface ParsedSquireBrokerArgv {
  kind: "mcp" | "beeline";
  executable: string;
  entry: string | null;
}

/**
 * The one canonical per-OS-user singleton directory shared by the service
 * manager and every launcher of that user, regardless of PrivateTmp or
 * HOME/XDG/TMPDIR overrides. Never falls back to `/tmp`.
 */
export function brokerSingletonDir(): string {
  let pwHome: string;
  try {
    pwHome = userInfo().homedir;
  } catch (error) {
    throw new BrokerRefusal(
      "broker_unavailable",
      `Cannot determine the OS user home directory for the shared broker singleton lock: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!pwHome || pwHome.trim().length === 0) {
    throw new BrokerRefusal(
      "broker_unavailable",
      "Cannot determine the OS user home directory for the shared broker singleton lock",
    );
  }
  return join(pwHome, ".trusty-squire", "broker-singleton");
}

function ensureSingletonDir(dir: string): void {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir);
    const uid = process.getuid?.();
    if (
      !stat.isDirectory() ||
      (stat.mode & 0o077) !== 0 ||
      (uid !== undefined && stat.uid !== uid)
    ) {
      throw new BrokerRefusal(
        "broker_unavailable",
        `Shared per-user broker singleton directory (${dir}) must be owned by this user with mode 0700`,
      );
    }
    accessSync(dir, constants.W_OK | constants.X_OK);
  } catch (error) {
    if (error instanceof BrokerRefusal) throw error;
    throw new BrokerRefusal(
      "broker_unavailable",
      `Cannot access the shared per-user broker singleton lock directory (${dir}): ${error instanceof Error ? error.message : String(error)}; refusing to start without shared singleton custody`,
    );
  }
}

export function tokenizeCommand(command: string): string[] {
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
      name:
        typeof parsed.name === "string" && parsed.name.trim().length > 0 ? parsed.name.trim() : null,
      version:
        typeof parsed.version === "string" && parsed.version.trim().length > 0
          ? parsed.version.trim()
          : null,
    };
  } catch {
    return { name: null, version: null };
  }
}

function isSquireMcpEntryPath(script: string): boolean {
  if (!/(?:^|[/\\])bin\.(?:js|ts)$/.test(script)) return false;
  if (
    /(?:^|[/\\])@trusty-squire[/\\]mcp[/\\]dist[/\\]bin\.js$/.test(script) ||
    /\.trusty-squire[/\\]broker[/\\][^/\\]+[/\\]node_modules[/\\]@trusty-squire[/\\]mcp[/\\]dist[/\\]bin\.js$/.test(
      script,
    ) ||
    /(?:^|[/\\])trusty-squire[/\\].*apps[/\\]mcp[/\\](?:dist|src)[/\\]bin\.(?:js|ts)$/.test(script)
  ) {
    return true;
  }
  return packageMetadataForEntry(script).name === "@trusty-squire/mcp";
}

/**
 * Strictly parse a process argv to verify its actual executable, script
 * entrypoint, and `broker` subcommand belong to Trusty Squire.
 * Rejects:
 * - non-beeline executables carrying `--squire-broker` (e.g. `python3 ... --squire-broker`)
 * - unrelated Node entries carrying a Squire path as a data argument
 * - unrelated Node entries regardless of inherited environment variables
 * - inline Node code (`node -e ... broker`)
 */
export function parseSquireBrokerArgv(
  commandOrArgv: string | readonly string[],
): ParsedSquireBrokerArgv | null {
  const argv = typeof commandOrArgv === "string" ? tokenizeCommand(commandOrArgv) : commandOrArgv;
  if (argv.length < 2) return null;
  const executable = argv[0] ?? "";
  const exeName = basename(executable);

  // 1. Beeline wrapper: executable itself must be `beeline` with `--squire-broker`.
  if (exeName === "beeline" && argv[1] === "--squire-broker") {
    return { kind: "beeline", executable, entry: null };
  }

  // 2. Node process running @trusty-squire/mcp bin.js / bin.ts with `broker` subcommand.
  if (!/^node(?:\d+)?(?:\.exe)?$/i.test(exeName)) return null;

  let i = 1;
  while (i < argv.length) {
    const arg = argv[i]!;
    if (arg === "--") {
      i += 1;
      break;
    }
    if (isNodeInlineCodeFlag(arg)) return null;
    if (NODE_VALUE_FLAGS.has(arg)) {
      i += 2;
      continue;
    }
    if (arg.startsWith("-")) {
      i += 1;
      continue;
    }
    break;
  }

  const script = argv[i];
  const subcommand = argv[i + 1];
  if (!script || subcommand !== "broker") return null;
  if (!isSquireMcpEntryPath(script)) return null;
  return { kind: "mcp", executable, entry: script };
}

/** Positively identify whether a process command line or argv is a Trusty Squire broker daemon. */
export function isSquireBrokerProcess(commandOrArgv: string | readonly string[]): boolean {
  return parseSquireBrokerArgv(commandOrArgv) !== null;
}

/** Extract the broker entry script path (`.../bin.js`, `.../bin.ts`) from a command line or argv. */
export function extractBrokerEntryFromCommand(commandOrArgv: string | readonly string[]): string | null {
  const parsed = parseSquireBrokerArgv(commandOrArgv);
  if (parsed?.entry) return parsed.entry;
  const tokens = typeof commandOrArgv === "string" ? tokenizeCommand(commandOrArgv) : commandOrArgv;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (/(?:^|[/\\])bin\.(?:js|ts)$/.test(token) && tokens[i + 1] === "broker") {
      return token;
    }
  }
  return null;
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

/** Extract a broker's version from its executable command line or argv. */
export function versionFromBrokerCommand(commandOrArgv: string | readonly string[]): string | null {
  const parsed = parseSquireBrokerArgv(commandOrArgv);
  if (parsed?.entry) {
    return versionFromBrokerEntry(parsed.entry);
  }
  const entry = extractBrokerEntryFromCommand(commandOrArgv);
  if (entry !== null) {
    return versionFromBrokerEntry(entry);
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

export function readBrokerSingletonOwner(dir?: string): BrokerSingletonOwner | null {
  try {
    const resolved = dir ?? brokerSingletonDir();
    const parsed: unknown = JSON.parse(readFileSync(ownerPath(resolved), "utf8"));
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

export function readProcessArgv(pid: number): string[] | null {
  try {
    if (process.platform === "linux") {
      const raw = readFileSync(`/proc/${pid}/cmdline`, "utf8");
      if (raw.length === 0) return null;
      const parts = raw.split("\0");
      if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
      return parts.length > 0 ? parts : null;
    }
    const line = execFileSync("ps", ["-ww", "-p", String(pid), "-o", "command="], {
      encoding: "utf8",
      timeout: 3_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return line.length > 0 ? tokenizeCommand(line) : null;
  } catch {
    return null;
  }
}

export function readProcessCommand(pid: number): string | null {
  const argv = readProcessArgv(pid);
  return argv !== null ? argv.join(" ") : null;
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
  const argv = readProcessArgv(pid);
  if (argv === null || !isSquireBrokerProcess(argv)) return isDone();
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
    const fallbackCommand = trimmed.slice(space + 1).trim();
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) continue;
    const argv = readProcessArgv(pid) ?? tokenizeCommand(fallbackCommand);
    const parsed = parseSquireBrokerArgv(argv);
    if (parsed === null) continue;
    const env = readLinuxProcessEnv(pid);
    const version =
      (parsed.entry ? versionFromBrokerEntry(parsed.entry) : null) ??
      env?.TRUSTY_SQUIRE_BROKER_VERSION?.trim() ??
      null;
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
 * - Fails closed if the shared per-user singleton lock directory is inaccessible.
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
