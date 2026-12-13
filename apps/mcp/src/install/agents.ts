// Agent registry: each entry knows where its MCP config file lives,
// how to merge a `squire` server entry into the existing config, and
// how to detect whether the user has the agent installed.

import { randomUUID } from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  applyEdits as applyJsoncEdits,
  modify as modifyJsonc,
  parse as parseJsonc,
  printParseErrorCode,
  type ParseError,
} from "jsonc-parser";
import { stringify as yamlStringify, parse as yamlParse } from "yaml";
import { stringify as tomlStringify, parse as tomlParse } from "smol-toml";
import { currentCeremonyWriteSignal, throwIfWriteAborted } from "./ceremony-write-signal.js";

// Tests override $HOME to isolate the file system. Node's os.homedir()
// reads from getpwuid_r and ignores $HOME, so we honor HOME first
// (matching the convention every shell uses).
function home(): string {
  return process.env.HOME ?? os.homedir();
}

// VS Code's globalStorage root, OS-specific. Cline (the
// saoudrizwan.claude-dev extension) stores its MCP settings under
// <here>/saoudrizwan.claude-dev/settings/cline_mcp_settings.json. Covers
// vanilla "Code" only — Code-Insiders / VSCodium use sibling dirs and
// would need their own targets if we ever cared about them.
function vscodeGlobalStorage(): string {
  const h = home();
  if (process.platform === "darwin") {
    return path.join(h, "Library", "Application Support", "Code", "User", "globalStorage");
  }
  if (process.platform === "win32") {
    return path.join(
      process.env.APPDATA ?? path.join(h, "AppData", "Roaming"),
      "Code",
      "User",
      "globalStorage",
    );
  }
  return path.join(
    process.env.XDG_CONFIG_HOME ?? path.join(h, ".config"),
    "Code",
    "User",
    "globalStorage",
  );
}

export type AgentTarget =
  | "claude-code"
  | "cursor"
  | "codex"
  | "goose"
  | "cline"
  | "continue"
  | "hermes"
  | "opencode";

export interface AgentDefinition {
  target: AgentTarget;
  display_name: string;
  config_path: () => string;
  // Where this harness loads user-level skills from. Derived via home() /
  // XDG_CONFIG_HOME like config_path() so tests overriding HOME stay isolated.
  skill_path: () => string;
  // Heuristic: is this agent installed on the user's machine? Used
  // when --target isn't supplied so the CLI can prompt with the
  // detected options first.
  detect: () => Promise<boolean>;
  // Read the effective Squire launch environment from this agent's existing
  // config. Connect uses it to re-enter the same account/profile context that
  // the target runtime will launch with. Missing config/entry returns null;
  // malformed config throws so reconnect never falls back to another context.
  readConfigEnv: () => Promise<Record<string, string> | null>;
  // Idempotent: read current config (if any), merge the squire
  // server entry, write back. Preserves user-customised entries.
  writeConfig: (input: WriteConfigInput) => Promise<void>;
}

export interface WriteConfigInput {
  configPath?: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  signal?: AbortSignal;
}

const SERVER_KEY = "squire";
const LEGACY_SERVER_KEYS = ["trustysquire", "trusty-squire"] as const;

// ── Helpers shared across JSON-format agents ─────────────────

async function readJsonIfExists(filePath: string): Promise<Record<string, unknown>> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") return {};
    throw err;
  }
}

type ConfigParser = (raw: string, filePath: string) => unknown;

function parseJsonConfig(raw: string): unknown {
  return JSON.parse(raw);
}

function parseYamlConfig(raw: string): unknown {
  return yamlParse(raw);
}

function parseTomlConfig(raw: string): unknown {
  return tomlParse(raw);
}

function parseJsoncConfig(raw: string, filePath: string): unknown {
  const errors: ParseError[] = [];
  const parsed = parseJsonc(raw, errors, {
    allowTrailingComma: true,
    disallowComments: false,
  });
  if (errors.length > 0) {
    const first = errors[0]!;
    throw new Error(
      `Cannot read agent config ${filePath}: ${printParseErrorCode(first.error)} at offset ${first.offset}`,
    );
  }
  return parsed;
}

