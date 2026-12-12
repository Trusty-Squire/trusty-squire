// Minimal, dependency-free ISO/IEC 18004 QR Code encoder (Byte mode, EC Level L,
// Versions 1–10, up to 271 UTF-8 bytes). Keeps QR rendering 100% local and CSP-safe.

export interface QrMatrix {
  size: number;
  modules: boolean[][];
}

// Capacity in bytes for Byte mode, EC Level L, versions 1–10.
const BYTE_CAPACITY_L = [0, 17, 32, 53, 78, 106, 134, 154, 192, 230, 271];
// Total data codewords per version (EC Level L).
const DATA_CODEWORDS_L = [0, 19, 34, 55, 80, 108, 136, 156, 194, 232, 274];
// [ecCodewordsPerBlock, group1Blocks, group1DataCws, group2Blocks, group2DataCws] for EC Level L.
const EC_BLOCKS_L: ReadonlyArray<readonly [number, number, number, number, number]> = [
  [0, 0, 0, 0, 0],
  [7, 1, 19, 0, 0], // v1
  [10, 1, 34, 0, 0], // v2
  [15, 1, 55, 0, 0], // v3
  [20, 1, 80, 0, 0], // v4
  [26, 1, 108, 0, 0], // v5
  [18, 2, 68, 0, 0], // v6
  [20, 2, 78, 0, 0], // v7
  [24, 2, 97, 0, 0], // v8
  [30, 2, 116, 0, 0], // v9
  [18, 2, 68, 2, 69], // v10
];

const ALIGNMENT_CENTERS: ReadonlyArray<readonly number[]> = [
  [],
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];

// Precomputed 15-bit format strings for EC Level L (bits 01) and masks 0..7,
// already XORed with 0x5412 per ISO/IEC 18004 Annex C.
const FORMAT_INFO_L = [
  0x77c4, 0x72f3, 0x7daa, 0x789d, 0x662f, 0x6318, 0x6c41, 0x6976,
];

// Precomputed 18-bit version info strings for versions 7..10 (ISO/IEC 18004 Annex D).
const VERSION_INFO: Record<number, number> = {
  7: 0x07c94,
  8: 0x085bc,
  9: 0x09a99,
  10: 0x0a4d3,
};

function gfMultiply(a: number, b: number): number {
  let result = 0;
  let x = a;
  let y = b;
  for (let i = 0; i < 8; i++) {
    if ((y & 1) !== 0) result ^= x;
    const hi = (x & 0x80) !== 0;
    x = (x << 1) & 0xff;
    if (hi) x ^= 0x1d;
    y >>= 1;
  }
  return result;
}

function rsGeneratorPoly(degree: number): number[] {
  let poly = [1];
  let root = 1;
  for (let i = 0; i < degree; i++) {
    const next = new Array<number>(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] = (next[j]! ^ poly[j]!) & 0xff;
      next[j + 1] = (next[j + 1]! ^ gfMultiply(poly[j]!, root)) & 0xff;
    }
    poly = next;
    root = gfMultiply(root, 2);
  }
  return poly;
}

function rsRemainder(data: readonly number[], ecCount: number): number[] {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Array<number>(ecCount).fill(0);
  for (const byte of data) {
    const factor = (byte ^ rem[0]!) & 0xff;
    rem.shift();
    rem.push(0);
    for (let i = 0; i < ecCount; i++) {
      rem[i] = (rem[i]! ^ gfMultiply(gen[i + 1]!, factor)) & 0xff;
    }
  }
  return rem;
}

function chooseVersion(byteLen: number): number {
  for (let v = 1; v <= 10; v++) {
    if (byteLen <= BYTE_CAPACITY_L[v]!) return v;
  }
  throw new Error(`QR payload too long (${byteLen} bytes; max ${BYTE_CAPACITY_L[10]})`);
}

function encodeDataCodewords(bytes: Uint8Array, version: number): number[] {
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
  };

  // Mode indicator: Byte (0100)
  pushBits(0b0100, 4);
  // Character count indicator: 8 bits for v1–v9, 16 bits for v10+
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);

  const totalBits = DATA_CODEWORDS_L[version]! * 8;
  // Terminator (up to 4 zero bits)
  const term = Math.min(4, totalBits - bits.length);
  for (let i = 0; i < term; i++) bits.push(0);
  // Pad to byte boundary
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let cw = 0;
    for (let j = 0; j < 8; j++) cw = (cw << 1) | bits[i + j]!;
    codewords.push(cw);
  }

  let padToggle = 0;
  while (codewords.length < DATA_CODEWORDS_L[version]!) {
    codewords.push(padToggle % 2 === 0 ? 0xec : 0x11);
    padToggle++;
  }
  return codewords;
}

function interleaveCodewords(data: readonly number[], version: number): number[] {
  const [ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data] = EC_BLOCKS_L[version]!;
  const dataBlocks: number[][] = [];
  const ecBlocks: number[][] = [];
  let offset = 0;

  for (let b = 0; b < g1Blocks; b++) {
    const slice = data.slice(offset, offset + g1Data);
    offset += g1Data;
    dataBlocks.push(slice);
    ecBlocks.push(rsRemainder(slice, ecPerBlock));
  }
  for (let b = 0; b < g2Blocks; b++) {
    const slice = data.slice(offset, offset + g2Data);
    offset += g2Data;
    dataBlocks.push(slice);
    ecBlocks.push(rsRemainder(slice, ecPerBlock));
  }

  const out: number[] = [];
  const maxDataLen = Math.max(g1Data, g2Data);
  for (let i = 0; i < maxDataLen; i++) {
    for (const block of dataBlocks) {
      if (i < block.length) out.push(block[i]!);
    }
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const block of ecBlocks) {
      out.push(block[i]!);
    }
  }
  return out;
}

