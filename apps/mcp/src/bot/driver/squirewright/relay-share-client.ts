// Outbound WebSocket live-share relay client (`wss://live.trustysquire.ai/v1/share/relay`).
//
// Connects outbound from any broker host (behind any NAT, zero `cloudflared`
// binary, zero ephemeral `*.trycloudflare.com` DNS lag) to the first-party
// `apps/api` `ShareRelay` and adapts relay messages to the exact
// `RegisteredShareHandle` + `WebSocket` viewer interface `LiveShareSession`
// consumes.
//
// If the broker<->relay WebSocket drops BEFORE the relay signals ticket
// redemption (`ticket_redeemed` / `viewer_open`), automatically reconnects with
// bounded backoff, rotates to the new ticket URL, and invokes
// `onTunnelRecovered(newUrl)` so `/c/<code>` and `/t/<attemptId>` stay updated.

import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import { WebSocket, type RawData } from "ws";

export const DEFAULT_PRODUCTION_SHARE_RELAY_ORIGIN = "https://live.trustysquire.ai";
export const RELAY_SETUP_CODE_HEADER = "x-setup-code";
export const RELAY_HANDOFF_CAPABILITY_HEADER = "x-handoff-capability";

const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_RECONNECT_BASE_DELAY_MS = 250;
const DEFAULT_RECONNECT_MAX_ATTEMPTS = 5;
const DEFAULT_PING_INTERVAL_MS = 20_000;
const DEFAULT_MAX_BROKER_FRAME_BUFFERED_BYTES = 1_000_000;
const DEFAULT_MAX_BROKER_HARD_BUFFERED_BYTES = 4 * 1024 * 1024;
const MAX_RELAY_WS_PAYLOAD_BYTES = 20 * 1024 * 1024;

// All production Trusty Squire API origins (including the CLI/SDK default
// `trusty-squire-api.fly.dev`) map to the dedicated `live.trustysquire.ai`
// relay host.
const PRODUCTION_API_HOSTS = new Set([
  "trusty-squire-api.fly.dev",
  "api.trustysquire.ai",
  "trustysquire.ai",
  "live.trustysquire.ai",
]);

export type ShareRelayAuth =
  | {
      readonly kind: "ceremony";
      readonly setupCode: string;
      readonly handoffCapability: string;
      readonly apiBase?: string;
    }
  | {
      readonly kind: "session";
      readonly agentSessionToken?: string;
      readonly machineToken?: string;
      readonly apiBase?: string;
    };

export interface RelayClientTuningOptions {
  readonly connectTimeoutMs?: number;
  readonly reconnectBaseDelayMs?: number;
  readonly reconnectMaxAttempts?: number;
  readonly pingIntervalMs?: number;
  readonly maxBrokerFrameBufferedBytes?: number;
  readonly maxBrokerHardBufferedBytes?: number;
  /** Test seam for observing or intercepting the outbound WebSocket target URL. */
  readonly createWebSocket?: (
    url: string,
    opts: { headers: Record<string, string>; maxPayload: number },
  ) => WebSocket;
}

export interface RelayShareRegistrationOptions extends RelayClientTuningOptions {
  readonly relayUrl: string;
  readonly auth: ShareRelayAuth;
  readonly handoffBaseUrl?: string;
  readonly ttlMs?: number;
  readonly validateHandoffUrl: (candidate: string, handoffBaseUrl: string | undefined) => string | null;
  readonly onViewerConnected: (ws: WebSocket, req: IncomingMessage) => void;
  readonly onTunnelRecovered?: (newUrl: string) => void;
  readonly onTunnelDied?: () => void;
  readonly signal?: AbortSignal;
}

export interface RelayRegisteredShareHandle {
  readonly token: string;
  readonly basePath: string;
  readonly url: string;
  publishHandoff(handoffUrl: string): boolean;
  unregister(): void;
}

