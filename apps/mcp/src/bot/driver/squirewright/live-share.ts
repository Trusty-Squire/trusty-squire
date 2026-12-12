// Raw-CDP live browser share & human handback provider for Squirewright.
//
// Zero Patchright/Playwright imports. Zero `Runtime.enable` / `Console.enable`.
// Speaks the exact shipped `assets/operate/share.html` viewer WebSocket protocol
// (`<basePath>stream`, `pointer`/`touch`/`wheel`/`text`/`key`/`native_dialog`
// inputs, `frame`/`control`/`native_dialogs`/`blank` outputs) over raw CDP.

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import { startQuickViewTunnel } from "../../remote-login-display.js";
import type { ReplLiveShareProvider } from "../../repl/broker-bridge.js";
import type { SquirewrightDriver } from "./driver.js";

const SHARE_LIFETIME_MS = 10 * 60_000;
const MAX_INPUT_BYTES = 4_096;
const MAX_DIALOG_INPUT_BYTES = 20_000;
const FALLBACK_FRAME_INTERVAL_MS = 750;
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
  fallbackTimer: ReturnType<typeof setInterval>;
  tunnelWatchdog?: ReturnType<typeof setInterval>;
  offScreencast: () => void;
  offDialogs: () => void;
  offClose: () => void;
  onEnded?: () => void;
  life: { stopped: boolean };
}

