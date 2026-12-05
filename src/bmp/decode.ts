import { checkDimensions, type DecodeLimits } from "../limits.ts";
import type { PixelBuffer } from "../pixels.ts";

const BI_RGB = 0;
const BI_RLE8 = 1;
const BI_RLE4 = 2;
const BI_BITFIELDS = 3;
const BI_ALPHABITFIELDS = 6;

export type BmpHeaderInfo = {
  readonly width: number;
  readonly height: number;
  readonly bitCount: number;
  readonly compression: number;
  readonly topDown: boolean;
};

type ParsedDib = {
  readonly width: number;
  readonly height: number;
  readonly bitCount: number;
  readonly compression: number;
  readonly topDown: boolean;
  readonly paletteOffset: number;
  readonly paletteEntrySize: number;
  readonly paletteCount: number;
  readonly dataOffset: number;
  readonly rMask: number;
  readonly gMask: number;
  readonly bMask: number;
  readonly aMask: number;
  readonly explicitAlphaMask: boolean;
};

function bmpError(message: string): Error {
  return new Error(`BMP: ${message}`);
}

function u16(b: Uint8Array, o: number): number {
  const lo = b[o];
  const hi = b[o + 1];
  if (lo === undefined || hi === undefined) {
    throw bmpError("truncated header");
  }
  return lo | (hi << 8);
}

