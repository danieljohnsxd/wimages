/**
 * 8×8 JPEG DCT (T.81 A.3.3), unrolled separable float even/odd decomposition.
 *
 * Input/output are natural (row-major) order. Samples are already level-shifted
 * (−128) for FDCT; IDCT yields level-shifted samples. Exact IEEE-754 float
 * equivalence to the direct T.81 cosine sum, with DC-only row/column fast paths
 * on IDCT and zero inner-loop overhead.
 */

const C1 = 0.5 * Math.cos((1 * Math.PI) / 16);
const C2 = 0.5 * Math.cos((2 * Math.PI) / 16);
const C3 = 0.5 * Math.cos((3 * Math.PI) / 16);
const C4 = 0.5 * Math.cos((4 * Math.PI) / 16); // 1 / (2 * sqrt(2))
const C5 = 0.5 * Math.cos((5 * Math.PI) / 16);
const C6 = 0.5 * Math.cos((6 * Math.PI) / 16);
const C7 = 0.5 * Math.cos((7 * Math.PI) / 16);

// Exact 2-pixel box-average constants for 4-point (1/2) IDCT:
// 0.5 * cos(u*pi/16) * cos((2x'+1)*u*pi/8)
const K4_1A = C1 * Math.cos(Math.PI / 8);
const K4_1B = C1 * Math.cos((3 * Math.PI) / 8);
const K4_2 = C2 * Math.SQRT1_2;
const K4_3A = C3 * Math.cos((3 * Math.PI) / 8);
const K4_3B = C3 * Math.cos(Math.PI / 8);

// Exact 4-pixel box-average constant for 2-point (1/4) IDCT:
// (1/8) * sum_{x=0..3} cos((2x+1)*pi/16)
const K2_1 =
  0.125 *
  (Math.cos(Math.PI / 16) +
    Math.cos((3 * Math.PI) / 16) +
    Math.cos((5 * Math.PI) / 16) +
    Math.cos((7 * Math.PI) / 16));

/**
 * Exact discrete area-average IDCT weight for output bin `k` of `N` and
 * frequency `u` (1 <= u < N), matching exact area-averaging of the 8-point IDCT.
 */
function areaCos(n: number, k: number, u: number): number {
  const a = (8 * k) / n;
  const b = (8 * (k + 1)) / n;
  let sum = 0;
  for (let x = 0; x < 8; x++) {
    const lo = a > x ? a : x;
    const hi = b < x + 1 ? b : x + 1;
    if (hi > lo) {
      sum += (hi - lo) * Math.cos(((2 * x + 1) * u * Math.PI) / 16);
    }
  }
  return (0.5 * sum) / (b - a);
}

// 3-point (3/8) IDCT constants (k = 0 symmetric with k = 2; k = 1 has odd terms = 0)
const K3_0_1 = areaCos(3, 0, 1);
const K3_0_2 = areaCos(3, 0, 2);
const K3_1_2 = areaCos(3, 1, 2);

// 5-point (5/8) IDCT constants (k=0↔4, k=1↔3, k=2 center)
const K5_0_1 = areaCos(5, 0, 1);
const K5_0_2 = areaCos(5, 0, 2);
const K5_0_3 = areaCos(5, 0, 3);
const K5_0_4 = areaCos(5, 0, 4);
const K5_1_1 = areaCos(5, 1, 1);
const K5_1_2 = areaCos(5, 1, 2);
const K5_1_3 = areaCos(5, 1, 3);
const K5_1_4 = areaCos(5, 1, 4);
const K5_2_2 = areaCos(5, 2, 2);
const K5_2_4 = areaCos(5, 2, 4);

