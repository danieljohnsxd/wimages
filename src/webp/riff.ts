import { checkDimensions, type DecodeLimits } from "../limits.ts";
import { exifOrientation, type ImageMetadata } from "../metadata.ts";

export type WebpChunk = {
  readonly fourcc: string;
  readonly data: Uint8Array;
};

export type WebpAnimHeader = {
  /** Background color `[R, G, B, A]` decoded from ANIM's BGRA field. */
  readonly background: readonly [number, number, number, number];
  /** Loop count (`0` = infinite). */
  readonly loop: number;
};

export type WebpAnmfFrame = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly duration: number;
  /** `0` = keep canvas, `1` = dispose frame rect to background. */
  readonly dispose: number;
  /** `0` = alpha-blend over canvas, `1` = overwrite (no blend). */
  readonly blend: number;
  readonly vp8: Uint8Array | undefined;
  readonly vp8l: Uint8Array | undefined;
  readonly alph: Uint8Array | undefined;
};

export type WebpContainer = {
  readonly width: number;
  readonly height: number;
  readonly animated: boolean;
  readonly hasAlpha: boolean;
  readonly orientation: number;
  readonly vp8: Uint8Array | undefined;
  readonly vp8l: Uint8Array | undefined;
  readonly alph: Uint8Array | undefined;
  readonly anim: WebpAnimHeader | undefined;
  readonly frames: readonly WebpAnmfFrame[];
  readonly icc: Uint8Array | undefined;
  readonly exif: Uint8Array | undefined;
  readonly xmp: Uint8Array | undefined;
};

export function webpError(message: string): Error {
  return new Error(`WebP: ${message}`);
}

export function webpRangeError(message: string): RangeError {
  return new RangeError(`WebP: ${message}`);
}

function u16(b: Uint8Array, o: number): number {
  const lo = b[o];
  const hi = b[o + 1];
  if (lo === undefined || hi === undefined) {
    throw webpError("truncated data");
  }
  return lo | (hi << 8);
}

function u24(b: Uint8Array, o: number): number {
  const b0 = b[o];
  const b1 = b[o + 1];
  const b2 = b[o + 2];
  if (b0 === undefined || b1 === undefined || b2 === undefined) {
    throw webpError("truncated data");
  }
  return (b0 | (b1 << 8) | (b2 << 16)) >>> 0;
}

function u32(b: Uint8Array, o: number): number {
  const b0 = b[o];
  const b1 = b[o + 1];
  const b2 = b[o + 2];
  const b3 = b[o + 3];
  if (b0 === undefined || b1 === undefined || b2 === undefined || b3 === undefined) {
    throw webpError("truncated data");
  }
  return (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0;
}

function writeU32(out: Uint8Array, o: number, v: number): void {
  out[o] = v & 0xff;
  out[o + 1] = (v >>> 8) & 0xff;
  out[o + 2] = (v >>> 16) & 0xff;
  out[o + 3] = (v >>> 24) & 0xff;
}

function writeU24(out: Uint8Array, o: number, v: number): void {
  out[o] = v & 0xff;
  out[o + 1] = (v >>> 8) & 0xff;
  out[o + 2] = (v >>> 16) & 0xff;
}

function readFourcc(b: Uint8Array, o: number): string {
  const c0 = b[o];
  const c1 = b[o + 1];
  const c2 = b[o + 2];
  const c3 = b[o + 3];
  if (c0 === undefined || c1 === undefined || c2 === undefined || c3 === undefined) {
    throw webpError("truncated chunk header");
  }
  return String.fromCharCode(c0, c1, c2, c3);
}

/** True when `bytes` starts with `RIFF....WEBP`. */
export function hasWebpSignature(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  );
}

/** Strip optional `Exif\0\0` prefix some tools write into WebP EXIF chunks. */
function normalizeWebpExif(raw: Uint8Array): Uint8Array {
  if (
    raw.length >= 6 &&
    raw[0] === 0x45 &&
    raw[1] === 0x78 &&
    raw[2] === 0x69 &&
    raw[3] === 0x66 &&
    raw[4] === 0x00 &&
    raw[5] === 0x00
  ) {
    return raw.subarray(6);
  }
  return raw;
}

