import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createPixelBuffer,
  decodeAnimatedWebp,
  decodeApng,
  decodeGif,
  decodeImage,
  decodeJpeg,
  decodePng,
  decodeWebp,
  encodeApng,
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
  type ImageFormat,
  type PixelBuffer,
} from "../dist/index.js";
import * as gifEntry from "../dist/gif.js";
import * as jpegEntry from "../dist/jpeg.js";
import * as pngEntry from "../dist/png.js";
import * as resizeEntry from "../dist/resize.js";
import * as webpEntry from "../dist/webp.js";

// Real cwebp lossy VP8 (32x24) and VP8+ALPH (24x20) fixtures
const VP8_LOSSY_B64 =
  "UklGRngAAABXRUJQVlA4IGwAAACQBACdASogABgAPpE6mkevo6KhsAgB8BIJbACxHyX0l6rxDwW9PjxJIsp5VXQA/vENsFvhWezf/Jh+JSj8nW0QV1Lf/Nzp8Uw3IwIuwMT9RCDuhltIDrz9vtcqJBA+J4XSMHe2wLENCzkAAAA=";
const VP8_ALPHA_B64 =
  "UklGRsIAAABXRUJQVlA4WAoAAAAQAAAAFwAAEwAAQUxQSCMAAAABuYzof8Bo2zZD7v8/T2MrjpgABQEBIOLMZBncBtSct0fNAQBWUDggeAAAANAEAJ0BKhgAFAA+fTKTR6SjIaE36ACQD4loAJ0yhHSXqoCPwuAsryDMqOC9yc8AAP76dG//+xzBwGm+7tODvMb/+Z8rvf3KPu4bp2GtkFNtIPRbsW+JQgVNy5IklvnS7C/GjphO+g2XKlPFQpE2xAG9e/L4LVgAAA==";

function fromB64(s: string): Uint8Array {
  return new Uint8Array(Buffer.from(s, "base64"));
}

/** Asymmetric graphic with distinct colored quadrants so orientation/crop/color errors show immediately. */
function makeQuadrantGraphic(w: number, h: number, withAlpha = false): PixelBuffer {
  const buf = createPixelBuffer(w, h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const right = x >= w >> 1;
      const bottom = y >= h >> 1;
      if (withAlpha && x < 4 && y < 4) {
        buf.data[i] = 0;
        buf.data[i + 1] = 0;
        buf.data[i + 2] = 0;
        buf.data[i + 3] = 0;
        continue;
      }
      if (!right && !bottom) {
        buf.data[i] = 220;
        buf.data[i + 1] = 30;
        buf.data[i + 2] = 30;
      } else if (right && !bottom) {
        buf.data[i] = 30;
        buf.data[i + 1] = 190;
        buf.data[i + 2] = 40;
      } else if (!right && bottom) {
        buf.data[i] = 30;
        buf.data[i + 1] = 70;
        buf.data[i + 2] = 220;
      } else {
        buf.data[i] = 230;
        buf.data[i + 1] = 200;
        buf.data[i + 2] = 30;
      }
      buf.data[i + 3] = 255;
    }
  }
  return buf;
}

function makePhoto(w: number, h: number): PixelBuffer {
  const buf = createPixelBuffer(w, h);
  let seed = 0x2468ace1;
  const rand = (): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed >>> 24;
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      buf.data[i] = Math.max(
        0,
        Math.min(255, Math.round(128 + 85 * Math.sin(x / 6) + (rand() - 128) * 0.25)),
      );
      buf.data[i + 1] = Math.max(
        0,
        Math.min(255, Math.round(90 + (y / Math.max(1, h - 1)) * 130 + (rand() - 128) * 0.2)),
      );
      buf.data[i + 2] = Math.max(
        0,
        Math.min(255, Math.round(210 - (x / Math.max(1, w - 1)) * 160 + (rand() - 128) * 0.2)),
      );
      buf.data[i + 3] = 255;
    }
  }
  return buf;
}

