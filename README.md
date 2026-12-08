# wimages

**Image uploads for every JavaScript runtime.** One call turns any photo,
screenshot or GIF into an upright, privacy-safe file that fits your size and
byte budget, in pure TypeScript. It runs where `sharp` can't: Cloudflare
Workers, Convex, Deno Deploy, browsers and Web Workers, as well as Node, Bun
and Deno.

```bash
pnpm add wimages
```

```ts
import { shrinkImage } from "wimages";

const { bytes, format, width, height } = shrinkImage(upload, {
  maxSide: 2048,
  maxBytes: 1 << 20,
});
```

## Why wimages

Handling an upload properly means more than resizing. The photo has to come
out upright, keep its colors, lose the GPS coordinates in its EXIF, stay
animated if it was animated, and land under a size limit in a format every
viewer opens. The usual tools fall short outside a regular server:

- **`sharp` / libvips** is native: no Workers, no Convex, no browser.
- **WASM codecs** need async instantiation and bundled `.wasm` assets, and
  WebAssembly memory never shrinks once grown, which hurts in a 64 MB or
  128 MB isolate.
- **`<canvas>`** only exists in browsers, drops animation and metadata
  control, and gives you no byte budget.

wimages does the whole job as a plain ES module:

- **Right by default.** Upright pixels, ICC profile kept, EXIF and XMP
  stripped, animations kept, JPEG for photos and PNG for screenshots and
  transparency.
- **Hits a byte budget.** `maxBytes` steps down quality, colors and frames,
  then size, until the file fits.
- **Fits in small isolates.** Large photos stream through the resizer, so a
  21 MP upload shrinks in a 64 MB Convex action or a 128 MB Worker.
- **Safe on hostile input.** Every decoder checks dimensions against
  `maxPixels` (default 50 MP, animation frames included) before allocating.
- **Small.** 70.6 KB gzipped for everything, 18–19 KB per codec.

## Streaming

The API is synchronous, bytes in and bytes out, but large images never exist
at full size in memory. `shrinkImage` decodes row by row straight into a
ring-buffer resizer:

- **JPEG**, baseline and progressive, decodes two MCU rows at a time, and
  shrinks during decode (1/2, 1/4 or 1/8 in the DCT domain) when the target is
  small. A 21 MP photo becomes a 192 px avatar in 79 ms with 6 MB extra.
- **PNG** inflates through a 64 KB window, two scanlines at a time.
- **Lossy WebP** decodes two macroblock rows at a time; **BMP** streams rows.
- **GIF and APNG** reuse one canvas, frame by frame.
- **`resize`** keeps only the rows the Lanczos3 filter needs, and skips
  cropped-out rows entirely.

## More than shrinking

| Function         | Does                                                                          |
| ---------------- | ----------------------------------------------------------------------------- |
| `shrinkImage`    | Fit a size and byte budget for storage                                        |
| `optimizeImage`  | Same pixels, smaller file (lossless; JPEG rewritten at the coefficient level) |
| `transformImage` | Resize, crop, rotate, flip and convert, with `Accept`-based WebP negotiation  |
| `probeImage`     | Format, upright size and animation from the header alone                      |

```ts
// A Worker serving thumbnails: WebP to browsers that accept it.
const { bytes, format } = transformImage(original, {
  width: 400,
  height: 400,
  fit: "cover",
  accept: request.headers.get("accept") ?? undefined,
});
```

| Format | Decode                                        | Encode                                    |
| ------ | --------------------------------------------- | ----------------------------------------- |
| JPEG   | baseline, progressive, CMYK, EXIF orientation | baseline, progressive, lossless re-encode |
| PNG    | every color type and depth, interlaced, APNG  | smallest exact color type, APNG           |
| GIF    | animated                                      | animated, optional dithering              |
| WebP   | lossy, lossless, alpha, animated              | lossy, lossless, animated                 |
| BMP    | 1–32 bit, RLE                                 | —                                         |
| ICO    | PNG and BMP entries                           | —                                         |

The codecs (`decodeJpeg`, `encodePng`, `encodeGif`, `decodeWebp`, `resize`, …)
are exported from the root and from `wimages/png`, `wimages/jpeg`,
`wimages/gif`, `wimages/webp` and `wimages/resize`. JPEG quality is
`"small" | "balanced" | "high"` (or 1–100); there are no effort levels. Every
option is documented in the types.

## Benchmarks

Node 24, Apple Silicon, single thread. Extra memory measured in an isolated
process.

| Operation                         | Time   | Extra memory |
| --------------------------------- | ------ | ------------ |
| `shrinkImage` 21 MP JPEG → 2048   | 0.47 s | +26 MB       |
| `shrinkImage` 21 MP JPEG → avatar | 79 ms  | +6 MB        |
| `shrinkImage` 21 MP PNG → 2048    | 0.84 s | +27 MB       |
| `optimizeImage` 12 MP JPEG        | 0.32 s | —            |
| `encodeJpeg` 12 MP, balanced      | 0.41 s | —            |
| `encodePng` 12 MP                 | 3.8 s  | —            |

Full tables, every option, memory per operation and limits:
[`docs/reference.md`](docs/reference.md). Codec decisions: `ledger-*.md`.

## When to use something else

- **A regular server with volume?** `sharp` is 5–10× faster.
- **AVIF or HEIC?** Not supported; decoding them throws a named error. iOS
  sends JPEG when the file input accepts `image/jpeg`.
- **On a UI thread?** Everything is synchronous and CPU-bound; use a Worker.

## Development

```bash
pnpm install
pnpm build && pnpm check   # oxfmt, oxlint, tsc
pnpm test                  # node:test; node:zlib and embedded fixtures as oracles
pnpm bench:mem:check       # memory ceilings for 21 MP uploads
```

Development needs Node 24 or newer. Conventions: [`AGENTS.md`](AGENTS.md).

## License

MIT
