import { checkDimensions } from "../limits.ts";
import { webpError } from "./riff.ts";
import {
  AC_QLOOKUP,
  CAT_BASE,
  CAT_PROBS,
  COEFF_BANDS,
  COEFF_UPDATE_PROBS,
  DC_QLOOKUP,
  DEFAULT_COEFF_PROBS,
  KF_BMODE_PROBS,
  KF_UVMODE_PROBS,
  KF_YMODE_PROBS,
  ZIGZAG4,
} from "./vp8_tables.ts";

const DC_PRED = 0;
const V_PRED = 1;
const H_PRED = 2;
const TM_PRED = 3;
const B_PRED = 4;

const COSPI8SQRT2MINUS1 = 20091;
const SINPI8SQRT2 = 35468;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function clamp255(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

function clamp128(v: number): number {
  return v < -128 ? -128 : v > 127 ? 127 : v;
}

/** RFC 6386 Section 7.3 boolean arithmetic entropy decoder. */
class BoolDecoder {
  private readonly data: Uint8Array;
  private pos: number;
  private readonly end: number;
  private range = 255;
  private value = 0;
  private bitCount = 0;
  private overrunBytes = 0;

  constructor(data: Uint8Array, start: number, end: number) {
    this.data = data;
    this.pos = start;
    this.end = end;
    const b0 = this.pos < this.end ? (data[this.pos++] ?? 0) : 0;
    const b1 = this.pos < this.end ? (data[this.pos++] ?? 0) : 0;
    this.value = (b0 << 8) | b1;
  }

  readBool(prob: number): number {
    const split = 1 + (((this.range - 1) * prob) >>> 8);
    const bigSplit = split << 8;
    let bit = 0;
    if (this.value >= bigSplit) {
      this.range -= split;
      this.value -= bigSplit;
      bit = 1;
    } else {
      this.range = split;
    }
    while (this.range < 128) {
      this.range <<= 1;
      this.value <<= 1;
      this.bitCount += 1;
      if (this.bitCount === 8) {
        this.bitCount = 0;
        if (this.pos < this.end) {
          this.value |= this.data[this.pos++] ?? 0;
        } else {
          this.overrunBytes += 1;
          if (this.overrunBytes > 8) {
            throw webpError("truncated VP8 bitstream");
          }
        }
      }
    }
    return bit;
  }

  readLiteral(n: number): number {
    let v = 0;
    for (let i = 0; i < n; i++) {
      v = (v << 1) | this.readBool(128);
    }
    return v;
  }

  readSigned(n: number): number {
    const v = this.readLiteral(n);
    return this.readBool(128) === 1 ? -v : v;
  }
}

/** RFC 6386 Section 14.3: 4×4 inverse Walsh-Hadamard transform (Y2 DC block). */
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

/** RFC 6386 Section 14.4: 4×4 integer IDCT, adding residual into `plane`. */
function idct4x4Add(
  inp: Int32Array,
  plane: Uint8Array,
  stride: number,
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
    const t1 = (i4 * SINPI8SQRT2) >> 16;
    const t2 = i12 + ((i12 * COSPI8SQRT2MINUS1) >> 16);
    const c1 = t1 - t2;
    const t3 = i4 + ((i4 * COSPI8SQRT2MINUS1) >> 16);
    const t4 = (i12 * SINPI8SQRT2) >> 16;
    const d1 = t3 + t4;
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
    const row = dstOff + i * stride;
    plane[row] = clamp255((plane[row] ?? 0) + ((a1 + d1 + 4) >> 3));
    plane[row + 1] = clamp255((plane[row + 1] ?? 0) + ((b1 + c1 + 4) >> 3));
    plane[row + 2] = clamp255((plane[row + 2] ?? 0) + ((b1 - c1 + 4) >> 3));
    plane[row + 3] = clamp255((plane[row + 3] ?? 0) + ((a1 - d1 + 4) >> 3));
  }
}

function decodeCoeffs(
  bd: BoolDecoder,
  probs: Uint8Array,
  type: number,
  startIdx: number,
  initCtx: number,
  dcQ: number,
  acQ: number,
  block: Int32Array,
): number {
  block.fill(0);
  let ctx = initCtx;
  let hasEob = true;
  let nonZero = 0;

  for (let i = startIdx; i < 16; i++) {
    const band = COEFF_BANDS[i] ?? 7;
    const pBase = ((type * 8 + band) * 3 + ctx) * 11;
    if (hasEob && bd.readBool(probs[pBase] ?? 128) === 0) {
      break;
    }
    if (bd.readBool(probs[pBase + 1] ?? 128) === 0) {
      ctx = 0;
      hasEob = false;
      continue;
    }
    hasEob = true;
    let val: number;
    if (bd.readBool(probs[pBase + 2] ?? 128) === 0) {
      val = 1;
      ctx = 1;
    } else {
      ctx = 2;
      if (bd.readBool(probs[pBase + 3] ?? 128) === 0) {
        if (bd.readBool(probs[pBase + 4] ?? 128) === 0) {
          val = 2;
        } else {
          val = bd.readBool(probs[pBase + 5] ?? 128) === 0 ? 3 : 4;
        }
      } else {
        let cat: number;
        if (bd.readBool(probs[pBase + 6] ?? 128) === 0) {
          cat = bd.readBool(probs[pBase + 7] ?? 128) === 0 ? 0 : 1;
        } else if (bd.readBool(probs[pBase + 8] ?? 128) === 0) {
          cat = bd.readBool(probs[pBase + 9] ?? 128) === 0 ? 2 : 3;
        } else {
          cat = bd.readBool(probs[pBase + 10] ?? 128) === 0 ? 4 : 5;
        }
        const cp = CAT_PROBS[cat];
        let extra = 0;
        if (cp !== undefined) {
          for (let b = 0; b < cp.length; b++) {
            extra = (extra << 1) | bd.readBool(cp[b] ?? 128);
          }
        }
        val = (CAT_BASE[cat] ?? 5) + extra;
      }
    }
    if (bd.readBool(128) === 1) {
      val = -val;
    }
    block[ZIGZAG4[i] ?? 0] = val * (i === 0 ? dcQ : acQ);
    nonZero = 1;
  }
  return nonZero;
}

function readYMode(bd: BoolDecoder): number {
  if (bd.readBool(KF_YMODE_PROBS[0] ?? 145) === 0) {
    return B_PRED;
  }
  if (bd.readBool(KF_YMODE_PROBS[1] ?? 156) === 0) {
    return bd.readBool(KF_YMODE_PROBS[2] ?? 163) === 0 ? DC_PRED : V_PRED;
  }
  return bd.readBool(KF_YMODE_PROBS[3] ?? 128) === 0 ? H_PRED : TM_PRED;
}