/** Minimal valid 32-bit BGRA bottom-up BMP encoder for test fixtures. */
function makeBmp32(img: PixelBuffer): Uint8Array {
  const pixelBytes = img.width * img.height * 4;
  const out = new Uint8Array(54 + pixelBytes);
  const dv = new DataView(out.buffer);
  out[0] = 0x42;
  out[1] = 0x4d;
  dv.setUint32(2, out.length, true);
  dv.setUint32(10, 54, true);
  dv.setUint32(14, 40, true);
  dv.setInt32(18, img.width, true);
  dv.setInt32(22, img.height, true);
  dv.setUint16(26, 1, true);
  dv.setUint16(28, 32, true);
  dv.setUint32(34, pixelBytes, true);
  let pos = 54;
  for (let y = img.height - 1; y >= 0; y--) {
    for (let x = 0; x < img.width; x++) {
      const i = (y * img.width + x) * 4;
      out[pos++] = img.data[i + 2] ?? 0;
      out[pos++] = img.data[i + 1] ?? 0;
      out[pos++] = img.data[i] ?? 0;
      out[pos++] = img.data[i + 3] ?? 255;
    }
  }
  return out;
}

/** Minimal valid PNG-wrapped ICO fixture. */
function makePngIco(img: PixelBuffer): Uint8Array {
  const png = encodePng(img);
  const out = new Uint8Array(6 + 16 + png.length);
  const dv = new DataView(out.buffer);
  dv.setUint16(0, 0, true);
  dv.setUint16(2, 1, true);
  dv.setUint16(4, 1, true);
  out[6] = img.width >= 256 ? 0 : img.width;
  out[7] = img.height >= 256 ? 0 : img.height;
  dv.setUint16(10, 1, true);
  dv.setUint16(12, 32, true);
  dv.setUint32(14, png.length, true);
  dv.setUint32(18, 22, true);
  out.set(png, 22);
  return out;
}

/** Minimal little-endian TIFF EXIF with Orientation tag (0x0112) plus a private Artist tag (0x013B). */
function makeRichExif(orientation: number): Uint8Array {
  // 2 IFD entries: 0x0112 (Orientation, SHORT=3, count=1) and 0x013B (Artist, ASCII=2, count=4, "Bob\0")
  const raw = Uint8Array.of(
    0x49,
    0x49,
    0x2a,
    0x00,
    0x08,
    0x00,
    0x00,
    0x00,
    0x02,
    0x00,
    // Entry 1: Orientation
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
    // Entry 2: Artist = "Bob\0"
    0x3b,
    0x01,
    0x02,
    0x00,
    0x04,
    0x00,
    0x00,
    0x00,
    0x42,
    0x6f,
    0x62,
    0x00,
    // Next IFD = 0
    0x00,
    0x00,
    0x00,
    0x00,
  );
  return withExifOrientation(raw, orientation);
}

function meanRgbDiff(a: PixelBuffer, b: PixelBuffer): number {
  assert.equal(a.width, b.width);
  assert.equal(a.height, b.height);
  let sum = 0;
  for (let i = 0; i < a.data.length; i += 4) {
    sum +=
      Math.abs((a.data[i] ?? 0) - (b.data[i] ?? 0)) +
      Math.abs((a.data[i + 1] ?? 0) - (b.data[i + 1] ?? 0)) +
      Math.abs((a.data[i + 2] ?? 0) - (b.data[i + 2] ?? 0));
  }
  return sum / (a.width * a.height * 3);
}

