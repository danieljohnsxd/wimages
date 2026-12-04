/**
 * Product entry: sniff, decode, lossless-optimize, and shrink to an upload-sized
 * JPEG, PNG, GIF, or lossless WebP.
 *
 * Defaults match an upload path: upright pixels, alpha composited on white,
 * JPEG for photos, PNG for graphics/alpha, animations stay animated, no metadata.
 */

import { decodeBmp, decodeBmpToRows, peekBmpHeader } from "./bmp/decode.ts";
import { decodeGif, decodeGifFrames, type GifDecodeResult } from "./gif/decode.ts";
import { encodeGif, type GifEncodeOptions, type GifFrame } from "./gif/encode.ts";
import { rewriteGif, stripGifMetadata } from "./gif/optimize.ts";
import { decodeIcoBest, hasIcoSignature, peekIcoBestHeader } from "./ico/decode.ts";
import {
  decodeJpeg,
  decodeJpegToRows,
  peekJpegHeader,
  type JpegDecodeScale,
} from "./jpeg/decode.ts";
import type { JpegEncodeOptions } from "./jpeg/encode.ts";
import { encodeJpeg } from "./jpeg/encode.ts";
import { applyOrientation, buildExifOrientationPayload } from "./jpeg/exif.ts";
import { readJpegMetadata, stripJpegMetadata } from "./jpeg/metadata.ts";
import { transcodeJpeg, type JpegTranscodeOptions } from "./jpeg/transcode.ts";
import { checkDimensions, DEFAULT_MAX_PIXELS, type DecodeLimits } from "./limits.ts";
import { exifOrientation, withExifOrientation, type ImageMetadata } from "./metadata.ts";
import type { PixelBuffer } from "./pixels.ts";
import {
  concatBytes,
  createChunk,
  parsePngChunks,
  PNG_SIGNATURE,
  readUint32BE,
} from "./png/chunk.ts";
import { rgbaKey } from "./png/color.ts";
import { quantizeToPalette } from "./png/quantize.ts";
import {
  decodePng,
  decodePngChunksToRows,
  decodePngFromChunks,
  parsePngIhdr,
  checkPngDecodeBudget,
} from "./png/decode.ts";
import { encodePng, type PngEncodeOptions } from "./png/encode.ts";
import {
  decodeApngChunksToFrames,
  decodeApngFromChunks,
  encodeApng,
  isAnimatedPng,
  isAnimatedPngChunks,
  type ApngFrame,
} from "./png/apng.ts";
import {
  pngMetadataChunks,
  readPngMetadataFields,
  readPngMetadataFromChunks,
  stripPngMetadata,
} from "./png/metadata.ts";
import type { PngChunk } from "./png/chunk.ts";
import {
  createRowResizer,
  mapCropToFileOrder,
  resize,
  resolveGravity,
  resolveResizePlan,
  type CropRect,
  type ResizeGravity,
  type ResizeOptions,
  type RowResizer,
} from "./resize.ts";
import {
  decodeWebp,
  decodeWebpContainerToRows,
  encodeWebp,
  type WebpEncodeOptions,
} from "./webp/index.ts";
import {
  hasWebpSignature,
  parseWebpContainer,
  readWebpMetadata,
  stripWebpMetadata,
} from "./webp/riff.ts";

export type ImageFormat = "png" | "jpeg" | "gif" | "webp" | "bmp" | "ico";

export type ImageProbe = {
  readonly format: ImageFormat;
  /** Upright display width (EXIF orientation 5–8 swaps stored width/height). */
  readonly width: number;
  /** Upright display height. */
  readonly height: number;
  /** True for multi-frame GIF, APNG, or animated WebP. */
  readonly animated: boolean;
  /** EXIF orientation 1–8 (1 when absent). */
  readonly orientation: number;
};

export type ShrinkFormat = "auto" | "keep" | "jpeg" | "png" | "gif" | "webp";

type OutputFormat = "jpeg" | "png" | "gif" | "webp";

export type OptimizeOptions = DecodeLimits & {
  /** JPEG only: emit progressive. Default false. */
  readonly progressive?: boolean;
  /**
   * Default false: EXIF, XMP and text/comment metadata are stripped; the ICC
   * profile is kept (it defines the colors), and JPEG/PNG keep a one-tag
   * orientation EXIF/eXIf so the file displays upright. true: everything is
   * carried through unchanged.
   */
  readonly keepMetadata?: boolean;
};

export type OptimizeResult = {
  readonly bytes: Uint8Array;
  readonly format: OutputFormat;
  /** True when the output is a multi-frame GIF or APNG. */
  readonly animated: boolean;
  /**
   * false means `bytes` is the caller's original, untouched (with
   * `keepMetadata: false` that only happens when it had no metadata to strip).
   * true means new bytes with identical pixels: a smaller rewrite, or the
   * original with its private metadata removed.
   */
  readonly changed: boolean;
};

export type ShrinkOptions = DecodeLimits & {
  /** Longest side after shrinking. Default 2048. Mutually exclusive with `width`/`height`. Never upscales. */
  readonly maxSide?: number;
  /** Target box width (paired with `height`). Mutually exclusive with `maxSide`. Never upscales. */
  readonly width?: number;
  /** Target box height (paired with `width`). Mutually exclusive with `maxSide`. Never upscales. */
  readonly height?: number;
  /**
   * How `width`/`height` fit the image. Default `"contain"` (fit inside the box,
   * preserving aspect). `"cover"` crops to fill the aspect ratio using `gravity`.
   */
  readonly fit?: "contain" | "cover";
  /** Focal point for `fit: "cover"`. Default `"center"`. Normalized `{ x, y }` in `0..1` also accepted. */
  readonly gravity?: ResizeGravity;
  /** Hard ceiling on output bytes. Default 1 MiB (1_048_576). Throws if it cannot be met at the floor. */
  readonly maxBytes?: number;
  /**
   * Default "auto": alpha or ≤256 colors → PNG; animations keep their container;
   * JPEG stays JPEG. A PNG/GIF with >256 colors becomes JPEG only when it looks
   * photographic (fraction of pixels equal to their left neighbor < 0.15).
   * "keep": same container as the input. "jpeg" / "png" / "gif" force
   * (an animation forced to JPEG is its first frame; forced to PNG is an APNG).
   */
  readonly format?: ShrinkFormat;
  /** JPEG starting point. Default "balanced". */
  readonly quality?: JpegEncodeOptions["quality"];
  /**
   * Default false: EXIF and XMP are stripped and the ICC profile is kept
   * (JPEG/PNG keep a one-tag orientation EXIF on the lossless path so it
   * displays upright). true: carried through. On the lossy path the EXIF
   * orientation tag is rewritten to 1 because rotation is baked into the pixels.
   */
  readonly keepMetadata?: boolean;
};

export type ShrinkResult = {
  readonly bytes: Uint8Array;
  readonly format: OutputFormat;
  readonly width: number;
  readonly height: number;
  /** True when the output is a multi-frame GIF or APNG. */
  readonly animated: boolean;
  /**
   * true when the output pixels are identical to the input (the lossless rewrite
   * path). Bytes are always freshly produced (never the caller's original).
   */
  readonly lossless: boolean;
};

/** Default longest side for `shrinkImage`. */
export const DEFAULT_MAX_SIDE = 2048;
/** Default output byte ceiling (1 MiB). */
export const DEFAULT_MAX_BYTES = 1_048_576;
/**
 * Numeric JPEG qualities tried after the starting quality when hunting `maxBytes`.
 * Starting quality itself is encoded first and not repeated. Each resolution walks
 * this ladder once; the long side then drops ×0.8 and the ladder repeats, down to
 * `SHRINK_MIN_SIDE`. Bound: at most `jpegQualityAttempts.length × downscale steps`
 * JPEG encodes (two PNG encodes, or `GIF_COLOR_LADDER.length` GIF encodes, per
 * resolution; animations add one extra encode after dropping every other frame).
 */
export const JPEG_QUALITY_LADDER = [80, 72, 65, 58, 50, 42, 35] as const;
/** Long-side floor: a further ×0.8 step that would go below this throws. */
export const SHRINK_MIN_SIDE = 256;
const DOWNSCALE = 0.8;
const GIF_COLOR_LADDER = [256, 128, 64] as const;
const GRAPHICS_FLATNESS = 0.15;
const FLATNESS_SAMPLE_CAP = 2_000_000;
const BROWSER_MIN_DELAY_MS = 10;
const BROWSER_DEFAULT_DELAY_MS = 100;
/** GIF GCE delay field is 16-bit centiseconds, as milliseconds. */
const MAX_GIF_DELAY_MS = 655350;
const MAX_APNG_DELAY_MS = 65535;

const GIF87A = [0x47, 0x49, 0x46, 0x38, 0x37, 0x61] as const;
const GIF89A = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61] as const;
const IHDR = [0x49, 0x48, 0x44, 0x52] as const;
const FTYP = [0x66, 0x74, 0x79, 0x70] as const;

const SHRINK_FORMATS = new Set<ShrinkFormat>(["auto", "keep", "jpeg", "png", "gif", "webp"]);

