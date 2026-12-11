// Tier-1 local CAPTCHA detection & human-cadence checkbox handler for Squirewright.
//
// Zero Patchright/Playwright imports. Zero `Runtime.enable` / `Console.enable`.
// Uses pure URL-based widget classification, performs bounded raw-CDP
// human-cadence checkbox clicks, and escalates cleanly to `needs_owner_action`
// on challenge walls or unsolved widgets without ever hanging or injecting
// main-world third-party solver callbacks.

import type { OpaqueFrameInfo, PageHandle } from "../types.js";
import type { SquirewrightDriver } from "./driver.js";

const CAPTCHA_FRAME_HOST_RE =
  /(?:^|\.)(?:hcaptcha\.com|challenges\.cloudflare\.com|recaptcha\.net|arkoselabs\.com|funcaptcha\.com)$/i;
const GOOGLE_RECAPTCHA_HOST_RE = /(?:^|\.)google\.com$/i;

export type CaptchaKind = "turnstile" | "recaptcha" | "hcaptcha";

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

export function captchaWidgetKindForFrameUrl(rawUrl: string): CaptchaKind | null {
  if (isRecaptchaCheckboxFrameUrl(rawUrl)) return "recaptcha";
  if (!isCaptchaFrameUrl(rawUrl)) return null;
  try {
    const url = new URL(rawUrl);
    if (/hcaptcha/i.test(url.hostname)) {
      return /challenge/i.test(`${url.pathname}${url.search}`) ? null : "hcaptcha";
    }
    if (/(?:^|\.)challenges\.cloudflare\.com$/i.test(url.hostname)) {
      return /\/turnstile\//i.test(url.pathname) ? "turnstile" : null;
    }
  } catch {
    return null;
  }
  return null;
}

export interface DetectedCaptchaWidget {
  kind: CaptchaKind;
  frame: OpaqueFrameInfo;
}

export interface DetectedCaptchaState {
  checkboxWidgets: DetectedCaptchaWidget[];
  challengeWallFrames: OpaqueFrameInfo[];
}

export type Tier1CaptchaResult =
  | { status: "none" }
  | {
      status: "solved";
      kind: CaptchaKind;
      attempts: number;
      frameUrl: string;
    }
  | {
      status: "needs_owner_action";
      kind: CaptchaKind | "unknown";
      reason: "captcha_challenge_wall" | "captcha_unsolved";
      attempts: number;
      frameUrl: string;
    };

export interface Tier1CaptchaOptions {
  /** Maximum checkbox click attempts before escalating to `needs_owner_action`. Default: 1. */
  maxAttempts?: number;
  /** How long to wait after clicking for the checkbox/challenge to settle (ms). Default: 3000. */
  verifyTimeoutMs?: number;
  /** Poll interval during verification wait (ms). Default: 150. */
  pollIntervalMs?: number;
  /** Optional override classifier for local synthetic test fixtures. */
  classifyFrameUrl?: (url: string) => {
    isCaptcha: boolean;
    checkboxKind: CaptchaKind | null;
  };
  /** Optional custom selector inside the checkbox frame (defaults to checkbox/body). */
  checkboxSelector?: string;
  /** Optional verification predicate to determine if the widget has been solved. */
  isSolved?: () => Promise<boolean>;
  signal?: AbortSignal;
}

function defaultClassifyFrameUrl(url: string): {
  isCaptcha: boolean;
  checkboxKind: CaptchaKind | null;
} {
  const isCaptcha = isCaptchaFrameUrl(url);
  const checkboxKind = captchaWidgetKindForFrameUrl(url);
  return { isCaptcha, checkboxKind };
}

/**
 * Pure URL-based Tier-1 CAPTCHA widget detection over opaque frame descriptors.
 * Distinguishes clickable checkbox-family widgets from hard visual/enterprise
 * challenge walls (`bframe`, hCaptcha challenge, Arkose/FunCaptcha).
 */
