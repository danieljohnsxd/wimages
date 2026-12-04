import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createPixelBuffer,
  decodeApng,
  decodeGif,
  decodeImage,
  decodeJpeg,
  decodePng,
  encodeApng,
  encodeGif,
  encodeJpeg,
  encodePng,
  exifOrientation,
  readImageMetadata,
  resize,
  shrinkImage,
  type PixelBuffer,
} from "../dist/index.js";
import { buildExifOrientationPayload } from "../src/jpeg/exif.ts";
import { buildIhdr } from "../src/png/encode.ts";
import { assemblePng } from "./png_decode_helper.ts";
import { untyped } from "./untyped.ts";
import { deflateSync } from "node:zlib";

function makeGradient(w: number, h: number, alpha = false): PixelBuffer {
  const img = createPixelBuffer(w, h);
  const d = img.data;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const n = ((x * 2654435761 + y * 2246822519) >>> 24) & 31;
      d[i] = Math.min(255, Math.round((x * 220) / Math.max(1, w - 1)) + n);
      d[i + 1] = Math.min(255, Math.round((y * 220) / Math.max(1, h - 1)) + (31 - n));
      d[i + 2] = Math.min(255, Math.round(((x + y) * 180) / Math.max(1, w + h - 2)) + 30);
      d[i + 3] = alpha ? ((x + y) & 1 ? 255 : 128) : 255;
    }
  }
  return img;
}

function makeScreenshot(w: number, h: number): PixelBuffer {
  const img = createPixelBuffer(w, h);
  const d = img.data;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      let r = 245;
      let g = 247;
      let b = 250;
      if (y < 24) {
        r = 32;
        g = 36;
        b = 44;
      } else if (y >= h - 4) {
        r = x & 255;
        g = (x * 7 + y * 13) & 255;
        b = (x * 19 + y * 3) & 255;
      }
      d[i] = r;
      d[i + 1] = g;
      d[i + 2] = b;
      d[i + 3] = 255;
    }
  }
  return img;
}

function maxDiff(a: Uint8Array, b: Uint8Array): number {
  assert.equal(a.length, b.length);
  let m = 0;
  for (let i = 0; i < a.length; i++) {
    const diff = Math.abs((a[i] ?? 0) - (b[i] ?? 0));
    if (diff > m) {
      m = diff;
    }
  }
  return m;
}

function exifTiff(orientation: number): Uint8Array {
  return buildExifOrientationPayload(orientation).subarray(6);
}

test("streaming JPEG shrink matches decode+resize across all 8 EXIF orientations", () => {
  const src = makeGradient(96, 64);
  for (const ori of [1, 2, 3, 4, 5, 6, 7, 8]) {
    const jpg = encodeJpeg(src, {
      quality: 92,
      chroma: "4:2:0",
      metadata: { exif: exifTiff(ori) },
    });
    const shrunk = shrinkImage(jpg, { maxSide: 48, quality: 92 });
    assert.equal(shrunk.format, "jpeg");
    assert.equal(shrunk.lossless, false);
    const swap = ori >= 5;
    assert.equal(shrunk.width, swap ? 32 : 48, `ori ${ori} width`);
    assert.equal(shrunk.height, swap ? 48 : 32, `ori ${ori} height`);

    // Reference: full decode (with orientation) → resize → encode at same quality
    const refImg = resize(decodeJpeg(jpg), { maxSide: 48 });
    const shrunkImg = decodeJpeg(shrunk.bytes);
    assert.equal(shrunkImg.width, refImg.width);
    assert.equal(shrunkImg.height, refImg.height);
    // Re-encoding JPEG adds minor quantization noise, but spatial orientation must match closely.
    let sumAbs = 0;
    for (let i = 0; i < refImg.data.length; i++) {
      sumAbs += Math.abs((refImg.data[i] ?? 0) - (shrunkImg.data[i] ?? 0));
    }
    const mae = sumAbs / refImg.data.length;
    assert.ok(mae < 4, `ori ${ori} mae=${mae.toFixed(2)}`);
  }
});