type Animation = {
  readonly format: "gif" | "png";
  /** Display-order frames (EXIF orientation applied). */
  readonly frames: PixelBuffer[];
  /** File-order frames (orientation not applied). Same as `frames` for GIF. */
  readonly fileFrames: PixelBuffer[];
  readonly delays: number[];
  readonly loop: number | undefined;
};

type ShrinkResizeSpec =
  | { readonly kind: "maxSide"; readonly maxSide: number }
  | {
      readonly kind: "box";
      readonly width: number;
      readonly height: number;
      readonly fit: "contain" | "cover";
      readonly gravity: ResizeGravity | undefined;
    };

type ShrinkContext = {
  readonly formatOpt: ShrinkFormat;
  readonly quality: NonNullable<JpegEncodeOptions["quality"]>;
  readonly resizeSpec: ShrinkResizeSpec;
  readonly maxBytes: number;
  readonly maxPixels: number | undefined;
  readonly metadata: ImageMetadata | undefined;
  readonly orientation: number;
  readonly skipLossless: boolean;
  /** True for lossy opaque inputs (e.g. opaque VP8 WebP) that should default to JPEG under "auto". */
  readonly preferJpeg?: boolean;
};

export function sniffImageFormat(bytes: Uint8Array): ImageFormat | null {
  if (startsWith(bytes, PNG_SIGNATURE)) {
    return "png";
  }
  const b0 = bytes[0];
  const b1 = bytes[1];
  if (b0 === 0xff && b1 === 0xd8) {
    return "jpeg";
  }
  if (startsWith(bytes, GIF87A) || startsWith(bytes, GIF89A)) {
    return "gif";
  }
  if (hasWebpSignature(bytes)) {
    return "webp";
  }
  if (b0 === 0x42 && b1 === 0x4d) {
    return "bmp";
  }
  if (hasIcoSignature(bytes)) {
    return "ico";
  }
  return null;
}

/**
 * Inspect format, upright display dimensions, animation flag, and EXIF
 * orientation from headers alone (zero pixel decode or raster allocation).
 * Enforces `maxPixels` on the declared dimensions.
 */
export function probeImage(bytes: Uint8Array, options?: DecodeLimits): ImageProbe {
  validateDecodeLimits("probeImage", options);
  const format = requireFormat(bytes, "probeImage");

  if (format === "jpeg") {
    const h = peekJpegHeader(bytes, options?.maxPixels);
    const swap = h.orientation >= 5 && h.orientation <= 8;
    return {
      format: "jpeg",
      width: swap ? h.height : h.width,
      height: swap ? h.width : h.height,
      animated: false,
      orientation: h.orientation,
    };
  }

  if (format === "png") {
    const chunks = parsePngChunks(bytes, {
      skipPixelData: true,
      onIhdr: (data) => {
        checkPngDecodeBudget(parsePngIhdr(data), options?.maxPixels);
      },
    });
    const ihdr = chunks[0];
    if (ihdr === undefined || ihdr.type !== "IHDR") {
      throw namedError("probeImage", "PNG must start with a 13-byte IHDR");
    }
    const h = parsePngIhdr(ihdr.data);
    let orientation = 1;
    for (const c of chunks) {
      if (c.type === "eXIf") {
        orientation = exifOrientation(c.data);
        break;
      }
    }
    const swap = orientation >= 5 && orientation <= 8;
    return {
      format: "png",
      width: swap ? h.height : h.width,
      height: swap ? h.width : h.height,
      animated: isAnimatedPngChunks(chunks),
      orientation,
    };
  }

  if (format === "webp") {
    const c = parseWebpContainer(bytes, options?.maxPixels);
    const swap = c.orientation >= 5 && c.orientation <= 8;
    return {
      format: "webp",
      width: swap ? c.height : c.width,
      height: swap ? c.width : c.height,
      animated: c.animated,
      orientation: c.orientation,
    };
  }

  if (format === "bmp") {
    const h = peekBmpHeader(bytes, options?.maxPixels);
    return {
      format: "bmp",
      width: h.width,
      height: h.height,
      animated: false,
      orientation: 1,
    };
  }

  if (format === "ico") {
    const h = peekIcoBestHeader(bytes, options?.maxPixels);
    return {
      format: "ico",
      width: h.width,
      height: h.height,
      animated: false,
      orientation: 1,
    };
  }

  if (bytes.length < 13) {
    throw namedError("probeImage", "GIF: truncated header");
  }
  const width = (bytes[6] ?? 0) | ((bytes[7] ?? 0) << 8);
  const height = (bytes[8] ?? 0) | ((bytes[9] ?? 0) << 8);
  checkDimensions("GIF", width, height, options?.maxPixels);
  return {
    format: "gif",
    width,
    height,
    animated: gifHasMultipleImages(bytes),
    orientation: 1,
  };
}

/**
 * Decode PNG / JPEG / GIF / BMP / ICO into packed RGBA. GIF and APNG use the
 * first frame; ICO uses the highest-resolution entry. EXIF / eXIf orientation
 * is applied (upright pixels). `animated` is true for multi-frame GIF / APNG.
 */
export function decodeImage(
  bytes: Uint8Array,
  options?: DecodeLimits,
): { image: PixelBuffer; format: ImageFormat; animated: boolean } {
  validateDecodeLimits("decodeImage", options);
  const format = requireFormat(bytes, "decodeImage");
  if (format === "png") {
    return {
      image: decodePng(bytes, decodeOpts(options)),
      format,
      animated: isAnimatedPng(bytes),
    };
  }
  if (format === "jpeg") {
    return { image: decodeJpeg(bytes, decodeOpts(options)), format, animated: false };
  }
  if (format === "webp") {
    return { image: decodeWebp(bytes, decodeOpts(options)), format, animated: false };
  }
  if (format === "bmp") {
    return { image: decodeBmp(bytes, decodeOpts(options)), format, animated: false };
  }
  if (format === "ico") {
    return { image: decodeIcoBest(bytes, decodeOpts(options)), format, animated: false };
  }
  const gif = decodeGif(bytes, decodeOpts(options));
  const frame = gif.frames[0];
  if (frame === undefined) {
    throw namedError("decodeImage", "GIF has no frames");
  }
  return { image: frame, format, animated: gif.frames.length > 1 };
}

/**
 * Lossless. Identical pixels, fewer bytes, private metadata stripped (ICC kept;
 * orientation preserved as a JPEG EXIF / PNG eXIf tag). When the rewrite cannot
 * beat the input — including 16-bit PNG, which would not survive an 8-bit
 * re-encode — the input comes back with only its metadata segments removed, or
 * untouched (`changed: false`) when there was nothing to remove.
 */
export function optimizeImage(bytes: Uint8Array, options?: OptimizeOptions): OptimizeResult {
  validateDecodeLimits("optimizeImage", options);
  validateKeepMetadata("optimizeImage", options?.keepMetadata);
  const format = requireFormat(bytes, "optimizeImage");
  if (format === "bmp" || format === "ico") {
    throw namedError(
      "optimizeImage",
      `${format.toUpperCase()} output is not supported; use shrinkImage to convert to PNG or JPEG`,
    );
  }
  const keepMetadata = options?.keepMetadata === true;
  const limits = decodeOpts(options);

  if (format === "png") {
    const chunks = parsePngChunks(bytes, {
      onIhdr: (data) => {
        const h = parsePngIhdr(data);
        checkDimensions("PNG", h.width, h.height, options?.maxPixels);
      },
    });
    const rawMeta = readPngMetadataFromChunks(chunks, keepMetadata);
    const metadata = carriedMetadata(rawMeta, keepMetadata);
    const orientation = exifOrientation(rawMeta.exif);
    const finish = (candidate: Uint8Array, out: OutputFormat, animated: boolean): OptimizeResult =>
      finishOptimize(bytes, candidate, out, animated, keepMetadata, orientation);
    const animated = isAnimatedPngChunks(chunks);
    const ihdr = chunks[0];
    if (ihdr !== undefined && ihdr.type === "IHDR") {
      const header = parsePngIhdr(ihdr.data);
      if (header.bitDepth === 16) {
        // An 8-bit re-encode would not be lossless; only metadata can go.
        return finish(bytes, "png", animated);
      }
    }
    const pngMeta = withOrientationTag(metadata, orientation);
    const pngIgnore = ignoreOrientation(options);
    if (animated) {
      const decoded = decodeApngFromChunks(chunks, pngIgnore);
      const encoded = writeApng(decoded.frames, decoded.delays, decoded.loop, pngMeta);
      return finish(encoded, "png", decoded.frames.length > 1);
    }
    const image = decodePngFromChunks(chunks, pngIgnore);
    return finish(encodePng(image, pngEncodeOptions(pngMeta)), "png", false);
  }

  const rawMeta = readMetadata(bytes, limits, keepMetadata);
  const metadata = carriedMetadata(rawMeta, keepMetadata);
  const orientation = exifOrientation(rawMeta.exif);
  const finish = (candidate: Uint8Array, out: OutputFormat, animated: boolean): OptimizeResult =>
    finishOptimize(bytes, candidate, out, animated, keepMetadata, orientation);

  if (format === "jpeg") {
    return finish(transcodeJpeg(bytes, jpegTranscodeOptions(options, metadata)), "jpeg", false);
  }

  if (format === "webp") {
    const c = parseWebpContainer(bytes, options?.maxPixels);
    if (c.animated) {
      throw namedError("optimizeImage", "animated WebP is not supported");
    }
    if (c.vp8 !== undefined && c.vp8l === undefined) {
      // Lossy VP8 cannot be re-encoded losslessly without inflating to VP8L; strip metadata only.
      return finish(bytes, "webp", false);
    }
    const webpMeta = withOrientationTag(metadata, orientation);
    const fileOrder = decodeWebp(bytes, ignoreOrientation(options));
    return finish(encodeWebp(fileOrder, webpEncodeOptions(webpMeta)), "webp", false);
  }

  const out = finish(rewriteGif(bytes, limits), "gif", false);
  return {
    bytes: out.bytes,
    format: "gif",
    animated: gifHasMultipleImages(out.bytes),
    changed: out.changed,
  };
}