function buildMatrix(version: number, codewords: readonly number[]): QrMatrix {
  const size = version * 4 + 17;
  const modules: boolean[][] = Array.from({ length: size }, () =>
    new Array<boolean>(size).fill(false),
  );
  const isFunction: boolean[][] = Array.from({ length: size }, () =>
    new Array<boolean>(size).fill(false),
  );

  const setFn = (r: number, c: number, dark: boolean) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    modules[r]![c] = dark;
    isFunction[r]![c] = true;
  };

  // Finder patterns + separators
  const drawFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const isBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const inInner = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFn(r, c, inOuter && (isBorder || inInner));
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFn(6, i, i % 2 === 0);
    setFn(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  const centers = ALIGNMENT_CENTERS[version]!;
  for (const cr of centers) {
    for (const cc of centers) {
      if (isFunction[cr]![cc]) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFn(cr + dr, cc + dc, dist !== 1);
        }
      }
    }
  }

  // Reserve format info areas & dark module
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFn(8, i, false);
      setFn(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) {
    setFn(8, size - 1 - i, false);
  }
  for (let i = 0; i < 7; i++) {
    setFn(size - 1 - i, 8, false);
  }
  setFn(size - 8, 8, true); // dark module

  // Version info for versions >= 7
  const vInfo = VERSION_INFO[version];
  if (vInfo !== undefined) {
    for (let i = 0; i < 18; i++) {
      const bit = ((vInfo >> i) & 1) === 1;
      const r = Math.floor(i / 3);
      const c = size - 11 + (i % 3);
      setFn(r, c, bit);
      setFn(c, r, bit);
    }
  }

  // Place data bits in upward/downward zigzag
  let bitIndex = 0;
  const totalBits = codewords.length * 8;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = right - dx;
        if (isFunction[r]![c]) continue;
        let dark = false;
        if (bitIndex < totalBits) {
          const cw = codewords[bitIndex >> 3]!;
          dark = ((cw >> (7 - (bitIndex & 7))) & 1) === 1;
          bitIndex++;
        }
        modules[r]![c] = dark;
      }
    }
    upward = !upward;
  }

  // Evaluate masks 0..7 and pick lowest penalty
  const maskPredicate = (mask: number, r: number, c: number): boolean => {
    switch (mask) {
      case 0: return (r + c) % 2 === 0;
      case 1: return r % 2 === 0;
      case 2: return c % 3 === 0;
      case 3: return (r + c) % 3 === 0;
      case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
      case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
      case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
      default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    }
  };

  const applyFormat = (grid: boolean[][], mask: number) => {
    const bits = FORMAT_INFO_L[mask]!;
    for (let i = 0; i <= 5; i++) grid[8]![i] = ((bits >> (14 - i)) & 1) === 1;
    grid[8]![7] = ((bits >> 8) & 1) === 1;
    grid[8]![8] = ((bits >> 7) & 1) === 1;
    grid[7]![8] = ((bits >> 6) & 1) === 1;
    for (let i = 9; i < 15; i++) grid[14 - i]![8] = ((bits >> (14 - i)) & 1) === 1;

    for (let i = 0; i < 8; i++) grid[8]![size - 1 - i] = ((bits >> i) & 1) === 1;
    for (let i = 0; i < 7; i++) grid[size - 1 - i]![8] = ((bits >> (14 - i)) & 1) === 1;
  };

  const scoreGrid = (grid: boolean[][]): number => {
    let penalty = 0;
    // Rule 1: 5+ same-color runs in rows & columns
    for (let r = 0; r < size; r++) {
      let run = 1;
      for (let c = 1; c < size; c++) {
        if (grid[r]![c] === grid[r]![c - 1]) {
          run++;
          if (run === 5) penalty += 3;
          else if (run > 5) penalty += 1;
        } else {
          run = 1;
        }
      }
    }
    for (let c = 0; c < size; c++) {
      let run = 1;
      for (let r = 1; r < size; r++) {
        if (grid[r]![c] === grid[r - 1]![c]) {
          run++;
          if (run === 5) penalty += 3;
          else if (run > 5) penalty += 1;
        } else {
          run = 1;
        }
      }
    }
    // Rule 2: 2x2 blocks
    for (let r = 0; r < size - 1; r++) {
      for (let c = 0; c < size - 1; c++) {
        const v = grid[r]![c];
        if (v === grid[r]![c + 1] && v === grid[r + 1]![c] && v === grid[r + 1]![c + 1]) {
          penalty += 3;
        }
      }
    }
    return penalty;
  };

  let bestGrid = modules;
  let bestPenalty = Number.POSITIVE_INFINITY;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = modules.map((row, r) =>
      row.map((val, c) => (isFunction[r]![c] ? val : maskPredicate(mask, r, c) ? !val : val)),
    );
    applyFormat(candidate, mask);
    const penalty = scoreGrid(candidate);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestGrid = candidate;
    }
  }

  return { size, modules: bestGrid };
}

export function encodeQrCode(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text);
  const version = chooseVersion(bytes.length);
  const dataCws = encodeDataCodewords(bytes, version);
  const interleaved = interleaveCodewords(dataCws, version);
  return buildMatrix(version, interleaved);
}
