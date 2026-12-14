// Tier-1 local CAPTCHA detection & human-cadence handling for Squirewright.
//
// Zero Patchright/Playwright imports. Zero `Runtime.enable` / `Console.enable`.
// Zero main-world callback injection, zero third-party solver services.
//
// Tiers, in order:
// - Hard walls (Arkose / FunCaptcha / unknown CAPTCHA frames) -> `needs_owner_action`.
// - Tier 1A: checkbox / Turnstile widgets. Bounded humanized clicks (default 2),
//   including checkboxes inside closed shadow roots (resolved over pierced CDP DOM),
//   and solve detection on BOTH the widget frame and the parent document
//   (response-token fields compared to a pre-click baseline).
// - Tier 1B: local track / jigsaw sliders and press-and-hold gates (pure-TS PNG
//   edge matching + humanized raw-CDP drag/hold), max 2 attempts.
// - Tier 1.5: image-grid / distorted-text challenges. Either an optional
//   in-process `captchaVisionSolver` callback (max 2 waves), or a structured
//   cropped challenge handed to the calling agent (max 2 verify submissions per
//   `(pageId, docGen)`), never screenshotting while screenshots are blocked
//   (pre-reveal fence / restricted observe).

import type { OpaqueDriverTarget, OpaqueFrameInfo, PageHandle } from "../types.js";
import {
  buildSliderProbeExpression,
  clampSliderDelta,
  decodePng,
  estimateJigsawGap,
  type ProbeRect,
  type SliderProbeResult,
} from "./captcha-slider.js";
import type { HumanHoldResult, PointerPoint } from "./human-input.js";

const CAPTCHA_FRAME_HOST_RE =
  /(?:^|\.)(?:hcaptcha\.com|challenges\.cloudflare\.com|recaptcha\.net|arkoselabs\.com|funcaptcha\.com)$/i;
const GOOGLE_RECAPTCHA_HOST_RE = /(?:^|\.)google\.com$/i;
/** Hosts whose frames commonly carry slider / press-and-hold gates. */
const SLIDER_HOST_RE = /(?:^|\.)(?:captcha-delivery\.com|geetest\.com)$/i;

export type CaptchaKind = "turnstile" | "recaptcha" | "hcaptcha";
export type CaptchaVisionProvider = "recaptcha" | "hcaptcha" | "text" | "unknown";
export type Tier1CaptchaKind =
  | CaptchaKind
  | "slider"
  | "press_hold"
  | "image_grid"
  | "text";

/** Hard cap on image-grid / text challenge waves (verify submissions). */
export const CAPTCHA_VISION_MAX_WAVES = 2;
/** Hard cap on how often one document may surface a challenge to the agent. */
const CAPTCHA_VISION_MAX_SURFACINGS = 12;

export function isCaptchaFrameUrl(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl);
    return (
      CAPTCHA_FRAME_HOST_RE.test(url.hostname) ||
      (GOOGLE_RECAPTCHA_HOST_RE.test(url.hostname) && /^\/recaptcha(?:\/|$)/i.test(url.pathname))
    );
  } catch {
    return false;
  }
}

export function isRecaptchaCheckboxFrameUrl(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl);
    return (
      isCaptchaFrameUrl(rawUrl) &&
      /^\/recaptcha\/(?:api2|enterprise)\/anchor\/?$/.test(url.pathname) &&
      url.searchParams.get("size") !== "invisible"
    );
  } catch {
    return false;
  }
}

function extractHcaptchaFrameParam(url: URL): string | null {
  const fromSearch = url.searchParams.get("frame")?.trim().toLowerCase();
  if (fromSearch !== undefined && fromSearch.length > 0) return fromSearch;
  const hash = url.hash.startsWith("#") ? url.hash.slice(1) : url.hash;
  if (hash.length === 0) return null;
  const fromHash = new URLSearchParams(hash).get("frame")?.trim().toLowerCase();
  return fromHash !== undefined && fromHash.length > 0 ? fromHash : null;
}

/**
 * Passive background/auxiliary CAPTCHA frames (score-mode / invisible anchors,
 * Cloudflare Turnstile companion telemetry frames) that are neither clickable
 * checkbox widgets nor hard interactive challenge walls.
 */
