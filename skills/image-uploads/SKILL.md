---
name: image-uploads
description: Shrink, optimize, or pick the format for user-uploaded images (JPEG, PNG, GIF, APNG) with the pure-TypeScript `wimages` package — no native deps, runs in Workers, Convex, Deno, browsers. Load when handling image uploads, resizing photos to a byte/size budget, stripping EXIF/GPS, keeping GIFs animated, or deciding JPEG vs PNG vs GIF vs APNG.
---

# image-uploads (wimages)

## When to use / when not to

- Use for an upload path where native libraries are unavailable or unwanted: Cloudflare Workers, Convex actions, Deno Deploy, Web Workers, edge functions.
- Use `sharp` (libvips) instead on a normal Node server with volume: 5–10× faster, more formats.
- Not for WebP / AVIF / HEIC output, sprites, or color conversion. WebP/AVIF/HEIC/BMP/TIFF input throws a named error.
- Not for non-image bytes: use the sibling `wgzip` (gzip/deflate) or `wzstd` (zstd). Images are already compressed.

## Happy path

```ts
import { shrinkImage, optimizeImage } from "wimages";

// Untrusted upload → ≤ 2048 px, ≤ 1 MiB, upright, EXIF/GPS gone, ICC kept, animation kept.
// Streams baseline JPEG & sequential PNG directly into the resized buffer (21 MP fits in 64–128 MB isolates).
const out = shrinkImage(bytes, { maxSide: 2048, maxBytes: 1 << 20 });
// out.bytes, out.format ("jpeg" | "png" | "gif"), out.width, out.height, out.animated

// Square avatar crop (streams at 1/8 DCT on 21 MP JPEGs: ~80 ms, +7 MB extra RSS).
const avatar = shrinkImage(bytes, { width: 192, height: 192, fit: "cover", gravity: "top" });

// Archive: pixel-identical, smaller or same size, private metadata stripped.
const { bytes: archived } = optimizeImage(bytes);
```

`maxPixels` is the decode budget (default 50,331,648 ≈ 50 MP, every animation frame counts). `shrinkImage` streams baseline JPEG, progressive JPEG (compact scaled DCT coefficients), sequential PNG, and animated GIF/APNG frames directly into the resized buffer (~25–44 MB extra RSS on a 21 MP file), so large camera photos and multi-frame animations fit inside Cloudflare Workers (128 MB) and Convex isolates (64 MB). Lower `maxPixels` (e.g. `16_000_000`) if you call raw `decodeImage` / `decodeJpeg` / `decodePng` in tight isolates.

## Which format?

Leave `format: "auto"` unless you have a reason; it applies this table.

| Content                                | Format                                              |
| -------------------------------------- | --------------------------------------------------- |
| Photo (many colors, opaque)            | JPEG                                                |
| Screenshot, UI, diagram, logo, text    | PNG                                                 |
| Any transparency                       | PNG                                                 |
| Animation, meme, reaction GIF          | GIF — stays animated (never a video, never a still) |
| Animated sticker/emoji with real alpha | APNG: `shrinkImage(gif, { format: "png" })`         |
| "Smaller, change nothing"              | `optimizeImage` (same format, identical pixels)     |

WebP/AVIF/HEIC are never output. iPhone HEIC arrives as JPEG when the `<input type="file">` accepts `image/jpeg`; do not try to decode HEIC server-side with this package.

## Rules

- Call `shrinkImage` on the raw upload bytes; do not decode → resize → encode yourself (you lose orientation, ICC, animation, and the byte ladder).
- Keep `keepMetadata` at its default `false` for anything user-facing: it strips EXIF (GPS, device, time), XMP and text, keeps the ICC profile and orientation. `true` keeps GPS.
- `shrinkImage` output is always new bytes; `optimizeImage` may return the input object when there was nothing to improve or strip (`changed: false`).
- Do not force `format: "jpeg"` on screenshots or alpha images (blur, white background) or on animations (first frame only).
- Everything is synchronous and CPU-bound (≈ 0.44 s for a 21 MP baseline JPEG → 2048 px, ≈ 80 ms for a 21 MP JPEG → 192×192 square avatar via automatic 1/8 DCT scaling + streaming cover crop): run it in a Worker / isolate, not on a UI thread. For custom decode flows, call `probeImage(bytes)` to inspect upright dimensions with zero decode, then pass `{ scale: "1/2" | "1/4" | "1/8" }` to `decodeJpeg` to shrink on load.
- Validate type and dimensions by bytes with `sniffImageFormat(bytes)` or `probeImage(bytes, { maxPixels })`, not by file extension or MIME header.
- There are no compression levels: PNG effort is `"fast" | "strong"`, JPEG quality is `"small" | "balanced" | "high"` (or the IJG 1–100 number). The product verbs pick these for you.

## Errors

All throw synchronously; catch and reject the upload.

- `Error("shrinkImage: cannot fit WxH within maxBytes (N)")` — budget unreachable at the 256 px floor. Raise `maxBytes`.
- `Error("… exceeds maxPixels …")` — header larger than the budget; thrown before allocating.
- `Error("shrinkImage: HEIC is not supported")` (prefix is the function called; also WebP, AVIF, BMP, TIFF, `unknown image format`) — reject or convert client-side.
- `Error("JPEG: …" | "PNG: …" | "GIF: …")` — corrupt or unsupported variant (e.g. `JPEG: more than 100 scans`, arithmetic/12-bit JPEG).
- `RangeError("shrinkImage: …")` — bad option value (programming error).

## Why

See `references/context.md`: platform facts behind the format table (Discord/iMessage/Slack/Signal APNG), why ICC is kept, why there are presets not levels, and the safety limits.
