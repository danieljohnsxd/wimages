# Why wimages behaves the way it does

Background for the `image-uploads` skill. Sources are the repo's own decision ledgers (`ledger-image.md`, `ledger-apng.md`, `ledger-gif.md`, `ledger-jpeg.md`, `ledger-png.md`, `ledger-webp.md`, `ledger-review.md`) and the sources they name.

## The product: uploads that round-trip the way users expect

The reference consumer wants "this upload, ≤ 2048 px, ≤ 1 MiB, upright, JPEG or PNG", in a Web Worker or a Convex action, without native dependencies. That is one operation with four decisions inside it (format, size, quality, keep-or-replace), so the library ships the operation (`shrinkImage`) instead of making each caller rebuild it from `resize` + `encodeJpeg` + a quality loop.

The expectations it encodes:

- Upright: EXIF orientation is applied (or kept as a tag on the lossless path). Ignoring it gives visibly wrong pixels, and a decode → re-encode bakes the wrong rotation in permanently.
- Same colors: the ICC profile is kept by default. Without color conversion to sRGB, dropping a Display P3 profile (iPhone photos, macOS screenshots) makes the image render duller.
- Still animated: an animated GIF stays an animated GIF (or becomes APNG on request), never a video and never a silent first frame. Fitting a byte budget reduces colors, then drops every other frame (delays summed so total duration is kept), then downscales.
- Private: EXIF (GPS, device, timestamps), XMP and text chunks are stripped unless `keepMetadata: true`. This holds even when `optimizeImage` cannot beat the input: the original is stripped in place rather than returned with its GPS.

## Two verbs, split by loss

| Verb            | Pixels                          | Bytes                |
| --------------- | ------------------------------- | -------------------- |
| `optimizeImage` | identical                       | smaller or unchanged |
| `shrinkImage`   | resized / requantized as needed | ≤ `maxBytes`         |