/**
 * Resize (never upscale) and re-encode so the long side is at most `maxSide`
 * and the payload is at most `maxBytes`. Output bytes are always freshly produced.
 * An already-fitting image of the same output format takes the lossless path
 * (`lossless: true` means pixels are identical). JPEG quality walks
 * `JPEG_QUALITY_LADDER` once per resolution; the long side then drops ×0.8 down
 * to `SHRINK_MIN_SIDE`. Animations drop colors, then frames, then resolution.
 */
function parseShrinkResizeSpec(options: ShrinkOptions | undefined): ShrinkResizeSpec {
  const hasMax = options?.maxSide !== undefined;
  const hasW = options?.width !== undefined;
  const hasH = options?.height !== undefined;
  if (hasMax && (hasW || hasH)) {
    throw namedRangeError("shrinkImage", "maxSide and width/height are mutually exclusive");
  }
  if (hasW !== hasH) {
    throw namedRangeError("shrinkImage", "width and height must be provided together");
  }
  const fit: unknown = options?.fit;
  if (fit !== undefined && fit !== "contain" && fit !== "cover") {
    throw namedRangeError("shrinkImage", 'fit must be "contain" or "cover"');
  }
  if (options?.gravity !== undefined) {
    try {
      resolveGravity(options.gravity);
    } catch (err) {
      throw namedRangeError("shrinkImage", err instanceof Error ? err.message : "invalid gravity");
    }
  }
  if (hasW && hasH) {
    const width = options.width;
    const height = options.height;
    requirePositiveInt("shrinkImage", width, "width");
    requirePositiveInt("shrinkImage", height, "height");
    return {
      kind: "box",
      width,
      height,
      fit: fit === "cover" ? "cover" : "contain",
      gravity: options.gravity,
    };
  }
  const maxSide = options?.maxSide ?? DEFAULT_MAX_SIDE;
  requirePositiveInt("shrinkImage", maxSide, "maxSide");
  return { kind: "maxSide", maxSide };
}

function specToResizeOptions(spec: ShrinkResizeSpec): ResizeOptions {
  if (spec.kind === "maxSide") {
    return { maxSide: spec.maxSide };
  }
  return spec.gravity === undefined
    ? { width: spec.width, height: spec.height, fit: spec.fit }
    : { width: spec.width, height: spec.height, fit: spec.fit, gravity: spec.gravity };
}

function planDisplayResize(
  displayW: number,
  displayH: number,
  spec: ShrinkResizeSpec,
): {
  readonly dstW: number;
  readonly dstH: number;
  readonly crop: CropRect;
  readonly needsTransform: boolean;
} {
  const plan = resolveResizePlan(displayW, displayH, specToResizeOptions(spec));
  const full =
    plan.crop.x === 0 &&
    plan.crop.y === 0 &&
    plan.crop.width === displayW &&
    plan.crop.height === displayH;
  return {
    dstW: plan.dstW,
    dstH: plan.dstH,
    crop: plan.crop,
    needsTransform: !full || plan.dstW !== displayW || plan.dstH !== displayH,
  };
}

function planFileSpaceResize(
  fileW: number,
  fileH: number,
  orientation: number,
  spec: ShrinkResizeSpec,
): {
  readonly displayW: number;
  readonly displayH: number;
  readonly fileDstW: number;
  readonly fileDstH: number;
  readonly fileCrop: CropRect;
  readonly needsTransform: boolean;
} {
  const swap = orientation >= 5 && orientation <= 8;
  const displayW = swap ? fileH : fileW;
  const displayH = swap ? fileW : fileH;
  const plan = planDisplayResize(displayW, displayH, spec);
  const fileCrop = mapCropToFileOrder(fileW, fileH, plan.crop, orientation);
  return {
    displayW,
    displayH,
    fileDstW: swap ? plan.dstH : plan.dstW,
    fileDstH: swap ? plan.dstW : plan.dstH,
    fileCrop,
    needsTransform: plan.needsTransform,
  };
}

function scaleCropRect(
  crop: CropRect,
  origW: number,
  origH: number,
  scaledW: number,
  scaledH: number,
): CropRect {
  if (origW === scaledW && origH === scaledH) {
    return crop;
  }
  const w = Math.max(1, Math.min(scaledW, Math.round((crop.width * scaledW) / origW)));
  const h = Math.max(1, Math.min(scaledH, Math.round((crop.height * scaledH) / origH)));
  const x = Math.max(0, Math.min(scaledW - w, Math.round((crop.x * scaledW) / origW)));
  const y = Math.max(0, Math.min(scaledH - h, Math.round((crop.y * scaledH) / origH)));
  return { x, y, width: w, height: h };
}

export function shrinkImage(bytes: Uint8Array, options?: ShrinkOptions): ShrinkResult {
  validateDecodeLimits("shrinkImage", options);
  validateKeepMetadata("shrinkImage", options?.keepMetadata);
  const resizeSpec = parseShrinkResizeSpec(options);
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_BYTES;
  requirePositiveInt("shrinkImage", maxBytes, "maxBytes");

  const formatOpt = options?.format ?? "auto";
  if (!SHRINK_FORMATS.has(formatOpt)) {
    throw namedRangeError(
      "shrinkImage",
      'format must be "auto", "keep", "jpeg", "png", "gif", or "webp"',
    );
  }
  const quality = requireJpegQuality("shrinkImage", options?.quality);
  const keepMetadata = options?.keepMetadata === true;
  const inputFormat = requireFormat(bytes, "shrinkImage");

  if (inputFormat === "png") {
    const chunks = parsePngChunks(bytes, {
      onIhdr: (data) => {
        checkPngDecodeBudget(parsePngIhdr(data), options?.maxPixels);
      },
    });
    const rawMeta = readPngMetadataFromChunks(chunks, keepMetadata);
    const metadata = carriedMetadata(rawMeta, keepMetadata);
    const orientation = exifOrientation(rawMeta.exif);
    const ctx: ShrinkContext = {
      formatOpt,
      quality,
      resizeSpec,
      maxBytes,
      maxPixels: options?.maxPixels,
      metadata,
      orientation,
      skipLossless: false,
    };
    const ihdr = chunks[0];
    const header = ihdr !== undefined && ihdr.type === "IHDR" ? parsePngIhdr(ihdr.data) : undefined;
    if (isAnimatedPngChunks(chunks)) {
      if (header !== undefined) {
        const plan = planFileSpaceResize(header.width, header.height, orientation, resizeSpec);
        if (plan.needsTransform) {
          return shrinkApngStreaming(chunks, header.width, header.height, plan, ctx);
        }
      }
      const fileOrder = decodeApngFromChunks(chunks, ignoreOrientation(options));
      const still = displayFrame(fileOrder.frames[0], orientation, "APNG has no frames");
      return shrinkDecoded(
        bytes,
        inputFormat,
        still,
        animationFromApng(fileOrder, orientation),
        ctx,
      );
    }
    if (header !== undefined) {
      const plan = planFileSpaceResize(header.width, header.height, orientation, resizeSpec);
      if (plan.needsTransform) {
        return shrinkPngStreaming(chunks, plan, ctx);
      }
    }
    const png16 = header?.bitDepth === 16;
    const fileOrder = decodePngFromChunks(chunks, ignoreOrientation(options));
    const still = applyOrientation(fileOrder, orientation);
    return shrinkDecoded(bytes, inputFormat, still, undefined, {
      ...ctx,
      skipLossless: png16,
    });
  }

  const rawMeta = readMetadata(bytes, decodeOpts(options), keepMetadata);
  const metadata = carriedMetadata(rawMeta, keepMetadata);
  const orientation = exifOrientation(rawMeta.exif);

  const ctx: ShrinkContext = {
    formatOpt,
    quality,
    resizeSpec,
    maxBytes,
    maxPixels: options?.maxPixels,
    metadata,
    orientation,
    skipLossless: false,
  };

  if (inputFormat === "bmp") {
    if (formatOpt === "keep") {
      throw namedError(
        "shrinkImage",
        'cannot keep BMP format; use format "auto", "png", "jpeg", "gif", or "webp"',
      );
    }
    const header = peekBmpHeader(bytes, options?.maxPixels);
    const plan = planFileSpaceResize(header.width, header.height, 1, resizeSpec);
    return shrinkRowStream(
      (onHeader, onRow) => {
        decodeBmpToRows(bytes, decodeOpts(options), onHeader, onRow);
      },
      "BMP",
      undefined,
      plan,
      ctx,
    );
  }

  if (inputFormat === "ico") {
    if (formatOpt === "keep") {
      throw namedError(
        "shrinkImage",
        'cannot keep ICO format; use format "auto", "png", "jpeg", "gif", or "webp"',
      );
    }
    const still = decodeIcoBest(bytes, decodeOpts(options));
    return shrinkDecoded(bytes, inputFormat, still, undefined, { ...ctx, skipLossless: true });
  }

  if (inputFormat === "webp") {
    const c = parseWebpContainer(bytes, options?.maxPixels);
    if (c.animated) {
      throw namedError("shrinkImage", "animated WebP is not supported");
    }
    const webpCtx: ShrinkContext = {
      ...ctx,
      preferJpeg: c.vp8 !== undefined && c.alph === undefined,
    };
    const plan = planFileSpaceResize(c.width, c.height, orientation, resizeSpec);
    if (plan.needsTransform) {
      return shrinkRowStream(
        (onHeader, onRow) => {
          decodeWebpContainerToRows(c, options?.maxPixels, onHeader, onRow);
        },
        "WebP",
        "webp",
        plan,
        webpCtx,
      );
    }
    const still = decodeWebp(bytes, decodeOpts(options));
    return shrinkDecoded(bytes, inputFormat, still, undefined, webpCtx);
  }

  if (inputFormat === "gif") {
    if (bytes.length >= 10 && gifHasMultipleImages(bytes)) {
      const gifW = (bytes[6] ?? 0) | ((bytes[7] ?? 0) << 8);
      const gifH = (bytes[8] ?? 0) | ((bytes[9] ?? 0) << 8);
      if (gifW > 0 && gifH > 0) {
        const plan = planDisplayResize(gifW, gifH, resizeSpec);
        if (plan.needsTransform) {
          return shrinkGifStreaming(bytes, plan, ctx);
        }
      }
    }
    const decoded = decodeGif(bytes, decodeOpts(options));
    return shrinkDecoded(
      bytes,
      inputFormat,
      decodedToStill(decoded),
      animationFromGif(decoded),
      ctx,
    );
  }

  return shrinkJpeg(bytes, ctx);
}

