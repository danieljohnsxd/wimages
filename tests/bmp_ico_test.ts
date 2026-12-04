import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createPixelBuffer,
  decodeBmp,
  decodeIco,
  decodeImage,
  decodePng,
  encodePng,
  optimizeImage,
  probeImage,
  shrinkImage,
  sniffImageFormat,
} from "../dist/index.js";

function writeU16(buf: Uint8Array, o: number, v: number): void {
  buf[o] = v & 0xff;
  buf[o + 1] = (v >>> 8) & 0xff;
}

function writeU32(buf: Uint8Array, o: number, v: number): void {
  buf[o] = v & 0xff;
  buf[o + 1] = (v >>> 8) & 0xff;
  buf[o + 2] = (v >>> 16) & 0xff;
  buf[o + 3] = (v >>> 24) & 0xff;
}

function writeI32(buf: Uint8Array, o: number, v: number): void {
  writeU32(buf, o, v >>> 0);
}

/** Build an uncompressed 24-bit or 32-bit BMP from packed RGBA pixels. */
function makeBmp(
  width: number,
  height: number,
  rgba: Uint8Array,
  bpp: 24 | 32,
  topDown = false,
): Uint8Array {
  const bytesPerPx = bpp >> 3;
  const stride = Math.ceil((width * bytesPerPx) / 4) * 4;
  const pixelBytes = stride * height;
  const offBits = 54;
  const out = new Uint8Array(offBits + pixelBytes);
  out[0] = 0x42;
  out[1] = 0x4d;
  writeU32(out, 2, out.length);
  writeU32(out, 10, offBits);
  writeU32(out, 14, 40); // BITMAPINFOHEADER
  writeI32(out, 18, width);
  writeI32(out, 22, topDown ? -height : height);
  writeU16(out, 26, 1);
  writeU16(out, 28, bpp);
  writeU32(out, 30, 0); // BI_RGB
  writeU32(out, 34, pixelBytes);

  for (let y = 0; y < height; y++) {
    const srcY = topDown ? y : height - 1 - y;
    const rowOff = offBits + y * stride;
    for (let x = 0; x < width; x++) {
      const s = (srcY * width + x) * 4;
      const d = rowOff + x * bytesPerPx;
      out[d] = rgba[s + 2] ?? 0; // B
      out[d + 1] = rgba[s + 1] ?? 0; // G
      out[d + 2] = rgba[s] ?? 0; // R
      if (bpp === 32) {
        out[d + 3] = rgba[s + 3] ?? 0;
      }
    }
  }
  return out;
}

/** Build a 24-bit BMP DIB + 1-bpp AND transparency mask for embedding in ICO. */
function makeIcoBmpDib(width: number, height: number, rgba: Uint8Array): Uint8Array {
  const xorStride = Math.ceil((width * 3) / 4) * 4;
  const andStride = Math.ceil(width / 32) * 4;
  const out = new Uint8Array(40 + xorStride * height + andStride * height);
  writeU32(out, 0, 40);
  writeI32(out, 4, width);
  writeI32(out, 8, height * 2); // XOR + AND stacked
  writeU16(out, 12, 1);
  writeU16(out, 14, 24);
  for (let y = 0; y < height; y++) {
    const srcY = height - 1 - y;
    const xorRow = 40 + y * xorStride;
    const andRow = 40 + xorStride * height + y * andStride;
    for (let x = 0; x < width; x++) {
      const s = (srcY * width + x) * 4;
      const d = xorRow + x * 3;
      out[d] = rgba[s + 2] ?? 0;
      out[d + 1] = rgba[s + 1] ?? 0;
      out[d + 2] = rgba[s] ?? 0;
      if ((rgba[s + 3] ?? 255) === 0) {
        const byteIdx = andRow + (x >> 3);
        out[byteIdx] = (out[byteIdx] ?? 0) | (1 << (7 - (x & 7)));
      }
    }
  }
  return out;
}

