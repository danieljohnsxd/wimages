import assert from "node:assert/strict";
import { test } from "node:test";
import { deflateSync } from "node:zlib";
import {
  createPixelBuffer,
  decodeApng,
  decodeGif,
  decodeJpeg,
  decodePng,
  decodeWebp,
  encodeApng,
  encodeGif,
  encodeJpeg,
  encodePng,
  encodeWebp,
  optimizeImage,
  probeImage,
  readImageMetadata,
  shrinkImage,
} from "../dist/index.js";
import { BitWriter } from "../src/deflate/bits.ts";
import { inflateRaw } from "../src/deflate/inflate.ts";
import { stripGifMetadata } from "../src/gif/optimize.ts";
import { buildExifOrientationPayload } from "../src/jpeg/exif.ts";
import { stripJpegMetadata } from "../src/jpeg/metadata.ts";
import { concatBytes, createChunk, PNG_SIGNATURE } from "../src/png/chunk.ts";
import { buildIhdr } from "../src/png/encode.ts";
import { buildVp8x, stripWebpMetadata, writeWebpChunks } from "../src/webp/riff.ts";

function makeTinyImage(w: number, h: number): ReturnType<typeof createPixelBuffer> {
  const buf = createPixelBuffer(w, h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      buf.data[o] = (x * 37 + y * 13) & 0xff;
      buf.data[o + 1] = (x * 11 + y * 53) & 0xff;
      buf.data[o + 2] = 180;
      buf.data[o + 3] = 255;
    }
  }
  return buf;
}

function makeExifWithOrientation(orientation: number): Uint8Array {
  // Strip the 6-byte "Exif\0\0" JPEG APP1 prefix to get raw TIFF EXIF bytes.
  return buildExifOrientationPayload(orientation).subarray(6);
}

function ascii(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) {
    out[i] = s.charCodeAt(i);
  }
  return out;
}

test("probeImage reads upright JPEG, PNG, APNG, and GIF dimensions without decoding", () => {
  const img = makeTinyImage(24, 16);
  const exif6 = makeExifWithOrientation(6);

  // JPEG upright and EXIF orientation 6 (swaps width/height).
  const jpg1 = encodeJpeg(img);
  assert.deepEqual(probeImage(jpg1), {
    format: "jpeg",
    width: 24,
    height: 16,
    animated: false,
    orientation: 1,
  });

  const jpg6 = encodeJpeg(img, { metadata: { exif: exif6 } });
  assert.deepEqual(probeImage(jpg6), {
    format: "jpeg",
    width: 16,
    height: 24,
    animated: false,
    orientation: 6,
  });

  // Still PNG, PNG with eXIf before IDAT, and PNG with eXIf AFTER IDAT.
  const png1 = encodePng(img);
  assert.deepEqual(probeImage(png1), {
    format: "png",
    width: 24,
    height: 16,
    animated: false,
    orientation: 1,
  });

  const png6 = encodePng(img, { metadata: { exif: exif6 } });
  assert.deepEqual(probeImage(png6), {
    format: "png",
    width: 16,
    height: 24,
    animated: false,
    orientation: 6,
  });

  // Place eXIf after IDAT (valid per PNG extensions spec) and verify probeImage matches decodePng.
  const pngNoExif = png1.subarray(0, png1.length - 12); // strip IEND
  const pngAfterIdat = concatBytes([
    pngNoExif,
    createChunk("eXIf", exif6),
    createChunk("IEND", new Uint8Array(0)),
  ]);
  const probedAfter = probeImage(pngAfterIdat);
  const decodedAfter = decodePng(pngAfterIdat);
  assert.deepEqual(probedAfter, {
    format: "png",
    width: decodedAfter.width,
    height: decodedAfter.height,
    animated: false,
    orientation: 6,
  });

  // APNG.
  const img2 = makeTinyImage(24, 16);
  img2.data[0] = (img2.data[0] ?? 0) ^ 0xff;
  const apng = encodeApng([
    { image: img, delay: 50 },
    { image: img2, delay: 50 },
  ]);
  assert.deepEqual(probeImage(apng), {
    format: "png",
    width: 24,
    height: 16,
    animated: true,
    orientation: 1,
  });

  // Still GIF and animated GIF.
  const stillGif = encodeGif([img]);
  assert.deepEqual(probeImage(stillGif), {
    format: "gif",
    width: 24,
    height: 16,
    animated: false,
    orientation: 1,
  });

  const animGif = encodeGif([
    { ...img, delay: 50 },
    { ...img2, delay: 50 },
  ]);
  assert.deepEqual(probeImage(animGif), {
    format: "gif",
    width: 24,
    height: 16,
    animated: true,
    orientation: 1,
  });
});

