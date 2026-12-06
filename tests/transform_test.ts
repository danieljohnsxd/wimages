import assert from "node:assert/strict";
import { test } from "node:test";
import {
  decodeAnimatedWebp,
  decodeApng,
  decodeGif,
  decodeImage,
  decodeJpeg,
  decodePng,
  decodeWebp,
  encodeAnimatedWebp,
  encodeApng,
  encodeGif,
  encodeJpeg,
  encodePng,
  encodeWebp,
  isAnimatedWebp,
  optimizeImage,
  probeImage,
  readImageMetadata,
  shrinkImage,
  sniffImageFormat,
  transformImage,
  type PixelBuffer,
} from "../dist/index.js";

function makePhoto(width: number, height: number, alpha = false): PixelBuffer {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      data[o] = Math.round(128 + 90 * Math.sin(x * 0.07) * Math.cos(y * 0.05));
      data[o + 1] = Math.round(120 + 80 * Math.cos((x + y) * 0.06));
      data[o + 2] = Math.round(110 + 95 * Math.sin((x - y) * 0.05));
      data[o + 3] = alpha ? Math.round(((x + y) / (width + height)) * 255) : 255;
    }
  }
  return { width, height, data };
}

function makeGraphic(width: number, height: number, alpha = false): PixelBuffer {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const inBox = x >= 4 && x < width - 4 && y >= 4 && y < height - 4;
      data[o] = inBox ? 30 : 240;
      data[o + 1] = inBox ? 140 : 240;
      data[o + 2] = inBox ? 220 : 240;
      data[o + 3] = alpha && !inBox ? 0 : 255;
    }
  }
  return { width, height, data };
}

function makeAsymmetricGrid(): PixelBuffer {
  // 4×6 grid with distinct colors at each corner so every D4 orientation is unique.
  const w = 4;
  const h = 6;
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      data[o] = x * 60;
      data[o + 1] = y * 40;
      data[o + 2] = (x + y * w) * 10;
      data[o + 3] = 255;
    }
  }
  return { width: w, height: h, data };
}

function makeAnimationFrames(width: number, height: number, count: number): PixelBuffer[] {
  const frames: PixelBuffer[] = [];
  for (let f = 0; f < count; f++) {
    const data = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const o = (y * width + x) * 4;
        const moving = x >= f * 6 && x < f * 6 + 10 && y >= 4 && y < height - 4;
        data[o] = moving ? 220 : 20;
        data[o + 1] = moving ? 60 : 40;
        data[o + 2] = moving ? 40 : 80;
        data[o + 3] = 255;
      }
    }
    frames.push({ width, height, data });
  }
  return frames;
}

function psnrRgb(a: Uint8Array, b: Uint8Array): number {
  let sse = 0;
  let n = 0;
  for (let i = 0; i < a.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      const d = (a[i + c] ?? 0) - (b[i + c] ?? 0);
      sse += d * d;
      n += 1;
    }
  }
  return sse === 0 ? Infinity : 10 * Math.log10((255 * 255) / (sse / n));
}

test("encodeWebp lossy VP8 (+ lossless ALPH) round-trips with high PSNR and respects quality presets", () => {
  const photo = makePhoto(128, 96, false);
  const small = encodeWebp(photo, { quality: "small" });
  const balanced = encodeWebp(photo, { quality: "balanced" });
  const high = encodeWebp(photo, { quality: "high" });
  const q100 = encodeWebp(photo, { quality: 100 });

  assert.ok(small.length < balanced.length, "small < balanced");
  assert.ok(balanced.length < high.length, "balanced < high");
  assert.ok(high.length < q100.length, "high < q100");
  assert.ok(psnrRgb(photo.data, decodeWebp(balanced).data) > 36, "balanced PSNR > 36 dB");
  assert.ok(psnrRgb(photo.data, decodeWebp(q100).data) > 42, "q100 PSNR > 42 dB");

  // Lossy VP8 + lossless ALPH preserves alpha bit-exact
  const alphaPhoto = makePhoto(67, 53, true);
  const alphaWebp = encodeWebp(alphaPhoto, { quality: "balanced" });
  const decAlpha = decodeWebp(alphaWebp);
  assert.equal(decAlpha.width, 67);
  assert.equal(decAlpha.height, 53);
  for (let i = 3; i < alphaPhoto.data.length; i += 4) {
    assert.equal(decAlpha.data[i], alphaPhoto.data[i], "ALPH channel must be lossless");
  }

  // Invalid quality throws RangeError
  assert.throws(() => encodeWebp(photo, { quality: 0 }), RangeError);
  assert.throws(() => encodeWebp(photo, { quality: 101 }), RangeError);
});