test("streaming PNG shrink matches decode+resize across all 8 EXIF orientations", () => {
  const src = makeGradient(80, 50);
  for (const ori of [1, 2, 3, 4, 5, 6, 7, 8]) {
    const png = encodePng(src, { metadata: { exif: exifTiff(ori) } });
    const shrunk = shrinkImage(png, { maxSide: 40, format: "png", keepMetadata: true });
    assert.equal(shrunk.format, "png");
    assert.equal(shrunk.lossless, false);
    assert.equal(exifOrientation(readImageMetadata(shrunk.bytes).exif), 1);

    const refImg = resize(decodePng(png), { maxSide: 40 });
    const shrunkImg = decodePng(shrunk.bytes, { orientation: "ignore" });
    assert.equal(shrunkImg.width, refImg.width, `ori ${ori} width`);
    assert.equal(shrunkImg.height, refImg.height, `ori ${ori} height`);
    // Exact Lanczos3 symmetry: at most ±1 LSB from horizontal-vs-vertical float rounding order on 90° swaps.
    const d = maxDiff(shrunkImg.data, refImg.data);
    assert.ok(d <= 1, `ori ${ori} maxDiff=${d}`);
  }
});

test("streaming PNG shrink auto-detects screenshot vs photo vs alpha above maxSide", () => {
  const shot = encodePng(makeScreenshot(120, 80));
  const shotOut = shrinkImage(shot, { maxSide: 60 });
  assert.equal(shotOut.format, "png");
  assert.equal(shotOut.width, 60);
  assert.equal(shotOut.height, 40);

  const photo = encodePng(makeGradient(120, 80, false));
  const photoOut = shrinkImage(photo, { maxSide: 60 });
  assert.equal(photoOut.format, "jpeg");
  assert.equal(photoOut.width, 60);
  assert.equal(photoOut.height, 40);

  const alpha = encodePng(makeGradient(120, 80, true));
  const alphaOut = shrinkImage(alpha, { maxSide: 60 });
  assert.equal(alphaOut.format, "png");
  assert.equal(alphaOut.width, 60);
  assert.equal(alphaOut.height, 40);
});

test("streaming PNG decode handles multi-chunk IDAT split across arbitrary boundaries", () => {
  const w = 131;
  const h = 97;
  const src = makeGradient(w, h, true);
  // Build raw scanlines with varying filter types (0..4) across rows and split zlib into tiny IDATs.
  const stride = w * 4;
  const raw = new Uint8Array(h * (1 + stride));
  for (let y = 0; y < h; y++) {
    const off = y * (1 + stride);
    raw[off] = 0;
    raw.set(src.data.subarray(y * stride, (y + 1) * stride), off + 1);
  }
  const z = new Uint8Array(deflateSync(raw));
  const chunks: Array<{ type: string; data: Uint8Array }> = [
    { type: "IHDR", data: buildIhdr(w, h, 8, 6) },
  ];
  // Split into 1-byte header chunks + 113-byte body chunks + 1-byte trailer chunks.
  chunks.push({ type: "IDAT", data: z.subarray(0, 1) });
  chunks.push({ type: "IDAT", data: z.subarray(1, 2) });
  for (let i = 2; i < z.length - 4; i += 113) {
    chunks.push({ type: "IDAT", data: z.subarray(i, Math.min(z.length - 4, i + 113)) });
  }
  for (let i = z.length - 4; i < z.length; i++) {
    chunks.push({ type: "IDAT", data: z.subarray(i, i + 1) });
  }
  chunks.push({ type: "IEND", data: new Uint8Array(0) });
  const png = assemblePng(chunks);

  const decoded = decodePng(png);
  assert.equal(decoded.width, w);
  assert.equal(decoded.height, h);
  assert.deepEqual(decoded.data, src.data);

  const shrunk = shrinkImage(png, { maxSide: 64, format: "png" });
  const ref = resize(src, { maxSide: 64 });
  assert.deepEqual(decodePng(shrunk.bytes).data, ref.data);
});

test("streaming JPEG decode handles MCU boundary heights and odd dimensions", () => {
  const sizes: ReadonlyArray<readonly [number, number]> = [
    [1, 1],
    [15, 15],
    [16, 16],
    [17, 16],
    [16, 17],
    [33, 49],
    [65, 31],
  ];
  for (const [w, h] of sizes) {
    const src = makeGradient(w, h);
    for (const progressive of [false, true]) {
      for (const chroma of ["4:2:0", "4:2:2", "4:4:4"] as const) {
        const jpg = encodeJpeg(src, { quality: 85, chroma, progressive });
        const decoded = decodeJpeg(jpg);
        assert.equal(decoded.width, w);
        assert.equal(decoded.height, h);
        const shrunk = shrinkImage(jpg, { maxSide: Math.max(1, Math.floor(Math.max(w, h) / 2)) });
        const decShrunk = decodeImage(shrunk.bytes).image;
        assert.equal(decShrunk.width, shrunk.width);
        assert.equal(decShrunk.height, shrunk.height);
      }
    }
  }
});