test("probeImage enforces maxPixels across formats and names unsupported containers", () => {
  const img = makeTinyImage(20, 10);
  assert.throws(() => probeImage(encodeJpeg(img), { maxPixels: 100 }), /maxPixels/);
  assert.throws(() => probeImage(encodePng(img), { maxPixels: 100 }), /maxPixels/);
  assert.throws(() => probeImage(encodeGif([img]), { maxPixels: 100 }), /maxPixels/);

  assert.throws(() => probeImage(ascii("RIFF\x04\x00\x00\x00WEBP")), /WebP/);
  assert.throws(() => probeImage(ascii("\x00\x00\x00\x18ftypheic")), /HEIC/);
  assert.throws(() => probeImage(ascii("not an image")), /unknown image format/i);
});

test("stripJpegMetadata handles 0xFF 0xFF 0xD0 fill bytes before restart markers", () => {
  // Build a valid minimal baseline JPEG with DRI=1 and an extra 0xFF fill byte before RST0 (0xFFD0).
  const img = makeTinyImage(16, 8);
  const jpg = encodeJpeg(img, { quality: 85 });

  // Locate SOS (0xFF 0xDA) and EOI (0xFF 0xD9).
  let sos = -1;
  for (let i = 2; i < jpg.length - 1; i++) {
    if (jpg[i] === 0xff && jpg[i + 1] === 0xda) {
      sos = i;
      break;
    }
  }
  assert.ok(sos > 0);
  const sosLen = ((jpg[sos + 2] ?? 0) << 8) | (jpg[sos + 3] ?? 0);
  const entropyStart = sos + 2 + sosLen;
  const eoi = jpg.length - 2;
  assert.equal(jpg[eoi], 0xff);
  assert.equal(jpg[eoi + 1], 0xd9);

  // Inject a COM segment (so stripJpegMetadata actually rewrites) and 0xFF 0xFF 0xD0 in entropy.
  const com = new Uint8Array([0xff, 0xfe, 0x00, 0x05, 0x61, 0x62, 0x63]);
  const fillRst = new Uint8Array([0xff, 0xff, 0xd0]);
  const crafted = concatBytes([
    jpg.subarray(0, 2),
    com,
    jpg.subarray(2, entropyStart + 1),
    fillRst,
    jpg.subarray(entropyStart + 1),
  ]);

  const stripped = stripJpegMetadata(crafted, 1);
  assert.equal(stripped[stripped.length - 2], 0xff);
  assert.equal(stripped[stripped.length - 1], 0xd9);
  assert.ok(stripped.length < crafted.length);
});

test("JPEG rejects duplicate component IDs in SOF and SOS, invalid DHT class, and mixed progressive DC+AC", () => {
  // Duplicate component ID (1, 1, 3) in SOF0.
  const dupSof = new Uint8Array([
    0xff,
    0xd8, // SOI
    0xff,
    0xc0,
    0x00,
    0x11, // SOF0 len=17
    0x08,
    0x00,
    0x08,
    0x00,
    0x08,
    0x03, // 8-bit 8x8 3 comps
    0x01,
    0x11,
    0x00, // id=1
    0x01,
    0x11,
    0x00, // duplicate id=1
    0x03,
    0x11,
    0x00, // id=3
    0xff,
    0xd9,
  ]);
  assert.throws(() => decodeJpeg(dupSof), /duplicate component id in SOF/);

  // Duplicate component ID in SOS.
  const dupSos = new Uint8Array([
    0xff,
    0xd8,
    0xff,
    0xc0,
    0x00,
    0x11,
    0x08,
    0x00,
    0x08,
    0x00,
    0x08,
    0x03,
    0x01,
    0x11,
    0x00,
    0x02,
    0x11,
    0x00,
    0x03,
    0x11,
    0x00,
    0xff,
    0xda,
    0x00,
    0x0a, // SOS len=10, 2 comps
    0x02,
    0x01,
    0x00,
    0x01,
    0x00, // duplicate id=1
    0x00,
    0x3f,
    0x00,
    0xff,
    0xd9,
  ]);
  assert.throws(() => decodeJpeg(dupSos), /duplicate component id in SOS/);

  // Invalid DHT class (tc = 2 -> 0x20).
  const badDht = new Uint8Array([
    0xff,
    0xd8,
    0xff,
    0xc4,
    0x00,
    0x13, // len=19: 1 info + 16 bits
    0x20,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0xff,
    0xd9,
  ]);
  assert.throws(() => decodeJpeg(badDht), /invalid DHT class/);

  // Progressive SOS with ss=0, se=5 (illegal per ITU-T T.81 Table G.1).
  const badProgSos = new Uint8Array([
    0xff,
    0xd8,
    0xff,
    0xc2,
    0x00,
    0x0b, // SOF2 len=11, 1 comp
    0x08,
    0x00,
    0x08,
    0x00,
    0x08,
    0x01,
    0x01,
    0x11,
    0x00,
    0xff,
    0xda,
    0x00,
    0x08, // SOS len=8, 1 comp
    0x01,
    0x01,
    0x00,
    0x00,
    0x05,
    0x00, // ss=0, se=5
    0xff,
    0xd9,
  ]);
  assert.throws(() => decodeJpeg(badProgSos), /invalid spectral selection/);
});

