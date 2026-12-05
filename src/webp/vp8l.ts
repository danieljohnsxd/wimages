import { reverseBits } from "../deflate/bits.ts";
import { checkDimensions } from "../limits.ts";
import { webpError } from "./riff.ts";

// RFC 9649 Section 4.2.2: 120-entry 2D distance map (dx, dy).
const DIST_X = new Int8Array([
  0, 1, 1, -1, 0, 2, 1, -1, 2, -2, 2, -2, 0, 3, 1, -1, 3, -3, 2, -2, 3, -3, 0, 4, 1, -1, 4, -4, 3,
  -3, 2, -2, 4, -4, 0, 3, -3, 4, -4, 5, 1, -1, 5, -5, 2, -2, 5, -5, 4, -4, 3, -3, 5, -5, 0, 6, 1,
  -1, 6, -6, 2, -2, 6, -6, 4, -4, 5, -5, 3, -3, 6, -6, 0, 7, 1, -1, 5, -5, 7, -7, 4, -4, 6, -6, 2,
  -2, 7, -7, 3, -3, 7, -7, 5, -5, 6, -6, 8, 4, -4, 7, -7, 8, 8, 6, -6, 8, 5, -5, 7, -7, 8, 6, -6, 7,
  -7, 8, 7, -7, 8, 8,
]);

const DIST_Y = new Int8Array([
  1, 0, 1, 1, 2, 0, 2, 2, 1, 1, 2, 2, 3, 0, 3, 3, 1, 1, 3, 3, 2, 2, 4, 0, 4, 4, 1, 1, 3, 3, 4, 4, 2,
  2, 5, 4, 4, 3, 3, 0, 5, 5, 1, 1, 5, 5, 2, 2, 4, 4, 5, 5, 3, 3, 6, 0, 6, 6, 1, 1, 6, 6, 2, 2, 5, 5,
  4, 4, 6, 6, 3, 3, 7, 0, 7, 7, 5, 5, 1, 1, 6, 6, 4, 4, 7, 7, 2, 2, 7, 7, 3, 3, 6, 6, 5, 5, 0, 7, 7,
  4, 4, 1, 2, 6, 6, 3, 7, 7, 5, 5, 4, 7, 7, 6, 6, 5, 7, 7, 6, 7,
]);

export const CODE_LENGTH_ORDER = new Uint8Array([
  17, 18, 0, 1, 2, 3, 4, 5, 16, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
]);

const LUT_BITS = 9;
const LUT_SIZE = 1 << LUT_BITS;
const LUT_MASK = LUT_SIZE - 1;

/** LSB-first bit reader for VP8L bitstreams. */
class Vp8lBitReader {
  private readonly data: Uint8Array;
  private pos: number;
  private acc = 0;
  private bits = 0;

  constructor(data: Uint8Array, start = 0) {
    this.data = data;
    this.pos = start;
  }

  private fill(): void {
    while (this.bits <= 24 && this.pos < this.data.length) {
      this.acc |= (this.data[this.pos] ?? 0) << this.bits;
      this.pos += 1;
      this.bits += 8;
    }
  }

  peek(n: number): number {
    if (this.bits < n) {
      this.fill();
    }
    return this.acc & ((1 << n) - 1);
  }

  drop(n: number): void {
    if (this.bits < n) {
      throw webpError("truncated VP8L bitstream");
    }
    this.acc >>>= n;
    this.bits -= n;
  }

  readBits(n: number): number {
    if (n === 0) {
      return 0;
    }
    if (this.bits < n) {
      this.fill();
      if (this.bits < n) {
        throw webpError("truncated VP8L bitstream");
      }
    }
    const val = this.acc & ((1 << n) - 1);
    this.acc >>>= n;
    this.bits -= n;
    return val;
  }
}

const EMPTY_I32 = new Int32Array(0);
const EMPTY_U16 = new Uint16Array(0);
const EMPTY_U8 = new Uint8Array(0);
/**
 * Upper bound on VP8L meta-Huffman prefix groups so a tiny crafted image cannot
 * specify 65,536 groups and amplify into hundreds of MB of Huffman LUTs.
 */