test("encodeAnimatedWebp and decodeAnimatedWebp handle lossless, lossy, dirty rects, and duplicate merging", () => {
  const frames = makeAnimationFrames(40, 32, 3);
  const f0 = frames[0];
  const f1 = frames[1];
  const f2 = frames[2];
  assert.ok(f0 && f1 && f2);

  // Duplicate consecutive frame merges delays
  const lossless = encodeAnimatedWebp(
    [
      { image: f0, delay: 80 },
      { image: f1, delay: 50 },
      { image: f1, delay: 70 },
      { image: f2, delay: 90 },
    ],
    { loop: 0 },
  );
  assert.equal(isAnimatedWebp(lossless), true);
  assert.equal(probeImage(lossless).animated, true);
  const dec = decodeAnimatedWebp(lossless);
  assert.equal(dec.frames.length, 3);
  assert.deepEqual(dec.delays, [80, 120, 90]);
  assert.equal(dec.loop, 0);
  assert.deepEqual(dec.frames[0]?.data, f0.data);
  assert.deepEqual(dec.frames[1]?.data, f1.data);
  assert.deepEqual(dec.frames[2]?.data, f2.data);

  // decodeImage returns frame 1 and marks animated: true
  const firstOnly = decodeImage(lossless);
  assert.equal(firstOnly.format, "webp");
  assert.equal(firstOnly.animated, true);
  assert.deepEqual(firstOnly.image.data, f0.data);

  // Lossy animated WebP
  const lossy = encodeAnimatedWebp(
    [
      { image: f0, delay: 100 },
      { image: f2, delay: 100 },
    ],
    { loop: 3, quality: "balanced" },
  );
  const decLossy = decodeAnimatedWebp(lossy);
  assert.equal(decLossy.frames.length, 2);
  assert.equal(decLossy.loop, 3);

  // optimizeImage strips metadata from animated WebP and preserves animation
  const withIcc = encodeAnimatedWebp(
    [
      { image: f0, delay: 80 },
      { image: f1, delay: 80 },
    ],
    {
      loop: 0,
      metadata: {
        icc: new Uint8Array([1, 2, 3, 4]),
        xmp: new TextEncoder().encode("<xmp/>"),
      },
    },
  );
  const opt = optimizeImage(withIcc);
  assert.equal(opt.format, "webp");
  assert.equal(opt.animated, true);
  assert.equal(opt.changed, true);
  const optMeta = readImageMetadata(opt.bytes);
  assert.deepEqual(optMeta.icc, new Uint8Array([1, 2, 3, 4]));
  assert.equal(optMeta.xmp, undefined);
});

test("transformImage smartly routes photos to lossy VP8 and graphics to lossless VP8L under format: webp", () => {
  const photo = makePhoto(160, 120, false);
  const jpg = encodeJpeg(photo, { quality: 85 });
  const webpPhoto = transformImage(jpg, { format: "webp", quality: "balanced" });
  assert.equal(webpPhoto.format, "webp");
  assert.equal(webpPhoto.animated, false);
  // Lossy VP8 should be far smaller than lossless VP8L on a photo
  const losslessSize = encodeWebp(decodeJpeg(jpg)).length;
  assert.ok(
    webpPhoto.bytes.length < losslessSize / 2,
    `expected lossy VP8 (${webpPhoto.bytes.length}) << lossless VP8L (${losslessSize})`,
  );

  // Graphics/UI PNG stays crisp lossless VP8L under format: "webp"
  const gfx = makeGraphic(64, 48, true);
  const png = encodePng(gfx);
  const webpGfx = transformImage(png, { format: "webp" });
  assert.equal(webpGfx.format, "webp");
  assert.deepEqual(decodeWebp(webpGfx.bytes).data, gfx.data);
});