async function readConfigObject(
  filePath: string,
  parser: ConfigParser,
): Promise<Record<string, unknown> | null> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") return null;
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = parser(raw, filePath);
  } catch {
    // Parser diagnostics can quote the offending source line. Config files may
    // contain credentials, so keep the user-facing error structural only.
    throw new Error(`Cannot read agent config ${filePath}: invalid syntax`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Cannot read agent config ${filePath}: expected an object`);
  }
  return parsed as Record<string, unknown>;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringEnvironment(
  entry: unknown,
  field: "env" | "envs" | "environment",
  filePath: string,
): Record<string, string> | null {
  if (entry === undefined) return null;
  const server = record(entry);
  if (server === null) {
    throw new Error(`Cannot read agent config ${filePath}: squire entry must be an object`);
  }
  if (server[field] === undefined) return null;
  const env = record(server[field]);
  if (env === null) {
    throw new Error(`Cannot read agent config ${filePath}: squire ${field} must be an object`);
  }
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") {
      result[key] = value;
    } else if (
      key === "TRUSTY_SQUIRE_PROFILE_DIR" ||
      key === "TRUSTY_SQUIRE_ACCOUNT_ID" ||
      key === "TRUSTY_SQUIRE_AGENT_IDENTITY"
    ) {
      throw new Error(`Cannot read agent config ${filePath}: ${key} must be a string`);
    }
  }
  return result;
}

async function readMappedServerEnv(
  filePath: string,
  parser: ConfigParser,
  containerKey: string,
  field: "env" | "envs" | "environment",
): Promise<Record<string, string> | null> {
  const data = await readConfigObject(filePath, parser);
  if (data === null) return null;
  if (data[containerKey] === undefined) return null;
  const container = record(data[containerKey]);
  if (container === null) {
    throw new Error(`Cannot read agent config ${filePath}: ${containerKey} must be an object`);
  }
  return stringEnvironment(container[SERVER_KEY], field, filePath);
}

async function writeJson(filePath: string, data: unknown, signal?: AbortSignal): Promise<void> {
  // Atomic write: ~/.claude.json holds the user's entire Claude Code
  // state, so a torn write would be catastrophic. Write a temp file on
  // the same filesystem, then rename (atomic) over the target.
  await writeTextAtomic(filePath, JSON.stringify(data, null, 2) + "\n", 0o600, signal);
}

// Merge a `squire` entry into the standard mcpServers map without
// clobbering other entries the user has added.
// Read the env block off a previously-written server entry, if any.
// Env-key field names differ across agents ("env" vs "envs"); caller passes
// the right one.
// Env keys written by past versions that are now dead code. The writeConfig merge
// keeps prior keys (so an omitted flag isn't wiped), which means a removed flag
// would otherwise linger in a user's config forever — it must be pruned
// explicitly. Prune here, at the single source of priorEnv, so every agent's
// merge drops them on the next connect. The old planner and the old global
// browser proxy setting are both retired.
const DEAD_ENV_KEYS: ReadonlySet<string> = new Set([
  "UNIVERSAL_BOT_PREFER_CHEAP",
  "UNIVERSAL_BOT_PROXY_" + "URL",
]);
const NON_PERSISTENT_ENV_KEYS: ReadonlySet<string> = new Set([
  ...DEAD_ENV_KEYS,
  "TRUSTY_SQUIRE_REGISTRY_URL",
]);

function priorServerEnv(
  existing: unknown,
  field: "env" | "envs" | "environment",
): Record<string, string> {
  if (existing === undefined || existing === null || typeof existing !== "object") {
    return {};
  }
  const prior = (existing as Record<string, unknown>)[field];
  if (prior === undefined || prior === null || typeof prior !== "object") {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(prior as Record<string, unknown>)) {
    if (typeof v === "string" && !NON_PERSISTENT_ENV_KEYS.has(k)) out[k] = v;
  }
  return out;
}

// Serialize atomic renames per canonical destination path so an in-flight
// rename from an earlier ceremony cannot finish after a newer ceremony's rename
// and overwrite the newer binding. Waiters check cancellation while queued and
// again after acquiring their slot; ceremony expiry never waits on this queue.
const pathCommitQueues = new Map<string, Promise<void>>();

async function awaitOrAbort(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (signal === undefined) {
    await promise;
    return;
  }
  throwIfWriteAborted(signal);
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      try {
        throwIfWriteAborted(signal);
      } catch (err) {
        reject(err);
      }
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([promise, aborted]);
  } finally {
    if (onAbort !== undefined) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

async function withPathCommitSlot<T>(
  commitKey: string,
  signal: AbortSignal | undefined,
  commit: () => Promise<T>,
): Promise<T> {
  throwIfWriteAborted(signal);
  const previous = pathCommitQueues.get(commitKey);
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = (previous ?? Promise.resolve()).then(() => current);
  pathCommitQueues.set(commitKey, tail);
  void tail.finally(() => {
    if (pathCommitQueues.get(commitKey) === tail) {
      pathCommitQueues.delete(commitKey);
    }
  });
  try {
    if (previous !== undefined) {
      await awaitOrAbort(previous, signal);
    }
    throwIfWriteAborted(signal);
    return await commit();
  } finally {
    release();
  }
}

async function writeTextAtomic(
  filePath: string,
  contents: string,
  mode = 0o600,
  signal?: AbortSignal,
): Promise<void> {
  throwIfWriteAborted(signal);
  let writePath = filePath;
  try {
    if ((await fs.lstat(filePath)).isSymbolicLink()) {
      const linkedPath = path.resolve(path.dirname(filePath), await fs.readlink(filePath));
      try {
        writePath = await fs.realpath(linkedPath);
      } catch (err) {
        if ((err as { code?: string }).code !== "ENOENT") throw err;
        writePath = linkedPath;
      }
    }
  } catch (err) {
    if ((err as { code?: string }).code !== "ENOENT") throw err;
  }
  throwIfWriteAborted(signal);
  await fs.mkdir(path.dirname(writePath), { recursive: true });
  throwIfWriteAborted(signal);
  const canonicalDir = await fs
    .realpath(path.dirname(writePath))
    .catch(() => path.resolve(path.dirname(writePath)));
  const commitKey = path.join(canonicalDir, path.basename(writePath));
  const tmp = `${writePath}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await fs.writeFile(tmp, contents, { mode, ...(signal !== undefined ? { signal } : {}) });
    await withPathCommitSlot(commitKey, signal, async () => {
      await fs.rename(tmp, writePath);
    });
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

async function mergeMcpServersJson(filePath: string, input: WriteConfigInput): Promise<void> {
  const signal = input.signal ?? currentCeremonyWriteSignal();
  throwIfWriteAborted(signal);
  const existing = await readJsonIfExists(filePath);
  const servers =
    existing.mcpServers !== undefined && typeof existing.mcpServers === "object"
      ? (existing.mcpServers as Record<string, unknown>)
      : {};
  const priorEnv = priorServerEnv(servers[SERVER_KEY], "env");
  servers[SERVER_KEY] = {
    command: input.command,
    args: input.args,
    env: { ...priorEnv, ...input.env },
  };
  existing.mcpServers = servers;
  await writeJson(filePath, existing, signal);
}

// ── claude-code ──────────────────────────────────────────────

const claudeCode: AgentDefinition = {
  target: "claude-code",
  display_name: "Claude Code",
  config_path: () => path.join(home(), ".claude.json"),
  skill_path: () => path.join(home(), ".claude", "skills", "trusty-squire", "SKILL.md"),
  detect: async () => exists(path.join(home(), ".claude")),
  readConfigEnv: async () =>
    readMappedServerEnv(claudeCode.config_path(), parseJsonConfig, "mcpServers", "env"),
  writeConfig: async (input) =>
    mergeMcpServersJson(input.configPath ?? claudeCode.config_path(), input),
};

// Claude Code matches permission rules on `mcp__<mcpServers-key>__<tool>`,
// and our server is registered under the "squire" key (SERVER_KEY).
// Pre-allow the safe, high-frequency credential tools so the agent isn't
// prompted on every call. Vouch-gated metadata edit/delete stay on
// default-confirm as a second local safety signal in addition to their
// required phone approval.
const CLAUDE_PERMISSION_ALLOW = [
  `mcp__${SERVER_KEY}__use_credential`,
  `mcp__${SERVER_KEY}__list_credentials`,
  `mcp__${SERVER_KEY}__store_credential`,
];

// Merge the credential tool allowlist into ~/.claude/settings.json
// without clobbering the user's existing permissions. Idempotent.
// Returns the settings path written.
export async function writeClaudeCodePermissions(signal?: AbortSignal): Promise<string> {
  const effectiveSignal = signal ?? currentCeremonyWriteSignal();
  throwIfWriteAborted(effectiveSignal);
  const filePath = path.join(home(), ".claude", "settings.json");
  const existing = await readJsonIfExists(filePath);
  const permissions =
    existing.permissions !== undefined && typeof existing.permissions === "object"
      ? (existing.permissions as Record<string, unknown>)
      : {};
  const allow = Array.isArray(permissions.allow)
    ? (permissions.allow.filter((x) => typeof x === "string") as string[])
    : [];
  for (const rule of CLAUDE_PERMISSION_ALLOW) {
    if (!allow.includes(rule)) allow.push(rule);
  }
  permissions.allow = allow;
  existing.permissions = permissions;
  await writeJson(filePath, existing, effectiveSignal);
  return filePath;
}

// ── cursor ──────────────────────────────────────────────────

const cursor: AgentDefinition = {
  target: "cursor",
  display_name: "Cursor",
  config_path: () => path.join(home(), ".cursor", "mcp.json"),
  skill_path: () => path.join(home(), ".cursor", "skills", "trusty-squire", "SKILL.md"),
  detect: async () => exists(path.join(home(), ".cursor")),
  readConfigEnv: async () =>
    readMappedServerEnv(cursor.config_path(), parseJsonConfig, "mcpServers", "env"),
  writeConfig: async (input) =>
    mergeMcpServersJson(input.configPath ?? cursor.config_path(), input),
};

// ── goose ───────────────────────────────────────────────────
//
// Modern goose (the Rust CLI + Desktop) reads ~/.config/goose/
// config.yaml with an `extensions` map. (`profiles.yaml` was the old
// pre-1.0 Python goose — writing there leaves the extension invisible
// and makes detect() miss an installed goose.) We merge into
// `extensions.squire`, preserving the user's other extensions, and
// write the full entry shape goose expects — `enabled` and `name`
// included, or goose treats the extension as absent.

const goose: AgentDefinition = {
  target: "goose",
  display_name: "Goose",
  config_path: () =>
    path.join(process.env.XDG_CONFIG_HOME ?? path.join(home(), ".config"), "goose", "config.yaml"),
  skill_path: () =>
    path.join(path.dirname(goose.config_path()), "skills", "trusty-squire", "SKILL.md"),
  detect: async () => exists(goose.config_path()),
  readConfigEnv: async () =>
    readMappedServerEnv(goose.config_path(), parseYamlConfig, "extensions", "envs"),
  writeConfig: async (input) => {
    const signal = input.signal ?? currentCeremonyWriteSignal();
    throwIfWriteAborted(signal);
    const filePath = input.configPath ?? goose.config_path();
    let data: Record<string, unknown> = {};
    try {
      const raw = await fs.readFile(filePath, "utf8");
      const parsed = yamlParse(raw);
      if (parsed !== null && typeof parsed === "object") {
        data = parsed as Record<string, unknown>;
      }
    } catch (err) {
      if ((err as { code?: string }).code !== "ENOENT") throw err;
    }
    const extensions =
      data.extensions !== undefined && typeof data.extensions === "object"
        ? (data.extensions as Record<string, unknown>)
        : {};
    // Merge env on top of any previously-set vars rather than replacing
    // wholesale. Same regression class as the JSON-mcp-servers path —
    // see priorServerEnv() comment. Also absorb envs from legacy Goose
    // entries (`trustysquire` / `trusty-squire`) before deleting them so
    // old pinned packages cannot keep exposing stale tools.
    const legacyEnvs = LEGACY_SERVER_KEYS.reduce<Record<string, string>>(
      (acc, key) => ({ ...acc, ...priorServerEnv(extensions[key], "envs") }),
      {},
    );
    const priorEnvs = {
      ...legacyEnvs,
      ...priorServerEnv(extensions[SERVER_KEY], "envs"),
    };
    for (const key of LEGACY_SERVER_KEYS) {
      delete extensions[key];
    }
    extensions[SERVER_KEY] = {
      type: "stdio",
      name: SERVER_KEY,
      cmd: input.command,
      args: input.args,
      envs: { ...priorEnvs, ...input.env },
      // goose treats a missing `enabled` as not-loaded and surfaces the
      // extension by `name` — both are required for it to appear.
      enabled: true,
      bundled: false,
      description:
        "Trusty Squire gives coding agents the ability to provision, ship, and pay — without your keys or card ever leaving the vault.",
      timeout: 300,
    };
    data.extensions = extensions;
    await writeTextAtomic(filePath, yamlStringify(data), 0o600, signal);
  },
};

// ── hermes ──────────────────────────────────────────────────

// Hermes Agent (Nous Research) is MCP-native and reads ~/.hermes/config.yaml
// with an `mcp_servers` MAP keyed by a chosen name. A stdio entry uses
// `command`/`args`/`env` (NOT goose's cmd/envs) plus an optional `enabled`.
// We merge into `mcp_servers.squire`, preserving the user's other servers and
// their prior env (present-flag wins, absent-flag preserves) — and absorb env
// from legacy-keyed entries before deleting them so a stale pin can't linger.

const hermes: AgentDefinition = {
  target: "hermes",
  display_name: "Hermes",
  config_path: () => path.join(home(), ".hermes", "config.yaml"),
  skill_path: () => path.join(home(), ".hermes", "skills", "trusty-squire", "SKILL.md"),
  detect: async () => exists(path.join(home(), ".hermes")),
  readConfigEnv: async () =>
    readMappedServerEnv(hermes.config_path(), parseYamlConfig, "mcp_servers", "env"),
  writeConfig: async (input) => {
    const signal = input.signal ?? currentCeremonyWriteSignal();
    throwIfWriteAborted(signal);
    const filePath = input.configPath ?? hermes.config_path();
    let data: Record<string, unknown> = {};
    try {
      const raw = await fs.readFile(filePath, "utf8");
      const parsed = yamlParse(raw);
      if (parsed !== null && typeof parsed === "object") {
        data = parsed as Record<string, unknown>;
      }
    } catch (err) {
      if ((err as { code?: string }).code !== "ENOENT") throw err;
    }
    const servers =
      data.mcp_servers !== undefined && typeof data.mcp_servers === "object"
        ? (data.mcp_servers as Record<string, unknown>)
        : {};
    const legacyEnvs = LEGACY_SERVER_KEYS.reduce<Record<string, string>>(
      (acc, key) => ({ ...acc, ...priorServerEnv(servers[key], "env") }),
      {},
    );
    const priorEnv = {
      ...legacyEnvs,
      ...priorServerEnv(servers[SERVER_KEY], "env"),
    };
    for (const key of LEGACY_SERVER_KEYS) {
      delete servers[key];
    }
    servers[SERVER_KEY] = {
      command: input.command,
      args: input.args,
      env: { ...priorEnv, ...input.env },
      enabled: true,
    };
    data.mcp_servers = servers;
    await writeTextAtomic(filePath, yamlStringify(data), 0o600, signal);
  },
};

// ── cline ───────────────────────────────────────────────────

const cline: AgentDefinition = {
  target: "cline",
  display_name: "Cline",
  // Cline is a VS Code extension (saoudrizwan.claude-dev) — its MCP
  // settings live in the extension's globalStorage, not the
  // ~/.cline/mcp_config.json the installer once wrote (which Cline
  // never reads). Same bug class as the pre-0.4.2 goose path.
  config_path: () =>
    path.join(
      vscodeGlobalStorage(),
      "saoudrizwan.claude-dev",
      "settings",
      "cline_mcp_settings.json",
    ),
  skill_path: () => path.join(home(), ".cline", "skills", "trusty-squire", "SKILL.md"),
  detect: async () => exists(path.join(vscodeGlobalStorage(), "saoudrizwan.claude-dev")),
  readConfigEnv: async () =>
    readMappedServerEnv(cline.config_path(), parseJsonConfig, "mcpServers", "env"),
  writeConfig: async (input) => mergeMcpServersJson(input.configPath ?? cline.config_path(), input),
};

// ── continue ────────────────────────────────────────────────

const continueAgent: AgentDefinition = {
  target: "continue",
  display_name: "Continue",
  config_path: () => path.join(home(), ".continue", "config.yaml"),
  skill_path: () => path.join(home(), ".continue", "skills", "trusty-squire", "SKILL.md"),
  detect: async () => exists(path.join(home(), ".continue")),
  readConfigEnv: async () => {
    const data = await readConfigObject(continueAgent.config_path(), parseYamlConfig);
    if (data === null || data.mcpServers === undefined) return null;
    if (!Array.isArray(data.mcpServers)) {
      throw new Error(
        `Cannot read agent config ${continueAgent.config_path()}: mcpServers must be an array`,
      );
    }
    return stringEnvironment(
      data.mcpServers.find((entry) => record(entry)?.name === SERVER_KEY),
      "env",
      continueAgent.config_path(),
    );
  },
  writeConfig: async (input) => {
    const signal = input.signal ?? currentCeremonyWriteSignal();
    throwIfWriteAborted(signal);
    const filePath = input.configPath ?? continueAgent.config_path();
    let data: Record<string, unknown> = {};
    try {
      const raw = await fs.readFile(filePath, "utf8");
      const parsed = yamlParse(raw);
      if (parsed !== null && typeof parsed === "object") {
        data = parsed as Record<string, unknown>;
      }
    } catch (err) {
      if ((err as { code?: string }).code !== "ENOENT") throw err;
    }
    const mcpServers =
      data.mcpServers !== undefined && Array.isArray(data.mcpServers)
        ? (data.mcpServers as Array<Record<string, unknown>>)
        : [];
    // Merge env from any prior entry — same env-clobber regression
    // class as the JSON-mcp-servers path; see priorServerEnv().
    const priorEntry = mcpServers.find((s) => s.name === SERVER_KEY);
    const priorEnv = priorServerEnv(priorEntry, "env");
    const filtered = mcpServers.filter((s) => s.name !== SERVER_KEY);
    filtered.push({
      name: SERVER_KEY,
      command: input.command,
      args: input.args,
      env: { ...priorEnv, ...input.env },
    });
    data.mcpServers = filtered;
    await writeTextAtomic(filePath, yamlStringify(data), 0o600, signal);
  },
};

// ── codex ───────────────────────────────────────────────────
//
// Codex CLI reads ~/.codex/config.toml — TOML, not JSON. MCP servers
// live under `[mcp_servers.<name>]` tables. We parse + merge + write
// back via smol-toml so the user's other config.toml entries (model,
// approval policy, sandbox mode, etc.) survive untouched.

const codex: AgentDefinition = {
  target: "codex",
  display_name: "Codex CLI",
  config_path: () => path.join(home(), ".codex", "config.toml"),
  skill_path: () => path.join(home(), ".codex", "skills", "trusty-squire", "SKILL.md"),
  detect: async () => exists(path.join(home(), ".codex")),
  readConfigEnv: async () =>
    readMappedServerEnv(codex.config_path(), parseTomlConfig, "mcp_servers", "env"),
  writeConfig: async (input) => {
    const signal = input.signal ?? currentCeremonyWriteSignal();
    throwIfWriteAborted(signal);
    const filePath = input.configPath ?? codex.config_path();
    let data: Record<string, unknown> = {};
    try {
      const raw = await fs.readFile(filePath, "utf8");
      const parsed = tomlParse(raw);
      if (parsed !== null && typeof parsed === "object") {
        data = parsed as Record<string, unknown>;
      }
    } catch (err) {
      if ((err as { code?: string }).code !== "ENOENT") throw err;
    }
    const servers =
      data.mcp_servers !== undefined && typeof data.mcp_servers === "object"
        ? (data.mcp_servers as Record<string, unknown>)
        : {};
    // Merge env — see priorServerEnv() comment.
    const priorEnv = priorServerEnv(servers[SERVER_KEY], "env");
    servers[SERVER_KEY] = {
      command: input.command,
      args: input.args,
      env: { ...priorEnv, ...input.env },
    };
    data.mcp_servers = servers;
    await writeTextAtomic(filePath, tomlStringify(data), 0o600, signal);
  },
};

// ── opencode ────────────────────────────────────────────────
//
// OpenCode reads a global JSON/JSONC config whose MCP shape differs from the
// other JSON hosts: `mcp` (not `mcpServers`), a combined command array, and
// `environment` (not `env`). Use jsonc-parser's surgical edits so comments,
// trailing commas, and unrelated user settings survive a reconnect.

function expandHome(filePath: string): string {
  if (filePath === "~") return home();
  if (filePath.startsWith(`~${path.sep}`) || filePath.startsWith("~/")) {
    return path.join(home(), filePath.slice(2));
  }
  return filePath;
}

function opencodeConfigDir(): string {
  return path.join(process.env.XDG_CONFIG_HOME ?? path.join(home(), ".config"), "opencode");
}

function opencodeConfigPath(): string {
  const configured = process.env.OPENCODE_CONFIG?.trim();
  if (configured) return path.resolve(expandHome(configured));

  const configDir = opencodeConfigDir();
  const jsoncPath = path.join(configDir, "opencode.jsonc");
  const jsonPath = path.join(configDir, "opencode.json");
  // OpenCode loads JSONC after JSON when both exist, so update the effective
  // higher-precedence file instead of writing an entry that JSONC can mask.
  if (existsSync(jsoncPath)) return jsoncPath;
  return jsonPath;
}

function executableOnPath(command: string): boolean {
  const pathValue = process.env.PATH;
  if (!pathValue) return false;
  const extensions =
    process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";") : [""];
  return pathValue
    .split(path.delimiter)
    .some((directory) =>
      extensions.some((extension) => existsSync(path.join(directory, `${command}${extension}`))),
    );
}

const JSONC_FORMATTING = {
  insertSpaces: true,
  tabSize: 2,
  eol: "\n",
} as const;

function applyJsoncValue(raw: string, jsonPath: (string | number)[], value: unknown): string {
  return applyJsoncEdits(
    raw,
    modifyJsonc(raw, jsonPath, value, { formattingOptions: JSONC_FORMATTING }),
  );
}

async function writeOpenCodeConfig(filePath: string, input: WriteConfigInput): Promise<void> {
  const signal = input.signal ?? currentCeremonyWriteSignal();
  throwIfWriteAborted(signal);
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (err) {
    if ((err as { code?: string }).code !== "ENOENT") throw err;
    raw = "{}\n";
  }
  if (raw.trim() === "") raw = "{}\n";

  const errors: ParseError[] = [];
  const parsed = parseJsonc(raw, errors, {
    allowTrailingComma: true,
    disallowComments: false,
  });
  if (errors.length > 0) {
    const first = errors[0]!;
    throw new Error(
      `Cannot update OpenCode config ${filePath}: ${printParseErrorCode(first.error)} at offset ${first.offset}`,
    );
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Cannot update OpenCode config ${filePath}: expected a JSON object`);
  }

  const data = parsed as Record<string, unknown>;
  const mcpIsObject =
    data.mcp !== undefined &&
    data.mcp !== null &&
    typeof data.mcp === "object" &&
    !Array.isArray(data.mcp);
  const servers = mcpIsObject ? (data.mcp as Record<string, unknown>) : {};
  const legacyEnvironments = LEGACY_SERVER_KEYS.reduce<Record<string, string>>(
    (acc, key) => ({ ...acc, ...priorServerEnv(servers[key], "environment") }),
    {},
  );
  const priorEnvironment = {
    ...legacyEnvironments,
    ...priorServerEnv(servers[SERVER_KEY], "environment"),
  };
  const squire = {
    type: "local",
    command: [input.command, ...input.args],
    environment: { ...priorEnvironment, ...input.env },
    enabled: true,
    timeout: 30_000,
  };

  let updated = raw;
  if (typeof data.$schema !== "string") {
    updated = applyJsoncValue(updated, ["$schema"], "https://opencode.ai/config.json");
  }
  if (data.mcp !== undefined && !mcpIsObject) {
    updated = applyJsoncValue(updated, ["mcp"], {});
  }
  for (const key of LEGACY_SERVER_KEYS) {
    if (servers[key] !== undefined) {
      updated = applyJsoncValue(updated, ["mcp", key], undefined);
    }
  }
  updated = applyJsoncValue(updated, ["mcp", SERVER_KEY], squire);
  if (!updated.endsWith("\n")) updated += "\n";
  await writeTextAtomic(filePath, updated, 0o600, signal);
}

const opencode: AgentDefinition = {
  target: "opencode",
  display_name: "OpenCode",
  config_path: opencodeConfigPath,
  skill_path: () =>
    path.join(path.dirname(opencodeConfigPath()), "skills", "trusty-squire", "SKILL.md"),
  detect: async () =>
    (await exists(opencodeConfigPath())) ||
    (await exists(opencodeConfigDir())) ||
    executableOnPath("opencode"),
  readConfigEnv: async () =>
    readMappedServerEnv(opencode.config_path(), parseJsoncConfig, "mcp", "environment"),
  writeConfig: async (input) =>
    writeOpenCodeConfig(input.configPath ?? opencode.config_path(), input),
};

export const AGENTS: Record<AgentTarget, AgentDefinition> = {
  "claude-code": claudeCode,
  cursor,
  codex,
  goose,
  cline,
  continue: continueAgent,
  hermes,
  opencode,
};

export function bundledSkillPath(): string {
  return fileURLToPath(new URL("../../assets/skill/SKILL.md", import.meta.url));
}

// Install or refresh Trusty Squire's bundled SKILL.md into the target
// harness's skills directory. Always overwrites atomically so re-running
// `connect` upgrades stale v1 skill files.
export async function writeAgentSkill(
  target: AgentTarget,
  skillPath?: string,
  signal?: AbortSignal,
): Promise<string> {
  const effectiveSignal = signal ?? currentCeremonyWriteSignal();
  throwIfWriteAborted(effectiveSignal);
  const contents = await fs.readFile(bundledSkillPath(), "utf8");
  const destination = skillPath ?? AGENTS[target].skill_path();
  await writeTextAtomic(destination, contents, 0o644, effectiveSignal);
  return destination;
}

export async function detectInstalledAgents(): Promise<AgentDefinition[]> {
  const out: AgentDefinition[] = [];
  for (const agent of Object.values(AGENTS)) {
    if (await agent.detect()) out.push(agent);
  }
  return out;
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}