/** Parse a RIFF/WEBP container without decoding image payloads. Validates `maxPixels`. */
export function parseWebpContainer(bytes: Uint8Array, maxPixels?: number): WebpContainer {
  if (!hasWebpSignature(bytes)) {
    throw webpError("invalid signature");
  }
  const riffSize = u32(bytes, 4);
  const end = Math.min(bytes.length, 8 + riffSize);
  if (end < 12 || 8 + riffSize > bytes.length) {
    throw webpError("truncated RIFF container");
  }

  let width = 0;
  let height = 0;
  let animated = false;
  let hasAlpha = false;
  let vp8: Uint8Array | undefined;
  let vp8l: Uint8Array | undefined;
  let alph: Uint8Array | undefined;
  let anim: WebpAnimHeader | undefined;
  const frames: WebpAnmfFrame[] = [];
  let icc: Uint8Array | undefined;
  let exif: Uint8Array | undefined;
  let xmp: Uint8Array | undefined;

  let pos = 12;
  while (pos + 8 <= end) {
    const fourcc = readFourcc(bytes, pos);
    const size = u32(bytes, pos + 4);
    const dataStart = pos + 8;
    const dataEnd = dataStart + size;
    if (dataEnd > end) {
      throw webpError(`truncated ${fourcc} chunk`);
    }
    const payload = bytes.subarray(dataStart, dataEnd);
    pos = dataEnd + (size & 1);

    if (fourcc === "VP8X") {
      if (payload.length < 10) {
        throw webpError("truncated VP8X chunk");
      }
      const flags = payload[0] ?? 0;
      animated = (flags & 0x02) !== 0;
      hasAlpha = (flags & 0x10) !== 0;
      const w = u24(payload, 4) + 1;
      const h = u24(payload, 7) + 1;
      checkDimensions("WebP", w, h, maxPixels);
      if (width !== 0 && !animated && (w !== width || h !== height)) {
        throw webpError("VP8X dimensions do not match image chunk");
      }
      width = w;
      height = h;
    } else if (fourcc === "VP8 " && vp8 === undefined) {
      if (payload.length < 10) {
        throw webpError("truncated VP8 header");
      }
      const tag = u24(payload, 0);
      if ((tag & 1) !== 0) {
        throw webpError("interframes are not supported");
      }
      if (payload[3] !== 0x9d || payload[4] !== 0x01 || payload[5] !== 0x2a) {
        throw webpError("invalid VP8 start code");
      }
      const w = u16(payload, 6) & 0x3fff;
      const h = u16(payload, 8) & 0x3fff;
      checkDimensions("WebP", w, h, maxPixels);
      if (width === 0) {
        width = w;
        height = h;
      } else if (!animated && (w !== width || h !== height)) {
        throw webpError("VP8X dimensions do not match image chunk");
      }
      vp8 = payload;
    } else if (fourcc === "VP8L" && vp8l === undefined) {
      if (payload.length < 5) {
        throw webpError("truncated VP8L header");
      }
      if (payload[0] !== 0x2f) {
        throw webpError("invalid VP8L signature");
      }
      const bits = u32(payload, 1);
      const w = (bits & 0x3fff) + 1;
      const h = ((bits >>> 14) & 0x3fff) + 1;
      if (((bits >>> 29) & 7) !== 0) {
        throw webpError("unsupported VP8L version");
      }
      checkDimensions("WebP", w, h, maxPixels);
      if (((bits >>> 28) & 1) !== 0) {
        hasAlpha = true;
      }
      if (width === 0) {
        width = w;
        height = h;
      } else if (!animated && (w !== width || h !== height)) {
        throw webpError("VP8X dimensions do not match image chunk");
      }
      vp8l = payload;
    } else if (fourcc === "ALPH" && alph === undefined) {
      hasAlpha = true;
      alph = payload;
    } else if (fourcc === "ANIM" && anim === undefined) {
      if (payload.length < 6) {
        throw webpError("truncated ANIM chunk");
      }
      animated = true;
      anim = {
        background: [payload[2] ?? 0, payload[1] ?? 0, payload[0] ?? 0, payload[3] ?? 0],
        loop: u16(payload, 4),
      };
    } else if (fourcc === "ANMF") {
      if (payload.length < 16) {
        throw webpError("truncated ANMF chunk");
      }
      animated = true;
      const fx = u24(payload, 0) * 2;
      const fy = u24(payload, 3) * 2;
      const fw = u24(payload, 6) + 1;
      const fh = u24(payload, 9) + 1;
      const duration = u24(payload, 12);
      const flags = payload[15] ?? 0;
      const dispose = flags & 0x01;
      const blend = (flags >>> 1) & 0x01;
      let fVp8: Uint8Array | undefined;
      let fVp8l: Uint8Array | undefined;
      let fAlph: Uint8Array | undefined;
      let subPos = 16;
      while (subPos + 8 <= payload.length) {
        const subFourcc = readFourcc(payload, subPos);
        const subSize = u32(payload, subPos + 4);
        const subStart = subPos + 8;
        const subEnd = subStart + subSize;
        if (subEnd > payload.length) {
          throw webpError(`truncated ANMF ${subFourcc} sub-chunk`);
        }
        const subData = payload.subarray(subStart, subEnd);
        subPos = subEnd + (subSize & 1);
        if (subFourcc === "VP8 " && fVp8 === undefined) {
          fVp8 = subData;
        } else if (subFourcc === "VP8L" && fVp8l === undefined) {
          fVp8l = subData;
        } else if (subFourcc === "ALPH" && fAlph === undefined) {
          fAlph = subData;
          hasAlpha = true;
        }
      }
      frames.push({
        x: fx,
        y: fy,
        width: fw,
        height: fh,
        duration,
        dispose,
        blend,
        vp8: fVp8,
        vp8l: fVp8l,
        alph: fAlph,
      });
    } else if (fourcc === "ICCP" && icc === undefined) {
      icc = payload;
    } else if (fourcc === "EXIF" && exif === undefined) {
      exif = normalizeWebpExif(payload);
    } else if (fourcc === "XMP " && xmp === undefined) {
      xmp = payload;
    }
  }

  if (width === 0 || height === 0) {
    throw webpError("missing image chunk");
  }
  const orientation = exif === undefined ? 1 : exifOrientation(exif);
  return {
    width,
    height,
    animated:
      animated &&
      (frames.length > 1 || (frames.length === 0 && vp8 === undefined && vp8l === undefined)),
    hasAlpha,
    orientation,
    vp8,
    vp8l,
    alph,
    anim,
    frames,
    icc,
    exif,
    xmp,
  };
}