function shrinkApngStreaming(
  chunks: readonly PngChunk[],
  fileW: number,
  fileH: number,
  plan: ReturnType<typeof planFileSpaceResize>,
  ctx: ShrinkContext,
): ShrinkResult {
  const limits = ctx.maxPixels === undefined ? undefined : { maxPixels: ctx.maxPixels };
  const outFormat: OutputFormat =
    ctx.formatOpt === "jpeg" || ctx.formatOpt === "gif" || ctx.formatOpt === "webp"
      ? ctx.formatOpt
      : "png";
  const fileResizeOpts: ResizeOptions = {
    width: plan.fileDstW,
    height: plan.fileDstH,
    crop: plan.fileCrop,
  };

  if (outFormat === "jpeg" || outFormat === "webp") {
    // Forced to a still-only container: stream only frame 0 straight through the row resizer.
    return shrinkPngStreaming(chunks, plan, ctx);
  }

  const frames: PixelBuffer[] = [];
  const delays: number[] = [];
  const info = decodeApngChunksToFrames(
    chunks,
    limits === undefined ? { orientation: "ignore" } : { ...limits, orientation: "ignore" },
    (canvasFrame, delay) => {
      const resized =
        canvasFrame.width === fileW && canvasFrame.height === fileH
          ? resize(canvasFrame, fileResizeOpts)
          : resize(canvasFrame, specToResizeOptions(ctx.resizeSpec));
      frames.push(applyOrientation(resized, ctx.orientation));
      delays.push(delay);
    },
  );
  if (frames.length <= 1) {
    const first = frames[0];
    if (first === undefined) {
      throw namedError("shrinkImage", "APNG has no frames");
    }
    const encoded = encodeStillToBudget(
      first,
      outFormat,
      ctx.quality,
      ctx.maxBytes,
      bakeOrientation(ctx.metadata),
    );
    return {
      bytes: encoded.bytes,
      format: outFormat,
      width: encoded.width,
      height: encoded.height,
      animated: false,
      lossless: false,
    };
  }
  return encodeResizedAnimationToBudget(
    frames,
    convertDelays("png", outFormat, delays),
    info.loop,
    outFormat,
    ctx,
  );
}

function shrinkGifStreaming(
  bytes: Uint8Array,
  plan: ReturnType<typeof planDisplayResize>,
  ctx: ShrinkContext,
): ShrinkResult {
  const limits = ctx.maxPixels === undefined ? undefined : { maxPixels: ctx.maxPixels };
  const outFormat: OutputFormat =
    ctx.formatOpt === "jpeg" || ctx.formatOpt === "png" || ctx.formatOpt === "webp"
      ? ctx.formatOpt
      : "gif";
  const resizeOpts: ResizeOptions = {
    width: plan.dstW,
    height: plan.dstH,
    crop: plan.crop,
  };

  const frames: PixelBuffer[] = [];
  const delays: number[] = [];
  const info = decodeGifFrames(bytes, limits, (canvasFrame, delay) => {
    if ((outFormat === "jpeg" || outFormat === "webp") && frames.length >= 1) {
      return;
    }
    frames.push(resize(canvasFrame, resizeOpts));
    delays.push(delay);
  });

  if (outFormat === "jpeg" || outFormat === "webp" || frames.length <= 1) {
    const first = frames[0];
    if (first === undefined) {
      throw namedError("shrinkImage", "GIF has no frames");
    }
    const encoded = encodeStillToBudget(
      first,
      outFormat,
      ctx.quality,
      ctx.maxBytes,
      bakeOrientation(ctx.metadata),
    );
    return {
      bytes: encoded.bytes,
      format: outFormat,
      width: encoded.width,
      height: encoded.height,
      animated: false,
      lossless: false,
    };
  }
  return encodeResizedAnimationToBudget(
    frames,
    convertDelays("gif", outFormat, delays),
    info.loop,
    outFormat,
    ctx,
  );
}

function shrinkPngStreaming(
  chunks: readonly PngChunk[],
  plan: ReturnType<typeof planFileSpaceResize>,
  ctx: ShrinkContext,
): ShrinkResult {
  const limits = ctx.maxPixels === undefined ? undefined : { maxPixels: ctx.maxPixels };
  return shrinkRowStream(
    (onHeader, onRow) => {
      decodePngChunksToRows(chunks, limits, onHeader, onRow);
    },
    "PNG",
    "png",
    plan,
    ctx,
  );
}

/**
 * Shared streaming shrink pipeline for row-streamable still formats (PNG and
 * BMP): decodes one row at a time straight into `createRowResizer` while
 * tracking `prefersPng` (alpha, ≤ 256 colors, left-neighbor flatness) in O(1)
 * memory, with zero full-resolution RGBA buffer.
 */
function shrinkRowStream(
  decodeRows: (
    onHeader: (info: {
      readonly width: number;
      readonly height: number;
      readonly opaque: boolean;
    }) => void,
    onRow: (y: number, rgbaRow: Uint8Array) => void,
  ) => void,
  label: string,
  keepFormat: OutputFormat | undefined,
  plan: ReturnType<typeof planFileSpaceResize>,
  ctx: ShrinkContext,
): ShrinkResult {
  const state: {
    resizer: RowResizer | undefined;
    width: number;
    hasAlpha: boolean;
    colorsExceeded: boolean;
    flatnessStep: number;
    nextSamplePixel: number;
    equal: number;
    compared: number;
  } = {
    resizer: undefined,
    width: 0,
    hasAlpha: false,
    colorsExceeded: false,
    flatnessStep: 1,
    nextSamplePixel: 0,
    equal: 0,
    compared: 0,
  };
  const seen = ctx.formatOpt === "auto" && ctx.preferJpeg !== true ? new Set<number>() : undefined;

  decodeRows(
    (info) => {
      state.width = info.width;
      state.resizer = createRowResizer(
        info.width,
        info.height,
        plan.fileDstW,
        plan.fileDstH,
        "lanczos3",
        info.opaque,
        plan.fileCrop,
      );
      const pixelCount = info.width * info.height;
      state.flatnessStep =
        pixelCount > FLATNESS_SAMPLE_CAP ? Math.ceil(pixelCount / FLATNESS_SAMPLE_CAP) : 1;
    },
    (y, rgbaRow) => {
      if (seen !== undefined) {
        if (!state.hasAlpha) {
          for (let i = 0; i < rgbaRow.length; i += 4) {
            const a = rgbaRow[i + 3] ?? 0;
            if (a !== 255) {
              state.hasAlpha = true;
              break;
            }
            if (!state.colorsExceeded) {
              seen.add(rgbaKey(rgbaRow[i] ?? 0, rgbaRow[i + 1] ?? 0, rgbaRow[i + 2] ?? 0, a));
              if (seen.size > 256) {
                state.colorsExceeded = true;
              }
            }
          }
        }
        const rowStartPixel = y * state.width;
        const rowEndPixel = rowStartPixel + state.width;
        while (state.nextSamplePixel < rowEndPixel) {
          const x = state.nextSamplePixel - rowStartPixel;
          if (x > 0) {
            const i = x << 2;
            const left = i - 4;
            if (
              rgbaRow[i] === rgbaRow[left] &&
              rgbaRow[i + 1] === rgbaRow[left + 1] &&
              rgbaRow[i + 2] === rgbaRow[left + 2] &&
              rgbaRow[i + 3] === rgbaRow[left + 3]
            ) {
              state.equal += 1;
            }
            state.compared += 1;
          }
          state.nextSamplePixel += state.flatnessStep;
        }
      }
      state.resizer?.pushRow(rgbaRow);
    },
  );

  if (state.resizer === undefined) {
    throw namedError("shrinkImage", `${label} has no image data`);
  }
  const fitted = applyOrientation(state.resizer.finish(), ctx.orientation);
  let outFormat: OutputFormat;
  if (
    ctx.formatOpt === "jpeg" ||
    ctx.formatOpt === "png" ||
    ctx.formatOpt === "gif" ||
    ctx.formatOpt === "webp"
  ) {
    outFormat = ctx.formatOpt;
  } else if (ctx.formatOpt === "keep" && keepFormat !== undefined) {
    outFormat = keepFormat;
  } else if (ctx.preferJpeg === true) {
    outFormat = "jpeg";
  } else {
    const stayPng =
      state.hasAlpha ||
      !state.colorsExceeded ||
      (state.compared > 0 && state.equal / state.compared >= GRAPHICS_FLATNESS);
    outFormat = stayPng ? "png" : "jpeg";
  }

  const encoded = encodeStillToBudget(
    fitted,
    outFormat,
    ctx.quality,
    ctx.maxBytes,
    bakeOrientation(ctx.metadata),
  );
  return {
    bytes: encoded.bytes,
    format: outFormat,
    width: encoded.width,
    height: encoded.height,
    animated: false,
    lossless: false,
  };
}

