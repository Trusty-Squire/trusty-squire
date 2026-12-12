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

/** Generate a single right-skewed inter-key flight delay for humanized text entry. */
function sampleHumanTypeFlightMs(rng: RandomSource): number {
  const u = rng();
  const base = 10 + u * u * 85;
  const extra = rng() < 0.18 ? 35 + rng() * 65 : 0;
  return Math.round(base + extra);
}

/** Generate a brief post-arrival hover settle duration before mouse press (`~25–45ms`). */
export function sampleHoverSettleMs(
  options: { humanize?: boolean; rng?: RandomSource; seed?: number } = {},
): number {
  const humanize = options.humanize ?? true;
  if (!humanize) return 0;
  const rng =
    options.rng ?? (options.seed !== undefined ? createSeededRng(options.seed) : Math.random);
  return Math.round(25 + rng() * 20);
}

/** Generate non-uniform physical key hold duration (`keyDown` -> `keyUp`, `~40–85ms`). */
export function sampleKeyHoldMs(
  options: { humanize?: boolean; rng?: RandomSource; seed?: number } = {},
): number {
  const humanize = options.humanize ?? true;
  if (!humanize) return 0;
  const rng =
    options.rng ?? (options.seed !== undefined ? createSeededRng(options.seed) : Math.random);
  return Math.round(40 + rng() * 45);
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

  const hoverSettleMs = sampleHoverSettleMs({ humanize, rng });
  if (hoverSettleMs > 0) {
    await sleepAbortable(hoverSettleMs, options.signal);
  }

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

interface PrintableAsciiKeySpec {
  key: string;
  code: string;
  keyCode: number;
  modifiers: number;
  text: string;
  unmodifiedText: string;
}

const SHIFTED_DIGIT_KEYS: Readonly<Record<string, { digit: string; keyCode: number }>> = {
  "!": { digit: "1", keyCode: 49 },
  "@": { digit: "2", keyCode: 50 },
  "#": { digit: "3", keyCode: 51 },
  $: { digit: "4", keyCode: 52 },
  "%": { digit: "5", keyCode: 53 },
  "^": { digit: "6", keyCode: 54 },
  "&": { digit: "7", keyCode: 55 },
  "*": { digit: "8", keyCode: 56 },
  "(": { digit: "9", keyCode: 57 },
  ")": { digit: "0", keyCode: 48 },
};

const US_OEM_KEY_PAIRS: ReadonlyArray<{
  unshifted: string;
  shifted: string;
  code: string;
  keyCode: number;
}> = [
  { unshifted: "`", shifted: "~", code: "Backquote", keyCode: 192 },
  { unshifted: "-", shifted: "_", code: "Minus", keyCode: 189 },
  { unshifted: "=", shifted: "+", code: "Equal", keyCode: 187 },
  { unshifted: "[", shifted: "{", code: "BracketLeft", keyCode: 219 },
  { unshifted: "]", shifted: "}", code: "BracketRight", keyCode: 221 },
  { unshifted: "\\", shifted: "|", code: "Backslash", keyCode: 220 },
  { unshifted: ";", shifted: ":", code: "Semicolon", keyCode: 186 },
  { unshifted: "'", shifted: '"', code: "Quote", keyCode: 222 },
  { unshifted: ",", shifted: "<", code: "Comma", keyCode: 188 },
  { unshifted: ".", shifted: ">", code: "Period", keyCode: 190 },
  { unshifted: "/", shifted: "?", code: "Slash", keyCode: 191 },
];

const US_OEM_KEY_MAP: ReadonlyMap<string, PrintableAsciiKeySpec> = (() => {
  const map = new Map<string, PrintableAsciiKeySpec>();
  for (const pair of US_OEM_KEY_PAIRS) {
    map.set(pair.unshifted, {
      key: pair.unshifted,
      code: pair.code,
      keyCode: pair.keyCode,
      modifiers: 0,
      text: pair.unshifted,
      unmodifiedText: pair.unshifted,
    });
    map.set(pair.shifted, {
      key: pair.shifted,
      code: pair.code,
      keyCode: pair.keyCode,
      modifiers: 8,
      text: pair.shifted,
      unmodifiedText: pair.unshifted,
    });
  }
  return map;
})();

/**
 * Resolve a single printable US-ASCII character (`0x20`..`0x7E`) to its CDP
 * `Input.dispatchKeyEvent` specification. Returns `null` for non-ASCII or
 * multi-codepoint graphemes so callers can fall back to `Input.insertText`.
 */
export function resolvePrintableAsciiKey(ch: string): PrintableAsciiKeySpec | null {
  if (ch.length !== 1) return null;
  const codePoint = ch.charCodeAt(0);
  if (codePoint === 32) {
    return {
      key: " ",
      code: "Space",
      keyCode: 32,
      modifiers: 0,
      text: " ",
      unmodifiedText: " ",
    };
  }
  if (codePoint >= 97 && codePoint <= 122) {
    const upper = ch.toUpperCase();
    return {
      key: ch,
      code: `Key${upper}`,
      keyCode: upper.charCodeAt(0),
      modifiers: 0,
      text: ch,
      unmodifiedText: ch,
    };
  }
  if (codePoint >= 65 && codePoint <= 90) {
    return {
      key: ch,
      code: `Key${ch}`,
      keyCode: codePoint,
      modifiers: 8,
      text: ch,
      unmodifiedText: ch.toLowerCase(),
    };
  }
  if (codePoint >= 48 && codePoint <= 57) {
    return {
      key: ch,
      code: `Digit${ch}`,
      keyCode: codePoint,
      modifiers: 0,
      text: ch,
      unmodifiedText: ch,
    };
  }
  const shiftedDigit = SHIFTED_DIGIT_KEYS[ch];
  if (shiftedDigit !== undefined) {
    return {
      key: ch,
      code: `Digit${shiftedDigit.digit}`,
      keyCode: shiftedDigit.keyCode,
      modifiers: 8,
      text: ch,
      unmodifiedText: shiftedDigit.digit,
    };
  }
  return US_OEM_KEY_MAP.get(ch) ?? null;
}

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function splitGraphemes(text: string): string[] {
  const out: string[] = [];
  for (const seg of GRAPHEME_SEGMENTER.segment(text)) {
    out.push(seg.segment);
  }
  return out;
}

/**
 * Type text into the currently focused control.
 *
 * - When `humanize: true` (default): emits authentic CDP `Input.dispatchKeyEvent`
 *   (`keyDown` -> physical key hold -> `keyUp`) with jittered inter-key flight
 *   delays for standard US-ASCII keyboard characters, falling back to
 *   `Input.insertText` for literal tabs, non-ASCII, and multi-codepoint graphemes.
 * - When `humanize: false`: emits a single fast atomic `Input.insertText`.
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
  const chars = splitGraphemes(text);
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    if (ch === "\n" || ch === "\r" || ch === "\r\n") {
      await client.send(
        "Input.dispatchKeyEvent",
        {
          type: "keyDown",
          key: "Enter",
          code: "Enter",
          windowsVirtualKeyCode: 13,
          nativeVirtualKeyCode: 13,
          modifiers: 0,
          text: "\r",
          unmodifiedText: "\r",
        },
        sendOpts,
      );
      const holdMs = sampleKeyHoldMs({ humanize: true, rng });
      if (holdMs > 0) {
        await sleepAbortable(holdMs, options.signal);
      }
      await client.send(
        "Input.dispatchKeyEvent",
        {
          type: "keyUp",
          key: "Enter",
          code: "Enter",
          windowsVirtualKeyCode: 13,
          nativeVirtualKeyCode: 13,
          modifiers: 0,
        },
        sendOpts,
      );
    } else {
      const asciiSpec = resolvePrintableAsciiKey(ch);
      if (asciiSpec !== null) {
        await client.send(
          "Input.dispatchKeyEvent",
          {
            type: "keyDown",
            key: asciiSpec.key,
            code: asciiSpec.code,
            windowsVirtualKeyCode: asciiSpec.keyCode,
            nativeVirtualKeyCode: asciiSpec.keyCode,
            modifiers: asciiSpec.modifiers,
            text: asciiSpec.text,
            unmodifiedText: asciiSpec.unmodifiedText,
          },
          sendOpts,
        );
        const holdMs = sampleKeyHoldMs({ humanize: true, rng });
        if (holdMs > 0) {
          await sleepAbortable(holdMs, options.signal);
        }
        await client.send(
          "Input.dispatchKeyEvent",
          {
            type: "keyUp",
            key: asciiSpec.key,
            code: asciiSpec.code,
            windowsVirtualKeyCode: asciiSpec.keyCode,
            nativeVirtualKeyCode: asciiSpec.keyCode,
            modifiers: asciiSpec.modifiers,
          },
          sendOpts,
        );
      } else {
        await client.send("Input.insertText", { text: ch }, sendOpts);
      }
    }
    // Apply inter-key flight jitter between characters in multi-character calls
    // and after single-character calls (e.g. per-character focus-checked typing loops).
    if (i < chars.length - 1 || chars.length === 1) {
      const flightMs = sampleHumanTypeFlightMs(rng);
      if (flightMs > 0) {
        await sleepAbortable(flightMs, options.signal);
      }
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

export interface WheelTickStep {
  deltaY: number;
  delayMs: number;
}

/**
 * Split a vertical wheel scroll delta into realistic multi-tick wheel steps
 * whose `deltaY` values sum exactly to `Math.round(totalDeltaY)`.
 */
export function generateWheelTicks(
  totalDeltaY: number,
  options: { humanize?: boolean; rng?: RandomSource; seed?: number } = {},
): WheelTickStep[] {
  const roundedTotal = Math.round(totalDeltaY);
  if (roundedTotal === 0) return [];
  const humanize = options.humanize ?? true;
  const absTotal = Math.abs(roundedTotal);
  if (!humanize || absTotal < 4) {
    return [{ deltaY: roundedTotal, delayMs: 0 }];
  }

  const rng =
    options.rng ?? (options.seed !== undefined ? createSeededRng(options.seed) : Math.random);
  const sign = roundedTotal < 0 ? -1 : 1;
  const count = Math.min(absTotal, Math.max(4, Math.min(8, Math.round(absTotal / 115))));
  const weights = Array.from({ length: count }, () => 0.7 + rng() * 0.6);
  const weightSum = weights.reduce((a, b) => a + b, 0);
  const ticks: WheelTickStep[] = [];
  let assigned = 0;

  for (let i = 0; i < count; i++) {
    const remaining = absTotal - assigned;
    const minLeftAfter = count - 1 - i;
    const mag =
      i === count - 1
        ? remaining
        : Math.max(1, Math.min(remaining - minLeftAfter, Math.round((absTotal * weights[i]!) / weightSum)));
    assigned += mag;
    const delayMs = i === count - 1 ? 0 : Math.round(18 + rng() * 32);
    ticks.push({ deltaY: sign * mag, delayMs });
  }
  return ticks;
}

/**
 * Dispatch an authentic multi-tick CDP `mouseWheel` scroll at `at`, gliding
 * smoothly from `from` first when the pointer is not already there.
 */
export async function dispatchHumanWheel(
  client: RawCdpClient,
  sessionId: string,
  from: PointerPoint,
  at: PointerPoint,
  deltaY: number,
  options: HumanInputOptions = {},
): Promise<PointerPoint> {
  const humanize = options.humanize ?? true;
  const rng = getRng(options);
  const sendOpts = {
    sessionId,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  };

  let currentPoint: PointerPoint = { x: Math.round(at.x), y: Math.round(at.y) };
  if (Math.hypot(at.x - from.x, at.y - from.y) >= 2) {
    const moveSteps = generateHumanMousePath(from, at, { humanize, rng });
    for (const step of moveSteps) {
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
      currentPoint = { x: step.x, y: step.y };
    }
  }

  const ticks = generateWheelTicks(deltaY, { humanize, rng });
  for (const tick of ticks) {
    await client.send(
      "Input.dispatchMouseEvent",
      {
        type: "mouseWheel",
        x: currentPoint.x,
        y: currentPoint.y,
        deltaX: 0,
        deltaY: tick.deltaY,
      },
      sendOpts,
    );
    if (tick.delayMs > 0) {
      await sleepAbortable(tick.delayMs, options.signal);
    }
  }

  return currentPoint;
}

/**
 * Generate a humanized horizontal-ish drag path from `from` to `to` with
 * ease-out pacing (fast start, slow settle), tiny vertical wobble, and an
 * optional natural 1–3px overshoot followed by a settle-back. The final step
 * always lands exactly on `to`.
 */
export function generateHumanDragPath(
  from: PointerPoint,
  to: PointerPoint,
  options: { humanize?: boolean; rng?: RandomSource; seed?: number; overshoot?: boolean } = {},
): MouseMotionStep[] {
  const humanize = options.humanize ?? true;
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const distance = Math.hypot(dx, dy);
  if (!humanize) {
    // Still emit a few intermediate moves so drag listeners observe motion.
    const steps = Math.max(2, Math.min(8, Math.round(distance / 40)));
    const path: MouseMotionStep[] = [];
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      path.push({
        x: i === steps ? to.x : Math.round((from.x + dx * t) * 10) / 10,
        y: i === steps ? to.y : Math.round((from.y + dy * t) * 10) / 10,
        delayMs: 0,
      });
    }
    return path;
  }

  const rng =
    options.rng ?? (options.seed !== undefined ? createSeededRng(options.seed) : Math.random);
  if (distance < 1) {
    return [{ x: to.x, y: to.y, delayMs: Math.round(10 + rng() * 20) }];
  }
  const steps = Math.max(10, Math.min(40, Math.round(distance / 8) + 8));
  const wobbleAmp = 0.6 + rng() * 1.2;
  const wobblePhase = rng() * Math.PI * 2;
  const ux = dx / distance;
  const uy = dy / distance;
  const wantOvershoot = (options.overshoot ?? true) && distance > 20 && rng() < 0.85;
  const overshootPx = wantOvershoot ? 1 + rng() * 2 : 0;
  const peak = { x: to.x + ux * overshootPx, y: to.y + uy * overshootPx };

  const path: MouseMotionStep[] = [];
  for (let i = 1; i <= steps; i++) {
    const rawT = i / steps;
    // Ease-out cubic: quick initial pull, decelerating approach.
    const t = 1 - Math.pow(1 - rawT, 3);
    const last = i === steps;
    const wobble = last ? 0 : Math.sin(wobblePhase + rawT * Math.PI * 2) * wobbleAmp * (1 - rawT);
    const x = last ? peak.x : from.x + (peak.x - from.x) * t - uy * wobble;
    const y = last ? peak.y : from.y + (peak.y - from.y) * t + ux * wobble;
    const delayMs = Math.round((8 + rng() * 14) * (rawT > 0.75 ? 1.6 : 1));
    path.push({ x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10, delayMs });
  }
  if (overshootPx > 0) {
    // Natural settle-back from the overshoot onto the exact target.
    path.push({
      x: Math.round((to.x + ux * overshootPx * 0.4) * 10) / 10,
      y: Math.round((to.y + uy * overshootPx * 0.4) * 10) / 10,
      delayMs: Math.round(30 + rng() * 50),
    });
    path.push({ x: to.x, y: to.y, delayMs: Math.round(25 + rng() * 45) });
  } else {
    const final = path[path.length - 1]!;
    final.x = to.x;
    final.y = to.y;
  }
  return path;
}

