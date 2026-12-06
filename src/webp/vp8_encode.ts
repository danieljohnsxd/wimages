/**
 * Pareto lossy WebP (`VP8 `) keyframe encoder (RFC 6386) + optional lossless
 * `ALPH` chunk (VP8L-compressed green channel).
 *
 * Uses 16×16 intra prediction (`DC_PRED`, `V_PRED`, `H_PRED`, `TM_PRED`) with
 * fast SAD mode selection, 4×4 integer DCT + Y2 Walsh-Hadamard transform,
 * closed-loop macroblock reconstruction, deadzone quantization, static RFC 6386
 * token probabilities, and a single-row streaming YUV workspace (~64 KB even at
 * 4K). No 4×4 `B_PRED` / trellis RDO / segmentation search.
 */

import type { ImageMetadata } from "../metadata.ts";
import type { PixelBuffer } from "../pixels.ts";
import { buildVp8x, webpRangeError, writeWebpChunks, type WebpChunk } from "./riff.ts";
import {
  AC_QLOOKUP,
  CAT_BASE,
  CAT_PROBS,
  COEFF_BANDS,
  COEFF_UPDATE_PROBS,
  DC_QLOOKUP,
  DEFAULT_COEFF_PROBS,
  KF_UVMODE_PROBS,
  KF_YMODE_PROBS,
  ZIGZAG4,
} from "./vp8_tables.ts";
import { encodeVp8lPayload } from "./vp8l_encode.ts";

export type WebpQuality = "small" | "balanced" | "high" | number;

const QUALITY_PRESETS: Record<"small" | "balanced" | "high", number> = {
  small: 65,
  balanced: 80,
  high: 90,
};

const DC_PRED = 0;
const V_PRED = 1;
const H_PRED = 2;

const COSPI8SQRT2MINUS1 = 20091;
const SINPI8SQRT2 = 35468;

