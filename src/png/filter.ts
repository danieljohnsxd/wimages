import { pngError } from "./error.ts";

export type PngFilter = "none" | "sub" | "up" | "average" | "paeth" | "adaptive";

const FILTER_NONE = 0;
const FILTER_SUB = 1;
const FILTER_UP = 2;
const FILTER_AVERAGE = 3;
const FILTER_PAETH = 4;

export function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) {
    return a;
  }
  if (pb <= pc) {
    return b;
  }
  return c;
}

function absDeviationSum(buf: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i] ?? 0;
    sum += b < 128 ? b : 256 - b;
  }
  return sum;
}

function applyFilter(
  type: number,
  raw: Uint8Array,
  prev: Uint8Array | undefined,
  bytesPerPixel: number,
  out: Uint8Array,
): void {
  const stride = raw.length;
  if (type === FILTER_NONE) {
    out.set(raw);
    return;
  }
  if (type === FILTER_SUB) {
    for (let i = 0; i < bytesPerPixel && i < stride; i++) {
      out[i] = raw[i] ?? 0;
    }
    for (let i = bytesPerPixel; i < stride; i++) {
      out[i] = ((raw[i] ?? 0) - (raw[i - bytesPerPixel] ?? 0)) & 0xff;
    }
    return;
  }
  if (type === FILTER_UP) {
    if (prev === undefined) {
      out.set(raw);
      return;
    }
    for (let i = 0; i < stride; i++) {
      out[i] = ((raw[i] ?? 0) - (prev[i] ?? 0)) & 0xff;
    }
    return;
  }
  if (type === FILTER_AVERAGE) {
    if (prev === undefined) {
      for (let i = 0; i < bytesPerPixel && i < stride; i++) {
        out[i] = raw[i] ?? 0;
      }
      for (let i = bytesPerPixel; i < stride; i++) {
        out[i] = ((raw[i] ?? 0) - ((raw[i - bytesPerPixel] ?? 0) >> 1)) & 0xff;
      }
      return;
    }
    for (let i = 0; i < bytesPerPixel && i < stride; i++) {
      out[i] = ((raw[i] ?? 0) - ((prev[i] ?? 0) >> 1)) & 0xff;
    }
    for (let i = bytesPerPixel; i < stride; i++) {
      out[i] = ((raw[i] ?? 0) - (((raw[i - bytesPerPixel] ?? 0) + (prev[i] ?? 0)) >> 1)) & 0xff;
    }
    return;
  }
  // FILTER_PAETH
  if (prev === undefined) {
    for (let i = 0; i < bytesPerPixel && i < stride; i++) {
      out[i] = raw[i] ?? 0;
    }
    for (let i = bytesPerPixel; i < stride; i++) {
      out[i] = ((raw[i] ?? 0) - (raw[i - bytesPerPixel] ?? 0)) & 0xff;
    }
    return;
  }
  for (let i = 0; i < bytesPerPixel && i < stride; i++) {
    out[i] = ((raw[i] ?? 0) - (prev[i] ?? 0)) & 0xff;
  }
  for (let i = bytesPerPixel; i < stride; i++) {
    const left = raw[i - bytesPerPixel] ?? 0;
    const up = prev[i] ?? 0;
    const upLeft = prev[i - bytesPerPixel] ?? 0;
    out[i] = ((raw[i] ?? 0) - paethPredictor(left, up, upLeft)) & 0xff;
  }
}

function filterTypeCode(strategy: Exclude<PngFilter, "adaptive">): number {
  switch (strategy) {
    case "none":
      return FILTER_NONE;
    case "sub":
      return FILTER_SUB;
    case "up":
      return FILTER_UP;
    case "average":
      return FILTER_AVERAGE;
    case "paeth":
      return FILTER_PAETH;
  }
}

/**
 * Reverse one scanline's PNG filter in place (`raw` has length `stride`).
 * Used by both streaming sequential decode and whole-buffer Adam7 unfiltering.
 */