/** Read EXIF / ICC / XMP from a WebP container. Enforces `maxPixels`. */
export function readWebpMetadata(bytes: Uint8Array, options?: DecodeLimits): ImageMetadata {
  const c = parseWebpContainer(bytes, options?.maxPixels);
  const out: { exif?: Uint8Array; icc?: Uint8Array; xmp?: Uint8Array } = {};
  if (c.exif !== undefined && c.exif.length > 0) {
    out.exif = c.exif;
  }
  if (c.icc !== undefined && c.icc.length > 0) {
    out.icc = c.icc;
  }
  if (c.xmp !== undefined && c.xmp.length > 0) {
    out.xmp = c.xmp;
  }
  return out;
}

/** Wrap raw chunks into a padded RIFF/WEBP container. */
export function writeWebpChunks(chunks: readonly WebpChunk[]): Uint8Array {
  let payloadBytes = 4; // "WEBP"
  for (let i = 0; i < chunks.length; i++) {
    const ch = chunks[i];
    if (ch === undefined) {
      continue;
    }
    payloadBytes += 8 + ch.data.length + (ch.data.length & 1);
  }
  const out = new Uint8Array(8 + payloadBytes);
  // "RIFF"
  out[0] = 0x52;
  out[1] = 0x49;
  out[2] = 0x46;
  out[3] = 0x46;
  writeU32(out, 4, payloadBytes);
  // "WEBP"
  out[8] = 0x57;
  out[9] = 0x45;
  out[10] = 0x42;
  out[11] = 0x50;

  let pos = 12;
  for (let i = 0; i < chunks.length; i++) {
    const ch = chunks[i];
    if (ch === undefined) {
      continue;
    }
    out[pos] = ch.fourcc.charCodeAt(0) & 0xff;
    out[pos + 1] = ch.fourcc.charCodeAt(1) & 0xff;
    out[pos + 2] = ch.fourcc.charCodeAt(2) & 0xff;
    out[pos + 3] = ch.fourcc.charCodeAt(3) & 0xff;
    writeU32(out, pos + 4, ch.data.length);
    out.set(ch.data, pos + 8);
    pos += 8 + ch.data.length + (ch.data.length & 1);
  }
  return out;
}

