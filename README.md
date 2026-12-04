# wimages

Pure TypeScript image codecs and a photo-upload shrinker. PNG, APNG, JPEG, GIF; ES2022 ESM; typed arrays in and out. No Rust, no WASM, no canvas, no `node:*` — the same build runs in Node 22+, Deno, Bun, Cloudflare Workers, Convex actions, Web Workers, and evergreen browsers.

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

- **Use it** where native image libraries are unavailable or unwelcome: Cloudflare Workers, Convex actions, Deno Deploy, a Web Worker, an edge function, a server that should not ship libvips. It is the upload path — `shrinkImage` before storing, `optimizeImage` for lossless archiving.
- **Use `sharp`/libvips instead** when you run on a normal server and process many images per second: native is 5–10× faster and has more formats. In a browser, a `<canvas>` re-encode is faster for a one-off resize, but it drops animation and metadata choices and gives you no byte budget.
- **Not for** WebP / AVIF / HEIC output, thumbnail sprites, or color management. Decoding WebP / AVIF / HEIC throws a named error.
- **Bytes that are not images** (JSON, logs, archives): use the sibling packages — [`wgzip`](https://www.npmjs.com/package/wgzip) for gzip/deflate everywhere, [`wzstd`](https://www.npmjs.com/package/wzstd) for zstd. Already-compressed images do not get smaller under either.

An agent skill ships in the package: [`skills/image-uploads/SKILL.md`](skills/image-uploads/SKILL.md).

## Which format?

`shrinkImage` picks for you (`format: "auto"`); this is the rule it follows, and the one to follow if you choose yourself:

| Content                                       | Format                          | Why                                                                                                                |
| --------------------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Photo (camera, many colors, no alpha)         | JPEG                            | Smallest at a quality nobody notices; every viewer opens it                                                        |
| Screenshot, UI, diagram, logo, text           | PNG                             | Lossless; flat areas compress far better than JPEG and stay sharp                                                  |
| Anything with transparency                    | PNG                             | JPEG has no alpha (it would be composited on white)                                                                |
| Animation, memes, reaction GIFs               | GIF                             | Plays everywhere; an animated upload stays an animation (not a video, not a still)                                 |
| Animated sticker / emoji with real alpha      | APNG (`format: "png"` on a GIF) | 8-bit alpha and full color; the sticker format of Discord, iMessage, Signal; non-APNG viewers show the first frame |
| Archive, "make it smaller but change nothing" | `optimizeImage` (same format)   | Pixel-identical; JPEG is rewritten at the coefficient level, never re-quantized                                    |

WebP, AVIF and HEIC are not output formats here: there is no pure-JS encoder worth shipping for them, and JPEG/PNG/GIF open everywhere an upload ends up. iPhone HEIC photos arrive as JPEG when the file input accepts `image/jpeg`.

## Design choices

- **Two verbs, split by loss.** `optimizeImage` never changes a pixel; `shrinkImage` does whatever it takes to fit `maxSide` / `maxBytes`. A flag that silently changes what "optimize" means was rejected.
- **Opinionated defaults, few options.** 2048 px, 1 MiB, JPEG q80 4:2:0, PNG for graphics and alpha, animations stay animated. Presets (`"fast" | "strong"`, `"small" | "balanced" | "high"`) instead of numeric levels, because a pure-JS codec has only a couple of boundaries worth naming.
- **Privacy by default, colors intact.** EXIF (GPS, device, time), XMP and text chunks are stripped unless `keepMetadata: true` — including when `optimizeImage` cannot beat the input and hands back the original bytes (they are stripped in place first). The ICC profile is kept: it defines the colors (Display P3 photos and screenshots go dull without it) and says nothing about the user. Orientation is kept as a tag or baked into the pixels.
- **Safety caps are fixed, not knobs.** One `maxPixels` budget (default 50 MP) on every decoder, counted before allocating; JPEG files with more than 100 scans are rejected (libjpeg-turbo's fuzzing limit); every inflate is capped at the size the header promised.

The codecs underneath are exported too:

```ts
import { decodeImage, resize, encodeJpeg, encodePng, encodeGif, decodeGif } from "wimages";

const { image, format, animated } = decodeImage(bytes); // sniffs PNG / JPEG / GIF, applies EXIF orientation, first frame of animations
const small = resize(image, { maxSide: 1024 }); // Lanczos3, premultiplied alpha, never upscales
const jpg = encodeJpeg(small, { quality: "balanced" }); // "small" | "balanced" | "high" | number
const png = encodePng(small, { effort: "strong" }); // "fast" (default) | "strong"
const gif = encodeGif([frameA, frameB], { loop: 0, dither: "floyd-steinberg" }); // loop 0 = forever; omit = play once
```

`PixelBuffer` is `{ width, height, data }` — packed 8-bit RGBA, 4 bytes per pixel, row-major. Pass your own `Uint8Array`; `createPixelBuffer` just allocates zeros.

## Presets, not knobs

Numeric scales like zlib's 0–9 or zstd's −8…22 belong to the implementation. A pure-JS codec has only a couple of boundaries the runtime actually exposes, so the API names those and nothing else:

| Option               | Values                                | Default      | What it means                                                                                                                     |
| -------------------- | ------------------------------------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `encodePng.effort`   | `"fast"` \| `"strong"`                | `"fast"`     | fast: fixed filter, level-2 deflate. strong: adaptive filters + lazy LZ77, 15–60% smaller, ~5× slower — what `optimizeImage` uses |
| `encodeJpeg.quality` | `"small"` \| `"balanced"` \| `"high"` | `"balanced"` | small = q65 4:2:0, balanced = q80 4:2:0, high = q90 4:4:4. A number is the IJG 1–100 scale                                        |
| `encodeGif.dither`   | `"none"` \| `"floyd-steinberg"`       | `"none"`     | error diffusion for photographic content                                                                                          |

Optimized Huffman tables are always on for JPEG; there is no option because there is no reason to turn them off.

## API

### `optimizeImage(bytes, options?)` → `{ bytes, format, animated, changed }` — lossless

Identical pixels, smaller file. PNG is re-encoded at `"strong"` with the smallest exact color type; JPEG is re-entropy-coded at the coefficient level (`transcodeJpeg` — what `jpegtran -optimize` does; no decode, no generation loss; `progressive: true` optional); animated GIF and APNG are re-planned frame by frame (dirty rectangles, duplicate frames merged — what `gifsicle -O3` does); 16-bit PNG keeps its samples. If the rewrite would not be smaller, your original bytes come back — with their EXIF / XMP / text segments cut out in place unless `keepMetadata: true` (`changed: true`), or untouched when there was nothing to cut (`changed: false`).

| Option         | Default | Notes                                                                                                                                                                                             |
| -------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `keepMetadata` | `false` | `false` strips EXIF / XMP / comments / text chunks and keeps the ICC profile (JPEG and PNG keep a one-tag orientation EXIF so the file still displays upright). `true` carries everything through |
| `progressive`  | `false` | JPEG only                                                                                                                                                                                         |
| `maxPixels`    | 50 MP   | Decode guard: total pixels the call may materialize, frames included (see _Hostile input_)                                                                                                        |

### `shrinkImage(bytes, options?)` → `{ bytes, format, width, height, animated, lossless }` — lossy

| Option             | Default      | Notes                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------ | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `maxSide`          | 2048         | Longest side after shrinking; mutually exclusive with `width`/`height`; never upscales                                                                                                                                                                                                                                                                                                                                              |
| `width` / `height` | —            | Target box (must be paired; mutually exclusive with `maxSide`). Use `fit: "contain"` (default) to fit inside the box, or `fit: "cover"` with `gravity` (`"center"` \| `"top"` \| `"bottom"` \| `"left"` \| `"right"` \| `{ x, y }` in `0..1`) to crop and fill exact aspect ratios (e.g. `192×192` square avatars) — streamed in-flight without a full-size copy                                                                    |
| `maxBytes`         | 1 MiB        | Hard ceiling. JPEG walks the quality ladder (80→72→65→58→50→42→35) at each resolution, then downscales ×0.8 and walks it again, down to a 256 px long side; PNG tries full color then 256 colors; animations reduce colors, then drop every other frame (delays summed, duration kept), then downscale. Throws if it cannot fit at the floor                                                                                        |
| `format`           | `"auto"`     | `"auto"`: JPEG stays JPEG; alpha or ≤ 256 colors → PNG; animations stay GIF or APNG; a PNG/GIF with more colors becomes JPEG only if it looks photographic (fewer than 15% of pixels equal their left neighbor — screenshots and UI stay PNG). `"keep"`: same container as the input, whatever the content. `"jpeg"` / `"png"` / `"gif"` force (an animation forced to JPEG becomes its first frame; forced to PNG becomes an APNG) |
| `quality`          | `"balanced"` | JPEG starting point                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `keepMetadata`     | `false`      | As above (ICC kept by default); on the lossy path the EXIF orientation tag is rewritten to 1 because the rotation is baked into the pixels                                                                                                                                                                                                                                                                                          |
| `maxPixels`        | 50 MP        | Decode guard, frames included                                                                                                                                                                                                                                                                                                                                                                                                       |

Output bytes are always freshly produced — never your original — so the result is safe to store and contains exactly the metadata you asked for. If the image already fits, it takes the lossless path (`lossless: true`, pixels identical); otherwise it is resized / re-quantized (`lossless: false`).

### Codecs

| Function                                                                       | Notes                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `probeImage(bytes, { maxPixels? })`                                            | Header-only inspection with zero pixel decode → `{ format, width, height, animated, orientation }` (display/upright dimensions, EXIF/eXIf orientation applied); enforces `maxPixels` and names unsupported formats (WebP, HEIC, AVIF, BMP, TIFF)                                                                            |
| `decodeImage(bytes, { maxPixels? })`                                           | Sniffs the format, returns `{ image, format, animated }` — the first frame of an animation, with `animated: true` so you know. `sniffImageFormat(bytes)` is exported separately; WebP / HEIC / AVIF / BMP / TIFF are named in the error                                                                                     |
| `resize(image, { maxSide } \| { width, height, fit?, gravity?, crop? })`       | Separable Lanczos3 (or `filter: "box"`), premultiplied alpha, returns the same object when nothing changes. `fit: "fill"` (default) \| `"contain"` \| `"cover"` (with `gravity` `"center" \| "top" \| "bottom" \| "left" \| "right" \| { x, y }`), optional `crop` rect, `upscale: false` by default                        |
| `encodePng(image, { effort?, colorType?, maxColors? })`                        | `colorType` `"auto"` picks the smallest exact representation (gray content goes to gray, never to an indexed image with a PLTE it doesn't need); `maxColors` 2–256 is lossy median-cut                                                                                                                                      |
| `decodePng(bytes, { maxPixels?, orientation? })`                               | All color types and depths, Adam7, `tRNS`; 16-bit → 8-bit; first frame of an APNG; `eXIf` orientation applied like JPEG. libpng-style leniency: ancillary CRC errors skipped, bytes after `IEND` ignored, critical failures throw                                                                                           |
| `encodeJpeg(image, { quality?, chroma?, progressive?, background? })`          | Baseline or progressive (libjpeg-turbo scan script), 4:2:0 / 4:2:2 / 4:4:4, alpha composited onto `background` (white)                                                                                                                                                                                                      |
| `decodeJpeg(bytes, { maxPixels?, orientation?, upsample?, scale? })`           | Baseline + progressive, restart markers, 1/3/4 components (CMYK/YCCK via APP14), EXIF `orientation: "apply"` (default) \| `"ignore"`, `upsample: "fancy"` (libjpeg triangle filter, default) \| `"nearest"`, `scale: "1/1"` (default) \| `"1/2"` \| `"1/4"` \| `"1/8"` (DCT-domain shrink-on-load, matching `djpeg -scale`) |
| `encodeGif(image \| frames, { maxColors?, loop?, palette?, dither? })`         | `palette: "local"` (per-frame tables when needed, default) \| `"global"`; per-frame `delay` (ms, rounded to 10 ms) / `disposal`; `loop` omitted = play once, `0` = forever, `n` = n times                                                                                                                                   |
| `decodeGif(bytes, { maxPixels? })`                                             | GIF87a/89a, local + global tables, disposal 1–3, interlace, per-frame transparency → `{ width, height, frames, delays, loop }`; `delays` in ms (same unit as APNG; a file's 0 stays 0 — browsers show it as 100 ms)                                                                                                         |
| `quantizeToPalette(data, width, height, n)`                                    | The median-cut used by `maxColors`                                                                                                                                                                                                                                                                                          |
| `encodeApng(frames, { loop?, effort? })` / `decodeApng(bytes, { maxPixels? })` | APNG with the same frame planner as GIF (dirty rectangles, dispose/blend chosen per frame); decode composites like a browser → `{ width, height, frames, delays, loop }`. `isAnimatedPng(bytes)` checks for `acTL` without decoding                                                                                         |
| `transcodeJpeg(bytes, { progressive?, metadata?, maxPixels? })`                | Lossless JPEG rewrite (`jpegtran -optimize [-progressive] -copy none`); what `optimizeImage` uses                                                                                                                                                                                                                           |
| `optimizeGif(bytes, { maxPixels? })`                                           | Lossless GIF frame re-plan → `{ bytes, changed }`; what `optimizeImage` uses (without its metadata stripping)                                                                                                                                                                                                               |
| `readImageMetadata(bytes, { maxPixels? })`                                     | `{ exif?, icc?, xmp? }` raw payloads from PNG / JPEG; `exifOrientation(exif)` and `withExifOrientation(exif, n)` read and rewrite the orientation tag                                                                                                                                                                       |
| `fitSize(w, h, maxSide)`, `createPixelBuffer(w, h)`, `DEFAULT_MAX_PIXELS`      | The size math `resize` uses, a zeroed RGBA buffer, and the default decode budget (50,331,648)                                                                                                                                                                                                                               |

Not supported, thrown immediately with a message that names the variant: arithmetic-coded, lossless (SOF3), hierarchical, and 12-bit JPEG; WebP, AVIF, HEIC, BMP, TIFF (iOS converts HEIC to JPEG at a file input that accepts `image/jpeg`).

## Subpath imports

The root export tree-shakes (`sideEffects: false`), and there are explicit entry points for bundler-less use or when you want intent visible:

| Import           | Contents                                                          |
| ---------------- | ----------------------------------------------------------------- |
| `wimages`        | everything, including `optimizeImage` / `shrinkImage`             |
| `wimages/png`    | `encodePng`, `decodePng`, `quantizeToPalette`, APNG, PNG metadata |
| `wimages/jpeg`   | `encodeJpeg`, `decodeJpeg`, `transcodeJpeg`, JPEG metadata        |
| `wimages/gif`    | `encodeGif`, `decodeGif`, `optimizeGif`, `quantizeToPalette`      |
| `wimages/resize` | `resize`, `fitSize`                                               |

Sizes of the full module graph each entry pulls in (minified / gzip): `wimages` ~151 KB / 51 KB, `wimages/png` 56 / 19, `wimages/jpeg` 55 / 18 (no PNG inflater), `wimages/gif` 24 / 9, `wimages/resize` 9 / 3.6.

## Scope and limits — read before adopting

**Synchronous, row-streaming internally.** The public API takes and returns `Uint8Array` synchronously (no `ReadableStream` chunking and no yielding — run it in a Worker, `worker_threads`, or a Workers/Convex isolate if a UI thread is nearby). Internally, `shrinkImage`, `decodeJpeg`, `decodePng`, and `resize` stream row-by-row through bounded ring buffers so large photos (21 MP+) resize without materializing a full-resolution RGBA buffer or a full Float32 intermediate.

**Memory** (beyond input + output):

| Operation                      | Extra memory                                                                                                                                                            |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `shrinkImage` (baseline JPEG)  | 2-MCU-row ring strip (~270 KB) + resize ring buffer (~0.6 MB) + resized RGBA (~11 MB at 2048 px) — **~25 MB extra RSS at 2048 px, ~7–8 MB at 192 px**                   |
| `shrinkImage` (progressive)    | Compact scaled coefficients (16 `Int16` + 8 B mask at 1/2, ~20 MB at 21 MP; 1 `Int16` at 1/8) + 2-MCU-row strip + resized RGBA — **~44 MB at 2048 px, ~9 MB at 192 px** |
| `shrinkImage` (sequential PNG) | 64 KB inflate window + 2 scanline rows (~45 KB) + resize ring buffer (~0.6 MB) + resized RGBA (~11 MB) — **~39 MB extra RSS on a 21 MP PNG**                            |
| `shrinkImage` (GIF / APNG)     | Single reusable full-size canvas + optional disposal backup, resized frame-by-frame into small output frames — **~38 MB extra RSS on a 40×640×480 GIF → 256 px**        |
| JPEG encode                    | 2 bytes per sample (`Int16` coefficients) + MCU scratch                                                                                                                 |
| JPEG decode                    | baseline: 2-MCU-row ring strip (~270 KB) directly into RGBA; progressive: 64 / 16 / 4 / 1 `Int16` per block by `scale` streamed through the same strip                  |
| PNG encode                     | row-streamed packing into filtered scanlines (1 × packed) + 256 KB reusable LZ77 workspace + growing output                                                             |
| PNG decode                     | sequential: 64 KB sliding-window inflate + 2 scanline rows (~130 KB) directly into RGBA; Adam7: inflated scanlines (≈ 1 × output)                                       |
| `resize`                       | bounded ring buffer of `vert.maxCount` Float32 rows (~0.5 MB for 12–21 MP → 2048 px); cropped-out rows are skipped in O(1)                                              |
| `decodeGif` / `decodeApng`     | one full-canvas RGBA frame per output frame (`frames × width × height × 4`) + one index plane                                                                           |

Every 21 MP still photo format (baseline JPEG, progressive JPEG, and sequential PNG) shrinks to 2048 px inside both a **64 MB Convex isolate** and a **128 MB Cloudflare Worker** (verified by `pnpm bench:mem:check`), and multi-frame GIF/APNG shrink streams frames one canvas at a time.

**Hostile input.** Every decoder (and `probeImage`) takes `{ maxPixels }` — default 50,331,648 (8192 × 6144; 48–50 MP phone photos such as 8160 × 6120 fit) — and it bounds the _total_ image pixels one call may materialize: every frame of a GIF/APNG counts. For JPEG it is width × height like everywhere else; the coefficient store adds at most 2 bytes per component sample on top (structurally bounded by the MCU-padded grid). It is checked immediately on the header (`IHDR` before CRC-checking `IDAT`/`fdAT`, JPEG `SOF` before any scan, GIF screen/frame descriptors before canvas allocation), so a 23-byte JPEG header, a 65535² PNG `IHDR`, or a 6 KB GIF with 250 tiny frames on a 512² canvas throws instead of reserving hundreds of MB. A JPEG with more than 100 scans, duplicate SOF/SOS component IDs, or invalid DHT/spectral headers throws, APP2 ICC chunks are capped at 255, and a scan whose entropy data runs out stops there instead of walking the whole image. PNG inflate is capped at the exact scanline size (`iCCP` at 4 MiB, `iTXt` at 16 MiB) with strict RFC 1951 Huffman validation, RFC 2083 bit-depth checks, and bounded APNG `fcTL` counts; GIF LZW is capped at the frame rectangle. `shrinkImage` honors a `maxPixels` above the default all the way through the resize. Because `shrinkImage` streams baseline JPEG and sequential PNG straight into the resized buffer, 21 MP+ uploads fit a 128 MB Worker with default `maxPixels`; lower `maxPixels` (e.g. `16_000_000`) when calling raw `decodeImage` / `decodeJpeg` / `decodePng` or accepting large multi-frame animations or progressive JPEGs in tight isolates.

**Throughput.** Pure JS, single-threaded. `pnpm bench` on a synthetic 4000×3000 (12 MP) photo and `pnpm bench:mem` on 5600×3750 (21 MP), Node 24, Apple Silicon (single-process `bench` / isolated subprocess `bench:mem`):

| Operation                              | Time              | Isolated extra RSS  | Output  |
| -------------------------------------- | ----------------- | ------------------- | ------- |
| `shrinkImage` (21 MP JPEG → 192×192\*) | ~80 ms            | +7 MB               | 2 KB    |
| `shrinkImage` (21 MP JPEG → 192 px)    | ~81 ms / ~68 ms\* | +8 MB / +9 MB       | 2 KB    |
| `decodeJpeg` (21 MP, `scale: "1/8"`)   | ~68 ms            | +5 MB               | 700×469 |
| `shrinkImage` (21 MP baseline JPEG)    | ~0.44 s           | +25 MB              | 169 KB  |
| `shrinkImage` (21 MP progressive)      | ~0.72 s           | +44 MB              | 169 KB  |
| `shrinkImage` (21 MP sequential PNG)   | ~1.27 s           | +39 MB              | 65 KB   |
| `shrinkImage` (40×640×480 GIF → 256)   | ~0.41 s           | +38 MB              | 64 KB   |
| `shrinkImage` (12 MP JPEG → 2048 px)   | ~0.65 s           | —                   | 268 KB  |
| `optimizeImage` (12 MP JPEG)           | ~0.22 s           | —                   | 1.8 MB  |
| `resize` (12 MP → 2048 px, Lanczos3)   | ~0.26 s           | +18 MB\*            |         |
| `encodeJpeg` balanced (12 MP)          | ~0.39 s           | —                   | 1.8 MB  |
| `encodeJpeg` high (12 MP, q90 4:4:4)   | ~0.70 s           | —                   | 4.4 MB  |
| `encodeJpeg` progressive (12 MP)       | ~0.99 s           | —                   | 1.7 MB  |
| `decodeJpeg` baseline / progressive    | ~0.29 s / ~0.46 s | +52 MB\* (baseline) |         |
| `encodePng` fast (12 MP, default)      | ~0.81 s           | —                   | 13.5 MB |
| `encodePng` strong (12 MP)             | ~5.2 s            | —                   | 11.1 MB |
| `decodePng` (12 MP sequential)         | ~0.50 s           | +61 MB\*            |         |

\* `192×192` uses `{ width: 192, height: 192, fit: "cover", gravity: "top" }`; `21 MP → 192 px` is baseline / progressive (automatic 1/8 DCT shrink-on-load; progressive skips AC scans completely). Isolated extra RSS is `peakRss - baselineRss` measured in a fresh child process holding the input (`pnpm bench:mem`), so it includes the output RGBA buffer itself (12 MB for 2048×1536 resize, 47 MB for 12 MP decode). Budget 1.5–2× time on slower cloud vCPUs.

Fine for edge functions, upload paths, and anywhere native binaries are off the table. Not for a hot path doing hundreds of photos per second on one core.

## Design notes

Decisions and their reasons live in `ledger-<format>.md`: [PNG](ledger-png.md), [JPEG](ledger-jpeg.md), [GIF](ledger-gif.md), [APNG](ledger-apng.md), [image (shrink/resize)](ledger-image.md), and [review](ledger-review.md) — the five-lens review (HN skeptic, hostile input, edge cases, test suite, differential oracle) and what it caught. `AGENTS.md` (imported by `CLAUDE.md`) has the engineering constraints, hill-climbing workflow, and API philosophy.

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