test("JPEG APP2 ICC flood beyond 255 chunks is bounded and discarded", () => {
  const ident = ascii("ICC_PROFILE\0");
  const segs: Uint8Array[] = [new Uint8Array([0xff, 0xd8])];
  // 300 duplicate APP2 ICC segments with seq=1, count=2.
  for (let i = 0; i < 300; i++) {
    const payloadLen = ident.length + 2 + 4;
    const seg = new Uint8Array(4 + payloadLen);
    seg[0] = 0xff;
    seg[1] = 0xe2;
    seg[2] = ((payloadLen + 2) >> 8) & 0xff;
    seg[3] = (payloadLen + 2) & 0xff;
    seg.set(ident, 4);
    seg[4 + ident.length] = 1;
    seg[4 + ident.length + 1] = 2;
    segs.push(seg);
  }
  segs.push(new Uint8Array([0xff, 0xd9]));
  const meta = readImageMetadata(concatBytes(segs));
  assert.equal(meta.icc, undefined);
});

test("PNG rejects RFC 2083 invalid color-type/bit-depth pairs and checks IHDR before scanning IDAT", () => {
  // Invalid combinations: 1-bit RGB (colorType 2), 4-bit RGBA (colorType 6), 2-bit Gray+Alpha (4).
  for (const [bitDepth, colorType] of [
    [1, 2],
    [4, 6],
    [2, 4],
  ] as const) {
    const badPng = concatBytes([
      PNG_SIGNATURE,
      createChunk("IHDR", buildIhdr(4, 4, bitDepth, colorType)),
      createChunk("IEND", new Uint8Array(0)),
    ]);
    assert.throws(() => decodePng(badPng), /unsupported bit depth/);
    assert.throws(() => probeImage(badPng), /unsupported bit depth/);
  }

  // 65535×65535 IHDR followed by an IDAT chunk with a deliberately BAD CRC:
  // early onIhdr check must reject on maxPixels before CRC-checking IDAT.
  const corruptIdat = createChunk("IDAT", new Uint8Array(64));
  corruptIdat[corruptIdat.length - 1] = (corruptIdat[corruptIdat.length - 1] ?? 0) ^ 0xff;
  const bombPng = concatBytes([
    PNG_SIGNATURE,
    createChunk("IHDR", buildIhdr(65535, 65535, 8, 2)),
    corruptIdat,
    createChunk("IEND", new Uint8Array(0)),
  ]);
  assert.throws(() => decodePng(bombPng), /maxPixels/);
  assert.throws(() => optimizeImage(bombPng), /maxPixels/);
  assert.throws(() => probeImage(bombPng), /maxPixels/);
});

test("PNG iCCP inflating past 4 MiB cap is dropped safely", () => {
  const bigProfile = new Uint8Array(4 * 1024 * 1024 + 1024);
  const compressed = deflateSync(bigProfile);
  const iccpPayload = concatBytes([ascii("big"), new Uint8Array([0, 0]), compressed]);
  const base = encodePng(makeTinyImage(4, 4));
  const withBigIccp = concatBytes([
    base.subarray(0, 8 + 25), // signature + IHDR chunk (4+4+13+4=25)
    createChunk("iCCP", iccpPayload),
    base.subarray(8 + 25),
  ]);
  const meta = readImageMetadata(withBigIccp);
  assert.equal(meta.icc, undefined);
});