A `lossless: true` flag that silently changes what `maxSide` means was considered and rejected: a verb cannot be misread. `optimizeImage` on JPEG is coefficient-level (`jpegtran -optimize` equivalent; it lands byte-for-byte on jpegtran's sizes for the test fixtures). A decode → re-encode at any quality quantizes twice; a q80 re-encode of a q92 source visibly degrades, which is why trusted "optimize my JPEG" tools (jpegtran, ImageOptim, mozjpeg `-copy none`) work on coefficients. GIF and APNG are re-planned frame by frame the way `gifsicle -O2/-O3` does (dirty rectangles, merged duplicate frames): naive animation is 5–12× larger than needed.

## Format choices

`format: "auto"`: JPEG stays JPEG; PNG/GIF with alpha or ≤ 256 colors → PNG; a PNG/GIF with more colors becomes JPEG only if it looks photographic (fewer than 15% of pixels equal their left neighbor), so screenshots and UI stay PNG; animations keep their container.

### Why APNG for animated stickers (ledger-apng.md, 2026-08)

The question for an upload library is where animated stickers with alpha go, and there APNG is the native format:

- Discord animated stickers: APNG, 500 KB cap; GIF explicitly not wanted.
- iMessage sticker packs: APNG.
- Slack and Discord custom emoji: APNG accepted.
- Signal animated stickers: APNG.
- Browsers: ~96% (Chrome 59+, Firefox 3+, Safari 8+, Edge).

APNG also degrades gracefully: a non-APNG viewer shows the first frame instead of a broken image. Sources named in the ledger: Discord sticker guides (2026), Apple sticker pack docs, caniuse `apng`, ezgif "alternatives to animated GIF". GIF remains the meme / interchange animation format.

GIF has one transparent index, not 8-bit alpha: pixels with alpha < 128 become fully transparent, the rest opaque. That is why alpha animations should go to APNG.

### Why asymmetric WebP, and no AVIF / HEIC output

Still `.webp` uploads (lossy `VP8 ` + `ALPH` and lossless `VP8L`) decode cleanly in pure JS (`wimages/webp`, ~18 KB gzipped), and lossless `VP8L` encoding reuses the deflate Huffman/bitstream primitives with one tuned encoder (no effort flag). Lossy VP8 encoding is intentionally omitted: a pure-JS rate-distortion VP8 encoder would dwarf the package while JPEG already serves photographic uploads everywhere. Under `format: "auto"`, opaque lossy WebP inputs go to JPEG (never inflated to lossless) and transparent/graphic inputs go to PNG; callers opt into lossless `VP8L` output with `format: "webp"`. AVIF and HEIC remain out of scope (browsers hand over JPEG at a file input that accepts `image/jpeg`, and HEVC/AV1 are not pure-JS projects). Unsupported inputs throw an error that names the format.

## Defaults and presets, not levels

| Option         | Default      | Why                                                                                      |
| -------------- | ------------ | ---------------------------------------------------------------------------------------- |
| `maxSide`      | 2048         | A sane display ceiling for uploads (the reference consumer's value)                      |
| `maxBytes`     | 1 MiB        | A hard ceiling, not a target                                                             |
| JPEG `quality` | `"balanced"` | q80 4:2:0; `"small"` = q65 4:2:0, `"high"` = q90 4:4:4; q80 is the cross-tool convention |

Numeric scales (zlib 0–9, zstd −8…22) belong to the implementation; a pure-JS codec has a couple of boundaries worth naming. JPEG quality keeps the IJG number because "q80" is an interop convention users already speak. The JPEG size ladder is 80 → 72 → 65 → 58 → 50 → 42 → 35, walked at each ×0.8 downscale to a 256 px floor: below q35 shrinking pixels beats shredding them. Optimized Huffman tables are always on; progressive JPEG is opt-in (decoder memory cost, baseline is the default expectation).

## Safety limits (fixed, not options)

- `maxPixels` (default 50,331,648 = 8192 × 6144) bounds the total pixels one call may materialize, every animation frame included, checked immediately against the header (`IHDR` before CRC-checking `IDAT`/`fdAT`, JPEG `SOF` before any scan, GIF screen/frame descriptors before allocating). JPEG counts width × height; 48–50 MP 4:2:0 phone photos fit. A 23-byte JPEG header, a 65535² PNG `IHDR`, or a 6 KB GIF with 250 tiny frames on a 512² canvas throws before allocating. `probeImage` enforces the same budget with zero pixel decode.
- JPEG: more than 100 scans throws (libjpeg-turbo's fuzz harness sets `TJPARAM_SCANLIMIT` to 100); duplicate SOF/SOS component IDs, invalid DHT classes, and illegal mixed progressive DC+AC scans throw; APP2 ICC segments are capped at 255; a scan whose data runs out stops instead of walking the whole image (3000 empty scans in a 62 KB file took 29 s before).
- PNG inflate is capped at the exact scanline size with strict RFC 1951 Huffman validation, RFC 2083 bit-depth checks, and bounded APNG `fcTL` counts; `iCCP` is capped at 4 MiB (only the first is read), `iTXt` at 16 MiB. WebP enforces `VP8X`/chunk dimension matching and caps `VP8L` meta-Huffman groups against LUT-amplification bombs. GIF LZW is capped at the frame rectangle.

## Cost

Pure JS, single-threaded. Internally, `shrinkImage` streams baseline JPEG (2-MCU-row ring strip + automatic 1/2, 1/4, 1/8 DCT shrink-on-load), progressive JPEG (compact scaled coefficient buffers + 64-bit refinement mask), sequential PNG (64 KB sliding-window inflate + 2 scanline rows), lossy VP8 WebP (2-macroblock-row sliding ring + fancy 4:2:0 upsampling), BMP, and animated GIF/APNG (frame-by-frame through a single reusable canvas) straight into a bounded ring-buffer resizer with streaming crop/`fit: "cover"`, so every 21 MP still photo format fits inside a **64 MB Convex isolate** and a **128 MB Cloudflare Worker (Paid)**: ~0.47 s / +26 MB extra RSS for a 21 MP baseline JPEG → 2048 px, ~0.72 s / +42 MB for a 21 MP progressive JPEG → 2048 px, ~80 ms / +7 MB for a 21 MP JPEG → 192×192 square cover avatar, ~0.84 s / +27 MB for a 21 MP sequential PNG screenshot → 2048 px, and ~1.18 s / +45 MB for a real 21 MP lossy VP8 WebP photo → 2048 px on Node 24 Apple Silicon. Raw `decodeImage` / `decodeJpeg` / `decodePng` / `decodeWebp` still materialize a full RGBA buffer (4 B/px), so lower `maxPixels` (e.g. 16 MP) if calling raw decoders in tight isolates. Calls are synchronous and CPU-bound: run them in a Worker or serverless isolate, not on a UI thread.
