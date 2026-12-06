# wimages

Pure TypeScript image codecs and a photo-upload shrinker / Cloudflare-style image transformer. PNG, APNG, JPEG, GIF, and WebP (lossy VP8 + ALPH, lossless VP8L, and animated WebP decode & encode; plus BMP and ICO decode); ES2022 ESM; typed arrays in and out. No Rust, no WASM, no canvas, no `node:*` — the same build runs in Node 22+, Deno, Bun, Cloudflare Workers, Convex actions, Web Workers, and evergreen browsers.

```bash
pnpm add wimages
# or: npm install wimages
```

```ts
import { shrinkImage } from "wimages";

// Photo upload path: ≤ 2048 px long side, ≤ 1 MiB, upright, JPEG for photos / PNG for graphics.
const { bytes, format, width, height } = shrinkImage(uploadBytes, {
  maxSide: 2048,
  maxBytes: 1 << 20,
});
```

That one call is the product: an upload that comes out the other side looking the way the user expects — upright, same colors, still animated if it was animated, no GPS in the EXIF.

## When to use this

- **Use it** where native image libraries are unavailable or unwelcome: Cloudflare Workers (Paid — Free tier's 10 ms CPU cap is too small for multi-megapixel images), Convex V8 actions, Deno Deploy, Web Workers, or a server that should not ship libvips. It is the upload path — `shrinkImage` before storing, `optimizeImage` for lossless archiving.
- **Why not WASM (`@jsquash/*`, Photon, etc.)?** Zero async WASM init or `.wasm` asset-bundling friction across Vite/Next/Workers/Convex, smaller footprint (**70.6 KB gzip total**; **18–19 KB gzip** per codec subpath), and **no non-shrinking `WebAssembly.Memory` high-water mark** (WASM linear memory grows and never returns to the host — painful in 64 MB Convex / 128 MB Workers isolates).
- **Use `sharp`/libvips instead** when you run on a normal server and process many images per second: native is 5–10× faster and has more formats. In a browser, a `<canvas>` re-encode is faster for a one-off resize, but it drops animation and metadata choices and gives you no byte budget.
- **Not for** AVIF / HEIC output, thumbnail sprites, or ICC color-space conversion. Decoding AVIF / HEIC / TIFF throws a named error.
- **Bytes that are not images** (JSON, logs, archives): use the sibling packages — [`wgzip`](https://www.npmjs.com/package/wgzip) for gzip/deflate everywhere, [`wzstd`](https://www.npmjs.com/package/wzstd) for zstd. Already-compressed images do not get smaller under either.

An agent skill ships in the package: [`skills/image-uploads/SKILL.md`](https://github.com/danieljohnsxd/wimages/blob/main/skills/image-uploads/SKILL.md).

## Which format?

`shrinkImage` picks for you (`format: "auto"`); this is the rule it follows, and the one to follow if you choose yourself:

| Content                                       | Format                          | Why                                                                                                                |
| --------------------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Photo (camera, many colors, no alpha)         | JPEG                            | Smallest at a quality nobody notices; every viewer opens it                                                        |
| Screenshot, UI, diagram, logo, text           | PNG                             | Lossless; flat areas compress far better than JPEG and stay sharp                                                  |
| Anything with transparency                    | PNG                             | JPEG has no alpha (it would be composited on white)                                                                |
| Animation, memes, reaction GIFs               | GIF                             | Plays everywhere; an animated upload stays an animation (not a video, not a still)                                 |
| Animated sticker / emoji with real alpha      | APNG (`format: "png"` on a GIF) | 8-bit alpha and full color; the sticker format of Discord, iMessage, Signal; non-APNG viewers show the first frame |
| Lossless graphic / icon / alpha (explicit)    | WebP (`format: "webp"`)         | Lossless VP8L; 15–45% smaller than PNG on palette UI, icons, and transparent graphics                              |
| Archive, "make it smaller but change nothing" | `optimizeImage` (same format)   | Pixel-identical; JPEG is rewritten at the coefficient level, never re-quantized                                    |

Still `.webp` uploads (both lossy `VP8 ` with optional `ALPH` and lossless `VP8L`) decode seamlessly: under `format: "auto"`, opaque lossy WebP photos go to JPEG (never inflated to lossless) and transparent/graphic WebPs go to PNG, or pass `format: "webp"` to emit lossless `VP8L`. Lossy WebP, AVIF, and HEIC are not output formats here; iPhone HEIC photos arrive as JPEG when the file input accepts `image/jpeg`.

## Design choices

- **Two verbs, split by loss.** `optimizeImage` never changes a pixel; `shrinkImage` does whatever it takes to fit `maxSide` / `maxBytes`. A flag that silently changes what "optimize" means was rejected.
- **Opinionated defaults, few options.** 2048 px, 1 MiB, JPEG q80 4:2:0, PNG for graphics and alpha, animations stay animated. Presets (`"small" | "balanced" | "high"`, `"none" | "floyd-steinberg"`) instead of numeric levels; PNG, APNG, and lossless WebP use one tuned sweet-spot encoder with no `effort` knob.
- **Privacy by default, colors intact.** EXIF (GPS, device, time), XMP and text chunks are stripped unless `keepMetadata: true` — including when `optimizeImage` cannot beat the input and hands back the original bytes (they are stripped in place first). The ICC profile is kept: it defines the colors (Display P3 photos and screenshots go dull without it) and says nothing about the user. Orientation is kept as a tag or baked into the pixels.
- **Safety caps are fixed, not knobs.** One `maxPixels` budget (default 50 MP) on every decoder, counted before allocating; JPEG files with more than 100 scans are rejected (libjpeg-turbo's fuzzing limit); every inflate is capped at the size the header promised.

The codecs underneath are exported too:

```ts
import { decodeImage, resize, encodeJpeg, encodePng, encodeGif, decodeGif } from "wimages";

const { image, format, animated } = decodeImage(bytes); // sniffs PNG / JPEG / GIF / WebP / BMP / ICO, applies EXIF orientation, first frame of animations
const small = resize(image, { maxSide: 1024 }); // Lanczos3, premultiplied alpha, never upscales
const jpg = encodeJpeg(small, { quality: "balanced" }); // "small" | "balanced" | "high" | number
const png = encodePng(small); // adaptive filters + level-6 deflate, smallest exact color type
const gif = encodeGif([frameA, frameB], { loop: 0, dither: "floyd-steinberg" }); // loop 0 = forever; omit = play once
```

`PixelBuffer` is `{ width, height, data }` — packed 8-bit RGBA, 4 bytes per pixel, row-major. Pass your own `Uint8Array`; `createPixelBuffer` just allocates zeros.

## Presets, not knobs

Numeric scales like zlib's 0–9 or zstd's −8…22 belong to the implementation. A pure-JS codec has only a couple of boundaries the runtime actually exposes, so the API names those and nothing else:

| Option               | Values                                | Default      | What it means                                                                                                                       |
| -------------------- | ------------------------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `encodeJpeg.quality` | `"small"` \| `"balanced"` \| `"high"` | `"balanced"` | small = q65 4:2:0, balanced = q80 4:2:0, high = q90 4:4:4. A number (1–100 IJG scale) is also accepted and defaults to 4:2:0 chroma |
| `encodeGif.dither`   | `"none"` \| `"floyd-steinberg"`       | `"none"`     | error diffusion for photographic content                                                                                            |

Optimized Huffman tables are always on for JPEG; PNG, APNG, and lossless WebP each use one balanced encoder (adaptive filters + level-6 deflate for PNG/APNG, palette packing or Subtract-Green + 16×16 adaptive predictor + lazy LZ77 for VP8L) with no `effort` flag.

## API

### `optimizeImage(bytes, options?)` → `{ bytes, format, animated, changed }` — lossless

Identical pixels, smaller file. PNG and lossless WebP (`VP8L`) are re-encoded with the smallest exact representation; JPEG is re-entropy-coded at the coefficient level (`transcodeJpeg` — what `jpegtran -optimize` does; no decode, no generation loss; `progressive: true` optional); animated GIF and APNG are re-planned frame by frame (dirty rectangles, duplicate frames merged — what `gifsicle -O3` does); 16-bit PNG and lossy WebP (`VP8 `) keep their image payloads intact (BMP and ICO throw since they are decode-only). If the rewrite would not be smaller, your original bytes come back — with their EXIF / XMP / text segments cut out in place unless `keepMetadata: true` (`changed: true`), or untouched when there was nothing to cut (`changed: false`).

| Option         | Default | Notes                                                                                                                                                                                             |
| -------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `keepMetadata` | `false` | `false` strips EXIF / XMP / comments / text chunks and keeps the ICC profile (JPEG and PNG keep a one-tag orientation EXIF so the file still displays upright). `true` carries everything through |
| `progressive`  | `false` | JPEG only                                                                                                                                                                                         |
| `maxPixels`    | 50 MP   | Decode guard: total pixels the call may materialize, frames included (see _Hostile input_)                                                                                                        |

### `shrinkImage(bytes, options?)` → `{ bytes, format, width, height, animated, lossless }` — lossy

| Option             | Default      | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------ | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `maxSide`          | 2048         | Longest side after shrinking; mutually exclusive with `width`/`height`; never upscales                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `width` / `height` | —            | Target box (must be paired; mutually exclusive with `maxSide`). Use `fit: "contain"` (default) to fit inside the box, or `fit: "cover"` with `gravity` (`"center"` \| `"top"` \| `"bottom"` \| `"left"` \| `"right"` \| `{ x, y }` in `0..1`) to crop and fill exact aspect ratios (e.g. `192×192` square avatars) — streamed in-flight without a full-size copy                                                                                                                                                                                                                                                                              |
| `maxBytes`         | 1 MiB        | Hard ceiling. JPEG walks the quality ladder (80→72→65→58→50→42→35) at each resolution, then downscales ×0.8 and walks it again, down to a 256 px long side; PNG tries full color then 256 colors; animations reduce colors, then drop every other frame (delays summed, duration kept), then downscale. Throws if it cannot fit at the floor                                                                                                                                                                                                                                                                                                  |
| `format`           | `"auto"`     | `"auto"`: JPEG and opaque lossy WebP (`VP8 `) → JPEG; alpha or ≤ 256 colors → PNG; animations stay GIF or APNG; a PNG/GIF/VP8L with more colors becomes JPEG only if it looks photographic (fewer than 15% of pixels equal their left neighbor — screenshots and UI stay PNG). `"keep"`: same container as the input (throws on decode-only BMP/ICO; on a lossy WebP that fits without resizing, preserves the `VP8 ` bitstream, otherwise emits lossless `VP8L`). `"jpeg"` / `"png"` / `"gif"` / `"webp"` force (`"webp"` emits lossless `VP8L`; an animation forced to JPEG or WebP becomes its first frame; forced to PNG becomes an APNG) |
| `quality`          | `"balanced"` | JPEG starting point                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `keepMetadata`     | `false`      | As above (ICC kept by default); on the lossy path the EXIF orientation tag is rewritten to 1 because the rotation is baked into the pixels                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `maxPixels`        | 50 MP        | Decode guard, frames included                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

Output bytes are always freshly produced — never your original — so the result is safe to store and contains exactly the metadata you asked for. If the image already fits, it takes the lossless path (`lossless: true`, pixels identical); otherwise it is resized / re-quantized (`lossless: false`).

### `transformImage(bytes, options?)` → `{ bytes, format, width, height, animated, lossless }` — convert & transform

Cloudflare-style format conversion and geometry on the same streaming pipeline, without `shrinkImage`'s mandatory 2048 px / 1 MiB defaults:

```ts
import { transformImage } from "wimages";

const { bytes, format } = transformImage(uploadBytes, {
  width: 800,
  height: 600,
  fit: "cover", // "contain" | "cover" | "pad"
  accept: request.headers.get("accept") ?? undefined, // negotiates "webp" when supported
  rotate: 90, // 0 | 90 | 180 | 270 (composed with EXIF in O(1))
  anim: true, // false = first frame only (GIF / APNG / Animated WebP)
});
```

Supports `format` (`"auto" | "keep" | "webp" | "jpeg" | "png" | "gif"`), `accept`, `maxSide`, `width` and/or `height` (single-dimension proportional scaling), `fit` (`"contain" | "cover" | "pad"`), `gravity`, `crop`, `rotate` (`0 | 90 | 180 | 270`), `flip` (`"h" | "v"`), `upscale`, `background`, `quality` (`"small" | "balanced" | "high" | 1..100` for JPEG & lossy WebP), `anim`, optional `maxBytes`, `keepMetadata`, and `maxPixels`. Under `format: "webp"`, photos emit lossy `VP8 ` (+ lossless `ALPH` when transparent), graphics/UI emit lossless `VP8L`, and animations emit Animated WebP.

### Codecs

| Function                                                                            | Notes                                                                                                                                                                                                                                                                                                                           |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `probeImage(bytes, { maxPixels? })`                                                 | Header-only inspection with zero pixel decode → `{ format, width, height, animated, orientation }` (display/upright dimensions, EXIF/eXIf orientation applied) across PNG, APNG, JPEG, GIF, WebP (including animated), BMP, and ICO; enforces `maxPixels` and names unsupported formats (HEIC, AVIF, TIFF)                      |
| `decodeImage(bytes, { maxPixels? })`                                                | Sniffs PNG / JPEG / GIF / WebP / BMP / ICO, returns `{ image, format, animated }` — the first frame of an animation or highest-resolution ICO entry. `sniffImageFormat(bytes)` is exported separately; HEIC / AVIF / TIFF (and animated WebP) are named in the error                                                            |
| `resize(image, { maxSide } \| { width, height, fit?, gravity?, crop? })`            | Separable Lanczos3 (or `filter: "box"`), premultiplied alpha, returns the same object when nothing changes. `fit: "fill"` (default) \| `"contain"` \| `"cover"` (with `gravity` `"center" \| "top" \| "bottom" \| "left" \| "right" \| { x, y }`), optional `crop` rect, `upscale: false` by default                            |
| `encodePng(image, { colorType?, maxColors?, metadata? })`                           | `colorType` `"auto"` picks the smallest exact representation (gray content goes to gray, never to an indexed image with a PLTE it doesn't need); adaptive filters + level-6 deflate; `maxColors` 2–256 is lossy median-cut                                                                                                      |
| `decodePng(bytes, { maxPixels?, orientation? })`                                    | All color types and depths, Adam7, `tRNS`; 16-bit → 8-bit; first frame of an APNG; `eXIf` orientation applied like JPEG. libpng-style leniency: ancillary CRC errors skipped, bytes after `IEND` ignored, critical failures throw                                                                                               |
| `encodeJpeg(image, { quality?, chroma?, progressive?, background?, metadata? })`    | Baseline or progressive (libjpeg-turbo scan script), 4:2:0 / 4:2:2 / 4:4:4, alpha composited onto `background` (white), optional EXIF/ICC/XMP                                                                                                                                                                                   |
| `decodeJpeg(bytes, { maxPixels?, orientation?, upsample?, scale? })`                | Baseline + progressive, restart markers, 1/3/4 components (CMYK/YCCK via APP14), EXIF `orientation: "apply"` (default) \| `"ignore"`, `upsample: "fancy"` (libjpeg triangle filter, default) \| `"nearest"`, `scale: "1/1"` (default) \| `"1/2"` \| `"1/4"` \| `"1/8"` (DCT-domain shrink-on-load, matching `djpeg -scale`)     |
| `encodeGif(image \| frames, { maxColors?, loop?, palette?, dither? })`              | `palette: "local"` (per-frame tables when needed, default) \| `"global"`; per-frame `delay` (ms, rounded to 10 ms) / `disposal`; `loop` omitted = play once, `0` = forever, `n` = n times                                                                                                                                       |
| `decodeGif(bytes, { maxPixels? })`                                                  | GIF87a/89a, local + global tables, disposal 1–3, interlace, per-frame transparency → `{ width, height, frames, delays, loop }`; `delays` in ms (same unit as APNG; a file's 0 stays 0 — browsers show it as 100 ms)                                                                                                             |
| `decodeWebp(bytes, { maxPixels?, orientation? })`                                   | Still WebP: lossy `VP8 ` (RFC 6386, normal & simple loop filters, segmentation, multi-partition, `9:3:3:1` fancy 4:2:0 chroma upsampling matching Chrome/`dwebp`), `ALPH` (raw & VP8L-compressed, filters 0–3), lossless `VP8L` (RFC 9649, all 4 transforms + color cache + meta-Huffman, in-place ARGB→RGBA), EXIF orientation |
| `encodeWebp(image, { metadata? })`                                                  | Lossless WebP (`VP8L`, RFC 9649): 1/2/4/8-bit palette packing or Subtract-Green + 16×16 adaptive spatial Predictor + lazy LZ77, optional `VP8X` + `ICCP` / `EXIF` / `XMP `                                                                                                                                                      |
| `decodeBmp(bytes, { maxPixels? })` / `decodeIco(bytes, { maxPixels? })`             | BMP (1/4/8/16/24/32-bit, `BI_RGB`/`RLE4`/`RLE8`/`BITFIELDS`, top-down & bottom-up, row-streamed in `shrinkImage`) and ICO (PNG-wrapped & BMP-DIB + 1-bpp AND mask → `{ images }`). Converted to PNG/JPEG on `shrinkImage`                                                                                                       |
| `quantizeToPalette(data, width, height, n)`                                         | The median-cut used by `maxColors`                                                                                                                                                                                                                                                                                              |
| `encodeApng(frames, { loop? })` / `decodeApng(bytes, { maxPixels?, orientation? })` | APNG with the same frame planner as GIF (dirty rectangles, dispose/blend chosen per frame); decode composites like a browser → `{ width, height, frames, delays, loop }`. `isAnimatedPng(bytes)` checks for `acTL` without decoding                                                                                             |
| `transcodeJpeg(bytes, { progressive?, metadata?, maxPixels? })`                     | Lossless JPEG rewrite (`jpegtran -optimize [-progressive] -copy none`); what `optimizeImage` uses                                                                                                                                                                                                                               |
| `optimizeGif(bytes, { maxPixels? })`                                                | Lossless GIF frame re-plan → `{ bytes, changed }`; what `optimizeImage` uses (without its metadata stripping)                                                                                                                                                                                                                   |
| `readImageMetadata(bytes, { maxPixels? })`                                          | `{ exif?, icc?, xmp? }` raw payloads from PNG / JPEG / WebP; `exifOrientation(exif)` and `withExifOrientation(exif, n)` read and rewrite the orientation tag                                                                                                                                                                    |
| `fitSize(w, h, maxSide)`, `createPixelBuffer(w, h)`, `DEFAULT_MAX_PIXELS`           | The size math `resize` uses, a zeroed RGBA buffer, and the default decode budget (50,331,648)                                                                                                                                                                                                                                   |

Not supported, thrown immediately with a message that names the variant: arithmetic-coded, lossless (SOF3), hierarchical, and 12-bit JPEG; animated WebP; AVIF, HEIC, TIFF (iOS converts HEIC to JPEG at a file input that accepts `image/jpeg`).

## Subpath imports

The root export tree-shakes (`sideEffects: false`), and there are explicit entry points for bundler-less use or when you want intent visible:

| Import           | Contents                                                             |
| ---------------- | -------------------------------------------------------------------- |
| `wimages`        | everything, including `optimizeImage` / `shrinkImage`                |
| `wimages/png`    | `encodePng`, `decodePng`, `quantizeToPalette`, APNG, PNG metadata    |
| `wimages/jpeg`   | `encodeJpeg`, `decodeJpeg`, `transcodeJpeg`, JPEG metadata           |
| `wimages/gif`    | `encodeGif`, `decodeGif`, `optimizeGif`, `quantizeToPalette`         |
| `wimages/webp`   | `decodeWebp` (VP8 + VP8L + ALPH), `encodeWebp` (VP8L), WebP metadata |
| `wimages/resize` | `resize`, `fitSize`                                                  |

Sizes of the full module graph each entry pulls in (minified / gzip): `wimages` ~210 KB / 70.6 KB, `wimages/png` 55.7 / 19.5, `wimages/jpeg` 54.8 / 18.1 (no PNG inflater), `wimages/webp` 55.2 / 18.7, `wimages/gif` 23.6 / 9.2, `wimages/resize` 9.3 / 3.6.

## Scope and limits — read before adopting

**Synchronous, row-streaming internally.** The public API takes and returns `Uint8Array` synchronously (no `ReadableStream` chunking and no yielding — run it in a Worker, `worker_threads`, or a Workers/Convex isolate if a UI thread is nearby). Internally, `shrinkImage`, `decodeJpeg`, `decodePng`, `decodeWebp` (`VP8 `), and `resize` stream row-by-row through bounded ring buffers so large photos (21 MP+) resize without materializing a full-resolution RGBA buffer or a full Float32 intermediate.

**Memory** (beyond input + output):

| Operation                      | Extra memory                                                                                                                                                            |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `shrinkImage` (baseline JPEG)  | 2-MCU-row ring strip (~270 KB) + resize ring buffer (~0.6 MB) + resized RGBA (~11 MB at 2048 px) — **~26 MB extra RSS at 2048 px, ~6–7 MB at 192 px**                   |
| `shrinkImage` (progressive)    | Compact scaled coefficients (16 `Int16` + 8 B mask at 1/2, ~20 MB at 21 MP; 1 `Int16` at 1/8) + 2-MCU-row strip + resized RGBA — **~42 MB at 2048 px, ~7 MB at 192 px** |
| `shrinkImage` (sequential PNG) | 64 KB inflate window + 2 scanline rows (~45 KB) + resize ring buffer (~0.6 MB) + resized RGBA (~11 MB) — **~28 MB extra RSS on a 21 MP PNG**                            |
| `shrinkImage` (lossy VP8 WebP) | 2-macroblock-row sliding ring (~270 KB) + resize ring buffer (~0.6 MB) + resized RGBA (~11 MB) — **~24–45 MB extra RSS on a 21 MP lossy WebP**                          |
| `shrinkImage` (GIF / APNG)     | Single reusable full-size canvas + optional disposal backup, resized frame-by-frame into small output frames — **~34 MB extra RSS on a 40×640×480 GIF → 256 px**        |
| JPEG encode                    | 2 bytes per sample (`Int16` coefficients) + MCU scratch                                                                                                                 |
| JPEG decode                    | baseline: 2-MCU-row ring strip (~270 KB) directly into RGBA; progressive: 64 / 16 / 4 / 1 `Int16` per block by `scale` streamed through the same strip                  |
| PNG encode                     | row-streamed packing into filtered scanlines (1 × packed) + 256 KB reusable LZ77 workspace + growing output                                                             |
| PNG decode                     | sequential: 64 KB sliding-window inflate + 2 scanline rows (~130 KB) directly into RGBA; Adam7: inflated scanlines (≈ 1 × output)                                       |
| WebP decode                    | lossy `VP8 `: 2-macroblock-row sliding ring (~270 KB) directly into RGBA; lossless `VP8L`: single in-place ARGB→RGBA buffer (**~51 MB extra RSS at 12 MP**)             |
| `resize`                       | bounded ring buffer of `vert.maxCount` Float32 rows (~0.5 MB for 12–21 MP → 2048 px); cropped-out rows are skipped in O(1)                                              |
| `decodeGif` / `decodeApng`     | one full-canvas RGBA frame per output frame (`frames × width × height × 4`) + one index plane                                                                           |

Every 21 MP still photo format (baseline JPEG, progressive JPEG, sequential PNG, and lossy VP8 WebP) shrinks to 2048 px inside both a **64 MB Convex isolate** and a **128 MB Cloudflare Worker** (verified by `pnpm bench:mem:check`), and multi-frame GIF/APNG shrink streams frames one canvas at a time.

**Hostile input.** Every decoder (and `probeImage`) takes `{ maxPixels }` — default 50,331,648 (8192 × 6144; 48–50 MP phone photos such as 8160 × 6120 fit) — and it bounds the _total_ image pixels one call may materialize: every frame of a GIF/APNG counts. For JPEG it is width × height like everywhere else; the coefficient store adds at most 2 bytes per component sample on top (structurally bounded by the MCU-padded grid). It is checked immediately on the header (`IHDR` before CRC-checking `IDAT`/`fdAT`, JPEG `SOF` before any scan, GIF screen/frame descriptors, WebP `VP8X`/`VP8 `/`VP8L` with strict dimension matching, BMP/ICO DIB headers before allocating), so a 23-byte JPEG header, a 65535² PNG `IHDR`, or a 6 KB GIF with 250 tiny frames on a 512² canvas throws instead of reserving hundreds of MB. A JPEG with more than 100 scans, duplicate SOF/SOS component IDs, or invalid DHT/spectral headers throws, APP2 ICC chunks are capped at 255, and a scan whose entropy data runs out stops there instead of walking the whole image. PNG inflate is capped at the exact scanline size (`iCCP` at 4 MiB, `iTXt` at 16 MiB) with strict RFC 1951 Huffman validation, RFC 2083 bit-depth checks, and bounded APNG `fcTL` counts; WebP `VP8L` caps meta-Huffman groups to prevent LUT-amplification bombs; GIF LZW is capped at the frame rectangle. `shrinkImage` honors a `maxPixels` above the default all the way through the resize. Because `shrinkImage` streams baseline JPEG, sequential PNG, and lossy VP8 WebP straight into the resized buffer, 21 MP+ uploads fit a 128 MB Worker with default `maxPixels`; lower `maxPixels` (e.g. `16_000_000`) when calling raw `decodeImage` / `decodeJpeg` / `decodePng` / `decodeWebp` or accepting large multi-frame animations or progressive JPEGs in tight isolates.

**Throughput.** Pure JS, single-threaded. `pnpm bench` on a synthetic 4000×3000 (12 MP) photo and `pnpm bench:mem` on 5600×3750 (21 MP), Node 24, Apple Silicon (single-process `bench` / isolated subprocess `bench:mem`):

| Operation                              | Time              | Isolated extra RSS  | Output  |
| -------------------------------------- | ----------------- | ------------------- | ------- |
| `shrinkImage` (21 MP JPEG → 192×192\*) | ~79 ms            | +6 MB               | 2 KB    |
| `shrinkImage` (21 MP JPEG → 192 px)    | ~84 ms / ~73 ms\* | +7 MB / +7 MB       | 2 KB    |
| `decodeJpeg` (21 MP, `scale: "1/8"`)   | ~67 ms            | +3 MB               | 700×469 |
| `shrinkImage` (21 MP baseline JPEG)    | ~0.47 s           | +26 MB              | 169 KB  |
| `shrinkImage` (21 MP progressive)      | ~0.72 s           | +42 MB              | 169 KB  |
| `shrinkImage` (21 MP PNG screenshot†)  | ~0.84 s           | +27 MB              | 71 KB   |
| `shrinkImage` (21 MP VP8 WebP memory†) | ~0.66 s†          | +23 MB†             | 16 KB   |
| `shrinkImage` (40×640×480 GIF → 256)   | ~0.40 s           | +34 MB              | 64 KB   |
| `shrinkImage` (12 MP JPEG → 2048 px)   | ~0.73 s           | —                   | 268 KB  |
| `optimizeImage` (12 MP JPEG)           | ~0.32 s           | —                   | 1.8 MB  |
| `resize` (12 MP → 2048 px, Lanczos3)   | ~0.28 s           | +17 MB\*            |         |
| `encodeJpeg` balanced (12 MP)          | ~0.41 s           | —                   | 1.8 MB  |
| `encodeJpeg` high (12 MP, q90 4:4:4)   | ~0.72 s           | —                   | 4.4 MB  |
| `encodeJpeg` progressive (12 MP)       | ~1.04 s           | —                   | 1.7 MB  |
| `decodeJpeg` baseline / progressive    | ~0.29 s / ~0.50 s | +51 MB\* (baseline) |         |
| `encodePng` (12 MP, adaptive + L6)     | ~3.8 s            | —                   | 11.7 MB |
| `decodePng` (12 MP sequential)         | ~0.45 s           | +60 MB\*            |         |
| `encodeWebp` (12 MP lossless VP8L)     | ~2.9 s            | —                   | 8.9 MB  |
| `decodeWebp` (12 MP lossless VP8L)     | ~0.31 s           | +51 MB\*            |         |

\* `192×192` uses `{ width: 192, height: 192, fit: "cover", gravity: "top" }`; `21 MP → 192 px` is baseline / progressive (automatic 1/8 DCT shrink-on-load; progressive skips AC scans completely). Isolated extra RSS is `peakRss - baselineRss` measured in a fresh child process holding the input (`pnpm bench:mem`), so it includes the output RGBA buffer itself (12 MB for 2048×1536 resize, 47 MB for 12 MP decode). Budget 1.5–2× time on slower cloud vCPUs.

† Hermetic memory-ceiling fixtures in `scripts/bench_mem.ts`: the 21 MP PNG is a synthetic flat-band screenshot and the 21 MP VP8 WebP is a synthetic all-skip `DC_PRED` bitstream (zero external `cwebp` binary in CI, exercising the full 2-MB-row ring + loop filter + fancy 4:2:0 upsampling). On a real `cwebp -q 80` 21 MP noisy photo (2.98 MB input), `shrinkImage → 2048` measures **~1.18 s / +45 MB extra RSS** (172 KB JPEG out).

Fine for edge functions, upload paths, and anywhere native binaries are off the table. Not for a hot path doing hundreds of photos per second on one core.

## Design notes

Decisions and their reasons live in `ledger-<format>.md` on GitHub: [PNG](https://github.com/danieljohnsxd/wimages/blob/main/ledger-png.md), [JPEG](https://github.com/danieljohnsxd/wimages/blob/main/ledger-jpeg.md), [GIF](https://github.com/danieljohnsxd/wimages/blob/main/ledger-gif.md), [APNG](https://github.com/danieljohnsxd/wimages/blob/main/ledger-apng.md), [WebP](https://github.com/danieljohnsxd/wimages/blob/main/ledger-webp.md), [image (shrink/resize)](https://github.com/danieljohnsxd/wimages/blob/main/ledger-image.md), and [review](https://github.com/danieljohnsxd/wimages/blob/main/ledger-review.md) — the five-lens review (HN skeptic, hostile input, edge cases, test suite, differential oracle) and what it caught. [`AGENTS.md`](https://github.com/danieljohnsxd/wimages/blob/main/AGENTS.md) (imported by `CLAUDE.md`) has the engineering constraints, hill-climbing workflow, and API philosophy.

## Development

```bash
pnpm check           # oxfmt --check + oxlint (type-aware)
pnpm test            # tsdown build + node --test (pass tests/<file>.ts for one file)
pnpm build           # dist/
pnpm bench           # README throughput table (--filter, --runs N, --json, --save, --compare)
pnpm bench:mem       # isolated subprocess peak RSS at 21 MP & 12 MP
pnpm bench:mem:check # enforce 21 MP / 12 MP peak memory ceilings
pnpm bench:check     # perf + 21 MP memory regression guards (not part of pnpm test)
```

Node ≥ 24 and pnpm for development (tests run `.ts` directly); the emitted ESM needs Node ≥ 22. Tests import the public API from `dist/` (including each subpath); fixtures (libjpeg-turbo outputs, independently written PNGs, hand-built streams) are embedded, and `node:zlib` is the only external oracle used at test time — every PNG the encoder produces in the suite is inflated by it.

MIT.