const MAX_WEBP_SIDE = 16383;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function clamp255(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

/** Resolve a preset or numeric quality (1–100) into an integer in 1–100. */
export function resolveWebpQuality(quality: WebpQuality): number {
  const q: unknown = quality;
  if (typeof q === "string") {
    if (q === "small" || q === "balanced" || q === "high") {
      return QUALITY_PRESETS[q];
    }
    throw webpRangeError('quality must be "small", "balanced", "high", or a number 1–100');
  }
  if (typeof q !== "number" || !Number.isFinite(q) || q < 1 || q > 100) {
    throw webpRangeError("quality must be a finite number from 1 to 100");
  }
  return Math.round(q);
}

/** RFC 6386 Section 7.3 boolean arithmetic entropy encoder. */
class BoolEncoder {
  private buf: Uint8Array;
  private pos = 0;
  private range = 255;
  private bottom = 0;
  private bitCount = 24;

  constructor(initialCapacity = 4096) {
    this.buf = new Uint8Array(initialCapacity);
  }

  private ensure(extra: number): void {
    if (this.pos + extra <= this.buf.length) {
      return;
    }
    const next = new Uint8Array(Math.max(this.buf.length * 2, this.pos + extra));
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
  }

  private addOneToOutput(): void {
    let i = this.pos - 1;
    while (i >= 0 && this.buf[i] === 255) {
      this.buf[i] = 0;
      i--;
    }
    if (i >= 0) {
      this.buf[i] = (this.buf[i] ?? 0) + 1;
    }
  }

  writeBool(bit: number, prob: number): void {
    const split = 1 + (((this.range - 1) * prob) >>> 8);
    if (bit !== 0) {
      this.bottom = (this.bottom + split) >>> 0;
      this.range -= split;
    } else {
      this.range = split;
    }
    while (this.range < 128) {
      this.range <<= 1;
      if ((this.bottom & 0x80000000) !== 0) {
        this.addOneToOutput();
      }
      this.bottom = (this.bottom << 1) >>> 0;
      this.bitCount -= 1;
      if (this.bitCount === 0) {
        this.ensure(1);
        this.buf[this.pos++] = (this.bottom >>> 24) & 0xff;
        this.bottom = (this.bottom & 0x00ffffff) >>> 0;
        this.bitCount = 8;
      }
    }
  }

  writeLiteral(value: number, bits: number): void {
    for (let i = bits - 1; i >= 0; i--) {
      this.writeBool((value >>> i) & 1, 128);
    }
  }

  finish(): Uint8Array {
    // 32 zero bits at prob=128 flush all 24+ buffered bits with exact carry propagation.
    for (let i = 0; i < 32; i++) {
      this.writeBool(0, 128);
    }
    return this.buf.subarray(0, this.pos);
  }
}

/** Forward 4×4 integer DCT on residual `(src - pred)` into `out[0..15]`. */
function fdct4x4(
  src: Uint8Array,
  srcStride: number,
  srcOff: number,
  pred: Uint8Array,
  predStride: number,
  predOff: number,
  out: Int32Array,
  tmp: Int32Array,
): void {
  for (let r = 0; r < 4; r++) {
    const so = srcOff + r * srcStride;
    const po = predOff + r * predStride;
    const d0 = (src[so] ?? 0) - (pred[po] ?? 0);
    const d1 = (src[so + 1] ?? 0) - (pred[po + 1] ?? 0);
    const d2 = (src[so + 2] ?? 0) - (pred[po + 2] ?? 0);
    const d3 = (src[so + 3] ?? 0) - (pred[po + 3] ?? 0);
    const a0 = (d0 + d3) << 3;
    const a1 = (d1 + d2) << 3;
    const a2 = (d1 - d2) << 3;
    const a3 = (d0 - d3) << 3;
    const o = r * 4;
    tmp[o] = a0 + a1;
    tmp[o + 1] = (a2 * 2217 + a3 * 5352 + 14500) >> 12;
    tmp[o + 2] = a0 - a1;
    tmp[o + 3] = (a3 * 2217 - a2 * 5352 + 7500) >> 12;
  }
  for (let c = 0; c < 4; c++) {
    const t0 = tmp[c] ?? 0;
    const t1 = tmp[4 + c] ?? 0;
    const t2 = tmp[8 + c] ?? 0;
    const t3 = tmp[12 + c] ?? 0;
    const a0 = t0 + t3;
    const a1 = t1 + t2;
    const a2 = t1 - t2;
    const a3 = t0 - t3;
    out[c] = (a0 + a1 + 7) >> 4;
    out[4 + c] = ((a2 * 2217 + a3 * 5352 + 12000) >> 16) + (a3 !== 0 ? 1 : 0);
    out[8 + c] = (a0 - a1 + 7) >> 4;
    out[12 + c] = (a3 * 2217 - a2 * 5352 + 51000) >> 16;
  }
}

/** Forward 4×4 Walsh-Hadamard transform on the 16 Y-block DCs (exact inverse of `iwht4x4`). */
function fwht4x4(inp: Int32Array, out: Int32Array, tmp: Int32Array): void {
  for (let r = 0; r < 4; r++) {
    const o = r * 4;
    const i0 = inp[o] ?? 0;
    const i1 = inp[o + 1] ?? 0;
    const i2 = inp[o + 2] ?? 0;
    const i3 = inp[o + 3] ?? 0;
    const a0 = i0 + i2;
    const a1 = i1 + i3;
    const a2 = i1 - i3;
    const a3 = i0 - i2;
    tmp[o] = a0 + a1;
    tmp[o + 1] = a3 + a2;
    tmp[o + 2] = a3 - a2;
    tmp[o + 3] = a0 - a1;
  }
  for (let c = 0; c < 4; c++) {
    const t0 = tmp[c] ?? 0;
    const t1 = tmp[4 + c] ?? 0;
    const t2 = tmp[8 + c] ?? 0;
    const t3 = tmp[12 + c] ?? 0;
    const a0 = t0 + t2;
    const a1 = t1 + t3;
    const a2 = t1 - t3;
    const a3 = t0 - t2;
    out[c] = (a0 + a1) >> 1;
    out[4 + c] = (a3 + a2) >> 1;
    out[8 + c] = (a3 - a2) >> 1;
    out[12 + c] = (a0 - a1) >> 1;
  }
}

/** RFC 6386 Section 14.3 inverse WHT for closed-loop encoder reconstruction. */
function iwht4x4(inp: Int32Array, out: Int32Array, tmp: Int32Array): void {
  for (let i = 0; i < 4; i++) {
    const a1 = (inp[i] ?? 0) + (inp[12 + i] ?? 0);
    const b1 = (inp[4 + i] ?? 0) + (inp[8 + i] ?? 0);
    const c1 = (inp[4 + i] ?? 0) - (inp[8 + i] ?? 0);
    const d1 = (inp[i] ?? 0) - (inp[12 + i] ?? 0);
    tmp[i] = a1 + b1;
    tmp[4 + i] = c1 + d1;
    tmp[8 + i] = a1 - b1;
    tmp[12 + i] = d1 - c1;
  }
  for (let i = 0; i < 4; i++) {
    const o = i * 4;
    const a1 = (tmp[o] ?? 0) + (tmp[o + 3] ?? 0);
    const b1 = (tmp[o + 1] ?? 0) + (tmp[o + 2] ?? 0);
    const c1 = (tmp[o + 1] ?? 0) - (tmp[o + 2] ?? 0);
    const d1 = (tmp[o] ?? 0) - (tmp[o + 3] ?? 0);
    out[o] = (a1 + b1 + 3) >> 3;
    out[o + 1] = (c1 + d1 + 3) >> 3;
    out[o + 2] = (a1 - b1 + 3) >> 3;
    out[o + 3] = (d1 - c1 + 3) >> 3;
  }
}

/** RFC 6386 Section 14.4 inverse 4×4 IDCT added onto `pred` into `dst`. */
function idct4x4Add(
  inp: Int32Array,
  pred: Uint8Array,
  predStride: number,
  predOff: number,
  dst: Uint8Array,
  dstStride: number,
  dstOff: number,
  tmp: Int32Array,
): void {
  for (let i = 0; i < 4; i++) {
    const i0 = inp[i] ?? 0;
    const i4 = inp[4 + i] ?? 0;
    const i8 = inp[8 + i] ?? 0;
    const i12 = inp[12 + i] ?? 0;
    const a1 = i0 + i8;
    const b1 = i0 - i8;
    const c1 = ((i4 * SINPI8SQRT2) >> 16) - (i12 + ((i12 * COSPI8SQRT2MINUS1) >> 16));
    const d1 = i4 + ((i4 * COSPI8SQRT2MINUS1) >> 16) + ((i12 * SINPI8SQRT2) >> 16);
    tmp[i] = a1 + d1;
    tmp[12 + i] = a1 - d1;
    tmp[4 + i] = b1 + c1;
    tmp[8 + i] = b1 - c1;
  }
  for (let i = 0; i < 4; i++) {
    const o = i * 4;
    const t0 = tmp[o] ?? 0;
    const t1 = tmp[o + 1] ?? 0;
    const t2 = tmp[o + 2] ?? 0;
    const t3 = tmp[o + 3] ?? 0;
    const a1 = t0 + t2;
    const b1 = t0 - t2;
    const c1 = ((t1 * SINPI8SQRT2) >> 16) - (t3 + ((t3 * COSPI8SQRT2MINUS1) >> 16));
    const d1 = t1 + ((t1 * COSPI8SQRT2MINUS1) >> 16) + ((t3 * SINPI8SQRT2) >> 16);
    const pr = predOff + i * predStride;
    const dr = dstOff + i * dstStride;
    dst[dr] = clamp255((pred[pr] ?? 0) + ((a1 + d1 + 4) >> 3));
    dst[dr + 1] = clamp255((pred[pr + 1] ?? 0) + ((b1 + c1 + 4) >> 3));
    dst[dr + 2] = clamp255((pred[pr + 2] ?? 0) + ((b1 - c1 + 4) >> 3));
    dst[dr + 3] = clamp255((pred[pr + 3] ?? 0) + ((a1 - d1 + 4) >> 3));
  }
}

/** Generate 16×16 (Y) or 8×8 (U/V) intra prediction into `out` (stride = `size`). */
function predictBlock(
  out: Uint8Array,
  size: number,
  mode: number,
  mbX: number,
  mbY: number,
  topRow: Uint8Array | undefined,
  leftCol: Uint8Array | undefined,
  topLeft: number,
): void {
  const xOff = mbX * size;
  if (mode === DC_PRED) {
    let dc = 128;
    if (mbY > 0 && mbX > 0 && topRow !== undefined && leftCol !== undefined) {
      let sum = 0;
      for (let i = 0; i < size; i++) {
        sum += (topRow[xOff + i] ?? 127) + (leftCol[i] ?? 129);
      }
      dc = (sum + size) >>> (size === 16 ? 5 : 4);
    } else if (mbY > 0 && topRow !== undefined) {
      let sum = 0;
      for (let i = 0; i < size; i++) {
        sum += topRow[xOff + i] ?? 127;
      }
      dc = (sum + (size >>> 1)) >>> (size === 16 ? 4 : 3);
    } else if (mbX > 0 && leftCol !== undefined) {
      let sum = 0;
      for (let i = 0; i < size; i++) {
        sum += leftCol[i] ?? 129;
      }
      dc = (sum + (size >>> 1)) >>> (size === 16 ? 4 : 3);
    }
    out.fill(dc, 0, size * size);
  } else if (mode === V_PRED) {
    for (let r = 0; r < size; r++) {
      const rowOff = r * size;
      if (mbY > 0 && topRow !== undefined) {
        for (let c = 0; c < size; c++) {
          out[rowOff + c] = topRow[xOff + c] ?? 127;
        }
      } else {
        out.fill(127, rowOff, rowOff + size);
      }
    }
  } else if (mode === H_PRED) {
    for (let r = 0; r < size; r++) {
      const l = mbX > 0 && leftCol !== undefined ? (leftCol[r] ?? 129) : 129;
      out.fill(l, r * size, (r + 1) * size);
    }
  } else {
    // TM_PRED
    for (let r = 0; r < size; r++) {
      const l = mbX > 0 && leftCol !== undefined ? (leftCol[r] ?? 129) : 129;
      const base = l - topLeft;
      const rowOff = r * size;
      for (let c = 0; c < size; c++) {
        const a = mbY > 0 && topRow !== undefined ? (topRow[xOff + c] ?? 127) : 127;
        out[rowOff + c] = clamp255(a + base);
      }
    }
  }
}

function sadBlock(
  src: Uint8Array,
  srcStride: number,
  srcOff: number,
  pred: Uint8Array,
  size: number,
): number {
  let sum = 0;
  for (let r = 0; r < size; r++) {
    const so = srcOff + r * srcStride;
    const po = r * size;
    for (let c = 0; c < size; c++) {
      const d = (src[so + c] ?? 0) - (pred[po + c] ?? 0);
      sum += d < 0 ? -d : d;
    }
  }
  return sum;
}

/** Pick best of DC/V/H/TM by SAD; leaves winning prediction in `bestPred`. */
function chooseIntraMode(
  src: Uint8Array,
  srcStride: number,
  srcOff: number,
  size: number,
  mbX: number,
  mbY: number,
  topRow: Uint8Array | undefined,
  leftCol: Uint8Array | undefined,
  topLeft: number,
  candPred: Uint8Array,
  bestPred: Uint8Array,
): number {
  let bestMode = DC_PRED;
  predictBlock(bestPred, size, DC_PRED, mbX, mbY, topRow, leftCol, topLeft);
  let bestSad = sadBlock(src, srcStride, srcOff, bestPred, size);

  for (let mode = 1; mode <= 3; mode++) {
    predictBlock(candPred, size, mode, mbX, mbY, topRow, leftCol, topLeft);
    const sad = sadBlock(src, srcStride, srcOff, candPred, size);
    if (sad < bestSad) {
      bestSad = sad;
      bestMode = mode;
      bestPred.set(candPred.subarray(0, size * size));
    }
  }
  return bestMode;
}

/** Pick best of DC/V/H/TM by joint U+V SAD; leaves winning U prediction in `bestU` and V in `bestV`. */
function chooseUvIntraMode(
  uSrc: Uint8Array,
  vSrc: Uint8Array,
  uvStride: number,
  srcOff: number,
  mbX: number,
  mbY: number,
  topU: Uint8Array | undefined,
  leftU: Uint8Array | undefined,
  topLeftU: number,
  topV: Uint8Array | undefined,
  leftV: Uint8Array | undefined,
  topLeftV: number,
  candU: Uint8Array,
  candV: Uint8Array,
  bestU: Uint8Array,
  bestV: Uint8Array,
): number {
  let bestMode = DC_PRED;
  predictBlock(bestU, 8, DC_PRED, mbX, mbY, topU, leftU, topLeftU);
  predictBlock(bestV, 8, DC_PRED, mbX, mbY, topV, leftV, topLeftV);
  let bestSad =
    sadBlock(uSrc, uvStride, srcOff, bestU, 8) + sadBlock(vSrc, uvStride, srcOff, bestV, 8);

  for (let mode = 1; mode <= 3; mode++) {
    predictBlock(candU, 8, mode, mbX, mbY, topU, leftU, topLeftU);
    predictBlock(candV, 8, mode, mbX, mbY, topV, leftV, topLeftV);
    const sad =
      sadBlock(uSrc, uvStride, srcOff, candU, 8) + sadBlock(vSrc, uvStride, srcOff, candV, 8);
    if (sad < bestSad) {
      bestSad = sad;
      bestMode = mode;
      bestU.set(candU);
      bestV.set(candV);
    }
  }
  return bestMode;
}

function writeYMode(be: BoolEncoder, mode: number): void {
  // Never emit B_PRED (bit 0 = 1).
  be.writeBool(1, KF_YMODE_PROBS[0] ?? 145);
  if (mode === DC_PRED) {
    be.writeBool(0, KF_YMODE_PROBS[1] ?? 156);
    be.writeBool(0, KF_YMODE_PROBS[2] ?? 163);
  } else if (mode === V_PRED) {
    be.writeBool(0, KF_YMODE_PROBS[1] ?? 156);
    be.writeBool(1, KF_YMODE_PROBS[2] ?? 163);
  } else if (mode === H_PRED) {
    be.writeBool(1, KF_YMODE_PROBS[1] ?? 156);
    be.writeBool(0, KF_YMODE_PROBS[3] ?? 128);
  } else {
    be.writeBool(1, KF_YMODE_PROBS[1] ?? 156);
    be.writeBool(1, KF_YMODE_PROBS[3] ?? 128);
  }
}

function writeUvMode(be: BoolEncoder, mode: number): void {
  if (mode === DC_PRED) {
    be.writeBool(0, KF_UVMODE_PROBS[0] ?? 142);
  } else if (mode === V_PRED) {
    be.writeBool(1, KF_UVMODE_PROBS[0] ?? 142);
    be.writeBool(0, KF_UVMODE_PROBS[1] ?? 114);
  } else if (mode === H_PRED) {
    be.writeBool(1, KF_UVMODE_PROBS[0] ?? 142);
    be.writeBool(1, KF_UVMODE_PROBS[1] ?? 114);
    be.writeBool(0, KF_UVMODE_PROBS[2] ?? 183);
  } else {
    be.writeBool(1, KF_UVMODE_PROBS[0] ?? 142);
    be.writeBool(1, KF_UVMODE_PROBS[1] ?? 114);
    be.writeBool(1, KF_UVMODE_PROBS[2] ?? 183);
  }
}

/**
 * Quantize `raw[0..15]` into `qZigzag[0..15]` (zigzag order) and dequantized
 * `deq[0..15]` (natural order). Returns 1 if any coefficient >= `startIdx` is nonzero.
 */
function quantizeBlock(
  raw: Int32Array,
  startIdx: number,
  dcQ: number,
  acQ: number,
  qZigzag: Int32Array,
  deq: Int32Array,
): number {
  deq.fill(0);
  let nz = 0;
  const dcBias = dcQ >> 1;
  const acBias = (acQ * 3) >> 3;
  for (let i = startIdx; i < 16; i++) {
    const z = ZIGZAG4[i] ?? 0;
    const c = raw[z] ?? 0;
    const q = i === 0 ? dcQ : acQ;
    const bias = i === 0 ? dcBias : acBias;
    let level: number;
    if (c >= 0) {
      level = ((c + bias) / q) | 0;
    } else {
      level = -(((-c + bias) / q) | 0);
    }
    if (level > 2047) {
      level = 2047;
    } else if (level < -2047) {
      level = -2047;
    }
    qZigzag[i] = level;
    if (level !== 0) {
      deq[z] = level * q;
      nz = 1;
    }
  }
  return nz;
}

/** Encode quantized coefficients `qZigzag[startIdx..15]` into `tok` (inverse of `decodeCoeffs`). */
function encodeCoeffs(
  tok: BoolEncoder,
  probs: Uint8Array,
  type: number,
  startIdx: number,
  initCtx: number,
  qZigzag: Int32Array,
): number {
  let lastNz = -1;
  for (let i = 15; i >= startIdx; i--) {
    if ((qZigzag[i] ?? 0) !== 0) {
      lastNz = i;
      break;
    }
  }
  let ctx = initCtx;
  if (lastNz < 0) {
    const band = COEFF_BANDS[startIdx] ?? 0;
    const pBase = ((type * 8 + band) * 3 + ctx) * 11;
    tok.writeBool(0, probs[pBase] ?? 128);
    return 0;
  }

  let hasEob = true;
  for (let i = startIdx; i <= lastNz; i++) {
    const band = COEFF_BANDS[i] ?? 7;
    const pBase = ((type * 8 + band) * 3 + ctx) * 11;
    if (hasEob) {
      tok.writeBool(1, probs[pBase] ?? 128);
    }
    const v = qZigzag[i] ?? 0;
    if (v === 0) {
      tok.writeBool(0, probs[pBase + 1] ?? 128);
      ctx = 0;
      hasEob = false;
      continue;
    }
    tok.writeBool(1, probs[pBase + 1] ?? 128);
    hasEob = true;
    const absV = v < 0 ? -v : v;
    if (absV === 1) {
      tok.writeBool(0, probs[pBase + 2] ?? 128);
      ctx = 1;
    } else {
      tok.writeBool(1, probs[pBase + 2] ?? 128);
      ctx = 2;
      if (absV <= 4) {
        tok.writeBool(0, probs[pBase + 3] ?? 128);
        if (absV === 2) {
          tok.writeBool(0, probs[pBase + 4] ?? 128);
        } else {
          tok.writeBool(1, probs[pBase + 4] ?? 128);
          tok.writeBool(absV === 3 ? 0 : 1, probs[pBase + 5] ?? 128);
        }
      } else {
        tok.writeBool(1, probs[pBase + 3] ?? 128);
        let cat: number;
        if (absV < 7) {
          cat = 0;
          tok.writeBool(0, probs[pBase + 6] ?? 128);
          tok.writeBool(0, probs[pBase + 7] ?? 128);
        } else if (absV < 11) {
          cat = 1;
          tok.writeBool(0, probs[pBase + 6] ?? 128);
          tok.writeBool(1, probs[pBase + 7] ?? 128);
        } else if (absV < 19) {
          cat = 2;
          tok.writeBool(1, probs[pBase + 6] ?? 128);
          tok.writeBool(0, probs[pBase + 8] ?? 128);
          tok.writeBool(0, probs[pBase + 9] ?? 128);
        } else if (absV < 35) {
          cat = 3;
          tok.writeBool(1, probs[pBase + 6] ?? 128);
          tok.writeBool(0, probs[pBase + 8] ?? 128);
          tok.writeBool(1, probs[pBase + 9] ?? 128);
        } else if (absV < 67) {
          cat = 4;
          tok.writeBool(1, probs[pBase + 6] ?? 128);
          tok.writeBool(1, probs[pBase + 8] ?? 128);
          tok.writeBool(0, probs[pBase + 10] ?? 128);
        } else {
          cat = 5;
          tok.writeBool(1, probs[pBase + 6] ?? 128);
          tok.writeBool(1, probs[pBase + 8] ?? 128);
          tok.writeBool(1, probs[pBase + 10] ?? 128);
        }
        const extra = absV - (CAT_BASE[cat] ?? 5);
        const cp = CAT_PROBS[cat];
        if (cp !== undefined) {
          for (let b = cp.length - 1; b >= 0; b--) {
            tok.writeBool((extra >>> b) & 1, cp[cp.length - 1 - b] ?? 128);
          }
        }
      }
    }
    tok.writeBool(v < 0 ? 1 : 0, 128);
  }
  if (lastNz < 15) {
    const band = COEFF_BANDS[lastNz + 1] ?? 7;
    const pBase = ((type * 8 + band) * 3 + ctx) * 11;
    tok.writeBool(0, probs[pBase] ?? 128);
  }
  return 1;
}

/** Convert one macroblock row of RGBA into padded Y (16×yStride) and U/V (8×uvStride). */
function rgbaRowToYuvMbRow(
  rgba: Uint8Array,
  width: number,
  height: number,
  mbY: number,
  ySrc: Uint8Array,
  uSrc: Uint8Array,
  vSrc: Uint8Array,
  yStride: number,
  uvStride: number,
): void {
  const yStart = mbY * 16;
  for (let r = 0; r < 16; r++) {
    const sy = yStart + r < height ? yStart + r : height - 1;
    const rowOff = sy * width * 4;
    const dstOff = r * yStride;
    for (let x = 0; x < yStride; x++) {
      const sx = x < width ? x : width - 1;
      const o = rowOff + sx * 4;
      const R = rgba[o] ?? 0;
      const G = rgba[o + 1] ?? 0;
      const B = rgba[o + 2] ?? 0;
      ySrc[dstOff + x] = ((16839 * R + 33059 * G + 6420 * B + 32768) >> 16) + 16;
    }
  }

  for (let r = 0; r < 8; r++) {
    const sy0 = yStart + r * 2 < height ? yStart + r * 2 : height - 1;
    const sy1 = yStart + r * 2 + 1 < height ? yStart + r * 2 + 1 : height - 1;
    const row0 = sy0 * width * 4;
    const row1 = sy1 * width * 4;
    const dstOff = r * uvStride;
    for (let cx = 0; cx < uvStride; cx++) {
      const sx0 = cx * 2 < width ? cx * 2 : width - 1;
      const sx1 = cx * 2 + 1 < width ? cx * 2 + 1 : width - 1;
      const o00 = row0 + sx0 * 4;
      const o01 = row0 + sx1 * 4;
      const o10 = row1 + sx0 * 4;
      const o11 = row1 + sx1 * 4;
      const R =
        ((rgba[o00] ?? 0) + (rgba[o01] ?? 0) + (rgba[o10] ?? 0) + (rgba[o11] ?? 0) + 2) >> 2;
      const G =
        ((rgba[o00 + 1] ?? 0) +
          (rgba[o01 + 1] ?? 0) +
          (rgba[o10 + 1] ?? 0) +
          (rgba[o11 + 1] ?? 0) +
          2) >>
        2;
      const B =
        ((rgba[o00 + 2] ?? 0) +
          (rgba[o01 + 2] ?? 0) +
          (rgba[o10 + 2] ?? 0) +
          (rgba[o11 + 2] ?? 0) +
          2) >>
        2;
      uSrc[dstOff + cx] = ((-9719 * R - 19081 * G + 28800 * B + 32768) >> 16) + 128;
      vSrc[dstOff + cx] = ((28800 * R - 24116 * G - 4684 * B + 32768) >> 16) + 128;
    }
  }
}

/** Encode a lossless `ALPH` chunk (VP8L-compressed green channel, or raw if smaller). */
export function encodeWebpAlphaChunk(image: PixelBuffer): Uint8Array {
  const { width, height, data } = image;
  const total = width * height;
  const greenRgba = new Uint8Array(total * 4);
  for (let i = 0; i < total; i++) {
    const o = i << 2;
    greenRgba[o + 1] = data[o + 3] ?? 255;
    greenRgba[o + 3] = 255;
  }
  const { payload: vp8l } = encodeVp8lPayload({ width, height, data: greenRgba });
  // Strip the 5-byte VP8L signature/dimensions header; prepend 1-byte ALPH header (compression=1).
  const bodyLen = vp8l.length - 5;
  if (bodyLen < total) {
    const alph = new Uint8Array(1 + bodyLen);
    alph[0] = 0x01; // VP8L compression, no filter, no preprocessing
    alph.set(vp8l.subarray(5), 1);
    return alph;
  }
  const raw = new Uint8Array(1 + total);
  raw[0] = 0x00; // uncompressed
  for (let i = 0; i < total; i++) {
    raw[1 + i] = data[(i << 2) + 3] ?? 255;
  }
  return raw;
}

/** Encode packed RGBA pixels into a raw `VP8 ` keyframe payload (plus optional `ALPH`). */
export function encodeVp8Payload(
  image: PixelBuffer,
  quality: WebpQuality = "balanced",
): { readonly vp8: Uint8Array; readonly alph: Uint8Array | undefined } {
  const { width, height, data } = image;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw webpRangeError("dimensions must be positive integers");
  }
  if (width > MAX_WEBP_SIDE || height > MAX_WEBP_SIDE) {
    throw webpRangeError(`WebP dimensions exceed ${MAX_WEBP_SIDE}`);
  }
  if (data.length < width * height * 4) {
    throw webpRangeError("RGBA buffer smaller than width * height * 4");
  }

  const qNum = resolveWebpQuality(quality);
  const yAcQi = clamp(Math.round(127 * (1 - qNum / 100)), 0, 127);
  const filterLevel = clamp(Math.round(yAcQi * 0.45), 0, 63);

  const yDcQ = DC_QLOOKUP[yAcQi] ?? 4;
  const yAcQ = AC_QLOOKUP[yAcQi] ?? 4;
  const y2DcQ = yDcQ * 2;
  const y2AcQ = Math.max(8, Math.trunc((yAcQ * 155) / 100));
  const uvDcQ = Math.min(132, yDcQ);
  const uvAcQ = yAcQ;

  // Detect alpha in one pass
  let hasAlpha = false;
  for (let i = 3; i < width * height * 4; i += 4) {
    if (data[i] !== 255) {
      hasAlpha = true;
      break;
    }
  }

  const mbCols = (width + 15) >> 4;
  const mbRows = (height + 15) >> 4;
  const yStride = mbCols * 16;
  const uvStride = mbCols * 8;

  const p0 = new BoolEncoder(Math.max(1024, mbCols * mbRows * 2));
  const tok = new BoolEncoder(Math.max(4096, mbCols * mbRows * 32));

  // Partition 0 header (RFC 6386 Section 9)
  p0.writeLiteral(0, 1); // colorSpace = 0 (YCbCr)
  p0.writeLiteral(0, 1); // clampingType = 0
  p0.writeLiteral(0, 1); // segEnabled = 0
  p0.writeLiteral(0, 1); // filterType = 0 (normal)
  p0.writeLiteral(filterLevel, 6);
  p0.writeLiteral(0, 3); // sharpness = 0
  p0.writeLiteral(0, 1); // modeRefDeltaEnabled = 0
  p0.writeLiteral(0, 2); // log2(numPartitions) = 0 (1 token partition)
  p0.writeLiteral(yAcQi, 7);
  p0.writeLiteral(0, 1); // yDcDelta = 0
  p0.writeLiteral(0, 1); // y2DcDelta = 0
  p0.writeLiteral(0, 1); // y2AcDelta = 0
  p0.writeLiteral(0, 1); // uvDcDelta = 0
  p0.writeLiteral(0, 1); // uvAcDelta = 0
  p0.writeLiteral(0, 1); // refreshEntropyProbs = 0
  // No coefficient probability updates (1056 zero bits with COEFF_UPDATE_PROBS)
  for (let i = 0; i < 1056; i++) {
    p0.writeBool(0, COEFF_UPDATE_PROBS[i] ?? 255);
  }
  p0.writeLiteral(0, 1); // mbNoSkipCoeff = 0

  // Single-row YUV source + reconstruction scratch buffers
  const ySrc = new Uint8Array(16 * yStride);
  const uSrc = new Uint8Array(8 * uvStride);
  const vSrc = new Uint8Array(8 * uvStride);
  const yTop = new Uint8Array(yStride);
  const uTop = new Uint8Array(uvStride);
  const vTop = new Uint8Array(uvStride);
  const yRec = new Uint8Array(16 * 16);
  const uRec = new Uint8Array(8 * 8);
  const vRec = new Uint8Array(8 * 8);
  const yLeft = new Uint8Array(16);
  const uLeft = new Uint8Array(8);
  const vLeft = new Uint8Array(8);
  const candPred16 = new Uint8Array(256);
  const bestPred16 = new Uint8Array(256);
  const candPredU = new Uint8Array(64);
  const candPredV = new Uint8Array(64);
  const bestPredU = new Uint8Array(64);
  const bestPredV = new Uint8Array(64);

  const aboveNzY2 = new Uint8Array(mbCols);
  const aboveNzY = new Uint8Array(mbCols * 4);
  const aboveNzU = new Uint8Array(mbCols * 2);
  const aboveNzV = new Uint8Array(mbCols * 2);
  const leftNzY = new Uint8Array(4);
  const leftNzU = new Uint8Array(2);
  const leftNzV = new Uint8Array(2);

  const yBlockRaw = new Int32Array(16 * 16);
  const yDcRaw = new Int32Array(16);
  const y2Raw = new Int32Array(16);
  const y2Q = new Int32Array(16);
  const y2Deq = new Int32Array(16);
  const y2Rec = new Int32Array(16);
  const blkRaw = new Int32Array(16);
  const blkQ = new Int32Array(16);
  const blkDeq = new Int32Array(16);
  const dctTmp = new Int32Array(16);

  for (let mbY = 0; mbY < mbRows; mbY++) {
    rgbaRowToYuvMbRow(data, width, height, mbY, ySrc, uSrc, vSrc, yStride, uvStride);
    let leftNzY2 = 0;
    leftNzY.fill(0);
    leftNzU.fill(0);
    leftNzV.fill(0);

    const curTopY = mbY > 0 ? yTop : undefined;
    const curTopU = mbY > 0 ? uTop : undefined;
    const curTopV = mbY > 0 ? vTop : undefined;

    for (let mbX = 0; mbX < mbCols; mbX++) {
      const topLeftY = mbY === 0 ? 127 : mbX === 0 ? 129 : (yTop[mbX * 16 - 1] ?? 127);
      const topLeftU = mbY === 0 ? 127 : mbX === 0 ? 129 : (uTop[mbX * 8 - 1] ?? 127);
      const topLeftV = mbY === 0 ? 127 : mbX === 0 ? 129 : (vTop[mbX * 8 - 1] ?? 127);

      const curLeftY = mbX > 0 ? yLeft : undefined;
      const curLeftU = mbX > 0 ? uLeft : undefined;
      const curLeftV = mbX > 0 ? vLeft : undefined;

      const yMode = chooseIntraMode(
        ySrc,
        yStride,
        mbX * 16,
        16,
        mbX,
        mbY,
        curTopY,
        curLeftY,
        topLeftY,
        candPred16,
        bestPred16,
      );
      const uvMode = chooseUvIntraMode(
        uSrc,
        vSrc,
        uvStride,
        mbX * 8,
        mbX,
        mbY,
        curTopU,
        curLeftU,
        topLeftU,
        curTopV,
        curLeftV,
        topLeftV,
        candPredU,
        candPredV,
        bestPredU,
        bestPredV,
      );

      writeYMode(p0, yMode);
      writeUvMode(p0, uvMode);

      // Forward DCT all 16 Y 4×4 blocks and collect their DCs into yDcRaw
      for (let r = 0; r < 4; r++) {
        for (let c = 0; c < 4; c++) {
          const bIdx = r * 4 + c;
          fdct4x4(
            ySrc,
            yStride,
            r * 4 * yStride + mbX * 16 + c * 4,
            bestPred16,
            16,
            r * 4 * 16 + c * 4,
            blkRaw,
            dctTmp,
          );
          yDcRaw[bIdx] = blkRaw[0] ?? 0;
          yBlockRaw.set(blkRaw, bIdx * 16);
        }
      }

      // Y2 block (WHT of 16 Y DCs)
      fwht4x4(yDcRaw, y2Raw, dctTmp);
      const y2Nz = quantizeBlock(y2Raw, 0, y2DcQ, y2AcQ, y2Q, y2Deq);
      const y2Ctx = (aboveNzY2[mbX] ?? 0) + leftNzY2;
      encodeCoeffs(tok, DEFAULT_COEFF_PROBS, 1, 0, y2Ctx, y2Q);
      aboveNzY2[mbX] = y2Nz;
      leftNzY2 = y2Nz;
      if (y2Nz !== 0) {
        iwht4x4(y2Deq, y2Rec, dctTmp);
      } else {
        y2Rec.fill(0);
      }

      // 16 Y blocks (AC only, DC comes from y2Rec)
      for (let r = 0; r < 4; r++) {
        let lNz = leftNzY[r] ?? 0;
        for (let c = 0; c < 4; c++) {
          const bIdx = r * 4 + c;
          const bOff = bIdx * 16;
          for (let k = 0; k < 16; k++) {
            blkRaw[k] = yBlockRaw[bOff + k] ?? 0;
          }
          const nz = quantizeBlock(blkRaw, 1, yDcQ, yAcQ, blkQ, blkDeq);
          const aIdx = mbX * 4 + c;
          encodeCoeffs(tok, DEFAULT_COEFF_PROBS, 0, 1, (aboveNzY[aIdx] ?? 0) + lNz, blkQ);
          aboveNzY[aIdx] = nz;
          lNz = nz;

          const dc = y2Rec[bIdx] ?? 0;
          const predOff = r * 4 * 16 + c * 4;
          if (nz !== 0 || dc !== 0) {
            blkDeq[0] = dc;
            idct4x4Add(blkDeq, bestPred16, 16, predOff, yRec, 16, predOff, dctTmp);
          } else {
            for (let y = 0; y < 4; y++) {
              const row = predOff + y * 16;
              yRec[row] = bestPred16[row] ?? 0;
              yRec[row + 1] = bestPred16[row + 1] ?? 0;
              yRec[row + 2] = bestPred16[row + 2] ?? 0;
              yRec[row + 3] = bestPred16[row + 3] ?? 0;
            }
          }
        }
        leftNzY[r] = lNz;
      }

      // U blocks (2×2)
      for (let r = 0; r < 2; r++) {
        let lNz = leftNzU[r] ?? 0;
        for (let c = 0; c < 2; c++) {
          const predOff = r * 4 * 8 + c * 4;
          fdct4x4(
            uSrc,
            uvStride,
            r * 4 * uvStride + mbX * 8 + c * 4,
            bestPredU,
            8,
            predOff,
            blkRaw,
            dctTmp,
          );
          const nz = quantizeBlock(blkRaw, 0, uvDcQ, uvAcQ, blkQ, blkDeq);
          const aIdx = mbX * 2 + c;
          encodeCoeffs(tok, DEFAULT_COEFF_PROBS, 2, 0, (aboveNzU[aIdx] ?? 0) + lNz, blkQ);
          aboveNzU[aIdx] = nz;
          lNz = nz;
          if (nz !== 0) {
            idct4x4Add(blkDeq, bestPredU, 8, predOff, uRec, 8, predOff, dctTmp);
          } else {
            for (let y = 0; y < 4; y++) {
              const row = predOff + y * 8;
              uRec[row] = bestPredU[row] ?? 0;
              uRec[row + 1] = bestPredU[row + 1] ?? 0;
              uRec[row + 2] = bestPredU[row + 2] ?? 0;
              uRec[row + 3] = bestPredU[row + 3] ?? 0;
            }
          }
        }
        leftNzU[r] = lNz;
      }

      // V blocks (2×2) using the same uvMode
      for (let r = 0; r < 2; r++) {
        let lNz = leftNzV[r] ?? 0;
        for (let c = 0; c < 2; c++) {
          const predOff = r * 4 * 8 + c * 4;
          fdct4x4(
            vSrc,
            uvStride,
            r * 4 * uvStride + mbX * 8 + c * 4,
            bestPredV,
            8,
            predOff,
            blkRaw,
            dctTmp,
          );
          const nz = quantizeBlock(blkRaw, 0, uvDcQ, uvAcQ, blkQ, blkDeq);
          const aIdx = mbX * 2 + c;
          encodeCoeffs(tok, DEFAULT_COEFF_PROBS, 2, 0, (aboveNzV[aIdx] ?? 0) + lNz, blkQ);
          aboveNzV[aIdx] = nz;
          lNz = nz;
          if (nz !== 0) {
            idct4x4Add(blkDeq, bestPredV, 8, predOff, vRec, 8, predOff, dctTmp);
          } else {
            for (let y = 0; y < 4; y++) {
              const row = predOff + y * 8;
              vRec[row] = bestPredV[row] ?? 0;
              vRec[row + 1] = bestPredV[row + 1] ?? 0;
              vRec[row + 2] = bestPredV[row + 2] ?? 0;
              vRec[row + 3] = bestPredV[row + 3] ?? 0;
            }
          }
        }
        leftNzV[r] = lNz;
      }

      // Update left columns for next macroblock and bottom row for next macroblock row
      for (let r = 0; r < 16; r++) {
        yLeft[r] = yRec[r * 16 + 15] ?? 129;
      }
      for (let r = 0; r < 8; r++) {
        uLeft[r] = uRec[r * 8 + 7] ?? 129;
        vLeft[r] = vRec[r * 8 + 7] ?? 129;
      }
      // Save bottom rows into yTop/uTop/vTop *after* we've finished reading topLeft for mbX+1:
      // Note: mbX+1 reads yTop[mbX*16 + 15] as its topLeft! So write to ySrc[15*yStride..] first
      // and copy at end of macroblock row (Wait: ySrc row 15 is no longer needed after mbX!).
      ySrc.set(yRec.subarray(15 * 16, 16 * 16), 15 * yStride + mbX * 16);
      uSrc.set(uRec.subarray(7 * 8, 8 * 8), 7 * uvStride + mbX * 8);
      vSrc.set(vRec.subarray(7 * 8, 8 * 8), 7 * uvStride + mbX * 8);
    }

    yTop.set(ySrc.subarray(15 * yStride, 16 * yStride));
    uTop.set(uSrc.subarray(7 * uvStride, 8 * uvStride));
    vTop.set(vSrc.subarray(7 * uvStride, 8 * uvStride));
  }

  const part0Bytes = p0.finish();
  const part1Bytes = tok.finish();
  if (part0Bytes.length > 0x7ffff) {
    throw webpRangeError("VP8 partition 0 exceeds 19-bit frame header limit");
  }

  const vp8 = new Uint8Array(10 + part0Bytes.length + part1Bytes.length);
  // 3-byte frame tag: keyframe=0, version=0, show_frame=1, first_part_size=part0Bytes.length
  const tag = (1 << 4) | (part0Bytes.length << 5);
  vp8[0] = tag & 0xff;
  vp8[1] = (tag >>> 8) & 0xff;
  vp8[2] = (tag >>> 16) & 0xff;
  // Start code
  vp8[3] = 0x9d;
  vp8[4] = 0x01;
  vp8[5] = 0x2a;
  // Width & height (14-bit LE, scale=0)
  vp8[6] = width & 0xff;
  vp8[7] = (width >>> 8) & 0x3f;
  vp8[8] = height & 0xff;
  vp8[9] = (height >>> 8) & 0x3f;
  vp8.set(part0Bytes, 10);
  vp8.set(part1Bytes, 10 + part0Bytes.length);

  const alph = hasAlpha ? encodeWebpAlphaChunk(image) : undefined;
  return { vp8, alph };
}