function u32(b: Uint8Array, o: number): number {
  const b0 = b[o];
  const b1 = b[o + 1];
  const b2 = b[o + 2];
  const b3 = b[o + 3];
  if (b0 === undefined || b1 === undefined || b2 === undefined || b3 === undefined) {
    throw bmpError("truncated header");
  }
  return (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0;
}

function i32(b: Uint8Array, o: number): number {
  return u32(b, o) | 0;
}

function maskShiftScale(mask: number): { readonly shift: number; readonly max: number } {
  if (mask === 0) {
    return { shift: 0, max: 0 };
  }
  let m = mask >>> 0;
  let shift = 0;
  while ((m & 1) === 0) {
    m >>>= 1;
    shift += 1;
  }
  return { shift, max: m };
}

function extractMask(v: number, mask: number, shift: number, max: number): number {
  if (max === 0) {
    return 0;
  }
  const raw = ((v & mask) >>> shift) >>> 0;
  if (max === 255) {
    return raw & 255;
  }
  return Math.round((raw * 255) / max);
}

function parseDibHeader(
  bytes: Uint8Array,
  dibOffset: number,
  fileDataOffset: number | undefined,
  icoHalfHeight: boolean,
  maxPixels: number | undefined,
): ParsedDib {
  if (dibOffset + 12 > bytes.length) {
    throw bmpError("truncated DIB header");
  }
  const dibSize = u32(bytes, dibOffset);
  if (dibOffset + dibSize > bytes.length) {
    throw bmpError("truncated DIB header");
  }

  let width: number;
  let rawHeight: number;
  let planes: number;
  let bitCount: number;
  let compression = BI_RGB;
  let colorsUsed = 0;
  let paletteEntrySize = 4;
  let rMask = 0;
  let gMask = 0;
  let bMask = 0;
  let aMask = 0;
  let explicitAlphaMask = false;
  let maskEndOffset = dibOffset + dibSize;

  if (dibSize === 12) {
    // BITMAPCOREHEADER (OS/2 1.x)
    width = u16(bytes, dibOffset + 4);
    rawHeight = u16(bytes, dibOffset + 6);
    planes = u16(bytes, dibOffset + 8);
    bitCount = u16(bytes, dibOffset + 10);
    paletteEntrySize = 3;
  } else if (dibSize >= 40) {
    width = i32(bytes, dibOffset + 4);
    rawHeight = i32(bytes, dibOffset + 8);
    planes = u16(bytes, dibOffset + 12);
    bitCount = u16(bytes, dibOffset + 14);
    compression = u32(bytes, dibOffset + 16);
    colorsUsed = u32(bytes, dibOffset + 32);
  } else {
    throw bmpError(`unsupported DIB header size ${dibSize}`);
  }

  if (planes !== 1) {
    throw bmpError(`invalid plane count ${planes}`);
  }
  if (width <= 0 || rawHeight === 0 || rawHeight === -2147483648) {
    throw bmpError(`invalid dimensions ${width}x${rawHeight}`);
  }
  const topDown = rawHeight < 0;
  let height = topDown ? -rawHeight : rawHeight;
  if (icoHalfHeight) {
    if (height < 2 || (height & 1) !== 0) {
      // Standard ICO DIB stores XOR + AND mask (height = 2 * iconHeight).
      height = Math.max(1, height >> 1);
    } else {
      height = height >> 1;
    }
  }
  checkDimensions("BMP", width, height, maxPixels);

  if (
    bitCount !== 1 &&
    bitCount !== 4 &&
    bitCount !== 8 &&
    bitCount !== 16 &&
    bitCount !== 24 &&
    bitCount !== 32
  ) {
    throw bmpError(`unsupported bit depth ${bitCount}`);
  }
  if (
    compression !== BI_RGB &&
    compression !== BI_RLE8 &&
    compression !== BI_RLE4 &&
    compression !== BI_BITFIELDS &&
    compression !== BI_ALPHABITFIELDS
  ) {
    throw bmpError(`unsupported compression ${compression}`);
  }
  if (compression === BI_RLE8 && bitCount !== 8) {
    throw bmpError("RLE8 requires 8-bit depth");
  }
  if (compression === BI_RLE4 && bitCount !== 4) {
    throw bmpError("RLE4 requires 4-bit depth");
  }
  if (
    (compression === BI_BITFIELDS || compression === BI_ALPHABITFIELDS) &&
    bitCount !== 16 &&
    bitCount !== 32
  ) {
    throw bmpError("bitfields require 16-bit or 32-bit depth");
  }

  if (compression === BI_BITFIELDS || compression === BI_ALPHABITFIELDS) {
    // For BITMAPINFOHEADER (40 bytes), masks immediately follow the 40-byte header.
    // For V2 (52), V3 (56), V4 (108), V5 (124), masks live inside the header at +40.
    const maskBase = dibOffset + 40;
    const hasAlphaMask = compression === BI_ALPHABITFIELDS || dibSize >= 56;
    const maskBytes = hasAlphaMask ? 16 : 12;
    if (maskBase + maskBytes > bytes.length) {
      throw bmpError("truncated bitfields");
    }
    rMask = u32(bytes, maskBase);
    gMask = u32(bytes, maskBase + 4);
    bMask = u32(bytes, maskBase + 8);
    if (hasAlphaMask) {
      aMask = u32(bytes, maskBase + 12);
      explicitAlphaMask = true;
    }
    if (dibSize === 40 || (dibSize === 52 && hasAlphaMask)) {
      maskEndOffset = maskBase + maskBytes;
    }
  } else if (bitCount === 16) {
    // Default BI_RGB 16-bit is X1R5G5B5.
    rMask = 0x7c00;
    gMask = 0x03e0;
    bMask = 0x001f;
  } else if (bitCount === 32) {
    rMask = 0x00ff0000;
    gMask = 0x0000ff00;
    bMask = 0x000000ff;
    aMask = 0xff000000;
  }

  const paletteOffset = maskEndOffset;
  let paletteCount = 0;
  if (bitCount <= 8) {
    const maxColors = 1 << bitCount;
    paletteCount = colorsUsed === 0 ? maxColors : colorsUsed;
    if (paletteCount > maxColors) {
      throw bmpError(`palette size ${paletteCount} exceeds ${maxColors}`);
    }
    if (paletteOffset + paletteCount * paletteEntrySize > bytes.length) {
      throw bmpError("truncated color table");
    }
  }

  const defaultDataOffset = paletteOffset + paletteCount * paletteEntrySize;
  const dataOffset = fileDataOffset ?? defaultDataOffset;
  if (dataOffset < dibOffset + dibSize || dataOffset > bytes.length) {
    throw bmpError("invalid pixel data offset");
  }

  return {
    width,
    height,
    bitCount,
    compression,
    topDown,
    paletteOffset,
    paletteEntrySize,
    paletteCount,
    dataOffset,
    rMask,
    gMask,
    bMask,
    aMask,
    explicitAlphaMask,
  };
}

function parseBmpFileHeader(bytes: Uint8Array, maxPixels: number | undefined): ParsedDib {
  if (bytes.length < 26) {
    throw bmpError("truncated header");
  }
  if (bytes[0] !== 0x42 || bytes[1] !== 0x4d) {
    throw bmpError("invalid signature");
  }
  const fileDataOffset = u32(bytes, 10);
  return parseDibHeader(bytes, 14, fileDataOffset, false, maxPixels);
}

/** Parse BMP dimensions from header alone without allocating pixel buffers. */
export function peekBmpHeader(bytes: Uint8Array, maxPixels?: number): BmpHeaderInfo {
  const dib = parseBmpFileHeader(bytes, maxPixels);
  return {
    width: dib.width,
    height: dib.height,
    bitCount: dib.bitCount,
    compression: dib.compression,
    topDown: dib.topDown,
  };
}

function readPalette(bytes: Uint8Array, dib: ParsedDib): Uint8Array {
  const out = new Uint8Array(256 * 4);
  for (let i = 0; i < dib.paletteCount; i++) {
    const o = dib.paletteOffset + i * dib.paletteEntrySize;
    const d = i * 4;
    out[d] = bytes[o + 2] ?? 0; // R
    out[d + 1] = bytes[o + 1] ?? 0; // G
    out[d + 2] = bytes[o] ?? 0; // B
    out[d + 3] = 255;
  }
  return out;
}

function rowStride(width: number, bitCount: number): number {
  return Math.floor((width * bitCount + 31) / 32) * 4;
}

/** Detect whether an uncompressed 32-bit BMP actually carries non-zero alpha values. */
function detect32BitAlpha(bytes: Uint8Array, dib: ParsedDib): boolean {
  if (dib.bitCount !== 32) {
    return false;
  }
  if (dib.explicitAlphaMask) {
    return dib.aMask !== 0;
  }
  const stride = rowStride(dib.width, 32);
  const aShift = maskShiftScale(dib.aMask).shift;
  for (let y = 0; y < dib.height; y++) {
    const rowOff = dib.dataOffset + y * stride;
    for (let x = 0; x < dib.width; x++) {
      const o = rowOff + (x << 2);
      const px = u32(bytes, o);
      if ((px & dib.aMask) >>> aShift !== 0) {
        return true;
      }
    }
  }
  return false;
}

function decodeUncompressedRow(
  bytes: Uint8Array,
  rowOff: number,
  dib: ParsedDib,
  palette: Uint8Array | undefined,
  useAlpha: boolean,
  rSpec: { readonly shift: number; readonly max: number },
  gSpec: { readonly shift: number; readonly max: number },
  bSpec: { readonly shift: number; readonly max: number },
  aSpec: { readonly shift: number; readonly max: number },
  outRow: Uint8Array,
): void {
  const width = dib.width;
  const bpp = dib.bitCount;
  if (bpp === 24) {
    for (let x = 0; x < width; x++) {
      const s = rowOff + x * 3;
      const d = x << 2;
      outRow[d] = bytes[s + 2] ?? 0;
      outRow[d + 1] = bytes[s + 1] ?? 0;
      outRow[d + 2] = bytes[s] ?? 0;
      outRow[d + 3] = 255;
    }
    return;
  }
  if (bpp === 32) {
    const standardBgra =
      dib.rMask === 0x00ff0000 &&
      dib.gMask === 0x0000ff00 &&
      dib.bMask === 0x000000ff &&
      dib.aMask === 0xff000000;
    if (standardBgra) {
      for (let x = 0; x < width; x++) {
        const s = rowOff + (x << 2);
        const d = x << 2;
        outRow[d] = bytes[s + 2] ?? 0;
        outRow[d + 1] = bytes[s + 1] ?? 0;
        outRow[d + 2] = bytes[s] ?? 0;
        outRow[d + 3] = useAlpha ? (bytes[s + 3] ?? 0) : 255;
      }
      return;
    }
    for (let x = 0; x < width; x++) {
      const px = u32(bytes, rowOff + (x << 2));
      const d = x << 2;
      outRow[d] = extractMask(px, dib.rMask, rSpec.shift, rSpec.max);
      outRow[d + 1] = extractMask(px, dib.gMask, gSpec.shift, gSpec.max);
      outRow[d + 2] = extractMask(px, dib.bMask, bSpec.shift, bSpec.max);
      outRow[d + 3] = useAlpha ? extractMask(px, dib.aMask, aSpec.shift, aSpec.max) : 255;
    }
    return;
  }
  if (bpp === 16) {
    for (let x = 0; x < width; x++) {
      const px = u16(bytes, rowOff + (x << 1));
      const d = x << 2;
      outRow[d] = extractMask(px, dib.rMask, rSpec.shift, rSpec.max);
      outRow[d + 1] = extractMask(px, dib.gMask, gSpec.shift, gSpec.max);
      outRow[d + 2] = extractMask(px, dib.bMask, bSpec.shift, bSpec.max);
      outRow[d + 3] =
        dib.explicitAlphaMask && dib.aMask !== 0
          ? extractMask(px, dib.aMask, aSpec.shift, aSpec.max)
          : 255;
    }
    return;
  }

  if (palette === undefined) {
    throw bmpError("missing color table");
  }
  const pal = palette;
  if (bpp === 8) {
    for (let x = 0; x < width; x++) {
      const idx = (bytes[rowOff + x] ?? 0) << 2;
      const d = x << 2;
      outRow[d] = pal[idx] ?? 0;
      outRow[d + 1] = pal[idx + 1] ?? 0;
      outRow[d + 2] = pal[idx + 2] ?? 0;
      outRow[d + 3] = 255;
    }
    return;
  }
  if (bpp === 4) {
    for (let x = 0; x < width; x++) {
      const byte = bytes[rowOff + (x >> 1)] ?? 0;
      const idx = ((x & 1) === 0 ? (byte >> 4) & 0x0f : byte & 0x0f) << 2;
      const d = x << 2;
      outRow[d] = pal[idx] ?? 0;
      outRow[d + 1] = pal[idx + 1] ?? 0;
      outRow[d + 2] = pal[idx + 2] ?? 0;
      outRow[d + 3] = 255;
    }
    return;
  }
  // 1 bpp
  for (let x = 0; x < width; x++) {
    const byte = bytes[rowOff + (x >> 3)] ?? 0;
    const idx = ((byte >> (7 - (x & 7))) & 1) << 2;
    const d = x << 2;
    outRow[d] = pal[idx] ?? 0;
    outRow[d + 1] = pal[idx + 1] ?? 0;
    outRow[d + 2] = pal[idx + 2] ?? 0;
    outRow[d + 3] = 255;
  }
}

function decodeRle(bytes: Uint8Array, dib: ParsedDib, palette: Uint8Array): Uint8Array {
  const { width, height, compression } = dib;
  const out = new Uint8Array(width * height * 4);
  // Fill default alpha 255 for pixels skipped by RLE delta moves.
  for (let i = 3; i < out.length; i += 4) {
    out[i] = 255;
  }
  let pos = dib.dataOffset;
  let x = 0;
  let y = 0;

  const put = (px: number, py: number, idx: number): void => {
    if (px < 0 || px >= width || py < 0 || py >= height) {
      return;
    }
    const outY = dib.topDown ? py : height - 1 - py;
    const d = (outY * width + px) * 4;
    const p = (idx & 0xff) << 2;
    out[d] = palette[p] ?? 0;
    out[d + 1] = palette[p + 1] ?? 0;
    out[d + 2] = palette[p + 2] ?? 0;
    out[d + 3] = 255;
  };

  while (pos < bytes.length && y < height) {
    const count = bytes[pos];
    const value = bytes[pos + 1];
    if (count === undefined || value === undefined) {
      throw bmpError("truncated RLE data");
    }
    pos += 2;
    if (count === 0) {
      if (value === 0) {
        // End of line
        x = 0;
        y += 1;
        continue;
      }
      if (value === 1) {
        // End of bitmap
        break;
      }
      if (value === 2) {
        // Delta
        const dx = bytes[pos];
        const dy = bytes[pos + 1];
        if (dx === undefined || dy === undefined) {
          throw bmpError("truncated RLE delta");
        }
        pos += 2;
        x += dx;
        y += dy;
        continue;
      }
      // Absolute mode: `value` literal pixels, word-aligned.
      const byteLen = compression === BI_RLE8 ? value : (value + 1) >> 1;
      if (pos + byteLen > bytes.length) {
        throw bmpError("truncated RLE absolute run");
      }
      if (compression === BI_RLE8) {
        for (let i = 0; i < value; i++) {
          put(x, y, bytes[pos + i] ?? 0);
          x += 1;
        }
      } else {
        for (let i = 0; i < value; i++) {
          const b = bytes[pos + (i >> 1)] ?? 0;
          put(x, y, (i & 1) === 0 ? (b >> 4) & 0x0f : b & 0x0f);
          x += 1;
        }
      }
      pos += byteLen + (byteLen & 1);
      continue;
    }

    if (compression === BI_RLE8) {
      for (let i = 0; i < count; i++) {
        put(x, y, value);
        x += 1;
      }
    } else {
      const hi = (value >> 4) & 0x0f;
      const lo = value & 0x0f;
      for (let i = 0; i < count; i++) {
        put(x, y, (i & 1) === 0 ? hi : lo);
        x += 1;
      }
    }
  }
  return out;
}

function decodeDibInternal(
  bytes: Uint8Array,
  dib: ParsedDib,
  applyIcoAndMask: boolean,
): PixelBuffer {
  const { width, height } = dib;
  const palette = dib.bitCount <= 8 ? readPalette(bytes, dib) : undefined;

  if (dib.compression === BI_RLE8 || dib.compression === BI_RLE4) {
    if (palette === undefined) {
      throw bmpError("missing color table");
    }
    return { width, height, data: decodeRle(bytes, dib, palette) };
  }

  const stride = rowStride(width, dib.bitCount);
  const xorBytes = stride * height;
  if (dib.dataOffset + xorBytes > bytes.length) {
    throw bmpError("truncated pixel data");
  }

  const useAlpha = detect32BitAlpha(bytes, dib);
  const rSpec = maskShiftScale(dib.rMask);
  const gSpec = maskShiftScale(dib.gMask);
  const bSpec = maskShiftScale(dib.bMask);
  const aSpec = maskShiftScale(dib.aMask);

  const out = new Uint8Array(width * height * 4);
  const rowBuf = new Uint8Array(width * 4);
  for (let y = 0; y < height; y++) {
    const srcRowIdx = dib.topDown ? y : height - 1 - y;
    decodeUncompressedRow(
      bytes,
      dib.dataOffset + srcRowIdx * stride,
      dib,
      palette,
      useAlpha,
      rSpec,
      gSpec,
      bSpec,
      aSpec,
      rowBuf,
    );
    out.set(rowBuf, y * width * 4);
  }

  // ICO DIB entries include a 1-bpp bottom-up AND transparency mask immediately
  // after the XOR pixel data. Apply it whenever the XOR image has no real alpha.
  const hasXorAlpha = useAlpha || (dib.bitCount === 16 && dib.explicitAlphaMask && dib.aMask !== 0);
  if (applyIcoAndMask && !hasXorAlpha) {
    const maskOffset = dib.dataOffset + xorBytes;
    const maskStride = rowStride(width, 1);
    if (maskOffset + maskStride * height <= bytes.length) {
      for (let y = 0; y < height; y++) {
        const maskRow = maskOffset + (height - 1 - y) * maskStride;
        for (let x = 0; x < width; x++) {
          const bit = ((bytes[maskRow + (x >> 3)] ?? 0) >> (7 - (x & 7))) & 1;
          if (bit === 1) {
            out[(y * width + x) * 4 + 3] = 0;
          }
        }
      }
    }
  }

  return { width, height, data: out };
}

/** Decode a raw BMP DIB (as embedded inside ICO entries, without the 14-byte BM file header). */
export function decodeBmpDib(
  bytes: Uint8Array,
  options?: DecodeLimits & { readonly icoMask?: boolean },
): PixelBuffer {
  const icoMask = options?.icoMask === true;
  const dib = parseDibHeader(bytes, 0, undefined, icoMask, options?.maxPixels);
  return decodeDibInternal(bytes, dib, icoMask);
}

/**
 * Stream BMP rows `0 .. height - 1` directly into `onRow` without materializing
 * a full RGBA buffer for uncompressed BMPs (both top-down and bottom-up).
 */
export function decodeBmpToRows(
  bytes: Uint8Array,
  options: DecodeLimits | undefined,
  onHeader: (info: {
    readonly width: number;
    readonly height: number;
    readonly opaque: boolean;
  }) => void,
  onRow: (y: number, rgbaRow: Uint8Array) => void,
): { readonly width: number; readonly height: number } {
  const dib = parseBmpFileHeader(bytes, options?.maxPixels);
  const { width, height } = dib;
  const palette = dib.bitCount <= 8 ? readPalette(bytes, dib) : undefined;

  if (dib.compression === BI_RLE8 || dib.compression === BI_RLE4) {
    if (palette === undefined) {
      throw bmpError("missing color table");
    }
    const full = decodeRle(bytes, dib, palette);
    onHeader({ width, height, opaque: true });
    const rowBytes = width * 4;
    for (let y = 0; y < height; y++) {
      onRow(y, full.subarray(y * rowBytes, (y + 1) * rowBytes));
    }
    return { width, height };
  }

  const stride = rowStride(width, dib.bitCount);
  if (dib.dataOffset + stride * height > bytes.length) {
    throw bmpError("truncated pixel data");
  }

  const useAlpha = detect32BitAlpha(bytes, dib);
  const has16Alpha = dib.bitCount === 16 && dib.explicitAlphaMask && dib.aMask !== 0;
  onHeader({ width, height, opaque: !useAlpha && !has16Alpha });

  const rSpec = maskShiftScale(dib.rMask);
  const gSpec = maskShiftScale(dib.gMask);
  const bSpec = maskShiftScale(dib.bMask);
  const aSpec = maskShiftScale(dib.aMask);
  const rowBuf = new Uint8Array(width * 4);
  for (let y = 0; y < height; y++) {
    const srcRowIdx = dib.topDown ? y : height - 1 - y;
    decodeUncompressedRow(
      bytes,
      dib.dataOffset + srcRowIdx * stride,
      dib,
      palette,
      useAlpha,
      rSpec,
      gSpec,
      bSpec,
      aSpec,
      rowBuf,
    );
    onRow(y, rowBuf);
  }
  return { width, height };
}

/** Decode a BMP file (1/4/8/16/24/32-bit, BI_RGB/RLE4/RLE8/BITFIELDS) to packed RGBA. */
export function decodeBmp(bytes: Uint8Array, options?: DecodeLimits): PixelBuffer {
  const dib = parseBmpFileHeader(bytes, options?.maxPixels);
  return decodeDibInternal(bytes, dib, false);
}
