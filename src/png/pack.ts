import type { ColorAnalysis } from "./color.ts";
import { pngRangeError } from "./error.ts";

export type PackedMeta = {
  readonly stride: number;
  readonly bytesPerPixel: number;
  readonly plte?: Uint8Array;
  readonly trns?: Uint8Array;
  /** Fill `dst` (length `stride`) with packed row `y`, or return a zero-copy view of `data`. */
  readonly getRow: (y: number, dst: Uint8Array) => Uint8Array;
};

function bitsPerPixel(analysis: ColorAnalysis): number {
  switch (analysis.kind) {
    case "gray":
    case "palette":
      return analysis.bitDepth;
    case "gray-alpha":
      return 16;
    case "rgb":
      return 24;
    case "rgba":
      return 32;
  }
}

function graySample(value: number, bitDepth: 1 | 2 | 4 | 8): number {
  if (bitDepth === 8) {
    return value;
  }
  if (bitDepth === 1) {
    return value === 255 ? 1 : 0;
  }
  if (bitDepth === 2) {
    return (value / 85) | 0;
  }
  return (value / 17) | 0;
}

function packMsbFirstInto(
  samples: Uint8Array,
  width: number,
  bitDepth: 1 | 2 | 4,
  out: Uint8Array,
): void {
  const mask = (1 << bitDepth) - 1;
  let acc = 0;
  let bitsLeft = 8;
  let byteIndex = 0;
  for (let x = 0; x < width; x++) {
    const sample = (samples[x] ?? 0) & mask;
    bitsLeft -= bitDepth;
    acc |= sample << bitsLeft;
    if (bitsLeft === 0) {
      out[byteIndex] = acc;
      byteIndex += 1;
      acc = 0;
      bitsLeft = 8;
    }
  }
  if (bitsLeft !== 8) {
    out[byteIndex] = acc;
  }
}

function rgbaKey(r: number, g: number, b: number, a: number): number {
  return ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
}

function buildPaletteChunks(palette: readonly number[]): {
  readonly plte: Uint8Array;
  readonly trns?: Uint8Array;
} {
  const plte = new Uint8Array(palette.length * 3);
  const alphas = new Uint8Array(palette.length);
  let lastTransparent = -1;
  for (let i = 0; i < palette.length; i++) {
    const color = palette[i] ?? 0;
    plte[i * 3] = (color >>> 24) & 0xff;
    plte[i * 3 + 1] = (color >>> 16) & 0xff;
    plte[i * 3 + 2] = (color >>> 8) & 0xff;
    const alpha = color & 0xff;
    alphas[i] = alpha;
    if (alpha !== 255) {
      lastTransparent = i;
    }
  }
  if (lastTransparent < 0) {
    return { plte };
  }
  return { plte, trns: alphas.subarray(0, lastTransparent + 1) };
}

/**
 * Prepare row-streaming scanline packing (no full-image intermediate copy).
 * Call `getRow(y, scratch)` sequentially for each row `y = 0 .. height - 1`.
 */
export function prepareRowPacker(
  data: Uint8Array,
  width: number,
  height: number,
  analysis: ColorAnalysis,
): PackedMeta {
  if (data.length !== width * height * 4) {
    throw pngRangeError("RGBA data length must equal width * height * 4");
  }

  const bppBits = bitsPerPixel(analysis);
  const bytesPerPixel = Math.max(1, Math.floor(bppBits / 8));
  const stride = Math.ceil((width * bppBits) / 8);

  if (analysis.kind === "rgba") {
    return {
      stride,
      bytesPerPixel,
      getRow(y: number): Uint8Array {
        const start = y * width * 4;
        return data.subarray(start, start + width * 4);
      },
    };
  }

  if (analysis.kind === "rgb") {
    return {
      stride,
      bytesPerPixel,
      getRow(y: number, dst: Uint8Array): Uint8Array {
        const row = y * width * 4;
        let si = row;
        let di = 0;
        for (let x = 0; x < width; x++) {
          dst[di] = data[si] ?? 0;
          dst[di + 1] = data[si + 1] ?? 0;
          dst[di + 2] = data[si + 2] ?? 0;
          si += 4;
          di += 3;
        }
        return dst;
      },
    };
  }

  if (analysis.kind === "gray-alpha") {
    return {
      stride,
      bytesPerPixel,
      getRow(y: number, dst: Uint8Array): Uint8Array {
        const row = y * width * 4;
        let si = row;
        let di = 0;
        for (let x = 0; x < width; x++) {
          dst[di] = data[si] ?? 0;
          dst[di + 1] = data[si + 3] ?? 0;
          si += 4;
          di += 2;
        }
        return dst;
      },
    };
  }

  if (analysis.kind === "gray") {
    const depth = analysis.bitDepth;
    const samples = depth === 8 ? undefined : new Uint8Array(width);
    return {
      stride,
      bytesPerPixel,
      getRow(y: number, dst: Uint8Array): Uint8Array {
        const row = y * width * 4;
        if (depth === 8) {
          for (let x = 0; x < width; x++) {
            dst[x] = data[row + (x << 2)] ?? 0;
          }
          return dst;
        }
        const buf = samples!;
        for (let x = 0; x < width; x++) {
          buf[x] = graySample(data[row + (x << 2)] ?? 0, depth);
        }
        packMsbFirstInto(buf, width, depth, dst);
        return dst;
      },
    };
  }

  const indexOf = new Map<number, number>();
  for (let i = 0; i < analysis.palette.length; i++) {
    const color = analysis.palette[i];
    if (color !== undefined) {
      indexOf.set(color, i);
    }
  }
  const depth = analysis.bitDepth;
  const samples = depth === 8 ? undefined : new Uint8Array(width);
  const chunks = buildPaletteChunks(analysis.palette);

  const getRow = (y: number, dst: Uint8Array): Uint8Array => {
    const row = y * width * 4;
    const target = depth === 8 ? dst : samples!;
    for (let x = 0; x < width; x++) {
      const src = row + (x << 2);
      const key = rgbaKey(
        data[src] ?? 0,
        data[src + 1] ?? 0,
        data[src + 2] ?? 0,
        data[src + 3] ?? 0,
      );
      const index = indexOf.get(key);
      if (index === undefined) {
        throw pngRangeError("pixel color is not in the palette");
      }
      target[x] = index;
    }
    if (depth !== 8) {
      packMsbFirstInto(target, width, depth, dst);
    }
    return dst;
  };

  if (chunks.trns === undefined) {
    return { stride, bytesPerPixel, plte: chunks.plte, getRow };
  }
  return { stride, bytesPerPixel, plte: chunks.plte, trns: chunks.trns, getRow };
}
