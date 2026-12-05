import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createPixelBuffer,
  decodeBmp,
  decodeIco,
  decodeImage,
  encodeJpeg,
  encodePng,
  optimizeImage,
  probeImage,
  readImageMetadata,
  shrinkImage,
  sniffImageFormat,
} from "../dist/index.js";
import * as gifEntry from "../dist/gif.js";
import * as jpegEntry from "../dist/jpeg.js";
import * as pngEntry from "../dist/png.js";
import * as resizeEntry from "../dist/resize.js";
import * as webpEntry from "../dist/webp.js";

test("createPixelBuffer allocates packed RGBA", () => {
  const buf = createPixelBuffer(2, 3);
  assert.equal(buf.width, 2);
  assert.equal(buf.height, 3);
  assert.equal(buf.data.length, 2 * 3 * 4);
  assert.ok(buf.data.every((b) => b === 0));
});

test("createPixelBuffer rejects non-positive sizes", () => {
  assert.throws(() => createPixelBuffer(0, 1), RangeError);
  assert.throws(() => createPixelBuffer(1, 0), RangeError);
  assert.throws(() => createPixelBuffer(-1, 1), RangeError);
  assert.throws(() => createPixelBuffer(1.5, 1), RangeError);
});

test("encode presets are accepted", () => {
  const buf = createPixelBuffer(2, 2);
  buf.data.fill(255);
  const png = encodePng(buf);
  const jpg = encodeJpeg(buf, { quality: "balanced" });
  assert.ok(png.length > 8);
  assert.ok(jpg.length > 2);
});

function assertExports(mod: object, names: readonly string[], label: string): void {
  for (const name of names) {
    assert.equal(typeof Reflect.get(mod, name), "function", `${label} exports ${name}`);
  }
}

test("png subpath exports the PNG codec surface", () => {
  assertExports(
    pngEntry,
    [
      "createPixelBuffer",
      "decodePng",
      "encodePng",
      "quantizeToPalette",
      "readImageMetadata",
      "withExifOrientation",
      "exifOrientation",
      "decodeApng",
      "encodeApng",
      "isAnimatedPng",
    ],
    "png",
  );
});

test("jpeg subpath exports the JPEG codec surface", () => {
  assertExports(
    jpegEntry,
    [
      "createPixelBuffer",
      "decodeJpeg",
      "encodeJpeg",
      "readImageMetadata",
      "withExifOrientation",
      "exifOrientation",
      "transcodeJpeg",
    ],
    "jpeg",
  );
});

test("gif subpath exports the GIF codec surface", () => {
  assertExports(gifEntry, ["createPixelBuffer", "decodeGif", "encodeGif", "optimizeGif"], "gif");
});

test("webp subpath exports the WebP codec surface", () => {
  assertExports(
    webpEntry,
    [
      "createPixelBuffer",
      "decodeWebp",
      "encodeWebp",
      "readImageMetadata",
      "withExifOrientation",
      "exifOrientation",
    ],
    "webp",
  );
});

test("resize subpath exports fitSize and resize", () => {
  assertExports(resizeEntry, ["createPixelBuffer", "fitSize", "resize"], "resize");
});

test("root entry exports product helpers", () => {
  assert.equal(typeof sniffImageFormat, "function");
  assert.equal(typeof probeImage, "function");
  assert.equal(typeof decodeImage, "function");
  assert.equal(typeof decodeBmp, "function");
  assert.equal(typeof decodeIco, "function");
  assert.equal(typeof optimizeImage, "function");
  assert.equal(typeof shrinkImage, "function");
});

test("readImageMetadata accepts { maxPixels } consistently across root and all subpaths", () => {
  const buf = createPixelBuffer(16, 16); // 256 px
  buf.data.fill(200);
  const png = pngEntry.encodePng(buf);
  const jpg = jpegEntry.encodeJpeg(buf);
  const webp = webpEntry.encodeWebp(buf);

  assert.deepEqual(readImageMetadata(png, { maxPixels: 1000 }), {});
  assert.deepEqual(pngEntry.readImageMetadata(png, { maxPixels: 1000 }), {});
  assert.throws(() => readImageMetadata(png, { maxPixels: 100 }), /maxPixels/);
  assert.throws(() => pngEntry.readImageMetadata(png, { maxPixels: 100 }), /maxPixels/);

  assert.deepEqual(readImageMetadata(jpg, { maxPixels: 1000 }), {});
  assert.deepEqual(jpegEntry.readImageMetadata(jpg, { maxPixels: 1000 }), {});
  assert.throws(() => readImageMetadata(jpg, { maxPixels: 100 }), /maxPixels/);
  assert.throws(() => jpegEntry.readImageMetadata(jpg, { maxPixels: 100 }), /maxPixels/);

  assert.deepEqual(readImageMetadata(webp, { maxPixels: 1000 }), {});
  assert.deepEqual(webpEntry.readImageMetadata(webp, { maxPixels: 1000 }), {});
  assert.throws(() => readImageMetadata(webp, { maxPixels: 100 }), /maxPixels/);
  assert.throws(() => webpEntry.readImageMetadata(webp, { maxPixels: 100 }), /maxPixels/);
});
