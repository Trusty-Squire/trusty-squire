// Squirewright raw-CDP browser driver implementing `ReplDriverBackend`.
//
// Zero Patchright/Playwright imports anywhere in this module tree.
// Enforces all Foil stealth invariants:
// - Zero `Runtime.enable` and zero `Console.enable` (hard-enforced by `RawCdpClient`)
// - Zero HTML/CSP rewriting and zero JS fingerprint spoofing
// - Local stock Chrome via `--remote-debugging-pipe` (zero TCP port) or remote `ws`
// - Direct `backendNodeId` dispatch across closed shadow roots and OOPIFs
// - Hybrid `observe({ mode: "ax" | "full" })`
// - Native CDP dialogs, popups, file-chooser cancel, downloads, and masked PNGs

import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CeremonyGate } from "../../broker/ceremony-gate.js";
import { BrokerRefusal } from "../../broker/refusal.js";
import {
  CardValueOutputMask,
  compositePngCardMasks,
  type CardMaskRegistration,
  type PixelMaskRect,
} from "../../card-value-output-mask.js";
import {
  currentOperatorRequestSignal,
  withOperatorRequestContext,
} from "../../request-cancellation.js";
import { readGmailVerification, type GmailVerificationReader } from "../../gmail-verification.js";
import {
  readGoogleProfileIdentity,
  type GoogleProfileLookup,
} from "../../google-profile-identity.js";
import {
  buildProfileProviderIdentities,
  discoverGitHubAccounts,
  discoverGoogleAccounts,
  type DiscoveredGoogleAccount,
} from "../../provider-identity.js";
import type { ProfileProcessIdentity } from "../../profile.js";
import {
  asDocumentGeneration,
  asOpaqueContextId,
  asOpaquePageId,
  asOpaqueTargetRef,
  isPageHandle,
  type ActionTabLineageDelta,
  type ActionTabLineageEntry,
  type ClickMethod,
  type ContextHandle,
  type DocumentGeneration,
  type DriverScreenshot,
  type FrameTarget,
  type ObserveMode,
  type ObserveOptions,
  type OpaqueContextId,
  type OpaqueDriverTarget,
  type OpaqueFrameInfo,
  type OpaquePageId,
  type OpaquePageInfo,
  type OpaqueTargetRef,
  type PageCapture,
  type PageHandle,
  type ReplDriverBackend,
} from "../types.js";
import {
  callFunctionOnBackendNodeIsolated,
  computeFrameViewportOffset,
  getElementViewportBox,
  performCaptureDocumentCopyWrite,
  performClick,
  performFillOtpGroup,
  performPress,
  performReadCaptureElement,
  performReadInputValue,
  performScroll,
  performSelect,
  performType,
  verifyBackendNodeConnected,
  type ActionContext,
  type LiveFrameRecord,
} from "./actions.js";
import {
  attemptTier1LocalCaptcha,
  type CaptchaViewportBox,
  type CaptchaVisionSolver,
  type Tier1CaptchaOptions,
  type Tier1CaptchaResult,
} from "./captcha-tier1.js";
import { CdpAbortedError, CdpTimeoutError, type RawCdpClient } from "./cdp-client.js";
import {
  createSeededRng,
  dispatchHumanClick,
  dispatchHumanDrag,
  dispatchHumanHold,
  dispatchHumanType,
  type HumanHoldResult,
  type PointerPoint,
  type RandomSource,
} from "./human-input.js";
import {
  connectSquirewrightRemote,
  launchSquirewrightChrome,
  type LaunchedSquirewrightChrome,
  type SquirewrightLaunchOptions,
  type SquirewrightRemoteConnectOptions,
} from "./launcher.js";
import {
  observeSquirewrightPage,
  type ObservedBackendNodeBinding,
  type ObserveFrameDescriptor,
} from "./observe.js";

export interface SquirewrightDialogRecord {
  id: string;
  pageId: OpaquePageId;
  type: string;
  message: string;
  url: string;
  defaultPrompt?: string;
  status: "pending" | "accepted" | "dismissed";
  timestamp: number;
}

export interface SquirewrightFileChooserRecord {
  pageId: OpaquePageId;
  frameId: string;
  mode: string;
  backendNodeId?: number;
  handledFiles: string[] | null;
  timestamp: number;
}

export interface SquirewrightFileChooserEvent {
  readonly pageId: OpaquePageId;
  readonly cdpSessionId: string;
  readonly frameId: string;
  readonly mode: string;
  readonly backendNodeId?: number;
}

export interface SquirewrightAuthChallengeEvent {
  readonly requestId: string;
  readonly frameId: string;
  readonly cdpSessionId: string;
  readonly pageId: OpaquePageId | null;
  readonly origin: string;
  readonly scheme: string;
  readonly realm: string;
  readonly url: string;
}

export interface SquirewrightSelectOptionInfo {
  readonly index: number;
  readonly value: string;
  readonly label: string;
  readonly disabled: boolean;
  readonly selected: boolean;
  readonly group?: string;
}

export interface SquirewrightSelectMenuInfo {
  readonly cdpSessionId: string;
  readonly cdpFrameId: string;
  readonly backendNodeId: number;
  readonly label: string;
  readonly multiple: boolean;
  readonly options: readonly SquirewrightSelectOptionInfo[];
}

export interface SquirewrightDownloadRecord {
  guid: string;
  url: string;
  suggestedFilename: string;
  state: "inProgress" | "completed" | "canceled";
  receivedBytes: number;
  totalBytes: number;
  filePath?: string;
  startedAt: number;
  completedAt?: number;
}

/** Default wait for the load event after DOMContentLoaded in navigate(). */
const POST_DCL_LOAD_GRACE_MS = 2_000;

export interface SquirewrightDriverOptions {
  /** Enable human-cadence Bezier pointer motion and keystroke jitter (default true). */
  humanize?: boolean;
  /** Optional PRNG seed for deterministic humanized cadence in tests. */
  seed?: number;
  /** Default host-side timeout for individual CDP actions in ms (default 10_000). */
  actionTimeoutMs?: number;
  /** Default host-side timeout for page navigations in ms (default 15_000). */
  navigationTimeoutMs?: number;
  /**
   * How long navigate() keeps waiting for the load event after
   * DOMContentLoaded has fired, in ms (default 2_000). Clamped to the time left
   * in navigationTimeoutMs. When it runs out, navigate() returns without
   * stopping the page, so slow ad or tracker subresources do not fail it.
   */
  postDclLoadGraceMs?: number;
  /** Optional download directory; defaults to a private temporary directory cleaned on close. */
  downloadDir?: string;
  /** Optional Tier-1 local CAPTCHA configuration (e.g. synthetic classifier or timeout). */
  captchaOptions?: Tier1CaptchaOptions;
  /**
   * Optional in-process vision solver for image-grid / text CAPTCHAs (max 2
   * waves). Overrides `captchaOptions.captchaVisionSolver` when both are set.
   */
  captchaVisionSolver?: CaptchaVisionSolver;
  /**
   * When true (used when joining a running legacy Chrome over CDP), never
   * attach to or configure pre-existing tabs — only attach to tabs created by
   * this driver and their descendant popups, and close all created tabs on
   * disconnect or failed open.
   */
  attachOnlyOwned?: boolean;
}

interface InternalFrameState {
  cdpFrameId: string;
  frameId: string;
  parentCdpFrameId: string | null;
  cdpSessionId: string;
  url: string;
  origin: string;
  frameDocGen: DocumentGeneration;
  childOrder: string[];
  detached: boolean;
}

interface InternalPageState {
  pageId: OpaquePageId;
  contextId: OpaqueContextId;
  browserContextId: string | null;
  targetId: string;
  cdpSessionId: string;
  docGen: DocumentGeneration;
  url: string;
  origin: string;
  title: string;
  closed: boolean;
  openerTargetId: string | null;
  openerPageId: OpaquePageId | null;
  windowName: string | null;
  triggeringActionId: string | null;
  pendingWindowOpenResolution: boolean;
  pendingWindowOpenUrl: string | null;
  createdAt: number;
  attachedActionIds: ReadonlySet<string>;
  attachedWindowOpenSeq: number;
  pointer: PointerPoint;
  mainCdpFrameId: string;
  frames: Map<string, InternalFrameState>;
  childSessions: Set<string>;
  dialogRevision: number;
  dialogWaiters: Set<() => void>;
  /** Optional per-session origin allowlist for outbound `Cookie` headers (enforced via CDP `Fetch`). */
  allowedCookieOrigins: ReadonlySet<string> | null;
  readyPromise?: Promise<void>;
}

interface StoredTargetRef {
  pageId: OpaquePageId;
  docGen: DocumentGeneration;
  selector: string;
  backendNodeId?: number;
  cdpSessionId?: string;
  cdpFrameId?: string;
  frame?: FrameTarget;
}

interface CdpFrameTree {
  frame: {
    id: string;
    parentId?: string;
    url: string;
    urlFragment?: string;
    securityOrigin?: string;
  };
  childFrames?: CdpFrameTree[];
}

function isUncommittedOrBlankUrl(rawUrl: string): boolean {
  return (
    rawUrl.length === 0 ||
    rawUrl === "about:blank" ||
    rawUrl === ":" ||
    !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawUrl)
  );
}

function safeOriginFromUrl(rawUrl: string): string {
  if (isUncommittedOrBlankUrl(rawUrl)) return "null";
  try {
    return new URL(rawUrl).origin;
  } catch {
    return "null";
  }
}

function assertExplicitPageHandle(page: PageHandle): PageHandle {
  if (!isPageHandle(page)) {
    throw new Error("explicit_page_handle_required");
  }
  return page;
}

function assertSameOriginEvaluate(topOrigin: string, frameOrigin: string): void {
  if (
    topOrigin.length === 0 ||
    topOrigin === "null" ||
    frameOrigin.length === 0 ||
    frameOrigin === "null" ||
    topOrigin !== frameOrigin
  ) {
    throw new BrokerRefusal(
      "cross_origin_evaluate",
      `Same-origin evaluation refused: frame origin "${frameOrigin}" differs from top origin "${topOrigin}"`,
    );
  }
}

/**
 * Raw-CDP browser driver implementing `ReplDriverBackend` with zero
 * Patchright/Playwright dependencies.
 */
export type SquirewrightPageLifecycleEvent =
  | {
      readonly kind: "created";
      readonly pageId: OpaquePageId;
      readonly openerPageId: OpaquePageId | null;
      readonly cdpSessionId: string;
      readonly url: string;
      readonly origin: string;
    }
  | {
      readonly kind: "navigated";
      readonly pageId: OpaquePageId;
      readonly cdpSessionId: string;
      readonly url: string;
      readonly origin: string;
    }
  | {
      readonly kind: "closed";
      readonly pageId: OpaquePageId;
      readonly openerPageId: OpaquePageId | null;
      readonly cdpSessionId: string;
    };

export interface CdpCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires?: number;
  size?: number;
  httpOnly?: boolean;
  secure?: boolean;
  session?: boolean;
  sameSite?: "Strict" | "Lax" | "None";
  priority?: "Low" | "Medium" | "High";
  sameParty?: boolean;
  sourceScheme?: "Unset" | "NonSecure" | "Secure";
  sourcePort?: number;
  partitionKey?: unknown;
}

export class SquirewrightDriver implements ReplDriverBackend {
  readonly client: RawCdpClient;
  private readonly launcher: LaunchedSquirewrightChrome;
  private readonly humanize: boolean;
  private readonly rng: RandomSource | undefined;
  private readonly actionTimeoutMs: number;
  private readonly navigationTimeoutMs: number;
  private readonly postDclLoadGraceMs: number;
  private readonly downloadDir: string;
  private readonly ownsDownloadDir: boolean;
  private readonly captchaOptions: Tier1CaptchaOptions | undefined;
  private readonly attachOnlyOwned: boolean;
  private configuredDownloadBehavior = false;
  private readonly ownedTargetIds = new Set<string>();
  private readonly createdTargetIds = new Set<string>();

  private readonly defaultContextId: OpaqueContextId = asOpaqueContextId(`ctx_${randomUUID()}`);
  private readonly extraContexts = new Map<
    OpaqueContextId,
    { browserContextId: string; ephemeral: boolean }
  >();
  private readonly contextIdByBrowserContext = new Map<string, OpaqueContextId>();

  private readonly pages = new Map<OpaquePageId, InternalPageState>();
  private readonly pageByTargetId = new Map<string, InternalPageState>();
  private readonly pageBySessionId = new Map<string, InternalPageState>();
  private readonly oopifParentPage = new Map<string, InternalPageState>();
  private readonly targetRefs = new Map<OpaqueTargetRef, StoredTargetRef>();
  private readonly observedBindings = new Map<string, ObservedBackendNodeBinding>();
  private readonly activeLineageScopes = new Set<{
    readonly actionId: string;
    readonly openerPageId: OpaquePageId;
    readonly opened: Map<OpaquePageId, ActionTabLineageEntry>;
    readonly closed: Map<OpaquePageId, ActionTabLineageEntry>;
    readonly docGenBefore: Map<OpaquePageId, DocumentGeneration>;
    acceptWindowOpen: boolean;
  }>();
  private windowOpenSeq = 0;
  private readonly pendingWindowOpensByOpener = new Map<
    OpaquePageId,
    Array<{
      readonly url: string;
      readonly windowName: string;
      readonly userGesture: boolean;
      readonly actionId: string | null;
      readonly seq: number;
      readonly ts: number;
    }>
  >();
  private readonly retainedLifecycleOpened = new Map<OpaquePageId, ActionTabLineageEntry>();
  private readonly retainedLifecycleClosed = new Map<OpaquePageId, ActionTabLineageEntry>();
  private readonly pendingClosedPopupCandidates = new Map<OpaquePageId, InternalPageState>();

  private activePageId: OpaquePageId | null = null;
  // Serializes foreground-tab input (bringToFront + click/type/select/press/scroll)
  // across concurrent sessions sharing one Chrome so a sibling's Page.bringToFront
  // cannot background a tab mid-Input.dispatchMouseEvent/dispatchKeyEvent and hang it.
  private inputQueue: Promise<void> = Promise.resolve();