test("transformImage supports Accept header negotiation for WebP", () => {
  const jpg = encodeJpeg(makePhoto(64, 48), { quality: 80 });
  const withWebp = transformImage(jpg, {
    accept: "image/avif,image/webp,image/apng,image/*;q=0.8",
  });
  assert.equal(withWebp.format, "webp");

  const rejectedWebp = transformImage(jpg, {
    accept: "image/webp;q=0, image/jpeg;q=0.9",
  });
  assert.equal(rejectedWebp.format, "jpeg");

  // Explicit format overrides accept header
  const explicitPng = transformImage(jpg, {
    format: "png",
    accept: "image/webp",
  });
  assert.equal(explicitPng.format, "png");
});

test("transformImage supports single width/height, crop, fit: pad + background, rotate, and flip", () => {
  const img = makeGraphic(80, 40, true);
  const png = encodePng(img);

  // Single width scales height proportionally
  const byW = transformImage(png, { width: 40, format: "png" });
  assert.equal(byW.width, 40);
  assert.equal(byW.height, 20);

  // Single height scales width proportionally
  const byH = transformImage(png, { height: 20, format: "png" });
  assert.equal(byH.width, 40);
  assert.equal(byH.height, 20);

  // Explicit crop before resize
  const cropped = transformImage(png, {
    crop: { x: 10, y: 5, width: 40, height: 20 },
    width: 20,
    format: "png",
  });
  assert.equal(cropped.width, 20);
  assert.equal(cropped.height, 10);

  // fit: "pad" letterboxes to exact target box with custom background
  const padded = transformImage(png, {
    width: 40,
    height: 40,
    fit: "pad",
    background: [12, 34, 56, 255],
    format: "png",
  });
  assert.equal(padded.width, 40);
  assert.equal(padded.height, 40);
  const decPad = decodePng(padded.bytes);
  // Top-left corner (0, 0) is inside the letterbox padding
  assert.deepEqual([...decPad.data.subarray(0, 4)], [12, 34, 56, 255]);

  // JPEG alpha flattening uses custom background
  const flatJpg = transformImage(png, {
    format: "jpeg",
    background: [255, 0, 0],
    quality: "high",
  });
  const decFlat = decodeJpeg(flatJpg.bytes);
  // Corner (0, 0) was transparent in makeGraphic -> flattened onto red
  assert.ok((decFlat.data[0] ?? 0) > 230 && (decFlat.data[1] ?? 255) < 25);

  // Rotate 90° CW + flip H on asymmetric 4×6 grid
  const grid = makeAsymmetricGrid();
  const gridPng = encodePng(grid);
  const rot90 = transformImage(gridPng, { rotate: 90, format: "png" });
  assert.equal(rot90.width, 6);
  assert.equal(rot90.height, 4);
  const decRot90 = decodePng(rot90.bytes);
  // Original top-left (0, 0) = [0, 0, 0] moves to top-right (5, 0) after 90° CW
  assert.deepEqual([...decRot90.data.subarray(5 * 4, 5 * 4 + 3)], [0, 0, 0]);

  // Rotating 90° four times returns to original pixels
  let cur = gridPng;
  for (let i = 0; i < 4; i++) {
    cur = transformImage(cur, { rotate: 90, format: "png" }).bytes;
  }
  assert.deepEqual(decodePng(cur).data, grid.data);

  // Flipping H twice returns to original pixels
  const flipOnce = transformImage(gridPng, { flip: "h", format: "png" }).bytes;
  const flipTwice = transformImage(flipOnce, { flip: "h", format: "png" }).bytes;
  assert.deepEqual(decodePng(flipTwice).data, grid.data);
});