const MAX_VP8L_HUFFMAN_GROUPS = 2048;

type PrefixTree = {
  /**
   * Non-negative for 1-symbol (`sym1 < 0`, 0 bits) and 2-symbol (`sym1 >= 0`, 1 bit)
   * simple trees; `-1` for general LUT-backed Huffman trees.
   */
  readonly single: number;
  readonly sym1: number;
  /** Primary LUT: `(len << 16) | sym` when `len <= LUT_BITS`, or `0` for longer codes. */
  readonly lut: Int32Array;
  readonly maxLen: number;
  /** Sorted long-code table for lengths > LUT_BITS (bit-reversed code -> sym). */
  readonly longCodes: Uint16Array;
  readonly longLens: Uint8Array;
  readonly longSyms: Uint16Array;
};

type PrefixGroup = readonly [PrefixTree, PrefixTree, PrefixTree, PrefixTree, PrefixTree];

function buildPrefixTree(lengths: Uint8Array): PrefixTree {
  let maxLen = 0;
  let nonZero = 0;
  let lastSym = 0;
  const blCount = new Int32Array(16);
  for (let i = 0; i < lengths.length; i++) {
    const l = lengths[i] ?? 0;
    if (l > 15) {
      throw webpError("VP8L Huffman code length exceeds 15");
    }
    if (l > 0) {
      nonZero += 1;
      lastSym = i;
      blCount[l] = (blCount[l] ?? 0) + 1;
      if (l > maxLen) {
        maxLen = l;
      }
    }
  }
  if (nonZero === 0) {
    throw webpError("empty VP8L Huffman tree");
  }
  if (nonZero === 1) {
    return {
      single: lastSym,
      sym1: -1,
      lut: EMPTY_I32,
      maxLen: 0,
      longCodes: EMPTY_U16,
      longLens: EMPTY_U8,
      longSyms: EMPTY_U16,
    };
  }

  let kraft = 0;
  for (let b = 1; b <= maxLen; b++) {
    kraft += (blCount[b] ?? 0) << (maxLen - b);
  }
  if (kraft > 1 << maxLen) {
    throw webpError("oversubscribed VP8L Huffman tree");
  }

  const nextCode = new Int32Array(16);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) {
    code = (code + (blCount[b - 1] ?? 0)) << 1;
    nextCode[b] = code;
  }

  const lut = new Int32Array(LUT_SIZE);
  let longCount = 0;
  for (let b = LUT_BITS + 1; b <= maxLen; b++) {
    longCount += blCount[b] ?? 0;
  }
  const longCodes = new Uint16Array(longCount);
  const longLens = new Uint8Array(longCount);
  const longSyms = new Uint16Array(longCount);
  let li = 0;

  for (let sym = 0; sym < lengths.length; sym++) {
    const len = lengths[sym] ?? 0;
    if (len === 0) {
      continue;
    }
    const c = nextCode[len] ?? 0;
    nextCode[len] = c + 1;
    const rev = reverseBits(c, len);
    if (len <= LUT_BITS) {
      const entry = (len << 16) | sym;
      const step = 1 << len;
      for (let idx = rev; idx < LUT_SIZE; idx += step) {
        lut[idx] = entry;
      }
    } else {
      longCodes[li] = rev;
      longLens[li] = len;
      longSyms[li] = sym;
      li += 1;
    }
  }

  return { single: -1, sym1: -1, lut, maxLen, longCodes, longLens, longSyms };
}

function decodeTree(br: Vp8lBitReader, tree: PrefixTree): number {
  if (tree.single >= 0) {
    if (tree.sym1 >= 0) {
      return br.readBits(1) === 0 ? tree.single : tree.sym1;
    }
    return tree.single;
  }
  const peek = br.peek(LUT_BITS);
  const entry = tree.lut[peek & LUT_MASK] ?? 0;
  if (entry !== 0) {
    br.drop(entry >>> 16);
    return entry & 0xffff;
  }
  const full = br.peek(tree.maxLen);
  const { longCodes, longLens, longSyms } = tree;
  for (let i = 0; i < longCodes.length; i++) {
    const len = longLens[i] ?? 0;
    if ((full & ((1 << len) - 1)) === (longCodes[i] ?? 0)) {
      br.drop(len);
      return longSyms[i] ?? 0;
    }
  }
  throw webpError("invalid VP8L Huffman code");
}