function readUvMode(bd: BoolDecoder): number {
  if (bd.readBool(KF_UVMODE_PROBS[0] ?? 142) === 0) {
    return DC_PRED;
  }
  if (bd.readBool(KF_UVMODE_PROBS[1] ?? 114) === 0) {
    return V_PRED;
  }
  return bd.readBool(KF_UVMODE_PROBS[2] ?? 183) === 0 ? H_PRED : TM_PRED;
}

function readBMode(bd: BoolDecoder, aboveMode: number, leftMode: number): number {
  const o = (aboveMode * 10 + leftMode) * 9;
  if (bd.readBool(KF_BMODE_PROBS[o] ?? 128) === 0) {
    return 0; // B_DC_PRED
  }
  if (bd.readBool(KF_BMODE_PROBS[o + 1] ?? 128) === 0) {
    return 1; // B_TM_PRED
  }
  if (bd.readBool(KF_BMODE_PROBS[o + 2] ?? 128) === 0) {
    return 2; // B_VE_PRED
  }
  if (bd.readBool(KF_BMODE_PROBS[o + 3] ?? 128) === 0) {
    if (bd.readBool(KF_BMODE_PROBS[o + 4] ?? 128) === 0) {
      return 3; // B_HE_PRED
    }
    return bd.readBool(KF_BMODE_PROBS[o + 5] ?? 128) === 0 ? 5 : 6; // B_RD_PRED / B_VR_PRED
  }
  if (bd.readBool(KF_BMODE_PROBS[o + 6] ?? 128) === 0) {
    return 4; // B_LD_PRED
  }
  if (bd.readBool(KF_BMODE_PROBS[o + 7] ?? 128) === 0) {
    return 7; // B_VL_PRED
  }
  return bd.readBool(KF_BMODE_PROBS[o + 8] ?? 128) === 0 ? 8 : 9; // B_HD_PRED / B_HU_PRED
}

function predictBlock(
  plane: Uint8Array,
  stride: number,
  x0: number,
  y0: number,
  size: number,
  mode: number,
  topRow: Uint8Array | undefined,
): void {
  const hasTop = topRow !== undefined;
  const hasLeft = x0 > 0;
  const base = y0 * stride + x0;

  if (mode === DC_PRED) {
    let dc = 128;
    if (hasTop || hasLeft) {
      let sum = 0;
      let shift = size === 16 ? 4 : 3;
      if (topRow !== undefined) {
        for (let x = 0; x < size; x++) {
          sum += topRow[x0 + x] ?? 127;
        }
      }
      if (hasLeft) {
        for (let y = 0; y < size; y++) {
          sum += plane[base + y * stride - 1] ?? 129;
        }
      }
      if (hasTop && hasLeft) {
        shift += 1;
      }
      dc = (sum + (1 << (shift - 1))) >>> shift;
    }
    for (let y = 0; y < size; y++) {
      plane.fill(dc, base + y * stride, base + y * stride + size);
    }
    return;
  }
  if (mode === V_PRED) {
    for (let y = 0; y < size; y++) {
      const row = base + y * stride;
      if (topRow !== undefined) {
        plane.set(topRow.subarray(x0, x0 + size), row);
      } else {
        plane.fill(127, row, row + size);
      }
    }
    return;
  }
  if (mode === H_PRED) {
    for (let y = 0; y < size; y++) {
      const row = base + y * stride;
      const lv = hasLeft ? (plane[row - 1] ?? 129) : 129;
      plane.fill(lv, row, row + size);
    }
    return;
  }
  // TM_PRED
  const tl = topRow !== undefined && hasLeft ? (topRow[x0 - 1] ?? 127) : hasTop ? 129 : 127;
  for (let y = 0; y < size; y++) {
    const row = base + y * stride;
    const lv = hasLeft ? (plane[row - 1] ?? 129) : 129;
    const diff = lv - tl;
    for (let x = 0; x < size; x++) {
      const tv = topRow !== undefined ? (topRow[x0 + x] ?? 127) : 127;
      plane[row + x] = clamp255(tv + diff);
    }
  }
}

function avg2(a: number, b: number): number {
  return (a + b + 1) >> 1;
}

function avg3(a: number, b: number, c: number): number {
  return (a + 2 * b + c + 2) >> 2;
}

