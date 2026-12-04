/** `wimages/webp` — WebP codec only (lossy VP8 + lossless VP8L decode, lossless VP8L encode). */
export { createPixelBuffer, type PixelBuffer } from "../pixels.ts";
export { DEFAULT_MAX_PIXELS, type DecodeLimits } from "../limits.ts";
export {
  decodeWebp,
  encodeWebp,
  type WebpDecodeOptions,
  type WebpEncodeOptions,
} from "../webp/index.ts";
export { withExifOrientation, exifOrientation, type ImageMetadata } from "../metadata.ts";
export { readWebpMetadata as readImageMetadata } from "../webp/riff.ts";
