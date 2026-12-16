import { randomBytes, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { DEFAULT_API_BASE_URL } from "@trusty-squire/sdk";
import {
  asDocumentGeneration,
  asOpaqueContextId,
  asOpaquePageId,
  createSquirewrightLiveShareProvider,
  DEFAULT_PRODUCTION_SHARE_RELAY_ORIGIN,
  resolveShareRelayUrl,
  SHARE_SESSION_COOKIE_NAME,
  ShareGateway,
  toRelayWebSocketUrl,
  type SquirewrightDriver,
} from "../../index.js";
import { validateFixedChannelsHandoffUrl } from "../share-gateway.js";
import {
  BrokerCeremonyHost,
  exposeCeremonyDisplay,
  type CeremonyTab,
} from "../../../broker/ceremony.js";
import { BrokerTakeoverCoordinator } from "../../../broker/takeover-coordinator.js";
import { ApiClient } from "../../../../api-client.js";

const SHIPPED_VIEWER_HTML_TEMPLATE = readFileSync(
  new URL("../../../../../assets/operate/share.html", import.meta.url),
  "utf8",
);

const WEB_SESSION_COOKIE_NAME = "ts_session";
const TAKEOVER_CSRF_COOKIE_NAME = "ts_takeover_csrf";
const DEFAULT_HANDOFF_BASE_URL = "https://trustysquire.ai";
const SHORT_CODE_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const STREAM_PATH_RE = /^\/s\/((?:[0-9a-f]{14}\.)?[A-Za-z0-9_-]{16,128})\/stream$/;
const SHARE_PAGE_SLASHLESS_RE = /^\/s\/((?:[0-9a-f]{14}\.)?[A-Za-z0-9_-]{16,128})$/;
const SHARE_PAGE_RE = /^\/s\/((?:[0-9a-f]{14}\.)?[A-Za-z0-9_-]{16,128})\/$/;
const SHARE_HANDOFF_RE = /^\/s\/((?:[0-9a-f]{14}\.)?[A-Za-z0-9_-]{16,128})\/handoff$/;
const INSTALL_SHARE_URL_RE = /^\/v1\/mcp\/install\/([^/]+)\/share-url$/;
const CEREMONY_SHORT_RE = /^\/c\/([A-Za-z0-9]{10})$/;
const TAKEOVER_PAGE_RE = /^\/t\/([^/]+)$/;
const TAKEOVER_OPEN_RE = /^\/t\/([^/]+)\/open$/;
const TAKEOVER_UPSTREAM_RE = /^\/v1\/takeovers\/([^/]+)\/upstream$/;
const TAKEOVER_REVOKE_RE = /^\/v1\/takeovers\/([^/]+)\/revoke$/;

interface Cleanup {
  (): Promise<void> | void;
}

const cleanups: Cleanup[] = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await Promise.resolve(fn()).catch(() => undefined);
  }
});

interface CeremonyRecord {
  readonly setupCode: string;
  readonly handoffCapability: string;
  shortCode: string | null;
  upstreamUrl: string | null;
}

interface TakeoverRecord {
  readonly id: string;
  readonly accountId: string;
  readonly machineToken: string;
  readonly sessionId: string;
  upstreamTicketUrl: string;
  expiresAt: string;
  csrfToken: string | null;
  redeemed: boolean;
  revoked: boolean;
}

interface ShareRelayHarnessState {
  readonly ceremonies: Map<string, CeremonyRecord>;
  readonly shortCodes: Map<string, string>;
  readonly accounts: Map<string, { id: string; email: string; displayName: string }>;
  readonly agentTokens: Map<string, { token: string; accountId: string }>;
  readonly machineTokens: Map<string, { token: string; accountId: string }>;
  readonly webSessions: Map<string, { token: string; accountId: string }>;
  readonly takeovers: Map<string, TakeoverRecord>;
}

interface HarnessRelaySession {
  readonly ticket: string;
  readonly publicOrigin: string;
  readonly brokerWs: WebSocket;
  readonly html: string;
  readonly handoffBaseUrl: string;
  readonly cookieSecret: string;
  ticketConsumed: boolean;
  handoffTargetUrl: string | null;
  handoffConsumed: boolean;
  activeViewer: { connId: string; ws: WebSocket; closeNotified: boolean } | null;
  tornDown: boolean;
}

function createHarnessState(): ShareRelayHarnessState {
  return {
    ceremonies: new Map(),
    shortCodes: new Map(),
    accounts: new Map(),
    agentTokens: new Map(),
    machineTokens: new Map(),
    webSessions: new Map(),
    takeovers: new Map(),
  };
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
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

function rawDataToUtf8(data: RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
}

function randomShortCode(length = 10): string {
  const bytes = randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += SHORT_CODE_ALPHABET[bytes[i]! % SHORT_CODE_ALPHABET.length]!;
  }
  return out;
}

function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function writeRawHttpError(socket: Duplex, status: number, statusText: string): void {
  if (socket.destroyed || !socket.writable) return;
  try {
    socket.end(
      [
        `HTTP/1.1 ${status} ${statusText}`,
        "Cache-Control: no-store",
        "Content-Length: 0",
        "Connection: close",
        "",
        "",
      ].join("\r\n"),
    );
  } catch {
    socket.destroy();
  }
}

function renderShippedViewerHtml(handoffBaseUrl: string): string {
  const safeBase = handoffBaseUrl.trim().replaceAll('"', "&quot;");
  return SHIPPED_VIEWER_HTML_TEMPLATE.replace("__SQUIRE_HANDOFF_BASE__", safeBase);
}

function resolveTrustedHandoffBaseUrl(candidate: unknown): string | null {
  if (candidate === undefined || candidate === null || candidate === "") {
    return DEFAULT_HANDOFF_BASE_URL;
  }
  if (typeof candidate !== "string") return null;
  let parsed: URL;
  try {
    parsed = new URL(candidate.trim());
  } catch {
    return null;
  }
  if (parsed.username !== "" || parsed.password !== "") return null;
  const host = parsed.hostname.toLowerCase();
  if (
    parsed.protocol === "http:" &&
    (host === "127.0.0.1" || host === "localhost" || host === "::1")
  ) {
    return parsed.origin;
  }
  if (
    parsed.protocol === "https:" &&
    parsed.port === "" &&
    (host === "trustysquire.ai" || host.endsWith(".trustysquire.ai"))
  ) {
    return parsed.origin;
  }
  return null;
}

function isAllowedViewerOrigin(req: IncomingMessage, sessionPublicOrigin: string): boolean {
  const originHeader = firstHeaderValue(req.headers.origin);
  if (originHeader === null) return false;
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(originHeader);
  } catch {
    return false;
  }
  const normalized = parsedOrigin.origin.toLowerCase();
  const allowed = new Set<string>();
  try {
    allowed.add(new URL(sessionPublicOrigin).origin.toLowerCase());
  } catch {
    // Ignore malformed origin.
  }
  const host = firstHeaderValue(req.headers.host);
  if (host !== null) {
    try {
      allowed.add(new URL(`http://${host}`).origin.toLowerCase());
    } catch {
      // Ignore malformed host.
    }
  }
  return allowed.has(normalized);
}

function authenticateSessionHeaders(
  req: IncomingMessage,
  state: ShareRelayHarnessState,
): { ok: true; accountId: string } | { ok: false; status: 401 | 403 } {
  const rawAuth = firstHeaderValue(req.headers.authorization);
  const rawMachineHeader = firstHeaderValue(req.headers["x-machine-token"]);
  if (rawAuth === null && rawMachineHeader === null) {
    return { ok: false, status: 401 };
  }

  let agentToken: string | null = null;
  let machineToken: string | null = rawMachineHeader;

  if (rawAuth !== null) {
    if (!rawAuth.startsWith("Bearer ")) return { ok: false, status: 403 };
    const bearer = rawAuth.slice("Bearer ".length).trim();
    if (bearer.startsWith("mcp_session_")) {
      agentToken = bearer;
    } else if (bearer.startsWith("tsm_")) {
      if (machineToken !== null && machineToken !== bearer) {
        return { ok: false, status: 403 };
      }
      machineToken = bearer;
    } else {
      return { ok: false, status: 403 };
    }
  }

  let agentAccountId: string | null = null;
  if (agentToken !== null) {
    const record = state.agentTokens.get(agentToken);
    if (record === undefined) return { ok: false, status: 403 };
    agentAccountId = record.accountId;
  }

  let machineAccountId: string | null = null;
  if (machineToken !== null) {
    const record = state.machineTokens.get(machineToken);
    if (record === undefined) return { ok: false, status: 403 };
    machineAccountId = record.accountId;
  }

  if (
    agentAccountId !== null &&
    machineAccountId !== null &&
    agentAccountId !== machineAccountId
  ) {
    return { ok: false, status: 403 };
  }

  const accountId = agentAccountId ?? machineAccountId;
  if (accountId === null) return { ok: false, status: 401 };
  return { ok: true, accountId };
}

