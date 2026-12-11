// Contract C — the opaque browser-driver interface (Milestone 0 / vNext).
//
// Zero Playwright `Page` or `ElementHandle` types appear anywhere in this
// contract. Every handle (`ContextHandle`, `PageHandle`, `OpaqueTargetRef`) is
// an opaque, broker-minted identifier paired with a `DocumentGeneration`, and
// every verb — including `screenshot(page)` — requires an explicit `PageHandle`.
//
// `BrowserController` continues to satisfy `BrowserDriver` via contravariant
// legacy overloads so all existing `1.2.xx` MCP tools keep working unchanged.

import type { BrowserUseCapture } from "../browser-use-capture.js";

/** Opaque identifier for a browser context managed by the broker. */
export type OpaqueContextId = string & { readonly __brand: "OpaqueContextId" };

/** Opaque identifier for a single page/tab managed by the broker. */
export type OpaquePageId = string & { readonly __brand: "OpaquePageId" };

/** Monotonic document generation counter bumped on top-document or frame navigation. */
export type DocumentGeneration = number & { readonly __brand: "DocumentGeneration" };

/** Opaque element reference minted by the driver/broker for a specific document generation. */
export type OpaqueTargetRef = string & { readonly __brand: "OpaqueTargetRef" };

export function asOpaqueContextId(value: string): OpaqueContextId {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error("invalid_context_id");
  }
  return value as OpaqueContextId;
}

export function asOpaquePageId(value: string): OpaquePageId {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error("invalid_page_id");
  }
  return value as OpaquePageId;
}

export function asDocumentGeneration(value: number): DocumentGeneration {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error("invalid_document_generation");
  }
  return value as DocumentGeneration;
}

export function asOpaqueTargetRef(value: string): OpaqueTargetRef {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error("invalid_target_ref");
  }
  return value as OpaqueTargetRef;
}

/** Opaque handle naming a browser context without exposing driver internals. */
export interface ContextHandle {
  readonly contextId: OpaqueContextId;
}

/**
 * Opaque handle naming a specific page inside a context.
 * When `docGen` is present, the driver/broker rejects stale-document dispatch.
 */
export interface PageHandle {
  readonly contextId: OpaqueContextId;
  readonly pageId: OpaquePageId;
  readonly docGen?: DocumentGeneration;
}

export function isPageHandle(value: unknown): value is PageHandle {
  if (value === null || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.contextId !== "string" || candidate.contextId.length === 0) return false;
  if (typeof candidate.pageId !== "string" || candidate.pageId.length === 0) return false;
  if (
    candidate.docGen !== undefined &&
    (typeof candidate.docGen !== "number" ||
      !Number.isInteger(candidate.docGen) ||
      candidate.docGen < 0)
  ) {
    return false;
  }
  return true;
}

/** Frame identity (origin + path + optional id/generation) captured from a fresh observation. */
export interface FrameTarget {
  frameId?: string;
  framePath: string;
  frameOrigin: string;
  frameUrl: string;
  frameDocGen?: DocumentGeneration;
}

/** Opaque descriptor for a frame inside an opaque page. */
export interface OpaqueFrameInfo {
  readonly frameId: string;
  readonly framePath: string;
  readonly frameOrigin: string;
  readonly frameUrl: string;
  readonly frameDocGen: DocumentGeneration;
  readonly isMainFrame: boolean;
  readonly isCrossOrigin: boolean;
}

/** Opaque descriptor for a live page managed by the driver. */
export interface OpaquePageInfo {
  readonly handle: PageHandle & { readonly docGen: DocumentGeneration };
  readonly url: string;
  readonly origin: string;
  readonly title?: string;
  readonly openerPageId?: OpaquePageId | null;
  readonly triggeringActionId?: string | null;
}

