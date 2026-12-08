# wimages

Pure TypeScript image codecs and an upload shrinker. PNG, APNG, JPEG, GIF and
WebP decode and encode, plus BMP and ICO decode. No WASM, no canvas, no native
dependencies: the same ESM build runs on Node ≥ 22, Deno, Bun, Cloudflare
Workers, Convex and browsers.

```bash
pnpm add wimages
```

## Use

```ts
import { shrinkImage } from "wimages";

// ≤ 2048 px, ≤ 1 MiB, upright, EXIF/GPS stripped, ICC kept, animations stay animated.
const { bytes, format, width, height } = shrinkImage(upload, {
  maxSide: 2048,
  maxBytes: 1 << 20,
});
```

| Function         | Does                                                                          |
| ---------------- | ----------------------------------------------------------------------------- |
| `shrinkImage`    | Fit a size and byte budget; picks JPEG for photos, PNG for graphics/alpha     |
| `optimizeImage`  | Same pixels, smaller file (lossless; JPEG rewritten at the coefficient level) |
| `transformImage` | Resize, crop, rotate, flip and convert, with `Accept`-based WebP negotiation  |
| `probeImage`     | Format, upright size and animation from the header, without decoding          |

The codecs are exported too (`decodeJpeg`, `encodePng`, `encodeGif`,
`decodeWebp`, `resize`, …), from the root or from `wimages/png`,
`wimages/jpeg`, `wimages/gif`, `wimages/webp` and `wimages/resize`. Every
option is documented in the type declarations.

## Defaults

- **Presets, not levels.** JPEG `quality` is `"small" | "balanced" | "high"`
  (or 1–100); PNG, APNG and lossless WebP use one tuned encoder.
- **Private metadata stripped** (EXIF, XMP, text) unless `keepMetadata: true`.
  The ICC profile is kept because it defines the colors.
- **Hostile input is bounded.** Every decoder checks `maxPixels` (default
  50 MP, all animation frames counted) against the header before allocating.
- **Streams large photos.** A 21 MP JPEG shrinks inside a 64 MB isolate.

## Benchmarks

Node 24, Apple Silicon, single thread. Extra RSS measured in an isolated process.

| Operation                         | Time   | Extra RSS |
| --------------------------------- | ------ | --------- |
| `shrinkImage` 21 MP JPEG → 2048   | 0.47 s | +26 MB    |
| `shrinkImage` 21 MP JPEG → avatar | 79 ms  | +6 MB     |
| `shrinkImage` 21 MP PNG → 2048    | 0.84 s | +27 MB    |
| `optimizeImage` 12 MP JPEG        | 0.32 s | —         |
| `encodeJpeg` 12 MP, balanced      | 0.41 s | —         |
| `encodePng` 12 MP                 | 3.8 s  | —         |

70.6 KB gzipped for everything; 18–19 KB per codec subpath.

## When not to use it

- **A normal server with volume?** `sharp` (libvips) is 5–10× faster.
- **AVIF or HEIC?** Not supported; decoding them throws a named error.
- **On a UI thread?** Everything is synchronous and CPU-bound; use a Worker.

Full option tables, limits, memory and the complete benchmark table:
[`docs/reference.md`](docs/reference.md). Codec decisions: `ledger-*.md`.

## Development

```bash
pnpm install
pnpm build && pnpm check   # oxfmt, oxlint, tsc
pnpm test                  # node:test; node:zlib and embedded fixtures as oracles
```

Development needs Node ≥ 24. Conventions: [`AGENTS.md`](AGENTS.md).

## License

MIT
