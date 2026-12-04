import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createPixelBuffer,
  decodeImage,
  decodePng,
  decodeWebp,
  encodeGif,
  encodeJpeg,
  encodePng,
  encodeWebp,
  exifOrientation,
  optimizeImage,
  probeImage,
  readImageMetadata,
  resize,
  shrinkImage,
  sniffImageFormat,
  withExifOrientation,
  type PixelBuffer,
} from "../dist/index.js";
import { untyped } from "./untyped.ts";

function fromB64(s: string): Uint8Array {
  return new Uint8Array(Buffer.from(s, "base64"));
}

/** Minimal little-endian TIFF EXIF with Orientation tag (0x0112) = `orientation`. */
function makeOrientationExif(orientation: number): Uint8Array {
  const base = Uint8Array.of(
    0x49,
    0x49,
    0x2a,
    0x00,
    0x08,
    0x00,
    0x00,
    0x00,
    0x01,
    0x00,
    0x12,
    0x01,
    0x03,
    0x00,
    0x01,
    0x00,
    0x00,
    0x00,
    0x01,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
  );
  return withExifOrientation(base, orientation);
}

// Real cwebp-generated fixtures (verified against dwebp -nofancy):
// 1. Lossy VP8 (32x24, -q 75 -segments 4 -m 6, normal loop filter)
const VP8_NORMAL_B64 =
  "UklGRngAAABXRUJQVlA4IGwAAACQBACdASogABgAPpE6mkevo6KhsAgB8BIJbACxHyX0l6rxDwW9PjxJIsp5VXQA/vENsFvhWezf/Jh+JSj8nW0QV1Lf/Nzp8Uw3IwIuwMT9RCDuhltIDrz9vtcqJBA+J4XSMHe2wLENCzkAAAA=";
// 2. Lossy VP8 (32x24, -q 70 -f 60 -nostrong, simple loop filter)
const VP8_SIMPLE_B64 =
  "UklGRngAAABXRUJQVlA4IGwAAACSBACdASogABgAPp1AnEgwo6MhMAgGEBOJbACdMtU8P6MAYQh4BphxxoytLfgA/uw5u8AzWBg1/+Oa2mvhWHCWtcDcrWA+E6nCH3Z1vBSH5PG7mytk39sMQ7SicqwJ7utWt5ytJGONOmSm4AA=";
// 3. Lossy VP8 + VP8L-compressed ALPH (24x20, -q 75 -alpha_filter best)
const VP8_ALPHA_B64 =
  "UklGRsIAAABXRUJQVlA4WAoAAAAQAAAAFwAAEwAAQUxQSCMAAAABuYzof8Bo2zZD7v8/T2MrjpgABQEBIOLMZBncBtSct0fNAQBWUDggeAAAANAEAJ0BKhgAFAA+fTKTR6SjIaE36ACQD4loAJ0yhHSXqoCPwuAsryDMqOC9yc8AAP76dG//+xzBwGm+7tODvMb/+Z8rvf3KPu4bp2GtkFNtIPRbsW+JQgVNy5IklvnS7C/GjphO+g2XKlPFQpE2xAG9e/L4LVgAAA==";
// 4. Lossless VP8L (24x20, -lossless -z 9, predictor + cross-color + subtract-green)
const VP8L_Z9_B64 =
  "UklGRoYAAABXRUJQVlA4THoAAAAvF8AEELmM6H/sIqL/YWDQtpGkEJjjz3dmej+ACAlSaMcBVdi2bRtKOkRFbts2zGpv6xdkMUhlAUOwFGg1G2PU5ZEaYC3pzJW6zBidDbitM88GDOaZZwNmwKUCiuKZK02p9mbada0BvdaAXmvADGzADHgkr/5jpb/+ow==";