export function detectTier1CaptchaWidgets(
  frames: readonly OpaqueFrameInfo[],
  classifyFrameUrl: (url: string) => {
    isCaptcha: boolean;
    checkboxKind: CaptchaKind | null;
  } = defaultClassifyFrameUrl,
): DetectedCaptchaState {
  const checkboxWidgets: DetectedCaptchaWidget[] = [];
  const challengeWallFrames: OpaqueFrameInfo[] = [];

  for (const frame of frames) {
    if (frame.isMainFrame) continue;
    const { isCaptcha, checkboxKind } = classifyFrameUrl(frame.frameUrl);
    if (!isCaptcha) continue;
    if (checkboxKind !== null) {
      checkboxWidgets.push({ kind: checkboxKind, frame });
    } else {
      challengeWallFrames.push(frame);
    }
  }

  return { checkboxWidgets, challengeWallFrames };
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

async function defaultCheckWidgetSolved(
  driver: SquirewrightDriver,
  page: PageHandle,
  widgetFrame: OpaqueFrameInfo,
  classifyFrameUrl: (url: string) => {
    isCaptcha: boolean;
    checkboxKind: CaptchaKind | null;
  },
): Promise<{ solved: boolean; escalatedToWall: boolean; wallUrl?: string }> {
  const currentFrames = await driver.listFrames(page);
  const detected = detectTier1CaptchaWidgets(currentFrames, classifyFrameUrl);
  if (detected.challengeWallFrames.length > 0) {
    return {
      solved: false,
      escalatedToWall: true,
      wallUrl: detected.challengeWallFrames[0]!.frameUrl,
    };
  }
  const stillPresent = currentFrames.find(
    (f) => f.frameId === widgetFrame.frameId || f.frameUrl === widgetFrame.frameUrl,
  );
  if (stillPresent === undefined) {
    return { solved: true, escalatedToWall: false };
  }

  // Check accessible/DOM checkbox solved signals inside the widget frame via
  // isolated world (zero `Runtime.enable`).
  const state = await driver
    .probeFrameIsolatedWorld<{ checked?: boolean; hasToken?: boolean }>(
      page,
      stillPresent.frameId,
      `(() => {
        const cb = document.querySelector('input[type="checkbox"], [role="checkbox"], [aria-checked]');
        const checked =
          Boolean(cb && ("checked" in cb ? cb.checked : false)) ||
          cb?.getAttribute?.("aria-checked") === "true" ||
          document.body?.dataset?.captchaSolved === "true";
        const tokenInput = document.querySelector('input[name="cf-turnstile-response"], textarea[name="g-recaptcha-response"], textarea[name="h-captcha-response"]');
        const hasToken = Boolean(tokenInput && typeof tokenInput.value === "string" && tokenInput.value.trim().length > 0);
        return { checked, hasToken };
      })()`,
    )
    .catch(() => null);

  if (state !== null && (state.checked === true || state.hasToken === true)) {
    return { solved: true, escalatedToWall: false };
  }
  return { solved: false, escalatedToWall: false };
}

/**
 * Attempt bounded Tier-1 local CAPTCHA handling via raw CDP without
 * `Runtime.enable`. Returns `{ status: "needs_owner_action", ... }` whenever
 * a hard visual/enterprise wall appears or bounded checkbox attempts do not
 * resolve the widget.
 */
export async function attemptTier1LocalCaptcha(
  driver: SquirewrightDriver,
  page: PageHandle,
  options: Tier1CaptchaOptions = {},
): Promise<Tier1CaptchaResult> {
  const classify = options.classifyFrameUrl ?? defaultClassifyFrameUrl;
  const maxAttempts = Math.max(1, options.maxAttempts ?? 1);
  const verifyTimeoutMs = options.verifyTimeoutMs ?? 3_000;
  const pollIntervalMs = Math.max(25, options.pollIntervalMs ?? 150);

  const initialFrames = await driver.listFrames(page);
  const detected = detectTier1CaptchaWidgets(initialFrames, classify);

  // Hard challenge wall already active — never attempt to click image grids.
  if (detected.challengeWallFrames.length > 0) {
    return {
      status: "needs_owner_action",
      kind: "unknown",
      reason: "captcha_challenge_wall",
      attempts: 0,
      frameUrl: detected.challengeWallFrames[0]!.frameUrl,
    };
  }

  if (detected.checkboxWidgets.length === 0) {
    return { status: "none" };
  }

  const primary = detected.checkboxWidgets[0]!;
  let attempts = 0;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    attempts = attempt;
    // Refresh live frame info before dispatching.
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

    const selectorCandidates = options.checkboxSelector
      ? [options.checkboxSelector]
      : [
          'input[type="checkbox"]',
          '[role="checkbox"]',
          ".recaptcha-checkbox-border",
          "#checkbox",
          "label",
          "body",
        ];

    let clicked = false;
    for (const selector of selectorCandidates) {
      try {
        await driver.click(
          {
            kind: "frame",
            frame: {
              frameId: targetWidget.frame.frameId,
              framePath: targetWidget.frame.framePath,
              frameOrigin: targetWidget.frame.frameOrigin,
              frameUrl: targetWidget.frame.frameUrl,
              frameDocGen: targetWidget.frame.frameDocGen,
            },
            selector,
            method: "click",
          },
          page,
        );
        clicked = true;
        break;
      } catch {
        // Try next selector candidate inside the checkbox frame.
      }
    }

    if (!clicked) {
      // Fallback: click center of the iframe element itself on the parent page.
      try {
        await driver.clickFrameCenter(page, targetWidget.frame.frameId);
        clicked = true;
      } catch {
        // Could not click widget frame; escalate cleanly.
      }
    }

    const deadline = Date.now() + verifyTimeoutMs;
    while (Date.now() < deadline) {
      if (options.isSolved !== undefined) {
        if (await options.isSolved()) {
          return {
            status: "solved",
            kind: primary.kind,
            attempts,
            frameUrl: primary.frame.frameUrl,
          };
        }
      }
      const check = await defaultCheckWidgetSolved(driver, page, targetWidget.frame, classify);
      if (check.escalatedToWall) {
        return {
          status: "needs_owner_action",
          kind: primary.kind,
          reason: "captcha_challenge_wall",
          attempts,
          frameUrl: check.wallUrl ?? primary.frame.frameUrl,
        };
      }
      if (check.solved) {
        return {
          status: "solved",
          kind: primary.kind,
          attempts,
          frameUrl: primary.frame.frameUrl,
        };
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
