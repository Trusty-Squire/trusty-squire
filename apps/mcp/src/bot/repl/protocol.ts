import { z } from "zod";
import type { BrokerCallReceipt, BrokerRpcMethod } from "../broker/protocol.js";
import type { SessionResourceLimits } from "../broker/authority.js";

export const REPL_PROTOCOL_VERSION = 1 as const;

export interface ReplResourceLimits extends SessionResourceLimits {
  readonly startupTimeoutMs: number;
}

export const DEFAULT_REPL_RESOURCE_LIMITS: ReplResourceLimits = {
  maxFrameBytes: 256 * 1024,
  maxReplyFrameBytes: 8 * 1024 * 1024,
  maxPendingPerSession: 16,
  turnCpuTimeoutMs: 5_000,
  turnWallTimeoutMs: 15_000,
  maxOutputBytes: 64 * 1024,
  startupTimeoutMs: 5_000,
};

export class IpcFrameTooLargeError extends Error {}

/**
 * Framed binary IPC: 4-byte unsigned big-endian payload length followed by
 * UTF-8 JSON bytes. Rejects oversize frames before buffering them.
 */
export function encodeIpcFrame(message: unknown, maxFrameBytes: number): Buffer {
  const json = JSON.stringify(message);
  const body = Buffer.from(json, "utf8");
  if (body.byteLength > maxFrameBytes) {
    throw new IpcFrameTooLargeError(
      `ipc_frame_too_large: frame ${body.byteLength} bytes exceeds cap ${maxFrameBytes}`,
    );
  }
  const frame = Buffer.allocUnsafe(4 + body.byteLength);
  frame.writeUInt32BE(body.byteLength, 0);
  body.copy(frame, 4);
  return frame;
}

export class IpcFrameDecoder {
  private buffered: Buffer = Buffer.alloc(0);

  constructor(private readonly maxFrameBytes: number) {}