test("transformImage converts animations across GIF, APNG, and Animated WebP and collapses with anim: false", () => {
  const frames = makeAnimationFrames(32, 24, 3);
  const gif = encodeGif(
    frames.map((f) => ({ ...f, delay: 80 })),
    { loop: 0 },
  );
  const apng = encodeApng(
    frames.map((image) => ({ image, delay: 80 })),
    { loop: 0 },
  );

  // GIF -> Animated WebP
  const gifToWebp = transformImage(gif, { format: "webp" });
  assert.equal(gifToWebp.format, "webp");
  assert.equal(gifToWebp.animated, true);
  assert.equal(sniffImageFormat(gifToWebp.bytes), "webp");
  assert.equal(decodeAnimatedWebp(gifToWebp.bytes).frames.length, 3);

  // APNG -> Animated WebP -> GIF -> APNG round-trip
  const apngToWebp = transformImage(apng, { format: "webp", width: 24 });
  assert.equal(apngToWebp.format, "webp");
  assert.equal(apngToWebp.animated, true);
  assert.equal(apngToWebp.width, 24);
  assert.equal(decodeAnimatedWebp(apngToWebp.bytes).frames.length, 3);

  const webpToGif = transformImage(apngToWebp.bytes, { format: "gif" });
  assert.equal(webpToGif.format, "gif");
  assert.equal(webpToGif.animated, true);
  assert.equal(decodeGif(webpToGif.bytes).frames.length, 3);

  const webpToApng = transformImage(apngToWebp.bytes, { format: "png" });
  assert.equal(webpToApng.format, "png");
  assert.equal(webpToApng.animated, true);
  assert.equal(decodeApng(webpToApng.bytes).frames.length, 3);

  // anim: false collapses GIF, APNG, and Animated WebP to frame 1
  for (const input of [gif, apng, gifToWebp.bytes]) {
    const collapsed = transformImage(input, { format: "webp", anim: false });
    assert.equal(collapsed.format, "webp");
    assert.equal(collapsed.animated, false);
    assert.equal(isAnimatedWebp(collapsed.bytes), false);
  }

  // shrinkImage keeps animated WebP animated and enforces maxBytes
  const shrunkAnim = shrinkImage(gifToWebp.bytes, { maxSide: 24, maxBytes: 50_000 });
  assert.equal(shrunkAnim.format, "webp");
  assert.equal(shrunkAnim.animated, true);
  assert.equal(shrunkAnim.width, 24);
});

test("transformImage honors explicit quality on same-format JPEG/WebP and supports upscale", () => {
  const photo = makePhoto(160, 120, false);

  // Explicit quality on JPEG re-encodes instead of taking lossless passthrough
  const hiJpg = encodeJpeg(photo, { quality: 95 });
  const loJpg = transformImage(hiJpg, { quality: "small" });
  assert.equal(loJpg.format, "jpeg");
  assert.equal(loJpg.lossless, false);
  assert.ok(
    loJpg.bytes.length < hiJpg.length / 2,
    "explicit quality: small should shrink q95 JPEG",
  );

  // Explicit quality on lossy WebP re-encodes instead of passthrough
  const hiWebp = encodeWebp(photo, { quality: 95 });
  const loWebp = transformImage(hiWebp, { format: "webp", quality: 40 });
  assert.equal(loWebp.format, "webp");
  assert.equal(loWebp.lossless, false);
  assert.ok(
    loWebp.bytes.length < hiWebp.length / 2,
    "explicit quality: 40 should shrink q95 lossy WebP",
  );

  // upscale: true enlarges small images; default false does not
  const smallPng = encodePng(makeGraphic(40, 20));
  const noUp = transformImage(smallPng, { width: 80, format: "png" });
  assert.equal(noUp.width, 40);
  assert.equal(noUp.height, 20);
  const up = transformImage(smallPng, { width: 80, upscale: true, format: "png" });
  assert.equal(up.width, 80);
  assert.equal(up.height, 40);
});

test("decodeJpeg supports 3/8, 5/8, and 3/4 DCT scales on baseline and progressive, and names JPEG XL", () => {
  const photo = makePhoto(128, 96, false);
  for (const progressive of [false, true]) {
    const jpg = encodeJpeg(photo, { quality: 90, progressive });
    for (const [scale, w, h] of [
      ["3/4", 96, 72],
      ["5/8", 80, 60],
      ["3/8", 48, 36],
    ] as const) {
      const dec = decodeJpeg(jpg, { scale });
      assert.equal(dec.width, w, `${progressive ? "prog" : "base"} ${scale} width`);
      assert.equal(dec.height, h, `${progressive ? "prog" : "base"} ${scale} height`);
    }
  }

  // Raw JPEG XL codestream (FF 0A) and ISOBMFF container (00 00 00 0C 'JXL ')
  assert.throws(
    () => probeImage(new Uint8Array([0xff, 0x0a, 0x00, 0x00])),
    /JPEG XL is not supported/,
  );
  assert.throws(
    () =>
      probeImage(
        new Uint8Array([0x00, 0x00, 0x00, 0x0c, 0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a]),
      ),
    /JPEG XL is not supported/,
  );
});