// 6-point (3/4) IDCT constants (k=0↔5, k=1↔4, k=2↔3)
const K6_0_1 = areaCos(6, 0, 1);
const K6_0_2 = areaCos(6, 0, 2);
const K6_0_3 = areaCos(6, 0, 3);
const K6_0_4 = areaCos(6, 0, 4);
const K6_0_5 = areaCos(6, 0, 5);
const K6_1_1 = areaCos(6, 1, 1);
const K6_1_2 = areaCos(6, 1, 2);
const K6_1_3 = areaCos(6, 1, 3);
const K6_1_4 = areaCos(6, 1, 4);
const K6_1_5 = areaCos(6, 1, 5);
const K6_2_1 = areaCos(6, 2, 1);
const K6_2_2 = areaCos(6, 2, 2);
const K6_2_3 = areaCos(6, 2, 3);
const K6_2_4 = areaCos(6, 2, 4);
const K6_2_5 = areaCos(6, 2, 5);

const TMP = new Float64Array(64);

/** In-place forward DCT. `block` is 64 level-shifted samples. */
export function fdct8(block: Float64Array): void {
  // Pass 1: 1D FDCT on rows (block -> TMP)
  for (let row = 0; row < 64; row += 8) {
    const x0 = block[row] ?? 0;
    const x1 = block[row + 1] ?? 0;
    const x2 = block[row + 2] ?? 0;
    const x3 = block[row + 3] ?? 0;
    const x4 = block[row + 4] ?? 0;
    const x5 = block[row + 5] ?? 0;
    const x6 = block[row + 6] ?? 0;
    const x7 = block[row + 7] ?? 0;

    const a0 = x0 + x7;
    const a1 = x1 + x6;
    const a2 = x2 + x5;
    const a3 = x3 + x4;

    const b0 = x0 - x7;
    const b1 = x1 - x6;
    const b2 = x2 - x5;
    const b3 = x3 - x4;

    const s03 = a0 + a3;
    const s12 = a1 + a2;
    const d03 = a0 - a3;
    const d12 = a1 - a2;

    TMP[row] = C4 * (s03 + s12);
    TMP[row + 4] = C4 * (s03 - s12);
    TMP[row + 2] = C2 * d03 + C6 * d12;
    TMP[row + 6] = C6 * d03 - C2 * d12;

    TMP[row + 1] = C1 * b0 + C3 * b1 + C5 * b2 + C7 * b3;
    TMP[row + 3] = C3 * b0 - C7 * b1 - C1 * b2 - C5 * b3;
    TMP[row + 5] = C5 * b0 - C1 * b1 + C7 * b2 + C3 * b3;
    TMP[row + 7] = C7 * b0 - C5 * b1 + C3 * b2 - C1 * b3;
  }

  // Pass 2: 1D FDCT on columns (TMP -> block)
  for (let col = 0; col < 8; col++) {
    const x0 = TMP[col] ?? 0;
    const x1 = TMP[col + 8] ?? 0;
    const x2 = TMP[col + 16] ?? 0;
    const x3 = TMP[col + 24] ?? 0;
    const x4 = TMP[col + 32] ?? 0;
    const x5 = TMP[col + 40] ?? 0;
    const x6 = TMP[col + 48] ?? 0;
    const x7 = TMP[col + 56] ?? 0;

    const a0 = x0 + x7;
    const a1 = x1 + x6;
    const a2 = x2 + x5;
    const a3 = x3 + x4;

    const b0 = x0 - x7;
    const b1 = x1 - x6;
    const b2 = x2 - x5;
    const b3 = x3 - x4;

    const s03 = a0 + a3;
    const s12 = a1 + a2;
    const d03 = a0 - a3;
    const d12 = a1 - a2;

    block[col] = C4 * (s03 + s12);
    block[col + 32] = C4 * (s03 - s12);
    block[col + 16] = C2 * d03 + C6 * d12;
    block[col + 48] = C6 * d03 - C2 * d12;

    block[col + 8] = C1 * b0 + C3 * b1 + C5 * b2 + C7 * b3;
    block[col + 24] = C3 * b0 - C7 * b1 - C1 * b2 - C5 * b3;
    block[col + 40] = C5 * b0 - C1 * b1 + C7 * b2 + C3 * b3;
    block[col + 56] = C7 * b0 - C5 * b1 + C3 * b2 - C1 * b3;
  }
}

