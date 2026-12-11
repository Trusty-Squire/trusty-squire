// Raw-CDP live browser share & human handback provider for Squirewright.
//
// Zero Patchright/Playwright imports. Zero `Runtime.enable` / `Console.enable`.
// Implements `ReplLiveShareProvider` using CDP `Page.startScreencast` +
// `Page.screencastFrameAck` + `Input.dispatch*` + `Page.handleJavaScriptDialog`
// over the existing viewer asset (`assets/operate/share.html`) and tunnel factory.

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import { startQuickViewTunnel } from "../../remote-login-display.js";
import type { ReplLiveShareProvider } from "../../repl/broker-bridge.js";
import type { SquirewrightDriver } from "./driver.js";
import { dispatchKeyPress } from "./human-input.js";

const SHARE_LIFETIME_MS = 10 * 60_000;
const viewerHtml = readFileSync(
  new URL("../../../../assets/operate/share.html", import.meta.url),
  "utf8",
);

export type SquirewrightShareTunnel = {
  url: string;
  close: () => Promise<void>;
  alive?: () => boolean;
};

export type SquirewrightShareTunnelFactory = (port: number) => Promise<SquirewrightShareTunnel>;

interface ActiveShareState {
  server: Server;
  wss: WebSocketServer;
  tunnel: SquirewrightShareTunnel;
  cdpSessionId: string;
  url: string;
  expiresAt: string;
  control: "agent" | "human";
  timer: ReturnType<typeof setTimeout>;
  offScreencast: () => void;
  offClose: () => void;
  onEnded?: () => void;
  stopped: boolean;
}

/**
 * Create a raw-CDP `ReplLiveShareProvider` bound to a `SquirewrightDriver`
 * session so `page.share`, `page.stopShare`, and `page.shareStatus` work
 * identically to Milestone 2 Patchright sessions without Playwright.
 */
