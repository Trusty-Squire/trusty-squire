// Local slider / press-and-hold CAPTCHA helpers for Squirewright.
//
// 100% local and dependency-free: a minimal PNG decoder built on Node's
// `node:zlib`, a Sobel-style horizontal edge matcher for jigsaw cutout sliders,
// and an isolated-world DOM probe that finds slider handles, tracks, puzzle
// canvases and press-and-hold gates. Zero `Runtime.enable`, zero third-party
// solver APIs, zero native binaries.

import { inflateSync } from "node:zlib";

export interface DecodedImage {
  width: number;
  height: number;
  /** RGBA, 8 bits per channel, row-major. */
  data: Uint8Array;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const MAX_DECODED_PIXELS = 40_000_000;

/**
 * Decode an 8-bit, non-interlaced PNG (grayscale, gray+alpha, RGB, RGBA, or
 * palette) into RGBA. Throws `png_*` errors on malformed or unsupported input.
 * This covers every PNG produced by CDP `Page.captureScreenshot`.
 */
export function decodePng(input: Uint8Array): DecodedImage {
  const buf = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (buf.length < 8 || PNG_SIGNATURE.some((b, i) => buf[i] !== b)) {
    throw new Error("png_invalid_signature");
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let interlace = 0;
  let palette: Buffer | null = null;
  let transparency: Buffer | null = null;
  const idat: Buffer[] = [];
  let sawIhdr = false;
  let sawIend = false;

  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString("latin1", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) throw new Error("png_truncated_chunk");
    const chunk = buf.subarray(dataStart, dataEnd);
    if (type === "IHDR") {
      if (length < 13) throw new Error("png_bad_ihdr");
      width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
      bitDepth = chunk[8]!;
      colorType = chunk[9]!;
      interlace = chunk[12]!;
      sawIhdr = true;
    } else if (type === "PLTE") {
      palette = chunk;
    } else if (type === "tRNS") {
      transparency = chunk;
    } else if (type === "IDAT") {
      idat.push(chunk);
    } else if (type === "IEND") {
      sawIend = true;
      break;
    }
    offset = dataEnd + 4; // skip CRC
  }

  if (!sawIhdr) throw new Error("png_missing_ihdr");
  if (!sawIend && idat.length === 0) throw new Error("png_missing_idat");
  if (width <= 0 || height <= 0 || width * height > MAX_DECODED_PIXELS) {
    throw new Error("png_bad_dimensions");
  }
  if (bitDepth !== 8) throw new Error(`png_unsupported_bit_depth: ${bitDepth}`);
  if (interlace !== 0) throw new Error("png_unsupported_interlace");
  const channels =
    colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : colorType === 6 ? 4 : 0;
  if (channels === 0) throw new Error(`png_unsupported_color_type: ${colorType}`);
  if (colorType === 3 && palette === null) throw new Error("png_missing_palette");

  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(idat));
  } catch {
    throw new Error("png_inflate_failed");
  }
  const stride = width * channels;
  if (raw.length < height * (stride + 1)) throw new Error("png_truncated_image_data");

  const pixels = new Uint8Array(height * stride);
  let prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const cur = pixels.subarray(y * stride, (y + 1) * stride);
    for (let i = 0; i < stride; i++) {
      const left = i >= channels ? cur[i - channels]! : 0;
      const up = prev[i]!;
      const upLeft = i >= channels ? prev[i - channels]! : 0;
      let v: number;
      switch (filter) {
        case 0:
          v = src[i]!;
          break;
        case 1:
          v = src[i]! + left;
          break;
        case 2:
          v = src[i]! + up;
          break;
        case 3:
          v = src[i]! + ((left + up) >> 1);
          break;
        case 4: {
          const p = left + up - upLeft;
          const pa = Math.abs(p - left);
          const pb = Math.abs(p - up);
          const pc = Math.abs(p - upLeft);
          v = src[i]! + (pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft);
          break;
        }
        default:
          throw new Error(`png_bad_filter: ${filter}`);
      }
      cur[i] = v & 0xff;
    }
    prev = cur;
  }

  const out = new Uint8Array(width * height * 4);
  for (let p = 0, q = 0; p < width * height; p++, q += 4) {
    const s = p * channels;
    if (colorType === 6) {
      out[q] = pixels[s]!;
      out[q + 1] = pixels[s + 1]!;
      out[q + 2] = pixels[s + 2]!;
      out[q + 3] = pixels[s + 3]!;
    } else if (colorType === 2) {
      out[q] = pixels[s]!;
      out[q + 1] = pixels[s + 1]!;
      out[q + 2] = pixels[s + 2]!;
      out[q + 3] = 255;
    } else if (colorType === 0) {
      out[q] = out[q + 1] = out[q + 2] = pixels[s]!;
      out[q + 3] = 255;
    } else if (colorType === 4) {
      out[q] = out[q + 1] = out[q + 2] = pixels[s]!;
      out[q + 3] = pixels[s + 1]!;
    } else {
      const idx = pixels[s]!;
      out[q] = palette![idx * 3] ?? 0;
      out[q + 1] = palette![idx * 3 + 1] ?? 0;
      out[q + 2] = palette![idx * 3 + 2] ?? 0;
      out[q + 3] = transparency !== null && idx < transparency.length ? transparency[idx]! : 255;
    }
  }
  return { width, height, data: out };
}

