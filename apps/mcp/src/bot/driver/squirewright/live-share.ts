// Raw-CDP live browser share & human handback provider for Squirewright.
//
// Zero Patchright/Playwright imports. Zero `Runtime.enable` / `Console.enable`.
// Speaks the shipped `assets/operate/share.html` viewer WebSocket protocol
// (`<basePath>stream`, `pointer`/`touch`/`wheel`/`text`/`key`/`native_dialog`/
// `handback` inputs, `frame`/`control`/`navigation`/`native_dialogs`/`blank`/
// `handoff` outputs) over raw CDP, routed through `ShareGateway`.
//
// Security & custody invariants:
// - Single-use URL ticket -> HttpOnly SameSite=Strict cookie swap + Origin
//   check + single controlling viewer (enforced by ShareGateway).
// - Per-frame released-card & ceremony-silence guard on BOTH screencast and
//   fallback `Page.captureScreenshot` paths (broadcasts `{type:"blank"}`).
// - Human control claim awaits any in-flight atomic vault operation.
// - 90-second mobile disconnect grace before releasing human control; explicit
//   `{type:"handback"}` releases immediately and triggers cookie journaling.
// - Session-owned popup adoption (follows OAuth popups and returns to nearest
//   live owned opener on close; never adopts sibling-session tabs).

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { WebSocket } from "ws";
import type { OpaquePageId } from "../types.js";
import type { ReplLiveShareProvider } from "../../repl/broker-bridge.js";
import type { SquirewrightDriver } from "./driver.js";
import {
  ShareGateway,
  type RegisteredShareHandle,
  type SquirewrightShareTunnel,
  type SquirewrightShareTunnelFactory,
} from "./share-gateway.js";

export type { SquirewrightShareTunnel, SquirewrightShareTunnelFactory };

const SHARE_LIFETIME_MS = 10 * 60_000;
const DEFAULT_DISCONNECT_GRACE_MS = 90_000;
const MAX_INPUT_BYTES = 4_096;
const MAX_DIALOG_INPUT_BYTES = 20_000;
const FALLBACK_FRAME_INTERVAL_MS = 750;
const viewerHtmlTemplate = readFileSync(
  new URL("../../../../assets/operate/share.html", import.meta.url),
  "utf8",
);

export interface SquirewrightLiveShareOptions {
  /** Shared broker-wide ShareGateway; if omitted, a dedicated gateway is created. */
  readonly gateway?: ShareGateway;
  /** Tunnel factory override (used only when `gateway` is not supplied). */
  readonly tunnelFactory?: SquirewrightShareTunnelFactory;
  /** Fixed trusted origin baked into `share.html` for zero-URL `{type:"handoff"}`. */
  readonly handoffBaseUrl?: string;
  /** Disconnect grace window in ms before a dropped viewer releases human control (default 90s). */
  readonly disconnectGraceMs?: number;
  /** Optional hook awaited before human control takes over from agent (prevents mid-fill focus races). */
  readonly waitForAtomicOperation?: () => Promise<void>;
  /** Invoked whenever `control` transitions between `"agent"` and `"human"`. */
  readonly onControlChanged?: (state: "agent" | "human") => void;
  /** Invoked whenever the human explicitly hands back control or disconnect grace/share ends after human control. */
  readonly onHandback?: () => void | Promise<void>;
  /** Invoked when a dead quick tunnel is replaced in place with a fresh upstream ticket URL. */
  readonly onTunnelRecovered?: (newUrl: string, expiresAt: string) => void;
  /** Invoked when the underlying gateway tunnel exits and cannot be recovered while a share is active. */
  readonly onTunnelDied?: () => void;
}

interface OwnedPageEntry {
  readonly pageId: OpaquePageId;
  readonly cdpSessionId: string;
  openerPageId: OpaquePageId | null;
}

