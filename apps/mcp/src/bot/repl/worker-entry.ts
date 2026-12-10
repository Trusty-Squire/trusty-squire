// Unprivileged JS REPL worker child process.
//
// Runs in a separate OS process spawned by `ReplWorkerHost` with:
// - stripped `env` (no broker paths, no vault keys, no tokens)
// - ONLY FDs 0/1/2 (`stdin`/`stdout`/`stderr` pipes, zero inherited extra FDs)
// - framed binary IPC over private stdio references
// - isolated `node:vm` context exposing ONLY `browser`, `page`, and `vault`
//   versioned broker RPC stubs plus bounded `console` and timers.
//
// Uses ONLY Node built-ins so it executes directly under Node (both compiled
// `dist/bot/repl/worker-entry.js` and source `src/bot/repl/worker-entry.ts`).

import * as vm from "node:vm";
import { randomUUID } from "node:crypto";

const PROTOCOL_VERSION = 1;
const DEFAULT_MAX_FRAME_BYTES = 256 * 1024;
const DEFAULT_MAX_PENDING_CALLS = 16;
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;

// Capture private IPC transport handles BEFORE executing any untrusted code.
const rawStdoutWrite = process.stdout.write.bind(process.stdout);
const rawStdin = process.stdin;
const rawExit = process.exit.bind(process);
const workerPid = process.pid;

let activeMaxFrameBytes = DEFAULT_MAX_FRAME_BYTES;
let activeMaxPendingCalls = DEFAULT_MAX_PENDING_CALLS;
let activeMaxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES;

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

const pendingRpcs = new Map<string, PendingRpc>();
let activeTurnReceipts: Array<Record<string, unknown>> = [];
let activeOutputChunks: string[] = [];
let activeOutputBytes = 0;
let activeOutputTruncated = false;
let activeTurnTimers = new Set<ReturnType<typeof setTimeout>>();

function sendFrame(payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  if (body.byteLength > activeMaxFrameBytes) {
    throw new Error(
      `ipc_frame_too_large: outbound frame ${body.byteLength} bytes exceeds cap ${activeMaxFrameBytes}`,
    );
  }
  const frame = Buffer.allocUnsafe(4 + body.byteLength);
  frame.writeUInt32BE(body.byteLength, 0);
  body.copy(frame, 4);
  rawStdoutWrite(frame);
}

function appendOutput(text: string): void {
  if (activeOutputTruncated) return;
  const bytes = Buffer.byteLength(text, "utf8");
  if (activeOutputBytes + bytes <= activeMaxOutputBytes) {
    activeOutputChunks.push(text);
    activeOutputBytes += bytes;
    return;
  }
  const remaining = Math.max(0, activeMaxOutputBytes - activeOutputBytes);
  if (remaining > 0) {
    activeOutputChunks.push(Buffer.from(text, "utf8").subarray(0, remaining).toString("utf8"));
  }
  activeOutputBytes = activeMaxOutputBytes;
  activeOutputTruncated = true;
}

function formatConsoleArgs(args: unknown[]): string {
  return (
    args
      .map((arg) => {
        if (typeof arg === "string") return arg;
        try {
          return JSON.stringify(arg);
        } catch {
          return String(arg);
        }
      })
      .join(" ") + "\n"
  );
}

