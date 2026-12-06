# WebP ledger — lossy VP8, lossless VP8L, and animated WebP

Decisions for `src/webp/*` (`wimages/webp`). Date of this snapshot: 2026-12-06.

## The Pareto sweet spot

WebP is two unrelated codecs sharing a RIFF container: **VP8** (lossy intra-frame DCT + intra prediction + adaptive deblocking loop filter, RFC 6386) and **VP8L** (lossless spatial/color transforms + 2D LZ77 + 5-tree canonical Huffman + color cache, RFC 9649), plus an optional `ANIM`/`ANMF` animation wrapper.

In pure TypeScript, the value/complexity Pareto covers the full still + animated surface without chasing `cwebp -m 6` RDO bloat:

- **Decode `VP8 ` (+ `ALPH`), `VP8L`, and Animated WebP (`ANIM`/`ANMF`).** Complete RFC 6386 intra-frame VP8 decoder (including `9:3:3:1` fancy 4:2:0 triangle chroma upsampling matching Chrome / `dwebp` default and 2-macroblock-row streaming), RFC 9649 VP8L decoder (in-place ARGB→RGBA conversion), and single-canvas streaming `ANMF` animation compositing (`decodeWebpContainerToFrames`).
- **Encode lossless `VP8L` (default) and Pareto lossy `VP8 ` (+ lossless `ALPH`).**
  - Lossless `VP8L` (when `quality` is omitted) reuses `src/deflate/`'s `BitWriter`, `reverseBits`, `canonicalCodes`, and `codeLengthsFromFreq`; palette images pack 1/2/4/8-bit indices, truecolor uses Subtract-Green + 16×16 adaptive Predictor + lazy LZ77.
  - Lossy `VP8 ` (`src/webp/vp8_encode.ts`, when `quality` is `"small" | "balanced" | "high"` or `1..100`) uses 16×16 intra prediction (`DC_PRED`, `V_PRED`, `H_PRED`, `TM_PRED`) picked by SAD (joint U+V SAD for chroma), 4×4 integer DCT + Y2 WHT, closed-loop macroblock reconstruction in a single-row streaming YUV workspace (~64 KB at 4K), deadzone quantization, static RFC 6386 token probabilities, and a VP8L-compressed lossless `ALPH` chunk whenever alpha is present. Skipping 4×4 `B_PRED` mode search, segmentation, and trellis RDO keeps the lossy encoder to **~1.5 KB gzipped** while matching `dwebp` to ≤ 1 LSB across q50–q100.
- **Encode Animated WebP (`ANIM`/`ANMF`, `src/webp/anim.ts`).** Merges consecutive duplicate frames (summing delays), computes minimal even-aligned dirty rectangles (`x &= ~1`, `y &= ~1`), and encodes each sub-frame as `VP8L` (default) or `VP8 `+`ALPH` (when `quality` is set). The entire `wimages/webp` closure is **~22.6 KB gzipped**.

## Input vs output on `shrinkImage` and `optimizeImage`

Because callers cannot tell whether a `.webp` upload is lossy `VP8 ` or lossless `VP8L` from its extension:

- **`shrinkImage(..., { format: "auto" })`:**
  - Opaque lossy `VP8 ` → **JPEG** (same rule as JPEG inputs; never inflates a lossy photo into lossless PNG or VP8L even on small thumbnails with flat DCT blocks).
  - Lossy `VP8 ` + `ALPH` → **PNG** when any pixel has alpha < 255.
  - Lossless `VP8L` → same `prefersPng` heuristic as PNG (graphics/alpha → PNG, photos → JPEG).
- **`shrinkImage` / `transformImage` with `{ format: "webp" }`:** smartly chooses **lossy `VP8 ` (+ lossless `ALPH`)** for photographic content and **lossless `VP8L`** for graphics/UI/≤256 colors (falling back to lossy `VP8 ` if a tight `maxBytes` budget requires it), and emits **Animated WebP** for animated inputs (GIF, APNG, Animated WebP) unless `anim: false`.
- **`shrinkImage(..., { format: "keep" })` on WebP:** when the image already fits without resize/crop, lossy `VP8 ` passes its bitstream through untouched (metadata stripped unless `keepMetadata: true`), and lossless `VP8L` re-encodes; if resizing is needed, lossy inputs re-encode as lossy `VP8 ` and graphics re-encode as `VP8L`.
- **`optimizeImage` on WebP:**
  - Lossless `VP8L` (still or animated): re-encodes and keeps the smaller of rewrite and in-place metadata-stripped original.
  - Lossy `VP8 ` (still or animated): never inflates into `VP8L`; strips private `EXIF`/`XMP ` in place while keeping `ICCP` and a one-tag orientation `EXIF` (idempotent: `changed: false` when already clean).
- **Animated WebP (`VP8X` anim flag / `ANIM` / `ANMF`):** first-class across `probeImage`, `decodeWebp` / `decodeImage` (frame 1), `decodeAnimatedWebp`, `encodeAnimatedWebp`, `optimizeImage`, `shrinkImage`, and `transformImage` (streamed through one reusable canvas via `decodeWebpContainerToFrames`). Frameless `VP8X + ANIM` stubs without `ANMF` chunks throw `"WebP: missing ANMF frames"`.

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
