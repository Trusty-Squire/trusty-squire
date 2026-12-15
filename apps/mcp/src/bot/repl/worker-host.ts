import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BrokerCallReceipt, BrokerRpcMethod, BrokerRpcResponse } from "../broker/protocol.js";
import type { BrokerClient } from "../broker/transport.js";
import type { ReplBrokerBridge, RpcDispatchResult } from "./broker-bridge.js";
import {
  DEFAULT_REPL_RESOURCE_LIMITS,
  IpcFrameDecoder,
  REPL_PROTOCOL_VERSION,
  encodeIpcFrame,
  IpcFrameTooLargeError,
  truncateUtf8,
  workerInboundMessageSchema,
  type HostToWorkerMessage,
  type ReplResourceLimits,
  type ReplTurnDispatchSummary,
  type ReplTurnResult,
} from "./protocol.js";

const READ_ONLY_BROKER_RPC_METHODS: ReadonlySet<string> = new Set([
  "browser.pages",
  "browser.currentPage",
  "browser.identities",
  "page.handle",
  "page.observe",
  "page.frames",
  "page.dialogs",
  "page.shareStatus",
  "page.screenshot",
  "vault.list",
  "vault.cards",
]);

function isProvenNonMutatingReceipt(receipt: BrokerCallReceipt): boolean {
  if (receipt.reconciliationRequired === true) return false;
  if (receipt.status === "refused" && receipt.dispatchCount === 0) return true;
  if (receipt.status === "ok" && READ_ONLY_BROKER_RPC_METHODS.has(receipt.method)) return true;
  return false;
}

function isPreDispatchCeremonyFenceReceipt(receipt: BrokerCallReceipt): boolean {
  return (
    receipt.status === "refused" &&
    receipt.code === "ceremony_active" &&
    receipt.dispatchCount === 0 &&
    receipt.reconciliationRequired !== true
  );
}

export type OsSandboxKind = "bwrap" | "unshare_net" | "sandbox_exec";

export interface WorkerIsolationInfo {
  readonly osSandbox: OsSandboxKind;
  readonly nodePermissionFlag: "--permission" | "--experimental-permission";
  readonly networkIsolated: boolean;
  readonly fsReadOnly: boolean;
}

export interface ReplWorkerHostOptions {
  /** Direct in-process broker bridge (optional when `dispatchRpc` is supplied). */
  bridge?: ReplBrokerBridge;
  /** Custom RPC dispatcher (e.g. forwarding over the broker wire `rpc` method). */
  dispatchRpc?: (
    callId: string,
    method: BrokerRpcMethod,
    params: Record<string, unknown>,
  ) => Promise<RpcDispatchResult>;
  /**
   * Invoked when the worker dies, times out, or violates protocol.
   * May return (sync or async) durable WAL `outcome_unknown` receipts for interrupted submits.
   */
  onDisconnect?: (
    reason: string,
  ) => BrokerCallReceipt[] | void | Promise<BrokerCallReceipt[] | void>;
  limits?: Partial<ReplResourceLimits>;
  /** Override worker entry script path (defaults to sibling worker-entry.js/.ts). */
  workerEntryPath?: string;
  /** Internal test hook to override OS sandbox probe. */
  detectOsSandboxOverride?: () => OsSandboxKind | null;
}

interface ActiveTurn {
  readonly dispatchRpc: NonNullable<ReplWorkerHostOptions["dispatchRpc"]>;
  readonly turnId: string;
  timer: ReturnType<typeof setTimeout> | null;
  cpuPoll: ReturnType<typeof setInterval> | null;
  receipts: BrokerCallReceipt[];
  receiptsTruncated: boolean;
  pendingRpcCount: number;
  mutationMayHaveDispatched: boolean;
  sawPreDispatchCeremonyFence: boolean;
  readonly hadPriorPendingRpc: boolean;
  settling: boolean;
  settled: boolean;
  resolve: (result: ReplTurnResult) => void;
}

function parseNodeVersion(version = process.versions.node): { major: number; minor: number } {
  const parts = version.split(".").map((n) => Number(n));
  return { major: parts[0] ?? 0, minor: parts[1] ?? 0 };
}

export function nodePermissionFlagForVersion(
  version = process.versions.node,
): "--permission" | "--experimental-permission" {
  const { major, minor } = parseNodeVersion(version);
  return major > 22 || (major === 22 && minor >= 13) ? "--permission" : "--experimental-permission";
}

function resolveRawWorkerEntryPath(override?: string): { path: string; isTs: boolean } {
  if (override !== undefined) {
    return { path: realpathSync(override), isTs: override.endsWith(".ts") };
  }
  const jsUrl = new URL("./worker-entry.js", import.meta.url);
  const jsPath = fileURLToPath(jsUrl);
  if (existsSync(jsPath)) {
    return { path: realpathSync(jsPath), isTs: false };
  }
  const tsUrl = new URL("./worker-entry.ts", import.meta.url);
  const tsPath = fileURLToPath(tsUrl);
  return { path: realpathSync(tsPath), isTs: true };
}

/**
 * Ensure the REPL worker entry always executes as an explicit ES module (`.mjs`)
 * when parent `package.json` files are outside `--allow-fs-read` / `bwrap`:
 * - Compiled `.js` entries (e.g. `dist/bot/repl/worker-entry.js`) are copied into
 *   an exclusively created `.mjs` file (`flag: "wx"`, mode 0400) inside a fresh
 *   private `0700` directory so Node 20 does not fall back to CommonJS.
 * - On Node < 22.12 when running directly from `.ts` source (Vitest/dev),
 *   transpile `worker-entry.ts` into that same private `.mjs` file.
 */
