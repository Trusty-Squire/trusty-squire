import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { VERSION } from "../version.js";
import { isPidAlive } from "../bot/profile.js";
import {
  profileDeviceAnchor,
  profileDeviceIdentity,
  profilePathIdentity,
} from "../bot/profile-path.js";
import {
  brokerAccountBindingPath,
  readBrokerAccountBinding,
} from "../bot/broker/account-binding.js";
import {
  brokerSocketPath,
  defaultBrokerSocket,
  liveUnixSocket,
  parseManagedBrokerShow,
  unitProfileDir,
  unitServesProfile,
  type ManagedBrokerUnit,
} from "../bot/broker/discovery.js";
import { readBrokerUnitMarkerSync, writeBrokerUnitMarker } from "../bot/broker/managed-marker.js";
import { sharedMcpSocketPath } from "../bot/broker/mcp-socket-path.js";
import { ensureOnDemandBroker, userServiceManagerAvailable } from "../bot/broker/on-demand.js";
import {
  compareBrokerVersions,
  readBrokerSingletonOwner,
  versionFromBrokerCommand,
} from "../bot/broker/singleton.js";
import { ensureBetterSqlite3NativeBinding } from "../bot/sqlite-native.js";

/** The single canonical OS service name for the machine's broker. */
export const CANONICAL_BROKER_SERVICE_NAME = "trusty-squire-broker";

/** A completed in-profile connect makes its claimed account the profile owner.
 * Publish the marker first so old agent clients stop joining before the
 * runtime starts accepting calls for the new account. */