test("full input-format matrix: sniff, probe, decode, and 7x4 shrinkImage transcode matrix", () => {
  const graphic = makeQuadrantGraphic(32, 24, false);
  const alphaGraphic = makeQuadrantGraphic(32, 24, true);
  const frame2 = makeQuadrantGraphic(32, 24, false);
  // Shift frame 2 colors so animation has 2 distinct frames
  for (let i = 0; i < frame2.data.length; i += 4) {
    const r = frame2.data[i] ?? 0;
    frame2.data[i] = frame2.data[i + 2] ?? 0;
    frame2.data[i + 2] = r;
  }

  const inputs: ReadonlyArray<{
    readonly name: string;
    readonly format: ImageFormat;
    readonly bytes: Uint8Array;
    readonly animated: boolean;
    readonly width: number;
    readonly height: number;
  }> = [
    {
      name: "png",
      format: "png",
      bytes: encodePng(alphaGraphic),
      animated: false,
      width: 32,
      height: 24,
    },
    {
      name: "apng",
      format: "png",
      bytes: encodeApng([
        { image: graphic, delay: 80 },
        { image: frame2, delay: 80 },
      ]),
      animated: true,
      width: 32,
      height: 24,
    },
    {
      name: "jpeg-baseline",
      format: "jpeg",
      bytes: encodeJpeg(graphic, { quality: 90 }),
      animated: false,
      width: 32,
      height: 24,
    },
    {
      name: "jpeg-progressive",
      format: "jpeg",
      bytes: encodeJpeg(graphic, { quality: 90, progressive: true }),
      animated: false,
      width: 32,
      height: 24,
    },
    {
      name: "gif-still",
      format: "gif",
      bytes: encodeGif(graphic),
      animated: false,
      width: 32,
      height: 24,
    },
    {
      name: "gif-anim",
      format: "gif",
      bytes: encodeGif(
        [
          { width: 32, height: 24, data: graphic.data, delay: 80 },
          { width: 32, height: 24, data: frame2.data, delay: 80 },
        ],
        { loop: 0 },
      ),
      animated: true,
      width: 32,
      height: 24,
    },
    {
      name: "webp-vp8l",
      format: "webp",
      bytes: encodeWebp(alphaGraphic),
      animated: false,
      width: 32,
      height: 24,
    },
    {
      name: "webp-vp8",
      format: "webp",
      bytes: fromB64(VP8_LOSSY_B64),
      animated: false,
      width: 32,
      height: 24,
    },
    {
      name: "webp-vp8-alph",
      format: "webp",
      bytes: fromB64(VP8_ALPHA_B64),
      animated: false,
      width: 24,
      height: 20,
    },
    {
      name: "bmp-32",
      format: "bmp",
      bytes: makeBmp32(alphaGraphic),
      animated: false,
      width: 32,
      height: 24,
    },
    {
      name: "ico-png",
      format: "ico",
      bytes: makePngIco(alphaGraphic),
      animated: false,
      width: 32,
      height: 24,
    },
  ];

  for (const inp of inputs) {
    assert.equal(sniffImageFormat(inp.bytes), inp.format, `${inp.name} sniff`);
    const probe = probeImage(inp.bytes);
    assert.deepEqual(
      probe,
      {
        format: inp.format,
        width: inp.width,
        height: inp.height,
        animated: inp.animated,
        orientation: 1,
      },
      `${inp.name} probe`,
    );

    const dec = decodeImage(inp.bytes);
    assert.equal(dec.format, inp.format, `${inp.name} decode format`);
    assert.equal(dec.animated, inp.animated, `${inp.name} decode animated`);
    assert.equal(dec.image.width, inp.width, `${inp.name} decode width`);
    assert.equal(dec.image.height, inp.height, `${inp.name} decode height`);

    // Cross-format transcode into all 4 output formats with cover crop!
    for (const outFmt of ["jpeg", "png", "gif", "webp"] as const) {
      const res = shrinkImage(inp.bytes, {
        width: 16,
        height: 16,
        fit: "cover",
        format: outFmt,
      });
      assert.equal(res.format, outFmt, `${inp.name} -> ${outFmt} format`);
      assert.equal(res.width, 16, `${inp.name} -> ${outFmt} width`);
      assert.equal(res.height, 16, `${inp.name} -> ${outFmt} height`);
      assert.equal(sniffImageFormat(res.bytes), outFmt, `${inp.name} -> ${outFmt} sniff`);
      const expectAnim =
        inp.animated && (outFmt === "gif" || outFmt === "png" || outFmt === "webp");
      assert.equal(res.animated, expectAnim, `${inp.name} -> ${outFmt} animated`);

      const round = decodeImage(res.bytes);
      assert.equal(round.image.width, 16, `${inp.name} -> ${outFmt} decoded width`);
      assert.equal(round.image.height, 16, `${inp.name} -> ${outFmt} decoded height`);
      if (expectAnim) {
        if (outFmt === "gif") {
          assert.equal(decodeGif(res.bytes).frames.length, 2, `${inp.name} -> gif frames`);
        } else if (outFmt === "png") {
          assert.equal(decodeApng(res.bytes).frames.length, 2, `${inp.name} -> apng frames`);
        } else {
          assert.equal(
            decodeAnimatedWebp(res.bytes).frames.length,
            2,
            `${inp.name} -> webp frames`,
          );
        }
      }
    }

    // maxPixels enforcement on every single format
    assert.throws(
      () => probeImage(inp.bytes, { maxPixels: 100 }),
      /maxPixels/,
      `${inp.name} probe`,
    );
    assert.throws(
      () => decodeImage(inp.bytes, { maxPixels: 100 }),
      /maxPixels/,
      `${inp.name} decode`,
    );
    assert.throws(
      () => shrinkImage(inp.bytes, { maxPixels: 100 }),
      /maxPixels/,
      `${inp.name} shrink`,
    );
  }
});

