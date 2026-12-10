import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import process from "node:process";
import type { Readable, Writable } from "node:stream";
import { randomUUID } from "node:crypto";
import { connectBroker, resolveBrokerSocket } from "../bot/broker/discovery.js";
import {
  supportsBrokerRpcV1,
  type BrokerAccount,
  type BrokerCallReceipt,
  type BrokerRpcResponse,
  type ReconcileResult,
} from "../bot/broker/protocol.js";
import { BrokerRefusal } from "../bot/broker/refusal.js";
import { BrokerClient } from "../bot/broker/transport.js";
import type { ReplTurnResult } from "../bot/repl/protocol.js";
import {
  createWireReplWorkerHost,
  type WireReplWorkerHostOptions,
} from "../bot/repl/worker-host.js";
import { createSessionGuard, type SessionGuard } from "../session-guard.js";

export const CLI_EXIT_OK = 0;
export const CLI_EXIT_RUNTIME_ERROR = 1;
export const CLI_EXIT_USAGE_ERROR = 2;
export const CLI_EXIT_TIMEOUT_OR_CRASH = 3;
export const CLI_EXIT_BROKER_UNAVAILABLE = 4;
export const CLI_EXIT_OUTCOME_UNKNOWN = 5;

const ALLOWED_FETCH_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"] as const);
type FetchMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface ReplCliIo {
  stdin?: Readable;
  stdout?: Writable;
  stderr?: Writable;
  isTTY?: boolean;
  env?: NodeJS.ProcessEnv;
  guard?: Pick<SessionGuard, "bind">;
  hostOptions?: WireReplWorkerHostOptions;
}

