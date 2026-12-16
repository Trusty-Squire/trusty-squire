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

import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import sharp from "sharp";
import { WebSocket } from "ws";
import type { OpaquePageId } from "../types.js";
import type { ReplLiveShareProvider } from "../../repl/broker-bridge.js";
import type {
  SquirewrightAuthChallengeEvent,
  SquirewrightDriver,
  SquirewrightFileChooserEvent,
  SquirewrightSelectMenuInfo,
} from "./driver.js";
import {
  ShareGateway,
  validateFixedChannelsHandoffUrl,
  type RegisteredShareHandle,
  type ShareRelayAuth,
  type SquirewrightShareTunnel,
  type SquirewrightShareTunnelFactory,
} from "./share-gateway.js";

export type { ShareRelayAuth, SquirewrightShareTunnel, SquirewrightShareTunnelFactory };

const SHARE_LIFETIME_MS = 10 * 60_000;
const DEFAULT_DISCONNECT_GRACE_MS = 90_000;
const MAX_INPUT_BYTES = 4_096;
const MAX_PENDING_INPUT_QUEUE = 256;
const MAX_DIALOG_INPUT_BYTES = 20_000;
const MAX_UPLOAD_FILES = 5;
const MAX_UPLOAD_FILE_BYTES = 5 * 1024 * 1024;
const MAX_UPLOAD_TOTAL_BYTES = 10 * 1024 * 1024;
const MAX_FILE_UPLOAD_MESSAGE_BYTES = 18 * 1024 * 1024;
const DEFAULT_BLANK_FRAME_THRESHOLD = 4;
const FALLBACK_FRAME_INTERVAL_MS = 750;
const KEYBOARD_FOCUS_CHECK_MS = 150;
const VIEWPORT_RETRY_MS = 100;
const MOUSE_BUTTON_MASK = { left: 1, middle: 4, right: 2 } as const;
type MouseButton = keyof typeof MOUSE_BUTTON_MASK;
const FRAME_QUALITY = 85;
const BLANK_FRAME_NOTICE_MESSAGE =
  "The remote browser is rendering blank frames (for example, in a non-interactive Windows Session 0 or logged-out macOS GUI session). Restart the broker in headless mode or re-run connect.";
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
  /** Static auth credentials for the outbound first-party `live.trustysquire.ai` relay. */
  readonly relayAuth?: ShareRelayAuth;
  /** Dynamic resolver for outbound relay auth credentials (e.g. session account updates). */
  readonly getRelayAuth?: () => ShareRelayAuth | undefined;
  /** Ceremony-only hook. Reaching the native handoff page ends frame delivery. */
  readonly onHandoffPageReached?: () => void;
  /** Override share lifetime in ms (default 10 minutes; ceremonies pass pairing TTL). */
  readonly lifetimeMs?: number;
  /** Disconnect grace window in ms before a dropped viewer releases human control (default 90s). */
  readonly disconnectGraceMs?: number;
  /**
   * Enable CDP `WebAuthn.enable` with non-verifying virtual authenticators during
   * remote live-share so sites fail fast to "Try another way" (password / TOTP / phone).
   * Defaults to `true` unless `TRUSTY_SQUIRE_LIVE_SHARE_ALLOW_LOCAL_WEBAUTHN=1`.
   */
  readonly webAuthnFastFail?: boolean;
  /** Consecutive uniform-blank frames on a non-blank page before raising a render notice (default 4). */
  readonly blankFrameThreshold?: number;
  /** Optional hook invoked when consecutive uniform-blank frames are detected on a non-blank page. */
  readonly onBlankFramesDetected?: (info: { consecutiveBlankFrames: number; url: string }) => void;
  /** Optional custom blank-frame detector (defaults to sharp pixel-channel variance check). */
  readonly isFrameUniformBlank?: (jpegBase64: string) => Promise<boolean>;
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

export async function isUniformBlankJpegBase64(base64Data: string): Promise<boolean> {
  return (await probeUniformBlankJpegBase64(base64Data)) === true;
}

async function probeUniformBlankJpegBase64(base64Data: string): Promise<boolean | null> {
  if (typeof base64Data !== "string" || base64Data.length === 0) return null;
  try {
    const buf = Buffer.from(base64Data, "base64");
    if (buf.length === 0) return null;
    const stats = await sharp(buf).stats();
    if (!Array.isArray(stats.channels) || stats.channels.length === 0) return null;
    return stats.channels.every((channel) => channel.stdev < 1.0);
  } catch {
    return null;
  }
}