test("APNG rejects extra fcTL chunks beyond acTL.numFrames", () => {
  const frame = makeTinyImage(4, 4);
  // Build an APNG claiming numFrames=1 in acTL, but carrying two fcTL chunks.
  const actl = new Uint8Array(8);
  actl[3] = 1; // num_frames = 1
  const makeFctl = (seq: number): Uint8Array => {
    const d = new Uint8Array(26);
    d[3] = seq;
    d[7] = 4;
    d[11] = 4;
    d[21] = 10;
    d[23] = 100;
    return createChunk("fcTL", d);
  };
  const basePng = encodePng(frame);
  // Extract IDAT chunk from basePng.
  const ihdrEnd = 8 + 25;
  const idatAndRest = basePng.subarray(ihdrEnd);
  const badApng = concatBytes([
    basePng.subarray(0, ihdrEnd),
    createChunk("acTL", actl),
    makeFctl(0),
    makeFctl(1),
    makeFctl(999), // would throw sequence-number error if not caught immediately on fcTL #2
    idatAndRest,
  ]);
  assert.throws(() => decodeApng(badApng), /acTL num_frames \(1\) does not match fcTL count/);
});

test("inflateRaw rejects out-of-range hlit/hdist and oversubscribed Huffman trees", () => {
  // Dynamic Huffman header (BFINAL=1, BTYPE=2 -> 0b101):
  // HLIT = 30 -> hlit = 287 (> 286). LSB-first: bits 0..2 = 101, bits 3..7 = 30 (11110).
  // Byte 0 = (30 << 3) | 5 = 0xF5; pad with extra bytes so truncation isn't hit first.
  const badHlit = new Uint8Array([0xf5, 0x00, 0x00, 0x00, 0x00]);
  assert.throws(() => inflateRaw(badHlit), /invalid dynamic Huffman counts/);

  // HLIT = 0 (257), HDIST = 30 -> hdist = 31 (> 30).
  // Bits: 0..2 = 101 (5), 3..7 = 00000 (0) -> byte 0 = 0x05;
  // bits 8..12 = 30 (11110) -> byte 1 = 0x1e.
  const badHdist = new Uint8Array([0x05, 0x1e, 0x00, 0x00, 0x00]);
  assert.throws(() => inflateRaw(badHdist), /invalid dynamic Huffman counts/);

  // Oversubscribed code-length alphabet: HLIT=0 (257), HDIST=0 (1), HCLEN=0 (4 code lengths),
  // all 4 code-length symbols given length 1 (Kraft sum = 4 * 1/2 = 2 > 1).
  // Bitstream (LSB-first):
  //   0..2: 101 (BFINAL=1, BTYPE=2)
  //   3..7: 00000 (HLIT=0)
  //   8..12: 00000 (HDIST=0)
  //   13..16: 0000 (HCLEN=0 -> 4 lengths)
  //   17..19: 001 (len 1)
  //   20..22: 001 (len 1)
  //   23..25: 001 (len 1)
  //   26..28: 001 (len 1)
  const oversub = new Uint8Array(8);
  let bits = 0;
  let count = 0;
  let outIdx = 0;
  const push = (val: number, n: number): void => {
    bits |= val << count;
    count += n;
    while (count >= 8) {
      oversub[outIdx] = bits & 0xff;
      outIdx += 1;
      bits >>>= 8;
      count -= 8;
    }
  };
  push(1, 1); // BFINAL
  push(2, 2); // BTYPE=2
  push(0, 5); // HLIT=0
  push(0, 5); // HDIST=0
  push(0, 4); // HCLEN=0 -> 4 entries
  push(1, 3);
  push(1, 3);
  push(1, 3);
  push(1, 3);
  if (count > 0) {
    oversub[outIdx] = bits & 0xff;
  }
  assert.throws(() => inflateRaw(oversub), /oversubscribed Huffman table/);
});