export function unfilterScanline(
  type: number,
  raw: Uint8Array,
  prev: Uint8Array | undefined,
  stride: number,
  bytesPerPixel: number,
): void {
  if (type === FILTER_NONE) {
    return;
  }
  if (type === FILTER_SUB) {
    for (let i = bytesPerPixel; i < stride; i++) {
      raw[i] = ((raw[i] ?? 0) + (raw[i - bytesPerPixel] ?? 0)) & 0xff;
    }
    return;
  }
  if (type === FILTER_UP) {
    if (prev === undefined) {
      return;
    }
    for (let i = 0; i < stride; i++) {
      raw[i] = ((raw[i] ?? 0) + (prev[i] ?? 0)) & 0xff;
    }
    return;
  }
  if (type === FILTER_AVERAGE) {
    if (prev === undefined) {
      for (let i = bytesPerPixel; i < stride; i++) {
        raw[i] = ((raw[i] ?? 0) + ((raw[i - bytesPerPixel] ?? 0) >> 1)) & 0xff;
      }
      return;
    }
    for (let i = 0; i < bytesPerPixel && i < stride; i++) {
      raw[i] = ((raw[i] ?? 0) + ((prev[i] ?? 0) >> 1)) & 0xff;
    }
    for (let i = bytesPerPixel; i < stride; i++) {
      raw[i] = ((raw[i] ?? 0) + (((raw[i - bytesPerPixel] ?? 0) + (prev[i] ?? 0)) >> 1)) & 0xff;
    }
    return;
  }
  if (type === FILTER_PAETH) {
    if (prev === undefined) {
      for (let i = bytesPerPixel; i < stride; i++) {
        raw[i] = ((raw[i] ?? 0) + (raw[i - bytesPerPixel] ?? 0)) & 0xff;
      }
      return;
    }
    for (let i = 0; i < bytesPerPixel && i < stride; i++) {
      raw[i] = ((raw[i] ?? 0) + (prev[i] ?? 0)) & 0xff;
    }
    for (let i = bytesPerPixel; i < stride; i++) {
      const left = raw[i - bytesPerPixel] ?? 0;
      const up = prev[i] ?? 0;
      const upLeft = prev[i - bytesPerPixel] ?? 0;
      raw[i] = ((raw[i] ?? 0) + paethPredictor(left, up, upLeft)) & 0xff;
    }
    return;
  }
  throw pngError(`unsupported filter type ${type}`);
}

/**
 * Reverse the per-row filters in place: each row's bytes are overwritten with
 * the raw scanline (the filter-type byte is left as is). Returns one view per
 * row into `filtered`; no copy of the image is made, so decode peaks at the
 * inflated buffer plus the RGBA output.
 */
export function unfilterImage(
  filtered: Uint8Array,
  height: number,
  stride: number,
  bytesPerPixel: number,
): Uint8Array[] {
  const rowSize = 1 + stride;
  if (filtered.length !== height * rowSize) {
    throw pngError("inflated IDAT length does not match scanlines");
  }
  const lines: Uint8Array[] = [];
  let prev: Uint8Array | undefined;
  for (let y = 0; y < height; y++) {
    const rowStart = y * rowSize;
    const type = filtered[rowStart] ?? 0;
    const raw = filtered.subarray(rowStart + 1, rowStart + rowSize);
    unfilterScanline(type, raw, prev, stride, bytesPerPixel);
    lines.push(raw);
    prev = raw;
  }
  return lines;
}

/**
 * Filter scanlines produced one row at a time via `getRow(y, scratch)`. Keeps
 * only two row buffers (`prev` + `curr`) instead of materializing all packed
 * scanlines alongside the filtered output.
 */
export function filterRows(
  height: number,
  stride: number,
  bytesPerPixel: number,
  strategy: PngFilter,
  getRow: (y: number, dst: Uint8Array) => Uint8Array,
): Uint8Array {
  if (height === 0) {
    return new Uint8Array(0);
  }
  const out = new Uint8Array(height * (1 + stride));
  let bufA = new Uint8Array(stride);
  let bufB = new Uint8Array(stride);
  let prev: Uint8Array | undefined;

  if (strategy !== "adaptive") {
    const type = filterTypeCode(strategy);
    for (let y = 0; y < height; y++) {
      const raw = getRow(y, bufA);
      const rowStart = y * (1 + stride);
      out[rowStart] = type;
      applyFilter(
        type,
        raw,
        prev,
        bytesPerPixel,
        out.subarray(rowStart + 1, rowStart + 1 + stride),
      );
      prev = raw;
      const tmp = bufA;
      bufA = bufB;
      bufB = tmp;
    }
    return out;
  }

  const scratches = [
    new Uint8Array(stride),
    new Uint8Array(stride),
    new Uint8Array(stride),
    new Uint8Array(stride),
    new Uint8Array(stride),
  ];

  for (let y = 0; y < height; y++) {
    const raw = getRow(y, bufA);
    let bestType = FILTER_NONE;
    let bestScore = Infinity;
    for (let type = FILTER_NONE; type <= FILTER_PAETH; type++) {
      const scratch = scratches[type]!;
      applyFilter(type, raw, prev, bytesPerPixel, scratch);
      const score = absDeviationSum(scratch);
      if (score < bestScore) {
        bestScore = score;
        bestType = type;
      }
    }
    const rowStart = y * (1 + stride);
    out[rowStart] = bestType;
    out.set(scratches[bestType]!, rowStart + 1);
    prev = raw;
    const tmp = bufA;
    bufA = bufB;
    bufB = tmp;
  }

  return out;
}
