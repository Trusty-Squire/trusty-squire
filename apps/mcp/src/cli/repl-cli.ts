import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import process from "node:process";
import type { Readable, Writable } from "node:stream";
import { randomUUID } from "node:crypto";
import { connectBroker, resolveBrokerSocket } from "../bot/broker/discovery.js";
import {
  supportsBrokerMultiSessionV1,
  supportsBrokerRpcV1,
  type BrokerAccount,
  type BrokerCallReceipt,
  type BrokerRpcResponse,
  type NeedsOwnerActionStatus,
} from "../bot/broker/protocol.js";
import { BrokerRefusal } from "../bot/broker/refusal.js";
import { readBrokerAccountBinding } from "../bot/broker/account-binding.js";
import { resolveNamedProfileDir, validateNamedProfileSlug } from "../bot/profile.js";
import { BrokerClient } from "../bot/broker/transport.js";
import type { ReplTurnResult } from "../bot/repl/protocol.js";
import {
  createWireReplWorkerHost,
  type WireReplWorkerHostOptions,
} from "../bot/repl/worker-host.js";
import { createSessionGuard, type SessionGuard } from "../session-guard.js";
import { resolveProfileAccountId, resolveProfileFromEnv } from "../profile-env.js";

export const CLI_EXIT_OK = 0;
export const CLI_EXIT_RUNTIME_ERROR = 1;
export const CLI_EXIT_USAGE_ERROR = 2;
export const CLI_EXIT_TIMEOUT_OR_CRASH = 3;
export const CLI_EXIT_BROKER_UNAVAILABLE = 4;
export const CLI_EXIT_OUTCOME_UNKNOWN = 5;

const VALID_HTTP_METHOD_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,16}$/;

export interface ReplCliIo {
  stdin?: Readable;
  stdout?: Writable;
  stderr?: Writable;
  isTTY?: boolean;
  env?: NodeJS.ProcessEnv;
  guard?: Pick<SessionGuard, "bind">;
  hostOptions?: WireReplWorkerHostOptions;
}

interface AccountIo {
  guard: ReplCliIo["guard"];
  env: NodeJS.ProcessEnv;
}

interface ParsedReplArgs {
  code?: string;
  sessionId?: string;
  resumeToken?: string;
  url?: string;
  profile?: string;
  /** Set when `profile` came from TRUSTY_SQUIRE_PROFILE rather than --profile. */
  profileFromEnv?: boolean;
  ephemeral: boolean;
  timeoutMs?: number;
  interactive: boolean;
  close: boolean;
  keepOpen: boolean;
  json: boolean;
  socketPath?: string;
  help: boolean;
}

interface ParsedExecArgs extends ParsedReplArgs {
  filePath?: string;
  fromStdin: boolean;
}

interface ParsedFetchArgs {
  credentialId?: string;
  url?: string;
  method?: string;
  headers: Record<string, string>;
  body?: string;
  json: boolean;
  socketPath?: string;
  help: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readNextFlagValue(args: readonly string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (value === undefined) {
    throw new Error(`Missing value for ${flag}`);
  }
  return value;
}

function parsePositiveTimeout(raw: string): number {
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 100 || parsed > 120_000) {
    throw new Error(`Invalid --timeout value "${raw}" (expected integer 100..120000 ms)`);
  }
  return parsed;
}

function parseHeaderArg(raw: string): [string, string] {
  const colon = raw.indexOf(":");
  if (colon <= 0) {
    throw new Error(`Invalid header "${raw}" (expected "Name: Value")`);
  }
  const key = raw.slice(0, colon).trim();
  const value = raw.slice(colon + 1).trim();
  if (key.length === 0) {
    throw new Error(`Invalid header "${raw}" (empty header name)`);
  }
  return [key, value];
}

export function parseReplArgs(args: readonly string[]): ParsedReplArgs {
  const out: ParsedReplArgs = {
    ephemeral: false,
    interactive: false,
    close: false,
    keepOpen: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "-h" || arg === "--help") {
      out.help = true;
    } else if (arg === "-i" || arg === "--interactive") {
      out.interactive = true;
    } else if (arg === "--json") {
      out.json = true;
    } else if (arg === "--close") {
      out.close = true;
    } else if (arg === "--keep-open") {
      out.keepOpen = true;
    } else if (arg === "--ephemeral") {
      out.ephemeral = true;
    } else if (arg === "--profile") {
      out.profile = readNextFlagValue(args, i, arg);
      i += 1;
    } else if (arg.startsWith("--profile=")) {
      out.profile = arg.slice("--profile=".length);
    } else if (arg === "-e" || arg === "--eval") {
      out.code = readNextFlagValue(args, i, arg);
      i += 1;
    } else if (arg.startsWith("--eval=")) {
      out.code = arg.slice("--eval=".length);
    } else if (arg === "--session") {
      out.sessionId = readNextFlagValue(args, i, arg);
      i += 1;
    } else if (arg.startsWith("--session=")) {
      out.sessionId = arg.slice("--session=".length);
    } else if (arg === "--resume-token") {
      out.resumeToken = readNextFlagValue(args, i, arg);
      i += 1;
    } else if (arg.startsWith("--resume-token=")) {
      out.resumeToken = arg.slice("--resume-token=".length);
    } else if (arg === "--url") {
      out.url = readNextFlagValue(args, i, arg);
      i += 1;
    } else if (arg.startsWith("--url=")) {
      out.url = arg.slice("--url=".length);
    } else if (arg === "--timeout") {
      out.timeoutMs = parsePositiveTimeout(readNextFlagValue(args, i, arg));
      i += 1;
    } else if (arg.startsWith("--timeout=")) {
      out.timeoutMs = parsePositiveTimeout(arg.slice("--timeout=".length));
    } else if (arg === "--socket") {
      out.socketPath = readNextFlagValue(args, i, arg);
      i += 1;
    } else if (arg.startsWith("--socket=")) {
      out.socketPath = arg.slice("--socket=".length);
    } else {
      throw new Error(`Unknown option for repl: ${arg}`);
    }
  }
  return out;
}

export function parseExecArgs(args: readonly string[]): ParsedExecArgs {
  const out: ParsedExecArgs = {
    ephemeral: false,
    interactive: false,
    close: false,
    keepOpen: false,
    json: false,
    help: false,
    fromStdin: false,
  };
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "-h" || arg === "--help") {
      out.help = true;
    } else if (arg === "--json") {
      out.json = true;
    } else if (arg === "--close") {
      out.close = true;
    } else if (arg === "--keep-open") {
      out.keepOpen = true;
    } else if (arg === "--ephemeral") {
      out.ephemeral = true;
    } else if (arg === "--profile") {
      out.profile = readNextFlagValue(args, i, arg);
      i += 1;
    } else if (arg.startsWith("--profile=")) {
      out.profile = arg.slice("--profile=".length);
    } else if (arg === "-e" || arg === "--eval") {
      out.code = readNextFlagValue(args, i, arg);
      i += 1;
    } else if (arg.startsWith("--eval=")) {
      out.code = arg.slice("--eval=".length);
    } else if (arg === "--session") {
      out.sessionId = readNextFlagValue(args, i, arg);
      i += 1;
    } else if (arg.startsWith("--session=")) {
      out.sessionId = arg.slice("--session=".length);
    } else if (arg === "--resume-token") {
      out.resumeToken = readNextFlagValue(args, i, arg);
      i += 1;
    } else if (arg.startsWith("--resume-token=")) {
      out.resumeToken = arg.slice("--resume-token=".length);
    } else if (arg === "--url") {
      out.url = readNextFlagValue(args, i, arg);
      i += 1;
    } else if (arg.startsWith("--url=")) {
      out.url = arg.slice("--url=".length);
    } else if (arg === "--timeout") {
      out.timeoutMs = parsePositiveTimeout(readNextFlagValue(args, i, arg));
      i += 1;
    } else if (arg.startsWith("--timeout=")) {
      out.timeoutMs = parsePositiveTimeout(arg.slice("--timeout=".length));
    } else if (arg === "--socket") {
      out.socketPath = readNextFlagValue(args, i, arg);
      i += 1;
    } else if (arg.startsWith("--socket=")) {
      out.socketPath = arg.slice("--socket=".length);
    } else if (arg === "-") {
      out.fromStdin = true;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option for exec: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }
  if (positionals.length > 1) {
    throw new Error(`Unexpected extra arguments: ${positionals.slice(1).join(" ")}`);
  }
  if (positionals.length === 1) {
    out.filePath = positionals[0]!;
  }
  return out;
}