function authenticateBrokerForTakeover(
  req: IncomingMessage,
  state: ShareRelayHarnessState,
):
  | { ok: true; accountId: string; machineToken: string }
  | { ok: false; status: 401 | 403; error: string } {
  const rawAuth = firstHeaderValue(req.headers.authorization);
  const rawMachineHeader = firstHeaderValue(req.headers["x-machine-token"]);

  let agentAccountId: string | null = null;
  let machineToken: string | null = rawMachineHeader;

  if (rawAuth !== null) {
    if (!rawAuth.startsWith("Bearer ")) {
      return { ok: false, status: 403, error: "invalid_broker_token" };
    }
    const bearer = rawAuth.slice("Bearer ".length).trim();
    if (bearer.startsWith("mcp_session_")) {
      const agentRecord = state.agentTokens.get(bearer);
      if (agentRecord === undefined) {
        return { ok: false, status: 403, error: "invalid_broker_token" };
      }
      agentAccountId = agentRecord.accountId;
    } else if (bearer.startsWith("tsm_")) {
      if (machineToken !== null && machineToken !== bearer) {
        return { ok: false, status: 403, error: "invalid_broker_token" };
      }
      machineToken = bearer;
    } else {
      return { ok: false, status: 403, error: "invalid_broker_token" };
    }
  }

  if (machineToken === null || !machineToken.startsWith("tsm_")) {
    return {
      ok: false,
      status: agentAccountId !== null ? 403 : 401,
      error: "broker_auth_required",
    };
  }

  const machineRecord = state.machineTokens.get(machineToken);
  if (machineRecord === undefined) {
    return { ok: false, status: 403, error: "invalid_broker_token" };
  }
  if (agentAccountId !== null && agentAccountId !== machineRecord.accountId) {
    return { ok: false, status: 403, error: "broker_account_mismatch" };
  }
  return { ok: true, accountId: machineRecord.accountId, machineToken };
}

function extractBrokerSessionId(
  req: IncomingMessage,
  body: Record<string, unknown> | null,
): string | null {
  const fromBody =
    body !== null && typeof body.session_id === "string" ? body.session_id.trim() : "";
  const fromHeader = firstHeaderValue(req.headers["x-broker-session-id"]) ?? "";
  const chosen = fromBody.length > 0 ? fromBody : fromHeader;
  if (chosen.length === 0 || chosen.length > 128) return null;
  return chosen;
}

function validateTakeoverUpstreamTicketUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 512) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.username !== "" || parsed.password !== "") return null;
  if (parsed.search !== "" || parsed.hash !== "") return null;
  if (!SHARE_PAGE_RE.test(parsed.pathname)) return null;
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "[::1]";
  if (parsed.protocol === "https:" || (parsed.protocol === "http:" && isLoopback)) {
    return parsed.toString();
  }
  return null;
}

function authenticateBrokerUpgrade(
  req: IncomingMessage,
  state: ShareRelayHarnessState,
): { ok: true } | { ok: false; status: 401 | 403 } {
  const setupCode = firstHeaderValue(req.headers["x-setup-code"]);
  const handoffCap = firstHeaderValue(req.headers["x-handoff-capability"]);
  if (setupCode !== null || handoffCap !== null) {
    if (setupCode === null || handoffCap === null) {
      return { ok: false, status: 401 };
    }
    const ceremony = state.ceremonies.get(setupCode);
    if (ceremony === undefined || !constantTimeEquals(handoffCap, ceremony.handoffCapability)) {
      return { ok: false, status: 403 };
    }
    return { ok: true };
  }
  const sessionAuth = authenticateSessionHeaders(req, state);
  return sessionAuth.ok ? { ok: true } : { ok: false, status: sessionAuth.status };
}

/**
 * Self-contained in-process `node:http` + `ws` ShareRelay wire harness that
 * implements the exact ShareRelay, `/c/:shortCode`, and `/t/:attemptId` wire
 * protocol using only dependencies owned by `@trusty-squire/mcp`. The server
 * `ShareRelay` implementation is covered directly by the API package's own
 * share-relay test suite.
 */
