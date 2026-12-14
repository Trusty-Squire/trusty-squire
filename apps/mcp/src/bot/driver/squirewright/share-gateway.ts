// Broker-wide shared loopback HTTP/WS gateway & on-demand tunnel manager for
// raw-CDP live browser shares.
//
// Security invariants enforced centrally at the gateway boundary:
// 1. Single-use URL ticket -> `HttpOnly; SameSite=Strict` cookie swap on first
//    HTTP GET. Replaying the bare URL without the cookie returns 410 Gone, while
//    the legitimate viewer holding the cookie can reload or reconnect (e.g.
//    after switching to a 2FA app on mobile).
// 2. Strict WebSocket `Origin` validation on upgrade: requires a non-empty
//    `Origin` header matching an exact approved scheme+host+port origin
//    (rejects missing or cross-origin/scheme-mismatched upgrades with 403).
// 3. Single controlling viewer per share (non-cookie connections are rejected;
//    a reconnect carrying the same valid cookie cleanly replaces the prior
//    socket).
// 4. Named tunnels (`TS_LOGIN_PUBLIC_HOSTNAME` + `TS_LOGIN_LOCAL_PORT`) bind
//    directly to the configured ingress port. On-demand quick tunnels tear down
//    after an idle grace window once zero shares remain active, and recover
//    automatically in place when a quick tunnel dies while shares are active.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import {
  namedTunnelConfig,
  startQuickViewTunnel,
  type NamedLoginTunnel,
} from "../../xvfb-display.js";

export type SquirewrightShareTunnel = {
  url: string;
  close: () => Promise<void>;
  alive?: () => boolean;
};

export type SquirewrightShareTunnelFactory = (port: number) => Promise<SquirewrightShareTunnel>;

export const SHARE_SESSION_COOKIE_NAME = "ts_share_session";
const DEFAULT_QUICK_TUNNEL_IDLE_TEARDOWN_MS = 60_000;
const TUNNEL_WATCHDOG_INTERVAL_MS = 100;

export interface ShareGatewayRoute {
  readonly token: string;
  readonly html: string;
  /** Server-baked install origin for fixed `/install/channels` handoff validation. */
  readonly handoffBaseUrl?: string;
  onViewerConnected(ws: WebSocket, req: IncomingMessage): void;
  /** Invoked when a dead quick tunnel was replaced with a fresh upstream ticket URL. */
  onTunnelRecovered?(newUrl: string): void;
  /** Invoked only when tunnel recovery fails and the share can no longer be reached. */
  onTunnelDied?(): void;
}

export interface RegisteredShareHandle {
  readonly token: string;
  readonly basePath: string;
  readonly url: string;
  /** Store a validated one-time `/install/channels` handoff URL server-side (never sent over WS). */
  publishHandoff(handoffUrl: string): boolean;
  unregister(): void;
}

export interface ShareGatewayOptions {
  readonly tunnelFactory?: SquirewrightShareTunnelFactory;
  readonly quickTunnelIdleTeardownMs?: number;
  readonly env?: NodeJS.ProcessEnv;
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

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function isAllowedWebSocketOrigin(
  req: IncomingMessage,
  allowedPublicOrigin: string | null,
  expectedSecure: boolean,
): boolean {
  const originHeader = req.headers.origin;
  if (typeof originHeader !== "string" || originHeader.trim().length === 0) {
    return false;
  }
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
  if (allowedPublicOrigin !== null) {
    try {
      allowedOrigins.add(new URL(allowedPublicOrigin).origin.toLowerCase());
    } catch {
      // Ignore malformed public origin.
    }
  }
  const hostHeader =
    (typeof req.headers["x-forwarded-host"] === "string"
      ? req.headers["x-forwarded-host"].split(",")[0]?.trim()
      : undefined) ?? req.headers.host;
  if (typeof hostHeader === "string" && hostHeader.length > 0) {
    const scheme = expectedSecure ? "https" : "http";
    try {
      allowedOrigins.add(new URL(`${scheme}://${hostHeader}`).origin.toLowerCase());
    } catch {
      // Ignore malformed host header.
    }
  }
  return allowedOrigins.has(normalizedOrigin);
}

export function validateFixedChannelsHandoffUrl(
  candidate: string,
  handoffBaseUrl: string | undefined,
): string | null {
  if (typeof handoffBaseUrl !== "string" || handoffBaseUrl.trim().length === 0) return null;
  let base: URL;
  let target: URL;
  try {
    base = new URL(handoffBaseUrl.trim());
    target = new URL(candidate, base);
  } catch {
    return null;
  }
  const allowedProto =
    target.protocol === "https:" ||
    (target.protocol === "http:" &&
      (target.hostname === "127.0.0.1" || target.hostname === "localhost"));
  if (!allowedProto) return null;
  if (target.origin !== base.origin) return null;
  if (target.pathname !== "/install/channels") return null;
  return target.toString();
}

interface ActiveRouteState {
  currentToken: string;
  readonly route: ShareGatewayRoute;
  readonly cookieSecret: string;
  tokenConsumed: boolean;
  handoffTargetUrl: string | null;
  handoffConsumed: boolean;
  controllingSocket: WebSocket | null;
}

/**
 * Single broker-owned loopback HTTP + WebSocket gateway that multiplexes
 * concurrent live shares by 256-bit bearer path `/s/<token>/`.
 */
export class ShareGateway {
  private readonly tunnelFactory?: SquirewrightShareTunnelFactory;
  private readonly quickTunnelIdleTeardownMs: number;
  private readonly env: NodeJS.ProcessEnv;

