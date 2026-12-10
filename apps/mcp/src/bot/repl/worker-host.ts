import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BrokerCallReceipt, BrokerRpcMethod } from "../broker/protocol.js";
import type { ReplBrokerBridge, RpcDispatchResult } from "./broker-bridge.js";
import {
  DEFAULT_REPL_RESOURCE_LIMITS,
  IpcFrameDecoder,
  REPL_PROTOCOL_VERSION,
  encodeIpcFrame,
  truncateUtf8,
  workerInboundMessageSchema,
  type HostToWorkerMessage,
  type ReplResourceLimits,
  type ReplTurnResult,
} from "./protocol.js";

export interface WorkerIsolationInfo {
  readonly osSandbox: "bwrap" | "unshare_net" | "sandbox_exec" | "node_permission_only";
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
  /** Invoked when the worker dies, times out, or violates protocol. */
  onDisconnect?: (reason: string) => void;
  limits?: Partial<ReplResourceLimits>;
  /** Override worker entry script path (defaults to sibling worker-entry.js/.ts). */
  workerEntryPath?: string;
}

interface ActiveTurn {
  readonly turnId: string;
  timer: ReturnType<typeof setTimeout> | null;
  cpuPoll: ReturnType<typeof setInterval> | null;
  readonly receipts: BrokerCallReceipt[];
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

const transpiledEntryCache = new Map<string, string>();

/**
 * On Node < 22.6 when running directly from `.ts` source (Vitest/dev), transpile
 * `worker-entry.ts` ONCE in the privileged host into a read-only `.mjs` file.
 * The unprivileged worker NEVER loads `tsx` and NEVER needs write access.
 */
function prepareRunnableWorkerEntry(
  raw: { path: string; isTs: boolean },
  nodeVersion = process.versions.node,
): { path: string; isTs: boolean } {
  if (!raw.isTs) return raw;
  const { major, minor } = parseNodeVersion(nodeVersion);
  if (major >= 24 || major === 23 || (major === 22 && minor >= 6)) {
    return raw;
  }
  const source = readFileSync(raw.path, "utf8");
  const digest = createHash("sha256").update(source).digest("hex").slice(0, 16);
  const cached = transpiledEntryCache.get(digest);
  if (cached !== undefined && existsSync(cached)) {
    return { path: cached, isTs: false };
  }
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
  const outPath = join(tmpdir(), `ts-repl-worker-${digest}.mjs`);
  if (!existsSync(outPath)) {
    writeFileSync(outPath, output.outputText, { mode: 0o444 });
    try {
      chmodSync(outPath, 0o444);
    } catch {
      // Best-effort read-only mode.
    }
  }
  const resolvedOut = realpathSync(outPath);
  transpiledEntryCache.set(digest, resolvedOut);
  return { path: resolvedOut, isTs: false };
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

let cachedOsSandbox: "bwrap" | "unshare_net" | "sandbox_exec" | "node_permission_only" | null =
  null;

function detectOsSandbox(): "bwrap" | "unshare_net" | "sandbox_exec" | "node_permission_only" {
  if (cachedOsSandbox !== null) return cachedOsSandbox;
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
  cachedOsSandbox = "node_permission_only";
  return cachedOsSandbox;
}

function buildConfinedSpawnCommand(
  entry: { path: string; isTs: boolean },
  nodeVersion = process.versions.node,
): {
  command: string;
  args: string[];
  isolation: WorkerIsolationInfo;
} {
  const nodeBin = realpathSync(process.execPath);
  const nodeDir = dirname(nodeBin);
  const nodeArgs = buildWorkerArgs(entry, nodeVersion);
  const permFlag = nodePermissionFlagForVersion(nodeVersion);
  const osSandbox = detectOsSandbox();

  if (osSandbox === "bwrap") {
    // Mount namespace exposes ONLY minimal read-only system libs, read-only node dir,
    // empty /tmp, and the single read-only entry script (bound AFTER --tmpfs /tmp).
    // Network, IPC, and UTS namespaces are completely unshared (--unshare-net).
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

  if (osSandbox === "sandbox_exec") {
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

  return {
    command: nodeBin,
    args: nodeArgs,
    isolation: {
      osSandbox: "node_permission_only",
      nodePermissionFlag: permFlag,
      networkIsolated: false,
      fsReadOnly: true,
    },
  };
}

/** Read accumulated user+sys CPU milliseconds of a Linux child process from /proc. */
function readLinuxProcessCpuMs(pid: number): number | null {
  if (process.platform !== "linux") return null;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeParen = stat.lastIndexOf(")");
    if (closeParen < 0) return null;
    const fields = stat.slice(closeParen + 2).split(" ");
    const utime = Number(fields[11] ?? 0);
    const stime = Number(fields[12] ?? 0);
    if (!Number.isFinite(utime) || !Number.isFinite(stime)) return null;
    // Linux USER_HZ is 100 ticks/sec (10ms per tick).
    return (utime + stime) * 10;
  } catch {
    return null;
  }
}

/**
 * Privileged host controller for an OS-confined unprivileged JS REPL child process.
 *
 * Security & fault-containment boundaries:
 * - Spawns an OS-confined child (`bwrap` mount+net namespace / `unshare --user --net` /
 *   `sandbox-exec`) + Node `--permission`/`--experimental-permission` across Node 20/22/24
 *   with stripped `env` and ONLY FDs 0/1/2.
 * - Reserves each turn synchronously BEFORE startup so simultaneous first evaluations
 *   never race or leave callers unresolved.
 * - Rejects any unsolicited RPC frame outside an active turn or with mismatched `turnId`.
 * - Enforces hard host-side caps on startup time, IPC frame bytes, pending RPC calls,
 *   CPU time (sync + async), wall time, and accumulated output bytes.
 */
export class ReplWorkerHost {
  readonly limits: ReplResourceLimits;
  private readonly dispatchRpcFn: (
    callId: string,
    method: BrokerRpcMethod,
    params: Record<string, unknown>,
  ) => Promise<RpcDispatchResult>;
  private readonly onDisconnectFn: (reason: string) => void;
  private readonly workerEntryPath: string | undefined;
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
    const runnableEntry = prepareRunnableWorkerEntry(rawEntry);
    const launch = buildConfinedSpawnCommand(runnableEntry);
    this.lastIsolation = launch.isolation;
    this.decoder = new IpcFrameDecoder(this.limits.maxFrameBytes);
    this.pendingRpcCount = 0;
    this.reportedWorkerPid = null;

    // Completely stripped environment and ONLY FDs 0/1/2.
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
    const frame = encodeIpcFrame(message, this.limits.maxFrameBytes);
    child.stdin.write(frame);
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

  private async handleRpcCall(
    child: ChildProcess,
    turnId: string,
    callId: string,
    method: BrokerRpcMethod,
    params: Record<string, unknown>,
  ): Promise<void> {
    // Reject unsolicited RPC frames outside an active turn or with mismatched turnId!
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
    try {
      const dispatched = await this.dispatchRpcFn(callId, method, params);
      if (this.activeTurn === turn && !turn.settled) {
        turn.receipts.push(dispatched.receipt);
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
      if (this.child === child && !child.killed && child.exitCode === null) {
        const message = err instanceof Error ? err.message : String(err);
        this.terminateWorker("ipc_reply_error", message, child);
      }
    } finally {
      this.pendingRpcCount = Math.max(0, this.pendingRpcCount - 1);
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
    if (turn === null || turn.turnId !== msg.turnId || turn.settled) return;
    turn.settled = true;
    this.clearTurnTimers(turn);
    this.activeTurn = null;
    this.turnReserved = false;

    const boundedOutput = truncateUtf8(msg.output, this.limits.maxOutputBytes);
    let finalValue = msg.value;
    let valueTruncated = false;
    if (msg.ok && finalValue !== undefined) {
      const outBytes = Buffer.byteLength(boundedOutput.text, "utf8");
      const remaining = Math.max(128, this.limits.maxOutputBytes - outBytes);
      const serialized = JSON.stringify(finalValue);
      if (serialized !== undefined && Buffer.byteLength(serialized, "utf8") > remaining) {
        const clipped = truncateUtf8(serialized, remaining);
        finalValue = clipped.text;
        valueTruncated = true;
      }
    }
    turn.resolve({
      ok: msg.ok,
      ...(msg.ok ? { value: finalValue } : {}),
      ...(msg.error !== undefined ? { error: msg.error } : {}),
      output: boundedOutput.text,
      outputTruncated: msg.outputTruncated || boundedOutput.truncated || valueTruncated,
      receipts: [...turn.receipts],
    });
  }

  private handleUnexpectedExit(child: ChildProcess, code: string, message: string): void {
    if (this.child === child) {
      this.child = null;
      this.readyPromise = null;
      this.reportedWorkerPid = null;
    }
    this.onDisconnectFn(`${code}: ${message}`);
    const turn = this.activeTurn;
    if (turn !== null && !turn.settled) {
      turn.settled = true;
      this.clearTurnTimers(turn);
      this.activeTurn = null;
      this.turnReserved = false;
      turn.resolve({
        ok: false,
        error: { code, message },
        output: "",
        outputTruncated: false,
        receipts: [...turn.receipts],
        workerRespawned: true,
      });
    }
  }

  private terminateWorker(code: string, message: string, child: ChildProcess): void {
    if (this.child === child) {
      this.child = null;
      this.readyPromise = null;
      this.reportedWorkerPid = null;
    }
    try {
      child.kill("SIGKILL");
    } catch {
      // Already exited.
    }
    this.onDisconnectFn(`${code}: ${message}`);
    const turn = this.activeTurn;
    if (turn !== null && !turn.settled) {
      turn.settled = true;
      this.clearTurnTimers(turn);
      this.activeTurn = null;
      this.turnReserved = false;
      turn.resolve({
        ok: false,
        error: { code, message },
        output: "",
        outputTruncated: false,
        receipts: [...turn.receipts],
        workerRespawned: true,
      });
    }
  }

  /** Force-kill the running worker child (e.g., to simulate post-submit crash/disconnect). */
  killWorker(signal: NodeJS.Signals = "SIGKILL"): void {
    const child = this.child;
    if (child === null) return;
    this.onDisconnectFn(`worker_killed_${signal}`);
    try {
      child.kill(signal);
    } catch {
      // Ignore already-dead process.
    }
  }

  /** Evaluate one JavaScript turn inside the confined unprivileged REPL worker child. */
  async eval(
    code: string,
    options?: { wallTimeoutMs?: number; cpuTimeoutMs?: number },
  ): Promise<ReplTurnResult> {
    // Reserve the turn SYNCHRONOUSLY before awaiting startup so simultaneous
    // first evaluations never overwrite each other or leave one unresolved.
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
        turnId,
        timer: null,
        cpuPoll: null,
        receipts: [],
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

      const childPid = child.pid;
      const startCpuMs = childPid !== undefined ? readLinuxProcessCpuMs(childPid) : null;
      if (childPid !== undefined && startCpuMs !== null) {
        turn.cpuPoll = setInterval(() => {
          if (turn.settled) return;
          const nowCpuMs = readLinuxProcessCpuMs(childPid);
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
    if (this.activeTurn !== null && !this.activeTurn.settled) {
      const turn = this.activeTurn;
      turn.settled = true;
      this.clearTurnTimers(turn);
      this.activeTurn = null;
      turn.resolve({
        ok: false,
        error: { code: "host_closed", message: "REPL worker host closed" },
        output: "",
        outputTruncated: false,
        receipts: [...turn.receipts],
      });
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
  }
}
