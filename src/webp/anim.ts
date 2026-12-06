/**
 * Animated WebP (`ANIM` / `ANMF`, RFC 9649) decode and encode.
 *
 * Streams frames through a single reusable RGBA canvas on decode (matching
 * `decodeApngChunksToFrames` / `decodeGifFrames`), and plans minimal even-aligned
 * dirty rectangles with consecutive duplicate merging on encode.
 */

import { applyOrientation } from "../jpeg/exif.ts";
import { checkDimensions, DEFAULT_MAX_PIXELS } from "../limits.ts";
import type { ImageMetadata } from "../metadata.ts";
import type { PixelBuffer } from "../pixels.ts";
import {
  buildVp8x,
  hasWebpSignature,
  parseWebpContainer,
  webpError,
  webpRangeError,
  writeWebpChunks,
  type WebpAnmfFrame,
  type WebpChunk,
  type WebpContainer,
} from "./riff.ts";
import { decodeVp8Payload } from "./vp8.ts";
import { encodeVp8Payload, wrapVp8Container, type WebpQuality } from "./vp8_encode.ts";
import { decodeVp8lPayload, decodeWebpAlphaPlane } from "./vp8l.ts";
import { encodeVp8lPayload, wrapVp8lContainer } from "./vp8l_encode.ts";

export type WebpFrame = {
  readonly image: PixelBuffer;
  /** Delay in milliseconds. Default 100. */
  readonly delay?: number;
};

export type WebpDecodeResult = {
  readonly width: number;
  readonly height: number;
  readonly frames: PixelBuffer[];
  /** Milliseconds per frame. */
  readonly delays: number[];
  /** `0` = loop forever; `undefined` when not animated. */
  readonly loop: number | undefined;
};

export type WebpAnimEncodeOptions = {
  /** Loop count: `0` = forever (default for animations), `n` = play `n` times. */
  readonly loop?: number;
  /**
   * When omitted (default), emits lossless `VP8L` frames.
   * When set (`"small" | "balanced" | "high"` or `1..100`), emits lossy `VP8 `
   * (+ lossless `ALPH` when needed) frames.
   */
  readonly quality?: WebpQuality;
  /** EXIF / ICC / XMP metadata chunks. Default none. */
  readonly metadata?: ImageMetadata;
};

export type WebpStreamResult = {
  readonly width: number;
  readonly height: number;
  readonly frameCount: number;
  readonly loop: number | undefined;
};

const DISPOSE_NONE = 0;
const DISPOSE_BACKGROUND = 1;
// RFC 9649 ANMF flags bit 1: 0 = alpha blend over canvas, 1 = overwrite (no blend)
const BLEND_OVER = 0;
const BLEND_SOURCE = 1;
const MAX_ANMF_DURATION = 0xffffff;

/** True when `bytes` is a RIFF/WEBP container with multiple animation frames. */
export function isAnimatedWebp(bytes: Uint8Array): boolean {
  if (!hasWebpSignature(bytes)) {
    return false;
  }
  try {
    return parseWebpContainer(bytes).animated;
  } catch {
    return false;
  }
}

function writeU24LE(out: Uint8Array, o: number, v: number): void {
  out[o] = v & 0xff;
  out[o + 1] = (v >>> 8) & 0xff;
  out[o + 2] = (v >>> 16) & 0xff;
}

function writeU32LE(out: Uint8Array, o: number, v: number): void {
  out[o] = v & 0xff;
  out[o + 1] = (v >>> 8) & 0xff;
  out[o + 2] = (v >>> 16) & 0xff;
  out[o + 3] = (v >>> 24) & 0xff;
}

function fillRect(
  canvas: Uint8Array,
  canvasW: number,
  x: number,
  y: number,
  w: number,
  h: number,
  bg: readonly [number, number, number, number],
): void {
  const [br, bgc, bb, ba] = bg;
  for (let row = 0; row < h; row++) {
    let o = ((y + row) * canvasW + x) * 4;
    for (let col = 0; col < w; col++) {
      canvas[o] = br;
      canvas[o + 1] = bgc;
      canvas[o + 2] = bb;
      canvas[o + 3] = ba;
      o += 4;
    }
  }
}