function pickJpegDecodeScale(
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): JpegDecodeScale {
  if (Math.floor(srcW / 8) >= dstW && Math.floor(srcH / 8) >= dstH) {
    return "1/8";
  }
  if (Math.floor(srcW / 4) >= dstW && Math.floor(srcH / 4) >= dstH) {
    return "1/4";
  }
  if (Math.floor(srcW / 2) >= dstW && Math.floor(srcH / 2) >= dstH) {
    return "1/2";
  }
  return "1/1";
}

function shrinkJpeg(bytes: Uint8Array, ctx: ShrinkContext): ShrinkResult {
  const limits = ctx.maxPixels === undefined ? undefined : { maxPixels: ctx.maxPixels };
  const header = peekJpegHeader(bytes, ctx.maxPixels);
  const outFormat: OutputFormat =
    ctx.formatOpt === "png" || ctx.formatOpt === "gif" || ctx.formatOpt === "webp"
      ? ctx.formatOpt
      : "jpeg";
  const plan = planFileSpaceResize(header.width, header.height, ctx.orientation, ctx.resizeSpec);

  if (!ctx.skipLossless && !plan.needsTransform && outFormat === "jpeg") {
    const rewritten = transcodeJpeg(bytes, jpegTranscodeOptions(limits, ctx.metadata));
    if (rewritten.length <= ctx.maxBytes) {
      return {
        bytes: rewritten,
        format: "jpeg",
        width: plan.displayW,
        height: plan.displayH,
        animated: false,
        lossless: true,
      };
    }
  }

  const scale = pickJpegDecodeScale(
    plan.fileCrop.width,
    plan.fileCrop.height,
    plan.fileDstW,
    plan.fileDstH,
  );
  const state: { resizer: RowResizer | undefined } = { resizer: undefined };
  decodeJpegToRows(
    bytes,
    limits === undefined ? { scale } : { ...limits, scale },
    (info) => {
      const scaledCrop = scaleCropRect(
        plan.fileCrop,
        header.width,
        header.height,
        info.width,
        info.height,
      );
      state.resizer = createRowResizer(
        info.width,
        info.height,
        plan.fileDstW,
        plan.fileDstH,
        "lanczos3",
        true,
        scaledCrop,
      );
    },
    (_y, rgbaRow) => {
      state.resizer?.pushRow(rgbaRow);
    },
  );
  if (state.resizer === undefined) {
    throw namedError("shrinkImage", "JPEG has no image data");
  }
  const fitted = applyOrientation(state.resizer.finish(), ctx.orientation);
  const encoded = encodeStillToBudget(
    fitted,
    outFormat,
    ctx.quality,
    ctx.maxBytes,
    bakeOrientation(ctx.metadata),
  );
  return {
    bytes: encoded.bytes,
    format: outFormat,
    width: encoded.width,
    height: encoded.height,
    animated: false,
    lossless: false,
  };
}

/**
 * EXIF / ICC / XMP as raw payloads. PNG and JPEG only; GIF and unknown bytes
 * yield `{}`. `maxPixels` is applied to the declared dimensions before the
 * JPEG marker walk / PNG chunk walk.
 */
export function readImageMetadata(bytes: Uint8Array, options?: DecodeLimits): ImageMetadata {
  validateDecodeLimits("readImageMetadata", options);
  return readMetadata(bytes, options, true);
}

function readMetadata(
  bytes: Uint8Array,
  options: DecodeLimits | undefined,
  includeXmp: boolean,
): ImageMetadata {
  if (startsWith(bytes, PNG_SIGNATURE)) {
    const header = peekPngIhdr(bytes);
    if (header !== undefined) {
      checkDimensions("PNG", header.width, header.height, options?.maxPixels);
    }
    return readPngMetadataFields(bytes, includeXmp);
  }
  const b0 = bytes[0];
  const b1 = bytes[1];
  if (b0 === 0xff && b1 === 0xd8) {
    return readJpegMetadata(bytes, options?.maxPixels);
  }
  if (hasWebpSignature(bytes)) {
    return readWebpMetadata(bytes, options?.maxPixels);
  }
  return {};
}

function shrinkDecoded(
  bytes: Uint8Array,
  inputFormat: ImageFormat,
  still: PixelBuffer,
  animation: Animation | undefined,
  ctx: ShrinkContext,
): ShrinkResult {
  const animated = animation !== undefined && animation.frames.length > 1;
  const outFormat = chooseOutputFormat(still, inputFormat, ctx.formatOpt, animated, ctx.preferJpeg);
  const plan = planDisplayResize(still.width, still.height, ctx.resizeSpec);
  const sameContainer = outFormat === inputFormat;
  const keepAnimation = animated && (outFormat === "gif" || outFormat === "png");

  if (!ctx.skipLossless && !plan.needsTransform && sameContainer && (!animated || keepAnimation)) {
    const rewritten =
      animation !== undefined &&
      animation.frames.length > 1 &&
      (outFormat === "gif" || outFormat === "png")
        ? rewriteAnimation(animation, outFormat, ctx.metadata, ctx.orientation)
        : rewriteStill(bytes, still, inputFormat, ctx.metadata, ctx.orientation, ctx.maxPixels);
    if (rewritten.length <= ctx.maxBytes) {
      return {
        bytes: rewritten,
        format: outFormat,
        width: still.width,
        height: still.height,
        animated,
        lossless: true,
      };
    }
  }

  if (keepAnimation) {
    return encodeAnimationToBudget(animation, outFormat, ctx);
  }

  const fitted = resize(still, specToResizeOptions(ctx.resizeSpec));
  const encoded = encodeStillToBudget(
    fitted,
    outFormat,
    ctx.quality,
    ctx.maxBytes,
    bakeOrientation(ctx.metadata),
  );
  return {
    bytes: encoded.bytes,
    format: outFormat,
    width: encoded.width,
    height: encoded.height,
    animated: false,
    lossless: false,
  };
}

function chooseOutputFormat(
  image: PixelBuffer,
  inputFormat: ImageFormat,
  format: ShrinkFormat,
  animated: boolean,
  preferJpeg?: boolean,
): OutputFormat {
  if (format === "jpeg" || format === "png" || format === "gif" || format === "webp") {
    return format;
  }
  if (format === "keep") {
    if (
      inputFormat === "jpeg" ||
      inputFormat === "png" ||
      inputFormat === "gif" ||
      inputFormat === "webp"
    ) {
      return inputFormat;
    }
    throw namedError(
      "shrinkImage",
      `cannot keep ${inputFormat.toUpperCase()} format; use format "auto", "png", "jpeg", "gif", or "webp"`,
    );
  }
  if (animated && (inputFormat === "gif" || inputFormat === "png")) {
    return inputFormat;
  }
  if (inputFormat === "jpeg" || preferJpeg === true) {
    return "jpeg";
  }
  if (prefersPng(image)) {
    return "png";
  }
  return "jpeg";
}

/**
 * Alpha or ≤256 unique colors → PNG. Otherwise the left-neighbor flatness test
 * (≥ 0.15 identical to the pixel on the left → graphics/screenshot → PNG;
 * else photo → JPEG).
 */