/** In-place inverse DCT. `block` is 64 spatial-frequency coefficients. */
export function idct8(block: Float64Array): void {
  // Pass 1: 1D IDCT on rows (block -> TMP)
  for (let row = 0; row < 64; row += 8) {
    const f0 = block[row] ?? 0;
    const f1 = block[row + 1] ?? 0;
    const f2 = block[row + 2] ?? 0;
    const f3 = block[row + 3] ?? 0;
    const f4 = block[row + 4] ?? 0;
    const f5 = block[row + 5] ?? 0;
    const f6 = block[row + 6] ?? 0;
    const f7 = block[row + 7] ?? 0;

    if (f1 === 0 && f2 === 0 && f3 === 0 && f4 === 0 && f5 === 0 && f6 === 0 && f7 === 0) {
      const dc = C4 * f0;
      TMP[row] = dc;
      TMP[row + 1] = dc;
      TMP[row + 2] = dc;
      TMP[row + 3] = dc;
      TMP[row + 4] = dc;
      TMP[row + 5] = dc;
      TMP[row + 6] = dc;
      TMP[row + 7] = dc;
      continue;
    }

    const g0 = C4 * (f0 + f4);
    const g1 = C4 * (f0 - f4);
    const t26a = C2 * f2 + C6 * f6;
    const t26b = C6 * f2 - C2 * f6;

    const e0 = g0 + t26a;
    const e3 = g0 - t26a;
    const e1 = g1 + t26b;
    const e2 = g1 - t26b;

    const o0 = C1 * f1 + C3 * f3 + C5 * f5 + C7 * f7;
    const o1 = C3 * f1 - C7 * f3 - C1 * f5 - C5 * f7;
    const o2 = C5 * f1 - C1 * f3 + C7 * f5 + C3 * f7;
    const o3 = C7 * f1 - C5 * f3 + C3 * f5 - C1 * f7;

    TMP[row] = e0 + o0;
    TMP[row + 7] = e0 - o0;
    TMP[row + 1] = e1 + o1;
    TMP[row + 6] = e1 - o1;
    TMP[row + 2] = e2 + o2;
    TMP[row + 5] = e2 - o2;
    TMP[row + 3] = e3 + o3;
    TMP[row + 4] = e3 - o3;
  }

  // Pass 2: 1D IDCT on columns (TMP -> block)
  for (let col = 0; col < 8; col++) {
    const f0 = TMP[col] ?? 0;
    const f1 = TMP[col + 8] ?? 0;
    const f2 = TMP[col + 16] ?? 0;
    const f3 = TMP[col + 24] ?? 0;
    const f4 = TMP[col + 32] ?? 0;
    const f5 = TMP[col + 40] ?? 0;
    const f6 = TMP[col + 48] ?? 0;
    const f7 = TMP[col + 56] ?? 0;

    if (f1 === 0 && f2 === 0 && f3 === 0 && f4 === 0 && f5 === 0 && f6 === 0 && f7 === 0) {
      const dc = C4 * f0;
      block[col] = dc;
      block[col + 8] = dc;
      block[col + 16] = dc;
      block[col + 24] = dc;
      block[col + 32] = dc;
      block[col + 40] = dc;
      block[col + 48] = dc;
      block[col + 56] = dc;
      continue;
    }

    const g0 = C4 * (f0 + f4);
    const g1 = C4 * (f0 - f4);
    const t26a = C2 * f2 + C6 * f6;
    const t26b = C6 * f2 - C2 * f6;

    const e0 = g0 + t26a;
    const e3 = g0 - t26a;
    const e1 = g1 + t26b;
    const e2 = g1 - t26b;

    const o0 = C1 * f1 + C3 * f3 + C5 * f5 + C7 * f7;
    const o1 = C3 * f1 - C7 * f3 - C1 * f5 - C5 * f7;
    const o2 = C5 * f1 - C1 * f3 + C7 * f5 + C3 * f7;
    const o3 = C7 * f1 - C5 * f3 + C3 * f5 - C1 * f7;

    block[col] = e0 + o0;
    block[col + 56] = e0 - o0;
    block[col + 8] = e1 + o1;
    block[col + 48] = e1 - o1;
    block[col + 16] = e2 + o2;
    block[col + 40] = e2 - o2;
    block[col + 24] = e3 + o3;
    block[col + 32] = e3 - o3;
  }
}