/** Luma (0–255) per pixel. */
export function toGrayscale(img: DecodedImage): Float32Array {
  const gray = new Float32Array(img.width * img.height);
  for (let p = 0, q = 0; p < gray.length; p++, q += 4) {
    gray[p] = 0.299 * img.data[q]! + 0.587 * img.data[q + 1]! + 0.114 * img.data[q + 2]!;
  }
  return gray;
}

export interface JigsawGapOptions {
  /** Current left x of the movable piece inside the image (image pixels). */
  pieceX: number;
  /** Piece width (image pixels). */
  pieceWidth: number;
  /** Optional vertical band (image pixels) where the cutout lives. */
  bandTop?: number;
  bandBottom?: number;
  /** Optional minimum gap x to search from (defaults to just past the piece's right edge). */
  minSearchX?: number;
}

export interface JigsawGapEstimate {
  /** Estimated left x of the cutout (image pixels). */
  gapX: number;
  /** `gapX - pieceX` (image pixels). */
  deltaX: number;
  /** Peak score divided by the median score (>= ~2 indicates a clear match). */
  confidence: number;
}

/**
 * Estimate the jigsaw cutout x position from horizontal Sobel edges.
 *
 * A cutout (darkened or lightened hole the size of the piece) produces two
 * strong, vertically consistent edges of opposite polarity spaced exactly one
 * piece width apart. Summing SIGNED horizontal gradients down each column makes
 * random background texture cancel while the cutout borders accumulate, so the
 * best `(x, x + pieceWidth)` pair is the gap. Returns `null` when the image is
 * too small or no candidate position exists.
 */
export function estimateJigsawGap(img: DecodedImage, opts: JigsawGapOptions): JigsawGapEstimate | null {
  const { width, height } = img;
  const pw = Math.round(opts.pieceWidth);
  if (width < 8 || height < 4 || pw < 4 || pw >= width) return null;
  const gray = toGrayscale(img);
  const top = Math.max(1, Math.floor(opts.bandTop ?? 1));
  const bottom = Math.min(height - 2, Math.ceil(opts.bandBottom ?? height - 2));
  if (bottom < top) return null;

  // Signed Sobel Gx summed per column over the band.
  const colSum = new Float64Array(width);
  for (let y = top; y <= bottom; y++) {
    const r0 = (y - 1) * width;
    const r1 = y * width;
    const r2 = (y + 1) * width;
    for (let x = 1; x < width - 1; x++) {
      const gx =
        gray[r0 + x + 1]! - gray[r0 + x - 1]! +
        2 * (gray[r1 + x + 1]! - gray[r1 + x - 1]!) +
        gray[r2 + x + 1]! - gray[r2 + x - 1]!;
      colSum[x]! += gx;
    }
  }

  const tol = 2;
  const maxIn = (x: number, sign: 1 | -1): number => {
    let best = -Infinity;
    for (let d = -tol; d <= tol; d++) {
      const xi = x + d;
      if (xi < 1 || xi >= width - 1) continue;
      best = Math.max(best, sign * colSum[xi]!);
    }
    return best === -Infinity ? 0 : best;
  };

  const pieceX = Math.round(opts.pieceX);
  // The piece is rendered over the background at its start position; its own
  // borders are strong edges too, so the search starts past its right edge.
  const minX = Math.max(1, Math.round(opts.minSearchX ?? pieceX + pw + 3));
  const maxX = width - pw - 2;
  if (maxX < minX) return null;

  const scores: number[] = [];
  let bestX = -1;
  let bestScore = -Infinity;
  for (let x = minX; x <= maxX; x++) {
    // Darkened hole: bright->dark at left edge (negative), dark->bright at right edge (positive).
    // The left edge is scored exactly (it defines the answer); the right edge
    // tolerates ±2px because rendered pieces and holes can differ slightly.
    const dark = -colSum[x]! + maxIn(x + pw, 1);
    const light = colSum[x]! + maxIn(x + pw, -1);
    const score = Math.max(dark, light);
    scores.push(score);
    if (score > bestScore) {
      bestScore = score;
      bestX = x;
    }
  }
  if (bestX < 0) return null;
  const sorted = [...scores].sort((a, b) => a - b);
  const median = Math.max(1e-6, Math.abs(sorted[Math.floor(sorted.length / 2)]!));
  return { gapX: bestX, deltaX: bestX - pieceX, confidence: bestScore / median };
}