/** RFC 6386 Section 12.3: all 10 4×4 B_PRED intra prediction modes. */
function predictSubblock4x4(
  yPlane: Uint8Array,
  stride: number,
  mbX: number,
  localYBase: number,
  mbCols: number,
  sbX: number,
  sbY: number,
  mode: number,
  topRow: Uint8Array | undefined,
): void {
  const x0 = mbX * 16 + sbX * 4;
  const y0 = localYBase + sbY * 4;
  const base = y0 * stride + x0;
  const hasTop = sbY > 0 || topRow !== undefined;
  const hasLeft = x0 > 0;

  // Build A[0..7] (top + top-right), L[0..3] (left), and P (top-left).
  let a0: number;
  let a1: number;
  let a2: number;
  let a3: number;
  let p: number;
  if (sbY === 0) {
    if (topRow !== undefined) {
      a0 = topRow[x0] ?? 127;
      a1 = topRow[x0 + 1] ?? 127;
      a2 = topRow[x0 + 2] ?? 127;
      a3 = topRow[x0 + 3] ?? 127;
      p = hasLeft ? (topRow[x0 - 1] ?? 127) : 129;
    } else {
      a0 = 127;
      a1 = 127;
      a2 = 127;
      a3 = 127;
      p = 127;
    }
  } else {
    a0 = yPlane[base - stride] ?? 127;
    a1 = yPlane[base - stride + 1] ?? 127;
    a2 = yPlane[base - stride + 2] ?? 127;
    a3 = yPlane[base - stride + 3] ?? 127;
    p = hasLeft ? (yPlane[base - stride - 1] ?? 127) : 129;
  }

  let a4 = a3;
  let a5 = a3;
  let a6 = a3;
  let a7 = a3;
  if (sbY === 0) {
    if (topRow !== undefined && !(sbX === 3 && mbX === mbCols - 1)) {
      a4 = topRow[x0 + 4] ?? a3;
      a5 = topRow[x0 + 5] ?? a3;
      a6 = topRow[x0 + 6] ?? a3;
      a7 = topRow[x0 + 7] ?? a3;
    } else if (!hasTop) {
      a4 = 127;
      a5 = 127;
      a6 = 127;
      a7 = 127;
    }
  } else if (sbX < 3) {
    a4 = yPlane[base - stride + 4] ?? a3;
    a5 = yPlane[base - stride + 5] ?? a3;
    a6 = yPlane[base - stride + 6] ?? a3;
    a7 = yPlane[base - stride + 7] ?? a3;
  } else {
    // sbX === 3 && sbY > 0: top-right comes from row above the macroblock!
    if (topRow === undefined) {
      a4 = 127;
      a5 = 127;
      a6 = 127;
      a7 = 127;
    } else if (mbX < mbCols - 1) {
      const trOff = mbX * 16 + 16;
      a4 = topRow[trOff] ?? 127;
      a5 = topRow[trOff + 1] ?? 127;
      a6 = topRow[trOff + 2] ?? 127;
      a7 = topRow[trOff + 3] ?? 127;
    } else {
      const trEdge = topRow[mbX * 16 + 15] ?? 127;
      a4 = trEdge;
      a5 = trEdge;
      a6 = trEdge;
      a7 = trEdge;
    }
  }

  const l0 = hasLeft ? (yPlane[base - 1] ?? 129) : 129;
  const l1 = hasLeft ? (yPlane[base + stride - 1] ?? 129) : 129;
  const l2 = hasLeft ? (yPlane[base + 2 * stride - 1] ?? 129) : 129;
  const l3 = hasLeft ? (yPlane[base + 3 * stride - 1] ?? 129) : 129;

  const set = (r: number, c0: number, c1: number, c2: number, c3: number): void => {
    const o = base + r * stride;
    yPlane[o] = c0;
    yPlane[o + 1] = c1;
    yPlane[o + 2] = c2;
    yPlane[o + 3] = c3;
  };

  switch (mode) {
    case 0: {
      // B_DC_PRED
      const v = (a0 + a1 + a2 + a3 + l0 + l1 + l2 + l3 + 4) >> 3;
      set(0, v, v, v, v);
      set(1, v, v, v, v);
      set(2, v, v, v, v);
      set(3, v, v, v, v);
      return;
    }
    case 1: {
      // B_TM_PRED
      set(
        0,
        clamp255(a0 + l0 - p),
        clamp255(a1 + l0 - p),
        clamp255(a2 + l0 - p),
        clamp255(a3 + l0 - p),
      );
      set(
        1,
        clamp255(a0 + l1 - p),
        clamp255(a1 + l1 - p),
        clamp255(a2 + l1 - p),
        clamp255(a3 + l1 - p),
      );
      set(
        2,
        clamp255(a0 + l2 - p),
        clamp255(a1 + l2 - p),
        clamp255(a2 + l2 - p),
        clamp255(a3 + l2 - p),
      );
      set(
        3,
        clamp255(a0 + l3 - p),
        clamp255(a1 + l3 - p),
        clamp255(a2 + l3 - p),
        clamp255(a3 + l3 - p),
      );
      return;
    }
    case 2: {
      // B_VE_PRED
      const v0 = avg3(p, a0, a1);
      const v1 = avg3(a0, a1, a2);
      const v2 = avg3(a1, a2, a3);
      const v3 = avg3(a2, a3, a4);
      set(0, v0, v1, v2, v3);
      set(1, v0, v1, v2, v3);
      set(2, v0, v1, v2, v3);
      set(3, v0, v1, v2, v3);
      return;
    }
    case 3: {
      // B_HE_PRED
      const h0 = avg3(p, l0, l1);
      const h1 = avg3(l0, l1, l2);
      const h2 = avg3(l1, l2, l3);
      const h3 = avg3(l2, l3, l3);
      set(0, h0, h0, h0, h0);
      set(1, h1, h1, h1, h1);
      set(2, h2, h2, h2, h2);
      set(3, h3, h3, h3, h3);
      return;
    }
    case 4: {
      // B_LD_PRED
      const d0 = avg3(a0, a1, a2);
      const d1 = avg3(a1, a2, a3);
      const d2 = avg3(a2, a3, a4);
      const d3 = avg3(a3, a4, a5);
      const d4 = avg3(a4, a5, a6);
      const d5 = avg3(a5, a6, a7);
      const d6 = avg3(a6, a7, a7);
      set(0, d0, d1, d2, d3);
      set(1, d1, d2, d3, d4);
      set(2, d2, d3, d4, d5);
      set(3, d3, d4, d5, d6);
      return;
    }
    case 5: {
      // B_RD_PRED
      const d0 = avg3(l3, l2, l1);
      const d1 = avg3(l2, l1, l0);
      const d2 = avg3(l1, l0, p);
      const d3 = avg3(l0, p, a0);
      const d4 = avg3(p, a0, a1);
      const d5 = avg3(a0, a1, a2);
      const d6 = avg3(a1, a2, a3);
      set(0, d3, d4, d5, d6);
      set(1, d2, d3, d4, d5);
      set(2, d1, d2, d3, d4);
      set(3, d0, d1, d2, d3);
      return;
    }
    case 6: {
      // B_VR_PRED
      const v0 = avg2(p, a0);
      const v1 = avg2(a0, a1);
      const v2 = avg2(a1, a2);
      const v3 = avg2(a2, a3);
      const w0 = avg3(l0, p, a0);
      const w1 = avg3(p, a0, a1);
      const w2 = avg3(a0, a1, a2);
      const w3 = avg3(a1, a2, a3);
      const x1 = avg3(l1, l0, p);
      const x2 = avg3(l2, l1, l0);
      set(0, v0, v1, v2, v3);
      set(1, w0, w1, w2, w3);
      set(2, x1, v0, v1, v2);
      set(3, x2, w0, w1, w2);
      return;
    }
    case 7: {
      // B_VL_PRED
      const v0 = avg2(a0, a1);
      const v1 = avg2(a1, a2);
      const v2 = avg2(a2, a3);
      const v3 = avg2(a3, a4);
      const w0 = avg3(a0, a1, a2);
      const w1 = avg3(a1, a2, a3);
      const w2 = avg3(a2, a3, a4);
      const w3 = avg3(a3, a4, a5);
      const w4 = avg3(a4, a5, a6);
      const w5 = avg3(a5, a6, a7);
      set(0, v0, v1, v2, v3);
      set(1, w0, w1, w2, w3);
      set(2, v1, v2, v3, w4);
      set(3, w1, w2, w3, w5);
      return;
    }
    case 8: {
      // B_HD_PRED
      const e0 = avg2(p, l0);
      const e1 = avg3(l0, p, a0);
      const e2 = avg3(p, a0, a1);
      const e3 = avg3(a0, a1, a2);
      const f0 = avg2(l0, l1);
      const f1 = avg3(l1, l0, p);
      const g0 = avg2(l1, l2);
      const g1 = avg3(l2, l1, l0);
      const h0 = avg2(l2, l3);
      const h1 = avg3(l3, l2, l1);
      set(0, e0, e1, e2, e3);
      set(1, f0, f1, e0, e1);
      set(2, g0, g1, f0, f1);
      set(3, h0, h1, g0, g1);
      return;
    }
    default: {
      // B_HU_PRED (9)
      const h0 = avg2(l0, l1);
      const h1 = avg3(l0, l1, l2);
      const h2 = avg2(l1, l2);
      const h3 = avg3(l1, l2, l3);
      const h4 = avg2(l2, l3);
      const h5 = avg3(l2, l3, l3);
      set(0, h0, h1, h2, h3);
      set(1, h2, h3, h4, h5);
      set(2, h4, h5, l3, l3);
      set(3, l3, l3, l3, l3);
    }
  }
}