type DispatchMouseParams = {
  type: "mouseMoved" | "mousePressed" | "mouseReleased";
  x: number;
  y: number;
  button: "none" | "left";
  buttons: number;
  clickCount?: number;
};

function sendOptsFor(
  sessionId: string,
  options: HumanInputOptions,
  withSignal = true,
): { sessionId: string; timeoutMs?: number; signal?: AbortSignal } {
  return {
    sessionId,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(withSignal && options.signal !== undefined ? { signal: options.signal } : {}),
  };
}

async function sendMouse(
  client: RawCdpClient,
  sessionId: string,
  params: DispatchMouseParams,
  options: HumanInputOptions,
  withSignal = true,
): Promise<void> {
  await client.send("Input.dispatchMouseEvent", params, sendOptsFor(sessionId, options, withSignal));
}

/**
 * Release the left button. Never passes the caller's AbortSignal: a release must
 * reach Chrome even when the surrounding operation was aborted, so the page never
 * sees a stuck pressed button.
 */
async function releaseLeftButton(
  client: RawCdpClient,
  sessionId: string,
  at: PointerPoint,
  options: HumanInputOptions,
): Promise<void> {
  await sendMouse(
    client,
    sessionId,
    { type: "mouseReleased", x: at.x, y: at.y, button: "left", buttons: 0, clickCount: 1 },
    { ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}) },
    false,
  ).catch(() => undefined);
}

