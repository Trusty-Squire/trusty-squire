import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { BrokerCallReceipt } from "../broker/protocol.js";
import type { ReplBrokerBridge } from "./broker-bridge.js";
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

export interface ReplWorkerHostOptions {
  bridge: ReplBrokerBridge;
  limits?: Partial<ReplResourceLimits>;
  /** Override worker entry script path (defaults to sibling worker-entry.js/.ts). */
  workerEntryPath?: string;
}

interface ActiveTurn {
  readonly turnId: string;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly receipts: BrokerCallReceipt[];
  settled: boolean;
  resolve: (result: ReplTurnResult) => void;
}

function resolveWorkerEntryPath(override?: string): { path: string; isTs: boolean } {
  if (override !== undefined) {
    return { path: override, isTs: override.endsWith(".ts") };
  }
  const jsUrl = new URL("./worker-entry.js", import.meta.url);
  const jsPath = fileURLToPath(jsUrl);
  if (existsSync(jsPath)) {
    return { path: jsPath, isTs: false };
  }
  const tsUrl = new URL("./worker-entry.ts", import.meta.url);
  const tsPath = fileURLToPath(tsUrl);
  return { path: tsPath, isTs: true };
}

function parseNodeVersion(version = process.versions.node): { major: number; minor: number } {
  const parts = version.split(".").map((n) => Number(n));
  return { major: parts[0] ?? 0, minor: parts[1] ?? 0 };
}

function nodeSupportsPermissionFlag(version = process.versions.node): boolean {
  const { major, minor } = parseNodeVersion(version);
  return major > 22 || (major === 22 && minor >= 13);
}

function resolveTsxLoaderUrl(): string {
  const requireFromHere = createRequire(import.meta.url);
  return pathToFileURL(requireFromHere.resolve("tsx")).href;
}

export function buildWorkerArgs(
  entry: { path: string; isTs: boolean },
  nodeVersion = process.versions.node,
): string[] {
  const args: string[] = [];
  const { major, minor } = parseNodeVersion(nodeVersion);
  const needsTsxLoader = entry.isTs && (major < 22 || (major === 22 && minor < 6));
  if (nodeSupportsPermissionFlag(nodeVersion) && !needsTsxLoader) {
    args.push("--permission", `--allow-fs-read=${entry.path}`);
  }
  if (entry.isTs) {
    if (major === 23 || (major === 22 && minor >= 6)) {
      args.push("--experimental-strip-types");
    } else if (needsTsxLoader) {
      // Child runs with cwd=tmpdir(), so resolve `tsx` from the package's own
      // module graph as an absolute file:// URL rather than a bare specifier.
      args.push("--import", resolveTsxLoaderUrl());
    }
  }
  args.push(entry.path);
  return args;
}

/**
 * Privileged host controller for an unprivileged JS REPL child process.
 *
 * Security & fault-containment boundaries:
 * - Spawns a separate Node child process with completely stripped `env`
 *   (`{ NODE_NO_WARNINGS: "1" }`), `stdio: ["pipe", "pipe", "pipe"]` (zero
 *   inherited extra FDs), isolated `cwd` (`os.tmpdir()`), and Node's
 *   `--permission` sandbox when supported by the runtime.
 * - Enforces hard host-side caps on IPC frame bytes, pending RPC calls,
 *   per-turn wall & CPU timeouts, and output bytes.
 * - Kills and cleanly respawns the child on timeout, protocol violation, or crash
 *   without bringing down the broker, while notifying `ReplBrokerBridge` so
 *   in-flight journaled submits transition to `outcome_unknown`.
 */
export class ReplWorkerHost {
  readonly limits: ReplResourceLimits;
  private readonly bridge: ReplBrokerBridge;
  private readonly workerEntryPath: string | undefined;
  private child: ChildProcess | null = null;
  private readyPromise: Promise<void> | null = null;
  private decoder: IpcFrameDecoder;
  private activeTurn: ActiveTurn | null = null;
  private pendingRpcCount = 0;
  private respawnCount = 0;
  private closed = false;

  constructor(options: ReplWorkerHostOptions) {
    this.bridge = options.bridge;
    this.workerEntryPath = options.workerEntryPath;
    this.limits = {
      ...DEFAULT_REPL_RESOURCE_LIMITS,
      ...(options.limits ?? {}),
    };
    this.decoder = new IpcFrameDecoder(this.limits.maxFrameBytes);
  }

  get workerPid(): number | null {
    return this.child?.pid ?? null;
  }

