import { applyOrientation } from "../jpeg/exif.ts";
import type { DecodeLimits } from "../limits.ts";
import type { ImageMetadata } from "../metadata.ts";
import type { PixelBuffer } from "../pixels.ts";
import {
  decodeAnimatedWebp,
  decodeWebpContainerToFrames,
  encodeAnimatedWebp,
  isAnimatedWebp,
  type WebpAnimEncodeOptions,
  type WebpDecodeResult,
  type WebpFrame,
  type WebpStreamResult,
} from "./anim.ts";
import { parseWebpContainer, webpError, webpRangeError, type WebpContainer } from "./riff.ts";
import { decodeVp8Payload, decodeVp8ToRows } from "./vp8.ts";
import { encodeVp8Payload, wrapVp8Container, type WebpQuality } from "./vp8_encode.ts";
import { decodeVp8lArgb, decodeVp8lPayload, decodeWebpAlphaPlane } from "./vp8l.ts";
import { encodeVp8lPayload, wrapVp8lContainer } from "./vp8l_encode.ts";

export {
  decodeAnimatedWebp,
  decodeWebpContainerToFrames,
  encodeAnimatedWebp,
  isAnimatedWebp,
  type WebpAnimEncodeOptions,
  type WebpDecodeResult,
  type WebpFrame,
  type WebpQuality,
  type WebpStreamResult,
};

export type WebpDecodeOptions = DecodeLimits & {
  /** Default `"apply"`: rotate/flip RGBA using EXIF tag 0x0112. */
  readonly orientation?: "apply" | "ignore";
};

export type WebpEncodeOptions = {
  /**
   * When omitted (default), emits lossless `VP8L` (exact pixels).
   * When set (`"small" | "balanced" | "high"` or `1..100`), emits lossy `VP8 `
   * (plus lossless `ALPH` when the image has transparency).
   */
  readonly quality?: WebpQuality;
  /** EXIF / ICC / XMP chunks wrapped in a `VP8X` container when present. Default none. */
  readonly metadata?: ImageMetadata;
};

/**
 * Decode a WebP image (lossy `VP8 ` with optional `ALPH`, lossless `VP8L`, or
 * the first frame of an animated WebP) into packed RGBA.
 */
export function decodeWebp(bytes: Uint8Array, options?: WebpDecodeOptions): PixelBuffer {
  const orientationOpt: unknown = options?.orientation;
  if (orientationOpt !== undefined && orientationOpt !== "apply" && orientationOpt !== "ignore") {
    throw webpRangeError('orientation must be "apply" or "ignore"');
  }
  const c = parseWebpContainer(bytes, options?.maxPixels);

  let image: PixelBuffer | undefined;
  if (c.animated || c.frames.length > 0) {
    decodeWebpContainerToFrames(
      c,
      options?.maxPixels,
      (frame) => {
        image = { width: frame.width, height: frame.height, data: frame.data.slice() };
      },
      true,
    );
  } else if (c.vp8l !== undefined) {
    image = decodeVp8lPayload(c.vp8l, options?.maxPixels);
  } else if (c.vp8 !== undefined) {
    const alpha =
      c.alph !== undefined ? decodeWebpAlphaPlane(c.alph, c.width, c.height) : undefined;
    image = decodeVp8Payload(c.vp8, options?.maxPixels, alpha);
  }
  if (image === undefined) {
    throw webpError("missing VP8 or VP8L chunk");
  }

  if (orientationOpt === "ignore" || c.orientation === 1) {
    return image;
  }
  return applyOrientation(image, c.orientation);
}

/**
 * Internal row-streaming WebP decoder in file order (EXIF orientation ignored).
 * Lossy `VP8 ` streams through a bounded 2-macroblock-row ring (~270 KB even at
 * 21 MP) with zero full-resolution RGBA buffer; `VP8L` streams rows directly from
 * its ARGB buffer without allocating a second RGBA copy.
 */
export function decodeWebpContainerToRows(
  c: WebpContainer,
  maxPixels: number | undefined,
  onHeader: (info: {
    readonly width: number;
    readonly height: number;
    readonly opaque: boolean;
  }) => void,
  onRow: (y: number, rgbaRow: Uint8Array) => void,
): void {
  if (c.animated || c.frames.length > 0) {
    let first: PixelBuffer | undefined;
    decodeWebpContainerToFrames(
      c,
      maxPixels,
      (frame) => {
        first = frame;
      },
      true,
    );
    if (first === undefined) {
      throw webpError("missing ANMF frames");
    }
    let opaque = true;
    for (let i = 3; i < first.data.length; i += 4) {
      if (first.data[i] !== 255) {
        opaque = false;
        break;
      }
    }
    onHeader({ width: first.width, height: first.height, opaque });
    const rowBytes = first.width * 4;
    for (let y = 0; y < first.height; y++) {
      onRow(y, first.data.subarray(y * rowBytes, (y + 1) * rowBytes));
    }
    return;
  }
  if (c.vp8 !== undefined && c.vp8l === undefined) {
    const alpha =
      c.alph !== undefined ? decodeWebpAlphaPlane(c.alph, c.width, c.height) : undefined;
    decodeVp8ToRows(c.vp8, maxPixels, alpha, onHeader, onRow);
    return;
  }
  if (c.vp8l !== undefined) {
    const { width, height, argb, hasAlpha } = decodeVp8lArgb(c.vp8l, maxPixels);
    onHeader({ width, height, opaque: !hasAlpha });
    const rowBuf = new Uint8Array(width * 4);
    for (let y = 0; y < height; y++) {
      const rowStart = y * width;
      for (let x = 0; x < width; x++) {
        const px = argb[rowStart + x] ?? 0;
        const o = x << 2;
        rowBuf[o] = (px >>> 16) & 0xff;
        rowBuf[o + 1] = (px >>> 8) & 0xff;
        rowBuf[o + 2] = px & 0xff;
        rowBuf[o + 3] = (px >>> 24) & 0xff;
      }
      onRow(y, rowBuf);
    }
    return;
  }
  throw webpError("missing VP8 or VP8L chunk");
}

/**
 * Encode packed RGBA pixels as WebP: lossless `VP8L` (RFC 9649) by default, or
 * lossy `VP8 ` (RFC 6386, plus lossless `ALPH` when alpha is present) when
 * `options.quality` is set.
 */
export function encodeWebp(image: PixelBuffer, options?: WebpEncodeOptions): Uint8Array {
  if (options?.quality !== undefined) {
    const { vp8, alph } = encodeVp8Payload(image, options.quality);
    return wrapVp8Container(image.width, image.height, vp8, alph, options.metadata);
  }
  const { payload, hasAlpha } = encodeVp8lPayload(image);
  return wrapVp8lContainer(image.width, image.height, payload, hasAlpha, options?.metadata);
}