export function isPassiveCaptchaAnchorFrameUrl(rawUrl: string): boolean {
  if (!isCaptchaFrameUrl(rawUrl)) return false;
  try {
    const url = new URL(rawUrl);
    if (
      /^\/recaptcha\/(?:api2|enterprise)\/anchor\/?$/i.test(url.pathname) &&
      url.searchParams.get("size")?.toLowerCase() === "invisible"
    ) {
      return true;
    }
    if (/hcaptcha/i.test(url.hostname) && extractHcaptchaFrameParam(url) === "checkbox-invisible") {
      return true;
    }
    if (
      /(?:^|\.)challenges\.cloudflare\.com$/i.test(url.hostname) &&
      /^\/cdn-cgi\/challenge-platform\/(?:h\/[a-z0-9_-]+\/)?(?:cmg|pat)(?:\/|$)/i.test(url.pathname)
    ) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

export function captchaWidgetKindForFrameUrl(rawUrl: string): CaptchaKind | null {
  if (isRecaptchaCheckboxFrameUrl(rawUrl)) return "recaptcha";
  if (!isCaptchaFrameUrl(rawUrl)) return null;
  try {
    const url = new URL(rawUrl);
    if (/hcaptcha/i.test(url.hostname)) {
      const frameParam = extractHcaptchaFrameParam(url);
      if (frameParam === "checkbox") return "hcaptcha";
      if (frameParam === "challenge" || frameParam === "checkbox-invisible") return null;
      return /challenge/i.test(`${url.pathname}${url.search}${url.hash}`) ? null : "hcaptcha";
    }
    if (/(?:^|\.)challenges\.cloudflare\.com$/i.test(url.hostname)) {
      return /\/turnstile\//i.test(url.pathname) ? "turnstile" : null;
    }
  } catch {
    return null;
  }
  return null;
}

/** Classify image-grid challenge frames (reCAPTCHA bframe, hCaptcha challenge). */
export function captchaVisionProviderForFrameUrl(rawUrl: string): CaptchaVisionProvider | null {
  if (!isCaptchaFrameUrl(rawUrl)) return null;
  try {
    const url = new URL(rawUrl);
    if (/^\/recaptcha\/(?:api2|enterprise)\/bframe\/?$/.test(url.pathname)) return "recaptcha";
    if (/hcaptcha/i.test(url.hostname)) {
      const frameParam = extractHcaptchaFrameParam(url);
      if (frameParam === "challenge") return "hcaptcha";
      if (frameParam === "checkbox" || frameParam === "checkbox-invisible") return null;
      if (/challenge/i.test(`${url.pathname}${url.search}${url.hash}`)) return "hcaptcha";
    }
  } catch {
    return null;
  }
  return null;
}

export function isSliderHostFrameUrl(rawUrl: string): boolean {
  try {
    return SLIDER_HOST_RE.test(new URL(rawUrl).hostname);
  } catch {
    return false;
  }
}

export interface CaptchaFrameClassification {
  isCaptcha: boolean;
  checkboxKind: CaptchaKind | null;
  /** Image-grid challenge provider; `null`/absent means a non-checkbox CAPTCHA frame is a hard wall. */
  visionProvider?: CaptchaVisionProvider | null;
  /** Frame may host a slider / press-and-hold gate (probed, never treated as a wall). */
  sliderHost?: boolean;
  /** Passive background/auxiliary frame (invisible anchor, Turnstile companion); never a wall. */
  passiveAnchor?: boolean;
}

export interface DetectedCaptchaWidget {
  kind: CaptchaKind;
  frame: OpaqueFrameInfo;
}

export interface DetectedVisionFrame {
  provider: CaptchaVisionProvider;
  frame: OpaqueFrameInfo;
}

export interface DetectedCaptchaState {
  checkboxWidgets: DetectedCaptchaWidget[];
  visionChallengeFrames: DetectedVisionFrame[];
  challengeWallFrames: OpaqueFrameInfo[];
  sliderHostFrames: OpaqueFrameInfo[];
}

export interface CaptchaViewportBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A clickable element of a surfaced challenge. Bounds are relative to the challenge image. */
export interface CaptchaVisionElement {
  bounds: CaptchaViewportBox;
  /** Driver target usable with the normal `page.click` / `page.type` primitives. */
  target: OpaqueDriverTarget;
}

export interface CaptchaVisionTile extends CaptchaVisionElement {
  index: number;
  selected: boolean;
}

/** Structured, cropped challenge handed to a vision-capable caller. */
export interface CaptchaVisionChallenge {
  kind: "image_grid" | "text";
  provider: CaptchaVisionProvider;
  /** Instruction text shown by the challenge (e.g. "Select all images with buses"). */
  prompt: string;
  /** Cropped PNG of the challenge only (never the full page). */
  image: { mimeType: "image/png"; base64: string; width: number; height: number };
  /** Crop rectangle in top-level viewport CSS pixels. */
  bounds: CaptchaViewportBox;
  tiles: CaptchaVisionTile[];
  grid?: { rows: number; cols: number };
  textInput?: CaptchaVisionElement;
  verify?: CaptchaVisionElement;
  /** 1-based wave number for this document. */
  attempt: number;
  maxAttempts: typeof CAPTCHA_VISION_MAX_WAVES;
  frameUrl: string;
}

/** Answer from a vision solver for one wave. Points/tiles are relative to `challenge.image`. */
export interface CaptchaVisionAction {
  /** Zero-based tile indexes to click. */
  tiles?: readonly number[];
  /** Points to click, in challenge-image CSS pixels. */
  points?: readonly PointerPoint[];
  /** Text to type into the challenge text input. */
  text?: string;
  /** Click Verify/Submit after acting (default true). */
  submit?: boolean;
  /** Decline this challenge (escalates to the owner). */
  giveUp?: boolean;
}

export type CaptchaVisionSolver = (
  challenge: CaptchaVisionChallenge,
  context: { signal?: AbortSignal },
) => Promise<CaptchaVisionAction | null>;

export type Tier1CaptchaDetail =
  | "restricted_mode_active"
  | "vision_wave_limit"
  | "vision_solver_declined"
  | "vision_solver_failed"
  | "vision_unreadable"
  | "slider_unsolved"
  | "hold_unsolved";

export type Tier1CaptchaResult =
  | { status: "none" }
  | {
      status: "solved";
      kind: Tier1CaptchaKind;
      attempts: number;
      frameUrl: string;
    }
  | {
      status: "needs_owner_action";
      kind: Tier1CaptchaKind | "unknown";
      reason: "captcha_challenge_wall" | "captcha_unsolved";
      attempts: number;
      frameUrl: string;
      detail?: Tier1CaptchaDetail;
    }
  | {
      status: "vision_challenge";
      kind: "image_grid" | "text";
      attempts: number;
      frameUrl: string;
      challenge: CaptchaVisionChallenge;
    };

export interface Tier1CaptchaOptions {
  /** Maximum checkbox click attempts before escalating to `needs_owner_action`. Default: 2. */
  maxAttempts?: number;
  /** Maximum slider / press-and-hold attempts. Default and ceiling: 2. */
  sliderMaxAttempts?: number;
  /** Maximum press-and-hold duration per attempt (ms). Default: 6000. */
  holdMaxMs?: number;
  /** How long to wait after acting for the widget/challenge to settle (ms). Default: 3000. */
  verifyTimeoutMs?: number;
  /** Poll interval during verification wait (ms). Default: 150. */
  pollIntervalMs?: number;
  /** Optional override classifier for local synthetic test fixtures. */
  classifyFrameUrl?: (url: string) => CaptchaFrameClassification;
  /** Optional custom selector inside the checkbox frame (defaults to checkbox/body). */
  checkboxSelector?: string;
  /** Optional verification predicate to determine if the widget has been solved. */
  isSolved?: () => Promise<boolean>;
  /**
   * Optional in-process vision solver for image-grid / text challenges (headless
   * SDK apps). When absent, challenges are surfaced as `vision_challenge`.
   */
  captchaVisionSolver?: CaptchaVisionSolver;
  /**
   * When true (pre-reveal fence or restricted observe active), no CAPTCHA
   * screenshot is ever captured; screenshot-dependent tiers escalate instead.
   */
  screenshotsBlocked?: boolean;
  /** The click that triggered this check (used to count verify submissions). */
  lastClick?: OpaqueDriverTarget;
  signal?: AbortSignal;
}

/**
 * Driver surface used by the CAPTCHA tiers. `SquirewrightDriver` implements all
 * of it; optional members let lightweight fakes exercise individual tiers.
 */
export interface CaptchaDriverHost {
  listFrames(page: PageHandle): Promise<OpaqueFrameInfo[]>;
  click(target: OpaqueDriverTarget & { method: "click" }, page: PageHandle): Promise<void>;
  clickFrameCenter(page: PageHandle, frameId: string): Promise<void>;
  probeFrameIsolatedWorld<T = unknown>(page: PageHandle, frameId: string, expression: string): Promise<T>;
  press?(key: string, page: PageHandle): Promise<void>;
  /** Frame owner `<iframe>` box in top-level viewport CSS px, or `null` when it has no layout box. */
  getFrameOwnerViewportBox?(page: PageHandle, frameId: string): Promise<CaptchaViewportBox | null>;
  /** Offset of a frame's content origin in top-level viewport CSS px. */
  getFrameViewportOffset?(page: PageHandle, frameId: string): Promise<{ x: number; y: number }>;
  /** Checkbox center (top-level viewport px) found over the pierced DOM, including closed shadow roots. */
  locateFrameCheckbox?(page: PageHandle, frameId: string): Promise<PointerPoint | null>;
  humanClickAt?(page: PageHandle, point: PointerPoint): Promise<void>;
  humanDrag?(page: PageHandle, from: PointerPoint, to: PointerPoint): Promise<void>;
  humanHold?(
    page: PageHandle,
    at: PointerPoint,
    options: { maxHoldMs: number; isDone: () => Promise<boolean>; signal?: AbortSignal },
  ): Promise<HumanHoldResult>;
  humanTypeText?(page: PageHandle, text: string): Promise<void>;
  /** Capture a PNG of a viewport region (CSS px). Must refuse when masking/ceremony forbids. */
  captureCaptchaRegion?(page: PageHandle, clip: CaptchaViewportBox): Promise<string>;
}

type Classifier = (url: string) => CaptchaFrameClassification;

function defaultClassifyFrameUrl(url: string): CaptchaFrameClassification {
  return {
    isCaptcha: isCaptchaFrameUrl(url),
    checkboxKind: captchaWidgetKindForFrameUrl(url),
    visionProvider: captchaVisionProviderForFrameUrl(url),
    sliderHost: isSliderHostFrameUrl(url),
    passiveAnchor: isPassiveCaptchaAnchorFrameUrl(url),
  };
}

/**
 * Pure URL-based CAPTCHA frame detection over opaque frame descriptors.
 * Separates clickable checkbox widgets, image-grid challenge frames, slider
 * host frames, and hard enterprise walls (Arkose / FunCaptcha / unknown).
 */
export function detectTier1CaptchaWidgets(
  frames: readonly OpaqueFrameInfo[],
  classifyFrameUrl: Classifier = defaultClassifyFrameUrl,
): DetectedCaptchaState {
  const checkboxWidgets: DetectedCaptchaWidget[] = [];
  const visionChallengeFrames: DetectedVisionFrame[] = [];
  const challengeWallFrames: OpaqueFrameInfo[] = [];
  const sliderHostFrames: OpaqueFrameInfo[] = [];

  for (const frame of frames) {
    if (frame.isMainFrame) continue;
    const c = classifyFrameUrl(frame.frameUrl);
    if (c.sliderHost === true && c.checkboxKind === null && !c.visionProvider) {
      sliderHostFrames.push(frame);
      continue;
    }
    if (!c.isCaptcha) continue;
    if (c.passiveAnchor === true) continue;
    if (c.checkboxKind !== null) {
      checkboxWidgets.push({ kind: c.checkboxKind, frame });
    } else if (c.visionProvider) {
      visionChallengeFrames.push({ provider: c.visionProvider, frame });
    } else {
      challengeWallFrames.push(frame);
    }
  }

  return { checkboxWidgets, visionChallengeFrames, challengeWallFrames, sliderHostFrames };
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("captcha_aborted"));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("captcha_aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isStaleError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /stale_page_handle|stale_doc_gen|frame_not_found/.test(msg);
}

function center(box: { x: number; y: number; width: number; height: number }): PointerPoint {
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

function mainFrameOf(frames: readonly OpaqueFrameInfo[]): OpaqueFrameInfo | undefined {
  return frames.find((f) => f.isMainFrame);
}

async function isFrameVisible(
  driver: CaptchaDriverHost,
  page: PageHandle,
  frameId: string,
): Promise<boolean> {
  if (driver.getFrameOwnerViewportBox === undefined) return true;
  const box = await driver.getFrameOwnerViewportBox(page, frameId).catch(() => null);
  if (box === null) return false;
  return (
    box.width >= 40 &&
    box.height >= 40 &&
    box.x + box.width > 0 &&
    box.y + box.height > 0 &&
    box.x < 8_000 &&
    box.y < 8_000
  );
}

async function visibleVisionFrames(
  driver: CaptchaDriverHost,
  page: PageHandle,
  candidates: readonly DetectedVisionFrame[],
): Promise<DetectedVisionFrame[]> {
  const out: DetectedVisionFrame[] = [];
  for (const c of candidates) {
    if (await isFrameVisible(driver, page, c.frame.frameId)) out.push(c);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Vision wave bookkeeping per (driver, pageId, docGen)
// ---------------------------------------------------------------------------

interface VisionWaveState {
  submits: number;
  surfaced: number;
  lastVerify: { frameId: string | null; selector: string } | null;
  lastFingerprint: string | null;
}

const visionWaveStates = new WeakMap<object, Map<string, VisionWaveState>>();

function visionWaveState(driver: object, page: PageHandle): VisionWaveState {
  let perDriver = visionWaveStates.get(driver);
  if (perDriver === undefined) {
    perDriver = new Map();
    visionWaveStates.set(driver, perDriver);
  }
  const key = `${page.pageId}:${String(page.docGen ?? "")}`;
  let state = perDriver.get(key);
  if (state === undefined) {
    if (perDriver.size >= 128) {
      const oldest = perDriver.keys().next().value;
      if (oldest !== undefined) perDriver.delete(oldest);
    }
    state = { submits: 0, surfaced: 0, lastVerify: null, lastFingerprint: null };
    perDriver.set(key, state);
  }
  return state;
}

function targetSelectorIdentity(
  target: OpaqueDriverTarget,
): { frameId: string | null; selector: string } | null {
  if (target.kind === "selector") return { frameId: null, selector: target.selector };
  if (target.kind === "frame") return { frameId: target.frame.frameId ?? null, selector: target.selector };
  return null;
}

/** Count a verify submission when the triggering click hit the surfaced challenge's Verify target. */
function recordVisionSubmitIfVerifyClick(
  driver: object,
  page: PageHandle,
  lastClick: OpaqueDriverTarget | undefined,
): boolean {
  if (lastClick === undefined) return false;
  const state = visionWaveState(driver, page);
  if (state.lastVerify === null) return false;
  const clicked = targetSelectorIdentity(lastClick);
  if (
    clicked !== null &&
    clicked.selector === state.lastVerify.selector &&
    clicked.frameId === state.lastVerify.frameId
  ) {
    state.submits += 1;
    state.lastVerify = null;
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Attempt bounded local CAPTCHA handling via raw CDP without `Runtime.enable`.
 * Returns `needs_owner_action` whenever a hard wall appears, screenshots are
 * blocked for a screenshot-dependent challenge, or bounded attempts/waves do not
 * resolve it; `vision_challenge` when an image-grid/text challenge is handed
 * to the calling agent.
 */
export async function attemptTier1LocalCaptcha(
  driver: CaptchaDriverHost,
  page: PageHandle,
  options: Tier1CaptchaOptions = {},
): Promise<Tier1CaptchaResult> {
  const classify = options.classifyFrameUrl ?? defaultClassifyFrameUrl;
  const justSubmitted = recordVisionSubmitIfVerifyClick(driver, page, options.lastClick);

  const initialFrames = await driver.listFrames(page);
  const detected = detectTier1CaptchaWidgets(initialFrames, classify);

  // Hard enterprise wall already active — never attempt it.
  if (detected.challengeWallFrames.length > 0) {
    return {
      status: "needs_owner_action",
      kind: "unknown",
      reason: "captcha_challenge_wall",
      attempts: 0,
      frameUrl: detected.challengeWallFrames[0]!.frameUrl,
    };
  }

  const vision = await visibleVisionFrames(driver, page, detected.visionChallengeFrames);
  if (vision.length > 0) {
    return await runVisionTier(
      driver,
      page,
      options,
      { kind: "frame", detected: vision[0]! },
      justSubmitted,
    );
  }

  if (detected.checkboxWidgets.length > 0) {
    return await runCheckboxTier(driver, page, options, classify, detected.checkboxWidgets[0]!);
  }

  const slider = await probeSliderGate(driver, page, initialFrames, detected.sliderHostFrames);
  if (slider !== null) {
    return await runSliderTier(driver, page, options, initialFrames, detected.sliderHostFrames, slider);
  }

  const main = mainFrameOf(initialFrames);
  if (main !== undefined) {
    const text = await driver
      .probeFrameIsolatedWorld<VisionProbeResult | null>(page, main.frameId, TEXT_CAPTCHA_PROBE)
      .catch(() => null);
    if (text !== null && text !== undefined) {
      return await runVisionTier(driver, page, options, { kind: "text", frame: main }, justSubmitted);
    }
  }

  return { status: "none" };
}

// ---------------------------------------------------------------------------
// Tier 1A: checkbox / Turnstile
// ---------------------------------------------------------------------------

const TOKEN_PROBE = `(() => {
  const out = {};
  const els = document.querySelectorAll('input[name="cf-turnstile-response"], textarea[name="cf-turnstile-response"], input[name="g-recaptcha-response"], textarea[name="g-recaptcha-response"], input[name="h-captcha-response"], textarea[name="h-captcha-response"]');
  let i = 0;
  for (const el of els) {
    const v = typeof el.value === "string" ? el.value.trim() : "";
    out[el.name + "#" + (i++)] = v.length > 0 ? v.length + ":" + v.slice(0, 12) : "";
  }
  const cb = document.querySelector('input[type="checkbox"], [role="checkbox"], [aria-checked]');
  const checked =
    Boolean(cb && ("checked" in cb ? cb.checked : false)) ||
    (cb && cb.getAttribute && cb.getAttribute("aria-checked") === "true") ||
    (document.body && document.body.dataset && document.body.dataset.captchaSolved === "true");
  return { tokens: out, checked: Boolean(checked) };
})()`;

interface TokenSnapshot {
  tokens: Record<string, string>;
  checked: boolean;
}

async function snapshotTokens(
  driver: CaptchaDriverHost,
  page: PageHandle,
  frameId: string,
): Promise<TokenSnapshot | null> {
  return await driver
    .probeFrameIsolatedWorld<TokenSnapshot>(page, frameId, TOKEN_PROBE)
    .catch(() => null);
}

/** True when any response token is non-empty and differs from its pre-click baseline. */
export function hasNewResponseToken(
  baseline: TokenSnapshot | null,
  current: TokenSnapshot | null,
): boolean {
  if (current === null) return false;
  for (const [name, value] of Object.entries(current.tokens ?? {})) {
    if (value.length === 0) continue;
    if (baseline === null || baseline.tokens?.[name] !== value) return true;
  }
  return false;
}

type CheckboxPoll =
  | { kind: "solved" }
  | { kind: "wall"; frameUrl: string }
  | { kind: "vision"; detected: DetectedVisionFrame }
  | { kind: "pending" };

async function pollCheckboxState(
  driver: CaptchaDriverHost,
  page: PageHandle,
  widget: OpaqueFrameInfo,
  classify: Classifier,
  baselines: { main: TokenSnapshot | null; widget: TokenSnapshot | null; mainFrameId: string | null },
): Promise<CheckboxPoll> {
  const frames = await driver.listFrames(page);
  const detected = detectTier1CaptchaWidgets(frames, classify);
  if (detected.challengeWallFrames.length > 0) {
    return { kind: "wall", frameUrl: detected.challengeWallFrames[0]!.frameUrl };
  }
  const vision = await visibleVisionFrames(driver, page, detected.visionChallengeFrames);
  if (vision.length > 0) return { kind: "vision", detected: vision[0]! };

  // Parent/main document token (Turnstile / reCAPTCHA / hCaptcha write it there
  // while the widget iframe often stays mounted).
  if (baselines.mainFrameId !== null) {
    const mainNow = await snapshotTokens(driver, page, baselines.mainFrameId);
    if (hasNewResponseToken(baselines.main, mainNow)) return { kind: "solved" };
  }

  const stillPresent = frames.find(
    (f) => f.frameId === widget.frameId || f.frameUrl === widget.frameUrl,
  );
  if (stillPresent === undefined) return { kind: "solved" };

  const widgetNow = await snapshotTokens(driver, page, stillPresent.frameId);
  if (widgetNow !== null) {
    if (widgetNow.checked && baselines.widget?.checked !== true) return { kind: "solved" };
    if (hasNewResponseToken(baselines.widget, widgetNow)) return { kind: "solved" };
  }
  return { kind: "pending" };
}

async function clickCheckboxWidget(
  driver: CaptchaDriverHost,
  page: PageHandle,
  widget: OpaqueFrameInfo,
  checkboxSelector: string | undefined,
): Promise<boolean> {
  // 1. Pierced-DOM checkbox (reaches closed shadow roots) clicked at its real box.
  if (
    checkboxSelector === undefined &&
    driver.locateFrameCheckbox !== undefined &&
    driver.humanClickAt !== undefined
  ) {
    const point = await driver.locateFrameCheckbox(page, widget.frameId).catch(() => null);
    if (point !== null) {
      try {
        await driver.humanClickAt(page, point);
        return true;
      } catch {
        // Fall through to selector candidates.
      }
    }
  }

  // 2. Selector candidates inside the widget frame.
  const selectorCandidates =
    checkboxSelector !== undefined
      ? [checkboxSelector]
      : ['input[type="checkbox"]', '[role="checkbox"]', ".recaptcha-checkbox-border", "#checkbox", "label", "body"];
  for (const selector of selectorCandidates) {
    try {
      await driver.click(
        {
          kind: "frame",
          frame: {
            frameId: widget.frameId,
            framePath: widget.framePath,
            frameOrigin: widget.frameOrigin,
            frameUrl: widget.frameUrl,
            frameDocGen: widget.frameDocGen,
          },
          selector,
          method: "click",
        },
        page,
      );
      return true;
    } catch {
      // Try next selector candidate inside the checkbox frame.
    }
  }

  // 3. Fallback: the iframe element on the parent page.
  try {
    await driver.clickFrameCenter(page, widget.frameId);
    return true;
  } catch {
    return false;
  }
}

async function runCheckboxTier(
  driver: CaptchaDriverHost,
  page: PageHandle,
  options: Tier1CaptchaOptions,
  classify: Classifier,
  primary: DetectedCaptchaWidget,
): Promise<Tier1CaptchaResult> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 2);
  const verifyTimeoutMs = options.verifyTimeoutMs ?? 3_000;
  const pollIntervalMs = Math.max(25, options.pollIntervalMs ?? 150);
  let attempts = 0;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const liveFrames = await driver.listFrames(page);
    const liveState = detectTier1CaptchaWidgets(liveFrames, classify);
    if (liveState.challengeWallFrames.length > 0) {
      return {
        status: "needs_owner_action",
        kind: primary.kind,
        reason: "captcha_challenge_wall",
        attempts: attempt - 1,
        frameUrl: liveState.challengeWallFrames[0]!.frameUrl,
      };
    }
    const targetWidget = liveState.checkboxWidgets[0];
    if (targetWidget === undefined) {
      return {
        status: "solved",
        kind: primary.kind,
        attempts: attempt - 1,
        frameUrl: primary.frame.frameUrl,
      };
    }
    attempts = attempt;
    if (attempt > 1) {
      // Human-cadence pause before re-trying a widget.
      await sleepAbortable(500 + Math.round(Math.random() * 600), options.signal);
    }

    const main = mainFrameOf(liveFrames);
    const baselines = {
      mainFrameId: main?.frameId ?? null,
      main: main !== undefined ? await snapshotTokens(driver, page, main.frameId) : null,
      widget: await snapshotTokens(driver, page, targetWidget.frame.frameId),
    };
    // A passed widget stays mounted; never click it again.
    if (attempt === 1 && hasNewResponseToken(null, baselines.main)) {
      return { status: "solved", kind: primary.kind, attempts: 0, frameUrl: primary.frame.frameUrl };
    }

    await clickCheckboxWidget(driver, page, targetWidget.frame, options.checkboxSelector);

    const deadline = Date.now() + verifyTimeoutMs;
    while (Date.now() < deadline) {
      if (options.isSolved !== undefined && (await options.isSolved())) {
        return { status: "solved", kind: primary.kind, attempts, frameUrl: primary.frame.frameUrl };
      }
      const poll = await pollCheckboxState(driver, page, targetWidget.frame, classify, baselines);
      if (poll.kind === "wall") {
        return {
          status: "needs_owner_action",
          kind: primary.kind,
          reason: "captcha_challenge_wall",
          attempts,
          frameUrl: poll.frameUrl,
        };
      }
      if (poll.kind === "vision") {
        return await runVisionTier(driver, page, options, { kind: "frame", detected: poll.detected });
      }
      if (poll.kind === "solved") {
        return { status: "solved", kind: primary.kind, attempts, frameUrl: primary.frame.frameUrl };
      }
      await sleepAbortable(pollIntervalMs, options.signal);
    }
  }

  return {
    status: "needs_owner_action",
    kind: primary.kind,
    reason: "captcha_unsolved",
    attempts,
    frameUrl: primary.frame.frameUrl,
  };
}

// ---------------------------------------------------------------------------
// Tier 1B: sliders and press-and-hold gates
// ---------------------------------------------------------------------------

interface LocatedSlider {
  frame: OpaqueFrameInfo;
  offset: { x: number; y: number };
  probe: SliderProbeResult;
}

function shiftRect(r: ProbeRect, offset: { x: number; y: number }): ProbeRect {
  return { x: r.x + offset.x, y: r.y + offset.y, width: r.width, height: r.height };
}

async function probeSliderGate(
  driver: CaptchaDriverHost,
  page: PageHandle,
  frames: readonly OpaqueFrameInfo[],
  sliderHostFrames: readonly OpaqueFrameInfo[],
): Promise<LocatedSlider | null> {
  const candidates: Array<{ frame: OpaqueFrameInfo; hostIsCaptcha: boolean }> = [];
  const main = mainFrameOf(frames);
  if (main !== undefined) candidates.push({ frame: main, hostIsCaptcha: false });
  for (const f of sliderHostFrames) candidates.push({ frame: f, hostIsCaptcha: true });

  for (const c of candidates) {
    const probe = await driver
      .probeFrameIsolatedWorld<SliderProbeResult | null>(
        page,
        c.frame.frameId,
        buildSliderProbeExpression(c.hostIsCaptcha),
      )
      .catch(() => null);
    if (probe === null || probe === undefined) continue;
    const offset = c.frame.isMainFrame
      ? { x: 0, y: 0 }
      : driver.getFrameViewportOffset !== undefined
        ? await driver.getFrameViewportOffset(page, c.frame.frameId).catch(() => null)
        : null;
    if (offset === null) continue;
    return { frame: c.frame, offset, probe };
  }
  return null;
}

async function reprobeSlider(
  driver: CaptchaDriverHost,
  page: PageHandle,
  located: LocatedSlider,
): Promise<"cleared" | SliderProbeResult> {
  try {
    const probe = await driver.probeFrameIsolatedWorld<SliderProbeResult | null>(
      page,
      located.frame.frameId,
      buildSliderProbeExpression(!located.frame.isMainFrame),
    );
    if (probe === null || probe === undefined || probe.solved) return "cleared";
    return probe;
  } catch (err) {
    // The gate's document went away (navigation / frame removal) — treat as cleared.
    if (isStaleError(err)) return "cleared";
    throw err;
  }
}

async function waitForSliderCleared(
  driver: CaptchaDriverHost,
  page: PageHandle,
  located: LocatedSlider,
  options: Tier1CaptchaOptions,
): Promise<boolean> {
  const verifyTimeoutMs = options.verifyTimeoutMs ?? 3_000;
  const pollIntervalMs = Math.max(25, options.pollIntervalMs ?? 150);
  const deadline = Date.now() + verifyTimeoutMs;
  for (;;) {
    const state = await reprobeSlider(driver, page, located).catch(() => null);
    if (state === "cleared") return true;
    if (Date.now() >= deadline) return false;
    await sleepAbortable(pollIntervalMs, options.signal);
  }
}

/** Compute the jigsaw drag delta (CSS px) from a cropped PNG of the puzzle background. */
export function computeJigsawDeltaFromPng(
  png: Uint8Array,
  background: ProbeRect,
  piece: ProbeRect,
): number | null {
  try {
    const img = decodePng(png);
    const scale = img.width / Math.max(1, background.width);
    const estimate = estimateJigsawGap(img, {
      pieceX: (piece.x - background.x) * scale,
      pieceWidth: piece.width * scale,
      bandTop: Math.max(0, (piece.y - background.y) * scale),
      bandBottom: Math.min(img.height, (piece.y - background.y + piece.height) * scale),
    });
    if (estimate === null || !(estimate.confidence > 1.5)) return null;
    return estimate.deltaX / scale;
  } catch {
    return null;
  }
}

async function runSliderTier(
  driver: CaptchaDriverHost,
  page: PageHandle,
  options: Tier1CaptchaOptions,
  frames: readonly OpaqueFrameInfo[],
  sliderHostFrames: readonly OpaqueFrameInfo[],
  initial: LocatedSlider,
): Promise<Tier1CaptchaResult> {
  const maxAttempts = Math.min(2, Math.max(1, options.sliderMaxAttempts ?? 2));
  const holdMaxMs = Math.max(500, options.holdMaxMs ?? 6_000);
  const kind: Tier1CaptchaKind = initial.probe.kind === "hold" ? "press_hold" : "slider";
  const frameUrl = initial.frame.frameUrl;
  if (initial.probe.solved) return { status: "solved", kind, attempts: 0, frameUrl };

  let attempts = 0;
  let located: LocatedSlider = initial;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt > 1) {
      const again = await probeSliderGate(driver, page, frames, sliderHostFrames).catch(() => null);
      if (again === null || again.probe.solved) {
        return { status: "solved", kind, attempts, frameUrl };
      }
      located = again;
      await sleepAbortable(400 + Math.round(Math.random() * 500), options.signal);
    }
    attempts = attempt;
    const probe = located.probe;

    if (probe.kind === "hold") {
      if (driver.humanHold === undefined) break;
      const target = center(shiftRect(probe.target, located.offset));
      const loc = located;
      await driver.humanHold(page, target, {
        maxHoldMs: holdMaxMs,
        isDone: async () => (await reprobeSlider(driver, page, loc).catch(() => null)) === "cleared",
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });
    } else {
      if (driver.humanDrag === undefined) break;
      const handle = shiftRect(probe.handle, located.offset);
      const track = shiftRect(probe.track, located.offset);
      let delta: number | null;
      if (probe.puzzle !== undefined) {
        // Never screenshot while the reveal fence / restricted observe is armed.
        if (options.screenshotsBlocked === true || driver.captureCaptchaRegion === undefined) {
          return {
            status: "needs_owner_action",
            kind,
            reason: "captcha_challenge_wall",
            attempts: attempt - 1,
            frameUrl,
            ...(options.screenshotsBlocked === true ? { detail: "restricted_mode_active" as const } : {}),
          };
        }
        const bg = shiftRect(probe.puzzle.background, located.offset);
        const piece = shiftRect(probe.puzzle.piece, located.offset);
        const base64 = await driver.captureCaptchaRegion(page, bg).catch(() => null);
        delta = base64 === null ? null : computeJigsawDeltaFromPng(Buffer.from(base64, "base64"), bg, piece);
      } else {
        delta = track.x + track.width - (handle.x + handle.width) - 1;
      }
      if (delta === null) continue;
      const clamped = clampSliderDelta(delta, handle, track);
      const from = center(handle);
      await driver.humanDrag(page, from, { x: from.x + clamped, y: from.y });
    }

    if (await waitForSliderCleared(driver, page, located, options)) {
      return { status: "solved", kind, attempts, frameUrl };
    }
  }

  return {
    status: "needs_owner_action",
    kind,
    reason: "captcha_unsolved",
    attempts,
    frameUrl,
    detail: kind === "press_hold" ? "hold_unsolved" : "slider_unsolved",
  };
}

// ---------------------------------------------------------------------------
// Tier 1.5: image-grid / distorted-text challenges
// ---------------------------------------------------------------------------

interface ProbedElement {
  selector: string;
  rect: ProbeRect;
}

interface VisionProbeResult {
  prompt: string;
  /** Region to crop, in the probed frame's viewport coords (text CAPTCHAs only). */
  cropRect?: ProbeRect;
  tiles: Array<ProbedElement & { selected: boolean }>;
  verify?: ProbedElement;
  textInput?: ProbedElement;
  fingerprint: string;
}

const PROBE_HELPERS = `
  const rectOf = (el) => {
    if (!el || !el.getBoundingClientRect) return null;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    if (r.width < 4 || r.height < 4 || cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) return null;
    return { x: r.left, y: r.top, width: r.width, height: r.height };
  };
  const selFor = (el) => {
    const base = el.id ? "#" + CSS.escape(el.id) : el.tagName.toLowerCase();
    const all = [...document.querySelectorAll(base)];
    return base + " >> nth=" + Math.max(0, all.indexOf(el));
  };
  const textOf = (el) => ((el && el.textContent) || "").replace(/\\s+/g, " ").trim();
  const srcOf = (el) => {
    const img = el.tagName === "IMG" ? el : el.querySelector("img");
    if (img && img.src) return img.src.slice(0, 200);
    for (const n of [el, ...el.querySelectorAll("*")].slice(0, 6)) {
      const bg = getComputedStyle(n).backgroundImage;
      if (bg && bg !== "none") return bg.slice(0, 200);
    }
    return "";
  };
`;

/** Probe run inside an image-grid challenge frame. */
const GRID_CHALLENGE_PROBE = `(() => {
  ${PROBE_HELPERS}
  const PROMPT_SEL = [".rc-imageselect-desc-wrapper", ".rc-imageselect-desc", ".rc-imageselect-instructions", ".prompt-text", "h2.prompt-text", "[class*='prompt' i]", "[class*='instruction' i]", "h1", "h2", "legend"];
  let prompt = "";
  for (const s of PROMPT_SEL) {
    let el = null;
    try { el = document.querySelector(s); } catch { continue; }
    if (el && rectOf(el) && textOf(el)) { prompt = textOf(el).slice(0, 300); break; }
  }
  const TILE_SEL = [".rc-imageselect-tile", "td[role='button']", ".task-image", ".task", "[class*='tile' i]", "[data-tile]", "[class*='cell' i][role='button']"];
  let tiles = [];
  for (const s of TILE_SEL) {
    let all;
    try { all = [...document.querySelectorAll(s)]; } catch { continue; }
    const vis = all.map((el) => ({ el, rect: rectOf(el) })).filter((t) => t.rect && t.rect.width >= 20 && t.rect.height >= 20);
    const outer = vis.filter((t) => !vis.some((o) => o !== t && o.el.contains(t.el)));
    if (outer.length >= 2) {
      tiles = outer.map((t) => ({
        selector: selFor(t.el),
        rect: t.rect,
        selected: /selected|checked|active/i.test(String(t.el.className || "")) ||
          t.el.getAttribute("aria-pressed") === "true" || t.el.getAttribute("aria-checked") === "true" ||
          t.el.getAttribute("data-selected") === "true",
        src: srcOf(t.el),
      }));
      break;
    }
  }
  const VERIFY_SEL = ["#recaptcha-verify-button", ".button-submit", "button[type='submit']", "input[type='submit']", "button[class*='verify' i]", "[class*='verify' i][role='button']", "button[class*='submit' i]", "[class*='submit' i][role='button']", "button"];
  let verify;
  for (const s of VERIFY_SEL) {
    let all;
    try { all = [...document.querySelectorAll(s)]; } catch { continue; }
    const hit = all.find((el) => rectOf(el) && (s !== "button" || /verify|submit|next|check|done|confirm/i.test(textOf(el) || el.getAttribute("aria-label") || "")));
    if (hit) { verify = { selector: selFor(hit), rect: rectOf(hit) }; break; }
  }
  let textInput;
  const input = [...document.querySelectorAll("input[type='text'], input:not([type])")].find((el) => rectOf(el));
  if (input) textInput = { selector: selFor(input), rect: rectOf(input) };
  if (!prompt && tiles.length === 0 && !textInput) return null;
  return {
    prompt,
    tiles: tiles.map(({ selector, rect, selected }) => ({ selector, rect, selected })),
    ...(verify ? { verify } : {}),
    ...(textInput ? { textInput } : {}),
    fingerprint: prompt + "|" + tiles.map((t) => t.src).join(","),
  };
})()`;

/** Probe run in the main document for a distorted-text CAPTCHA image + input. */
export const TEXT_CAPTCHA_PROBE = `(() => {
  ${PROBE_HELPERS}
  const IMG_SEL = "img[src*='captcha' i], img[id*='captcha' i], img[class*='captcha' i], img[alt*='captcha' i], img[name*='captcha' i], canvas[id*='captcha' i], canvas[class*='captcha' i]";
  let imgs;
  try { imgs = [...document.querySelectorAll(IMG_SEL)]; } catch { return null; }
  for (const img of imgs) {
    const r = rectOf(img);
    if (!r || r.width < 40 || r.width > 600 || r.height < 15 || r.height > 250) continue;
    const scope = img.closest("form") || (img.parentElement && img.parentElement.parentElement && img.parentElement.parentElement.parentElement) || document;
    const inputs = [...scope.querySelectorAll("input[name*='captcha' i], input[id*='captcha' i], input[placeholder*='captcha' i], input[aria-label*='captcha' i], input[placeholder*='characters' i], input[placeholder*='code' i], input[type='text']")];
    const input = inputs.find((el) => rectOf(el));
    if (!input) continue;
    const submit = [...scope.querySelectorAll("button[type='submit'], input[type='submit'], button:not([type])")].find((el) => rectOf(el));
    const label = (input.labels && input.labels[0] && textOf(input.labels[0])) || input.getAttribute("placeholder") || input.getAttribute("aria-label") || "";
    return {
      prompt: (label || "Type the characters shown in the image").slice(0, 300),
      cropRect: { x: r.x - 4, y: r.y - 4, width: r.width + 8, height: r.height + 8 },
      tiles: [],
      textInput: { selector: selFor(input), rect: rectOf(input) },
      ...(submit ? { verify: { selector: selFor(submit), rect: rectOf(submit) } } : {}),
      fingerprint: (img.src || img.id || "") + "|" + label,
    };
  }
  return null;
})()`;

type VisionSource =
  | { kind: "frame"; detected: DetectedVisionFrame }
  | { kind: "text"; frame: OpaqueFrameInfo };

interface ExtractedChallenge {
  challenge: CaptchaVisionChallenge;
  fingerprint: string;
}

function visionKindOf(source: VisionSource): "image_grid" | "text" {
  return source.kind === "text" ? "text" : "image_grid";
}

function frameOfSource(source: VisionSource): OpaqueFrameInfo {
  return source.kind === "text" ? source.frame : source.detected.frame;
}

function elementTarget(source: VisionSource, selector: string): OpaqueDriverTarget {
  if (source.kind === "text") return { kind: "selector", selector };
  const f = source.detected.frame;
  return {
    kind: "frame",
    frame: {
      frameId: f.frameId,
      framePath: f.framePath,
      frameOrigin: f.frameOrigin,
      frameUrl: f.frameUrl,
      frameDocGen: f.frameDocGen,
    },
    selector,
  };
}

function gridShape(tiles: readonly { rect: ProbeRect }[]): { rows: number; cols: number } | undefined {
  if (tiles.length < 2) return undefined;
  const rows = new Set(tiles.map((t) => Math.round(t.rect.y / 4)));
  const cols = new Set(tiles.map((t) => Math.round(t.rect.x / 4)));
  return { rows: rows.size, cols: cols.size };
}

async function probeVisionSource(
  driver: CaptchaDriverHost,
  page: PageHandle,
  source: VisionSource,
): Promise<VisionProbeResult | null> {
  const frame = frameOfSource(source);
  const expr = source.kind === "text" ? TEXT_CAPTCHA_PROBE : GRID_CHALLENGE_PROBE;
  const res = await driver.probeFrameIsolatedWorld<VisionProbeResult | null>(page, frame.frameId, expr);
  return res ?? null;
}

async function extractVisionChallenge(
  driver: CaptchaDriverHost,
  page: PageHandle,
  source: VisionSource,
  attempt: number,
): Promise<ExtractedChallenge | null> {
  if (driver.captureCaptchaRegion === undefined) return null;
  const probe = await probeVisionSource(driver, page, source).catch(() => null);
  if (probe === null) return null;
  const frame = frameOfSource(source);

  let offset = { x: 0, y: 0 };
  let clip: CaptchaViewportBox;
  if (source.kind === "frame") {
    if (driver.getFrameOwnerViewportBox === undefined || driver.getFrameViewportOffset === undefined) {
      return null;
    }
    const box = await driver.getFrameOwnerViewportBox(page, frame.frameId).catch(() => null);
    const off = await driver.getFrameViewportOffset(page, frame.frameId).catch(() => null);
    if (box === null || off === null) return null;
    offset = off;
    clip = box;
  } else {
    if (probe.cropRect === undefined) return null;
    clip = probe.cropRect;
  }
  clip = {
    x: Math.max(0, Math.floor(clip.x)),
    y: Math.max(0, Math.floor(clip.y)),
    width: Math.max(1, Math.ceil(clip.width)),
    height: Math.max(1, Math.ceil(clip.height)),
  };

  const base64 = await driver.captureCaptchaRegion(page, clip);
  const rel = (r: ProbeRect): CaptchaViewportBox => ({
    x: Math.round((r.x + offset.x - clip.x) * 10) / 10,
    y: Math.round((r.y + offset.y - clip.y) * 10) / 10,
    width: Math.round(r.width * 10) / 10,
    height: Math.round(r.height * 10) / 10,
  });
  const grid = gridShape(probe.tiles);
  const challenge: CaptchaVisionChallenge = {
    kind: visionKindOf(source),
    provider: source.kind === "text" ? "text" : source.detected.provider,
    prompt: probe.prompt,
    image: { mimeType: "image/png", base64, width: clip.width, height: clip.height },
    bounds: clip,
    tiles: probe.tiles.map((t, index) => ({
      index,
      selected: t.selected === true,
      bounds: rel(t.rect),
      target: elementTarget(source, t.selector),
    })),
    ...(grid !== undefined ? { grid } : {}),
    ...(probe.textInput !== undefined
      ? { textInput: { bounds: rel(probe.textInput.rect), target: elementTarget(source, probe.textInput.selector) } }
      : {}),
    ...(probe.verify !== undefined
      ? { verify: { bounds: rel(probe.verify.rect), target: elementTarget(source, probe.verify.selector) } }
      : {}),
    attempt,
    maxAttempts: CAPTCHA_VISION_MAX_WAVES,
    frameUrl: frame.frameUrl,
  };
  return { challenge, fingerprint: probe.fingerprint };
}

type VisionPresence = { kind: "gone" } | { kind: "stale" } | { kind: "present"; fingerprint: string };

async function checkVisionPresence(
  driver: CaptchaDriverHost,
  page: PageHandle,
  source: VisionSource,
): Promise<VisionPresence> {
  try {
    if (source.kind === "frame") {
      const frames = await driver.listFrames(page);
      const live = frames.find((f) => f.frameId === source.detected.frame.frameId);
      if (live === undefined) return { kind: "gone" };
      if (!(await isFrameVisible(driver, page, live.frameId))) return { kind: "gone" };
    }
    const probe = await probeVisionSource(driver, page, source);
    if (probe === null) return { kind: "gone" };
    return { kind: "present", fingerprint: probe.fingerprint };
  } catch (err) {
    if (isStaleError(err)) return source.kind === "text" ? { kind: "stale" } : { kind: "gone" };
    return { kind: "present", fingerprint: "" };
  }
}

function absolute(challenge: CaptchaVisionChallenge, box: CaptchaViewportBox): PointerPoint {
  return {
    x: challenge.bounds.x + box.x + box.width / 2,
    y: challenge.bounds.y + box.y + box.height / 2,
  };
}

async function performVisionAction(
  driver: CaptchaDriverHost,
  page: PageHandle,
  challenge: CaptchaVisionChallenge,
  action: CaptchaVisionAction,
  signal: AbortSignal | undefined,
): Promise<void> {
  const clickAt = driver.humanClickAt?.bind(driver);
  if (clickAt === undefined) throw new Error("captcha_vision_click_unavailable");
  const pause = async (): Promise<void> => {
    await sleepAbortable(120 + Math.round(Math.random() * 260), signal);
  };
  for (const index of action.tiles ?? []) {
    const tile = challenge.tiles[index];
    if (tile === undefined) continue;
    await clickAt(page, absolute(challenge, tile.bounds));
    await pause();
  }
  for (const p of action.points ?? []) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    const x = Math.min(Math.max(p.x, 0), challenge.bounds.width);
    const y = Math.min(Math.max(p.y, 0), challenge.bounds.height);
    await clickAt(page, { x: challenge.bounds.x + x, y: challenge.bounds.y + y });
    await pause();
  }
  if (typeof action.text === "string" && action.text.length > 0) {
    if (challenge.textInput === undefined || driver.humanTypeText === undefined) {
      throw new Error("captcha_vision_text_input_unavailable");
    }
    await clickAt(page, absolute(challenge, challenge.textInput.bounds));
    await pause();
    await driver.humanTypeText(page, action.text);
    await pause();
  }
  if (action.submit !== false) {
    if (challenge.verify !== undefined) {
      await clickAt(page, absolute(challenge, challenge.verify.bounds));
    } else if (driver.press !== undefined) {
      await driver.press("Enter", page);
    }
  }
}

async function runVisionTier(
  driver: CaptchaDriverHost,
  page: PageHandle,
  options: Tier1CaptchaOptions,
  source: VisionSource,
  justSubmitted = false,
): Promise<Tier1CaptchaResult> {
  const kind = visionKindOf(source);
  const frameUrl = frameOfSource(source).frameUrl;
  const state = visionWaveState(driver, page);
  const ownerAction = (
    reason: "captcha_challenge_wall" | "captcha_unsolved",
    detail: Tier1CaptchaDetail,
  ): Tier1CaptchaResult => ({
    status: "needs_owner_action",
    kind,
    reason,
    attempts: state.submits,
    frameUrl,
    detail,
  });

  // Never screenshot under the pre-reveal fence / restricted observe.
  if (options.screenshotsBlocked === true) {
    return ownerAction("captcha_challenge_wall", "restricted_mode_active");
  }
  if (driver.captureCaptchaRegion === undefined) {
    return ownerAction("captcha_challenge_wall", "vision_unreadable");
  }

  const verifyTimeoutMs = options.verifyTimeoutMs ?? 3_000;
  const pollIntervalMs = Math.max(25, options.pollIntervalMs ?? 150);
  const solver = options.captchaVisionSolver;
  if (solver === undefined) {
    if (justSubmitted && state.lastFingerprint !== null) {
      // The caller just clicked Verify: give the challenge time to clear or load
      // its next wave before deciding, so a closing animation is not re-surfaced.
      const deadline = Date.now() + verifyTimeoutMs;
      for (;;) {
        const presence = await checkVisionPresence(driver, page, source);
        if (presence.kind === "gone") {
          return { status: "solved", kind, attempts: state.submits, frameUrl };
        }
        if (presence.kind === "stale") return { status: "none" };
        if (presence.fingerprint !== "" && presence.fingerprint !== state.lastFingerprint) break;
        if (Date.now() >= deadline) break;
        await sleepAbortable(pollIntervalMs, options.signal);
      }
    }
    if (state.submits >= CAPTCHA_VISION_MAX_WAVES || state.surfaced >= CAPTCHA_VISION_MAX_SURFACINGS) {
      return ownerAction("captcha_challenge_wall", "vision_wave_limit");
    }
    const extracted = await extractVisionChallenge(driver, page, source, state.submits + 1).catch(
      () => null,
    );
    if (extracted === null) return ownerAction("captcha_challenge_wall", "vision_unreadable");
    state.surfaced += 1;
    state.lastFingerprint = extracted.fingerprint;
    const verifyTarget = extracted.challenge.verify?.target;
    state.lastVerify = verifyTarget !== undefined ? targetSelectorIdentity(verifyTarget) : null;
    return {
      status: "vision_challenge",
      kind,
      attempts: state.submits,
      frameUrl,
      challenge: extracted.challenge,
    };
  }

  for (;;) {
    if (state.submits >= CAPTCHA_VISION_MAX_WAVES) {
      return ownerAction("captcha_challenge_wall", "vision_wave_limit");
    }
    const extracted = await extractVisionChallenge(driver, page, source, state.submits + 1).catch(
      () => null,
    );
    if (extracted === null) return ownerAction("captcha_challenge_wall", "vision_unreadable");

    let action: CaptchaVisionAction | null;
    try {
      action = await solver(extracted.challenge, {
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });
    } catch {
      return ownerAction("captcha_unsolved", "vision_solver_failed");
    }
    if (action === null || action.giveUp === true) {
      return ownerAction("captcha_challenge_wall", "vision_solver_declined");
    }

    try {
      await performVisionAction(driver, page, extracted.challenge, action, options.signal);
    } catch (err) {
      if (options.signal?.aborted) throw err;
      return ownerAction("captcha_unsolved", "vision_solver_failed");
    }
    state.submits += 1;
    state.lastVerify = null;

    const deadline = Date.now() + verifyTimeoutMs;
    for (;;) {
      await sleepAbortable(pollIntervalMs, options.signal);
      const presence = await checkVisionPresence(driver, page, source);
      if (presence.kind === "gone") {
        return { status: "solved", kind, attempts: state.submits, frameUrl };
      }
      if (presence.kind === "stale") {
        // The page navigated after submit; the next document is checked on its own.
        return { status: "none" };
      }
      if (presence.fingerprint !== extracted.fingerprint && presence.fingerprint !== "") break;
      if (Date.now() >= deadline) break;
    }
  }
}