export function createSquirewrightLiveShareProvider(
  driver: SquirewrightDriver,
  tunnelFactory: SquirewrightShareTunnelFactory = startQuickViewTunnel,
): ReplLiveShareProvider {
  let active: ActiveShareState | null = null;

  const stopActive = async (): Promise<void> => {
    const current = active;
    if (current === null || current.stopped) return;
    current.stopped = true;
    active = null;
    clearTimeout(current.timer);
    current.offScreencast();
    current.offClose();

    await driver.client
      .send("Page.stopScreencast", undefined, {
        sessionId: current.cdpSessionId,
        timeoutMs: 2_000,
      })
      .catch(() => undefined);

    for (const client of current.wss.clients) {
      try {
        client.close();
      } catch {
        // Ignore.
      }
    }
    current.wss.close();
    await current.tunnel.close().catch(() => undefined);
    await new Promise<void>((resolve) => {
      current.server.closeAllConnections?.();
      current.server.close(() => resolve());
    });
    current.onEnded?.();
  };

  return {
    startShare: async ({ handle, foreground, signal, onEnded }) => {
      if (signal?.aborted) {
        throw signal.reason ?? new Error("share_aborted");
      }
      if (active !== null && !active.stopped) {
        if (active.tunnel.alive?.() === false) {
          await stopActive();
        } else {
          return {
            url: active.url,
            expiresAt: active.expiresAt,
            control: active.control,
          };
        }
      }

      const cdpSessionId = driver.getPageCdpSessionId(handle);
      const token = randomBytes(32).toString("base64url");
      const basePath = `/s/${token}/`;
      const wsPath = `${basePath}ws`;

      let latestFrame: { data: string; metadata?: Record<string, unknown> } | null = null;
      let control: "agent" | "human" = "human";

      const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        if (req.url === basePath || req.url === basePath.slice(0, -1)) {
          res.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
          });
          res.end(viewerHtml);
          return;
        }
        res.writeHead(404).end();
      });

      const wss = new WebSocketServer({ noServer: true });
      server.on("upgrade", (req, socket, head) => {
        if (req.url !== wsPath) {
          socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
          wss.emit("connection", ws, req);
        });
      });

      const broadcast = (payload: Record<string, unknown>): void => {
        const text = JSON.stringify(payload);
        for (const ws of wss.clients) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(text);
          }
        }
      };

      wss.on("connection", (ws) => {
        ws.send(
          JSON.stringify({
            type: "state",
            control,
            dialogs: driver.pendingDialogs(handle.pageId),
          }),
        );
        if (latestFrame !== null) {
          ws.send(
            JSON.stringify({
              type: "frame",
              data: latestFrame.data,
              ...(latestFrame.metadata !== undefined ? { metadata: latestFrame.metadata } : {}),
            }),
          );
        }

        ws.on("message", (raw) => {
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(String(raw)) as Record<string, unknown>;
          } catch {
            return;
          }
          const kind = msg.type;
          if (kind === "control" && (msg.control === "human" || msg.control === "agent")) {
            control = msg.control;
            if (active !== null) active.control = control;
            broadcast({ type: "state", control });
            return;
          }
          if (kind === "mouse") {
            const eventType = typeof msg.eventType === "string" ? msg.eventType : "mouseMoved";
            const x = Number(msg.x ?? 0);
            const y = Number(msg.y ?? 0);
            const button =
              msg.button === "right" || msg.button === "middle" ? msg.button : "left";
            void driver.client
              .send(
                "Input.dispatchMouseEvent",
                {
                  type: eventType,
                  x,
                  y,
                  button: eventType === "mouseMoved" ? "none" : button,
                  clickCount: eventType === "mousePressed" || eventType === "mouseReleased" ? 1 : 0,
                },
                { sessionId: cdpSessionId, timeoutMs: 2_000 },
              )
              .catch(() => undefined);
            return;
          }
          if (kind === "text" && typeof msg.text === "string") {
            void driver.client
              .send("Input.insertText", { text: msg.text }, {
                sessionId: cdpSessionId,
                timeoutMs: 2_000,
              })
              .catch(() => undefined);
            return;
          }
          if (kind === "key" && typeof msg.key === "string") {
            void dispatchKeyPress(driver.client, cdpSessionId, msg.key, {
              humanize: false,
              timeoutMs: 2_000,
            }).catch(() => undefined);
            return;
          }
          if (
            kind === "dialog" &&
            typeof msg.id === "string" &&
            (msg.action === "accept" || msg.action === "dismiss")
          ) {
            void driver
              .answerDialog(
                msg.id,
                msg.action,
                typeof msg.promptText === "string" ? msg.promptText : undefined,
              )
              .catch(() => undefined);
          }
        });
      });

      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          server.removeListener("error", reject);
          resolve();
        });
      });

      let tunnel: SquirewrightShareTunnel;
      try {
        const port = (server.address() as AddressInfo).port;
        tunnel = await tunnelFactory(port);
        if (signal?.aborted) {
          await tunnel.close().catch(() => undefined);
          throw signal.reason ?? new Error("share_aborted");
        }
      } catch (err) {
        wss.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        throw err;
      }

      const shareUrl = new URL(basePath, tunnel.url).toString();
      const expiresAt = new Date(Date.now() + SHARE_LIFETIME_MS).toISOString();

      const offScreencast = driver.client.onEvent("Page.screencastFrame", (params, sid) => {
        if (sid !== cdpSessionId) return;
        const data = typeof params.data === "string" ? params.data : undefined;
        const frameSessionId = typeof params.sessionId === "number" ? params.sessionId : undefined;
        if (frameSessionId !== undefined) {
          void driver.client
            .send("Page.screencastFrameAck", { sessionId: frameSessionId }, {
              sessionId: cdpSessionId,
              timeoutMs: 2_000,
            })
            .catch(() => undefined);
        }
        if (data !== undefined) {
          const metadata =
            params.metadata !== null && typeof params.metadata === "object"
              ? (params.metadata as Record<string, unknown>)
              : undefined;
          latestFrame = { data, ...(metadata !== undefined ? { metadata } : {}) };
          broadcast({
            type: "frame",
            data,
            ...(metadata !== undefined ? { metadata } : {}),
          });
        }
      });

      const offClose = driver.client.onClose(() => {
        void stopActive();
      });

      const timer = setTimeout(() => {
        void stopActive();
      }, SHARE_LIFETIME_MS);
      timer.unref();

      active = {
        server,
        wss,
        tunnel,
        cdpSessionId,
        url: shareUrl,
        expiresAt,
        control,
        timer,
        offScreencast,
        offClose,
        ...(onEnded !== undefined ? { onEnded } : {}),
        stopped: false,
      };

      if (foreground === true) {
        await driver.client
          .send("Page.bringToFront", undefined, { sessionId: cdpSessionId, timeoutMs: 2_000 })
          .catch(() => undefined);
      }

      await driver.client
        .send(
          "Page.startScreencast",
          { format: "jpeg", quality: 70, maxWidth: 1280, maxHeight: 1024 },
          { sessionId: cdpSessionId, timeoutMs: 3_000 },
        )
        .catch(() => undefined);

      return {
        url: shareUrl,
        expiresAt,
        control,
        ...(foreground === true
          ? {
              foreground: {
                tabActivated: true,
                focused: false,
                mode: driver.transportKind === "websocket" ? ("remote" as const) : ("headless" as const),
              },
            }
          : {}),
      };
    },

    stopShare: async () => {
      await stopActive();
      return { stopped: true };
    },

    isShareLive: () => {
      if (active === null || active.stopped) return false;
      if (active.tunnel.alive?.() === false) {
        void stopActive();
        return false;
      }
      return true;
    },
  };
}