/**
 * In-place 4×4 (1/2 scale) inverse DCT. Reads the top-left 4×4 dequantized
 * coefficients from `block` (stored with stride 4 in `block[0..15]`) and writes
 * the 4×4 spatial samples back into `block[0..15]`. Equals the exact 2×2 box
 * average of the 8×8 IDCT for frequencies u, v ∈ [0..4].
 */
export function idct4(block: Float64Array): void {
  for (let row = 0; row < 16; row += 4) {
    const f0 = block[row] ?? 0;
    const f1 = block[row + 1] ?? 0;
    const f2 = block[row + 2] ?? 0;
    const f3 = block[row + 3] ?? 0;
    if (f1 === 0 && f2 === 0 && f3 === 0) {
      const dc = C4 * f0;
      TMP[row] = dc;
      TMP[row + 1] = dc;
      TMP[row + 2] = dc;
      TMP[row + 3] = dc;
      continue;
    }
    const c0 = C4 * f0;
    const c2 = K4_2 * f2;
    const e0 = c0 + c2;
    const e1 = c0 - c2;
    const o0 = K4_1A * f1 + K4_3A * f3;
    const o1 = K4_1B * f1 - K4_3B * f3;
    TMP[row] = e0 + o0;
    TMP[row + 1] = e1 + o1;
    TMP[row + 2] = e1 - o1;
    TMP[row + 3] = e0 - o0;
  }

  for (let col = 0; col < 4; col++) {
    const f0 = TMP[col] ?? 0;
    const f1 = TMP[col + 4] ?? 0;
    const f2 = TMP[col + 8] ?? 0;
    const f3 = TMP[col + 12] ?? 0;
    if (f1 === 0 && f2 === 0 && f3 === 0) {
      const dc = C4 * f0;
      block[col] = dc;
      block[col + 4] = dc;
      block[col + 8] = dc;
      block[col + 12] = dc;
      continue;
    }
    const c0 = C4 * f0;
    const c2 = K4_2 * f2;
    const e0 = c0 + c2;
    const e1 = c0 - c2;
    const o0 = K4_1A * f1 + K4_3A * f3;
    const o1 = K4_1B * f1 - K4_3B * f3;
    block[col] = e0 + o0;
    block[col + 4] = e1 + o1;
    block[col + 8] = e1 - o1;
    block[col + 12] = e0 - o0;
  }
}

/**
 * In-place 2×2 (1/4 scale) inverse DCT. Reads the top-left 2×2 dequantized
 * coefficients from `block[0..3]` and writes the 2×2 spatial samples back into
 * `block[0..3]`. Equals the exact 4×4 box average of the 8×8 IDCT for u, v ∈ [0..2].
 */
export function idct2(block: Float64Array): void {
  const f00 = block[0] ?? 0;
  const f01 = block[1] ?? 0;
  const f10 = block[2] ?? 0;
  const f11 = block[3] ?? 0;

  const r0a = C4 * f00;
  const r0b = K2_1 * f01;
  const t00 = r0a + r0b;
  const t01 = r0a - r0b;

  const r1a = C4 * f10;
  const r1b = K2_1 * f11;
  const t10 = r1a + r1b;
  const t11 = r1a - r1b;

  const c0a = C4 * t00;
  const c0b = K2_1 * t10;
  block[0] = c0a + c0b;
  block[2] = c0a - c0b;

  const c1a = C4 * t01;
  const c1b = K2_1 * t11;
  block[1] = c1a + c1b;
  block[3] = c1a - c1b;
}

