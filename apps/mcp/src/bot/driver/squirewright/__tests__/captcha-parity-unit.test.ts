// Unit tests for Squirewright CAPTCHA parity: humanized drag/hold primitives,
// pure-TS PNG decoding + jigsaw gap matching, hardened checkbox/Turnstile
// solving, local slider / press-and-hold tiers, and the bounded vision tier
// (in-process solver callback and agent handoff), all with zero Runtime.enable.

import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { asDocumentGeneration, type OpaqueDriverTarget, type OpaqueFrameInfo, type PageHandle } from "../../types.js";
import {
  clampSliderDelta,
  decodePng,
  estimateJigsawGap,
} from "../captcha-slider.js";
import {
  attemptTier1LocalCaptcha,
  computeJigsawDeltaFromPng,
  hasNewResponseToken,
  type CaptchaDriverHost,
  type CaptchaFrameClassification,
  type CaptchaViewportBox,
  type CaptchaVisionAction,
  type CaptchaVisionChallenge,
} from "../captcha-tier1.js";
import type { RawCdpClient } from "../cdp-client.js";
import {
  createSeededRng,
  dispatchHumanDrag,
  dispatchHumanHold,
  generateHumanDragPath,
  type HumanHoldResult,
  type PointerPoint,
} from "../human-input.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface SentCommand {
  method: string;
  params: Record<string, unknown> | undefined;
  hasSignal: boolean;
}

function recordingClient(opts: { failOnCall?: number; onSend?: (n: number) => void } = {}): {
  client: RawCdpClient;
  sent: SentCommand[];
} {
  const sent: SentCommand[] = [];
  const client = {
    send: async (method: string, params?: Record<string, unknown>, o?: { signal?: AbortSignal }) => {
      if (method === "Runtime.enable" || method === "Console.enable") {
        throw new Error("cdp_forbidden_method");
      }
      sent.push({ method, params, hasSignal: o?.signal !== undefined });
      opts.onSend?.(sent.length);
      if (opts.failOnCall !== undefined && sent.length === opts.failOnCall) {
        throw new Error("synthetic_cdp_failure");
      }
      return {};
    },
  } as unknown as RawCdpClient;
  return { client, sent };
}