  private server: Server | null = null;
  private wss: WebSocketServer | null = null;
  private port: number | null = null;
  private serverStartPromise: Promise<number> | null = null;
  private tunnel: SquirewrightShareTunnel | null = null;
  private tunnelIsQuickFallback = false;
  private tunnelPreparePromise: Promise<string> | null = null;
  private tunnelRecoveryPromise: Promise<void> | null = null;
  private tunnelWatchdog: ReturnType<typeof setInterval> | null = null;
  private idleTunnelTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  private readonly routes = new Map<string, ActiveRouteState>();

  constructor(options: ShareGatewayOptions = {}) {
    if (options.tunnelFactory !== undefined) {
      this.tunnelFactory = options.tunnelFactory;
    }
    this.quickTunnelIdleTeardownMs = Math.max(
      0,
      options.quickTunnelIdleTeardownMs ?? DEFAULT_QUICK_TUNNEL_IDLE_TEARDOWN_MS,
    );
    this.env = options.env ?? process.env;
  }

  private isLocalOnly(): boolean {
    return (
      this.env.TRUSTY_SQUIRE_SHARE_LOCAL_ONLY === "1" ||
      this.env.TRUSTY_SQUIRE_SHARE_LOCAL_ONLY === "true"
    );
  }

  private resolveNamedTunnel(): NamedLoginTunnel | null {
    if (this.tunnelFactory !== undefined || this.isLocalOnly()) return null;
    return namedTunnelConfig(this.env);
  }

  private resolveTunnelBaseUrl(): string | null {
    if (this.tunnel !== null) return this.tunnel.url;
    const named = this.resolveNamedTunnel();
    if (named !== null) return `https://${named.hostname}`;
    if (this.port !== null && this.isLocalOnly()) {
      return `http://127.0.0.1:${this.port}`;
    }
    return null;
  }

  /** Loopback port the gateway HTTP/WS server is currently listening on, if started. */
  listeningPort(): number | null {
    return this.port;
  }

  private clearIdleTunnelTimer(): void {
    if (this.idleTunnelTimer !== null) {
      clearTimeout(this.idleTunnelTimer);
      this.idleTunnelTimer = null;
    }
  }

  private scheduleIdleQuickTunnelTeardown(): void {
    this.clearIdleTunnelTimer();
    if (!this.tunnelIsQuickFallback || this.routes.size > 0 || this.tunnel === null) return;
    if (this.quickTunnelIdleTeardownMs === 0) {
      void this.teardownTunnel();
      return;
    }
    this.idleTunnelTimer = setTimeout(() => {
      this.idleTunnelTimer = null;
      if (this.routes.size === 0 && this.tunnelIsQuickFallback) {
        void this.teardownTunnel();
      }
    }, this.quickTunnelIdleTeardownMs);
    this.idleTunnelTimer.unref();
  }