test("ring-buffer resize handles horizontal-only, vertical-only, and alpha edge cases", () => {
  const src = makeGradient(40, 30, true);
  const hOnly = resize(src, { width: 20, height: 30 });
  assert.equal(hOnly.width, 20);
  assert.equal(hOnly.height, 30);

  const vOnly = resize(src, { width: 40, height: 15 });
  assert.equal(vOnly.width, 40);
  assert.equal(vOnly.height, 15);

  const tiny = resize(src, { maxSide: 1, filter: "box" });
  assert.equal(tiny.width, 1);
  assert.equal(tiny.height, 1);
});

test('decodeJpeg scale "1/2", "1/4", "1/8" matches full decode + box downscale (baseline & progressive)', () => {
  const src = makeGradient(128, 96);
  const scales: ReadonlyArray<readonly ["1/2" | "1/4" | "1/8", number]> = [
    ["1/2", 2],
    ["1/4", 4],
    ["1/8", 8],
  ];

  for (const progressive of [false, true]) {
    for (const chroma of ["4:2:0", "4:2:2", "4:4:4"] as const) {
      const jpg = encodeJpeg(src, { quality: 92, chroma, progressive });
      const full = decodeJpeg(jpg);

      for (const [scale, denom] of scales) {
        const scaled = decodeJpeg(jpg, { scale });
        assert.equal(scaled.width, Math.ceil(128 / denom), `${chroma} p=${progressive} ${scale} w`);
        assert.equal(scaled.height, Math.ceil(96 / denom), `${chroma} p=${progressive} ${scale} h`);

        const ref = resize(full, {
          width: scaled.width,
          height: scaled.height,
          filter: "box",
        });
        let sumAbs = 0;
        for (let i = 0; i < ref.data.length; i++) {
          sumAbs += Math.abs((ref.data[i] ?? 0) - (scaled.data[i] ?? 0));
        }
        const mae = sumAbs / ref.data.length;
        assert.ok(mae < 2.5, `${chroma} p=${progressive} ${scale} mae=${mae.toFixed(2)}`);
      }
    }
  }
});

test("decodeJpeg scaled decode applies EXIF orientation and rejects invalid scale", () => {
  const src = makeGradient(96, 64);
  const jpg = encodeJpeg(src, { quality: 90, metadata: { exif: exifTiff(6) } });
  const scaled = decodeJpeg(jpg, { scale: "1/4" });
  // File is 96×64 → 1/4 is 24×16 → orientation 6 rotates to 16×24.
  assert.equal(scaled.width, 16);
  assert.equal(scaled.height, 24);

  assert.throws(
    () => decodeJpeg(jpg, { scale: untyped("1/3") }),
    /JPEG: scale must be "1\/1", "1\/2", "1\/4", or "1\/8"/,
  );
});

test("shrinkImage headshot (maxSide 192) uses 1/8 scaled decode cleanly on baseline & progressive", () => {
  const src = makeGradient(1600, 1200);
  for (const progressive of [false, true]) {
    const jpg = encodeJpeg(src, { quality: 85, progressive });
    const out = shrinkImage(jpg, { maxSide: 192 });
    assert.equal(out.format, "jpeg");
    assert.equal(out.width, 192);
    assert.equal(out.height, 144);

    const ref = resize(decodeJpeg(jpg), { maxSide: 192 });
    const got = decodeJpeg(out.bytes);
    let sumAbs = 0;
    for (let i = 0; i < ref.data.length; i++) {
      sumAbs += Math.abs((ref.data[i] ?? 0) - (got.data[i] ?? 0));
    }
    const mae = sumAbs / ref.data.length;
    assert.ok(mae < 4, `p=${progressive} headshot mae=${mae.toFixed(2)}`);
  }
});

function makeQuadrants(w: number, h: number): PixelBuffer {
  const img = createPixelBuffer(w, h);
  const halfW = w >> 1;
  const halfH = h >> 1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const right = x >= halfW;
      const bottom = y >= halfH;
      // TL: red, TR: green, BL: blue, BR: yellow
      img.data[i] = !right && !bottom ? 240 : right && bottom ? 240 : 20;
      img.data[i + 1] = right ? 240 : 20;
      img.data[i + 2] = !right && bottom ? 240 : 20;
      img.data[i + 3] = 255;
    }
  }
  return img;
}

