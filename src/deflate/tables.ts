/** Base match lengths for codes 257–285. */
export const LEN_BASE = new Uint16Array([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
  163, 195, 227, 258,
]);

export const LEN_EXTRA = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
]);

export const DIST_BASE = new Uint16Array([
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049,
  3073, 4097, 6145, 8193, 12289, 16385, 24577,
]);

export const DIST_EXTRA = new Uint8Array([
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
]);

/** RFC 1951 code-length code order. */
export const CL_ORDER = new Uint8Array([
  16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
]);

/** Precomputed match length (3..258) → symbol (257..285). */
export const LEN_SYM_LUT = new Uint16Array(259);
export const LEN_EXTRA_VAL_LUT = new Uint8Array(259);
export const LEN_EXTRA_BITS_LUT = new Uint8Array(259);

for (let len = 3; len <= 258; len++) {
  if (len === 258) {
    LEN_SYM_LUT[len] = 285;
    LEN_EXTRA_VAL_LUT[len] = 0;
    LEN_EXTRA_BITS_LUT[len] = 0;
  } else {
    for (let i = LEN_BASE.length - 1; i >= 0; i--) {
      const base = LEN_BASE[i] ?? 0;
      if (len >= base) {
        LEN_SYM_LUT[len] = 257 + i;
        LEN_EXTRA_VAL_LUT[len] = len - base;
        LEN_EXTRA_BITS_LUT[len] = LEN_EXTRA[i] ?? 0;
        break;
      }
    }
  }
}

/**
 * Zlib's 512-byte distance-code table:
 *   d <= 256 ? DIST_CODE_LUT[d - 1] : DIST_CODE_LUT[256 + ((d - 1) >>> 7)]
 */
export const DIST_CODE_LUT = new Uint8Array(512);
for (let d = 1; d <= 256; d++) {
  for (let i = DIST_BASE.length - 1; i >= 0; i--) {
    if (d >= (DIST_BASE[i] ?? 0)) {
      DIST_CODE_LUT[d - 1] = i;
      break;
    }
  }
}
for (let hi = 0; hi < 256; hi++) {
  const d = (hi << 7) + 1;
  for (let i = DIST_BASE.length - 1; i >= 0; i--) {
    if (d >= (DIST_BASE[i] ?? 0)) {
      DIST_CODE_LUT[256 + hi] = i;
      break;
    }
  }
}

export function distCode(distance: number): number {
  const d = distance - 1;
  return d < 256 ? (DIST_CODE_LUT[d] ?? 0) : (DIST_CODE_LUT[256 + (d >>> 7)] ?? 0);
}

/** Fixed Huffman bit lengths: 288 lit/len, 32 dist (last two lit unused). */
export function fixedLitLenLengths(): Uint8Array {
  const lengths = new Uint8Array(288);
  for (let i = 0; i < 144; i++) {
    lengths[i] = 8;
  }
  for (let i = 144; i < 256; i++) {
    lengths[i] = 9;
  }
  for (let i = 256; i < 280; i++) {
    lengths[i] = 7;
  }
  for (let i = 280; i < 288; i++) {
    lengths[i] = 8;
  }
  return lengths;
}

export function fixedDistLengths(): Uint8Array {
  return new Uint8Array(32).fill(5);
}