function commonAdjust(
  buf: Uint8Array,
  p1i: number,
  p0i: number,
  q0i: number,
  q1i: number,
  useOuterTaps: boolean,
): number {
  const p1 = (buf[p1i] ?? 0) - 128;
  const p0 = (buf[p0i] ?? 0) - 128;
  const q0 = (buf[q0i] ?? 0) - 128;
  const q1 = (buf[q1i] ?? 0) - 128;
  const a = clamp128((useOuterTaps ? clamp128(p1 - q1) : 0) + 3 * (q0 - p0));
  const b = clamp128(a + 3) >> 3;
  const c = clamp128(a + 4) >> 3;
  buf[q0i] = clamp128(q0 - c) + 128;
  buf[p0i] = clamp128(p0 + b) + 128;
  return c;
}

function filterNormalEdge(
  buf: Uint8Array,
  off: number,
  step: number,
  pitch: number,
  count: number,
  flimit: number,
  ilim: number,
  hevThresh: number,
  isMbEdge: boolean,
): void {
  for (let i = 0; i < count; i++) {
    const o = off + i * pitch;
    const p3 = buf[o - 4 * step] ?? 0;
    const p2 = buf[o - 3 * step] ?? 0;
    const p1 = buf[o - 2 * step] ?? 0;
    const p0 = buf[o - step] ?? 0;
    const q0 = buf[o] ?? 0;
    const q1 = buf[o + step] ?? 0;
    const q2 = buf[o + 2 * step] ?? 0;
    const q3 = buf[o + 3 * step] ?? 0;

    if (
      Math.abs(p0 - q0) * 2 + (Math.abs(p1 - q1) >> 1) > flimit ||
      Math.abs(p3 - p2) > ilim ||
      Math.abs(p2 - p1) > ilim ||
      Math.abs(p1 - p0) > ilim ||
      Math.abs(q3 - q2) > ilim ||
      Math.abs(q2 - q1) > ilim ||
      Math.abs(q1 - q0) > ilim
    ) {
      continue;
    }

    const hev = Math.abs(p1 - p0) > hevThresh || Math.abs(q1 - q0) > hevThresh;
    if (isMbEdge && !hev) {
      const w = clamp128(clamp128(p1 - q1) + 3 * (q0 - p0));
      let a = (27 * w + 63) >> 7;
      buf[o] = clamp128(q0 - 128 - a) + 128;
      buf[o - step] = clamp128(p0 - 128 + a) + 128;
      a = (18 * w + 63) >> 7;
      buf[o + step] = clamp128(q1 - 128 - a) + 128;
      buf[o - 2 * step] = clamp128(p1 - 128 + a) + 128;
      a = (9 * w + 63) >> 7;
      buf[o + 2 * step] = clamp128(q2 - 128 - a) + 128;
      buf[o - 3 * step] = clamp128(p2 - 128 + a) + 128;
    } else {
      const a = commonAdjust(buf, o - 2 * step, o - step, o, o + step, hev);
      if (!hev) {
        const adj = (a + 1) >> 1;
        buf[o + step] = clamp128(q1 - 128 - adj) + 128;
        buf[o - 2 * step] = clamp128(p1 - 128 + adj) + 128;
      }
    }
  }
}

function filterSimpleEdge(
  buf: Uint8Array,
  off: number,
  step: number,
  pitch: number,
  count: number,
  flimit: number,
): void {
  for (let i = 0; i < count; i++) {
    const o = off + i * pitch;
    const p1 = buf[o - 2 * step] ?? 0;
    const p0 = buf[o - step] ?? 0;
    const q0 = buf[o] ?? 0;
    const q1 = buf[o + step] ?? 0;
    if (Math.abs(p0 - q0) * 2 + (Math.abs(p1 - q1) >> 1) <= flimit) {
      commonAdjust(buf, o - 2 * step, o - step, o, o + step, true);
    }
  }
}

/**
 * Emit up to 16 RGBA rows for macroblock row `mbY` (sitting in slot 0 of
 * `yRing`/`uRing`/`vRing`), using libwebp-style 9:3:3:1 fancy 4:2:0 triangle
 * chroma upsampling.
 */