const KEY_CODES: Record<string, number> = {
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  Escape: 27,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Delete: 46,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNormalizedCoordinate(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

/**
 * Create a raw-CDP `ReplLiveShareProvider` bound to a `SquirewrightDriver`
 * session speaking the exact `assets/operate/share.html` viewer protocol.
 */
export function createSquirewrightLiveShareProvider(
  driver: SquirewrightDriver,
  tunnelFactory: SquirewrightShareTunnelFactory = startQuickViewTunnel,
): ReplLiveShareProvider {
  let active: ActiveShareState | null = null;

  const stopActive = async (): Promise<void> => {
    const current = active;
    if (current === null || current.life.stopped) return;
    current.life.stopped = true;
    active = null;
    clearTimeout(current.timer);
    clearInterval(current.fallbackTimer);
    if (current.tunnelWatchdog !== undefined) {
      clearInterval(current.tunnelWatchdog);
    }
    current.offScreencast();
    current.offDialogs();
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
      const cdpSessionId = driver.getPageCdpSessionId(handle);
      if (active !== null && !active.life.stopped) {
        // Reuse only a live share that streams the requested page; a share
        // bound to another tab is ended (its owner's onEnded fires) and a new
        // one is started for this page.
        if (active.tunnel.alive?.() === false || active.cdpSessionId !== cdpSessionId) {
          await stopActive();
        } else {
          return {
            url: active.url,
            expiresAt: active.expiresAt,
            control: active.control,
          };
        }
      }

      const token = randomBytes(32).toString("base64url");
      const basePath = `/s/${token}/`;
      const streamPath = `${basePath}stream`;

      let frameWidth = 1280;
      let frameHeight = 720;
      let lastFrameAt = 0;
      let latestFrameData: string | null = null;
      let fallbackBusy = false;
      const control: "agent" | "human" = "human";
      const life = { stopped: false };

      // Read initial viewport geometry so normalized 0..1 viewer pointer events
      // map accurately even before the first screencast frame arrives.
      try {
        const metrics = await driver.client.send<{
          cssVisualViewport?: { clientWidth?: number; clientHeight?: number };
          visualViewport?: { clientWidth?: number; clientHeight?: number };
        }>("Page.getLayoutMetrics", undefined, {
          sessionId: cdpSessionId,
          timeoutMs: 2_000,
          ...(signal !== undefined ? { signal } : {}),
        });
        const vw =
          metrics.cssVisualViewport?.clientWidth ?? metrics.visualViewport?.clientWidth ?? 0;
        const vh =
          metrics.cssVisualViewport?.clientHeight ?? metrics.visualViewport?.clientHeight ?? 0;
        if (vw > 0 && vh > 0) {
          frameWidth = Math.max(1, vw);
          frameHeight = Math.max(1, vh);
        }
      } catch {
        // Default viewport size stays in place until screencast metadata updates it.
      }

      const buildDialogsPayload = (): Record<string, unknown> => ({
        type: "native_dialogs",
        dialogs: driver.pendingDialogs(handle.pageId).map((d) => ({
          kind: "native_dialog",
          id: d.id,
          type: d.type,
          text: driver.maskOutput(d.message),
          default_value: driver.maskOutput(d.defaultPrompt ?? ""),
          options: [
            { ref: `${d.id}:accept`, action: "accept", label: "OK" },
            { ref: `${d.id}:dismiss`, action: "dismiss", label: "Cancel" },
          ],
        })),
        notices: [],
      });

      const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Referrer-Policy", "no-referrer");
        res.setHeader("X-Content-Type-Options", "nosniff");
        if (life.stopped) {
          res.writeHead(410).end();
          return;
        }
        if (req.method === "GET" && (req.url === basePath || req.url === basePath.slice(0, -1))) {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(viewerHtml);
          return;
        }
        res.writeHead(404).end();
      });

      const wss = new WebSocketServer({ noServer: true });
      server.on("upgrade", (req, socket, head) => {
        if (life.stopped || req.url !== streamPath) {
          socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
          wss.emit("connection", ws, req);
        });
      });

      const broadcast = (payload: Record<string, unknown>): void => {
        if (life.stopped) return;
        const wire = JSON.stringify(payload);
        for (const ws of wss.clients) {
          if (
            ws.readyState === WebSocket.OPEN &&
            (payload.type !== "frame" || ws.bufferedAmount < 1_000_000)
          ) {
            ws.send(wire);
          }
        }
      };

      const handleViewerInput = async (raw: string): Promise<void> => {
        if (life.stopped || raw.length > MAX_INPUT_BYTES) return;
        let msg: unknown;
        try {
          msg = JSON.parse(raw);
        } catch {
          return;
        }
        if (!isRecord(msg)) return;

        if (
          msg.type === "pointer" &&
          isNormalizedCoordinate(msg.x) &&
          isNormalizedCoordinate(msg.y)
        ) {
          const phase = String(msg.phase);
          if (phase !== "down" && phase !== "move" && phase !== "up") return;
          const button =
            msg.button === "middle" || msg.button === "right" ? msg.button : "left";
          const eventType =
            phase === "down" ? "mousePressed" : phase === "up" ? "mouseReleased" : "mouseMoved";
          await driver.client.send(
            "Input.dispatchMouseEvent",
            {
              type: eventType,
              x: msg.x * frameWidth,
              y: msg.y * frameHeight,
              button: phase === "move" ? "none" : button,
              clickCount: phase === "move" ? 0 : 1,
            },
            { sessionId: cdpSessionId, timeoutMs: 2_000 },
          );
          return;
        }

        if (
          msg.type === "wheel" &&
          isNormalizedCoordinate(msg.x) &&
          isNormalizedCoordinate(msg.y) &&
          typeof msg.delta_x === "number" &&
          typeof msg.delta_y === "number" &&
          Number.isFinite(msg.delta_x) &&
          Number.isFinite(msg.delta_y)
        ) {
          await driver.client.send(
            "Input.dispatchMouseEvent",
            {
              type: "mouseWheel",
              x: msg.x * frameWidth,
              y: msg.y * frameHeight,
              deltaX: Math.max(-2_000, Math.min(2_000, msg.delta_x)),
              deltaY: Math.max(-2_000, Math.min(2_000, msg.delta_y)),
            },
            { sessionId: cdpSessionId, timeoutMs: 2_000 },
          );
          return;
        }

        if (
          msg.type === "touch" &&
          isNormalizedCoordinate(msg.x) &&
          isNormalizedCoordinate(msg.y)
        ) {
          const phase = String(msg.phase);
          if (phase !== "start" && phase !== "move" && phase !== "end") return;
          await driver.client.send(
            "Input.dispatchTouchEvent",
            {
              type:
                phase === "start" ? "touchStart" : phase === "end" ? "touchEnd" : "touchMove",
              touchPoints:
                phase === "end" ? [] : [{ x: msg.x * frameWidth, y: msg.y * frameHeight }],
            },
            { sessionId: cdpSessionId, timeoutMs: 2_000 },
          );
          return;
        }

        if (msg.type === "text" && typeof msg.text === "string" && msg.text.length <= 500) {
          for (const character of msg.text.replace(/\r\n/g, "\n")) {
            const enter = character === "\n" || character === "\r";
            const key = enter ? "Enter" : character;
            const text = enter ? "\r" : character;
            const keyCode = enter ? { windowsVirtualKeyCode: 13 } : {};
            try {
              await driver.client.send(
                "Input.dispatchKeyEvent",
                {
                  type: "keyDown",
                  key,
                  text,
                  unmodifiedText: text,
                  ...keyCode,
                },
                { sessionId: cdpSessionId, timeoutMs: 2_000 },
              );
            } catch {
              await driver.client.send(
                "Input.insertText",
                { text: character },
                { sessionId: cdpSessionId, timeoutMs: 2_000 },
              );
              continue;
            }
            await driver.client.send(
              "Input.dispatchKeyEvent",
              { type: "keyUp", key, ...keyCode },
              { sessionId: cdpSessionId, timeoutMs: 2_000 },
            );
          }
          return;
        }

        if (msg.type === "key" && typeof msg.key === "string") {
          const key = msg.key;
          const letter = /^[a-z]$/i.test(key) ? key.toUpperCase().charCodeAt(0) : undefined;
          const code = KEY_CODES[key] ?? letter;
          if (code === undefined) return;
          const modifiers =
            (msg.alt === true ? 1 : 0) +
            (msg.ctrl === true ? 2 : 0) +
            (msg.meta === true ? 4 : 0) +
            (msg.shift === true ? 8 : 0);
          await driver.client.send(
            "Input.dispatchKeyEvent",
            {
              type: "keyDown",
              key,
              windowsVirtualKeyCode: code,
              modifiers,
            },
            { sessionId: cdpSessionId, timeoutMs: 2_000 },
          );
          await driver.client.send(
            "Input.dispatchKeyEvent",
            {
              type: "keyUp",
              key,
              windowsVirtualKeyCode: code,
              modifiers,
            },
            { sessionId: cdpSessionId, timeoutMs: 2_000 },
          );
        }
      };

      const captureFallbackFrame = async (): Promise<void> => {
        if (life.stopped || fallbackBusy || wss.clients.size === 0) return;
        fallbackBusy = true;
        try {
          const metrics = await driver.client
            .send<{
              cssVisualViewport?: { clientWidth?: number; clientHeight?: number };
            }>("Page.getLayoutMetrics", undefined, { sessionId: cdpSessionId, timeoutMs: 2_000 })
            .catch(() => null);
          const vw = metrics?.cssVisualViewport?.clientWidth ?? 0;
          const vh = metrics?.cssVisualViewport?.clientHeight ?? 0;
          if (vw > 0 && vh > 0) {
            frameWidth = Math.max(1, vw);
            frameHeight = Math.max(1, vh);
          }
          const shot = await driver.client.send<{ data?: string }>(
            "Page.captureScreenshot",
            {
              format: "jpeg",
              quality: 70,
              captureBeyondViewport: false,
              fromSurface: true,
            },
            { sessionId: cdpSessionId, timeoutMs: 3_000 },
          );
          if (!life.stopped && typeof shot.data === "string" && shot.data.length > 0) {
            lastFrameAt = Date.now();
            latestFrameData = shot.data;
            broadcast({ type: "frame", data: shot.data });
          }
        } catch {
          // A navigating target can briefly refuse a fallback frame; next tick retries.
        } finally {
          fallbackBusy = false;
        }
      };

      let inputTail: Promise<void> = Promise.resolve();

      wss.on("connection", (ws) => {
        ws.send(JSON.stringify(buildDialogsPayload()));
        ws.send(JSON.stringify({ type: "control", state: control }));
        if (latestFrameData !== null) {
          ws.send(JSON.stringify({ type: "frame", data: latestFrameData }));
        } else {
          void captureFallbackFrame();
        }

        ws.on("message", (data) => {
          const raw = String(data);
          // Handle `native_dialog` out-of-band because a prior pointer-up input
          // may be blocked on that dialog in the browser.
          if (raw.length <= MAX_DIALOG_INPUT_BYTES) {
            try {
              const parsed: unknown = JSON.parse(raw);
              if (
                isRecord(parsed) &&
                parsed.type === "native_dialog" &&
                typeof parsed.id === "string" &&
                (parsed.action === "accept" || parsed.action === "dismiss") &&
                (parsed.text === undefined ||
                  (typeof parsed.text === "string" && parsed.text.length <= 4_096))
              ) {
                void driver
                  .answerDialog(
                    parsed.id,
                    parsed.action,
                    typeof parsed.text === "string" ? parsed.text : undefined,
                  )
                  .catch(() => {
                    broadcast(buildDialogsPayload());
                  });
                return;
              }
            } catch {
              return;
            }
          }

          inputTail = inputTail
            .then(() => handleViewerInput(raw))
            .catch(() => {
              if (ws.readyState === WebSocket.OPEN) ws.close(1011);
            });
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
        life.stopped = true;
        wss.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        throw err;
      }

      const shareUrl = new URL(basePath, tunnel.url).toString();
      const expiresAt = new Date(Date.now() + SHARE_LIFETIME_MS).toISOString();

      const offScreencast = driver.client.onEvent("Page.screencastFrame", (params, sid) => {
        if (sid !== cdpSessionId || life.stopped) return;
        const data = typeof params.data === "string" ? params.data : undefined;
        const frameSessionId = typeof params.sessionId === "number" ? params.sessionId : undefined;
        if (frameSessionId !== undefined) {
          void driver.client
            .send(
              "Page.screencastFrameAck",
              { sessionId: frameSessionId },
              { sessionId: cdpSessionId, timeoutMs: 2_000 },
            )
            .catch(() => undefined);
        }
        if (data !== undefined) {
          lastFrameAt = Date.now();
          const metadata = isRecord(params.metadata) ? params.metadata : undefined;
          const dw = typeof metadata?.deviceWidth === "number" ? metadata.deviceWidth : 0;
          const dh = typeof metadata?.deviceHeight === "number" ? metadata.deviceHeight : 0;
          if (dw > 0 && dh > 0) {
            frameWidth = Math.max(1, dw);
            frameHeight = Math.max(1, dh);
          }
          latestFrameData = data;
          broadcast({ type: "frame", data });
        }
      });

      const offDialogs = driver.onDialogsChanged((changedPageId) => {
        if (changedPageId === handle.pageId) {
          broadcast(buildDialogsPayload());
        }
      });

      const offClose = driver.client.onClose(() => {
        void stopActive();
      });

      const fallbackTimer = setInterval(() => {
        if (Date.now() - lastFrameAt >= FALLBACK_FRAME_INTERVAL_MS) {
          void captureFallbackFrame();
        }
      }, FALLBACK_FRAME_INTERVAL_MS);
      fallbackTimer.unref();

      const timer = setTimeout(() => {
        void stopActive();
      }, SHARE_LIFETIME_MS);
      timer.unref();

      const tunnelWatchdog =
        tunnel.alive !== undefined
          ? setInterval(() => {
              if (!life.stopped && tunnel.alive?.() === false) {
                void stopActive();
              }
            }, 50)
          : undefined;
      tunnelWatchdog?.unref();

      active = {
        server,
        wss,
        tunnel,
        cdpSessionId,
        url: shareUrl,
        expiresAt,
        control,
        timer,
        fallbackTimer,
        ...(tunnelWatchdog !== undefined ? { tunnelWatchdog } : {}),
        offScreencast,
        offDialogs,
        offClose,
        ...(onEnded !== undefined ? { onEnded } : {}),
        life,
      };

      // Do NOT swallow screencast startup failures: if CDP refuses to start
      // streaming, tear down the server/tunnel cleanly and propagate the error.
      try {
        await driver.client.send(
          "Page.startScreencast",
          { format: "jpeg", quality: 70, everyNthFrame: 2 },
          {
            sessionId: cdpSessionId,
            timeoutMs: 3_000,
            ...(signal !== undefined ? { signal } : {}),
          },
        );
      } catch (err) {
        await stopActive();
        throw err;
      }

      // Report foreground tab activation honestly based on actual CDP result.
      let foregroundResult:
        | {
            tabActivated: boolean;
            focused: boolean;
            mode: "headed" | "headless" | "remote" | "unknown";
          }
        | undefined;
      if (foreground === true) {
        let tabActivated = false;
        try {
          await driver.client.send("Page.bringToFront", undefined, {
            sessionId: cdpSessionId,
            timeoutMs: 2_000,
            ...(signal !== undefined ? { signal } : {}),
          });
          tabActivated = true;
        } catch {
          tabActivated = false;
        }
        foregroundResult = {
          tabActivated,
          focused: false,
          mode: driver.transportKind === "websocket" ? "remote" : "headless",
        };
      }

      return {
        url: shareUrl,
        expiresAt,
        control,
        ...(foregroundResult !== undefined ? { foreground: foregroundResult } : {}),
      };
    },

    stopShare: async () => {
      await stopActive();
      return { stopped: true };
    },

    isShareLive: () => {
      if (active === null || active.life.stopped) return false;
      if (active.tunnel.alive?.() === false) {
        void stopActive();
        return false;
      }
      return true;
    },
  };
}