function blendOverRect(
  canvas: Uint8Array,
  canvasW: number,
  frame: Uint8Array,
  fx: number,
  fy: number,
  fw: number,
  fh: number,
): void {
  for (let row = 0; row < fh; row++) {
    let so = row * fw * 4;
    let doff = ((fy + row) * canvasW + fx) * 4;
    for (let col = 0; col < fw; col++) {
      const sa = frame[so + 3] ?? 0;
      if (sa === 255) {
        canvas[doff] = frame[so] ?? 0;
        canvas[doff + 1] = frame[so + 1] ?? 0;
        canvas[doff + 2] = frame[so + 2] ?? 0;
        canvas[doff + 3] = 255;
      } else if (sa > 0) {
        const da = canvas[doff + 3] ?? 0;
        if (da === 0) {
          canvas[doff] = frame[so] ?? 0;
          canvas[doff + 1] = frame[so + 1] ?? 0;
          canvas[doff + 2] = frame[so + 2] ?? 0;
          canvas[doff + 3] = sa;
        } else {
          // Exact RFC 9649 non-premultiplied Porter-Duff source-over
          const invSa = 255 - sa;
          const outA = sa * 255 + da * invSa;
          const sr = frame[so] ?? 0;
          const sg = frame[so + 1] ?? 0;
          const sb = frame[so + 2] ?? 0;
          const dr = canvas[doff] ?? 0;
          const dg = canvas[doff + 1] ?? 0;
          const db = canvas[doff + 2] ?? 0;
          const daTerm = da * invSa;
          canvas[doff] = Math.trunc((sr * sa * 255 + dr * daTerm + (outA >>> 1)) / outA);
          canvas[doff + 1] = Math.trunc((sg * sa * 255 + dg * daTerm + (outA >>> 1)) / outA);
          canvas[doff + 2] = Math.trunc((sb * sa * 255 + db * daTerm + (outA >>> 1)) / outA);
          canvas[doff + 3] = Math.trunc((outA + 127) / 255);
        }
      }
      so += 4;
      doff += 4;
    }
  }
}

function copyRect(
  canvas: Uint8Array,
  canvasW: number,
  frame: Uint8Array,
  fx: number,
  fy: number,
  fw: number,
  fh: number,
): void {
  const rowBytes = fw * 4;
  for (let row = 0; row < fh; row++) {
    const srcOff = row * rowBytes;
    const dstOff = ((fy + row) * canvasW + fx) * 4;
    canvas.set(frame.subarray(srcOff, srcOff + rowBytes), dstOff);
  }
}

function decodeAnmfSubframe(frame: WebpAnmfFrame, maxPixels: number | undefined): PixelBuffer {
  if (frame.vp8l !== undefined) {
    const img = decodeVp8lPayload(frame.vp8l, maxPixels);
    if (img.width !== frame.width || img.height !== frame.height) {
      throw webpError("ANMF frame dimensions do not match VP8L payload");
    }
    return img;
  }
  if (frame.vp8 !== undefined) {
    const alpha =
      frame.alph !== undefined
        ? decodeWebpAlphaPlane(frame.alph, frame.width, frame.height)
        : undefined;
    const img = decodeVp8Payload(frame.vp8, maxPixels, alpha);
    if (img.width !== frame.width || img.height !== frame.height) {
      throw webpError("ANMF frame dimensions do not match VP8 payload");
    }
    return img;
  }
  throw webpError("ANMF frame missing VP8 or VP8L payload");
}

/**
 * Stream composited file-order RGBA frames from a parsed `WebpContainer` through
 * a single reusable canvas. `frame.data` is overwritten by the next frame — copy
 * or resize it synchronously inside `onFrame`.
 */