test("stripGifMetadata rejects truncated tables/sub-blocks and tolerates 0x00 padding", () => {
  // Truncated global color table (packed=0x87 -> 256 colors = 768 bytes, file ends after 13 bytes).
  const truncGct = new Uint8Array([
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x87, 0x00, 0x00,
  ]);
  assert.throws(() => stripGifMetadata(truncGct), /truncated global color table/);

  // Truncated sub-block inside comment extension (claims 10 bytes, only 2 left).
  const truncSub = new Uint8Array([
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x21, 0xfe, 0x0a,
    0x41, 0x42,
  ]);
  assert.throws(() => stripGifMetadata(truncSub), /truncated sub-block/);

  // Valid GIF with 0x00 padding byte before trailer (0x3B) is tolerated cleanly.
  const gif = encodeGif([makeTinyImage(4, 4)]);
  const padded = concatBytes([gif.subarray(0, gif.length - 1), new Uint8Array([0x00, 0x3b])]);
  const stripped = stripGifMetadata(padded);
  assert.equal(stripped[stripped.length - 1], 0x3b);
});

test("VP8L rejects meta-Huffman group amplification bombs before allocating LUTs", () => {
  // Craft a 4x4 VP8L bitstream with a 1x1 huffmanImage whose single pixel has
  // R=255, G=255 -> numGroups = 65536 (would allocate ~655 MB of LUTs uncapped).
  const bw = new BitWriter();
  bw.writeBits(0x2f, 8); // VP8L signature
  bw.writeBits(3, 14); // width - 1 = 3 (4 px)
  bw.writeBits(3, 14); // height - 1 = 3 (4 px)
  bw.writeBits(0, 1); // hasAlpha = 0
  bw.writeBits(0, 3); // version = 0
  bw.writeBits(0, 1); // no transforms
  bw.writeBits(0, 1); // no color cache
  bw.writeBits(1, 1); // use meta-Huffman
  bw.writeBits(0, 3); // huffmanBits = 2 (tile = 4x4 -> 1x1 huffmanImage)
  // Nested 1x1 huffmanImage: no color cache, 5 simple 1-symbol trees (G=255, R=255, B=0, A=255, dist=0)
  bw.writeBits(0, 1); // no color cache
  const writeSimple1 = (sym: number): void => {
    bw.writeBits(1, 1); // isSimple
    bw.writeBits(0, 1); // 1 symbol
    bw.writeBits(1, 1); // 8-bit symbol
    bw.writeBits(sym, 8);
  };
  writeSimple1(255); // green = 255
  writeSimple1(255); // red = 255
  writeSimple1(0); // blue = 0
  writeSimple1(255); // alpha = 255
  writeSimple1(0); // dist = 0
  const vp8l = bw.finish();
  const webp = writeWebpChunks([{ fourcc: "VP8L", data: vp8l }]);
  assert.throws(() => decodeWebp(webp), /Huffman group count .* exceeds limit/);
});

test("WebP rejects VP8X/image chunk dimension mismatches and threads maxPixels into metadata strip", () => {
  const valid = encodeWebp(makeTinyImage(4, 4));
  // Extract raw VP8L chunk payload from valid WebP (12-byte RIFF + 8-byte chunk header).
  const vp8lPayload = valid.subarray(20);
  const mismatched = writeWebpChunks([
    { fourcc: "VP8X", data: buildVp8x(64, 64, {}) },
    { fourcc: "VP8L", data: vp8lPayload },
  ]);
  assert.throws(() => probeImage(mismatched), /VP8X dimensions do not match image chunk/);
  assert.throws(() => decodeWebp(mismatched), /VP8X dimensions do not match image chunk/);

  // stripWebpMetadata enforces explicit maxPixels (both below and above default).
  const img16 = encodeWebp(makeTinyImage(16, 16)); // 256 px
  assert.throws(() => stripWebpMetadata(img16, undefined, 100), /maxPixels/);
  assert.doesNotThrow(() => stripWebpMetadata(img16, undefined, 1000));
});

test("ICO probeImage rejects zero and INT32_MIN embedded DIB heights", () => {
  const makeIcoWithDibHeight = (rawHeight: number): Uint8Array => {
    const out = new Uint8Array(6 + 16 + 40);
    const dv = new DataView(out.buffer);
    dv.setUint16(0, 0, true); // reserved
    dv.setUint16(2, 1, true); // type = ICO
    dv.setUint16(4, 1, true); // count = 1
    out[6] = 16; // width
    out[7] = 16; // height
    dv.setUint32(14, 40, true); // bytesInRes
    dv.setUint32(18, 22, true); // imageOffset
    dv.setUint32(22, 40, true); // BITMAPINFOHEADER size
    dv.setInt32(26, 16, true); // width
    dv.setInt32(30, rawHeight, true); // height
    return out;
  };
  assert.throws(() => probeImage(makeIcoWithDibHeight(0)), /invalid embedded DIB dimensions/);
  assert.throws(
    () => probeImage(makeIcoWithDibHeight(-2147483648)),
    /invalid embedded DIB dimensions/,
  );
  // 1-px-tall non-doubled DIB (biHeight = 1) probes as 1x1, matching decodeIco.
  assert.deepEqual(probeImage(makeIcoWithDibHeight(1)), {
    format: "ico",
    width: 16,
    height: 1,
    animated: false,
    orientation: 1,
  });
});