export async function rebindBrokerProfileAccount(
  profileDir: string,
  accountId: string,
): Promise<void> {
  const marker = readBrokerUnitMarkerSync(profileDir);
  if (marker.kind === "valid") {
    await writeBrokerUnitMarker(profileDir, { ...marker.marker, accountBinding: accountId });
  }
  await mkdir(profileDir, { recursive: true, mode: 0o700 });
  const bindingPath = brokerAccountBindingPath(profileDir);
  const pendingPath = `${bindingPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(pendingPath, JSON.stringify({ version: 1, accountId }), {
      flag: "wx",
      mode: 0o600,
    });
    await rename(pendingPath, bindingPath);
  } finally {
    await rm(pendingPath, { force: true });
  }
}

function run(command: string, args: string[], emptyInventory = false): string {
  try {
    return execFileSync(command, args, {
      encoding: "utf8",
      timeout: 15_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const result = error as {
      status?: number;
      signal?: string | null;
      stdout?: string;
      stderr?: string;
    };
    // systemctl returns 1 for an empty filtered list, including a fresh install.
    if (
      emptyInventory &&
      result.status === 1 &&
      result.signal === null &&
      result.stdout === "" &&
      result.stderr === ""
    )
      return "";
    throw new Error(
      `Broker user service failed (${command} ${args.join(" ")}): ${error instanceof Error ? error.message : String(error)}. A working ${command} user manager is required; no direct broker fallback was attempted`,
    );
  }
}

function tryRun(command: string, args: string[]): void {
  try {
    execFileSync(command, args, {
      encoding: "utf8",
      timeout: 15_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    /* best-effort cleanup */
  }
}

/** npx caches can disappear. Preserve the package and its dependency tree. */
export function durableBrokerEntry(
  binPath = fileURLToPath(new URL("../bin.js", import.meta.url)),
): string {
  if (!/[/\\]_npx[/\\]/.test(binPath)) return binPath;
  const pkgRoot = dirname(dirname(binPath));
  const cacheModules = dirname(dirname(pkgRoot));
  const stableModules = join(homedir(), ".trusty-squire", "broker", VERSION, "node_modules");
  const stableBin = join(stableModules, "@trusty-squire", "mcp", "dist", "bin.js");
  if (existsSync(stableBin)) {
    ensureBetterSqlite3NativeBinding(stableModules);
    return stableBin;
  }
  mkdirSync(dirname(dirname(stableModules)), { recursive: true, mode: 0o700 });
  const staging = mkdtempSync(join(dirname(dirname(stableModules)), ".install-"));
  try {
    linkTree(cacheModules, join(staging, "node_modules"));
    if (!existsSync(join(staging, "node_modules", "@trusty-squire", "mcp", "dist", "bin.js")))
      throw new Error("Could not preserve the broker package outside the npx cache");
    ensureBetterSqlite3NativeBinding(join(staging, "node_modules"));
    renameSync(staging, dirname(stableModules));
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return stableBin;
}

// Hard-link the npx package tree instead of copying it: the durable broker
// copy survives npx cache pruning either way, but linking takes a second
// where copying the full dependency tree took a minute on a busy disk.
function linkTree(source: string, target: string): void {
  mkdirSync(target, { recursive: true });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const from = join(source, entry.name);
    const to = join(target, entry.name);
    if (entry.isSymbolicLink()) symlinkSync(readlinkSync(from), to);
    else if (entry.isDirectory()) linkTree(from, to);
    else {
      try {
        linkSync(from, to);
      } catch (error) {
        // A hard link cannot cross filesystems; that file is copied.
        if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
        copyFileSync(from, to);
      }
    }
  }
}

// Remove durable broker copies that no broker unit points at and no running
// process uses. A broker keeps running the copy it started from until
// restarted, so running processes count as in use.
function pruneUnusedBrokerVersions(home: string): void {
  const root = join(home, ".trusty-squire", "broker");
  const inUse = new Set<string>([VERSION]);
  const versionRefs = /\.trusty-squire\/broker\/([^/"<\s]+)\/node_modules/g;
  const running = execFileSync("ps", ["-eo", "args"], { encoding: "utf8" });
  for (const match of running.matchAll(versionRefs)) inUse.add(match[1]!);
  const registrations = [
    join(process.env.XDG_CONFIG_HOME ?? join(home, ".config"), "systemd", "user"),
    join(home, "Library", "LaunchAgents"),
  ];
  for (const dir of registrations) {
    const names = existsSync(dir) ? readdirSync(dir) : [];
    for (const name of names) {
      if (!/^(trusty-squire-broker.*\.service|ai\.trustysquire\..*\.plist)$/.test(name)) continue;
      const text = readFileSync(join(dir, name), "utf8");
      for (const match of text.matchAll(versionRefs)) inUse.add(match[1]!);
    }
  }
  for (const name of existsSync(root) ? readdirSync(root) : []) {
    if (name.startsWith(".") || inUse.has(name)) continue;
    if (!lstatSync(join(root, name)).isDirectory()) continue;
    rmSync(join(root, name), { recursive: true, force: true });
  }
}

/** One canonical broker service name per machine. */
export function brokerServiceName(_profileDir?: string, _home = homedir()): string {
  return CANONICAL_BROKER_SERVICE_NAME;
}

export interface BrokerServiceConfig {
  name: string;
  node: string;
  entry: string;
  environment: Record<string, string>;
}

const INSTALLER_OWNER = "Managed by @trusty-squire/mcp connect";

function systemdQuote(value: string): string {
  return (
    '"' +
    value
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/%/g, "%%")
      .replace(/\n/g, "\\n")
      .replace(/\r/g, "\\r") +
    '"'
  );
}

function unescapeSystemdQuoted(raw: string): string {
  return raw.replace(/\\(.)/g, (_match, ch: string) =>
    ch === "n" ? "\n" : ch === "r" ? "\r" : ch,
  );
}

export function renderSystemdBroker(config: BrokerServiceConfig): string {
  return `# ${INSTALLER_OWNER}\n[Unit]\nDescription=Trusty Squire browser broker\nStartLimitIntervalSec=60\nStartLimitBurst=6\n\n[Service]\nType=simple\nExecStart=${systemdQuote(config.node).replace(/\$/g, () => "$$")} ${systemdQuote(config.entry).replace(/\$/g, () => "$$")} broker\n${Object.entries(
    config.environment,
  )
    .map(([key, value]) => `Environment=${systemdQuote(`${key}=${value}`)}`)
    .join(
      "\n",
    )}\nRestart=on-failure\nRestartSec=5\nKillSignal=SIGINT\nKillMode=mixed\nTimeoutStopSec=30\n\n[Install]\nWantedBy=default.target\n`;
}

function xml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function unescapeXml(value: string): string {
  return value
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&");
}

export function renderLaunchdBroker(config: BrokerServiceConfig): string {
  const home = config.environment.HOME!;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!-- ${INSTALLER_OWNER} -->\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n<key>Label</key><string>ai.trustysquire.${xml(config.name)}</string>\n<key>ProgramArguments</key><array>${[config.node, config.entry, "broker"].map((arg) => `<string>${xml(arg)}</string>`).join("")}</array>\n<key>EnvironmentVariables</key><dict>${Object.entries(
    config.environment,
  )
    .map(([key, value]) => `<key>${xml(key)}</key><string>${xml(value)}</string>`)
    .join(
      "",
    )}</dict>\n<key>RunAtLoad</key><true/>\n<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>\n<key>ThrottleInterval</key><integer>5</integer>\n<key>ExitTimeOut</key><integer>30</integer>\n<key>StandardOutPath</key><string>${xml(join(home, ".trusty-squire", `${config.name}.log`))}</string>\n<key>StandardErrorPath</key><string>${xml(join(home, ".trusty-squire", `${config.name}.log`))}</string>\n</dict></plist>\n`;
}