test("all 8 EXIF orientations match identically across JPEG, PNG, and WebP", () => {
  // Asymmetric 24x16 image so every single orientation 1..8 produces a distinct pixel layout.
  const base = makeQuadrantGraphic(24, 16, false);

  for (let ori = 1; ori <= 8; ori++) {
    const exif = makeRichExif(ori);
    const icc = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const xmp = new TextEncoder().encode("<x:xmpmeta>private</x:xmpmeta>");
    const metadata = { exif, icc, xmp };

    const png = encodePng(base, { metadata });
    const webp = encodeWebp(base, { metadata });
    const jpeg = encodeJpeg(base, { quality: 95, chroma: "4:4:4", metadata });

    const swap = ori >= 5;
    const expW = swap ? 16 : 24;
    const expH = swap ? 24 : 16;

    // 1. probeImage agrees across all 3 formats
    for (const [label, bytes] of [
      ["png", png],
      ["webp", webp],
      ["jpeg", jpeg],
    ] as const) {
      const p = probeImage(bytes);
      assert.equal(p.width, expW, `${label} ori=${ori} width`);
      assert.equal(p.height, expH, `${label} ori=${ori} height`);
      assert.equal(p.orientation, ori, `${label} ori=${ori} orientation`);
    }

    // 2. Decoded upright pixels match identically (PNG == WebP exact; JPEG within q95 tolerance)
    const pngUpright = decodePng(png);
    const webpUpright = decodeWebp(webp);
    const jpegUpright = decodeJpeg(jpeg);
    assert.deepEqual(webpUpright.data, pngUpright.data, `ori=${ori} webp == png exact`);
    assert.ok(meanRgbDiff(jpegUpright, pngUpright) < 3, `ori=${ori} jpeg close to png`);

    // 3. optimizeImage strips Artist EXIF + XMP, keeps ICC + orientation, preserves upright pixels
    for (const [label, bytes] of [
      ["png", png],
      ["webp", webp],
      ["jpeg", jpeg],
    ] as const) {
      const opt = optimizeImage(bytes);
      assert.equal(opt.changed, true, `${label} ori=${ori} opt stripped private metadata`);
      const optMeta = readImageMetadata(opt.bytes);
      assert.deepEqual(optMeta.icc, icc, `${label} ori=${ori} opt keeps ICC`);
      assert.equal(optMeta.xmp, undefined, `${label} ori=${ori} opt drops XMP`);
      assert.equal(exifOrientation(optMeta.exif), ori, `${label} ori=${ori} opt keeps orientation`);
      // Private "Bob" artist tag must be gone
      if (optMeta.exif !== undefined) {
        const text = new TextDecoder().decode(optMeta.exif);
        assert.ok(!text.includes("Bob"), `${label} ori=${ori} opt stripped private EXIF tag`);
      }
      // Second optimizeImage must be idempotent
      const opt2 = optimizeImage(opt.bytes);
      assert.equal(opt2.changed, false, `${label} ori=${ori} opt idempotent`);
      assert.equal(opt2.bytes, opt.bytes, `${label} ori=${ori} opt returns same ref`);
    }

    // 4. shrinkImage cover crop produces matching upright 12x12 pixels across all 3 formats
    const sPng = shrinkImage(png, {
      width: 12,
      height: 12,
      fit: "cover",
      gravity: "top",
      format: "png",
    });
    const sWebp = shrinkImage(webp, {
      width: 12,
      height: 12,
      fit: "cover",
      gravity: "top",
      format: "webp",
    });
    const sJpg = shrinkImage(jpeg, {
      width: 12,
      height: 12,
      fit: "cover",
      gravity: "top",
      format: "png",
    });
    assert.deepEqual(
      decodeWebp(sWebp.bytes).data,
      decodePng(sPng.bytes).data,
      `ori=${ori} cover webp == png`,
    );
    assert.ok(
      meanRgbDiff(decodePng(sJpg.bytes), decodePng(sPng.bytes)) < 6,
      `ori=${ori} cover jpeg ~ png`,
    );
  }
});