/** Action-correlated tab lineage record emitted on click/navigate receipts. */
export interface ActionTabLineageEntry {
  readonly contextId: OpaqueContextId;
  readonly pageId: OpaquePageId;
  readonly docGen?: DocumentGeneration;
  readonly url: string;
  readonly origin: string;
  readonly openerPageId?: OpaquePageId | null;
  readonly triggeringActionId?: string;
  readonly reusedNamedWindow?: boolean;
  readonly closed?: boolean;
}

export interface ActionTabLineageDelta {
  readonly openerPageId: OpaquePageId | null;
  readonly triggeringActionId: string;
  readonly openedPages: ActionTabLineageEntry[];
  readonly closedPages: ActionTabLineageEntry[];
}

/**
 * What an opaque driver verb acts on. Never carries Playwright `ElementHandle`.
 */
export type OpaqueDriverTarget =
  | { kind: "selector"; selector: string } // element on the target page
  | { kind: "frame"; frame: FrameTarget; selector: string } // element inside a child frame
  | { kind: "ref"; ref: OpaqueTargetRef; frame?: FrameTarget }; // broker-registered opaque ref

/** Alias for consumers importing the opaque target union as `DriverTarget`. */
export type DriverTarget = OpaqueDriverTarget;

/** How `click` dispatches. Only `click` reads this; the other verbs ignore it. */
export type ClickMethod = "click" | "js_click";

/** Base64 image bytes from `screenshot` (today's return shape). */
export type DriverScreenshot = string;

/** Raw serializer capture returned by `observe` (Contract D input). */
export type PageCapture = BrowserUseCapture;

/** Observation depth mode: fast pruned AX tree (`"ax"`) or deep layout/listener capture (`"full"`). */
export type ObserveMode = "ax" | "full";

export interface ObserveOptions {
  settlePage?: boolean;
  mode?: ObserveMode;
  /** Strip raw values, live-region text, DOM text nodes, and block `mode: "full"` fallback. */
  restricted?: boolean;
  /** Per-field UTF-8 byte cap for bounded AX mode (default 256). */
  maxFieldBytes?: number;
  /** Total UTF-8 byte cap for bounded AX output (default 65536). */
  maxTotalBytes?: number;
  /** Maximum number of elements retained in bounded AX mode (default 200). */
  maxElements?: number;
}

export interface BrowserDriver {
  // 1 navigate
  navigate(url: string, page: PageHandle): Promise<void>;
  // 2 click (dispatch evidence is the driver's business; never a page verdict)
  click(target: OpaqueDriverTarget & { method: ClickMethod }, page: PageHandle): Promise<void>;
  // 3 type
  type(
    target: OpaqueDriverTarget,
    text: string,
    sealed: boolean | undefined,
    page: PageHandle,
  ): Promise<void>;
  // 4 select (returns the committed option text)
  select(
    target: OpaqueDriverTarget,
    optionMatcher: string | undefined,
    page: PageHandle,
  ): Promise<string>;
  // 5 press
  press(key: string, page: PageHandle): Promise<void>;
  // 6 scroll
  scroll(
    direction: "up" | "down" | "top" | "bottom",
    page: PageHandle,
    element?: OpaqueDriverTarget,
  ): Promise<void>;
  // 7 screenshot (explicit page required)
  screenshot(page: PageHandle): Promise<DriverScreenshot>;
  // the ONE hook into the serializer: raw capture only, never a formatted observation
  observe(
    page: PageHandle,
    settleOrOptions?: boolean | ObserveOptions,
    mode?: ObserveMode,
  ): Promise<PageCapture>;
}

/**
 * Extended opaque browser backend consumed by the broker's REPL bridge.
 * Adds multi-page management, opaque frame inspection, and same-origin
 * evaluation without ever leaking Playwright `Page` or `ElementHandle` types.
 */