interface ActiveShareState {
  readonly registration: RegisteredShareHandle;
  readonly ownedPages: OwnedPageEntry[];
  activePageId: OpaquePageId;
  activeCdpSessionId: string;
  pendingTargetPageId: OpaquePageId | null;
  url: string;
  expiresAt: string;
  control: "agent" | "human";
  hadHumanControl: boolean;
  controllingSocket: WebSocket | null;
  disconnectGraceTimer: ReturnType<typeof setTimeout> | null;
  timer: ReturnType<typeof setTimeout>;
  fallbackTimer: ReturnType<typeof setInterval>;
  offScreencast: () => void;
  offDialogs: () => void;
  offLifecycle: () => void;
  offClose: () => void;
  onEnded?: () => void;
  life: { stopped: boolean };
  broadcast: (payload: Record<string, unknown>) => void;
  handbackTriggered: boolean;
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

function renderViewerHtml(handoffBaseUrl?: string): string {
  const safeBase =
    typeof handoffBaseUrl === "string" && handoffBaseUrl.trim().length > 0
      ? handoffBaseUrl.trim().replaceAll('"', "&quot;")
      : "";
  return viewerHtmlTemplate.replace("__SQUIRE_HANDOFF_BASE__", safeBase);
}

export interface ExtendedReplLiveShareProvider extends ReplLiveShareProvider {
  getControlState(): "agent" | "human" | null;
  sendHandoff(): boolean;
  closeGateway?(): Promise<void>;
}

/**
 * Create a raw-CDP `ReplLiveShareProvider` bound to a `SquirewrightDriver`
 * session speaking the shipped `assets/operate/share.html` viewer protocol.
 */
export function createSquirewrightLiveShareProvider(
  driver: SquirewrightDriver,
  tunnelFactoryOrOptions?: SquirewrightShareTunnelFactory | SquirewrightLiveShareOptions,
): ExtendedReplLiveShareProvider {
  const options: SquirewrightLiveShareOptions =
    typeof tunnelFactoryOrOptions === "function"
      ? { tunnelFactory: tunnelFactoryOrOptions }
      : (tunnelFactoryOrOptions ?? {});

  const ownsGateway = options.gateway === undefined;
  const gateway =
    options.gateway ??
    new ShareGateway({
      ...(options.tunnelFactory !== undefined ? { tunnelFactory: options.tunnelFactory } : {}),
    });
  const disconnectGraceMs = Math.max(0, options.disconnectGraceMs ?? DEFAULT_DISCONNECT_GRACE_MS);

  let active: ActiveShareState | null = null;

  const clearGraceTimer = (state: ActiveShareState): void => {
    if (state.disconnectGraceTimer !== null) {
      clearTimeout(state.disconnectGraceTimer);
      state.disconnectGraceTimer = null;
    }
  };

  const triggerHandbackOnce = (state: ActiveShareState): void => {
    if (state.handbackTriggered || !state.hadHumanControl) return;
    state.handbackTriggered = true;
    void Promise.resolve(options.onHandback?.()).catch(() => undefined);
  };

  const stopActive = async (): Promise<void> => {
    const current = active;
    if (current === null || current.life.stopped) return;
    current.life.stopped = true;
    active = null;
    clearGraceTimer(current);
    clearTimeout(current.timer);
    clearInterval(current.fallbackTimer);
    current.offScreencast();
    current.offDialogs();
    current.offLifecycle();
    current.offClose();

    if (current.control === "human") {
      current.control = "agent";
      options.onControlChanged?.("agent");
      triggerHandbackOnce(current);
    }

    await driver.client
      .send("Page.stopScreencast", undefined, {
        sessionId: current.activeCdpSessionId,
        timeoutMs: 2_000,
      })
      .catch(() => undefined);

    current.registration.unregister();
    current.onEnded?.();
  };

  return {
    startShare: async ({ handle, foreground, mode, signal, onEnded }) => {
      if (signal?.aborted) {
        throw signal.reason ?? new Error("share_aborted");
      }
      const initialCdpSessionId = driver.getPageCdpSessionId(handle);
      if (active !== null && !active.life.stopped) {
        // Reuse only a live share that owns the requested page (either the root
        // page or an adopted popup); a share bound to another tab is ended (its
        // owner's onEnded fires) and a new one is started for this page.
        const ownsRequestedPage = active.ownedPages.some(
          (entry) => entry.cdpSessionId === initialCdpSessionId,
        );
        if (!gateway.isLive() || !ownsRequestedPage) {
          await stopActive();
        } else {
          return {
            url: active.url,
            expiresAt: active.expiresAt,
            control: active.control,
          };
        }
      }

      // Wait for any in-flight atomic vault operation before opening a takeover share.
      const initialControl: "agent" | "human" = mode === "watch" ? "agent" : "human";
      if (initialControl === "human" && options.waitForAtomicOperation !== undefined) {
        await options.waitForAtomicOperation();
        if (signal?.aborted) {
          throw signal.reason ?? new Error("share_aborted");
        }
      }
      const token = randomBytes(32).toString("base64url");

      let frameWidth = 1280;
      let frameHeight = 720;
      let lastFrameAt = 0;
      let latestFrameData: string | null = null;
      let fallbackBusy = false;
      let lastBlankedSent = false;
      let streamGeneration = 0;
      let readyGeneration = 0;
      let stopScreencastPromise: Promise<void> | null = null;
      const life = { stopped: false };
      const isTargetReady = (): boolean => !life.stopped && readyGeneration === streamGeneration;
      const resolvedHandoffBaseUrl =
        options.handoffBaseUrl ??
        process.env.TRUSTY_SQUIRE_WEB_URL ??
        process.env.TRUSTY_SQUIRE_INSTALL_BASE_URL ??
        "https://trustysquire.ai";

      const isFrameBlanked = (): boolean =>
        driver.isCardMaskActive() || driver.isCeremonySilenced();

      const syncViewportGeometry = async (cdpSid: string): Promise<void> => {
        try {
          const metrics = await driver.client.send<{
            cssVisualViewport?: { clientWidth?: number; clientHeight?: number };
            visualViewport?: { clientWidth?: number; clientHeight?: number };
          }>("Page.getLayoutMetrics", undefined, {
            sessionId: cdpSid,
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
          // Keep current viewport size until screencast metadata updates it.
        }
      };

      await syncViewportGeometry(initialCdpSessionId);

      const getActivePageId = (): OpaquePageId => active?.activePageId ?? handle.pageId;
      const getActiveCdpSessionId = (): string => active?.activeCdpSessionId ?? initialCdpSessionId;

      const buildDialogsPayload = (): Record<string, unknown> => ({
        type: "native_dialogs",
        dialogs: driver.pendingDialogs(getActivePageId()).map((d) => ({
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

      const buildNavigationPayload = (): Record<string, unknown> => {
        const info = driver.getPageUrlAndOrigin(getActivePageId());
        const url = info?.url ?? "about:blank";
        const origin = info?.origin ?? "";
        return {
          type: "navigation",
          url: driver.maskOutput(url),
          origin: driver.maskOutput(origin),
        };
      };

      const broadcast = (payload: Record<string, unknown>): void => {
        if (life.stopped) return;
        const ws = active?.controllingSocket ?? null;
        if (ws === null || ws.readyState !== WebSocket.OPEN) return;
        if (payload.type === "frame" && ws.bufferedAmount >= 1_000_000) return;
        ws.send(JSON.stringify(payload));
      };

      const emitBlankIfSensitive = (): boolean => {
        if (!isFrameBlanked()) {
          lastBlankedSent = false;
          return false;
        }
        latestFrameData = null;
        if (!lastBlankedSent) {
          lastBlankedSent = true;
          broadcast({ type: "blank" });
        }
        return true;
      };

      const claimHumanControl = async (): Promise<void> => {
        const current = active;
        if (current === null || life.stopped) return;
        clearGraceTimer(current);
        if (current.control === "human") return;
        if (options.waitForAtomicOperation !== undefined) {
          await options.waitForAtomicOperation();
        }
        if (life.stopped || active !== current) return;
        current.control = "human";
        current.hadHumanControl = true;
        current.handbackTriggered = false;
        options.onControlChanged?.("human");
        broadcast({ type: "control", state: "human" });
      };

      const releaseHumanControl = (): void => {
        const current = active;
        if (current === null || life.stopped) return;
        clearGraceTimer(current);
        if (current.control !== "human") return;
        current.control = "agent";
        options.onControlChanged?.("agent");
        broadcast({ type: "control", state: "agent" });
        triggerHandbackOnce(current);
      };

      const switchStreamTarget = async (
        nextPageId: OpaquePageId,
        nextCdpSessionId: string,
      ): Promise<void> => {
        const current = active;
        if (current === null || life.stopped) return;
        if (!current.ownedPages.some((p) => p.pageId === nextPageId)) return;
        if (
          current.activeCdpSessionId === nextCdpSessionId &&
          current.pendingTargetPageId === null &&
          readyGeneration === streamGeneration
        ) {
          return;
        }
        const prevCdpSessionId = current.activeCdpSessionId;
        // Increment streamGeneration and track pendingTargetPageId immediately
        // so zero frames or input for either the old or new target can slip
        // through until the new target's verified origin/navigation event is
        // broadcast, and closing the pending target invalidates this switch.
        const nextGen = ++streamGeneration;
        current.pendingTargetPageId = nextPageId;
        latestFrameData = null;
        broadcast({ type: "blank" });
        if (prevCdpSessionId !== nextCdpSessionId) {
          const stopPromise = driver.client
            .send("Page.stopScreencast", undefined, {
              sessionId: prevCdpSessionId,
              timeoutMs: 2_000,
            })
            .then(
              () => undefined,
              () => undefined,
            );
          stopScreencastPromise = stopPromise;
          await stopPromise;
          if (stopScreencastPromise === stopPromise) {
            stopScreencastPromise = null;
          }
        } else if (stopScreencastPromise !== null) {
          await stopScreencastPromise;
        }
        const isSwitchStillValid = (): boolean =>
          !life.stopped &&
          active === current &&
          streamGeneration === nextGen &&
          current.ownedPages.some((p) => p.pageId === nextPageId);
        if (!isSwitchStillValid()) {
          if (current.pendingTargetPageId === nextPageId && streamGeneration === nextGen) {
            current.pendingTargetPageId = null;
          }
          return;
        }
        current.activePageId = nextPageId;
        current.activeCdpSessionId = nextCdpSessionId;
        await syncViewportGeometry(nextCdpSessionId);
        if (!isSwitchStillValid()) {
          if (current.pendingTargetPageId === nextPageId && streamGeneration === nextGen) {
            current.pendingTargetPageId = null;
          }
          return;
        }
        // Broadcast the new target's verified origin and dialogs BEFORE permitting
        // frames or viewer input for the new target.
        broadcast(buildNavigationPayload());
        broadcast(buildDialogsPayload());
        current.pendingTargetPageId = null;
        readyGeneration = nextGen;
        await driver.client
          .send(
            "Page.startScreencast",
            { format: "jpeg", quality: 70, everyNthFrame: 2 },
            { sessionId: nextCdpSessionId, timeoutMs: 3_000 },
          )
          .catch(() => undefined);
      };

      const handleViewerInput = async (
        raw: string,
        sourceSocket: WebSocket,
        expectedGen: number,
      ): Promise<void> => {
        const isCurrentSocket = (): boolean =>
          !life.stopped && active !== null && active.controllingSocket === sourceSocket;
        const isTargetStillValid = (expectedCdpSid?: string): boolean =>
          isCurrentSocket() &&
          expectedGen >= 0 &&
          isTargetReady() &&
          streamGeneration === expectedGen &&
          readyGeneration === expectedGen &&
          (expectedCdpSid === undefined || getActiveCdpSessionId() === expectedCdpSid);
        if (!isCurrentSocket() || raw.length > MAX_INPUT_BYTES) return;
        let msg: unknown;
        try {
          msg = JSON.parse(raw);
        } catch {
          return;
        }
        if (!isRecord(msg)) return;

        if (msg.type === "handback") {
          releaseHumanControl();
          return;
        }
        if (!isTargetStillValid()) return;
        const boundCdpSid = getActiveCdpSessionId();

        if (
          msg.type === "pointer" &&
          isNormalizedCoordinate(msg.x) &&
          isNormalizedCoordinate(msg.y)
        ) {
          const phase = String(msg.phase);
          if (phase !== "down" && phase !== "move" && phase !== "up") return;
          await claimHumanControl();
          if (!isTargetStillValid(boundCdpSid)) return;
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
            { sessionId: boundCdpSid, timeoutMs: 2_000 },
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
          await claimHumanControl();
          if (!isTargetStillValid(boundCdpSid)) return;
          await driver.client.send(
            "Input.dispatchMouseEvent",
            {
              type: "mouseWheel",
              x: msg.x * frameWidth,
              y: msg.y * frameHeight,
              deltaX: Math.max(-2_000, Math.min(2_000, msg.delta_x)),
              deltaY: Math.max(-2_000, Math.min(2_000, msg.delta_y)),
            },
            { sessionId: boundCdpSid, timeoutMs: 2_000 },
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
          await claimHumanControl();
          if (!isTargetStillValid(boundCdpSid)) return;
          await driver.client.send(
            "Input.dispatchTouchEvent",
            {
              type:
                phase === "start" ? "touchStart" : phase === "end" ? "touchEnd" : "touchMove",
              touchPoints:
                phase === "end" ? [] : [{ x: msg.x * frameWidth, y: msg.y * frameHeight }],
            },
            { sessionId: boundCdpSid, timeoutMs: 2_000 },
          );
          return;
        }

        if (msg.type === "text" && typeof msg.text === "string" && msg.text.length <= 500) {
          await claimHumanControl();
          if (!isTargetStillValid(boundCdpSid)) return;
          for (const character of msg.text.replace(/\r\n/g, "\n")) {
            if (!isTargetStillValid(boundCdpSid)) return;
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
                { sessionId: boundCdpSid, timeoutMs: 2_000 },
              );
            } catch {
              if (!isTargetStillValid(boundCdpSid)) return;
              await driver.client.send(
                "Input.insertText",
                { text: character },
                { sessionId: boundCdpSid, timeoutMs: 2_000 },
              );
              continue;
            }
            if (!isTargetStillValid(boundCdpSid)) return;
            await driver.client.send(
              "Input.dispatchKeyEvent",
              { type: "keyUp", key, ...keyCode },
              { sessionId: boundCdpSid, timeoutMs: 2_000 },
            );
          }
          return;
        }

        if (msg.type === "key" && typeof msg.key === "string") {
          const key = msg.key;
          const letter = /^[a-z]$/i.test(key) ? key.toUpperCase().charCodeAt(0) : undefined;
          const code = KEY_CODES[key] ?? letter;
          if (code === undefined) return;
          await claimHumanControl();
          if (!isTargetStillValid(boundCdpSid)) return;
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
            { sessionId: boundCdpSid, timeoutMs: 2_000 },
          );
          if (!isTargetStillValid(boundCdpSid)) return;
          await driver.client.send(
            "Input.dispatchKeyEvent",
            {
              type: "keyUp",
              key,
              windowsVirtualKeyCode: code,
              modifiers,
            },
            { sessionId: boundCdpSid, timeoutMs: 2_000 },
          );
        }
      };

      const captureFallbackFrame = async (): Promise<void> => {
        if (life.stopped || fallbackBusy || !isTargetReady()) return;
        const ws = active?.controllingSocket ?? null;
        if (ws === null || ws.readyState !== WebSocket.OPEN) return;
        if (emitBlankIfSensitive()) return;
        fallbackBusy = true;
        try {
          const captureGen = streamGeneration;
          const cdpSid = getActiveCdpSessionId();
          const metrics = await driver.client
            .send<{
              cssVisualViewport?: { clientWidth?: number; clientHeight?: number };
            }>("Page.getLayoutMetrics", undefined, { sessionId: cdpSid, timeoutMs: 2_000 })
            .catch(() => null);
          if (!isTargetReady() || captureGen !== streamGeneration || getActiveCdpSessionId() !== cdpSid) {
            return;
          }
          const vw = metrics?.cssVisualViewport?.clientWidth ?? 0;
          const vh = metrics?.cssVisualViewport?.clientHeight ?? 0;
          if (vw > 0 && vh > 0) {
            frameWidth = Math.max(1, vw);
            frameHeight = Math.max(1, vh);
          }
          if (emitBlankIfSensitive()) return;
          const shot = await driver.client.send<{ data?: string }>(
            "Page.captureScreenshot",
            {
              format: "jpeg",
              quality: 70,
              captureBeyondViewport: false,
              fromSurface: true,
            },
            { sessionId: cdpSid, timeoutMs: 3_000 },
          );
          if (!isTargetReady() || captureGen !== streamGeneration || getActiveCdpSessionId() !== cdpSid) {
            return;
          }
          if (emitBlankIfSensitive()) return;
          if (typeof shot.data === "string" && shot.data.length > 0) {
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

      const registration = await gateway.registerShare(
        {
          token,
          html: renderViewerHtml(resolvedHandoffBaseUrl),
          onTunnelRecovered: (newUrl) => {
            const current = active;
            if (current === null || life.stopped) return;
            current.url = newUrl;
            options.onTunnelRecovered?.(newUrl, current.expiresAt);
          },
          onTunnelDied: () => {
            options.onTunnelDied?.();
            void stopActive();
          },
          onViewerConnected: (ws) => {
            const current = active;
            if (current === null || life.stopped) {
              ws.close(1000, "share_stopped");
              return;
            }
            clearGraceTimer(current);
            current.controllingSocket = ws;

            ws.send(JSON.stringify({ type: "control", state: current.control }));
            if (!isTargetReady()) {
              ws.send(JSON.stringify({ type: "blank" }));
            } else {
              ws.send(JSON.stringify(buildDialogsPayload()));
              ws.send(JSON.stringify(buildNavigationPayload()));
              if (isFrameBlanked()) {
                latestFrameData = null;
                lastBlankedSent = true;
                ws.send(JSON.stringify({ type: "blank" }));
              } else if (latestFrameData !== null) {
                ws.send(JSON.stringify({ type: "frame", data: latestFrameData }));
              } else {
                void captureFallbackFrame();
              }
            }

            ws.on("close", () => {
              if (current.controllingSocket === ws) {
                current.controllingSocket = null;
              }
              if (life.stopped || active !== current) return;
              if (current.control === "human") {
                // 90s mobile disconnect grace: switching to a 2FA app drops the
                // WebSocket on mobile browsers; keep human control paused until
                // reconnect, explicit handback, or grace expiry.
                clearGraceTimer(current);
                if (disconnectGraceMs === 0) {
                  releaseHumanControl();
                } else {
                  current.disconnectGraceTimer = setTimeout(() => {
                    current.disconnectGraceTimer = null;
                    if (current.controllingSocket === null && current.control === "human") {
                      releaseHumanControl();
                    }
                  }, disconnectGraceMs);
                  current.disconnectGraceTimer.unref();
                }
              }
            });

            ws.on("message", (data) => {
              if (current.controllingSocket !== ws || life.stopped) return;
              const raw = String(data);
              // Bind every queued input to the target generation visible when
              // the message arrived so opener input can never reach a popup
              // adopted while the message was waiting in the queue or awaiting
              // claimHumanControl().
              const expectedGen = isTargetReady() ? readyGeneration : -1;
              // Handle `native_dialog` out-of-band because a prior pointer-up
              // input may be blocked on that dialog in the browser.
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
                    if (expectedGen < 0) return;
                    void claimHumanControl()
                      .then(() => {
                        if (
                          life.stopped ||
                          active !== current ||
                          current.controllingSocket !== ws ||
                          !isTargetReady() ||
                          streamGeneration !== expectedGen ||
                          readyGeneration !== expectedGen
                        ) {
                          return;
                        }
                        return driver.answerDialog(
                          parsed.id as string,
                          parsed.action as "accept" | "dismiss",
                          typeof parsed.text === "string" ? parsed.text : undefined,
                        );
                      })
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
                .then(() => handleViewerInput(raw, ws, expectedGen))
                .catch(() => {
                  if (current.controllingSocket === ws && ws.readyState === WebSocket.OPEN) {
                    ws.close(1011);
                  }
                });
            });
          },
        },
        signal,
      );

      const shareUrl = registration.url;
      const expiresAt = new Date(Date.now() + SHARE_LIFETIME_MS).toISOString();

      const offScreencast = driver.client.onEvent("Page.screencastFrame", (params, sid) => {
        if (sid !== getActiveCdpSessionId() || life.stopped) return;
        const data = typeof params.data === "string" ? params.data : undefined;
        const frameSessionId = typeof params.sessionId === "number" ? params.sessionId : undefined;
        if (frameSessionId !== undefined) {
          void driver.client
            .send(
              "Page.screencastFrameAck",
              { sessionId: frameSessionId },
              { sessionId: sid, timeoutMs: 2_000 },
            )
            .catch(() => undefined);
        }
        if (!isTargetReady()) return;
        if (emitBlankIfSensitive()) return;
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
        if (changedPageId === getActivePageId()) {
          broadcast(buildDialogsPayload());
        }
      });

      const offLifecycle = driver.onPageLifecycle((event) => {
        const current = active;
        if (current === null || life.stopped) return;

        if (event.kind === "created") {
          // Adopt ONLY popups opened by a page already in this share's owned stack.
          if (
            event.openerPageId !== null &&
            current.ownedPages.some((p) => p.pageId === event.openerPageId) &&
            !current.ownedPages.some((p) => p.pageId === event.pageId)
          ) {
            current.ownedPages.push({
              pageId: event.pageId,
              cdpSessionId: event.cdpSessionId,
              openerPageId: event.openerPageId,
            });
            void switchStreamTarget(event.pageId, event.cdpSessionId);
          }
          return;
        }

        if (event.kind === "navigated") {
          if (event.pageId === current.activePageId) {
            broadcast({
              type: "navigation",
              url: driver.maskOutput(event.url),
              origin: driver.maskOutput(event.origin),
            });
          }
          return;
        }

        if (event.kind === "closed") {
          const idx = current.ownedPages.findIndex((p) => p.pageId === event.pageId);
          if (idx < 0) return;
          const [closedEntry] = current.ownedPages.splice(idx, 1);
          const closedOpenerId = closedEntry?.openerPageId ?? null;
          // Preserve the ancestor chain for any surviving children of the closed page.
          for (const entry of current.ownedPages) {
            if (entry.openerPageId === event.pageId) {
              entry.openerPageId = closedOpenerId;
            }
          }
          const currentTargetPageId = current.pendingTargetPageId ?? current.activePageId;
          if (currentTargetPageId === event.pageId) {
            if (current.pendingTargetPageId === event.pageId) {
              current.pendingTargetPageId = null;
            }
            // Walk ONLY the closed page's actual opener chain to find its
            // nearest surviving ancestor. If no live owned opener remains,
            // invalidate any in-flight switch and end the stream cleanly
            // rather than jumping to an unrelated sibling.
            const target =
              closedOpenerId !== null
                ? current.ownedPages.find((p) => p.pageId === closedOpenerId)
                : undefined;
            if (target !== undefined) {
              void switchStreamTarget(target.pageId, target.cdpSessionId);
            } else {
              ++streamGeneration;
              void stopActive();
            }
          }
        }
      });

      const offClose = driver.client.onClose(() => {
        void stopActive();
      });

      const fallbackTimer = setInterval(() => {
        if (emitBlankIfSensitive()) return;
        if (Date.now() - lastFrameAt >= FALLBACK_FRAME_INTERVAL_MS) {
          void captureFallbackFrame();
        }
      }, FALLBACK_FRAME_INTERVAL_MS);
      fallbackTimer.unref();

      const timer = setTimeout(() => {
        void stopActive();
      }, SHARE_LIFETIME_MS);
      timer.unref();

      active = {
        registration,
        ownedPages: [
          { pageId: handle.pageId, cdpSessionId: initialCdpSessionId, openerPageId: null },
        ],
        activePageId: handle.pageId,
        activeCdpSessionId: initialCdpSessionId,
        pendingTargetPageId: null,
        url: shareUrl,
        expiresAt,
        control: initialControl,
        hadHumanControl: initialControl === "human",
        controllingSocket: null,
        disconnectGraceTimer: null,
        timer,
        fallbackTimer,
        offScreencast,
        offDialogs,
        offLifecycle,
        offClose,
        ...(onEnded !== undefined ? { onEnded } : {}),
        life,
        broadcast,
        handbackTriggered: false,
      };
      if (initialControl === "human") {
        options.onControlChanged?.("human");
      }

      // Do NOT swallow screencast startup failures: if CDP refuses to start
      // streaming, tear down cleanly and propagate the error.
      try {
        await driver.client.send(
          "Page.startScreencast",
          { format: "jpeg", quality: 70, everyNthFrame: 2 },
          {
            sessionId: initialCdpSessionId,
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
            sessionId: initialCdpSessionId,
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
        control: initialControl,
        ...(foregroundResult !== undefined ? { foreground: foregroundResult } : {}),
      };
    },

    stopShare: async () => {
      await stopActive();
      return { stopped: true };
    },

    isShareLive: () => {
      if (active === null || active.life.stopped) return false;
      if (!gateway.isLive()) {
        void stopActive();
        return false;
      }
      return true;
    },

    getControlState: () => {
      if (active === null || active.life.stopped) return null;
      return active.control;
    },

    sendHandoff: () => {
      if (active === null || active.life.stopped) return false;
      active.broadcast({ type: "handoff" });
      return true;
    },

    ...(ownsGateway
      ? {
          closeGateway: async () => {
            await stopActive();
            await gateway.close();
          },
        }
      : {}),
  };
}