function readPrefixTree(br: Vp8lBitReader, alphabetSize: number): PrefixTree {
  const isSimple = br.readBits(1);
  if (isSimple === 1) {
    const numSymbols = br.readBits(1) + 1;
    const isFirst8Bits = br.readBits(1);
    const sym0 = br.readBits(isFirst8Bits === 1 ? 8 : 1);
    if (sym0 >= alphabetSize) {
      throw webpError("VP8L simple symbol out of range");
    }
    if (numSymbols === 1) {
      return {
        single: sym0,
        sym1: -1,
        lut: EMPTY_I32,
        maxLen: 0,
        longCodes: EMPTY_U16,
        longLens: EMPTY_U8,
        longSyms: EMPTY_U16,
      };
    }
    const sym1 = br.readBits(8);
    if (sym1 >= alphabetSize) {
      throw webpError("VP8L simple symbol out of range");
    }
    return {
      single: sym0,
      sym1,
      lut: EMPTY_I32,
      maxLen: 1,
      longCodes: EMPTY_U16,
      longLens: EMPTY_U8,
      longSyms: EMPTY_U16,
    };
  }

  const numCodeLengths = br.readBits(4) + 4;
  if (numCodeLengths > 19) {
    throw webpError("invalid VP8L code-length count");
  }
  const clLengths = new Uint8Array(19);
  for (let i = 0; i < numCodeLengths; i++) {
    const slot = CODE_LENGTH_ORDER[i] ?? 0;
    clLengths[slot] = br.readBits(3);
  }
  const clTree = buildPrefixTree(clLengths);

  let maxSymbol = alphabetSize;
  if (br.readBits(1) === 1) {
    const lenNbits = 2 + 2 * br.readBits(3);
    maxSymbol = 2 + br.readBits(lenNbits);
    if (maxSymbol > alphabetSize) {
      throw webpError("VP8L max_symbol exceeds alphabet");
    }
  }

  const symLengths = new Uint8Array(alphabetSize);
  let prevNonZero = 8;
  let sym = 0;
  let remaining = maxSymbol;
  while (sym < alphabetSize && remaining > 0) {
    const code = decodeTree(br, clTree);
    remaining -= 1;
    if (code < 16) {
      symLengths[sym] = code;
      if (code !== 0) {
        prevNonZero = code;
      }
      sym += 1;
    } else if (code === 16) {
      const rep = br.readBits(2) + 3;
      if (sym + rep > alphabetSize) {
        throw webpError("VP8L Huffman length overflow");
      }
      symLengths.fill(prevNonZero, sym, sym + rep);
      sym += rep;
    } else if (code === 17) {
      const rep = br.readBits(3) + 3;
      if (sym + rep > alphabetSize) {
        throw webpError("VP8L Huffman length overflow");
      }
      sym += rep;
    } else if (code === 18) {
      const rep = br.readBits(7) + 11;
      if (sym + rep > alphabetSize) {
        throw webpError("VP8L Huffman length overflow");
      }
      sym += rep;
    } else {
      throw webpError("invalid VP8L code-length symbol");
    }
  }
  return buildPrefixTree(symLengths);
}

function decodePrefixCode(br: Vp8lBitReader, code: number): number {
  if (code < 4) {
    return code + 1;
  }
  const extra = (code - 2) >> 1;
  const offset = (2 + (code & 1)) << extra;
  return offset + br.readBits(extra) + 1;
}

function subSampleSize(size: number, bits: number): number {
  return (size + (1 << bits) - 1) >>> bits;
}