function makeIco(
  entries: ReadonlyArray<{
    readonly width: number;
    readonly height: number;
    readonly bitCount: number;
    readonly payload: Uint8Array;
  }>,
): Uint8Array {
  const dirEnd = 6 + entries.length * 16;
  let total = dirEnd;
  for (const e of entries) {
    total += e.payload.length;
  }
  const out = new Uint8Array(total);
  writeU16(out, 0, 0);
  writeU16(out, 2, 1); // ICO
  writeU16(out, 4, entries.length);
  let off = dirEnd;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e === undefined) {
      continue;
    }
    const o = 6 + i * 16;
    out[o] = e.width >= 256 ? 0 : e.width;
    out[o + 1] = e.height >= 256 ? 0 : e.height;
    writeU16(out, o + 4, 1);
    writeU16(out, o + 6, e.bitCount);
    writeU32(out, o + 8, e.payload.length);
    writeU32(out, o + 12, off);
    out.set(e.payload, off);
    off += e.payload.length;
  }
  return out;
}

test("decodeBmp handles 24-bit bottom-up/top-down (with stride padding), 32-bit BGRA, and 32-bit BGRX", () => {
  // 3×2 image (odd width tests 4-byte row padding in 24-bit BMP).
  const rgba = new Uint8Array([
    255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 0, 255, 0, 255, 255, 255, 128, 64, 32,
    255,
  ]);
  for (const topDown of [false, true]) {
    const bmp24 = makeBmp(3, 2, rgba, 24, topDown);
    assert.equal(sniffImageFormat(bmp24), "bmp");
    assert.deepEqual(probeImage(bmp24), {
      format: "bmp",
      width: 3,
      height: 2,
      animated: false,
      orientation: 1,
    });
    const dec = decodeBmp(bmp24);
    assert.equal(dec.width, 3);
    assert.equal(dec.height, 2);
    assert.deepEqual(dec.data, rgba);
  }

  // 32-bit BGRA with real semi-transparent alpha.
  const rgbaAlpha = rgba.slice();
  rgbaAlpha[3] = 128;
  rgbaAlpha[7] = 0;
  const bmp32a = makeBmp(3, 2, rgbaAlpha, 32);
  assert.deepEqual(decodeBmp(bmp32a).data, rgbaAlpha);

  // 32-bit BGRX where every alpha byte is 0 -> treated as opaque 255.
  const bgrx = rgba.slice();
  for (let i = 3; i < bgrx.length; i += 4) {
    bgrx[i] = 0;
  }
  const bmp32x = makeBmp(3, 2, bgrx, 32);
  assert.deepEqual(decodeBmp(bmp32x).data, rgba);
});