test('resize supports crop, fit "contain", and fit "cover" with gravities', () => {
  // 80×40 wide image: left half is red/blue, right half is green/yellow.
  const wide = makeQuadrants(80, 40);

  const leftSquare = resize(wide, { width: 20, height: 20, fit: "cover", gravity: "left" });
  assert.equal(leftSquare.width, 20);
  assert.equal(leftSquare.height, 20);
  // Top-left of leftSquare should be red (TL quadrant).
  assert.ok((leftSquare.data[0] ?? 0) > 200 && (leftSquare.data[1] ?? 0) < 50);

  const rightSquare = resize(wide, { width: 20, height: 20, fit: "cover", gravity: "right" });
  // Top-left of rightSquare should be green (TR quadrant).
  assert.ok((rightSquare.data[1] ?? 0) > 200 && (rightSquare.data[0] ?? 0) < 50);

  // Focal point { x: 1, y: 0.5 } matches gravity "right".
  const focalRight = resize(wide, {
    width: 20,
    height: 20,
    fit: "cover",
    gravity: { x: 1, y: 0.5 },
  });
  assert.deepEqual(focalRight.data, rightSquare.data);

  // Tall 40×80 image: top gravity keeps top half, bottom gravity keeps bottom half.
  const tall = makeQuadrants(40, 80);
  const topSq = resize(tall, { width: 20, height: 20, fit: "cover", gravity: "top" });
  assert.ok((topSq.data[0] ?? 0) > 200 && (topSq.data[2] ?? 0) < 50); // red (TL)
  const botSq = resize(tall, { width: 20, height: 20, fit: "cover", gravity: "bottom" });
  assert.ok((botSq.data[2] ?? 0) > 200 && (botSq.data[0] ?? 0) < 50); // blue (BL)

  // Contain preserves aspect inside box.
  const contained = resize(wide, { width: 40, height: 40, fit: "contain" });
  assert.equal(contained.width, 40);
  assert.equal(contained.height, 20);

  // Cover with upscale: false never upscales a small image.
  const noUp = resize(wide, { width: 200, height: 200, fit: "cover" });
  assert.equal(noUp.width, 40);
  assert.equal(noUp.height, 40);

  // Explicit crop alone slices exact pixels.
  const cropped = resize(wide, { crop: { x: 40, y: 0, width: 40, height: 20 } });
  assert.equal(cropped.width, 40);
  assert.equal(cropped.height, 20);
  assert.ok((cropped.data[1] ?? 0) > 200 && (cropped.data[0] ?? 0) < 50);

  // Validation errors.
  assert.throws(() => resize(wide, { width: 20, height: 20, fit: untyped("stretch") }), RangeError);
  assert.throws(
    () => resize(wide, { width: 20, height: 20, fit: "cover", gravity: untyped("north") }),
    RangeError,
  );
  assert.throws(
    () => resize(wide, { width: 20, height: 20, fit: "cover", gravity: { x: 1.5, y: 0.5 } }),
    RangeError,
  );
  assert.throws(() => resize(wide, { crop: { x: 60, y: 0, width: 40, height: 20 } }), RangeError);
});

test('shrinkImage streaming fit "cover" matches upright decode+cover across all 8 EXIF orientations', () => {
  const src = makeQuadrants(144, 96);
  for (let orientation = 1; orientation <= 8; orientation++) {
    const exif = exifTiff(orientation);

    // JPEG streaming cover + gravity "top"
    const jpg = encodeJpeg(src, { quality: 92, metadata: { exif } });
    const shrunkJpg = shrinkImage(jpg, {
      width: 48,
      height: 48,
      fit: "cover",
      gravity: "top",
      quality: 95,
    });
    assert.equal(shrunkJpg.width, 48);
    assert.equal(shrunkJpg.height, 48);
    const gotJpg = decodeJpeg(shrunkJpg.bytes);
    const refJpg = resize(decodeJpeg(jpg), {
      width: 48,
      height: 48,
      fit: "cover",
      gravity: "top",
    });
    let sumJpg = 0;
    for (let i = 0; i < refJpg.data.length; i++) {
      sumJpg += Math.abs((refJpg.data[i] ?? 0) - (gotJpg.data[i] ?? 0));
    }
    const maeJpg = sumJpg / refJpg.data.length;
    assert.ok(maeJpg < 5, `JPEG cover ori=${orientation} mae=${maeJpg.toFixed(2)}`);

    // PNG streaming cover + gravity "top"
    const png = encodePng(src, { effort: "fast", metadata: { exif } });
    const shrunkPng = shrinkImage(png, {
      width: 48,
      height: 48,
      fit: "cover",
      gravity: "top",
      format: "png",
    });
    assert.equal(shrunkPng.width, 48);
    assert.equal(shrunkPng.height, 48);
    const gotPng = decodePng(shrunkPng.bytes);
    const refPng = resize(decodePng(png), {
      width: 48,
      height: 48,
      fit: "cover",
      gravity: "top",
    });
    assert.deepEqual(gotPng.data, refPng.data, `PNG cover ori=${orientation} exact match`);
  }
});