export function decodeWebpContainerToFrames(
  c: WebpContainer,
  maxPixels: number | undefined,
  onFrame: (frame: PixelBuffer, delayMs: number) => void,
  stopAfterFirst = false,
): WebpStreamResult {
  const budget = maxPixels ?? DEFAULT_MAX_PIXELS;
  checkDimensions("WebP", c.width, c.height, budget);

  if (!c.animated && c.frames.length === 0) {
    let img: PixelBuffer;
    if (c.vp8l !== undefined) {
      img = decodeVp8lPayload(c.vp8l, budget);
    } else if (c.vp8 !== undefined) {
      const alpha =
        c.alph !== undefined ? decodeWebpAlphaPlane(c.alph, c.width, c.height) : undefined;
      img = decodeVp8Payload(c.vp8, budget, alpha);
    } else {
      throw webpError("missing VP8 or VP8L chunk");
    }
    onFrame(img, 0);
    return { width: img.width, height: img.height, frameCount: 1, loop: undefined };
  }

  if (c.frames.length === 0) {
    throw webpError("missing ANMF frames");
  }

  const countToDecode = stopAfterFirst ? 1 : c.frames.length;
  const totalPixels = c.width * c.height * countToDecode;
  if (totalPixels > budget) {
    throw webpRangeError(`WebP animation pixel budget exceeded (${totalPixels} > ${budget})`);
  }

  // Per RFC 9649 / libwebp / browsers, animation canvas starts transparent and
  // DISPOSE_BACKGROUND clears the frame rect to transparent [0, 0, 0, 0].
  const bg: readonly [number, number, number, number] = [0, 0, 0, 0];
  const canvas = new Uint8Array(c.width * c.height * 4);
  fillRect(canvas, c.width, 0, 0, c.width, c.height, bg);
  const frameView: PixelBuffer = { width: c.width, height: c.height, data: canvas };

  for (let i = 0; i < countToDecode; i++) {
    const f = c.frames[i];
    if (f === undefined) {
      continue;
    }
    if (f.x + f.width > c.width || f.y + f.height > c.height) {
      throw webpError("ANMF frame exceeds canvas bounds");
    }
    const sub = decodeAnmfSubframe(f, budget);
    if (f.blend === BLEND_OVER) {
      blendOverRect(canvas, c.width, sub.data, f.x, f.y, f.width, f.height);
    } else {
      copyRect(canvas, c.width, sub.data, f.x, f.y, f.width, f.height);
    }
    onFrame(frameView, f.duration);
    if (f.dispose === DISPOSE_BACKGROUND && i + 1 < countToDecode) {
      fillRect(canvas, c.width, f.x, f.y, f.width, f.height, bg);
    }
  }

  return {
    width: c.width,
    height: c.height,
    frameCount: countToDecode,
    loop: c.frames.length > 1 ? (c.anim?.loop ?? 0) : undefined,
  };
}

/**
 * Decode an animated (or still) WebP into composited RGBA frames + delays.
 */
export function decodeAnimatedWebp(
  bytes: Uint8Array,
  options?: { readonly maxPixels?: number; readonly orientation?: "apply" | "ignore" },
): WebpDecodeResult {
  const orientationOpt: unknown = options?.orientation;
  if (orientationOpt !== undefined && orientationOpt !== "apply" && orientationOpt !== "ignore") {
    throw webpRangeError('orientation must be "apply" or "ignore"');
  }
  const c = parseWebpContainer(bytes, options?.maxPixels);
  const frames: PixelBuffer[] = [];
  const delays: number[] = [];
  const applyOrient = orientationOpt !== "ignore" && c.orientation !== 1;

  const info = decodeWebpContainerToFrames(c, options?.maxPixels, (frame, delayMs) => {
    const copy: PixelBuffer = {
      width: frame.width,
      height: frame.height,
      data: frame.data.slice(),
    };
    frames.push(applyOrient ? applyOrientation(copy, c.orientation) : copy);
    delays.push(delayMs);
  });

  const first = frames[0];
  return {
    width: first?.width ?? info.width,
    height: first?.height ?? info.height,
    frames,
    delays,
    loop: info.loop,
  };
}

