import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  accessSync,
  constants,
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
import { dirname, join } from "node:path";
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
  parseSquireBrokerArgv,
  readBrokerSingletonOwner,
  readLinuxProcessEnv,
  readProcessArgv,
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
  version = VERSION,
): string {
  if (!/[/\\]_npx[/\\]/.test(binPath)) return binPath;
  const pkgRoot = dirname(dirname(binPath));
  const cacheModules = dirname(dirname(pkgRoot));
  const stableModules = join(homedir(), ".trusty-squire", "broker", version, "node_modules");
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
function pruneUnusedBrokerVersions(home: string, keepVersion?: string): void {
  const root = join(home, ".trusty-squire", "broker");
  const inUse = new Set<string>([VERSION]);
  if (keepVersion) inUse.add(keepVersion);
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

function splitSystemdWords(raw: string): string[] {
  const words: string[] = [];
  let current = "";
  let inToken = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote !== null) {
      if (ch === "\\" && i + 1 < raw.length) {
        const next = raw[++i]!;
        current += next === "n" ? "\n" : next === "r" ? "\r" : next;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === "\\" && i + 1 < raw.length) {
      const next = raw[++i]!;
      current += next === "n" ? "\n" : next === "r" ? "\r" : next;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        words.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (inToken) words.push(current);
  return words;
}

/** Unfold systemd backslash line continuations (ignoring comment lines). */
function unfoldSystemdLines(text: string): string[] {
  const rawLines = text.split(/\r?\n/);
  const logical: string[] = [];
  let acc: string | null = null;
  for (const line of rawLines) {
    if (acc !== null) {
      const trimmed = line.trimStart();
      if (trimmed.startsWith("#") || trimmed.startsWith(";")) continue;
      if (line.endsWith("\\") && !line.endsWith("\\\\")) {
        acc += ` ${line.slice(0, -1)}`;
      } else {
        logical.push(`${acc} ${line}`);
        acc = null;
      }
      continue;
    }
    const trimmed = line.trimStart();
    if (!trimmed.startsWith("#") && !trimmed.startsWith(";") && line.endsWith("\\") && !line.endsWith("\\\\")) {
      acc = line.slice(0, -1);
    } else {
      logical.push(line);
    }
  }
  if (acc !== null) logical.push(acc);
  return logical;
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

/**
 * Update an externally maintained systemd unit in place so custom directives
 * (Description, After, WorkingDirectory, LimitNOFILE, and custom variables
 * even when they share an `Environment=` line with managed variables) are
 * preserved while ExecStart and the required broker env keys are updated.
 */
export function patchExternalSystemdUnit(prior: string, config: BrokerServiceConfig): string {
  if (!/^\[Service\]\s*$/m.test(prior)) {
    return renderSystemdBroker(config);
  }
  const execLine = `ExecStart=${systemdQuote(config.node).replace(/\$/g, () => "$$")} ${systemdQuote(config.entry).replace(/\$/g, () => "$$")} broker`;
  const managedEnvKeys = [
    "TRUSTY_SQUIRE_PROFILE_DIR",
    "TRUSTY_SQUIRE_BROKER_SOCKET",
    "TRUSTY_SQUIRE_BROKER_UNIT",
    "TRUSTY_SQUIRE_BROKER_VERSION",
  ] as const;
  const managedEnvSet = new Set<string>(managedEnvKeys);
  const lines = unfoldSystemdLines(prior);
  const out: string[] = [];
  let inService = false;
  let replacedExec = false;
  const insertedEnv = new Set<string>();

  const flushServiceUpdates = () => {
    if (!replacedExec) {
      out.push(execLine);
      replacedExec = true;
    }
    for (const key of managedEnvKeys) {
      const value = config.environment[key];
      if (value !== undefined && !insertedEnv.has(key)) {
        out.push(`Environment=${systemdQuote(`${key}=${value}`)}`);
        insertedEnv.add(key);
      }
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^\[.+\]$/.test(trimmed)) {
      if (inService) flushServiceUpdates();
      inService = trimmed === "[Service]";
      out.push(line);
      continue;
    }
    if (inService) {
      if (/^ExecStart=/.test(trimmed)) {
        const execValue = trimmed.slice("ExecStart=".length).trim();
        if (execValue.length === 0) {
          // Preserve an explicit empty ExecStart= reset directive.
          out.push(line);
          continue;
        }
        if (!replacedExec) {
          out.push(execLine);
          replacedExec = true;
        }
        continue;
      }
      if (/^Environment=/.test(trimmed)) {
        const raw = trimmed.slice("Environment=".length).trim();
        if (raw.length === 0) {
          // Empty Environment= clears prior assignments; preserve it and let managed keys emit after.
          insertedEnv.clear();
          out.push(line);
          continue;
        }
        const words = splitSystemdWords(raw);
        const preservedWords: string[] = [];
        const matchedManagedKeys: string[] = [];
        for (const word of words) {
          const eq = word.indexOf("=");
          const key = eq > 0 ? word.slice(0, eq) : "";
          if (managedEnvSet.has(key)) {
            matchedManagedKeys.push(key);
          } else {
            preservedWords.push(word);
          }
        }
        if (matchedManagedKeys.length > 0) {
          if (preservedWords.length > 0) {
            out.push(`Environment=${preservedWords.map((w) => systemdQuote(w)).join(" ")}`);
          }
          for (const key of matchedManagedKeys) {
            const value = config.environment[key];
            if (value !== undefined && !insertedEnv.has(key)) {
              out.push(`Environment=${systemdQuote(`${key}=${value}`)}`);
              insertedEnv.add(key);
            }
          }
          continue;
        }
      }
    }
    out.push(line);
  }
  if (inService) flushServiceUpdates();
  const joined = out.join("\n");
  return joined.endsWith("\n") ? joined : `${joined}\n`;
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

interface PlistTopLevelEntry {
  key: string;
  keyStart: number;
  valueStart: number;
  end: number;
  valueXml: string;
}

interface ParsedPlistRoot {
  dictOpenEnd: number;
  dictCloseStart: number;
  entries: PlistTopLevelEntry[];
}

function skipXmlTrivia(text: string, pos: number): number {
  let i = pos;
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i]!)) i++;
    if (text.startsWith("<!--", i)) {
      const end = text.indexOf("-->", i + 4);
      if (end < 0) return text.length;
      i = end + 3;
      continue;
    }
    break;
  }
  return i;
}

function readBalancedXmlElement(text: string, start: number): { end: number; tag: string } | null {
  const openMatch = /^<([A-Za-z_][\w:-]*)(\s[^>]*)?(\/?)>/.exec(text.slice(start));
  if (!openMatch) return null;
  const tag = openMatch[1]!;
  const selfClosing = openMatch[3] === "/";
  let pos = start + openMatch[0].length;
  if (selfClosing) return { end: pos, tag };
  let depth = 1;
  while (pos < text.length && depth > 0) {
    const lt = text.indexOf("<", pos);
    if (lt < 0) return null;
    if (text.startsWith("<!--", lt)) {
      const commentEnd = text.indexOf("-->", lt + 4);
      if (commentEnd < 0) return null;
      pos = commentEnd + 3;
      continue;
    }
    const closePrefix = `</${tag}`;
    if (text.startsWith(closePrefix, lt)) {
      const closeMatch = new RegExp(`^</${tag}\\s*>`).exec(text.slice(lt));
      if (closeMatch) {
        depth -= 1;
        pos = lt + closeMatch[0].length;
        continue;
      }
    }
    const nestedMatch = new RegExp(`^<${tag}(?:\\s[^>]*)?(\\/?)>`).exec(text.slice(lt));
    if (nestedMatch) {
      if (nestedMatch[1] !== "/") depth += 1;
      pos = lt + nestedMatch[0].length;
      continue;
    }
    pos = lt + 1;
  }
  return depth === 0 ? { end: pos, tag } : null;
}

function parsePlistRoot(text: string): ParsedPlistRoot | null {
  const plistMatch = /<plist\b[^>]*>/.exec(text);
  if (!plistMatch) return null;
  let pos = skipXmlTrivia(text, plistMatch.index + plistMatch[0].length);
  const dictMatch = /^<dict\b[^>]*>/.exec(text.slice(pos));
  if (!dictMatch) return null;
  const dictOpenEnd = pos + dictMatch[0].length;
  pos = dictOpenEnd;
  const entries: PlistTopLevelEntry[] = [];
  while (pos < text.length) {
    pos = skipXmlTrivia(text, pos);
    const closeDict = /^<\/dict\s*>/.exec(text.slice(pos));
    if (closeDict) {
      return { dictOpenEnd, dictCloseStart: pos, entries };
    }
    const keyStart = pos;
    const keyMatch = /^<key>([\s\S]*?)<\/key>/.exec(text.slice(pos));
    if (!keyMatch) return null;
    const key = unescapeXml(keyMatch[1]!);
    pos += keyMatch[0].length;
    pos = skipXmlTrivia(text, pos);
    const valueStart = pos;
    const elem = readBalancedXmlElement(text, pos);
    if (!elem) return null;
    entries.push({
      key,
      keyStart,
      valueStart,
      end: elem.end,
      valueXml: text.slice(valueStart, elem.end),
    });
    pos = elem.end;
  }
  return null;
}

function parsePlistStringValue(valueXml: string): string | null {
  if (/^<string\s*\/>$/.test(valueXml.trim())) return "";
  const match = /^<string>([\s\S]*?)<\/string>$/.exec(valueXml.trim());
  return match ? unescapeXml(match[1]!) : null;
}

function parsePlistStringArrayValue(valueXml: string): string[] {
  const trimmed = valueXml.trim();
  if (/^<array\s*\/>$/.test(trimmed)) return [];
  const inner = /^<array>([\s\S]*)<\/array>$/.exec(trimmed)?.[1];
  if (inner === undefined) return [];
  const result: string[] = [];
  let pos = 0;
  while (pos < inner.length) {
    pos = skipXmlTrivia(inner, pos);
    if (pos >= inner.length) break;
    const elem = readBalancedXmlElement(inner, pos);
    if (!elem) break;
    const s = parsePlistStringValue(inner.slice(pos, elem.end));
    if (s !== null) result.push(s);
    pos = elem.end;
  }
  return result;
}

function parsePlistEnvDictValue(valueXml: string): Record<string, string> {
  const env: Record<string, string> = {};
  const trimmed = valueXml.trim();
  if (/^<dict\s*\/>$/.test(trimmed)) return env;
  const inner = /^<dict>([\s\S]*)<\/dict>$/.exec(trimmed)?.[1];
  if (inner === undefined) return env;
  let pos = 0;
  while (pos < inner.length) {
    pos = skipXmlTrivia(inner, pos);
    if (pos >= inner.length) break;
    const keyMatch = /^<key>([\s\S]*?)<\/key>/.exec(inner.slice(pos));
    if (!keyMatch) break;
    const key = unescapeXml(keyMatch[1]!);
    pos = skipXmlTrivia(inner, pos + keyMatch[0].length);
    const elem = readBalancedXmlElement(inner, pos);
    if (!elem) break;
    const val = parsePlistStringValue(inner.slice(pos, elem.end));
    if (val !== null) env[key] = val;
    pos = elem.end;
  }
  return env;
}

function parseLaunchdPlistTopLevel(text: string): {
  program: string | null;
  programArguments: string[];
  environment: Record<string, string>;
} {
  const root = parsePlistRoot(text);
  if (!root) {
    return { program: null, programArguments: [], environment: {} };
  }
  let program: string | null = null;
  let programArguments: string[] = [];
  let environment: Record<string, string> = {};
  for (const entry of root.entries) {
    if (entry.key === "Program") {
      program = parsePlistStringValue(entry.valueXml);
    } else if (entry.key === "ProgramArguments") {
      programArguments = parsePlistStringArrayValue(entry.valueXml);
    } else if (entry.key === "EnvironmentVariables") {
      environment = parsePlistEnvDictValue(entry.valueXml);
    }
  }
  return { program, programArguments, environment };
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

/**
 * Update an externally maintained launchd plist in place with format-aware XML
 * parsing, preserving custom plist keys and extra EnvironmentVariables while
 * updating Program (when present), ProgramArguments, and required broker env keys.
 */
export function patchExternalLaunchdPlist(prior: string, config: BrokerServiceConfig): string {
  const root = parsePlistRoot(prior);
  if (!root) {
    return renderLaunchdBroker(config);
  }
  const progArrayXml = `<array>${[config.node, config.entry, "broker"].map((arg) => `<string>${xml(arg)}</string>`).join("")}</array>`;
  const existingEnvEntry = root.entries.find((e) => e.key === "EnvironmentVariables");
  const mergedEnv: Record<string, string> = {
    ...(existingEnvEntry ? parsePlistEnvDictValue(existingEnvEntry.valueXml) : {}),
    TRUSTY_SQUIRE_PROFILE_DIR: config.environment.TRUSTY_SQUIRE_PROFILE_DIR!,
    TRUSTY_SQUIRE_BROKER_SOCKET: config.environment.TRUSTY_SQUIRE_BROKER_SOCKET!,
    TRUSTY_SQUIRE_BROKER_UNIT: "1",
    TRUSTY_SQUIRE_BROKER_VERSION: config.environment.TRUSTY_SQUIRE_BROKER_VERSION!,
  };
  const envDictXml = `<dict>${Object.entries(mergedEnv)
    .map(([key, value]) => `<key>${xml(key)}</key><string>${xml(value)}</string>`)
    .join("")}</dict>`;

  const edits: Array<{ start: number; end: number; replacement: string }> = [];
  const insertions: string[] = [];

  const programEntry = root.entries.find((e) => e.key === "Program");
  if (programEntry) {
    edits.push({
      start: programEntry.valueStart,
      end: programEntry.end,
      replacement: `<string>${xml(config.node)}</string>`,
    });
  }

  const progArgsEntry = root.entries.find((e) => e.key === "ProgramArguments");
  if (progArgsEntry) {
    edits.push({
      start: progArgsEntry.valueStart,
      end: progArgsEntry.end,
      replacement: progArrayXml,
    });
  } else {
    insertions.push(`<key>ProgramArguments</key>${progArrayXml}`);
  }

  if (existingEnvEntry) {
    edits.push({
      start: existingEnvEntry.valueStart,
      end: existingEnvEntry.end,
      replacement: envDictXml,
    });
  } else {
    insertions.push(`<key>EnvironmentVariables</key>${envDictXml}`);
  }

  if (insertions.length > 0) {
    edits.push({
      start: root.dictCloseStart,
      end: root.dictCloseStart,
      replacement: `${insertions.join("\n")}\n`,
    });
  }

  edits.sort((a, b) => b.start - a.start);
  let updated = prior;
  for (const edit of edits) {
    updated = updated.slice(0, edit.start) + edit.replacement + updated.slice(edit.end);
  }
  return updated.endsWith("\n") ? updated : `${updated}\n`;
}

function parseSystemdEnvFromFile(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  let inService = false;
  for (const line of unfoldSystemdLines(text)) {
    const trimmed = line.trim();
    if (/^\[.+\]$/.test(trimmed)) {
      inService = trimmed === "[Service]";
      continue;
    }
    if (!inService || !trimmed.startsWith("Environment=")) continue;
    const raw = trimmed.slice("Environment=".length).trim();
    if (raw.length === 0) {
      for (const key of Object.keys(env)) delete env[key];
      continue;
    }
    for (const word of splitSystemdWords(raw)) {
      const eq = word.indexOf("=");
      if (eq > 0) env[word.slice(0, eq)] = word.slice(eq + 1);
    }
  }
  return env;
}

function parseSystemdExecTokens(text: string): string[] {
  let inService = false;
  let lastExec = "";
  for (const line of unfoldSystemdLines(text)) {
    const trimmed = line.trim();
    if (/^\[.+\]$/.test(trimmed)) {
      inService = trimmed === "[Service]";
      continue;
    }
    if (!inService || !trimmed.startsWith("ExecStart=")) continue;
    const raw = trimmed.slice("ExecStart=".length).trim();
    if (raw.length === 0) {
      lastExec = "";
    } else {
      lastExec = raw;
    }
  }
  if (!lastExec) return [];
  const tokens = splitSystemdWords(lastExec.replace(/\$\$/g, "$"));
  // Strip systemd ExecStart command-prefix modifiers (-, @, +, !, :) from argv[0] if present.
  if (tokens.length > 0) {
    tokens[0] = tokens[0]!.replace(/^[-@+!:]+/, "");
  }
  return tokens;
}

function execStartTokensFromShow(execStart: string): string[] {
  const listed = /argv\[\]=([^;]*)/.exec(execStart)?.[1] ?? "";
  return listed.trim().split(/\s+/).filter(Boolean);
}

/** A version strictly paired with the exact node executable and entry script that runs it. */
interface PairedBrokerEntry {
  version: string | null;
  node: string | null;
  entry: string | null;
}

interface DiscoveredBrokerCandidate {
  id: string;
  canonical: boolean;
  active: boolean;
  pid: number | null;
  onDisk: PairedBrokerEntry;
  loaded: PairedBrokerEntry;
  live: PairedBrokerEntry;
  onDiskEnvironment: Record<string, string>;
  loadedEnvironment: Record<string, string>;
  programMismatch: boolean;
  filePath: string | null;
  fileText: string | null;
  owned: boolean;
  needDaemonReload: boolean;
}

/**
 * Resolve the version for one independent `(entry, env)` record.
 * Always verifies directly against the runnable entry (package.json or durable
 * broker directory) BEFORE falling back to that same record's env version marker,
 * so a stale env marker can never relabel a different binary.
 */
function resolvePairedEntryVersion(
  entry: string | null,
  recordEnvVersion: string | null,
): string | null {
  if (entry !== null) {
    const entryVersion = versionFromBrokerEntry(entry);
    if (entryVersion !== null) return entryVersion;
  }
  const trimmed = recordEnvVersion?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

function preservedEnvironmentOf(
  candidate: DiscoveredBrokerCandidate | undefined,
): Record<string, string> {
  if (!candidate) return {};
  const merged: Record<string, string> = { ...candidate.onDiskEnvironment };
  for (const [key, value] of Object.entries(candidate.loadedEnvironment)) {
    if (!(key in merged)) merged[key] = value;
  }
  return merged;
}

function inspectLivePid(pid: number | null): PairedBrokerEntry {
  let version: string | null = null;
  let node: string | null = null;
  let entry: string | null = null;
  if (pid !== null && pid > 0) {
    const argv = readProcessArgv(pid);
    if (argv !== null) {
      const parsed = parseSquireBrokerArgv(argv);
      if (parsed !== null) {
        node = parsed.executable;
        entry = parsed.entry;
      } else {
        entry = extractBrokerEntryFromCommand(argv);
        node = argv[0] ?? null;
      }
    }
    const linuxEnv = readLinuxProcessEnv(pid);
    version = resolvePairedEntryVersion(entry, linuxEnv?.TRUSTY_SQUIRE_BROKER_VERSION ?? null);
  }
  const owner = readBrokerSingletonOwner();
  if (
    owner !== null &&
    ((pid !== null && owner.pid === pid) ||
      (pid === null && owner.managedByService && isPidAlive(owner.pid)))
  ) {
    if (entry === null && owner.entry) entry = owner.entry;
    if (version === null) {
      version = resolvePairedEntryVersion(entry, owner.version);
    }
  }
  return { version, node, entry };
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

function parseLaunchctlPrint(output: string): {
  pid: number | null;
  plistPath: string | null;
  program: string | null;
  arguments: string[];
  environment: Record<string, string>;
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
  const envBlock = /environment = \{([\s\S]*?)\}/.exec(output)?.[1] ?? "";
  const environment: Record<string, string> = {};
  for (const line of envBlock.split("\n")) {
    const match = /^\s*([^\s=]+)\s*=>\s*(.*)$/.exec(line);
    if (match?.[1]) environment[match[1]] = match[2]?.trim() ?? "";
  }
  return { pid, plistPath, program, arguments: args, environment };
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

function listRegisteredLinuxBrokerUnits(): string[] {
  return run(
    "systemctl",
    ["--user", "list-unit-files", "trusty-squire-broker*.service", "--no-legend", "--no-pager"],
    true,
  )
    .split("\n")
    .map((line) => line.trim().split(/\s+/)[0] ?? "")
    .filter((id) => /^trusty-squire-broker\S*\.service$/.test(id) && !id.includes("@."));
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
      : (unit?.fragmentPath ?? null);
  const fileText = filePath ? readFileSafe(filePath) : null;

  // On-disk record: strictly derived from the unit file on disk.
  const onDiskEnvironment = fileText ? parseSystemdEnvFromFile(fileText) : {};
  const fileTokens = fileText ? parseSystemdExecTokens(fileText) : [];
  const onDiskNode = fileTokens[0] ?? null;
  const onDiskEntry = extractBrokerEntryFromCommand(fileTokens);
  const onDiskVersion = resolvePairedEntryVersion(
    onDiskEntry,
    onDiskEnvironment.TRUSTY_SQUIRE_BROKER_VERSION ?? null,
  );

  // Loaded record: strictly derived from systemd's currently loaded unit state.
  const loadedEnvironment = { ...(unit?.environment ?? {}) };
  const showTokens = unit?.execStart ? execStartTokensFromShow(unit.execStart) : [];
  const loadedNode = showTokens[0] ?? null;
  const loadedEntry = extractBrokerEntryFromCommand(showTokens);
  const loadedVersion = resolvePairedEntryVersion(
    loadedEntry,
    loadedEnvironment.TRUSTY_SQUIRE_BROKER_VERSION ?? null,
  );

  const active =
    unit !== undefined && ["active", "activating", "reloading"].includes(unit.activeState);
  const pid = active && unit.mainPid !== undefined && unit.mainPid > 0 ? unit.mainPid : null;
  const live = active ? inspectLivePid(pid) : { version: null, node: null, entry: null };
  return {
    id,
    canonical: id === `${CANONICAL_BROKER_SERVICE_NAME}.service`,
    active,
    pid,
    onDisk: { version: onDiskVersion, node: onDiskNode, entry: onDiskEntry },
    loaded: { version: loadedVersion, node: loadedNode, entry: loadedEntry },
    live,
    onDiskEnvironment,
    loadedEnvironment,
    programMismatch: false,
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
      : (printed?.plistPath ?? null);
  const fileText = filePath ? readFileSafe(filePath) : null;

  // On-disk record: strictly derived from the plist file on disk.
  const plist = fileText ? parseLaunchdPlistTopLevel(fileText) : null;
  const onDiskEnvironment = plist?.environment ?? {};
  const fileArgs = plist?.programArguments ?? [];
  const onDiskNode = plist?.program ?? fileArgs[0] ?? null;
  const onDiskArgv =
    plist?.program && fileArgs.length > 0 ? [plist.program, ...fileArgs.slice(1)] : fileArgs;
  const onDiskEntry =
    extractBrokerEntryFromCommand(onDiskArgv) ?? extractBrokerEntryFromCommand(fileArgs);
  const onDiskVersion = resolvePairedEntryVersion(
    onDiskEntry,
    onDiskEnvironment.TRUSTY_SQUIRE_BROKER_VERSION ?? null,
  );
  const programMismatch = Boolean(
    plist?.program && fileArgs.length > 0 && plist.program !== fileArgs[0],
  );

  // Loaded record: strictly derived from launchctl print.
  const loadedEnvironment = { ...(printed?.environment ?? {}) };
  const loadedArgs = printed?.arguments ?? [];
  const loadedNode = printed?.program ?? loadedArgs[0] ?? null;
  const loadedArgv =
    printed?.program && loadedArgs.length > 0 ? [printed.program, ...loadedArgs.slice(1)] : loadedArgs;
  const loadedEntry =
    extractBrokerEntryFromCommand(loadedArgv) ?? extractBrokerEntryFromCommand(loadedArgs);
  const loadedVersion = resolvePairedEntryVersion(
    loadedEntry,
    loadedEnvironment.TRUSTY_SQUIRE_BROKER_VERSION ?? null,
  );

  const active = printed !== null;
  const pid = printed?.pid ?? null;
  const live = active ? inspectLivePid(pid) : { version: null, node: null, entry: null };
  return {
    id: label,
    canonical: label === CANONICAL_LAUNCHD_LABEL,
    active,
    pid,
    onDisk: { version: onDiskVersion, node: onDiskNode, entry: onDiskEntry },
    loaded: { version: loadedVersion, node: loadedNode, entry: loadedEntry },
    live,
    onDiskEnvironment,
    loadedEnvironment,
    programMismatch,
    filePath,
    fileText,
    owned: fileText?.includes(INSTALLER_OWNER) ?? false,
    needDaemonReload: false,
  };
}

interface WinningBrokerTarget {
  version: string;
  node: string;
  entry: string;
  entryMoved: boolean;
  source:
    | "installer"
    | "canonical_on_disk"
    | "canonical_loaded"
    | "canonical_live"
    | "promoted_stale";
}

/**
 * Select the newest broker candidate across the installer, canonical on-disk,
 * canonical loaded, canonical live process, and every stale unit's independent
 * on-disk, loaded, and live records — keeping every version strictly paired with
 * its own runnable entry, and staging the winning entry durably BEFORE any stale
 * cleanup runs.
 */
function selectAndStageNewestBrokerTarget(
  canonical: DiscoveredBrokerCandidate | undefined,
  staleCandidates: readonly DiscoveredBrokerCandidate[],
): WinningBrokerTarget {
  const defaultNode = realpathSync(process.execPath);
  let winner: WinningBrokerTarget = {
    version: VERSION,
    node: defaultNode,
    entry: "",
    entryMoved: false,
    source: "installer",
  };

  const consider = (
    pair: PairedBrokerEntry,
    source: "canonical_on_disk" | "canonical_loaded" | "canonical_live" | "promoted_stale",
  ) => {
    if (pair.version === null) return;
    // Always re-verify the version against the actual runnable entry when present.
    const verifiedVersion = resolvePairedEntryVersion(pair.entry, pair.version);
    if (verifiedVersion === null) return;
    if (compareBrokerVersions(verifiedVersion, winner.version) <= 0) return;
    // Never promote a loaded, live, or stale entry that cannot actually be launched from disk.
    if (source !== "canonical_on_disk") {
      if (!pair.entry || !existsSync(pair.entry)) return;
    } else if (pair.entry && !existsSync(pair.entry) && pair.entry.includes("/_npx/")) {
      return;
    }
    winner = {
      version: verifiedVersion,
      node: pair.node && existsSync(pair.node) ? pair.node : defaultNode,
      entry: pair.entry ?? "",
      entryMoved: false,
      source,
    };
  };

  if (canonical) {
    consider(canonical.onDisk, "canonical_on_disk");
    consider(canonical.loaded, "canonical_loaded");
    consider(canonical.live, "canonical_live");
  }
  for (const stale of staleCandidates) {
    consider(stale.onDisk, "promoted_stale");
    consider(stale.loaded, "promoted_stale");
    consider(stale.live, "promoted_stale");
  }

  // Stage the winning entry durably BEFORE cleanup removes any stale unit or process.
  if (winner.source === "installer") {
    winner.entry = durableBrokerEntry();
  } else if (winner.entry.length > 0) {
    const originalEntry = winner.entry;
    const stagedEntry = durableBrokerEntry(originalEntry, winner.version);
    winner.entry = stagedEntry;
    winner.entryMoved = stagedEntry !== originalEntry;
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

function isUserWritableFile(filePath: string): boolean {
  try {
    const parent = dirname(filePath);
    accessSync(parent, constants.W_OK);
    const st = lstatSync(filePath);
    const uid = process.getuid?.();
    return uid === undefined || st.uid === uid;
  } catch {
    return false;
  }
}

async function cleanupAndVerifyStaleLinuxUnits(
  staleCandidates: readonly DiscoveredBrokerCandidate[],
  systemdUserDir: string,
  home: string,
): Promise<boolean> {
  if (staleCandidates.length === 0) return false;
  const uid = process.getuid?.();
  const extraSearchDirs = [
    join(home, ".local", "share", "systemd", "user"),
    ...(uid !== undefined ? [`/run/user/${uid}/systemd/user`] : []),
  ];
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
    } catch {
      /* reset-failed is best-effort for units that were not failed */
    }
    await rm(join(systemdUserDir, stale.id), { force: true });
    await rm(join(systemdUserDir, "default.target.wants", stale.id), { force: true });
    for (const dir of extraSearchDirs) {
      const candidatePath = join(dir, stale.id);
      if (isUserWritableFile(candidatePath)) {
        await rm(candidatePath, { force: true });
      }
    }
    if (stale.filePath && stale.filePath.endsWith(".service") && isUserWritableFile(stale.filePath)) {
      await rm(stale.filePath, { force: true });
    }
  }
  run("systemctl", ["--user", "daemon-reload"]);

  // Verify BOTH live and registered manager inventories are free of stale units.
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
  const remainingRegistered = listRegisteredLinuxBrokerUnits().filter((id) =>
    isStaleLinuxBrokerUnitId(id),
  );
  if (remainingRegistered.length > 0) {
    throw new Error(
      `Stale broker unit registration(s) still present in systemd after cleanup: ${remainingRegistered.join(", ")}`,
    );
  }
  return true;
}

async function cleanupAndVerifyStaleLaunchdUnits(
  staleCandidates: readonly DiscoveredBrokerCandidate[],
  launchAgentsDir: string,
  domain: string,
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
    if (stale.filePath && stale.filePath.endsWith(".plist") && isUserWritableFile(stale.filePath)) {
      await rm(stale.filePath, { force: true });
    }
    if (existsSync(defaultPlist)) {
      throw new Error(`Stale broker plist still exists after cleanup: ${defaultPlist}`);
    }
    if (stale.filePath && existsSync(stale.filePath)) {
      throw new Error(`Stale broker plist still exists after cleanup: ${stale.filePath}`);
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
  const remainingLoaded = listLoadedLaunchdBrokerLabels().filter((label) =>
    isStaleLaunchdBrokerLabel(label),
  );
  if (remainingLoaded.length > 0) {
    throw new Error(
      `Stale broker agent(s) still loaded in launchd after cleanup: ${remainingLoaded.join(", ")}`,
    );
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

function canonicalRegistrationUpToDate(
  canonical: DiscoveredBrokerCandidate | undefined,
  winner: WinningBrokerTarget,
): boolean {
  if (!canonical) return false;
  if (canonical.programMismatch) return false;
  // When the unit/plist file on disk defines an entry or version, judge solely
  // from onDisk so stale loaded manager state can never mask on-disk edits.
  if (canonical.onDisk.entry !== null || canonical.onDisk.version !== null) {
    if (canonical.onDisk.version === null) return false;
    if (compareBrokerVersions(canonical.onDisk.version, winner.version) < 0) return false;
    // Update the canonical registration whenever staging moved the winning entry
    // to a durable path or the winner came from a loaded/live/stale source.
    if (
      (winner.entryMoved ||
        winner.source === "canonical_loaded" ||
        winner.source === "canonical_live" ||
        winner.source === "promoted_stale") &&
      winner.entry.length > 0 &&
      canonical.onDisk.entry !== winner.entry
    ) {
      return false;
    }
    return true;
  }
  // No local entry/version on disk (e.g. external system unit or drop-in only):
  if (canonical.loaded.version === null) return false;
  if (compareBrokerVersions(canonical.loaded.version, winner.version) < 0) return false;
  if (
    winner.entryMoved ||
    winner.source === "canonical_live" ||
    winner.source === "promoted_stale"
  ) {
    return false;
  }
  return true;
}

function liveProcessIsBehind(
  canonical: DiscoveredBrokerCandidate | undefined,
  winner: WinningBrokerTarget,
): boolean {
  if (!canonical || !canonical.active) return false;
  if (canonical.needDaemonReload) return true;
  if (
    canonical.loaded.version !== null &&
    compareBrokerVersions(winner.version, canonical.loaded.version) > 0
  ) {
    return true;
  }
  if (
    canonical.loaded.entry !== null &&
    winner.entry.length > 0 &&
    canonical.loaded.entry !== winner.entry
  ) {
    return true;
  }
  if (canonical.live.version === null) return true;
  if (compareBrokerVersions(winner.version, canonical.live.version) > 0) return true;
  if (
    canonical.live.entry !== null &&
    winner.entry.length > 0 &&
    canonical.live.entry !== winner.entry
  ) {
    return true;
  }
  return false;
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
      const registered = listRegisteredLinuxBrokerUnits();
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
        ...units
          .map((u) => u.id)
          .filter((id) => id === canonicalUnitId || isStaleLinuxBrokerUnitId(id)),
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

      const canonicalEnv = preservedEnvironmentOf(canonicalCandidate);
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
          canonicalEnv.TRUSTY_SQUIRE_PROFILE_DIR?.trim() ||
          (canonicalEnv.HOME
            ? join(canonicalEnv.HOME, ".trusty-squire", "chrome-profile")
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

      if (canonicalEnv.TRUSTY_SQUIRE_BROKER_SOCKET?.trim()) {
        socket = canonicalEnv.TRUSTY_SQUIRE_BROKER_SOCKET.trim();
      } else if (!canonicalCandidate) {
        const legacyForProfile = units.find(
          (unit) => isStaleLinuxBrokerUnitId(unit.id) && unitServesProfile(unit, profile),
        );
        if (legacyForProfile?.environment.TRUSTY_SQUIRE_BROKER_SOCKET?.trim()) {
          socket = legacyForProfile.environment.TRUSTY_SQUIRE_BROKER_SOCKET.trim();
        }
      }

      // If canonical is active and live version wasn't readable from PID/cmdline,
      // probe the live MCP socket so we know what version is actually serving.
      if (canonicalCandidate?.active && canonicalCandidate.live.version === null) {
        const probed = await probeBrokerServingVersion(sharedMcpSocketPath(home, profile));
        if (probed !== null) {
          canonicalCandidate.live.version = probed;
        }
      }

      // Select and stage the winning (version, node, entry) pair BEFORE cleanup.
      const winner = selectAndStageNewestBrokerTarget(canonicalCandidate, staleCandidates);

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

      const environment = buildBrokerEnvironment(
        home,
        profile,
        socket,
        winner.version,
        canonicalEnv,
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

      // Decide registration rewrite and live process restart INDEPENDENTLY.
      const regUpToDate = canonicalRegistrationUpToDate(canonicalCandidate, winner);
      const shouldRewrite =
        !regUpToDate ||
        (!external && winner.source === "installer" && renderSystemdBroker(config) !== prior);
      const rendered = !shouldRewrite
        ? prior
        : external && prior !== null
          ? patchExternalSystemdUnit(prior, config)
          : renderSystemdBroker(config);
      const changed = shouldRewrite && rendered !== prior;
      if (changed) {
        await mkdir(dirname(registration), { recursive: true, mode: 0o700 });
        await writeFile(registration, rendered!, { mode: 0o600 });
        run("systemctl", ["--user", "daemon-reload"]);
      } else if (canonicalCandidate?.needDaemonReload) {
        run("systemctl", ["--user", "daemon-reload"]);
      }

      const needsRestart = active && (changed || liveProcessIsBehind(canonicalCandidate, winner));
      if (!active) {
        run("systemctl", ["--user", "enable", "--now", canonicalUnitId]);
      } else if (needsRestart) {
        run("systemctl", ["--user", "restart", canonicalUnitId]);
      }

      await waitForBrokerListeners(socket, profile, name);
      await verifyServingVersion(sharedMcpSocketPath(home, profile), winner.version, name);
      pruneUnusedBrokerVersions(home, winner.version);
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

      const canonicalEnv = preservedEnvironmentOf(canonicalCandidate);
      // Protect an existing canonical broker's profile location.
      if (canonicalCandidate) {
        const priorProfile =
          canonicalEnv.TRUSTY_SQUIRE_PROFILE_DIR?.trim() ||
          (canonicalEnv.HOME
            ? join(canonicalEnv.HOME, ".trusty-squire", "chrome-profile")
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
        if (canonicalEnv.TRUSTY_SQUIRE_BROKER_SOCKET?.trim()) {
          socket = canonicalEnv.TRUSTY_SQUIRE_BROKER_SOCKET.trim();
        }
      }

      if (canonicalCandidate?.active && canonicalCandidate.live.version === null) {
        const probed = await probeBrokerServingVersion(sharedMcpSocketPath(home, profile));
        if (probed !== null) {
          canonicalCandidate.live.version = probed;
        }
      }

      // Select and stage the winning (version, node, entry) pair BEFORE cleanup.
      const winner = selectAndStageNewestBrokerTarget(canonicalCandidate, staleCandidates);

      await cleanupAndVerifyStaleLaunchdUnits(staleCandidates, launchAgentsDir, domain);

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

      const environment = buildBrokerEnvironment(
        home,
        profile,
        socket,
        winner.version,
        canonicalEnv,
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

      // Decide plist rewrite and live job replacement INDEPENDENTLY.
      const regUpToDate = canonicalRegistrationUpToDate(canonicalCandidate, winner);
      const shouldRewrite =
        !regUpToDate ||
        (!external && winner.source === "installer" && renderLaunchdBroker(config) !== prior);
      const rendered = !shouldRewrite
        ? prior
        : external && prior !== null
          ? patchExternalLaunchdPlist(prior, config)
          : renderLaunchdBroker(config);
      const changed = shouldRewrite && rendered !== prior;
      if (changed) {
        await mkdir(dirname(registration), { recursive: true, mode: 0o700 });
        await writeFile(registration, rendered!, { mode: 0o600 });
      }

      const needsRestart = loaded && (changed || liveProcessIsBehind(canonicalCandidate, winner));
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
      pruneUnusedBrokerVersions(home, winner.version);
    }
  } finally {
    installLock.release();
  }
}