interface ParsedReplArgs {
  code?: string;
  sessionId?: string;
  resumeToken?: string;
  url?: string;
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

interface ParsedReconcileArgs {
  approvalId?: string;
  submitIntentId?: string;
  topOrigin?: string;
  status?: "succeeded" | "failed" | "aborted";
  note?: string;
  operatorToken?: string;
  json: boolean;
  socketPath?: string;
  help: boolean;
}

interface ParsedFetchArgs {
  credentialId?: string;
  url?: string;
  method?: FetchMethod;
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
      const upper = readNextFlagValue(args, i, arg).toUpperCase();
      if (!ALLOWED_FETCH_METHODS.has(upper as FetchMethod)) {
        throw new Error(`Unsupported HTTP method "${upper}" (allowed: GET, POST, PUT, PATCH, DELETE)`);
      }
      out.method = upper as FetchMethod;
      i += 1;
    } else if (arg.startsWith("--method=")) {
      const upper = arg.slice("--method=".length).toUpperCase();
      if (!ALLOWED_FETCH_METHODS.has(upper as FetchMethod)) {
        throw new Error(`Unsupported HTTP method "${upper}" (allowed: GET, POST, PUT, PATCH, DELETE)`);
      }
      out.method = upper as FetchMethod;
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

const ALLOWED_RECONCILE_STATUSES = new Set(["succeeded", "failed", "aborted"] as const);

export function parseReconcileArgs(args: readonly string[]): ParsedReconcileArgs {
  const out: ParsedReconcileArgs = { json: false, help: false };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "-h" || arg === "--help") {
      out.help = true;
    } else if (arg === "--json") {
      out.json = true;
    } else if (arg === "--approval") {
      out.approvalId = readNextFlagValue(args, i, arg);
      i += 1;
    } else if (arg.startsWith("--approval=")) {
      out.approvalId = arg.slice("--approval=".length);
    } else if (arg === "--intent") {
      out.submitIntentId = readNextFlagValue(args, i, arg);
      i += 1;
    } else if (arg.startsWith("--intent=")) {
      out.submitIntentId = arg.slice("--intent=".length);
    } else if (arg === "--origin") {
      out.topOrigin = readNextFlagValue(args, i, arg);
      i += 1;
    } else if (arg.startsWith("--origin=")) {
      out.topOrigin = arg.slice("--origin=".length);
    } else if (arg === "--status") {
      const val = readNextFlagValue(args, i, arg).toLowerCase();
      if (!ALLOWED_RECONCILE_STATUSES.has(val as "succeeded" | "failed" | "aborted")) {
        throw new Error(`Invalid --status "${val}" (expected succeeded, failed, or aborted)`);
      }
      out.status = val as "succeeded" | "failed" | "aborted";
      i += 1;
    } else if (arg.startsWith("--status=")) {
      const val = arg.slice("--status=".length).toLowerCase();
      if (!ALLOWED_RECONCILE_STATUSES.has(val as "succeeded" | "failed" | "aborted")) {
        throw new Error(`Invalid --status "${val}" (expected succeeded, failed, or aborted)`);
      }
      out.status = val as "succeeded" | "failed" | "aborted";
    } else if (arg === "--note") {
      out.note = readNextFlagValue(args, i, arg);
      i += 1;
    } else if (arg.startsWith("--note=")) {
      out.note = arg.slice("--note=".length);
    } else if (arg === "--operator-token") {
      out.operatorToken = readNextFlagValue(args, i, arg);
      i += 1;
    } else if (arg.startsWith("--operator-token=")) {
      out.operatorToken = arg.slice("--operator-token=".length);
    } else if (arg === "--socket") {
      out.socketPath = readNextFlagValue(args, i, arg);
      i += 1;
    } else if (arg.startsWith("--socket=")) {
      out.socketPath = arg.slice("--socket=".length);
    } else {
      throw new Error(`Unknown option for reconcile: ${arg}`);
    }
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

async function resolveAccount(guard: Pick<SessionGuard, "bind">): Promise<BrokerAccount | undefined> {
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
  return undefined;
}

async function connectRpcBroker(
  explicitSocketPath: string | undefined,
  env: NodeJS.ProcessEnv,
  account: BrokerAccount | undefined,
): Promise<BrokerClient> {
  const configuredEnvSocket = env.TRUSTY_SQUIRE_BROKER_SOCKET?.trim();
  const directSocket = explicitSocketPath ?? (configuredEnvSocket ? configuredEnvSocket : undefined);
  const client =
    directSocket !== undefined
      ? await BrokerClient.connect(directSocket, { handshakeTimeoutMs: 5_000 })
      : await connectBroker(resolveBrokerSocket(), {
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
    handoffError?: { code: string; message: string };
    closeError?: { code: string; message: string };
  } = {},
): void {
  if (jsonMode) {
    const payload = {
      ok: turn.ok,
      ...(sessionId.length > 0 ? { sessionId } : {}),
      ...(meta.resumeToken !== undefined ? { resumeToken: meta.resumeToken } : {}),
      ...(meta.closed !== undefined ? { closed: meta.closed } : {}),
      ...(meta.handoffError !== undefined ? { handoffError: meta.handoffError } : {}),
      ...(meta.closeError !== undefined ? { closeError: meta.closeError } : {}),
      ...(turn.ok && turn.value !== undefined ? { value: turn.value } : {}),
      ...(turn.error !== undefined ? { error: turn.error } : {}),
      output: turn.output,
      outputTruncated: turn.outputTruncated,
      receipts: turn.receipts,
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
  if (meta.resumeToken !== undefined && sessionId.length > 0) {
    writePlainTextHandoff(stderr, sessionId, meta.resumeToken);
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
    "usage: mcp repl [-e <code>] [-i] [--url <url>] [--session <id> --resume-token <token>] [--timeout <ms>] [--close] [--json]",
    "",
    "Run JavaScript in Trusty Squire's isolated REPL worker over the broker RPC channel.",
    "Reads from stdin when -e is omitted (interactive line mode on a TTY or with -i, single script when piped).",
  ].join("\n") + "\n";
}

function execUsage(): string {
  return [
    "usage: mcp exec <file.js | - | -e <code>> [--url <url>] [--session <id> --resume-token <token>] [--timeout <ms>] [--keep-open] [--close] [--json]",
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

function reconcileUsage(): string {
  return [
    "usage: mcp reconcile (--approval <id> | --intent <id>) --status <succeeded|failed|aborted> [--origin <origin>] [--note <text>] [--operator-token <token>] [--json]",
    "",
    "Reconcile a single individually verified unresolved payment record in the broker WAL journal.",
  ].join("\n") + "\n";
}

async function openBrokerSessionForCli(
  client: BrokerClient,
  url: string,
  account: BrokerAccount | undefined,
): Promise<string> {
  const raw = await client.call("open", {
    serviceUrl: url,
    initialObservation: "drive",
    ...(account !== undefined ? { account } : {}),
  });
  if (!isRecord(raw) || typeof raw.sessionId !== "string" || raw.sessionId.length === 0) {
    throw new BrokerRefusal(
      "needs_user",
      "Broker did not open a live browser session for the requested URL",
    );
  }
  return raw.sessionId;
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
  timeoutMs?: number | undefined;
  closeOnExit: boolean;
  json: boolean;
  socketPath?: string | undefined;
  io: Required<Pick<ReplCliIo, "stdout" | "stderr" | "env" | "guard">> &
    Pick<ReplCliIo, "hostOptions">;
}): Promise<number> {
  const account = await resolveAccount(params.io.guard);
  let client: BrokerClient;
  try {
    client = await connectRpcBroker(params.socketPath, params.io.env, account);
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
  try {
    if (sessionId.length > 0) {
      await resumeBrokerSessionForCli(client, sessionId, params.resumeToken, account);
      ownsSession = true;
    } else if (params.url !== undefined) {
      sessionId = await openBrokerSessionForCli(client, params.url, account);
      ownsSession = true;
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
    let handoffError: { code: string; message: string } | undefined;
    let closeError: { code: string; message: string } | undefined;
    if (ownsSession && sessionId.length > 0 && client.isConnected()) {
      if (params.closeOnExit) {
        try {
          const closeReply = await client.call("close", {
            sessionId,
            args: { outcome: "none" },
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
      if (params.closeOnExit) {
        await client
          .call("close", {
            sessionId,
            args: { outcome: "none" },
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
  timeoutMs?: number | undefined;
  closeOnExit: boolean;
  json: boolean;
  socketPath?: string | undefined;
  io: Required<Pick<ReplCliIo, "stdin" | "stdout" | "stderr" | "env" | "guard">> &
    Pick<ReplCliIo, "hostOptions">;
}): Promise<number> {
  const account = await resolveAccount(params.io.guard);
  let client: BrokerClient;
  try {
    client = await connectRpcBroker(params.socketPath, params.io.env, account);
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
  let nextResumeToken: string | undefined;
  try {
    if (sessionId.length > 0) {
      await resumeBrokerSessionForCli(client, sessionId, params.resumeToken, account);
      ownsSession = true;
    } else if (params.url !== undefined) {
      sessionId = await openBrokerSessionForCli(client, params.url, account);
      ownsSession = true;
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
      writeTurnOutput(turn, sessionId, params.json, params.io.stdout, params.io.stderr);
      if (!params.json && !rlClosed) rl.prompt();
    }
    await host.close().catch(() => undefined);
    host = undefined;

    let handoffError: { code: string; message: string } | undefined;
    let closeError: { code: string; message: string } | undefined;
    if (ownsSession && sessionId.length > 0 && client.isConnected()) {
      if (params.closeOnExit) {
        try {
          const closeReply = await client.call("close", {
            sessionId,
            args: { outcome: "none" },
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
            event: params.closeOnExit ? "session_closed" : "session_handoff",
            sessionId,
            ...(nextResumeToken !== undefined ? { resumeToken: nextResumeToken } : {}),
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
            args: { outcome: "none" },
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
  io: Required<Pick<ReplCliIo, "stdout" | "stderr" | "env" | "guard">>,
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

  const account = await resolveAccount(io.guard);
  let client: BrokerClient;
  try {
    client = await connectRpcBroker(parsed.socketPath, io.env, account);
  } catch (err) {
    const code = err instanceof BrokerRefusal ? err.code : "broker_unavailable";
    const message = err instanceof Error ? err.message : String(err);
    writeCliError(code, message, parsed.json, io.stdout, io.stderr);
    return exitCodeForError(err);
  }

  try {
    const method: FetchMethod = parsed.method ?? (parsed.body !== undefined ? "POST" : "GET");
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

async function runReconcileSubcommand(
  args: readonly string[],
  io: Required<Pick<ReplCliIo, "stdout" | "stderr" | "env" | "guard">>,
): Promise<number> {
  let parsed: ParsedReconcileArgs;
  try {
    parsed = parseReconcileArgs(args);
  } catch (err) {
    io.stderr.write(`${err instanceof Error ? err.message : String(err)}\n${reconcileUsage()}`);
    return CLI_EXIT_USAGE_ERROR;
  }
  if (parsed.help) {
    io.stdout.write(reconcileUsage());
    return CLI_EXIT_OK;
  }
  if ((parsed.approvalId === undefined && parsed.submitIntentId === undefined) || parsed.status === undefined) {
    const msg = "reconcile requires (--approval <id> | --intent <id>) and --status <succeeded|failed|aborted>";
    if (parsed.json) {
      writeCliError("invalid_arguments", msg, true, io.stdout, io.stderr);
    } else {
      io.stderr.write(`${msg}\n${reconcileUsage()}`);
    }
    return CLI_EXIT_USAGE_ERROR;
  }

  const account = await resolveAccount(io.guard);
  let client: BrokerClient;
  try {
    client = await connectRpcBroker(parsed.socketPath, io.env, account);
  } catch (err) {
    const code = err instanceof BrokerRefusal ? err.code : "broker_unavailable";
    const message = err instanceof Error ? err.message : String(err);
    writeCliError(code, message, parsed.json, io.stdout, io.stderr);
    return exitCodeForError(err);
  }

  try {
    const operatorToken =
      parsed.operatorToken ?? io.env.TRUSTY_SQUIRE_OPERATOR_RECONCILE_TOKEN?.trim() ?? undefined;
    const raw = (await client.call(
      "reconcile",
      {
        ...(parsed.approvalId !== undefined ? { approvalId: parsed.approvalId } : {}),
        ...(parsed.submitIntentId !== undefined ? { submitIntentId: parsed.submitIntentId } : {}),
        ...(parsed.topOrigin !== undefined ? { topOrigin: parsed.topOrigin } : {}),
        status: parsed.status,
        ...(parsed.note !== undefined ? { note: parsed.note } : {}),
        ...(operatorToken !== undefined && operatorToken.length > 0 ? { operatorToken } : {}),
        ...(account !== undefined ? { account } : {}),
      },
      `cli:reconcile:${randomUUID()}`,
    )) as ReconcileResult;

    if (parsed.json) {
      io.stdout.write(`${JSON.stringify({ ok: true, ...raw })}\n`);
    } else {
      io.stdout.write(
        `Reconciled ${raw.approvalId} -> ${raw.status} (remaining unresolved for ${raw.topOrigin}: ${raw.remainingUnresolvedForOrigin})\n`,
      );
    }
    return CLI_EXIT_OK;
  } catch (err) {
    const code = err instanceof BrokerRefusal ? err.code : "reconcile_failed";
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
  const guard = rawIo.guard ?? createSessionGuard();
  const io = {
    stdin,
    stdout,
    stderr,
    env,
    guard,
    ...(rawIo.hostOptions !== undefined ? { hostOptions: rawIo.hostOptions } : {}),
  };

  if (subcommand === "fetch") {
    return await runFetchSubcommand(rest, io);
  }

  if (subcommand === "reconcile") {
    return await runReconcileSubcommand(rest, io);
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
    // `repl` keeps sessions alive via broker handoff unless `--close` is specified.
    const closeOnExit = parsed.close;
    if (parsed.code !== undefined) {
      return await executeScriptAgainstBroker({
        code: parsed.code,
        sessionId: parsed.sessionId,
        resumeToken: parsed.resumeToken,
        url: parsed.url,
        timeoutMs: parsed.timeoutMs,
        closeOnExit,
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
        timeoutMs: parsed.timeoutMs,
        closeOnExit,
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
      timeoutMs: parsed.timeoutMs,
      closeOnExit,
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
    // `exec` closes an ephemeral `--url` session unless `--keep-open` is passed;
    // when resuming an existing `--session`, it hands back off unless `--close` is passed.
    const closeOnExit =
      parsed.close || (parsed.sessionId === undefined && parsed.url !== undefined && !parsed.keepOpen);
    return await executeScriptAgainstBroker({
      code,
      sessionId: parsed.sessionId,
      resumeToken: parsed.resumeToken,
      url: parsed.url,
      timeoutMs: parsed.timeoutMs,
      closeOnExit,
      json: parsed.json,
      socketPath: parsed.socketPath,
      io,
    });
  }

  stderr.write(`Unknown subcommand "${subcommand ?? ""}". Expected repl, exec, fetch, or reconcile.\n`);
  return CLI_EXIT_USAGE_ERROR;
}
