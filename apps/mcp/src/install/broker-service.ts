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
  probeBrokerServingVersion,
  unitProfileDir,
  unitServesProfile,
  type ManagedBrokerUnit,
} from "../bot/broker/discovery.js";
import { readBrokerUnitMarkerSync, writeBrokerUnitMarker } from "../bot/broker/managed-marker.js";
import { sharedMcpSocketPath } from "../bot/broker/mcp-socket-path.js";
import { ensureOnDemandBroker, userServiceManagerAvailable } from "../bot/broker/on-demand.js";
import {
  acquireBrokerInstallLock,
  compareBrokerVersions,
  extractBrokerEntryFromCommand,
  readBrokerSingletonOwner,
  readLinuxProcessEnv,
  readProcessCommand,
  versionFromBrokerCommand,
  versionFromBrokerEntry,
} from "../bot/broker/singleton.js";
import { ensureBetterSqlite3NativeBinding } from "../bot/sqlite-native.js";

/** The single canonical OS service name for this user's broker. */
export const CANONICAL_BROKER_SERVICE_NAME = "trusty-squire-broker";
const CANONICAL_LAUNCHD_LABEL = `ai.trustysquire.${CANONICAL_BROKER_SERVICE_NAME}`;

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

function isBenignUnitAbsenceError(error: unknown): boolean {
  const result = error as { status?: number; stderr?: string; message?: string };
  const text = `${result.stderr ?? ""}\n${result.message ?? String(error)}`;
  return (
    /not loaded|not found|does not exist|no such file|could not find service|no such process|unit .* could not be found/i.test(
      text,
    ) || result.status === 5
  );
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

/** One canonical broker service name per OS user. */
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

function parseSystemdExecTokens(text: string): string[] {
  const execLine = /^ExecStart=(.+)$/m.exec(text)?.[1]?.replace(/\$\$/g, "$") ?? "";
  const parts = execLine.match(/(?:[^\s"\\]|\\.|"(?:[^"\\]|\\.)*")+/g) ?? [];
  return parts.map((raw) =>
    raw.startsWith('"') && raw.endsWith('"') ? unescapeSystemdQuoted(raw.slice(1, -1)) : raw,
  );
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

function execStartTokensFromShow(execStart: string): string[] {
  const listed = /argv\[\]=([^;]*)/.exec(execStart)?.[1] ?? "";
  return listed.trim().split(/\s+/).filter(Boolean);
}

interface DiscoveredBrokerCandidate {
  id: string;
  canonical: boolean;
  active: boolean;
  pid: number | null;
  version: string | null;
  liveVersion: string | null;
  node: string | null;
  entry: string | null;
  liveEntry: string | null;
  environment: Record<string, string>;
  filePath: string | null;
  fileText: string | null;
  owned: boolean;
  needDaemonReload: boolean;
}

function inspectLivePid(pid: number | null): { version: string | null; entry: string | null } {
  let version: string | null = null;
  let entry: string | null = null;
  if (pid !== null && pid > 0) {
    const linuxEnv = readLinuxProcessEnv(pid);
    const envVer = linuxEnv?.TRUSTY_SQUIRE_BROKER_VERSION?.trim();
    if (envVer) version = envVer;
    const cmd = readProcessCommand(pid);
    if (cmd) {
      entry = extractBrokerEntryFromCommand(cmd);
      if (version === null) version = versionFromBrokerCommand(cmd);
    }
  }
  const owner = readBrokerSingletonOwner();
  if (
    owner !== null &&
    ((pid !== null && owner.pid === pid) ||
      (pid === null && owner.managedByService && isPidAlive(owner.pid)))
  ) {
    if (version === null) version = owner.version;
    if (entry === null && owner.entry) entry = owner.entry;
  }
  return { version, entry };
}

function readFileSafe(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function isStaleLinuxBrokerUnitId(id: string): boolean {
  return (
    /^trusty-squire-broker.+\.service$/.test(id) &&
    id !== `${CANONICAL_BROKER_SERVICE_NAME}.service` &&
    !id.includes("@.")
  );
}

function isStaleLaunchdBrokerLabel(label: string): boolean {
  return /^ai\.trustysquire\.trusty-squire-broker.+/.test(label) && label !== CANONICAL_LAUNCHD_LABEL;
}

function isPathWithin(candidate: string, root: string): boolean {
  const resolvedCandidate = resolve(candidate);
  const resolvedRoot = resolve(root);
  return resolvedCandidate === resolvedRoot || resolvedCandidate.startsWith(`${resolvedRoot}/`);
}

function parseLaunchctlPrint(output: string): {
  pid: number | null;
  plistPath: string | null;
  program: string | null;
  arguments: string[];
} {
  const pidMatch = /\bpid = (\d+)/.exec(output);
  const pid = pidMatch?.[1] ? Number(pidMatch[1]) : null;
  const pathMatch = /^\s*path = (.+)$/m.exec(output);
  const plistPath = pathMatch?.[1]?.trim() || null;
  const programMatch = /^\s*program = (.+)$/m.exec(output);
  const program = programMatch?.[1]?.trim() || null;
  const argsBlock = /arguments = \{([\s\S]*?)\}/.exec(output)?.[1] ?? "";
  const args = argsBlock
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return { pid, plistPath, program, arguments: args };
}

function probeLaunchdJob(target: string): ReturnType<typeof parseLaunchctlPrint> | null {
  try {
    const out = execFileSync("launchctl", ["print", target], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return parseLaunchctlPrint(out ?? "");
  } catch {
    return null;
  }
}

function listLoadedLaunchdBrokerLabels(): string[] {
  const out = run("launchctl", ["list"]);
  const labels = new Set<string>();
  for (const line of out.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const cols = trimmed.split(/\s+/);
    const label = cols[cols.length - 1] ?? "";
    if (
      label === CANONICAL_LAUNCHD_LABEL ||
      /^ai\.trustysquire\.trusty-squire-broker.+/.test(label)
    ) {
      labels.add(label);
    }
  }
  return [...labels];
}

function inspectLinuxCandidate(
  id: string,
  unit: ManagedBrokerUnit | undefined,
  systemdUserDir: string,
): DiscoveredBrokerCandidate {
  const defaultPath = join(systemdUserDir, id);
  const filePath = existsSync(defaultPath)
    ? defaultPath
    : unit?.fragmentPath && existsSync(unit.fragmentPath)
      ? unit.fragmentPath
      : existsSync(defaultPath)
        ? defaultPath
        : null;
  const fileText = filePath ? readFileSafe(filePath) : null;
  const fileEnv = fileText ? parseSystemdEnvFromFile(fileText) : {};
  const environment = { ...fileEnv, ...(unit?.environment ?? {}) };
  const fileTokens = fileText ? parseSystemdExecTokens(fileText) : [];
  const showTokens = unit?.execStart ? execStartTokensFromShow(unit.execStart) : [];
  const tokens = fileTokens.length > 0 ? fileTokens : showTokens;
  const node = tokens[0] ?? null;
  const entry =
    tokens.find((t) => /(?:^|[/\\])(?:bin\.(?:js|ts)|daemon\.(?:js|ts))$/.test(t)) ??
    extractBrokerEntryFromCommand(unit?.execStart ?? "");
  const active =
    unit !== undefined && ["active", "activating", "reloading"].includes(unit.activeState);
  const pid = active && unit.mainPid !== undefined && unit.mainPid > 0 ? unit.mainPid : null;
  const live = active ? inspectLivePid(pid) : { version: null, entry: null };
  const configuredVersion =
    environment.TRUSTY_SQUIRE_BROKER_VERSION?.trim() ||
    (entry ? versionFromBrokerEntry(entry) : null) ||
    (unit?.execStart ? versionFromBrokerCommand(unit.execStart) : null);
  let version = configuredVersion;
  if (
    live.version !== null &&
    (version === null || compareBrokerVersions(live.version, version) > 0)
  ) {
    version = live.version;
  }
  return {
    id,
    canonical: id === `${CANONICAL_BROKER_SERVICE_NAME}.service`,
    active,
    pid,
    version,
    liveVersion: live.version,
    node,
    entry,
    liveEntry: live.entry,
    environment,
    filePath,
    fileText,
    owned: fileText?.includes(INSTALLER_OWNER) ?? false,
    needDaemonReload: unit?.needDaemonReload === true,
  };
}

function inspectLaunchdCandidate(
  label: string,
  domain: string,
  launchAgentsDir: string,
): DiscoveredBrokerCandidate {
  const defaultPath = join(launchAgentsDir, `${label}.plist`);
  const printed = probeLaunchdJob(`${domain}/${label}`);
  const filePath = existsSync(defaultPath)
    ? defaultPath
    : printed?.plistPath && existsSync(printed.plistPath)
      ? printed.plistPath
      : null;
  const fileText = filePath ? readFileSafe(filePath) : null;
  const environment = fileText ? parseLaunchdEnvFromFile(fileText) : {};
  const fileArgs = fileText ? parseLaunchdProgramArguments(fileText) : [];
  const args = fileArgs.length > 0 ? fileArgs : (printed?.arguments ?? []);
  const node = args[0] ?? printed?.program ?? null;
  const entry =
    args.find((t) => /(?:^|[/\\])(?:bin\.(?:js|ts)|daemon\.(?:js|ts))$/.test(t)) ??
    extractBrokerEntryFromCommand(args.join(" "));
  const active = printed !== null;
  const pid = printed?.pid ?? null;
  const live = active ? inspectLivePid(pid) : { version: null, entry: null };
  const configuredVersion =
    environment.TRUSTY_SQUIRE_BROKER_VERSION?.trim() ||
    (entry ? versionFromBrokerEntry(entry) : null) ||
    versionFromBrokerCommand(args.join(" "));
  let version = configuredVersion;
  if (
    live.version !== null &&
    (version === null || compareBrokerVersions(live.version, version) > 0)
  ) {
    version = live.version;
  }
  return {
    id: label,
    canonical: label === CANONICAL_LAUNCHD_LABEL,
    active,
    pid,
    version,
    liveVersion: live.version,
    node,
    entry,
    liveEntry: live.entry,
    environment,
    filePath: filePath ?? printed?.plistPath ?? null,
    fileText,
    owned: fileText?.includes(INSTALLER_OWNER) ?? false,
    needDaemonReload: false,
  };
}

interface WinningBrokerTarget {
  version: string;
  node: string;
  entry: string;
  source: "installer" | "canonical" | "promoted_stale";
}

function selectNewestBrokerTarget(
  canonical: DiscoveredBrokerCandidate | undefined,
  staleCandidates: readonly DiscoveredBrokerCandidate[],
): WinningBrokerTarget {
  let winner: WinningBrokerTarget = {
    version: VERSION,
    node: realpathSync(process.execPath),
    entry: "",
    source: "installer",
  };

  const consider = (
    candidate: DiscoveredBrokerCandidate,
    source: "canonical" | "promoted_stale",
  ) => {
    if (candidate.version === null) return;
    if (compareBrokerVersions(candidate.version, winner.version) <= 0) return;
    const candidateEntry = candidate.entry ?? candidate.liveEntry;
    if (source === "promoted_stale") {
      // Only promote a stale unit's binary if its entrypoint is actually present on disk.
      if (!candidateEntry || !existsSync(candidateEntry)) return;
    }
    winner = {
      version: candidate.version,
      node: candidate.node && existsSync(candidate.node) ? candidate.node : realpathSync(process.execPath),
      entry: candidateEntry ?? "",
      source,
    };
  };

  if (canonical) consider(canonical, "canonical");
  for (const stale of staleCandidates) consider(stale, "promoted_stale");

  if (winner.source === "installer") {
    winner.entry = durableBrokerEntry();
  }
  return winner;
}

async function waitForPidExit(pid: number, timeoutMs = 5_000): Promise<void> {
  if (pid <= 0 || pid === process.pid) return;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function cleanupAndVerifyStaleLinuxUnits(
  staleCandidates: readonly DiscoveredBrokerCandidate[],
  systemdUserDir: string,
  home: string,
): Promise<boolean> {
  if (staleCandidates.length === 0) return false;
  const xdgConfigHome = process.env.XDG_CONFIG_HOME ?? join(home, ".config");
  for (const stale of staleCandidates) {
    for (const args of [
      ["--user", "disable", "--now", stale.id],
      ["--user", "stop", stale.id],
    ]) {
      try {
        execFileSync("systemctl", args, {
          encoding: "utf8",
          timeout: 15_000,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (error) {
        if (!isBenignUnitAbsenceError(error)) {
          throw new Error(
            `Failed to stop/disable stale broker unit ${stale.id}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }
    try {
      execFileSync("systemctl", ["--user", "reset-failed", stale.id], {
        encoding: "utf8",
        timeout: 15_000,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      if (!isBenignUnitAbsenceError(error)) {
        /* reset-failed is best-effort for units that were not failed */
      }
    }
    await rm(join(systemdUserDir, stale.id), { force: true });
    await rm(join(systemdUserDir, "default.target.wants", stale.id), { force: true });
    if (
      stale.filePath &&
      stale.filePath.endsWith(".service") &&
      (isPathWithin(stale.filePath, systemdUserDir) ||
        isPathWithin(stale.filePath, xdgConfigHome) ||
        isPathWithin(stale.filePath, home))
    ) {
      await rm(stale.filePath, { force: true });
    }
  }
  run("systemctl", ["--user", "daemon-reload"]);
  // Verify every stale unit has actually stopped and its unit file is removed.
  for (const stale of staleCandidates) {
    const unitFile = join(systemdUserDir, stale.id);
    if (existsSync(unitFile)) {
      throw new Error(`Stale broker unit file still exists after cleanup: ${unitFile}`);
    }
    const deadline = Date.now() + 3_000;
    let postShow: ManagedBrokerUnit | undefined;
    for (;;) {
      postShow = parseManagedBrokerShow(
        run("systemctl", [
          "--user",
          "show",
          stale.id,
          "--no-pager",
          "-p",
          "Id",
          "-p",
          "ActiveState",
          "-p",
          "MainPID",
        ]),
      ).find((u) => u.id === stale.id);
      const stillRunning =
        postShow !== undefined &&
        (["active", "activating", "reloading", "deactivating"].includes(postShow.activeState) ||
          (postShow.mainPid !== undefined && postShow.mainPid > 0));
      if (!stillRunning) break;
      if (Date.now() >= deadline) {
        throw new Error(
          `Stale broker unit ${stale.id} is still ${postShow?.activeState ?? "active"} (pid ${postShow?.mainPid ?? 0}) after cleanup`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  return true;
}

async function cleanupAndVerifyStaleLaunchdUnits(
  staleCandidates: readonly DiscoveredBrokerCandidate[],
  launchAgentsDir: string,
  domain: string,
  home: string,
): Promise<boolean> {
  if (staleCandidates.length === 0) return false;
  for (const stale of staleCandidates) {
    const target = `${domain}/${stale.id}`;
    try {
      execFileSync("launchctl", ["bootout", target], {
        encoding: "utf8",
        timeout: 15_000,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      if (!isBenignUnitAbsenceError(error)) {
        throw new Error(
          `Failed to boot out stale broker agent ${stale.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (stale.pid !== null && stale.pid > 0) {
      await waitForPidExit(stale.pid);
    }
    const defaultPlist = join(launchAgentsDir, `${stale.id}.plist`);
    await rm(defaultPlist, { force: true });
    if (
      stale.filePath &&
      stale.filePath.endsWith(".plist") &&
      (isPathWithin(stale.filePath, launchAgentsDir) ||
        isPathWithin(stale.filePath, home) ||
        stale.filePath.startsWith("/tmp/"))
    ) {
      await rm(stale.filePath, { force: true });
    }
    if (existsSync(defaultPlist)) {
      throw new Error(`Stale broker plist still exists after cleanup: ${defaultPlist}`);
    }
    const unloadDeadline = Date.now() + 5_000;
    let stillLoaded = probeLaunchdJob(target);
    while (stillLoaded !== null && Date.now() < unloadDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      stillLoaded = probeLaunchdJob(target);
    }
    if (stillLoaded !== null) {
      throw new Error(
        `Stale broker agent ${stale.id} is still loaded in launchd after cleanup (pid ${stillLoaded.pid ?? "unknown"})`,
      );
    }
  }
  return true;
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

async function verifyServingVersion(
  mcpSocket: string,
  expectedMinVersion: string,
  serviceName: string,
): Promise<void> {
  const deadline = Date.now() + 5_000;
  let lastObserved: string | null = null;
  do {
    lastObserved = await probeBrokerServingVersion(mcpSocket, 2_000);
    if (lastObserved !== null && compareBrokerVersions(lastObserved, expectedMinVersion) >= 0) {
      return;
    }
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 150));
  } while (Date.now() < deadline);
  throw new Error(
    `Broker user service (${serviceName}) is serving v${lastObserved ?? "unknown"} instead of expected v${expectedMinVersion}; inspect service drop-ins or manager logs`,
  );
}

function buildBrokerEnvironment(
  home: string,
  profile: string,
  socket: string,
  targetVersion: string,
  preservedEnv: Record<string, string>,
): Record<string, string> {
  const environment: Record<string, string> = {};
  // Preserve extra settings from an existing canonical unit (e.g. custom trace
  // or API config) before applying the canonical identity/version fields.
  for (const [key, value] of Object.entries(preservedEnv)) {
    if (value !== undefined && value.length > 0) environment[key] = value;
  }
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
  environment.HOME = home;
  environment.PATH = process.env.PATH ?? preservedEnv.PATH ?? "/usr/local/bin:/usr/bin:/bin";
  environment.TRUSTY_SQUIRE_PROFILE_DIR = profile;
  environment.TRUSTY_SQUIRE_BROKER_SOCKET = socket;
  environment.TRUSTY_SQUIRE_BROKER_UNIT = "1";
  environment.TRUSTY_SQUIRE_BROKER_VERSION = targetVersion;
  return environment;
}

/** Register/start through the OS manager, restart/replace on upgrade, clean up
 * and verify removal of stale units, then independently verify both listeners
 * and the serving broker version. Serialized per OS user. */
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
    const installLock = await acquireBrokerInstallLock();
    try {
      const sockets = {
        wire: brokerSocketPath(profile),
        mcp: sharedMcpSocketPath(home, profile),
      };
      const runningOwner = readBrokerSingletonOwner();
      const serving =
        runningOwner?.version ??
        ((await liveUnixSocket(sockets.mcp)) ? await probeBrokerServingVersion(sockets.mcp) : null);
      if (serving !== null && compareBrokerVersions(VERSION, serving) > 0) {
        await ensureOnDemandBroker(profile, sockets, { replaceIfOlder: true });
      } else {
        await ensureOnDemandBroker(profile, sockets);
      }
      const expectedVersion =
        serving !== null && compareBrokerVersions(serving, VERSION) > 0 ? serving : VERSION;
      await verifyServingVersion(sockets.mcp, expectedVersion, "on-demand");
    } finally {
      installLock.release();
    }
    return;
  }

  if (process.platform !== "linux" && process.platform !== "darwin")
    throw new Error(
      "Broker user services require Linux systemd or macOS launchd; no broker was started",
    );

  const installLock = await acquireBrokerInstallLock();
  try {
    const name = CANONICAL_BROKER_SERVICE_NAME;
    const canonicalUnitId = `${name}.service`;
    const systemdUserDir = join(
      process.env.XDG_CONFIG_HOME ?? join(home, ".config"),
      "systemd",
      "user",
    );
    const launchAgentsDir = join(home, "Library", "LaunchAgents");
    let socket = marker.kind === "valid" ? marker.marker.socket : defaultBrokerSocket(profile);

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

      const canonicalUnit = units.find((u) => u.id === canonicalUnitId);
      const diskFiles = existsSync(systemdUserDir)
        ? readdirSync(systemdUserDir).filter((f) => /^trusty-squire-broker.*\.service$/.test(f))
        : [];
      const allIds = new Set<string>([
        ...units.map((u) => u.id).filter((id) => id === canonicalUnitId || isStaleLinuxBrokerUnitId(id)),
        ...registered,
        ...diskFiles,
      ]);

      const canonicalCandidate = allIds.has(canonicalUnitId)
        ? inspectLinuxCandidate(canonicalUnitId, canonicalUnit, systemdUserDir)
        : undefined;
      const staleCandidates = [...allIds]
        .filter((id) => isStaleLinuxBrokerUnitId(id))
        .map((id) =>
          inspectLinuxCandidate(
            id,
            units.find((u) => u.id === id),
            systemdUserDir,
          ),
        );

      // Protect an existing canonical broker's Google/session profile location.
      if (canonicalUnit && !unitServesProfile(canonicalUnit, profile)) {
        const existingProfile = unitProfileDir(canonicalUnit);
        if (canonicalCandidate?.active || existsSync(existingProfile)) {
          throw new Error(
            `Broker user service (${canonicalUnitId}) already serves ${existingProfile}; only one broker may run for this user`,
          );
        }
      } else if (!canonicalUnit && canonicalCandidate?.fileText) {
        const fileProfile =
          canonicalCandidate.environment.TRUSTY_SQUIRE_PROFILE_DIR?.trim() ||
          (canonicalCandidate.environment.HOME
            ? join(canonicalCandidate.environment.HOME, ".trusty-squire", "chrome-profile")
            : null);
        if (
          fileProfile &&
          profileDeviceIdentity(fileProfile) !== profileDeviceIdentity(profile) &&
          existsSync(fileProfile)
        ) {
          throw new Error(
            `Broker user service (${canonicalUnitId}) already serves ${fileProfile}; only one broker may run for this user`,
          );
        }
      }

      if (canonicalCandidate?.environment.TRUSTY_SQUIRE_BROKER_SOCKET?.trim()) {
        socket = canonicalCandidate.environment.TRUSTY_SQUIRE_BROKER_SOCKET.trim();
      } else if (!canonicalCandidate) {
        const legacyForProfile = units.find(
          (unit) => isStaleLinuxBrokerUnitId(unit.id) && unitServesProfile(unit, profile),
        );
        if (legacyForProfile?.environment.TRUSTY_SQUIRE_BROKER_SOCKET?.trim()) {
          socket = legacyForProfile.environment.TRUSTY_SQUIRE_BROKER_SOCKET.trim();
        }
      }

      // If canonical is active and live version wasn't readable from PID/cmdline,
      // probe the live MCP socket before deciding whether replacement is needed.
      if (canonicalCandidate?.active && canonicalCandidate.liveVersion === null) {
        const probed = await probeBrokerServingVersion(sharedMcpSocketPath(home, profile));
        if (probed !== null) {
          canonicalCandidate.liveVersion = probed;
          if (
            canonicalCandidate.version === null ||
            compareBrokerVersions(probed, canonicalCandidate.version) > 0
          ) {
            canonicalCandidate.version = probed;
          }
        }
      }

      // Choose the newest broker version across canonical, stale units, and this installer
      // BEFORE removing any stale units so a newer broker in a stale unit is never discarded.
      const winner = selectNewestBrokerTarget(canonicalCandidate, staleCandidates);

      await cleanupAndVerifyStaleLinuxUnits(staleCandidates, systemdUserDir, home);

      await mkdir(dirname(socket), { recursive: true, mode: 0o700 });
      await mkdir(join(home, ".trusty-squire"), { recursive: true, mode: 0o700 });

      const registration = join(systemdUserDir, canonicalUnitId);
      const prior = await readFile(registration, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      const existing = canonicalCandidate !== undefined;
      const active = canonicalCandidate?.active ?? false;
      const owned = prior?.includes(INSTALLER_OWNER) ?? false;
      const external = (existing || prior !== null) && !owned;
      const preserveExternal =
        external &&
        canonicalCandidate?.version !== null &&
        canonicalCandidate !== undefined &&
        compareBrokerVersions(canonicalCandidate.version, winner.version) >= 0;
      const downgradeBlocked = winner.source === "canonical";

      const environment = buildBrokerEnvironment(
        home,
        profile,
        socket,
        winner.version,
        canonicalCandidate?.environment ?? {},
      );
      const config: BrokerServiceConfig = {
        name,
        node: winner.node,
        entry: winner.entry,
        environment,
      };
      await writeBrokerUnitMarker(profile, {
        version: 1,
        socket,
        profile: anchor,
        accountBinding: await readBrokerAccountBinding(profile),
      });

      const rendered =
        preserveExternal || downgradeBlocked ? prior : renderSystemdBroker(config);
      const changed = !preserveExternal && !downgradeBlocked && rendered !== prior;
      if (changed) {
        await mkdir(dirname(registration), { recursive: true, mode: 0o700 });
        await writeFile(registration, rendered!, { mode: 0o600 });
        run("systemctl", ["--user", "daemon-reload"]);
      } else if (canonicalCandidate?.needDaemonReload) {
        run("systemctl", ["--user", "daemon-reload"]);
      }

      const liveBehind =
        active &&
        !preserveExternal &&
        !downgradeBlocked &&
        (canonicalCandidate?.needDaemonReload === true ||
          canonicalCandidate?.liveVersion === null ||
          (canonicalCandidate?.liveVersion !== undefined &&
            canonicalCandidate.liveVersion !== null &&
            compareBrokerVersions(winner.version, canonicalCandidate.liveVersion) > 0) ||
          (canonicalCandidate?.liveEntry !== null &&
            canonicalCandidate?.liveEntry !== undefined &&
            winner.entry.length > 0 &&
            canonicalCandidate.liveEntry !== winner.entry) ||
          (canonicalCandidate?.entry !== null &&
            canonicalCandidate?.entry !== undefined &&
            winner.entry.length > 0 &&
            canonicalCandidate.entry !== winner.entry));
      const needsRestart = active && !preserveExternal && !downgradeBlocked && (changed || liveBehind);

      if (!active) {
        run("systemctl", ["--user", "enable", "--now", canonicalUnitId]);
      } else if (needsRestart) {
        run("systemctl", ["--user", "restart", canonicalUnitId]);
      }

      await waitForBrokerListeners(socket, profile, name);
      await verifyServingVersion(sharedMcpSocketPath(home, profile), winner.version, name);
    } else {
      const domain = `gui/${process.getuid?.()}`;
      const target = `${domain}/${CANONICAL_LAUNCHD_LABEL}`;
      const loadedLabels = listLoadedLaunchdBrokerLabels();
      const diskLabels = existsSync(launchAgentsDir)
        ? readdirSync(launchAgentsDir)
            .filter((f) => /^ai\.trustysquire\.trusty-squire-broker.*\.plist$/.test(f))
            .map((f) => f.replace(/\.plist$/, ""))
        : [];
      const allLabels = new Set<string>([...loadedLabels, ...diskLabels]);

      const canonicalProbe =
        allLabels.has(CANONICAL_LAUNCHD_LABEL) || probeLaunchdJob(target) !== null;
      const canonicalCandidate = canonicalProbe
        ? inspectLaunchdCandidate(CANONICAL_LAUNCHD_LABEL, domain, launchAgentsDir)
        : undefined;
      const staleCandidates = [...allLabels]
        .filter((label) => isStaleLaunchdBrokerLabel(label))
        .map((label) => inspectLaunchdCandidate(label, domain, launchAgentsDir));

      // Protect an existing canonical broker's profile location.
      if (canonicalCandidate) {
        const priorProfile =
          canonicalCandidate.environment.TRUSTY_SQUIRE_PROFILE_DIR?.trim() ||
          (canonicalCandidate.environment.HOME
            ? join(canonicalCandidate.environment.HOME, ".trusty-squire", "chrome-profile")
            : null);
        if (
          priorProfile &&
          profileDeviceIdentity(priorProfile) !== profileDeviceIdentity(profile) &&
          (canonicalCandidate.active || existsSync(priorProfile))
        ) {
          throw new Error(
            `Broker user service (${CANONICAL_LAUNCHD_LABEL}) already serves ${priorProfile}; only one broker may run for this user`,
          );
        }
        if (canonicalCandidate.environment.TRUSTY_SQUIRE_BROKER_SOCKET?.trim()) {
          socket = canonicalCandidate.environment.TRUSTY_SQUIRE_BROKER_SOCKET.trim();
        }
      }

      if (canonicalCandidate?.active && canonicalCandidate.liveVersion === null) {
        const probed = await probeBrokerServingVersion(sharedMcpSocketPath(home, profile));
        if (probed !== null) {
          canonicalCandidate.liveVersion = probed;
          if (
            canonicalCandidate.version === null ||
            compareBrokerVersions(probed, canonicalCandidate.version) > 0
          ) {
            canonicalCandidate.version = probed;
          }
        }
      }

      // Choose the newest version across all loaded/registered jobs before cleanup.
      const winner = selectNewestBrokerTarget(canonicalCandidate, staleCandidates);

      await cleanupAndVerifyStaleLaunchdUnits(staleCandidates, launchAgentsDir, domain, home);

      await mkdir(dirname(socket), { recursive: true, mode: 0o700 });
      await mkdir(join(home, ".trusty-squire"), { recursive: true, mode: 0o700 });

      const registration = join(launchAgentsDir, `${CANONICAL_LAUNCHD_LABEL}.plist`);
      const prior = await readFile(registration, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      const existing = canonicalCandidate !== undefined;
      let loaded = canonicalCandidate?.active ?? false;
      const loadedPid = canonicalCandidate?.pid ?? null;
      const owned = prior?.includes(INSTALLER_OWNER) ?? false;
      const external = (existing || prior !== null) && !owned;
      const preserveExternal =
        external &&
        canonicalCandidate?.version !== null &&
        canonicalCandidate !== undefined &&
        compareBrokerVersions(canonicalCandidate.version, winner.version) >= 0;
      const downgradeBlocked = winner.source === "canonical";

      const environment = buildBrokerEnvironment(
        home,
        profile,
        socket,
        winner.version,
        canonicalCandidate?.environment ?? {},
      );
      const config: BrokerServiceConfig = {
        name,
        node: winner.node,
        entry: winner.entry,
        environment,
      };
      await writeBrokerUnitMarker(profile, {
        version: 1,
        socket,
        profile: anchor,
        accountBinding: await readBrokerAccountBinding(profile),
      });

      const rendered =
        preserveExternal || downgradeBlocked ? prior : renderLaunchdBroker(config);
      const changed = !preserveExternal && !downgradeBlocked && rendered !== prior;
      if (changed) {
        await mkdir(dirname(registration), { recursive: true, mode: 0o700 });
        await writeFile(registration, rendered!, { mode: 0o600 });
      }

      const liveBehind =
        loaded &&
        !preserveExternal &&
        !downgradeBlocked &&
        (canonicalCandidate?.liveVersion === null ||
          (canonicalCandidate?.liveVersion !== undefined &&
            canonicalCandidate.liveVersion !== null &&
            compareBrokerVersions(winner.version, canonicalCandidate.liveVersion) > 0) ||
          (canonicalCandidate?.liveEntry !== null &&
            canonicalCandidate?.liveEntry !== undefined &&
            winner.entry.length > 0 &&
            canonicalCandidate.liveEntry !== winner.entry));
      const needsRestart =
        loaded && !preserveExternal && !downgradeBlocked && (changed || liveBehind);

      if (needsRestart) {
        try {
          run("launchctl", ["bootout", target]);
        } catch (error) {
          if (!isBenignUnitAbsenceError(error)) throw error;
        }
        if (loadedPid !== null && loadedPid > 0) await waitForPidExit(loadedPid);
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

      await waitForBrokerListeners(socket, profile, name);
      await verifyServingVersion(sharedMcpSocketPath(home, profile), winner.version, name);
    }

    pruneUnusedBrokerVersions(home);
  } finally {
    installLock.release();
  }
}