async function startShareRelayHarness(opts: {
  relayPublicOrigin?: string;
  flyMachineId?: string;
  port?: number;
  state?: ShareRelayHarnessState;
} = {}): Promise<{
  close: () => Promise<void>;
  httpBase: string;
  wsBase: string;
  port: number;
  state: ShareRelayHarnessState;
  createAccount: (email: string, displayName: string) => { id: string };
  issueAgentSession: (accountId: string) => string;
  issuePairedMachineToken: (accountId: string) => string;
  issueWebSessionCookie: (accountId: string) => string;
}> {
  const state = opts.state ?? createHarnessState();
  const flyMachineId =
    typeof opts.flyMachineId === "string" && /^[0-9a-f]{14}$/.test(opts.flyMachineId)
      ? opts.flyMachineId
      : null;
  const sessions = new Map<string, HarnessRelaySession>();
  const wss = new WebSocketServer({ noServer: true, maxPayload: 20 * 1024 * 1024 });
  let closed = false;

  const sendBrokerJson = (ws: WebSocket, payload: Record<string, unknown>): void => {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // Ignore send errors on closing sockets.
    }
  };

  const notifyViewerClosed = (
    session: HarnessRelaySession,
    viewer: NonNullable<HarnessRelaySession["activeViewer"]>,
    code: number,
    reason: string,
  ): void => {
    if (viewer.closeNotified) return;
    viewer.closeNotified = true;
    sendBrokerJson(session.brokerWs, {
      relay: "viewer_close",
      connId: viewer.connId,
      code,
      reason,
    });
  };

  const teardownSession = (session: HarnessRelaySession, closeReason = "share_stopped"): void => {
    if (session.tornDown) return;
    session.tornDown = true;
    if (sessions.get(session.ticket) === session) {
      sessions.delete(session.ticket);
    }
    const viewer = session.activeViewer;
    session.activeViewer = null;
    if (viewer !== null) {
      viewer.closeNotified = true;
      try {
        if (viewer.ws.readyState === WebSocket.OPEN || viewer.ws.readyState === WebSocket.CONNECTING) {
          viewer.ws.close(1000, closeReason);
        }
      } catch {
        viewer.ws.terminate();
      }
    }
    try {
      if (
        session.brokerWs.readyState === WebSocket.OPEN ||
        session.brokerWs.readyState === WebSocket.CONNECTING
      ) {
        session.brokerWs.close(1000, closeReason);
      }
    } catch {
      session.brokerWs.terminate();
    }
  };

  const hasValidShareCookie = (req: IncomingMessage, session: HarnessRelaySession): boolean => {
    const presented = parseCookieHeader(req.headers.cookie).get(SHARE_SESSION_COOKIE_NAME);
    return (
      typeof presented === "string" &&
      presented.length > 0 &&
      constantTimeEquals(presented, session.cookieSecret)
    );
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const method = req.method ?? "GET";
      const rawUrl = req.url ?? "/";
      const pathname = rawUrl.split("?", 2)[0] ?? "/";

      // 1. Ceremony initiation: POST /v1/mcp/install/initiate
      if (method === "POST" && pathname === "/v1/mcp/install/initiate") {
        await readRequestBody(req);
        const setupCode = `setup_${randomBytes(12).toString("base64url")}`;
        const handoffCapability = `hcap_${randomBytes(24).toString("base64url")}`;
        state.ceremonies.set(setupCode, {
          setupCode,
          handoffCapability,
          shortCode: null,
          upstreamUrl: null,
        });
        res.writeHead(201, { "content-type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            setup_code: setupCode,
            confirm_url: `${DEFAULT_HANDOFF_BASE_URL}/install?code=${encodeURIComponent(setupCode)}`,
            handoff_capability: handoffCapability,
          }),
        );
        return;
      }

      // 2. Ceremony short-link binding: POST /v1/mcp/install/:code/share-url
      const shareUrlMatch = INSTALL_SHARE_URL_RE.exec(pathname);
      if (method === "POST" && shareUrlMatch !== null) {
        const setupCode = decodeURIComponent(shareUrlMatch[1]!);
        const rawCap = firstHeaderValue(req.headers["x-handoff-capability"]);
        if (rawCap === null) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "handoff_capability_required" }));
          return;
        }
        const record = state.ceremonies.get(setupCode);
        if (record === undefined) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "not_found" }));
          return;
        }
        if (!constantTimeEquals(rawCap, record.handoffCapability)) {
          res.writeHead(403, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_handoff_capability" }));
          return;
        }
        const body = JSON.parse((await readRequestBody(req)) || "{}") as {
          upstream_url?: unknown;
        };
        if (typeof body.upstream_url !== "string" || body.upstream_url.trim().length === 0) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_upstream_url" }));
          return;
        }
        const shortCode = record.shortCode ?? randomShortCode(10);
        record.shortCode = shortCode;
        record.upstreamUrl = body.upstream_url.trim();
        state.shortCodes.set(shortCode, setupCode);
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            short_code: shortCode,
            short_url: `${DEFAULT_HANDOFF_BASE_URL}/c/${shortCode}`,
          }),
        );
        return;
      }

      // 3. Ceremony short-link redirect: HEAD/GET /c/:shortCode
      const shortMatch = CEREMONY_SHORT_RE.exec(pathname);
      if (shortMatch !== null) {
        if (method === "HEAD") {
          res.writeHead(405, { Allow: "GET", "Cache-Control": "no-store" });
          res.end();
          return;
        }
        if (method === "GET") {
          const setupCode = state.shortCodes.get(shortMatch[1]!);
          const record = setupCode !== undefined ? state.ceremonies.get(setupCode) : undefined;
          if (record === undefined || record.upstreamUrl === null) {
            res.writeHead(410, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "share_link_expired" }));
            return;
          }
          res.writeHead(303, {
            Location: record.upstreamUrl,
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
          });
          res.end();
          return;
        }
      }

      // 4. Takeover notification registration: POST /v1/notify/heightened-auth
      // Mirrors apps/api's broker-only takeover auth: requires a paired
      // `X-Machine-Token: tsm_...` (rejecting agent-session-only callers with
      // 403 `broker_auth_required`) and a non-empty broker `session_id`.
      if (method === "POST" && pathname === "/v1/notify/heightened-auth") {
        let parsedBody: unknown;
        try {
          parsedBody = JSON.parse((await readRequestBody(req)) || "{}");
        } catch {
          parsedBody = null;
        }
        const body =
          parsedBody !== null && typeof parsedBody === "object" && !Array.isArray(parsedBody)
            ? (parsedBody as Record<string, unknown>)
            : null;
        const auth = authenticateBrokerForTakeover(req, state);
        if (!auth.ok) {
          res.writeHead(auth.status, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: auth.error }));
          return;
        }
        if (body === null) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_body" }));
          return;
        }
        const service =
          typeof body.service === "string" &&
          body.service.length > 0 &&
          body.service.length <= 120
            ? body.service
            : null;
        if (service === null) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "missing_service" }));
          return;
        }
        const profileId =
          typeof body.profile_id === "string" &&
          body.profile_id.trim().length > 0 &&
          body.profile_id.length <= 128
            ? body.profile_id.trim()
            : null;
        const sessionId =
          typeof body.session_id === "string" &&
          body.session_id.trim().length > 0 &&
          body.session_id.length <= 128
            ? body.session_id.trim()
            : null;
        const headerSessionId = firstHeaderValue(req.headers["x-broker-session-id"]);
        const upstreamTicketUrl = validateTakeoverUpstreamTicketUrl(body.upstream_ticket_url);
        let realOriginValid = false;
        if (typeof body.real_origin === "string" && body.real_origin.length > 0) {
          try {
            const parsedOrigin = new URL(body.real_origin);
            realOriginValid =
              (parsedOrigin.protocol === "https:" || parsedOrigin.protocol === "http:") &&
              parsedOrigin.username === "" &&
              parsedOrigin.password === "";
          } catch {
            realOriginValid = false;
          }
        }
        if (
          body.prompt_kind !== "human_takeover" ||
          !realOriginValid ||
          upstreamTicketUrl === null ||
          profileId === null ||
          sessionId === null ||
          (headerSessionId !== null && headerSessionId !== sessionId)
        ) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_takeover_payload" }));
          return;
        }
        const attemptId =
          typeof body.attempt_id === "string" && body.attempt_id.length > 0
            ? body.attempt_id
            : randomBytes(16).toString("base64url");
        const expiresAt =
          typeof body.expires_at === "string"
            ? body.expires_at
            : new Date(Date.now() + 10 * 60_000).toISOString();
        state.takeovers.set(attemptId, {
          id: attemptId,
          accountId: auth.accountId,
          machineToken: auth.machineToken,
          sessionId,
          upstreamTicketUrl,
          expiresAt,
          csrfToken: null,
          redeemed: false,
          revoked: false,
        });
        const host = firstHeaderValue(req.headers.host) ?? "127.0.0.1";
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            sent: true,
            deduped: false,
            attempt_id: attemptId,
            relay_url: `http://${host}/t/${attemptId}`,
            expires_at: expiresAt,
            delivery: { channel: "email", status: "sent" },
          }),
        );
        return;
      }

      // 5. Takeover upstream rotation / revoke (bound to paired machine token + session_id)
      const upstreamMatch = TAKEOVER_UPSTREAM_RE.exec(pathname);
      if (method === "PATCH" && upstreamMatch !== null) {
        const auth = authenticateBrokerForTakeover(req, state);
        if (!auth.ok) {
          res.writeHead(auth.status, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: auth.error }));
          return;
        }
        const body = JSON.parse((await readRequestBody(req)) || "{}") as Record<string, unknown>;
        const sessionId = extractBrokerSessionId(req, body);
        if (sessionId === null) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "missing_session_id" }));
          return;
        }
        const attempt = state.takeovers.get(decodeURIComponent(upstreamMatch[1]!));
        if (
          attempt === undefined ||
          attempt.accountId !== auth.accountId ||
          attempt.machineToken !== auth.machineToken ||
          attempt.sessionId !== sessionId
        ) {
          res.writeHead(404).end();
          return;
        }
        const nextUrl = validateTakeoverUpstreamTicketUrl(body.upstream_ticket_url);
        if (nextUrl === null) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_upstream_ticket_url" }));
          return;
        }
        attempt.upstreamTicketUrl = nextUrl;
        if (typeof body.expires_at === "string") {
          attempt.expiresAt = body.expires_at;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      const revokeMatch = TAKEOVER_REVOKE_RE.exec(pathname);
      if (method === "POST" && revokeMatch !== null) {
        const auth = authenticateBrokerForTakeover(req, state);
        if (!auth.ok) {
          res.writeHead(auth.status, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: auth.error }));
          return;
        }
        const body = JSON.parse((await readRequestBody(req)) || "{}") as Record<string, unknown>;
        const sessionId = extractBrokerSessionId(req, body);
        if (sessionId === null) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "missing_session_id" }));
          return;
        }
        const attempt = state.takeovers.get(decodeURIComponent(revokeMatch[1]!));
        const revoked =
          attempt !== undefined &&
          attempt.accountId === auth.accountId &&
          attempt.machineToken === auth.machineToken &&
          attempt.sessionId === sessionId &&
          !attempt.revoked;
        if (revoked && attempt !== undefined) {
          attempt.revoked = true;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ revoked }));
        return;
      }

      // 6. Takeover confirmation page: GET /t/:attemptId
      const takeoverPageMatch = TAKEOVER_PAGE_RE.exec(pathname);
      if (method === "GET" && takeoverPageMatch !== null) {
        const cookies = parseCookieHeader(req.headers.cookie);
        const sessionToken = cookies.get(WEB_SESSION_COOKIE_NAME);
        const webSession = sessionToken !== undefined ? state.webSessions.get(sessionToken) : undefined;
        if (webSession === undefined) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "web_session_required" }));
          return;
        }
        const attempt = state.takeovers.get(decodeURIComponent(takeoverPageMatch[1]!));
        if (attempt === undefined) {
          res.writeHead(404).end();
          return;
        }
        if (attempt.accountId !== webSession.accountId) {
          res.writeHead(403).end();
          return;
        }
        if (attempt.revoked || attempt.redeemed) {
          res.writeHead(410).end();
          return;
        }
        const csrfToken = randomBytes(24).toString("base64url");
        attempt.csrfToken = csrfToken;
        res.setHeader(
          "Set-Cookie",
          `${TAKEOVER_CSRF_COOKIE_NAME}=${csrfToken}; HttpOnly; SameSite=Strict; Path=/t/${attempt.id}`,
        );
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(
          `<!doctype html><html><body><form method="POST" action="/t/${attempt.id}/open"><input type="hidden" name="csrf_token" value="${csrfToken}" /></form></body></html>`,
        );
        return;
      }

      // 7. Takeover single-use redemption: POST /t/:attemptId/open
      const takeoverOpenMatch = TAKEOVER_OPEN_RE.exec(pathname);
      if (method === "POST" && takeoverOpenMatch !== null) {
        const cookies = parseCookieHeader(req.headers.cookie);
        const sessionToken = cookies.get(WEB_SESSION_COOKIE_NAME);
        const webSession = sessionToken !== undefined ? state.webSessions.get(sessionToken) : undefined;
        if (webSession === undefined) {
          res.writeHead(401).end();
          return;
        }
        const attempt = state.takeovers.get(decodeURIComponent(takeoverOpenMatch[1]!));
        if (attempt === undefined || attempt.accountId !== webSession.accountId) {
          res.writeHead(404).end();
          return;
        }
        const cookieCsrf = cookies.get(TAKEOVER_CSRF_COOKIE_NAME);
        const formParams = new URLSearchParams(await readRequestBody(req));
        const bodyCsrf = formParams.get("csrf_token");
        if (
          typeof cookieCsrf !== "string" ||
          typeof bodyCsrf !== "string" ||
          attempt.csrfToken === null ||
          !constantTimeEquals(cookieCsrf, bodyCsrf) ||
          !constantTimeEquals(cookieCsrf, attempt.csrfToken)
        ) {
          res.writeHead(403).end();
          return;
        }
        if (attempt.revoked || attempt.redeemed) {
          res.writeHead(410).end();
          return;
        }
        attempt.redeemed = true;
        res.writeHead(303, {
          Location: attempt.upstreamTicketUrl,
          "Cache-Control": "no-store",
        });
        res.end();
        return;
      }

      // 8. ShareRelay viewer HTTP routes: /s/:ticket, /s/:ticket/, /s/:ticket/handoff
      const slashlessMatch = SHARE_PAGE_SLASHLESS_RE.exec(pathname);
      const pageMatch = SHARE_PAGE_RE.exec(pathname);
      const handoffMatch = SHARE_HANDOFF_RE.exec(pathname);

      if (method === "HEAD" && (slashlessMatch !== null || pageMatch !== null)) {
        res.writeHead(405, { Allow: "GET", "Cache-Control": "no-store" });
        res.end();
        return;
      }

      if (method === "GET" && slashlessMatch !== null) {
        const ticket = slashlessMatch[1]!;
        const session = sessions.get(ticket);
        if (
          session === undefined ||
          session.tornDown ||
          session.brokerWs.readyState !== WebSocket.OPEN
        ) {
          res.writeHead(404).end("Not Found");
          return;
        }
        if (session.ticketConsumed && !hasValidShareCookie(req, session)) {
          res.writeHead(410).end("Share link already used");
          return;
        }
        res.writeHead(302, { Location: `/s/${ticket}/`, "Cache-Control": "no-store" });
        res.end();
        return;
      }

      if (method === "GET" && pageMatch !== null) {
        const ticket = pageMatch[1]!;
        const session = sessions.get(ticket);
        if (
          session === undefined ||
          session.tornDown ||
          session.brokerWs.readyState !== WebSocket.OPEN
        ) {
          res.writeHead(404).end("Not Found");
          return;
        }
        const validCookie = hasValidShareCookie(req, session);
        if (session.ticketConsumed && !validCookie) {
          res.writeHead(410).end("Share link already used");
          return;
        }
        if (!session.ticketConsumed) {
          session.ticketConsumed = true;
          sendBrokerJson(session.brokerWs, { relay: "ticket_redeemed", ticket });
          res.setHeader(
            "Set-Cookie",
            `${SHARE_SESSION_COOKIE_NAME}=${session.cookieSecret}; HttpOnly; SameSite=Strict`,
          );
        }
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(session.html);
        return;
      }

      if (method === "GET" && handoffMatch !== null) {
        const ticket = handoffMatch[1]!;
        const session = sessions.get(ticket);
        if (session === undefined || session.tornDown) {
          res.writeHead(404).end("Not Found");
          return;
        }
        if (!hasValidShareCookie(req, session)) {
          res.writeHead(401).end("Unauthorized");
          return;
        }
        if (session.handoffConsumed) {
          res.writeHead(410).end("Handoff already used");
          return;
        }
        if (session.handoffTargetUrl === null) {
          res.writeHead(404).end("Handoff unavailable");
          return;
        }
        const destination = session.handoffTargetUrl;
        session.handoffConsumed = true;
        session.handoffTargetUrl = null;
        res.writeHead(302, { Location: destination, "Cache-Control": "no-store" });
        res.end();
        return;
      }

      res.writeHead(404).end("Not Found");
    })().catch(() => {
      if (!res.headersSent) {
        res.writeHead(500).end("Internal Server Error");
      }
    });
  });

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (closed) {
      writeRawHttpError(socket, 503, "Service Unavailable");
      return;
    }
    const rawUrl = req.url ?? "";
    const pathname = rawUrl.split("?", 2)[0] ?? "";

    // Broker outbound relay leg: WSS /v1/share/relay
    if (pathname === "/v1/share/relay") {
      const auth = authenticateBrokerUpgrade(req, state);
      if (!auth.ok) {
        writeRawHttpError(socket, auth.status, auth.status === 401 ? "Unauthorized" : "Forbidden");
        return;
      }
      const host = firstHeaderValue(req.headers.host) ?? "127.0.0.1";
      const publicOrigin =
        typeof opts.relayPublicOrigin === "string" && opts.relayPublicOrigin.trim().length > 0
          ? opts.relayPublicOrigin.trim().replace(/\/+$/, "")
          : `http://${host}`;

      wss.handleUpgrade(req, socket, head, (brokerWs) => {
        let registeredSession: HarnessRelaySession | null = null;
        brokerWs.on("error", () => undefined);
        brokerWs.once("close", () => {
          if (registeredSession !== null) {
            teardownSession(registeredSession, "broker_disconnected");
            registeredSession = null;
          }
        });
        brokerWs.on("message", (raw) => {
          let msg: Record<string, unknown>;
          try {
            const parsed = JSON.parse(rawDataToUtf8(raw));
            if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return;
            msg = parsed as Record<string, unknown>;
          } catch {
            return;
          }

          if (msg.relay === "register") {
            if (registeredSession !== null) {
              sendBrokerJson(brokerWs, { relay: "error", error: "already_registered" });
              return;
            }
            const resolvedHandoffBaseUrl = resolveTrustedHandoffBaseUrl(msg.handoffBaseUrl);
            if (resolvedHandoffBaseUrl === null) {
              sendBrokerJson(brokerWs, { relay: "error", error: "invalid_handoff_base_url" });
              brokerWs.close(4002, "invalid_handoff_base_url");
              return;
            }
            const randomTicket = randomBytes(32).toString("base64url");
            const ticket = flyMachineId !== null ? `${flyMachineId}.${randomTicket}` : randomTicket;
            const session: HarnessRelaySession = {
              ticket,
              publicOrigin,
              brokerWs,
              html: renderShippedViewerHtml(resolvedHandoffBaseUrl),
              handoffBaseUrl: resolvedHandoffBaseUrl,
              cookieSecret: randomBytes(32).toString("base64url"),
              ticketConsumed: false,
              handoffTargetUrl: null,
              handoffConsumed: false,
              activeViewer: null,
              tornDown: false,
            };
            sessions.set(ticket, session);
            registeredSession = session;
            sendBrokerJson(brokerWs, {
              relay: "ready",
              ticket,
              url: `${publicOrigin}/s/${ticket}/`,
            });
            return;
          }

          if (registeredSession === null) {
            sendBrokerJson(brokerWs, { relay: "error", error: "not_registered" });
            return;
          }

          if (msg.relay === "publish_handoff") {
            if (registeredSession.handoffConsumed) {
              sendBrokerJson(brokerWs, { relay: "error", error: "handoff_already_consumed" });
              return;
            }
            if (typeof msg.url === "string") {
              const validated = validateFixedChannelsHandoffUrl(
                msg.url,
                registeredSession.handoffBaseUrl,
              );
              if (validated !== null) {
                registeredSession.handoffTargetUrl = validated;
              }
            }
            return;
          }

          if (msg.relay === "to_viewer") {
            if (typeof msg.connId !== "string" || typeof msg.data !== "string") return;
            const viewer = registeredSession.activeViewer;
            if (
              viewer !== null &&
              viewer.connId === msg.connId &&
              viewer.ws.readyState === WebSocket.OPEN
            ) {
              viewer.ws.send(msg.data);
            }
            return;
          }

          if (msg.relay === "close_viewer") {
            if (typeof msg.connId !== "string") return;
            const viewer = registeredSession.activeViewer;
            if (viewer !== null && viewer.connId === msg.connId) {
              registeredSession.activeViewer = null;
              viewer.closeNotified = true;
              const code = typeof msg.code === "number" ? msg.code : 1000;
              const reason = typeof msg.reason === "string" ? msg.reason : "";
              viewer.ws.close(code, reason);
            }
          }
        });
      });
      return;
    }

    // Viewer stream leg: WSS /s/:ticket/stream
    const streamMatch = STREAM_PATH_RE.exec(pathname);
    if (streamMatch !== null) {
      const ticket = streamMatch[1]!;
      const session = sessions.get(ticket);
      if (
        session === undefined ||
        session.tornDown ||
        session.brokerWs.readyState !== WebSocket.OPEN
      ) {
        writeRawHttpError(socket, 404, "Not Found");
        return;
      }
      if (!isAllowedViewerOrigin(req, session.publicOrigin)) {
        writeRawHttpError(socket, 403, "Forbidden");
        return;
      }
      if (!hasValidShareCookie(req, session)) {
        writeRawHttpError(socket, 401, "Unauthorized");
        return;
      }

      wss.handleUpgrade(req, socket, head, (viewerWs) => {
        viewerWs.on("error", () => undefined);
        if (closed || session.tornDown || session.brokerWs.readyState !== WebSocket.OPEN) {
          viewerWs.close(1000, "share_stopped");
          return;
        }
        const prior = session.activeViewer;
        if (prior !== null && prior.ws !== viewerWs) {
          session.activeViewer = null;
          notifyViewerClosed(session, prior, 4000, "replaced_by_reconnect");
          try {
            prior.ws.close(4000, "replaced_by_reconnect");
          } catch {
            prior.ws.terminate();
          }
        }
        const connId = randomBytes(12).toString("base64url");
        const viewer = { connId, ws: viewerWs, closeNotified: false };
        session.activeViewer = viewer;
        sendBrokerJson(session.brokerWs, {
          relay: "viewer_open",
          connId,
          url: req.url ?? `/s/${ticket}/stream`,
        });
        viewerWs.on("message", (raw) => {
          if (session.tornDown || session.activeViewer !== viewer) return;
          sendBrokerJson(session.brokerWs, {
            relay: "from_viewer",
            connId,
            data: rawDataToUtf8(raw),
          });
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
      return;
    }

    writeRawHttpError(socket, 404, "Not Found");
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const port = (server.address() as AddressInfo).port;
  const httpBase = `http://127.0.0.1:${port}`;
  const wsBase = `ws://127.0.0.1:${port}`;

  let closePromise: Promise<void> | null = null;
  const close = (): Promise<void> => {
    if (closePromise !== null) return closePromise;
    closePromise = (async () => {
      closed = true;
      for (const session of [...sessions.values()]) {
        teardownSession(session, "server_closing");
      }
      sessions.clear();
      for (const client of [...wss.clients]) {
        try {
          client.terminate();
        } catch {
          // Ignore terminate errors.
        }
      }
      await new Promise<void>((resolve) => {
        wss.close(() => resolve());
      });
      await new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    })();
    return closePromise;
  };

  cleanups.push(() => close());

  return {
    close,
    httpBase,
    wsBase,
    port,
    state,
    createAccount: (email: string, displayName: string) => {
      const id = `acct_${randomBytes(8).toString("hex")}`;
      state.accounts.set(id, { id, email, displayName });
      return { id };
    },
    issueAgentSession: (accountId: string) => {
      const token = `mcp_session_${randomBytes(24).toString("base64url")}`;
      state.agentTokens.set(token, { token, accountId });
      return token;
    },
    issuePairedMachineToken: (accountId: string) => {
      const token = `tsm_${randomBytes(24).toString("base64url")}`;
      state.machineTokens.set(token, { token, accountId });
      return token;
    },
    issueWebSessionCookie: (accountId: string) => {
      const token = `web_sess_${randomBytes(24).toString("base64url")}`;
      state.webSessions.set(token, { token, accountId });
      return `${WEB_SESSION_COOKIE_NAME}=${token}`;
    },
  };
}

function waitForOpen(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
}

function nextMessage(ws: WebSocket, timeoutMs = 3_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", onMsg);
      reject(new Error(`Timed out waiting for WS message after ${timeoutMs}ms`));
    }, timeoutMs);
    const onMsg = (data: WebSocket.RawData) => {
      clearTimeout(timer);
      const text = typeof data === "string" ? data : Buffer.from(data as Buffer).toString("utf8");
      resolve(text);
    };
    ws.once("message", onMsg);
  });
}