function sanitizeUploadFilename(rawName: string, fallbackIndex: number): string {
  const base = basename(rawName.replace(/\\/g, "/"))
    .replace(/[\x00-\x1f\x7f<>:"|?*]/g, "_")
    .trim();
  if (base.length === 0 || base === "." || base === "..") {
    return `upload-${fallbackIndex + 1}.bin`;
  }
  return base.slice(0, 128);
}

interface PendingFedCmAccount {
  readonly index: number;
  readonly accountId: string;
  readonly name: string;
  readonly email: string;
  readonly givenName: string;
  readonly idpConfigUrl: string;
  readonly loginState: string;
}

interface PendingFedCmState {
  readonly cdpSessionId: string;
  readonly pageId: OpaquePageId;
  readonly dialogId: string;
  readonly dialogType: string;
  readonly title: string;
  readonly subtitle: string;
  readonly accounts: readonly PendingFedCmAccount[];
}

interface PendingSelectState extends SquirewrightSelectMenuInfo {
  readonly selectId: string;
  readonly pageId: OpaquePageId;
}

interface PendingAuthChallengeState {
  readonly id: string;
  readonly requestId: string;
  readonly cdpSessionId: string;
  readonly pageId: OpaquePageId | null;
  readonly origin: string;
  readonly scheme: string;
  readonly realm: string;
}

interface PendingFileChooserState {
  readonly id: string;
  readonly pageId: OpaquePageId;
  readonly cdpSessionId: string;
  readonly frameId: string;
  readonly mode: string;
  readonly backendNodeId?: number;
  readonly accept?: string;
}

interface ViewerViewport {
  width: number;
  height: number;
  deviceScaleFactor: number;
  mobile: boolean;
  keyboardOpen: boolean;
}

function parseViewport(msg: Record<string, unknown>): ViewerViewport | null {
  const { width, height, deviceScaleFactor, mobile, keyboardOpen } = msg;
  if (
    typeof width !== "number" ||
    !Number.isFinite(width) ||
    width <= 0 ||
    typeof height !== "number" ||
    !Number.isFinite(height) ||
    height <= 0 ||
    typeof deviceScaleFactor !== "number" ||
    !Number.isFinite(deviceScaleFactor) ||
    deviceScaleFactor <= 0 ||
    typeof mobile !== "boolean" ||
    typeof keyboardOpen !== "boolean"
  )
    return null;
  return {
    width: Math.min(1920, Math.max(320, Math.round(width))),
    height: Math.min(1440, Math.max(240, Math.round(height))),
    deviceScaleFactor: Math.min(
      mobile && width >= 320 && width <= 500 && height <= 1440 ? 3 : 2,
      Math.max(1, deviceScaleFactor),
    ),
    mobile,
    keyboardOpen,
  };
}

function parseInitialViewport(rawUrl: string): ViewerViewport | null {
  const query = new URLSearchParams(rawUrl.split("?", 2)[1]);
  const mobile = query.get("m");
  const keyboard = query.get("kb");
  if (mobile !== "0" && mobile !== "1") return null;
  if (keyboard !== null && keyboard !== "0" && keyboard !== "1") return null;
  return parseViewport({
    width: Number(query.get("w")),
    height: Number(query.get("h")),
    deviceScaleFactor: Number(query.get("dpr")),
    mobile: mobile === "1",
    keyboardOpen: keyboard === "1",
  });
}

interface ConfiguredChromeSession {
  surfaceTail: Promise<void>;
  overridden: boolean;
  readonly enabledFetch: boolean;
  readonly unregisterAuth: () => void;
  webAuthnAuthenticatorIds: string[];
}

interface OwnedPageEntry {
  readonly pageId: OpaquePageId;
  readonly cdpSessionId: string;
  openerPageId: OpaquePageId | null;
}

interface ActiveShareState {
  releasing: boolean;
  handoffSent: boolean;
  viewport: ViewerViewport | null;
  readonly registration: RegisteredShareHandle;
  readonly ownedPages: OwnedPageEntry[];
  readonly configuredSessions: Map<string, ConfiguredChromeSession>;
  readonly webAuthnFastFail: boolean;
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
  offFedCmShown: () => void;
  offFedCmClosed: () => void;
  offFileChooser: () => void;
  offLifecycle: () => void;
  offDocument: () => void;
  offClose: () => void;
  onEnded?: () => void;
  life: { stopped: boolean };
  broadcast: (payload: Record<string, unknown>) => void;
  handbackTriggered: boolean;
  pendingFedCm: PendingFedCmState | null;
  pendingSelect: PendingSelectState | null;
  pendingAuth: PendingAuthChallengeState | null;
  pendingFileChooser: PendingFileChooserState | null;
  uploadTempDir: string | null;
  renderNoticeActive: boolean;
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
  sendHandoff(handoffUrl?: string): boolean;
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
  const shareLifetimeMs = Math.max(1_000, options.lifetimeMs ?? SHARE_LIFETIME_MS);
  const webAuthnFastFail =
    options.webAuthnFastFail ?? process.env.TRUSTY_SQUIRE_LIVE_SHARE_ALLOW_LOCAL_WEBAUTHN !== "1";
  const blankFrameThreshold = Math.max(
    1,
    options.blankFrameThreshold ?? DEFAULT_BLANK_FRAME_THRESHOLD,
  );
  const checkUniformBlank: (jpegBase64: string) => Promise<boolean | null> =
    options.isFrameUniformBlank ?? probeUniformBlankJpegBase64;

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

  const clearMetrics = async (sessionId: string, session: ConfiguredChromeSession) => {
    if (!session.overridden) return;
    await driver.client
      .send("Emulation.clearDeviceMetricsOverride", undefined, { sessionId, timeoutMs: 2_000 })
      .then(() => {
        session.overridden = false;
      })
      .catch(() => undefined);
  };

  const clearViewport = (sessionId: string, session: ConfiguredChromeSession) => {
    session.surfaceTail = session.surfaceTail.then(() => clearMetrics(sessionId, session));
    return session.surfaceTail;
  };

  const teardownChromeSession = async (
    state: ActiveShareState,
    cdpSessionId: string,
  ): Promise<void> => {
    if (state.pendingAuth !== null && state.pendingAuth.cdpSessionId === cdpSessionId) {
      const pendingAuth = state.pendingAuth;
      state.pendingAuth = null;
      await driver.client
        .send(
          "Fetch.continueWithAuth",
          {
            requestId: pendingAuth.requestId,
            authChallengeResponse: { response: "CancelAuth" },
          },
          { sessionId: cdpSessionId, timeoutMs: 2_000 },
        )
        .catch(() => undefined);
    }
    const configured = state.configuredSessions.get(cdpSessionId);
    if (configured === undefined) return;
    state.configuredSessions.delete(cdpSessionId);
    configured.unregisterAuth();
    const disableCalls: Array<Promise<unknown>> = [
      clearViewport(cdpSessionId, configured),
      driver.client
        .send("FedCm.disable", undefined, { sessionId: cdpSessionId, timeoutMs: 2_000 })
        .catch(() => undefined),
    ];
    if (state.webAuthnFastFail) {
      for (const authenticatorId of configured.webAuthnAuthenticatorIds) {
        disableCalls.push(
          driver.client
            .send(
              "WebAuthn.removeVirtualAuthenticator",
              { authenticatorId },
              { sessionId: cdpSessionId, timeoutMs: 2_000 },
            )
            .catch(() => undefined),
        );
      }
      disableCalls.push(
        driver.client
          .send("WebAuthn.disable", undefined, { sessionId: cdpSessionId, timeoutMs: 2_000 })
          .catch(() => undefined),
      );
    }
    if (
      configured.enabledFetch &&
      !(typeof driver.hasProxyAuth === "function" && driver.hasProxyAuth())
    ) {
      if (
        typeof driver.hasAllowedCookieOriginsForSession === "function" &&
        driver.hasAllowedCookieOriginsForSession(cdpSessionId)
      ) {
        disableCalls.push(
          driver.client
            .send(
              "Fetch.enable",
              {
                patterns: [{ urlPattern: "*", requestStage: "Request" }],
                handleAuthRequests: false,
              },
              { sessionId: cdpSessionId, timeoutMs: 2_000 },
            )
            .catch(async () => {
              if (typeof driver.failClosedScopedSession === "function") {
                await driver.failClosedScopedSession(cdpSessionId).catch(() => undefined);
              }
            }),
        );
      } else {
        disableCalls.push(
          driver.client
            .send("Fetch.disable", undefined, { sessionId: cdpSessionId, timeoutMs: 2_000 })
            .catch(() => undefined),
        );
      }
    }
    await Promise.all(disableCalls);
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
    current.offFedCmShown();
    current.offFedCmClosed();
    current.offFileChooser();
    current.offLifecycle();
    current.offDocument();
    current.offClose();

    await Promise.all(
      [...current.configuredSessions.keys()].map((sid) => teardownChromeSession(current, sid)),
    );
    if (current.control === "human") {
      current.control = "agent";
      options.onControlChanged?.("agent");
      triggerHandbackOnce(current);
    }

    if (current.uploadTempDir !== null) {
      const dirToRemove = current.uploadTempDir;
      current.uploadTempDir = null;
      try {
        rmSync(dirToRemove, { recursive: true, force: true });
      } catch {
        // Best-effort temp upload cleanup.
      }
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
      let lastCastData: string | null = null;
      let fallbackCapture: symbol | null = null;
      let captureRequested = false;
      let lastBlankedSent = false;
      let streamGeneration = 0;
      let readyGeneration = 0;
      let frameRevision = 0;
      let canvasTouchSession: string | null = null;
      let canvasMousePress: { sessionId: string; button: MouseButton } | null = null;
      let viewportGeneration = 0;
      let pendingViewport: ViewerViewport | null = null;
      let viewerViewportId: number | undefined;
      let primingTarget: number | null = null;
      let documentGeneration = 0;
      const unverifiedDocuments = new Map<string, string>();
      let castStartedAt = 0;
      let handoffPending = false;
      let stopScreencastPromise: Promise<void> | null = null;
      let suppressNextPointerUp = false;
      let suppressNextTouchEnd = false;
      let consecutiveBlankFrames = 0;
      let blankCheckInFlight = false;
      const life = { stopped: false };
      const isTargetReady = (): boolean => !life.stopped && readyGeneration === streamGeneration;
      const resolvedHandoffBaseUrl =
        options.handoffBaseUrl ??
        process.env.TRUSTY_SQUIRE_WEB_URL ??
        process.env.TRUSTY_SQUIRE_INSTALL_BASE_URL ??
        "https://trustysquire.ai";

      const isFrameBlanked = (): boolean =>
        driver.isCardMaskActive() || driver.isCeremonySilenced();

      const withChromeSurface = <T>(sessionId: string, action: () => Promise<T>) => {
        const session = active?.configuredSessions.get(sessionId);
        if (!session) return action();
        const result = session.surfaceTail.then(action);
        session.surfaceTail = result.then(() => undefined, () => undefined);
        return result;
      };

      const cancelCanvasTouch = () => {
        const sessionId = canvasTouchSession;
        if (sessionId === null) return;
        canvasTouchSession = null;
        // Ending a stale touch would synthesize a click in the new layout.
        void withChromeSurface(sessionId, () =>
          driver.client.send("Input.dispatchTouchEvent", {
            type: "touchCancel",
            touchPoints: [],
          }, { sessionId, timeoutMs: 2_000 }),
        ).catch(() => undefined);
      };

      const cancelCanvasMouse = () => {
        if (canvasMousePress === null) return;
        const { sessionId, button } = canvasMousePress;
        canvasMousePress = null;
        void withChromeSurface(sessionId, async () => {
          const opts = { sessionId, timeoutMs: 2_000 };
          const send = (params: Record<string, unknown>) =>
            driver.client.send("Input.dispatchMouseEvent", params, opts);
          // Cancel a native drag before sending a release that could drop it.
          await driver.client.send("Input.cancelDragging", undefined, opts).catch(() => undefined);
          const outside = { x: -1, y: -1 };
          // A move with no buttons releases pointer capture. Chromium keeps
          // the click count from the press, so clear it outside the viewport
          // before sending the mouse-up that ends page-managed drags.
          await send({ type: "mouseMoved", ...outside, button: "none", buttons: 0 });
          const unclicked = { ...outside, button, clickCount: 0 };
          try {
            await send({ type: "mousePressed", ...unclicked });
          } finally {
            await send({ type: "mouseReleased", ...unclicked, buttons: 0 });
          }
        }).catch(() => undefined);
      };

      const cancelCanvasGestures = () => {
        cancelCanvasTouch();
        cancelCanvasMouse();
      };

      const invalidateCanvasInput = () => {
        ++frameRevision;
        latestFrameData = null;
        cancelCanvasGestures();
      };

      const updateUnfittedGeometry = (width: number, height: number) => {
        if (frameWidth === width && frameHeight === height) return;
        invalidateCanvasInput();
        frameWidth = width;
        frameHeight = height;
      };

      const checkHandoffPage = (url: string | undefined): boolean => {
        if (
          !handoffPending &&
          options.onHandoffPageReached !== undefined &&
          url !== undefined &&
          validateFixedChannelsHandoffUrl(url, resolvedHandoffBaseUrl) !== null
        ) {
          handoffPending = true;
          invalidateCanvasInput();
          broadcast({ type: "handoff_pending" });
          options.onHandoffPageReached();
        }
        return handoffPending;
      };

      const syncViewportGeometry = async (cdpSid: string, valid = () => true): Promise<void> => {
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
          if (valid() && !active?.viewport && vw > 0 && vh > 0) {
            updateUnfittedGeometry(Math.max(1, vw), Math.max(1, vh));
          }
        } catch {
          // Keep current viewport size until screencast metadata updates it.
        }
      };

      await syncViewportGeometry(initialCdpSessionId);

      const getActivePageId = (): OpaquePageId => active?.activePageId ?? handle.pageId;
      const isDocumentViewportUnverified = () =>
        active?.control === "human" &&
        (active.viewport !== null || pendingViewport !== null) &&
        unverifiedDocuments.has(active.activeCdpSessionId);
      const framePayload = (data: string) => ({
        type: "frame",
        data,
        frameRevision,
        ...(active?.viewport && viewerViewportId !== undefined
          ? { viewportId: viewerViewportId }
          : {}),
      });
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

      const getHistory = (sessionId: string) =>
        driver.client
          .send<{
            currentIndex: number;
            entries: Array<{ id: number }>;
          }>("Page.getNavigationHistory", undefined, { sessionId, timeoutMs: 2_000 })
          .catch(() => null);

      const currentDocumentId = (): string => `${streamGeneration}:${documentGeneration}`;

      const buildNavigationPayload = (
        history?: Awaited<ReturnType<typeof getHistory>>,
      ): Record<string, unknown> => {
        const info = driver.getPageUrlAndOrigin(getActivePageId());
        const url = info?.url ?? "about:blank";
        const origin = info?.origin ?? "";
        return {
          type: "navigation",
          canGoBack: !!history && history.currentIndex > 0,
          canGoForward: !!history?.entries && history.currentIndex + 1 < history.entries.length,
          url: driver.maskOutput(url),
          origin: driver.maskOutput(origin),
          documentId: currentDocumentId(),
        };
      };

      const buildFedCmPayload = (state: ActiveShareState | null): Record<string, unknown> => {
        const pending = state?.pendingFedCm ?? null;
        if (pending === null || pending.pageId !== getActivePageId()) {
          return {
            type: "fedcm_dialog",
            dialogId: null,
            dialogType: "",
            title: "",
            subtitle: "",
            accounts: [],
          };
        }
        return {
          type: "fedcm_dialog",
          dialogId: pending.dialogId,
          dialogType: pending.dialogType,
          title: pending.title,
          subtitle: pending.subtitle,
          accounts: pending.accounts,
        };
      };

      const buildSelectPayload = (state: ActiveShareState | null): Record<string, unknown> => {
        const pending = state?.pendingSelect ?? null;
        if (pending === null || pending.pageId !== getActivePageId()) {
          return { type: "select_menu", selectId: null, label: "", options: [] };
        }
        return {
          type: "select_menu",
          selectId: pending.selectId,
          label: driver.maskOutput(pending.label),
          options: pending.options.map((opt) => ({
            index: opt.index,
            value: driver.maskOutput(opt.value),
            label: driver.maskOutput(opt.label),
            disabled: opt.disabled,
            selected: opt.selected,
            ...(opt.group !== undefined && opt.group.length > 0
              ? { group: driver.maskOutput(opt.group) }
              : {}),
          })),
        };
      };

      const buildAuthPayload = (state: ActiveShareState | null): Record<string, unknown> => {
        const pending = state?.pendingAuth ?? null;
        if (pending === null) {
          return { type: "auth_required", id: null, origin: "", scheme: "", realm: "" };
        }
        return {
          type: "auth_required",
          id: pending.id,
          origin: driver.maskOutput(pending.origin),
          scheme: pending.scheme,
          realm: driver.maskOutput(pending.realm),
        };
      };

      const buildFileChooserPayload = (state: ActiveShareState | null): Record<string, unknown> => {
        const pending = state?.pendingFileChooser ?? null;
        if (pending === null || pending.pageId !== getActivePageId()) {
          return {
            type: "file_chooser",
            id: null,
            mode: "",
            multiple: false,
            accept: "",
            canUpload: false,
            maxFiles: 0,
            maxFileBytes: MAX_UPLOAD_FILE_BYTES,
            maxTotalBytes: MAX_UPLOAD_TOTAL_BYTES,
          };
        }
        return {
          type: "file_chooser",
          id: pending.id,
          mode: pending.mode,
          multiple: pending.mode === "selectMultiple",
          accept: pending.accept ?? "",
          canUpload: pending.backendNodeId !== undefined,
          maxFiles: pending.mode === "selectMultiple" ? MAX_UPLOAD_FILES : 1,
          maxFileBytes: MAX_UPLOAD_FILE_BYTES,
          maxTotalBytes: MAX_UPLOAD_TOTAL_BYTES,
        };
      };

      const buildRenderNoticePayload = (
        state: ActiveShareState | null,
      ): Record<string, unknown> => ({
        type: "render_notice",
        kind: state?.renderNoticeActive === true ? "blank_frame_detected" : null,
        message: state?.renderNoticeActive === true ? BLANK_FRAME_NOTICE_MESSAGE : "",
      });

      const broadcast = (payload: Record<string, unknown>): void => {
        if (life.stopped) return;
        const ws = active?.controllingSocket ?? null;
        if (ws === null || ws.readyState !== WebSocket.OPEN) return;
        if (payload.type === "frame" && ws.bufferedAmount >= 1_000_000) return;
        ws.send(JSON.stringify(payload));
      };

      // Publish the verified origin immediately, without waiting on Chrome history.
      let historyRequest = 0;
      const refreshHistory = async () => {
        const request = ++historyRequest;
        const generation = streamGeneration;
        const history = await getHistory(getActiveCdpSessionId());
        if (
          history?.entries &&
          request === historyRequest &&
          generation === streamGeneration &&
          isTargetReady()
        ) {
          broadcast(buildNavigationPayload(history));
        }
      };

      const inspectFrameForBlankRendering = (frameBase64: string): void => {
        const current = active;
        if (current === null || life.stopped || blankCheckInFlight || isFrameBlanked()) return;
        const pageInfo = driver.getPageUrlAndOrigin(getActivePageId());
        const currentUrl = pageInfo?.url ?? "";
        if (currentUrl.length === 0 || currentUrl === "about:blank") {
          consecutiveBlankFrames = 0;
          return;
        }
        blankCheckInFlight = true;
        void checkUniformBlank(frameBase64)
          .then((isBlank) => {
            if (isBlank === null) return;
            if (life.stopped || active !== current || isFrameBlanked()) return;
            if (isBlank) {
              consecutiveBlankFrames += 1;
              if (consecutiveBlankFrames >= blankFrameThreshold && !current.renderNoticeActive) {
                current.renderNoticeActive = true;
                broadcast(buildRenderNoticePayload(current));
                options.onBlankFramesDetected?.({
                  consecutiveBlankFrames,
                  url: driver.maskOutput(currentUrl),
                });
              }
            } else {
              consecutiveBlankFrames = 0;
              if (current.renderNoticeActive) {
                current.renderNoticeActive = false;
                broadcast(buildRenderNoticePayload(current));
              }
            }
          })
          .catch(() => undefined)
          .finally(() => {
            blankCheckInFlight = false;
          });
      };

      const handleAuthChallenge = (event: SquirewrightAuthChallengeEvent): boolean => {
        const current = active;
        if (current === null || life.stopped) return false;
        const ownsSession = current.ownedPages.some(
          (p) => p.cdpSessionId === event.cdpSessionId || p.pageId === event.pageId,
        );
        if (!ownsSession) return false;
        if (current.pendingAuth !== null) {
          const prior = current.pendingAuth;
          void driver.client
            .send(
              "Fetch.continueWithAuth",
              {
                requestId: prior.requestId,
                authChallengeResponse: { response: "CancelAuth" },
              },
              { sessionId: prior.cdpSessionId, timeoutMs: 2_000 },
            )
            .catch(() => undefined);
        }
        current.pendingAuth = {
          id: randomUUID(),
          requestId: event.requestId,
          cdpSessionId: event.cdpSessionId,
          pageId: event.pageId,
          origin: event.origin || event.url,
          scheme: event.scheme || "Basic",
          realm: event.realm || "",
        };
        broadcast(buildAuthPayload(current));
        return true;
      };

      const configureChromeSession = async (
        state: ActiveShareState,
        cdpSessionId: string,
      ): Promise<void> => {
        if (life.stopped || state.configuredSessions.has(cdpSessionId)) return;
        const unregisterAuth =
          typeof driver.registerAuthChallengeHandler === "function"
            ? driver.registerAuthChallengeHandler(cdpSessionId, handleAuthChallenge)
            : () => undefined;
        const needFetchEnable = !(
          typeof driver.hasProxyAuth === "function" && driver.hasProxyAuth()
        );
        const sessionRecord: ConfiguredChromeSession = {
          surfaceTail: Promise.resolve(),
          overridden: false,
          enabledFetch: needFetchEnable,
          unregisterAuth,
          webAuthnAuthenticatorIds: [],
        };
        state.configuredSessions.set(cdpSessionId, sessionRecord);
        const setupCalls: Array<Promise<unknown>> = [
          driver.client
            .send(
              "FedCm.enable",
              { disableRejectionDelay: true },
              {
                sessionId: cdpSessionId,
                timeoutMs: 2_000,
                ...(signal !== undefined ? { signal } : {}),
              },
            )
            .catch(() => undefined),
        ];
        if (state.webAuthnFastFail) {
          // Chromium's virtual WebAuthn environment with zero authenticators waits out
          // the full site timeout (60s+) on both `get()` and `create()`. Register empty
          // non-verifying USB and internal virtual authenticators so every `get()` and
          // `create()` (across platform/cross-platform and required/preferred/discouraged)
          // fails fast (~1 ms) with `NotAllowedError` and never mints a credential.
          setupCalls.push(
            driver.client
              .send(
                "WebAuthn.enable",
                { enableUI: false },
                {
                  sessionId: cdpSessionId,
                  timeoutMs: 2_000,
                  ...(signal !== undefined ? { signal } : {}),
                },
              )
              .then(async () => {
                for (const transport of ["usb", "internal"] as const) {
                  const added = await driver.client.send<{ authenticatorId?: string }>(
                    "WebAuthn.addVirtualAuthenticator",
                    {
                      options: {
                        protocol: "ctap2",
                        transport,
                        hasResidentKey: true,
                        hasUserVerification: true,
                        isUserVerified: false,
                        automaticPresenceSimulation: true,
                      },
                    },
                    {
                      sessionId: cdpSessionId,
                      timeoutMs: 2_000,
                      ...(signal !== undefined ? { signal } : {}),
                    },
                  );
                  if (typeof added?.authenticatorId === "string") {
                    sessionRecord.webAuthnAuthenticatorIds.push(added.authenticatorId);
                  }
                }
              })
              .catch(() => undefined),
          );
        }
        if (needFetchEnable) {
          setupCalls.push(
            driver.client
              .send(
                "Fetch.enable",
                { patterns: [{ urlPattern: "*" }], handleAuthRequests: true },
                {
                  sessionId: cdpSessionId,
                  timeoutMs: 2_000,
                  ...(signal !== undefined ? { signal } : {}),
                },
              )
              .catch(() => undefined),
          );
        }
        await Promise.all(setupCalls);
      };

      const emitBlankIfSensitive = (): boolean => {
        if (!isFrameBlanked()) {
          lastBlankedSent = false;
          return false;
        }
        latestFrameData = null;
        lastCastData = null;
        if (!lastBlankedSent) {
          lastBlankedSent = true;
          invalidateCanvasInput();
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

      const releaseHumanControl = async (): Promise<void> => {
        const current = active;
        if (current === null || life.stopped) return;
        clearGraceTimer(current);
        if (current.control !== "human" || current.releasing) return;
        // Fence reconnects and popup adoption before waiting for any pending CDP calls.
        current.releasing = true;
        invalidateCanvasInput();
        ++viewportGeneration;
        pendingViewport = null;
        current.viewport = null;
        await Promise.all(
          [...current.configuredSessions].map(([sid, session]) => clearViewport(sid, session)),
        );
        if (life.stopped || active !== current || current.control !== "human") return;
        current.control = "agent";
        current.releasing = false;
        options.onControlChanged?.("agent");
        broadcast({ type: "control", state: "agent" });
        triggerHandbackOnce(current);
      };

      const scrollFocusedInputIntoView = async (
        sessionId: string,
        mode: "force" | "recheck" | "watch" = "force",
      ) => {
        const pageId = getActivePageId();
        const streamRevision = streamGeneration;
        const viewportRevision = viewportGeneration;
        const documentRevision = documentGeneration;
        const valid = () =>
          isTargetReady() &&
          !handoffPending &&
          active?.control === "human" &&
          !active.releasing &&
          active.viewport?.keyboardOpen === true &&
          streamRevision === streamGeneration &&
          viewportRevision === viewportGeneration &&
          documentRevision === documentGeneration &&
          sessionId === getActiveCdpSessionId();
        type VisibleBounds = { left: number; top: number; right: number; bottom: number };
        const buildExpression = (ancestorBounds: VisibleBounds | null) => {
          const forceRecenter = mode === "force";
          const recheckVisibility = mode === "recheck";
          const boundsLiteral = ancestorBounds === null ? "null" : JSON.stringify(ancestorBounds);
          return `(() => {
          // Check focus and layout after native focus and input handlers run.
          let watch = globalThis.squireShareFocus;
          if (!watch) {
            watch = globalThis.squireShareFocus = { field: null, dirty: true };
            const markDirty = () => { watch.dirty = true; };
            for (const event of ["focusin", "input"]) {
              document.addEventListener(event, markDirty, { capture: true, passive: true });
            }
            if (document.readyState !== "complete") {
              window.addEventListener("load", markDirty, { once: true });
            }
          }
          let field = document.activeElement;
          while (field?.shadowRoot?.activeElement) field = field.shadowRoot.activeElement;
          const changed = field !== watch.field || watch.dirty;
          watch.field = field;
          watch.dirty = false;
          const ancestorBounds = ${boundsLiteral};
          const effLeft = Math.max(0, ancestorBounds ? ancestorBounds.left : 0);
          const effTop = Math.max(0, ancestorBounds ? ancestorBounds.top : 0);
          const effRight = Math.min(
            window.innerWidth,
            ancestorBounds ? ancestorBounds.right : window.innerWidth,
          );
          const effBottom = Math.min(
            window.innerHeight,
            ancestorBounds ? ancestorBounds.bottom : window.innerHeight,
          );
          if (field?.matches("iframe,frame")) {
            const r = field.getBoundingClientRect();
            const cs = getComputedStyle(field);
            const contentLeft = r.left + (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.paddingLeft) || 0);
            const contentTop = r.top + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.paddingTop) || 0);
            const contentRight = r.right - (parseFloat(cs.borderRightWidth) || 0) - (parseFloat(cs.paddingRight) || 0);
            const contentBottom = r.bottom - (parseFloat(cs.borderBottomWidth) || 0) - (parseFloat(cs.paddingBottom) || 0);
            return {
              frame: true,
              left: Math.max(contentLeft, effLeft) - contentLeft,
              top: Math.max(contentTop, effTop) - contentTop,
              right: Math.min(contentRight, effRight) - contentLeft,
              bottom: Math.min(contentBottom, effBottom) - contentTop,
            };
          }
          if ((${forceRecenter} || ${recheckVisibility} || changed) &&
              (field?.matches("input,textarea,[role=textbox]") || field?.isContentEditable)) {
            const before = field.getBoundingClientRect();
            const clipped =
              effRight <= effLeft ||
              effBottom <= effTop ||
              before.top < effTop ||
              before.bottom > effBottom ||
              before.left < effLeft ||
              before.right > effRight;
            if (!${forceRecenter} && !clipped) return "visible";
            field.scrollIntoView({block:"center", inline:"nearest", behavior:"instant"});
            const after = field.getBoundingClientRect();
            // A child field can also scroll an ancestor outside its own viewport.
            return window !== window.top || before.top !== after.top || before.left !== after.left;
          }
          return false;
        })()`;
        };
        const parseFrameBounds = (value: unknown): VisibleBounds | null =>
          isRecord(value) &&
          value.frame === true &&
          typeof value.left === "number" &&
          typeof value.top === "number" &&
          typeof value.right === "number" &&
          typeof value.bottom === "number"
            ? { left: value.left, top: value.top, right: value.right, bottom: value.bottom }
            : null;
        if (!valid()) return false;
        try {
          const page = (await driver.listPages()).find((p) => p.handle.pageId === pageId);
          if (!page || !valid()) return false;
          const frames = await driver.listFrames(page.handle);
          const main = frames.find((frame) => frame.isMainFrame);
          if (!main || !valid()) return false;
          const mainFocus = await driver.probeFrameIsolatedWorld(
            page.handle,
            main.frameId,
            buildExpression(null),
          );
          let nextBounds = parseFrameBounds(mainFocus);
          if (nextBounds === null) return valid() && mainFocus === true;

          // Walk the focused iframe chain level by level so visibility bounds are
          // translated and intersected at each frame boundary (including nested OOPIFs).
          const visited = new Set<string>([main.frameId]);
          let parentPath: string | undefined =
            typeof main.framePath === "string" ? main.framePath : "main";
          const directChildrenOf = (path: string | undefined) => {
            if (path === undefined) {
              return frames.filter((f) => !f.isMainFrame && !visited.has(f.frameId));
            }
            if (path === "main") {
              const direct = frames.filter(
                (f) =>
                  !f.isMainFrame &&
                  !visited.has(f.frameId) &&
                  typeof f.framePath === "string" &&
                  !f.framePath.includes("/"),
              );
              return direct.length > 0
                ? direct
                : frames.filter((f) => !f.isMainFrame && !visited.has(f.frameId));
            }
            const prefix = `${path}/`;
            return frames.filter(
              (f) =>
                !f.isMainFrame &&
                !visited.has(f.frameId) &&
                typeof f.framePath === "string" &&
                f.framePath.startsWith(prefix) &&
                !f.framePath.slice(prefix.length).includes("/"),
            );
          };

          while (nextBounds !== null && valid()) {
            const candidates = directChildrenOf(parentPath);
            if (candidates.length === 0) break;
            const childExpression = buildExpression(nextBounds);
            let descended = false;
            for (const frame of candidates) {
              if (!valid()) return false;
              const result = await driver
                .probeFrameIsolatedWorld(
                  page.handle,
                  frame.frameId,
                  `document.hasFocus() && ${childExpression}`,
                )
                .catch(() => null);
              if (result === true) return valid();
              if (result === "visible") return false;
              const childBounds = parseFrameBounds(result);
              if (childBounds !== null) {
                visited.add(frame.frameId);
                nextBounds = childBounds;
                parentPath = typeof frame.framePath === "string" ? frame.framePath : undefined;
                descended = true;
                break;
              }
            }
            if (!descended) break;
          }
        } catch {
          // The focused document can disappear during navigation.
        }
        return false;
      };

      let focusCheckScheduled = false;
      const watchKeyboardFocus = () => {
        const canCheck = () =>
          isTargetReady() &&
          !handoffPending &&
          pendingViewport === null &&
          primingTarget === null &&
          active?.control === "human" &&
          !active.releasing &&
          active.viewport?.keyboardOpen === true &&
          active.controllingSocket?.readyState === WebSocket.OPEN;
        if (focusCheckScheduled || !canCheck()) return;
        focusCheckScheduled = true;
        setTimeout(async () => {
          if (canCheck()) {
            const sessionId = getActiveCdpSessionId();
            const scrolled = await withChromeSurface(sessionId, async () => {
              if (!canCheck() || sessionId !== getActiveCdpSessionId()) return false;
              return scrollFocusedInputIntoView(sessionId, "watch");
            });
            if (scrolled && canCheck()) {
              captureRequested = true;
              void captureFallbackFrame();
            }
          }
          focusCheckScheduled = false;
          watchKeyboardFocus();
        }, KEYBOARD_FOCUS_CHECK_MS).unref();
      };

      const applyViewport = async (
        current: ActiveShareState,
        sessionId: string,
        viewport: ViewerViewport,
        isCurrent: () => boolean,
      ) => {
        const session = current.configuredSessions.get(sessionId);
        if (!session) return false;
        const valid = () =>
          isCurrent() &&
          !current.releasing &&
          current.activeCdpSessionId === sessionId &&
          current.configuredSessions.get(sessionId) === session;
        const { width, height, mobile, deviceScaleFactor } = viewport;
        const opts = { sessionId, timeoutMs: 2_000 };
        const override = async (emulateMobile: boolean) => {
          session.overridden = true;
          await driver.client.send(
            "Emulation.setDeviceMetricsOverride",
            { width, height, mobile: emulateMobile, deviceScaleFactor },
            opts,
          );
          const metrics = await driver.client.send<{
            cssVisualViewport?: { clientWidth: number; clientHeight: number; scale: number };
          }>("Page.getLayoutMetrics", undefined, opts);
          return metrics.cssVisualViewport;
        };
        const attempt = session.surfaceTail.then(async () => {
          if (!valid()) return false;
          try {
            const frameId = unverifiedDocuments.get(sessionId);
            let emulateMobile = mobile;
            if (frameId !== undefined) {
              // The parser sets "interactive" before deferred scripts finish.
              // At that point the document's viewport policy is available.
              const documentState = await driver.client.evaluateInIsolatedWorld<{
                parsed: boolean;
                viewportMeta: boolean;
              }>({
                ...opts,
                frameId,
                expression: `({
                  parsed: document.readyState !== "loading",
                  viewportMeta: document.querySelector("meta[name=viewport i][content]") !== null
                })`,
              });
              if (!documentState.parsed || !valid()) return false;
              emulateMobile = mobile && documentState.viewportMeta;
            }
            let visual = await override(emulateMobile);
            if (!valid()) return false;
            // Chrome shrinks pages without a viewport declaration to a desktop layout.
            // Keep the same phone-sized surface but disable mobile auto-scaling for this page.
            if (emulateMobile && visual && visual.scale < 0.99 && visual.clientWidth > width + 1) {
              visual = await override(false);
              if (!valid()) return false;
            }
            const measuredWidth = visual?.scale ? visual.clientWidth * visual.scale : width;
            const measuredHeight = visual?.scale ? visual.clientHeight * visual.scale : height;
            if (Math.abs(measuredWidth - width) > 1 || Math.abs(measuredHeight - height) > 1) {
              // An acknowledged override can still report the previous viewport.
              // innerWidth and innerHeight include any native scrollbar.
              const { result } = await driver.client.send<{ result?: { value?: number[] } }>(
                "Runtime.evaluate",
                { expression: "[innerWidth, innerHeight]", returnByValue: true },
                opts,
              );
              if (!valid() || result?.value?.[0] !== width || result.value[1] !== height)
                return false;
            }
            if (frameId !== undefined) {
              // Layout metrics update before Chrome submits the new surface.
              // Let it paint with the final override before capturing that surface.
              await driver.client.evaluateInIsolatedWorld({
                ...opts,
                frameId,
                expression: `new Promise((resolve) => {
                  const timeout = setTimeout(resolve, 250);
                  requestAnimationFrame(() => requestAnimationFrame(() => {
                    clearTimeout(timeout);
                    resolve();
                  }));
                })`,
              });
              if (!valid()) return false;
            }
            // Input coordinates use the scaled viewport, independent of bitmap DPR.
            frameWidth = measuredWidth;
            frameHeight = measuredHeight;
            current.viewport = viewport;
            unverifiedDocuments.delete(sessionId);
            latestFrameData = null;
            return true;
          } catch {
            // Leave the request in place. The caller retries while it still owns the viewport.
            return false;
          }
        });
        session.surfaceTail = attempt.then(() => undefined);
        return attempt;
      };

      const startCast = (sessionId: string, viewport: ViewerViewport | null) => {
        castStartedAt = Date.now() / 1_000;
        lastCastData = null;
        captureRequested = false;
        return driver.client.send(
          "Page.startScreencast",
          {
            format: "jpeg",
            quality: FRAME_QUALITY,
            everyNthFrame: 1,
            ...(viewport && {
              maxWidth: Math.round(viewport.width * viewport.deviceScaleFactor),
              maxHeight: Math.round(viewport.height * viewport.deviceScaleFactor),
            }),
          },
          { sessionId, timeoutMs: 3_000, ...(signal !== undefined ? { signal } : {}) },
        );
      };

      const switchStreamTarget = async (
        nextPageId: OpaquePageId,
        nextCdpSessionId: string,
      ): Promise<void> => {
        const current = active;
        if (current === null || life.stopped || handoffPending) return;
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
        invalidateCanvasInput();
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
        current.pendingSelect = null;
        current.pendingFileChooser = null;
        if (current.pendingFedCm !== null && current.pendingFedCm.pageId !== nextPageId) {
          current.pendingFedCm = null;
        }
        consecutiveBlankFrames = 0;
        if (current.renderNoticeActive) {
          current.renderNoticeActive = false;
        }
        if (checkHandoffPage(driver.getPageUrlAndOrigin(nextPageId)?.url)) return;
        await configureChromeSession(current, nextCdpSessionId);
        if (!isSwitchStillValid()) return;
        // A resize or navigation can arrive while Chrome is attaching or applying metrics.
        while (isSwitchStillValid() && !handoffPending) {
          const viewport = pendingViewport ?? current.viewport;
          const revision = viewportGeneration;
          const documentRevision = documentGeneration;
          const valid = () =>
            isSwitchStillValid() &&
            !handoffPending &&
            revision === viewportGeneration &&
            documentRevision === documentGeneration;
          if (viewport && !current.releasing) {
            if (!(await applyViewport(current, nextCdpSessionId, viewport, valid))) {
              if (valid()) await delay(VIEWPORT_RETRY_MS, undefined, { ref: false });
              continue;
            }
          } else {
            await syncViewportGeometry(nextCdpSessionId, valid);
          }
          if (valid()) {
            pendingViewport = null;
            break;
          }
        }
        if (!isSwitchStillValid()) {
          if (current.pendingTargetPageId === nextPageId && streamGeneration === nextGen) {
            current.pendingTargetPageId = null;
          }
          return;
        }
        if (handoffPending) return;
        // Broadcast the new target's verified origin and dialogs BEFORE permitting
        // frames or viewer input for the new target.
        broadcast(buildNavigationPayload());
        broadcast(buildDialogsPayload());
        broadcast(buildFedCmPayload(current));
        broadcast(buildSelectPayload(current));
        broadcast(buildAuthPayload(current));
        broadcast(buildFileChooserPayload(current));
        broadcast(buildRenderNoticePayload(current));
        current.pendingTargetPageId = null;
        primingTarget = nextGen;
        readyGeneration = nextGen;
        void refreshHistory();
        try {
          await startCast(nextCdpSessionId, current.viewport).catch(() => undefined);
          if (isSwitchStillValid() && pendingViewport === null && !isDocumentViewportUnverified()) {
            if (current.viewport?.keyboardOpen) await scrollFocusedInputIntoView(nextCdpSessionId);
            if (isSwitchStillValid() && pendingViewport === null) await captureFallbackFrame(true);
          }
        } finally {
          if (primingTarget === nextGen) primingTarget = null;
          watchKeyboardFocus();
        }
      };

      const handleViewerInput = async (
        raw: string,
        sourceSocket: WebSocket,
        expectedGen: number,
        frameBoundInput: boolean,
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
          await releaseHumanControl();
          return;
        }
        if (!isTargetStillValid()) return;
        const boundCdpSid = getActiveCdpSessionId();
        const paintedRevision = msg.frameRevision;
        const usesPaintedFrame = frameBoundInput || paintedRevision !== undefined;
        const isCanvasInputCurrent = () =>
          isTargetStillValid(boundCdpSid) &&
          (!usesPaintedFrame ||
            (pendingViewport === null &&
              !isDocumentViewportUnverified() &&
              !handoffPending &&
              !isFrameBlanked() &&
              paintedRevision === frameRevision));
        // A full-resolution screenshot can temporarily change Chrome's scale,
        // which also changes where CDP delivers coordinate input.
        const dispatchCoordinateInput = (
          method: "Input.dispatchMouseEvent" | "Input.dispatchTouchEvent",
          params: Record<string, unknown>,
          mouseButton?: MouseButton,
        ) =>
          withChromeSurface(boundCdpSid, async () => {
            if (!isCanvasInputCurrent()) return;
            if (usesPaintedFrame && method === "Input.dispatchTouchEvent") {
              if (params.type === "touchStart") {
                if (canvasTouchSession !== null) return;
                canvasTouchSession = boundCdpSid;
              } else {
                if (canvasTouchSession !== boundCdpSid) return;
                if (params.type === "touchEnd") canvasTouchSession = null;
              }
            }
            if (usesPaintedFrame && mouseButton !== undefined) {
              if (params.type === "mousePressed") {
                if (canvasMousePress !== null) return;
                canvasMousePress = { sessionId: boundCdpSid, button: mouseButton };
              } else {
                if (canvasMousePress?.sessionId !== boundCdpSid) return;
                params.button = canvasMousePress.button;
                if (params.type === "mouseMoved") {
                  params.buttons = MOUSE_BUTTON_MASK[canvasMousePress.button];
                } else {
                  canvasMousePress = null;
                }
              }
            }
            await driver.client.send(method, params, { sessionId: boundCdpSid, timeoutMs: 2_000 });
          });
        const inspectSelectAtPoint = (x: number, y: number) =>
          withChromeSurface(boundCdpSid, async () =>
            isCanvasInputCurrent() && typeof driver.inspectSelectAtPoint === "function"
              ? driver.inspectSelectAtPoint(getActivePageId(), x, y)
              : null,
          );
        if (msg.type === "ensure_focused_visible" && active?.control === "human") {
          watchKeyboardFocus();
          return;
        }
        if (msg.type === "nav") {
          if (active?.control !== "human") return;
          const opts = { sessionId: boundCdpSid, timeoutMs: 3_000 };
          if (msg.action === "reload") {
            await driver.client.send("Page.reload", undefined, opts).catch(() => undefined);
          } else {
            if (msg.action !== "back" && msg.action !== "forward") return;
            const history = await getHistory(boundCdpSid);
            if (
              !history?.entries ||
              !isTargetStillValid(boundCdpSid) ||
              active?.control !== "human"
            )
              return;
            const entry = history.entries[history.currentIndex + (msg.action === "back" ? -1 : 1)];
            if (!entry) return;
            await driver.client
              .send("Page.navigateToHistoryEntry", { entryId: entry.id }, opts)
              .catch(() => undefined);
          }
          if (isTargetStillValid(boundCdpSid)) void refreshHistory();
          return;
        }

        if (usesPaintedFrame && msg.phase === "cancel" &&
            (msg.type === "pointer" || msg.type === "touch")) {
          if (!isCanvasInputCurrent()) return;
          if (msg.type === "pointer") cancelCanvasMouse();
          else cancelCanvasTouch();
          return;
        }

        if (
          msg.type === "pointer" &&
          isNormalizedCoordinate(msg.x) &&
          isNormalizedCoordinate(msg.y)
        ) {
          const phase = String(msg.phase);
          if (!isCanvasInputCurrent()) return;
          if (phase !== "down" && phase !== "move" && phase !== "up") return;
          await claimHumanControl();
          if (!isCanvasInputCurrent()) return;
          const button = msg.button === "middle" || msg.button === "right" ? msg.button : "left";
          if (phase === "up" && suppressNextPointerUp) {
            suppressNextPointerUp = false;
            return;
          }
          if (phase === "down" && button === "left") {
            suppressNextPointerUp = false;
            const current = active;
            if (current !== null && current.pendingSelect !== null) {
              current.pendingSelect = null;
              broadcast(buildSelectPayload(current));
            }
            const selectMenu = await inspectSelectAtPoint(msg.x * frameWidth, msg.y * frameHeight);
            if (!isCanvasInputCurrent()) return;
            if (selectMenu !== null && current !== null) {
              suppressNextPointerUp = true;
              current.pendingSelect = {
                ...selectMenu,
                selectId: randomUUID(),
                pageId: getActivePageId(),
              };
              broadcast(buildSelectPayload(current));
              return;
            }
          }
          const eventType =
            phase === "down" ? "mousePressed" : phase === "up" ? "mouseReleased" : "mouseMoved";
          await dispatchCoordinateInput(
            "Input.dispatchMouseEvent",
            {
              type: eventType,
              x: msg.x * frameWidth,
              y: msg.y * frameHeight,
              button: phase === "move" ? "none" : button,
              clickCount: phase === "move" ? 0 : 1,
            },
            button,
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
          if (!isCanvasInputCurrent()) return;
          await claimHumanControl();
          await dispatchCoordinateInput("Input.dispatchMouseEvent", {
            type: "mouseWheel",
            x: msg.x * frameWidth,
            y: msg.y * frameHeight,
            deltaX: Math.max(-2_000, Math.min(2_000, msg.delta_x)),
            deltaY: Math.max(-2_000, Math.min(2_000, msg.delta_y)),
          });
          return;
        }

        if (
          msg.type === "touch" &&
          isNormalizedCoordinate(msg.x) &&
          isNormalizedCoordinate(msg.y)
        ) {
          const phase = String(msg.phase);
          if (!isCanvasInputCurrent()) return;
          if (phase !== "start" && phase !== "move" && phase !== "end") return;
          await claimHumanControl();
          if (!isCanvasInputCurrent()) return;
          if (phase === "end" && suppressNextTouchEnd) {
            suppressNextTouchEnd = false;
            return;
          }
          if (phase === "start") {
            suppressNextTouchEnd = false;
            const current = active;
            if (current !== null && current.pendingSelect !== null) {
              current.pendingSelect = null;
              broadcast(buildSelectPayload(current));
            }
            const selectMenu = await inspectSelectAtPoint(msg.x * frameWidth, msg.y * frameHeight);
            if (!isCanvasInputCurrent()) return;
            if (selectMenu !== null && current !== null) {
              suppressNextTouchEnd = true;
              current.pendingSelect = {
                ...selectMenu,
                selectId: randomUUID(),
                pageId: getActivePageId(),
              };
              broadcast(buildSelectPayload(current));
              return;
            }
          }
          await dispatchCoordinateInput("Input.dispatchTouchEvent", {
            type: phase === "start" ? "touchStart" : phase === "end" ? "touchEnd" : "touchMove",
            touchPoints: phase === "end" ? [] : [{ x: msg.x * frameWidth, y: msg.y * frameHeight }],
          });
          return;
        }

        if (msg.type === "text" && typeof msg.text === "string" && msg.text.length <= 500) {
          const expectedDocId = typeof msg.documentId === "string" ? msg.documentId : undefined;
          if (expectedDocId !== undefined && expectedDocId !== currentDocumentId()) return;
          await claimHumanControl();
          if (!isTargetStillValid(boundCdpSid)) return;
          if (expectedDocId !== undefined && expectedDocId !== currentDocumentId()) return;
          for (const character of msg.text.replace(/\r\n/g, "\n")) {
            if (!isTargetStillValid(boundCdpSid)) return;
            if (expectedDocId !== undefined && expectedDocId !== currentDocumentId()) return;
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
          if (key === "Tab" && isTargetStillValid(boundCdpSid)) {
            const focusedSelect =
              typeof driver.inspectFocusedSelect === "function"
                ? await driver.inspectFocusedSelect(getActivePageId())
                : null;
            const current = active;
            if (focusedSelect !== null && current !== null && isTargetStillValid(boundCdpSid)) {
              current.pendingSelect = {
                ...focusedSelect,
                selectId: randomUUID(),
                pageId: getActivePageId(),
              };
              broadcast(buildSelectPayload(current));
            } else if (current !== null && current.pendingSelect !== null) {
              current.pendingSelect = null;
              broadcast(buildSelectPayload(current));
            }
          }
        }
      };

      const captureFallbackFrame = async (immediate = false): Promise<void> => {
        if (
          !isTargetReady() ||
          handoffPending ||
          isDocumentViewportUnverified() ||
          (!immediate && (fallbackCapture || pendingViewport || primingTarget !== null))
        )
          return;
        const ws = active?.controllingSocket ?? null;
        if (ws === null || ws.readyState !== WebSocket.OPEN) return;
        if (emitBlankIfSensitive()) return;
        captureRequested = false;
        const capture = Symbol();
        fallbackCapture = capture;
        const captureGen = streamGeneration;
        const captureViewportGen = viewportGeneration;
        const captureDocumentGen = documentGeneration;
        let shotRevision: number | undefined;
        const cdpSid = getActiveCdpSessionId();
        const valid = () =>
          isTargetReady() &&
          !handoffPending &&
          !isDocumentViewportUnverified() &&
          captureGen === streamGeneration &&
          captureViewportGen === viewportGeneration &&
          captureDocumentGen === documentGeneration &&
          capture === fallbackCapture;
        try {
          const takeShot = async () => {
            if (!valid() || emitBlankIfSensitive()) return;
            if (!active?.viewport) await syncViewportGeometry(cdpSid, valid);
            if (!valid() || emitBlankIfSensitive()) return;
            shotRevision = frameRevision;
            return driver.client.send<{ data?: string }>(
              "Page.captureScreenshot",
              {
                format: "jpeg",
                quality: FRAME_QUALITY,
                captureBeyondViewport: false,
                fromSurface: true,
              },
              { sessionId: cdpSid, timeoutMs: 3_000 },
            );
          };
          // Chrome can restore the device metrics it saved when the screenshot
          // began. Keep captures and metric changes on the same session queue.
          const shot = await withChromeSurface(cdpSid, takeShot);
          if (!valid() || shotRevision !== frameRevision || emitBlankIfSensitive()) return;
          if (typeof shot?.data === "string" && shot.data.length > 0) {
            lastFrameAt = Date.now();
            latestFrameData = shot.data;
            broadcast(framePayload(shot.data));
            inspectFrameForBlankRendering(shot.data);
          }
        } catch {
          // A navigating target can briefly refuse a fallback frame; next tick retries.
        } finally {
          if (fallbackCapture === capture) {
            fallbackCapture = null;
            if (captureRequested && !pendingViewport) void captureFallbackFrame();
          }
        }
      };

      type InputQueueClass =
        | "move"
        | "touch_start"
        | "touch_release"
        | "pointer_down"
        | "pointer_release"
        | "handback"
        | "other";

      type QueuedInputTask =
        | {
            kind: "viewport";
            run: () => Promise<void>;
          }
        | {
            kind: "input";
            raw: string;
            ws: WebSocket;
            expectedGen: number;
            frameBoundInput: boolean;
            coalesceKey: string | null;
            inputClass: InputQueueClass;
          };

      const pendingInputQueue: QueuedInputTask[] = [];
      let drainingInputQueue = false;
      const SUPPORTED_OVERLOAD_INPUT_TYPES = new Set([
        "touch",
        "pointer",
        "wheel",
        "text",
        "key",
        "nav",
        "handback",
        "ensure_focused_visible",
      ]);
      const rejectedTypesWhileSaturated = new Set<string>();

      const normalizeOverloadInputType = (parsedInput: unknown): string => {
        const rawType =
          isRecord(parsedInput) && typeof parsedInput.type === "string" ? parsedInput.type : "";
        return SUPPORTED_OVERLOAD_INPUT_TYPES.has(rawType) ? rawType : "other";
      };

      const notifyQueueOverflow = (ws: WebSocket, parsedInput: unknown): void => {
        if (ws.readyState !== WebSocket.OPEN) return;
        const inputType = normalizeOverloadInputType(parsedInput);
        if (rejectedTypesWhileSaturated.has(inputType)) return;
        rejectedTypesWhileSaturated.add(inputType);
        ws.send(
          JSON.stringify({
            type: "input_rejected",
            reason: "queue_full",
            inputType,
            message:
              inputType === "text"
                ? "Input busy — some pasted text was not sent; try again."
                : "Input busy — please wait a moment and try again.",
          }),
        );
      };

      const classifyInput = (parsedInput: unknown): InputQueueClass => {
        if (!isRecord(parsedInput)) return "other";
        if (parsedInput.type === "handback") return "handback";
        if (parsedInput.type === "touch") {
          if (parsedInput.phase === "move") return "move";
          if (parsedInput.phase === "start") return "touch_start";
          if (parsedInput.phase === "end" || parsedInput.phase === "cancel") return "touch_release";
        }
        if (parsedInput.type === "pointer") {
          if (parsedInput.phase === "move") return "move";
          if (parsedInput.phase === "down") return "pointer_down";
          if (parsedInput.phase === "up" || parsedInput.phase === "cancel") return "pointer_release";
        }
        return "other";
      };

      const drainInputQueue = (): void => {
        if (drainingInputQueue) return;
        drainingInputQueue = true;
        void (async () => {
          try {
            while (pendingInputQueue.length > 0) {
              const task = pendingInputQueue.shift()!;
              if (pendingInputQueue.length < MAX_PENDING_INPUT_QUEUE) {
                rejectedTypesWhileSaturated.clear();
              }
              if (task.kind === "viewport") {
                await task.run().catch(() => undefined);
                continue;
              }
              try {
                await handleViewerInput(task.raw, task.ws, task.expectedGen, task.frameBoundInput);
              } catch {
                if (
                  active?.controllingSocket === task.ws &&
                  task.ws.readyState === WebSocket.OPEN
                ) {
                  task.ws.close(1011);
                }
              }
            }
          } finally {
            drainingInputQueue = false;
            if (pendingInputQueue.length > 0) drainInputQueue();
          }
        })();
      };

      const enqueueViewportTask = (run: () => Promise<void>): void => {
        for (let i = pendingInputQueue.length - 1; i >= 0; i--) {
          if (pendingInputQueue[i]?.kind === "viewport") pendingInputQueue.splice(i, 1);
        }
        pendingInputQueue.push({ kind: "viewport", run });
        drainInputQueue();
      };

      const hasPendingReleaseAfterLastStart = (
        ws: WebSocket,
        startClass: "touch_start" | "pointer_down",
        releaseClass: "touch_release" | "pointer_release",
      ): boolean => {
        for (let i = pendingInputQueue.length - 1; i >= 0; i--) {
          const item = pendingInputQueue[i];
          if (item?.kind !== "input" || item.ws !== ws) continue;
          if (item.inputClass === releaseClass) return true;
          if (item.inputClass === startClass) return false;
        }
        return false;
      };

      const enqueueViewerInput = (
        raw: string,
        ws: WebSocket,
        expectedGen: number,
        frameBoundInput: boolean,
        parsedInput: unknown,
      ): void => {
        const inputClass = classifyInput(parsedInput);
        if (
          inputClass === "handback" &&
          !pendingInputQueue.some((item) => item.kind === "input")
        ) {
          if (pendingViewport !== null) {
            ++viewportGeneration;
            pendingViewport = null;
          }
          for (let i = pendingInputQueue.length - 1; i >= 0; i--) {
            if (pendingInputQueue[i]?.kind === "viewport") pendingInputQueue.splice(i, 1);
          }
        }
        const coalesceKey =
          inputClass === "move" && isRecord(parsedInput)
            ? `${String(parsedInput.type)}:${expectedGen}:${frameBoundInput ? 1 : 0}:${typeof parsedInput.frameRevision === "number" ? parsedInput.frameRevision : ""}`
            : null;
        const tail = pendingInputQueue[pendingInputQueue.length - 1];
        if (
          coalesceKey !== null &&
          tail !== undefined &&
          tail.kind === "input" &&
          tail.ws === ws &&
          tail.coalesceKey === coalesceKey
        ) {
          pendingInputQueue[pendingInputQueue.length - 1] = {
            kind: "input",
            raw,
            ws,
            expectedGen,
            frameBoundInput,
            coalesceKey,
            inputClass,
          };
          drainInputQueue();
          return;
        }
        let pendingInputCount = 0;
        for (const item of pendingInputQueue) {
          if (item.kind === "input") pendingInputCount++;
        }
        if (pendingInputCount >= MAX_PENDING_INPUT_QUEUE) {
          if (inputClass === "move") return;
          const dropMoveIdx = pendingInputQueue.findIndex(
            (item) => item.kind === "input" && item.coalesceKey !== null,
          );
          if (dropMoveIdx >= 0) {
            pendingInputQueue.splice(dropMoveIdx, 1);
          } else if (inputClass === "handback") {
            if (
              pendingInputQueue.some(
                (item) => item.kind === "input" && item.ws === ws && item.inputClass === "handback",
              )
            ) {
              return;
            }
          } else if (inputClass === "touch_release") {
            if (hasPendingReleaseAfterLastStart(ws, "touch_start", "touch_release")) return;
          } else if (inputClass === "pointer_release") {
            if (hasPendingReleaseAfterLastStart(ws, "pointer_down", "pointer_release")) return;
          } else {
            // Queue is saturated with ordered discrete inputs: report overflow explicitly
            // to the sender rather than silently dropping or evicting queued inputs.
            notifyQueueOverflow(ws, parsedInput);
            return;
          }
        }
        pendingInputQueue.push({
          kind: "input",
          raw,
          ws,
          expectedGen,
          frameBoundInput,
          coalesceKey,
          inputClass,
        });
        drainInputQueue();
      };

      const queueViewport = (
        current: ActiveShareState,
        viewport: ViewerViewport,
        force = false,
      ) => {
        if (handoffPending || current.control !== "human" || current.releasing) return false;
        const prev = pendingViewport ?? current.viewport;
        if (
          !force &&
          prev &&
          prev.mobile === viewport.mobile &&
          prev.keyboardOpen === viewport.keyboardOpen &&
          prev.deviceScaleFactor === viewport.deviceScaleFactor &&
          prev.width === viewport.width &&
          prev.height === viewport.height
        )
          return false;

        // Only force recentering when transitioning into keyboard-open; subsequent
        // resizes while the keyboard is already open only scroll if the field is clipped.
        const keyboardOpening = viewport.keyboardOpen && current.viewport?.keyboardOpen !== true;

        // Hold frames as soon as the request arrives, including while earlier
        // input or a capture is still in flight.
        pendingViewport = viewport;
        invalidateCanvasInput();
        const revision = ++viewportGeneration;
        let stoppedGeneration: number | undefined;
        const settle = () => {
          enqueueViewportTask(async () => {
            // An in-progress target switch applies the latest request itself.
            if (
              !isTargetReady() ||
              pendingViewport !== viewport ||
              revision !== viewportGeneration ||
              handoffPending
            )
              return;
            const gen = streamGeneration;
            const documentRevision = documentGeneration;
            const sessionId = current.activeCdpSessionId;
            const settlingDocument = unverifiedDocuments.has(sessionId);
            const valid = () =>
              isTargetReady() &&
              gen === streamGeneration &&
              documentRevision === documentGeneration &&
              revision === viewportGeneration &&
              !handoffPending;
            if (stoppedGeneration !== gen) {
              await driver.client
                .send("Page.stopScreencast", undefined, { sessionId, timeoutMs: 2_000 })
                .catch(() => undefined);
              if (!valid()) return;
              stoppedGeneration = gen;
            }
            if (!(await applyViewport(current, sessionId, viewport, valid))) {
              if (valid()) setTimeout(settle, VIEWPORT_RETRY_MS).unref();
              return;
            }
            if (!valid()) return;
            await startCast(sessionId, current.viewport).catch(() => undefined);
            if (valid() && viewport.keyboardOpen) {
              await scrollFocusedInputIntoView(sessionId, keyboardOpening ? "force" : "recheck");
            }
            if (valid()) await captureFallbackFrame(true);
            if (valid()) {
              pendingViewport = null;
              watchKeyboardFocus();
              if (settlingDocument) void refreshHistory();
            }
          });
        };
        settle();
        return true;
      };

      const relayAuth = options.getRelayAuth?.() ?? options.relayAuth;
      const registration = await gateway.registerShare(
        {
          token,
          html: renderViewerHtml(resolvedHandoffBaseUrl),
          handoffBaseUrl: resolvedHandoffBaseUrl,
          ttlMs: shareLifetimeMs,
          ...(relayAuth !== undefined ? { relayAuth } : {}),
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
          onViewerConnected: (ws, req) => {
            const current = active;
            if (current === null || life.stopped) {
              ws.close(1000, "share_stopped");
              return;
            }
            clearGraceTimer(current);
            if (current.handoffSent) {
              ws.send(JSON.stringify({ type: "handoff" }));
              return;
            }
            cancelCanvasGestures();
            rejectedTypesWhileSaturated.clear();
            current.controllingSocket = ws;
            // Older stream clients can still send coordinate input without negotiating frames.
            const query = new URLSearchParams(req.url?.split("?", 2)[1]);
            const frameBoundInput = query.get("frameInput") === "1";
            const initialViewport = parseInitialViewport(req.url ?? "");
            viewerViewportId = initialViewport ? 0 : undefined;
            if (initialViewport) queueViewport(current, initialViewport);

            ws.send(
              JSON.stringify({
                type: "control",
                state: current.releasing ? "agent" : current.control,
              }),
            );
            if (handoffPending) {
              ws.send(JSON.stringify({ type: "handoff_pending" }));
            } else if (!isTargetReady()) {
              if (isFrameBlanked()) ws.send(JSON.stringify({ type: "blank" }));
            } else {
              ws.send(JSON.stringify(buildDialogsPayload()));
              ws.send(JSON.stringify(buildNavigationPayload()));
              void refreshHistory();
              ws.send(JSON.stringify(buildFedCmPayload(current)));
              ws.send(JSON.stringify(buildSelectPayload(current)));
              ws.send(JSON.stringify(buildAuthPayload(current)));
              ws.send(JSON.stringify(buildFileChooserPayload(current)));
              ws.send(JSON.stringify(buildRenderNoticePayload(current)));
              if (isFrameBlanked()) {
                latestFrameData = null;
                lastBlankedSent = true;
                ws.send(JSON.stringify({ type: "blank" }));
              } else if (
                pendingViewport === null &&
                primingTarget === null &&
                !isDocumentViewportUnverified()
              ) {
                if (latestFrameData !== null) {
                  ws.send(JSON.stringify(framePayload(latestFrameData)));
                } else {
                  void captureFallbackFrame();
                }
              }
            }
            watchKeyboardFocus();

            ws.on("close", () => {
              if (current.controllingSocket === ws) {
                current.controllingSocket = null;
                cancelCanvasGestures();
              }
              if (life.stopped || active !== current) return;
              if (current.control === "human") {
                // 90s mobile disconnect grace: switching to a 2FA app drops the
                // WebSocket on mobile browsers; keep human control paused until
                // reconnect, explicit handback, or grace expiry.
                clearGraceTimer(current);
                if (disconnectGraceMs === 0) {
                  void releaseHumanControl();
                } else {
                  current.disconnectGraceTimer = setTimeout(() => {
                    current.disconnectGraceTimer = null;
                    if (current.controllingSocket === null && current.control === "human") {
                      void releaseHumanControl();
                    }
                  }, disconnectGraceMs);
                  current.disconnectGraceTimer.unref();
                }
              }
            });

            ws.on("message", (data) => {
              if (
                current.controllingSocket !== ws ||
                current.releasing ||
                life.stopped ||
                handoffPending
              )
                return;
              const raw = String(data);
              // Bind every queued input to the target generation visible when
              // the message arrived so opener input can never reach a popup
              // adopted while the message was waiting in the queue or awaiting
              // claimHumanControl().
              const expectedGen = isTargetReady() ? readyGeneration : -1;
              // Handle browser-chrome overlays out-of-band because a prior input
              // or navigation may be blocked waiting on the modal/challenge.
              const allowUploadEnvelope =
                current.pendingFileChooser !== null &&
                raw.length > MAX_DIALOG_INPUT_BYTES &&
                raw.length <= MAX_FILE_UPLOAD_MESSAGE_BYTES;
              let parsedInput: unknown;
              if (raw.length <= MAX_DIALOG_INPUT_BYTES || allowUploadEnvelope) {
                try {
                  const parsed: unknown = JSON.parse(raw);
                  parsedInput = parsed;
                  if (isRecord(parsed) && parsed.type === "viewport") {
                    const viewport = parseViewport(parsed);
                    if (!viewport || current.control !== "human") return;
                    const previousId = viewerViewportId;
                    viewerViewportId =
                      typeof parsed.viewportId === "number" && Number.isSafeInteger(parsed.viewportId)
                        ? parsed.viewportId
                        : undefined;
                    if (
                      !queueViewport(current, viewport) &&
                      viewerViewportId !== previousId &&
                      latestFrameData !== null &&
                      !emitBlankIfSensitive()
                    ) {
                      broadcast(framePayload(latestFrameData));
                    }
                    return;
                  }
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

                  if (
                    isRecord(parsed) &&
                    (parsed.type === "fedcm_select" ||
                      parsed.type === "fedcm_dismiss" ||
                      parsed.type === "fedcm_click_button") &&
                    typeof parsed.dialogId === "string"
                  ) {
                    const pending = current.pendingFedCm;
                    if (pending === null || pending.dialogId !== parsed.dialogId) {
                      broadcast(buildFedCmPayload(current));
                      return;
                    }
                    const targetDialogId = pending.dialogId;
                    const targetCdpSid = pending.cdpSessionId;
                    if (parsed.type === "fedcm_select") {
                      const accountIndex = parsed.accountIndex;
                      if (
                        typeof accountIndex !== "number" ||
                        !Number.isInteger(accountIndex) ||
                        accountIndex < 0 ||
                        accountIndex >= pending.accounts.length
                      ) {
                        return;
                      }
                      current.pendingFedCm = null;
                      void claimHumanControl()
                        .then(async () => {
                          if (
                            life.stopped ||
                            active !== current ||
                            current.controllingSocket !== ws
                          ) {
                            return;
                          }
                          await driver.client.send(
                            "FedCm.selectAccount",
                            { dialogId: targetDialogId, accountIndex },
                            { sessionId: targetCdpSid, timeoutMs: 3_000 },
                          );
                        })
                        .catch(() => undefined)
                        .finally(() => {
                          broadcast(buildFedCmPayload(current));
                          void captureFallbackFrame();
                        });
                      return;
                    }
                    if (parsed.type === "fedcm_click_button") {
                      const dialogButton =
                        typeof parsed.dialogButton === "string"
                          ? parsed.dialogButton
                          : "ConfirmIdpLoginContinue";
                      current.pendingFedCm = null;
                      void claimHumanControl()
                        .then(async () => {
                          if (
                            life.stopped ||
                            active !== current ||
                            current.controllingSocket !== ws
                          ) {
                            return;
                          }
                          await driver.client.send(
                            "FedCm.clickDialogButton",
                            { dialogId: targetDialogId, dialogButton },
                            { sessionId: targetCdpSid, timeoutMs: 3_000 },
                          );
                        })
                        .catch(() => undefined)
                        .finally(() => {
                          broadcast(buildFedCmPayload(current));
                          void captureFallbackFrame();
                        });
                      return;
                    }
                    current.pendingFedCm = null;
                    void claimHumanControl()
                      .then(async () => {
                        if (
                          life.stopped ||
                          active !== current ||
                          current.controllingSocket !== ws
                        ) {
                          return;
                        }
                        await driver.client.send(
                          "FedCm.dismissDialog",
                          { dialogId: targetDialogId, triggerCooldown: false },
                          { sessionId: targetCdpSid, timeoutMs: 3_000 },
                        );
                      })
                      .catch(() => undefined)
                      .finally(() => {
                        broadcast(buildFedCmPayload(current));
                        void captureFallbackFrame();
                      });
                    return;
                  }

                  if (
                    isRecord(parsed) &&
                    (parsed.type === "select_option" || parsed.type === "select_dismiss") &&
                    typeof parsed.selectId === "string"
                  ) {
                    const pending = current.pendingSelect;
                    if (pending === null || pending.selectId !== parsed.selectId) {
                      broadcast(buildSelectPayload(current));
                      return;
                    }
                    current.pendingSelect = null;
                    if (parsed.type === "select_dismiss") {
                      broadcast(buildSelectPayload(current));
                      return;
                    }
                    const index = parsed.index;
                    if (
                      typeof index !== "number" ||
                      !Number.isInteger(index) ||
                      index < 0 ||
                      index >= pending.options.length
                    ) {
                      broadcast(buildSelectPayload(current));
                      return;
                    }
                    if (expectedGen < 0) {
                      broadcast(buildSelectPayload(current));
                      return;
                    }
                    void claimHumanControl()
                      .then(async () => {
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
                        await driver.applySelectOption(
                          pending.cdpSessionId,
                          pending.cdpFrameId,
                          pending.backendNodeId,
                          index,
                        );
                      })
                      .catch(() => undefined)
                      .finally(() => {
                        broadcast(buildSelectPayload(current));
                        void captureFallbackFrame();
                      });
                    return;
                  }

                  if (
                    isRecord(parsed) &&
                    parsed.type === "auth_response" &&
                    typeof parsed.id === "string" &&
                    (parsed.action === "provide" || parsed.action === "cancel")
                  ) {
                    const pending = current.pendingAuth;
                    if (pending === null || pending.id !== parsed.id) {
                      broadcast(buildAuthPayload(current));
                      return;
                    }
                    // Extract credentials locally and clear pending state immediately;
                    // values are forwarded strictly to CDP and never stored or logged.
                    const username =
                      parsed.action === "provide" &&
                      typeof parsed.username === "string" &&
                      parsed.username.length <= 1_024
                        ? parsed.username
                        : "";
                    const password =
                      parsed.action === "provide" &&
                      typeof parsed.password === "string" &&
                      parsed.password.length <= 1_024
                        ? parsed.password
                        : "";
                    if (
                      parsed.action === "provide" &&
                      (typeof parsed.username !== "string" ||
                        parsed.username.length > 1_024 ||
                        typeof parsed.password !== "string" ||
                        parsed.password.length > 1_024)
                    ) {
                      return;
                    }
                    current.pendingAuth = null;
                    broadcast(buildAuthPayload(current));
                    const authChallengeResponse =
                      parsed.action === "provide"
                        ? { response: "ProvideCredentials", username, password }
                        : { response: "CancelAuth" };
                    void claimHumanControl()
                      .then(async () => {
                        if (
                          life.stopped ||
                          active !== current ||
                          current.controllingSocket !== ws
                        ) {
                          await driver.client
                            .send(
                              "Fetch.continueWithAuth",
                              {
                                requestId: pending.requestId,
                                authChallengeResponse: { response: "CancelAuth" },
                              },
                              { sessionId: pending.cdpSessionId, timeoutMs: 2_000 },
                            )
                            .catch(() => undefined);
                          return;
                        }
                        await driver.client.send(
                          "Fetch.continueWithAuth",
                          {
                            requestId: pending.requestId,
                            authChallengeResponse,
                          },
                          { sessionId: pending.cdpSessionId, timeoutMs: 3_000 },
                        );
                      })
                      .catch(() => undefined)
                      .finally(() => {
                        void captureFallbackFrame();
                      });
                    return;
                  }

                  if (
                    isRecord(parsed) &&
                    parsed.type === "file_chooser_response" &&
                    typeof parsed.id === "string" &&
                    (parsed.action === "dismiss" || parsed.action === "upload")
                  ) {
                    const pending = current.pendingFileChooser;
                    if (pending === null || pending.id !== parsed.id) {
                      broadcast(buildFileChooserPayload(current));
                      return;
                    }
                    if (parsed.action === "dismiss") {
                      current.pendingFileChooser = null;
                      broadcast(buildFileChooserPayload(current));
                      return;
                    }
                    const rejectFileBatch = (message: string): void => {
                      broadcast({
                        type: "file_chooser_error",
                        id: pending.id,
                        message,
                      });
                    };
                    if (pending.backendNodeId === undefined || !Array.isArray(parsed.files)) {
                      rejectFileBatch("File upload is not available for this control.");
                      return;
                    }
                    const maxAllowed = pending.mode === "selectMultiple" ? MAX_UPLOAD_FILES : 1;
                    if (parsed.files.length === 0 || parsed.files.length > maxAllowed) {
                      rejectFileBatch(
                        `Choose between 1 and ${maxAllowed} file(s), or click Dismiss.`,
                      );
                      return;
                    }
                    const decodedFiles: Array<{ name: string; bytes: Buffer }> = [];
                    let totalBytes = 0;
                    const maxFileMb = Math.round(MAX_UPLOAD_FILE_BYTES / (1024 * 1024));
                    const maxTotalMb = Math.round(MAX_UPLOAD_TOTAL_BYTES / (1024 * 1024));
                    for (let i = 0; i < parsed.files.length; i += 1) {
                      const rawFile = parsed.files[i];
                      if (
                        !isRecord(rawFile) ||
                        typeof rawFile.name !== "string" ||
                        typeof rawFile.dataBase64 !== "string"
                      ) {
                        rejectFileBatch("Invalid file payload. Please select files again.");
                        return;
                      }
                      const bytes = Buffer.from(rawFile.dataBase64, "base64");
                      if (bytes.length > MAX_UPLOAD_FILE_BYTES) {
                        rejectFileBatch(
                          `"${sanitizeUploadFilename(rawFile.name, i)}" exceeds the ${maxFileMb} MB per-file limit.`,
                        );
                        return;
                      }
                      totalBytes += bytes.length;
                      if (totalBytes > MAX_UPLOAD_TOTAL_BYTES) {
                        rejectFileBatch(
                          `Selected files exceed the ${maxTotalMb} MB combined upload limit. Choose fewer or smaller files, or click Dismiss.`,
                        );
                        return;
                      }
                      decodedFiles.push({
                        name: sanitizeUploadFilename(rawFile.name, i),
                        bytes,
                      });
                    }
                    current.pendingFileChooser = null;
                    void claimHumanControl()
                      .then(async () => {
                        if (
                          life.stopped ||
                          active !== current ||
                          current.controllingSocket !== ws
                        ) {
                          return;
                        }
                        if (current.uploadTempDir === null) {
                          current.uploadTempDir = mkdtempSync(
                            join(tmpdir(), "ts-live-share-upload-"),
                          );
                        }
                        const batchDir = join(current.uploadTempDir, randomUUID());
                        mkdirSync(batchDir, { recursive: true, mode: 0o700 });
                        const paths: string[] = [];
                        for (let i = 0; i < decodedFiles.length; i += 1) {
                          const f = decodedFiles[i]!;
                          const targetPath = join(batchDir, `${i}-${f.name}`);
                          writeFileSync(targetPath, f.bytes, { mode: 0o600 });
                          paths.push(targetPath);
                        }
                        await driver.client.send(
                          "DOM.setFileInputFiles",
                          { backendNodeId: pending.backendNodeId, files: paths },
                          { sessionId: pending.cdpSessionId, timeoutMs: 3_000 },
                        );
                      })
                      .catch(() => undefined)
                      .finally(() => {
                        broadcast(buildFileChooserPayload(current));
                        void captureFallbackFrame();
                      });
                    return;
                  }
                  if (allowUploadEnvelope) {
                    return;
                  }
                } catch {
                  return;
                }
              }

              enqueueViewerInput(raw, ws, expectedGen, frameBoundInput, parsedInput);
            });
          },
        },
        signal,
      );

      const shareUrl = registration.url;
      const expiresAt = new Date(Date.now() + shareLifetimeMs).toISOString();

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
        if (
          !isTargetReady() ||
          handoffPending ||
          pendingViewport !== null ||
          primingTarget !== null ||
          isDocumentViewportUnverified()
        )
          return;
        if (emitBlankIfSensitive()) return;
        const metadata = isRecord(params.metadata) ? params.metadata : undefined;
        // An already captured frame can arrive late, even after Chrome has
        // acknowledged the stop and started the resized cast.
        if (typeof metadata?.timestamp === "number" && metadata.timestamp < castStartedAt) return;
        if (data !== undefined) {
          if ((active?.viewport?.deviceScaleFactor ?? 1) > 1) {
            // Chrome can screencast at CSS-pixel resolution even with larger
            // max dimensions. Use the cast for change detection at higher DPR.
            if (data !== lastCastData) {
              lastCastData = data;
              captureRequested = true;
              void captureFallbackFrame();
            }
            return;
          }
          lastFrameAt = Date.now();
          const dw = typeof metadata?.deviceWidth === "number" ? metadata.deviceWidth : 0;
          const dh = typeof metadata?.deviceHeight === "number" ? metadata.deviceHeight : 0;
          if (!active?.viewport && dw > 0 && dh > 0) {
            updateUnfittedGeometry(dw, dh);
          }
          latestFrameData = data;
          broadcast(framePayload(data));
          inspectFrameForBlankRendering(data);
        }
      });

      const offDialogs = driver.onDialogsChanged((changedPageId) => {
        if (changedPageId === getActivePageId()) {
          broadcast(buildDialogsPayload());
        }
      });

      const offFedCmShown = driver.client.onEvent("FedCm.dialogShown", (params, sid) => {
        const current = active;
        if (current === null || life.stopped || sid === undefined) return;
        const owned = current.ownedPages.find((p) => p.cdpSessionId === sid);
        if (owned === undefined) return;
        const dialogId = typeof params.dialogId === "string" ? params.dialogId : "";
        if (dialogId.length === 0) return;
        const rawAccounts = Array.isArray(params.accounts) ? params.accounts : [];
        const accounts: PendingFedCmAccount[] = rawAccounts.map((acc, index) => {
          const rec = isRecord(acc) ? acc : {};
          return {
            index,
            accountId: typeof rec.accountId === "string" ? rec.accountId : String(index),
            name: driver.maskOutput(typeof rec.name === "string" ? rec.name : ""),
            email: driver.maskOutput(typeof rec.email === "string" ? rec.email : ""),
            givenName: driver.maskOutput(typeof rec.givenName === "string" ? rec.givenName : ""),
            idpConfigUrl: typeof rec.idpConfigUrl === "string" ? rec.idpConfigUrl : "",
            loginState: typeof rec.loginState === "string" ? rec.loginState : "",
          };
        });
        current.pendingFedCm = {
          cdpSessionId: sid,
          pageId: owned.pageId,
          dialogId,
          dialogType: typeof params.dialogType === "string" ? params.dialogType : "AccountChooser",
          title: driver.maskOutput(typeof params.title === "string" ? params.title : "Sign in"),
          subtitle: driver.maskOutput(typeof params.subtitle === "string" ? params.subtitle : ""),
          accounts,
        };
        if (owned.pageId === getActivePageId()) {
          broadcast(buildFedCmPayload(current));
        }
      });

      const offFedCmClosed = driver.client.onEvent("FedCm.dialogClosed", (params, sid) => {
        const current = active;
        if (current === null || life.stopped) return;
        const closedId = typeof params.dialogId === "string" ? params.dialogId : "";
        if (
          current.pendingFedCm !== null &&
          (closedId.length === 0 ||
            current.pendingFedCm.dialogId === closedId ||
            (sid !== undefined && current.pendingFedCm.cdpSessionId === sid))
        ) {
          current.pendingFedCm = null;
          broadcast(buildFedCmPayload(current));
        }
      });

      const offFileChooser =
        typeof driver.onFileChooserOpened === "function"
          ? driver.onFileChooserOpened((event: SquirewrightFileChooserEvent) => {
              const current = active;
              if (current === null || life.stopped) return;
              if (event.pageId !== getActivePageId()) return;
              const chooserId = randomUUID();
              const setAndBroadcast = (accept?: string): void => {
                if (life.stopped || active !== current || event.pageId !== getActivePageId())
                  return;
                current.pendingFileChooser = {
                  id: chooserId,
                  pageId: event.pageId,
                  cdpSessionId: event.cdpSessionId,
                  frameId: event.frameId,
                  mode: event.mode,
                  ...(event.backendNodeId !== undefined
                    ? { backendNodeId: event.backendNodeId }
                    : {}),
                  ...(accept !== undefined ? { accept } : {}),
                };
                broadcast(buildFileChooserPayload(current));
              };
              if (
                event.backendNodeId !== undefined &&
                typeof driver.inspectFileInputAccept === "function"
              ) {
                void driver
                  .inspectFileInputAccept(event.cdpSessionId, event.backendNodeId)
                  .then((accept) => setAndBroadcast(accept))
                  .catch(() => setAndBroadcast(undefined));
              } else {
                setAndBroadcast(undefined);
              }
            })
          : () => undefined;

      // Chrome may composite the new document before it has parsed the viewport meta tag.
      const offDocument = driver.client.onEvent("Page.frameNavigated", (params, sid) => {
        const current = active;
        if (
          !current ||
          !sid ||
          handoffPending ||
          !current.ownedPages.some((p) => p.cdpSessionId === sid) ||
          !isRecord(params.frame) ||
          typeof params.frame.id !== "string" ||
          params.frame.parentId !== undefined
        )
          return;
        const needsViewportVerification =
          params.type !== "BackForwardCacheRestore" && params.frame.url !== "about:blank";
        if (needsViewportVerification) unverifiedDocuments.set(sid, params.frame.id);
        else unverifiedDocuments.delete(sid);
        if (sid !== current.activeCdpSessionId) return;
        ++documentGeneration;
        castStartedAt = Date.now() / 1_000;
        broadcast(buildNavigationPayload());
        const viewport = pendingViewport ?? current.viewport;
        if (!viewport || !queueViewport(current, viewport, true)) invalidateCanvasInput();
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
            if (checkHandoffPage(event.url)) return;
            consecutiveBlankFrames = 0;
            if (current.pendingSelect !== null) {
              current.pendingSelect = null;
              broadcast(buildSelectPayload(current));
            }
            if (current.pendingFileChooser !== null) {
              current.pendingFileChooser = null;
              broadcast(buildFileChooserPayload(current));
            }
            broadcast(buildNavigationPayload());
            void refreshHistory();
          }
          return;
        }

        if (event.kind === "closed") {
          const idx = current.ownedPages.findIndex((p) => p.pageId === event.pageId);
          if (idx < 0) return;
          const [closedEntry] = current.ownedPages.splice(idx, 1);
          if (closedEntry !== undefined) {
            unverifiedDocuments.delete(closedEntry.cdpSessionId);
            void teardownChromeSession(current, closedEntry.cdpSessionId);
          }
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
        if (handoffPending) return;
        if (emitBlankIfSensitive()) return;
        if (Date.now() - lastFrameAt >= FALLBACK_FRAME_INTERVAL_MS) {
          void captureFallbackFrame();
        }
      }, FALLBACK_FRAME_INTERVAL_MS);
      fallbackTimer.unref();

      const timer = setTimeout(() => {
        void stopActive();
      }, shareLifetimeMs);
      timer.unref();

      active = {
        registration,
        ownedPages: [
          { pageId: handle.pageId, cdpSessionId: initialCdpSessionId, openerPageId: null },
        ],
        configuredSessions: new Map(),
        releasing: false,
        viewport: null,
        handoffSent: false,
        webAuthnFastFail,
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
        offFedCmShown,
        offFedCmClosed,
        offFileChooser,
        offLifecycle,
        offDocument,
        offClose,
        ...(onEnded !== undefined ? { onEnded } : {}),
        life,
        broadcast,
        handbackTriggered: false,
        pendingFedCm: null,
        pendingSelect: null,
        pendingAuth: null,
        pendingFileChooser: null,
        uploadTempDir: null,
        renderNoticeActive: false,
      };
      if (initialControl === "human") {
        options.onControlChanged?.("human");
      }

      await configureChromeSession(active, initialCdpSessionId);

      // Do NOT swallow screencast startup failures: if CDP refuses to start
      // streaming, tear down cleanly and propagate the error.
      try {
        if (!checkHandoffPage(driver.getPageUrlAndOrigin(handle.pageId)?.url)) {
          await startCast(initialCdpSessionId, null);
        }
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

    sendHandoff: (handoffUrl?: string) => {
      if (active === null || active.life.stopped) return false;
      // Explicitly publish either the one-time `/install/channels?handoff=...`
      // URL or the validated `/install/channels` fallback BEFORE broadcasting
      // `{ type: "handoff" }`, so the relay never 404s on a finished sign-in
      // while keeping `/s/:ticket/handoff` unpublished until Finish.
      const published =
        (handoffUrl !== undefined && active.registration.publishHandoff(handoffUrl)) ||
        active.registration.publishHandoff("/install/channels");
      if (!published) return false;
      active.handoffSent = true;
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