  private async ensureServer(): Promise<number> {
    if (this.server !== null && this.port !== null) return this.port;
    if (this.serverStartPromise !== null) return await this.serverStartPromise;

    const start = (async (): Promise<number> => {
      const named = this.resolveNamedTunnel();
      const bindPort = named !== null ? named.port : 0;

      const wss = new WebSocketServer({ noServer: true, maxPayload: 20 * 1024 * 1024 });
      const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        this.handleHttpRequest(req, res);
      });
      server.on("upgrade", (req, socket, head) => {
        this.handleUpgrade(req, socket, head, wss);
      });

      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(bindPort, "127.0.0.1", () => {
          server.removeListener("error", reject);
          resolve();
        });
      });

      if (this.closed) {
        wss.close();
        await new Promise<void>((resolve) => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        });
        throw new Error("share_gateway_closed");
      }

      const address = server.address() as AddressInfo;
      this.server = server;
      this.wss = wss;
      this.port = address.port;
      return address.port;
    })().finally(() => {
      this.serverStartPromise = null;
    });

    this.serverStartPromise = start;
    return await start;
  }

  private async ensureTunnelBaseUrl(signal?: AbortSignal): Promise<string> {
    const port = await this.ensureServer();
    if (this.isLocalOnly()) {
      return `http://127.0.0.1:${port}`;
    }

    // Named tunnel configured in environment (primary production path when no
    // custom tunnelFactory is injected). Server is already bound on `named.port`.
    const named = this.resolveNamedTunnel();
    if (named !== null) {
      return `https://${named.hostname}`;
    }

    if (this.tunnel !== null) {
      if (this.tunnel.alive?.() !== false) {
        return this.tunnel.url;
      }
      await this.teardownTunnel();
    }

    if (this.tunnelPreparePromise === null) {
      const factory = this.tunnelFactory ?? startQuickViewTunnel;
      const isQuick = this.tunnelFactory === undefined;
      this.tunnelPreparePromise = (async () => {
        const started = await factory(port);
        if (this.closed) {
          await started.close().catch(() => undefined);
          throw new Error("share_gateway_closed");
        }
        if (started.alive?.() === false) {
          await started.close().catch(() => undefined);
          throw new Error("share_tunnel_not_alive");
        }
        this.tunnel = started;
        this.tunnelIsQuickFallback = isQuick;
        this.startTunnelWatchdog();
        return started.url;
      })().finally(() => {
        this.tunnelPreparePromise = null;
      });
    }

    const baseUrl = await this.tunnelPreparePromise;
    if (signal?.aborted) {
      throw signal.reason ?? new Error("share_aborted");
    }
    return baseUrl;
  }

  private startTunnelWatchdog(): void {
    if (this.tunnelWatchdog !== null) {
      clearInterval(this.tunnelWatchdog);
      this.tunnelWatchdog = null;
    }
    const currentTunnel = this.tunnel;
    if (currentTunnel?.alive === undefined) return;
    this.tunnelWatchdog = setInterval(() => {
      if (this.tunnel !== currentTunnel) return;
      if (currentTunnel.alive?.() === false) {
        void this.handleTunnelDied();
      }
    }, TUNNEL_WATCHDOG_INTERVAL_MS);
    this.tunnelWatchdog.unref();
  }

  private async handleTunnelDied(): Promise<void> {
    if (this.tunnelRecoveryPromise !== null) {
      await this.tunnelRecoveryPromise;
      return;
    }
    const run = (async () => {
      await this.teardownTunnel();
      if (this.closed || this.routes.size === 0) return;

      // Attempt in-place recovery: restart a fresh tunnel and update every
      // active share's upstream ticket URL so unredeemed relay links remain valid.
      try {
        const nextBaseUrl = await this.ensureTunnelBaseUrl();
        if (this.closed) return;
        for (const entry of [...this.routes.values()]) {
          if (!entry.tokenConsumed) {
            // Rotate the single-use URL token for unredeemed shares so the dead
            // tunnel's old URL cannot be replayed if the hostname is reused.
            const nextToken = randomBytes(32).toString("base64url");
            this.routes.delete(entry.currentToken);
            entry.currentToken = nextToken;
            this.routes.set(nextToken, entry);
          }
          const newUrl = new URL(`/s/${entry.currentToken}/`, nextBaseUrl).toString();
          entry.route.onTunnelRecovered?.(newUrl);
        }
        return;
      } catch {
        // Recovery failed: fall back to ending active shares cleanly.
      }

      for (const entry of [...this.routes.values()]) {
        entry.route.onTunnelDied?.();
      }
    })().finally(() => {
      this.tunnelRecoveryPromise = null;
    });
    this.tunnelRecoveryPromise = run;
    await run;
  }

  private async teardownTunnel(): Promise<void> {
    this.clearIdleTunnelTimer();
    if (this.tunnelWatchdog !== null) {
      clearInterval(this.tunnelWatchdog);
      this.tunnelWatchdog = null;
    }
    const current = this.tunnel;
    this.tunnel = null;
    this.tunnelIsQuickFallback = false;
    if (current !== null) {
      await current.close().catch(() => undefined);
    }
  }

  private extractTokenFromUrl(
    rawUrl: string | undefined,
  ): { token: string; kind: "page" | "stream" | "handoff" } | null {
    if (typeof rawUrl !== "string") return null;
    const pathOnly = rawUrl.split("?")[0] ?? "";
    const streamMatch = /^\/s\/([A-Za-z0-9_-]{16,128})\/stream$/.exec(pathOnly);
    if (streamMatch !== null) {
      return { token: streamMatch[1]!, kind: "stream" };
    }
    const handoffMatch = /^\/s\/([A-Za-z0-9_-]{16,128})\/handoff$/.exec(pathOnly);
    if (handoffMatch !== null) {
      return { token: handoffMatch[1]!, kind: "handoff" };
    }
    const pageMatch = /^\/s\/([A-Za-z0-9_-]{16,128})\/?$/.exec(pathOnly);
    if (pageMatch !== null) {
      return { token: pageMatch[1]!, kind: "page" };
    }
    return null;
  }

  private isSecureRequest(req: IncomingMessage): boolean {
    const proto = req.headers["x-forwarded-proto"];
    if (typeof proto === "string" && proto.toLowerCase().includes("https")) return true;
    const base = this.resolveTunnelBaseUrl();
    return base !== null && base.startsWith("https://");
  }

  private handleHttpRequest(req: IncomingMessage, res: ServerResponse): void {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "SAMEORIGIN");

    if (this.closed) {
      res.writeHead(410).end();
      return;
    }
    if (req.method !== "GET") {
      res.writeHead(405).end();
      return;
    }
    const matched = this.extractTokenFromUrl(req.url);
    if (matched === null || matched.kind === "stream") {
      res.writeHead(404).end();
      return;
    }
    const entry = this.routes.get(matched.token);
    if (entry === undefined) {
      res.writeHead(404).end();
      return;
    }

    const cookies = parseCookieHeader(req.headers.cookie);
    const presentedCookie = cookies.get(SHARE_SESSION_COOKIE_NAME);
    const hasValidCookie =
      typeof presentedCookie === "string" &&
      presentedCookie.length > 0 &&
      constantTimeEquals(presentedCookie, entry.cookieSecret);

    if (matched.kind === "handoff") {
      if (!hasValidCookie) {
        res.writeHead(401).end("Unauthorized");
        return;
      }
      if (entry.handoffConsumed) {
        res.writeHead(410).end("Handoff already used");
        return;
      }
      const destination =
        entry.handoffTargetUrl ??
        validateFixedChannelsHandoffUrl("/install/channels", entry.route.handoffBaseUrl);
      if (destination === null) {
        res.writeHead(404).end("Handoff unavailable");
        return;
      }
      entry.handoffConsumed = true;
      entry.handoffTargetUrl = null;
      res.writeHead(302, { Location: destination });
      res.end();
      return;
    }

    if (entry.tokenConsumed && !hasValidCookie) {
      // Single-use ticket already swapped; reject replay without the bound cookie.
      res.writeHead(410).end("Share link already used");
      return;
    }

    if (!entry.tokenConsumed) {
      entry.tokenConsumed = true;
      // Omit `Path` per RFC 6265 §5.1.4 so the cookie binds to the request's
      // directory both directly (`/s/<token>/`) and behind a reverse proxy
      // rewriting paths (`/s/<id>/`).
      const secureFlag = this.isSecureRequest(req) ? "; Secure" : "";
      res.setHeader(
        "Set-Cookie",
        `${SHARE_SESSION_COOKIE_NAME}=${entry.cookieSecret}; HttpOnly; SameSite=Strict${secureFlag}`,
      );
    }

    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(entry.route.html);
  }

  private handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    wss: WebSocketServer,
  ): void {
    if (this.closed) {
      socket.end("HTTP/1.1 410 Gone\r\nConnection: close\r\n\r\n");
      return;
    }
    const matched = this.extractTokenFromUrl(req.url);
    if (matched === null || matched.kind !== "stream") {
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      return;
    }
    const entry = this.routes.get(matched.token);
    if (entry === undefined) {
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      return;
    }

    if (!isAllowedWebSocketOrigin(req, this.resolveTunnelBaseUrl(), this.isSecureRequest(req))) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }

    const cookies = parseCookieHeader(req.headers.cookie);
    const presentedCookie = cookies.get(SHARE_SESSION_COOKIE_NAME);
    const hasValidCookie =
      typeof presentedCookie === "string" &&
      presentedCookie.length > 0 &&
      constantTimeEquals(presentedCookie, entry.cookieSecret);

    if (!hasValidCookie) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      // Single controlling viewer: if the same cookie holder reconnects (e.g.
      // after switching apps on mobile), replace any prior stale socket cleanly.
      const prior = entry.controllingSocket;
      if (prior !== null && prior !== ws) {
        try {
          if (prior.readyState === WebSocket.OPEN || prior.readyState === WebSocket.CONNECTING) {
            prior.close(4000, "replaced_by_reconnect");
          }
        } catch {
          // Ignore close errors.
        }
      }
      entry.controllingSocket = ws;
      // Never allow a malformed or oversized client WS frame to crash the broker.
      ws.on("error", () => undefined);
      ws.once("close", () => {
        if (entry.controllingSocket === ws) {
          entry.controllingSocket = null;
        }
      });
      entry.route.onViewerConnected(ws, req);
    });
  }

  async registerShare(
    route: ShareGatewayRoute,
    signal?: AbortSignal,
  ): Promise<RegisteredShareHandle> {
    if (this.closed) {
      throw new Error("share_gateway_closed");
    }
    this.clearIdleTunnelTimer();
    const baseUrl = await this.ensureTunnelBaseUrl(signal);
    const cookieSecret = randomBytes(32).toString("base64url");
    const state: ActiveRouteState = {
      currentToken: route.token,
      route,
      cookieSecret,
      tokenConsumed: false,
      handoffTargetUrl: null,
      handoffConsumed: false,
      controllingSocket: null,
    };
    this.routes.set(route.token, state);
    const basePath = `/s/${route.token}/`;
    const url = new URL(basePath, baseUrl).toString();

    return {
      token: route.token,
      basePath,
      url,
      publishHandoff: (handoffUrl: string) => {
        const validated = validateFixedChannelsHandoffUrl(handoffUrl, route.handoffBaseUrl);
        if (validated === null) return false;
        state.handoffTargetUrl = validated;
        state.handoffConsumed = false;
        return true;
      },
      unregister: () => {
        const current = this.routes.get(state.currentToken);
        if (current !== state) return;
        this.routes.delete(state.currentToken);
        if (current.controllingSocket !== null) {
          try {
            current.controllingSocket.close(1000, "share_stopped");
          } catch {
            // Ignore.
          }
          current.controllingSocket = null;
        }
        if (this.routes.size === 0) {
          this.scheduleIdleQuickTunnelTeardown();
        }
      },
    };
  }

  isLive(): boolean {
    if (this.closed) return false;
    if (this.tunnelRecoveryPromise !== null) return true;
    if (this.tunnel !== null && this.tunnel.alive?.() === false) {
      void this.handleTunnelDied();
      return true;
    }
    return true;
  }

  activeShareCount(): number {
    return this.routes.size;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const entry of [...this.routes.values()]) {
      if (entry.controllingSocket !== null) {
        try {
          entry.controllingSocket.close(1000, "gateway_closed");
        } catch {
          // Ignore.
        }
        entry.controllingSocket = null;
      }
    }
    this.routes.clear();
    await this.teardownTunnel();
    const wss = this.wss;
    const server = this.server;
    this.wss = null;
    this.server = null;
    this.port = null;
    wss?.close();
    if (server !== null) {
      await new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    }
  }
}