/**
 * Resolve the HTTP(S)/WS(S) base origin for the first-party share relay:
 * 1. Explicit `TRUSTY_SQUIRE_SHARE_RELAY_URL` env override.
 * 2. Production API (`trusty-squire-api.fly.dev`, `api.trustysquire.ai`,
 *    `trustysquire.ai`, `live.trustysquire.ai`, or unset) -> `https://live.trustysquire.ai`.
 * 3. Custom / local `apiBase` (`routeApiBase` or `TRUSTY_SQUIRE_API_BASE` / `TRUSTY_SQUIRE_API_URL`) -> that origin.
 */
export function resolveShareRelayUrl(
  env: NodeJS.ProcessEnv = process.env,
  routeApiBase?: string,
): string {
  const explicit = env.TRUSTY_SQUIRE_SHARE_RELAY_URL?.trim();
  if (explicit !== undefined && explicit.length > 0) {
    return explicit.replace(/\/+$/, "");
  }
  const effectiveApiBase = (
    routeApiBase ??
    env.TRUSTY_SQUIRE_API_BASE ??
    env.TRUSTY_SQUIRE_API_URL ??
    ""
  ).trim();
  if (effectiveApiBase.length === 0) {
    return DEFAULT_PRODUCTION_SHARE_RELAY_ORIGIN;
  }
  try {
    const parsed = new URL(effectiveApiBase);
    if (PRODUCTION_API_HOSTS.has(parsed.hostname.toLowerCase())) {
      return DEFAULT_PRODUCTION_SHARE_RELAY_ORIGIN;
    }
    return parsed.origin;
  } catch {
    return DEFAULT_PRODUCTION_SHARE_RELAY_ORIGIN;
  }
}

export function toRelayWebSocketUrl(relayBaseOrWsUrl: string): string {
  const parsed = new URL(relayBaseOrWsUrl.trim());
  if (parsed.protocol === "https:") {
    parsed.protocol = "wss:";
  } else if (parsed.protocol === "http:") {
    parsed.protocol = "ws:";
  } else if (parsed.protocol !== "wss:" && parsed.protocol !== "ws:") {
    throw new Error(`Unsupported share relay protocol: ${parsed.protocol}`);
  }
  if (
    parsed.pathname === "" ||
    parsed.pathname === "/" ||
    !parsed.pathname.endsWith("/v1/share/relay")
  ) {
    parsed.pathname = "/v1/share/relay";
  }
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

function buildRelayAuthHeaders(auth: ShareRelayAuth): Record<string, string> {
  if (auth.kind === "ceremony") {
    const setupCode = auth.setupCode.trim();
    const handoffCapability = auth.handoffCapability.trim();
    if (setupCode.length === 0 || handoffCapability.length === 0) {
      throw new Error("share_relay_auth_required: missing ceremony setup code or capability");
    }
    return {
      [RELAY_SETUP_CODE_HEADER]: setupCode,
      [RELAY_HANDOFF_CAPABILITY_HEADER]: handoffCapability,
    };
  }
  const headers: Record<string, string> = {};
  const agentToken = auth.agentSessionToken?.trim();
  const machineToken = auth.machineToken?.trim();
  if (agentToken !== undefined && agentToken.length > 0) {
    headers.authorization = `Bearer ${agentToken}`;
  }
  if (machineToken !== undefined && machineToken.length > 0) {
    headers["x-machine-token"] = machineToken;
  }
  if (Object.keys(headers).length === 0) {
    throw new Error("share_relay_auth_required: missing agent session token or machine token");
  }
  return headers;
}

function rawDataToUtf8(data: RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
}

function dataArgToUtf8(data: unknown): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  }
  return String(data);
}