describe("First-party live.trustysquire.ai WebSocket relay end-to-end (zero cloudflared)", () => {
  it("resolves default CLI/SDK production API origin (trusty-squire-api.fly.dev) to wss://live.trustysquire.ai/v1/share/relay", async () => {
    expect(DEFAULT_API_BASE_URL).toBe("https://trusty-squire-api.fly.dev");
    expect(resolveShareRelayUrl({})).toBe(DEFAULT_PRODUCTION_SHARE_RELAY_ORIGIN);
    expect(resolveShareRelayUrl({}, DEFAULT_API_BASE_URL)).toBe("https://live.trustysquire.ai");
    expect(resolveShareRelayUrl({}, "https://api.trustysquire.ai")).toBe(
      "https://live.trustysquire.ai",
    );
    expect(resolveShareRelayUrl({}, "https://trustysquire.ai")).toBe(
      "https://live.trustysquire.ai",
    );
    expect(resolveShareRelayUrl({}, "http://127.0.0.1:43210")).toBe("http://127.0.0.1:43210");
    expect(
      resolveShareRelayUrl({ TRUSTY_SQUIRE_API_BASE: "https://staging.example.test/api" }),
    ).toBe("https://staging.example.test");
    expect(
      resolveShareRelayUrl(
        { TRUSTY_SQUIRE_SHARE_RELAY_URL: "https://custom-live.trustysquire.ai/" },
        "http://127.0.0.1:43210",
      ),
    ).toBe("https://custom-live.trustysquire.ai");
    expect(toRelayWebSocketUrl("https://live.trustysquire.ai")).toBe(
      "wss://live.trustysquire.ai/v1/share/relay",
    );
    expect(toRelayWebSocketUrl("http://127.0.0.1:43210")).toBe(
      "ws://127.0.0.1:43210/v1/share/relay",
    );

    // Prove an unconfigured ShareGateway given the default CLI apiBase opens wss://live.trustysquire.ai/v1/share/relay
    // and sends structured registration metadata (no HTML payload).
    const openedTargets: Array<{ url: string; headers: Record<string, string>; sent: string[] }> = [];
    const gateway = new ShareGateway({
      env: { PATH: "" },
      relayOptions: {
        pingIntervalMs: 0,
        createWebSocket: (url, wsOpts) => {
          const sent: string[] = [];
          openedTargets.push({ url, headers: wsOpts.headers, sent });
          const fakeWs = Object.assign(new EventEmitter(), {
            readyState: WebSocket.OPEN as number,
            bufferedAmount: 0,
            send: (data: string) => {
              sent.push(data);
              const parsed = JSON.parse(data) as { relay?: string };
              if (parsed.relay === "register") {
                queueMicrotask(() => {
                  fakeWs.emit(
                    "message",
                    JSON.stringify({
                      relay: "ready",
                      ticket: "fake_live_ticket_1234567890",
                      url: "https://live.trustysquire.ai/s/fake_live_ticket_1234567890/",
                    }),
                  );
                });
              }
            },
            close: () => {
              fakeWs.readyState = WebSocket.CLOSED;
              fakeWs.emit("close", 1000, Buffer.alloc(0));
            },
            terminate: () => {
              fakeWs.readyState = WebSocket.CLOSED;
              fakeWs.emit("close", 1006, Buffer.alloc(0));
            },
            ping: () => undefined,
          });
          queueMicrotask(() => fakeWs.emit("open"));
          return fakeWs as unknown as WebSocket;
        },
      },
    });
    cleanups.push(() => gateway.close());

    const handle = await gateway.registerShare({
      token: "unused-local-token-1234567890",
      html: "<script>never-sent</script>",
      handoffBaseUrl: "https://trustysquire.ai",
      relayAuth: {
        kind: "ceremony",
        setupCode: "setup_code_123",
        handoffCapability: "cap_secret_456",
        apiBase: DEFAULT_API_BASE_URL,
      },
      onViewerConnected: () => undefined,
    });
    expect(openedTargets).toHaveLength(1);
    expect(openedTargets[0]!.url).toBe("wss://live.trustysquire.ai/v1/share/relay");
    expect(openedTargets[0]!.headers["x-setup-code"]).toBe("setup_code_123");
    expect(openedTargets[0]!.headers["x-handoff-capability"]).toBe("cap_secret_456");
    const registerPayload = JSON.parse(openedTargets[0]!.sent[0]!) as Record<string, unknown>;
    expect(registerPayload.relay).toBe("register");
    expect(registerPayload.html).toBeUndefined();
    expect(handle.url).toBe("https://live.trustysquire.ai/s/fake_live_ticket_1234567890/");
    handle.unregister();
  });

  it("ceremony (/c/:shortCode) registers via outbound ShareRelay with zero cloudflared, redirects slashless URLs before redemption, serves shipped viewer, swaps ticket->cookie, relays frames + input, and completes /handoff", async () => {
    const api = await startShareRelayHarness({
      relayPublicOrigin: "https://live.trustysquire.ai",
      flyMachineId: "e82d93a1f04c81",
    });

    // 1. Initiate an install ceremony on the relay harness.
    const initRes = await fetch(`${api.httpBase}/v1/mcp/install/initiate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent_identity: "claude-code" }),
    });
    expect(initRes.status).toBe(201);
    const initBody = (await initRes.json()) as {
      setup_code: string;
      confirm_url: string;
      handoff_capability: string;
    };

    // 2. Default ShareGateway with PATH="" (zero cloudflared binary) and NO local-only/named-tunnel/tunnelFactory.
    const gateway = new ShareGateway({
      env: {
        PATH: "",
        TRUSTY_SQUIRE_SHARE_RELAY_URL: api.httpBase,
      },
    });
    cleanups.push(() => gateway.close());

    const viewerEvents: { reqUrl?: string | undefined; receivedFromViewer: string[] } = {
      receivedFromViewer: [],
    };
    let activeShareHandle: Awaited<ReturnType<ShareGateway["registerShare"]>> | null = null;
    let activeViewerWs: WebSocket | null = null;

    const fakeTab: CeremonyTab = {
      navigate: async () => undefined,
      observe: async () => [],
      click: async () => undefined,
      fetchText: async () => null,
      startLiveShare: async (shareOpts) => {
        expect(shareOpts?.relayAuth).toEqual({
          kind: "ceremony",
          setupCode: initBody.setup_code,
          handoffCapability: initBody.handoff_capability,
          apiBase: api.httpBase,
        });
        activeShareHandle = await gateway.registerShare({
          token: "unused-local-token-1234567890",
          html: "<!doctype html><html><body>ignored-broker-html</body></html>",
          handoffBaseUrl: shareOpts?.handoffBaseUrl ?? "https://trustysquire.ai",
          ...(shareOpts?.relayAuth !== undefined ? { relayAuth: shareOpts.relayAuth } : {}),
          ...(shareOpts?.ttlMs !== undefined ? { ttlMs: shareOpts.ttlMs } : {}),
          ...(shareOpts?.onTunnelRecovered !== undefined
            ? { onTunnelRecovered: shareOpts.onTunnelRecovered }
            : {}),
          onViewerConnected: (ws: WebSocket, req: IncomingMessage) => {
            viewerEvents.reqUrl = req.url;
            activeViewerWs = ws;
            ws.send(JSON.stringify({ type: "frame", data: "ceremony-frame-1" }));
            ws.on("message", (data) => {
              viewerEvents.receivedFromViewer.push(Buffer.from(data as Buffer).toString("utf8"));
            });
          },
        });
        return {
          url: activeShareHandle.url,
          sendHandoff: (handoffUrl?: string) =>
            handoffUrl !== undefined ? activeShareHandle!.publishHandoff(handoffUrl) : false,
          stop: async () => {
            activeShareHandle?.unregister();
          },
        };
      },
      close: async () => undefined,
    };

    const host = new BrokerCeremonyHost({
      profileDir: "/tmp/relay-e2e-profile",
      openTab: async () => fakeTab,
      logoutProviders: async () => undefined,
      expose: async (input) =>
        await exposeCeremonyDisplay(input, {
          platform: "linux",
          checkAlreadyVisible: () => ({ visible: false }),
        }),
      pollStatus: async () => ({ status: "pending" }),
      finalize: async () => {
        throw new Error("not reached");
      },
      writeAgentConfigs: async () => undefined,
      detectProviders: async () => [],
      log: () => undefined,
    });
    cleanups.push(() => host.shutdown());

    const view = await host.start({
      action: "start",
      confirmUrl: initBody.confirm_url,
      setupCode: initBody.setup_code,
      handoffCapability: initBody.handoff_capability,
      apiBase: api.httpBase,
      ttlMs: 60_000,
      callerHasDisplay: false,
      finalize: {
        baseSession: {
          api_base_url: api.httpBase,
          saved_at: new Date().toISOString(),
        },
        applyServerPrefs: false,
        agentConfigs: [],
      },
    });

    expect(view.state).toBe("live");
    if (view.state !== "live" || view.browser_location.kind !== "virtual") {
      throw new Error(`Expected virtual live view, got ${JSON.stringify(view)}`);
    }
    expect(view.browser_location.url).toMatch(/^https:\/\/trustysquire\.ai\/c\/[A-Za-z0-9]{10}$/);
    const shortCode = view.browser_location.url.split("/c/")[1]!;

    // 3. GET /c/:shortCode redirects 303 to https://live.trustysquire.ai/s/<ticket>/ (never trycloudflare).
    const shortRes = await fetch(`${api.httpBase}/c/${shortCode}`, { redirect: "manual" });
    expect(shortRes.status).toBe(303);
    const upstreamLocation = shortRes.headers.get("location")!;
    expect(upstreamLocation).toMatch(/^https:\/\/live\.trustysquire\.ai\/s\/e82d93a1f04c81\.[A-Za-z0-9_-]+\/$/);
    expect(upstreamLocation).not.toContain("trycloudflare.com");

    const ticket = upstreamLocation.split("/s/")[1]!.replace(/\/$/, "");

    // 4. HEAD does not burn ticket; slashless GET redirects 302 before redemption;
    //    GET /s/<ticket>/ serves the shipped viewer and swaps ticket for cookie; replay returns 410.
    expect((await fetch(`${api.httpBase}/s/${ticket}/`, { method: "HEAD" })).status).toBe(405);
    const slashlessRes = await fetch(`${api.httpBase}/s/${ticket}`, { redirect: "manual" });
    expect(slashlessRes.status).toBe(302);
    expect(slashlessRes.headers.get("location")).toBe(`/s/${ticket}/`);
    expect(slashlessRes.headers.get("set-cookie")).toBeNull();

    const pageRes = await fetch(`${api.httpBase}/s/${ticket}/`);
    expect(pageRes.status).toBe(200);
    const viewerHtml = await pageRes.text();
    expect(viewerHtml).toContain('data-handoff-base="https://trustysquire.ai"');
    expect(viewerHtml).not.toContain("ignored-broker-html");
    const cookiePair = (pageRes.headers.get("set-cookie") ?? "").split(";")[0]!;
    expect(cookiePair.startsWith(`${SHARE_SESSION_COOKIE_NAME}=`)).toBe(true);
    expect((await fetch(`${api.httpBase}/s/${ticket}/`)).status).toBe(410);

    // 5. Viewer connects WSS /s/<ticket>/stream with query params and exchanges frames bidirectionally.
    const viewerWs = new WebSocket(`${api.wsBase}/s/${ticket}/stream?frameInput=1&w=390&h=844&dpr=3`, {
      headers: {
        origin: "https://live.trustysquire.ai",
        cookie: cookiePair,
      },
    });
    cleanups.push(() => viewerWs.terminate());
    const firstFramePromise = nextMessage(viewerWs);
    await waitForOpen(viewerWs);

    expect(await firstFramePromise).toBe(JSON.stringify({ type: "frame", data: "ceremony-frame-1" }));
    expect(viewerEvents.reqUrl).toBe(`/s/${ticket}/stream?frameInput=1&w=390&h=844&dpr=3`);

    const pointerInput = JSON.stringify({ type: "pointer", action: "down", x: 120, y: 240 });
    viewerWs.send(pointerInput);
    await vi.waitFor(() => expect(viewerEvents.receivedFromViewer).toContain(pointerInput));

    // 5b. Beeline-proxy-style cached-cookie reload + WS reconnect with updated ?w=&h=&dpr= query params.
    const reloadRes = await fetch(`${api.httpBase}/s/${ticket}/`, {
      headers: { cookie: cookiePair },
    });
    expect(reloadRes.status).toBe(200);
    const rotatedQuery = `/s/${ticket}/stream?frameInput=1&w=844&h=390&dpr=3`;
    const viewerWs2 = new WebSocket(`${api.wsBase}${rotatedQuery}`, {
      headers: {
        origin: "https://live.trustysquire.ai",
        cookie: cookiePair,
      },
    });
    cleanups.push(() => viewerWs2.terminate());
    const reconnectedFramePromise = nextMessage(viewerWs2);
    await waitForOpen(viewerWs2);
    expect(await reconnectedFramePromise).toBe(
      JSON.stringify({ type: "frame", data: "ceremony-frame-1" }),
    );
    expect(viewerEvents.reqUrl).toBe(rotatedQuery);

    // 6. Handoff returns 404 before publish; after publish, redirects 302 once and stays 410.
    expect(
      (
        await fetch(`${api.httpBase}/s/${ticket}/handoff`, {
          headers: { cookie: cookiePair },
          redirect: "manual",
        })
      ).status,
    ).toBe(404);
    const handoffTarget = "https://trustysquire.ai/install/channels?handoff=ceremony_tok_123";
    expect(activeShareHandle!.publishHandoff(handoffTarget)).toBe(true);
    await new Promise((r) => setTimeout(r, 30));
    const handoffRes = await fetch(`${api.httpBase}/s/${ticket}/handoff`, {
      headers: { cookie: cookiePair },
      redirect: "manual",
    });
    expect(handoffRes.status).toBe(302);
    expect(handoffRes.headers.get("location")).toBe(handoffTarget);
    expect(
      (
        await fetch(`${api.httpBase}/s/${ticket}/handoff`, {
          headers: { cookie: cookiePair },
          redirect: "manual",
        })
      ).status,
    ).toBe(410);

    expect(activeViewerWs).not.toBeNull();
    expect(gateway.activeShareCount()).toBe(1);
    await host.shutdown();
    expect(gateway.activeShareCount()).toBe(0);
  });

  it("takeover (/t/:attemptId) registers via outbound ShareRelay with session+machine auth, redirects to live.trustysquire.ai, and relays frames with zero cloudflared", async () => {
    const api = await startShareRelayHarness({
      relayPublicOrigin: "https://live.trustysquire.ai",
      flyMachineId: "c0ffee12345678",
    });
    const account = api.createAccount("takeover-relay@example.com", "Takeover User");
    const agentToken = api.issueAgentSession(account.id);
    const machineToken = api.issuePairedMachineToken(account.id);
    const webCookie = api.issueWebSessionCookie(account.id);

    const gateway = new ShareGateway({
      env: {
        PATH: "",
        TRUSTY_SQUIRE_SHARE_RELAY_URL: api.httpBase,
      },
    });
    cleanups.push(() => gateway.close());

    const apiClient = new ApiClient({
      apiBaseUrl: api.httpBase,
      agentSessionToken: agentToken,
      machineToken,
      accountId: account.id,
    });
    const coordinator = new BrokerTakeoverCoordinator();

    const receivedInputs: string[] = [];
    let handle: Awaited<ReturnType<ShareGateway["registerShare"]>> | null = null;
    const coordinated = await coordinator.acquireOrCoalesce({
      accountId: account.id,
      profileId: "default-profile",
      sessionId: "sess-takeover-1",
      realOrigin: "https://accounts.google.com",
      service: "google",
      quotedReason: "Solve CAPTCHA to finish login",
      notifyChannel: "auto",
      api: apiClient,
      startShare: async () => {
        handle = await gateway.registerShare({
          token: "unused-takeover-token-123456",
          html: "<!doctype html><html><body>ignored-takeover-html</body></html>",
          relayAuth: {
            kind: "session",
            agentSessionToken: agentToken,
            machineToken,
            apiBase: api.httpBase,
          },
          onViewerConnected: (ws) => {
            ws.send(JSON.stringify({ type: "frame", data: "takeover-frame-1" }));
            ws.on("message", (data) => {
              receivedInputs.push(Buffer.from(data as Buffer).toString("utf8"));
            });
          },
        });
        return {
          url: handle.url,
          expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
          control: "human",
        };
      },
    });
    cleanups.push(() => handle?.unregister());

    expect(coordinated.attemptId).toBeTruthy();
    expect(coordinated.share.url).toMatch(
      /^https:\/\/live\.trustysquire\.ai\/s\/c0ffee12345678\.[A-Za-z0-9_-]+\/$/,
    );
    expect(coordinated.share.url).not.toContain("trycloudflare.com");

    // Verify the takeover registration fixture enforces paired machine-token
    // auth and a broker session ID, matching production API validation.
    const noMachineRes = await fetch(`${api.httpBase}/v1/notify/heightened-auth`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${agentToken}`,
      },
      body: JSON.stringify({
        prompt_kind: "human_takeover",
        service: "google",
        profile_id: "default-profile",
        session_id: "sess-takeover-1",
        real_origin: "https://accounts.google.com",
        upstream_ticket_url: coordinated.share.url,
      }),
    });
    expect(noMachineRes.status).toBe(403);

    const noSessionIdRes = await fetch(`${api.httpBase}/v1/notify/heightened-auth`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${agentToken}`,
        "x-machine-token": machineToken,
      },
      body: JSON.stringify({
        prompt_kind: "human_takeover",
        service: "google",
        profile_id: "default-profile",
        real_origin: "https://accounts.google.com",
        upstream_ticket_url: coordinated.share.url,
      }),
    });
    expect(noSessionIdRes.status).toBe(400);

    // Owner opens /t/:attemptId confirmation page and submits CSRF-protected /t/:attemptId/open.
    const confirmRes = await fetch(`${api.httpBase}/t/${coordinated.attemptId}`, {
      headers: { cookie: webCookie, accept: "text/html" },
      redirect: "manual",
    });
    expect(confirmRes.status).toBe(200);
    const confirmHtml = await confirmRes.text();
    const csrfMatch = /name="csrf_token"\s+value="([^"]+)"/.exec(confirmHtml);
    expect(csrfMatch).not.toBeNull();
    const csrfCookie = (confirmRes.headers.get("set-cookie") ?? "").split(";")[0]!;

    const openRes = await fetch(`${api.httpBase}/t/${coordinated.attemptId}/open`, {
      method: "POST",
      headers: {
        cookie: `${webCookie}; ${csrfCookie}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: `csrf_token=${encodeURIComponent(csrfMatch![1]!)}`,
      redirect: "manual",
    });
    expect(openRes.status).toBe(303);
    const redirectedUrl = openRes.headers.get("location")!;
    expect(redirectedUrl).toBe(coordinated.share.url);

    // Viewer redeems ticket on ShareRelay and streams bidirectionally.
    const ticket = redirectedUrl.split("/s/")[1]!.replace(/\/$/, "");
    const pageRes = await fetch(`${api.httpBase}/s/${ticket}/`);
    expect(pageRes.status).toBe(200);
    const pageHtml = await pageRes.text();
    expect(pageHtml).toContain('new URL("stream", location.href)');
    expect(pageHtml).not.toContain("ignored-takeover-html");
    const shareCookie = (pageRes.headers.get("set-cookie") ?? "").split(";")[0]!;

    const viewerWs = new WebSocket(`${api.wsBase}/s/${ticket}/stream`, {
      headers: { origin: "https://live.trustysquire.ai", cookie: shareCookie },
    });
    cleanups.push(() => viewerWs.terminate());
    const framePromise = nextMessage(viewerWs);
    await waitForOpen(viewerWs);
    expect(await framePromise).toBe(JSON.stringify({ type: "frame", data: "takeover-frame-1" }));

    const keyInput = JSON.stringify({ type: "key", action: "press", key: "Enter" });
    viewerWs.send(keyInput);
    await vi.waitFor(() => expect(receivedInputs).toContain(keyInput));
  });

  it("auto-reconnects when the broker<->relay WS drops before GET redemption, and refuses rotation if relay drops AFTER GET redemption and BEFORE viewer WS opens", async () => {
    const firstServer = await startShareRelayHarness();
    const sharedState = firstServer.state;
    const pinnedPort = firstServer.port;
    const account = firstServer.createAccount("reconnect-relay@example.com", "Reconnect User");
    const agentToken = firstServer.issueAgentSession(account.id);

    const gateway = new ShareGateway({
      env: { PATH: "" },
      relayOptions: {
        reconnectBaseDelayMs: 40,
        reconnectMaxAttempts: 5,
        pingIntervalMs: 0,
      },
    });
    cleanups.push(() => gateway.close());

    const recoveredUrls: string[] = [];
    let diedCount = 0;

    const handle = await gateway.registerShare({
      token: "unused-local-reconnect-123456",
      html: "<!doctype html><html><body>ignored</body></html>",
      relayAuth: {
        kind: "session",
        agentSessionToken: agentToken,
        apiBase: firstServer.httpBase,
      },
      onTunnelRecovered: (newUrl) => {
        recoveredUrls.push(newUrl);
      },
      onTunnelDied: () => {
        diedCount += 1;
      },
      onViewerConnected: (ws) => {
        ws.send(JSON.stringify({ type: "frame", data: "post-reconnect-frame" }));
      },
    });
    cleanups.push(() => handle.unregister());

    const initialUrl = handle.url;
    expect(initialUrl).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${pinnedPort}/s/[A-Za-z0-9_-]+/$`));

    // 1. Drop relay BEFORE any viewer GET redemption -> rotates cleanly via onTunnelRecovered.
    await firstServer.close();
    const secondServer = await startShareRelayHarness({
      port: pinnedPort,
      state: sharedState,
    });

    await vi.waitFor(() => expect(recoveredUrls).toHaveLength(1), { timeout: 4_000 });
    expect(diedCount).toBe(0);
    const recoveredUrl = recoveredUrls[0]!;
    expect(recoveredUrl).not.toBe(initialUrl);
    expect(handle.url).toBe(recoveredUrl);
    expect((await fetch(initialUrl)).status).toBe(404);

    // 2. Viewer redeems recoveredUrl via GET (receives cookie), but does NOT open viewer WS yet.
    const pageRes = await fetch(recoveredUrl);
    expect(pageRes.status).toBe(200);
    expect((pageRes.headers.get("set-cookie") ?? "").startsWith(`${SHARE_SESSION_COOKIE_NAME}=`)).toBe(
      true,
    );
    // Allow the broker to process `{ relay: "ticket_redeemed" }`.
    await new Promise((r) => setTimeout(r, 40));

    // 3. Relay drops in the window AFTER GET redemption and BEFORE viewer WS opens ->
    //    broker MUST NOT rotate the redeemed URL; it must call onTunnelDied instead.
    await secondServer.close();
    await startShareRelayHarness({
      port: pinnedPort,
      state: sharedState,
    });

    await vi.waitFor(() => expect(diedCount).toBe(1), { timeout: 4_000 });
    await new Promise((r) => setTimeout(r, 150));
    expect(recoveredUrls).toHaveLength(1);
    expect(handle.url).toBe(recoveredUrl);
  });

  it("finishes ceremony after permanent handoff-token refusal by explicitly publishing validated /install/channels fallback before broadcasting handoff", async () => {
    const api = await startShareRelayHarness({
      relayPublicOrigin: "https://live.trustysquire.ai",
      flyMachineId: "e82d93a1f04c81",
    });

    const initRes = await fetch(`${api.httpBase}/v1/mcp/install/initiate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent_identity: "claude-code" }),
    });
    expect(initRes.status).toBe(201);
    const initBody = (await initRes.json()) as {
      setup_code: string;
      confirm_url: string;
      handoff_capability: string;
    };

    const gateway = new ShareGateway({
      env: {
        PATH: "",
        TRUSTY_SQUIRE_SHARE_RELAY_URL: api.httpBase,
      },
    });
    cleanups.push(() => gateway.close());

    // Minimal fake SquirewrightDriver driving the REAL `createSquirewrightLiveShareProvider`
    // so `sendHandoff(undefined)` executes the production fallback publication path.
    const fakeDriver = {
      transportKind: "pipe" as const,
      client: {
        send: async (method: string) => {
          if (method === "Page.getLayoutMetrics") {
            return { cssVisualViewport: { clientWidth: 1280, clientHeight: 720 } };
          }
          if (method === "Page.captureScreenshot") {
            return { data: Buffer.from("fake-jpeg-bytes").toString("base64") };
          }
          return {};
        },
        onEvent: () => () => undefined,
        onClose: () => () => undefined,
      },
      getPageCdpSessionId: () => "cdp-ceremony-1",
      getPageUrlAndOrigin: () => ({
        url: "https://trustysquire.ai/install",
        origin: "https://trustysquire.ai",
      }),
      pendingDialogs: () => [],
      maskOutput: (s: string) => s,
      isCardMaskActive: () => false,
      isCeremonySilenced: () => false,
      hasProxyAuth: () => false,
      onDialogsChanged: () => () => undefined,
      onPageLifecycle: () => () => undefined,
      onFileChooserOpened: () => () => undefined,
      onFedCmDialogShown: () => () => undefined,
      onFedCmDialogClosed: () => () => undefined,
      registerLiveShareAuthHandler: () => () => undefined,
      resolveSelectAtPoint: async () => null,
      resolveFocusedSelect: async () => null,
      applySelectOption: async () => false,
      respondToFileChooser: async () => undefined,
      respondToAuthChallenge: async () => undefined,
      resolveFileInputAccept: async () => undefined,
      listPages: async () => [],
      respondToDialog: async () => undefined,
      adoptPopup: () => undefined,
    } as unknown as SquirewrightDriver;

    let provider: ReturnType<typeof createSquirewrightLiveShareProvider> | null = null;
    const fakeTab: CeremonyTab = {
      navigate: async () => undefined,
      observe: async () => [],
      click: async () => undefined,
      fetchText: async () => null,
      startLiveShare: async (shareOpts) => {
        provider = createSquirewrightLiveShareProvider(fakeDriver, {
          gateway,
          ...(shareOpts?.handoffBaseUrl !== undefined
            ? { handoffBaseUrl: shareOpts.handoffBaseUrl }
            : {}),
          ...(shareOpts?.relayAuth !== undefined ? { relayAuth: shareOpts.relayAuth } : {}),
          ...(shareOpts?.ttlMs !== undefined ? { lifetimeMs: shareOpts.ttlMs } : {}),
          isFrameUniformBlank: async () => false,
        });
        const started = await provider.startShare({
          handle: {
            contextId: asOpaqueContextId("ctx-ceremony"),
            pageId: asOpaquePageId("page-ceremony"),
            docGen: asDocumentGeneration(1),
          },
          mode: "takeover",
        });
        return {
          url: started.url,
          sendHandoff: (handoffUrl?: string) => provider!.sendHandoff(handoffUrl),
          stop: async () => {
            await provider?.stopShare();
          },
        };
      },
      close: async () => undefined,
    };

    let triggerFinish = false;
    const host = new BrokerCeremonyHost({
      profileDir: "/tmp/relay-e2e-fallback-profile",
      openTab: async () => fakeTab,
      logoutProviders: async () => undefined,
      expose: async (input) =>
        await exposeCeremonyDisplay(input, {
          platform: "linux",
          checkAlreadyVisible: () => ({ visible: false }),
        }),
      pollStatus: async () =>
        triggerFinish
          ? {
              status: "claimed",
              agent_session_token: "mcp_session_claimed_tok",
              account_id: "acct_finish_1",
              finished: true,
            }
          : { status: "pending" },
      // Permanent handoff-token refusal (e.g. HTTP 403/404/410 from /handoff).
      fetchHandoff: async () => ({ kind: "unavailable" }),
      finalize: async () => ({
        account_id: "acct_finish_1",
        agent_session_token: "mcp_session_claimed_tok",
        api_base_url: api.httpBase,
        saved_at: new Date().toISOString(),
      }),
      writeAgentConfigs: async () => undefined,
      detectProviders: async () => [],
      log: () => undefined,
      pollIntervalMs: 25,
      handoffGraceMs: 400,
    });
    cleanups.push(() => host.shutdown());

    const view = await host.start({
      action: "start",
      confirmUrl: initBody.confirm_url,
      setupCode: initBody.setup_code,
      handoffCapability: initBody.handoff_capability,
      apiBase: api.httpBase,
      ttlMs: 60_000,
      callerHasDisplay: false,
      finalize: {
        baseSession: {
          api_base_url: api.httpBase,
          saved_at: new Date().toISOString(),
        },
        applyServerPrefs: false,
        agentConfigs: [],
      },
    });
    expect(view.state).toBe("live");
    if (view.state !== "live" || view.browser_location.kind !== "virtual") {
      throw new Error(`Expected virtual live view, got ${JSON.stringify(view)}`);
    }
    const shortCode = view.browser_location.url.split("/c/")[1]!;
    const shortRes = await fetch(`${api.httpBase}/c/${shortCode}`, { redirect: "manual" });
    expect(shortRes.status).toBe(303);
    const ticket = shortRes.headers.get("location")!.split("/s/")[1]!.replace(/\/$/, "");

    // Viewer redeems ticket; before Finish, /handoff returns 404 (not published yet).
    const pageRes = await fetch(`${api.httpBase}/s/${ticket}/`);
    expect(pageRes.status).toBe(200);
    const cookiePair = (pageRes.headers.get("set-cookie") ?? "").split(";")[0]!;
    expect(
      (
        await fetch(`${api.httpBase}/s/${ticket}/handoff`, {
          headers: { cookie: cookiePair },
          redirect: "manual",
        })
      ).status,
    ).toBe(404);

    // Connect viewer WS and listen for `{ type: "handoff" }`.
    const viewerWs = new WebSocket(`${api.wsBase}/s/${ticket}/stream`, {
      headers: { origin: "https://live.trustysquire.ai", cookie: cookiePair },
    });
    cleanups.push(() => viewerWs.terminate());
    const handoffReceived = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for WS handoff")), 4_000);
      viewerWs.on("message", (raw) => {
        try {
          const parsed = JSON.parse(Buffer.from(raw as Buffer).toString("utf8")) as {
            type?: string;
          };
          if (parsed.type === "handoff") {
            clearTimeout(timer);
            resolve();
          }
        } catch {
          // Ignore non-JSON.
        }
      });
    });
    await waitForOpen(viewerWs);

    // Finish the ceremony while `fetchHandoff` permanently refuses the one-time token.
    triggerFinish = true;
    await handoffReceived;

    // Following the viewer's `/handoff` redirect MUST succeed with 302 to validated
    // `https://trustysquire.ai/install/channels` (NOT 404), and remain single-use (410 on replay).
    const handoffRes = await fetch(`${api.httpBase}/s/${ticket}/handoff`, {
      headers: { cookie: cookiePair },
      redirect: "manual",
    });
    expect(handoffRes.status).toBe(302);
    expect(handoffRes.headers.get("location")).toBe("https://trustysquire.ai/install/channels");

    const replayHandoff = await fetch(`${api.httpBase}/s/${ticket}/handoff`, {
      headers: { cookie: cookiePair },
      redirect: "manual",
    });
    expect(replayHandoff.status).toBe(410);
  });
});