  private async withInputLock<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.inputQueue;
    let release!: () => void;
    this.inputQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await work();
    } finally {
      release();
    }
  }
  private readonly dialogHistory: SquirewrightDialogRecord[] = [];
  private readonly pendingDialogsById = new Map<
    string,
    { record: SquirewrightDialogRecord; page: InternalPageState; answering?: boolean }
  >();
  private readonly dialogChangeListeners = new Set<(pageId: OpaquePageId) => void>();
  private readonly pageLifecycleListeners = new Set<
    (event: SquirewrightPageLifecycleEvent) => void
  >();
  private readonly fileChooserListeners = new Set<(event: SquirewrightFileChooserEvent) => void>();
  private readonly liveShareAuthHandlers = new Map<
    string,
    (event: SquirewrightAuthChallengeEvent) => boolean
  >();
  private readonly ceremonyGateTokens = new Set<symbol>();
  private readonly fileChooserHistory: SquirewrightFileChooserRecord[] = [];
  private nextFileChooserFiles: string[] | null = null;
  private readonly downloads = new Map<string, SquirewrightDownloadRecord>();
  private readonly downloadWaiters = new Set<() => void>();

  private readonly cardMask = new CardValueOutputMask();
  private ceremonyGate: CeremonyGate | null = null;
  private unbindCeremonyGateFn: (() => void) | null = null;

  private readonly unsubscribers: Array<() => void> = [];
  private readonly cancelServerAuthSessions = new Set<string>();
  /**
   * Active per-CDP-session `allowedCookieOrigins` policy. Retained until the
   * target actually detaches/destroys so in-flight and unload/pagehide
   * requests during teardown remain strictly scoped.
   */
  private readonly sessionCookiePolicy = new Map<string, ReadonlySet<string>>();
  private readonly targetCookiePolicy = new Map<string, ReadonlySet<string>>();
  private readonly sessionsByTargetId = new Map<string, Set<string>>();
  private readonly targetIdBySessionId = new Map<string, string>();
  private browserAutoAttachPaused = false;
  private closed = false;

  private constructor(
    launcher: LaunchedSquirewrightChrome,
    options: SquirewrightDriverOptions = {},
  ) {
    this.launcher = launcher;
    this.client = launcher.client;
    this.humanize = options.humanize ?? true;
    this.rng = options.seed !== undefined ? createSeededRng(options.seed) : undefined;
    this.actionTimeoutMs = options.actionTimeoutMs ?? 10_000;
    this.navigationTimeoutMs = options.navigationTimeoutMs ?? 15_000;
    this.postDclLoadGraceMs = options.postDclLoadGraceMs ?? POST_DCL_LOAD_GRACE_MS;
    this.captchaOptions =
      options.captchaVisionSolver !== undefined
        ? { ...options.captchaOptions, captchaVisionSolver: options.captchaVisionSolver }
        : options.captchaOptions;
    this.attachOnlyOwned = options.attachOnlyOwned === true;
    if (options.downloadDir !== undefined) {
      this.downloadDir = options.downloadDir;
      this.ownsDownloadDir = false;
    } else {
      this.downloadDir = mkdtempSync(join(tmpdir(), "squirewright-downloads-"));
      this.ownsDownloadDir = true;
    }
  }

  /** Launch a local stock Chrome over `--remote-debugging-pipe` and attach Squirewright. */
  static async launch(
    options: SquirewrightLaunchOptions & SquirewrightDriverOptions = {},
  ): Promise<SquirewrightDriver> {
    const launched = await launchSquirewrightChrome(options);
    const driver = new SquirewrightDriver(launched, options);
    try {
      await driver.initialize();
      return driver;
    } catch (err) {
      await driver.close().catch(() => undefined);
      throw err;
    }
  }

  /** Connect Squirewright to an existing remote Chrome CDP endpoint over WebSocket. */
  static async connect(
    options: SquirewrightRemoteConnectOptions & SquirewrightDriverOptions = {},
  ): Promise<SquirewrightDriver> {
    const connected = await connectSquirewrightRemote(options);
    const driver = new SquirewrightDriver(connected, options);
    try {
      await driver.initialize();
      return driver;
    } catch (err) {
      await driver.close().catch(() => undefined);
      throw err;
    }
  }

  /** Create a Squirewright driver over an already-constructed launcher/transport (used by unit tests). */
  static async createFromLauncher(
    launcher: LaunchedSquirewrightChrome,
    options: SquirewrightDriverOptions = {},
  ): Promise<SquirewrightDriver> {
    const driver = new SquirewrightDriver(launcher, options);
    try {
      await driver.initialize();
      return driver;
    } catch (err) {
      await driver.close().catch(() => undefined);
      throw err;
    }
  }

  get transportKind(): "pipe" | "websocket" {
    return this.launcher.transportKind;
  }

  get locale(): string {
    return this.launcher.locale;
  }

  get timezoneId(): string {
    return this.launcher.timezoneId;
  }

  get proxyServer(): string | null {
    return this.launcher.proxy?.server ?? null;
  }

  get effectiveProxyUrl(): string | null {
    const p = this.launcher.proxy;
    if (p === null) return null;
    return `${p.server}|${p.username ?? ""}|${p.password ?? ""}`;
  }

  get chromeIdentity(): ProfileProcessIdentity | null {
    return this.launcher.chromeIdentity ?? null;
  }

  get isProcessExited(): boolean {
    if (typeof this.launcher.isProcessExited === "function") {
      return this.launcher.isProcessExited();
    }
    if (this.launcher.process !== null) {
      return this.launcher.process.exitCode !== null || this.launcher.process.signalCode !== null;
    }
    return this.client.isClosed;
  }

  /** Subscribe to dialog open/close/answer transitions (used by raw-CDP live share). */
  onDialogsChanged(listener: (pageId: OpaquePageId) => void): () => void {
    this.dialogChangeListeners.add(listener);
    return () => {
      this.dialogChangeListeners.delete(listener);
    };
  }

  /** Subscribe to page creation, main-frame navigation, and close events (used by live share). */
  onPageLifecycle(listener: (event: SquirewrightPageLifecycleEvent) => void): () => void {
    this.pageLifecycleListeners.add(listener);
    return () => {
      this.pageLifecycleListeners.delete(listener);
    };
  }

  /** Subscribe to intercepted file chooser events that were not satisfied by agent-queued files. */
  onFileChooserOpened(listener: (event: SquirewrightFileChooserEvent) => void): () => void {
    this.fileChooserListeners.add(listener);
    return () => {
      this.fileChooserListeners.delete(listener);
    };
  }

  /**
   * Register a live-share HTTP server auth challenge handler for a CDP session.
   * Proxy auth challenges are always handled directly by the driver.
   */
  registerAuthChallengeHandler(
    cdpSessionId: string,
    handler: (event: SquirewrightAuthChallengeEvent) => boolean,
  ): () => void {
    this.liveShareAuthHandlers.set(cdpSessionId, handler);
    return () => {
      if (this.liveShareAuthHandlers.get(cdpSessionId) === handler) {
        this.liveShareAuthHandlers.delete(cdpSessionId);
      }
    };
  }

  /** True when the browser was launched with proxy credentials (so Fetch stays enabled). */
  hasProxyAuth(): boolean {
    return this.launcher.proxy?.username !== undefined;
  }

  /** True when `cdpSessionId` belongs to a page/OOPIF with per-session `allowedCookieOrigins` enforcement. */
  hasAllowedCookieOriginsForSession(cdpSessionId: string): boolean {
    if (this.sessionCookiePolicy.has(cdpSessionId)) return true;
    const page = this.pageBySessionId.get(cdpSessionId) ?? this.oopifParentPage.get(cdpSessionId);
    return page?.allowedCookieOrigins !== null && page?.allowedCookieOrigins !== undefined;
  }

  /** True when `pageId` already has `allowedCookieOrigins` armed. */
  hasAllowedCookieOriginsForPage(pageId: OpaquePageId): boolean {
    const page = this.pages.get(pageId);
    if (page === undefined || page.closed) return false;
    return page.allowedCookieOrigins !== null || this.sessionCookiePolicy.has(page.cdpSessionId);
  }

  /**
   * Ensure browser-level auto-attach pauses new targets (popups) before their
   * first request so `Fetch.enable` can be armed before `Runtime.runIfWaitingForDebugger`.
   */
  private async ensureBrowserAutoAttachPaused(): Promise<void> {
    if (this.browserAutoAttachPaused) return;
    await this.client.enableFlatAutoAttach(undefined, {
      waitForDebuggerOnStart: true,
      timeoutMs: 3_000,
    });
    this.browserAutoAttachPaused = true;
  }

  /**
   * Arm mandatory `Fetch.enable` + paused child auto-attach on a CDP session.
   * Never swallows errors: callers must fail closed if interception cannot be armed.
   */
  private async armCookieOriginInterceptionForSession(
    sid: string,
    origins: ReadonlySet<string>,
  ): Promise<void> {
    this.sessionCookiePolicy.set(sid, origins);
    await Promise.all([
      this.client.send(
        "Fetch.enable",
        {
          patterns: [{ urlPattern: "*", requestStage: "Request" }],
          handleAuthRequests:
            this.hasProxyAuth() ||
            this.liveShareAuthHandlers.has(sid) ||
            this.cancelServerAuthSessions.has(sid),
        },
        { sessionId: sid, timeoutMs: 3_000 },
      ),
      this.client.enableFlatAutoAttach(sid, {
        waitForDebuggerOnStart: true,
        timeoutMs: 3_000,
      }),
    ]);
  }

  /** Record a CDP session's cookie policy and bind it to its owning targetId until confirmed teardown. */
  private recordScopedSession(
    targetId: string | undefined,
    sid: string,
    origins: ReadonlySet<string>,
  ): void {
    this.sessionCookiePolicy.set(sid, origins);
    if (targetId !== undefined) {
      let set = this.sessionsByTargetId.get(targetId);
      if (set === undefined) {
        set = new Set();
        this.sessionsByTargetId.set(targetId, set);
      }
      set.add(sid);
      this.targetIdBySessionId.set(sid, targetId);
    }
  }

  /** Clear target ownership and cookie policies ONLY once Chrome confirms destruction or transport closes. */
  private clearConfirmedClosedTarget(
    targetId: string,
    extraSessionIds: readonly string[] = [],
  ): void {
    this.ownedTargetIds.delete(targetId);
    this.createdTargetIds.delete(targetId);
    this.targetCookiePolicy.delete(targetId);
    const tracked = this.sessionsByTargetId.get(targetId);
    if (tracked !== undefined) {
      for (const sid of tracked) {
        this.sessionCookiePolicy.delete(sid);
        this.targetIdBySessionId.delete(sid);
      }
      this.sessionsByTargetId.delete(targetId);
    }
    for (const sid of extraSessionIds) {
      this.sessionCookiePolicy.delete(sid);
      this.targetIdBySessionId.delete(sid);
    }
  }

  /**
   * Close a target and clear its ownership + cookie-origin policies ONLY if
   * Chrome confirms destruction (`Target.targetDestroyed`) or the CDP transport
   * is already closed. If `Target.closeTarget` fails or destruction times out,
   * the surviving target keeps its cookie policy and ownership until Chrome
   * later emits `Target.targetDestroyed` / `Target.detachedFromTarget`.
   */
  private async closeTargetAndConfirmTeardown(
    page: InternalPageState,
    opts: {
      closeTimeoutMs?: number;
      destroyTimeoutMs?: number;
      extraSessionIds?: readonly string[];
    } = {},
  ): Promise<boolean> {
    const targetId = page.targetId;
    const sessionIds = [page.cdpSessionId, ...page.childSessions, ...(opts.extraSessionIds ?? [])];
    const activePolicy =
      page.allowedCookieOrigins ??
      this.targetCookiePolicy.get(targetId) ??
      this.sessionCookiePolicy.get(page.cdpSessionId);
    if (activePolicy !== undefined) {
      this.targetCookiePolicy.set(targetId, activePolicy);
      for (const sid of sessionIds) {
        this.recordScopedSession(targetId, sid, activePolicy);
      }
    }
    this.markPageClosed(page);

    if (this.client.isClosed) {
      this.clearConfirmedClosedTarget(targetId, sessionIds);
      return true;
    }

    let destroyedObserved = false;
    let resolveDestroyed: ((value: boolean) => void) | null = null;
    const offDestroyed = this.client.onEvent("Target.targetDestroyed", (params) => {
      if (params.targetId === targetId) {
        destroyedObserved = true;
        resolveDestroyed?.(true);
      }
    });
    const offClose = this.client.onClose(() => {
      resolveDestroyed?.(true);
    });

    try {
      let closeSucceeded = false;
      try {
        const res = await this.client.send<{ success?: boolean }>(
          "Target.closeTarget",
          { targetId },
          { timeoutMs: opts.closeTimeoutMs ?? 3_000 },
        );
        closeSucceeded = res.success !== false;
      } catch {
        closeSucceeded = false;
      }

      if (closeSucceeded && !destroyedObserved && !this.client.isClosed) {
        const destroyTimeoutMs = opts.destroyTimeoutMs ?? 1_500;
        await new Promise<boolean>((resolve) => {
          resolveDestroyed = resolve;
          const timer = setTimeout(() => {
            resolveDestroyed = null;
            resolve(false);
          }, destroyTimeoutMs);
          timer.unref?.();
          const origResolve = resolveDestroyed;
          resolveDestroyed = (val: boolean) => {
            clearTimeout(timer);
            resolveDestroyed = null;
            origResolve(val);
          };
        });
      }
    } finally {
      offDestroyed();
      offClose();
    }

    if (destroyedObserved || this.client.isClosed) {
      this.clearConfirmedClosedTarget(targetId, sessionIds);
      return true;
    }
    // Target survived close or timed out waiting for Target.targetDestroyed:
    // keep ownership and cookie policies intact until Chrome confirms closure.
    return false;
  }

  /**
   * Fail closed when cookie-origin interception cannot be armed or maintained:
   * keep `sessionCookiePolicy` active until Chrome confirms the target is
   * destroyed, close the target so it cannot run unscoped, and never drop
   * policies or ownership on a failed or timed-out close.
   */
  private async failClosedScopedPage(
    page: InternalPageState,
    extraSessionIds: readonly string[] = [],
  ): Promise<void> {
    await this.closeTargetAndConfirmTeardown(page, {
      closeTimeoutMs: 2_000,
      destroyTimeoutMs: 1_500,
      extraSessionIds,
    });
  }

  /** Fail closed for a scoped CDP session whose interception could not be maintained. */
  async failClosedScopedSession(cdpSessionId: string): Promise<void> {
    const page = this.pageBySessionId.get(cdpSessionId) ?? this.oopifParentPage.get(cdpSessionId);
    if (page !== undefined) {
      await this.failClosedScopedPage(page, [cdpSessionId]);
      return;
    }
    // Keep sessionCookiePolicy active until Target.detachedFromTarget / client close.
  }

  /**
   * Configure optional per-session `allowedCookieOrigins` on a page (and its
   * current OOPIF child sessions). Enforced via CDP `Fetch` by stripping
   * outbound `Cookie` headers on requests outside these origins while
   * preserving the single physical Chrome profile per broker.
   *
   * Fails closed: if `Fetch.enable` or paused child auto-attach cannot be
   * armed on the target family, closes the scoped target and throws.
   */
  async setPageAllowedCookieOrigins(
    pageId: OpaquePageId,
    origins: readonly string[] | ReadonlySet<string>,
  ): Promise<void> {
    const page = this.pages.get(pageId);
    if (page === undefined || page.closed) {
      throw new Error("allowed_cookie_origins_target_closed");
    }
    const normalized: ReadonlySet<string> =
      origins instanceof Set
        ? (origins as ReadonlySet<string>)
        : new Set(Array.from(origins as readonly string[], (o) => new URL(o).origin.toLowerCase()));
    page.allowedCookieOrigins = normalized;
    this.targetCookiePolicy.set(page.targetId, normalized);

    const targetSessions = [page.cdpSessionId, ...page.childSessions];
    for (const sid of targetSessions) {
      this.recordScopedSession(page.targetId, sid, normalized);
    }
    try {
      await this.ensureBrowserAutoAttachPaused();
      await Promise.all(
        targetSessions.map((sid) => this.armCookieOriginInterceptionForSession(sid, normalized)),
      );
    } catch (err) {
      await this.failClosedScopedPage(page);
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`allowed_cookie_origins_interception_failed: ${detail}`);
    }
  }

  /** Inspect the `accept` attribute of a file input element by backendNodeId (best-effort). */
  async inspectFileInputAccept(
    cdpSessionId: string,
    backendNodeId: number,
  ): Promise<string | undefined> {
    try {
      const res = await this.client.send<{
        node?: { attributes?: string[] };
      }>("DOM.describeNode", { backendNodeId }, { sessionId: cdpSessionId, timeoutMs: 1_500 });
      const attrs = res.node?.attributes;
      if (!Array.isArray(attrs)) return undefined;
      for (let i = 0; i + 1 < attrs.length; i += 2) {
        if (attrs[i]?.toLowerCase() === "accept" && typeof attrs[i + 1] === "string") {
          const val = attrs[i + 1]!.trim();
          return val.length > 0 ? val : undefined;
        }
      }
    } catch {
      // Best-effort only.
    }
    return undefined;
  }

  /**
   * Hit-test `(viewportX, viewportY)` for a native single-select dropdown (`<select>`).
   * Uses `DOM.getNodeForLocation` + `DOM.describeNode` as a fast prefilter before
   * touching an isolated world so regular clicks incur zero JS overhead.
   */
  async inspectSelectAtPoint(
    pageId: OpaquePageId,
    viewportX: number,
    viewportY: number,
  ): Promise<SquirewrightSelectMenuInfo | null> {
    const page = this.pages.get(pageId);
    if (page === undefined || page.closed) return null;
    try {
      const metrics = await this.client
        .send<{
          cssLayoutViewport?: { pageX?: number; pageY?: number };
          layoutViewport?: { pageX?: number; pageY?: number };
        }>("Page.getLayoutMetrics", undefined, {
          sessionId: page.cdpSessionId,
          timeoutMs: 1_500,
        })
        .catch(() => null);
      const scrollX = metrics?.cssLayoutViewport?.pageX ?? metrics?.layoutViewport?.pageX ?? 0;
      const scrollY = metrics?.cssLayoutViewport?.pageY ?? metrics?.layoutViewport?.pageY ?? 0;
      const hit = await this.client.send<{ backendNodeId?: number; frameId?: string }>(
        "DOM.getNodeForLocation",
        {
          x: Math.round(viewportX + scrollX),
          y: Math.round(viewportY + scrollY),
          includeUserAgentShadowDOM: false,
          ignorePointerEventsNone: false,
        },
        { sessionId: page.cdpSessionId, timeoutMs: 1_500 },
      );
      if (typeof hit.backendNodeId !== "number") return null;
      const cdpFrameId =
        typeof hit.frameId === "string" && hit.frameId.length > 0
          ? hit.frameId
          : page.mainCdpFrameId;
      const cdpSessionId = page.frames.get(cdpFrameId)?.cdpSessionId ?? page.cdpSessionId;
      const described = await this.client.send<{
        node?: { nodeName?: string };
      }>(
        "DOM.describeNode",
        { backendNodeId: hit.backendNodeId },
        { sessionId: cdpSessionId, timeoutMs: 1_500 },
      );
      const nodeName = described.node?.nodeName?.toUpperCase() ?? "";
      if (nodeName !== "SELECT" && nodeName !== "OPTION" && nodeName !== "OPTGROUP") {
        return null;
      }
      const extracted = await callFunctionOnBackendNodeIsolated<{
        ok: boolean;
        label?: string;
        multiple?: boolean;
        options?: Array<{
          index: number;
          value: string;
          label: string;
          disabled: boolean;
          selected: boolean;
          group?: string;
        }>;
      }>(
        this.client,
        cdpSessionId,
        cdpFrameId,
        hit.backendNodeId,
        `function() {
          const el = this && this.tagName && this.tagName.toLowerCase() === "select"
            ? this
            : (this && typeof this.closest === "function" ? this.closest("select") : null);
          if (!el || el.tagName.toLowerCase() !== "select" || el.disabled) {
            return { ok: false };
          }
          if (el.multiple || (typeof el.size === "number" && el.size > 1)) {
            return { ok: false };
          }
          try { el.focus(); } catch {}
          let label = el.getAttribute("aria-label") || "";
          if (!label && el.labels && el.labels.length > 0) {
            label = (el.labels[0].textContent || "").trim();
          }
          if (!label) {
            label = el.getAttribute("name") || el.getAttribute("id") || "Select option";
          }
          const options = Array.from(el.options).map((opt, index) => {
            const parent = opt.parentElement;
            const inGroup = parent && parent.tagName && parent.tagName.toLowerCase() === "optgroup";
            const group = inGroup ? (parent.label || "").trim() : "";
            return {
              index,
              value: String(opt.value ?? ""),
              label: String((opt.label || opt.text || opt.value || "").trim()),
              disabled: Boolean(opt.disabled || (inGroup && parent.disabled)),
              selected: Boolean(opt.selected),
              ...(group ? { group } : {}),
            };
          });
          return { ok: true, label: label.trim() || "Select option", multiple: false, options };
        }`,
        [],
        { timeoutMs: 2_000, worldName: "squirewright-live-share-select" },
      );
      if (!extracted || !extracted.ok || !Array.isArray(extracted.options)) return null;
      return {
        cdpSessionId,
        cdpFrameId,
        backendNodeId: hit.backendNodeId,
        label: extracted.label ?? "Select option",
        multiple: false,
        options: extracted.options,
      };
    } catch {
      return null;
    }
  }

  /**
   * Inspect the currently focused element on `pageId` (e.g. after Tab navigation)
   * and return its native `<select>` menu metadata if a dropdown `<select>` has focus.
   */
  async inspectFocusedSelect(pageId: OpaquePageId): Promise<SquirewrightSelectMenuInfo | null> {
    const page = this.pages.get(pageId);
    if (page === undefined || page.closed) return null;
    const cdpSessionId = page.cdpSessionId;
    const cdpFrameId = page.mainCdpFrameId;
    const objectGroup = `sw-ls-focus-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      const world = await this.client.send<{ executionContextId: number }>(
        "Page.createIsolatedWorld",
        {
          frameId: cdpFrameId,
          worldName: "squirewright-live-share-select",
          grantUniveralAccess: false,
        },
        { sessionId: cdpSessionId, timeoutMs: 1_500 },
      );
      const evalRes = await this.client.send<{
        result?: { objectId?: string; subtype?: string };
      }>(
        "Runtime.evaluate",
        {
          expression: `(() => {
            let el = document.activeElement;
            while (el && el.shadowRoot && el.shadowRoot.activeElement) {
              el = el.shadowRoot.activeElement;
            }
            if (!el || !el.tagName || el.tagName.toLowerCase() !== "select") return null;
            if (el.disabled || el.multiple || (typeof el.size === "number" && el.size > 1)) return null;
            return el;
          })()`,
          contextId: world.executionContextId,
          objectGroup,
          returnByValue: false,
        },
        { sessionId: cdpSessionId, timeoutMs: 1_500 },
      );
      const objectId = evalRes.result?.objectId;
      if (objectId === undefined) return null;
      const described = await this.client.send<{
        node?: { backendNodeId?: number };
      }>("DOM.describeNode", { objectId }, { sessionId: cdpSessionId, timeoutMs: 1_500 });
      const backendNodeId = described.node?.backendNodeId;
      if (typeof backendNodeId !== "number") return null;
      const callRes = await this.client.send<{
        result?: {
          value?: {
            label?: string;
            options?: Array<{
              index: number;
              value: string;
              label: string;
              disabled: boolean;
              selected: boolean;
              group?: string;
            }>;
          };
        };
      }>(
        "Runtime.callFunctionOn",
        {
          objectId,
          functionDeclaration: `function() {
            const el = this;
            let label = el.getAttribute("aria-label") || "";
            if (!label && el.labels && el.labels.length > 0) {
              label = (el.labels[0].textContent || "").trim();
            }
            if (!label) {
              label = el.getAttribute("name") || el.getAttribute("id") || "Select option";
            }
            const options = Array.from(el.options).map((opt, index) => {
              const parent = opt.parentElement;
              const inGroup = parent && parent.tagName && parent.tagName.toLowerCase() === "optgroup";
              const group = inGroup ? (parent.label || "").trim() : "";
              return {
                index,
                value: String(opt.value ?? ""),
                label: String((opt.label || opt.text || opt.value || "").trim()),
                disabled: Boolean(opt.disabled || (inGroup && parent.disabled)),
                selected: Boolean(opt.selected),
                ...(group ? { group } : {}),
              };
            });
            return { label: label.trim() || "Select option", options };
          }`,
          returnByValue: true,
        },
        { sessionId: cdpSessionId, timeoutMs: 1_500 },
      );
      const val = callRes.result?.value;
      if (!val || !Array.isArray(val.options)) return null;
      return {
        cdpSessionId,
        cdpFrameId,
        backendNodeId,
        label: val.label ?? "Select option",
        multiple: false,
        options: val.options,
      };
    } catch {
      return null;
    } finally {
      await this.client
        .send(
          "Runtime.releaseObjectGroup",
          { objectGroup },
          {
            sessionId: cdpSessionId,
            timeoutMs: 1_500,
          },
        )
        .catch(() => undefined);
    }
  }

  /** Apply a viewer-selected option index to a native `<select>` element via isolated world CDP. */
  async applySelectOption(
    cdpSessionId: string,
    cdpFrameId: string,
    backendNodeId: number,
    optionIndex: number,
  ): Promise<boolean> {
    if (!Number.isInteger(optionIndex) || optionIndex < 0) return false;
    try {
      const res = await callFunctionOnBackendNodeIsolated<{ ok: boolean }>(
        this.client,
        cdpSessionId,
        cdpFrameId,
        backendNodeId,
        `function(idx) {
          const el = this && this.tagName && this.tagName.toLowerCase() === "select"
            ? this
            : (this && typeof this.closest === "function" ? this.closest("select") : null);
          if (!el || el.tagName.toLowerCase() !== "select" || el.disabled) {
            return { ok: false };
          }
          const opt = el.options[idx];
          if (!opt || opt.disabled) return { ok: false };
          const parent = opt.parentElement;
          if (parent && parent.tagName && parent.tagName.toLowerCase() === "optgroup" && parent.disabled) {
            return { ok: false };
          }
          el.selectedIndex = idx;
          opt.selected = true;
          el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
          el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
          return { ok: true };
        }`,
        [optionIndex],
        { timeoutMs: 2_000, worldName: "squirewright-live-share-select" },
      );
      return res?.ok === true;
    } catch {
      return false;
    }
  }

  private notifyPageLifecycle(event: SquirewrightPageLifecycleEvent): void {
    for (const listener of [...this.pageLifecycleListeners]) {
      try {
        listener(event);
      } catch {
        // Never allow listener errors to disrupt driver event flow.
      }
    }
  }

  /** True whenever released payment card values are active in the output mask. */
  isCardMaskActive(): boolean {
    return this.cardMask.active;
  }

  /** True whenever a broker ceremony (vault fill / payment) is actively silenced. */
  isCeremonySilenced(): boolean {
    return this.ceremonyGate?.isCeremonyActive() === true;
  }

  /** Return broker-authoritative main-frame URL and origin from CDP state. */
  getPageUrlAndOrigin(pageId: OpaquePageId): { url: string; origin: string } | null {
    const page = this.pages.get(pageId);
    if (page === undefined || page.closed) return null;
    return { url: page.url, origin: page.origin };
  }

  /** Return the CDP targetId for a live page (used for window/visibility checks). */
  getPageTargetId(pageId: OpaquePageId): string | null {
    const page = this.pages.get(pageId);
    if (page === undefined || page.closed) return null;
    return page.targetId;
  }

  /** Export all cookies from the browser profile via raw CDP (`Storage.getCookies`). */
  async exportCookies(timeoutMs = 5_000): Promise<CdpCookie[]> {
    const res = await this.client.send<{ cookies?: CdpCookie[] }>(
      "Storage.getCookies",
      {},
      { timeoutMs },
    );
    return Array.isArray(res.cookies) ? res.cookies : [];
  }

  /** Restore cookies into the browser profile via raw CDP (`Storage.setCookies`). */
  async restoreCookies(cookies: readonly CdpCookie[], timeoutMs = 5_000): Promise<void> {
    if (cookies.length === 0) return;
    const sanitized = cookies.map((c) => {
      const entry: Record<string, unknown> = {
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path || "/",
        httpOnly: c.httpOnly === true,
        secure: c.secure === true,
      };
      if (
        typeof c.expires === "number" &&
        Number.isFinite(c.expires) &&
        c.expires > 0 &&
        c.session !== true
      ) {
        entry.expires = c.expires;
      }
      if (c.sameSite === "Strict" || c.sameSite === "Lax" || c.sameSite === "None") {
        entry.sameSite = c.sameSite;
      }
      if (c.priority === "Low" || c.priority === "Medium" || c.priority === "High") {
        entry.priority = c.priority;
      }
      if (
        c.sourceScheme === "Unset" ||
        c.sourceScheme === "NonSecure" ||
        c.sourceScheme === "Secure"
      ) {
        entry.sourceScheme = c.sourceScheme;
      }
      if (typeof c.sourcePort === "number" && Number.isInteger(c.sourcePort) && c.sourcePort > 0) {
        entry.sourcePort = c.sourcePort;
      }
      if (c.partitionKey !== undefined) {
        entry.partitionKey = c.partitionKey;
      }
      return entry;
    });
    await this.client.send("Storage.setCookies", { cookies: sanitized }, { timeoutMs });
  }

  private notifyDialogsChanged(pageId: OpaquePageId): void {
    for (const listener of [...this.dialogChangeListeners]) {
      try {
        listener(pageId);
      } catch {
        // Never allow listener errors to disrupt driver event flow.
      }
    }
  }

  /** Mask any released PAN/CVV substrings in text before sharing with viewers. */
  maskOutput(text: string): string {
    return this.cardMask.maskText(text);
  }

  async attemptLocalCaptcha(
    handle: PageHandle,
    options?: Tier1CaptchaOptions,
  ): Promise<Tier1CaptchaResult> {
    return await attemptTier1LocalCaptcha(this, handle, {
      ...this.captchaOptions,
      ...options,
    });
  }

  contextHandle(): ContextHandle {
    return { contextId: this.defaultContextId };
  }

  pendingDialogs(pageId?: OpaquePageId): SquirewrightDialogRecord[] {
    const out: SquirewrightDialogRecord[] = [];
    for (const { record } of this.pendingDialogsById.values()) {
      if (pageId === undefined || record.pageId === pageId) {
        out.push({ ...record });
      }
    }
    return out;
  }

  /** Explicitly answer a pending native JS dialog (`alert`/`confirm`/`prompt`/`beforeunload`). */
  async answerDialog(id: string, action: "accept" | "dismiss", promptText?: string): Promise<void> {
    const entry = this.pendingDialogsById.get(id);
    if (entry === undefined) {
      throw new Error("stale_native_dialog");
    }
    if (entry.answering === true) {
      throw new Error("native_dialog_answer_in_flight");
    }
    if (promptText !== undefined && (entry.record.type !== "prompt" || action !== "accept")) {
      throw new Error("prompt_text_requires_prompt_accept");
    }
    entry.answering = true;
    try {
      await this.client.send(
        "Page.handleJavaScriptDialog",
        {
          accept: action === "accept",
          ...(promptText !== undefined ? { promptText } : {}),
        },
        { sessionId: entry.page.cdpSessionId, timeoutMs: 3_000 },
      );
    } catch (err) {
      entry.answering = false;
      throw err;
    }
    // Only clear after Chrome acknowledges `Page.handleJavaScriptDialog` so a
    // failed/timed-out answer never hides a still-live prompt.
    this.pendingDialogsById.delete(id);
    entry.record.status = action === "accept" ? "accepted" : "dismissed";
    entry.page.dialogRevision += 1;
    for (const wake of [...entry.page.dialogWaiters]) wake();
    this.notifyDialogsChanged(entry.page.pageId);
  }

  getDialogHistory(pageId?: OpaquePageId): SquirewrightDialogRecord[] {
    if (pageId === undefined) return [...this.dialogHistory];
    return this.dialogHistory.filter((d) => d.pageId === pageId);
  }

  async listPendingDialogs(
    handle: PageHandle,
  ): Promise<Array<{ id: string; type: string; message: string; defaultPrompt?: string }>> {
    const page = this.resolvePageHandle(handle);
    return this.pendingDialogs(page.pageId).map((d) => ({
      id: d.id,
      type: d.type,
      message: d.message,
      ...(d.defaultPrompt !== undefined ? { defaultPrompt: d.defaultPrompt } : {}),
    }));
  }

  async answerPendingDialog(
    handle: PageHandle,
    action: "accept" | "dismiss",
    options?: { dialogId?: string; promptText?: string },
  ): Promise<{ dialogId: string; action: "accept" | "dismiss" }> {
    const page = this.resolvePageHandle(handle);
    const pending = this.pendingDialogs(page.pageId);
    const target =
      options?.dialogId !== undefined ? pending.find((d) => d.id === options.dialogId) : pending[0];
    if (target === undefined) {
      throw new Error("stale_native_dialog");
    }
    await this.answerDialog(target.id, action, options?.promptText);
    return { dialogId: target.id, action };
  }

  /** Internal helper for session-scoped views and raw-CDP live share. */
  getPageCdpSessionId(handle: PageHandle): string {
    return this.resolvePageHandle(handle).cdpSessionId;
  }

  /** Internal helper for session-scoped tab ownership & popup enrollment. */
  getPageOwnershipInfo(
    pageId: OpaquePageId,
  ): { targetId: string; openerTargetId: string | null } | null {
    const page = this.pages.get(pageId);
    if (page === undefined || page.closed) return null;
    return { targetId: page.targetId, openerTargetId: page.openerTargetId };
  }

  /**
   * Fetch a URL's final document response through this browser's own cookie jar
   * and proxy using raw CDP (`Network.enable` + `Page.navigate` +
   * `Network.getResponseBody`). Used only by the internal broker ceremony
   * Google-liveness probe (never exposed as an agent tool).
   */
  async fetchText(
    handle: PageHandle,
    url: string,
    timeoutMs = 15_000,
  ): Promise<{ status: number; finalUrl: string; bodyText: string } | null> {
    const page = this.resolvePageHandle(handle);
    const sessionId = page.cdpSessionId;
    const proxyHasAuth = this.launcher.proxy?.username !== undefined;
    let enabledFetch = false;
    this.cancelServerAuthSessions.add(sessionId);
    const cleanups: Array<() => void> = [];
    try {
      await this.client.send("Network.enable", {}, { sessionId, timeoutMs: 5_000 });
      if (!proxyHasAuth) {
        await this.client.send(
          "Fetch.enable",
          { handleAuthRequests: true },
          { sessionId, timeoutMs: 5_000 },
        );
        enabledFetch = true;
      }
      let docResponse: { requestId: string; status: number; url: string } | null = null;
      const responseDone = new Promise<{ requestId: string; status: number; url: string } | null>(
        (resolve) => {
          let settled = false;
          const finish = (
            value: { requestId: string; status: number; url: string } | null,
          ): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(value);
          };
          const timer = setTimeout(() => finish(docResponse), timeoutMs);
          timer.unref?.();
          cleanups.push(() => clearTimeout(timer));
          cleanups.push(
            this.client.onEvent("Network.responseReceived", (params, eventSessionId) => {
              if (eventSessionId !== sessionId) return;
              if (params.type !== "Document") return;
              const requestId = typeof params.requestId === "string" ? params.requestId : null;
              const response = params.response as { status?: unknown; url?: unknown } | undefined;
              if (
                requestId !== null &&
                typeof response?.status === "number" &&
                typeof response.url === "string"
              ) {
                docResponse = { requestId, status: response.status, url: response.url };
              }
            }),
          );
          cleanups.push(
            this.client.onEvent("Network.loadingFinished", (params, eventSessionId) => {
              if (eventSessionId !== sessionId) return;
              if (docResponse !== null && params.requestId === docResponse.requestId) {
                finish(docResponse);
              }
            }),
          );
          cleanups.push(
            this.client.onEvent("Network.loadingFailed", (params, eventSessionId) => {
              if (eventSessionId !== sessionId) return;
              if (docResponse !== null && params.requestId === docResponse.requestId) {
                finish(docResponse);
              } else if (params.type === "Document") {
                finish(docResponse);
              }
            }),
          );
        },
      );
      await this.client.send("Page.navigate", { url }, { sessionId, timeoutMs });
      const captured = await responseDone;
      if (captured === null) return null;
      let bodyText = "";
      try {
        const bodyRes = await this.client.send<{ body?: string; base64Encoded?: boolean }>(
          "Network.getResponseBody",
          { requestId: captured.requestId },
          { sessionId, timeoutMs: 5_000 },
        );
        if (typeof bodyRes.body === "string") {
          bodyText =
            bodyRes.base64Encoded === true
              ? Buffer.from(bodyRes.body, "base64").toString("utf8")
              : bodyRes.body;
        }
      } catch {
        // Some 401/redirect responses carry no body; keep empty bodyText.
      }
      return {
        status: captured.status,
        finalUrl: captured.url,
        bodyText,
      };
    } catch {
      return null;
    } finally {
      for (const unsub of cleanups) unsub();
      this.cancelServerAuthSessions.delete(sessionId);
      if (enabledFetch && !this.hasAllowedCookieOriginsForSession(sessionId)) {
        await this.client
          .send("Fetch.disable", undefined, { sessionId, timeoutMs: 2_000 })
          .catch(() => undefined);
      }
    }
  }

  /**
   * Internal ceremony-only helper: execute a bounded, credentialed same-origin
   * POST inside the ceremony tab so the browser attaches the owner's HttpOnly
   * web session cookie alongside any broker-held capability header.
   */
  async ceremonyPostJson(
    handle: PageHandle,
    url: string,
    headers: Record<string, string>,
    timeoutMs = 5_000,
  ): Promise<{ status: number; bodyText: string } | null> {
    const page = this.resolvePageHandle(handle);
    const boundedMs = Math.max(1, Math.floor(timeoutMs));
    const expression = `
      (async () => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), ${boundedMs});
        try {
          const res = await fetch(${JSON.stringify(url)}, {
            method: "POST",
            credentials: "include",
            headers: ${JSON.stringify(headers)},
            signal: controller.signal,
          });
          const bodyText = await res.text();
          return { status: res.status, bodyText };
        } catch {
          return { status: 0, bodyText: "" };
        } finally {
          clearTimeout(timer);
        }
      })()
    `;
    try {
      const res = await this.client.send<{
        result?: { value?: unknown };
        exceptionDetails?: { text?: string };
      }>(
        "Runtime.evaluate",
        {
          expression,
          returnByValue: true,
          awaitPromise: true,
        },
        {
          sessionId: page.cdpSessionId,
          timeoutMs: boundedMs + 2_000,
        },
      );
      if (res.exceptionDetails !== undefined) return null;
      const val = res.result?.value;
      if (
        val !== null &&
        typeof val === "object" &&
        typeof (val as { status?: unknown }).status === "number" &&
        typeof (val as { bodyText?: unknown }).bodyText === "string"
      ) {
        return {
          status: (val as { status: number }).status,
          bodyText: (val as { bodyText: string }).bodyText,
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  getFileChooserEvents(pageId?: OpaquePageId): SquirewrightFileChooserRecord[] {
    if (pageId === undefined) return [...this.fileChooserHistory];
    return this.fileChooserHistory.filter((f) => f.pageId === pageId);
  }

  /** Queue files for the next intercepted file chooser (or null to cancel). */
  setNextFileChooserFiles(files: string[] | null): void {
    this.nextFileChooserFiles = files === null ? null : [...files];
  }

  getDownloads(): SquirewrightDownloadRecord[] {
    return [...this.downloads.values()];
  }

  async waitForDownload(
    predicate: (d: SquirewrightDownloadRecord) => boolean = (d) => d.state === "completed",
    timeoutMs = 10_000,
  ): Promise<SquirewrightDownloadRecord> {
    for (const d of this.downloads.values()) {
      if (predicate(d)) return d;
    }
    return await new Promise<SquirewrightDownloadRecord>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.downloadWaiters.delete(check);
        reject(new Error(`download_timeout: no matching download within ${timeoutMs}ms`));
      }, timeoutMs);
      const check = (): void => {
        for (const d of this.downloads.values()) {
          if (predicate(d)) {
            clearTimeout(timer);
            this.downloadWaiters.delete(check);
            resolve(d);
            return;
          }
        }
      };
      this.downloadWaiters.add(check);
    });
  }

  registerCardValueOutputMask(card: CardMaskRegistration): void {
    this.cardMask.register(card);
  }

  bindCeremonyGate(gate: CeremonyGate): () => void {
    // Reference-count bindings on a shared driver so closing one sibling
    // session never detaches the card-mask listener while another session on
    // the same Chrome cell is still alive.
    if (this.ceremonyGate !== gate) {
      this.unbindCeremonyGateFn?.();
      this.ceremonyGateTokens.clear();
      this.ceremonyGate = gate;
      const unsubscribe = gate.onCardMaskRegistered((card) => {
        this.registerCardValueOutputMask(card);
      });
      this.unbindCeremonyGateFn = () => {
        unsubscribe();
        this.ceremonyGate = null;
        this.unbindCeremonyGateFn = null;
        this.ceremonyGateTokens.clear();
      };
    }
    const token = Symbol("ceremony-gate-binding");
    this.ceremonyGateTokens.add(token);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.ceremonyGateTokens.delete(token);
      if (this.ceremonyGateTokens.size === 0) {
        this.unbindCeremonyGateFn?.();
      }
    };
  }

  private assertNotCeremonySilenced(surface: string): void {
    if (this.ceremonyGate?.isCeremonyActive() === true) {
      throw new BrokerRefusal(
        "ceremony_active",
        `${surface} is silenced during an active ceremony`,
      );
    }
  }

  private async initialize(): Promise<void> {
    this.installCdpEventHandlers();

    if (this.launcher.transportKind === "pipe" || !this.ownsDownloadDir) {
      await this.client
        .send("Browser.setDownloadBehavior", {
          behavior: "allowAndName",
          downloadPath: this.downloadDir,
          eventsEnabled: true,
        })
        .then(() => {
          this.configuredDownloadBehavior = true;
        })
        .catch(() => undefined);
    }
    // On remote/joined WebSocket connections (`ownsDownloadDir === true`),
    // NEVER call `Browser.setDownloadBehavior` — calling even `behavior: "default"`
    // would overwrite the host browser's preconfigured download directory.
    // Owned tabs automatically emit `Page.downloadWillBegin` / `Page.downloadProgress`
    // via `Page.enable`, preserving the host download policy intact.

    await this.client.send("Target.setDiscoverTargets", { discover: true }).catch(() => undefined);

    if (this.attachOnlyOwned) {
      // Joining a running legacy Chrome: NEVER enable browser-level auto-attach
      // and NEVER touch pre-existing legacy tabs (leaves their file-chooser
      // behavior and CDP state completely intact).
      return;
    }

    await this.client.enableFlatAutoAttach();

    const targetsRes = await this.client.send<{
      targetInfos: Array<{
        targetId: string;
        type: string;
        title?: string;
        url?: string;
        browserContextId?: string;
        openerId?: string;
      }>;
    }>("Target.getTargets");

    const existingPages = targetsRes.targetInfos.filter((t) => t.type === "page");
    if (existingPages.length === 0) {
      const created = await this.client.send<{ targetId: string }>("Target.createTarget", {
        url: "about:blank",
      });
      await this.attachPageTarget(created.targetId, null, null, "about:blank", "");
    } else {
      const first = existingPages[0]!;
      await this.attachPageTarget(
        first.targetId,
        first.browserContextId ?? null,
        first.openerId ?? null,
        first.url ?? "about:blank",
        first.title ?? "",
      );
    }
  }

  private installCdpEventHandlers(): void {
    this.unsubscribers.push(
      this.client.onEvent("Target.attachedToTarget", (params, parentSessionId) => {
        const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
        const waitingForDebugger = params.waitingForDebugger === true;
        const info = params.targetInfo as
          | {
              targetId?: string;
              type?: string;
              url?: string;
              title?: string;
              browserContextId?: string;
              openerId?: string;
            }
          | undefined;
        if (sessionId === undefined || info?.targetId === undefined) return;

        const resumeWaitingTarget = (sid: string): void => {
          if (!waitingForDebugger) return;
          void this.client
            .send("Runtime.runIfWaitingForDebugger", undefined, {
              sessionId: sid,
              timeoutMs: 2_000,
            })
            .catch(() => undefined);
        };

        if (info.type === "page") {
          if (this.attachOnlyOwned) {
            const isOwned = this.ownedTargetIds.has(info.targetId);
            const isOwnedPopup =
              info.openerId !== undefined && this.ownedTargetIds.has(info.openerId);
            if (!isOwned && !isOwnedPopup) {
              // Unowned legacy tab: resume if paused by browser-level auto-attach, then detach.
              void (async () => {
                if (waitingForDebugger) {
                  await this.client
                    .send("Runtime.runIfWaitingForDebugger", undefined, {
                      sessionId,
                      timeoutMs: 2_000,
                    })
                    .catch(() => undefined);
                }
                await this.client
                  .send("Target.detachFromTarget", { sessionId }, { timeoutMs: 2_000 })
                  .catch(() => undefined);
              })();
              return;
            }
            if (isOwnedPopup) {
              this.ownedTargetIds.add(info.targetId);
              this.createdTargetIds.add(info.targetId);
            }
          }
          const existingPage = this.pageByTargetId.get(info.targetId);
          if (existingPage !== undefined) {
            if (waitingForDebugger) {
              void (async () => {
                try {
                  await existingPage.readyPromise;
                  if (!existingPage.closed) {
                    await this.client
                      .send("Runtime.runIfWaitingForDebugger", undefined, {
                        sessionId,
                        timeoutMs: 2_000,
                      })
                      .catch(() => undefined);
                  }
                } catch {
                  // Fail closed: existing scoped page failed interception setup; do not resume.
                }
              })();
            }
            return;
          }
          void this.registerAttachedPageSession(
            info.targetId,
            sessionId,
            info.browserContextId ?? null,
            info.openerId ?? null,
            info.url ?? "about:blank",
            info.title ?? "",
          ).catch(() => undefined);
          return;
        }

        if (info.type === "iframe") {
          const parentPage =
            parentSessionId !== undefined
              ? (this.pageBySessionId.get(parentSessionId) ??
                this.oopifParentPage.get(parentSessionId))
              : undefined;
          if (parentPage !== undefined) {
            void this.registerAttachedOopifSession(parentPage, sessionId, info.targetId).catch(
              () => undefined,
            );
            return;
          }
          const closingPolicy =
            parentSessionId !== undefined
              ? this.sessionCookiePolicy.get(parentSessionId)
              : undefined;
          if (closingPolicy !== undefined) {
            // Parent page is closing while scoped: never resume child unscoped.
            const parentTargetId =
              parentSessionId !== undefined
                ? this.targetIdBySessionId.get(parentSessionId)
                : undefined;
            this.recordScopedSession(parentTargetId, sessionId, closingPolicy);
            void (async () => {
              try {
                await this.armCookieOriginInterceptionForSession(sessionId, closingPolicy);
                await this.client
                  .send("Runtime.runIfWaitingForDebugger", undefined, {
                    sessionId,
                    timeoutMs: 2_000,
                  })
                  .catch(() => undefined);
              } catch {
                // Leave paused / closed; do not resume unscoped.
              }
            })();
            return;
          }
          resumeWaitingTarget(sessionId);
          return;
        }

        const parentPolicy =
          parentSessionId !== undefined ? this.sessionCookiePolicy.get(parentSessionId) : undefined;
        if (parentPolicy !== undefined) {
          // Dedicated/shared worker attached under a scoped target: arm Fetch before resuming.
          const parentTargetId =
            parentSessionId !== undefined
              ? this.targetIdBySessionId.get(parentSessionId)
              : undefined;
          this.recordScopedSession(parentTargetId, sessionId, parentPolicy);
          const parentPage =
            parentSessionId !== undefined
              ? (this.pageBySessionId.get(parentSessionId) ??
                this.oopifParentPage.get(parentSessionId))
              : undefined;
          void (async () => {
            try {
              await this.client.send(
                "Fetch.enable",
                {
                  patterns: [{ urlPattern: "*", requestStage: "Request" }],
                  handleAuthRequests: this.hasProxyAuth(),
                },
                { sessionId, timeoutMs: 3_000 },
              );
              if (waitingForDebugger) {
                await this.client
                  .send("Runtime.runIfWaitingForDebugger", undefined, {
                    sessionId,
                    timeoutMs: 2_000,
                  })
                  .catch(() => undefined);
              }
            } catch {
              if (parentPage !== undefined) {
                await this.failClosedScopedPage(parentPage, [sessionId]).catch(() => undefined);
              }
              // Otherwise keep sessionCookiePolicy armed until detached/closed.
            }
          })();
          return;
        }

        resumeWaitingTarget(sessionId);
      }),
    );

    this.unsubscribers.push(
      this.client.onEvent("Target.detachedFromTarget", (params) => {
        const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
        if (sessionId === undefined) return;
        this.sessionCookiePolicy.delete(sessionId);
        const ownerTargetId = this.targetIdBySessionId.get(sessionId);
        if (ownerTargetId !== undefined) {
          this.sessionsByTargetId.get(ownerTargetId)?.delete(sessionId);
          this.targetIdBySessionId.delete(sessionId);
        }

        const page = this.pageBySessionId.get(sessionId);
        if (page !== undefined) {
          this.markPageClosed(page);
          return;
        }

        const ownerPage = this.oopifParentPage.get(sessionId);
        if (ownerPage !== undefined) {
          this.oopifParentPage.delete(sessionId);
          ownerPage.childSessions.delete(sessionId);
          for (const frame of ownerPage.frames.values()) {
            if (frame.cdpSessionId === sessionId) {
              frame.detached = true;
              frame.frameDocGen = asDocumentGeneration(frame.frameDocGen + 1);
            }
          }
        }
      }),
    );

    this.unsubscribers.push(
      this.client.onEvent("Target.targetCreated", (params) => {
        if (!this.attachOnlyOwned) return;
        const info = params.targetInfo as
          | {
              targetId?: string;
              type?: string;
              url?: string;
              title?: string;
              browserContextId?: string;
              openerId?: string;
            }
          | undefined;
        if (
          info?.type === "page" &&
          info.targetId !== undefined &&
          info.openerId !== undefined &&
          this.ownedTargetIds.has(info.openerId) &&
          !this.ownedTargetIds.has(info.targetId)
        ) {
          this.ownedTargetIds.add(info.targetId);
          this.createdTargetIds.add(info.targetId);
          void this.attachPageTarget(
            info.targetId,
            info.browserContextId ?? null,
            info.openerId,
            info.url ?? "about:blank",
            info.title ?? "",
          ).catch(() => undefined);
        }
      }),
    );

    this.unsubscribers.push(
      this.client.onEvent("Target.targetDestroyed", (params) => {
        const targetId = typeof params.targetId === "string" ? params.targetId : undefined;
        if (targetId === undefined) return;
        const page = this.pageByTargetId.get(targetId);
        if (page !== undefined) {
          this.markPageClosed(page);
        }
        this.clearConfirmedClosedTarget(targetId);
      }),
    );

    this.unsubscribers.push(
      this.client.onClose(() => {
        this.sessionCookiePolicy.clear();
        this.targetCookiePolicy.clear();
        this.sessionsByTargetId.clear();
        this.targetIdBySessionId.clear();
      }),
    );

    this.unsubscribers.push(
      this.client.onEvent("Target.targetInfoChanged", (params) => {
        const info = params.targetInfo as
          | { targetId?: string; url?: string; title?: string }
          | undefined;
        if (info?.targetId === undefined) return;
        const page = this.pageByTargetId.get(info.targetId);
        if (page !== undefined && !page.closed) {
          if (typeof info.title === "string") page.title = info.title;
          if (typeof info.url === "string" && !isUncommittedOrBlankUrl(info.url)) {
            if (isUncommittedOrBlankUrl(page.url)) {
              page.url = info.url;
              page.origin = safeOriginFromUrl(info.url);
            }
            if (page.pendingWindowOpenResolution) {
              this.correlatePendingWindowOpen(page, info.url);
            }
            this.updatePageUrlForLineage(page);
          }
        }
      }),
    );

    this.unsubscribers.push(
      this.client.onEvent("Page.windowOpen", (params, sessionId) => {
        if (sessionId === undefined) return;
        const openerPage =
          this.pageBySessionId.get(sessionId) ?? this.oopifParentPage.get(sessionId);
        if (openerPage === undefined || openerPage.closed) return;
        const url = typeof params.url === "string" ? params.url : "";
        const windowName = typeof params.windowName === "string" ? params.windowName : "";
        const userGesture = params.userGesture === true;
        let actionId: string | null = null;
        if (userGesture) {
          for (const scope of this.activeLineageScopes) {
            if (scope.openerPageId === openerPage.pageId && scope.acceptWindowOpen) {
              actionId = scope.actionId;
              break;
            }
          }
        }
        const now = Date.now();
        this.windowOpenSeq += 1;
        const seq = this.windowOpenSeq;
        const queue = (this.pendingWindowOpensByOpener.get(openerPage.pageId) ?? []).filter(
          (entry) => now - entry.ts < 5_000,
        );
        queue.push({ url, windowName, userGesture, actionId, seq, ts: now });
        if (queue.length > 32) queue.splice(0, queue.length - 32);
        this.pendingWindowOpensByOpener.set(openerPage.pageId, queue);
        // If Chrome delivered Target.attachedToTarget / Target.targetInfoChanged (and even
        // Target.targetDestroyed for a fast-closing callback popup) on the browser session
        // slightly before this opener-session Page.windowOpen event, correlate that unique
        // waiting popup now (still strictly bound to opener, URL, window, and attachedActionIds).
        if (userGesture && actionId !== null && !isUncommittedOrBlankUrl(url)) {
          this.prunePendingClosedPopupCandidates(now);
          const candidateById = new Map<OpaquePageId, InternalPageState>();
          for (const p of this.pages.values()) {
            if (!p.closed) candidateById.set(p.pageId, p);
          }
          for (const p of this.pendingClosedPopupCandidates.values()) {
            candidateById.set(p.pageId, p);
          }
          const waiting = [...candidateById.values()].filter(
            (p) =>
              p.openerPageId === openerPage.pageId &&
              p.pendingWindowOpenResolution &&
              p.pendingWindowOpenUrl === url &&
              p.attachedActionIds.has(actionId) &&
              now - p.createdAt <= 1_500,
          );
          if (waiting.length === 1) {
            this.correlatePendingWindowOpen(waiting[0]!, url);
          }
        }
      }),
    );

    this.unsubscribers.push(
      this.client.onEvent("Page.frameAttached", (params, sessionId) => {
        if (sessionId === undefined) return;
        const page = this.pageBySessionId.get(sessionId) ?? this.oopifParentPage.get(sessionId);
        if (page === undefined || page.closed) return;
        const cdpFrameId = typeof params.frameId === "string" ? params.frameId : undefined;
        const parentFrameId =
          typeof params.parentFrameId === "string" ? params.parentFrameId : null;
        if (cdpFrameId === undefined) return;
        this.upsertFrame(page, cdpFrameId, parentFrameId, sessionId, "", false);
      }),
    );

    this.unsubscribers.push(
      this.client.onEvent("Page.frameNavigated", (params, sessionId) => {
        if (sessionId === undefined) return;
        const page = this.pageBySessionId.get(sessionId) ?? this.oopifParentPage.get(sessionId);
        if (page === undefined || page.closed) return;
        const frameInfo = params.frame as
          | { id?: string; parentId?: string; url?: string; urlFragment?: string }
          | undefined;
        if (frameInfo?.id === undefined) return;
        const fullUrl = `${frameInfo.url ?? ""}${frameInfo.urlFragment ?? ""}`;
        const existing = page.frames.get(frameInfo.id);
        const parentId = frameInfo.parentId ?? existing?.parentCdpFrameId ?? null;
        this.upsertFrame(page, frameInfo.id, parentId, sessionId, fullUrl, true);

        if (
          frameInfo.id === page.mainCdpFrameId ||
          (parentId === null && sessionId === page.cdpSessionId)
        ) {
          page.mainCdpFrameId = frameInfo.id;
          page.url = fullUrl;
          page.origin = safeOriginFromUrl(fullUrl);
          if (page.pendingWindowOpenResolution && !isUncommittedOrBlankUrl(fullUrl)) {
            this.correlatePendingWindowOpen(page, fullUrl);
          }
          this.bumpPageDocGen(page);
          this.recordPageNavigatedForLineage(page);
          this.notifyPageLifecycle({
            kind: "navigated",
            pageId: page.pageId,
            cdpSessionId: page.cdpSessionId,
            url: page.url,
            origin: page.origin,
          });
        }
      }),
    );

    this.unsubscribers.push(
      this.client.onEvent("Page.navigatedWithinDocument", (params, sessionId) => {
        if (sessionId === undefined) return;
        const page = this.pageBySessionId.get(sessionId) ?? this.oopifParentPage.get(sessionId);
        if (page === undefined || page.closed) return;
        const frameId = typeof params.frameId === "string" ? params.frameId : undefined;
        const url = typeof params.url === "string" ? params.url : undefined;
        if (frameId === undefined || url === undefined) return;
        const frame = page.frames.get(frameId);
        if (frame !== undefined) {
          frame.url = url;
          frame.origin = safeOriginFromUrl(url);
        }
        if (frameId === page.mainCdpFrameId) {
          page.url = url;
          page.origin = safeOriginFromUrl(url);
          this.notifyPageLifecycle({
            kind: "navigated",
            pageId: page.pageId,
            cdpSessionId: page.cdpSessionId,
            url: page.url,
            origin: page.origin,
          });
        }
      }),
    );

    this.unsubscribers.push(
      this.client.onEvent("Page.frameDetached", (params, sessionId) => {
        if (sessionId === undefined) return;
        const page = this.pageBySessionId.get(sessionId) ?? this.oopifParentPage.get(sessionId);
        if (page === undefined) return;
        const frameId = typeof params.frameId === "string" ? params.frameId : undefined;
        const reason = typeof params.reason === "string" ? params.reason : "remove";
        if (frameId === undefined) return;
        const frame = page.frames.get(frameId);
        if (frame === undefined) return;
        if (reason === "swap") {
          // Cross-process swap: bump docGen so any pre-swap pinned frame handle is rejected,
          // while allowing the incoming OOPIF session to bind cleanly under the same frameId.
          frame.frameDocGen = asDocumentGeneration(frame.frameDocGen + 1);
          return;
        }
        frame.detached = true;
        frame.frameDocGen = asDocumentGeneration(frame.frameDocGen + 1);
        if (frame.parentCdpFrameId !== null) {
          const parent = page.frames.get(frame.parentCdpFrameId);
          if (parent !== undefined) {
            parent.childOrder = parent.childOrder.filter((id) => id !== frameId);
          }
        }
        page.frames.delete(frameId);
      }),
    );

    this.unsubscribers.push(
      this.client.onEvent("Page.javascriptDialogOpening", (params, sessionId) => {
        if (sessionId === undefined) return;
        const page = this.pageBySessionId.get(sessionId) ?? this.oopifParentPage.get(sessionId);
        if (page === undefined) return;
        // Never auto-dismiss native dialogs: record as pending and interrupt any
        // waiting action so the caller can explicitly accept or dismiss without
        // hanging or silently cancelling legitimate confirmations.
        const id = randomUUID();
        const record: SquirewrightDialogRecord = {
          id,
          pageId: page.pageId,
          type: typeof params.type === "string" ? params.type : "alert",
          message: typeof params.message === "string" ? params.message : "",
          url: typeof params.url === "string" ? params.url : page.url,
          ...(typeof params.defaultPrompt === "string"
            ? { defaultPrompt: params.defaultPrompt }
            : {}),
          status: "pending",
          timestamp: Date.now(),
        };
        this.dialogHistory.push(record);
        this.pendingDialogsById.set(id, { record, page });
        page.dialogRevision += 1;
        for (const wake of [...page.dialogWaiters]) wake();
        this.notifyDialogsChanged(page.pageId);
      }),
    );

    this.unsubscribers.push(
      this.client.onEvent("Page.javascriptDialogClosed", (params, sessionId) => {
        if (sessionId === undefined) return;
        const page = this.pageBySessionId.get(sessionId) ?? this.oopifParentPage.get(sessionId);
        if (page === undefined) return;
        const accepted = params.result === true;
        for (const [id, entry] of [...this.pendingDialogsById]) {
          if (entry.page.pageId === page.pageId) {
            this.pendingDialogsById.delete(id);
            entry.record.status = accepted ? "accepted" : "dismissed";
          }
        }
        page.dialogRevision += 1;
        for (const wake of [...page.dialogWaiters]) wake();
        this.notifyDialogsChanged(page.pageId);
      }),
    );

    this.unsubscribers.push(
      this.client.onEvent("Page.fileChooserOpened", (params, sessionId) => {
        if (sessionId === undefined) return;
        const page = this.pageBySessionId.get(sessionId) ?? this.oopifParentPage.get(sessionId);
        if (page === undefined) return;
        const frameId = typeof params.frameId === "string" ? params.frameId : page.mainCdpFrameId;
        const mode = typeof params.mode === "string" ? params.mode : "selectSingle";
        const backendNodeId =
          typeof params.backendNodeId === "number" ? params.backendNodeId : undefined;
        const queuedFiles = this.nextFileChooserFiles;
        this.nextFileChooserFiles = null;

        this.fileChooserHistory.push({
          pageId: page.pageId,
          frameId,
          mode,
          ...(backendNodeId !== undefined ? { backendNodeId } : {}),
          handledFiles: queuedFiles,
          timestamp: Date.now(),
        });

        // If files were queued, supply them via DOM.setFileInputFiles; otherwise
        // notify any live-share viewer listener so the human can upload or dismiss
        // cleanly (zero OS modal).
        if (queuedFiles !== null && backendNodeId !== undefined) {
          void this.client
            .send(
              "DOM.setFileInputFiles",
              { backendNodeId, files: queuedFiles },
              { sessionId, timeoutMs: 3_000 },
            )
            .catch(() => undefined);
        } else if (queuedFiles === null && this.fileChooserListeners.size > 0) {
          const event: SquirewrightFileChooserEvent = {
            pageId: page.pageId,
            cdpSessionId: sessionId,
            frameId,
            mode,
            ...(backendNodeId !== undefined ? { backendNodeId } : {}),
          };
          for (const listener of [...this.fileChooserListeners]) {
            try {
              listener(event);
            } catch {
              // Never allow listener errors to disrupt driver event flow.
            }
          }
        }
      }),
    );

    this.unsubscribers.push(
      this.client.onEvent("Fetch.authRequired", (params, sessionId) => {
        const requestId = typeof params.requestId === "string" ? params.requestId : undefined;
        if (requestId === undefined || sessionId === undefined) return;
        const authChallenge = params.authChallenge as
          | { source?: unknown; origin?: unknown; scheme?: unknown; realm?: unknown }
          | undefined;
        const isServerChallenge = authChallenge?.source === "Server";
        if (isServerChallenge && !this.cancelServerAuthSessions.has(sessionId)) {
          const handler = this.liveShareAuthHandlers.get(sessionId);
          if (handler !== undefined) {
            const page = this.pageBySessionId.get(sessionId) ?? this.oopifParentPage.get(sessionId);
            const reqObj = params.request as { url?: unknown } | undefined;
            const handled = handler({
              requestId,
              frameId: typeof params.frameId === "string" ? params.frameId : "",
              cdpSessionId: sessionId,
              pageId: page?.pageId ?? null,
              origin: typeof authChallenge?.origin === "string" ? authChallenge.origin : "",
              scheme: typeof authChallenge?.scheme === "string" ? authChallenge.scheme : "Basic",
              realm: typeof authChallenge?.realm === "string" ? authChallenge.realm : "",
              url: typeof reqObj?.url === "string" ? reqObj.url : "",
            });
            if (handled) return;
          }
        }
        const proxy = this.launcher.proxy;
        const authChallengeResponse =
          isServerChallenge && this.cancelServerAuthSessions.has(sessionId)
            ? { response: "CancelAuth" }
            : !isServerChallenge && proxy?.username !== undefined
              ? {
                  response: "ProvideCredentials",
                  username: proxy.username,
                  password: proxy.password ?? "",
                }
              : { response: "Default" };
        void this.client
          .send(
            "Fetch.continueWithAuth",
            { requestId, authChallengeResponse },
            { sessionId, timeoutMs: 3_000 },
          )
          .catch(() => undefined);
      }),
    );

    this.unsubscribers.push(
      this.client.onEvent("Fetch.requestPaused", (params, sessionId) => {
        const requestId = typeof params.requestId === "string" ? params.requestId : undefined;
        if (requestId === undefined || sessionId === undefined) return;
        const page = this.pageBySessionId.get(sessionId) ?? this.oopifParentPage.get(sessionId);
        const allowedOrigins =
          this.sessionCookiePolicy.get(sessionId) ?? page?.allowedCookieOrigins ?? null;
        if (allowedOrigins !== null) {
          const reqObj = params.request as
            | { url?: unknown; headers?: Record<string, unknown> }
            | undefined;
          const requestUrl = typeof reqObj?.url === "string" ? reqObj.url : "";
          let stripCookies = false;
          if (requestUrl.length > 0) {
            try {
              const parsedUrl = new URL(requestUrl);
              if (parsedUrl.protocol === "http:" || parsedUrl.protocol === "https:") {
                stripCookies = !allowedOrigins.has(parsedUrl.origin.toLowerCase());
              }
            } catch {
              stripCookies = false;
            }
          }
          if (stripCookies) {
            const headers: Array<{ name: string; value: string }> = [];
            const rawHeaders = reqObj?.headers;
            if (rawHeaders !== undefined && rawHeaders !== null && typeof rawHeaders === "object") {
              for (const [name, value] of Object.entries(rawHeaders)) {
                if (name.toLowerCase() === "cookie") continue;
                if (value === undefined || value === null) continue;
                headers.push({ name, value: String(value) });
              }
            }
            // Explicitly set an empty `Cookie` header so Chromium's network stack
            // never attaches ambient cookies from Chrome's CookieStore on disallowed origins.
            headers.push({ name: "Cookie", value: "" });
            void this.client
              .send(
                "Fetch.continueRequest",
                { requestId, headers },
                { sessionId, timeoutMs: 3_000 },
              )
              .catch(() => undefined);
            return;
          }
        }
        // Zero HTML/CSP rewriting: continue unmodified on allowed origins or unscoped sessions.
        void this.client
          .send("Fetch.continueRequest", { requestId }, { sessionId, timeoutMs: 3_000 })
          .catch(() => undefined);
      }),
    );

    const isOwnedDownloadSource = (
      frameId: string | undefined,
      sessionId: string | undefined,
    ): boolean => {
      if (sessionId !== undefined) {
        return this.pageBySessionId.has(sessionId) || this.oopifParentPage.has(sessionId);
      }
      if (frameId !== undefined) {
        for (const page of this.pages.values()) {
          if (!page.closed && (page.mainCdpFrameId === frameId || page.frames.has(frameId))) {
            return true;
          }
        }
        return false;
      }
      return !this.attachOnlyOwned;
    };

    const handleDownloadWillBegin = (params: Record<string, unknown>, sessionId?: string): void => {
      const guid = typeof params.guid === "string" ? params.guid : undefined;
      if (guid === undefined) return;
      const frameId = typeof params.frameId === "string" ? params.frameId : undefined;
      if (!isOwnedDownloadSource(frameId, sessionId)) return;
      if (this.downloads.has(guid)) return;
      const suggestedFilename =
        typeof params.suggestedFilename === "string" ? params.suggestedFilename : "download";
      const record: SquirewrightDownloadRecord = {
        guid,
        url: typeof params.url === "string" ? params.url : "",
        suggestedFilename,
        state: "inProgress",
        receivedBytes: 0,
        totalBytes: 0,
        startedAt: Date.now(),
      };
      this.downloads.set(guid, record);
      for (const notify of [...this.downloadWaiters]) notify();
    };

    const handleDownloadProgress = (params: Record<string, unknown>): void => {
      const guid = typeof params.guid === "string" ? params.guid : undefined;
      if (guid === undefined) return;
      const record = this.downloads.get(guid);
      if (record === undefined) return;
      if (typeof params.receivedBytes === "number") record.receivedBytes = params.receivedBytes;
      if (typeof params.totalBytes === "number") record.totalBytes = params.totalBytes;
      if (typeof params.filePath === "string" && params.filePath.length > 0) {
        record.filePath = params.filePath;
      }
      if (
        params.state === "inProgress" ||
        params.state === "completed" ||
        params.state === "canceled"
      ) {
        record.state = params.state;
        if (params.state === "completed" || params.state === "canceled") {
          record.completedAt = Date.now();
          if (
            params.state === "completed" &&
            record.filePath === undefined &&
            this.configuredDownloadBehavior
          ) {
            const candidate = join(this.downloadDir, guid);
            if (existsSync(candidate)) {
              record.filePath = candidate;
            }
          }
        }
      }
      for (const notify of [...this.downloadWaiters]) notify();
    };

    this.unsubscribers.push(
      this.client.onEvent("Browser.downloadWillBegin", (params, sessionId) => {
        handleDownloadWillBegin(params, sessionId);
      }),
    );

    this.unsubscribers.push(
      this.client.onEvent("Page.downloadWillBegin", (params, sessionId) => {
        handleDownloadWillBegin(params, sessionId);
      }),
    );

    this.unsubscribers.push(
      this.client.onEvent("Browser.downloadProgress", (params) => {
        handleDownloadProgress(params);
      }),
    );

    this.unsubscribers.push(
      this.client.onEvent("Page.downloadProgress", (params) => {
        handleDownloadProgress(params);
      }),
    );
  }

  private bumpPageDocGen(page: InternalPageState): void {
    page.docGen = asDocumentGeneration(page.docGen + 1);
    for (const [dialogId, entry] of this.pendingDialogsById) {
      if (entry.page.pageId === page.pageId) {
        this.pendingDialogsById.delete(dialogId);
      }
    }
    for (const [ref, entry] of this.targetRefs) {
      if (entry.pageId === page.pageId) {
        this.targetRefs.delete(ref);
      }
    }
  }

  private prunePendingClosedPopupCandidates(now = Date.now()): void {
    const POPUP_CORRELATION_WINDOW_MS = 1_500;
    for (const [pageId, candidate] of this.pendingClosedPopupCandidates) {
      if (
        !candidate.pendingWindowOpenResolution ||
        now - candidate.createdAt > POPUP_CORRELATION_WINDOW_MS
      ) {
        this.pendingClosedPopupCandidates.delete(pageId);
      }
    }
  }

  private markPageClosed(page: InternalPageState): void {
    if (page.closed) return;
    page.closed = true;
    this.recordPageClosedForLineage(page);
    const now = Date.now();
    this.prunePendingClosedPopupCandidates(now);
    if (
      page.pendingWindowOpenResolution &&
      page.openerPageId !== null &&
      now - page.createdAt <= 1_500
    ) {
      this.pendingClosedPopupCandidates.set(page.pageId, page);
      if (this.pendingClosedPopupCandidates.size > 64) {
        const oldest = this.pendingClosedPopupCandidates.keys().next().value;
        if (oldest !== undefined) this.pendingClosedPopupCandidates.delete(oldest);
      }
    }
    this.pages.delete(page.pageId);
    this.pageByTargetId.delete(page.targetId);
    this.pageBySessionId.delete(page.cdpSessionId);
    for (const childSessionId of page.childSessions) {
      this.oopifParentPage.delete(childSessionId);
    }
    page.childSessions.clear();
    for (const [dialogId, entry] of this.pendingDialogsById) {
      if (entry.page.pageId === page.pageId) {
        this.pendingDialogsById.delete(dialogId);
      }
    }
    for (const [ref, entry] of this.targetRefs) {
      if (entry.pageId === page.pageId) {
        this.targetRefs.delete(ref);
      }
    }
    if (this.activePageId === page.pageId) {
      const next = [...this.pages.values()].find((p) => !p.closed);
      this.activePageId = next?.pageId ?? null;
    }
    this.notifyPageLifecycle({
      kind: "closed",
      pageId: page.pageId,
      openerPageId: page.openerPageId,
      cdpSessionId: page.cdpSessionId,
    });
  }

  private upsertFrame(
    page: InternalPageState,
    cdpFrameId: string,
    parentCdpFrameId: string | null,
    cdpSessionId: string,
    url: string,
    bumpGen: boolean,
  ): InternalFrameState {
    const existing = page.frames.get(cdpFrameId);
    const origin = safeOriginFromUrl(url);
    if (existing !== undefined) {
      const resolvedParent = parentCdpFrameId ?? existing.parentCdpFrameId;
      existing.parentCdpFrameId = resolvedParent;
      existing.cdpSessionId = cdpSessionId;
      if (url.length > 0 || existing.url.length === 0) {
        existing.url = url;
        existing.origin = origin;
      }
      existing.detached = false;
      if (bumpGen) {
        existing.frameDocGen = asDocumentGeneration(existing.frameDocGen + 1);
      }
      if (resolvedParent !== null) {
        const parent = page.frames.get(resolvedParent);
        if (parent !== undefined && !parent.childOrder.includes(cdpFrameId)) {
          parent.childOrder.push(cdpFrameId);
        }
      }
      return existing;
    }

    const created: InternalFrameState = {
      cdpFrameId,
      frameId: `frame_${randomUUID()}`,
      parentCdpFrameId,
      cdpSessionId,
      url,
      origin,
      frameDocGen: asDocumentGeneration(1),
      childOrder: [],
      detached: false,
    };
    page.frames.set(cdpFrameId, created);
    if (parentCdpFrameId !== null) {
      const parent = page.frames.get(parentCdpFrameId);
      if (parent !== undefined && !parent.childOrder.includes(cdpFrameId)) {
        parent.childOrder.push(cdpFrameId);
      }
    }
    return created;
  }

  private syncFrameTree(
    page: InternalPageState,
    tree: CdpFrameTree,
    cdpSessionId: string,
    fallbackParentId: string | null,
  ): void {
    const parentId = tree.frame.parentId ?? fallbackParentId;
    this.upsertFrame(page, tree.frame.id, parentId, cdpSessionId, tree.frame.url, false);
    for (const child of tree.childFrames ?? []) {
      this.syncFrameTree(page, child, cdpSessionId, tree.frame.id);
    }
  }

  private async attachPageTarget(
    targetId: string,
    browserContextId: string | null,
    openerTargetId: string | null,
    initialUrl: string,
    initialTitle: string,
    contextIdOverride?: OpaqueContextId,
  ): Promise<InternalPageState> {
    const existing = this.pageByTargetId.get(targetId);
    if (existing !== undefined && !existing.closed) {
      if (existing.readyPromise !== undefined) await existing.readyPromise;
      return existing;
    }

    const attachRes = await this.client.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId,
      flatten: true,
    });
    return await this.registerAttachedPageSession(
      targetId,
      attachRes.sessionId,
      browserContextId,
      openerTargetId,
      initialUrl,
      initialTitle,
      contextIdOverride,
    );
  }

  private async registerAttachedPageSession(
    targetId: string,
    sessionId: string,
    browserContextId: string | null,
    openerTargetId: string | null,
    initialUrl: string,
    initialTitle: string,
    contextIdOverride?: OpaqueContextId,
  ): Promise<InternalPageState> {
    const existing = this.pageByTargetId.get(targetId);
    if (existing !== undefined && !existing.closed) {
      if (existing.readyPromise !== undefined) await existing.readyPromise;
      return existing;
    }

    const contextId =
      contextIdOverride ??
      (browserContextId !== null
        ? this.contextIdByBrowserContext.get(browserContextId)
        : undefined) ??
      (openerTargetId !== null ? this.pageByTargetId.get(openerTargetId)?.contextId : undefined) ??
      this.defaultContextId;

    const openerPage =
      openerTargetId !== null ? this.pageByTargetId.get(openerTargetId) : undefined;
    const openerPageId = openerPage?.pageId ?? null;
    // Snapshot the opener's active lineage action IDs and event sequence at target
    // attachment time so deferred URL resolution can ONLY correlate with an action
    // that was actually active when this popup attached (never a later click).
    const attachedActionIds = new Set<string>();
    if (openerPageId !== null) {
      for (const scope of this.activeLineageScopes) {
        if (scope.openerPageId === openerPageId && scope.acceptWindowOpen) {
          attachedActionIds.add(scope.actionId);
        }
      }
    }
    const attachedWindowOpenSeq = this.windowOpenSeq;

    const pageId = asOpaquePageId(`page_${randomUUID()}`);
    const page: InternalPageState = {
      pageId,
      contextId,
      browserContextId,
      targetId,
      cdpSessionId: sessionId,
      docGen: asDocumentGeneration(1),
      url: initialUrl,
      origin: safeOriginFromUrl(initialUrl),
      title: initialTitle,
      closed: false,
      openerTargetId,
      openerPageId,
      windowName: null,
      triggeringActionId: null,
      pendingWindowOpenResolution: openerPageId !== null,
      pendingWindowOpenUrl: null,
      createdAt: Date.now(),
      attachedActionIds,
      attachedWindowOpenSeq,
      pointer: { x: 24, y: 24 },
      mainCdpFrameId: "",
      frames: new Map(),
      childSessions: new Set(),
      dialogRevision: 0,
      dialogWaiters: new Set(),
      allowedCookieOrigins:
        this.targetCookiePolicy.get(targetId) ??
        openerPage?.allowedCookieOrigins ??
        (openerTargetId !== null ? (this.targetCookiePolicy.get(openerTargetId) ?? null) : null),
    };

    if (page.allowedCookieOrigins !== null) {
      this.targetCookiePolicy.set(targetId, page.allowedCookieOrigins);
      this.recordScopedSession(targetId, sessionId, page.allowedCookieOrigins);
    }

    this.pages.set(pageId, page);
    this.pageByTargetId.set(targetId, page);
    this.pageBySessionId.set(sessionId, page);
    // Strict zero-guess correlation: only correlate when we observe an actual non-blank URL
    // matching a unique queued `Page.windowOpen` event within the popup's creation window.
    // Blank targets are retained immediately as unattributed lifecycle events so they are
    // visible even if they never navigate, and cannot steal a later click's queued event.
    if (page.pendingWindowOpenResolution) {
      if (!isUncommittedOrBlankUrl(initialUrl)) {
        this.correlatePendingWindowOpen(page, initialUrl);
      } else {
        this.retainLifecycleOpened(this.toLineageEntry(page));
      }
    }
    if (this.activePageId === null) {
      this.activePageId = pageId;
    }
    this.notifyPageLifecycle({
      kind: "created",
      pageId,
      openerPageId,
      cdpSessionId: sessionId,
      url: page.url,
      origin: page.origin,
    });

    const ready = (async (): Promise<void> => {
      // Enable safe domains ONLY (NEVER Runtime.enable / Console.enable).
      // When `allowedCookieOrigins` is active on this page, arm Fetch.enable
      // AND paused child auto-attach BEFORE Runtime.runIfWaitingForDebugger,
      // and fail closed (close the target without resuming) if arming fails.
      const isScoped = page.allowedCookieOrigins !== null;
      const setupCalls: Array<Promise<unknown>> = [
        this.client.send("Page.enable", undefined, { sessionId }),
        this.client.send("DOM.enable", undefined, { sessionId }),
        this.client.send("Accessibility.enable", undefined, { sessionId }).catch(() => undefined),
        this.client
          .send("Page.setInterceptFileChooserDialog", { enabled: true }, { sessionId })
          .catch(() => undefined),
      ];
      if (isScoped) {
        setupCalls.push(
          this.ensureBrowserAutoAttachPaused(),
          this.armCookieOriginInterceptionForSession(sessionId, page.allowedCookieOrigins!),
        );
      } else {
        setupCalls.push(this.client.enableFlatAutoAttach(sessionId));
        if (this.launcher.proxy?.username !== undefined) {
          setupCalls.push(
            this.client
              .send(
                "Fetch.enable",
                {
                  patterns: [{ urlPattern: "*", requestStage: "Request" }],
                  handleAuthRequests: true,
                },
                { sessionId },
              )
              .catch(() => undefined),
          );
        }
      }
      if (this.launcher.egressGeo !== null) {
        setupCalls.push(
          this.client
            .send(
              "Emulation.setTimezoneOverride",
              { timezoneId: this.launcher.timezoneId },
              { sessionId },
            )
            .catch(() => undefined),
          this.client
            .send("Emulation.setLocaleOverride", { locale: this.launcher.locale }, { sessionId })
            .catch(() => undefined),
        );
        if (this.launcher.egressGeo.geolocation !== undefined) {
          setupCalls.push(
            this.client
              .send(
                "Emulation.setGeolocationOverride",
                {
                  latitude: this.launcher.egressGeo.geolocation.latitude,
                  longitude: this.launcher.egressGeo.geolocation.longitude,
                  accuracy: 50,
                },
                { sessionId },
              )
              .catch(() => undefined),
          );
        }
      }
      try {
        await Promise.all(setupCalls);
      } catch (err) {
        if (isScoped) {
          await this.failClosedScopedPage(page);
        }
        throw err;
      }
      await this.client
        .send("Runtime.runIfWaitingForDebugger", undefined, { sessionId })
        .catch(() => undefined);
      if (page.closed) return;

      const treeRes = await this.client.send<{ frameTree: CdpFrameTree }>(
        "Page.getFrameTree",
        undefined,
        { sessionId },
      );
      if (page.closed) return;
      const frameUrl = `${treeRes.frameTree.frame.url || initialUrl}${treeRes.frameTree.frame.urlFragment ?? ""}`;
      page.mainCdpFrameId = treeRes.frameTree.frame.id;
      if (
        !isUncommittedOrBlankUrl(frameUrl) ||
        (frameUrl === "about:blank" && isUncommittedOrBlankUrl(page.url))
      ) {
        page.url = frameUrl;
        page.origin = safeOriginFromUrl(frameUrl);
      }
      this.syncFrameTree(page, treeRes.frameTree, sessionId, null);
      if (page.pendingWindowOpenResolution && !isUncommittedOrBlankUrl(frameUrl)) {
        this.correlatePendingWindowOpen(page, frameUrl);
      }
      this.updatePageUrlForLineage(page);
    })();
    page.readyPromise = ready;
    await ready;
    return page;
  }

  private async registerAttachedOopifSession(
    ownerPage: InternalPageState,
    sessionId: string,
    targetId: string,
  ): Promise<void> {
    if (ownerPage.closed) return;
    ownerPage.childSessions.add(sessionId);
    this.oopifParentPage.set(sessionId, ownerPage);

    const policy =
      ownerPage.allowedCookieOrigins ??
      this.sessionCookiePolicy.get(ownerPage.cdpSessionId) ??
      null;
    const oopifSetup: Array<Promise<unknown>> = [
      this.client.send("Page.enable", undefined, { sessionId }).catch(() => undefined),
      this.client.send("DOM.enable", undefined, { sessionId }).catch(() => undefined),
      this.client.send("Accessibility.enable", undefined, { sessionId }).catch(() => undefined),
      this.client
        .send("Page.setInterceptFileChooserDialog", { enabled: true }, { sessionId })
        .catch(() => undefined),
    ];
    if (policy !== null) {
      this.recordScopedSession(ownerPage.targetId, sessionId, policy);
      oopifSetup.push(this.armCookieOriginInterceptionForSession(sessionId, policy));
    } else {
      oopifSetup.push(this.client.enableFlatAutoAttach(sessionId).catch(() => undefined));
      if (this.launcher.proxy?.username !== undefined) {
        oopifSetup.push(
          this.client
            .send(
              "Fetch.enable",
              {
                patterns: [{ urlPattern: "*", requestStage: "Request" }],
                handleAuthRequests: true,
              },
              { sessionId },
            )
            .catch(() => undefined),
        );
      }
    }
    try {
      await Promise.all(oopifSetup);
    } catch (err) {
      if (policy !== null) {
        await this.failClosedScopedPage(ownerPage, [sessionId]);
      }
      throw err;
    }
    await this.client
      .send("Runtime.runIfWaitingForDebugger", undefined, { sessionId })
      .catch(() => undefined);

    const treeRes = await this.client
      .send<{ frameTree: CdpFrameTree }>("Page.getFrameTree", undefined, { sessionId })
      .catch(() => null);
    if (treeRes === null) return;

    const rootFrameId = treeRes.frameTree.frame.id || targetId;
    const existing = ownerPage.frames.get(rootFrameId);
    const parentId =
      treeRes.frameTree.frame.parentId ?? existing?.parentCdpFrameId ?? ownerPage.mainCdpFrameId;
    this.syncFrameTree(ownerPage, treeRes.frameTree, sessionId, parentId);
  }

  private computeFramePath(page: InternalPageState, frame: InternalFrameState): string {
    if (frame.cdpFrameId === page.mainCdpFrameId) return "main";
    const segments: string[] = [];
    let cursor: InternalFrameState | undefined = frame;
    const visited = new Set<string>();
    while (cursor !== undefined && cursor.cdpFrameId !== page.mainCdpFrameId) {
      if (visited.has(cursor.cdpFrameId)) break;
      visited.add(cursor.cdpFrameId);
      const parentId = cursor.parentCdpFrameId ?? page.mainCdpFrameId;
      const parent = page.frames.get(parentId);
      if (parent === undefined) break;
      const liveChildren = parent.childOrder.filter((id) => {
        const f = page.frames.get(id);
        return f !== undefined && !f.detached;
      });
      const idx = liveChildren.indexOf(cursor.cdpFrameId);
      if (idx < 0) {
        parent.childOrder.push(cursor.cdpFrameId);
        segments.unshift(String(liveChildren.length));
      } else {
        segments.unshift(String(idx));
      }
      cursor = parent;
    }
    return segments.join("/") || "0";
  }

  private toLineageEntry(
    page: InternalPageState,
    extra?: { reusedNamedWindow?: boolean; closed?: boolean; triggeringActionId?: string },
  ): ActionTabLineageEntry {
    const actionId = extra?.triggeringActionId ?? page.triggeringActionId ?? undefined;
    return {
      contextId: page.contextId,
      pageId: page.pageId,
      docGen: page.docGen,
      url: page.url,
      origin: page.origin,
      openerPageId: page.openerPageId,
      ...(actionId !== undefined ? { triggeringActionId: actionId } : {}),
      ...(extra?.reusedNamedWindow === true ? { reusedNamedWindow: true } : {}),
      ...(extra?.closed === true || page.closed ? { closed: true } : {}),
    };
  }

  private retainLifecycleOpened(entry: ActionTabLineageEntry): void {
    this.retainedLifecycleOpened.set(entry.pageId, entry);
    if (this.retainedLifecycleOpened.size > 64) {
      const oldest = this.retainedLifecycleOpened.keys().next().value;
      if (oldest !== undefined) this.retainedLifecycleOpened.delete(oldest);
    }
  }

  private retainLifecycleClosed(entry: ActionTabLineageEntry): void {
    this.retainedLifecycleClosed.set(entry.pageId, entry);
    if (this.retainedLifecycleClosed.size > 64) {
      const oldest = this.retainedLifecycleClosed.keys().next().value;
      if (oldest !== undefined) this.retainedLifecycleClosed.delete(oldest);
    }
  }

  /**
   * Correlate a popup page strictly by exact URL match against a unique unexpired
   * `Page.windowOpen` event emitted during this popup's creation window. Never
   * guesses from queue order, unrelated user-gesture entries, blank initial URLs,
   * or events emitted by later clicks after an older blank popup was created.
   */
  private correlatePendingWindowOpen(page: InternalPageState, resolvedUrl: string): void {
    if (!page.pendingWindowOpenResolution || page.openerPageId === null) return;
    if (isUncommittedOrBlankUrl(resolvedUrl)) return;

    const now = Date.now();
    const POPUP_CORRELATION_WINDOW_MS = 1_500;
    const MAX_EVENT_BEFORE_ATTACH_MS = 2_000;

    if (now - page.createdAt > POPUP_CORRELATION_WINDOW_MS) {
      // Creation window elapsed: this navigation belongs to an older blank popup, not
      // its initial creation. Keep unattributed and leave queued events untouched.
      page.pendingWindowOpenResolution = false;
      page.pendingWindowOpenUrl = null;
      this.pendingClosedPopupCandidates.delete(page.pageId);
      page.triggeringActionId = null;
      this.retainLifecycleOpened(this.toLineageEntry(page));
      return;
    }

    // Latch the popup's first non-blank URL so a subsequent navigation cannot
    // overwrite the initial URL while waiting for an out-of-order Page.windowOpen.
    const candidateUrl = page.pendingWindowOpenUrl ?? resolvedUrl;
    if (page.pendingWindowOpenUrl === null) {
      page.pendingWindowOpenUrl = candidateUrl;
    }

    const queue = (this.pendingWindowOpensByOpener.get(page.openerPageId) ?? []).filter(
      (entry) => now - entry.ts < 5_000,
    );
    const matchingIndices: number[] = [];
    for (let i = 0; i < queue.length; i += 1) {
      const entry = queue[i]!;
      // Tie deferred correlation strictly to the action active at target attachment
      // (or, for non-action background opens, events emitted at/before attachment).
      // Zero post-attach jitter window: a blank popup can NEVER consume a later click's event.
      const boundToAttach =
        entry.actionId !== null
          ? page.attachedActionIds.has(entry.actionId) &&
            page.createdAt - entry.ts <= MAX_EVENT_BEFORE_ATTACH_MS
          : entry.seq <= page.attachedWindowOpenSeq &&
            page.createdAt - entry.ts <= MAX_EVENT_BEFORE_ATTACH_MS;
      if (entry.url === candidateUrl && boundToAttach) {
        matchingIndices.push(i);
      }
    }

    if (matchingIndices.length === 0) {
      // No matching Page.windowOpen has arrived yet; keep pendingWindowOpenResolution true
      // with the latched initial URL in case Page.windowOpen arrives slightly after
      // Target.attachedToTarget / Target.targetInfoChanged for the same active action.
      if (queue.length > 0) {
        this.pendingWindowOpensByOpener.set(page.openerPageId, queue);
      } else {
        this.pendingWindowOpensByOpener.delete(page.openerPageId);
      }
      page.triggeringActionId = null;
      this.retainLifecycleOpened(this.toLineageEntry(page));
      return;
    }

    page.pendingWindowOpenResolution = false;
    page.pendingWindowOpenUrl = null;
    this.pendingClosedPopupCandidates.delete(page.pageId);

    if (matchingIndices.length > 1) {
      // Ambiguous (>1 competing events for the same URL): leave completely
      // unattributed and do NOT consume any queued event.
      if (queue.length > 0) {
        this.pendingWindowOpensByOpener.set(page.openerPageId, queue);
      } else {
        this.pendingWindowOpensByOpener.delete(page.openerPageId);
      }
      page.triggeringActionId = null;
      this.retainLifecycleOpened(this.toLineageEntry(page));
      return;
    }

    const consumed = queue.splice(matchingIndices[0]!, 1)[0]!;
    if (queue.length > 0) {
      this.pendingWindowOpensByOpener.set(page.openerPageId, queue);
    } else {
      this.pendingWindowOpensByOpener.delete(page.openerPageId);
    }
    page.windowName = consumed.windowName.length > 0 ? consumed.windowName : null;
    page.triggeringActionId = consumed.userGesture ? consumed.actionId : null;
    if (page.triggeringActionId !== null) {
      this.retainedLifecycleOpened.delete(page.pageId);
      this.recordPageOpenedForLineage(page);
      if (page.closed) {
        this.retainedLifecycleClosed.delete(page.pageId);
        this.recordPageClosedForLineage(page);
      }
    } else {
      this.retainLifecycleOpened(this.toLineageEntry(page));
    }
  }

  private recordPageOpenedForLineage(page: InternalPageState): void {
    let matchedAnyScope = false;
    for (const scope of this.activeLineageScopes) {
      // Browser-event-bound attribution: only credit pages attributed to this action
      // (or opened via user gesture from this scope's opener).
      if (page.triggeringActionId !== scope.actionId) {
        continue;
      }
      matchedAnyScope = true;
      scope.opened.set(
        page.pageId,
        this.toLineageEntry(page, { triggeringActionId: scope.actionId }),
      );
    }
    if (!matchedAnyScope && page.openerPageId !== null) {
      this.retainLifecycleOpened(this.toLineageEntry(page));
    }
  }

  private updatePageUrlForLineage(page: InternalPageState): void {
    for (const scope of this.activeLineageScopes) {
      const existing = scope.opened.get(page.pageId);
      if (existing !== undefined) {
        scope.opened.set(
          page.pageId,
          this.toLineageEntry(page, {
            ...(existing.reusedNamedWindow ? { reusedNamedWindow: true } : {}),
            ...(existing.closed ? { closed: true } : {}),
            ...(existing.triggeringActionId !== undefined
              ? { triggeringActionId: existing.triggeringActionId }
              : {}),
          }),
        );
      }
    }
    const retainedOpen = this.retainedLifecycleOpened.get(page.pageId);
    if (retainedOpen !== undefined) {
      this.retainedLifecycleOpened.set(
        page.pageId,
        this.toLineageEntry(page, {
          ...(retainedOpen.reusedNamedWindow ? { reusedNamedWindow: true } : {}),
          ...(retainedOpen.closed ? { closed: true } : {}),
          ...(retainedOpen.triggeringActionId !== undefined
            ? { triggeringActionId: retainedOpen.triggeringActionId }
            : {}),
        }),
      );
    }
  }

  private recordPageNavigatedForLineage(page: InternalPageState): void {
    let matchedScope = false;
    for (const scope of this.activeLineageScopes) {
      const existingOpened = scope.opened.get(page.pageId);
      if (existingOpened !== undefined) {
        matchedScope = true;
        scope.opened.set(
          page.pageId,
          this.toLineageEntry(page, {
            ...(existingOpened.reusedNamedWindow ? { reusedNamedWindow: true } : {}),
            ...(existingOpened.closed ? { closed: true } : {}),
            ...(existingOpened.triggeringActionId !== undefined
              ? { triggeringActionId: existingOpened.triggeringActionId }
              : {}),
          }),
        );
        continue;
      }
      // Reused named window: ONLY credit an existing named popup's navigation if a
      // matching `Page.windowOpen` event with `userGesture === true` targeted THAT
      // exact `windowName` during this active action. Never guess from opener + timing.
      if (
        page.pageId !== scope.openerPageId &&
        scope.docGenBefore.has(page.pageId) &&
        page.openerPageId === scope.openerPageId &&
        page.windowName !== null &&
        page.windowName.length > 0 &&
        page.windowName !== "_blank"
      ) {
        const now = Date.now();
        const queue = (this.pendingWindowOpensByOpener.get(scope.openerPageId) ?? []).filter(
          (entry) => now - entry.ts < 5_000,
        );
        const reuseIdx = queue.findIndex(
          (entry) =>
            entry.userGesture &&
            entry.actionId === scope.actionId &&
            entry.windowName === page.windowName,
        );
        if (reuseIdx >= 0) {
          queue.splice(reuseIdx, 1);
          if (queue.length > 0) {
            this.pendingWindowOpensByOpener.set(scope.openerPageId, queue);
          } else {
            this.pendingWindowOpensByOpener.delete(scope.openerPageId);
          }
          matchedScope = true;
          page.triggeringActionId = scope.actionId;
          scope.opened.set(
            page.pageId,
            this.toLineageEntry(page, {
              reusedNamedWindow: true,
              triggeringActionId: scope.actionId,
            }),
          );
        }
      }
    }
    if (!matchedScope && page.openerPageId !== null) {
      this.updatePageUrlForLineage(page);
    }
  }

  private recordPageClosedForLineage(page: InternalPageState): void {
    let matchedScope = false;
    for (const scope of this.activeLineageScopes) {
      const existingOpened = scope.opened.get(page.pageId);
      const belongsToScope =
        existingOpened !== undefined ||
        page.pageId === scope.openerPageId ||
        page.triggeringActionId === scope.actionId;
      if (!belongsToScope) {
        continue;
      }
      matchedScope = true;
      if (existingOpened !== undefined) {
        scope.opened.set(
          page.pageId,
          this.toLineageEntry(page, {
            ...(existingOpened.reusedNamedWindow ? { reusedNamedWindow: true } : {}),
            closed: true,
            ...(existingOpened.triggeringActionId !== undefined
              ? { triggeringActionId: existingOpened.triggeringActionId }
              : {}),
          }),
        );
      }
      scope.closed.set(page.pageId, this.toLineageEntry(page, { closed: true }));
    }
    if (!matchedScope) {
      // Delayed close AFTER the initiating action's receipt returned: retain it so
      // the next RPC receipt (e.g. browser.pages / page.observe) surfaces it cleanly.
      const closedEntry = this.toLineageEntry(page, { closed: true });
      const retainedOpen = this.retainedLifecycleOpened.get(page.pageId);
      if (retainedOpen !== undefined) {
        this.retainedLifecycleOpened.set(page.pageId, {
          ...closedEntry,
          ...(retainedOpen.reusedNamedWindow ? { reusedNamedWindow: true } : {}),
        });
      }
      this.retainLifecycleClosed(closedEntry);
    }
  }

  drainLineageEvents(predicate?: (entry: ActionTabLineageEntry) => boolean): {
    openedPages: ActionTabLineageEntry[];
    closedPages: ActionTabLineageEntry[];
  } {
    const openedPages: ActionTabLineageEntry[] = [];
    const closedPages: ActionTabLineageEntry[] = [];
    for (const [pid, entry] of this.retainedLifecycleOpened) {
      if (predicate !== undefined && !predicate(entry)) continue;
      const live = this.pages.get(pid);
      openedPages.push(
        live !== undefined
          ? this.toLineageEntry(live, {
              ...(entry.reusedNamedWindow ? { reusedNamedWindow: true } : {}),
              ...(entry.closed || live.closed ? { closed: true } : {}),
              ...(entry.triggeringActionId !== undefined
                ? { triggeringActionId: entry.triggeringActionId }
                : {}),
            })
          : entry,
      );
      this.retainedLifecycleOpened.delete(pid);
    }
    for (const [pid, entry] of this.retainedLifecycleClosed) {
      if (predicate !== undefined && !predicate(entry)) continue;
      closedPages.push(entry);
      this.retainedLifecycleClosed.delete(pid);
    }
    return { openedPages, closedPages };
  }

  async waitForPendingActionLineage(actionId: string, maxWaitMs = 250): Promise<void> {
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      let hasPending = false;
      for (const queue of this.pendingWindowOpensByOpener.values()) {
        if (
          queue.some(
            (e) =>
              e.userGesture &&
              e.actionId === actionId &&
              !isUncommittedOrBlankUrl(e.url),
          )
        ) {
          hasPending = true;
          break;
        }
      }
      if (!hasPending) {
        this.prunePendingClosedPopupCandidates();
        for (const p of this.pages.values()) {
          if (
            !p.closed &&
            p.pendingWindowOpenResolution &&
            p.pendingWindowOpenUrl !== null &&
            p.attachedActionIds.has(actionId)
          ) {
            hasPending = true;
            break;
          }
        }
        if (!hasPending) {
          for (const p of this.pendingClosedPopupCandidates.values()) {
            if (
              p.pendingWindowOpenResolution &&
              p.pendingWindowOpenUrl !== null &&
              p.attachedActionIds.has(actionId)
            ) {
              hasPending = true;
              break;
            }
          }
        }
      }
      if (!hasPending) return;
      await new Promise<void>((r) => setTimeout(r, 10));
    }
  }

  beginActionLineage(
    actionId: string,
    openerPageId: OpaquePageId,
    options?: { awaitInputDispatch?: boolean },
  ): () => ActionTabLineageDelta {
    const docGenBefore = new Map<OpaquePageId, DocumentGeneration>();
    for (const p of this.pages.values()) {
      if (!p.closed) docGenBefore.set(p.pageId, p.docGen);
    }
    const scope = {
      actionId,
      openerPageId,
      opened: new Map<OpaquePageId, ActionTabLineageEntry>(),
      closed: new Map<OpaquePageId, ActionTabLineageEntry>(),
      docGenBefore,
      acceptWindowOpen: options?.awaitInputDispatch !== true,
    };
    this.activeLineageScopes.add(scope);
    let finished = false;
    return () => {
      if (!finished) {
        finished = true;
        this.activeLineageScopes.delete(scope);
      }
      // Refresh latest URL/origin for any still-live opened pages before returning.
      const openedPages: ActionTabLineageEntry[] = [];
      for (const [pid, entry] of scope.opened) {
        const live = this.pages.get(pid);
        if (live !== undefined) {
          openedPages.push(
            this.toLineageEntry(live, {
              ...(entry.reusedNamedWindow ? { reusedNamedWindow: true } : {}),
              ...(entry.closed ? { closed: true } : {}),
              ...(entry.triggeringActionId !== undefined
                ? { triggeringActionId: entry.triggeringActionId }
                : {}),
            }),
          );
        } else {
          openedPages.push(entry);
        }
      }
      return {
        openerPageId,
        triggeringActionId: actionId,
        openedPages,
        closedPages: [...scope.closed.values()],
      };
    };
  }

  private toOpaquePageInfo(page: InternalPageState): OpaquePageInfo {
    return {
      handle: {
        contextId: page.contextId,
        pageId: page.pageId,
        docGen: page.docGen,
      },
      url: page.url,
      origin: page.origin,
      ...(page.title.length > 0 ? { title: page.title } : {}),
      ...(page.openerPageId !== null ? { openerPageId: page.openerPageId } : {}),
      ...(page.triggeringActionId !== null ? { triggeringActionId: page.triggeringActionId } : {}),
    };
  }

  private toLiveFrameRecord(page: InternalPageState, frame: InternalFrameState): LiveFrameRecord {
    return {
      cdpFrameId: frame.cdpFrameId,
      frameId: frame.frameId,
      parentCdpFrameId: frame.parentCdpFrameId,
      cdpSessionId: frame.cdpSessionId,
      url: frame.url,
      origin: frame.origin,
      framePath: this.computeFramePath(page, frame),
      frameDocGen: frame.frameDocGen,
      isMainFrame: frame.cdpFrameId === page.mainCdpFrameId,
    };
  }

  private resolvePageHandle(handle: PageHandle): InternalPageState {
    assertExplicitPageHandle(handle);
    const page = this.pages.get(handle.pageId);
    if (page === undefined || page.closed) {
      throw new Error("stale_page_handle: unknown or closed pageId");
    }
    if (page.contextId !== handle.contextId) {
      throw new Error("stale_page_handle: contextId mismatch");
    }
    if (handle.docGen !== undefined && handle.docGen !== page.docGen) {
      throw new Error(
        `stale_doc_gen: expected ${String(handle.docGen)}, live ${String(page.docGen)}`,
      );
    }
    return page;
  }

  private resolvePinnedFrame(page: InternalPageState, target: FrameTarget): LiveFrameRecord {
    const pinned = target.frameDocGen !== undefined || target.frameId !== undefined;
    const allLive = [...page.frames.values()]
      .filter((f) => !f.detached)
      .map((f) => this.toLiveFrameRecord(page, f));

    let match: LiveFrameRecord | undefined;
    if (target.frameId !== undefined) {
      match = allLive.find((f) => f.frameId === target.frameId);
    } else if (target.framePath === "main") {
      match = allLive.find((f) => f.isMainFrame);
    } else {
      match = allLive.find((f) => f.framePath === target.framePath);
    }

    if (match === undefined) {
      if (pinned) {
        throw new BrokerRefusal("frame_replaced_mid_fill", "Pinned frame detached or replaced");
      }
      throw new Error(`frame_not_found: ${target.framePath}`);
    }

    if (pinned) {
      if (target.frameId !== undefined && match.frameId !== target.frameId) {
        throw new BrokerRefusal("frame_replaced_mid_fill", "Pinned frameId mismatch");
      }
      if (target.frameDocGen !== undefined && match.frameDocGen !== target.frameDocGen) {
        throw new BrokerRefusal("frame_replaced_mid_fill", "Pinned frameDocGen changed mid-fill");
      }
      if (target.frameOrigin !== undefined && match.origin !== target.frameOrigin) {
        throw new BrokerRefusal("frame_replaced_mid_fill", "Pinned frameOrigin changed mid-fill");
      }
    } else if (target.frameOrigin && match.origin !== target.frameOrigin) {
      throw new BrokerRefusal("frame_replaced_mid_fill", "Target frame origin mismatch");
    }

    return match;
  }

  private buildActionContext(
    page: InternalPageState,
    handle: PageHandle,
    timeoutMs = this.actionTimeoutMs,
  ): ActionContext {
    const signal = currentOperatorRequestSignal();
    return {
      client: this.client,
      mainSessionId: page.cdpSessionId,
      mainCdpFrameId: page.mainCdpFrameId,
      humanize: this.humanize,
      ...(this.rng !== undefined ? { rng: this.rng } : {}),
      timeoutMs,
      ...(signal !== undefined ? { signal } : {}),
      getPointer: () => page.pointer,
      setPointer: (next) => {
        page.pointer = next;
      },
      revalidate: (pinnedFrame) => {
        this.resolvePageHandle(handle);
        if (pinnedFrame !== undefined) {
          this.resolvePinnedFrame(page, pinnedFrame);
        }
      },
      resolveFrame: (target) => this.resolvePinnedFrame(page, target),
      getMainFrame: () => {
        const main = page.frames.get(page.mainCdpFrameId);
        if (main === undefined || main.detached) {
          throw new Error("stale_page_handle: main frame unavailable");
        }
        return this.toLiveFrameRecord(page, main);
      },
      getFrameByCdpId: (cdpFrameId) => {
        const f = page.frames.get(cdpFrameId);
        return f !== undefined && !f.detached ? this.toLiveFrameRecord(page, f) : undefined;
      },
      resolveRef: (ref) => {
        const record = this.targetRefs.get(ref);
        if (record === undefined) throw new Error("stale_ref");
        if (record.pageId !== page.pageId || record.docGen !== page.docGen) {
          throw new Error("stale_ref");
        }
        return record;
      },
      withDialogInterrupt: async <T>(action: () => Promise<T>): Promise<T> => {
        if (this.pendingDialogs(page.pageId).length > 0) {
          throw new Error("native_dialog_pending: answer the observed dialog first");
        }
        const revBefore = page.dialogRevision;
        let dialogTriggered = false;
        let wakeResolve: (() => void) | null = null;
        const onDialog = (): void => {
          if (page.dialogRevision !== revBefore) {
            dialogTriggered = true;
            wakeResolve?.();
          }
        };
        page.dialogWaiters.add(onDialog);
        try {
          const actionPromise = action();
          const dialogPromise = new Promise<void>((resolve) => {
            wakeResolve = resolve;
            if (page.dialogRevision !== revBefore) {
              dialogTriggered = true;
              resolve();
            }
          });
          const result = await Promise.race([
            actionPromise.then((value) => ({ kind: "action" as const, value })),
            dialogPromise.then(() => ({ kind: "dialog" as const })),
          ]);
          if (result.kind === "dialog" || dialogTriggered) {
            // Suppress unhandled rejection if the underlying CDP call cancels after dialog dismiss.
            void actionPromise.catch(() => undefined);
            return undefined as T;
          }
          return result.value;
        } finally {
          page.dialogWaiters.delete(onDialog);
        }
      },
    };
  }

  /** Mint an opaque target ref bound to a page's current `docGen` (and optional `backendNodeId`). */
  registerTargetRef(
    pageHandle: PageHandle,
    target: { selector: string; frame?: FrameTarget; observationIdentity?: string },
  ): OpaqueTargetRef {
    const page = this.resolvePageHandle(pageHandle);
    const ref = asOpaqueTargetRef(`ref_${randomUUID()}`);
    const binding =
      target.observationIdentity !== undefined
        ? this.observedBindings.get(target.observationIdentity)
        : undefined;
    this.targetRefs.set(ref, {
      pageId: page.pageId,
      docGen: page.docGen,
      selector: target.selector,
      ...(binding !== undefined
        ? {
            backendNodeId: binding.backendNodeId,
            cdpSessionId: binding.cdpSessionId,
            cdpFrameId: binding.cdpFrameId,
          }
        : {}),
      ...(target.frame !== undefined ? { frame: { ...target.frame } } : {}),
    });
    return ref;
  }

  // ---- ReplDriverBackend surface ----

  async listPages(): Promise<OpaquePageInfo[]> {
    if (this.closed || this.client.isClosed) return [];
    return [...this.pages.values()].filter((p) => !p.closed).map((p) => this.toOpaquePageInfo(p));
  }

  async refreshPageInfo(handle: PageHandle): Promise<OpaquePageInfo> {
    const page = this.resolvePageHandle(handle);
    // Navigation history reads the committed entry from the browser process,
    // without running script in the page.
    const history = await this.client
      .send<{
        currentIndex: number;
        entries: Array<{ url?: string; title?: string }>;
      }>("Page.getNavigationHistory", undefined, {
        sessionId: page.cdpSessionId,
        timeoutMs: this.actionTimeoutMs,
      })
      .catch(() => null);
    const entry = history?.entries[history.currentIndex];
    // Only same-origin updates (fragment, pushState, title) are applied here; a
    // cross-document navigation is owned by Page.frameNavigated, which bumps docGen.
    if (
      entry !== undefined &&
      typeof entry.url === "string" &&
      entry.url.length > 0 &&
      safeOriginFromUrl(entry.url) === page.origin
    ) {
      page.url = entry.url;
      if (typeof entry.title === "string") page.title = entry.title;
    }
    return this.toOpaquePageInfo(page);
  }

  async currentPage(): Promise<OpaquePageInfo> {
    if (this.activePageId !== null) {
      const active = this.pages.get(this.activePageId);
      if (active !== undefined && !active.closed) {
        return this.toOpaquePageInfo(active);
      }
    }
    const first = [...this.pages.values()].find((p) => !p.closed);
    if (first === undefined) {
      throw new Error("Browser not started");
    }
    this.activePageId = first.pageId;
    return this.toOpaquePageInfo(first);
  }

  private async closeCreatedTarget(targetId: string): Promise<void> {
    const page = this.pageByTargetId.get(targetId);
    if (page !== undefined) {
      await this.closeTargetAndConfirmTeardown(page, {
        closeTimeoutMs: 3_000,
        destroyTimeoutMs: 1_500,
      });
      return;
    }
    if (this.client.isClosed) {
      this.clearConfirmedClosedTarget(targetId);
      return;
    }
    let destroyedObserved = false;
    let resolveDestroyed: ((value: boolean) => void) | null = null;
    const offDestroyed = this.client.onEvent("Target.targetDestroyed", (params) => {
      if (params.targetId === targetId) {
        destroyedObserved = true;
        resolveDestroyed?.(true);
      }
    });
    const offClose = this.client.onClose(() => {
      resolveDestroyed?.(true);
    });
    try {
      let closeSucceeded = false;
      try {
        const res = await this.client.send<{ success?: boolean }>(
          "Target.closeTarget",
          { targetId },
          { timeoutMs: 3_000 },
        );
        closeSucceeded = res.success !== false;
      } catch {
        closeSucceeded = false;
      }
      if (closeSucceeded && !destroyedObserved && !this.client.isClosed) {
        await new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => {
            resolveDestroyed = null;
            resolve(false);
          }, 1_500);
          timer.unref?.();
          resolveDestroyed = (val: boolean) => {
            clearTimeout(timer);
            resolveDestroyed = null;
            resolve(val);
          };
        });
      }
    } finally {
      offDestroyed();
      offClose();
    }
    if (destroyedObserved || this.client.isClosed) {
      this.clearConfirmedClosedTarget(targetId);
    }
  }

  async newPage(opts?: {
    url?: string;
    background?: boolean;
    newWindow?: boolean;
    allowedCookieOrigins?: readonly string[] | ReadonlySet<string> | null;
  }): Promise<OpaquePageInfo> {
    let created: { targetId: string };
    if (opts?.newWindow === true) {
      try {
        created = await this.client.send<{ targetId: string }>("Target.createTarget", {
          url: "about:blank",
          newWindow: true,
          ...(opts?.background === true ? { background: true } : {}),
        });
      } catch {
        created = await this.client.send<{ targetId: string }>("Target.createTarget", {
          url: "about:blank",
          ...(opts?.background === true ? { background: true } : {}),
        });
      }
    } else {
      created = await this.client.send<{ targetId: string }>("Target.createTarget", {
        url: "about:blank",
        ...(opts?.background === true ? { background: true } : {}),
      });
    }
    // Record ownership IMMEDIATELY before attachment or navigation so any
    // startup failure closes the tab cleanly without leaking an orphan tab.
    this.ownedTargetIds.add(created.targetId);
    this.createdTargetIds.add(created.targetId);
    try {
      const page = await this.attachPageTarget(created.targetId, null, null, "about:blank", "");
      if (opts?.background !== true) this.activePageId = page.pageId;
      if (opts?.allowedCookieOrigins !== undefined && opts.allowedCookieOrigins !== null) {
        await this.setPageAllowedCookieOrigins(page.pageId, opts.allowedCookieOrigins);
      }
      if (opts?.url !== undefined) {
        await this.navigate(opts.url, this.toOpaquePageInfo(page).handle);
      }
      return this.toOpaquePageInfo(page);
    } catch (err) {
      await this.closeCreatedTarget(created.targetId);
      throw err;
    }
  }

  /** Broker-only provider identity reader. Opens isolated private background
   * tabs in the profile's default context with independent bounded probe
   * budgets for Google and GitHub so slow failures on one provider never
   * suppress discovery on the other. Never joins a caller's page family or
   * exposes raw cookies/HTML. */
  async readProviderIdentities(
    signal?: AbortSignal,
    options?: {
      readonly gmailOrigin?: string;
      readonly myAccountOrigin?: string;
      readonly githubOrigin?: string;
      readonly googleBudgetMs?: number;
      readonly githubBudgetMs?: number;
      readonly perRequestTimeoutMs?: number;
    },
  ): Promise<{
    readonly google: readonly DiscoveredGoogleAccount[];
    readonly github: readonly string[];
    readonly activeGitHubUsername: string | null;
  }> {
    const perRequestTimeoutMs = Math.max(100, options?.perRequestTimeoutMs ?? 3_000);
    const makeProviderBudget = (budgetMs: number) => {
      const boundedMs = Math.max(100, budgetMs);
      const expiresAt = Date.now() + boundedMs;
      const providerSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(boundedMs)])
        : AbortSignal.timeout(boundedMs);
      const fetchWithinBudget = async (
        handle: PageHandle,
        url: string,
      ): Promise<{ status: number; finalUrl: string; bodyText: string } | null> => {
        if (providerSignal.aborted) return null;
        const remainingMs = expiresAt - Date.now();
        if (remainingMs <= 0) return null;
        return await this.fetchText(handle, url, Math.min(perRequestTimeoutMs, remainingMs));
      };
      return { providerSignal, fetchWithinBudget, expiresAt };
    };

    const probeGoogle = async (): Promise<readonly DiscoveredGoogleAccount[]> => {
      const budget = makeProviderBudget(options?.googleBudgetMs ?? 10_000);
      if (budget.providerSignal.aborted) return [];
      const tab = await this.newPage({ background: true });
      const handle = { contextId: tab.handle.contextId, pageId: tab.handle.pageId };
      try {
        return await withOperatorRequestContext(budget.providerSignal, () =>
          discoverGoogleAccounts((url) => budget.fetchWithinBudget(handle, url), {
            ...(options?.gmailOrigin !== undefined ? { gmailOrigin: options.gmailOrigin } : {}),
            ...(options?.myAccountOrigin !== undefined
              ? { myAccountOrigin: options.myAccountOrigin }
              : {}),
            signal: budget.providerSignal,
          }),
        );
      } catch {
        return [];
      } finally {
        await this.closePage(handle).catch(() => undefined);
      }
    };

    const probeGitHub = async (): Promise<{
      readonly github: readonly string[];
      readonly activeGitHubUsername: string | null;
    }> => {
      const budget = makeProviderBudget(options?.githubBudgetMs ?? 5_000);
      if (budget.providerSignal.aborted) {
        return { github: [], activeGitHubUsername: null };
      }
      const tab = await this.newPage({ background: true });
      const handle = { contextId: tab.handle.contextId, pageId: tab.handle.pageId };
      try {
        const cookieTimeoutMs = Math.min(
          perRequestTimeoutMs,
          Math.max(100, budget.expiresAt - Date.now()),
        );
        const cookieRes = await this.client
          .send<{
            cookies?: Array<{ name?: string; value?: string; domain?: string; expires?: number }>;
          }>("Storage.getCookies", {}, { timeoutMs: cookieTimeoutMs })
          .catch(() => null);
        if (budget.providerSignal.aborted) {
          return { github: [], activeGitHubUsername: null };
        }
        const cookies = (cookieRes?.cookies ?? []).filter(
          (c): c is { name: string; value: string; domain: string; expires?: number } =>
            typeof c.name === "string" &&
            typeof c.value === "string" &&
            typeof c.domain === "string",
        );
        const discovered = await withOperatorRequestContext(budget.providerSignal, () =>
          discoverGitHubAccounts((url) => budget.fetchWithinBudget(handle, url), cookies, {
            ...(options?.githubOrigin !== undefined ? { githubOrigin: options.githubOrigin } : {}),
            signal: budget.providerSignal,
          }),
        );
        return {
          github: discovered.usernames,
          activeGitHubUsername: discovered.activeUsername,
        };
      } catch {
        return { github: [], activeGitHubUsername: null };
      } finally {
        await this.closePage(handle).catch(() => undefined);
      }
    };

    const [google, gh] = await Promise.all([probeGoogle(), probeGitHub()]);
    return {
      google,
      github: gh.github,
      activeGitHubUsername: gh.activeGitHubUsername,
    };
  }

  /** Broker-only Google profile reader for `page.fillIdentity`. Fetches the
   * account's My Account pages in a private background tab bound to the
   * profile's cookie jar; values never leave the broker. */
  async readGoogleProfileIdentity(
    account: DiscoveredGoogleAccount,
    signal?: AbortSignal,
    options?: {
      readonly myAccountOrigin?: string;
      readonly budgetMs?: number;
      readonly perRequestTimeoutMs?: number;
    },
  ): Promise<GoogleProfileLookup> {
    const budgetMs = Math.max(100, options?.budgetMs ?? 10_000);
    const perRequestTimeoutMs = Math.max(100, options?.perRequestTimeoutMs ?? 5_000);
    const expiresAt = Date.now() + budgetMs;
    const deadline = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(budgetMs)])
      : AbortSignal.timeout(budgetMs);
    if (deadline.aborted) return { status: "unavailable", reason: "profile_unreadable" };
    const tab = await this.newPage({ background: true });
    const handle = { contextId: tab.handle.contextId, pageId: tab.handle.pageId };
    try {
      return await withOperatorRequestContext(deadline, () =>
        readGoogleProfileIdentity(
          async (url) => {
            const remainingMs = expiresAt - Date.now();
            if (deadline.aborted || remainingMs <= 0) return null;
            return await this.fetchText(handle, url, Math.min(perRequestTimeoutMs, remainingMs));
          },
          account,
          {
            ...(options?.myAccountOrigin !== undefined
              ? { myAccountOrigin: options.myAccountOrigin }
              : {}),
            signal: deadline,
          },
        ),
      );
    } catch {
      return { status: "unavailable", reason: "profile_unreadable" };
    } finally {
      await this.closePage(handle).catch(() => undefined);
    }
  }

  /** Broker-only reader. A background tab in the profile's default context
   * uses the existing Gmail sign-in and never joins a caller's page family. */
  readonly readGmailVerification: GmailVerificationReader = async (
    kind,
    origin,
    options,
    signal,
  ) => {
    const tab = await this.newPage({ background: true });
    // Gmail navigations advance docGen. The private tab identity remains fixed.
    const handle = { contextId: tab.handle.contextId, pageId: tab.handle.pageId };
    try {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
      let accounts = options.accounts;
      if (accounts === undefined) {
        const probeDeadline = AbortSignal.any([deadline, AbortSignal.timeout(4_000)]);
        const discovered = await withOperatorRequestContext(probeDeadline, () =>
          discoverGoogleAccounts((url) => this.fetchText(handle, url, 2_000), {
            signal: probeDeadline,
          }),
        ).catch(() => []);
        if (discovered.length > 0) {
          accounts = buildProfileProviderIdentities({
            profile: null,
            ephemeral: false,
            googleAccounts: discovered,
            githubUsernames: [],
          }).google;
        }
      }
      return await withOperatorRequestContext(deadline, () =>
        readGmailVerification(
          {
            navigate: (url) => this.navigate(url, handle),
            evaluate: async <T>(script: () => T) =>
              (await this.evaluate(handle, `(${script.toString()})()`)) as T,
          },
          kind,
          origin,
          { ...options, ...(accounts !== undefined ? { accounts } : {}) },
          async (selector) => {
            await this.evaluate(
              handle,
              `if (location.origin === "https://mail.google.com") {
              const row = document.querySelector(${JSON.stringify(selector)});
              (row?.querySelector(".xS, .y6") ?? row)?.click();
            }`,
            );
          },
          deadline,
        ),
      );
    } finally {
      await this.closePage(handle);
    }
  };

  async closePage(handle: PageHandle): Promise<void> {
    const page = this.resolvePageHandle(handle);
    const contextId = page.contextId;
    await this.closeTargetAndConfirmTeardown(page, {
      closeTimeoutMs: 3_000,
      destroyTimeoutMs: 1_500,
    });

    const extra = this.extraContexts.get(contextId);
    if (extra !== undefined && extra.ephemeral) {
      const remaining = [...this.pages.values()].some(
        (p) => !p.closed && p.contextId === contextId,
      );
      if (!remaining) {
        await this.closeContext(contextId);
      }
    }
  }

  async newContext(opts?: {
    ephemeral?: boolean;
    url?: string;
    allowedCookieOrigins?: readonly string[] | ReadonlySet<string> | null;
  }): Promise<OpaquePageInfo> {
    const createdCtx = await this.client.send<{ browserContextId: string }>(
      "Target.createBrowserContext",
      { disposeOnDetach: true },
    );
    const contextId = asOpaqueContextId(`ctx_${randomUUID()}`);
    this.extraContexts.set(contextId, {
      browserContextId: createdCtx.browserContextId,
      ephemeral: opts?.ephemeral !== false,
    });
    this.contextIdByBrowserContext.set(createdCtx.browserContextId, contextId);

    try {
      const target = await this.client.send<{ targetId: string }>("Target.createTarget", {
        url: "about:blank",
        browserContextId: createdCtx.browserContextId,
      });
      // Register ownership BEFORE attachment/navigation so popups opened from
      // this new context enroll in joined sessions and close with the session.
      this.ownedTargetIds.add(target.targetId);
      this.createdTargetIds.add(target.targetId);
      const page = await this.attachPageTarget(
        target.targetId,
        createdCtx.browserContextId,
        null,
        "about:blank",
        "",
        contextId,
      );
      if (opts?.allowedCookieOrigins !== undefined && opts.allowedCookieOrigins !== null) {
        await this.setPageAllowedCookieOrigins(page.pageId, opts.allowedCookieOrigins);
      }
      if (opts?.url !== undefined) {
        await this.navigate(opts.url, this.toOpaquePageInfo(page).handle);
      }
      return this.toOpaquePageInfo(page);
    } catch (err) {
      await this.closeContext(contextId).catch(() => undefined);
      throw err;
    }
  }

  async closeContext(contextId: OpaqueContextId): Promise<boolean> {
    const extra = this.extraContexts.get(contextId);
    if (extra === undefined) return false;
    this.extraContexts.delete(contextId);
    this.contextIdByBrowserContext.delete(extra.browserContextId);

    for (const page of [...this.pages.values()]) {
      if (page.contextId === contextId) {
        await this.closeTargetAndConfirmTeardown(page, {
          closeTimeoutMs: 2_000,
          destroyTimeoutMs: 1_500,
        });
      }
    }
    await this.client
      .send(
        "Target.disposeBrowserContext",
        { browserContextId: extra.browserContextId },
        { timeoutMs: 3_000 },
      )
      .catch(() => undefined);
    return true;
  }

  async listFrames(handle: PageHandle): Promise<OpaqueFrameInfo[]> {
    const page = this.resolvePageHandle(handle);
    // Refresh main session frame tree so same-process dynamic iframes are up to date.
    const treeRes = await this.client
      .send<{ frameTree: CdpFrameTree }>("Page.getFrameTree", undefined, {
        sessionId: page.cdpSessionId,
        timeoutMs: this.actionTimeoutMs,
      })
      .catch(() => null);
    if (treeRes !== null) {
      this.syncFrameTree(page, treeRes.frameTree, page.cdpSessionId, null);
    }

    const topOrigin = page.origin;
    const out: OpaqueFrameInfo[] = [];
    for (const frame of page.frames.values()) {
      if (frame.detached) continue;
      const live = this.toLiveFrameRecord(page, frame);
      out.push({
        frameId: live.frameId,
        framePath: live.framePath,
        frameOrigin: live.origin,
        frameUrl: live.url,
        frameDocGen: asDocumentGeneration(live.frameDocGen),
        isMainFrame: live.isMainFrame,
        isCrossOrigin: live.origin !== topOrigin,
      });
    }
    return out;
  }

  async resolveFrameInfo(
    handle: PageHandle,
    frameRef: { frameId?: string; framePath?: string },
  ): Promise<OpaqueFrameInfo | null> {
    const frames = await this.listFrames(handle);
    return (
      frames.find(
        (f) =>
          (frameRef.frameId !== undefined && f.frameId === frameRef.frameId) ||
          (frameRef.framePath !== undefined && f.framePath === frameRef.framePath),
      ) ?? null
    );
  }

  async resolveTargetRefInfo(
    handle: PageHandle,
    ref: OpaqueTargetRef,
  ): Promise<{
    selector: string;
    frame?: FrameTarget;
    preserveRef?: boolean;
    stale?: boolean;
    nodeIdentity?: string;
  } | null> {
    const page = this.resolvePageHandle(handle);
    const record = this.targetRefs.get(ref);
    if (record === undefined || record.pageId !== page.pageId || record.docGen !== page.docGen) {
      return null;
    }
    let stale = false;
    let nodeIdentity: string | undefined;
    if (record.backendNodeId !== undefined) {
      const sessionId = record.cdpSessionId ?? page.cdpSessionId;
      const cdpFrameId = record.cdpFrameId ?? page.mainCdpFrameId;
      nodeIdentity = `${sessionId}:${record.backendNodeId}`;
      const connected = await verifyBackendNodeConnected(
        this.client,
        sessionId,
        cdpFrameId,
        record.backendNodeId,
        { timeoutMs: Math.min(3_000, this.actionTimeoutMs) },
      );
      if (!connected) stale = true;
    }
    return {
      selector: record.selector,
      ...(record.frame !== undefined ? { frame: { ...record.frame } } : {}),
      preserveRef: true,
      ...(stale ? { stale: true } : {}),
      ...(nodeIdentity !== undefined ? { nodeIdentity } : {}),
    };
  }

  async readCaptureElement(
    handle: PageHandle,
    target: OpaqueDriverTarget,
  ): Promise<{ value: string; tag: string }> {
    const page = this.resolvePageHandle(handle);
    this.assertNoPendingDialog(page);
    const ctx = this.buildActionContext(page, handle);
    return await performReadCaptureElement(ctx, target);
  }

  async readInputValue(handle: PageHandle, target: OpaqueDriverTarget): Promise<string> {
    const page = this.resolvePageHandle(handle);
    this.assertNoPendingDialog(page);
    const ctx = this.buildActionContext(page, handle);
    return await performReadInputValue(ctx, target);
  }

  async fillOtpGroup(
    handle: PageHandle,
    targets: readonly OpaqueDriverTarget[],
    values: readonly string[],
    expectedOrigin: string,
  ): Promise<void> {
    const page = this.resolvePageHandle(handle);
    this.assertNoPendingDialog(page);
    await this.withInputLock(async () => {
      await this.ensureTabActiveForInput(page);
      const ctx = this.buildActionContext(page, handle);
      await performFillOtpGroup(ctx, targets, values, expectedOrigin);
    });
  }

  async captureDocumentCopyWrite(
    handle: PageHandle,
    target: OpaqueDriverTarget,
  ): Promise<{ value: string } | null> {
    const page = this.resolvePageHandle(handle);
    this.assertNoPendingDialog(page);
    return await this.withInputLock(async () => {
      await this.ensureTabActiveForInput(page);
      const ctx = this.buildActionContext(page, handle);
      return await performCaptureDocumentCopyWrite(ctx, target);
    });
  }

  async navigate(url: string, handle: PageHandle): Promise<void> {
    const page = this.resolvePageHandle(handle);
    const signal = currentOperatorRequestSignal();
    const docGenBefore = page.docGen;
    const sendOpts = {
      sessionId: page.cdpSessionId,
      timeoutMs: this.navigationTimeoutMs,
      ...(signal !== undefined ? { signal } : {}),
    };

    const loadController = new AbortController();
    const onExternalAbort = (): void => loadController.abort(signal?.reason);
    signal?.addEventListener("abort", onExternalAbort, { once: true });

    const deadline = Date.now() + this.navigationTimeoutMs;
    const waitOpts = {
      sessionId: page.cdpSessionId,
      timeoutMs: this.navigationTimeoutMs,
      signal: loadController.signal,
    };
    const loadPromise = this.client.waitForEvent("Page.loadEventFired", () => true, waitOpts);
    // Resolves with the time DOMContentLoaded arrived, so the post-DCL grace is
    // measured from that moment even if the Page.navigate reply comes later.
    let dclAt = 0;
    const dclPromise = this.client
      .waitForEvent(
        "Page.domContentEventFired",
        () => {
          dclAt = Date.now();
          return true;
        },
        waitOpts,
      )
      .then(() => dclAt);
    // Prevent unhandled rejection if `Page.navigate` itself fails first.
    loadPromise.catch(() => undefined);
    dclPromise.catch(() => undefined);

    try {
      const navRes = await this.client.send<{
        frameId?: string;
        loaderId?: string;
        errorText?: string;
      }>("Page.navigate", { url }, sendOpts);
      if (navRes.errorText !== undefined && navRes.errorText.length > 0) {
        loadController.abort(new Error("navigation_failed"));
        throw new Error(`navigation_failed: ${navRes.errorText}`);
      }

      if (navRes.loaderId !== undefined) {
        await this.awaitDocumentReady(loadPromise, dclPromise, deadline);
      } else {
        loadController.abort(new Error("same_document_navigation"));
      }
    } catch (err) {
      loadController.abort(err);
      if (err instanceof CdpAbortedError || err instanceof CdpTimeoutError || signal?.aborted) {
        await this.client
          .send("Page.stopLoading", undefined, {
            sessionId: page.cdpSessionId,
            timeoutMs: 2_000,
          })
          .catch(() => undefined);
      }
      throw err;
    } finally {
      signal?.removeEventListener("abort", onExternalAbort);
      // Release whichever event waiter is still pending (load after the
      // post-DCL grace, or DCL after a fast load).
      loadController.abort(new Error("navigation_settled"));
    }

    if (signal?.aborted) {
      throw new CdpAbortedError("Page.navigate");
    }

    let treeRes: { frameTree: CdpFrameTree } | null;
    try {
      treeRes = await this.client.send<{ frameTree: CdpFrameTree }>(
        "Page.getFrameTree",
        undefined,
        {
          sessionId: page.cdpSessionId,
          timeoutMs: this.actionTimeoutMs,
          ...(signal !== undefined ? { signal } : {}),
        },
      );
    } catch (err) {
      if (err instanceof CdpAbortedError || signal?.aborted) {
        throw err instanceof CdpAbortedError ? err : new CdpAbortedError("Page.getFrameTree");
      }
      treeRes = null;
    }

    if (signal?.aborted) {
      throw new CdpAbortedError("Page.navigate");
    }

    if (treeRes !== null) {
      page.mainCdpFrameId = treeRes.frameTree.frame.id;
      page.url = treeRes.frameTree.frame.url
        ? `${treeRes.frameTree.frame.url}${treeRes.frameTree.frame.urlFragment ?? ""}`
        : url;
      page.origin = safeOriginFromUrl(page.url);
      this.syncFrameTree(page, treeRes.frameTree, page.cdpSessionId, null);
    } else {
      page.url = url;
      page.origin = safeOriginFromUrl(url);
    }

    // Ensure docGen monotonically advances on explicit navigate() even if URL
    // was already committed via fragment/same-url reload.
    if (page.docGen === docGenBefore) {
      this.bumpPageDocGen(page);
    }
  }

  /**
   * Resolves once the new document fired its load event, or once it fired
   * DOMContentLoaded and the load event then did not arrive within the
   * post-DCL grace window, measured from when DOMContentLoaded arrived and
   * clamped to the navigation deadline. Rejects with
   * the waiter's CdpTimeoutError when neither event fired in time, and with
   * CdpAbortedError when the request is cancelled.
   */
  private async awaitDocumentReady(
    loadPromise: Promise<unknown>,
    dclPromise: Promise<number>,
    deadline: number,
  ): Promise<void> {
    const loaded = loadPromise.then(() => "load" as const);
    loaded.catch(() => undefined);
    const first = await Promise.race([loaded, dclPromise]);
    if (first === "load") return;

    const graceEnd = Math.min(first + this.postDclLoadGraceMs, deadline);
    const graceMs = Math.max(0, graceEnd - Date.now());
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        // DCL already fired, so a load-wait timeout here counts as ready;
        // aborts and transport errors still propagate.
        loaded.catch((err: unknown) => {
          if (err instanceof CdpTimeoutError) return "grace" as const;
          throw err;
        }),
        new Promise<"grace">((resolve) => {
          graceTimer = setTimeout(() => resolve("grace"), graceMs);
        }),
      ]);
    } finally {
      if (graceTimer !== undefined) clearTimeout(graceTimer);
    }
  }

  private assertNoPendingDialog(page: InternalPageState): void {
    if (this.pendingDialogs(page.pageId).length > 0) {
      throw new Error("native_dialog_pending: answer the observed dialog first");
    }
  }

  private async ensureTabActiveForInput(page: InternalPageState): Promise<void> {
    if (this.pages.size <= 1 && this.activePageId === page.pageId) return;
    await this.client
      .send("Page.bringToFront", undefined, {
        sessionId: page.cdpSessionId,
        timeoutMs: 2_000,
      })
      .catch(() => undefined);
    if (this.activePageId !== page.pageId) {
      await this.client
        .send("Target.activateTarget", { targetId: page.targetId }, { timeoutMs: 2_000 })
        .catch(() => undefined);
      this.activePageId = page.pageId;
    }
  }

  async click(
    target: OpaqueDriverTarget & { method: ClickMethod },
    handle: PageHandle,
  ): Promise<void> {
    const page = this.resolvePageHandle(handle);
    this.assertNoPendingDialog(page);
    // Pause Page.windowOpen attribution while resolving, hit-testing, and gliding
    // the pointer so pre-click background popups (even those inheriting transient
    // user activation from an earlier click) cannot be credited to this click.
    const scopesForPage = [...this.activeLineageScopes].filter(
      (s) => s.openerPageId === page.pageId,
    );
    for (const s of scopesForPage) s.acceptWindowOpen = false;
    const resumeScopes = (): void => {
      for (const s of scopesForPage) s.acceptWindowOpen = true;
    };
    try {
      await this.withInputLock(async () => {
        await this.ensureTabActiveForInput(page);
        const ctx = this.buildActionContext(page, handle);
        await performClick(ctx, target, { onBeforeClickDispatch: resumeScopes });
      });
    } finally {
      resumeScopes();
    }
  }

  async type(
    target: OpaqueDriverTarget,
    text: string,
    sealed: boolean | undefined,
    handle: PageHandle,
  ): Promise<void> {
    const page = this.resolvePageHandle(handle);
    this.assertNoPendingDialog(page);
    await this.withInputLock(async () => {
      await this.ensureTabActiveForInput(page);
      const ctx = this.buildActionContext(page, handle);
      await performType(ctx, target, text, sealed === true);
    });
  }

  async select(
    target: OpaqueDriverTarget,
    optionMatcher: string | undefined,
    handle: PageHandle,
  ): Promise<string> {
    const page = this.resolvePageHandle(handle);
    this.assertNoPendingDialog(page);
    return await this.withInputLock(async () => {
      await this.ensureTabActiveForInput(page);
      const ctx = this.buildActionContext(page, handle);
      return await performSelect(ctx, target, optionMatcher);
    });
  }

  async press(key: string, handle: PageHandle): Promise<void> {
    const page = this.resolvePageHandle(handle);
    this.assertNoPendingDialog(page);
    await this.withInputLock(async () => {
      await this.ensureTabActiveForInput(page);
      const ctx = this.buildActionContext(page, handle);
      await performPress(ctx, key);
    });
  }

  async scroll(
    direction: "up" | "down" | "top" | "bottom",
    handle: PageHandle,
    element?: OpaqueDriverTarget,
  ): Promise<void> {
    const page = this.resolvePageHandle(handle);
    this.assertNoPendingDialog(page);
    await this.withInputLock(async () => {
      await this.ensureTabActiveForInput(page);
      const ctx = this.buildActionContext(page, handle);
      await performScroll(ctx, direction, element);
    });
  }

  async screenshot(handle: PageHandle): Promise<DriverScreenshot> {
    this.assertNotCeremonySilenced("screenshot");
    const page = this.resolvePageHandle(handle);
    const epochBefore = this.ceremonyGate?.ceremonyEpoch;
    const signal = currentOperatorRequestSignal();

    const rectsBefore = await this.collectCardMaskRects(page);
    const shot = await this.client.send<{ data: string }>(
      "Page.captureScreenshot",
      { format: "png", fromSurface: true },
      {
        sessionId: page.cdpSessionId,
        timeoutMs: Math.min(8_000, this.actionTimeoutMs),
        ...(signal !== undefined ? { signal } : {}),
      },
    );
    let base64 = shot.data;
    const rectsAfter = await this.collectCardMaskRects(page);
    const rects = [...rectsBefore, ...rectsAfter];
    if (rects.length > 0) {
      try {
        base64 = await compositePngCardMasks(base64, rects);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(`card_mask_verification_failed: PNG compositing failed: ${detail}`);
      }
    }

    this.assertNotCeremonySilenced("screenshot");
    if (epochBefore !== undefined) {
      this.ceremonyGate?.assertCeremonyEpochUnchanged(epochBefore, "Screenshot");
    }
    return base64;
  }

  /**
   * Discover every viewport pixel rectangle holding a released PAN/CVV across
   * the main document, same-process iframes, cross-origin OOPIFs, and open or
   * closed shadow roots via pierced `DOM.getDocument({ depth: -1, pierce: true })`.
   *
   * Fails closed: if `cardMask.active` is true and mask discovery fails on any
   * live session, throws `card_mask_verification_failed` so an unmasked
   * screenshot is never returned.
   */
  private async collectCardMaskRects(page: InternalPageState): Promise<PixelMaskRect[]> {
    if (!this.cardMask.active) return [];
    const needles = this.cardMask.screenshotNeedles();
    const rects: PixelMaskRect[] = [];
    const ctx = this.buildActionContext(page, this.toOpaquePageInfo(page).handle, 4_000);

    try {
      const dprRaw = await this.client.evaluateInIsolatedWorld<number>({
        sessionId: page.cdpSessionId,
        frameId: page.mainCdpFrameId,
        worldName: "squirewright-dpr",
        timeoutMs: 2_000,
        expression: "Number(window.devicePixelRatio) || 1",
      });
      const dpr = Number.isFinite(dprRaw) && dprRaw > 0 ? dprRaw : 1;

      // Group live frames by CDP session so each session's pierced DOM tree is
      // walked once (piercing all open + closed shadow roots and same-process iframes).
      const sessionPrimaryFrame = new Map<string, LiveFrameRecord>();
      for (const frame of page.frames.values()) {
        if (frame.detached) continue;
        const live = this.toLiveFrameRecord(page, frame);
        if (!sessionPrimaryFrame.has(live.cdpSessionId) || live.isMainFrame) {
          sessionPrimaryFrame.set(live.cdpSessionId, live);
        }
      }

      interface PiercedMaskNode {
        backendNodeId: number;
        nodeType: number;
        nodeName: string;
        nodeValue?: string;
        attributes?: string[];
        children?: PiercedMaskNode[];
        shadowRoots?: PiercedMaskNode[];
        contentDocument?: PiercedMaskNode;
        frameId?: string;
      }

      const textMatchesNeedle = (text: string): boolean => {
        if (text.length === 0) return false;
        const digits = text.replace(/\D+/g, "");
        if (digits.length === 0) return false;
        if (needles.pans.some((p) => p.length >= 8 && digits.includes(p.slice(0, 8)))) return true;
        if (needles.cvvs.some((c) => c.length >= 3 && digits === c)) return true;
        return false;
      };

      const parseAttrs = (attrs?: string[]): Record<string, string> => {
        const out: Record<string, string> = {};
        if (attrs === undefined) return out;
        for (let i = 0; i + 1 < attrs.length; i += 2) {
          out[attrs[i]!] = attrs[i + 1]!;
        }
        return out;
      };

      for (const [sessionId, sessionFrame] of sessionPrimaryFrame) {
        const isOopifSession = sessionId !== page.cdpSessionId;
        let offsetX = 0;
        let offsetY = 0;
        if (isOopifSession) {
          const off = await computeFrameViewportOffset(ctx, sessionFrame);
          offsetX = off.offsetX;
          offsetY = off.offsetY;
        }

        const domRes = await this.client.send<{ root: PiercedMaskNode }>(
          "DOM.getDocument",
          { depth: -1, pierce: true },
          { sessionId, timeoutMs: 3_000 },
        );

        const guaranteedMaskNodes = new Map<number, { cdpFrameId: string; isElement: boolean }>();
        const inspectValueCandidates: Array<{ backendNodeId: number; cdpFrameId: string }> = [];

        const walk = (node: PiercedMaskNode, currentFrameId: string): void => {
          if (node.nodeType === 1) {
            const tag = node.nodeName.toLowerCase();
            const attrs = parseAttrs(node.attributes);
            const sealed =
              attrs["data-ts-sealed-payment"] !== undefined ||
              attrs["data-ts-card-mask"] !== undefined;
            const attrVal = attrs.value ?? "";

            // Narrow mask scope (AGENTS.md §11): mask ONLY explicitly registered
            // injected card nodes or nodes whose live value/text holds the
            // released PAN (>=8 digit prefix) or CVV — never blank or
            // merchant-last4 autocomplete-hinted fields.
            if (sealed || textMatchesNeedle(attrVal)) {
              guaranteedMaskNodes.set(node.backendNodeId, {
                cdpFrameId: currentFrameId,
                isElement: true,
              });
            } else if (
              tag === "input" ||
              tag === "textarea" ||
              attrs.contenteditable === "" ||
              attrs.contenteditable === "true"
            ) {
              inspectValueCandidates.push({
                backendNodeId: node.backendNodeId,
                cdpFrameId: currentFrameId,
              });
            }
          } else if (node.nodeType === 3 && typeof node.nodeValue === "string") {
            // Rendered text node holding PAN/CVV digits (outside inputs, including shadow roots).
            if (textMatchesNeedle(node.nodeValue)) {
              guaranteedMaskNodes.set(node.backendNodeId, {
                cdpFrameId: currentFrameId,
                isElement: false,
              });
            }
          }

          for (const c of node.children ?? []) walk(c, currentFrameId);
          for (const s of node.shadowRoots ?? []) walk(s, currentFrameId);
          if (node.contentDocument !== undefined) {
            walk(node.contentDocument, node.frameId ?? currentFrameId);
          }
        };
        walk(domRes.root, sessionFrame.cdpFrameId);

        // Inspect live runtime values of candidate inputs/textareas/contenteditables
        // inside isolated worlds (pierces closed shadow roots without Runtime.enable).
        for (const candidate of inspectValueCandidates) {
          const val = await callFunctionOnBackendNodeIsolated<string>(
            this.client,
            sessionId,
            candidate.cdpFrameId,
            candidate.backendNodeId,
            `function() {
              if (!this) return "";
              if (typeof this.value === "string") return this.value;
              if (this.isContentEditable) return this.textContent || "";
              return "";
            }`,
            [],
            { timeoutMs: 2_000, worldName: "squirewright-card-mask" },
          );
          if (textMatchesNeedle(val)) {
            guaranteedMaskNodes.set(candidate.backendNodeId, {
              cdpFrameId: candidate.cdpFrameId,
              isElement: true,
            });
          }
        }

        // Measure viewport box of every matched node (works for closed shadow roots & OOPIFs).
        // Per docs/observation-model.md §4.5: NEVER assume a failed box lookup
        // paints nothing. Only skip if we positively prove the node is disconnected
        // or genuinely unrendered; otherwise fail closed and withhold the PNG.
        for (const [backendNodeId, meta] of guaranteedMaskNodes) {
          let box: { x: number; y: number; width: number; height: number } | null = null;
          let boxError: unknown = null;
          try {
            box = await getElementViewportBox(this.client, sessionId, backendNodeId, {
              timeoutMs: 2_000,
            });
          } catch (err) {
            boxError = err;
          }
          if (box === null) {
            // Positively verify whether the node is genuinely unrendered; if
            // rendered OR if verification itself fails, fail closed!
            const provenUnrendered = await callFunctionOnBackendNodeIsolated<boolean>(
              this.client,
              sessionId,
              meta.cdpFrameId,
              backendNodeId,
              `function() {
                if (!this || !this.isConnected) return true;
                const el = this.nodeType === 1 ? this : this.parentElement;
                if (!el) return true;
                let cur = el;
                while (cur && cur.nodeType === 1) {
                  const s = getComputedStyle(cur);
                  if (s.display === "none" || s.visibility === "hidden" || s.visibility === "collapse") {
                    return true;
                  }
                  const root = cur.getRootNode ? cur.getRootNode() : null;
                  cur = cur.parentElement || (typeof ShadowRoot !== "undefined" && root instanceof ShadowRoot ? root.host : null);
                }
                const r = el.getBoundingClientRect();
                return r.width <= 0 || r.height <= 0;
              }`,
              [],
              { timeoutMs: 2_000, worldName: "squirewright-card-mask-verify" },
            );
            if (provenUnrendered !== true) {
              const detail = boxError instanceof Error ? boxError.message : String(boxError);
              throw new Error(
                `protected card node ${backendNodeId} geometry could not be verified: ${detail}`,
              );
            }
            continue;
          }
          if (box.width > 0 && box.height > 0) {
            rects.push({
              x: (box.x + offsetX) * dpr,
              y: (box.y + offsetY) * dpr,
              width: box.width * dpr,
              height: box.height * dpr,
            });
          }
        }
      }
      return rects;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`card_mask_verification_failed: ${detail}`);
    }
  }

  async observe(
    handle: PageHandle,
    settleOrOptions?: boolean | ObserveOptions,
    modeArg?: ObserveMode,
  ): Promise<PageCapture> {
    const page = this.resolvePageHandle(handle);
    const opts =
      typeof settleOrOptions === "object" && settleOrOptions !== null ? settleOrOptions : undefined;
    const restricted = opts?.restricted === true;
    const mode: ObserveMode = opts?.mode ?? modeArg ?? (restricted ? "ax" : "full");
    const settlePage = opts !== undefined ? opts.settlePage === true : settleOrOptions === true;

    if (restricted && mode === "full") {
      throw new BrokerRefusal(
        "restricted_observe_blocks_full",
        'mode "full" is disallowed when restricted observe is active',
      );
    }

    if (settlePage) {
      await new Promise<void>((resolve) => setTimeout(resolve, 60));
    }

    await this.listFrames(handle);

    const frameDescriptors: ObserveFrameDescriptor[] = [];
    for (const frame of page.frames.values()) {
      if (frame.detached) continue;
      const live = this.toLiveFrameRecord(page, frame);
      frameDescriptors.push({
        cdpFrameId: live.cdpFrameId,
        frameId: live.frameId,
        framePath: live.framePath,
        frameOrigin: live.origin,
        frameUrl: live.url,
        cdpSessionId: live.cdpSessionId,
        isMainFrame: live.isMainFrame,
      });
    }

    const signal = currentOperatorRequestSignal();
    const capture = await observeSquirewrightPage({
      client: this.client,
      mainSessionId: page.cdpSessionId,
      frames: frameDescriptors,
      mode,
      ...(restricted ? { restricted: true } : {}),
      ...(opts?.maxFieldBytes !== undefined ? { maxFieldBytes: opts.maxFieldBytes } : {}),
      ...(opts?.maxTotalBytes !== undefined ? { maxTotalBytes: opts.maxTotalBytes } : {}),
      ...(opts?.maxElements !== undefined ? { maxElements: opts.maxElements } : {}),
      timeoutMs: this.actionTimeoutMs,
      ...(signal !== undefined ? { signal } : {}),
      mintRef: (binding) => {
        const liveFrame = page.frames.get(binding.cdpFrameId);
        const frameTarget: FrameTarget | undefined =
          liveFrame !== undefined && binding.cdpFrameId !== page.mainCdpFrameId
            ? {
                frameId: binding.frameId,
                framePath: binding.framePath,
                frameOrigin: binding.frameOrigin,
                frameUrl: binding.frameUrl,
                frameDocGen: liveFrame.frameDocGen,
              }
            : undefined;
        const ref = asOpaqueTargetRef(`ref_${randomUUID()}`);
        this.targetRefs.set(ref, {
          pageId: page.pageId,
          docGen: page.docGen,
          selector: binding.selector,
          backendNodeId: binding.backendNodeId,
          cdpSessionId: binding.cdpSessionId,
          cdpFrameId: binding.cdpFrameId,
          ...(frameTarget !== undefined ? { frame: frameTarget } : {}),
        });
        return ref;
      },
      onBindings: (newBindings) => {
        for (const b of newBindings) {
          this.observedBindings.set(b.observationIdentity, b);
        }
      },
    });

    return this.cardMask.active ? this.cardMask.maskCapture(capture) : capture;
  }

  async evaluate(handle: PageHandle, expression: string): Promise<unknown> {
    this.assertNotCeremonySilenced("page.evaluate");
    const page = this.resolvePageHandle(handle);
    const signal = currentOperatorRequestSignal();
    const res = await this.client.send<{
      result?: { value?: unknown };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>(
      "Runtime.evaluate",
      {
        expression: `(0, eval)(${JSON.stringify(expression)})`,
        returnByValue: true,
        awaitPromise: true,
      },
      {
        sessionId: page.cdpSessionId,
        timeoutMs: this.actionTimeoutMs,
        ...(signal !== undefined ? { signal } : {}),
      },
    );
    if (res.exceptionDetails !== undefined) {
      throw new Error(
        res.exceptionDetails.exception?.description ??
          res.exceptionDetails.text ??
          "page_evaluate_failed",
      );
    }
    return res.result?.value;
  }

  async evaluateInFrame(
    handle: PageHandle,
    frameInfo: OpaqueFrameInfo,
    expression: string,
  ): Promise<unknown> {
    this.assertNotCeremonySilenced("page.frame.evaluate");
    const page = this.resolvePageHandle(handle);
    assertSameOriginEvaluate(page.origin, frameInfo.frameOrigin);

    const live = this.resolvePinnedFrame(page, {
      frameId: frameInfo.frameId,
      framePath: frameInfo.framePath,
      frameOrigin: frameInfo.frameOrigin,
      frameUrl: frameInfo.frameUrl,
      frameDocGen: frameInfo.frameDocGen,
    });
    assertSameOriginEvaluate(page.origin, live.origin);

    const signal = currentOperatorRequestSignal();
    const sendOpts = {
      sessionId: live.cdpSessionId,
      timeoutMs: this.actionTimeoutMs,
      ...(signal !== undefined ? { signal } : {}),
    };

    if (live.isMainFrame || live.cdpSessionId !== page.cdpSessionId) {
      const res = await this.client.send<{
        result?: { value?: unknown };
        exceptionDetails?: { text?: string; exception?: { description?: string } };
      }>(
        "Runtime.evaluate",
        {
          expression: `(0, eval)(${JSON.stringify(expression)})`,
          returnByValue: true,
          awaitPromise: true,
        },
        sendOpts,
      );
      if (res.exceptionDetails !== undefined) {
        throw new Error(
          res.exceptionDetails.exception?.description ??
            res.exceptionDetails.text ??
            "frame_evaluate_failed",
        );
      }
      return res.result?.value;
    }

    // Same-process child frame: resolve contentDocument in its own main world
    // via `DOM.getFrameOwner` + `DOM.describeNode` + `DOM.resolveNode`, then
    // evaluate on `defaultView` with zero `Runtime.enable`.
    const owner = await this.client.send<{ backendNodeId?: number }>(
      "DOM.getFrameOwner",
      { frameId: live.cdpFrameId },
      sendOpts,
    );
    if (owner.backendNodeId === undefined) {
      throw new BrokerRefusal("frame_replaced_mid_fill", "Frame owner unavailable");
    }
    const desc = await this.client.send<{
      node: { contentDocument?: { backendNodeId: number } };
    }>("DOM.describeNode", { backendNodeId: owner.backendNodeId, depth: 1 }, sendOpts);
    const docBackendId = desc.node.contentDocument?.backendNodeId;
    if (docBackendId === undefined) {
      throw new BrokerRefusal("frame_replaced_mid_fill", "Frame document unavailable");
    }
    const resolvedDoc = await this.client.send<{ object?: { objectId?: string } }>(
      "DOM.resolveNode",
      { backendNodeId: docBackendId },
      sendOpts,
    );
    const objectId = resolvedDoc.object?.objectId;
    if (objectId === undefined) {
      throw new BrokerRefusal("frame_replaced_mid_fill", "Frame document object unavailable");
    }
    try {
      const res = await this.client.send<{
        result?: { value?: unknown };
        exceptionDetails?: { text?: string; exception?: { description?: string } };
      }>(
        "Runtime.callFunctionOn",
        {
          objectId,
          functionDeclaration: `function(expr) { return this.defaultView.eval(expr); }`,
          arguments: [{ value: expression }],
          returnByValue: true,
          awaitPromise: true,
        },
        sendOpts,
      );
      if (res.exceptionDetails !== undefined) {
        throw new Error(
          res.exceptionDetails.exception?.description ??
            res.exceptionDetails.text ??
            "frame_evaluate_failed",
        );
      }
      return res.result?.value;
    } finally {
      await this.client
        .send(
          "Runtime.releaseObject",
          { objectId },
          {
            sessionId: live.cdpSessionId,
            timeoutMs: 2_000,
          },
        )
        .catch(() => undefined);
    }
  }

  /** Helper for internal Tier-1 CAPTCHA probing in an isolated world (zero `Runtime.enable`). */
  async probeFrameIsolatedWorld<T = unknown>(
    handle: PageHandle,
    frameId: string,
    expression: string,
  ): Promise<T> {
    const page = this.resolvePageHandle(handle);
    const target = [...page.frames.values()].find((f) => !f.detached && f.frameId === frameId);
    if (target === undefined) {
      throw new Error("frame_not_found");
    }
    return await this.client.evaluateInIsolatedWorld<T>({
      sessionId: target.cdpSessionId,
      frameId: target.cdpFrameId,
      worldName: "squirewright-probe",
      expression,
      timeoutMs: 3_000,
    });
  }

  /** Helper for Tier-1 CAPTCHA: click the center of an iframe element on the parent page. */
  async clickFrameCenter(handle: PageHandle, frameId: string): Promise<void> {
    const page = this.resolvePageHandle(handle);
    const target = [...page.frames.values()].find((f) => !f.detached && f.frameId === frameId);
    if (target === undefined) throw new Error("frame_not_found");
    const live = this.toLiveFrameRecord(page, target);
    const parent =
      live.parentCdpFrameId !== null ? page.frames.get(live.parentCdpFrameId) : undefined;
    if (parent === undefined) throw new Error("frame_owner_not_found");

    const owner = await this.client.send<{ backendNodeId?: number }>(
      "DOM.getFrameOwner",
      { frameId: live.cdpFrameId },
      { sessionId: parent.cdpSessionId, timeoutMs: this.actionTimeoutMs },
    );
    if (owner.backendNodeId === undefined) throw new Error("frame_owner_not_found");

    const box = await getElementViewportBox(this.client, parent.cdpSessionId, owner.backendNodeId, {
      timeoutMs: this.actionTimeoutMs,
    });
    const ctx = this.buildActionContext(page, handle);
    const parentLive = this.toLiveFrameRecord(page, parent);
    const parentOffset = parentLive.isMainFrame
      ? { offsetX: 0, offsetY: 0 }
      : await computeFrameViewportOffset(ctx, parentLive);

    const point: PointerPoint = {
      x: parentOffset.offsetX + box.x + Math.min(36, box.width / 2),
      y: parentOffset.offsetY + box.y + box.height / 2,
    };
    const nextPtr = await dispatchHumanClick(this.client, page.cdpSessionId, page.pointer, point, {
      humanize: this.humanize,
      ...(this.rng !== undefined ? { rng: this.rng } : {}),
      timeoutMs: this.actionTimeoutMs,
    });
    page.pointer = nextPtr;
  }

  private findLiveFrame(page: InternalPageState, frameId: string): InternalFrameState {
    const target = [...page.frames.values()].find((f) => !f.detached && f.frameId === frameId);
    if (target === undefined) throw new Error("frame_not_found");
    return target;
  }

  /**
   * Viewport origin of the CDP session that owns `frame`. Box models from the
   * main page session are already top-level viewport coordinates; OOPIF
   * sessions report coordinates relative to their own root frame.
   */
  private async sessionRootOffset(
    page: InternalPageState,
    frame: InternalFrameState,
    depth: number,
  ): Promise<{ x: number; y: number }> {
    let cur = frame;
    while (cur.parentCdpFrameId !== null) {
      const parent = page.frames.get(cur.parentCdpFrameId);
      if (parent === undefined || parent.cdpSessionId !== cur.cdpSessionId) break;
      cur = parent;
    }
    if (cur.cdpSessionId === page.cdpSessionId) return { x: 0, y: 0 };
    return await this.frameContentOffset(page, cur, depth + 1);
  }

  private async frameOwnerBox(
    page: InternalPageState,
    frame: InternalFrameState,
    which: "border" | "content",
    depth: number,
  ): Promise<{ x: number; y: number; width: number; height: number } | null> {
    if (depth > 12) throw new Error("frame_depth_exceeded");
    const parent =
      frame.parentCdpFrameId !== null ? page.frames.get(frame.parentCdpFrameId) : undefined;
    if (parent === undefined) throw new Error("frame_owner_not_found");
    const sendOpts = { sessionId: parent.cdpSessionId, timeoutMs: this.actionTimeoutMs };
    const owner = await this.client.send<{ backendNodeId?: number }>(
      "DOM.getFrameOwner",
      { frameId: frame.cdpFrameId },
      sendOpts,
    );
    if (owner.backendNodeId === undefined) throw new Error("frame_owner_not_found");
    const model = await this.client
      .send<{
        model?: { border?: number[]; content?: number[] };
      }>("DOM.getBoxModel", { backendNodeId: owner.backendNodeId }, sendOpts)
      .catch(() => null);
    const quad = which === "content" ? model?.model?.content : model?.model?.border;
    if (quad === undefined || quad.length < 8) return null;
    const xs = [quad[0]!, quad[2]!, quad[4]!, quad[6]!];
    const ys = [quad[1]!, quad[3]!, quad[5]!, quad[7]!];
    const root = await this.sessionRootOffset(page, parent, depth);
    return {
      x: Math.min(...xs) + root.x,
      y: Math.min(...ys) + root.y,
      width: Math.max(...xs) - Math.min(...xs),
      height: Math.max(...ys) - Math.min(...ys),
    };
  }

  private async frameContentOffset(
    page: InternalPageState,
    frame: InternalFrameState,
    depth = 0,
  ): Promise<{ x: number; y: number }> {
    if (frame.cdpFrameId === page.mainCdpFrameId) return { x: 0, y: 0 };
    const box = await this.frameOwnerBox(page, frame, "content", depth);
    if (box === null) throw new Error("element_not_visible: frame owner has no layout box");
    return { x: box.x, y: box.y };
  }

  /** CAPTCHA helper: `<iframe>` owner border box in top-level viewport CSS px (null when not laid out). */
  async getFrameOwnerViewportBox(
    handle: PageHandle,
    frameId: string,
  ): Promise<CaptchaViewportBox | null> {
    const page = this.resolvePageHandle(handle);
    const frame = this.findLiveFrame(page, frameId);
    if (frame.cdpFrameId === page.mainCdpFrameId) return null;
    return await this.frameOwnerBox(page, frame, "border", 0);
  }

  /** CAPTCHA helper: frame content origin in top-level viewport CSS px. */
  async getFrameViewportOffset(
    handle: PageHandle,
    frameId: string,
  ): Promise<{ x: number; y: number }> {
    const page = this.resolvePageHandle(handle);
    return await this.frameContentOffset(page, this.findLiveFrame(page, frameId));
  }

  /**
   * CAPTCHA helper: find a checkbox (`input[type=checkbox]` or `[role=checkbox]`)
   * inside `frameId` over the pierced DOM (`DOM.getDocument({ pierce: true })`),
   * preferring ones inside open or CLOSED shadow roots, and return its center in
   * top-level viewport CSS px. Returns null when none has a layout box.
   */
  async locateFrameCheckbox(handle: PageHandle, frameId: string): Promise<PointerPoint | null> {
    const page = this.resolvePageHandle(handle);
    const frame = this.findLiveFrame(page, frameId);
    const sendOpts = { sessionId: frame.cdpSessionId, timeoutMs: this.actionTimeoutMs };

    interface PiercedNode {
      backendNodeId: number;
      nodeType: number;
      nodeName: string;
      attributes?: string[];
      children?: PiercedNode[];
      shadowRoots?: PiercedNode[];
      contentDocument?: PiercedNode;
      frameId?: string;
    }
    const doc = await this.client.send<{ root: PiercedNode }>(
      "DOM.getDocument",
      { depth: -1, pierce: true },
      sendOpts,
    );

    const findOwnerDoc = (node: PiercedNode): PiercedNode | null => {
      if (node.frameId === frame.cdpFrameId && node.contentDocument !== undefined) {
        return node.contentDocument;
      }
      for (const c of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) {
        const found = findOwnerDoc(c);
        if (found !== null) return found;
      }
      if (node.contentDocument !== undefined) return findOwnerDoc(node.contentDocument);
      return null;
    };
    const isSessionRoot =
      frame.parentCdpFrameId === null ||
      page.frames.get(frame.parentCdpFrameId)?.cdpSessionId !== frame.cdpSessionId;
    const searchRoot = isSessionRoot ? doc.root : findOwnerDoc(doc.root);
    if (searchRoot === null) return null;

    const candidates: Array<{ backendNodeId: number; inShadow: boolean }> = [];
    const walk = (node: PiercedNode, inShadow: boolean): void => {
      if (node.nodeType === 1) {
        const attrs: Record<string, string> = {};
        const raw = node.attributes ?? [];
        for (let i = 0; i + 1 < raw.length; i += 2) attrs[raw[i]!.toLowerCase()] = raw[i + 1]!;
        const name = node.nodeName.toUpperCase();
        if (
          (name === "INPUT" && (attrs.type ?? "").toLowerCase() === "checkbox") ||
          (attrs.role ?? "").toLowerCase() === "checkbox"
        ) {
          candidates.push({ backendNodeId: node.backendNodeId, inShadow });
        }
      }
      for (const c of node.children ?? []) walk(c, inShadow);
      for (const s of node.shadowRoots ?? []) walk(s, true);
      // Never descend into nested frame documents: they are other frames.
    };
    walk(searchRoot, false);
    candidates.sort((a, b) => Number(b.inShadow) - Number(a.inShadow));

    const root = await this.sessionRootOffset(page, frame, 0);
    for (const c of candidates.slice(0, 8)) {
      const box = await getElementViewportBox(this.client, frame.cdpSessionId, c.backendNodeId, {
        timeoutMs: this.actionTimeoutMs,
      }).catch(() => null);
      if (box === null || box.width < 4 || box.height < 4) continue;
      return { x: root.x + box.x + box.width / 2, y: root.y + box.y + box.height / 2 };
    }
    return null;
  }

  private humanInputOptions(): { humanize: boolean; rng?: RandomSource; timeoutMs: number } {
    return {
      humanize: this.humanize,
      ...(this.rng !== undefined ? { rng: this.rng } : {}),
      timeoutMs: this.actionTimeoutMs,
    };
  }

  /** CAPTCHA helper: humanized raw-CDP click at a top-level viewport point. */
  async humanClickAt(handle: PageHandle, point: PointerPoint): Promise<void> {
    const page = this.resolvePageHandle(handle);
    this.assertNoPendingDialog(page);
    await this.withInputLock(async () => {
      await this.ensureTabActiveForInput(page);
      page.pointer = await dispatchHumanClick(
        this.client,
        page.cdpSessionId,
        page.pointer,
        point,
        this.humanInputOptions(),
      );
    });
  }

  /** CAPTCHA helper: humanized raw-CDP drag (button always released). */
  async humanDrag(handle: PageHandle, from: PointerPoint, to: PointerPoint): Promise<void> {
    const page = this.resolvePageHandle(handle);
    this.assertNoPendingDialog(page);
    await this.withInputLock(async () => {
      await this.ensureTabActiveForInput(page);
      page.pointer = await dispatchHumanDrag(this.client, page.cdpSessionId, from, to, {
        ...this.humanInputOptions(),
        approachFrom: page.pointer,
      });
    });
  }

  /** CAPTCHA helper: humanized press-and-hold (button always released). */
  async humanHold(
    handle: PageHandle,
    at: PointerPoint,
    options: { maxHoldMs: number; isDone: () => Promise<boolean>; signal?: AbortSignal },
  ): Promise<HumanHoldResult> {
    const page = this.resolvePageHandle(handle);
    this.assertNoPendingDialog(page);
    return await this.withInputLock(async () => {
      await this.ensureTabActiveForInput(page);
      const result = await dispatchHumanHold(this.client, page.cdpSessionId, at, {
        ...this.humanInputOptions(),
        approachFrom: page.pointer,
        maxHoldMs: options.maxHoldMs,
        isDone: options.isDone,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });
      page.pointer = result.point;
      return result;
    });
  }

  /** CAPTCHA helper: humanized text entry into the focused control. */
  async humanTypeText(handle: PageHandle, text: string): Promise<void> {
    const page = this.resolvePageHandle(handle);
    this.assertNoPendingDialog(page);
    await this.withInputLock(async () => {
      await this.ensureTabActiveForInput(page);
      await dispatchHumanType(this.client, page.cdpSessionId, text, this.humanInputOptions());
    });
  }

  /**
   * CAPTCHA helper: PNG of a viewport region (CSS px). Refuses during ceremonies
   * and while released card values are being masked, so a CAPTCHA crop can never
   * carry a revealed secret. Callers must also check the broker's pre-reveal fence.
   */
  async captureCaptchaRegion(handle: PageHandle, clip: CaptchaViewportBox): Promise<string> {
    this.assertNotCeremonySilenced("captcha screenshot");
    if (this.cardMask.active) {
      throw new Error("captcha_screenshot_withheld: card values are released");
    }
    const page = this.resolvePageHandle(handle);
    const epochBefore = this.ceremonyGate?.ceremonyEpoch;
    const shot = await this.client.send<{ data: string }>(
      "Page.captureScreenshot",
      {
        format: "png",
        fromSurface: true,
        clip: {
          x: Math.max(0, clip.x),
          y: Math.max(0, clip.y),
          width: Math.max(1, clip.width),
          height: Math.max(1, clip.height),
          scale: 1,
        },
      },
      { sessionId: page.cdpSessionId, timeoutMs: Math.min(8_000, this.actionTimeoutMs) },
    );
    this.assertNotCeremonySilenced("captcha screenshot");
    if (epochBefore !== undefined) {
      this.ceremonyGate?.assertCeremonyEpochUnchanged(epochBefore, "Screenshot");
    }
    return shot.data;
  }

  async close(): Promise<void> {
    if (this.closed && this.isProcessExited) return;
    if (!this.closed) {
      this.closed = true;
      this.unbindCeremonyGateFn?.();
      if (this.attachOnlyOwned && this.createdTargetIds.size > 0 && !this.client.isClosed) {
        for (const targetId of [...this.createdTargetIds]) {
          await this.closeCreatedTarget(targetId);
        }
      }
      for (const unsub of this.unsubscribers) unsub();
      this.unsubscribers.length = 0;
      for (const page of this.pages.values()) page.closed = true;
      this.pendingClosedPopupCandidates.clear();
    }
    let closeError: unknown;
    try {
      await this.launcher.close();
    } catch (error) {
      closeError = error;
    }
    if (this.ownsDownloadDir && closeError === undefined) {
      rmSync(this.downloadDir, { recursive: true, force: true });
    }
    if (closeError !== undefined) {
      throw closeError;
    }
  }
}