  push(chunk: Buffer): unknown[] {
    this.buffered = this.buffered.length === 0 ? chunk : Buffer.concat([this.buffered, chunk]);
    const messages: unknown[] = [];
    while (this.buffered.length >= 4) {
      const length = this.buffered.readUInt32BE(0);
      if (length === 0 || length > this.maxFrameBytes) {
        this.buffered = Buffer.alloc(0);
        throw new Error(
          `ipc_frame_too_large: inbound frame ${length} bytes exceeds cap ${this.maxFrameBytes}`,
        );
      }
      if (this.buffered.length < 4 + length) break;
      const slice = this.buffered.subarray(4, 4 + length);
      this.buffered = this.buffered.subarray(4 + length);
      try {
        messages.push(JSON.parse(slice.toString("utf8")));
      } catch (err) {
        this.buffered = Buffer.alloc(0);
        throw new Error(
          `ipc_frame_invalid_json: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return messages;
  }

  reset(): void {
    this.buffered = Buffer.alloc(0);
  }
}

export const opaquePageHandleSchema = z
  .object({
    contextId: z.string().min(1),
    pageId: z.string().min(1),
    docGen: z.number().int().nonnegative().optional(),
  })
  .strict();

export const frameTargetSchema = z
  .object({
    frameId: z.string().min(1).optional(),
    framePath: z.string().min(1),
    frameOrigin: z.string().min(1),
    frameUrl: z.string().min(1),
    frameDocGen: z.number().int().nonnegative().optional(),
  })
  .strict();

export const opaqueDriverTargetSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("selector"),
      selector: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal("frame"),
      frame: frameTargetSchema,
      selector: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal("ref"),
      ref: z.string().min(1),
      frame: frameTargetSchema.optional(),
    })
    .strict(),
]);

export const replRpcMethodSchema: z.ZodType<BrokerRpcMethod> = z.enum([
  "browser.pages",
  "browser.currentPage",
  "browser.newPage",
  "browser.closePage",
  "browser.newContext",
  "browser.identities",
  "page.navigate",
  "page.click",
  "page.type",
  "page.fillIdentity",
  "page.select",
  "page.press",
  "page.scroll",
  "page.screenshot",
  "page.observe",
  "page.frames",
  "page.evaluate",
  "page.frame.evaluate",
  "page.share",
  "page.stopShare",
  "page.shareStatus",
  "page.dialogs",
  "page.answerDialog",
  "vault.list",
  "vault.cards",
  "vault.login",
  "vault.otp",
  "vault.enrollTotp",
  "vault.verifyEmail",
  "vault.pay",
  "vault.capture",
  "vault.captureFromPage",
  "vault.fetch",
  "vault.grant",
  "vault.revoke",
  "vault.reveal",
]);

export const workerInboundMessageSchema = z.discriminatedUnion("type", [
  z
    .object({
      v: z.literal(REPL_PROTOCOL_VERSION),
      type: z.literal("ready"),
      pid: z.number().int().positive(),
    })
    .strict(),
  z
    .object({
      v: z.literal(REPL_PROTOCOL_VERSION),
      type: z.literal("rpc_call"),
      turnId: z.string().min(1).max(128),
      callId: z.string().min(1).max(128),
      method: replRpcMethodSchema,
      params: z.record(z.unknown()),
    })
    .strict(),
  z
    .object({
      v: z.literal(REPL_PROTOCOL_VERSION),
      type: z.literal("eval_result"),
      turnId: z.string().min(1).max(128),
      ok: z.boolean(),
      value: z.unknown().optional(),
      error: z
        .object({
          code: z.string().min(1),
          message: z.string(),
        })
        .strict()
        .optional(),
      output: z.string(),
      outputTruncated: z.boolean(),
      receipts: z.array(z.record(z.unknown())),
    })
    .strict(),
]);

export type WorkerToHostMessage = z.infer<typeof workerInboundMessageSchema>;

export type HostToWorkerMessage =
  | {
      v: typeof REPL_PROTOCOL_VERSION;
      type: "eval";
      turnId: string;
      code: string;
      cpuTimeoutMs: number;
      maxOutputBytes: number;
      maxFrameBytes: number;
      maxReplyFrameBytes: number;
      maxPendingRpcCalls: number;
    }
  | {
      v: typeof REPL_PROTOCOL_VERSION;
      type: "rpc_reply";
      turnId: string;
      callId: string;
      ok: true;
      result: unknown;
      receipt: BrokerCallReceipt;
    }
  | {
      v: typeof REPL_PROTOCOL_VERSION;
      type: "rpc_reply";
      turnId: string;
      callId: string;
      ok: false;
      error: { code: string; message: string };
      receipt: BrokerCallReceipt;
    }
  | {
      v: typeof REPL_PROTOCOL_VERSION;
      type: "shutdown";
    };

/**
 * Host/broker-owned turn-level mutation accounting computed BEFORE any receipt
 * truncation and accounting for in-flight RPCs at turn completion.
 */
export interface ReplTurnDispatchSummary {
  /** True ONLY when zero RPCs remained pending and every RPC in the turn was proven non-mutating before any truncation. */
  readonly noMutationDispatched: boolean;
  /** Number of RPCs still pending when the turn settled (0 when all RPCs settled). */
  readonly pendingRpcCount: number;
  /** True when the turn observed at least one pre-dispatch broker `ceremony_active` refusal (`dispatchCount === 0`, `reconciliationRequired !== true`). */
  readonly preDispatchCeremonyFence: boolean;
  /** True when any receipt from this turn was compacted or dropped due to output budget limits. */
  readonly receiptsTruncated: boolean;
}

export interface ReplTurnResult {
  readonly ok: boolean;
  readonly value?: unknown;
  readonly error?: { readonly code: string; readonly message: string };
  readonly output: string;
  readonly outputTruncated: boolean;
  readonly receipts: readonly BrokerCallReceipt[];
  readonly dispatchSummary?: ReplTurnDispatchSummary;
  readonly workerRespawned?: boolean;
}

/** Reject legacy per-digit or whole card tokens (`{{pan}}`, `{{pan:N}}`, `{{cvv}}`, `{{cvv:N}}`). */
export const FORBIDDEN_CARD_TOKEN_PATTERN = /\{\{\s*(?:pan|cvv)\s*(?::\s*\d+\s*)?\}\}/i;

export function containsForbiddenCardToken(value: unknown): boolean {
  if (typeof value === "string") return FORBIDDEN_CARD_TOKEN_PATTERN.test(value);
  if (Array.isArray(value)) return value.some((item) => containsForbiddenCardToken(item));
  if (value !== null && typeof value === "object") {
    return Object.values(value).some((item) => containsForbiddenCardToken(item));
  }
  return false;
}

export function truncateUtf8(
  input: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  const limit = Math.max(0, Math.floor(maxBytes));
  const buf = Buffer.from(input, "utf8");
  if (buf.byteLength <= limit) return { text: input, truncated: false };
  if (limit === 0) return { text: "", truncated: true };
  const suffix = "...[truncated]";
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  if (limit <= suffixBytes) {
    let slice = buf.subarray(0, limit).toString("utf8");
    while (slice.length > 0 && Buffer.byteLength(slice, "utf8") > limit) {
      slice = slice.slice(0, -1);
    }
    return { text: slice, truncated: true };
  }
  const budget = limit - suffixBytes;
  let prefix = buf.subarray(0, budget).toString("utf8");
  while (prefix.length > 0 && Buffer.byteLength(prefix, "utf8") > budget) {
    prefix = prefix.slice(0, -1);
  }
  return {
    text: prefix + suffix,
    truncated: true,
  };
}
