import { defineConfig } from "tsdown";

// ESM-only ES2022 library for any runtime with typed arrays. Each codec has its
// own subpath so a single-format import stays small without a bundler.
export default defineConfig({
  entry: {
    index: "src/index.ts",
    png: "src/entry/png.ts",
    jpeg: "src/entry/jpeg.ts",
    gif: "src/entry/gif.ts",
    webp: "src/entry/webp.ts",
    resize: "src/entry/resize.ts",
  },
  platform: "neutral",
  target: "es2022",
  minify: true,
  dts: true,
  // Keeps package.json `exports` in step with `entry`.
  exports: true,
  // Lint the packed tarball on every build.
  publint: true,
});
