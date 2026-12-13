// Raw Chrome DevTools Protocol (CDP) client for Squirewright.
//
// Zero Patchright/Playwright imports. Enforces the Foil stealth protocol
// firewall: `Runtime.enable` and `Console.enable` are hard-rejected before
// any bytes hit the pipe or WebSocket.

import type { Readable, Writable } from "node:stream";
import WebSocket from "ws";

/** CDP methods permanently forbidden by the Foil stealth protocol firewall. */
export const FORBIDDEN_CDP_METHODS: ReadonlySet<string> = new Set([
  "Runtime.enable",
  "Console.enable",
]);

export class CdpForbiddenMethodError extends Error {
  readonly code = "cdp_forbidden_method" as const;
  readonly method: string;

  constructor(method: string) {
    super(`cdp_forbidden_method: "${method}" is forbidden by the Squirewright protocol firewall`);
    this.name = "CdpForbiddenMethodError";
    this.method = method;
  }
}

export class CdpProtocolError extends Error {
  readonly code: string;
  readonly method: string;
  readonly cdpCode?: number;

  constructor(method: string, message: string, cdpCode?: number) {
    super(`cdp_error (${method}): ${message}`);
    this.name = "CdpProtocolError";
    this.code = "cdp_error";
    this.method = method;
    if (cdpCode !== undefined) this.cdpCode = cdpCode;
  }
}

export class CdpTimeoutError extends Error {
  readonly code = "cdp_timeout" as const;
  readonly method: string;
  readonly timeoutMs: number;

  constructor(method: string, timeoutMs: number) {
    super(`cdp_timeout: "${method}" exceeded ${timeoutMs}ms`);
    this.name = "CdpTimeoutError";
    this.method = method;
    this.timeoutMs = timeoutMs;
  }
}

export class CdpAbortedError extends Error {
  readonly code = "cdp_aborted" as const;
  readonly method: string;

  constructor(method: string, reason?: unknown) {
    super(
      `cdp_aborted: "${method}" cancelled${reason instanceof Error ? `: ${reason.message}` : ""}`,
    );
    this.name = "CdpAbortedError";
    this.method = method;
  }
}

export interface CdpTransport {
  send(message: string): void;
  onMessage(handler: (message: string) => void): void;
  onClose(handler: (error?: Error) => void): void;
  close(): Promise<void>;
}

/**
 * NUL-delimited JSON-RPC transport over Chrome's `--remote-debugging-pipe`
 * (stdio FD 3 write / FD 4 read, zero localhost TCP port).
 */
export class PipeCdpTransport implements CdpTransport {
  private messageHandler: ((message: string) => void) | null = null;
  private closeHandler: ((error?: Error) => void) | null = null;
  private closed = false;
  private chunks: Buffer[] = [];
  private totalBytes = 0;

  constructor(
    private readonly pipeWrite: Writable,
    private readonly pipeRead: Readable,
  ) {
    this.pipeRead.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      this.onData(buf);
    });
    this.pipeRead.on("end", () => this.handleClose());
    this.pipeRead.on("close", () => this.handleClose());
    this.pipeRead.on("error", (err) => this.handleClose(err));
    this.pipeWrite.on("error", (err) => this.handleClose(err));
  }

  private onData(buf: Buffer): void {
    let start = 0;
    while (start < buf.length) {
      const nulIndex = buf.indexOf(0, start);
      if (nulIndex === -1) {
        const tail = buf.subarray(start);
        this.chunks.push(tail);
        this.totalBytes += tail.length;
        return;
      }
      const part = buf.subarray(start, nulIndex);
      let message: string;
      if (this.chunks.length === 0) {
        message = part.toString("utf8");
      } else {
        this.chunks.push(part);
        this.totalBytes += part.length;
        message = Buffer.concat(this.chunks, this.totalBytes).toString("utf8");
        this.chunks = [];
        this.totalBytes = 0;
      }
      if (message.length > 0) {
        this.messageHandler?.(message);
      }
      start = nulIndex + 1;
    }
  }

  private handleClose(error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.closeHandler?.(error);
  }

  send(message: string): void {
    if (this.closed) {
      throw new Error("cdp_transport_closed");
    }
    const payload = Buffer.byteLength(message, "utf8");
    const frame = Buffer.allocUnsafe(payload + 1);
    frame.write(message, 0, "utf8");
    frame[payload] = 0;
    this.pipeWrite.write(frame);
  }

  onMessage(handler: (message: string) => void): void {
    this.messageHandler = handler;
  }

  onClose(handler: (error?: Error) => void): void {
    this.closeHandler = handler;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      this.pipeWrite.end();
    } catch {
      // Ignore already-ended pipe.
    }
    try {
      this.pipeRead.destroy();
    } catch {
      // Ignore already-destroyed pipe.
    }
    this.closeHandler?.();
  }
}