test("metadata hygiene and keepMetadata survive cross-format shrinkImage conversions", () => {
  const img = makePhoto(32, 24);
  const icc = new Uint8Array([9, 8, 7, 6, 5, 4, 3, 2]);
  const xmp = new TextEncoder().encode("<x:xmpmeta>tag</x:xmpmeta>");
  const exif = makeRichExif(6);
  const srcBytes = {
    jpeg: encodeJpeg(img, { metadata: { exif, icc, xmp } }),
    png: encodePng(img, { metadata: { exif, icc, xmp } }),
    webp: encodeWebp(img, { metadata: { exif, icc, xmp } }),
  } as const;

  const pairs: ReadonlyArray<readonly ["jpeg" | "png" | "webp", "jpeg" | "png" | "webp"]> = [
    ["jpeg", "png"],
    ["jpeg", "webp"],
    ["png", "jpeg"],
    ["png", "webp"],
    ["webp", "jpeg"],
    ["webp", "png"],
  ];

  for (const [srcFmt, dstFmt] of pairs) {
    // Default (keepMetadata: false): ICC kept, EXIF & XMP stripped
    const stripped = shrinkImage(srcBytes[srcFmt], { maxSide: 20, format: dstFmt });
    const sMeta = readImageMetadata(stripped.bytes);
    assert.deepEqual(sMeta.icc, icc, `${srcFmt}->${dstFmt} default keeps ICC`);
    assert.equal(sMeta.exif, undefined, `${srcFmt}->${dstFmt} default strips EXIF`);
    assert.equal(sMeta.xmp, undefined, `${srcFmt}->${dstFmt} default strips XMP`);

    // keepMetadata: true: ICC, XMP, and EXIF (with orientation baked to 1) carried across formats
    const kept = shrinkImage(srcBytes[srcFmt], {
      maxSide: 20,
      format: dstFmt,
      keepMetadata: true,
    });
    const kMeta = readImageMetadata(kept.bytes);
    assert.deepEqual(kMeta.icc, icc, `${srcFmt}->${dstFmt} keep ICC`);
    assert.deepEqual(kMeta.xmp, xmp, `${srcFmt}->${dstFmt} keep XMP`);
    assert.equal(exifOrientation(kMeta.exif), 1, `${srcFmt}->${dstFmt} keep EXIF baked to 1`);
  }
});