/** Wrap raw `VP8 ` (+ optional `ALPH` + optional metadata) into a RIFF/WEBP container. */
export function wrapVp8Container(
  width: number,
  height: number,
  vp8: Uint8Array,
  alph: Uint8Array | undefined,
  metadata?: ImageMetadata,
): Uint8Array {
  const icc = metadata?.icc !== undefined && metadata.icc.length > 0 ? metadata.icc : undefined;
  const exif = metadata?.exif !== undefined && metadata.exif.length > 0 ? metadata.exif : undefined;
  const xmp = metadata?.xmp !== undefined && metadata.xmp.length > 0 ? metadata.xmp : undefined;
  const hasAlpha = alph !== undefined;
  if (!hasAlpha && icc === undefined && exif === undefined && xmp === undefined) {
    return writeWebpChunks([{ fourcc: "VP8 ", data: vp8 }]);
  }
  const chunks: WebpChunk[] = [
    {
      fourcc: "VP8X",
      data: buildVp8x(width, height, {
        icc: icc !== undefined,
        alpha: hasAlpha,
        exif: exif !== undefined,
        xmp: xmp !== undefined,
      }),
    },
  ];
  if (icc !== undefined) {
    chunks.push({ fourcc: "ICCP", data: icc });
  }
  if (alph !== undefined) {
    chunks.push({ fourcc: "ALPH", data: alph });
  }
  chunks.push({ fourcc: "VP8 ", data: vp8 });
  if (exif !== undefined) {
    chunks.push({ fourcc: "EXIF", data: exif });
  }
  if (xmp !== undefined) {
    chunks.push({ fourcc: "XMP ", data: xmp });
  }
  return writeWebpChunks(chunks);
}
