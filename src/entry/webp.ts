/** `wimages/webp` — WebP codec only (lossy VP8 + ALPH, lossless VP8L, and animated WebP decode & encode). */
export { createPixelBuffer, type PixelBuffer } from "../pixels.ts";
export { DEFAULT_MAX_PIXELS, type DecodeLimits } from "../limits.ts";
export {
  decodeAnimatedWebp,
  decodeWebp,
  encodeAnimatedWebp,
  encodeWebp,
  isAnimatedWebp,
  type WebpAnimEncodeOptions,
  type WebpDecodeOptions,
  type WebpDecodeResult,
  type WebpEncodeOptions,
  type WebpFrame,
  type WebpQuality,
} from "../webp/index.ts";
export { withExifOrientation, exifOrientation, type ImageMetadata } from "../metadata.ts";
export { readWebpMetadata as readImageMetadata } from "../webp/riff.ts";