function rpcCall(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
  if (pendingRpcs.size >= activeMaxPendingCalls) {
    const err = new Error(
      `pending_call_limit_exceeded: pending RPC count reached cap (${activeMaxPendingCalls})`,
    );
    (err as Error & { code?: string }).code = "pending_call_limit_exceeded";
    return Promise.reject(err);
  }
  const callId = `rpc_${randomUUID()}`;
  const framePayload = {
    v: PROTOCOL_VERSION,
    type: "rpc_call",
    callId,
    method,
    params,
  };
  const bodyBytes = Buffer.byteLength(JSON.stringify(framePayload), "utf8");
  if (bodyBytes > activeMaxFrameBytes) {
    const err = new Error(
      `ipc_frame_too_large: RPC payload ${bodyBytes} bytes exceeds cap ${activeMaxFrameBytes}`,
    );
    (err as Error & { code?: string }).code = "ipc_frame_too_large";
    return Promise.reject(err);
  }
  return new Promise((resolve, reject) => {
    pendingRpcs.set(callId, { resolve, reject });
    try {
      sendFrame(framePayload);
    } catch (error) {
      pendingRpcs.delete(callId);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

function createSandboxContext(): vm.Context {
  const browserApi = Object.freeze({
    pages: () => rpcCall("browser.pages", {}),
    currentPage: () => rpcCall("browser.currentPage", {}),
    newPage: (opts: Record<string, unknown> = {}) => rpcCall("browser.newPage", opts),
    closePage: (pageId: string) => rpcCall("browser.closePage", { pageId }),
  });

  const pageApi = Object.freeze({
    handle: () => rpcCall("browser.currentPage", {}),
    navigate: (url: string, opts: Record<string, unknown> = {}) =>
      rpcCall("page.navigate", { url, ...opts }),
    click: (target: unknown, opts: Record<string, unknown> = {}) =>
      rpcCall("page.click", { target, ...opts }),
    type: (target: unknown, text: string, opts: Record<string, unknown> = {}) =>
      rpcCall("page.type", { target, text, ...opts }),
    select: (target: unknown, optionMatcher?: string, opts: Record<string, unknown> = {}) =>
      rpcCall("page.select", {
        target,
        ...(optionMatcher !== undefined ? { optionMatcher } : {}),
        ...opts,
      }),
    press: (key: string, opts: Record<string, unknown> = {}) =>
      rpcCall("page.press", { key, ...opts }),
    scroll: (
      direction: "up" | "down" | "top" | "bottom",
      target?: unknown,
      opts: Record<string, unknown> = {},
    ) =>
      rpcCall("page.scroll", {
        direction,
        ...(target !== undefined ? { target } : {}),
        ...opts,
      }),
    screenshot: (opts: Record<string, unknown> = {}) => rpcCall("page.screenshot", opts),
    observe: (opts: Record<string, unknown> = {}) => rpcCall("page.observe", opts),
    frames: (opts: Record<string, unknown> = {}) => rpcCall("page.frames", opts),
    evaluate: (expression: string, opts: Record<string, unknown> = {}) =>
      rpcCall("page.evaluate", { expression, ...opts }),
    frameEvaluate: (frameRef: unknown, expression: string, opts: Record<string, unknown> = {}) =>
      rpcCall("page.frame.evaluate", { frame: frameRef, expression, ...opts }),
    frame: (frameRef: unknown) =>
      Object.freeze({
        evaluate: (expression: string, opts: Record<string, unknown> = {}) =>
          rpcCall("page.frame.evaluate", { frame: frameRef, expression, ...opts }),
      }),
  });

  const vaultApi = Object.freeze({
    list: (filter: Record<string, unknown> = {}) => rpcCall("vault.list", filter),
    cards: () => rpcCall("vault.cards", {}),
    login: (params: Record<string, unknown>) => rpcCall("vault.login", params),
    otp: (params: Record<string, unknown>) => rpcCall("vault.otp", params),
    pay: (params: Record<string, unknown>) => rpcCall("vault.pay", params),
    capture: (params: Record<string, unknown>) => rpcCall("vault.capture", params),
    fetch: (params: Record<string, unknown>) => rpcCall("vault.fetch", params),
    grant: (params: Record<string, unknown>) => rpcCall("vault.grant", params),
    revoke: (params: Record<string, unknown>) => rpcCall("vault.revoke", params),
    reveal: (params: Record<string, unknown>) => rpcCall("vault.reveal", params),
  });

  const sandboxConsole = Object.freeze({
    log: (...args: unknown[]) => appendOutput(formatConsoleArgs(args)),
    info: (...args: unknown[]) => appendOutput(formatConsoleArgs(args)),
    warn: (...args: unknown[]) => appendOutput(formatConsoleArgs(args)),
    error: (...args: unknown[]) => appendOutput(formatConsoleArgs(args)),
  });

  const safeSetTimeout = (fn: () => void, ms = 0): number => {
    const clamped = Math.max(0, Math.min(Number(ms) || 0, 60_000));
    const handle = setTimeout(() => {
      activeTurnTimers.delete(handle);
      fn();
    }, clamped);
    activeTurnTimers.add(handle);
    return Number(handle);
  };

  const safeClearTimeout = (id: unknown): void => {
    for (const handle of activeTurnTimers) {
      if (Number(handle) === id) {
        clearTimeout(handle);
        activeTurnTimers.delete(handle);
        break;
      }
    }
  };

  const sandbox: Record<string, unknown> = {
    browser: browserApi,
    page: pageApi,
    vault: vaultApi,
    console: sandboxConsole,
    setTimeout: safeSetTimeout,
    clearTimeout: safeClearTimeout,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
  };

  return vm.createContext(sandbox, {
    name: "trusty-squire-unprivileged-repl",
    codeGeneration: {
      strings: false,
      wasm: false,
    },
  });
}

const replContext = createSandboxContext();

function clearTurnTimers(): void {
  for (const handle of activeTurnTimers) {
    clearTimeout(handle);
  }
  activeTurnTimers = new Set();
}

function sanitizeReturnValue(value: unknown): { value: unknown; truncated: boolean } {
  if (value === undefined) return { value: null, truncated: false };
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    serialized = JSON.stringify(String(value));
  }
  if (serialized === undefined) return { value: null, truncated: false };
  const byteLength = Buffer.byteLength(serialized, "utf8");
  const maxValueBytes = Math.min(activeMaxOutputBytes, Math.max(1024, activeMaxFrameBytes - 4096));
  if (byteLength <= maxValueBytes) {
    return { value: JSON.parse(serialized), truncated: false };
  }
  const suffix = "...[truncated]";
  const budget = Math.max(0, maxValueBytes - Buffer.byteLength(suffix, "utf8"));
  const clipped = Buffer.from(serialized, "utf8").subarray(0, budget).toString("utf8") + suffix;
  return { value: clipped, truncated: true };
}

async function handleEval(message: {
  turnId: string;
  code: string;
  cpuTimeoutMs: number;
  maxOutputBytes: number;
  maxFrameBytes: number;
  maxPendingRpcCalls: number;
}): Promise<void> {
  activeMaxFrameBytes = message.maxFrameBytes || DEFAULT_MAX_FRAME_BYTES;
  activeMaxPendingCalls = message.maxPendingRpcCalls || DEFAULT_MAX_PENDING_CALLS;
  activeMaxOutputBytes = message.maxOutputBytes || DEFAULT_MAX_OUTPUT_BYTES;
  activeTurnReceipts = [];
  activeOutputChunks = [];
  activeOutputBytes = 0;
  activeOutputTruncated = false;

  try {
    const wrapped = `(async () => {\n${message.code}\n})()`;
    const script = new vm.Script(wrapped, {
      filename: "repl-turn.js",
      importModuleDynamically: () => {
        throw new Error("ERR_REPL_IMPORT_DENIED: dynamic import is disabled in REPL worker");
      },
    } as vm.ScriptOptions);
    const maybePromise = script.runInContext(replContext, {
      timeout: Math.max(50, message.cpuTimeoutMs || 5_000),
      breakOnSigint: true,
    });
    const rawResult = await maybePromise;
    clearTurnTimers();
    const sanitized = sanitizeReturnValue(rawResult);
    const output = activeOutputChunks.join("");
    const outputTruncated = activeOutputTruncated || sanitized.truncated;
    sendFrame({
      v: PROTOCOL_VERSION,
      type: "eval_result",
      turnId: message.turnId,
      ok: true,
      value: sanitized.value,
      output,
      outputTruncated,
      receipts: activeTurnReceipts,
    });
  } catch (err) {
    clearTurnTimers();
    const errorObj = err as Error & { code?: string };
    const code =
      errorObj?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT" ||
      errorObj?.message?.includes("Script execution timed out")
        ? "cpu_timeout"
        : typeof errorObj?.code === "string"
          ? errorObj.code
          : "repl_eval_error";
    const output = activeOutputChunks.join("");
    sendFrame({
      v: PROTOCOL_VERSION,
      type: "eval_result",
      turnId: message.turnId,
      ok: false,
      error: {
        code,
        message: errorObj instanceof Error ? errorObj.message : String(err),
      },
      output,
      outputTruncated: activeOutputTruncated,
      receipts: activeTurnReceipts,
    });
  }
}

function handleMessage(raw: unknown): void {
  if (raw === null || typeof raw !== "object") return;
  const msg = raw as Record<string, unknown>;
  if (msg.v !== PROTOCOL_VERSION) return;

  if (msg.type === "shutdown") {
    clearTurnTimers();
    rawExit(0);
    return;
  }

  if (msg.type === "rpc_reply") {
    const callId = String(msg.callId ?? "");
    const pending = pendingRpcs.get(callId);
    if (pending === undefined) return;
    pendingRpcs.delete(callId);
    if (msg.receipt && typeof msg.receipt === "object") {
      activeTurnReceipts.push(msg.receipt as Record<string, unknown>);
    }
    if (msg.ok === true) {
      pending.resolve(msg.result);
    } else {
      const errInfo = (msg.error ?? {}) as { code?: string; message?: string };
      const err = new Error(errInfo.message ?? "Broker RPC refused");
      (err as Error & { code?: string; receipt?: unknown }).code = errInfo.code ?? "rpc_refused";
      (err as Error & { code?: string; receipt?: unknown }).receipt = msg.receipt;
      pending.reject(err);
    }
    return;
  }

  if (msg.type === "eval") {
    void handleEval({
      turnId: String(msg.turnId ?? ""),
      code: String(msg.code ?? ""),
      cpuTimeoutMs: Number(msg.cpuTimeoutMs ?? 5_000),
      maxOutputBytes: Number(msg.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES),
      maxFrameBytes: Number(msg.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES),
      maxPendingRpcCalls: Number(msg.maxPendingRpcCalls ?? DEFAULT_MAX_PENDING_CALLS),
    });
  }
}

// Inbound framed binary IPC reader.
let inbound: Buffer = Buffer.alloc(0);
rawStdin.on("data", (chunk: Buffer) => {
  inbound = inbound.length === 0 ? chunk : Buffer.concat([inbound, chunk]);
  while (inbound.length >= 4) {
    const length = inbound.readUInt32BE(0);
    if (length === 0 || length > activeMaxFrameBytes) {
      rawExit(2);
      return;
    }
    if (inbound.length < 4 + length) break;
    const body = inbound.subarray(4, 4 + length);
    inbound = inbound.subarray(4 + length);
    try {
      handleMessage(JSON.parse(body.toString("utf8")));
    } catch {
      rawExit(2);
      return;
    }
  }
});

rawStdin.on("end", () => {
  clearTurnTimers();
  rawExit(0);
});

rawStdin.resume();

sendFrame({
  v: PROTOCOL_VERSION,
  type: "ready",
  pid: workerPid,
});