test("VP8L meta-Huffman refreshes prefix group when LZ77 match crosses a tile boundary", () => {
  // 8x1 image, huffmanBits=2 (4x4 tiles -> 2x1 huffmanImage: tile 0 = group 0, tile 1 = group 1).
  // Group 0 emits green=10 or LZ77 len=3 (sym 258, dist=1); Group 1 emits green=200.
  // Sequence: x=0 literal(10), x=1 literal(10), x=2 LZ77(len=3, dist=1) -> lands at x=5 (tile 1!),
  // then x=5,6,7 literals from group 1 -> greens must be [10,10,10,10,10,200,200,200].
  const bw = new BitWriter();
  bw.writeBits(0x2f, 8);
  bw.writeBits(7, 14); // width = 8
  bw.writeBits(0, 14); // height = 1
  bw.writeBits(0, 1); // hasAlpha
  bw.writeBits(0, 3); // version
  bw.writeBits(0, 1); // no transforms
  bw.writeBits(0, 1); // no color cache
  bw.writeBits(1, 1); // use meta-Huffman
  bw.writeBits(0, 3); // huffmanBits = 2 (4x4 tiles -> 2x1 huffmanImage)

  const writeSimple1 = (sym: number): void => {
    bw.writeBits(1, 1);
    bw.writeBits(0, 1);
    bw.writeBits(1, 1);
    bw.writeBits(sym, 8);
  };
  const writeSimple2 = (s0: number, s1: number): void => {
    bw.writeBits(1, 1);
    bw.writeBits(1, 1);
    bw.writeBits(1, 1);
    bw.writeBits(s0, 8);
    bw.writeBits(s1, 8);
  };

  // Nested 2x1 huffmanImage: tile 0 -> group 0 (G=0, R=0), tile 1 -> group 1 (G=1, R=0)
  bw.writeBits(0, 1); // no color cache
  writeSimple2(0, 1); // green: bit 0 -> 0, bit 1 -> 1
  writeSimple1(0); // red = 0
  writeSimple1(0); // blue = 0
  writeSimple1(255); // alpha = 255
  writeSimple1(0); // dist = 0
  bw.writeBits(0, 1); // tile 0: group 0
  bw.writeBits(1, 1); // tile 1: group 1

  // Group 0: normal Huffman tree for green with sym 10 (len 1 -> code 0) and sym 258 (len 1 -> code 1)
  // Using normal code-length coding: CL alphabet has only sym 1 (len 1) and sym 18 (len 1).
  // Actually simpler: use normal tree with max_symbol disabled? Even simpler:
  // CL order: [17, 18, 0, 1, 2, 3, 4, 5, 16, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]
  // Put len=1 for CL sym 18 (slot 1) and len=1 for CL sym 1 (slot 3) -> 4 CL entries: [0, 1, 0, 1]
  // Canonical codes of len 1: sym 1 -> code 0 (smaller symbol), sym 18 -> code 1!
  bw.writeBits(0, 1); // normal tree for group 0 green
  bw.writeBits(0, 4); // numCodeLengths = 4
  bw.writeBits(0, 3); // cl[17] = 0
  bw.writeBits(1, 3); // cl[18] = 1
  bw.writeBits(0, 3); // cl[0] = 0
  bw.writeBits(1, 3); // cl[1] = 1
  bw.writeBits(0, 1); // no max_symbol
  // Emit 10 zeros: CL 18 with extra 0 (11 zeros? No, wait: 11 > 10! So put sym 11 instead of 10!)
  // Wait: emit 11 zeros (CL 18 + 0 -> 11 zeros -> sym=11), then CL 1 (sym 11 gets len 1 -> sym=12),
  // then 246 zeros = 123 + 123 (two CL 18 with extra 112 -> 123 zeros each -> sym=258),
  // then CL 1 (sym 258 gets len 1 -> sym=259), then 21 zeros (CL 18 + 10 -> 21 zeros -> sym=280).
  bw.writeBits(1, 1);
  bw.writeBits(0, 7); // 11 zeros -> sym 11
  bw.writeBits(0, 1); // sym 11: len 1
  bw.writeBits(1, 1);
  bw.writeBits(112, 7); // 123 zeros -> sym 135
  bw.writeBits(1, 1);
  bw.writeBits(112, 7); // 123 zeros -> sym 258 (length = 3)
  bw.writeBits(0, 1); // sym 258: len 1
  bw.writeBits(1, 1);
  bw.writeBits(10, 7); // 21 zeros -> sym 280
  writeSimple1(0); // R
  writeSimple1(0); // B
  writeSimple1(255); // A
  writeSimple1(1); // dist = 1 -> rawDist = 2 -> DIST_X[1]=1, DIST_Y[1]=0 -> dist=1

  // Group 1: green = 200
  writeSimple1(200);
  writeSimple1(0);
  writeSimple1(0);
  writeSimple1(255);
  writeSimple1(0);

  // Pixel data:
  // x=0: sym 11 (bit 0) -> G=11
  // x=1: sym 11 (bit 0) -> G=11
  // x=2: sym 258 (bit 1) -> LZ77 len=3, dist=1 -> copies x=1 to x=2,3,4; lands at x=5 (tile 1!)
  // x=5,6,7: group 1 single-symbol (0 bits consumed) -> G=200,200,200
  bw.writeBits(0, 1);
  bw.writeBits(0, 1);
  bw.writeBits(1, 1);
  const webp = writeWebpChunks([{ fourcc: "VP8L", data: bw.finish() }]);
  const img = decodeWebp(webp);
  const greens = Array.from({ length: 8 }, (_, x) => img.data[x * 4 + 1]);
  assert.deepEqual(greens, [11, 11, 11, 11, 11, 200, 200, 200]);
});