function parseSystemdEnvFromFile(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("Environment=")) continue;
    const raw = trimmed.slice("Environment=".length).trim();
    const unquoted =
      raw.startsWith('"') && raw.endsWith('"') ? unescapeSystemdQuoted(raw.slice(1, -1)) : raw;
    const eq = unquoted.indexOf("=");
    if (eq > 0) env[unquoted.slice(0, eq)] = unquoted.slice(eq + 1);
  }
  return env;
}

function parseLaunchdEnvFromFile(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  const block = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(text)?.[1];
  if (!block) return env;
  for (const match of block.matchAll(/<key>([^<]+)<\/key>\s*<string>([^<]*)<\/string>/g)) {
    env[unescapeXml(match[1]!)] = unescapeXml(match[2]!);
  }
  return env;
}

function parseLaunchdProgramArguments(text: string): string[] {
  const block = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text)?.[1];
  if (!block) return [];
  return [...block.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => unescapeXml(m[1]!));
}

function detectConfiguredUnitVersion(
  text: string | null,
  platform: NodeJS.Platform,
  unit?: ManagedBrokerUnit,
): string | null {
  const unitEnvVersion = unit?.environment.TRUSTY_SQUIRE_BROKER_VERSION?.trim();
  if (unitEnvVersion) return unitEnvVersion;
  if (text !== null) {
    const fileEnv =
      platform === "linux" ? parseSystemdEnvFromFile(text) : parseLaunchdEnvFromFile(text);
    const fileVersion = fileEnv.TRUSTY_SQUIRE_BROKER_VERSION?.trim();
    if (fileVersion) return fileVersion;
  }
  if (unit?.execStart) {
    const fromExec = versionFromBrokerCommand(unit.execStart);
    if (fromExec !== null) return fromExec;
  }
  if (text !== null) {
    if (platform === "linux") {
      const execLine = /^ExecStart=(.+)$/m.exec(text)?.[1];
      if (execLine) {
        const fromFileExec = versionFromBrokerCommand(execLine.replace(/\$\$/g, "$"));
        if (fromFileExec !== null) return fromFileExec;
      }
    } else {
      const args = parseLaunchdProgramArguments(text);
      const fromArgs = versionFromBrokerCommand(args.join(" "));
      if (fromArgs !== null) return fromArgs;
    }
  }
  return null;
}

function detectRunningLinuxBrokerInfo(unit: ManagedBrokerUnit): {
  version: string | null;
  entry: string | null;
} {
  let version: string | null = null;
  let entry: string | null = null;
  if (unit.mainPid !== undefined && unit.mainPid > 0) {
    try {
      const envEntries = readFileSync(`/proc/${unit.mainPid}/environ`, "utf8").split("\0");
      const envVer = envEntries
        .find((e) => e.startsWith("TRUSTY_SQUIRE_BROKER_VERSION="))
        ?.slice("TRUSTY_SQUIRE_BROKER_VERSION=".length)
        .trim();
      if (envVer) version = envVer;
    } catch {
      /* proc environ unreadable */
    }
    try {
      const cmdline = readFileSync(`/proc/${unit.mainPid}/cmdline`, "utf8").split("\0");
      const script = cmdline.find((arg) => /(?:^|[/\\])bin\.(?:js|ts)$/.test(arg));
      if (script) entry = script;
      if (version === null) version = versionFromBrokerCommand(cmdline.join(" "));
    } catch {
      /* proc cmdline unreadable */
    }
  }
  const owner = readBrokerSingletonOwner();
  if (
    owner !== null &&
    ((unit.mainPid !== undefined && owner.pid === unit.mainPid) ||
      (unit.mainPid === undefined && owner.managedByService && isPidAlive(owner.pid)))
  ) {
    if (version === null) version = owner.version;
    if (entry === null && owner.entry) entry = owner.entry;
  }
  return { version, entry };
}