export function preparePrivateRunnableWorkerEntry(
  raw: { path: string; isTs: boolean },
  nodeVersion = process.versions.node,
): { path: string; isTs: boolean; privateDir?: string } {
  const writePrivateMjs = (content: string): { path: string; isTs: boolean; privateDir: string } => {
    const privateDir = mkdtempSync(join(tmpdir(), "ts-repl-entry-"));
    chmodSync(privateDir, 0o700);
    const outPath = join(privateDir, "worker-entry.mjs");
    writeFileSync(outPath, content, { flag: "wx", mode: 0o400 });
    return { path: realpathSync(outPath), isTs: false, privateDir };
  };

  if (!raw.isTs) {
    if (raw.path.endsWith(".mjs")) return raw;
    return writePrivateMjs(readFileSync(raw.path, "utf8"));
  }
  const { major, minor } = parseNodeVersion(nodeVersion);
  if (major >= 24 || major === 23 || (major === 22 && minor >= 12)) {
    return raw;
  }
  const source = readFileSync(raw.path, "utf8");
  const req = createRequire(import.meta.url);
  const ts = req("typescript") as {
    ModuleKind: { ESNext: number };
    ScriptTarget: { ES2022: number };
    transpileModule: (
      input: string,
      transpileOptions: { compilerOptions: { module: number; target: number }; fileName: string },
    ) => { outputText: string };
  };
  const output = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: raw.path,
  });
  return writePrivateMjs(output.outputText);
}

export function buildWorkerArgs(
  entry: { path: string; isTs: boolean },
  nodeVersion = process.versions.node,
): string[] {
  const args: string[] = [];
  const { major, minor } = parseNodeVersion(nodeVersion);
  const permFlag = nodePermissionFlagForVersion(nodeVersion);
  args.push(permFlag, `--allow-fs-read=${entry.path}`);
  if (entry.isTs && (major === 23 || (major === 22 && minor >= 6))) {
    args.push("--experimental-strip-types");
  }
  args.push(entry.path);
  return args;
}

let cachedOsSandbox: OsSandboxKind | null | undefined;

export function detectOsSandbox(): OsSandboxKind | null {
  if (cachedOsSandbox !== undefined) return cachedOsSandbox;
  if (process.platform === "linux") {
    const bwrapProbe = spawnSync(
      "bwrap",
      [
        "--unshare-net",
        "--unshare-ipc",
        "--unshare-uts",
        "--die-with-parent",
        "--new-session",
        "--ro-bind",
        "/usr",
        "/usr",
        "--ro-bind",
        "/lib",
        "/lib",
        "--ro-bind-try",
        "/lib64",
        "/lib64",
        "--",
        "/usr/bin/true",
      ],
      { stdio: "ignore", timeout: 2_000 },
    );
    if (bwrapProbe.status === 0 && bwrapProbe.error === undefined) {
      cachedOsSandbox = "bwrap";
      return cachedOsSandbox;
    }
    const unshareProbe = spawnSync("unshare", ["--user", "--net", "--", "/usr/bin/true"], {
      stdio: "ignore",
      timeout: 2_000,
    });
    if (unshareProbe.status === 0 && unshareProbe.error === undefined) {
      cachedOsSandbox = "unshare_net";
      return cachedOsSandbox;
    }
  } else if (process.platform === "darwin") {
    const sbProbe = spawnSync(
      "sandbox-exec",
      ["-p", "(version 1)(allow default)(deny network*)", "/usr/bin/true"],
      { stdio: "ignore", timeout: 2_000 },
    );
    if (sbProbe.status === 0 && sbProbe.error === undefined) {
      cachedOsSandbox = "sandbox_exec";
      return cachedOsSandbox;
    }
  }
  cachedOsSandbox = null;
  return cachedOsSandbox;
}

function buildConfinedSpawnCommand(
  entry: { path: string; isTs: boolean },
  sandboxDetector: () => OsSandboxKind | null,
  nodeVersion = process.versions.node,
): {
  command: string;
  args: string[];
  isolation: WorkerIsolationInfo;
} {
  const osSandbox = sandboxDetector();
  if (osSandbox === null) {
    const err = new Error(
      "worker_confinement_unavailable: OS confinement (bwrap, unshare --user --net, or macOS sandbox-exec) is required to run the unprivileged REPL worker",
    );
    (err as Error & { code?: string }).code = "worker_confinement_unavailable";
    throw err;
  }

  const nodeBin = realpathSync(process.execPath);
  const nodeDir = dirname(nodeBin);
  const nodeArgs = buildWorkerArgs(entry, nodeVersion);
  const permFlag = nodePermissionFlagForVersion(nodeVersion);

  if (osSandbox === "bwrap") {
    const bwrapArgs = [
      "--unshare-net",
      "--unshare-ipc",
      "--unshare-uts",
      "--die-with-parent",
      "--new-session",
      "--ro-bind",
      "/usr",
      "/usr",
      "--ro-bind",
      "/lib",
      "/lib",
      "--ro-bind-try",
      "/lib64",
      "/lib64",
      "--ro-bind-try",
      "/etc/ld.so.cache",
      "/etc/ld.so.cache",
      "--ro-bind",
      nodeDir,
      nodeDir,
      "--tmpfs",
      "/tmp",
      "--ro-bind",
      entry.path,
      entry.path,
      "--chdir",
      "/tmp",
      "--clearenv",
      "--setenv",
      "NODE_NO_WARNINGS",
      "1",
      "--",
      nodeBin,
      ...nodeArgs,
    ];
    return {
      command: "bwrap",
      args: bwrapArgs,
      isolation: {
        osSandbox: "bwrap",
        nodePermissionFlag: permFlag,
        networkIsolated: true,
        fsReadOnly: true,
      },
    };
  }

  if (osSandbox === "unshare_net") {
    return {
      command: "unshare",
      args: ["--user", "--net", "--", nodeBin, ...nodeArgs],
      isolation: {
        osSandbox: "unshare_net",
        nodePermissionFlag: permFlag,
        networkIsolated: true,
        fsReadOnly: true,
      },
    };
  }

  const profile = `(version 1)(allow default)(deny network*)(deny file-write*)`;
  return {
    command: "sandbox-exec",
    args: ["-p", profile, nodeBin, ...nodeArgs],
    isolation: {
      osSandbox: "sandbox_exec",
      nodePermissionFlag: permFlag,
      networkIsolated: true,
      fsReadOnly: true,
    },
  };
}