async function approachPoint(
  client: RawCdpClient,
  sessionId: string,
  from: PointerPoint | undefined,
  to: PointerPoint,
  options: HumanInputOptions,
  rng: RandomSource,
): Promise<void> {
  const humanize = options.humanize ?? true;
  const steps =
    from !== undefined
      ? generateHumanMousePath(from, to, { humanize, rng })
      : [{ x: to.x, y: to.y, delayMs: 0 }];
  for (const step of steps) {
    await sendMouse(
      client,
      sessionId,
      { type: "mouseMoved", x: step.x, y: step.y, button: "none", buttons: 0 },
      options,
    );
    if (step.delayMs > 0) await sleepAbortable(step.delayMs, options.signal);
  }
}

/**
 * Dispatch a humanized raw-CDP left-button drag: optional approach glide from
 * `approachFrom`, press at `from`, short grab pause, ease-out drag with
 * micro-wobble and natural overshoot/settle to `to`, then release.
 * `mouseReleased` is ALWAYS dispatched once the button was pressed (including
 * on abort, timeout, or CDP error).
 */
export async function dispatchHumanDrag(
  client: RawCdpClient,
  sessionId: string,
  from: PointerPoint,
  to: PointerPoint,
  options: HumanInputOptions & { approachFrom?: PointerPoint; overshoot?: boolean } = {},
): Promise<PointerPoint> {
  const humanize = options.humanize ?? true;
  const rng = getRng(options);
  await approachPoint(client, sessionId, options.approachFrom, from, options, rng);

  let last: PointerPoint = { x: from.x, y: from.y };
  let pressed = false;
  try {
    pressed = true;
    await sendMouse(
      client,
      sessionId,
      { type: "mousePressed", x: from.x, y: from.y, button: "left", buttons: 1, clickCount: 1 },
      options,
    );
    if (humanize) await sleepAbortable(Math.round(70 + rng() * 120), options.signal);
    const path = generateHumanDragPath(from, to, {
      humanize,
      rng,
      ...(options.overshoot !== undefined ? { overshoot: options.overshoot } : {}),
    });
    for (const step of path) {
      await sendMouse(
        client,
        sessionId,
        { type: "mouseMoved", x: step.x, y: step.y, button: "left", buttons: 1 },
        options,
      );
      last = { x: step.x, y: step.y };
      if (step.delayMs > 0) await sleepAbortable(step.delayMs, options.signal);
    }
    if (humanize) await sleepAbortable(Math.round(60 + rng() * 140), options.signal);
  } finally {
    if (pressed) await releaseLeftButton(client, sessionId, last, options);
  }
  return last;
}