function prefersPng(image: PixelBuffer): boolean {
  const data = image.data;
  const seen = new Set<number>();
  let colorsExceeded = false;
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i] ?? 0;
    const g = data[i + 1] ?? 0;
    const b = data[i + 2] ?? 0;
    const a = data[i + 3] ?? 0;
    if (a !== 255) {
      return true;
    }
    if (!colorsExceeded) {
      seen.add(rgbaKey(r, g, b, a));
      if (seen.size > 256) {
        colorsExceeded = true;
      }
    }
  }
  if (!colorsExceeded) {
    return true;
  }
  return leftNeighborFlatness(data, image.width, image.height) >= GRAPHICS_FLATNESS;
}

function leftNeighborFlatness(data: Uint8Array, width: number, height: number): number {
  const pixelCount = width * height;
  const step = pixelCount > FLATNESS_SAMPLE_CAP ? Math.ceil(pixelCount / FLATNESS_SAMPLE_CAP) : 1;
  let equal = 0;
  let compared = 0;
  for (let p = 0; p < pixelCount; p += step) {
    const x = p % width;
    if (x === 0) {
      continue;
    }
    const i = p << 2;
    const left = i - 4;
    if (
      data[i] === data[left] &&
      data[i + 1] === data[left + 1] &&
      data[i + 2] === data[left + 2] &&
      data[i + 3] === data[left + 3]
    ) {
      equal += 1;
    }
    compared += 1;
  }
  if (compared === 0) {
    return 0;
  }
  return equal / compared;
}

function rewriteStill(
  bytes: Uint8Array,
  image: PixelBuffer,
  format: ImageFormat,
  metadata: ImageMetadata | undefined,
  orientation: number,
  maxPixels: number | undefined,
): Uint8Array {
  const limits = maxPixels === undefined ? undefined : { maxPixels };
  if (format === "jpeg") {
    return transcodeJpeg(bytes, jpegTranscodeOptions(limits, metadata));
  }
  if (format === "gif") {
    return encodeGif(image);
  }
  if (format === "webp") {
    const c = parseWebpContainer(bytes, maxPixels);
    if (c.vp8 !== undefined && c.vp8l === undefined) {
      // Lossy VP8: preserve bitstream intact; strip private metadata unless carried.
      const stripped =
        metadata?.exif !== undefined || metadata?.xmp !== undefined
          ? bytes
          : stripWebpMetadata(bytes, orientationExif(orientation));
      return stripped === bytes ? bytes.slice() : stripped;
    }
    const fileOrder = decodeWebp(bytes, ignoreOrientation(limits));
    return encodeWebp(fileOrder, webpEncodeOptions(withOrientationTag(metadata, orientation)));
  }
  const fileOrder = decodePng(bytes, ignoreOrientation(limits));
  return encodePng(fileOrder, pngEncodeOptions(withOrientationTag(metadata, orientation)));
}

function rewriteAnimation(
  animation: Animation,
  outFormat: "gif" | "png",
  metadata: ImageMetadata | undefined,
  orientation: number,
): Uint8Array {
  const delays = convertDelays(animation.format, outFormat, animation.delays);
  if (outFormat === "gif") {
    return writeGif(animation.frames, delays, animation.loop);
  }
  return writeApng(
    animation.fileFrames,
    delays,
    animation.loop,
    withOrientationTag(metadata, orientation),
  );
}

/**
 * Walk the format's quality/palette ladder once at the current size, then
 * downscale ×0.8 and repeat until `SHRINK_MIN_SIDE`. Bound: ladder length ×
 * downscale steps. No shared encode cap.
 */
function encodeStillToBudget(
  image: PixelBuffer,
  format: OutputFormat,
  quality: JpegEncodeOptions["quality"],
  maxBytes: number,
  metadata: ImageMetadata | undefined,
): { bytes: Uint8Array; width: number; height: number } {
  let current = image;

  for (;;) {
    const encoded = encodeStillAtSize(current, format, quality, maxBytes, metadata);
    if (encoded.length <= maxBytes) {
      return { bytes: encoded, width: current.width, height: current.height };
    }
    let next = nextDownscaleSide(current);
    if (next === undefined) {
      throw cannotFit(current, maxBytes);
    }
    if (format === "png" || format === "webp") {
      next = skipHopelessSides(current, next, encoded.length, maxBytes);
    }
    current = resize(current, { maxSide: next });
  }
}

function encodeStillAtSize(
  image: PixelBuffer,
  format: OutputFormat,
  quality: JpegEncodeOptions["quality"],
  maxBytes: number,
  metadata: ImageMetadata | undefined,
): Uint8Array {
  if (format === "jpeg") {
    const attempts = jpegQualityAttempts(quality);
    let last: Uint8Array | undefined;
    for (let i = 0; i < attempts.length; i++) {
      const q = attempts[i];
      if (q === undefined) {
        break;
      }
      last = encodeJpeg(image, jpegEncodeOptions(q, metadata));
      if (last.length <= maxBytes) {
        return last;
      }
    }
    return last ?? encodeJpeg(image, jpegEncodeOptions("balanced", metadata));
  }
  if (format === "png" || format === "webp") {
    const encode =
      format === "png"
        ? (img: PixelBuffer) => encodePng(img, pngEncodeOptions(metadata))
        : (img: PixelBuffer) => encodeWebp(img, webpEncodeOptions(metadata));
    const full = encode(image);
    if (full.length <= maxBytes) {
      return full;
    }
    const quantized = quantizeToPalette(image.data, image.width, image.height, 256);
    return encode({ width: image.width, height: image.height, data: quantized.data });
  }
  let last: Uint8Array | undefined;
  for (let i = 0; i < GIF_COLOR_LADDER.length; i++) {
    const maxColors = GIF_COLOR_LADDER[i];
    if (maxColors === undefined) {
      break;
    }
    last = encodeGif(image, { maxColors, dither: "floyd-steinberg" });
    if (last.length <= maxBytes) {
      return last;
    }
  }
  return last ?? encodeGif(image, { maxColors: 64, dither: "floyd-steinberg" });
}

function encodeAnimationToBudget(
  animation: Animation,
  format: "gif" | "png",
  ctx: ShrinkContext,
): ShrinkResult {
  const opts = specToResizeOptions(ctx.resizeSpec);
  const frames = resizeFramesWithOptions(animation.frames, opts, ctx.maxPixels);
  const delays = convertDelays(animation.format, format, animation.delays);
  return encodeResizedAnimationToBudget(frames, delays, animation.loop, format, ctx);
}

function encodeResizedAnimationToBudget(
  initialFrames: PixelBuffer[],
  initialDelays: number[],
  loop: number | undefined,
  format: "gif" | "png",
  ctx: ShrinkContext,
): ShrinkResult {
  let frames = initialFrames;
  let delays = initialDelays;
  const meta = format === "png" ? bakeOrientation(ctx.metadata) : undefined;

  for (;;) {
    const first = frames[0];
    if (first === undefined) {
      throw namedError("shrinkImage", "animation has no frames");
    }

    const encoded = encodeAnimationAtSize(frames, delays, loop, format, ctx.maxBytes, meta);
    if (encoded.length <= ctx.maxBytes) {
      return animationResult(encoded, format, first);
    }

    if (frames.length > 2) {
      const dropped = dropEveryOther(frames, delays);
      frames = dropped.frames;
      delays = dropped.delays;
      const droppedOut = encodeAnimationAtSize(frames, delays, loop, format, ctx.maxBytes, meta);
      if (droppedOut.length <= ctx.maxBytes) {
        return animationResult(droppedOut, format, first);
      }
    }

    const next = nextDownscaleSide(first);
    if (next === undefined) {
      throw cannotFit(first, ctx.maxBytes);
    }
    frames = resizeFramesWithOptions(frames, { maxSide: next }, ctx.maxPixels);
  }
}

function encodeAnimationAtSize(
  frames: readonly PixelBuffer[],
  delays: readonly number[],
  loop: number | undefined,
  format: "gif" | "png",
  maxBytes: number,
  metadata: ImageMetadata | undefined,
): Uint8Array {
  if (format === "gif") {
    let last: Uint8Array | undefined;
    for (let i = 0; i < GIF_COLOR_LADDER.length; i++) {
      const maxColors = GIF_COLOR_LADDER[i];
      if (maxColors === undefined) {
        break;
      }
      last = writeGif(frames, delays, loop, { maxColors, dither: "floyd-steinberg" });
      if (last.length <= maxBytes) {
        return last;
      }
    }
    return last ?? writeGif(frames, delays, loop, { maxColors: 64, dither: "floyd-steinberg" });
  }
  return writeApng(frames, delays, loop, metadata);
}

function animationResult(
  bytes: Uint8Array,
  format: "gif" | "png",
  frame: PixelBuffer,
): ShrinkResult {
  return {
    bytes,
    format,
    width: frame.width,
    height: frame.height,
    animated: true,
    lossless: false,
  };
}

function writeGif(
  frames: readonly PixelBuffer[],
  delays: readonly number[],
  loop: number | undefined,
  extra?: { readonly maxColors?: number; readonly dither?: GifEncodeOptions["dither"] },
): Uint8Array {
  if (frames.length === 1) {
    const frame = frames[0];
    if (frame === undefined) {
      throw namedError("shrinkImage", "GIF has no image data");
    }
    return encodeGif(frame, gifEncodeOptions(loop, extra));
  }
  const list: GifFrame[] = [];
  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i];
    if (frame === undefined) {
      continue;
    }
    list.push({
      width: frame.width,
      height: frame.height,
      data: frame.data,
      delay: clampDelay(delays[i] ?? 0, MAX_GIF_DELAY_MS),
    });
  }
  return encodeGif(list, gifEncodeOptions(loop, extra, "local"));
}