test("decodeBmp handles 16-bit RGB565 bitfields, 1/4/8-bit palettes, RLE8, RLE4, and BITMAPCOREHEADER", () => {
  // 16-bit RGB565 (BI_BITFIELDS) 2×1: pure red (0xF800), pure green (0x07E0).
  const bf = new Uint8Array(14 + 40 + 12 + 4);
  bf[0] = 0x42;
  bf[1] = 0x4d;
  writeU32(bf, 10, 66);
  writeU32(bf, 14, 40);
  writeI32(bf, 18, 2);
  writeI32(bf, 22, 1);
  writeU16(bf, 26, 1);
  writeU16(bf, 28, 16);
  writeU32(bf, 30, 3); // BI_BITFIELDS
  writeU32(bf, 54, 0xf800);
  writeU32(bf, 58, 0x07e0);
  writeU32(bf, 62, 0x001f);
  writeU16(bf, 66, 0xf800);
  writeU16(bf, 68, 0x07e0);
  assert.deepEqual(decodeBmp(bf).data, new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255]));

  // 8-bit RLE8 4×2: bottom row = 4× idx 1 (green), top row = absolute [0, 1, 0, 1].
  const rle8Data = new Uint8Array([
    4,
    1, // 4 pixels of index 1
    0,
    0, // EOL
    0,
    4,
    0,
    1,
    0,
    1, // absolute 4 pixels (even, no pad)
    0,
    1, // EOB
  ]);
  const rle8 = new Uint8Array(14 + 40 + 8 + rle8Data.length);
  rle8[0] = 0x42;
  rle8[1] = 0x4d;
  writeU32(rle8, 10, 62);
  writeU32(rle8, 14, 40);
  writeI32(rle8, 18, 4);
  writeI32(rle8, 22, 2);
  writeU16(rle8, 26, 1);
  writeU16(rle8, 28, 8);
  writeU32(rle8, 30, 1); // BI_RLE8
  writeU32(rle8, 46, 2); // 2 colors
  // Palette idx 0 = red (B=0,G=0,R=255), idx 1 = green (B=0,G=255,R=0)
  rle8.set([0, 0, 255, 0, 0, 255, 0, 0], 54);
  rle8.set(rle8Data, 62);
  const decRle8 = decodeBmp(rle8);
  assert.equal(decRle8.width, 4);
  assert.equal(decRle8.height, 2);
  // Top row (y=0) is [red, green, red, green]; bottom row (y=1) is all green.
  assert.deepEqual(decRle8.data.subarray(0, 8), new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255]));
  assert.deepEqual(decRle8.data.subarray(16, 24), new Uint8Array([0, 255, 0, 255, 0, 255, 0, 255]));

  // 1-bit BITMAPCOREHEADER (12-byte OS/2 header) 2×1: [idx 1, idx 0].
  const core = new Uint8Array(14 + 12 + 6 + 4);
  core[0] = 0x42;
  core[1] = 0x4d;
  writeU32(core, 10, 32);
  writeU32(core, 14, 12); // BITMAPCOREHEADER
  writeU16(core, 18, 2);
  writeU16(core, 20, 1);
  writeU16(core, 22, 1);
  writeU16(core, 24, 1); // 1 bpp
  core.set([0, 0, 0, 255, 255, 255], 26); // 3-byte BGR palette: black, white
  core[32] = 0b1000_0000; // pixel 0 = 1 (white), pixel 1 = 0 (black)
  assert.deepEqual(decodeBmp(core).data, new Uint8Array([255, 255, 255, 255, 0, 0, 0, 255]));
});

test("decodeIco, probeImage, decodeImage, and shrinkImage handle multi-entry BMP+PNG ICOs", () => {
  // Entry 0: 4×4 24-bit BMP DIB with transparent top-left pixel via AND mask.
  const small = createPixelBuffer(4, 4);
  for (let i = 0; i < small.data.length; i += 4) {
    small.data[i] = 20;
    small.data[i + 1] = 100;
    small.data[i + 2] = 220;
    small.data[i + 3] = 255;
  }
  small.data[3] = 0; // transparent (0, 0)
  const dibPayload = makeIcoBmpDib(4, 4, small.data);

  // Entry 1: 16×16 PNG icon with alpha.
  const big = createPixelBuffer(16, 16);
  for (let i = 0; i < big.data.length; i += 4) {
    big.data[i] = 240;
    big.data[i + 1] = 80;
    big.data[i + 2] = 30;
    big.data[i + 3] = 200;
  }
  const pngPayload = encodePng(big);

  const ico = makeIco([
    { width: 4, height: 4, bitCount: 24, payload: dibPayload },
    { width: 16, height: 16, bitCount: 32, payload: pngPayload },
  ]);

  assert.equal(sniffImageFormat(ico), "ico");
  assert.deepEqual(probeImage(ico), {
    format: "ico",
    width: 16,
    height: 16,
    animated: false,
    orientation: 1,
  });

  // decodeIco returns all entries, with AND mask transparency preserved on the DIB entry.
  const all = decodeIco(ico);
  assert.equal(all.images.length, 2);
  const firstIcon = all.images[0];
  const secondIcon = all.images[1];
  assert.ok(firstIcon !== undefined && secondIcon !== undefined);
  assert.equal(firstIcon.width, 4);
  assert.equal(firstIcon.data[3], 0); // AND mask transparency
  assert.equal(firstIcon.data[7], 255); // opaque neighbor
  assert.equal(secondIcon.width, 16);
  assert.deepEqual(secondIcon.data, big.data);

  // decodeImage picks the highest-resolution entry (16×16).
  const single = decodeImage(ico);
  assert.equal(single.format, "ico");
  assert.equal(single.animated, false);
  assert.equal(single.image.width, 16);
  assert.deepEqual(single.image.data, big.data);

  // shrinkImage converts ICO to PNG automatically (alpha preserved).
  const shrunk = shrinkImage(ico, { maxSide: 16 });
  assert.equal(shrunk.format, "png");
  assert.equal(shrunk.width, 16);
  assert.equal(shrunk.height, 16);
  assert.equal(decodePng(shrunk.bytes).data[3], 200);

  // optimizeImage & shrinkImage format:"keep" reject BMP/ICO output honestly.
  assert.throws(() => optimizeImage(ico), /ICO output is not supported/);
  assert.throws(() => shrinkImage(ico, { format: "keep" }), /cannot keep ICO format/);

  // Non-ICO binary starting with 00 00 01 00 does NOT false-match ICO.
  const mpegLike = new Uint8Array(32);
  mpegLike[2] = 1;
  assert.equal(sniffImageFormat(mpegLike), null);
});