export interface ProbeRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type SliderProbeResult =
  | {
      kind: "slider";
      handle: ProbeRect;
      track: ProbeRect;
      puzzle?: { background: ProbeRect; piece: ProbeRect };
      solved: boolean;
    }
  | { kind: "hold"; target: ProbeRect; solved: boolean };

/**
 * Isolated-world probe expression that finds slider and press-and-hold
 * CAPTCHA gates in the current document. Requires explicit CAPTCHA context
 * (CAPTCHA-ish container ids/classes or a known CAPTCHA host frame) so normal
 * page `<input type="range">` controls are never mistaken for a challenge.
 */
export function buildSliderProbeExpression(hostIsCaptcha: boolean): string {
  return `(() => {
    const HOST_IS_CAPTCHA = ${hostIsCaptcha ? "true" : "false"};
    const CTX_RE = /captcha|geetest|slide[-_ ]?verify|slider[-_ ]?(?:verify|captcha|puzzle)|nc[-_]wrapper|nocaptcha|px-captcha|datadome|puzzle[-_ ]?(?:captcha|verify)|verify[-_ ]?(?:slider|puzzle|wrap)|challenge/i;
    const HOLD_TEXT_RE = /press\\s*(?:&|and)\\s*hold|hold\\s+to\\s+confirm|click\\s+and\\s+hold|tap\\s+and\\s+hold|\\u6309\\u4f4f/i;
    // A bare "press and hold" button only counts on a bot-check page.
    const BLOCK_TEXT_RE = /are you (?:a )?human|not a (?:robot|bot)|confirm you are (?:a )?human|verify (?:that )?(?:you are|you're) (?:a )?human|human verification|security check|access (?:to this page )?(?:has been )?denied|captcha/i;
    const SOLVED_RE = /\\b(?:success|succeeded|verified|passed)\\b|\\u9a8c\\u8bc1\\u901a\\u8fc7|\\u9a8c\\u8bc1\\u6210\\u529f/i;
    const rectOf = (el) => {
      if (!el || !el.getBoundingClientRect) return null;
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      if (r.width < 4 || r.height < 4 || cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) return null;
      return { x: r.left, y: r.top, width: r.width, height: r.height };
    };
    const descr = (el) => [el.id || "", typeof el.className === "string" ? el.className : (el.getAttribute && el.getAttribute("class")) || "", (el.getAttribute && el.getAttribute("aria-label")) || ""].join(" ");
    const ctxOf = (el) => {
      for (let n = el, d = 0; n && n.nodeType === 1 && d < 10; n = n.parentElement, d++) {
        if (CTX_RE.test(descr(n))) return n;
      }
      return HOST_IS_CAPTCHA ? document.body : null;
    };
    const isSolved = (ctx) => {
      if (!ctx) return false;
      const text = (ctx.textContent || "").slice(0, 2000);
      return SOLVED_RE.test(descr(ctx)) || SOLVED_RE.test(text);
    };

    const px = document.getElementById("px-captcha");
    const pxRect = rectOf(px);
    if (pxRect) return { kind: "hold", target: pxRect, solved: false };

    const bodyText = ((document.body && document.body.textContent) || "").slice(0, 200000);
    if (HOLD_TEXT_RE.test(bodyText)) {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let visited = 0;
      let fallback = null;
      for (let t = walker.nextNode(); t && visited < 4000; t = walker.nextNode(), visited++) {
        if (!HOLD_TEXT_RE.test(t.nodeValue || "")) continue;
        const el = t.parentElement;
        if (!el) continue;
        const button = el.closest('button, [role="button"]');
        const target = button || el;
        const ctx = ctxOf(target);
        if (!ctx && !BLOCK_TEXT_RE.test(bodyText)) continue;
        const r = rectOf(target);
        if (!r) continue;
        // Prefer the actual button over instruction text that mentions holding.
        if (button) return { kind: "hold", target: r, solved: isSolved(ctx) };
        if (!fallback) fallback = { kind: "hold", target: r, solved: isSolved(ctx) };
      }
      if (fallback) return fallback;
    }

    const HANDLE_SEL = [
      '[class*="slider_button" i]', '[class*="slider-button" i]', '[class*="slider-btn" i]',
      '[class*="slide-btn" i]', '[class*="btn_slide" i]', '[class*="btn-slide" i]',
      '[class*="slider" i] [class*="btn" i]', '[class*="slider" i] [class*="handle" i]',
      '[class*="drag" i][class*="btn" i]', '[class*="handle" i]', '[class*="knob" i]',
      '[role="slider"]', 'input[type="range"]'
    ];
    for (const sel of HANDLE_SEL) {
      let list;
      try { list = document.querySelectorAll(sel); } catch { continue; }
      for (const handleEl of list) {
        const handle = rectOf(handleEl);
        if (!handle) continue;
        const ctx = ctxOf(handleEl);
        if (!ctx) continue;
        let track = null;
        let grip = handle;
        if (handleEl.matches('input[type="range"]')) {
          track = handle;
          grip = { x: handle.x, y: handle.y, width: Math.min(handle.height, 20), height: handle.height };
        } else {
          for (let n = handleEl.parentElement, d = 0; n && d < 5; n = n.parentElement, d++) {
            const r = rectOf(n);
            if (r && r.width >= handle.width * 2.5 && r.height <= Math.max(handle.height * 3, 80)) { track = r; break; }
          }
        }
        if (!track) track = rectOf(ctx);
        if (!track) continue;

        let puzzle;
        const scope = ctx === document.body ? document : (ctx.parentElement || ctx);
        const visuals = [...scope.querySelectorAll("canvas, img, [class*='piece' i], [class*='jigsaw' i], [class*='block' i], [class*='slice' i]")]
          .map((el) => ({ el, r: rectOf(el) }))
          .filter((v) => v.r !== null && !v.el.contains(handleEl) && v.el !== handleEl);
        const bgCandidates = visuals.filter((v) => v.r.width >= 120 && v.r.height >= 50).sort((a, b) => b.r.width * b.r.height - a.r.width * a.r.height);
        const bg = bgCandidates[0];
        if (bg) {
          const pieceCandidates = visuals.filter((v) => v !== bg && v.r.width >= 12 && v.r.width <= bg.r.width / 2 &&
            v.r.y + v.r.height > bg.r.y && v.r.y < bg.r.y + bg.r.height && v.r.x >= bg.r.x - 4 && v.r.x < bg.r.x + bg.r.width);
          const named = pieceCandidates.find((v) => /piece|jigsaw|block|slice/i.test(descr(v.el)));
          const piece = named || pieceCandidates.sort((a, b) => a.r.x - b.r.x)[0];
          if (piece) puzzle = { background: bg.r, piece: piece.r };
        }
        return { kind: "slider", handle: grip, track, ...(puzzle ? { puzzle } : {}), solved: isSolved(ctx) };
      }
    }
    return null;
  })()`;
}

/** Clamp a drag delta so the handle never leaves its track. */
export function clampSliderDelta(
  deltaX: number,
  handle: ProbeRect,
  track: ProbeRect,
): number {
  const maxDelta = Math.max(0, track.x + track.width - (handle.x + handle.width));
  const minDelta = Math.min(0, track.x - handle.x);
  if (!Number.isFinite(deltaX)) return 0;
  return Math.max(minDelta, Math.min(maxDelta, deltaX));
}