function execStartBrokerEntry(execStart: string): string | null {
  const listed = /argv\[\]=([^;]*)/.exec(execStart)?.[1] ?? "";
  const tokens = listed.trim().split(/\s+/).filter(Boolean);
  return tokens.find((token) => /(?:^|[/\\])bin\.(?:js|ts)$/.test(token)) ?? null;
}

function isRunningLinuxBrokerStale(
  unit: ManagedBrokerUnit | undefined,
  desiredEntry: string,
): boolean {
  if (unit === undefined) return false;
  if (unit.needDaemonReload === true) return true;
  const live = detectRunningLinuxBrokerInfo(unit);
  if (live.version !== null && compareBrokerVersions(VERSION, live.version) > 0) return true;
  if (live.entry !== null && desiredEntry.length > 0 && live.entry !== desiredEntry) return true;
  const shownEntry = execStartBrokerEntry(unit.execStart);
  if (shownEntry !== null && desiredEntry.length > 0 && shownEntry !== desiredEntry) return true;
  return false;
}

function isStaleLinuxBrokerUnitId(id: string): boolean {
  return (
    /^trusty-squire-broker.+\.service$/.test(id) &&
    id !== `${CANONICAL_BROKER_SERVICE_NAME}.service` &&
    !id.includes("@.")
  );
}

function isPathWithin(candidate: string, root: string): boolean {
  const resolvedCandidate = resolve(candidate);
  const resolvedRoot = resolve(root);
  return resolvedCandidate === resolvedRoot || resolvedCandidate.startsWith(`${resolvedRoot}/`);
}

async function cleanupStaleLinuxBrokerUnits(
  units: readonly ManagedBrokerUnit[],
  registered: readonly string[],
  systemdUserDir: string,
  home: string,
): Promise<boolean> {
  const staleIds = new Set<string>();
  const fragmentPaths = new Map<string, string>();
  for (const unit of units) {
    if (isStaleLinuxBrokerUnitId(unit.id)) {
      staleIds.add(unit.id);
      if (unit.fragmentPath) fragmentPaths.set(unit.id, unit.fragmentPath);
    }
  }
  for (const id of registered) {
    if (isStaleLinuxBrokerUnitId(id)) staleIds.add(id);
  }
  if (existsSync(systemdUserDir)) {
    for (const file of readdirSync(systemdUserDir)) {
      if (isStaleLinuxBrokerUnitId(file)) staleIds.add(file);
    }
  }
  if (staleIds.size === 0) return false;
  const xdgConfigHome = process.env.XDG_CONFIG_HOME ?? join(home, ".config");
  for (const staleId of staleIds) {
    tryRun("systemctl", ["--user", "disable", "--now", staleId]);
    tryRun("systemctl", ["--user", "stop", staleId]);
    tryRun("systemctl", ["--user", "reset-failed", staleId]);
    await rm(join(systemdUserDir, staleId), { force: true });
    await rm(join(systemdUserDir, "default.target.wants", staleId), { force: true });
    const frag = fragmentPaths.get(staleId);
    if (
      frag &&
      frag.endsWith(".service") &&
      (isPathWithin(frag, systemdUserDir) ||
        isPathWithin(frag, xdgConfigHome) ||
        isPathWithin(frag, home))
    ) {
      await rm(frag, { force: true });
    }
  }
  return true;
}

async function cleanupStaleLaunchdBrokerUnits(
  launchAgentsDir: string,
  domain: string,
): Promise<boolean> {
  if (!existsSync(launchAgentsDir)) return false;
  const canonicalFile = `ai.trustysquire.${CANONICAL_BROKER_SERVICE_NAME}.plist`;
  let removed = false;
  for (const file of readdirSync(launchAgentsDir)) {
    if (!/^ai\.trustysquire\.trusty-squire-broker.+\.plist$/.test(file) || file === canonicalFile)
      continue;
    const label = file.replace(/\.plist$/, "");
    tryRun("launchctl", ["bootout", `${domain}/${label}`]);
    await rm(join(launchAgentsDir, file), { force: true });
    removed = true;
  }
  return removed;
}