/** Build a 10-byte VP8X chunk payload. */
export function buildVp8x(
  width: number,
  height: number,
  flags: {
    readonly icc?: boolean;
    readonly alpha?: boolean;
    readonly exif?: boolean;
    readonly xmp?: boolean;
    readonly animated?: boolean;
  },
): Uint8Array {
  const out = new Uint8Array(10);
  let f = 0;
  if (flags.icc === true) {
    f |= 0x20;
  }
  if (flags.alpha === true) {
    f |= 0x10;
  }
  if (flags.exif === true) {
    f |= 0x08;
  }
  if (flags.xmp === true) {
    f |= 0x04;
  }
  if (flags.animated === true) {
    f |= 0x02;
  }
  out[0] = f;
  writeU24(out, 4, width - 1);
  writeU24(out, 7, height - 1);
  return out;
}

/**
 * Strip private metadata (`EXIF`, `XMP `) from a WebP container in place while
 * keeping image chunks (`VP8 `, `VP8L`, `ALPH`), `ICCP`, and an optional
 * one-tag orientation `EXIF`. Returns `bytes` unchanged if nothing was removed.
 */
export function stripWebpMetadata(
  bytes: Uint8Array,
  orientationExif: Uint8Array | undefined,
  maxPixels?: number,
): Uint8Array {
  const c = parseWebpContainer(bytes, maxPixels);
  const hasIcc = c.icc !== undefined && c.icc.length > 0;
  const hasExif = orientationExif !== undefined && orientationExif.length > 0;
  const chunks: WebpChunk[] = [];
  if (c.animated) {
    chunks.push({
      fourcc: "VP8X",
      data: buildVp8x(c.width, c.height, {
        icc: hasIcc,
        alpha: c.hasAlpha,
        exif: hasExif,
        animated: true,
      }),
    });
    if (c.icc !== undefined && c.icc.length > 0) {
      chunks.push({ fourcc: "ICCP", data: c.icc });
    }
    // Preserve ANIM and ANMF chunks verbatim in original order
    const riffSize = u32(bytes, 4);
    const end = Math.min(bytes.length, 8 + riffSize);
    let pos = 12;
    while (pos + 8 <= end) {
      const fourcc = readFourcc(bytes, pos);
      const size = u32(bytes, pos + 4);
      const dataStart = pos + 8;
      const dataEnd = dataStart + size;
      if (dataEnd > end) {
        break;
      }
      if (fourcc === "ANIM" || fourcc === "ANMF") {
        chunks.push({ fourcc, data: bytes.subarray(dataStart, dataEnd) });
      }
      pos = dataEnd + (size & 1);
    }
  } else {
    const needVp8x = hasIcc || hasExif || c.alph !== undefined;
    if (needVp8x) {
      chunks.push({
        fourcc: "VP8X",
        data: buildVp8x(c.width, c.height, {
          icc: hasIcc,
          alpha: c.hasAlpha,
          exif: hasExif,
        }),
      });
    }
    if (c.icc !== undefined && c.icc.length > 0) {
      chunks.push({ fourcc: "ICCP", data: c.icc });
    }
    if (c.alph !== undefined) {
      chunks.push({ fourcc: "ALPH", data: c.alph });
    }
    if (c.vp8l !== undefined) {
      chunks.push({ fourcc: "VP8L", data: c.vp8l });
    } else if (c.vp8 !== undefined) {
      chunks.push({ fourcc: "VP8 ", data: c.vp8 });
    }
  }
  if (orientationExif !== undefined && orientationExif.length > 0) {
    chunks.push({ fourcc: "EXIF", data: orientationExif });
  }
  const out = writeWebpChunks(chunks);
  if (out.length === bytes.length) {
    let same = true;
    for (let i = 0; i < out.length; i++) {
      if (out[i] !== bytes[i]) {
        same = false;
        break;
      }
    }
    if (same) {
      return bytes;
    }
  }
  return out;
}