/** WebSocket CDP transport using `ws` for remote Chrome attach. */
export class WebSocketCdpTransport implements CdpTransport {
  private messageHandler: ((message: string) => void) | null = null;
  private closeHandler: ((error?: Error) => void) | null = null;
  private closed = false;

  constructor(private readonly ws: WebSocket) {
    ws.on("message", (data) => {
      const text =
        typeof data === "string"
          ? data
          : Array.isArray(data)
            ? Buffer.concat(data).toString("utf8")
            : Buffer.from(data as ArrayBuffer).toString("utf8");
      this.messageHandler?.(text);
    });
    ws.on("close", () => this.handleClose());
    ws.on("error", (err) => this.handleClose(err instanceof Error ? err : new Error(String(err))));
  }

  private handleClose(error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.closeHandler?.(error);
  }

  send(message: string): void {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("cdp_transport_closed");
    }
    this.ws.send(message);
  }

  onMessage(handler: (message: string) => void): void {
    this.messageHandler = handler;
  }

  onClose(handler: (error?: Error) => void): void {
    this.closeHandler = handler;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await new Promise<void>((resolve) => {
      if (this.ws.readyState === WebSocket.CLOSED) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        try {
          this.ws.terminate();
        } catch {
          // Ignore.
        }
        resolve();
      }, 1_000);
      this.ws.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        this.ws.close();
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
    this.closeHandler?.();
  }
}

export async function connectWebSocketTransport(
  endpoint: string,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<WebSocketCdpTransport> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  let wsUrl = endpoint.trim();
  if (/^https?:\/\//i.test(wsUrl)) {
    const versionUrl = new URL("/json/version", wsUrl).toString();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("cdp_connect_timeout")), timeoutMs);
    const onExternalAbort = (): void => controller.abort(options.signal?.reason);
    options.signal?.addEventListener("abort", onExternalAbort, { once: true });
    try {
      const response = await fetch(versionUrl, { signal: controller.signal });
      if (!response.ok) {
        throw new Error(`cdp_discovery_failed: HTTP ${response.status} from ${versionUrl}`);
      }
      const data = (await response.json()) as { webSocketDebuggerUrl?: unknown };
      if (typeof data.webSocketDebuggerUrl !== "string" || data.webSocketDebuggerUrl.length === 0) {
        throw new Error(`cdp_discovery_failed: missing webSocketDebuggerUrl at ${versionUrl}`);
      }
      wsUrl = data.webSocketDebuggerUrl;
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onExternalAbort);
    }
  }

  return await new Promise<WebSocketCdpTransport>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new CdpAbortedError("ws.connect", options.signal.reason));
      return;
    }
    const ws = new WebSocket(wsUrl, {
      perMessageDeflate: false,
      maxPayload: 256 * 1024 * 1024,
    });
    let settled = false;
    const cleanup = (): void => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        ws.terminate();
      } catch {
        // Ignore.
      }
      reject(new CdpAbortedError("ws.connect", options.signal?.reason));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        ws.terminate();
      } catch {
        // Ignore.
      }
      reject(new CdpTimeoutError("ws.connect", timeoutMs));
    }, timeoutMs);

    options.signal?.addEventListener("abort", onAbort, { once: true });

    ws.once("open", () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(new WebSocketCdpTransport(ws));
    });
    ws.once("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    });
  });
}