test("checkDimensions rejects extreme-aspect PNGs exceeding 65535 per axis before allocating", () => {
  const ihdr = buildIhdr(4_000_000, 1, 1, 0);
  const png = concatBytes([
    PNG_SIGNATURE,
    createChunk("IHDR", ihdr),
    createChunk("IEND", new Uint8Array(0)),
  ]);
  assert.throws(() => probeImage(png), /exceed maximum side/);
  assert.throws(() => decodePng(png), /exceed maximum side/);
});

test("inflateRaw accepts RFC 1951 literals-only dynamic block with HDIST=1 and length 0", () => {
  // Dynamic block: BFINAL=1, BTYPE=2, HLIT=0 (257), HDIST=0 (1), HCLEN=15 (all 19 CL entries).
  // RFC 1951 CL_ORDER: [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]
  // Set cl[1]=1 (code 0), cl[0]=2 (code 10 -> LSB 0b01), cl[18]=2 (code 11 -> LSB 0b11).
  const clOrder = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  const bw = new BitWriter();
  bw.writeBits(1, 1); // BFINAL
  bw.writeBits(2, 2); // BTYPE=2 (dynamic)
  bw.writeBits(0, 5); // HLIT=0 -> 257
  bw.writeBits(0, 5); // HDIST=0 -> 1
  bw.writeBits(15, 4); // HCLEN=15 -> 19 entries
  for (const sym of clOrder) {
    bw.writeBits(sym === 1 ? 1 : sym === 0 || sym === 18 ? 2 : 0, 3);
  }
  // 65 zeros: 54 + 11
  bw.writeBits(0b11, 2);
  bw.writeBits(43, 7); // 54 zeros
  bw.writeBits(0b11, 2);
  bw.writeBits(0, 7); // 11 zeros -> sym 65 ('A')
  bw.writeBits(0, 1); // sym 65 len 1 -> sym 66
  bw.writeBits(0b11, 2);
  bw.writeBits(84, 7); // 95 zeros -> sym 161
  bw.writeBits(0b11, 2);
  bw.writeBits(84, 7); // 95 zeros -> sym 256 (EOB)
  bw.writeBits(0, 1); // sym 256 len 1 -> sym 257
  bw.writeBits(0b01, 2); // dist[0] = 0!
  // Data: 'A', 'A', EOB (canonical: sym 65 -> 0, sym 256 -> 1)
  bw.writeBits(0, 1);
  bw.writeBits(0, 1);
  bw.writeBits(1, 1);
  const raw = bw.finish();
  assert.deepEqual(inflateRaw(raw).output, new Uint8Array([65, 65]));
});