export interface HumanHoldResult {
  /** Final pointer position at release. */
  point: PointerPoint;
  /** Milliseconds the button was held. */
  heldMs: number;
  /** True when `isDone` reported completion before `holdMs`/`maxHoldMs`. */
  earlyExit: boolean;
}

/**
 * Dispatch a humanized press-and-hold at `at`: optional approach glide, press,
 * sustained hold with subtle ±1–2px pointer micro-drift, optional early exit
 * when `isDone()` resolves true, bounded by `maxHoldMs` (default 6000). The
 * button is ALWAYS released in `finally` (solve, timeout, abort, or error).
 */
export async function dispatchHumanHold(
  client: RawCdpClient,
  sessionId: string,
  at: PointerPoint,
  options: HumanInputOptions & {
    approachFrom?: PointerPoint;
    /** Target hold duration when `isDone` never fires (default: `maxHoldMs`). */
    holdMs?: number;
    /** Hard cap on hold duration (default 6000ms). */
    maxHoldMs?: number;
    /** Early-exit predicate polled during the hold. */
    isDone?: () => Promise<boolean>;
    /** Poll / drift cadence in ms (default ~120–220ms jittered). */
    pollIntervalMs?: number;
    /** Injectable clock for tests. */
    now?: () => number;
  } = {},
): Promise<HumanHoldResult> {
  const humanize = options.humanize ?? true;
  const rng = getRng(options);
  const now = options.now ?? Date.now;
  const maxHoldMs = Math.max(0, options.maxHoldMs ?? 6_000);
  const holdMs = Math.min(maxHoldMs, Math.max(0, options.holdMs ?? maxHoldMs));
  await approachPoint(client, sessionId, options.approachFrom, at, options, rng);

  let last: PointerPoint = { x: at.x, y: at.y };
  let pressed = false;
  let earlyExit = false;
  const startedAt = now();
  try {
    pressed = true;
    await sendMouse(
      client,
      sessionId,
      { type: "mousePressed", x: at.x, y: at.y, button: "left", buttons: 1, clickCount: 1 },
      options,
    );
    while (now() - startedAt < holdMs) {
      if (options.signal?.aborted) {
        throw options.signal.reason ?? new Error("input_aborted");
      }
      const interval =
        options.pollIntervalMs ?? (humanize ? Math.round(120 + rng() * 100) : 25);
      const remaining = holdMs - (now() - startedAt);
      await sleepAbortable(Math.max(1, Math.min(interval, remaining)), options.signal);
      if (humanize) {
        // Subtle muscle tremor: stay within ±2px of the anchor.
        const drift = {
          x: Math.round((at.x + (rng() - 0.5) * 4) * 10) / 10,
          y: Math.round((at.y + (rng() - 0.5) * 4) * 10) / 10,
        };
        await sendMouse(
          client,
          sessionId,
          { type: "mouseMoved", x: drift.x, y: drift.y, button: "left", buttons: 1 },
          options,
        );
        last = drift;
      }
      if (options.isDone !== undefined && (await options.isDone().catch(() => false))) {
        earlyExit = true;
        break;
      }
    }
  } finally {
    if (pressed) await releaseLeftButton(client, sessionId, last, options);
  }
  return { point: last, heldMs: Math.max(0, now() - startedAt), earlyExit };
}
