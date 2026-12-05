---
name: image-uploads
description: Shrink, optimize, or pick the format for user-uploaded images (JPEG, PNG, GIF, APNG, WebP, BMP, ICO) with the pure-TypeScript `wimages` package — no native deps, runs in Workers, Convex, Deno, browsers. Load when handling image uploads, resizing photos to a byte/size budget, stripping EXIF/GPS, keeping GIFs animated, or deciding JPEG vs PNG vs GIF vs APNG vs lossless WebP.
---

# image-uploads (wimages)

## When to use / when not to

- Use for an upload path where native libraries are unavailable or unwanted: Cloudflare Workers (Paid — Free tier's 10 ms CPU cap is too small), Convex V8 actions, Deno Deploy, Web Workers, edge functions.
- Use `sharp` (libvips) instead on a normal Node server with volume: 5–10× faster, more formats.
- Not for lossy WebP / AVIF / HEIC output, animated WebP decode, sprites, or color conversion. Still `.webp` (lossy `VP8 ` + `ALPH` and lossless `VP8L`), BMP, and ICO inputs decode cleanly; AVIF/HEIC/TIFF/animated WebP throw a named error.
- Not for non-image bytes: use the sibling `wgzip` (gzip/deflate) or `wzstd` (zstd). Images are already compressed.

## Happy path

```ts
import { shrinkImage, optimizeImage } from "wimages";

// Untrusted upload → ≤ 2048 px, ≤ 1 MiB, upright, EXIF/GPS gone, ICC kept, animation kept.
// Streams baseline/progressive JPEG, sequential PNG, lossy VP8 WebP, and BMP into the resized buffer (21 MP fits in 64–128 MB isolates).
const out = shrinkImage(bytes, { maxSide: 2048, maxBytes: 1 << 20 });
// out.bytes, out.format ("jpeg" | "png" | "gif" | "webp"), out.width, out.height, out.animated

// Square avatar crop (streams at 1/8 DCT on 21 MP JPEGs: ~80 ms, +7 MB extra RSS).
const avatar = shrinkImage(bytes, { width: 192, height: 192, fit: "cover", gravity: "top" });

// Archive: pixel-identical, smaller or same size, private metadata stripped.
const { bytes: archived } = optimizeImage(bytes);
```

`maxPixels` is the decode budget (default 50,331,648 ≈ 50 MP, every animation frame counts). `shrinkImage` streams baseline JPEG, progressive JPEG (compact scaled DCT coefficients), sequential PNG, lossy VP8 WebP, BMP, and animated GIF/APNG frames directly into the resized buffer (~24–45 MB extra RSS on a 21 MP file), so large camera photos and multi-frame animations fit inside Cloudflare Workers (128 MB) and Convex isolates (64 MB). Lower `maxPixels` (e.g. `16_000_000`) if you call raw `decodeImage` / `decodeJpeg` / `decodePng` / `decodeWebp` in tight isolates.

## Which format?

Leave `format: "auto"` unless you have a reason; it applies this table.

| Content                                | Format                                              |
| -------------------------------------- | --------------------------------------------------- |
| Photo (many colors, opaque)            | JPEG                                                |
| Screenshot, UI, diagram, logo, text    | PNG                                                 |
| Any transparency                       | PNG                                                 |
| Animation, meme, reaction GIF          | GIF — stays animated (never a video, never a still) |
| Animated sticker/emoji with real alpha | APNG: `shrinkImage(gif, { format: "png" })`         |
| Lossless graphic / icon (explicit)     | WebP: `shrinkImage(img, { format: "webp" })` (VP8L) |
| "Smaller, change nothing"              | `optimizeImage` (same format, identical pixels)     |

Under `format: "auto"`, opaque lossy WebP (`VP8 `) uploads route to JPEG (never inflated to lossless) and transparent/graphic WebPs route to PNG; pass `format: "webp"` to emit lossless `VP8L`. Lossy WebP, AVIF, and HEIC are never output. iPhone HEIC arrives as JPEG when the `<input type="file">` accepts `image/jpeg`; do not try to decode HEIC server-side with this package.

## Rules

- Call `shrinkImage` on the raw upload bytes; do not decode → resize → encode yourself (you lose orientation, ICC, animation, and the byte ladder).
- Keep `keepMetadata` at its default `false` for anything user-facing: it strips EXIF (GPS, device, time), XMP and text, keeps the ICC profile and orientation. `true` keeps GPS.
- `shrinkImage` output is always new bytes; `optimizeImage` may return the input object when there was nothing to improve or strip (`changed: false`).
- Do not force `format: "jpeg"` on screenshots or alpha images (blur, white background) or on animations (first frame only).
- Everything is synchronous and CPU-bound (≈ 0.47 s for a 21 MP baseline JPEG → 2048 px, ≈ 80 ms for a 21 MP JPEG → 192×192 square avatar via automatic 1/8 DCT scaling + streaming cover crop): run it in a Worker / isolate, not on a UI thread. For custom decode flows, call `probeImage(bytes)` to inspect upright dimensions with zero decode, then pass `{ scale: "1/2" | "1/4" | "1/8" }` to `decodeJpeg` to shrink on load.
- Validate type and dimensions by bytes with `sniffImageFormat(bytes)` or `probeImage(bytes, { maxPixels })`, not by file extension or MIME header.
- There are no compression levels or effort flags: JPEG quality is `"small" | "balanced" | "high"` (or the IJG 1–100 number); PNG, APNG, and lossless WebP use one tuned sweet-spot encoder automatically.

## Errors

All throw synchronously; catch and reject the upload.

- `Error("shrinkImage: cannot fit WxH within maxBytes (N)")` — budget unreachable at the 256 px floor. Raise `maxBytes`.
- `Error("… exceeds maxPixels …")` — header larger than the budget; thrown before allocating.
- `Error("shrinkImage: HEIC is not supported")` (prefix is the function called; also AVIF, TIFF, `unknown image format`) — reject or convert client-side.
- `Error("JPEG: …" | "PNG: …" | "GIF: …" | "WebP: …" | "BMP: …" | "ICO: …")` — corrupt or unsupported variant (e.g. `JPEG: more than 100 scans`, `WebP: animated WebP is not supported`, arithmetic/12-bit JPEG).
- `RangeError("shrinkImage: …")` — bad option value (programming error).

## Why

See `references/context.md`: platform facts behind the format table (Discord/iMessage/Slack/Signal APNG), why ICC is kept, why there are presets not levels, and the safety limits.