export interface CdpSendOptions {
  sessionId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type CdpEventHandler = (params: Record<string, unknown>, sessionId?: string) => void;

interface PendingRequest {
  method: string;
  resolve: (result: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
}

export interface IsolatedWorldEvalOptions {
  sessionId: string;
  frameId: string;
  expression: string;
  worldName?: string;
  objectGroup?: string;
  awaitPromise?: boolean;
  returnByValue?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface RawCdpClientOptions {
  defaultTimeoutMs?: number;
}

/**
 * Multiplexed flat-session raw CDP JSON-RPC client with hard protocol firewall.
 */
export class RawCdpClient {
  private nextId = 1;
  private closed = false;
  private readonly defaultTimeoutMs: number;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly eventListeners = new Map<string, Set<CdpEventHandler>>();
  private readonly anyListeners = new Set<
    (method: string, params: Record<string, unknown>, sessionId?: string) => void
  >();
  private readonly closeListeners = new Set<(error?: Error) => void>();

  constructor(
    private readonly transport: CdpTransport,
    options: RawCdpClientOptions = {},
  ) {
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 15_000;
    this.transport.onMessage((raw) => this.handleMessage(raw));
    this.transport.onClose((err) => this.handleTransportClose(err));
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private handleMessage(raw: string): void {
    let parsed: {
      id?: number;
      result?: Record<string, unknown>;
      error?: { code?: number; message?: string; data?: string };
      method?: string;
      params?: Record<string, unknown>;
      sessionId?: string;
    };
    try {
      parsed = JSON.parse(raw) as typeof parsed;
    } catch {
      return;
    }

    if (typeof parsed.id === "number") {
      const entry = this.pending.get(parsed.id);
      if (entry === undefined) return;
      this.pending.delete(parsed.id);
      entry.cleanup();
      if (parsed.error !== undefined) {
        const detail = parsed.error.data
          ? `${parsed.error.message ?? "unknown"} (${parsed.error.data})`
          : (parsed.error.message ?? "unknown");
        entry.reject(new CdpProtocolError(entry.method, detail, parsed.error.code));
      } else {
        entry.resolve(parsed.result ?? {});
      }
      return;
    }

    if (typeof parsed.method === "string") {
      const params = parsed.params ?? {};
      const listeners = this.eventListeners.get(parsed.method);
      if (listeners !== undefined) {
        for (const handler of [...listeners]) {
          try {
            handler(params, parsed.sessionId);
          } catch {
            // Event handler failures must not tear down the CDP read loop.
          }
        }
      }
      for (const handler of [...this.anyListeners]) {
        try {
          handler(parsed.method, params, parsed.sessionId);
        } catch {
          // Ignore.
        }
      }
    }
  }

  private handleTransportClose(error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    const closeErr = error ?? new Error("cdp_transport_closed");
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      entry.cleanup();
      entry.reject(closeErr);
    }
    for (const listener of [...this.closeListeners]) {
      try {
        listener(error);
      } catch {
        // Ignore.
      }
    }
  }

