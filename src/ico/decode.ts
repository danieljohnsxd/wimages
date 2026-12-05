import { decodeBmpDib } from "../bmp/decode.ts";
import { checkDimensions, DEFAULT_MAX_PIXELS, type DecodeLimits } from "../limits.ts";
import type { PixelBuffer } from "../pixels.ts";
import { hasPngSignature, parsePngChunks } from "../png/chunk.ts";
import { checkPngDecodeBudget, decodePng, parsePngIhdr } from "../png/decode.ts";

const MAX_ICO_ENTRIES = 256;

export type IcoDecodeResult = {
  readonly images: PixelBuffer[];
};

type IcoEntry = {
  readonly width: number;
  readonly height: number;
  readonly bitCount: number;
  readonly isPng: boolean;
  readonly slice: Uint8Array;
};

function icoError(message: string): Error {
  return new Error(`ICO: ${message}`);
}

function u16(b: Uint8Array, o: number): number {
  const lo = b[o];
  const hi = b[o + 1];
  if (lo === undefined || hi === undefined) {
    throw icoError("truncated header");
  }
  return lo | (hi << 8);
}

function u32(b: Uint8Array, o: number): number {
  const b0 = b[o];
  const b1 = b[o + 1];
  const b2 = b[o + 2];
  const b3 = b[o + 3];
  if (b0 === undefined || b1 === undefined || b2 === undefined || b3 === undefined) {
    throw icoError("truncated header");
  }
  return (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0;
}

/**
 * Strict ICO sniff: `00 00 01 00`, `1..256` entries, and the first directory
 * entry points inside the buffer past the directory table (avoids false matches
 * on arbitrary binary streams starting with `00 00 01 00`).
 */
export function hasIcoSignature(bytes: Uint8Array): boolean {
  if (bytes.length < 22) {
    return false;
  }
  if (bytes[0] !== 0 || bytes[1] !== 0 || bytes[2] !== 1 || bytes[3] !== 0) {
    return false;
  }
  const count = (bytes[4] ?? 0) | ((bytes[5] ?? 0) << 8);
  if (count < 1 || count > MAX_ICO_ENTRIES) {
    return false;
  }
  const dirEnd = 6 + count * 16;
  if (dirEnd > bytes.length) {
    return false;
  }
  const size = u32(bytes, 6 + 8);
  const offset = u32(bytes, 6 + 12);
  return size > 0 && offset >= dirEnd && offset + size <= bytes.length;
}

function parseIcoDirectory(bytes: Uint8Array): IcoEntry[] {
  if (bytes.length < 6) {
    throw icoError("truncated header");
  }
  if (u16(bytes, 0) !== 0 || u16(bytes, 2) !== 1) {
    throw icoError("invalid signature");
  }
  const count = u16(bytes, 4);
  if (count < 1) {
    throw icoError("icon directory is empty");
  }
  if (count > MAX_ICO_ENTRIES) {
    throw icoError(`more than ${MAX_ICO_ENTRIES} images`);
  }
  const dirEnd = 6 + count * 16;
  if (dirEnd > bytes.length) {
    throw icoError("truncated directory");
  }

  const entries: IcoEntry[] = [];
  for (let i = 0; i < count; i++) {
    const o = 6 + i * 16;
    const rawW = bytes[o] ?? 0;
    const rawH = bytes[o + 1] ?? 0;
    const bitCount = u16(bytes, o + 6);
    const size = u32(bytes, o + 8);
    const offset = u32(bytes, o + 12);
    if (size === 0 || offset < dirEnd || offset + size > bytes.length) {
      throw icoError("entry points outside file");
    }
    const slice = bytes.subarray(offset, offset + size);
    entries.push({
      width: rawW === 0 ? 256 : rawW,
      height: rawH === 0 ? 256 : rawH,
      bitCount,
      isPng: hasPngSignature(slice),
      slice,
    });
  }
  return entries;
}

function pickBestEntry(entries: readonly IcoEntry[]): IcoEntry {
  let best = entries[0];
  if (best === undefined) {
    throw icoError("icon directory is empty");
  }
  let bestArea = best.width * best.height;
  for (let i = 1; i < entries.length; i++) {
    const e = entries[i];
    if (e === undefined) {
      continue;
    }
    const area = e.width * e.height;
    if (
      area > bestArea ||
      (area === bestArea && e.bitCount > best.bitCount) ||
      (area === bestArea && e.bitCount === best.bitCount && e.isPng && !best.isPng)
    ) {
      best = e;
      bestArea = area;
    }
  }
  return best;
}

function decodeEntry(entry: IcoEntry, maxPixels: number): PixelBuffer {
  if (entry.isPng) {
    return decodePng(entry.slice, { maxPixels });
  }
  return decodeBmpDib(entry.slice, { icoMask: true, maxPixels });
}

/**
 * Inspect the best (largest) entry of an ICO file without decoding pixels.
 * Reads actual dimensions from the embedded PNG IHDR or BMP DIB header.
 */
export function peekIcoBestHeader(
  bytes: Uint8Array,
  maxPixels?: number,
): { readonly width: number; readonly height: number } {
  const best = pickBestEntry(parseIcoDirectory(bytes));
  if (best.isPng) {
    const chunks = parsePngChunks(best.slice, {
      stopBeforeIdat: true,
      onIhdr: (data) => {
        checkPngDecodeBudget(parsePngIhdr(data), maxPixels);
      },
    });
    const ihdr = chunks[0];
    if (ihdr === undefined || ihdr.type !== "IHDR") {
      throw icoError("embedded PNG is missing IHDR");
    }
    const h = parsePngIhdr(ihdr.data);
    return { width: h.width, height: h.height };
  }
  // Validate DIB header dimensions directly (width at +4, height at +8 is 2× icon height).
  if (best.slice.length < 12) {
    throw icoError("truncated embedded DIB");
  }
  const dibSize = u32(best.slice, 0);
  let width: number;
  let rawH: number;
  if (dibSize === 12) {
    width = u16(best.slice, 4);
    rawH = u16(best.slice, 6);
  } else if (dibSize >= 40 && best.slice.length >= 16) {
    width = u32(best.slice, 4) | 0;
    rawH = u32(best.slice, 8) | 0;
  } else {
    throw icoError("invalid embedded DIB header");
  }
  if (width <= 0 || rawH === 0 || rawH === -2147483648) {
    throw icoError("invalid embedded DIB dimensions");
  }
  const absH = rawH < 0 ? -rawH : rawH;
  const height = Math.max(1, absH >> 1);
  checkDimensions("ICO", width, height, maxPixels);
  return { width, height };
}

/** Decode only the largest (highest-resolution) icon in an ICO file. */
export function decodeIcoBest(bytes: Uint8Array, options?: DecodeLimits): PixelBuffer {
  const maxPixels = options?.maxPixels ?? DEFAULT_MAX_PIXELS;
  const best = pickBestEntry(parseIcoDirectory(bytes));
  return decodeEntry(best, maxPixels);
}

/** Decode all icon images in an ICO file (PNG-wrapped and BMP-DIB-wrapped) to RGBA. */
export function decodeIco(bytes: Uint8Array, options?: DecodeLimits): IcoDecodeResult {
  const maxPixels = options?.maxPixels ?? DEFAULT_MAX_PIXELS;
  if (!Number.isFinite(maxPixels) || maxPixels <= 0) {
    throw icoError("maxPixels must be a positive number");
  }
  const entries = parseIcoDirectory(bytes);
  const images: PixelBuffer[] = [];
  let usedPixels = 0;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry === undefined) {
      continue;
    }
    const remaining = maxPixels - usedPixels;
    if (remaining <= 0) {
      throw icoError(`exceeds maxPixels (${maxPixels})`);
    }
    const img = decodeEntry(entry, remaining);
    usedPixels += img.width * img.height;
    if (usedPixels > maxPixels) {
      throw icoError(`total icon pixels (${usedPixels}) exceed maxPixels (${maxPixels})`);
    }
    images.push(img);
  }
  return { images };
}