function emitVp8MbRow(
  mbY: number,
  width: number,
  height: number,
  yRing: Uint8Array,
  uRing: Uint8Array,
  vRing: Uint8Array,
  prevU: Uint8Array,
  prevV: Uint8Array,
  yStride: number,
  uvStride: number,
  hasNextMbRow: boolean,
  alphaPlane: Uint8Array | undefined,
  rowBuf: Uint8Array,
  onRow: (y: number, rgbaRow: Uint8Array) => void,
): void {
  const cw = (width + 1) >> 1;
  const ch = (height + 1) >> 1;
  const yStart = mbY * 16;
  const yCount = Math.min(16, height - yStart);
  const uvGlobalBase = mbY * 8;

  for (let dy = 0; dy < yCount; dy++) {
    const y = yStart + dy;
    const yRowOff = dy * yStride;
    const cyLocal = dy >> 1;
    const cyGlobal = uvGlobalBase + cyLocal;

    const uNearBuf = uRing;
    const vNearBuf = vRing;
    const uvNearOff = cyLocal * uvStride;

    let uFarBuf = uRing;
    let vFarBuf = vRing;
    let uvFarOff = uvNearOff;
    if (y > 0) {
      if ((y & 1) === 0) {
        if (cyLocal === 0) {
          uFarBuf = prevU;
          vFarBuf = prevV;
          uvFarOff = 0;
        } else {
          uvFarOff = (cyLocal - 1) * uvStride;
        }
      } else if (cyGlobal + 1 < ch) {
        if (cyLocal < 7 || hasNextMbRow) {
          uvFarOff = (cyLocal + 1) * uvStride;
        }
      }
    }

    const alphaRowOff = alphaPlane !== undefined ? y * width : 0;
    for (let x = 0; x < width; x++) {
      const cx = x >> 1;
      let cxFar = cx;
      if (x > 0) {
        if ((x & 1) === 0) {
          cxFar = cx - 1;
        } else if (cx + 1 < cw) {
          cxFar = cx + 1;
        }
      }
      const uVal =
        (9 * (uNearBuf[uvNearOff + cx] ?? 128) +
          3 * (uNearBuf[uvNearOff + cxFar] ?? 128) +
          3 * (uFarBuf[uvFarOff + cx] ?? 128) +
          (uFarBuf[uvFarOff + cxFar] ?? 128) +
          8) >>
        4;
      const vVal =
        (9 * (vNearBuf[uvNearOff + cx] ?? 128) +
          3 * (vNearBuf[uvNearOff + cxFar] ?? 128) +
          3 * (vFarBuf[uvFarOff + cx] ?? 128) +
          (vFarBuf[uvFarOff + cxFar] ?? 128) +
          8) >>
        4;

      const yy = (yRing[yRowOff + x] ?? 16) - 16;
      const uu = uVal - 128;
      const vv = vVal - 128;
      const yScaled = 298 * yy + 128;
      const o = x << 2;
      rowBuf[o] = clamp255((yScaled + 409 * vv) >> 8);
      rowBuf[o + 1] = clamp255((yScaled - 100 * uu - 208 * vv) >> 8);
      rowBuf[o + 2] = clamp255((yScaled + 516 * uu) >> 8);
      rowBuf[o + 3] = alphaPlane !== undefined ? (alphaPlane[alphaRowOff + x] ?? 255) : 255;
    }
    onRow(y, rowBuf);
  }
}

/**
 * Stream-decode a raw `VP8 ` keyframe payload row by row using a bounded
 * 2-macroblock-row sliding ring (~270 KB even at 21 MP) with normal/simple loop
 * filtering and fancy 4:2:0 chroma upsampling.
 */