async function waitForPidExit(pid: number, timeoutMs = 5_000): Promise<void> {
  if (pid <= 0 || pid === process.pid) return;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function waitForBrokerListeners(socket: string, profile: string, name: string): Promise<void> {
  const home = homedir();
  const deadline = Date.now() + 10_000;
  let delay = 100;
  do {
    if ((await liveUnixSocket(socket)) && (await liveUnixSocket(sharedMcpSocketPath(home, profile))))
      return;
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(delay, Math.max(0, deadline - Date.now()))),
    );
    delay = Math.min(delay * 2, 1_000);
  } while (Date.now() < deadline);
  throw new Error(
    `Broker not running after user service startup (${name}); inspect the service manager logs. No client broker fallback was attempted`,
  );
}

/** Register/start through the OS manager, restart on upgrade, clean up stale
 * units, then independently read both listeners. */
export async function installBrokerService(profileDir: string): Promise<void> {
  const home = homedir();
  const profile = profilePathIdentity(profileDir);
  const anchor = profileDeviceAnchor(profile);
  if (anchor === null) throw new Error("Cannot determine the broker profile identity");
  const marker = readBrokerUnitMarkerSync(profile);
  if (marker.kind === "invalid")
    throw new Error("Invalid broker service marker; repair it before installing the service");
  if (
    marker.kind === "valid" &&
    (marker.marker.profile.dev !== anchor.dev ||
      marker.marker.profile.ino !== anchor.ino ||
      marker.marker.profile.name !== anchor.name)
  )
    throw new Error("Broker service marker belongs to another profile");
  if (!userServiceManagerAvailable()) {
    if (marker.kind === "valid") {
      await waitForBrokerListeners(marker.marker.socket, profile, "on-demand");
      return;
    }
    const sockets = {
      wire: brokerSocketPath(profile),
      mcp: sharedMcpSocketPath(home, profile),
    };
    const runningOwner = readBrokerSingletonOwner();
    if (runningOwner !== null && compareBrokerVersions(VERSION, runningOwner.version) > 0) {
      await ensureOnDemandBroker(profile, sockets, { replaceIfOlder: true });
    } else {
      await ensureOnDemandBroker(profile, sockets);
    }
    return;
  }
  if (process.platform !== "linux" && process.platform !== "darwin")
    throw new Error(
      "Broker user services require Linux systemd or macOS launchd; no broker was started",
    );
  const name = CANONICAL_BROKER_SERVICE_NAME;
  const canonicalUnitId = `${name}.service`;
  let socket = marker.kind === "valid" ? marker.marker.socket : defaultBrokerSocket(profile);
  let existing = false;
  let active = false;
  let canonicalUnit: ManagedBrokerUnit | undefined;
  let removedStaleUnits = false;
  const systemdUserDir = join(
    process.env.XDG_CONFIG_HOME ?? join(home, ".config"),
    "systemd",
    "user",
  );
  const launchAgentsDir = join(home, "Library", "LaunchAgents");

  if (process.platform === "linux") {
    const units = parseManagedBrokerShow(
      run("systemctl", [
        "--user",
        "show",
        "--type=service",
        "--all",
        "--no-pager",
        "-p",
        "Id",
        "-p",
        "ActiveState",
        "-p",
        "Environment",
        "-p",
        "ExecStart",
        "-p",
        "MainPID",
        "-p",
        "NeedDaemonReload",
        "-p",
        "FragmentPath",
      ]),
    );
    // Inactive units can be unloaded from the manager's live inventory.
    const registered = run(
      "systemctl",
      ["--user", "list-unit-files", "trusty-squire-broker*.service", "--no-legend", "--no-pager"],
      true,
    )
      .split("\n")
      .map((line) => line.trim().split(/\s+/)[0] ?? "")
      .filter((id) => /^trusty-squire-broker\S*\.service$/.test(id) && !id.includes("@."));
    if (registered.length) {
      const loaded = parseManagedBrokerShow(
        run("systemctl", [
          "--user",
          "show",
          ...registered,
          "--no-pager",
          "-p",
          "Id",
          "-p",
          "ActiveState",
          "-p",
          "Environment",
          "-p",
          "ExecStart",
          "-p",
          "MainPID",
          "-p",
          "NeedDaemonReload",
          "-p",
          "FragmentPath",
        ]),
      );
      for (const unit of loaded) if (!units.some((prior) => prior.id === unit.id)) units.push(unit);
    }

    canonicalUnit = units.find((unit) => unit.id === canonicalUnitId);
    if (canonicalUnit) {
      const canonicalActive = ["active", "activating", "reloading"].includes(
        canonicalUnit.activeState,
      );
      const canonicalServesThisProfile = unitServesProfile(canonicalUnit, profile);
      if (!canonicalServesThisProfile) {
        const existingProfile = unitProfileDir(canonicalUnit);
        if (canonicalActive || existsSync(existingProfile)) {
          throw new Error(
            `Broker user service (${canonicalUnitId}) already serves ${existingProfile}; only one broker may run on this machine`,
          );
        }
      } else {
        socket = canonicalUnit.environment.TRUSTY_SQUIRE_BROKER_SOCKET?.trim() || socket;
        existing = true;
        active = canonicalActive;
      }
    } else {
      // If a legacy per-config-dir unit previously served this profile, inherit its socket
      // before removing stale non-canonical units.
      const legacyMatch = units.find(
        (unit) => isStaleLinuxBrokerUnitId(unit.id) && unitServesProfile(unit, profile),
      );
      if (legacyMatch?.environment.TRUSTY_SQUIRE_BROKER_SOCKET?.trim()) {
        socket = legacyMatch.environment.TRUSTY_SQUIRE_BROKER_SOCKET.trim();
      }
    }

    removedStaleUnits = await cleanupStaleLinuxBrokerUnits(units, registered, systemdUserDir, home);
  }

  const registration =
    process.platform === "linux"
      ? join(systemdUserDir, canonicalUnitId)
      : join(launchAgentsDir, `ai.trustysquire.${name}.plist`);
  const prior = await readFile(registration, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });

  if (process.platform === "darwin" && prior !== null) {
    const priorEnv = parseLaunchdEnvFromFile(prior);
    const priorProfile =
      priorEnv.TRUSTY_SQUIRE_PROFILE_DIR?.trim() ||
      (priorEnv.HOME ? join(priorEnv.HOME, ".trusty-squire", "chrome-profile") : null);
    if (
      priorProfile &&
      profileDeviceIdentity(priorProfile) !== profileDeviceIdentity(profile) &&
      existsSync(priorProfile)
    ) {
      throw new Error(
        `Broker user service (ai.trustysquire.${name}) already serves ${priorProfile}; only one broker may run on this machine`,
      );
    }
    if (priorEnv.TRUSTY_SQUIRE_BROKER_SOCKET?.trim()) {
      socket = priorEnv.TRUSTY_SQUIRE_BROKER_SOCKET.trim();
    }
  }

  await mkdir(dirname(socket), { recursive: true, mode: 0o700 });
  await mkdir(join(home, ".trusty-squire"), { recursive: true, mode: 0o700 });
  const environment: Record<string, string> = {
    HOME: home,
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    TRUSTY_SQUIRE_PROFILE_DIR: profile,
    TRUSTY_SQUIRE_BROKER_SOCKET: socket,
    TRUSTY_SQUIRE_BROKER_UNIT: "1",
    TRUSTY_SQUIRE_BROKER_VERSION: VERSION,
  };
  for (const key of [
    "DISPLAY",
    "XAUTHORITY",
    "WAYLAND_DISPLAY",
    "XDG_RUNTIME_DIR",
    "XDG_CONFIG_HOME",
    "PLAYWRIGHT_BROWSERS_PATH",
    "TRUSTY_SQUIRE_API_BASE",
    "ADAPTER_REGISTRY_URL",
  ]) {
    const value = process.env[key];
    if (value !== undefined) environment[key] = value;
  }
  const owned = prior?.includes(INSTALLER_OWNER) ?? false;
  const external = (existing || prior !== null) && !owned;

  // Never downgrade an already-installed newer broker to an older version.
  const configuredVersion = detectConfiguredUnitVersion(prior, process.platform, canonicalUnit);
  const runningLinuxInfo =
    process.platform === "linux" && active && canonicalUnit
      ? detectRunningLinuxBrokerInfo(canonicalUnit)
      : null;
  let newestExistingVersion = configuredVersion;
  if (
    runningLinuxInfo?.version &&
    (newestExistingVersion === null ||
      compareBrokerVersions(runningLinuxInfo.version, newestExistingVersion) > 0)
  ) {
    newestExistingVersion = runningLinuxInfo.version;
  }
  const downgradeBlocked =
    !external &&
    newestExistingVersion !== null &&
    compareBrokerVersions(VERSION, newestExistingVersion) < 0;

  const config: BrokerServiceConfig = {
    name,
    node: realpathSync(process.execPath),
    entry: external || downgradeBlocked ? "" : durableBrokerEntry(),
    environment,
  };
  await writeBrokerUnitMarker(profile, {
    version: 1,
    socket,
    profile: anchor,
    accountBinding: await readBrokerAccountBinding(profile),
  });

  if (process.platform === "linux") {
    const rendered = external || downgradeBlocked ? prior : renderSystemdBroker(config);
    const changed = !external && !downgradeBlocked && rendered !== prior;
    if (changed) {
      await mkdir(dirname(registration), { recursive: true, mode: 0o700 });
      await writeFile(registration, rendered!, {
        mode: 0o600,
      });
    }
    if (changed || removedStaleUnits || canonicalUnit?.needDaemonReload === true) {
      run("systemctl", ["--user", "daemon-reload"]);
    }
    const needsRestart =
      active &&
      !external &&
      !downgradeBlocked &&
      (changed || isRunningLinuxBrokerStale(canonicalUnit, config.entry));
    if (!active) {
      run("systemctl", ["--user", "enable", "--now", canonicalUnitId]);
    } else if (needsRestart) {
      run("systemctl", ["--user", "restart", canonicalUnitId]);
    }
  } else {
    const domain = `gui/${process.getuid?.()}`;
    const target = `${domain}/ai.trustysquire.${name}`;
    await cleanupStaleLaunchdBrokerUnits(launchAgentsDir, domain);
    let loaded = false;
    let loadedPid: number | null = null;
    try {
      const printOut = execFileSync("launchctl", ["print", target], {
        encoding: "utf8",
        timeout: 5_000,
        stdio: ["ignore", "pipe", "ignore"],
      });
      loaded = true;
      const pidMatch = /\bpid = (\d+)/.exec(printOut ?? "");
      if (pidMatch?.[1]) loadedPid = Number(pidMatch[1]);
    } catch {
      /* bootstrap reports manager errors */
    }
    const runningOwner = readBrokerSingletonOwner();
    const runningDarwinVersion =
      loaded &&
      runningOwner !== null &&
      ((loadedPid !== null && runningOwner.pid === loadedPid) ||
        (loadedPid === null && runningOwner.managedByService && isPidAlive(runningOwner.pid)))
        ? runningOwner.version
        : null;
    const darwinDowngradeBlocked =
      downgradeBlocked ||
      (!external &&
        runningDarwinVersion !== null &&
        compareBrokerVersions(VERSION, runningDarwinVersion) < 0);
    const rendered = external || darwinDowngradeBlocked ? prior : renderLaunchdBroker(config);
    const changed = !external && !darwinDowngradeBlocked && rendered !== prior;
    if (changed) {
      await mkdir(dirname(registration), { recursive: true, mode: 0o700 });
      await writeFile(registration, rendered!, { mode: 0o600 });
    }
    const runningDarwinStale =
      loaded &&
      !external &&
      !darwinDowngradeBlocked &&
      runningDarwinVersion !== null &&
      compareBrokerVersions(VERSION, runningDarwinVersion) > 0;
    const needsRestart = loaded && !external && !darwinDowngradeBlocked && (changed || runningDarwinStale);
    if (needsRestart) {
      try {
        run("launchctl", ["bootout", target]);
      } catch (error) {
        if (!/Could not find service|No such process/i.test(String(error))) throw error;
      }
      if (loadedPid !== null) await waitForPidExit(loadedPid);
      loaded = false;
    }
    if (!loaded) {
      const deadline = Date.now() + 10_000;
      for (;;) {
        try {
          run("launchctl", ["bootstrap", domain, registration]);
          break;
        } catch (error) {
          if (Date.now() >= deadline || !String(error).includes("Bootstrap failed: 5:"))
            throw error;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
    }
    if (
      !loaded ||
      needsRestart ||
      !(await liveUnixSocket(socket)) ||
      !(await liveUnixSocket(sharedMcpSocketPath(home, profile)))
    ) {
      run("launchctl", ["enable", target]);
      run("launchctl", ["kickstart", target]);
    }
  }
  await waitForBrokerListeners(socket, profile, name);
  pruneUnusedBrokerVersions(home);
}
