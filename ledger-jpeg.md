# JPEG ledger

Decisions for the JPEG codec. Update this file when behavior or scope changes.
Date of this snapshot: 2026-08-27 (supersedes 2026-08-16).

## Product

Pixels in, bytes out. Same `PixelBuffer` as PNG (packed 8-bit RGBA).

- `encodeJpeg(image, options?)` → baseline SOF0 or progressive SOF2 bytes
- `decodeJpeg(bytes, options?)` → RGBA (`alpha = 255`), upright

Decode is paired because codecs pair: roundtrips, Workers, and “shrink this JPEG” without a host decoder.

## Encode

| Option        | Default           | Why                                                                                                    |
| ------------- | ----------------- | ------------------------------------------------------------------------------------------------------ |
| `quality`     | `"balanced"`      | `"small"` = q65 4:2:0, `"balanced"` = q80 4:2:0, `"high"` = q90 4:4:4. A number is the IJG 1–100 scale |
| `chroma`      | from preset       | `"4:2:0"` / `"4:2:2"` (H=2,V=1) / `"4:4:4"`; overrides the preset                                      |
| `progressive` | `false`           | SOF2 with libjpeg-turbo’s 10-scan YCbCr script; always per-scan optimized tables                       |
| `background`  | `[255, 255, 255]` | JPEG has no alpha; compositing is a visible product decision, so it is a parameter                     |

Presets, not knobs: three named points cover what people actually pick (thumbnails, uploads, print-ish). The number survives because “q80” is a cross-tool convention (IJG, mozjpeg, browsers, Pillow), not because the scale is meaningful in itself. `"balanced"` = q80 matches the reference consumer’s `initialQuality: 0.8`; the old default of 75 is gone.

Optimized Huffman tables (T.81 K.2, libjpeg `jpeg_gen_optimal_table`) are always on — there is no `optimize` option. They are standard-compliant, 5–10% smaller, and the frequency count happens while the coefficients are stored, so the one-pass Annex-K path had no reason to exist and was deleted. The Annex K tables remain in `tables.ts` for the decoder.

Why progressive is _not_ the default: it costs a decoder-side coefficient buffer (2 bytes/sample) on every consumer, and the default browsers-and-CDNs expectation is still baseline. It is one flag away.

### Pipeline

```
RGBA → per-MCU: composite(background) → YCbCr → subsample → level shift → float FDCT → quantize (Int16, zigzag)
  baseline    → Int16 coefficient store (stats gathered while storing) → DHT → entropy-code
  progressive → Int16 coefficient store → per scan: gather → DHT → SOS
```

No full-image float planes. Peak extra memory ≈ 2 bytes per sample (the coefficient store) plus MCU scratch. The earlier `Float64Array` Y/Cb/Cr planes (~24 bytes/pixel; +359 MB on a 12 MP photo) were the reason the “Cloudflare Workers” claim did not hold.

DCT: unrolled even/odd float separable (T.81 A.3.3) with DC-only row/column fast paths on IDCT and precomputed inverse quant tables on encode. Encode/decode invert to float precision (`1e-13`). MCU pad = repeat edge. Chroma downsample = box filter.

Bit IO is MSB-first with 0xFF stuffing — do not reuse deflate’s LSB writer.

## Decode

| Option        | Default   | Why                                                                                                                                                                      |
| ------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `maxPixels`   | 50 MP     | Image pixels (width × height), checked right after SOF before any allocation; coefficient buffers are allocated at the first SOS (`src/limits.ts`, `src/jpeg/budget.ts`) |
| `orientation` | `"apply"` | EXIF 0x0112 applied so pixels are upright, like browsers’ `image-orientation: from-image`                                                                                |
| `upsample`    | `"fancy"` | libjpeg triangle filter for h2v1/h2v2; `"nearest"` replicates                                                                                                            |
| `scale`       | `"1/1"`   | DCT-domain shrink-on-load (`"1/1"` \| `"1/2"` \| `"1/4"` \| `"1/8"`, matching `djpeg -scale`): 4×4, 2×2, and 1×1 box-averaged IDCTs; skips unused AC frequencies         |