test("alpha transparency composites on white for JPEG and stays intact for PNG/WebP", () => {
  const img = createPixelBuffer(16, 16);
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      const i = (y * 16 + x) * 4;
      if (x < 8) {
        // Fully transparent black on left half
        img.data[i] = 0;
        img.data[i + 1] = 0;
        img.data[i + 2] = 0;
        img.data[i + 3] = 0;
      } else {
        // Opaque red on right half
        img.data[i] = 220;
        img.data[i + 1] = 20;
        img.data[i + 2] = 20;
        img.data[i + 3] = 255;
      }
    }
  }

  for (const [label, bytes] of [
    ["png", encodePng(img)],
    ["webp", encodeWebp(img)],
    ["bmp", makeBmp32(img)],
    ["ico", makePngIco(img)],
  ] as const) {
    // Forced JPEG: left transparent pixels composite to white (255,255,255,255)
    const asJpg = shrinkImage(bytes, { format: "jpeg" });
    const decJpg = decodeJpeg(asJpg.bytes);
    assert.ok((decJpg.data[0] ?? 0) >= 250, `${label}->jpeg transparent R composited white`);
    assert.ok((decJpg.data[1] ?? 0) >= 250, `${label}->jpeg transparent G composited white`);
    assert.ok((decJpg.data[2] ?? 0) >= 250, `${label}->jpeg transparent B composited white`);
    assert.equal(decJpg.data[3], 255, `${label}->jpeg alpha opaque`);

    // Forced PNG & WebP: left stays alpha 0, right stays alpha 255
    for (const outFmt of ["png", "webp"] as const) {
      const out = shrinkImage(bytes, { format: outFmt });
      const dec = decodeImage(out.bytes).image;
      assert.equal(dec.data[3], 0, `${label}->${outFmt} transparent preserved`);
      assert.equal(dec.data[(8 * 16 + 12) * 4 + 3], 255, `${label}->${outFmt} opaque preserved`);
    }
  }
});

test("tight maxBytes budget enforces ceiling or throws cleanly across all 4 output formats", () => {
  const big = makePhoto(320, 240);
  const srcPng = encodePng(big);

  for (const fmt of ["jpeg", "png", "gif", "webp"] as const) {
    const budget = fmt === "jpeg" ? 6000 : 45_000;
    const out = shrinkImage(srcPng, { format: fmt, maxBytes: budget });
    assert.equal(out.format, fmt);
    assert.ok(out.bytes.length <= budget, `${fmt} ${out.bytes.length} <= ${budget}`);
    const dec = decodeImage(out.bytes);
    assert.equal(dec.image.width, out.width);
    assert.equal(dec.image.height, out.height);

    // Impossible budget at 256 px floor throws shrinkImage: cannot fit
    assert.throws(
      () => shrinkImage(srcPng, { format: fmt, maxBytes: 50 }),
      /shrinkImage: cannot fit/,
      `${fmt} impossible maxBytes throws`,
    );
  }
});

test("subpath entry points produce byte-identical outputs to root barrel", () => {
  const img = makeQuadrantGraphic(24, 16, true);
  assert.deepEqual(pngEntry.encodePng(img), encodePng(img));
  assert.deepEqual(webpEntry.encodeWebp(img), encodeWebp(img));
  assert.deepEqual(jpegEntry.encodeJpeg(img), encodeJpeg(img));
  assert.deepEqual(gifEntry.encodeGif(img), encodeGif(img));
  assert.deepEqual(
    resizeEntry.resize(img, { maxSide: 12 }).data,
    resize(img, { maxSide: 12 }).data,
  );
});