function writeApng(
  frames: readonly PixelBuffer[],
  delays: readonly number[],
  loop: number | undefined,
  metadata: ImageMetadata | undefined,
): Uint8Array {
  const list: ApngFrame[] = [];
  for (let i = 0; i < frames.length; i++) {
    const image = frames[i];
    if (image === undefined) {
      continue;
    }
    list.push({ image, delay: clampDelay(delays[i] ?? 0, MAX_APNG_DELAY_MS) });
  }
  const encoded = loop === undefined ? encodeApng(list) : encodeApng(list, { loop });
  return withPngMetadata(encoded, metadata);
}

function withPngMetadata(png: Uint8Array, metadata: ImageMetadata | undefined): Uint8Array {
  const extra = pngMetadataChunks(metadata);
  if (extra.length === 0) {
    return png;
  }
  const chunks = parsePngChunks(png);
  const parts: Uint8Array[] = [PNG_SIGNATURE];
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    if (chunk === undefined) {
      continue;
    }
    parts.push(createChunk(chunk.type, chunk.data));
    if (chunk.type === "IHDR") {
      for (let j = 0; j < extra.length; j++) {
        const piece = extra[j];
        if (piece !== undefined) {
          parts.push(piece);
        }
      }
    }
  }
  return concatBytes(parts);
}

function animationFromGif(decoded: GifDecodeResult): Animation | undefined {
  if (decoded.frames.length <= 1) {
    return undefined;
  }
  return {
    format: "gif",
    frames: decoded.frames,
    fileFrames: decoded.frames,
    delays: decoded.delays,
    loop: decoded.loop,
  };
}

function animationFromApng(
  decoded: {
    readonly frames: PixelBuffer[];
    readonly delays: number[];
    readonly loop: number | undefined;
  },
  orientation: number,
): Animation {
  const display: PixelBuffer[] = [];
  for (let i = 0; i < decoded.frames.length; i++) {
    const frame = decoded.frames[i];
    if (frame === undefined) {
      continue;
    }
    display.push(applyOrientation(frame, orientation));
  }
  return {
    format: "png",
    frames: display,
    fileFrames: decoded.frames,
    delays: decoded.delays,
    loop: decoded.loop,
  };
}

function decodedToStill(decoded: GifDecodeResult): PixelBuffer {
  const frame = decoded.frames[0];
  if (frame === undefined) {
    throw namedError("shrinkImage", "GIF has no frames");
  }
  return frame;
}

function displayFrame(
  frame: PixelBuffer | undefined,
  orientation: number,
  missing: string,
): PixelBuffer {
  if (frame === undefined) {
    throw namedError("shrinkImage", missing);
  }
  return applyOrientation(frame, orientation);
}

/** Same-container delays pass through (ms). Cross-container: browser ≤10 ms → 100 ms. */
function convertDelays(
  source: "gif" | "png",
  dest: "gif" | "png",
  delays: readonly number[],
): number[] {
  const out: number[] = [];
  for (let i = 0; i < delays.length; i++) {
    const d = delays[i] ?? 0;
    if (source !== dest && d <= BROWSER_MIN_DELAY_MS) {
      out.push(BROWSER_DEFAULT_DELAY_MS);
    } else {
      out.push(d);
    }
  }
  return out;
}

function resizeFramesWithOptions(
  frames: readonly PixelBuffer[],
  options: ResizeOptions,
  maxPixels: number | undefined,
): PixelBuffer[] {
  const first = frames[0];
  if (first === undefined) {
    return [];
  }
  const plan = resolveResizePlan(first.width, first.height, options);
  checkDimensions("resize", plan.dstW, plan.dstH, maxPixels ?? DEFAULT_MAX_PIXELS, frames.length);
  const out: PixelBuffer[] = [];
  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i];
    if (frame === undefined) {
      continue;
    }
    out.push(resize(frame, options));
  }
  return out;
}

function dropEveryOther(
  frames: readonly PixelBuffer[],
  delays: readonly number[],
): { frames: PixelBuffer[]; delays: number[] } {
  const nextFrames: PixelBuffer[] = [];
  const nextDelays: number[] = [];
  for (let i = 0; i < frames.length; i += 2) {
    const frame = frames[i];
    if (frame === undefined) {
      continue;
    }
    nextFrames.push(frame);
    const kept = delays[i] ?? 0;
    const dropped = i + 1 < frames.length ? (delays[i + 1] ?? 0) : 0;
    nextDelays.push(clampDelay(kept + dropped, MAX_GIF_DELAY_MS));
  }
  if (nextFrames.length < 2) {
    return { frames: frames.slice(), delays: delays.slice() };
  }
  return { frames: nextFrames, delays: nextDelays };
}

function clampDelay(delay: number, max: number): number {
  if (delay < 0) {
    return 0;
  }
  if (delay > max) {
    return max;
  }
  return delay;
}

/**
 * PNG only: walk further down the ×0.8 ladder while even a proportional
 * shrink of the smallest encode at this size (bytes ∝ pixels) stays over
 * budget. Downscaled images are denser, so bytes per pixel only rise and
 * the estimate errs toward trying a size, never toward skipping one that
 * would fit. Each skipped size saves a quantize + two encodes.
 */
function skipHopelessSides(
  image: PixelBuffer,
  first: number,
  bytes: number,
  maxBytes: number,
): number {
  const long = image.width > image.height ? image.width : image.height;
  let side = first;
  for (;;) {
    const predicted = bytes * (side / long) * (side / long);
    const next = Math.max(1, Math.round(side * DOWNSCALE));
    if (predicted <= maxBytes || next < SHRINK_MIN_SIDE || next >= side) {
      return side;
    }
    side = next;
  }
}

function nextDownscaleSide(image: PixelBuffer): number | undefined {
  const long = image.width > image.height ? image.width : image.height;
  const next = Math.max(1, Math.round(long * DOWNSCALE));
  if (next < SHRINK_MIN_SIDE || next >= long) {
    return undefined;
  }
  return next;
}

function bakeOrientation(metadata: ImageMetadata | undefined): ImageMetadata | undefined {
  if (metadata === undefined) {
    return undefined;
  }
  const exif = metadata.exif;
  if (exif === undefined) {
    return metadata;
  }
  return { ...metadata, exif: withExifOrientation(exif, 1) };
}

/** TIFF payload of a one-tag orientation EXIF, or undefined for 1 / invalid. */
function orientationExif(orientation: number): Uint8Array | undefined {
  if (orientation < 2 || orientation > 8) {
    return undefined;
  }
  return buildExifOrientationPayload(orientation).subarray(6);
}

/** Adds a one-tag orientation EXIF when `metadata` carries no EXIF of its own. */
function withOrientationTag(
  metadata: ImageMetadata | undefined,
  orientation: number,
): ImageMetadata | undefined {
  const exif = orientationExif(orientation);
  if (exif === undefined || metadata?.exif !== undefined) {
    return metadata;
  }
  return { ...metadata, exif };
}

/**
 * What an output carries. `keepMetadata: true`: everything read. Default: the
 * ICC profile only — it is how the pixels are meant to look (Display P3 photos
 * and screenshots go dull without it) and says nothing about the user, unlike
 * EXIF (GPS, device, time), XMP, and text chunks.
 */
function carriedMetadata(metadata: ImageMetadata, keep: boolean): ImageMetadata | undefined {
  if (keep) {
    if (metadata.exif === undefined && metadata.icc === undefined && metadata.xmp === undefined) {
      return undefined;
    }
    return metadata;
  }
  return metadata.icc === undefined ? undefined : { icc: metadata.icc };
}