type Transform =
  | { readonly kind: 0; readonly sizeBits: number; readonly data: Uint32Array; readonly sw: number }
  | { readonly kind: 1; readonly sizeBits: number; readonly data: Uint32Array; readonly sw: number }
  | { readonly kind: 2 }
  | {
      readonly kind: 3;
      readonly widthBits: number;
      readonly palette: Uint32Array;
      readonly origWidth: number;
    };

function addPixels(a: number, b: number): number {
  const aa = ((a >>> 24) + (b >>> 24)) & 0xff;
  const rr = (((a >>> 16) & 0xff) + ((b >>> 16) & 0xff)) & 0xff;
  const gg = (((a >>> 8) & 0xff) + ((b >>> 8) & 0xff)) & 0xff;
  const bb = ((a & 0xff) + (b & 0xff)) & 0xff;
  return ((aa << 24) | (rr << 16) | (gg << 8) | bb) >>> 0;
}

function avg2(a: number, b: number): number {
  // Exact per-channel floor((a + b) / 2) in one SWAR expression.
  return ((((a ^ b) & 0xfefefefe) >>> 1) + (a & b)) >>> 0;
}

function clamp255(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

function clampAddSubFull(a: number, b: number, c: number): number {
  const aa = clamp255((a >>> 24) + (b >>> 24) - (c >>> 24));
  const rr = clamp255(((a >>> 16) & 0xff) + ((b >>> 16) & 0xff) - ((c >>> 16) & 0xff));
  const gg = clamp255(((a >>> 8) & 0xff) + ((b >>> 8) & 0xff) - ((c >>> 8) & 0xff));
  const bb = clamp255((a & 0xff) + (b & 0xff) - (c & 0xff));
  return ((aa << 24) | (rr << 16) | (gg << 8) | bb) >>> 0;
}

function clampAddSubHalf(a: number, b: number): number {
  const aa = clamp255((a >>> 24) + ((((a >>> 24) - (b >>> 24)) / 2) | 0));
  const rr = clamp255(
    ((a >>> 16) & 0xff) + (((((a >>> 16) & 0xff) - ((b >>> 16) & 0xff)) / 2) | 0),
  );
  const gg = clamp255(((a >>> 8) & 0xff) + (((((a >>> 8) & 0xff) - ((b >>> 8) & 0xff)) / 2) | 0));
  const bb = clamp255((a & 0xff) + ((((a & 0xff) - (b & 0xff)) / 2) | 0));
  return ((aa << 24) | (rr << 16) | (gg << 8) | bb) >>> 0;
}

function selectPred(l: number, t: number, tl: number): number {
  const pa =
    Math.abs((t >>> 24) - (tl >>> 24)) +
    Math.abs(((t >>> 16) & 0xff) - ((tl >>> 16) & 0xff)) +
    Math.abs(((t >>> 8) & 0xff) - ((tl >>> 8) & 0xff)) +
    Math.abs((t & 0xff) - (tl & 0xff));
  const pb =
    Math.abs((l >>> 24) - (tl >>> 24)) +
    Math.abs(((l >>> 16) & 0xff) - ((tl >>> 16) & 0xff)) +
    Math.abs(((l >>> 8) & 0xff) - ((tl >>> 8) & 0xff)) +
    Math.abs((l & 0xff) - (tl & 0xff));
  return pa < pb ? l : t;
}

export function predictPixel(mode: number, l: number, t: number, tl: number, tr: number): number {
  switch (mode) {
    case 0:
      return 0xff000000;
    case 1:
      return l;
    case 2:
      return t;
    case 3:
      return tr;
    case 4:
      return tl;
    case 5:
      return avg2(avg2(l, tr), t);
    case 6:
      return avg2(l, tl);
    case 7:
      return avg2(l, t);
    case 8:
      return avg2(tl, t);
    case 9:
      return avg2(t, tr);
    case 10:
      return avg2(avg2(l, tl), avg2(t, tr));
    case 11:
      return selectPred(l, t, tl);
    case 12:
      return clampAddSubFull(l, t, tl);
    case 13:
      return clampAddSubHalf(avg2(l, t), tl);
    default:
      throw webpError(`invalid VP8L predictor mode ${mode}`);
  }
}

function applyInverseTransforms(
  argb: Uint32Array,
  curWidth: number,
  height: number,
  transforms: readonly Transform[],
): Uint32Array {
  let pixels = argb;
  let width = curWidth;

  for (let ti = transforms.length - 1; ti >= 0; ti--) {
    const tr = transforms[ti];
    if (tr === undefined) {
      continue;
    }
    if (tr.kind === 2) {
      // Subtract-Green inverse
      for (let i = 0; i < pixels.length; i++) {
        const px = pixels[i] ?? 0;
        const g = (px >>> 8) & 0xff;
        const r = (((px >>> 16) & 0xff) + g) & 0xff;
        const b = ((px & 0xff) + g) & 0xff;
        pixels[i] = ((px & 0xff00ff00) | (r << 16) | b) >>> 0;
      }
    } else if (tr.kind === 1) {
      // Cross-Color inverse
      const bits = tr.sizeBits;
      const sw = tr.sw;
      const tdata = tr.data;
      for (let y = 0; y < height; y++) {
        const ty = (y >>> bits) * sw;
        const row = y * width;
        for (let x = 0; x < width; x++) {
          const elem = tdata[ty + (x >>> bits)] ?? 0;
          const gToR = (elem << 24) >> 24;
          const gToB = (elem << 16) >> 24;
          const rToB = (elem << 8) >> 24;
          const px = pixels[row + x] ?? 0;
          const g = (px >>> 8) & 0xff;
          const sg = (g << 24) >> 24;
          const r = (((px >>> 16) & 0xff) + ((gToR * sg) >> 5)) & 0xff;
          const sr = (r << 24) >> 24;
          const b = ((px & 0xff) + ((gToB * sg) >> 5) + ((rToB * sr) >> 5)) & 0xff;
          pixels[row + x] = ((px & 0xff00ff00) | (r << 16) | b) >>> 0;
        }
      }
    } else if (tr.kind === 0) {
      // Predictor inverse
      const bits = tr.sizeBits;
      const sw = tr.sw;
      const tdata = tr.data;
      if (pixels.length > 0) {
        pixels[0] = addPixels(pixels[0] ?? 0, 0xff000000);
      }
      for (let x = 1; x < width; x++) {
        pixels[x] = addPixels(pixels[x] ?? 0, pixels[x - 1] ?? 0);
      }
      for (let y = 1; y < height; y++) {
        const ty = (y >>> bits) * sw;
        const row = y * width;
        pixels[row] = addPixels(pixels[row] ?? 0, pixels[row - width] ?? 0);
        for (let x = 1; x < width; x++) {
          const mode = ((tdata[ty + (x >>> bits)] ?? 0) >>> 8) & 0x0f;
          const pos = row + x;
          const pred = predictPixel(
            mode,
            pixels[pos - 1] ?? 0,
            pixels[pos - width] ?? 0,
            pixels[pos - width - 1] ?? 0,
            pixels[pos - width + 1] ?? 0,
          );
          pixels[pos] = addPixels(pixels[pos] ?? 0, pred);
        }
      }
    } else {
      // Color-Indexing (Palette) inverse
      const { widthBits, palette, origWidth } = tr;
      const out = new Uint32Array(origWidth * height);
      if (widthBits === 0) {
        for (let i = 0; i < out.length; i++) {
          const idx = ((pixels[i] ?? 0) >>> 8) & 0xff;
          out[i] = idx < palette.length ? (palette[idx] ?? 0) : 0;
        }
      } else {
        const bpp = 8 >>> widthBits;
        const mask = (1 << bpp) - 1;
        const packMask = (1 << widthBits) - 1;
        for (let y = 0; y < height; y++) {
          const srcRow = y * width;
          const dstRow = y * origWidth;
          for (let x = 0; x < origWidth; x++) {
            const packed = ((pixels[srcRow + (x >>> widthBits)] ?? 0) >>> 8) & 0xff;
            const idx = (packed >>> ((x & packMask) * bpp)) & mask;
            out[dstRow + x] = idx < palette.length ? (palette[idx] ?? 0) : 0;
          }
        }
      }
      pixels = out;
      width = origWidth;
    }
  }
  return pixels;
}

function decodeVp8lImageData(
  br: Vp8lBitReader,
  width: number,
  height: number,
  isTopLevel: boolean,
): Uint32Array {
  const transforms: Transform[] = [];
  let curWidth = width;
  if (isTopLevel) {
    let seenMask = 0;
    while (br.readBits(1) === 1) {
      const type = br.readBits(2);
      if ((seenMask & (1 << type)) !== 0) {
        throw webpError("duplicate VP8L transform");
      }
      seenMask |= 1 << type;
      if (type === 0 || type === 1) {
        const sizeBits = br.readBits(3) + 2;
        const sw = subSampleSize(curWidth, sizeBits);
        const sh = subSampleSize(height, sizeBits);
        const data = decodeVp8lImageData(br, sw, sh, false);
        transforms.push({ kind: type, sizeBits, data, sw });
      } else if (type === 2) {
        transforms.push({ kind: 2 });
      } else {
        const colorTableSize = br.readBits(8) + 1;
        const palette = decodeVp8lImageData(br, colorTableSize, 1, false);
        for (let i = 1; i < colorTableSize; i++) {
          palette[i] = addPixels(palette[i] ?? 0, palette[i - 1] ?? 0);
        }
        const widthBits =
          colorTableSize <= 2 ? 3 : colorTableSize <= 4 ? 2 : colorTableSize <= 16 ? 1 : 0;
        const origWidth = curWidth;
        curWidth = subSampleSize(curWidth, widthBits);
        transforms.push({ kind: 3, widthBits, palette, origWidth });
      }
    }
  }

  let colorCacheBits = 0;
  let colorCache: Uint32Array | undefined;
  if (br.readBits(1) === 1) {
    colorCacheBits = br.readBits(4);
    if (colorCacheBits < 1 || colorCacheBits > 11) {
      throw webpError(`invalid VP8L color cache bits ${colorCacheBits}`);
    }
    colorCache = new Uint32Array(1 << colorCacheBits);
  }

  let huffmanBits = 0;
  let huffmanWidth = 0;
  let huffmanImage: Uint32Array | undefined;
  let numGroups = 1;
  if (isTopLevel && br.readBits(1) === 1) {
    huffmanBits = br.readBits(3) + 2;
    huffmanWidth = subSampleSize(curWidth, huffmanBits);
    const huffmanHeight = subSampleSize(height, huffmanBits);
    huffmanImage = decodeVp8lImageData(br, huffmanWidth, huffmanHeight, false);
    let maxGroup = 0;
    for (let i = 0; i < huffmanImage.length; i++) {
      const g = ((huffmanImage[i] ?? 0) >>> 8) & 0xffff;
      if (g > maxGroup) {
        maxGroup = g;
      }
    }
    numGroups = maxGroup + 1;
    const groupCap = Math.min(MAX_VP8L_HUFFMAN_GROUPS, Math.max(64, huffmanImage.length));
    if (numGroups > groupCap) {
      throw webpError(`VP8L Huffman group count (${numGroups}) exceeds limit (${groupCap})`);
    }
  }

  const cacheSize = colorCacheBits > 0 ? 1 << colorCacheBits : 0;
  const groups: PrefixGroup[] = [];
  for (let g = 0; g < numGroups; g++) {
    const t0 = readPrefixTree(br, 256 + 24 + cacheSize);
    const t1 = readPrefixTree(br, 256);
    const t2 = readPrefixTree(br, 256);
    const t3 = readPrefixTree(br, 256);
    const t4 = readPrefixTree(br, 40);
    groups.push([t0, t1, t2, t3, t4]);
  }

  const totalPixels = curWidth * height;
  const argb = new Uint32Array(totalPixels);
  const cacheShift = 32 - colorCacheBits;
  const singleGroup = groups[0];
  if (singleGroup === undefined) {
    throw webpError("missing VP8L Huffman group");
  }

  let pos = 0;
  let x = 0;
  let y = 0;
  let curGroup: PrefixGroup = singleGroup;
  const tileMask = (1 << huffmanBits) - 1;

  while (pos < totalPixels) {
    if (huffmanImage !== undefined && (x & tileMask) === 0) {
      const gIdx =
        ((huffmanImage[(y >>> huffmanBits) * huffmanWidth + (x >>> huffmanBits)] ?? 0) >>> 8) &
        0xffff;
      curGroup = groups[gIdx] ?? singleGroup;
    }

    const sym = decodeTree(br, curGroup[0]);
    if (sym < 256) {
      const r = decodeTree(br, curGroup[1]);
      const b = decodeTree(br, curGroup[2]);
      const a = decodeTree(br, curGroup[3]);
      const px = ((a << 24) | (r << 16) | (sym << 8) | b) >>> 0;
      argb[pos] = px;
      if (colorCache !== undefined) {
        colorCache[Math.imul(px, 0x1e35a7bd) >>> cacheShift] = px;
      }
      pos += 1;
      x += 1;
      if (x === curWidth) {
        x = 0;
        y += 1;
      }
    } else if (sym < 256 + 24) {
      const length = decodePrefixCode(br, sym - 256);
      const distSym = decodeTree(br, curGroup[4]);
      const rawDist = decodePrefixCode(br, distSym);
      let dist: number;
      if (rawDist <= 120) {
        const idx = rawDist - 1;
        dist = (DIST_Y[idx] ?? 0) * curWidth + (DIST_X[idx] ?? 0);
        if (dist < 1) {
          dist = 1;
        }
      } else {
        dist = rawDist - 120;
      }
      if (dist > pos || pos + length > totalPixels) {
        throw webpError("VP8L LZ77 reference out of bounds");
      }
      for (let i = 0; i < length; i++) {
        const px = argb[pos - dist] ?? 0;
        argb[pos] = px;
        if (colorCache !== undefined) {
          colorCache[Math.imul(px, 0x1e35a7bd) >>> cacheShift] = px;
        }
        pos += 1;
      }
      if (huffmanImage !== undefined) {
        x += length;
        while (x >= curWidth) {
          x -= curWidth;
          y += 1;
        }
        if (pos < totalPixels) {
          const gIdx =
            ((huffmanImage[(y >>> huffmanBits) * huffmanWidth + (x >>> huffmanBits)] ?? 0) >>> 8) &
            0xffff;
          curGroup = groups[gIdx] ?? singleGroup;
        }
      }
    } else {
      if (colorCache === undefined) {
        throw webpError("VP8L color cache symbol without color cache");
      }
      const px = colorCache[sym - (256 + 24)] ?? 0;
      argb[pos] = px;
      pos += 1;
      x += 1;
      if (x === curWidth) {
        x = 0;
        y += 1;
      }
    }
  }

  return transforms.length > 0 ? applyInverseTransforms(argb, curWidth, height, transforms) : argb;
}

/** Decode a raw `VP8L` chunk payload into `{ width, height, argb, hasAlpha }`. */
export function decodeVp8lArgb(
  payload: Uint8Array,
  maxPixels?: number,
): {
  readonly width: number;
  readonly height: number;
  readonly argb: Uint32Array;
  readonly hasAlpha: boolean;
} {
  if (payload.length < 5) {
    throw webpError("truncated VP8L header");
  }
  const br = new Vp8lBitReader(payload, 0);
  if (br.readBits(8) !== 0x2f) {
    throw webpError("invalid VP8L signature");
  }
  const width = br.readBits(14) + 1;
  const height = br.readBits(14) + 1;
  const hasAlpha = br.readBits(1) === 1;
  const version = br.readBits(3);
  if (version !== 0) {
    throw webpError(`unsupported VP8L version ${version}`);
  }
  checkDimensions("WebP", width, height, maxPixels);
  const argb = decodeVp8lImageData(br, width, height, true);
  return { width, height, argb, hasAlpha };
}

/** Decode a raw `VP8L` chunk payload into packed RGBA bytes (`width * height * 4`). */
export function decodeVp8lPayload(
  payload: Uint8Array,
  maxPixels?: number,
): { readonly width: number; readonly height: number; readonly data: Uint8Array } {
  const { width, height, argb } = decodeVp8lArgb(payload, maxPixels);
  // Convert 0xAARRGGBB words to packed [R, G, B, A] bytes in place on the same
  // backing ArrayBuffer (saves a full 48 MB copy at 12 MP, endian-independent).
  const data = new Uint8Array(argb.buffer, argb.byteOffset, argb.byteLength);
  for (let i = 0; i < argb.length; i++) {
    const px = argb[i] ?? 0;
    const o = i << 2;
    data[o] = (px >>> 16) & 0xff;
    data[o + 1] = (px >>> 8) & 0xff;
    data[o + 2] = px & 0xff;
    data[o + 3] = (px >>> 24) & 0xff;
  }
  return { width, height, data };
}

/**
 * Decode a WebP `ALPH` chunk (uncompressed or VP8L-compressed, with optional
 * horizontal/vertical/gradient filter) into an 8-bit alpha plane (`width * height`).
 */
export function decodeWebpAlphaPlane(alph: Uint8Array, width: number, height: number): Uint8Array {
  if (alph.length < 1) {
    throw webpError("truncated ALPH chunk");
  }
  const header = alph[0] ?? 0;
  const compression = header & 0x03;
  const filtering = (header >>> 2) & 0x03;
  const total = width * height;
  let alpha: Uint8Array;

  if (compression === 0) {
    if (alph.length - 1 < total) {
      throw webpError("truncated uncompressed ALPH data");
    }
    alpha = alph.subarray(1, 1 + total).slice();
  } else if (compression === 1) {
    // VP8L-compressed alpha omits the 5-byte VP8L signature/dimensions header
    // and stores alpha samples in the green channel.
    const br = new Vp8lBitReader(alph, 1);
    const argb = decodeVp8lImageData(br, width, height, true);
    alpha = new Uint8Array(total);
    for (let i = 0; i < total; i++) {
      alpha[i] = ((argb[i] ?? 0) >>> 8) & 0xff;
    }
  } else {
    throw webpError(`unsupported ALPH compression ${compression}`);
  }

  if (filtering === 1) {
    // Horizontal
    for (let y = 0; y < height; y++) {
      const row = y * width;
      if (y > 0) {
        alpha[row] = ((alpha[row] ?? 0) + (alpha[row - width] ?? 0)) & 0xff;
      }
      for (let x = 1; x < width; x++) {
        alpha[row + x] = ((alpha[row + x] ?? 0) + (alpha[row + x - 1] ?? 0)) & 0xff;
      }
    }
  } else if (filtering === 2) {
    // Vertical
    for (let x = 1; x < width; x++) {
      alpha[x] = ((alpha[x] ?? 0) + (alpha[x - 1] ?? 0)) & 0xff;
    }
    for (let y = 1; y < height; y++) {
      const row = y * width;
      for (let x = 0; x < width; x++) {
        alpha[row + x] = ((alpha[row + x] ?? 0) + (alpha[row + x - width] ?? 0)) & 0xff;
      }
    }
  } else if (filtering === 3) {
    // Gradient: clamp(left + top - topLeft, 0, 255)
    for (let x = 1; x < width; x++) {
      alpha[x] = ((alpha[x] ?? 0) + (alpha[x - 1] ?? 0)) & 0xff;
    }
    for (let y = 1; y < height; y++) {
      const row = y * width;
      alpha[row] = ((alpha[row] ?? 0) + (alpha[row - width] ?? 0)) & 0xff;
      for (let x = 1; x < width; x++) {
        const l = alpha[row + x - 1] ?? 0;
        const t = alpha[row + x - width] ?? 0;
        const tl = alpha[row + x - width - 1] ?? 0;
        alpha[row + x] = ((alpha[row + x] ?? 0) + clamp255(l + t - tl)) & 0xff;
      }
    }
  }

  return alpha;
}