/** In-place 3×3 (3/8 scale) inverse DCT (`block[0..8]`, stride 3). */
export function idct3(block: Float64Array): void {
  for (let row = 0; row < 9; row += 3) {
    const f0 = block[row] ?? 0;
    const f1 = block[row + 1] ?? 0;
    const f2 = block[row + 2] ?? 0;
    if (f1 === 0 && f2 === 0) {
      const dc = C4 * f0;
      TMP[row] = dc;
      TMP[row + 1] = dc;
      TMP[row + 2] = dc;
      continue;
    }
    const c0 = C4 * f0;
    const e0 = c0 + K3_0_2 * f2;
    const o0 = K3_0_1 * f1;
    TMP[row] = e0 + o0;
    TMP[row + 1] = c0 + K3_1_2 * f2;
    TMP[row + 2] = e0 - o0;
  }
  for (let col = 0; col < 3; col++) {
    const f0 = TMP[col] ?? 0;
    const f1 = TMP[col + 3] ?? 0;
    const f2 = TMP[col + 6] ?? 0;
    if (f1 === 0 && f2 === 0) {
      const dc = C4 * f0;
      block[col] = dc;
      block[col + 3] = dc;
      block[col + 6] = dc;
      continue;
    }
    const c0 = C4 * f0;
    const e0 = c0 + K3_0_2 * f2;
    const o0 = K3_0_1 * f1;
    block[col] = e0 + o0;
    block[col + 3] = c0 + K3_1_2 * f2;
    block[col + 6] = e0 - o0;
  }
}

/** In-place 5×5 (5/8 scale) inverse DCT (`block[0..24]`, stride 5). */
export function idct5(block: Float64Array): void {
  for (let row = 0; row < 25; row += 5) {
    const f0 = block[row] ?? 0;
    const f1 = block[row + 1] ?? 0;
    const f2 = block[row + 2] ?? 0;
    const f3 = block[row + 3] ?? 0;
    const f4 = block[row + 4] ?? 0;
    if (f1 === 0 && f2 === 0 && f3 === 0 && f4 === 0) {
      const dc = C4 * f0;
      TMP[row] = dc;
      TMP[row + 1] = dc;
      TMP[row + 2] = dc;
      TMP[row + 3] = dc;
      TMP[row + 4] = dc;
      continue;
    }
    const c0 = C4 * f0;
    const e0 = c0 + K5_0_2 * f2 + K5_0_4 * f4;
    const e1 = c0 + K5_1_2 * f2 + K5_1_4 * f4;
    const o0 = K5_0_1 * f1 + K5_0_3 * f3;
    const o1 = K5_1_1 * f1 + K5_1_3 * f3;
    TMP[row] = e0 + o0;
    TMP[row + 4] = e0 - o0;
    TMP[row + 1] = e1 + o1;
    TMP[row + 3] = e1 - o1;
    TMP[row + 2] = c0 + K5_2_2 * f2 + K5_2_4 * f4;
  }
  for (let col = 0; col < 5; col++) {
    const f0 = TMP[col] ?? 0;
    const f1 = TMP[col + 5] ?? 0;
    const f2 = TMP[col + 10] ?? 0;
    const f3 = TMP[col + 15] ?? 0;
    const f4 = TMP[col + 20] ?? 0;
    if (f1 === 0 && f2 === 0 && f3 === 0 && f4 === 0) {
      const dc = C4 * f0;
      block[col] = dc;
      block[col + 5] = dc;
      block[col + 10] = dc;
      block[col + 15] = dc;
      block[col + 20] = dc;
      continue;
    }
    const c0 = C4 * f0;
    const e0 = c0 + K5_0_2 * f2 + K5_0_4 * f4;
    const e1 = c0 + K5_1_2 * f2 + K5_1_4 * f4;
    const o0 = K5_0_1 * f1 + K5_0_3 * f3;
    const o1 = K5_1_1 * f1 + K5_1_3 * f3;
    block[col] = e0 + o0;
    block[col + 20] = e0 - o0;
    block[col + 5] = e1 + o1;
    block[col + 15] = e1 - o1;
    block[col + 10] = c0 + K5_2_2 * f2 + K5_2_4 * f4;
  }
}