function mouseEvents(sent: SentCommand[]): Array<{ type: string; x: number; y: number; buttons: number }> {
  return sent
    .filter((s) => s.method === "Input.dispatchMouseEvent")
    .map((s) => s.params as { type: string; x: number; y: number; buttons: number });
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

/** Minimal PNG encoder for tests; cycles through all five filter types per row. */
function encodePng(
  width: number,
  height: number,
  pixels: Uint8Array,
  colorType: 0 | 2 | 3 | 4 | 6,
  palette?: Buffer,
): Buffer {
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  const stride = width * channels;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const filter = y % 5;
    raw[y * (stride + 1)] = filter;
    for (let i = 0; i < stride; i++) {
      const cur = pixels[y * stride + i]!;
      const left = i >= channels ? pixels[y * stride + i - channels]! : 0;
      const up = y > 0 ? pixels[(y - 1) * stride + i]! : 0;
      const upLeft = y > 0 && i >= channels ? pixels[(y - 1) * stride + i - channels]! : 0;
      let pred = 0;
      if (filter === 1) pred = left;
      else if (filter === 2) pred = up;
      else if (filter === 3) pred = (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        pred = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      }
      raw[y * (stride + 1) + 1 + i] = (cur - pred) & 0xff;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    ...(palette !== undefined ? [pngChunk("PLTE", palette)] : []),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Synthetic jigsaw: noisy textured background, darkened cutout at `gapX`, piece copy at `pieceX`. */
function syntheticJigsaw(opts: {
  width: number;
  height: number;
  gapX: number;
  pieceX: number;
  pieceY: number;
  size: number;
  seed: number;
}): Uint8Array {
  const rng = createSeededRng(opts.seed);
  const { width, height, size } = opts;
  const px = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const base = 120 + 60 * Math.sin(x / 9) * Math.cos(y / 13);
      const q = (y * width + x) * 4;
      px[q] = Math.max(0, Math.min(255, base + (rng() - 0.5) * 70));
      px[q + 1] = Math.max(0, Math.min(255, base * 0.8 + (rng() - 0.5) * 70));
      px[q + 2] = Math.max(0, Math.min(255, 200 - base * 0.5 + (rng() - 0.5) * 70));
      px[q + 3] = 255;
    }
  }
  const original = px.slice();
  for (let y = opts.pieceY; y < opts.pieceY + size; y++) {
    for (let x = 0; x < size; x++) {
      const g = (y * width + opts.gapX + x) * 4;
      const p = (y * width + opts.pieceX + x) * 4;
      for (let c = 0; c < 3; c++) {
        // Piece shows the original texture; the hole is darkened.
        px[p + c] = Math.min(255, original[g + c]! + 25);
        px[g + c] = Math.round(original[g + c]! * 0.45);
      }
    }
  }
  return px;
}

const PAGE: PageHandle = { contextId: "ctx", pageId: "page-1", docGen: asDocumentGeneration(1) } as PageHandle;

function frame(id: string, url: string, isMainFrame = false): OpaqueFrameInfo {
  return {
    frameId: id,
    framePath: isMainFrame ? "main" : id,
    frameOrigin: new URL(url).origin,
    frameUrl: url,
    frameDocGen: asDocumentGeneration(1),
    isMainFrame,
    isCrossOrigin: !isMainFrame,
  };
}

type ProbeKind = "token" | "slider" | "text" | "grid" | "other";

function probeKind(expr: string): ProbeKind {
  if (expr.includes("cf-turnstile-response")) return "token";
  if (expr.includes("HOST_IS_CAPTCHA")) return "slider";
  if (expr.includes("IMG_SEL")) return "text";
  if (expr.includes("TILE_SEL")) return "grid";
  return "other";
}

class FakeHost implements CaptchaDriverHost {
  frames: OpaqueFrameInfo[] = [];
  readonly log: string[] = [];
  readonly clicks: PointerPoint[] = [];
  readonly captures: CaptchaViewportBox[] = [];
  probe: (frameId: string, kind: ProbeKind) => unknown = () => null;
  ownerBox: (frameId: string) => CaptchaViewportBox | null = () => ({ x: 100, y: 50, width: 300, height: 400 });
  checkboxPoint: PointerPoint | null = null;
  captureData = Buffer.from("not-a-real-png").toString("base64");
  onClick: (p: PointerPoint) => void = () => undefined;
  onDrag: (from: PointerPoint, to: PointerPoint) => void = () => undefined;
  holdResult: (isDone: () => Promise<boolean>) => Promise<HumanHoldResult> = async () => ({
    point: { x: 0, y: 0 },
    heldMs: 0,
    earlyExit: false,
  });
  readonly drags: Array<{ from: PointerPoint; to: PointerPoint }> = [];
  readonly typed: string[] = [];

  async listFrames(): Promise<OpaqueFrameInfo[]> {
    return this.frames;
  }
  async click(target: OpaqueDriverTarget): Promise<void> {
    this.log.push(`click:${target.kind === "ref" ? "ref" : target.selector}`);
  }
  async clickFrameCenter(_page: PageHandle, frameId: string): Promise<void> {
    this.log.push(`clickFrameCenter:${frameId}`);
  }
  async probeFrameIsolatedWorld<T>(_page: PageHandle, frameId: string, expression: string): Promise<T> {
    return this.probe(frameId, probeKind(expression)) as T;
  }
  async getFrameOwnerViewportBox(_page: PageHandle, frameId: string): Promise<CaptchaViewportBox | null> {
    return this.ownerBox(frameId);
  }
  async getFrameViewportOffset(_page: PageHandle, frameId: string): Promise<{ x: number; y: number }> {
    const b = this.ownerBox(frameId);
    return { x: b?.x ?? 0, y: b?.y ?? 0 };
  }
  async locateFrameCheckbox(): Promise<PointerPoint | null> {
    return this.checkboxPoint;
  }
  async humanClickAt(_page: PageHandle, point: PointerPoint): Promise<void> {
    this.clicks.push(point);
    this.log.push("humanClickAt");
    this.onClick(point);
  }
  async humanDrag(_page: PageHandle, from: PointerPoint, to: PointerPoint): Promise<void> {
    this.drags.push({ from, to });
    this.onDrag(from, to);
  }
  async humanHold(
    _page: PageHandle,
    _at: PointerPoint,
    options: { maxHoldMs: number; isDone: () => Promise<boolean> },
  ): Promise<HumanHoldResult> {
    this.log.push("humanHold");
    return await this.holdResult(options.isDone);
  }
  async humanTypeText(_page: PageHandle, text: string): Promise<void> {
    this.typed.push(text);
  }
  async press(key: string): Promise<void> {
    this.log.push(`press:${key}`);
  }
  async captureCaptchaRegion(_page: PageHandle, clip: CaptchaViewportBox): Promise<string> {
    this.captures.push(clip);
    return this.captureData;
  }
}

const MAIN = frame("main", "https://shop.example/checkout", true);
const TURNSTILE = frame(
  "ts",
  "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/rcv/abc/light/normal",
);
const BFRAME = frame("bframe", "https://www.google.com/recaptcha/api2/bframe?hl=en&k=site");

function gridProbe(fingerprint: string): unknown {
  return {
    prompt: "Select all images with buses",
    tiles: Array.from({ length: 9 }, (_, i) => ({
      selector: `td >> nth=${i}`,
      rect: { x: 10 + (i % 3) * 100, y: 60 + Math.floor(i / 3) * 100, width: 96, height: 96 },
      selected: false,
    })),
    verify: { selector: "#recaptcha-verify-button >> nth=0", rect: { x: 220, y: 370, width: 70, height: 24 } },
    fingerprint,
  };
}

const FAST = { verifyTimeoutMs: 120, pollIntervalMs: 25 } as const;

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Squirewright CAPTCHA parity (unit)", () => {
  describe("humanized drag & press-and-hold primitives", () => {
    it("generates a deterministic ease-out drag path that lands exactly on the target", () => {
      const a = generateHumanDragPath({ x: 10, y: 100 }, { x: 210, y: 100 }, { seed: 7 });
      const b = generateHumanDragPath({ x: 10, y: 100 }, { x: 210, y: 100 }, { seed: 7 });
      expect(a).toEqual(b);
      expect(a.at(-1)).toMatchObject({ x: 210, y: 100 });
      expect(a.length).toBeGreaterThanOrEqual(10);
      // Ease-out: the first half of the steps covers more than half the distance.
      const mid = a[Math.floor(a.length / 2)]!;
      expect(mid.x - 10).toBeGreaterThan(100);
      // Vertical wobble stays subtle.
      for (const step of a) expect(Math.abs(step.y - 100)).toBeLessThan(4);
      expect(new Set(a.map((s) => s.delayMs)).size).toBeGreaterThan(1);
    });

    it("dispatchHumanDrag presses, moves with the button held, and releases at the drop point", async () => {
      const { client, sent } = recordingClient();
      const end = await dispatchHumanDrag(client, "s1", { x: 20, y: 50 }, { x: 140, y: 50 }, {
        seed: 3,
        approachFrom: { x: 0, y: 0 },
      });
      const ev = mouseEvents(sent);
      const pressIdx = ev.findIndex((e) => e.type === "mousePressed");
      expect(pressIdx).toBeGreaterThan(0);
      expect(ev[pressIdx]).toMatchObject({ x: 20, y: 50, buttons: 1 });
      const between = ev.slice(pressIdx + 1, -1);
      expect(between.length).toBeGreaterThan(5);
      expect(between.every((e) => e.type === "mouseMoved" && e.buttons === 1)).toBe(true);
      expect(ev.at(-1)).toMatchObject({ type: "mouseReleased", x: 140, y: 50, buttons: 0 });
      expect(end).toEqual({ x: 140, y: 50 });
      expect(sent.some((s) => s.method === "Runtime.enable" || s.method === "Console.enable")).toBe(false);
    });

    it("dispatchHumanDrag always releases the button on abort and on CDP failure", async () => {
      const ac = new AbortController();
      const aborted = recordingClient({
        onSend: (n) => {
          if (n === 4) ac.abort(new Error("caller_cancelled"));
        },
      });
      await expect(
        dispatchHumanDrag(aborted.client, "s1", { x: 0, y: 0 }, { x: 200, y: 0 }, {
          seed: 1,
          signal: ac.signal,
        }),
      ).rejects.toThrow("caller_cancelled");
      const abortedEv = mouseEvents(aborted.sent);
      expect(abortedEv.at(-1)?.type).toBe("mouseReleased");
      // The release must never carry the (already aborted) signal.
      expect(aborted.sent.at(-1)?.hasSignal).toBe(false);

      const failing = recordingClient({ failOnCall: 3 });
      await expect(
        dispatchHumanDrag(failing.client, "s1", { x: 0, y: 0 }, { x: 200, y: 0 }, { humanize: false }),
      ).rejects.toThrow("synthetic_cdp_failure");
      expect(mouseEvents(failing.sent).at(-1)?.type).toBe("mouseReleased");
    });

    it("dispatchHumanHold drifts within ±2px, exits early when done, and always releases", async () => {
      const { client, sent } = recordingClient();
      let polls = 0;
      const res = await dispatchHumanHold(client, "s1", { x: 300, y: 200 }, {
        seed: 9,
        maxHoldMs: 5_000,
        pollIntervalMs: 5,
        isDone: async () => ++polls >= 4,
      });
      expect(res.earlyExit).toBe(true);
      const ev = mouseEvents(sent);
      const pressIdx = ev.findIndex((e) => e.type === "mousePressed");
      expect(ev[pressIdx]).toMatchObject({ x: 300, y: 200, buttons: 1 });
      const drifts = ev.slice(pressIdx + 1).filter((e) => e.type === "mouseMoved");
      expect(drifts.length).toBeGreaterThanOrEqual(3);
      for (const d of drifts) {
        expect(d.buttons).toBe(1);
        expect(Math.abs(d.x - 300)).toBeLessThanOrEqual(2);
        expect(Math.abs(d.y - 200)).toBeLessThanOrEqual(2);
      }
      expect(ev.at(-1)?.type).toBe("mouseReleased");
      expect(ev.filter((e) => e.type === "mouseReleased")).toHaveLength(1);
    });

    it("dispatchHumanHold releases on timeout and on abort", async () => {
      const timeout = recordingClient();
      const res = await dispatchHumanHold(timeout.client, "s1", { x: 5, y: 5 }, {
        humanize: false,
        maxHoldMs: 60,
        isDone: async () => false,
      });
      expect(res.earlyExit).toBe(false);
      expect(res.heldMs).toBeGreaterThanOrEqual(55);
      expect(mouseEvents(timeout.sent).at(-1)?.type).toBe("mouseReleased");

      const ac = new AbortController();
      const abortable = recordingClient();
      setTimeout(() => ac.abort(new Error("hold_aborted")), 30);
      await expect(
        dispatchHumanHold(abortable.client, "s1", { x: 5, y: 5 }, {
          humanize: false,
          maxHoldMs: 5_000,
          signal: ac.signal,
        }),
      ).rejects.toThrow("hold_aborted");
      const ev = mouseEvents(abortable.sent);
      expect(ev.some((e) => e.type === "mousePressed")).toBe(true);
      expect(ev.at(-1)?.type).toBe("mouseReleased");
      expect(abortable.sent.at(-1)?.hasSignal).toBe(false);
    });
  });

  describe("pure-TS PNG decoder & jigsaw gap matcher", () => {
    it("decodes RGBA, RGB, grayscale, gray+alpha and palette PNGs across all filter types", () => {
      const w = 7;
      const h = 6;
      const rng = createSeededRng(42);
      const rgba = Uint8Array.from({ length: w * h * 4 }, () => Math.floor(rng() * 256));
      expect(decodePng(encodePng(w, h, rgba, 6)).data).toEqual(rgba);

      const rgb = Uint8Array.from({ length: w * h * 3 }, () => Math.floor(rng() * 256));
      const rgbOut = decodePng(encodePng(w, h, rgb, 2));
      expect(rgbOut.width).toBe(w);
      expect(rgbOut.data[4]).toBe(rgb[3]);
      expect(rgbOut.data[7]).toBe(255);

      const gray = Uint8Array.from({ length: w * h }, () => Math.floor(rng() * 256));
      const grayOut = decodePng(encodePng(w, h, gray, 0));
      expect(grayOut.data[8]).toBe(gray[2]);
      expect(grayOut.data[9]).toBe(gray[2]);

      const ga = Uint8Array.from({ length: w * h * 2 }, () => Math.floor(rng() * 256));
      const gaOut = decodePng(encodePng(w, h, ga, 4));
      expect(gaOut.data[3]).toBe(ga[1]);

      const palette = Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255]);
      const idx = Uint8Array.from({ length: w * h }, (_, i) => i % 3);
      const palOut = decodePng(encodePng(w, h, idx, 3, palette));
      expect(Array.from(palOut.data.slice(4, 8))).toEqual([0, 255, 0, 255]);
    });

    it("rejects malformed PNG input with png_* errors instead of crashing", () => {
      expect(() => decodePng(Buffer.from("definitely not a png"))).toThrow(/png_invalid_signature/);
      const good = encodePng(4, 4, new Uint8Array(4 * 4 * 4), 6);
      expect(() => decodePng(good.subarray(0, 30))).toThrow(/png_/);
      const corrupt = Buffer.from(good);
      const idatAt = corrupt.indexOf("IDAT", 0, "latin1");
      for (let i = idatAt + 4; i < idatAt + 14; i++) corrupt[i] = 0xff;
      expect(() => decodePng(corrupt)).toThrow(/png_/);
    });

    it("locates the jigsaw cutout within 2px on a noisy synthetic puzzle", () => {
      for (const [gapX, seed] of [[187, 1], [123, 2], [241, 3]] as const) {
        const width = 320;
        const height = 160;
        const size = 44;
        const pieceX = 8;
        const pieceY = 58;
        const data = syntheticJigsaw({ width, height, gapX, pieceX, pieceY, size, seed });
        const est = estimateJigsawGap(
          { width, height, data },
          { pieceX, pieceWidth: size, bandTop: pieceY, bandBottom: pieceY + size },
        );
        expect(est).not.toBeNull();
        expect(Math.abs(est!.gapX - gapX)).toBeLessThanOrEqual(2);
        expect(est!.confidence).toBeGreaterThan(1.5);
      }
    });

    it("converts a DPR-scaled screenshot back to a CSS-pixel drag delta and fails cleanly on corrupt PNGs", () => {
      // Background is 160x80 CSS px captured at 2x DPR (320x160 image).
      const png = encodePng(
        320,
        160,
        syntheticJigsaw({ width: 320, height: 160, gapX: 200, pieceX: 8, pieceY: 58, size: 44, seed: 5 }),
        6,
      );
      const bg = { x: 50, y: 30, width: 160, height: 80 };
      const piece = { x: 54, y: 59, width: 22, height: 22 };
      const delta = computeJigsawDeltaFromPng(png, bg, piece);
      expect(delta).not.toBeNull();
      expect(Math.abs(delta! - (200 - 8) / 2)).toBeLessThanOrEqual(1.5);
      expect(computeJigsawDeltaFromPng(Buffer.from("garbage"), bg, piece)).toBeNull();
    });

    it("clamps slider deltas to the track", () => {
      const handle = { x: 10, y: 0, width: 40, height: 40 };
      const track = { x: 10, y: 0, width: 300, height: 40 };
      expect(clampSliderDelta(500, handle, track)).toBe(260);
      expect(clampSliderDelta(-50, handle, track)).toBe(0);
      expect(clampSliderDelta(Number.NaN, handle, track)).toBe(0);
      expect(clampSliderDelta(120, handle, track)).toBe(120);
    });
  });

  describe("Tier 1A checkbox / Turnstile hardening", () => {
    it("detects a parent-document response token while the widget iframe stays mounted", async () => {
      const host = new FakeHost();
      host.frames = [MAIN, TURNSTILE];
      host.checkboxPoint = { x: 130, y: 90 };
      let clicked = false;
      host.onClick = () => {
        clicked = true;
      };
      host.probe = (frameId, kind) => {
        if (kind !== "token") return null;
        if (frameId === "main") {
          return { tokens: { "cf-turnstile-response#0": clicked ? "41:0.abcdef" : "" }, checked: false };
        }
        return { tokens: {}, checked: false };
      };
      const res = await attemptTier1LocalCaptcha(host, PAGE, FAST);
      expect(res).toMatchObject({ status: "solved", kind: "turnstile", attempts: 1 });
      // Clicked at the pierced (closed-shadow) checkbox box, not the frame center.
      expect(host.clicks).toEqual([{ x: 130, y: 90 }]);
      expect(host.log).not.toContain("clickFrameCenter:ts");
    });

    it("ignores a parent token that already existed before the click", () => {
      const before = { tokens: { "g-recaptcha-response#0": "10:stale" }, checked: false };
      expect(hasNewResponseToken(before, before)).toBe(false);
      expect(hasNewResponseToken(before, { tokens: { "g-recaptcha-response#0": "12:fresh" }, checked: false })).toBe(true);
      expect(hasNewResponseToken(before, null)).toBe(false);
    });

    it("never clicks a widget whose parent token is already set", async () => {
      const host = new FakeHost();
      host.frames = [MAIN, TURNSTILE];
      host.checkboxPoint = { x: 130, y: 90 };
      host.probe = (frameId, kind) =>
        kind === "token" && frameId === "main"
          ? { tokens: { "cf-turnstile-response#0": "41:0.passed" }, checked: false }
          : kind === "token"
            ? { tokens: {}, checked: false }
            : null;
      const res = await attemptTier1LocalCaptcha(host, PAGE, FAST);
      expect(res).toMatchObject({ status: "solved", kind: "turnstile", attempts: 0 });
      expect(host.clicks).toHaveLength(0);
    });

    it("makes at most 2 bounded attempts before escalating captcha_unsolved", async () => {
      const host = new FakeHost();
      host.frames = [MAIN, TURNSTILE];
      host.checkboxPoint = { x: 130, y: 90 };
      host.probe = (_f, kind) => (kind === "token" ? { tokens: {}, checked: false } : null);
      const res = await attemptTier1LocalCaptcha(host, PAGE, FAST);
      expect(res).toMatchObject({ status: "needs_owner_action", reason: "captcha_unsolved", attempts: 2 });
      expect(host.clicks).toHaveLength(2);
    });

    it("falls back to selector clicks and then the frame center when no pierced checkbox exists", async () => {
      const host = new FakeHost();
      host.frames = [MAIN, TURNSTILE];
      host.click = async (target: OpaqueDriverTarget) => {
        host.log.push(`click:${target.kind === "ref" ? "ref" : target.selector}`);
        throw new Error("target_not_found");
      };
      host.probe = () => null;
      await attemptTier1LocalCaptcha(host, PAGE, { ...FAST, maxAttempts: 1 });
      expect(host.log.filter((l) => l.startsWith("click:")).length).toBeGreaterThan(1);
      expect(host.log).toContain("clickFrameCenter:ts");
    });
  });

  describe("Tier 1B slider & press-and-hold", () => {
    it("returns none when the probe finds no CAPTCHA-context slider (e.g. a plain range input)", async () => {
      const host = new FakeHost();
      host.frames = [MAIN];
      host.probe = () => null;
      expect(await attemptTier1LocalCaptcha(host, PAGE, FAST)).toEqual({ status: "none" });
      expect(host.drags).toHaveLength(0);
    });

    it("drags a track slider handle to the end of its track", async () => {
      const host = new FakeHost();
      host.frames = [MAIN];
      let dragged = false;
      host.onDrag = () => {
        dragged = true;
      };
      host.probe = (_f, kind) =>
        kind === "slider" && !dragged
          ? {
              kind: "slider",
              handle: { x: 20, y: 300, width: 40, height: 40 },
              track: { x: 20, y: 300, width: 300, height: 40 },
              solved: false,
            }
          : null;
      const res = await attemptTier1LocalCaptcha(host, PAGE, FAST);
      expect(res).toMatchObject({ status: "solved", kind: "slider", attempts: 1 });
      expect(host.drags[0]!.from).toEqual({ x: 40, y: 320 });
      expect(host.drags[0]!.to.x).toBeCloseTo(40 + 259, 5);
    });

    it("solves a jigsaw slider from a cropped screenshot and the pure-TS matcher", async () => {
      const host = new FakeHost();
      host.frames = [MAIN];
      host.captureData = encodePng(
        320,
        160,
        syntheticJigsaw({ width: 320, height: 160, gapX: 150, pieceX: 6, pieceY: 50, size: 44, seed: 11 }),
        6,
      ).toString("base64");
      let dragged = false;
      host.onDrag = () => {
        dragged = true;
      };
      host.probe = (_f, kind) =>
        kind === "slider" && !dragged
          ? {
              kind: "slider",
              handle: { x: 10, y: 200, width: 40, height: 40 },
              track: { x: 10, y: 200, width: 320, height: 40 },
              puzzle: {
                background: { x: 10, y: 20, width: 320, height: 160 },
                piece: { x: 16, y: 70, width: 44, height: 44 },
              },
              solved: false,
            }
          : null;
      const res = await attemptTier1LocalCaptcha(host, PAGE, FAST);
      expect(res).toMatchObject({ status: "solved", kind: "slider" });
      expect(host.captures).toEqual([{ x: 10, y: 20, width: 320, height: 160 }]);
      const delta = host.drags[0]!.to.x - host.drags[0]!.from.x;
      expect(Math.abs(delta - 144)).toBeLessThanOrEqual(2);
    });

    it("escalates a jigsaw slider without any screenshot while screenshots are blocked", async () => {
      const host = new FakeHost();
      host.frames = [MAIN];
      host.probe = (_f, kind) =>
        kind === "slider"
          ? {
              kind: "slider",
              handle: { x: 10, y: 200, width: 40, height: 40 },
              track: { x: 10, y: 200, width: 320, height: 40 },
              puzzle: {
                background: { x: 10, y: 20, width: 320, height: 160 },
                piece: { x: 16, y: 70, width: 44, height: 44 },
              },
              solved: false,
            }
          : null;
      const res = await attemptTier1LocalCaptcha(host, PAGE, { ...FAST, screenshotsBlocked: true });
      expect(res).toMatchObject({
        status: "needs_owner_action",
        reason: "captcha_challenge_wall",
        detail: "restricted_mode_active",
      });
      expect(host.captures).toHaveLength(0);
      expect(host.drags).toHaveLength(0);
    });

    it("never drags on an unreadable puzzle and escalates after 2 attempts", async () => {
      const host = new FakeHost();
      host.frames = [MAIN];
      host.captureData = Buffer.from("corrupt").toString("base64");
      host.probe = (_f, kind) =>
        kind === "slider"
          ? {
              kind: "slider",
              handle: { x: 10, y: 200, width: 40, height: 40 },
              track: { x: 10, y: 200, width: 320, height: 40 },
              puzzle: {
                background: { x: 10, y: 20, width: 320, height: 160 },
                piece: { x: 16, y: 70, width: 44, height: 44 },
              },
              solved: false,
            }
          : null;
      const res = await attemptTier1LocalCaptcha(host, PAGE, FAST);
      expect(res).toMatchObject({ status: "needs_owner_action", reason: "captcha_unsolved", attempts: 2 });
      expect(host.drags).toHaveLength(0);
      expect(host.captures).toHaveLength(2);
    });

    it("holds a press-and-hold gate with early exit once the gate clears", async () => {
      const host = new FakeHost();
      host.frames = [MAIN];
      let cleared = false;
      host.holdResult = async (isDone) => {
        expect(await isDone()).toBe(false);
        cleared = true;
        expect(await isDone()).toBe(true);
        return { point: { x: 0, y: 0 }, heldMs: 2_400, earlyExit: true };
      };
      host.probe = (_f, kind) =>
        kind === "slider" && !cleared
          ? { kind: "hold", target: { x: 200, y: 300, width: 250, height: 60 }, solved: false }
          : null;
      const res = await attemptTier1LocalCaptcha(host, PAGE, FAST);
      expect(res).toMatchObject({ status: "solved", kind: "press_hold", attempts: 1 });
      expect(host.log.filter((l) => l === "humanHold")).toHaveLength(1);
    });

    it("escalates a press-and-hold gate that never clears after 2 holds", async () => {
      const host = new FakeHost();
      host.frames = [MAIN];
      host.probe = (_f, kind) =>
        kind === "slider" ? { kind: "hold", target: { x: 200, y: 300, width: 250, height: 60 }, solved: false } : null;
      const res = await attemptTier1LocalCaptcha(host, PAGE, FAST);
      expect(res).toMatchObject({ status: "needs_owner_action", kind: "press_hold", detail: "hold_unsolved", attempts: 2 });
      expect(host.log.filter((l) => l === "humanHold")).toHaveLength(2);
    });
  });

  describe("Tier 1.5 vision challenges", () => {
    it("blocks every screenshot and escalates while screenshots are blocked", async () => {
      const host = new FakeHost();
      host.frames = [MAIN, BFRAME];
      host.probe = (_f, kind) => (kind === "grid" ? gridProbe("w1") : null);
      let solverCalls = 0;
      const res = await attemptTier1LocalCaptcha(host, PAGE, {
        ...FAST,
        screenshotsBlocked: true,
        captchaVisionSolver: async () => {
          solverCalls += 1;
          return { tiles: [0] };
        },
      });
      expect(res).toMatchObject({
        status: "needs_owner_action",
        kind: "image_grid",
        reason: "captcha_challenge_wall",
        detail: "restricted_mode_active",
      });
      expect(host.captures).toHaveLength(0);
      expect(solverCalls).toBe(0);
    });

    it("ignores a mounted-but-hidden bframe (reCAPTCHA keeps it offscreen)", async () => {
      const host = new FakeHost();
      host.frames = [MAIN, BFRAME];
      host.ownerBox = () => ({ x: 0, y: -10_000, width: 400, height: 580 });
      host.probe = () => null;
      expect(await attemptTier1LocalCaptcha(host, PAGE, FAST)).toEqual({ status: "none" });
    });

    it("solves on wave 1 via the SDK callback with humanized tile and verify clicks", async () => {
      const host = new FakeHost();
      host.frames = [MAIN, BFRAME];
      let verified = false;
      host.onClick = (p) => {
        // Verify button: rect (220,370,70,24) + frame offset (100,50).
        if (p.x > 300 && p.y > 400) verified = true;
      };
      host.ownerBox = () => (verified ? null : { x: 100, y: 50, width: 320, height: 420 });
      host.probe = (_f, kind) => (kind === "grid" ? gridProbe("w1") : null);
      const seen: CaptchaVisionChallenge[] = [];
      const res = await attemptTier1LocalCaptcha(host, PAGE, {
        ...FAST,
        captchaVisionSolver: async (challenge): Promise<CaptchaVisionAction> => {
          seen.push(challenge);
          return { tiles: [0, 4, 8] };
        },
      });
      expect(res).toMatchObject({ status: "solved", kind: "image_grid", attempts: 1 });
      expect(seen).toHaveLength(1);
      expect(seen[0]!.prompt).toBe("Select all images with buses");
      expect(seen[0]!.tiles).toHaveLength(9);
      expect(seen[0]!.grid).toEqual({ rows: 3, cols: 3 });
      expect(seen[0]!.attempt).toBe(1);
      expect(seen[0]!.maxAttempts).toBe(2);
      expect(seen[0]!.image.mimeType).toBe("image/png");
      expect(host.captures[0]).toEqual({ x: 100, y: 50, width: 320, height: 420 });
      // 3 tiles + verify; tile 0 centre = clip(100,50) + tile(10,10)+48 relative to the crop.
      expect(host.clicks).toHaveLength(4);
      expect(host.clicks[0]).toEqual({ x: 100 + 10 + 48, y: 50 + 60 + 48 });
    });

    it("solves on wave 2 when the first verify loads a new wave", async () => {
      const host = new FakeHost();
      host.frames = [MAIN, BFRAME];
      let verifies = 0;
      host.onClick = (p) => {
        if (p.x > 300 && p.y > 400) verifies += 1;
      };
      host.ownerBox = () => (verifies >= 2 ? null : { x: 100, y: 50, width: 320, height: 420 });
      host.probe = (_f, kind) => (kind === "grid" ? gridProbe(`wave-${verifies}`) : null);
      const attemptsSeen: number[] = [];
      const res = await attemptTier1LocalCaptcha(host, PAGE, {
        ...FAST,
        captchaVisionSolver: async (c) => {
          attemptsSeen.push(c.attempt);
          return { tiles: [1] };
        },
      });
      expect(res).toMatchObject({ status: "solved", attempts: 2 });
      expect(attemptsSeen).toEqual([1, 2]);
    });

    it("hard-escalates instead of answering a 3rd wave", async () => {
      const host = new FakeHost();
      host.frames = [MAIN, BFRAME];
      let verifies = 0;
      host.onClick = (p) => {
        if (p.x > 300 && p.y > 400) verifies += 1;
      };
      host.probe = (_f, kind) => (kind === "grid" ? gridProbe(`wave-${verifies}`) : null);
      let calls = 0;
      const page2 = { ...PAGE, pageId: "page-2" } as PageHandle;
      const res = await attemptTier1LocalCaptcha(host, page2, {
        ...FAST,
        captchaVisionSolver: async () => {
          calls += 1;
          return { tiles: [2] };
        },
      });
      expect(res).toMatchObject({
        status: "needs_owner_action",
        reason: "captcha_challenge_wall",
        detail: "vision_wave_limit",
        attempts: 2,
      });
      expect(calls).toBe(2);
    });

    it("escalates when the solver gives up or throws", async () => {
      const host = new FakeHost();
      host.frames = [MAIN, BFRAME];
      host.probe = (_f, kind) => (kind === "grid" ? gridProbe("w") : null);
      const declined = await attemptTier1LocalCaptcha(host, { ...PAGE, pageId: "p-d" } as PageHandle, {
        ...FAST,
        captchaVisionSolver: async () => null,
      });
      expect(declined).toMatchObject({ status: "needs_owner_action", detail: "vision_solver_declined" });
      const failed = await attemptTier1LocalCaptcha(host, { ...PAGE, pageId: "p-f" } as PageHandle, {
        ...FAST,
        captchaVisionSolver: async () => {
          throw new Error("model offline");
        },
      });
      expect(failed).toMatchObject({ status: "needs_owner_action", reason: "captcha_unsolved", detail: "vision_solver_failed" });
      expect(host.clicks).toHaveLength(0);
    });

    it("hands an interactive agent at most 2 verify waves per (pageId, docGen)", async () => {
      const host = new FakeHost();
      host.frames = [MAIN, BFRAME];
      let wave = 1;
      host.probe = (_f, kind) => (kind === "grid" ? gridProbe(`wave-${wave}`) : null);
      const page = { ...PAGE, pageId: "agent-page" } as PageHandle;

      const first = await attemptTier1LocalCaptcha(host, page, FAST);
      expect(first.status).toBe("vision_challenge");
      if (first.status !== "vision_challenge") return;
      expect(first.challenge.attempt).toBe(1);
      expect(first.challenge.tiles[3]!.target).toMatchObject({ kind: "frame", selector: "td >> nth=3" });
      const verify = first.challenge.verify!.target;

      // A tile click does not consume a wave.
      const afterTile = await attemptTier1LocalCaptcha(host, page, {
        ...FAST,
        lastClick: first.challenge.tiles[3]!.target,
      });
      expect(afterTile).toMatchObject({ status: "vision_challenge", challenge: { attempt: 1 } });

      // Verify -> new wave.
      wave = 2;
      const second = await attemptTier1LocalCaptcha(host, page, { ...FAST, lastClick: verify });
      expect(second).toMatchObject({ status: "vision_challenge", challenge: { attempt: 2 } });

      // Second verify -> still present -> wave ceiling.
      wave = 3;
      const third = await attemptTier1LocalCaptcha(host, page, { ...FAST, lastClick: verify });
      expect(third).toMatchObject({
        status: "needs_owner_action",
        detail: "vision_wave_limit",
        attempts: 2,
      });

      // A fresh document generation starts its own budget.
      const nextDoc = await attemptTier1LocalCaptcha(
        host,
        { ...page, docGen: asDocumentGeneration(2) } as PageHandle,
        FAST,
      );
      expect(nextDoc).toMatchObject({ status: "vision_challenge", challenge: { attempt: 1 } });
    });

    it("reports solved when the challenge closes after the agent's verify click", async () => {
      const host = new FakeHost();
      host.frames = [MAIN, BFRAME];
      let open = true;
      host.ownerBox = () => (open ? { x: 100, y: 50, width: 320, height: 420 } : null);
      host.probe = (_f, kind) => (kind === "grid" ? gridProbe("only") : null);
      const page = { ...PAGE, pageId: "agent-solved" } as PageHandle;
      const first = await attemptTier1LocalCaptcha(host, page, FAST);
      if (first.status !== "vision_challenge") throw new Error("expected challenge");
      setTimeout(() => {
        open = false;
      }, 40);
      const after = await attemptTier1LocalCaptcha(host, page, {
        ...FAST,
        verifyTimeoutMs: 500,
        lastClick: first.challenge.verify!.target,
      });
      expect(after).toMatchObject({ status: "solved", kind: "image_grid", attempts: 1 });
    });

    it("types text answers for distorted-text CAPTCHAs in the main document", async () => {
      const host = new FakeHost();
      host.frames = [MAIN];
      let submitted = false;
      host.onClick = (p) => {
        if (p.y > 140) submitted = true;
      };
      host.probe = (_f, kind) =>
        kind === "text" && !submitted
          ? {
              prompt: "Type the characters",
              cropRect: { x: 40, y: 40, width: 160, height: 60 },
              tiles: [],
              textInput: { selector: "#captcha >> nth=0", rect: { x: 40, y: 110, width: 160, height: 28 } },
              verify: { selector: "button >> nth=0", rect: { x: 40, y: 150, width: 80, height: 30 } },
              fingerprint: "img-1",
            }
          : null;
      const res = await attemptTier1LocalCaptcha(host, PAGE, {
        ...FAST,
        captchaVisionSolver: async (c) => {
          expect(c.kind).toBe("text");
          expect(c.textInput?.target).toEqual({ kind: "selector", selector: "#captcha >> nth=0" });
          return { text: "x7Kp2" };
        },
      });
      expect(res).toMatchObject({ status: "solved", kind: "text", attempts: 1 });
      expect(host.typed).toEqual(["x7Kp2"]);
    });

    it("keeps hard enterprise walls as immediate owner handoff", async () => {
      const host = new FakeHost();
      host.frames = [MAIN, frame("ark", "https://client-api.arkoselabs.com/fc/gc/?token=1")];
      const res = await attemptTier1LocalCaptcha(host, PAGE, {
        ...FAST,
        captchaVisionSolver: async () => ({ tiles: [0] }),
      });
      expect(res).toMatchObject({ status: "needs_owner_action", reason: "captcha_challenge_wall", attempts: 0 });
      expect(host.captures).toHaveLength(0);
    });

    it("classifies with a custom classifier for synthetic fixtures", async () => {
      const host = new FakeHost();
      const synthetic = frame("grid", "http://127.0.0.1:9/grid-challenge");
      host.frames = [MAIN, synthetic];
      host.probe = (_f, kind) => (kind === "grid" ? gridProbe("g") : null);
      const classify = (url: string): CaptchaFrameClassification =>
        url.includes("grid-challenge")
          ? { isCaptcha: true, checkboxKind: null, visionProvider: "unknown" }
          : { isCaptcha: false, checkboxKind: null };
      const res = await attemptTier1LocalCaptcha(host, { ...PAGE, pageId: "synthetic" } as PageHandle, {
        ...FAST,
        classifyFrameUrl: classify,
      });
      expect(res).toMatchObject({ status: "vision_challenge", kind: "image_grid" });
    });
  });
});