function isDroppableFramePayload(data: string): boolean {
  if (!data.includes('"frame"')) return false;
  if (/^\s*\{\s*"type"\s*:\s*"frame"\b/.test(data)) return true;
  try {
    const parsed = JSON.parse(data) as { type?: unknown };
    return parsed?.type === "frame";
  } catch {
    return false;
  }
}

/**
 * Adapts a relayed viewer connection (`connId` over the broker's outbound
 * relay WebSocket) into the `ws.WebSocket` surface `LiveShareSession` expects.
 */
class RelayViewerSocketAdapter extends EventEmitter {
  readyState: number = WebSocket.OPEN;

  constructor(
    readonly connId: string,
    private readonly getBufferedAmount: () => number,
    private readonly maxFrameBufferedBytes: number,
    private readonly maxHardBufferedBytes: number,
    private readonly sendToViewer: (connId: string, data: string) => void,
    private readonly closeViewerOnRelay: (connId: string, code: number, reason: string) => void,
  ) {
    super();
  }

  get bufferedAmount(): number {
    return this.readyState === WebSocket.OPEN ? this.getBufferedAmount() : 0;
  }

  send(data: unknown, cb?: (err?: Error) => void): void {
    if (this.readyState !== WebSocket.OPEN) {
      cb?.(new Error("WebSocket is not open"));
      return;
    }
    const text = dataArgToUtf8(data);
    const buffered = this.getBufferedAmount();
    if (buffered >= this.maxFrameBufferedBytes && isDroppableFramePayload(text)) {
      cb?.();
      return;
    }
    if (buffered + Buffer.byteLength(text, "utf8") > this.maxHardBufferedBytes) {
      cb?.(new Error("share_relay_backpressure"));
      return;
    }
    try {
      this.sendToViewer(this.connId, text);
      cb?.();
    } catch (err) {
      cb?.(err instanceof Error ? err : new Error(String(err)));
    }
  }

  close(code = 1000, reason?: string | Buffer): void {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    const reasonText =
      typeof reason === "string" ? reason : Buffer.isBuffer(reason) ? reason.toString("utf8") : "";
    this.closeViewerOnRelay(this.connId, code, reasonText);
    this.emit("close", code, Buffer.from(reasonText, "utf8"));
  }

  terminate(): void {
    this.close(1006, "");
  }

  /** Deliver a frame from the relay server to `LiveShareSession`. */
  deliverMessage(data: string): void {
    if (this.readyState !== WebSocket.OPEN) return;
    this.emit("message", Buffer.from(data, "utf8"), false);
  }

  /** Deliver a remote viewer close from the relay server without echoing `close_viewer`. */
  deliverClose(code: number, reason: string): void {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.emit("close", code, Buffer.from(reason, "utf8"));
  }
}

class RelayUpgradeRejectedError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = "RelayUpgradeRejectedError";
  }
}

interface ConnectedRelayLeg {
  readonly ws: WebSocket;
  readonly ticket: string;
  readonly url: string;
}