Decoder exposes `decodeJpegCoefficients` (internal) for the transcoder. Supported: baseline SOF0 and progressive SOF2 (DC/AC first + refinement, EOBRUN, successive approximation), any H/V in 1–4, 1 and 3 components, 4 components via Adobe APP14 (transform 0 → inverted CMYK, 2 → YCCK, none → CMYK), restart intervals (DRI/RSTn: byte-align, consume the marker, reset DC predictors and EOBRUN; out-of-order markers tolerated).

Not supported (clean `Error`, never silent corruption): arithmetic coding, lossless, hierarchical, 12-bit.

Non-interleaved scans iterate `ceil(compW/8) × ceil(compH/8)`, not the MCU grid. This is the classic progressive bug and the tests pin it at odd sizes.

### Memory & streaming (2026-12)

Single-scan baseline JPEGs decode MCU row by MCU row through a 2-MCU-row ring strip per component (~270 KB at 5600 px width), with zero full-image `Int16` coefficient arrays and zero full component planes. Holding 2 MCU rows keeps both vertical neighbors intact across MCU-row boundaries so `"fancy"` triangle upsampling is bit-identical to full-plane decoding. Progressive and multi-scan baseline JPEGs still accumulate `Int16` coefficients (required by the spec) and then stream MCU-row IDCT through the same 2-MCU-row ring strip, eliminating full component planes. `decodeJpegToRows` feeds `shrinkImage` directly into the ring-buffer resizer so a 21 MP baseline JPEG shrinks in ~27 MB extra RSS.

