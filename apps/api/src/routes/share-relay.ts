// First-party WebSocket live-share relay (`https://live.trustysquire.ai`).
//
// Eliminates ephemeral `*.trycloudflare.com` quick tunnels by letting any
// remote broker (behind any NAT, zero `cloudflared` binary) open an outbound
// WebSocket to `WSS /v1/share/relay`. Viewers connect strictly on first-party
// `*.trustysquire.ai` via:
//   - HEAD /s/:ticket, HEAD /s/:ticket/    -> 405 Method Not Allowed (anti-previewer)
//   - GET  /s/:ticket                      -> 302 redirect to /s/:ticket/ before redemption
//   - GET  /s/:ticket/                     -> single-use ticket -> HttpOnly SameSite=Strict cookie swap
//   - GET  /s/:ticket/handoff              -> cookie-authenticated single-use 302 to published /install/channels
//   - WSS  /s/:ticket/stream               -> strict Origin + cookie check, single controlling viewer
//
// Security invariants:
// - The relay serves ONLY the shipped `share.html` viewer template with
//   validated trusted `handoffBaseUrl` metadata — never broker-supplied HTML.
// - Session capacity is reserved at broker upgrade (bounding pending
//   unregistered sockets too) and released on every exit path.
// - Outbound send buffers are bounded on both viewer and broker legs so
//   stalled consumers cannot accumulate unbounded memory.
// - In multi-machine Fly deployments (`FLY_MACHINE_ID`), tickets are prefixed
//   with `<flyMachineId>.<random>` and non-owning instances reply with
//   `fly-replay: instance=<ownerId>` on HTTP and WebSocket upgrades.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { hashToken } from "../auth/agent.js";
import type { ApiDeps } from "../services/deps.js";
import { isMachineToken } from "../services/machine-tokens.js";
import { TAKEOVER_MAX_TTL_MS } from "./human-takeover.js";
import { HANDOFF_CAPABILITY_HEADER } from "./mcp-install.js";

export const SHARE_SESSION_COOKIE_NAME = "ts_share_session";
export const SETUP_CODE_HEADER = "x-setup-code";
export const DEFAULT_PRODUCTION_RELAY_ORIGIN = "https://live.trustysquire.ai";
export const MAX_RELAY_WS_PAYLOAD_BYTES = 20 * 1024 * 1024;
export const DEFAULT_MAX_VIEWER_FRAME_BUFFERED_BYTES = 1_000_000;
export const DEFAULT_MAX_VIEWER_HARD_BUFFERED_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_BROKER_BUFFERED_BYTES = 4 * 1024 * 1024;

const DEFAULT_MAX_CONCURRENT_SESSIONS = 500;
const DEFAULT_MAX_SESSIONS_PER_PRINCIPAL = 10;
const DEFAULT_SESSION_TTL_MS = 15 * 60 * 1000;
const DEFAULT_REGISTER_TIMEOUT_MS = 10_000;
const DEFAULT_PING_INTERVAL_MS = 20_000;
const DEFAULT_CLOSE_HANDSHAKE_TIMEOUT_MS = 2_000;

const FLY_MACHINE_ID_RE = /^[0-9a-f]{14}$/;
const RELAY_TICKET_RE = /^(?:([0-9a-f]{14})\.)?[A-Za-z0-9_-]{16,128}$/;
const STREAM_PATH_RE = /^\/s\/((?:[0-9a-f]{14}\.)?[A-Za-z0-9_-]{16,128})\/stream$/;
const TRUSTYSQUIRE_HOST_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*trustysquire\.ai$/;

const SHIPPED_VIEWER_HTML_TEMPLATE = readFileSync(
  new URL("../../../mcp/assets/operate/share.html", import.meta.url),
  "utf8",
);

export interface ShareRelayOptions {
  readonly deps: ApiDeps;
  /** Override public origin emitted in `ready` URLs (defaults to SHARE_RELAY_PUBLIC_ORIGIN / https://live.trustysquire.ai in prod / incoming host in dev). */
  readonly relayPublicOrigin?: string;
  /** Default trusted web origin for `/s/:ticket/handoff` validation (defaults to `https://trustysquire.ai`). */
  readonly defaultHandoffBaseUrl?: string;
  /** Override `FLY_MACHINE_ID` for deterministic multi-machine `fly-replay` tests. */
  readonly flyMachineId?: string;
  /** Max total concurrent relay connections (pending + registered) on this instance (default 500). */
  readonly maxConcurrentSessions?: number;
  /** Max concurrent relay connections (pending + registered) per authenticated principal (default 10). */
  readonly maxSessionsPerPrincipal?: number;
  /** Timeout waiting for `{ relay: "register" }` after broker WS upgrade (default 10s). */
  readonly registerTimeoutMs?: number;
  /** WebSocket ping/pong keepalive cadence in ms (default 20s; `0` disables). */
  readonly pingIntervalMs?: number;
  /** Drop transient `"frame"` writes when viewer `bufferedAmount` reaches this bound (default 1 MB). */
  readonly maxViewerFrameBufferedBytes?: number;
  /** Close stalled viewer when `bufferedAmount + byteLen` exceeds this bound (default 4 MB). */
  readonly maxViewerHardBufferedBytes?: number;
  /** Drop/close broker-bound writes when broker `bufferedAmount` reaches this bound (default 4 MB). */
  readonly maxBrokerBufferedBytes?: number;
  /** Max time to wait for a graceful WS close handshake before terminating a closing broker socket (default 2s). */
  readonly closeHandshakeTimeoutMs?: number;
  /** Optional viewer HTML template override (defaults to shipped `apps/mcp/assets/operate/share.html`). */
  readonly viewerHtmlTemplate?: string;
}

type BrokerAuthResult =
  | {
      readonly ok: true;
      readonly principalKey: string;
      readonly maxTtlMs: number;
    }
  | {
      readonly ok: false;
      readonly status: 401 | 403 | 410;
      readonly statusText: string;
    };