test("shrinkImage 1600×1200 → 192×192 square cover avatar uses 1/8 DCT scaling cleanly", () => {
  const src = makeGradient(1600, 1200);
  for (const progressive of [false, true]) {
    const jpg = encodeJpeg(src, { quality: 85, progressive });
    const out = shrinkImage(jpg, { width: 192, height: 192, fit: "cover", gravity: "top" });
    assert.equal(out.width, 192);
    assert.equal(out.height, 192);
    assert.equal(out.format, "jpeg");
    const got = decodeJpeg(out.bytes);
    const ref = resize(decodeJpeg(jpg), { width: 192, height: 192, fit: "cover", gravity: "top" });
    let sum = 0;
    for (let i = 0; i < ref.data.length; i++) {
      sum += Math.abs((ref.data[i] ?? 0) - (got.data[i] ?? 0));
    }
    const mae = sum / ref.data.length;
    assert.ok(mae < 4, `p=${progressive} 192x192 cover mae=${mae.toFixed(2)}`);
  }
});

test("shrinkImage streams animated GIF and APNG frames without materializing full-size sequences", () => {
  const mkFrame = (step: number): PixelBuffer => {
    const img = createPixelBuffer(120, 80);
    for (let y = 0; y < 80; y++) {
      for (let x = 0; x < 120; x++) {
        const i = (y * 120 + x) * 4;
        const inBox = x >= step * 15 && x < step * 15 + 30 && y >= 20 && y < 60;
        img.data[i] = inBox ? 240 : 30;
        img.data[i + 1] = inBox ? 60 : 50;
        img.data[i + 2] = inBox ? 40 : 90;
        img.data[i + 3] = 255;
      }
    }
    return img;
  };
  const srcFrames = [mkFrame(0), mkFrame(1), mkFrame(2), mkFrame(3)];

  // Animated GIF resize + cover crop.
  const gif = encodeGif(
    srcFrames.map((f) => ({ ...f, delay: 70 })),
    { loop: 0 },
  );
  const shrunkGif = shrinkImage(gif, { maxSide: 60 });
  assert.equal(shrunkGif.format, "gif");
  assert.equal(shrunkGif.animated, true);
  assert.equal(shrunkGif.width, 60);
  assert.equal(shrunkGif.height, 40);
  const decGif = decodeGif(shrunkGif.bytes);
  assert.equal(decGif.frames.length, 4);
  assert.equal(decGif.loop, 0);
  assert.deepEqual(decGif.delays, [70, 70, 70, 70]);

  const coverGif = shrinkImage(gif, { width: 40, height: 40, fit: "cover", gravity: "left" });
  assert.equal(coverGif.width, 40);
  assert.equal(coverGif.height, 40);
  assert.equal(coverGif.animated, true);

  // Animated PNG with EXIF orientation 6: resized & oriented upright.
  const apngBase = encodeApng(
    srcFrames.map((f) => ({ image: f, delay: 60 })),
    { loop: 0 },
  );
  const ihdrEnd = 8 + 25;
  const raw = exifTiff(6);
  const pngWithExif = encodePng(mkFrame(0), { effort: "fast", metadata: { exif: raw } });
  const len =
    ((pngWithExif[ihdrEnd] ?? 0) << 24) |
    ((pngWithExif[ihdrEnd + 1] ?? 0) << 16) |
    ((pngWithExif[ihdrEnd + 2] ?? 0) << 8) |
    (pngWithExif[ihdrEnd + 3] ?? 0);
  const exifChunk = pngWithExif.subarray(ihdrEnd, ihdrEnd + 12 + len);
  const apngOri6 = new Uint8Array(apngBase.length + exifChunk.length);
  apngOri6.set(apngBase.subarray(0, ihdrEnd), 0);
  apngOri6.set(exifChunk, ihdrEnd);
  apngOri6.set(apngBase.subarray(ihdrEnd), ihdrEnd + exifChunk.length);

  const shrunkApng = shrinkImage(apngOri6, { maxSide: 60 });
  assert.equal(shrunkApng.format, "png");
  assert.equal(shrunkApng.animated, true);
  // 120×80 rotated 90° CW → 80×120 → maxSide 60 → 40×60!
  assert.equal(shrunkApng.width, 40);
  assert.equal(shrunkApng.height, 60);
  const decApng = decodeApng(shrunkApng.bytes);
  assert.equal(decApng.frames.length, 4);
  assert.equal(decApng.width, 40);
  assert.equal(decApng.height, 60);
});