function makePhoto(w: number, h: number, withAlpha = false): PixelBuffer {
  const buf = createPixelBuffer(w, h);
  let seed = 0x13579bdf;
  const rand = (): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed >>> 24;
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      buf.data[i] = Math.max(
        0,
        Math.min(255, Math.round(128 + 90 * Math.sin(x / 7) + (rand() - 128) * 0.25)),
      );
      buf.data[i + 1] = Math.max(
        0,
        Math.min(255, Math.round(100 + (y / Math.max(1, h - 1)) * 120 + (rand() - 128) * 0.2)),
      );
      buf.data[i + 2] = Math.max(
        0,
        Math.min(255, Math.round(200 - (x / Math.max(1, w - 1)) * 150 + (rand() - 128) * 0.2)),
      );
      buf.data[i + 3] = withAlpha ? Math.round(((x + y) / Math.max(1, w + h - 2)) * 255) : 255;
    }
  }
  return buf;
}

function makePalette(w: number, h: number, nColors: number, withAlpha = false): PixelBuffer {
  const buf = createPixelBuffer(w, h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (Math.floor(x / 2) + Math.floor(y / 2) * 3) % nColors;
      const i = (y * w + x) * 4;
      buf.data[i] = (idx * 53 + 17) & 0xff;
      buf.data[i + 1] = (idx * 97 + 41) & 0xff;
      buf.data[i + 2] = (idx * 149 + 73) & 0xff;
      buf.data[i + 3] = withAlpha && idx % 2 === 0 ? (idx * 37) & 0xff : 255;
    }
  }
  return buf;
}

function makeAnimatedWebpHeader(width: number, height: number): Uint8Array {
  // RIFF....WEBP + VP8X (animated flag 0x02) + ANIM (6 bytes)
  const out = new Uint8Array(12 + 18 + 14);
  out.set([0x52, 0x49, 0x46, 0x46]); // RIFF
  const riffSize = out.length - 8;
  out[4] = riffSize & 0xff;
  out[5] = (riffSize >>> 8) & 0xff;
  out[6] = (riffSize >>> 16) & 0xff;
  out[7] = (riffSize >>> 24) & 0xff;
  out.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  out.set([0x56, 0x50, 0x38, 0x58, 10, 0, 0, 0], 12); // VP8X size 10
  out[20] = 0x02; // animation flag
  const w1 = width - 1;
  const h1 = height - 1;
  out[24] = w1 & 0xff;
  out[25] = (w1 >>> 8) & 0xff;
  out[26] = (w1 >>> 16) & 0xff;
  out[27] = h1 & 0xff;
  out[28] = (h1 >>> 8) & 0xff;
  out[29] = (h1 >>> 16) & 0xff;
  out.set([0x41, 0x4e, 0x49, 0x4d, 6, 0, 0, 0, 0, 0, 0, 0, 0, 0], 30); // ANIM
  return out;
}

function assertPointsClose(
  img: PixelBuffer,
  pts: ReadonlyArray<readonly [number, number, number, number, number, number]>,
  rgbTol: number,
  alphaTol: number,
): void {
  for (const [x, y, er, eg, eb, ea] of pts) {
    const o = (y * img.width + x) * 4;
    assert.ok(Math.abs((img.data[o] ?? 0) - er) <= rgbTol, `R at (${x},${y})`);
    assert.ok(Math.abs((img.data[o + 1] ?? 0) - eg) <= rgbTol, `G at (${x},${y})`);
    assert.ok(Math.abs((img.data[o + 2] ?? 0) - eb) <= rgbTol, `B at (${x},${y})`);
    assert.ok(Math.abs((img.data[o + 3] ?? 0) - ea) <= alphaTol, `A at (${x},${y})`);
  }
}

test("decodes real cwebp lossy VP8 (normal filter + segments) accurately", () => {
  const bytes = fromB64(VP8_NORMAL_B64);
  assert.equal(sniffImageFormat(bytes), "webp");
  assert.deepEqual(probeImage(bytes), {
    format: "webp",
    width: 32,
    height: 24,
    animated: false,
    orientation: 1,
  });
  const img = decodeWebp(bytes);
  assert.equal(img.width, 32);
  assert.equal(img.height, 24);
  assertPointsClose(
    img,
    [
      [0, 0, 51, 31, 197, 255],
      [31, 0, 219, 27, 60, 255],
      [0, 23, 69, 217, 213, 255],
      [16, 12, 116, 125, 126, 255],
      [31, 23, 234, 214, 71, 255],
    ],
    1,
    0,
  );
});