export function parseFetchArgs(args: readonly string[]): ParsedFetchArgs {
  const out: ParsedFetchArgs = { headers: {}, json: false, help: false };
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "-h" || arg === "--help") {
      out.help = true;
    } else if (arg === "--json") {
      out.json = true;
    } else if (arg === "-X" || arg === "--method") {
      const upper = readNextFlagValue(args, i, arg).trim().toUpperCase();
      if (!VALID_HTTP_METHOD_RE.test(upper)) {
        throw new Error(`Invalid HTTP method "${upper}"`);
      }
      out.method = upper;
      i += 1;
    } else if (arg.startsWith("--method=")) {
      const upper = arg.slice("--method=".length).trim().toUpperCase();
      if (!VALID_HTTP_METHOD_RE.test(upper)) {
        throw new Error(`Invalid HTTP method "${upper}"`);
      }
      out.method = upper;
    } else if (arg === "-H" || arg === "--header") {
      const [key, value] = parseHeaderArg(readNextFlagValue(args, i, arg));
      out.headers[key] = value;
      i += 1;
    } else if (arg.startsWith("--header=")) {
      const [key, value] = parseHeaderArg(arg.slice("--header=".length));
      out.headers[key] = value;
    } else if (arg === "-d" || arg === "--data") {
      out.body = readNextFlagValue(args, i, arg);
      i += 1;
    } else if (arg.startsWith("--data=")) {
      out.body = arg.slice("--data=".length);
    } else if (arg === "-c" || arg === "--credential") {
      out.credentialId = readNextFlagValue(args, i, arg);
      i += 1;
    } else if (arg.startsWith("--credential=")) {
      out.credentialId = arg.slice("--credential=".length);
    } else if (arg === "--url") {
      out.url = readNextFlagValue(args, i, arg);
      i += 1;
    } else if (arg.startsWith("--url=")) {
      out.url = arg.slice("--url=".length);
    } else if (arg === "--socket") {
      out.socketPath = readNextFlagValue(args, i, arg);
      i += 1;
    } else if (arg.startsWith("--socket=")) {
      out.socketPath = arg.slice("--socket=".length);
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option for fetch: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }
  if (out.credentialId === undefined && positionals.length > 0) {
    out.credentialId = positionals.shift()!;
  }
  if (out.url === undefined && positionals.length > 0) {
    out.url = positionals.shift()!;
  }
  if (positionals.length > 0) {
    throw new Error(`Unexpected extra arguments: ${positionals.join(" ")}`);
  }
  return out;
}

export function exitCodeForTurnResult(turn: ReplTurnResult): number {
  const code = turn.error?.code;
  // Reconciliation-required receipts ALWAYS take precedence even if user JS
  // caught the RPC error and returned normally.
  if (
    code === "outcome_unknown" ||
    turn.receipts.some(
      (r) => r.status === "outcome_unknown" || r.reconciliationRequired === true,
    )
  ) {
    return CLI_EXIT_OUTCOME_UNKNOWN;
  }
  if (turn.ok) return CLI_EXIT_OK;
  if (
    code === "turn_timeout" ||
    code === "cpu_timeout" ||
    code === "worker_disconnected" ||
    code === "worker_startup_timeout" ||
    code === "worker_startup_failed" ||
    code === "worker_spawn_error"
  ) {
    return CLI_EXIT_TIMEOUT_OR_CRASH;
  }
  if (code === "broker_upgrade_required" || code === "broker_unavailable" || code === "broker_lost") {
    return CLI_EXIT_BROKER_UNAVAILABLE;
  }
  return CLI_EXIT_RUNTIME_ERROR;
}

export function exitCodeForError(err: unknown): number {
  if (err instanceof BrokerRefusal) {
    if (err.code === "outcome_unknown") return CLI_EXIT_OUTCOME_UNKNOWN;
    if (
      err.code === "broker_upgrade_required" ||
      err.code === "broker_unavailable" ||
      err.code === "broker_lost" ||
      err.code === "broker_handshake_timeout"
    ) {
      return CLI_EXIT_BROKER_UNAVAILABLE;
    }
  }
  return CLI_EXIT_RUNTIME_ERROR;
}

