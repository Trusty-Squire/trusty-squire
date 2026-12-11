// Lightweight human-cadence raw-CDP input primitives for Squirewright.
//
// Zero Patchright/Playwright imports.
// Uses native CDP `Input.dispatchMouseEvent`, `Input.dispatchKeyEvent`, and
// `Input.insertText` with Bezier pointer motion and non-uniform timing jitter.
// Seedable for deterministic unit tests; `humanize: false` disables delays for
// fast deterministic parity tests while still using real CDP input events.

import type { RawCdpClient } from "./cdp-client.js";

export type RandomSource = () => number;

/** Deterministic Mulberry32 PRNG for reproducible tests. */
export function createSeededRng(seed: number): RandomSource {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface PointerPoint {
  x: number;
  y: number;
}

export interface MouseMotionStep {
  x: number;
  y: number;
  delayMs: number;
}

export interface HumanInputOptions {
  humanize?: boolean;
  seed?: number;
  rng?: RandomSource;
  signal?: AbortSignal;
  timeoutMs?: number;
}

function getRng(options: HumanInputOptions): RandomSource {
  if (options.rng !== undefined) return options.rng;
  if (options.seed !== undefined) return createSeededRng(options.seed);
  return Math.random;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("input_aborted"));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("input_aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Generate a curved, stepped Bezier pointer path with non-uniform timing from
 * `from` to `to`. Always terminates at the exact target coordinates.
 */
export function generateHumanMousePath(
  from: PointerPoint,
  to: PointerPoint,
  options: { humanize?: boolean; rng?: RandomSource; seed?: number } = {},
): MouseMotionStep[] {
  const humanize = options.humanize ?? true;
  if (!humanize) {
    return [{ x: Math.round(to.x), y: Math.round(to.y), delayMs: 0 }];
  }

  const rng =
    options.rng ?? (options.seed !== undefined ? createSeededRng(options.seed) : Math.random);
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const distance = Math.hypot(dx, dy);

  if (distance < 2) {
    return [
      {
        x: Math.round(to.x),
        y: Math.round(to.y),
        delayMs: Math.round(8 + rng() * 16),
      },
    ];
  }

  // Scale step count modestly with travel distance so motion stays crisp (<200ms).
  const steps = Math.max(5, Math.min(18, Math.round(distance / 45) + 4));
  // Perpendicular vector for subtle natural arc curvature.
  const nx = -dy / distance;
  const ny = dx / distance;
  const bendMag = Math.min(48, Math.max(4, distance * (0.06 + rng() * 0.12)));
  const bendSign = rng() < 0.5 ? -1 : 1;

  const ctrl1x = from.x + dx * (0.25 + rng() * 0.15) + nx * bendMag * bendSign;
  const ctrl1y = from.y + dy * (0.25 + rng() * 0.15) + ny * bendMag * bendSign;
  const ctrl2x = from.x + dx * (0.65 + rng() * 0.15) + nx * bendMag * bendSign * 0.5;
  const ctrl2y = from.y + dy * (0.65 + rng() * 0.15) + ny * bendMag * bendSign * 0.5;

  const path: MouseMotionStep[] = [];
  for (let i = 1; i <= steps; i++) {
    const rawT = i / steps;
    // Smoothstep ease-in-out so motion accelerates mid-flight and decelerates onto target.
    const t = rawT * rawT * (3 - 2 * rawT);
    const inv = 1 - t;
    const bx =
      inv * inv * inv * from.x +
      3 * inv * inv * t * ctrl1x +
      3 * inv * t * t * ctrl2x +
      t * t * t * to.x;
    const by =
      inv * inv * inv * from.y +
      3 * inv * inv * t * ctrl1y +
      3 * inv * t * t * ctrl2y +
      t * t * t * to.y;

    const jitter = i === steps ? 0 : (rng() - 0.5) * 1.4;
    const x = i === steps ? to.x : bx + jitter;
    const y = i === steps ? to.y : by + jitter;
    // Non-uniform per-step delay: faster mid-flight, slightly slower near settle.
    const edgeFactor = rawT < 0.2 || rawT > 0.8 ? 1.35 : 0.75;
    const delayMs = Math.round((4 + rng() * 11) * edgeFactor);
    path.push({
      x: Math.round(x * 10) / 10,
      y: Math.round(y * 10) / 10,
      delayMs,
    });
  }
  return path;
}

/** Generate non-uniform inter-keystroke delays for human-cadence typing. */
export function generateKeystrokeDelays(
  length: number,
  options: { humanize?: boolean; rng?: RandomSource; seed?: number } = {},
): number[] {
  const humanize = options.humanize ?? true;
  if (!humanize || length <= 0) {
    return Array.from({ length: Math.max(0, length) }, () => 0);
  }
  const rng =
    options.rng ?? (options.seed !== undefined ? createSeededRng(options.seed) : Math.random);
  const delays: number[] = [];
  for (let i = 0; i < length; i++) {
    // Occasional brief natural rhythm pause (~12% chance) + normal jitter.
    const base = 18 + rng() * 44;
    const extra = rng() < 0.12 ? 25 + rng() * 45 : 0;
    delays.push(Math.round(base + extra));
  }
  return delays;
}

/** Generate non-uniform mouse button dwell duration (mousePressed -> mouseReleased). */
export function sampleClickDwellMs(
  options: { humanize?: boolean; rng?: RandomSource; seed?: number } = {},
): number {
  const humanize = options.humanize ?? true;
  if (!humanize) return 0;
  const rng =
    options.rng ?? (options.seed !== undefined ? createSeededRng(options.seed) : Math.random);
  return Math.round(28 + rng() * 68);
}

/**
 * Dispatch a human-cadence raw-CDP left click at `(to.x, to.y)` on `sessionId`,
 * moving from `from` along a Bezier trajectory first.
 */
export async function dispatchHumanClick(
  client: RawCdpClient,
  sessionId: string,
  from: PointerPoint,
  to: PointerPoint,
  options: HumanInputOptions & {
    button?: "left" | "right" | "middle";
    clickCount?: number;
    onBeforePress?: () => void | Promise<void>;
  } = {},
): Promise<PointerPoint> {
  const humanize = options.humanize ?? true;
  const rng = getRng(options);
  const button = options.button ?? "left";
  const clickCount = options.clickCount ?? 1;
  const sendOpts = {
    sessionId,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  };

  const steps = generateHumanMousePath(from, to, { humanize, rng });
  for (const step of steps) {
    await client.send(
      "Input.dispatchMouseEvent",
      {
        type: "mouseMoved",
        x: step.x,
        y: step.y,
        button: "none",
        buttons: 0,
      },
      sendOpts,
    );
    if (step.delayMs > 0) {
      await sleepAbortable(step.delayMs, options.signal);
    }
  }

  const finalStep = steps[steps.length - 1] ?? { x: to.x, y: to.y };
  const buttonsMask = button === "left" ? 1 : button === "right" ? 2 : 4;

  await options.onBeforePress?.();

  await client.send(
    "Input.dispatchMouseEvent",
    {
      type: "mousePressed",
      x: finalStep.x,
      y: finalStep.y,
      button,
      buttons: buttonsMask,
      clickCount,
    },
    sendOpts,
  );

  const dwellMs = sampleClickDwellMs({ humanize, rng });
  if (dwellMs > 0) {
    await sleepAbortable(dwellMs, options.signal);
  }

  await client.send(
    "Input.dispatchMouseEvent",
    {
      type: "mouseReleased",
      x: finalStep.x,
      y: finalStep.y,
      button,
      buttons: 0,
      clickCount,
    },
    sendOpts,
  );

  return { x: finalStep.x, y: finalStep.y };
}

/**
 * Type text into the currently focused control via raw CDP `Input.insertText`
 * (chunked per grapheme/char with human cadence when `humanize: true`, or a
 * single atomic `Input.insertText` when `humanize: false`).
 */
export async function dispatchHumanType(
  client: RawCdpClient,
  sessionId: string,
  text: string,
  options: HumanInputOptions = {},
): Promise<void> {
  if (text.length === 0) return;
  const humanize = options.humanize ?? true;
  const sendOpts = {
    sessionId,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  };

  if (!humanize) {
    await client.send("Input.insertText", { text }, sendOpts);
    return;
  }

  const rng = getRng(options);
  const chars = Array.from(text);
  const delays = generateKeystrokeDelays(chars.length, { humanize: true, rng });
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    if (ch === "\n" || ch === "\r") {
      await dispatchKeyPress(client, sessionId, "Enter", options);
    } else {
      await client.send("Input.insertText", { text: ch }, sendOpts);
    }
    if (i < chars.length - 1 && delays[i]! > 0) {
      await sleepAbortable(delays[i]!, options.signal);
    }
  }
}

interface KeyDefinition {
  key: string;
  code: string;
  keyCode: number;
  text?: string;
}

const NAMED_KEYS: Readonly<Record<string, KeyDefinition>> = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", keyCode: 9 },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  Delete: { key: "Delete", code: "Delete", keyCode: 46 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
  " ": { key: " ", code: "Space", keyCode: 32, text: " " },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  Home: { key: "Home", code: "Home", keyCode: 36 },
  End: { key: "End", code: "End", keyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
};

const MODIFIER_BITS: Readonly<Record<string, number>> = {
  Alt: 1,
  Control: 2,
  Ctrl: 2,
  Meta: 4,
  Command: 4,
  Shift: 8,
};

function resolveKeySpec(keyChord: string): { def: KeyDefinition; modifiers: number } {
  const parts = keyChord.split("+").filter((p) => p.length > 0);
  if (parts.length === 0) {
    return { def: { key: keyChord, code: "", keyCode: 0 }, modifiers: 0 };
  }
  let modifiers = 0;
  for (let i = 0; i < parts.length - 1; i++) {
    const bit = MODIFIER_BITS[parts[i]!];
    if (bit !== undefined) modifiers |= bit;
  }
  const mainKey = parts[parts.length - 1]!;
  const named = NAMED_KEYS[mainKey];
  if (named !== undefined) {
    return { def: named, modifiers };
  }
  if (mainKey.length === 1) {
    const upper = mainKey.toUpperCase();
    const charCode = upper.charCodeAt(0);
    const isLetter = charCode >= 65 && charCode <= 90;
    const isDigit = charCode >= 48 && charCode <= 57;
    const code = isLetter ? `Key${upper}` : isDigit ? `Digit${upper}` : "";
    return {
      def: {
        key: mainKey,
        code,
        keyCode: charCode,
        ...(modifiers === 0 || modifiers === 8 ? { text: mainKey } : {}),
      },
      modifiers,
    };
  }
  return {
    def: { key: mainKey, code: mainKey, keyCode: 0 },
    modifiers,
  };
}

/** Dispatch a single key or modifier chord (`Enter`, `Control+a`, etc.) over raw CDP. */
export async function dispatchKeyPress(
  client: RawCdpClient,
  sessionId: string,
  keyChord: string,
  options: HumanInputOptions = {},
): Promise<void> {
  const { def, modifiers } = resolveKeySpec(keyChord);
  const sendOpts = {
    sessionId,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  };

  await client.send(
    "Input.dispatchKeyEvent",
    {
      type: def.text !== undefined ? "keyDown" : "rawKeyDown",
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.keyCode,
      nativeVirtualKeyCode: def.keyCode,
      modifiers,
      ...(def.text !== undefined ? { text: def.text, unmodifiedText: def.text } : {}),
    },
    sendOpts,
  );

  await client.send(
    "Input.dispatchKeyEvent",
    {
      type: "keyUp",
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.keyCode,
      nativeVirtualKeyCode: def.keyCode,
      modifiers,
    },
    sendOpts,
  );
}
