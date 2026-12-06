/**
 * wimages — pure TypeScript PNG, APNG, JPEG, GIF, and WebP codecs (plus BMP/ICO decode)
 * and a photo-upload shrinker (ES2022 ESM).
 *
 * Host-neutral: typed arrays only. No Node builtins, no canvas, no WASM.
 */

// Product entry points
export {
  decodeImage,
  optimizeImage,
  probeImage,
  readImageMetadata,
  shrinkImage,
  sniffImageFormat,
  transformImage,
  type ImageFormat,
  type ImageProbe,
  type OptimizeOptions,
  type OptimizeResult,
  type ShrinkFormat,
  type ShrinkOptions,
  type ShrinkResult,
  type TransformFit,
  type TransformFlip,
  type TransformFormat,
  type TransformOptions,
  type TransformResult,
  type TransformRotate,
} from "./image.ts";
export {
  fitSize,
  resize,
  type CropRect,
  type ResizeFit,
  type ResizeGravity,
  type ResizeOptions,
} from "./resize.ts";
export { exifOrientation, withExifOrientation, type ImageMetadata } from "./metadata.ts";

// Pixels + guards
export { createPixelBuffer, type PixelBuffer } from "./pixels.ts";
export { DEFAULT_MAX_PIXELS, type DecodeLimits } from "./limits.ts";

// Codecs
export { decodePng, type PngDecodeOptions } from "./png/decode.ts";
export { encodePng, type PngEncodeOptions } from "./png/encode.ts";
export type { ColorAnalysis, PngColorKind } from "./png/color.ts";
export { quantizeToPalette } from "./png/quantize.ts";
export {
  decodeApng,
  encodeApng,
  isAnimatedPng,
  type ApngDecodeResult,
  type ApngEncodeOptions,
  type ApngFrame,
} from "./png/apng.ts";
export { decodeJpeg, type JpegDecodeOptions, type JpegDecodeScale } from "./jpeg/decode.ts";
export { encodeJpeg, type JpegEncodeOptions } from "./jpeg/encode.ts";
export { transcodeJpeg, type JpegTranscodeOptions } from "./jpeg/transcode.ts";
export { decodeGif, type GifDecodeResult } from "./gif/decode.ts";
export { encodeGif, type GifEncodeOptions, type GifFrame } from "./gif/encode.ts";
export { optimizeGif, type GifOptimizeResult } from "./gif/optimize.ts";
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
} from "./webp/index.ts";
export { decodeBmp } from "./bmp/decode.ts";
export { decodeIco, type IcoDecodeResult } from "./ico/decode.ts";