test("decodes real cwebp lossy VP8 (simple loop filter) accurately", () => {
  const img = decodeWebp(fromB64(VP8_SIMPLE_B64));
  assert.equal(img.width, 32);
  assert.equal(img.height, 24);
  assertPointsClose(
    img,
    [
      [0, 0, 53, 35, 203, 255],
      [31, 0, 222, 28, 57, 255],
      [0, 23, 68, 214, 210, 255],
      [16, 12, 117, 126, 125, 255],
      [31, 23, 237, 213, 67, 255],
    ],
    1,
    0,
  );
});

test("decodes real cwebp lossy VP8 + VP8L-compressed ALPH chunk accurately", () => {
  const bytes = fromB64(VP8_ALPHA_B64);
  const { image, format, animated } = decodeImage(bytes);
  assert.equal(format, "webp");
  assert.equal(animated, false);
  assert.equal(image.width, 24);
  assert.equal(image.height, 20);
  assertPointsClose(
    image,
    [
      [0, 0, 34, 33, 192, 0],
      [23, 0, 243, 10, 159, 140],
      [0, 19, 17, 238, 168, 115],
      [12, 10, 135, 133, 158, 134],
      [23, 19, 255, 255, 165, 255],
    ],
    1,
    0,
  );
});

test("decodes real cwebp -lossless -z 9 (all VP8L transforms) bit-exact", () => {
  const img = decodeWebp(fromB64(VP8L_Z9_B64));
  assert.equal(img.width, 24);
  assert.equal(img.height, 20);
  assertPointsClose(
    img,
    [
      [0, 0, 0, 0, 0, 0],
      [23, 0, 255, 0, 160, 140],
      [0, 19, 0, 255, 160, 115],
      [12, 10, 133, 134, 160, 134],
      [23, 19, 255, 255, 160, 255],
    ],
    0,
    0,
  );
});

test("encodeWebp round-trips palette (1/2/4/8-bit) and truecolor images bit-exact", () => {
  const cases: PixelBuffer[] = [
    makePalette(1, 1, 1),
    makePalette(5, 7, 2),
    makePalette(17, 13, 4),
    makePalette(29, 23, 16, true),
    makePalette(36, 28, 200, true),
    makePhoto(48, 36, false),
    makePhoto(48, 36, true),
  ];
  for (const img of cases) {
    const encoded = encodeWebp(img);
    assert.equal(sniffImageFormat(encoded), "webp");
    const decoded = decodeWebp(encoded);
    assert.equal(decoded.width, img.width);
    assert.equal(decoded.height, img.height);
    assert.deepEqual(decoded.data, img.data);
  }
});

test("encodeWebp + readImageMetadata + EXIF orientation work end-to-end", () => {
  // 8x4 image with distinct corner markers and EXIF orientation 6 (90° CW -> 4x8 upright)
  const img = createPixelBuffer(8, 4);
  img.data.set([255, 0, 0, 255], 0); // top-left (0,0) -> becomes top-right (3,0) after 90° CW
  const icc = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  const xmp = new TextEncoder().encode("<x:xmpmeta/>");
  const exif = makeOrientationExif(6);

  const webp = encodeWebp(img, { metadata: { icc, exif, xmp } });
  const probe = probeImage(webp);
  assert.deepEqual(probe, {
    format: "webp",
    width: 4,
    height: 8,
    animated: false,
    orientation: 6,
  });

  const meta = readImageMetadata(webp);
  assert.deepEqual(meta.icc, icc);
  assert.deepEqual(meta.xmp, xmp);
  assert.equal(exifOrientation(meta.exif), 6);

  const upright = decodeWebp(webp);
  assert.equal(upright.width, 4);
  assert.equal(upright.height, 8);
  assert.deepEqual([...upright.data.subarray(3 * 4, 3 * 4 + 4)], [255, 0, 0, 255]);

  const raw = decodeWebp(webp, { orientation: "ignore" });
  assert.equal(raw.width, 8);
  assert.equal(raw.height, 4);
  assert.deepEqual([...raw.data.subarray(0, 4)], [255, 0, 0, 255]);
});