/**
 * Parse `ps -o time=` output (`[[DD-]HH:]MM:SS[.cc]`) into CPU milliseconds.
 */
export function parsePsCpuTimeMs(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  let days = 0;
  let rest = trimmed;
  const dashIdx = rest.indexOf("-");
  if (dashIdx >= 0) {
    days = Number(rest.slice(0, dashIdx));
    rest = rest.slice(dashIdx + 1);
  }
  const parts = rest.split(":");
  if (parts.length < 2 || parts.length > 3) return null;
  const seconds = Number(parts[parts.length - 1]);
  const minutes = Number(parts[parts.length - 2]);
  const hours = parts.length === 3 ? Number(parts[0]) : 0;
  if (
    !Number.isFinite(days) ||
    !Number.isFinite(hours) ||
    !Number.isFinite(minutes) ||
    !Number.isFinite(seconds)
  ) {
    return null;
  }
  return Math.round(((days * 24 + hours) * 3600 + minutes * 60 + seconds) * 1000);
}

/**
 * Read accumulated user+sys CPU milliseconds of the ACTUAL worker PID on
 * both Linux (`/proc/<pid>/stat`) and macOS (`ps -o time= -p <pid>`).
 */
function readProcessCpuMs(pid: number): number | null {
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const closeParen = stat.lastIndexOf(")");
      if (closeParen < 0) return null;
      const fields = stat.slice(closeParen + 2).split(" ");
      const utime = Number(fields[11] ?? 0);
      const stime = Number(fields[12] ?? 0);
      if (!Number.isFinite(utime) || !Number.isFinite(stime)) return null;
      return (utime + stime) * 10;
    } catch {
      return null;
    }
  }
  if (process.platform === "darwin") {
    try {
      const output = execFileSync("ps", ["-o", "time=", "-p", String(pid)], {
        encoding: "utf8",
        timeout: 500,
        stdio: ["ignore", "pipe", "ignore"],
      });
      return parsePsCpuTimeMs(output);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Fit a list of receipts strictly inside `maxReceiptBytes` (UTF-8 serialized JSON bytes).
 * Preserves critical `outcome_unknown` / `aborted` receipts ahead of ordinary `ok` receipts,
 * and drops even the last receipt when a single receipt exceeds the configured cap.
 */
function fitReceiptsToBudget(
  inputReceipts: readonly BrokerCallReceipt[],
  maxReceiptBytes: number,
): { receipts: BrokerCallReceipt[]; truncated: boolean; bytes: number } {
  const cap = Math.max(2, Math.floor(maxReceiptBytes));
  let receipts = [...inputReceipts];
  let receiptsBytes = Buffer.byteLength(JSON.stringify(receipts), "utf8");
  if (receiptsBytes <= cap) {
    return { receipts, truncated: false, bytes: receiptsBytes };
  }
  // Compact verbose message fields first while keeping status/code/approvalId/dispatchCount.
  receipts = receipts.map((r) => {
    if (r.message !== undefined && r.message.length > 48) {
      const clipped = truncateUtf8(r.message, 48);
      return { ...r, message: clipped.text, outputTruncated: true };
    }
    return r;
  });
  receiptsBytes = Buffer.byteLength(JSON.stringify(receipts), "utf8");
  while (receipts.length > 0 && receiptsBytes > cap) {
    // Drop oldest non-critical receipt first so outcome_unknown / aborted / approval_pending receipts survive longest.
    const dropIdx = receipts.findIndex(
      (r) =>
        r.status !== "outcome_unknown" &&
        r.status !== "aborted" &&
        r.code !== "approval_pending",
    );
    receipts.splice(dropIdx >= 0 ? dropIdx : 0, 1);
    receiptsBytes = Buffer.byteLength(JSON.stringify(receipts), "utf8");
  }
  return { receipts, truncated: true, bytes: receiptsBytes };
}

/**
 * Enforce an exact aggregate byte cap across `output`, `value`, AND `receipts`
 * combined on EVERY turn exit path so serialized bytes never exceed `maxBytes`.
 */
function applyAggregateOutputBudget(
  input: {
    output: string;
    value: unknown;
    hasValue: boolean;
    receipts: readonly BrokerCallReceipt[];
    alreadyTruncated: boolean;
  },
  maxBytes: number,
): {
  output: string;
  value: unknown;
  receipts: BrokerCallReceipt[];
  outputTruncated: boolean;
} {
  const cap = Math.max(2, Math.floor(maxBytes));
  let truncated = input.alreadyTruncated;

  // 1. Fit receipts strictly inside budget (reserving room for return value / output when present,
  // and dropping even the last receipt when a single receipt exceeds the cap).
  const hasPayload = input.output.length > 0 || (input.hasValue && input.value !== undefined);
  const receiptCap = hasPayload ? Math.max(2, Math.floor(cap * 0.65)) : cap;
  const fittedReceipts = fitReceiptsToBudget(input.receipts, receiptCap);
  if (fittedReceipts.truncated) truncated = true;
  const receipts = fittedReceipts.receipts;
  const receiptsBytes = fittedReceipts.bytes;

  // 2. Fit `output` strictly inside the remaining budget after receipts.
  const remainingAfterReceipts = Math.max(0, cap - receiptsBytes);
  const boundedOutput = truncateUtf8(input.output, remainingAfterReceipts);
  if (boundedOutput.truncated) truncated = true;
  const outputBytes = Buffer.byteLength(boundedOutput.text, "utf8");

  // 3. Fit `value` strictly inside the remaining budget after receipts + output.
  let finalValue = input.value;
  if (input.hasValue && finalValue !== undefined) {
    const remainingForValue = Math.max(0, cap - receiptsBytes - outputBytes);
    const serialized = JSON.stringify(finalValue);
    if (serialized !== undefined && Buffer.byteLength(serialized, "utf8") > remainingForValue) {
      truncated = true;
      if (remainingForValue < 2) {
        finalValue = undefined;
      } else {
        let candidateBudget = Math.max(0, remainingForValue - 2);
        let candidate = truncateUtf8(serialized, candidateBudget).text;
        while (
          candidate.length > 0 &&
          Buffer.byteLength(JSON.stringify(candidate), "utf8") > remainingForValue
        ) {
          candidateBudget = Math.max(0, candidateBudget - 4);
          candidate = truncateUtf8(serialized, candidateBudget).text;
        }
        finalValue =
          Buffer.byteLength(JSON.stringify(candidate), "utf8") <= remainingForValue
            ? candidate
            : undefined;
      }
    }
  }

  return {
    output: boundedOutput.text,
    value: finalValue,
    receipts,
    outputTruncated: truncated,
  };
}

/**
 * Privileged host controller for an OS-confined unprivileged JS REPL child process.
 */
export class ReplWorkerHost {
  readonly limits: ReplResourceLimits;
  private readonly dispatchRpcFn: (
    callId: string,
    method: BrokerRpcMethod,
    params: Record<string, unknown>,
  ) => Promise<RpcDispatchResult>;
  private readonly onDisconnectFn: (
    reason: string,
  ) => BrokerCallReceipt[] | void | Promise<BrokerCallReceipt[] | void>;
  private readonly disconnectedChildren = new WeakMap<ChildProcess, Promise<BrokerCallReceipt[]>>();
  private readonly workerEntryPath: string | undefined;
  private readonly sandboxDetector: () => OsSandboxKind | null;
  private readonly privateEntryDirs = new Set<string>();
  private child: ChildProcess | null = null;
  private reportedWorkerPid: number | null = null;
  private lastIsolation: WorkerIsolationInfo | null = null;
  private readyPromise: Promise<void> | null = null;
  private decoder: IpcFrameDecoder;
  private turnReserved = false;
  private activeTurn: ActiveTurn | null = null;
  private pendingRpcCount = 0;
  private respawnCount = 0;
  private closed = false;

  constructor(options: ReplWorkerHostOptions) {
    if (options.dispatchRpc !== undefined) {
      this.dispatchRpcFn = options.dispatchRpc;
      this.onDisconnectFn =
        options.onDisconnect ?? ((reason) => options.bridge?.onWorkerDisconnect(reason));
    } else if (options.bridge !== undefined) {
      const bridge = options.bridge;
      this.dispatchRpcFn = (callId, method, params) => bridge.dispatch(callId, method, params);
      this.onDisconnectFn = options.onDisconnect ?? ((reason) => bridge.onWorkerDisconnect(reason));
    } else {
      throw new Error("ReplWorkerHost requires either bridge or dispatchRpc");
    }
    this.workerEntryPath = options.workerEntryPath;
    this.sandboxDetector = options.detectOsSandboxOverride ?? detectOsSandbox;
    this.limits = {
      ...DEFAULT_REPL_RESOURCE_LIMITS,
      ...(options.limits ?? {}),
    };
    this.decoder = new IpcFrameDecoder(this.limits.maxFrameBytes);
  }

  get workerPid(): number | null {
    return this.reportedWorkerPid ?? this.child?.pid ?? null;
  }

  get spawns(): number {
    return this.respawnCount;
  }

  get isolation(): WorkerIsolationInfo | null {
    return this.lastIsolation;
  }

  private cleanupPrivateDirs(): void {
    for (const dir of this.privateEntryDirs) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup.
      }
    }
    this.privateEntryDirs.clear();
  }

  async ensureStarted(): Promise<void> {
    if (this.closed) {
      throw new Error("repl_worker_host_closed");
    }
    if (this.child !== null && !this.child.killed && this.child.exitCode === null) {
      if (this.readyPromise !== null) await this.readyPromise;
      return;
    }
    await this.spawnWorker();
  }

  private async spawnWorker(): Promise<void> {
    const rawEntry = resolveRawWorkerEntryPath(this.workerEntryPath);
    const runnableEntry = preparePrivateRunnableWorkerEntry(rawEntry);
    if (runnableEntry.privateDir !== undefined) {
      this.privateEntryDirs.add(runnableEntry.privateDir);
    }
    const launch = buildConfinedSpawnCommand(runnableEntry, this.sandboxDetector);
    this.lastIsolation = launch.isolation;
    this.decoder = new IpcFrameDecoder(this.limits.maxFrameBytes);
    this.pendingRpcCount = 0;
    this.reportedWorkerPid = null;

    const child = spawn(launch.command, launch.args, {
      cwd: tmpdir(),
      env: { NODE_NO_WARNINGS: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    this.respawnCount += 1;

    let resolveReady!: () => void;
    let rejectReady!: (err: Error) => void;
    let readySettled = false;
    let startupTimer: ReturnType<typeof setTimeout> | null = null;

    this.readyPromise = new Promise<void>((resolve, reject) => {
      resolveReady = () => {
        if (!readySettled) {
          readySettled = true;
          if (startupTimer !== null) clearTimeout(startupTimer);
          resolve();
        }
      };
      rejectReady = (err) => {
        if (!readySettled) {
          readySettled = true;
          if (startupTimer !== null) clearTimeout(startupTimer);
          reject(err);
        }
      };
    });

    startupTimer = setTimeout(() => {
      if (!readySettled) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore.
        }
        if (this.child === child) {
          this.child = null;
          this.readyPromise = null;
        }
        const err = new Error(
          `worker_startup_timeout: REPL worker did not become ready within ${this.limits.startupTimeoutMs}ms`,
        );
        (err as Error & { code?: string }).code = "worker_startup_timeout";
        rejectReady(err);
      }
    }, this.limits.startupTimeoutMs);

    let stderrTail = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2048);
    });

    child.stdout?.on("data", (chunk: Buffer) => {
      if (this.child !== child) return;
      let frames: unknown[];
      try {
        frames = this.decoder.push(chunk);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.terminateWorker("ipc_frame_too_large", message, child);
        return;
      }
      for (const raw of frames) {
        const parsed = workerInboundMessageSchema.safeParse(raw);
        if (!parsed.success) {
          this.terminateWorker(
            "ipc_protocol_violation",
            `Invalid worker frame: ${parsed.error.message}`,
            child,
          );
          return;
        }
        const msg = parsed.data;
        if (msg.type === "ready") {
          this.reportedWorkerPid = msg.pid;
          resolveReady();
          continue;
        }
        if (msg.type === "rpc_call") {
          void this.handleRpcCall(child, msg.turnId, msg.callId, msg.method, msg.params);
          continue;
        }
        if (msg.type === "eval_result") {
          this.handleEvalResult(msg);
        }
      }
    });

    child.once("error", (err) => {
      rejectReady(err);
      if (this.child === child) {
        this.handleUnexpectedExit(child, "worker_spawn_error", err.message);
      }
    });

    child.once("exit", (code, signal) => {
      if (!readySettled) {
        rejectReady(
          new Error(
            `REPL worker exited before ready (code=${String(code)}, signal=${String(signal)}): ${stderrTail}`,
          ),
        );
      }
      if (this.child === child) {
        this.handleUnexpectedExit(
          child,
          "worker_disconnected",
          `REPL worker exited unexpectedly (code=${String(code)}, signal=${String(signal)})`,
        );
      }
    });

    await this.readyPromise;
  }

  private sendToWorker(child: ChildProcess, message: HostToWorkerMessage): void {
    if (this.child !== child || child.stdin === null || child.stdin.destroyed) return;
    if (message.type !== "rpc_reply") {
      child.stdin.write(encodeIpcFrame(message, this.limits.maxFrameBytes));
      return;
    }
    try {
      child.stdin.write(encodeIpcFrame(message, this.limits.maxReplyFrameBytes));
    } catch (err) {
      if (!(err instanceof IpcFrameTooLargeError)) throw err;
      const refusal = {
        v: message.v,
        type: message.type,
        turnId: message.turnId,
        callId: message.callId,
        ok: false,
        error: { code: "ipc_frame_too_large", message: err.message },
      };
      try {
        const frame = encodeIpcFrame(
          { ...refusal, receipt: message.receipt },
          this.limits.maxReplyFrameBytes,
        );
        child.stdin.write(frame);
      } catch (receiptError) {
        if (!(receiptError instanceof IpcFrameTooLargeError)) throw receiptError;
        // The host retains the receipt when even the error envelope cannot carry it.
        child.stdin.write(encodeIpcFrame(refusal, this.limits.maxFrameBytes));
      }
    }
  }

  private clearTurnTimers(turn: ActiveTurn): void {
    if (turn.timer !== null) {
      clearTimeout(turn.timer);
      turn.timer = null;
    }
    if (turn.cpuPoll !== null) {
      clearInterval(turn.cpuPoll);
      turn.cpuPoll = null;
    }
  }

  private mergeReceipts(
    existing: BrokerCallReceipt[],
    extras: BrokerCallReceipt[] | void,
  ): BrokerCallReceipt[] {
    if (!Array.isArray(extras) || extras.length === 0) return [...existing];
    const merged = [...existing];
    for (const extra of extras) {
      const dup = merged.some(
        (r) =>
          r.approvalId !== undefined &&
          r.approvalId === extra.approvalId &&
          r.status === extra.status,
      );
      if (!dup) merged.push(extra);
    }
    return merged;
  }

  private async handleRpcCall(
    child: ChildProcess,
    turnId: string,
    callId: string,
    method: BrokerRpcMethod,
    params: Record<string, unknown>,
  ): Promise<void> {
    const turn = this.activeTurn;
    if (turn === null || turn.settled || turn.turnId !== turnId) {
      this.terminateWorker(
        "unsolicited_rpc_outside_turn",
        `Worker sent RPC ${method} outside active turn (turnId=${turnId})`,
        child,
      );
      return;
    }
    if (this.pendingRpcCount >= this.limits.maxPendingPerSession) {
      this.terminateWorker(
        "pending_call_limit_exceeded",
        `Worker exceeded host pending RPC cap (${this.limits.maxPendingPerSession})`,
        child,
      );
      return;
    }
    this.pendingRpcCount += 1;
    turn.pendingRpcCount += 1;
    try {
      const dispatched = await turn.dispatchRpc(callId, method, params);
      // Record turn-level mutation accounting BEFORE any receipt truncation can drop earlier receipts.
      if (!isProvenNonMutatingReceipt(dispatched.receipt)) {
        turn.mutationMayHaveDispatched = true;
      }
      if (isPreDispatchCeremonyFenceReceipt(dispatched.receipt)) {
        turn.sawPreDispatchCeremonyFence = true;
      }
      if (this.activeTurn === turn && !turn.settled) {
        turn.receipts.push(dispatched.receipt);
        const bounded = fitReceiptsToBudget(turn.receipts, this.limits.maxOutputBytes);
        turn.receipts = bounded.receipts;
        if (bounded.truncated) turn.receiptsTruncated = true;
      }
      if (this.child !== child || child.killed || child.exitCode !== null) return;
      if (this.activeTurn !== turn || turn.settled) return;
      if (dispatched.ok) {
        this.sendToWorker(child, {
          v: REPL_PROTOCOL_VERSION,
          type: "rpc_reply",
          turnId,
          callId,
          ok: true,
          result: dispatched.result,
          receipt: dispatched.receipt,
        });
      } else {
        this.sendToWorker(child, {
          v: REPL_PROTOCOL_VERSION,
          type: "rpc_reply",
          turnId,
          callId,
          ok: false,
          error: dispatched.error ?? { code: "rpc_refused", message: "Broker RPC refused" },
          receipt: dispatched.receipt,
        });
      }
    } catch (err) {
      turn.mutationMayHaveDispatched = true;
      if (this.child === child && !child.killed && child.exitCode === null) {
        const message = err instanceof Error ? err.message : String(err);
        this.terminateWorker("ipc_reply_error", message, child);
      }
    } finally {
      this.pendingRpcCount = Math.max(0, this.pendingRpcCount - 1);
      turn.pendingRpcCount = Math.max(0, turn.pendingRpcCount - 1);
    }
  }

  private handleEvalResult(msg: {
    turnId: string;
    ok: boolean;
    value?: unknown;
    error?: { code: string; message: string } | undefined;
    output: string;
    outputTruncated: boolean;
    receipts: Array<Record<string, unknown>>;
  }): void {
    const turn = this.activeTurn;
    if (turn === null || turn.turnId !== msg.turnId || turn.settled || turn.settling) return;
    turn.settled = true;
    this.clearTurnTimers(turn);
    this.activeTurn = null;
    this.turnReserved = false;

    const pendingRpcCount = Math.max(turn.pendingRpcCount, this.pendingRpcCount);
    const budgeted = applyAggregateOutputBudget(
      {
        output: msg.output,
        value: msg.value,
        hasValue: msg.ok,
        receipts: turn.receipts,
        alreadyTruncated: msg.outputTruncated || turn.receiptsTruncated,
      },
      this.limits.maxOutputBytes,
    );
    const receiptsTruncated =
      turn.receiptsTruncated || budgeted.receipts.length < turn.receipts.length;
    const dispatchSummary: ReplTurnDispatchSummary = {
      noMutationDispatched:
        !turn.mutationMayHaveDispatched && !turn.hadPriorPendingRpc && pendingRpcCount === 0,
      pendingRpcCount,
      preDispatchCeremonyFence: turn.sawPreDispatchCeremonyFence,
      receiptsTruncated,
    };

    turn.resolve({
      ok: msg.ok,
      ...(msg.ok && budgeted.value !== undefined ? { value: budgeted.value } : {}),
      ...(msg.error !== undefined ? { error: msg.error } : {}),
      output: budgeted.output,
      outputTruncated: budgeted.outputTruncated,
      receipts: budgeted.receipts,
      dispatchSummary,
    });
  }

  private notifyDisconnectForChild(
    child: ChildProcess | null,
    reason: string,
  ): Promise<BrokerCallReceipt[]> {
    if (child !== null) {
      const existing = this.disconnectedChildren.get(child);
      if (existing !== undefined) return existing;
    }
    let promise: Promise<BrokerCallReceipt[]>;
    try {
      const result = this.onDisconnectFn(reason);
      promise = Promise.resolve(result).then(
        (receipts) => (Array.isArray(receipts) ? receipts : []),
        () => [] as BrokerCallReceipt[],
      );
    } catch {
      promise = Promise.resolve([]);
    }
    if (child !== null) {
      this.disconnectedChildren.set(child, promise);
    }
    return promise;
  }

  private settleInterruptedTurn(
    turn: ActiveTurn,
    code: string,
    message: string,
    disconnectReceipts: BrokerCallReceipt[] | void,
  ): void {
    if (turn.settled) return;
    turn.settled = true;
    this.clearTurnTimers(turn);
    if (this.activeTurn === turn) {
      this.activeTurn = null;
    }
    this.turnReserved = false;
    const mergedReceipts = this.mergeReceipts(turn.receipts, disconnectReceipts);
    const hasUnknown = mergedReceipts.some((r) => r.status === "outcome_unknown");
    const budgeted = applyAggregateOutputBudget(
      {
        output: "",
        value: undefined,
        hasValue: false,
        receipts: mergedReceipts,
        alreadyTruncated: turn.receiptsTruncated,
      },
      this.limits.maxOutputBytes,
    );
    const pendingRpcCount = Math.max(turn.pendingRpcCount, this.pendingRpcCount);
    const receiptsTruncated =
      turn.receiptsTruncated || budgeted.receipts.length < mergedReceipts.length;
    const dispatchSummary: ReplTurnDispatchSummary = {
      // Interrupted turns (crash/timeout/kill) always fail closed for retry proof.
      noMutationDispatched: false,
      pendingRpcCount,
      preDispatchCeremonyFence: turn.sawPreDispatchCeremonyFence,
      receiptsTruncated,
    };
    turn.resolve({
      ok: false,
      error: hasUnknown
        ? {
            code: "outcome_unknown",
            message: `${message}; durable WAL recorded outcome_unknown (reconciliation required)`,
          }
        : { code, message },
      output: budgeted.output,
      outputTruncated: budgeted.outputTruncated,
      receipts: budgeted.receipts,
      dispatchSummary,
      workerRespawned: true,
    });
  }

  private beginInterruptedSettlement(
    child: ChildProcess | null,
    code: string,
    message: string,
    disconnectReason: string,
  ): void {
    const disconnectPromise = this.notifyDisconnectForChild(child, disconnectReason);
    const turn = this.activeTurn;
    if (turn === null || turn.settled || turn.settling) return;
    turn.settling = true;
    this.clearTurnTimers(turn);
    void disconnectPromise.then((disconnectReceipts) => {
      this.settleInterruptedTurn(turn, code, message, disconnectReceipts);
    });
  }

  private handleUnexpectedExit(child: ChildProcess, code: string, message: string): void {
    if (this.child === child) {
      this.child = null;
      this.readyPromise = null;
      this.reportedWorkerPid = null;
    }
    this.beginInterruptedSettlement(child, code, message, `${code}: ${message}`);
  }

  private terminateWorker(code: string, message: string, child: ChildProcess): void {
    if (this.child === child) {
      this.child = null;
      this.readyPromise = null;
      this.reportedWorkerPid = null;
    }
    // Kick off disconnect fencing (e.g. wire abort) before SIGKILL so in-flight broker RPCs cancel promptly.
    this.beginInterruptedSettlement(child, code, message, `${code}: ${message}`);
    try {
      child.kill("SIGKILL");
    } catch {
      // Already exited.
    }
  }

  /** Force-kill the running worker child (e.g., to simulate post-submit crash/disconnect). */
  killWorker(signal: NodeJS.Signals = "SIGKILL"): void {
    const child = this.child;
    if (child === null) return;
    void this.notifyDisconnectForChild(child, `worker_killed_${signal}`);
    try {
      child.kill(signal);
    } catch {
      // Ignore already-dead process.
    }
  }

  async eval(
    code: string,
    options?: { wallTimeoutMs?: number; cpuTimeoutMs?: number },
  ): Promise<ReplTurnResult> {
    if (this.turnReserved || this.activeTurn !== null) {
      return {
        ok: false,
        error: { code: "turn_busy", message: "Another REPL turn is already executing" },
        output: "",
        outputTruncated: false,
        receipts: [],
      };
    }

    const codeBytes = Buffer.byteLength(code, "utf8");
    if (codeBytes > this.limits.maxFrameBytes - 512) {
      return {
        ok: false,
        error: {
          code: "ipc_frame_too_large",
          message: `REPL code payload (${codeBytes} bytes) exceeds IPC frame cap (${this.limits.maxFrameBytes})`,
        },
        output: "",
        outputTruncated: false,
        receipts: [],
      };
    }

    this.turnReserved = true;
    try {
      await this.ensureStarted();
    } catch (err) {
      this.turnReserved = false;
      const errObj = err as Error & { code?: string };
      return {
        ok: false,
        error: {
          code: typeof errObj.code === "string" ? errObj.code : "worker_startup_failed",
          message: errObj instanceof Error ? errObj.message : String(err),
        },
        output: "",
        outputTruncated: false,
        receipts: [],
      };
    }

    const child = this.child;
    if (child === null) {
      this.turnReserved = false;
      return {
        ok: false,
        error: { code: "worker_disconnected", message: "Worker not available after startup" },
        output: "",
        outputTruncated: false,
        receipts: [],
      };
    }

    const turnId = `turn_${randomUUID()}`;
    const wallTimeoutMs = options?.wallTimeoutMs ?? this.limits.turnWallTimeoutMs;
    const cpuTimeoutMs = options?.cpuTimeoutMs ?? this.limits.turnCpuTimeoutMs;

    return await new Promise<ReplTurnResult>((resolve) => {
      const turn: ActiveTurn = {
        // Worker stdout is shared across turns. Restore the current call's
        // context when dispatching an RPC from that stream.
        dispatchRpc: AsyncLocalStorage.bind(this.dispatchRpcFn),
        turnId,
        timer: null,
        cpuPoll: null,
        receipts: [],
        receiptsTruncated: false,
        pendingRpcCount: 0,
        mutationMayHaveDispatched: false,
        sawPreDispatchCeremonyFence: false,
        hadPriorPendingRpc: this.pendingRpcCount > 0,
        settling: false,
        settled: false,
        resolve,
      };

      turn.timer = setTimeout(() => {
        this.terminateWorker(
          "turn_timeout",
          `REPL turn exceeded wall-time cap (${wallTimeoutMs}ms); worker killed`,
          child,
        );
      }, wallTimeoutMs);

      // Measure the ACTUAL worker PID (reported by worker `ready` frame), NOT the bwrap launcher!
      const actualPid = this.reportedWorkerPid ?? child.pid;
      const startCpuMs = actualPid !== undefined ? readProcessCpuMs(actualPid) : null;
      if (actualPid !== undefined && startCpuMs !== null) {
        turn.cpuPoll = setInterval(() => {
          if (turn.settled) return;
          const nowCpuMs = readProcessCpuMs(actualPid);
          if (nowCpuMs !== null && nowCpuMs - startCpuMs > cpuTimeoutMs + 100) {
            this.terminateWorker(
              "cpu_timeout",
              `REPL turn exceeded host CPU cap (${nowCpuMs - startCpuMs}ms > ${cpuTimeoutMs}ms); worker killed`,
              child,
            );
          }
        }, 50);
      }

      this.activeTurn = turn;

      try {
        this.sendToWorker(child, {
          v: REPL_PROTOCOL_VERSION,
          type: "eval",
          turnId,
          code,
          cpuTimeoutMs,
          maxOutputBytes: this.limits.maxOutputBytes,
          maxFrameBytes: this.limits.maxFrameBytes,
          maxReplyFrameBytes: this.limits.maxReplyFrameBytes,
          maxPendingRpcCalls: this.limits.maxPendingPerSession,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.terminateWorker("ipc_frame_too_large", message, child);
      }
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.turnReserved = false;
    const child = this.child;
    this.child = null;
    this.readyPromise = null;
    this.reportedWorkerPid = null;
    const turn = this.activeTurn;
    if (turn !== null && !turn.settled && !turn.settling) {
      turn.settling = true;
      this.clearTurnTimers(turn);
      const disconnectReceipts = await this.notifyDisconnectForChild(child, "host_closed");
      this.settleInterruptedTurn(
        turn,
        "host_closed",
        "REPL worker host closed",
        disconnectReceipts,
      );
    }
    if (child !== null && child.exitCode === null && !child.killed) {
      try {
        child.stdin?.write(encodeIpcFrame({ v: REPL_PROTOCOL_VERSION, type: "shutdown" }, 1024));
      } catch {
        // Ignore write errors during shutdown.
      }
      await new Promise<void>((resolve) => {
        const killTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore.
          }
          resolve();
        }, 500);
        child.once("exit", () => {
          clearTimeout(killTimer);
          resolve();
        });
      });
    }
    this.cleanupPrivateDirs();
  }
}