export function decodeVp8ToRows(
  payload: Uint8Array,
  maxPixels: number | undefined,
  alphaPlane: Uint8Array | undefined,
  onHeader: (info: {
    readonly width: number;
    readonly height: number;
    readonly opaque: boolean;
  }) => void,
  onRow: (y: number, rgbaRow: Uint8Array) => void,
): void {
  if (payload.length < 10) {
    throw webpError("truncated VP8 header");
  }
  const tag = (payload[0] ?? 0) | ((payload[1] ?? 0) << 8) | ((payload[2] ?? 0) << 16);
  if ((tag & 1) !== 0) {
    throw webpError("VP8 interframes are not supported");
  }
  const firstPartSize = tag >>> 5;
  if (payload[3] !== 0x9d || payload[4] !== 0x01 || payload[5] !== 0x2a) {
    throw webpError("invalid VP8 start code");
  }
  const width = ((payload[6] ?? 0) | ((payload[7] ?? 0) << 8)) & 0x3fff;
  const height = ((payload[8] ?? 0) | ((payload[9] ?? 0) << 8)) & 0x3fff;
  checkDimensions("WebP", width, height, maxPixels);

  const part0Start = 10;
  const part0End = part0Start + firstPartSize;
  if (part0End > payload.length) {
    throw webpError("truncated VP8 partition 0");
  }

  const p0 = new BoolDecoder(payload, part0Start, part0End);
  p0.readLiteral(1); // colorSpace
  p0.readLiteral(1); // clampingType

  // Segmentation header
  const segEnabled = p0.readLiteral(1) === 1;
  let segUpdateMap = false;
  let segAbsDelta = false;
  const segQuant = new Int8Array(4);
  const segLoop = new Int8Array(4);
  const segTreeProbs = new Uint8Array([255, 255, 255]);
  if (segEnabled) {
    segUpdateMap = p0.readLiteral(1) === 1;
    const segUpdateData = p0.readLiteral(1) === 1;
    if (segUpdateData) {
      segAbsDelta = p0.readLiteral(1) === 1;
      for (let i = 0; i < 4; i++) {
        if (p0.readLiteral(1) === 1) {
          segQuant[i] = p0.readSigned(7);
        }
      }
      for (let i = 0; i < 4; i++) {
        if (p0.readLiteral(1) === 1) {
          segLoop[i] = p0.readSigned(6);
        }
      }
    }
    if (segUpdateMap) {
      for (let i = 0; i < 3; i++) {
        segTreeProbs[i] = p0.readLiteral(1) === 1 ? p0.readLiteral(8) : 255;
      }
    }
  }

  // Loop filter header
  const filterType = p0.readLiteral(1);
  const filterLevel = p0.readLiteral(6);
  const sharpness = p0.readLiteral(3);
  const modeRefDeltaEnabled = p0.readLiteral(1) === 1;
  const refDeltas = new Int8Array(4);
  const modeDeltas = new Int8Array(4);
  if (modeRefDeltaEnabled && p0.readLiteral(1) === 1) {
    for (let i = 0; i < 4; i++) {
      if (p0.readLiteral(1) === 1) {
        refDeltas[i] = p0.readSigned(6);
      }
    }
    for (let i = 0; i < 4; i++) {
      if (p0.readLiteral(1) === 1) {
        modeDeltas[i] = p0.readSigned(6);
      }
    }
  }

  // Token partitions
  const numPartitions = 1 << p0.readLiteral(2);
  let partOffset = part0End;
  const partSizes = new Uint32Array(numPartitions);
  if (numPartitions > 1) {
    const sizeBytes = (numPartitions - 1) * 3;
    if (partOffset + sizeBytes > payload.length) {
      throw webpError("truncated VP8 token partition table");
    }
    let used = 0;
    for (let i = 0; i < numPartitions - 1; i++) {
      const o = partOffset + i * 3;
      const sz = (payload[o] ?? 0) | ((payload[o + 1] ?? 0) << 8) | ((payload[o + 2] ?? 0) << 16);
      partSizes[i] = sz;
      used += sz;
    }
    partOffset += sizeBytes;
    if (partOffset + used > payload.length) {
      throw webpError("truncated VP8 token partitions");
    }
    partSizes[numPartitions - 1] = payload.length - partOffset - used;
  } else {
    partSizes[0] = payload.length - partOffset;
  }

  const tokenDecoders: BoolDecoder[] = [];
  let cursor = partOffset;
  for (let i = 0; i < numPartitions; i++) {
    const sz = partSizes[i] ?? 0;
    tokenDecoders.push(new BoolDecoder(payload, cursor, cursor + sz));
    cursor += sz;
  }

  // Quantization indices
  const yAcQi = p0.readLiteral(7);
  const yDcDelta = p0.readLiteral(1) === 1 ? p0.readSigned(4) : 0;
  const y2DcDelta = p0.readLiteral(1) === 1 ? p0.readSigned(4) : 0;
  const y2AcDelta = p0.readLiteral(1) === 1 ? p0.readSigned(4) : 0;
  const uvDcDelta = p0.readLiteral(1) === 1 ? p0.readSigned(4) : 0;
  const uvAcDelta = p0.readLiteral(1) === 1 ? p0.readSigned(4) : 0;

  // Refresh entropy probs (unused for single-frame still WebP)
  p0.readLiteral(1);

  // Coefficient probability updates
  const coeffProbs = DEFAULT_COEFF_PROBS.slice();
  for (let i = 0; i < 1056; i++) {
    if (p0.readBool(COEFF_UPDATE_PROBS[i] ?? 255) === 1) {
      coeffProbs[i] = p0.readLiteral(8);
    }
  }

  const mbNoSkipCoeff = p0.readLiteral(1) === 1;
  const probSkipFalse = mbNoSkipCoeff ? p0.readLiteral(8) : 0;

  // Precompute per-segment quantizers & filter levels
  const segYDc = new Int32Array(4);
  const segYAc = new Int32Array(4);
  const segY2Dc = new Int32Array(4);
  const segY2Ac = new Int32Array(4);
  const segUvDc = new Int32Array(4);
  const segUvAc = new Int32Array(4);
  const segFilt = new Int32Array(4);
  for (let s = 0; s < 4; s++) {
    const q = segEnabled
      ? clamp(segAbsDelta ? (segQuant[s] ?? 0) : yAcQi + (segQuant[s] ?? 0), 0, 127)
      : yAcQi;
    segYDc[s] = DC_QLOOKUP[clamp(q + yDcDelta, 0, 127)] ?? 4;
    segYAc[s] = AC_QLOOKUP[q] ?? 4;
    segY2Dc[s] = (DC_QLOOKUP[clamp(q + y2DcDelta, 0, 127)] ?? 4) * 2;
    segY2Ac[s] = Math.max(
      8,
      Math.trunc(((AC_QLOOKUP[clamp(q + y2AcDelta, 0, 127)] ?? 4) * 155) / 100),
    );
    segUvDc[s] = Math.min(132, DC_QLOOKUP[clamp(q + uvDcDelta, 0, 127)] ?? 4);
    segUvAc[s] = Math.max(8, AC_QLOOKUP[clamp(q + uvAcDelta, 0, 127)] ?? 4);

    const lf = segEnabled
      ? clamp(segAbsDelta ? (segLoop[s] ?? 0) : filterLevel + (segLoop[s] ?? 0), 0, 63)
      : filterLevel;
    segFilt[s] = lf;
  }

  const hasAnyFilter =
    filterLevel > 0 ||
    (segEnabled && (segFilt[0] !== 0 || segFilt[1] !== 0 || segFilt[2] !== 0 || segFilt[3] !== 0));

  const mbCols = (width + 15) >> 4;
  const mbRows = (height + 15) >> 4;
  const yStride = mbCols * 16;
  const uvStride = mbCols * 8;

  // Bounded 2-macroblock-row sliding ring (32 Y rows, 16 UV rows) + unfiltered top rows
  // for RFC 6386 intra prediction + 1 saved filtered UV row for fancy chroma upsampling.
  const yRing = new Uint8Array(yStride * 32);
  const uRing = new Uint8Array(uvStride * 16);
  const vRing = new Uint8Array(uvStride * 16);
  let topY = new Uint8Array(yStride);
  let nextTopY = new Uint8Array(yStride);
  let topU = new Uint8Array(uvStride);
  let nextTopU = new Uint8Array(uvStride);
  let topV = new Uint8Array(uvStride);
  let nextTopV = new Uint8Array(uvStride);
  const prevU = new Uint8Array(uvStride);
  const prevV = new Uint8Array(uvStride);
  const rowBuf = new Uint8Array(width * 4);

  const aboveNzY = new Uint8Array(mbCols * 4);
  const aboveNzU = new Uint8Array(mbCols * 2);
  const aboveNzV = new Uint8Array(mbCols * 2);
  const aboveNzY2 = new Uint8Array(mbCols);
  const aboveBMode = new Uint8Array(mbCols * 4);
  const leftNzY = new Uint8Array(4);
  const leftNzU = new Uint8Array(2);
  const leftNzV = new Uint8Array(2);
  const leftBMode = new Uint8Array(4);
  const subModes = new Uint8Array(16);

  const rowSkipFlags = new Uint8Array(mbCols);
  const rowIsBPred = new Uint8Array(mbCols);
  const rowSegIds = new Uint8Array(mbCols);

  const y2In = new Int32Array(16);
  const y2Out = new Int32Array(16);
  const blk = new Int32Array(16);
  const idctTmp = new Int32Array(16);

  onHeader({ width, height, opaque: alphaPlane === undefined });

  for (let mbY = 0; mbY < mbRows; mbY++) {
    leftNzY.fill(0);
    leftNzU.fill(0);
    leftNzV.fill(0);
    let leftNzY2 = 0;
    leftBMode.fill(0);
    const tok = tokenDecoders[mbY & (numPartitions - 1)];
    if (tok === undefined) {
      throw webpError("missing token partition");
    }

    const localYBase = mbY === 0 ? 0 : 16;
    const localUvBase = mbY === 0 ? 0 : 8;
    const curTopY = mbY === 0 ? undefined : topY;
    const curTopU = mbY === 0 ? undefined : topU;
    const curTopV = mbY === 0 ? undefined : topV;

    for (let mbX = 0; mbX < mbCols; mbX++) {
      let seg = 0;
      if (segEnabled && segUpdateMap) {
        if (p0.readBool(segTreeProbs[0] ?? 255) === 0) {
          seg = p0.readBool(segTreeProbs[1] ?? 255);
        } else {
          seg = 2 + p0.readBool(segTreeProbs[2] ?? 255);
        }
      }
      rowSegIds[mbX] = seg;

      const skipCoeff = mbNoSkipCoeff ? p0.readBool(probSkipFalse) === 1 : false;
      const yMode = readYMode(p0);
      rowIsBPred[mbX] = yMode === B_PRED ? 1 : 0;
      rowSkipFlags[mbX] = 0;

      if (yMode === B_PRED) {
        for (let r = 0; r < 4; r++) {
          let lMode = leftBMode[r] ?? 0;
          for (let c = 0; c < 4; c++) {
            const aMode =
              r === 0 ? (aboveBMode[mbX * 4 + c] ?? 0) : (subModes[(r - 1) * 4 + c] ?? 0);
            const m = readBMode(p0, aMode, lMode);
            subModes[r * 4 + c] = m;
            lMode = m;
          }
          leftBMode[r] = lMode;
        }
        for (let c = 0; c < 4; c++) {
          aboveBMode[mbX * 4 + c] = subModes[12 + c] ?? 0;
        }
      } else {
        const mapped = yMode === DC_PRED ? 0 : yMode === V_PRED ? 2 : yMode === H_PRED ? 3 : 1;
        aboveBMode.fill(mapped, mbX * 4, mbX * 4 + 4);
        leftBMode.fill(mapped);
      }

      const uvMode = readUvMode(p0);

      if (yMode !== B_PRED) {
        predictBlock(yRing, yStride, mbX * 16, localYBase, 16, yMode, curTopY);
      }
      predictBlock(uRing, uvStride, mbX * 8, localUvBase, 8, uvMode, curTopU);
      predictBlock(vRing, uvStride, mbX * 8, localUvBase, 8, uvMode, curTopV);

      if (skipCoeff) {
        rowSkipFlags[mbX] = 1;
        aboveNzY.fill(0, mbX * 4, mbX * 4 + 4);
        leftNzY.fill(0);
        aboveNzU.fill(0, mbX * 2, mbX * 2 + 2);
        leftNzU.fill(0);
        aboveNzV.fill(0, mbX * 2, mbX * 2 + 2);
        leftNzV.fill(0);
        if (yMode !== B_PRED) {
          aboveNzY2[mbX] = 0;
          leftNzY2 = 0;
        } else {
          for (let r = 0; r < 4; r++) {
            for (let c = 0; c < 4; c++) {
              predictSubblock4x4(
                yRing,
                yStride,
                mbX,
                localYBase,
                mbCols,
                c,
                r,
                subModes[r * 4 + c] ?? 0,
                curTopY,
              );
            }
          }
        }
        continue;
      }

      const yDcQ = segYDc[seg] ?? 4;
      const yAcQ = segYAc[seg] ?? 4;
      const y2DcQ = segY2Dc[seg] ?? 8;
      const y2AcQ = segY2Ac[seg] ?? 8;
      const uvDcQ = segUvDc[seg] ?? 4;
      const uvAcQ = segUvAc[seg] ?? 4;

      let anyNonZero = 0;
      if (yMode !== B_PRED) {
        const y2Ctx = (aboveNzY2[mbX] ?? 0) + leftNzY2;
        const y2Nz = decodeCoeffs(tok, coeffProbs, 1, 0, y2Ctx, y2DcQ, y2AcQ, y2In);
        aboveNzY2[mbX] = y2Nz;
        leftNzY2 = y2Nz;
        if (y2Nz !== 0) {
          iwht4x4(y2In, y2Out, idctTmp);
          anyNonZero = 1;
        } else {
          y2Out.fill(0);
        }

        for (let r = 0; r < 4; r++) {
          let lNz = leftNzY[r] ?? 0;
          for (let c = 0; c < 4; c++) {
            const aIdx = mbX * 4 + c;
            const nz = decodeCoeffs(
              tok,
              coeffProbs,
              0,
              1,
              (aboveNzY[aIdx] ?? 0) + lNz,
              yDcQ,
              yAcQ,
              blk,
            );
            aboveNzY[aIdx] = nz;
            lNz = nz;
            const dc = y2Out[r * 4 + c] ?? 0;
            if (nz !== 0 || dc !== 0) {
              blk[0] = dc;
              idct4x4Add(
                blk,
                yRing,
                yStride,
                (localYBase + r * 4) * yStride + mbX * 16 + c * 4,
                idctTmp,
              );
              anyNonZero = 1;
            }
          }
          leftNzY[r] = lNz;
        }
      } else {
        for (let r = 0; r < 4; r++) {
          let lNz = leftNzY[r] ?? 0;
          for (let c = 0; c < 4; c++) {
            predictSubblock4x4(
              yRing,
              yStride,
              mbX,
              localYBase,
              mbCols,
              c,
              r,
              subModes[r * 4 + c] ?? 0,
              curTopY,
            );
            const aIdx = mbX * 4 + c;
            const nz = decodeCoeffs(
              tok,
              coeffProbs,
              3,
              0,
              (aboveNzY[aIdx] ?? 0) + lNz,
              yDcQ,
              yAcQ,
              blk,
            );
            aboveNzY[aIdx] = nz;
            lNz = nz;
            if (nz !== 0) {
              idct4x4Add(
                blk,
                yRing,
                yStride,
                (localYBase + r * 4) * yStride + mbX * 16 + c * 4,
                idctTmp,
              );
              anyNonZero = 1;
            }
          }
          leftNzY[r] = lNz;
        }
      }

      // U blocks (2×2)
      for (let r = 0; r < 2; r++) {
        let lNz = leftNzU[r] ?? 0;
        for (let c = 0; c < 2; c++) {
          const aIdx = mbX * 2 + c;
          const nz = decodeCoeffs(
            tok,
            coeffProbs,
            2,
            0,
            (aboveNzU[aIdx] ?? 0) + lNz,
            uvDcQ,
            uvAcQ,
            blk,
          );
          aboveNzU[aIdx] = nz;
          lNz = nz;
          if (nz !== 0) {
            idct4x4Add(
              blk,
              uRing,
              uvStride,
              (localUvBase + r * 4) * uvStride + mbX * 8 + c * 4,
              idctTmp,
            );
            anyNonZero = 1;
          }
        }
        leftNzU[r] = lNz;
      }

      // V blocks (2×2)
      for (let r = 0; r < 2; r++) {
        let lNz = leftNzV[r] ?? 0;
        for (let c = 0; c < 2; c++) {
          const aIdx = mbX * 2 + c;
          const nz = decodeCoeffs(
            tok,
            coeffProbs,
            2,
            0,
            (aboveNzV[aIdx] ?? 0) + lNz,
            uvDcQ,
            uvAcQ,
            blk,
          );
          aboveNzV[aIdx] = nz;
          lNz = nz;
          if (nz !== 0) {
            idct4x4Add(
              blk,
              vRing,
              uvStride,
              (localUvBase + r * 4) * uvStride + mbX * 8 + c * 4,
              idctTmp,
            );
            anyNonZero = 1;
          }
        }
        leftNzV[r] = lNz;
      }

      if (anyNonZero === 0) {
        rowSkipFlags[mbX] = 1;
      }
    }

    // Save unfiltered bottom rows before running the loop filter on this macroblock row.
    if (mbY + 1 < mbRows) {
      nextTopY.set(yRing.subarray((localYBase + 15) * yStride, (localYBase + 16) * yStride));
      nextTopU.set(uRing.subarray((localUvBase + 7) * uvStride, (localUvBase + 8) * uvStride));
      nextTopV.set(vRing.subarray((localUvBase + 7) * uvStride, (localUvBase + 8) * uvStride));
    }

    // Loop filter pass for macroblock row `mbY` (RFC 6386 Section 15).
    if (hasAnyFilter) {
      for (let mbX = 0; mbX < mbCols; mbX++) {
        const seg = rowSegIds[mbX] ?? 0;
        let lvl = segFilt[seg] ?? 0;
        if (modeRefDeltaEnabled) {
          lvl += refDeltas[0] ?? 0;
          if (rowIsBPred[mbX] === 1) {
            lvl += modeDeltas[0] ?? 0;
          }
          lvl = clamp(lvl, 0, 63);
        }
        if (lvl === 0) {
          continue;
        }
        const skipSub = rowSkipFlags[mbX] === 1 && rowIsBPred[mbX] === 0;
        let ilim = lvl;
        if (sharpness > 0) {
          ilim >>= sharpness > 4 ? 2 : 1;
          if (ilim > 9 - sharpness) {
            ilim = 9 - sharpness;
          }
        }
        if (ilim < 1) {
          ilim = 1;
        }
        const mbLim = (lvl + 2) * 2 + ilim;
        const subLim = lvl * 2 + ilim;
        const hevThresh = lvl >= 40 ? 2 : lvl >= 15 ? 1 : 0;

        const yOff = localYBase * yStride + mbX * 16;
        const uvOff = localUvBase * uvStride + mbX * 8;

        if (filterType === 1) {
          if (mbX > 0) {
            filterSimpleEdge(yRing, yOff, 1, yStride, 16, mbLim);
          }
          if (!skipSub) {
            for (let k = 4; k < 16; k += 4) {
              filterSimpleEdge(yRing, yOff + k, 1, yStride, 16, subLim);
            }
          }
          if (mbY > 0) {
            filterSimpleEdge(yRing, yOff, yStride, 1, 16, mbLim);
          }
          if (!skipSub) {
            for (let k = 4; k < 16; k += 4) {
              filterSimpleEdge(yRing, yOff + k * yStride, yStride, 1, 16, subLim);
            }
          }
        } else {
          if (mbX > 0) {
            filterNormalEdge(yRing, yOff, 1, yStride, 16, mbLim, ilim, hevThresh, true);
            filterNormalEdge(uRing, uvOff, 1, uvStride, 8, mbLim, ilim, hevThresh, true);
            filterNormalEdge(vRing, uvOff, 1, uvStride, 8, mbLim, ilim, hevThresh, true);
          }
          if (!skipSub) {
            for (let k = 4; k < 16; k += 4) {
              filterNormalEdge(yRing, yOff + k, 1, yStride, 16, subLim, ilim, hevThresh, false);
            }
            filterNormalEdge(uRing, uvOff + 4, 1, uvStride, 8, subLim, ilim, hevThresh, false);
            filterNormalEdge(vRing, uvOff + 4, 1, uvStride, 8, subLim, ilim, hevThresh, false);
          }
          if (mbY > 0) {
            filterNormalEdge(yRing, yOff, yStride, 1, 16, mbLim, ilim, hevThresh, true);
            filterNormalEdge(uRing, uvOff, uvStride, 1, 8, mbLim, ilim, hevThresh, true);
            filterNormalEdge(vRing, uvOff, uvStride, 1, 8, mbLim, ilim, hevThresh, true);
          }
          if (!skipSub) {
            for (let k = 4; k < 16; k += 4) {
              filterNormalEdge(
                yRing,
                yOff + k * yStride,
                yStride,
                1,
                16,
                subLim,
                ilim,
                hevThresh,
                false,
              );
            }
            filterNormalEdge(
              uRing,
              uvOff + 4 * uvStride,
              uvStride,
              1,
              8,
              subLim,
              ilim,
              hevThresh,
              false,
            );
            filterNormalEdge(
              vRing,
              uvOff + 4 * uvStride,
              uvStride,
              1,
              8,
              subLim,
              ilim,
              hevThresh,
              false,
            );
          }
        }
      }
    }

    if (mbY > 0) {
      emitVp8MbRow(
        mbY - 1,
        width,
        height,
        yRing,
        uRing,
        vRing,
        prevU,
        prevV,
        yStride,
        uvStride,
        true,
        alphaPlane,
        rowBuf,
        onRow,
      );
      prevU.set(uRing.subarray(7 * uvStride, 8 * uvStride));
      prevV.set(vRing.subarray(7 * uvStride, 8 * uvStride));
      yRing.copyWithin(0, 16 * yStride);
      uRing.copyWithin(0, 8 * uvStride);
      vRing.copyWithin(0, 8 * uvStride);
    }

    const sy = topY;
    topY = nextTopY;
    nextTopY = sy;
    const su = topU;
    topU = nextTopU;
    nextTopU = su;
    const sv = topV;
    topV = nextTopV;
    nextTopV = sv;
  }

  emitVp8MbRow(
    mbRows - 1,
    width,
    height,
    yRing,
    uRing,
    vRing,
    prevU,
    prevV,
    yStride,
    uvStride,
    false,
    alphaPlane,
    rowBuf,
    onRow,
  );
}

/** Decode a raw `VP8 ` keyframe payload into packed RGBA bytes (`width * height * 4`). */
export function decodeVp8Payload(
  payload: Uint8Array,
  maxPixels?: number,
  alphaPlane?: Uint8Array,
): { readonly width: number; readonly height: number; readonly data: Uint8Array } {
  let width = 0;
  let height = 0;
  let data = new Uint8Array(0);
  decodeVp8ToRows(
    payload,
    maxPixels,
    alphaPlane,
    (info) => {
      width = info.width;
      height = info.height;
      data = new Uint8Array(width * height * 4);
    },
    (y, rgbaRow) => {
      data.set(rgbaRow, y * width * 4);
    },
  );
  return { width, height, data };
}