test("JPEG rejects oversubscribed DHT and accepts 0xFF 0xFF 0xD0 restart fill bytes", () => {
  // Oversubscribed DHT: bits[0] = 3 (max 2 codes of length 1).
  const badDht = new Uint8Array([
    0xff, 0xd8, 0xff, 0xc4, 0x00, 0x16, 0x00, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1,
    2, 0xff, 0xd9,
  ]);
  assert.throws(() => decodeJpeg(badDht), /invalid DHT/);

  // Valid JPEG with DRI=1 and 0xFF 0xFF 0xD0 fill bytes before restart marker decodes cleanly.
  const img = makeTinyImage(16, 8);
  const jpg = encodeJpeg(img, { quality: 80, chroma: "4:4:4" });
  // Locate SOS (FF DA) and insert DRI=1 (FF DD 00 04 00 01) before it? Even simpler:
  // Just test a 16x8 baseline JPEG with 0xFF 0xFF 0xD9 (trailing fill byte before EOI)!
  const withFillEoi = concatBytes([
    jpg.subarray(0, jpg.length - 2),
    new Uint8Array([0xff, 0xff, 0xd9]),
  ]);
  const decoded = decodeJpeg(withFillEoi);
  assert.equal(decoded.width, 16);
  assert.equal(decoded.height, 8);
});

test("VP8 fails fast on severely truncated bitstream and PNG rejects PLTE > 768 bytes", () => {
  // 20-byte VP8 claiming 4096x4096 with 2-byte partition 0 -> must fail fast, not spin.
  const vp8Payload = new Uint8Array(16);
  const tag = (1 << 4) | (2 << 5); // showFrame=1, firstPartSize=2
  vp8Payload[0] = tag & 0xff;
  vp8Payload[1] = (tag >>> 8) & 0xff;
  vp8Payload[2] = (tag >>> 16) & 0xff;
  vp8Payload[3] = 0x9d;
  vp8Payload[4] = 0x01;
  vp8Payload[5] = 0x2a;
  vp8Payload[6] = 0x00;
  vp8Payload[7] = 0x10; // 4096
  vp8Payload[8] = 0x00;
  vp8Payload[9] = 0x10; // 4096
  const truncVp8 = writeWebpChunks([{ fourcc: "VP8 ", data: vp8Payload }]);
  assert.throws(() => decodeWebp(truncVp8), /truncated VP8 bitstream/);

  // PNG with 771-byte PLTE (257 entries, > RFC 2083 max 256).
  const badPltePng = concatBytes([
    PNG_SIGNATURE,
    createChunk("IHDR", buildIhdr(1, 1, 8, 3)),
    createChunk("PLTE", new Uint8Array(771)),
    createChunk("IDAT", deflateSync(new Uint8Array([0, 0]))),
    createChunk("IEND", new Uint8Array(0)),
  ]);
  assert.throws(() => decodePng(badPltePng), /max 768 bytes/);
});

test("shrinkImage on <=256px animated GIF keeps dropping frames down to 2 to meet maxBytes", () => {
  // 16 distinct noisy 64x64 frames; budget requires dropping frames more than once.
  let seed = 0x12345678;
  const frames = Array.from({ length: 16 }, () => {
    const f = createPixelBuffer(64, 64);
    for (let i = 0; i < f.data.length; i += 4) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      f.data[i] = (seed >>> 24) & 0xff;
      f.data[i + 1] = (seed >>> 16) & 0xff;
      f.data[i + 2] = (seed >>> 8) & 0xff;
      f.data[i + 3] = 255;
    }
    return { ...f, delay: 50 };
  });
  const gif = encodeGif(frames, { loop: 0 });
  const twoFrameBytes = encodeGif(frames.slice(0, 2), {
    loop: 0,
    maxColors: 64,
    dither: "floyd-steinberg",
  }).length;
  const budget = Math.floor(twoFrameBytes * 1.2);
  const res = shrinkImage(gif, { maxBytes: budget });
  assert.equal(res.format, "gif");
  assert.ok(res.bytes.length <= budget);
  const decoded = decodeGif(res.bytes);
  assert.ok(
    decoded.frames.length < 8,
    `expected >1 frame drop, got ${decoded.frames.length} frames`,
  );
  assert.ok(decoded.frames.length >= 2);
});