async function connectAndRegisterLeg(params: {
  wsUrl: string;
  headers: Record<string, string>;
  handoffBaseUrl?: string;
  ttlMs?: number;
  connectTimeoutMs: number;
  signal?: AbortSignal;
  createWebSocket?: RelayClientTuningOptions["createWebSocket"];
}): Promise<ConnectedRelayLeg> {
  if (params.signal?.aborted) {
    throw params.signal.reason ?? new Error("share_aborted");
  }

  return await new Promise<ConnectedRelayLeg>((resolve, reject) => {
    let settled = false;
    const ws =
      params.createWebSocket !== undefined
        ? params.createWebSocket(params.wsUrl, {
            headers: params.headers,
            maxPayload: MAX_RELAY_WS_PAYLOAD_BYTES,
          })
        : new WebSocket(params.wsUrl, {
            headers: params.headers,
            maxPayload: MAX_RELAY_WS_PAYLOAD_BYTES,
          });

    const cleanup = (): void => {
      clearTimeout(timer);
      params.signal?.removeEventListener("abort", onAbort);
      ws.off("open", onOpen);
      ws.off("message", onMessage);
      ws.off("unexpected-response", onUnexpectedResponse);
      ws.off("error", onError);
      ws.off("close", onClose);
    };

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        ws.terminate();
      } catch {
        // Ignore.
      }
      reject(err);
    };

    const onAbort = (): void => {
      const reason = params.signal?.reason;
      fail(reason instanceof Error ? reason : new Error(String(reason ?? "share_aborted")));
    };

    const timer = setTimeout(() => {
      fail(new Error(`share_relay_connect_timeout (${params.connectTimeoutMs}ms)`));
    }, params.connectTimeoutMs);
    timer.unref();
    params.signal?.addEventListener("abort", onAbort, { once: true });

    const onUnexpectedResponse = (
      _req: IncomingMessage,
      res: IncomingMessage,
    ): void => {
      const status = res.statusCode ?? 0;
      res.resume();
      fail(
        new RelayUpgradeRejectedError(
          status,
          `share_relay_rejected (HTTP ${status})`,
        ),
      );
    };

    const onError = (err: Error): void => {
      fail(err);
    };

    const onClose = (code: number, reasonBuf: Buffer): void => {
      const reason = reasonBuf.toString("utf8");
      fail(
        new Error(
          `share_relay_closed_before_ready (code ${code}${reason.length > 0 ? `: ${reason}` : ""})`,
        ),
      );
    };

    const onOpen = (): void => {
      try {
        // Send only structured registration metadata; the relay renders the
        // shipped `share.html` viewer template server-side.
        ws.send(
          JSON.stringify({
            relay: "register",
            ...(params.handoffBaseUrl !== undefined
              ? { handoffBaseUrl: params.handoffBaseUrl }
              : {}),
            ...(params.ttlMs !== undefined ? { ttlMs: params.ttlMs } : {}),
          }),
        );
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    };

    const onMessage = (raw: RawData): void => {
      let msg: Record<string, unknown>;
      try {
        const parsed = JSON.parse(rawDataToUtf8(raw));
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          return;
        }
        msg = parsed as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg.relay === "error") {
        const detail = typeof msg.error === "string" ? msg.error : "relay_register_failed";
        fail(new RelayUpgradeRejectedError(400, `share_relay_error: ${detail}`));
        return;
      }
      if (
        msg.relay === "ready" &&
        typeof msg.ticket === "string" &&
        msg.ticket.length > 0 &&
        typeof msg.url === "string" &&
        msg.url.length > 0
      ) {
        settled = true;
        cleanup();
        resolve({ ws, ticket: msg.ticket, url: msg.url });
      }
    };

    ws.once("open", onOpen);
    ws.on("message", onMessage);
    ws.once("unexpected-response", onUnexpectedResponse);
    ws.once("error", onError);
    ws.once("close", onClose);
  });
}

function isNonRetryableRelayError(error: unknown): boolean {
  if (error instanceof RelayUpgradeRejectedError) {
    return (
      error.statusCode === 400 ||
      error.statusCode === 401 ||
      error.statusCode === 403 ||
      error.statusCode === 410
    );
  }
  return false;
}

/**
 * Open an outbound WebSocket share registration against `apps/api`'s
 * `ShareRelay` and return a `RegisteredShareHandle` compatible with
 * `ShareGateway` and `LiveShareSession`.
 */