test("optimizeImage shrinks lossless VP8L and strips lossy VP8 metadata in place", () => {
  // 1. Lossless VP8L with private EXIF/XMP + ICC
  const img = makePhoto(40, 32, true);
  const icc = new Uint8Array([10, 20, 30, 40]);
  const xmp = new TextEncoder().encode("<x:xmpmeta>secret</x:xmpmeta>");
  const exif = makeOrientationExif(6);
  const vp8l = encodeWebp(img, { metadata: { icc, exif, xmp } });

  const opt = optimizeImage(vp8l);
  assert.equal(opt.format, "webp");
  assert.equal(opt.animated, false);
  assert.equal(opt.changed, true);
  assert.ok(opt.bytes.length < vp8l.length);
  const optMeta = readImageMetadata(opt.bytes);
  assert.deepEqual(optMeta.icc, icc);
  assert.equal(optMeta.xmp, undefined);
  assert.equal(exifOrientation(optMeta.exif), 6);
  assert.deepEqual(decodeWebp(opt.bytes).data, decodeWebp(vp8l).data);

  // 2. Lossy VP8: optimizeImage keeps VP8 bitstream (does not inflate to VP8L)
  const lossyClean = fromB64(VP8_NORMAL_B64);
  const optLossy = optimizeImage(lossyClean);
  assert.equal(optLossy.format, "webp");
  assert.equal(optLossy.changed, false);
  assert.equal(optLossy.bytes, lossyClean);
});

test("shrinkImage routes lossy WebP photo -> JPEG, alpha WebP -> PNG, and supports format: webp", () => {
  // Lossy WebP photo -> auto chooses JPEG (never inflates a photo to lossless VP8L)
  const vp8Photo = fromB64(VP8_NORMAL_B64);
  const autoPhoto = shrinkImage(vp8Photo);
  assert.equal(autoPhoto.format, "jpeg");
  assert.equal(autoPhoto.width, 32);
  assert.equal(autoPhoto.height, 24);

  // Transparent lossy WebP -> auto chooses PNG
  const vp8Alpha = fromB64(VP8_ALPHA_B64);
  const autoAlpha = shrinkImage(vp8Alpha);
  assert.equal(autoAlpha.format, "png");

  // Lossy WebP with format: "keep" and fitting size -> lossless passthrough copy
  const kept = shrinkImage(vp8Photo, { format: "keep" });
  assert.equal(kept.format, "webp");
  assert.equal(kept.lossless, true);
  assert.notEqual(kept.bytes, vp8Photo);
  assert.equal(kept.bytes.length, vp8Photo.length);

  // Cover crop on WebP input
  const cover = shrinkImage(vp8Photo, { width: 16, height: 16, fit: "cover", format: "webp" });
  assert.equal(cover.format, "webp");
  assert.equal(cover.width, 16);
  assert.equal(cover.height, 16);
  assert.equal(cover.lossless, false);
  assert.equal(sniffImageFormat(cover.bytes), "webp");

  // Force JPEG / PNG / GIF -> lossless WebP output
  const photo = makePhoto(64, 48);
  const fromJpg = shrinkImage(encodeJpeg(photo), { format: "webp", maxSide: 32 });
  assert.equal(fromJpg.format, "webp");
  assert.equal(fromJpg.width, 32);
  assert.equal(fromJpg.height, 24);
  assert.equal(decodeWebp(fromJpg.bytes).width, 32);

  const fromPng = shrinkImage(encodePng(photo), { format: "webp", maxBytes: 4000 });
  assert.equal(fromPng.format, "webp");
  assert.ok(fromPng.bytes.length <= 4000);

  const fromGif = shrinkImage(encodeGif(makePalette(32, 24, 16)), { format: "webp" });
  assert.equal(fromGif.format, "webp");
  assert.equal(decodeWebp(fromGif.bytes).width, 32);
});

