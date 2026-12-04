# WebP ledger — asymmetric decode + lossless encode

Decisions for `src/webp/*` (`wimages/webp`). Date of this snapshot: 2026-12-04.

## The asymmetric sweet spot

WebP is two unrelated codecs sharing a RIFF container: **VP8** (lossy intra-frame DCT + 10-mode 4×4 prediction + adaptive deblocking loop filter, RFC 6386) and **VP8L** (lossless spatial/color transforms + 2D LZ77 + 5-tree canonical Huffman + color cache, RFC 9649).

In pure TypeScript, the value/complexity Pareto is strongly asymmetric:

- **Decode both `VP8 ` (+ `ALPH`) and `VP8L`.** Users upload `.webp` files constantly — downloaded from the web, exported by Figma/Photoshop, or saved by browsers — without knowing or caring whether the file inside is lossy or lossless. Rejecting `.webp` uploads breaks real upload flows. A complete RFC 6386 intra-frame VP8 decoder (including `9:3:3:1` fancy 4:2:0 triangle chroma upsampling matching Chrome / `dwebp` default and 2-macroblock-row streaming) + RFC 9649 VP8L decoder (which also decodes `VP8L`-compressed `ALPH` chunks and converts ARGB → RGBA in place with zero duplicate allocation) + RIFF/VP8X/EXIF/ICCP/XMP container parser lands in **~16.2 KB gzipped** (`wimages/webp` total closure **18.7 KB gzipped**, matching `wimages/jpeg` at 18.1 KB and smaller than `wimages/png` at 19.5 KB).
- **Encode lossless `VP8L` only (one tuned sweet spot, no `effort` knob).** VP8L reuses the exact LSB-first `BitWriter`, `reverseBits`, `canonicalCodes`, and `codeLengthsFromFreq` already shipped in `src/deflate/`. Palette images pack 1/2/4/8-bit indices (beating PNG by 20–45% on UI/icons/alpha graphics); truecolor uses Subtract-Green + 16×16 adaptive spatial Predictor + lazy LZ77 (`maxChain = 16`).
- **No lossy VP8 encoder.** Matching `cwebp`'s rate-distortion mode search (`B_PRED` vs 16×16, segmentation, perceptual trellis quantization, loop-filter strength search) would add another 50–80 KB of fragile pure-JS code and still run 5–10× slower than JPEG while barely beating JPEG q80 on uploads. JPEG already handles lossy photographic output cleanly.

## Input vs output on `shrinkImage` and `optimizeImage`

Because callers cannot tell whether a `.webp` upload is lossy `VP8 ` or lossless `VP8L` from its extension:

- **`shrinkImage(..., { format: "auto" })`:**
  - Opaque lossy `VP8 ` → **JPEG** (same rule as JPEG inputs; never inflates a lossy photo into lossless PNG or VP8L even on small thumbnails with flat DCT blocks).
  - Lossy `VP8 ` + `ALPH` → **PNG** when any pixel has alpha < 255.
  - Lossless `VP8L` → same `prefersPng` heuristic as PNG (graphics/alpha → PNG, photos → JPEG).
- **`shrinkImage(..., { format: "webp" })`:** explicitly encodes lossless `VP8L` (full color → 256-color median-cut palette → ×0.8 downscale with `skipHopelessSides`, sharing the same lossless path as PNG).
- **`shrinkImage(..., { format: "keep" })` on WebP:** when the image already fits without resize/crop, lossy `VP8 ` passes its bitstream through untouched (metadata stripped unless `keepMetadata: true`), and lossless `VP8L` re-encodes; if resizing is needed, encodes `VP8L`.
- **`optimizeImage` on WebP:**
  - Lossless `VP8L`: re-encodes and keeps the smaller of rewrite and in-place metadata-stripped original.
  - Lossy `VP8 `: never inflates into `VP8L`; strips private `EXIF`/`XMP ` in place while keeping `ICCP` and a one-tag orientation `EXIF` (idempotent: `changed: false` when already clean).
- **Animated WebP (`VP8X` anim flag / `ANIM` / `ANMF`):** `probeImage` reports `{ format: "webp", width, height, animated: true, orientation }` from headers alone; `decodeWebp` / `decodeImage` / `optimizeImage` / `shrinkImage` throw `"WebP: animated WebP is not supported"` (same policy as `dwebp`).