export interface ReplDriverBackend extends BrowserDriver {
  listPages(): Promise<OpaquePageInfo[]>;
  currentPage(): Promise<OpaquePageInfo>;
  newPage(opts?: { url?: string }): Promise<OpaquePageInfo>;
  closePage(page: PageHandle): Promise<void>;
  newContext?(opts?: { ephemeral?: boolean; url?: string }): Promise<OpaquePageInfo>;
  closeContext?(contextId: OpaqueContextId): Promise<boolean>;
  listFrames(page: PageHandle): Promise<OpaqueFrameInfo[]>;
  resolveFrameInfo(
    page: PageHandle,
    frameRef: { frameId?: string; framePath?: string },
  ): Promise<OpaqueFrameInfo | null>;
  resolveTargetRefInfo?(
    page: PageHandle,
    ref: OpaqueTargetRef,
  ): Promise<{
    selector: string;
    frame?: FrameTarget;
    preserveRef?: boolean;
    stale?: boolean;
    /** Stable broker-internal DOM node identity for exact target matching across fresh refs. */
    nodeIdentity?: string;
  } | null>;
  /** Read raw text/value of a single pinned DOM element strictly inside the broker (never exposed to planner). */
  readCaptureElement?(
    page: PageHandle,
    target: OpaqueDriverTarget,
  ): Promise<{ value: string; tag: string }>;
  /** Read exact untrimmed current value of an input/editable element strictly inside the broker (for rollback snapshots). */
  readInputValue?(page: PageHandle, target: OpaqueDriverTarget): Promise<string>;
  /**
   * Document-bound atomic OTP fill across 1..N targets in the same frame/document:
   * pre-flights all boxes, checks cancelable `beforeinput`, writes and verifies
   * every value BEFORE emitting `input`/`change` events, and restores prior values
   * if any write is rejected or tampered with.
   */
  fillOtpGroup?(
    page: PageHandle,
    targets: readonly OpaqueDriverTarget[],
    values: readonly string[],
    expectedOrigin: string,
  ): Promise<void>;
  /** Click a Copy control with an isolated document-attributed write interceptor (NEVER reads ambient OS clipboard). */
  captureDocumentCopyWrite?(
    page: PageHandle,
    target: OpaqueDriverTarget,
  ): Promise<{ value: string } | null>;
  /** Begin action-correlated tab lineage tracking for a click or navigate RPC. */
  beginActionLineage?(
    actionId: string,
    openerPageId: OpaquePageId,
    options?: { awaitInputDispatch?: boolean },
  ): () => ActionTabLineageDelta;
  /** Wait briefly for any pending user-gesture popup triggered by `actionId` to correlate its initial URL. */
  waitForPendingActionLineage?(actionId: string, maxWaitMs?: number): Promise<void>;
  /** Drain delayed popup open/navigation/close lineage events that occurred after an action receipt returned. */
  drainLineageEvents?(): {
    openedPages: ActionTabLineageEntry[];
    closedPages: ActionTabLineageEntry[];
  };
  evaluate(page: PageHandle, expression: string): Promise<unknown>;
  evaluateInFrame(page: PageHandle, frame: OpaqueFrameInfo, expression: string): Promise<unknown>;
  submitPayment?(
    page: PageHandle,
    target: OpaqueDriverTarget,
    meta: { approvalId: string; submitIntentId: string },
  ): Promise<unknown>;
  attemptLocalCaptcha?(page: PageHandle): Promise<
    | { status: "none" }
    | { status: "solved"; kind: string; attempts: number; frameUrl: string }
    | {
        status: "needs_owner_action";
        kind: string;
        reason: "captcha_challenge_wall" | "captcha_unsolved";
        attempts: number;
        frameUrl: string;
      }
  >;
  listPendingDialogs?(page: PageHandle): Promise<
    Array<{
      id: string;
      type: string;
      message: string;
      defaultPrompt?: string;
    }>
  >;
  answerPendingDialog?(
    page: PageHandle,
    action: "accept" | "dismiss",
    options?: { dialogId?: string; promptText?: string },
  ): Promise<{ dialogId: string; action: "accept" | "dismiss" }>;
}