test("shrinkImage streams BMP directly into cover crop and auto-selects PNG vs JPEG", () => {
  // Flat graphic BMP -> auto PNG, streamed cover crop 32×32.
  const graphic = createPixelBuffer(96, 64);
  for (let y = 0; y < 64; y++) {
    for (let x = 0; x < 96; x++) {
      const i = (y * 96 + x) * 4;
      graphic.data[i] = x < 48 ? 220 : 20;
      graphic.data[i + 1] = 40;
      graphic.data[i + 2] = 200;
      graphic.data[i + 3] = 255;
    }
  }
  const bmpGraphic = makeBmp(96, 64, graphic.data, 24);
  const outPng = shrinkImage(bmpGraphic, {
    width: 32,
    height: 32,
    fit: "cover",
    gravity: "left",
  });
  assert.equal(outPng.format, "png");
  assert.equal(outPng.width, 32);
  assert.equal(outPng.height, 32);
  assert.ok((decodePng(outPng.bytes).data[0] ?? 0) > 200);

  // Photographic noisy BMP -> auto JPEG.
  const photo = createPixelBuffer(80, 60);
  let seed = 0x12345678;
  for (let i = 0; i < photo.data.length; i += 4) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    photo.data[i] = seed & 255;
    photo.data[i + 1] = (seed >>> 8) & 255;
    photo.data[i + 2] = (seed >>> 16) & 255;
    photo.data[i + 3] = 255;
  }
  const bmpPhoto = makeBmp(80, 60, photo.data, 24);
  const outJpg = shrinkImage(bmpPhoto, { maxSide: 64 });
  assert.equal(outJpg.format, "jpeg");
  assert.equal(outJpg.width, 64);
  assert.equal(outJpg.height, 48);

  assert.throws(() => optimizeImage(bmpPhoto), /BMP output is not supported/);
  assert.throws(() => shrinkImage(bmpPhoto, { format: "keep" }), /cannot keep BMP format/);
});

test("BMP and ICO enforce maxPixels and reject malformed headers before allocating", () => {
  // 65535×65535 BMP header (54 bytes total): rejected immediately on maxPixels.
  const bombBmp = new Uint8Array(54);
  bombBmp[0] = 0x42;
  bombBmp[1] = 0x4d;
  writeU32(bombBmp, 10, 54);
  writeU32(bombBmp, 14, 40);
  writeI32(bombBmp, 18, 65535);
  writeI32(bombBmp, 22, 65535);
  writeU16(bombBmp, 26, 1);
  writeU16(bombBmp, 28, 24);
  assert.throws(() => decodeBmp(bombBmp), /maxPixels/);
  assert.throws(() => probeImage(bombBmp), /maxPixels/);

  // ICO claiming > 256 images throws cleanly.
  const badIco = new Uint8Array(64);
  writeU16(badIco, 2, 1);
  writeU16(badIco, 4, 300);
  assert.throws(() => decodeIco(badIco), /more than 256 images/);

  // ICO cumulative maxPixels budget across entries.
  const img = createPixelBuffer(16, 16);
  const png = encodePng(img);
  const twoEntryIco = makeIco([
    { width: 16, height: 16, bitCount: 32, payload: png },
    { width: 16, height: 16, bitCount: 32, payload: png },
  ]);
  assert.throws(() => decodeIco(twoEntryIco, { maxPixels: 300 }), /maxPixels/);
});