## Streaming decode & memory

- **Lossy `VP8 ` (`decodeVp8ToRows`):** decodes macroblock row by macroblock row into a bounded 2-macroblock-row sliding ring (`32` Y rows + `16` U/V rows, plus 3 single unfiltered top rows for RFC 6386 intra prediction and 1 saved filtered U/V row for `9:3:3:1` fancy 4:2:0 vertical chroma interpolation — ~270 KB total even at 21 MP). In `shrinkImage`, rows stream directly into the shared `shrinkRowStream` → `createRowResizer` pipeline (with streaming `fit: "cover"` crop and all 8 EXIF orientations) without allocating a full-resolution RGBA buffer (**~24.5 MB extra RSS on a 21 MP lossy VP8 → 2048 px**; **~45 MB** on a 21 MP `cwebp` noisy photo).
- **Lossless `VP8L`:** `decodeVp8lPayload` converts the decoded `Uint32Array` (`0xAARRGGBB`) to packed RGBA `Uint8Array` **in place on the same backing `ArrayBuffer`** (endian-independent, zero extra allocation — **+50.8 MB extra RSS at 12 MP**, leaner than both `decodeJpeg` and `decodePng`), and `shrinkImage` streams rows directly from `decodeVp8lArgb` into `shrinkRowStream`.

## Code reuse & bundle isolation

- `src/deflate/bits.ts` (`BitWriter`, `reverseBits`) and `src/deflate/huffman.ts` (`canonicalCodes`, `codeLengthsFromFreq`) are shared directly with PNG/deflate.
- `src/webp/vp8l.ts` (`decodeVp8lArgb`, `decodeVp8lPayload`, `decodeWebpAlphaPlane`, `predictPixel`) powers standalone `VP8L` decode, lossy `VP8 + ALPH` alpha decode, streaming `shrinkImage`, and `vp8l_encode.ts` spatial prediction.
- `src/jpeg/exif.ts` (`applyOrientation`) and `src/metadata.ts` (`exifOrientation`) handle WebP EXIF orientation identically to JPEG and PNG (including stripping the optional `Exif\0\0` prefix some tools write in WebP `EXIF` chunks).
- `src/image.ts` shares one `shrinkRowStream` path across PNG, BMP, and WebP and one lossless budget path (full color → 256-color quantize → `skipHopelessSides`) between PNG and WebP.
- `wimages/webp` is its own subpath entry (`dist/webp.js`); `wimages/png`, `wimages/jpeg`, `wimages/gif`, and `wimages/resize` pull in zero WebP bytes.

## Verification

Verified against `libwebp` (`cwebp` / `dwebp`) during development across 39 differential cases:

- `encodeWebp` across 1×1, 1/2/4/8-bit palettes, alpha, UI graphics, and truecolor photos: **0 pixel diff** in `dwebp`.
- `cwebp -lossless -z 0/6/9` (all 4 VP8L transforms, color cache, meta-Huffman): **0 pixel diff** vs `dwebp`.
- `cwebp` lossy `VP8 ` (`q20`/`q50`/`q80`/`q95`, `-f 0`, `-nostrong` simple filter, normal filter + `-sharpness`, `-segments 4`, `-af -m 6`, `1×1`/`2×2`/`5×7`/`17×17`/`67×53` odd dimensions, all 6 `ALPH` raw/VP8L + filter modes): **maxDiff ≤ 1 LSB, MAE ≈ 0.05, alphaMax = 0** vs **`dwebp` default (fancy 4:2:0 upsampling)**.
- Streaming `shrinkImage` on lossy `VP8 `, `VP8 + ALPH`, and `VP8L`: **0 pixel diff** vs `decodeWebp + resize`.
- 12 MP lossless throughput (`pnpm bench`, Node 24 Apple Silicon): `encodeWebp` **~2.9 s** (8.9 MB vs PNG's 11.7 MB), `decodeWebp` **~0.36 s** (**+51 MB** isolated extra RSS).

Hermetic tests in `tests/webp_test.ts` embed 4 tiny real `cwebp` fixtures (600 bytes total) with zero external binaries required at test time, and `scripts/bench_mem.ts` enforces a hermetic 21 MP streaming VP8 memory ceiling (`≤ 55 MB` extra RSS) plus 12 MP VP8L decode (`≤ 75 MB`).