/** In-place 6×6 (3/4 scale) inverse DCT (`block[0..35]`, stride 6). */
export function idct6(block: Float64Array): void {
  for (let row = 0; row < 36; row += 6) {
    const f0 = block[row] ?? 0;
    const f1 = block[row + 1] ?? 0;
    const f2 = block[row + 2] ?? 0;
    const f3 = block[row + 3] ?? 0;
    const f4 = block[row + 4] ?? 0;
    const f5 = block[row + 5] ?? 0;
    if (f1 === 0 && f2 === 0 && f3 === 0 && f4 === 0 && f5 === 0) {
      const dc = C4 * f0;
      TMP[row] = dc;
      TMP[row + 1] = dc;
      TMP[row + 2] = dc;
      TMP[row + 3] = dc;
      TMP[row + 4] = dc;
      TMP[row + 5] = dc;
      continue;
    }
    const c0 = C4 * f0;
    const e0 = c0 + K6_0_2 * f2 + K6_0_4 * f4;
    const e1 = c0 + K6_1_2 * f2 + K6_1_4 * f4;
    const e2 = c0 + K6_2_2 * f2 + K6_2_4 * f4;
    const o0 = K6_0_1 * f1 + K6_0_3 * f3 + K6_0_5 * f5;
    const o1 = K6_1_1 * f1 + K6_1_3 * f3 + K6_1_5 * f5;
    const o2 = K6_2_1 * f1 + K6_2_3 * f3 + K6_2_5 * f5;
    TMP[row] = e0 + o0;
    TMP[row + 5] = e0 - o0;
    TMP[row + 1] = e1 + o1;
    TMP[row + 4] = e1 - o1;
    TMP[row + 2] = e2 + o2;
    TMP[row + 3] = e2 - o2;
  }
  for (let col = 0; col < 6; col++) {
    const f0 = TMP[col] ?? 0;
    const f1 = TMP[col + 6] ?? 0;
    const f2 = TMP[col + 12] ?? 0;
    const f3 = TMP[col + 18] ?? 0;
    const f4 = TMP[col + 24] ?? 0;
    const f5 = TMP[col + 30] ?? 0;
    if (f1 === 0 && f2 === 0 && f3 === 0 && f4 === 0 && f5 === 0) {
      const dc = C4 * f0;
      block[col] = dc;
      block[col + 6] = dc;
      block[col + 12] = dc;
      block[col + 18] = dc;
      block[col + 24] = dc;
      block[col + 30] = dc;
      continue;
    }
    const c0 = C4 * f0;
    const e0 = c0 + K6_0_2 * f2 + K6_0_4 * f4;
    const e1 = c0 + K6_1_2 * f2 + K6_1_4 * f4;
    const e2 = c0 + K6_2_2 * f2 + K6_2_4 * f4;
    const o0 = K6_0_1 * f1 + K6_0_3 * f3 + K6_0_5 * f5;
    const o1 = K6_1_1 * f1 + K6_1_3 * f3 + K6_1_5 * f5;
    const o2 = K6_2_1 * f1 + K6_2_3 * f3 + K6_2_5 * f5;
    block[col] = e0 + o0;
    block[col + 30] = e0 - o0;
    block[col + 6] = e1 + o1;
    block[col + 24] = e1 - o1;
    block[col + 12] = e2 + o2;
    block[col + 18] = e2 - o2;
  }
}