function jpegTranscodeOptions(
  options: { readonly progressive?: boolean; readonly maxPixels?: number } | undefined,
  metadata: ImageMetadata | undefined,
): JpegTranscodeOptions {
  return {
    ...(options?.progressive === true ? { progressive: true as const } : {}),
    ...(options?.maxPixels !== undefined ? { maxPixels: options.maxPixels } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
  };
}

function jpegEncodeOptions(
  quality: NonNullable<JpegEncodeOptions["quality"]>,
  metadata: ImageMetadata | undefined,
): JpegEncodeOptions {
  if (metadata === undefined) {
    return { quality };
  }
  return { quality, metadata };
}

function pngEncodeOptions(
  metadata: ImageMetadata | undefined,
  maxColors?: number,
): PngEncodeOptions | undefined {
  if (maxColors !== undefined && metadata !== undefined) {
    return { maxColors, metadata };
  }
  if (maxColors !== undefined) {
    return { maxColors };
  }
  if (metadata !== undefined) {
    return { metadata };
  }
  return undefined;
}

function gifEncodeOptions(
  loop: number | undefined,
  extra: { readonly maxColors?: number; readonly dither?: GifEncodeOptions["dither"] } | undefined,
  palette?: GifEncodeOptions["palette"],
): GifEncodeOptions {
  return {
    ...(palette !== undefined ? { palette } : {}),
    ...(extra?.maxColors !== undefined ? { maxColors: extra.maxColors } : {}),
    ...(extra?.dither !== undefined ? { dither: extra.dither } : {}),
    ...(loop !== undefined ? { loop } : {}),
  };
}

/**
 * Smaller of the rewrite and the original. With `keepMetadata: false` the
 * original is never handed back with its EXIF / XMP / text intact: it is
 * stripped in place (no re-encode, entropy data copied as-is), and if that
 * fails the metadata-free rewrite is returned even though it is larger.
 */
function finishOptimize(
  original: Uint8Array,
  candidate: Uint8Array,
  format: OutputFormat,
  animated: boolean,
  keepMetadata: boolean,
  orientation: number,
): OptimizeResult {
  if (candidate !== original && candidate.length < original.length) {
    return { bytes: candidate, format, animated, changed: true };
  }
  if (keepMetadata) {
    return { bytes: original, format, animated, changed: false };
  }
  let stripped: Uint8Array;
  try {
    stripped = stripMetadata(original, format, orientation);
  } catch (error) {
    if (candidate === original) {
      throw error;
    }
    return { bytes: candidate, format, animated, changed: true };
  }
  if (candidate !== original && candidate.length < stripped.length) {
    return { bytes: candidate, format, animated, changed: true };
  }
  return { bytes: stripped, format, animated, changed: stripped !== original };
}

function webpEncodeOptions(metadata: ImageMetadata | undefined): WebpEncodeOptions | undefined {
  return metadata === undefined ? undefined : { metadata };
}

function stripMetadata(bytes: Uint8Array, format: OutputFormat, orientation: number): Uint8Array {
  if (format === "jpeg") {
    return stripJpegMetadata(bytes, orientation);
  }
  if (format === "png") {
    return stripPngMetadata(bytes, orientationExif(orientation));
  }
  if (format === "webp") {
    return stripWebpMetadata(bytes, orientationExif(orientation));
  }
  return stripGifMetadata(bytes);
}

/**
 * IHDR width / height / bit depth without walking the rest of the file.
 * Bit depth 16 is the lossless early-out: re-encoding would drop to 8-bit.
 */
function peekPngIhdr(
  bytes: Uint8Array,
): { readonly width: number; readonly height: number; readonly bitDepth: number } | undefined {
  if (bytes.length < 29 || !startsWith(bytes, PNG_SIGNATURE)) {
    return undefined;
  }
  if (
    bytes[12] !== IHDR[0] ||
    bytes[13] !== IHDR[1] ||
    bytes[14] !== IHDR[2] ||
    bytes[15] !== IHDR[3]
  ) {
    return undefined;
  }
  if (readUint32BE(bytes, 8) !== 13) {
    return undefined;
  }
  return {
    width: readUint32BE(bytes, 16),
    height: readUint32BE(bytes, 20),
    bitDepth: bytes[24] ?? 0,
  };
}

/** Exported for tests that assert the quality sequence actually encoded. */
export function jpegQualityAttempts(
  quality: JpegEncodeOptions["quality"],
): Array<NonNullable<JpegEncodeOptions["quality"]>> {
  const start = quality ?? "balanced";
  const startNum = numericJpegQuality(start);
  const attempts: Array<NonNullable<JpegEncodeOptions["quality"]>> = [start];
  for (let i = 0; i < JPEG_QUALITY_LADDER.length; i++) {
    const q = JPEG_QUALITY_LADDER[i];
    if (q !== undefined && q < startNum) {
      attempts.push(q);
    }
  }
  return attempts;
}

function numericJpegQuality(quality: JpegEncodeOptions["quality"]): number {
  if (quality === undefined || quality === "balanced") {
    return 80;
  }
  if (quality === "small") {
    return 65;
  }
  if (quality === "high") {
    return 90;
  }
  if (typeof quality === "number" && Number.isInteger(quality) && quality >= 1 && quality <= 100) {
    return quality;
  }
  throw new RangeError('quality must be "small", "balanced", "high", or an integer from 1 to 100');
}

function requireJpegQuality(
  fn: string,
  quality: JpegEncodeOptions["quality"],
): NonNullable<JpegEncodeOptions["quality"]> {
  try {
    numericJpegQuality(quality);
  } catch {
    throw namedRangeError(
      fn,
      'quality must be "small", "balanced", "high", or an integer from 1 to 100',
    );
  }
  return quality ?? "balanced";
}

function cannotFit(image: PixelBuffer, maxBytes: number): Error {
  return namedError(
    "shrinkImage",
    `cannot fit ${image.width}x${image.height} within maxBytes (${maxBytes})`,
  );
}

function requirePositiveInt(fn: string, value: number, name: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw namedRangeError(fn, `${name} must be a positive integer`);
  }
}

function validateDecodeLimits(fn: string, options: DecodeLimits | undefined): void {
  if (options === undefined || options.maxPixels === undefined) {
    return;
  }
  if (!Number.isFinite(options.maxPixels) || options.maxPixels <= 0) {
    throw namedRangeError(fn, "maxPixels must be a positive number");
  }
}

/** `value` is `unknown`: untyped JS callers can pass anything. */
function validateKeepMetadata(fn: string, value: unknown): void {
  if (value !== undefined && typeof value !== "boolean") {
    throw namedRangeError(fn, "keepMetadata must be a boolean");
  }
}

function requireFormat(bytes: Uint8Array, fn: string): ImageFormat {
  const format = sniffImageFormat(bytes);
  if (format !== null) {
    return format;
  }
  throw namedError(fn, unsupportedFormatMessage(bytes));
}

function unsupportedFormatMessage(bytes: Uint8Array): string {
  if (bytes.length >= 12 && startsWithAt(bytes, 4, FTYP)) {
    const brand = latin1(bytes, 8, 4);
    if (brand === "heic" || brand === "heix" || brand === "hevc" || brand === "mif1") {
      return "HEIC is not supported";
    }
    if (brand === "avif") {
      return "AVIF is not supported";
    }
  }
  const b0 = bytes[0];
  const b1 = bytes[1];
  const b2 = bytes[2];
  const b3 = bytes[3];
  if (
    (b0 === 0x49 && b1 === 0x49 && b2 === 0x2a && b3 === 0x00) ||
    (b0 === 0x4d && b1 === 0x4d && b2 === 0x00 && b3 === 0x2a)
  ) {
    return "TIFF is not supported";
  }
  return "unknown image format";
}

function decodeOpts(options: DecodeLimits | undefined): DecodeLimits | undefined {
  if (options?.maxPixels === undefined) {
    return undefined;
  }
  return { maxPixels: options.maxPixels };
}

function ignoreOrientation(
  options: DecodeLimits | undefined,
): DecodeLimits & { readonly orientation: "ignore" } {
  if (options?.maxPixels !== undefined) {
    return { maxPixels: options.maxPixels, orientation: "ignore" };
  }
  return { orientation: "ignore" };
}

function gifHasMultipleImages(bytes: Uint8Array): boolean {
  if (bytes.length < 13) {
    return false;
  }
  const packed = bytes[10] ?? 0;
  let pos = 13;
  if ((packed & 0x80) !== 0) {
    pos += 3 * (1 << ((packed & 7) + 1));
  }
  let count = 0;
  while (pos < bytes.length) {
    const marker = bytes[pos];
    if (marker === 0x3b) {
      break;
    }
    if (marker === 0x00) {
      pos += 1;
      continue;
    }
    if (marker === 0x2c) {
      if (pos + 10 > bytes.length) {
        break;
      }
      const localPacked = bytes[pos + 9] ?? 0;
      pos += 10;
      if ((localPacked & 0x80) !== 0) {
        pos += 3 * (1 << ((localPacked & 7) + 1));
      }
      pos += 1;
      pos = skipSubBlocks(bytes, pos);
      count += 1;
      if (count > 1) {
        return true;
      }
      continue;
    }
    if (marker === 0x21) {
      pos += 2;
      pos = skipSubBlocks(bytes, pos);
      continue;
    }
    break;
  }
  return false;
}

function skipSubBlocks(bytes: Uint8Array, start: number): number {
  let pos = start;
  while (pos < bytes.length) {
    const n = bytes[pos];
    if (n === undefined) {
      return pos;
    }
    pos += 1;
    if (n === 0) {
      return pos;
    }
    pos += n;
  }
  return pos;
}

function namedError(fn: string, message: string): Error {
  return new Error(`${fn}: ${message}`);
}

function namedRangeError(fn: string, message: string): RangeError {
  return new RangeError(`${fn}: ${message}`);
}

function startsWith(bytes: Uint8Array, sig: ArrayLike<number>): boolean {
  return startsWithAt(bytes, 0, sig);
}

function startsWithAt(bytes: Uint8Array, offset: number, sig: ArrayLike<number>): boolean {
  if (offset + sig.length > bytes.length) {
    return false;
  }
  for (let i = 0; i < sig.length; i++) {
    if (bytes[offset + i] !== sig[i]) {
      return false;
    }
  }
  return true;
}

function latin1(bytes: Uint8Array, offset: number, length: number): string {
  let s = "";
  for (let i = 0; i < length; i++) {
    s += String.fromCharCode(bytes[offset + i] ?? 0);
  }
  return s;
}