Huffman decoding uses a 9-bit lookup table over a multi-byte reservoir in `BitReader` (rewinding any prefetched whole bytes unambiguously via JPEG's `0xFF 0x00` stuffing rule), and YCbCr↔RGB loops write directly into typed arrays with zero per-pixel object allocation.

Scaled DCT decode (`scale: "1/2" | "1/4" | "1/8"`) uses exact box-averaged 4×4, 2×2, and 1×1 (DC-only) inverse DCTs (`idct4`, `idct2`, `dc * q0 * 0.125`), fast-skips higher-frequency AC symbols in baseline scans (`decodeAcScaled` / `skipAc`), and for progressive `"1/8"` allocates only 1 `Int16` per block while skipping pure-AC scans entirely. At 21 MP (5600×3750), `decodeJpeg(..., { scale: "1/8" })` decodes to 700×469 in ~68 ms and +6 MB extra RSS (+~1 KB gzipped total code).

### Orientation vs. metadata

The decoder otherwise ignores EXIF and ICC (pixels come out in the file’s color space; the product verbs carry the ICC profile to their output, see `ledger-image.md`). Orientation is different from the rest of the metadata: ignoring it yields _visibly wrong pixels_, and a decode → re-encode cycle bakes the wrong rotation in permanently. So orientation is applied by default and everything else is out of scope. Pass `orientation: "ignore"` to get the stored raster.

### Verification

`tests/jpeg_decode_test.ts` embeds libjpeg-turbo fixtures (37×29: baseline with restart, progressive 4:2:0 / 4:2:2 / gray, EXIF orientation 6) and compares to `djpeg` output. Restart and progressive match `djpeg -nosmooth` at MAE ≈ 0.03 (max 2–3); `upsample: "fancy"` is compared to default `djpeg`.

## Transcode (lossless)

`transcodeJpeg(bytes, { progressive? })` re-entropy-codes the quantized coefficients: same pixels, optimized Huffman tables, optional progressive, restart intervals dropped, metadata stripped (orientation ≠ 1 re-emitted as a one-tag EXIF so the file still displays upright; `metadata` passthrough is an option on top). This is `jpegtran -optimize [-progressive] -copy none`, and it lands **byte-for-byte on jpegtran's sizes** for every fixture (653 / 896 / 396 / 757 / 751 B…) with `djpeg` output byte-identical to the source.

Why it exists: `optimizeImage` must never re-quantize. A decode→encode at any quality is a second quantization and a q80 re-encode of a q92 source visibly degrades. Every trusted "optimize my JPEG" tool is coefficient-level for that reason.

How it shares code: there is **one** marker parser — `decodeJpegCoefficients` stops at zigzag `Int16` coefficients for both baseline and progressive input, and `decodeJpeg` is that plus IDCT + color. The writer (`scan.ts` / `markers.ts`) is the encoder's, generalized to 1/3/4 components, arbitrary sampling, and the source's DQT (16-bit tables included). Huffman selectors are remapped to luma = 0 / chroma = 1 (baseline allows two of each; nothing is lost).

## Not doing

- Arithmetic / lossless / hierarchical / 12-bit
- Grayscale _encode_ (3-component only; gray decodes fine)
- Custom scan scripts / trellis quantization (mozjpeg territory)
- Public chunked / `ReadableStream` decode API (internal row streaming powers `decodeJpeg` and `shrinkImage`)

## Scans and truncation

- At most **100 scans** per image (`JPEG: more than 100 scans`). Every scan walks the block grid, so the scan count is a CPU multiplier worth ~10 bytes each to an attacker: 3000 empty DC-refinement scans on a 4096² frame (62 KB) took 29 s in `shrinkImage`. 100 is what libjpeg-turbo’s fuzz harness sets via `TJPARAM_SCANLIMIT`; real progressive files have ~10.
- When a scan’s entropy data runs into a marker, the missing bits read as zeros and the rest of the scan (or of the restart interval, when an RSTn follows) is skipped — libjpeg’s `insufficient_data`. Blocks keep what earlier scans stored, so a cut-short file closed with EOI shows the decoded part and gray below it, like browsers. (The old reader fed 1-bits forever, which cost a full pass per empty scan and often ended in “invalid Huffman code”.) A file that simply ends mid-scan with no marker still throws `truncated entropy stream`, as before.

## Review round (2026-10)

- `maxPixels` counted every component sample (and the MCU padding), so 48–50 MP 4:2:0 phone photos and 24 MP 4:4:4 files failed the 50 MP default. It is width × height now, like PNG and GIF. The sample store needs no second budget: each plane is at most the MCU-padded grid, so it is ≤ 4 components × (w + 31) × (h + 31).
- Scan cap and early stop above.

## Hardening & scaled decode (2026-12)

- **Scaled DCT decode (`scale: "1/1" | "1/2" | "1/4" | "1/8"`):** 4×4 (`idct4`), 2×2 (`idct2`), and DC-only (`1/8`) inverse DCTs match `djpeg -scale` and power `shrinkImage` when shrinking far below source dimensions (e.g., 21 MP → 192×192 cover avatar in ~80 ms / +7 MB). Progressive `1/8` allocates 1 `Int16`/block and skips pure-AC scans (`ss > 0`, spec-safe because ITU-T T.81 enforces `ss === 0 => se === 0`). Progressive `1/2` and `1/4` store compact kept coefficients (16 or 4 `Int16`/block) plus a 64-bit per-block non-zero bitmask (`2 × Uint32`, 8 B/block) so AC refinement scans stay 100% bitstream-exact while dropping 21 MP progressive → 2048 px extra RSS from +87 MB to **+44 MB**.
- **Shared entropy scanner (`skipJpegEntropy`):** One scanner handles `0xFF 0x00` stuffing and `0xFF+ 0xD0..0xD7` fill-padded restart markers for both `decode.ts` and `stripJpegMetadata` (fixing `expected marker` on fill-padded RST markers during lossless metadata stripping).
- **Strict header checks:** Reject duplicate component IDs in SOF and SOS, invalid DHT class (`tc > 1`) or `nsym > 256`, and cap APP2 ICC segment collection at 255 chunks.

## Review round (2026-08)

- **No JFIF on Adobe-RGB.** `transcodeJpeg` wrote a JFIF APP0 onto every 3-component file. For `cjpeg -rgb` output (Adobe APP14 transform 0, no JFIF) that told every decoder to treat RGB coefficients as YCbCr — `optimizeImage` shipped a smaller file with wrong colors. Now JFIF is written only for YCbCr (no Adobe, or transform 1), like `jpegtran`.
- Memory budget: SOF is parsed without allocating; coefficient stores are allocated at the first SOS. (This round also counted the padded grid and summed planes against `maxPixels`; the 2026-10 round reverted that to width × height.)
- ICC APP2 chunks are reassembled by sequence number; inconsistent sets are dropped rather than concatenated in file order.
- SOF3 / SOF1 / hierarchical / arithmetic / 12-bit throw messages that name the variant. All errors are `JPEG: …`; options are validated before any work.