  /**
   * Send a CDP command.
   *
   * Hard protocol firewall: rejects `Runtime.enable` and `Console.enable`
   * immediately with `CdpForbiddenMethodError` (`cdp_forbidden_method`) before
   * writing a single byte to the transport.
   */
  send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    options: CdpSendOptions = {},
  ): Promise<T> {
    if (FORBIDDEN_CDP_METHODS.has(method)) {
      return Promise.reject(new CdpForbiddenMethodError(method));
    }
    if (this.closed) {
      return Promise.reject(new Error("cdp_transport_closed"));
    }
    if (options.signal?.aborted) {
      return Promise.reject(new CdpAbortedError(method, options.signal.reason));
    }

    const id = this.nextId++;
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const payload: Record<string, unknown> = { id, method };
    if (params !== undefined) payload.params = params;
    if (options.sessionId !== undefined) payload.sessionId = options.sessionId;

    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = (): void => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        cleanup();
        reject(new CdpAbortedError(method, options.signal?.reason));
      };
      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        options.signal?.removeEventListener("abort", onAbort);
      };

      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          if (!this.pending.has(id)) return;
          this.pending.delete(id);
          cleanup();
          reject(new CdpTimeoutError(method, timeoutMs));
        }, timeoutMs);
      }

      options.signal?.addEventListener("abort", onAbort, { once: true });

      this.pending.set(id, {
        method,
        resolve: resolve as (result: Record<string, unknown>) => void,
        reject,
        cleanup,
      });

      try {
        this.transport.send(JSON.stringify(payload));
      } catch (err) {
        this.pending.delete(id);
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** Enable flattened auto-attach for pages and OOPIFs (zero `Runtime.enable`). */
  async enableFlatAutoAttach(
    sessionId?: string,
    options: { timeoutMs?: number; signal?: AbortSignal; waitForDebuggerOnStart?: boolean } = {},
  ): Promise<void> {
    await this.send(
      "Target.setAutoAttach",
      {
        autoAttach: true,
        waitForDebuggerOnStart: options.waitForDebuggerOnStart === true,
        flatten: true,
      },
      {
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      },
    );
  }

  /**
   * Evaluate JavaScript in an ephemeral isolated world via
   * `Page.createIsolatedWorld` + `Runtime.evaluate`, releasing any remote
   * object group in `finally`. Never sends `Runtime.enable`.
   */
  async evaluateInIsolatedWorld<T = unknown>(options: IsolatedWorldEvalOptions): Promise<T> {
    const worldName = options.worldName ?? "squirewright-isolated";
    const objectGroup = options.objectGroup ?? `sw-og-${this.nextId}`;
    const sendOpts: CdpSendOptions = {
      sessionId: options.sessionId,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    };

    const world = await this.send<{ executionContextId: number }>(
      "Page.createIsolatedWorld",
      {
        frameId: options.frameId,
        worldName,
        grantUniveralAccess: false,
      },
      sendOpts,
    );

    try {
      const evaluated = await this.send<{
        result?: { type?: string; value?: unknown; description?: string; objectId?: string };
        exceptionDetails?: { text?: string; exception?: { description?: string } };
      }>(
        "Runtime.evaluate",
        {
          contextId: world.executionContextId,
          expression: options.expression,
          returnByValue: options.returnByValue ?? true,
          awaitPromise: options.awaitPromise ?? true,
          objectGroup,
        },
        sendOpts,
      );
      if (evaluated.exceptionDetails !== undefined) {
        const msg =
          evaluated.exceptionDetails.exception?.description ??
          evaluated.exceptionDetails.text ??
          "isolated_world_eval_exception";
        throw new Error(msg);
      }
      return evaluated.result?.value as T;
    } finally {
      await this.send(
        "Runtime.releaseObjectGroup",
        { objectGroup },
        {
          sessionId: options.sessionId,
          timeoutMs: 2_000,
        },
      ).catch(() => undefined);
    }
  }

  onEvent(method: string, handler: CdpEventHandler): () => void {
    let set = this.eventListeners.get(method);
    if (set === undefined) {
      set = new Set();
      this.eventListeners.set(method, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
      if (set !== undefined && set.size === 0) {
        this.eventListeners.delete(method);
      }
    };
  }

  onAnyEvent(
    handler: (method: string, params: Record<string, unknown>, sessionId?: string) => void,
  ): () => void {
    this.anyListeners.add(handler);
    return () => {
      this.anyListeners.delete(handler);
    };
  }

  onClose(handler: (error?: Error) => void): () => void {
    this.closeListeners.add(handler);
    return () => {
      this.closeListeners.delete(handler);
    };
  }

  waitForEvent(
    method: string,
    predicate: (params: Record<string, unknown>, sessionId?: string) => boolean = () => true,
    options: { sessionId?: string; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<{ params: Record<string, unknown>; sessionId?: string }> {
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    return new Promise((resolve, reject) => {
      if (this.closed) {
        reject(new Error("cdp_transport_closed"));
        return;
      }
      if (options.signal?.aborted) {
        reject(new CdpAbortedError(`waitForEvent(${method})`, options.signal.reason));
        return;
      }

      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = (): void => {
        offEvent();
        offClose();
        if (timer !== undefined) clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = (): void => {
        cleanup();
        reject(new CdpAbortedError(`waitForEvent(${method})`, options.signal?.reason));
      };
      const offClose = this.onClose((err) => {
        cleanup();
        reject(err ?? new Error("cdp_transport_closed"));
      });
      const offEvent = this.onEvent(method, (params, sessionId) => {
        if (options.sessionId !== undefined && sessionId !== options.sessionId) return;
        if (!predicate(params, sessionId)) return;
        cleanup();
        resolve({
          params,
          ...(sessionId !== undefined ? { sessionId } : {}),
        });
      });

      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          cleanup();
          reject(new CdpTimeoutError(`waitForEvent(${method})`, timeoutMs));
        }, timeoutMs);
      }
      options.signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    await this.transport.close();
  }
}