interface ActiveViewer {
  readonly connId: string;
  readonly ws: WebSocket;
  isAlive: boolean;
  closeNotified: boolean;
  pendingSendBytes: number;
}

interface RelaySession {
  readonly ticket: string;
  readonly principalKey: string;
  readonly publicOrigin: string;
  readonly brokerWs: WebSocket;
  readonly html: string;
  readonly handoffBaseUrl: string;
  readonly cookieSecret: string;
  readonly expiresAtMs: number;
  expiryTimer: ReturnType<typeof setTimeout> | null;
  ticketConsumed: boolean;
  handoffTargetUrl: string | null;
  handoffConsumed: boolean;
  activeViewer: ActiveViewer | null;
  tornDown: boolean;
}

function firstHeaderValue(value: string | string[] | undefined): string | null {
  if (Array.isArray(value)) {
    const first = value[0]?.trim();
    return first !== undefined && first.length > 0 ? first : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function parseCookieHeader(header: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (typeof header !== "string" || header.length === 0) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (name.length > 0) out.set(name, val);
  }
  return out;
}

function rawDataToUtf8(data: RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "127.0.0.1" || lower === "localhost" || lower === "[::1]" || lower === "::1";
}

function sanitizeCloseCode(code: unknown): number {
  if (typeof code !== "number" || !Number.isInteger(code)) return 1000;
  if (code === 1000 || (code >= 3000 && code <= 4999)) return code;
  return 1000;
}

function sanitizeCloseReason(reason: unknown): string {
  if (typeof reason !== "string" || reason.length === 0) return "";
  // RFC 6455 control frame reason limit is 123 UTF-8 bytes.
  const buf = Buffer.from(reason, "utf8");
  if (buf.length <= 123) return reason;
  return buf.subarray(0, 123).toString("utf8");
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

function renderShippedViewerHtml(template: string, handoffBaseUrl: string): string {
  const safeBase = handoffBaseUrl.trim().replaceAll('"', "&quot;");
  return template.replace("__SQUIRE_HANDOFF_BASE__", safeBase);
}

function writeRawHttpError(
  socket: Duplex,
  status: number,
  statusText: string,
  extraHeaders: Record<string, string> = {},
): void {
  if (socket.destroyed || !socket.writable) return;
  const lines = [
    `HTTP/1.1 ${status} ${statusText}`,
    "Cache-Control: no-store",
    "Content-Length: 0",
    "Connection: close",
    ...Object.entries(extraHeaders).map(([k, v]) => `${k}: ${v}`),
    "",
    "",
  ];
  try {
    socket.end(lines.join("\r\n"));
  } catch {
    socket.destroy();
  }
}

function resolveRequestScheme(req: IncomingMessage): "http" | "https" {
  const forwardedProto = firstHeaderValue(req.headers["x-forwarded-proto"]);
  if (forwardedProto !== null) {
    const firstProto = forwardedProto.split(",")[0]?.trim().toLowerCase();
    return firstProto === "https" ? "https" : "http";
  }
  return process.env.NODE_ENV === "production" ? "https" : "http";
}

function resolveRequestHost(req: IncomingMessage): string | null {
  const forwardedHost = firstHeaderValue(req.headers["x-forwarded-host"]);
  if (forwardedHost !== null) {
    const first = forwardedHost.split(",")[0]?.trim();
    if (first !== undefined && first.length > 0) return first;
  }
  return firstHeaderValue(req.headers.host);
}

function isSecureViewerRequest(req: IncomingMessage, sessionPublicOrigin: string): boolean {
  const forwardedProto = firstHeaderValue(req.headers["x-forwarded-proto"]);
  if (forwardedProto !== null) {
    const firstProto = forwardedProto.split(",")[0]?.trim().toLowerCase();
    return firstProto === "https";
  }
  if (process.env.NODE_ENV === "production") return true;
  const host = resolveRequestHost(req);
  if (host !== null) {
    try {
      const parsed = new URL(`http://${host}`);
      if (isLoopbackHost(parsed.hostname)) return false;
    } catch {
      // Fall through to public origin check.
    }
  }
  return sessionPublicOrigin.startsWith("https://");
}

function isAllowedViewerOrigin(
  req: IncomingMessage,
  sessionPublicOrigin: string,
): boolean {
  const originHeader = firstHeaderValue(req.headers.origin);
  if (originHeader === null) return false;
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(originHeader);
  } catch {
    return false;
  }
  if (parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:") {
    return false;
  }
  const normalizedOrigin = parsedOrigin.origin.toLowerCase();

  const allowedOrigins = new Set<string>();
  try {
    allowedOrigins.add(new URL(sessionPublicOrigin).origin.toLowerCase());
  } catch {
    // Ignore malformed configured origin.
  }

  const host = resolveRequestHost(req);
  if (host !== null) {
    const scheme = resolveRequestScheme(req);
    try {
      allowedOrigins.add(new URL(`${scheme}://${host}`).origin.toLowerCase());
    } catch {
      // Ignore malformed host header.
    }
  }

  return allowedOrigins.has(normalizedOrigin);
}

/**
 * Validate a broker-supplied `handoffBaseUrl` before binding it to a relay
 * session. Only first-party `trustysquire.ai` origins, the API's configured
 * `defaultHandoffBaseUrl` origin, or non-production loopback origins are allowed.
 */
function resolveTrustedHandoffBaseUrl(
  candidate: unknown,
  defaultHandoffBaseUrl: string,
): string | null {
  if (candidate === undefined || candidate === null || candidate === "") {
    return defaultHandoffBaseUrl;
  }
  if (typeof candidate !== "string") return null;
  let parsed: URL;
  try {
    parsed = new URL(candidate.trim());
  } catch {
    return null;
  }
  if (parsed.username !== "" || parsed.password !== "") return null;
  let defaultOrigin: string | null = null;
  try {
    defaultOrigin = new URL(defaultHandoffBaseUrl).origin.toLowerCase();
  } catch {
    defaultOrigin = null;
  }
  if (defaultOrigin !== null && parsed.origin.toLowerCase() === defaultOrigin) {
    return parsed.origin;
  }
  const allowLoopback = process.env.NODE_ENV !== "production";
  if (allowLoopback && parsed.protocol === "http:" && isLoopbackHost(parsed.hostname)) {
    return parsed.origin;
  }
  if (
    parsed.protocol === "https:" &&
    parsed.port === "" &&
    TRUSTYSQUIRE_HOST_RE.test(parsed.hostname.toLowerCase())
  ) {
    return parsed.origin;
  }
  return null;
}

/**
 * Validate a one-time `/install/channels` handoff redirect target against the
 * session's fixed trusted `handoffBaseUrl` (mirrors `ShareGateway`).
 */
export function validateFixedChannelsHandoffUrl(
  candidate: unknown,
  handoffBaseUrl: string | undefined,
): string | null {
  if (typeof candidate !== "string" || candidate.trim().length === 0) return null;
  if (typeof handoffBaseUrl !== "string" || handoffBaseUrl.trim().length === 0) return null;
  let base: URL;
  let target: URL;
  try {
    base = new URL(handoffBaseUrl.trim());
    target = new URL(candidate, base);
  } catch {
    return null;
  }
  const allowLoopback = process.env.NODE_ENV !== "production";
  const allowedProto =
    target.protocol === "https:" ||
    (allowLoopback && target.protocol === "http:" && isLoopbackHost(target.hostname));
  if (!allowedProto) return null;
  if (target.origin !== base.origin) return null;
  if (target.pathname !== "/install/channels") return null;
  return target.toString();
}

function applyViewerSecurityHeaders(reply: FastifyReply): void {
  reply.header("Cache-Control", "no-store");
  reply.header("Referrer-Policy", "no-referrer");
  reply.header("X-Content-Type-Options", "nosniff");
  reply.header("X-Frame-Options", "DENY");
}

export async function registerShareRelayRoutes(
  fastify: FastifyInstance,
  opts: ShareRelayOptions,
): Promise<void> {
  const now = (): Date => opts.deps.now?.() ?? new Date();
  const maxConcurrentSessions = Math.max(
    1,
    opts.maxConcurrentSessions ?? DEFAULT_MAX_CONCURRENT_SESSIONS,
  );
  const maxSessionsPerPrincipal = Math.max(
    1,
    opts.maxSessionsPerPrincipal ?? DEFAULT_MAX_SESSIONS_PER_PRINCIPAL,
  );
  const registerTimeoutMs = Math.max(100, opts.registerTimeoutMs ?? DEFAULT_REGISTER_TIMEOUT_MS);
  const pingIntervalMs = Math.max(0, opts.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS);
  const maxViewerFrameBufferedBytes = Math.max(
    1,
    opts.maxViewerFrameBufferedBytes ?? DEFAULT_MAX_VIEWER_FRAME_BUFFERED_BYTES,
  );
  const maxViewerHardBufferedBytes = Math.max(
    maxViewerFrameBufferedBytes,
    opts.maxViewerHardBufferedBytes ?? DEFAULT_MAX_VIEWER_HARD_BUFFERED_BYTES,
  );
  const maxBrokerBufferedBytes = Math.max(
    1,
    opts.maxBrokerBufferedBytes ?? DEFAULT_MAX_BROKER_BUFFERED_BYTES,
  );
  const closeHandshakeTimeoutMs = Math.max(
    50,
    opts.closeHandshakeTimeoutMs ?? DEFAULT_CLOSE_HANDSHAKE_TIMEOUT_MS,
  );
  const viewerHtmlTemplate = opts.viewerHtmlTemplate ?? SHIPPED_VIEWER_HTML_TEMPLATE;
  const defaultHandoffBaseUrl = (
    opts.defaultHandoffBaseUrl ?? "https://trustysquire.ai"
  ).replace(/\/+$/, "");

  const rawFlyMachineId = (opts.flyMachineId ?? process.env.FLY_MACHINE_ID ?? "").trim();
  const flyMachineId = FLY_MACHINE_ID_RE.test(rawFlyMachineId) ? rawFlyMachineId : null;

  const resolvePublicOrigin = (req: IncomingMessage): string => {
    const configured = (
      opts.relayPublicOrigin ??
      process.env.SHARE_RELAY_PUBLIC_ORIGIN ??
      ""
    ).trim();
    if (configured.length > 0) {
      return configured.replace(/\/+$/, "");
    }
    if (process.env.NODE_ENV === "production") {
      return DEFAULT_PRODUCTION_RELAY_ORIGIN;
    }
    const host = resolveRequestHost(req) ?? "127.0.0.1";
    const scheme = resolveRequestScheme(req);
    return `${scheme}://${host}`;
  };

  const extractReplayTargetMachine = (ticket: string): string | null => {
    if (flyMachineId === null) return null;
    const match = RELAY_TICKET_RE.exec(ticket);
    if (match === null) return null;
    const targetMachine = match[1];
    if (targetMachine !== undefined && targetMachine !== flyMachineId) {
      return targetMachine;
    }
    return null;
  };

  const sessions = new Map<string, RelaySession>();
  let reservedConnections = 0;
  const principalCounts = new Map<string, number>();
  const allBrokerSockets = new Set<WebSocket>();
  const allViewerSockets = new Set<WebSocket>();
  const brokerAlive = new WeakMap<WebSocket, boolean>();
  const brokerPendingBytes = new WeakMap<WebSocket, number>();
  const brokerCloseTimers = new WeakMap<WebSocket, ReturnType<typeof setTimeout>>();
  let closed = false;

  const closeViewerSocket = (ws: WebSocket, code: number, reason: string): void => {
    try {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(code, reason);
      }
    } catch {
      try {
        ws.terminate();
      } catch {
        // Ignore terminate errors.
      }
    }
  };

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_RELAY_WS_PAYLOAD_BYTES,
  });

  const incrementPrincipal = (key: string): void => {
    principalCounts.set(key, (principalCounts.get(key) ?? 0) + 1);
  };

  const decrementPrincipal = (key: string): void => {
    const next = (principalCounts.get(key) ?? 0) - 1;
    if (next <= 0) {
      principalCounts.delete(key);
    } else {
      principalCounts.set(key, next);
    }
  };

  const clearBrokerCloseTimer = (ws: WebSocket): void => {
    const timer = brokerCloseTimers.get(ws);
    if (timer !== undefined) {
      clearTimeout(timer);
      brokerCloseTimers.delete(ws);
    }
  };

  const closeBrokerGracefullyWithWatchdog = (
    ws: WebSocket,
    code: number,
    reason: string,
  ): void => {
    if (ws.readyState === WebSocket.CLOSED) return;
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      try {
        ws.close(code, reason);
      } catch {
        ws.terminate();
        return;
      }
    }
    if (!brokerCloseTimers.has(ws)) {
      const timer = setTimeout(() => {
        brokerCloseTimers.delete(ws);
        if (ws.readyState !== WebSocket.CLOSED) {
          try {
            ws.terminate();
          } catch {
            // Ignore.
          }
        }
      }, closeHandshakeTimeoutMs);
      timer.unref();
      brokerCloseTimers.set(ws, timer);
    }
  };

  // Single choke point for EVERY broker-bound send (`ready`, `error`,
  // `ticket_redeemed`, `viewer_open`, `from_viewer`, `viewer_close`). Enforces
  // `maxBrokerBufferedBytes` uniformly so a stalled broker can never accumulate
  // unbounded relay control or input queues.
  const sendBrokerJson = (
    ws: WebSocket,
    payload: Record<string, unknown>,
    session?: RelaySession | null,
  ): boolean => {
    if (ws.readyState !== WebSocket.OPEN) return false;
    const wire = JSON.stringify(payload);
    const wireBytes = Buffer.byteLength(wire, "utf8");
    const currentPending = brokerPendingBytes.get(ws) ?? 0;
    const buffered = Math.max(ws.bufferedAmount, currentPending);
    if (buffered + wireBytes > maxBrokerBufferedBytes) {
      if (session !== undefined && session !== null) {
        teardownSession(session, "broker_backpressure", true);
      } else {
        try {
          ws.terminate();
        } catch {
          // Ignore.
        }
      }
      return false;
    }
    brokerPendingBytes.set(ws, currentPending + wireBytes);
    try {
      ws.send(wire, () => {
        const next = Math.max(0, (brokerPendingBytes.get(ws) ?? 0) - wireBytes);
        brokerPendingBytes.set(ws, next);
      });
      return true;
    } catch {
      const next = Math.max(0, (brokerPendingBytes.get(ws) ?? 0) - wireBytes);
      brokerPendingBytes.set(ws, next);
      return false;
    }
  };

  const notifyViewerClosed = (
    session: RelaySession,
    viewer: ActiveViewer,
    code: number,
    reason: string,
  ): void => {
    if (viewer.closeNotified) return;
    viewer.closeNotified = true;
    sendBrokerJson(
      session.brokerWs,
      {
        relay: "viewer_close",
        connId: viewer.connId,
        code,
        reason,
      },
      session,
    );
  };

  const teardownSession = (
    session: RelaySession,
    closeReason = "share_stopped",
    forceTerminate = false,
  ): void => {
    if (session.tornDown) return;
    session.tornDown = true;
    if (session.expiryTimer !== null) {
      clearTimeout(session.expiryTimer);
      session.expiryTimer = null;
    }
    if (sessions.get(session.ticket) === session) {
      sessions.delete(session.ticket);
    }
    // Keep the capacity reservation held until `brokerWs` actually emits
    // `close` (released in the broker socket's `close` listener) so closing
    // sockets cannot bypass global or per-principal session limits.
    const viewer = session.activeViewer;
    session.activeViewer = null;
    if (viewer !== null) {
      viewer.closeNotified = true;
      try {
        if (viewer.ws.readyState === WebSocket.OPEN || viewer.ws.readyState === WebSocket.CONNECTING) {
          viewer.ws.close(1000, closeReason);
        }
      } catch {
        // Ignore close errors.
      }
    }
    if (forceTerminate) {
      try {
        session.brokerWs.terminate();
      } catch {
        // Ignore terminate errors.
      }
    } else {
      closeBrokerGracefullyWithWatchdog(session.brokerWs, 1000, closeReason);
    }
  };

  const authenticateBrokerUpgrade = async (req: IncomingMessage): Promise<BrokerAuthResult> => {
    const current = now();
    const setupCode = firstHeaderValue(req.headers[SETUP_CODE_HEADER]);
    const handoffCap = firstHeaderValue(req.headers[HANDOFF_CAPABILITY_HEADER]);

    // 1. Ceremony auth (`x-setup-code` + `x-handoff-capability`).
    if (setupCode !== null || handoffCap !== null) {
      if (setupCode === null || handoffCap === null) {
        return { ok: false, status: 401, statusText: "Unauthorized" };
      }
      const record = await opts.deps.pairingTokenStore.find(setupCode);
      if (record === null || record.handoff_capability_hash == null) {
        return { ok: false, status: 403, statusText: "Forbidden" };
      }
      if (!constantTimeEquals(sha256Hex(handoffCap), record.handoff_capability_hash)) {
        return { ok: false, status: 403, statusText: "Forbidden" };
      }
      if (current > record.expires_at || record.finished_at !== null) {
        return { ok: false, status: 410, statusText: "Gone" };
      }
      const remainingMs = Math.max(
        1_000,
        Math.min(TAKEOVER_MAX_TTL_MS, record.expires_at.getTime() - current.getTime()),
      );
      return {
        ok: true,
        principalKey: `ceremony:${sha256Hex(record.token)}`,
        maxTtlMs: remainingMs,
      };
    }

    // 2. Runtime auth (`Authorization: Bearer mcp_session_...` and/or `x-machine-token: tsm_...`).
    const rawAuth = firstHeaderValue(req.headers.authorization);
    const rawMachineHeader = firstHeaderValue(req.headers["x-machine-token"]);

    if (rawAuth === null && rawMachineHeader === null) {
      return { ok: false, status: 401, statusText: "Unauthorized" };
    }

    let rawAgentToken: string | null = null;
    let rawMachineToken: string | null = rawMachineHeader;

    if (rawAuth !== null) {
      if (!rawAuth.startsWith("Bearer ")) {
        return { ok: false, status: 403, statusText: "Forbidden" };
      }
      const bearer = rawAuth.slice("Bearer ".length).trim();
      if (bearer.startsWith("mcp_session_")) {
        rawAgentToken = bearer;
      } else if (isMachineToken(bearer)) {
        if (rawMachineToken !== null && rawMachineToken !== bearer) {
          return { ok: false, status: 403, statusText: "Forbidden" };
        }
        rawMachineToken = bearer;
      } else {
        return { ok: false, status: 403, statusText: "Forbidden" };
      }
    }

    let agentAccountId: string | null = null;
    if (rawAgentToken !== null) {
      const agentSession = await opts.deps.agentSessionStore.findActiveByHash(
        hashToken(rawAgentToken),
        current,
      );
      if (agentSession === null) {
        return { ok: false, status: 403, statusText: "Forbidden" };
      }
      agentAccountId = agentSession.account_id;
    }

    let machineAccountId: string | null = null;
    if (rawMachineToken !== null) {
      if (!isMachineToken(rawMachineToken)) {
        return { ok: false, status: 403, statusText: "Forbidden" };
      }
      const machineRow = await opts.deps.machineTokenStore.find(rawMachineToken);
      if (machineRow === null || machineRow.paired_account_id === null) {
        return { ok: false, status: 403, statusText: "Forbidden" };
      }
      machineAccountId = machineRow.paired_account_id;
    }

    if (agentAccountId !== null && machineAccountId !== null && agentAccountId !== machineAccountId) {
      return { ok: false, status: 403, statusText: "Forbidden" };
    }

    const accountId = agentAccountId ?? machineAccountId;
    if (accountId === null) {
      return { ok: false, status: 401, statusText: "Unauthorized" };
    }

    return {
      ok: true,
      principalKey: `account:${accountId}`,
      maxTtlMs: TAKEOVER_MAX_TTL_MS,
    };
  };

  // Keepalive ping/pong loop for both broker and viewer sockets so idle shares
  // survive Fly proxy and mobile NAT timeouts.
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  if (pingIntervalMs > 0) {
    pingTimer = setInterval(() => {
      for (const brokerWs of [...allBrokerSockets]) {
        if (brokerWs.readyState !== WebSocket.OPEN) continue;
        if (brokerAlive.get(brokerWs) === false) {
          brokerWs.terminate();
          continue;
        }
        brokerAlive.set(brokerWs, false);
        try {
          brokerWs.ping();
        } catch {
          brokerWs.terminate();
        }
      }
      for (const session of [...sessions.values()]) {
        const viewer = session.activeViewer;
        if (viewer === null || viewer.ws.readyState !== WebSocket.OPEN) continue;
        if (!viewer.isAlive) {
          viewer.ws.terminate();
          continue;
        }
        viewer.isAlive = false;
        try {
          viewer.ws.ping();
        } catch {
          viewer.ws.terminate();
        }
      }
    }, pingIntervalMs);
    pingTimer.unref();
  }

  const handleBrokerUpgrade = async (
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): Promise<void> => {
    if (closed) {
      writeRawHttpError(socket, 503, "Service Unavailable");
      return;
    }

    let auth: BrokerAuthResult;
    try {
      auth = await authenticateBrokerUpgrade(req);
    } catch {
      writeRawHttpError(socket, 500, "Internal Server Error");
      return;
    }
    if (closed || socket.destroyed) return;
    if (!auth.ok) {
      writeRawHttpError(socket, auth.status, auth.statusText);
      return;
    }

    // Reserve capacity synchronously at upgrade BEFORE handoff so pending
    // unregistered broker sockets are strictly bounded by both global and
    // per-principal limits.
    if (reservedConnections >= maxConcurrentSessions) {
      writeRawHttpError(socket, 503, "Service Unavailable");
      return;
    }
    if ((principalCounts.get(auth.principalKey) ?? 0) >= maxSessionsPerPrincipal) {
      writeRawHttpError(socket, 429, "Too Many Requests");
      return;
    }

    reservedConnections += 1;
    incrementPrincipal(auth.principalKey);
    let reservationReleased = false;
    const releaseReservation = (): void => {
      if (reservationReleased) return;
      reservationReleased = true;
      reservedConnections = Math.max(0, reservedConnections - 1);
      decrementPrincipal(auth.principalKey);
    };

    const onPreUpgradeClose = (): void => {
      releaseReservation();
    };
    socket.once("close", onPreUpgradeClose);

    const publicOrigin = resolvePublicOrigin(req);

    try {
      wss.handleUpgrade(req, socket, head, (brokerWs) => {
        socket.off("close", onPreUpgradeClose);

        if (closed) {
          brokerWs.terminate();
          releaseReservation();
          return;
        }

        allBrokerSockets.add(brokerWs);
        brokerAlive.set(brokerWs, true);
        brokerWs.on("pong", () => {
          brokerAlive.set(brokerWs, true);
        });
        brokerWs.on("error", () => undefined);

        let registeredSession: RelaySession | null = null;
        let registerTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
          registerTimer = null;
          if (registeredSession === null) {
            closeBrokerGracefullyWithWatchdog(brokerWs, 4008, "register_timeout");
          }
        }, registerTimeoutMs);
        registerTimer.unref();

        const clearRegisterTimer = (): void => {
          if (registerTimer !== null) {
            clearTimeout(registerTimer);
            registerTimer = null;
          }
        };

        brokerWs.once("close", () => {
          clearRegisterTimer();
          clearBrokerCloseTimer(brokerWs);
          allBrokerSockets.delete(brokerWs);
          if (registeredSession !== null) {
            teardownSession(registeredSession, "broker_disconnected");
            registeredSession = null;
          }
          releaseReservation();
        });

        brokerWs.on("message", (raw) => {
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

          const relayKind = msg.relay;
          if (relayKind === "register") {
            if (registeredSession !== null) {
              sendBrokerJson(
                brokerWs,
                { relay: "error", error: "already_registered" },
                registeredSession,
              );
              return;
            }
            // Never accept or serve broker-supplied HTML; accept only validated
            // structured metadata (`handoffBaseUrl`, `ttlMs`) and render the
            // shipped `share.html` viewer template owned by Trusty Squire.
            const resolvedHandoffBaseUrl = resolveTrustedHandoffBaseUrl(
              msg.handoffBaseUrl,
              defaultHandoffBaseUrl,
            );
            if (resolvedHandoffBaseUrl === null) {
              sendBrokerJson(brokerWs, { relay: "error", error: "invalid_handoff_base_url" });
              closeBrokerGracefullyWithWatchdog(brokerWs, 4002, "invalid_handoff_base_url");
              return;
            }

            clearRegisterTimer();
            const requestedTtlMs =
              typeof msg.ttlMs === "number" && Number.isFinite(msg.ttlMs) && msg.ttlMs > 0
                ? msg.ttlMs
                : DEFAULT_SESSION_TTL_MS;
            const ttlMs = Math.max(1_000, Math.min(requestedTtlMs, auth.maxTtlMs));
            const randomTicket = randomBytes(32).toString("base64url");
            const ticket = flyMachineId !== null ? `${flyMachineId}.${randomTicket}` : randomTicket;
            const cookieSecret = randomBytes(32).toString("base64url");
            const html = renderShippedViewerHtml(viewerHtmlTemplate, resolvedHandoffBaseUrl);

            const session: RelaySession = {
              ticket,
              principalKey: auth.principalKey,
              publicOrigin,
              brokerWs,
              html,
              handoffBaseUrl: resolvedHandoffBaseUrl,
              cookieSecret,
              expiresAtMs: now().getTime() + ttlMs,
              expiryTimer: null,
              ticketConsumed: false,
              handoffTargetUrl: null,
              handoffConsumed: false,
              activeViewer: null,
              tornDown: false,
            };
            session.expiryTimer = setTimeout(() => {
              teardownSession(session, "session_expired");
            }, ttlMs);
            session.expiryTimer.unref();

            sessions.set(ticket, session);
            registeredSession = session;

            sendBrokerJson(
              brokerWs,
              {
                relay: "ready",
                ticket,
                url: `${publicOrigin}/s/${ticket}/`,
              },
              session,
            );
            return;
          }

          if (registeredSession === null) {
            sendBrokerJson(brokerWs, { relay: "error", error: "not_registered" });
            return;
          }

          if (relayKind === "publish_handoff") {
            // Consumption is terminal for this ticket: never rearm after use.
            if (registeredSession.handoffConsumed) {
              sendBrokerJson(
                brokerWs,
                { relay: "error", error: "handoff_already_consumed" },
                registeredSession,
              );
              return;
            }
            const validated = validateFixedChannelsHandoffUrl(
              msg.url,
              registeredSession.handoffBaseUrl,
            );
            if (validated !== null) {
              registeredSession.handoffTargetUrl = validated;
            }
            return;
          }

          if (relayKind === "to_viewer") {
            const connId = msg.connId;
            const data = msg.data;
            if (typeof connId !== "string" || typeof data !== "string") return;
            const viewer = registeredSession.activeViewer;
            if (
              viewer !== null &&
              viewer.connId === connId &&
              viewer.ws.readyState === WebSocket.OPEN
            ) {
              const buffered = Math.max(viewer.ws.bufferedAmount, viewer.pendingSendBytes);
              if (buffered >= maxViewerFrameBufferedBytes && isDroppableFramePayload(data)) {
                return;
              }
              const payloadBytes = Buffer.byteLength(data, "utf8");
              if (buffered + payloadBytes > maxViewerHardBufferedBytes) {
                registeredSession.activeViewer = null;
                notifyViewerClosed(registeredSession, viewer, 1008, "slow_viewer");
                try {
                  viewer.ws.close(1008, "slow_viewer");
                } catch {
                  viewer.ws.terminate();
                }
                return;
              }
              viewer.pendingSendBytes += payloadBytes;
              try {
                viewer.ws.send(data, () => {
                  viewer.pendingSendBytes = Math.max(0, viewer.pendingSendBytes - payloadBytes);
                });
              } catch {
                viewer.pendingSendBytes = Math.max(0, viewer.pendingSendBytes - payloadBytes);
                // Ignore send errors on closing viewer socket.
              }
            }
            return;
          }

          if (relayKind === "close_viewer") {
            const connId = msg.connId;
            if (typeof connId !== "string") return;
            const viewer = registeredSession.activeViewer;
            if (viewer !== null && viewer.connId === connId) {
              registeredSession.activeViewer = null;
              viewer.closeNotified = true;
              const code = sanitizeCloseCode(msg.code);
              const reason = sanitizeCloseReason(msg.reason);
              try {
                if (
                  viewer.ws.readyState === WebSocket.OPEN ||
                  viewer.ws.readyState === WebSocket.CONNECTING
                ) {
                  viewer.ws.close(code, reason);
                }
              } catch {
                // Ignore close errors.
              }
            }
          }
        });
      });
    } catch {
      socket.off("close", onPreUpgradeClose);
      releaseReservation();
      if (!socket.destroyed) socket.destroy();
    }
  };

  const handleViewerUpgrade = (
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    ticket: string,
  ): void => {
    if (closed) {
      writeRawHttpError(socket, 410, "Gone");
      return;
    }

    const replayTarget = extractReplayTargetMachine(ticket);
    if (replayTarget !== null) {
      writeRawHttpError(socket, 200, "OK", { "fly-replay": `instance=${replayTarget}` });
      return;
    }

    const session = sessions.get(ticket);
    if (
      session === undefined ||
      session.tornDown ||
      now().getTime() >= session.expiresAtMs ||
      session.brokerWs.readyState !== WebSocket.OPEN
    ) {
      writeRawHttpError(socket, 404, "Not Found");
      return;
    }

    if (!isAllowedViewerOrigin(req, session.publicOrigin)) {
      writeRawHttpError(socket, 403, "Forbidden");
      return;
    }

    const cookies = parseCookieHeader(req.headers.cookie);
    const presentedCookie = cookies.get(SHARE_SESSION_COOKIE_NAME);
    const hasValidCookie =
      typeof presentedCookie === "string" &&
      presentedCookie.length > 0 &&
      constantTimeEquals(presentedCookie, session.cookieSecret);

    if (!hasValidCookie) {
      writeRawHttpError(socket, 401, "Unauthorized");
      return;
    }

    wss.handleUpgrade(req, socket, head, (viewerWs) => {
      allViewerSockets.add(viewerWs);
      viewerWs.once("close", () => {
        allViewerSockets.delete(viewerWs);
      });
      viewerWs.on("error", () => undefined);

      if (closed || session.tornDown || session.brokerWs.readyState !== WebSocket.OPEN) {
        closeViewerSocket(viewerWs, 1000, "share_stopped");
        return;
      }

      // Single controlling viewer: replace any prior socket cleanly (e.g. mobile 2FA reconnect).
      const prior = session.activeViewer;
      if (prior !== null && prior.ws !== viewerWs) {
        session.activeViewer = null;
        notifyViewerClosed(session, prior, 4000, "replaced_by_reconnect");
        closeViewerSocket(prior.ws, 4000, "replaced_by_reconnect");
        // Notifying the broker may have tripped backpressure and torn down the session.
        if (closed || session.tornDown || session.brokerWs.readyState !== WebSocket.OPEN) {
          closeViewerSocket(viewerWs, 1000, "share_stopped");
          return;
        }
      }

      const connId = randomBytes(12).toString("base64url");
      const viewer: ActiveViewer = {
        connId,
        ws: viewerWs,
        isAlive: true,
        closeNotified: false,
        pendingSendBytes: 0,
      };
      session.activeViewer = viewer;

      viewerWs.on("pong", () => {
        viewer.isAlive = true;
      });

      if (
        !sendBrokerJson(
          session.brokerWs,
          {
            relay: "viewer_open",
            connId,
            url: req.url ?? `/s/${ticket}/stream`,
          },
          session,
        )
      ) {
        if (session.activeViewer === viewer) {
          session.activeViewer = null;
        }
        viewer.closeNotified = true;
        closeViewerSocket(viewerWs, 1000, "share_stopped");
        return;
      }

      viewerWs.on("message", (raw) => {
        if (session.tornDown || session.activeViewer !== viewer) return;
        const text = rawDataToUtf8(raw);
        sendBrokerJson(
          session.brokerWs,
          {
            relay: "from_viewer",
            connId,
            data: text,
          },
          session,
        );
      });

      viewerWs.once("close", (code, reasonBuf) => {
        if (session.activeViewer === viewer) {
          session.activeViewer = null;
        }
        notifyViewerClosed(
          session,
          viewer,
          typeof code === "number" ? code : 1000,
          reasonBuf.toString("utf8"),
        );
      });
    });
  };

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    const rawUrl = req.url ?? "";
    const pathname = rawUrl.split("?", 2)[0] ?? "";
    if (pathname === "/v1/share/relay") {
      void handleBrokerUpgrade(req, socket, head);
      return;
    }
    const streamMatch = STREAM_PATH_RE.exec(pathname);
    if (streamMatch !== null) {
      handleViewerUpgrade(req, socket, head, streamMatch[1]!);
      return;
    }
    writeRawHttpError(socket, 404, "Not Found");
  };

  fastify.server.on("upgrade", onUpgrade);

  let closePromise: Promise<void> | null = null;
  const closeRelay = (): Promise<void> => {
    if (closePromise !== null) return closePromise;
    closePromise = (async () => {
      closed = true;
      fastify.server.off("upgrade", onUpgrade);
      if (pingTimer !== null) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      for (const session of [...sessions.values()]) {
        const viewer = session.activeViewer;
        teardownSession(session, "server_closing", true);
        if (viewer !== null) {
          try {
            viewer.ws.terminate();
          } catch {
            // Ignore.
          }
        }
      }
      for (const brokerWs of [...allBrokerSockets]) {
        clearBrokerCloseTimer(brokerWs);
        try {
          brokerWs.terminate();
        } catch {
          // Ignore.
        }
      }
      for (const viewerWs of [...allViewerSockets]) {
        try {
          viewerWs.terminate();
        } catch {
          // Ignore.
        }
      }
      for (const clientWs of [...wss.clients]) {
        try {
          clientWs.terminate();
        } catch {
          // Ignore.
        }
      }
      allBrokerSockets.clear();
      allViewerSockets.clear();
      sessions.clear();
      principalCounts.clear();
      reservedConnections = 0;
      await new Promise<void>((resolve) => {
        wss.close(() => resolve());
      });
    })();
    return closePromise;
  };

  // Run in `preClose` (BEFORE `http.Server.close()` waits for open upgraded
  // sockets) and defensively in `onClose` so Fastify shutdown never hangs.
  fastify.addHook("preClose", async () => {
    await closeRelay();
  });
  fastify.addHook("onClose", async () => {
    await closeRelay();
  });

  // Anti-previewer HEAD rejection so link previewers never burn the single-use ticket.
  const handleHeadTicket = async (_req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    reply
      .code(405)
      .header("Allow", "GET")
      .header("Cache-Control", "no-store")
      .header("Referrer-Policy", "no-referrer")
      .send();
  };
  fastify.head("/s/:ticket", handleHeadTicket);
  fastify.head("/s/:ticket/", handleHeadTicket);

  const hasValidShareCookie = (req: FastifyRequest, session: RelaySession): boolean => {
    const cookies = parseCookieHeader(req.headers.cookie);
    const presentedCookie =
      req.cookies?.[SHARE_SESSION_COOKIE_NAME] ?? cookies.get(SHARE_SESSION_COOKIE_NAME);
    return (
      typeof presentedCookie === "string" &&
      presentedCookie.length > 0 &&
      constantTimeEquals(presentedCookie, session.cookieSecret)
    );
  };

  // Slashless `/s/:ticket` MUST redirect to `/s/:ticket/` BEFORE redeeming the
  // ticket so the shipped viewer resolves relative `stream` and `handoff` URLs
  // under `/s/:ticket/` and the browser's default cookie path covers both.
  fastify.get<{ Params: { ticket: string } }>(
    "/s/:ticket",
    { exposeHeadRoute: false },
    async (req, reply) => {
      applyViewerSecurityHeaders(reply);
      const { ticket } = req.params;
      if (!RELAY_TICKET_RE.test(ticket)) {
        reply.code(404).send("Not Found");
        return;
      }
      const replayTarget = extractReplayTargetMachine(ticket);
      if (replayTarget !== null) {
        reply.code(200).header("fly-replay", `instance=${replayTarget}`).send();
        return;
      }
      const session = sessions.get(ticket);
      if (
        session === undefined ||
        session.tornDown ||
        now().getTime() >= session.expiresAtMs ||
        session.brokerWs.readyState !== WebSocket.OPEN
      ) {
        reply.code(404).send("Not Found");
        return;
      }
      if (session.ticketConsumed && !hasValidShareCookie(req, session)) {
        reply.code(410).send("Share link already used");
        return;
      }
      return reply.code(302).redirect(`/s/${ticket}/`);
    },
  );

  fastify.get<{ Params: { ticket: string } }>(
    "/s/:ticket/",
    { exposeHeadRoute: false },
    async (req, reply) => {
      applyViewerSecurityHeaders(reply);
      const { ticket } = req.params;
      if (!RELAY_TICKET_RE.test(ticket)) {
        reply.code(404).send("Not Found");
        return;
      }
      const replayTarget = extractReplayTargetMachine(ticket);
      if (replayTarget !== null) {
        reply.code(200).header("fly-replay", `instance=${replayTarget}`).send();
        return;
      }
      const session = sessions.get(ticket);
      if (
        session === undefined ||
        session.tornDown ||
        now().getTime() >= session.expiresAtMs ||
        session.brokerWs.readyState !== WebSocket.OPEN
      ) {
        reply.code(404).send("Not Found");
        return;
      }

      const validCookie = hasValidShareCookie(req, session);
      if (session.ticketConsumed && !validCookie) {
        reply.code(410).send("Share link already used");
        return;
      }

      if (!session.ticketConsumed) {
        session.ticketConsumed = true;
        // Signal redemption immediately on GET so the broker never rotates the
        // ticket URL if the relay drops before the viewer's WebSocket opens.
        sendBrokerJson(session.brokerWs, { relay: "ticket_redeemed", ticket }, session);
        // Omit `Path` per RFC 6265 §5.1.4 (exact parity with `ShareGateway`) so the
        // cookie binds to `/s/<ticket>/` directly AND works cleanly behind a
        // path-rewriting reverse proxy such as Beeline's `squire-share-proxy`.
        const secureFlag = isSecureViewerRequest(req.raw, session.publicOrigin) ? "; Secure" : "";
        reply.header(
          "Set-Cookie",
          `${SHARE_SESSION_COOKIE_NAME}=${session.cookieSecret}; HttpOnly; SameSite=Strict${secureFlag}`,
        );
      }

      reply.code(200).type("text/html; charset=utf-8").send(session.html);
    },
  );

  fastify.get<{ Params: { ticket: string } }>(
    "/s/:ticket/handoff",
    { exposeHeadRoute: false },
    async (req, reply) => {
      applyViewerSecurityHeaders(reply);
      const { ticket } = req.params;
      if (!RELAY_TICKET_RE.test(ticket)) {
        reply.code(404).send("Not Found");
        return;
      }
      const replayTarget = extractReplayTargetMachine(ticket);
      if (replayTarget !== null) {
        reply.code(200).header("fly-replay", `instance=${replayTarget}`).send();
        return;
      }
      const session = sessions.get(ticket);
      if (session === undefined || session.tornDown || now().getTime() >= session.expiresAtMs) {
        reply.code(404).send("Not Found");
        return;
      }

      if (!hasValidShareCookie(req, session)) {
        reply.code(401).send("Unauthorized");
        return;
      }
      if (session.handoffConsumed) {
        reply.code(410).send("Handoff already used");
        return;
      }
      // Require an explicitly published handoff target (never fall back to a
      // bare `/install/channels` URL before publication).
      const destination = session.handoffTargetUrl;
      if (destination === null) {
        reply.code(404).send("Handoff unavailable");
        return;
      }
      session.handoffConsumed = true;
      session.handoffTargetUrl = null;
      return reply.code(302).redirect(destination);
    },
  );
}