test("animated WebP probes cleanly and rejects decode/optimize/shrink with clear errors", () => {
  const anim = makeAnimatedWebpHeader(100, 80);
  assert.deepEqual(probeImage(anim), {
    format: "webp",
    width: 100,
    height: 80,
    animated: true,
    orientation: 1,
  });
  assert.throws(() => decodeWebp(anim), /animated WebP is not supported/);
  assert.throws(() => decodeImage(anim), /animated WebP is not supported/);
  assert.throws(() => optimizeImage(anim), /animated WebP is not supported/);
  assert.throws(() => shrinkImage(anim), /animated WebP is not supported/);
});

test("WebP enforces maxPixels, validates options, and rejects malformed inputs", () => {
  const vp8 = fromB64(VP8_NORMAL_B64); // 32x24 = 768 px
  assert.throws(() => probeImage(vp8, { maxPixels: 500 }), /maxPixels/);
  assert.throws(() => decodeWebp(vp8, { maxPixels: 500 }), /maxPixels/);
  assert.throws(() => readImageMetadata(vp8, { maxPixels: 500 }), /maxPixels/);
  assert.throws(() => shrinkImage(vp8, { maxPixels: 500 }), /maxPixels/);

  const vp8l = fromB64(VP8L_Z9_B64); // 24x20 = 480 px
  assert.throws(() => decodeWebp(vp8l, { maxPixels: 100 }), /maxPixels/);

  // Truncated / corrupt inputs
  assert.throws(() => decodeWebp(new Uint8Array([0, 1, 2, 3])), /WebP: invalid signature/);
  const truncated = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x20, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
  assert.throws(() => decodeWebp(truncated), /WebP: truncated RIFF container/);
  const emptyRiff = new Uint8Array([0x52, 0x49, 0x46, 0x46, 4, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
  assert.throws(() => decodeWebp(emptyRiff), /WebP: missing image chunk/);

  // Invalid options
  assert.throws(
    () => decodeWebp(vp8, { orientation: untyped("flip") }),
    (err: unknown) => err instanceof RangeError && /orientation/.test(err.message),
  );
});

test("streaming shrinkImage on VP8, VP8+ALPH, and VP8L matches decodeWebp + resize", () => {
  const inputs: ReadonlyArray<readonly [string, Uint8Array]> = [
    ["vp8", fromB64(VP8_NORMAL_B64)],
    ["vp8_alpha", fromB64(VP8_ALPHA_B64)],
    ["vp8l", encodeWebp(makePhoto(64, 48, true))],
    [
      "vp8l_rot6",
      encodeWebp(makePhoto(64, 48, false), { metadata: { exif: makeOrientationExif(6) } }),
    ],
  ];

  for (const [label, bytes] of inputs) {
    const full = decodeWebp(bytes);
    // Standard fit: "inside" downscale
    const inside = shrinkImage(bytes, { maxSide: 18, format: "png" });
    const insideActual = decodePng(inside.bytes);
    const insideExpected = resize(full, { width: insideActual.width, height: insideActual.height });
    assert.deepEqual(insideActual.data, insideExpected.data, `${label} inside mismatch`);

    // Streaming fit: "cover" square crop
    const cover = shrinkImage(bytes, {
      width: 14,
      height: 14,
      fit: "cover",
      format: "png",
    });
    const coverActual = decodePng(cover.bytes);
    const coverExpected = resize(full, { width: 14, height: 14, fit: "cover" });
    assert.deepEqual(coverActual.data, coverExpected.data, `${label} cover mismatch`);
  }
});