  get spawns(): number {
    return this.respawnCount;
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
    const entry = resolveWorkerEntryPath(this.workerEntryPath);
    const args = buildWorkerArgs(entry);
    this.decoder = new IpcFrameDecoder(this.limits.maxFrameBytes);
    this.pendingRpcCount = 0;

    // Completely stripped environment and ONLY FDs 0/1/2.
    const child = spawn(process.execPath, args, {
      cwd: tmpdir(),
      env: { NODE_NO_WARNINGS: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    this.respawnCount += 1;

    let resolveReady!: () => void;
    let rejectReady!: (err: Error) => void;
    let readySettled = false;
    this.readyPromise = new Promise<void>((resolve, reject) => {
      resolveReady = () => {
        if (!readySettled) {
          readySettled = true;
          resolve();
        }
      };
      rejectReady = (err) => {
        if (!readySettled) {
          readySettled = true;
          reject(err);
        }
      };
    });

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
          resolveReady();
          continue;
        }
        if (msg.type === "rpc_call") {
          void this.handleRpcCall(child, msg.callId, msg.method, msg.params);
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

  private async handleRpcCall(
    child: ChildProcess,
    callId: string,
    method: Parameters<ReplBrokerBridge["dispatch"]>[1],
    params: Record<string, unknown>,
  ): Promise<void> {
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
      const dispatched = await this.bridge.dispatch(callId, method, params);
      if (this.activeTurn !== null) {
        this.activeTurn.receipts.push(dispatched.receipt);
      }
      if (this.child !== child || child.killed || child.exitCode !== null) return;
      if (dispatched.ok) {
        this.sendToWorker(child, {
          v: REPL_PROTOCOL_VERSION,
          type: "rpc_reply",
          callId,
          ok: true,
          result: dispatched.result,
          receipt: dispatched.receipt,
        });
      } else {
        this.sendToWorker(child, {
          v: REPL_PROTOCOL_VERSION,
          type: "rpc_reply",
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
    clearTimeout(turn.timer);
    this.activeTurn = null;
    const boundedOutput = truncateUtf8(msg.output, this.limits.maxOutputBytes);
    turn.resolve({
      ok: msg.ok,
      ...(msg.ok ? { value: msg.value } : {}),
      ...(msg.error !== undefined ? { error: msg.error } : {}),
      output: boundedOutput.text,
      outputTruncated: msg.outputTruncated || boundedOutput.truncated,
      receipts: [...turn.receipts],
    });
  }

  private handleUnexpectedExit(child: ChildProcess, code: string, message: string): void {
    if (this.child === child) {
      this.child = null;
      this.readyPromise = null;
    }
    this.bridge.onWorkerDisconnect(`${code}: ${message}`);
    const turn = this.activeTurn;
    if (turn !== null && !turn.settled) {
      turn.settled = true;
      clearTimeout(turn.timer);
      this.activeTurn = null;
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
    }
    try {
      child.kill("SIGKILL");
    } catch {
      // Already exited.
    }
    this.bridge.onWorkerDisconnect(`${code}: ${message}`);
    const turn = this.activeTurn;
    if (turn !== null && !turn.settled) {
      turn.settled = true;
      clearTimeout(turn.timer);
      this.activeTurn = null;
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
    this.bridge.onWorkerDisconnect(`worker_killed_${signal}`);
    try {
      child.kill(signal);
    } catch {
      // Ignore already-dead process.
    }
  }

  /** Evaluate one JavaScript turn inside the unprivileged REPL worker child. */
  async eval(
    code: string,
    options?: { wallTimeoutMs?: number; cpuTimeoutMs?: number },
  ): Promise<ReplTurnResult> {
    if (this.activeTurn !== null) {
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

    await this.ensureStarted();
    const child = this.child!;
    const turnId = `turn_${randomUUID()}`;
    const wallTimeoutMs = options?.wallTimeoutMs ?? this.limits.turnWallTimeoutMs;
    const cpuTimeoutMs = options?.cpuTimeoutMs ?? this.limits.turnCpuTimeoutMs;

    return await new Promise<ReplTurnResult>((resolve) => {
      const timer = setTimeout(() => {
        this.terminateWorker(
          "turn_timeout",
          `REPL turn exceeded wall-time cap (${wallTimeoutMs}ms); worker killed`,
          child,
        );
      }, wallTimeoutMs);

      this.activeTurn = {
        turnId,
        timer,
        receipts: [],
        settled: false,
        resolve,
      };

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
    const child = this.child;
    this.child = null;
    this.readyPromise = null;
    if (this.activeTurn !== null && !this.activeTurn.settled) {
      this.activeTurn.settled = true;
      clearTimeout(this.activeTurn.timer);
      this.activeTurn.resolve({
        ok: false,
        error: { code: "host_closed", message: "REPL worker host closed" },
        output: "",
        outputTruncated: false,
        receipts: [...this.activeTurn.receipts],
      });
      this.activeTurn = null;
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