function framesIdentical(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function computeDirtyRect(
  prev: Uint8Array,
  curr: Uint8Array,
  width: number,
  height: number,
): { x: number; y: number; w: number; h: number } | undefined {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    const rowOff = y * width * 4;
    for (let x = 0; x < width; x++) {
      const o = rowOff + x * 4;
      if (
        prev[o] !== curr[o] ||
        prev[o + 1] !== curr[o + 1] ||
        prev[o + 2] !== curr[o + 2] ||
        prev[o + 3] !== curr[o + 3]
      ) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) {
    return undefined;
  }
  // RFC 9649 requires ANMF frame offsets to be even.
  const x = minX & ~1;
  const y = minY & ~1;
  return { x, y, w: maxX - x + 1, h: maxY - y + 1 };
}

function extractSubRect(
  src: Uint8Array,
  srcW: number,
  x: number,
  y: number,
  w: number,
  h: number,
): PixelBuffer {
  if (x === 0 && y === 0 && w === srcW && src.length === w * h * 4) {
    return { width: w, height: h, data: src };
  }
  const out = new Uint8Array(w * h * 4);
  const rowBytes = w * 4;
  for (let r = 0; r < h; r++) {
    const so = ((y + r) * srcW + x) * 4;
    out.set(src.subarray(so, so + rowBytes), r * rowBytes);
  }
  return { width: w, height: h, data: out };
}

function buildAnmfChunk(
  x: number,
  y: number,
  w: number,
  h: number,
  durationMs: number,
  dispose: number,
  blend: number,
  subChunks: readonly WebpChunk[],
): Uint8Array {
  let subSize = 0;
  for (let i = 0; i < subChunks.length; i++) {
    const ch = subChunks[i];
    if (ch !== undefined) {
      subSize += 8 + ch.data.length + (ch.data.length & 1);
    }
  }
  const out = new Uint8Array(16 + subSize);
  writeU24LE(out, 0, x >>> 1);
  writeU24LE(out, 3, y >>> 1);
  writeU24LE(out, 6, w - 1);
  writeU24LE(out, 9, h - 1);
  writeU24LE(out, 12, Math.min(MAX_ANMF_DURATION, Math.max(0, Math.round(durationMs))));
  out[15] = (dispose & 1) | ((blend & 1) << 1);

  let pos = 16;
  for (let i = 0; i < subChunks.length; i++) {
    const ch = subChunks[i];
    if (ch === undefined) {
      continue;
    }
    out[pos] = ch.fourcc.charCodeAt(0) & 0xff;
    out[pos + 1] = ch.fourcc.charCodeAt(1) & 0xff;
    out[pos + 2] = ch.fourcc.charCodeAt(2) & 0xff;
    out[pos + 3] = ch.fourcc.charCodeAt(3) & 0xff;
    writeU32LE(out, pos + 4, ch.data.length);
    out.set(ch.data, pos + 8);
    pos += 8 + ch.data.length + (ch.data.length & 1);
  }
  return out;
}

/**
 * Encode one or more RGBA frames as an Animated WebP (`VP8X` + `ANIM` + `ANMF`).
 * Emits a still WebP when only a single frame remains after duplicate merging.
 */
export function encodeAnimatedWebp(
  frames: readonly WebpFrame[],
  options?: WebpAnimEncodeOptions,
): Uint8Array {
  if (frames.length === 0) {
    throw webpRangeError("at least one frame is required");
  }
  const firstFrame = frames[0];
  if (firstFrame === undefined) {
    throw webpRangeError("at least one frame is required");
  }
  const width = firstFrame.image.width;
  const height = firstFrame.image.height;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw webpRangeError("dimensions must be positive integers");
  }
  const loop = options?.loop ?? 0;
  if (!Number.isInteger(loop) || loop < 0 || loop > 0xffff) {
    throw webpRangeError("loop must be an integer from 0 to 65535");
  }

  // Validate dimensions and merge consecutive identical frames (summing delays)
  const merged: { image: PixelBuffer; delay: number }[] = [];
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    if (f === undefined) {
      continue;
    }
    if (f.image.width !== width || f.image.height !== height) {
      throw webpRangeError("all animation frames must have the same dimensions");
    }
    if (f.image.data.length < width * height * 4) {
      throw webpRangeError("frame RGBA buffer smaller than width * height * 4");
    }
    const delay = f.delay ?? 100;
    if (!Number.isFinite(delay) || delay < 0) {
      throw webpRangeError("frame delay must be a non-negative finite number");
    }
    const prev = merged[merged.length - 1];
    if (prev !== undefined && framesIdentical(prev.image.data, f.image.data)) {
      prev.delay = Math.min(MAX_ANMF_DURATION, prev.delay + delay);
    } else {
      merged.push({ image: f.image, delay });
    }
  }

  const quality = options?.quality;
  const metadata = options?.metadata;

  // Single frame → emit compact still WebP
  if (merged.length === 1) {
    const only = merged[0];
    if (only === undefined) {
      throw webpRangeError("at least one frame is required");
    }
    if (quality !== undefined) {
      const { vp8, alph } = encodeVp8Payload(only.image, quality);
      return wrapVp8Container(width, height, vp8, alph, metadata);
    }
    const { payload, hasAlpha } = encodeVp8lPayload(only.image);
    return wrapVp8lContainer(width, height, payload, hasAlpha, metadata);
  }

  const anmfChunks: WebpChunk[] = [];
  let anyAlpha = false;
  let prevData: Uint8Array | undefined;

  for (let i = 0; i < merged.length; i++) {
    const cur = merged[i];
    if (cur === undefined) {
      continue;
    }
    let rx = 0;
    let ry = 0;
    let rw = width;
    let rh = height;
    if (prevData !== undefined) {
      const dirty = computeDirtyRect(prevData, cur.image.data, width, height);
      if (dirty !== undefined) {
        rx = dirty.x;
        ry = dirty.y;
        rw = dirty.w;
        rh = dirty.h;
      } else {
        rw = 1;
        rh = 1;
      }
    }

    const subImg = extractSubRect(cur.image.data, width, rx, ry, rw, rh);
    const subChunks: WebpChunk[] = [];
    if (quality !== undefined) {
      const { vp8, alph } = encodeVp8Payload(subImg, quality);
      if (alph !== undefined) {
        anyAlpha = true;
        subChunks.push({ fourcc: "ALPH", data: alph });
      }
      subChunks.push({ fourcc: "VP8 ", data: vp8 });
    } else {
      const { payload, hasAlpha } = encodeVp8lPayload(subImg);
      if (hasAlpha) {
        anyAlpha = true;
      }
      subChunks.push({ fourcc: "VP8L", data: payload });
    }

    // Overwrite dirty rect directly (BLEND_SOURCE = 1) so transparent pixels in
    // the new frame replace opaque pixels from the previous frame cleanly.
    anmfChunks.push({
      fourcc: "ANMF",
      data: buildAnmfChunk(rx, ry, rw, rh, cur.delay, DISPOSE_NONE, BLEND_SOURCE, subChunks),
    });
    prevData = cur.image.data;
  }

  const icc = metadata?.icc !== undefined && metadata.icc.length > 0 ? metadata.icc : undefined;
  const exif = metadata?.exif !== undefined && metadata.exif.length > 0 ? metadata.exif : undefined;
  const xmp = metadata?.xmp !== undefined && metadata.xmp.length > 0 ? metadata.xmp : undefined;

  const animData = new Uint8Array(6);
  // Background BGRA = [0, 0, 0, 0] (transparent)
  animData[4] = loop & 0xff;
  animData[5] = (loop >>> 8) & 0xff;

  const chunks: WebpChunk[] = [
    {
      fourcc: "VP8X",
      data: buildVp8x(width, height, {
        icc: icc !== undefined,
        alpha: anyAlpha,
        exif: exif !== undefined,
        xmp: xmp !== undefined,
        animated: true,
      }),
    },
  ];
  if (icc !== undefined) {
    chunks.push({ fourcc: "ICCP", data: icc });
  }
  chunks.push({ fourcc: "ANIM", data: animData });
  for (let i = 0; i < anmfChunks.length; i++) {
    const ch = anmfChunks[i];
    if (ch !== undefined) {
      chunks.push(ch);
    }
  }
  if (exif !== undefined) {
    chunks.push({ fourcc: "EXIF", data: exif });
  }
  if (xmp !== undefined) {
    chunks.push({ fourcc: "XMP ", data: xmp });
  }
  return writeWebpChunks(chunks);
}