export interface WireReplWorkerHostOptions extends Omit<
  ReplWorkerHostOptions,
  "bridge" | "dispatchRpc"
> {
  /** Total deadline (ms) across wire abort + in-flight receipt collection on disconnect (default 2000ms). */
  disconnectRecoveryTimeoutMs?: number;
  /** Sees every successful broker RPC result (e.g. to surface a captcha challenge the snippet dropped). */
  onRpcResult?: (method: string, result: unknown) => void;
}

/**
 * First-class helper connecting an OS-confined `ReplWorkerHost` directly to a
 * live `BrokerClient` over the broker's versioned `"rpc"` wire method.
 *
 * Tracks each in-flight worker call by its wire request ID (`repl:<sessionId>:<callId>`).
 * When the worker dies or times out, sends wire `abort` frames and collects every
 * in-flight broker RPC receipt independently under ONE shared recovery deadline so
 * a stalled abort acknowledgement or stalled sibling reply neither hangs the turn
 * nor discards durable WAL receipts returned by other calls.
 */
export function createWireReplWorkerHost(
  client: Pick<BrokerClient, "call" | "abort">,
  sessionId: string,
  options?: WireReplWorkerHostOptions,
): ReplWorkerHost {
  const inFlightWireCalls = new Map<
    string,
    { wireRequestId: string; settledReply: Promise<BrokerRpcResponse | null> }
  >();
  const {
    disconnectRecoveryTimeoutMs = 2_000,
    onDisconnect: callerOnDisconnect,
    onRpcResult,
    ...hostOptions
  } = options ?? {};

  return new ReplWorkerHost({
    ...hostOptions,
    dispatchRpc: async (callId, method, params) => {
      const wireRequestId = `repl:${sessionId || "vault"}:${callId}`;
      const rawPromise = client.call(
        "rpc",
        {
          rpcVersion: 1,
          ...(sessionId.length > 0 ? { sessionId } : {}),
          method,
          params,
        },
        wireRequestId,
      ) as Promise<BrokerRpcResponse>;
      const settledReply = rawPromise.catch(() => null);
      inFlightWireCalls.set(callId, { wireRequestId, settledReply });
      try {
        const reply = await rawPromise;
        if (reply.ok) onRpcResult?.(method, reply.result);
        return {
          ok: reply.ok,
          ...(reply.ok ? { result: reply.result } : {}),
          ...(reply.error !== undefined ? { error: reply.error } : {}),
          receipt: reply.receipt,
        };
      } finally {
        inFlightWireCalls.delete(callId);
      }
    },
    onDisconnect: async (reason) => {
      const active = [...inFlightWireCalls.values()];
      const collected: BrokerCallReceipt[] = [];
      const pushReceipt = (receipt: BrokerCallReceipt | undefined): void => {
        if (receipt === undefined) return;
        const dup = collected.some(
          (existing) =>
            existing.callId === receipt.callId ||
            (receipt.approvalId !== undefined &&
              existing.approvalId === receipt.approvalId &&
              existing.status === receipt.status),
        );
        if (!dup) collected.push(receipt);
      };

      if (active.length > 0) {
        let timer: ReturnType<typeof setTimeout> | null = null;
        const deadline = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, disconnectRecoveryTimeoutMs);
        });

        // Apply ONE shared deadline across abort + receipt collection, and retain
        // each RPC's receipt immediately as it arrives regardless of sibling stalls.
        const perCallRecovery = active.map(async (entry) => {
          const abortAck = client.abort(entry.wireRequestId).catch(() => undefined);
          const reply = await entry.settledReply;
          if (reply !== null) {
            pushReceipt(reply.receipt);
          }
          await abortAck;
        });

        await Promise.race([Promise.allSettled(perCallRecovery).then(() => undefined), deadline]);
        if (timer !== null) clearTimeout(timer);
      }

      if (callerOnDisconnect !== undefined) {
        const extra = await Promise.resolve(callerOnDisconnect(reason)).catch(() => undefined);
        if (Array.isArray(extra)) {
          for (const receipt of extra) pushReceipt(receipt);
        }
      }
      return collected;
    },
  });
}