async function readStreamAll(stream: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Fill in TRUSTY_SQUIRE_PROFILE when no --profile or --ephemeral was given, so
 * the env behaves exactly like --profile. Returns the refusal for a bad value.
 */
function applyEnvProfile(
  parsed: { profile?: string; ephemeral: boolean; profileFromEnv?: boolean },
  env: NodeJS.ProcessEnv,
): BrokerRefusal | undefined {
  if (parsed.profile !== undefined || parsed.ephemeral) return undefined;
  try {
    const profile = resolveProfileFromEnv(env);
    if (profile !== undefined) {
      parsed.profile = profile;
      parsed.profileFromEnv = true;
    }
    return undefined;
  } catch (err) {
    return err instanceof BrokerRefusal
      ? err
      : new BrokerRefusal("invalid_profile", err instanceof Error ? err.message : String(err));
  }
}

async function resolveAccount(
  io: AccountIo,
  profile?: string,
  profileFromEnv = false,
): Promise<BrokerAccount | undefined> {
  const explicit = io.env.TRUSTY_SQUIRE_ACCOUNT_ID?.trim();
  // A profile pinned by TRUSTY_SQUIRE_PROFILE must resolve to its own bound
  // account; it never falls back to the default session.
  const bound =
    profile && !io.guard && !explicit
      ? profileFromEnv
        ? await resolveProfileAccountId(profile)
        : await readBrokerAccountBinding(resolveNamedProfileDir(profile))
      : null;
  // Profile selection is settled above (an explicit --profile or --ephemeral
  // wins over TRUSTY_SQUIRE_PROFILE), so the guard must not consult the env
  // profile again.
  const guard =
    io.guard ?? createSessionGuard({ accountId: explicit || bound || undefined, profile: null });
  const session = await guard.bind().catch(() => null);
  if (
    session?.account_id &&
    session.agent_session_token &&
    session.api_base_url &&
    session.api_base_url.length > 0
  ) {
    return {
      accountId: session.account_id,
      agentSessionToken: session.agent_session_token,
      apiBaseUrl: session.api_base_url,
    };
  }
  if (profile && (explicit || bound)) {
    throw new BrokerRefusal(
      "account_session_missing",
      `Reconnect profile ${profile} before opening it.`,
    );
  }
  return undefined;
}

async function connectRpcBroker(
  explicitSocketPath: string | undefined,
  env: NodeJS.ProcessEnv,
  account: BrokerAccount | undefined,
  profile?: string,
): Promise<BrokerClient> {
  const configuredEnvSocket = env.TRUSTY_SQUIRE_BROKER_SOCKET?.trim();
  const directSocket = explicitSocketPath ?? (configuredEnvSocket ? configuredEnvSocket : undefined);
  const client =
    directSocket !== undefined
      ? await BrokerClient.connect(directSocket, { handshakeTimeoutMs: 5_000 })
      : await connectBroker(resolveBrokerSocket(), {
          profile,
          ...(account?.accountId !== undefined ? { accountId: account.accountId } : {}),
        });
  if (!supportsBrokerRpcV1(client.welcome)) {
    await client.close();
    throw new BrokerRefusal(
      "broker_upgrade_required",
      "Connected broker does not support rpcV1; upgrade and restart the broker service to use repl/exec/fetch",
    );
  }
  return client;
}

function wrapAccountRpcClient(
  client: BrokerClient,
  account: BrokerAccount | undefined,
): Pick<BrokerClient, "call" | "abort"> {
  return {
    call: async (method, params, id) => {
      return await client.call(
        method,
        {
          ...params,
          ...(account !== undefined ? { account } : {}),
        },
        id,
      );
    },
    abort: async (requestId) => {
      await client.abort(requestId);
    },
  };
}

function writePlainTextHandoff(stderr: Writable, sessionId: string, resumeToken: string): void {
  stderr.write(`Session open — resume with: --session ${sessionId} --resume-token ${resumeToken}\n`);
}

function writeTurnOutput(
  turn: ReplTurnResult,
  sessionId: string,
  jsonMode: boolean,
  stdout: Writable,
  stderr: Writable,
  meta: {
    resumeToken?: string;
    closed?: boolean;
    sessionExpired?: boolean;
    needsOwnerAction?: NeedsOwnerActionStatus;
    handoffError?: { code: string; message: string };
    closeError?: { code: string; message: string };
  } = {},
): void {
  if (jsonMode) {
    const payload = {
      ok: turn.ok,
      ...(meta.needsOwnerAction !== undefined
        ? { status: "needs_owner_action" as const, needsOwnerAction: meta.needsOwnerAction }
        : {}),
      ...(sessionId.length > 0 ? { sessionId } : {}),
      ...(meta.resumeToken !== undefined ? { resumeToken: meta.resumeToken } : {}),
      ...(meta.closed !== undefined ? { closed: meta.closed } : {}),
      ...(meta.sessionExpired === true ? { sessionExpired: true } : {}),
      ...(meta.handoffError !== undefined ? { handoffError: meta.handoffError } : {}),
      ...(meta.closeError !== undefined ? { closeError: meta.closeError } : {}),
      ...(turn.ok && turn.value !== undefined ? { value: turn.value } : {}),
      ...(turn.error !== undefined ? { error: turn.error } : {}),
      output: turn.output,
      outputTruncated: turn.outputTruncated,
      receipts: turn.receipts,
      ...(turn.dispatchSummary !== undefined ? { dispatchSummary: turn.dispatchSummary } : {}),
      ...(turn.workerRespawned === true ? { workerRespawned: true } : {}),
    };
    stdout.write(`${JSON.stringify(payload)}\n`);
    return;
  }
  if (turn.output.length > 0) {
    stdout.write(turn.output.endsWith("\n") ? turn.output : `${turn.output}\n`);
  }
  if (turn.ok && turn.value !== undefined && turn.value !== null) {
    const rendered =
      typeof turn.value === "string" ? turn.value : JSON.stringify(turn.value, null, 2);
    stdout.write(`${rendered}\n`);
  }
  if (!turn.ok && turn.error !== undefined) {
    stderr.write(`[${turn.error.code}] ${turn.error.message}\n`);
  }
  if (meta.needsOwnerAction !== undefined) {
    stderr.write(`[needs_owner_action] ${meta.needsOwnerAction.reason}\n`);
    if (meta.needsOwnerAction.shareUrl !== undefined) {
      stderr.write(`Share URL: ${meta.needsOwnerAction.shareUrl}\n`);
    }
  }
  if (meta.resumeToken !== undefined && sessionId.length > 0) {
    writePlainTextHandoff(stderr, sessionId, meta.resumeToken);
  }
  if (meta.sessionExpired === true && sessionId.length > 0) {
    stderr.write(`Session ${sessionId} expired.\n`);
  }
  if (meta.handoffError !== undefined) {
    stderr.write(`[${meta.handoffError.code}] ${meta.handoffError.message}\n`);
  }
  if (meta.closeError !== undefined) {
    stderr.write(`[${meta.closeError.code}] ${meta.closeError.message}\n`);
  }
}

function writeCliError(
  code: string,
  message: string,
  jsonMode: boolean,
  stdout: Writable,
  stderr: Writable,
  receipt?: BrokerCallReceipt,
): void {
  if (jsonMode) {
    stdout.write(
      `${JSON.stringify({
        ok: false,
        error: { code, message },
        ...(receipt !== undefined ? { receipt } : {}),
      })}\n`,
    );
    return;
  }
  stderr.write(`[${code}] ${message}\n`);
}

function replUsage(): string {
  return [
    "usage: mcp repl [-e <code>] [-i] [--url <url>] [--profile <name> | --ephemeral] [--session <id> --resume-token <token>] [--timeout <ms>] [--close] [--json]",
    "",
    "Run JavaScript in Trusty Squire's isolated REPL worker over the broker RPC channel.",
    "Reads from stdin when -e is omitted (interactive line mode on a TTY or with -i, single script when piped).",
  ].join("\n") + "\n";
}

function execUsage(): string {
  return [
    "usage: mcp exec <file.js | - | -e <code>> [--url <url>] [--profile <name> | --ephemeral] [--session <id> --resume-token <token>] [--timeout <ms>] [--keep-open] [--close] [--json]",
    "",
    "Execute a JavaScript file or inline snippet in Trusty Squire's isolated REPL worker",
    "with deterministic exit codes (0=ok, 1=error, 2=usage, 3=timeout/crash, 4=broker, 5=outcome_unknown).",
  ].join("\n") + "\n";
}

function fetchUsage(): string {
  return [
    "usage: mcp fetch <credential> <url> [-X <METHOD>] [-H <Name: Value>]... [-d <body>] [--json]",
    "",
    "Execute an authenticated HTTPS request proxied through the broker's vault.fetch.",
    "Secrets stay inside the vault and are never printed to stdout or stderr.",
  ].join("\n") + "\n";
}

function turnNeedsOwnerAction(
  turn: ReplTurnResult,
  priorOwnerAction?: NeedsOwnerActionStatus,
  linklessOnly = false,
): NeedsOwnerActionStatus | undefined {
  // Share-backed and linkless owner actions are tracked apart. A newer
  // share-backed action (e.g. a captcha hand-off link) replaces an older one,
  // including one carried in from before the turn; a later linkless action
  // (e.g. vault_locked) never hides a live share URL. A successful
  // page.stopShare clears the share-backed ones before it.
  // With `linklessOnly`, only the linkless candidate is returned: the
  // fallback used when the share-backed one's link turns out to be dead.
  let shareBacked: NeedsOwnerActionStatus | undefined =
    !linklessOnly && priorOwnerAction?.shareUrl !== undefined ? priorOwnerAction : undefined;
  let linkless: NeedsOwnerActionStatus | undefined;
  const carriedLinkless = priorOwnerAction?.shareUrl === undefined ? priorOwnerAction : undefined;
  let sawShareLifecycleReceipt = false;
  for (const r of turn.receipts) {
    if (r.status === "needs_owner_action") {
      if (r.method === "page.share") sawShareLifecycleReceipt = true;
      const action: NeedsOwnerActionStatus = {
        status: "needs_owner_action",
        reason: r.reason ?? r.message ?? "owner_action_required",
        ...(r.shareUrl !== undefined ? { shareUrl: r.shareUrl } : {}),
        receiptId: r.callId,
      };
      if (action.shareUrl !== undefined) {
        if (!linklessOnly) shareBacked = action;
      }
      else linkless = action;
    } else if (r.method === "page.stopShare" && r.status === "ok") {
      sawShareLifecycleReceipt = true;
      shareBacked = undefined;
    }
  }
  if (shareBacked !== undefined) return shareBacked;
  if (linkless !== undefined) return linkless;
  if (
    !sawShareLifecycleReceipt &&
    turn.ok &&
    isRecord(turn.value) &&
    turn.value.status === "needs_owner_action" &&
    !(linklessOnly && typeof turn.value.shareUrl === "string")
  ) {
    return {
      status: "needs_owner_action",
      reason: typeof turn.value.reason === "string" ? turn.value.reason : "owner_action_required",
      ...(typeof turn.value.shareUrl === "string" ? { shareUrl: turn.value.shareUrl } : {}),
      receiptId:
        typeof turn.value.receiptId === "string"
          ? turn.value.receiptId
          : turn.receipts[turn.receipts.length - 1]?.callId ?? "cli_turn",
    };
  }
  return carriedLinkless;
}

function turnHasPendingApproval(turn: ReplTurnResult): boolean {
  if (
    turn.receipts.some(
      (r) =>
        (r.method === "vault.grant" || r.method === "vault.reveal") &&
        r.code === "approval_pending",
    )
  ) {
    return true;
  }
  return turn.ok && isRecord(turn.value) && turn.value.status === "approval_pending";
}

type CliOpenSessionResult =
  | {
      readonly ok: true;
      readonly sessionId: string;
      /** Owner action the broker reported on a session it still opened (e.g. a captcha hand-off on landing). */
      readonly landingOwnerAction?: NeedsOwnerActionStatus;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly needsOwnerAction: NeedsOwnerActionStatus;
      readonly observation?: unknown;
    };

function extractOpenOwnerAction(raw: unknown): {
  code: string;
  needsOwnerAction: NeedsOwnerActionStatus;
  observation?: unknown;
} {
  const rec = isRecord(raw) ? raw : {};
  const obs = isRecord(rec.observation) ? rec.observation : rec;
  const directOwnerAction = isRecord(rec.needsOwnerAction)
    ? rec.needsOwnerAction
    : isRecord(obs.needsOwnerAction)
      ? obs.needsOwnerAction
      : undefined;
  const needsUser = isRecord(obs.needs_user) ? obs.needs_user : undefined;

  const code =
    (typeof needsUser?.wall === "string" && needsUser.wall.length > 0
      ? needsUser.wall
      : undefined) ??
    (typeof needsUser?.code === "string" && needsUser.code.length > 0
      ? needsUser.code
      : undefined) ??
    (typeof obs.code === "string" && obs.code.length > 0 ? obs.code : undefined) ??
    (typeof rec.code === "string" && rec.code.length > 0 ? rec.code : undefined) ??
    "needs_owner_action";

  const reason =
    (typeof directOwnerAction?.reason === "string" && directOwnerAction.reason.length > 0
      ? directOwnerAction.reason
      : undefined) ??
    (typeof needsUser?.reason === "string" && needsUser.reason.length > 0
      ? needsUser.reason
      : undefined) ??
    (typeof needsUser?.message === "string" && needsUser.message.length > 0
      ? needsUser.message
      : undefined) ??
    (typeof needsUser?.wall === "string" && needsUser.wall.length > 0
      ? needsUser.wall
      : undefined) ??
    (typeof obs.reason === "string" && obs.reason.length > 0 ? obs.reason : undefined) ??
    (typeof obs.message === "string" && obs.message.length > 0 ? obs.message : undefined) ??
    "Browser session requires owner action before execution";

  const shareUrl =
    (typeof directOwnerAction?.shareUrl === "string" && directOwnerAction.shareUrl.length > 0
      ? directOwnerAction.shareUrl
      : undefined) ??
    (typeof needsUser?.shareUrl === "string" && needsUser.shareUrl.length > 0
      ? needsUser.shareUrl
      : undefined) ??
    (typeof needsUser?.share_url === "string" && needsUser.share_url.length > 0
      ? needsUser.share_url
      : undefined) ??
    (typeof obs.shareUrl === "string" && obs.shareUrl.length > 0 ? obs.shareUrl : undefined) ??
    (typeof obs.share_url === "string" && obs.share_url.length > 0 ? obs.share_url : undefined);

  const receiptId =
    (typeof directOwnerAction?.receiptId === "string" && directOwnerAction.receiptId.length > 0
      ? directOwnerAction.receiptId
      : undefined) ??
    (typeof obs.session_id === "string" && obs.session_id.length > 0 ? obs.session_id : "cli_open");

  return {
    code,
    needsOwnerAction: {
      status: "needs_owner_action",
      reason,
      ...(shareUrl !== undefined ? { shareUrl } : {}),
      receiptId,
    },
    ...(rec.observation !== undefined ? { observation: rec.observation } : {}),
  };
}

function writeOpenOwnerActionOutput(
  opened: Extract<CliOpenSessionResult, { ok: false }>,
  jsonMode: boolean,
  stdout: Writable,
  stderr: Writable,
): void {
  if (jsonMode) {
    stdout.write(
      `${JSON.stringify({
        ok: false,
        status: "needs_owner_action" as const,
        needsOwnerAction: opened.needsOwnerAction,
        error: { code: opened.code, message: opened.needsOwnerAction.reason },
        ...(opened.observation !== undefined ? { value: opened.observation } : {}),
        output: "",
        outputTruncated: false,
        receipts: [],
        closed: false,
      })}\n`,
    );
    return;
  }
  stderr.write(`[${opened.code}] ${opened.needsOwnerAction.reason}\n`);
  if (opened.needsOwnerAction.shareUrl !== undefined) {
    stderr.write(`Share URL: ${opened.needsOwnerAction.shareUrl}\n`);
  }
}

/** Announce an owner action reported on open before the first interactive turn. */
function writeLandingOwnerAction(
  sessionId: string,
  needsOwnerAction: NeedsOwnerActionStatus,
  jsonMode: boolean,
  stdout: Writable,
  stderr: Writable,
): void {
  if (jsonMode) {
    stdout.write(
      `${JSON.stringify({
        ok: true,
        event: "needs_owner_action",
        status: "needs_owner_action" as const,
        sessionId,
        needsOwnerAction,
      })}\n`,
    );
    return;
  }
  stderr.write(`[needs_owner_action] ${needsOwnerAction.reason}\n`);
  if (needsOwnerAction.shareUrl !== undefined) {
    stderr.write(`Share URL: ${needsOwnerAction.shareUrl}\n`);
  }
}

async function openBrokerSessionForCli(
  client: BrokerClient,
  url: string,
  account: BrokerAccount | undefined,
  opts?: { profile?: string | undefined; ephemeral?: boolean | undefined },
): Promise<CliOpenSessionResult> {
  const supportsMultiSession = supportsBrokerMultiSessionV1(client.welcome);
  if ((opts?.profile !== undefined || opts?.ephemeral === true) && !supportsMultiSession) {
    throw new BrokerRefusal(
      "broker_upgrade_required",
      "Connected broker does not support --profile or --ephemeral; upgrade and restart the broker service",
    );
  }
  const raw = await client.call("open", {
    serviceUrl: url,
    initialObservation: "drive",
    ...(supportsMultiSession ? { repl: true } : {}),
    ...(supportsMultiSession && process.env.TRUSTY_SQUIRE_BACKGROUND_CHROME !== "0"
      ? { background: true }
      : {}),
    ...(supportsMultiSession && opts?.profile !== undefined ? { profile: opts.profile } : {}),
    ...(supportsMultiSession && opts?.ephemeral === true ? { ephemeral: true } : {}),
    ...(account !== undefined ? { account } : {}),
  });
  if (!isRecord(raw) || typeof raw.sessionId !== "string" || raw.sessionId.length === 0) {
    const ownerAction = extractOpenOwnerAction(raw);
    return {
      ok: false,
      code: ownerAction.code,
      needsOwnerAction: ownerAction.needsOwnerAction,
      ...(ownerAction.observation !== undefined ? { observation: ownerAction.observation } : {}),
    };
  }
  const obs = isRecord(raw.observation) ? raw.observation : undefined;
  if (obs !== undefined && (obs.status === "needs_owner_action" || isRecord(obs.needsOwnerAction))) {
    return {
      ok: true,
      sessionId: raw.sessionId,
      landingOwnerAction: extractOpenOwnerAction(raw).needsOwnerAction,
    };
  }
  return { ok: true, sessionId: raw.sessionId };
}

async function resumeBrokerSessionForCli(
  client: BrokerClient,
  sessionId: string,
  resumeToken: string | undefined,
  account: BrokerAccount | undefined,
): Promise<void> {
  const raw = await client.call("resume", {
    sessionId,
    ...(resumeToken !== undefined ? { resumeToken } : {}),
    ...(account !== undefined ? { account } : {}),
  });
  if (!isRecord(raw) || raw.resumed !== true) {
    throw new BrokerRefusal("stale_lease", `Broker did not resume session ${sessionId}`);
  }
}

type BrokerShareProbeState = "live" | "ended" | "expired" | "unknown";
interface BrokerShareProbe {
  readonly state: BrokerShareProbeState;
  /** The link of the live share, when the broker reports it. */
  readonly shareUrl?: string;
}

async function probeBrokerShareStatus(
  client: BrokerClient,
  sessionId: string,
  account: BrokerAccount | undefined,
): Promise<BrokerShareProbe> {
  if (sessionId.length === 0 || !client.isConnected()) return { state: "unknown" };
  try {
    const raw = (await client.call(
      "rpc",
      {
        rpcVersion: 1,
        sessionId,
        method: "page.shareStatus",
        params: {},
        ...(account !== undefined ? { account } : {}),
      },
      `cli:share-status:${randomUUID()}`,
    )) as BrokerRpcResponse;
    if (raw.ok && isRecord(raw.result) && typeof raw.result.active === "boolean") {
      if (!raw.result.active) return { state: "ended" };
      return typeof raw.result.shareUrl === "string"
        ? { state: "live", shareUrl: raw.result.shareUrl }
        : { state: "live" };
    }
    if (!raw.ok && raw.error?.code === "stale_lease") {
      return { state: "expired" };
    }
  } catch (err) {
    if (err instanceof BrokerRefusal && err.code === "stale_lease") {
      return { state: "expired" };
    }
    // Older broker without page.shareStatus — fall back to receipt state.
  }
  return { state: "unknown" };
}

async function resolveLiveOwnerActionForCli(
  candidate: NeedsOwnerActionStatus | undefined,
  client: BrokerClient,
  sessionId: string,
  account: BrokerAccount | undefined,
  /** Linkless owner action still pending when the candidate's share link is dead. */
  fallback?: NeedsOwnerActionStatus,
): Promise<{
  needsOwnerAction: NeedsOwnerActionStatus | undefined;
  sessionExpired: boolean;
}> {
  if (candidate === undefined) {
    return { needsOwnerAction: undefined, sessionExpired: false };
  }
  // Only share-backed owner actions depend on live share/tunnel liveness.
  if (candidate.shareUrl === undefined) {
    return { needsOwnerAction: candidate, sessionExpired: false };
  }
  const probe = await probeBrokerShareStatus(client, sessionId, account);
  if (probe.state === "expired") {
    return { needsOwnerAction: undefined, sessionExpired: true };
  }
  // A share that ended, or was replaced by one with a different link, leaves
  // the reported link dead.
  if (
    probe.state === "ended" ||
    (probe.shareUrl !== undefined && probe.shareUrl !== candidate.shareUrl)
  ) {
    return { needsOwnerAction: fallback, sessionExpired: false };
  }
  return { needsOwnerAction: candidate, sessionExpired: false };
}

async function handoffBrokerSessionForCli(
  client: BrokerClient,
  sessionId: string,
  account: BrokerAccount | undefined,
): Promise<string | undefined> {
  const raw = await client.call("handoff", {
    sessionId,
    ...(account !== undefined ? { account } : {}),
  });
  return isRecord(raw) && typeof raw.resumeToken === "string" ? raw.resumeToken : undefined;
}

async function executeScriptAgainstBroker(params: {
  code: string;
  sessionId?: string | undefined;
  resumeToken?: string | undefined;
  url?: string | undefined;
  profile?: string | undefined;
  profileFromEnv?: boolean | undefined;
  ephemeral?: boolean | undefined;
  timeoutMs?: number | undefined;
  closeOnExit: boolean;
  explicitClose?: boolean | undefined;
  json: boolean;
  socketPath?: string | undefined;
  io: Required<Pick<ReplCliIo, "stdout" | "stderr">> & AccountIo & Pick<ReplCliIo, "hostOptions">;
}): Promise<number> {
  if (params.profile !== undefined && params.ephemeral === true) {
    writeCliError(
      "invalid_arguments",
      "Cannot combine --profile with --ephemeral",
      params.json,
      params.io.stdout,
      params.io.stderr,
    );
    return CLI_EXIT_USAGE_ERROR;
  }
  if (params.profile !== undefined) {
    try {
      validateNamedProfileSlug(params.profile);
    } catch (err) {
      const code = err instanceof BrokerRefusal ? err.code : "invalid_profile";
      const message = err instanceof Error ? err.message : String(err);
      writeCliError(code, message, params.json, params.io.stdout, params.io.stderr);
      return CLI_EXIT_RUNTIME_ERROR;
    }
  }
  let account: BrokerAccount | undefined;
  let client: BrokerClient;
  try {
    account = await resolveAccount(params.io, params.profile, params.profileFromEnv === true);
    client = await connectRpcBroker(params.socketPath, params.io.env, account, params.profile);
  } catch (err) {
    const code = err instanceof BrokerRefusal ? err.code : "broker_unavailable";
    const message = err instanceof Error ? err.message : String(err);
    writeCliError(code, message, params.json, params.io.stdout, params.io.stderr);
    return exitCodeForError(err);
  }

  let sessionId = params.sessionId ?? "";
  let ownsSession = false;
  let host: ReturnType<typeof createWireReplWorkerHost> | undefined;
  let sessionClosed = false;
  let nextResumeToken: string | undefined;
  let keepAliveForPendingApproval = false;
  let landingOwnerAction: NeedsOwnerActionStatus | undefined;
  try {
    if (sessionId.length > 0) {
      await resumeBrokerSessionForCli(client, sessionId, params.resumeToken, account);
      ownsSession = true;
    } else if (
      params.url !== undefined ||
      params.profile !== undefined ||
      params.ephemeral === true
    ) {
      const opened = await openBrokerSessionForCli(client, params.url ?? "about:blank", account, {
        profile: params.profile,
        ephemeral: params.ephemeral,
      });
      if (!opened.ok) {
        writeOpenOwnerActionOutput(opened, params.json, params.io.stdout, params.io.stderr);
        return CLI_EXIT_RUNTIME_ERROR;
      }
      sessionId = opened.sessionId;
      ownsSession = true;
      landingOwnerAction = opened.landingOwnerAction;
    }
    host = createWireReplWorkerHost(
      wrapAccountRpcClient(client, account),
      sessionId,
      params.io.hostOptions,
    );
    const turn = await host.eval(
      params.code,
      params.timeoutMs !== undefined
        ? {
            wallTimeoutMs: params.timeoutMs,
            cpuTimeoutMs: Math.min(params.timeoutMs, host.limits.turnCpuTimeoutMs),
          }
        : undefined,
    );
    await host.close().catch(() => undefined);
    host = undefined;
    const ownerActionProbe = await resolveLiveOwnerActionForCli(
      turnNeedsOwnerAction(turn, landingOwnerAction),
      client,
      sessionId,
      account,
      turnNeedsOwnerAction(turn, landingOwnerAction, true),
    );
    const needsOwnerAction = ownerActionProbe.needsOwnerAction;
    const sessionExpired = ownerActionProbe.sessionExpired;
    if (sessionExpired) {
      sessionClosed = true;
      ownsSession = false;
    }
    keepAliveForPendingApproval =
      !sessionExpired && (turnHasPendingApproval(turn) || needsOwnerAction !== undefined);
    const shouldClose =
      params.closeOnExit && (params.explicitClose === true || !keepAliveForPendingApproval);
    let handoffError: { code: string; message: string } | undefined;
    let closeError: { code: string; message: string } | undefined;
    if (ownsSession && sessionId.length > 0 && client.isConnected()) {
      if (shouldClose) {
        try {
          const closeReply = await client.call("close", {
            sessionId,
            args: { session_id: sessionId, outcome: "none" },
            ...(account !== undefined ? { account } : {}),
          });
          sessionClosed = isRecord(closeReply) && closeReply.closed === true;
          if (!sessionClosed) {
            closeError = {
              code: "session_close_incomplete",
              message: `Broker did not confirm closure of session ${sessionId}`,
            };
          }
        } catch (err) {
          closeError = {
            code: err instanceof BrokerRefusal ? err.code : "session_close_failed",
            message: err instanceof Error ? err.message : String(err),
          };
        } finally {
          ownsSession = false;
        }
      } else {
        try {
          nextResumeToken = await handoffBrokerSessionForCli(client, sessionId, account);
        } catch (err) {
          handoffError = {
            code: err instanceof BrokerRefusal ? err.code : "handoff_failed",
            message: err instanceof Error ? err.message : String(err),
          };
        } finally {
          ownsSession = false;
        }
      }
    }
    writeTurnOutput(turn, sessionId, params.json, params.io.stdout, params.io.stderr, {
      ...(nextResumeToken !== undefined ? { resumeToken: nextResumeToken } : {}),
      ...(sessionId.length > 0 ? { closed: sessionClosed } : {}),
      ...(sessionExpired ? { sessionExpired: true } : {}),
      ...(needsOwnerAction !== undefined ? { needsOwnerAction } : {}),
      ...(handoffError !== undefined ? { handoffError } : {}),
      ...(closeError !== undefined ? { closeError } : {}),
    });
    const turnExit = exitCodeForTurnResult(turn);
    if (turnExit === CLI_EXIT_OUTCOME_UNKNOWN) {
      return CLI_EXIT_OUTCOME_UNKNOWN;
    }
    if (turnExit !== CLI_EXIT_OK) {
      return turnExit;
    }
    if (handoffError !== undefined) {
      return exitCodeForError(new BrokerRefusal(handoffError.code, handoffError.message));
    }
    return CLI_EXIT_OK;
  } catch (err) {
    const code = err instanceof BrokerRefusal ? err.code : "repl_execution_failed";
    const message = err instanceof Error ? err.message : String(err);
    writeCliError(code, message, params.json, params.io.stdout, params.io.stderr);
    return exitCodeForError(err);
  } finally {
    await host?.close().catch(() => undefined);
    if (ownsSession && sessionId.length > 0 && client.isConnected()) {
      const shouldCloseInFinally =
        params.closeOnExit && (params.explicitClose === true || !keepAliveForPendingApproval);
      if (shouldCloseInFinally) {
        await client
          .call("close", {
            sessionId,
            args: { session_id: sessionId, outcome: "none" },
            ...(account !== undefined ? { account } : {}),
          })
          .catch(() => undefined);
      } else {
        await handoffBrokerSessionForCli(client, sessionId, account).catch(() => undefined);
      }
    }
    await client.release().catch(async () => {
      await client.close().catch(() => undefined);
    });
  }
}

async function runInteractiveRepl(params: {
  sessionId?: string | undefined;
  resumeToken?: string | undefined;
  url?: string | undefined;
  profile?: string | undefined;
  profileFromEnv?: boolean | undefined;
  ephemeral?: boolean | undefined;
  timeoutMs?: number | undefined;
  closeOnExit: boolean;
  explicitClose?: boolean | undefined;
  json: boolean;
  socketPath?: string | undefined;
  io: Required<Pick<ReplCliIo, "stdin" | "stdout" | "stderr">> &
    AccountIo &
    Pick<ReplCliIo, "hostOptions">;
}): Promise<number> {
  if (params.profile !== undefined && params.ephemeral === true) {
    writeCliError(
      "invalid_arguments",
      "Cannot combine --profile with --ephemeral",
      params.json,
      params.io.stdout,
      params.io.stderr,
    );
    return CLI_EXIT_USAGE_ERROR;
  }
  if (params.profile !== undefined) {
    try {
      validateNamedProfileSlug(params.profile);
    } catch (err) {
      const code = err instanceof BrokerRefusal ? err.code : "invalid_profile";
      const message = err instanceof Error ? err.message : String(err);
      writeCliError(code, message, params.json, params.io.stdout, params.io.stderr);
      return CLI_EXIT_RUNTIME_ERROR;
    }
  }
  let account: BrokerAccount | undefined;
  let client: BrokerClient;
  try {
    account = await resolveAccount(params.io, params.profile, params.profileFromEnv === true);
    client = await connectRpcBroker(params.socketPath, params.io.env, account, params.profile);
  } catch (err) {
    const code = err instanceof BrokerRefusal ? err.code : "broker_unavailable";
    const message = err instanceof Error ? err.message : String(err);
    writeCliError(code, message, params.json, params.io.stdout, params.io.stderr);
    return exitCodeForError(err);
  }

  let sessionId = params.sessionId ?? "";
  let ownsSession = false;
  let host: ReturnType<typeof createWireReplWorkerHost> | undefined;
  let lastExitCode = CLI_EXIT_OK;
  let hasOutcomeUnknown = false;
  let sessionClosed = false;
  let sessionExpired = false;
  let nextResumeToken: string | undefined;
  let activeOwnerAction: NeedsOwnerActionStatus | undefined;
  // Linkless owner action still pending behind a share-backed activeOwnerAction.
  let activeFallback: NeedsOwnerActionStatus | undefined;
  try {
    if (sessionId.length > 0) {
      await resumeBrokerSessionForCli(client, sessionId, params.resumeToken, account);
      ownsSession = true;
    } else if (
      params.url !== undefined ||
      params.profile !== undefined ||
      params.ephemeral === true
    ) {
      const opened = await openBrokerSessionForCli(client, params.url ?? "about:blank", account, {
        profile: params.profile,
        ephemeral: params.ephemeral,
      });
      if (!opened.ok) {
        writeOpenOwnerActionOutput(opened, params.json, params.io.stdout, params.io.stderr);
        return CLI_EXIT_RUNTIME_ERROR;
      }
      sessionId = opened.sessionId;
      ownsSession = true;
      if (opened.landingOwnerAction !== undefined) {
        activeOwnerAction = opened.landingOwnerAction;
        writeLandingOwnerAction(sessionId, activeOwnerAction, params.json, params.io.stdout, params.io.stderr);
      }
    }
    host = createWireReplWorkerHost(
      wrapAccountRpcClient(client, account),
      sessionId,
      params.io.hostOptions,
    );
    const rl = createInterface({
      input: params.io.stdin,
      output: params.io.stdout,
      prompt: params.json ? "" : "squire> ",
      terminal: !params.json && Boolean((params.io.stdin as { isTTY?: boolean }).isTTY),
    });
    let rlClosed = false;
    rl.once("close", () => {
      rlClosed = true;
    });
    if (!params.json && !rlClosed) rl.prompt();
    for await (const rawLine of rl) {
      const line = rawLine.trim();
      if (line.length === 0) {
        if (!params.json && !rlClosed) rl.prompt();
        continue;
      }
      if (line === ".exit" || line === ".quit") {
        rl.close();
        break;
      }
      const turn = await host.eval(
        line,
        params.timeoutMs !== undefined
          ? {
              wallTimeoutMs: params.timeoutMs,
              cpuTimeoutMs: Math.min(params.timeoutMs, host.limits.turnCpuTimeoutMs),
            }
          : undefined,
      );
      lastExitCode = exitCodeForTurnResult(turn);
      if (lastExitCode === CLI_EXIT_OUTCOME_UNKNOWN) {
        hasOutcomeUnknown = true;
      }
      activeFallback = turnNeedsOwnerAction(
        turn,
        activeOwnerAction?.shareUrl !== undefined ? activeFallback : activeOwnerAction,
        true,
      );
      const turnProbe = await resolveLiveOwnerActionForCli(
        turnNeedsOwnerAction(turn, activeOwnerAction),
        client,
        sessionId,
        account,
        activeFallback,
      );
      activeOwnerAction = turnProbe.needsOwnerAction;
      if (turnProbe.sessionExpired) {
        sessionExpired = true;
        sessionClosed = true;
        ownsSession = false;
      }
      writeTurnOutput(turn, sessionId, params.json, params.io.stdout, params.io.stderr, {
        ...(turnProbe.sessionExpired ? { closed: true, sessionExpired: true } : {}),
        ...(activeOwnerAction !== undefined ? { needsOwnerAction: activeOwnerAction } : {}),
      });
      if (!params.json && !rlClosed) rl.prompt();
    }
    await host.close().catch(() => undefined);
    host = undefined;

    if (!sessionExpired) {
      const exitProbe = await resolveLiveOwnerActionForCli(
        activeOwnerAction,
        client,
        sessionId,
        account,
        activeFallback,
      );
      activeOwnerAction = exitProbe.needsOwnerAction;
      if (exitProbe.sessionExpired) {
        sessionExpired = true;
        sessionClosed = true;
        ownsSession = false;
      }
    }
    let handoffError: { code: string; message: string } | undefined;
    let closeError: { code: string; message: string } | undefined;
    const shouldCloseInteractive =
      params.closeOnExit && (params.explicitClose === true || activeOwnerAction === undefined);
    if (sessionExpired && sessionId.length > 0) {
      if (params.json) {
        params.io.stdout.write(
          `${JSON.stringify({
            ok: true,
            event: "session_expired",
            sessionId,
            closed: true,
            sessionExpired: true,
          })}\n`,
        );
      } else {
        params.io.stderr.write(`Session ${sessionId} expired.\n`);
      }
    } else if (ownsSession && sessionId.length > 0 && client.isConnected()) {
      if (shouldCloseInteractive) {
        try {
          const closeReply = await client.call("close", {
            sessionId,
            args: { session_id: sessionId, outcome: "none" },
            ...(account !== undefined ? { account } : {}),
          });
          sessionClosed = isRecord(closeReply) && closeReply.closed === true;
          if (!sessionClosed) {
            closeError = {
              code: "session_close_incomplete",
              message: `Broker did not confirm closure of session ${sessionId}`,
            };
          }
        } catch (err) {
          closeError = {
            code: err instanceof BrokerRefusal ? err.code : "session_close_failed",
            message: err instanceof Error ? err.message : String(err),
          };
        } finally {
          ownsSession = false;
        }
      } else {
        try {
          nextResumeToken = await handoffBrokerSessionForCli(client, sessionId, account);
        } catch (err) {
          handoffError = {
            code: err instanceof BrokerRefusal ? err.code : "handoff_failed",
            message: err instanceof Error ? err.message : String(err),
          };
        } finally {
          ownsSession = false;
        }
      }

      if (params.json) {
        params.io.stdout.write(
          `${JSON.stringify({
            ok: handoffError === undefined && closeError === undefined,
            event: shouldCloseInteractive ? "session_closed" : "session_handoff",
            sessionId,
            ...(nextResumeToken !== undefined ? { resumeToken: nextResumeToken } : {}),
            ...(activeOwnerAction !== undefined ? { needsOwnerAction: activeOwnerAction } : {}),
            closed: sessionClosed,
            ...(handoffError !== undefined ? { handoffError } : {}),
            ...(closeError !== undefined ? { closeError } : {}),
          })}\n`,
        );
      } else {
        if (nextResumeToken !== undefined) {
          writePlainTextHandoff(params.io.stderr, sessionId, nextResumeToken);
        }
        if (handoffError !== undefined) {
          params.io.stderr.write(`[${handoffError.code}] ${handoffError.message}\n`);
        }
        if (closeError !== undefined) {
          params.io.stderr.write(`[${closeError.code}] ${closeError.message}\n`);
        }
      }
    }

    if (hasOutcomeUnknown || lastExitCode === CLI_EXIT_OUTCOME_UNKNOWN) {
      return CLI_EXIT_OUTCOME_UNKNOWN;
    }
    if (lastExitCode !== CLI_EXIT_OK) {
      return lastExitCode;
    }
    if (handoffError !== undefined) {
      return exitCodeForError(new BrokerRefusal(handoffError.code, handoffError.message));
    }
    return CLI_EXIT_OK;
  } catch (err) {
    const code = err instanceof BrokerRefusal ? err.code : "repl_execution_failed";
    const message = err instanceof Error ? err.message : String(err);
    writeCliError(code, message, params.json, params.io.stdout, params.io.stderr);
    return exitCodeForError(err);
  } finally {
    await host?.close().catch(() => undefined);
    if (ownsSession && sessionId.length > 0 && client.isConnected()) {
      if (params.closeOnExit) {
        await client
          .call("close", {
            sessionId,
            args: { session_id: sessionId, outcome: "none" },
            ...(account !== undefined ? { account } : {}),
          })
          .catch(() => undefined);
      } else {
        await handoffBrokerSessionForCli(client, sessionId, account).catch(() => undefined);
      }
    }
    await client.release().catch(async () => {
      await client.close().catch(() => undefined);
    });
  }
}

async function runFetchSubcommand(
  args: readonly string[],
  io: Required<Pick<ReplCliIo, "stdout" | "stderr">> & AccountIo,
): Promise<number> {
  let parsed: ParsedFetchArgs;
  try {
    parsed = parseFetchArgs(args);
  } catch (err) {
    io.stderr.write(`${err instanceof Error ? err.message : String(err)}\n${fetchUsage()}`);
    return CLI_EXIT_USAGE_ERROR;
  }
  if (parsed.help) {
    io.stdout.write(fetchUsage());
    return CLI_EXIT_OK;
  }
  if (!parsed.credentialId || !parsed.url) {
    const msg = "fetch requires <credential> and <url>";
    if (parsed.json) {
      writeCliError("invalid_arguments", msg, true, io.stdout, io.stderr);
    } else {
      io.stderr.write(`${msg}\n${fetchUsage()}`);
    }
    return CLI_EXIT_USAGE_ERROR;
  }

  let account: BrokerAccount | undefined;
  let client: BrokerClient;
  try {
    // fetch opens no browser profile, but a pinned process still acts only as
    // that profile's account.
    const fetchProfile: { profile?: string; ephemeral: boolean; profileFromEnv?: boolean } = {
      ephemeral: false,
    };
    const envError = applyEnvProfile(fetchProfile, io.env);
    if (envError) throw envError;
    account = await resolveAccount(io, fetchProfile.profile, fetchProfile.profileFromEnv === true);
    client = await connectRpcBroker(parsed.socketPath, io.env, account);
  } catch (err) {
    const code = err instanceof BrokerRefusal ? err.code : "broker_unavailable";
    const message = err instanceof Error ? err.message : String(err);
    writeCliError(code, message, parsed.json, io.stdout, io.stderr);
    return exitCodeForError(err);
  }

  try {
    const method: string = parsed.method ?? (parsed.body !== undefined ? "POST" : "GET");
    const hasHeaders = Object.keys(parsed.headers).length > 0;
    const raw = (await client.call(
      "rpc",
      {
        rpcVersion: 1,
        method: "vault.fetch",
        params: {
          credentialId: parsed.credentialId,
          url: parsed.url,
          method,
          ...(hasHeaders ? { headers: parsed.headers } : {}),
          ...(parsed.body !== undefined ? { body: parsed.body } : {}),
        },
        ...(account !== undefined ? { account } : {}),
      },
      `cli:fetch:${randomUUID()}`,
    )) as BrokerRpcResponse;

    if (!raw.ok) {
      const code = raw.error?.code ?? "vault_fetch_refused";
      const message = raw.error?.message ?? "vault.fetch was refused by the broker";
      writeCliError(code, message, parsed.json, io.stdout, io.stderr, raw.receipt);
      return raw.receipt?.status === "outcome_unknown"
        ? CLI_EXIT_OUTCOME_UNKNOWN
        : CLI_EXIT_RUNTIME_ERROR;
    }

    const result = isRecord(raw.result) ? raw.result : {};
    const status = typeof result.status === "number" ? result.status : 0;
    const body = typeof result.body === "string" ? result.body : "";
    const headers = isRecord(result.headers) ? result.headers : undefined;
    const truncated = result.truncated === true;

    if (parsed.json) {
      io.stdout.write(
        `${JSON.stringify({
          ok: true,
          status,
          ...(headers !== undefined ? { headers } : {}),
          body,
          ...(truncated ? { truncated: true } : {}),
          receipt: raw.receipt,
        })}\n`,
      );
    } else if (body.length > 0) {
      io.stdout.write(body.endsWith("\n") ? body : `${body}\n`);
    }
    return CLI_EXIT_OK;
  } catch (err) {
    const code = err instanceof BrokerRefusal ? err.code : "vault_fetch_failed";
    const message = err instanceof Error ? err.message : String(err);
    writeCliError(code, message, parsed.json, io.stdout, io.stderr);
    return exitCodeForError(err);
  } finally {
    await client.release().catch(async () => {
      await client.close().catch(() => undefined);
    });
  }
}

export async function runReplCli(argv: readonly string[], rawIo: ReplCliIo = {}): Promise<number> {
  const [subcommand, ...rest] = argv;
  const stdin = rawIo.stdin ?? process.stdin;
  const stdout = rawIo.stdout ?? process.stdout;
  const stderr = rawIo.stderr ?? process.stderr;
  const isTTY = rawIo.isTTY ?? Boolean((stdin as { isTTY?: boolean }).isTTY);
  const env = rawIo.env ?? process.env;
  const io = {
    stdin,
    stdout,
    stderr,
    env,
    guard: rawIo.guard,
    ...(rawIo.hostOptions !== undefined ? { hostOptions: rawIo.hostOptions } : {}),
  };

  if (subcommand === "fetch") {
    return await runFetchSubcommand(rest, io);
  }

  if (subcommand === "repl") {
    let parsed: ParsedReplArgs;
    try {
      parsed = parseReplArgs(rest);
    } catch (err) {
      stderr.write(`${err instanceof Error ? err.message : String(err)}\n${replUsage()}`);
      return CLI_EXIT_USAGE_ERROR;
    }
    if (parsed.help) {
      stdout.write(replUsage());
      return CLI_EXIT_OK;
    }
    const envProfileError = applyEnvProfile(parsed, env);
    if (envProfileError) {
      writeCliError(envProfileError.code, envProfileError.message, parsed.json, stdout, stderr);
      return CLI_EXIT_RUNTIME_ERROR;
    }
    // `repl` keeps sessions alive via broker handoff unless `--close` is specified.
    const closeOnExit = parsed.close;
    if (parsed.code !== undefined) {
      return await executeScriptAgainstBroker({
        code: parsed.code,
        sessionId: parsed.sessionId,
        resumeToken: parsed.resumeToken,
        url: parsed.url,
        profile: parsed.profile,
        profileFromEnv: parsed.profileFromEnv,
        ephemeral: parsed.ephemeral,
        timeoutMs: parsed.timeoutMs,
        closeOnExit,
        explicitClose: parsed.close,
        json: parsed.json,
        socketPath: parsed.socketPath,
        io,
      });
    }
    if (parsed.interactive || isTTY) {
      return await runInteractiveRepl({
        sessionId: parsed.sessionId,
        resumeToken: parsed.resumeToken,
        url: parsed.url,
        profile: parsed.profile,
        profileFromEnv: parsed.profileFromEnv,
        ephemeral: parsed.ephemeral,
        timeoutMs: parsed.timeoutMs,
        closeOnExit,
        explicitClose: parsed.close,
        json: parsed.json,
        socketPath: parsed.socketPath,
        io,
      });
    }
    const code = await readStreamAll(stdin);
    if (code.trim().length === 0) {
      const msg = "repl received empty stdin; pass -e <code> or pipe a script";
      if (parsed.json) {
        writeCliError("invalid_arguments", msg, true, stdout, stderr);
      } else {
        stderr.write(`${msg}\n${replUsage()}`);
      }
      return CLI_EXIT_USAGE_ERROR;
    }
    return await executeScriptAgainstBroker({
      code,
      sessionId: parsed.sessionId,
      resumeToken: parsed.resumeToken,
      url: parsed.url,
      profile: parsed.profile,
      profileFromEnv: parsed.profileFromEnv,
      ephemeral: parsed.ephemeral,
      timeoutMs: parsed.timeoutMs,
      closeOnExit,
      explicitClose: parsed.close,
      json: parsed.json,
      socketPath: parsed.socketPath,
      io,
    });
  }

  if (subcommand === "exec") {
    let parsed: ParsedExecArgs;
    try {
      parsed = parseExecArgs(rest);
    } catch (err) {
      stderr.write(`${err instanceof Error ? err.message : String(err)}\n${execUsage()}`);
      return CLI_EXIT_USAGE_ERROR;
    }
    if (parsed.help) {
      stdout.write(execUsage());
      return CLI_EXIT_OK;
    }
    const envProfileError = applyEnvProfile(parsed, env);
    if (envProfileError) {
      writeCliError(envProfileError.code, envProfileError.message, parsed.json, stdout, stderr);
      return CLI_EXIT_RUNTIME_ERROR;
    }
    let code: string | undefined = parsed.code;
    if (code === undefined && parsed.filePath !== undefined) {
      try {
        code = readFileSync(parsed.filePath, "utf8");
      } catch (err) {
        const msg = `Could not read script file "${parsed.filePath}": ${
          err instanceof Error ? err.message : String(err)
        }`;
        if (parsed.json) {
          writeCliError("script_read_failed", msg, true, stdout, stderr);
        } else {
          stderr.write(`${msg}\n`);
        }
        return CLI_EXIT_USAGE_ERROR;
      }
    } else if (code === undefined && (parsed.fromStdin || !isTTY)) {
      code = await readStreamAll(stdin);
    }
    if (code === undefined || code.trim().length === 0) {
      const msg = "exec requires a script file, -e <code>, or stdin (-)";
      if (parsed.json) {
        writeCliError("invalid_arguments", msg, true, stdout, stderr);
      } else {
        stderr.write(`${msg}\n${execUsage()}`);
      }
      return CLI_EXIT_USAGE_ERROR;
    }
    // `exec` closes an ephemeral `--url` session unless `--keep-open` is passed
    // or the turn returned a pending passkey approval (`approval_pending`), so the
    // broker session stays alive while the human approves on their phone.
    // When resuming an existing `--session`, it hands back off unless `--close` is passed.
    const closeOnExit =
      parsed.close ||
      (parsed.sessionId === undefined &&
        (parsed.url !== undefined || parsed.profile !== undefined || parsed.ephemeral) &&
        !parsed.keepOpen);
    return await executeScriptAgainstBroker({
      code,
      sessionId: parsed.sessionId,
      resumeToken: parsed.resumeToken,
      url: parsed.url,
      profile: parsed.profile,
      profileFromEnv: parsed.profileFromEnv,
      ephemeral: parsed.ephemeral,
      timeoutMs: parsed.timeoutMs,
      closeOnExit,
      explicitClose: parsed.close,
      json: parsed.json,
      socketPath: parsed.socketPath,
      io,
    });
  }

  stderr.write(`Unknown subcommand "${subcommand ?? ""}". Expected repl, exec, or fetch.\n`);
  return CLI_EXIT_USAGE_ERROR;
}