export async function openRelayShareSession(
  opts: RelayShareRegistrationOptions,
): Promise<RelayRegisteredShareHandle> {
  const wsUrl = toRelayWebSocketUrl(opts.relayUrl);
  const headers = buildRelayAuthHeaders(opts.auth);
  const connectTimeoutMs = Math.max(200, opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS);
  const reconnectBaseDelayMs = Math.max(
    10,
    opts.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_DELAY_MS,
  );
  const reconnectMaxAttempts = Math.max(
    0,
    opts.reconnectMaxAttempts ?? DEFAULT_RECONNECT_MAX_ATTEMPTS,
  );
  const pingIntervalMs = Math.max(0, opts.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS);
  const maxBrokerFrameBufferedBytes = Math.max(
    1,
    opts.maxBrokerFrameBufferedBytes ?? DEFAULT_MAX_BROKER_FRAME_BUFFERED_BYTES,
  );
  const maxBrokerHardBufferedBytes = Math.max(
    maxBrokerFrameBufferedBytes,
    opts.maxBrokerHardBufferedBytes ?? DEFAULT_MAX_BROKER_HARD_BUFFERED_BYTES,
  );

  const initial = await connectAndRegisterLeg({
    wsUrl,
    headers,
    ...(opts.handoffBaseUrl !== undefined ? { handoffBaseUrl: opts.handoffBaseUrl } : {}),
    ...(opts.ttlMs !== undefined ? { ttlMs: opts.ttlMs } : {}),
    connectTimeoutMs,
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    ...(opts.createWebSocket !== undefined ? { createWebSocket: opts.createWebSocket } : {}),
  });

  let activeWs: WebSocket | null = initial.ws;
  let brokerPendingSendBytes = 0;
  let currentTicket = initial.ticket;
  let currentUrl = initial.url;
  // Set on EITHER `ticket_redeemed` (first GET /s/:ticket/) OR `viewer_open`
  // so a relay drop after GET redemption and before viewer WS upgrade never
  // rotates the already-redeemed share URL.
  let ticketRedeemed = false;
  let activeViewer: RelayViewerSocketAdapter | null = null;
  let pendingHandoffUrl: string | null = null;
  let unregistered = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  const reconnectAbort = new AbortController();

  const clearTimers = (): void => {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (pingTimer !== null) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
  };

  const sendBrokerJson = (payload: Record<string, unknown>): void => {
    const ws = activeWs;
    if (ws === null || ws.readyState !== WebSocket.OPEN) return;
    const wire = JSON.stringify(payload);
    const wireBytes = Buffer.byteLength(wire, "utf8");
    brokerPendingSendBytes += wireBytes;
    try {
      ws.send(wire, () => {
        brokerPendingSendBytes = Math.max(0, brokerPendingSendBytes - wireBytes);
      });
    } catch {
      brokerPendingSendBytes = Math.max(0, brokerPendingSendBytes - wireBytes);
      // Ignore send errors on closing socket.
    }
  };

  const startKeepalive = (ws: WebSocket): void => {
    if (pingTimer !== null) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    if (pingIntervalMs === 0) return;
    let alive = true;
    ws.on("pong", () => {
      alive = true;
    });
    pingTimer = setInterval(() => {
      if (activeWs !== ws || ws.readyState !== WebSocket.OPEN) return;
      if (!alive) {
        ws.terminate();
        return;
      }
      alive = false;
      try {
        ws.ping();
      } catch {
        ws.terminate();
      }
    }, pingIntervalMs);
    pingTimer.unref();
  };

  const attemptReconnect = async (): Promise<void> => {
    for (let attempt = 1; attempt <= reconnectMaxAttempts; attempt += 1) {
      if (unregistered || ticketRedeemed) return;
      const delayMs = reconnectBaseDelayMs * Math.pow(2, attempt - 1);
      await new Promise<void>((resolve) => {
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          resolve();
        }, delayMs);
        reconnectTimer.unref();
      });
      if (unregistered || ticketRedeemed) return;
      try {
        const nextLeg = await connectAndRegisterLeg({
          wsUrl,
          headers,
          ...(opts.handoffBaseUrl !== undefined ? { handoffBaseUrl: opts.handoffBaseUrl } : {}),
          ...(opts.ttlMs !== undefined ? { ttlMs: opts.ttlMs } : {}),
          connectTimeoutMs,
          signal: reconnectAbort.signal,
          ...(opts.createWebSocket !== undefined ? { createWebSocket: opts.createWebSocket } : {}),
        });
        if (unregistered || ticketRedeemed) {
          try {
            nextLeg.ws.close(1000, "share_stopped");
          } catch {
            nextLeg.ws.terminate();
          }
          return;
        }
        activeWs = nextLeg.ws;
        brokerPendingSendBytes = 0;
        currentTicket = nextLeg.ticket;
        currentUrl = nextLeg.url;
        bindBrokerSocket(nextLeg.ws);
        if (pendingHandoffUrl !== null) {
          sendBrokerJson({ relay: "publish_handoff", url: pendingHandoffUrl });
        }
        opts.onTunnelRecovered?.(currentUrl);
        return;
      } catch (err) {
        if (unregistered) return;
        if (isNonRetryableRelayError(err)) {
          break;
        }
      }
    }
    if (!unregistered) {
      opts.onTunnelDied?.();
    }
  };

  const bindBrokerSocket = (ws: WebSocket): void => {
    startKeepalive(ws);
    ws.on("error", () => undefined);

    ws.on("message", (raw) => {
      if (unregistered || activeWs !== ws) return;
      let msg: Record<string, unknown>;
      try {
        const parsed = JSON.parse(rawDataToUtf8(raw));
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          return;
        }
        msg = parsed as Record<string, unknown>;
      } catch {
        return;
      }

      const kind = msg.relay;
      if (kind === "ticket_redeemed") {
        ticketRedeemed = true;
        return;
      }

      if (kind === "viewer_open" && typeof msg.connId === "string" && msg.connId.length > 0) {
        ticketRedeemed = true;
        const prior = activeViewer;
        if (prior !== null) {
          activeViewer = null;
          prior.deliverClose(4000, "replaced_by_reconnect");
        }
        const adapter = new RelayViewerSocketAdapter(
          msg.connId,
          () => Math.max(activeWs?.bufferedAmount ?? 0, brokerPendingSendBytes),
          maxBrokerFrameBufferedBytes,
          maxBrokerHardBufferedBytes,
          (connId, data) => {
            sendBrokerJson({ relay: "to_viewer", connId, data });
          },
          (connId, code, reason) => {
            if (activeViewer === adapter) {
              activeViewer = null;
            }
            sendBrokerJson({ relay: "close_viewer", connId, code, reason });
          },
        );
        activeViewer = adapter;
        const viewerUrl =
          typeof msg.url === "string" && msg.url.length > 0
            ? msg.url
            : `/s/${currentTicket}/stream`;
        const syntheticReq = {
          url: viewerUrl,
          headers: {},
        } as IncomingMessage;
        opts.onViewerConnected(adapter as unknown as WebSocket, syntheticReq);
        return;
      }

      if (
        kind === "from_viewer" &&
        typeof msg.connId === "string" &&
        typeof msg.data === "string"
      ) {
        if (activeViewer !== null && activeViewer.connId === msg.connId) {
          activeViewer.deliverMessage(msg.data);
        }
        return;
      }

      if (kind === "viewer_close" && typeof msg.connId === "string") {
        if (activeViewer !== null && activeViewer.connId === msg.connId) {
          const closing = activeViewer;
          activeViewer = null;
          const code = typeof msg.code === "number" ? msg.code : 1000;
          const reason = typeof msg.reason === "string" ? msg.reason : "";
          closing.deliverClose(code, reason);
        }
      }
    });

    ws.once("close", () => {
      if (activeWs !== ws) return;
      activeWs = null;
      if (pingTimer !== null) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      if (unregistered) return;

      if (!ticketRedeemed && reconnectMaxAttempts > 0) {
        void attemptReconnect();
        return;
      }

      const viewer = activeViewer;
      activeViewer = null;
      if (viewer !== null) {
        viewer.deliverClose(1006, "relay_disconnected");
      }
      opts.onTunnelDied?.();
    });
  };

  bindBrokerSocket(initial.ws);

  return {
    get token() {
      return currentTicket;
    },
    get basePath() {
      return `/s/${currentTicket}/`;
    },
    get url() {
      return currentUrl;
    },
    publishHandoff(handoffUrl: string): boolean {
      const validated = opts.validateHandoffUrl(handoffUrl, opts.handoffBaseUrl);
      if (validated === null) return false;
      pendingHandoffUrl = validated;
      sendBrokerJson({ relay: "publish_handoff", url: validated });
      return true;
    },
    unregister(): void {
      if (unregistered) return;
      unregistered = true;
      reconnectAbort.abort(new Error("share_unregistered"));
      clearTimers();
      const viewer = activeViewer;
      activeViewer = null;
      if (viewer !== null) {
        viewer.deliverClose(1000, "share_stopped");
      }
      const ws = activeWs;
      activeWs = null;
      if (ws !== null) {
        try {
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close(1000, "share_stopped");
          }
        } catch {
          ws.terminate();
        }
      }
    },
  };
}
