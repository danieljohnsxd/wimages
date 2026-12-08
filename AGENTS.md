# AGENTS

## Goal

Pure TypeScript/JavaScript codecs for **PNG, APNG, JPEG, GIF, and WebP** (lossy VP8 + lossless VP8L decode, lossless VP8L encode; plus BMP and ICO decode). No Rust, no WASM, no canvas, no `ImageDecoder`, no `node:*` in library code. Same ESM build on **Node 24**, **Deno**, **Bun**, **Cloudflare Workers**, and modern evergreen browsers.

Pixels in, bytes out. Typed arrays + `Error` only.

## API shape: presets at natural boundaries

Numeric knobs (`level` 0–9, zstd’s −8…22) are the _implementation’s_ scale. A pure-JS codec exposes only a couple of boundaries the runtime actually has, so the public API names those and nothing else:

- JPEG: `quality: "small" | "balanced" | "high"`. GIF: `dither: "none" | "floyd-steinberg"`. PNG, APNG, and lossless WebP use one tuned sweet-spot encoder (no `effort` knob).
- A number survives only where it is an interop convention users already speak (JPEG `quality: 80`). Never add a numeric tuning knob because the implementation happens to have one.
- The consumer-facing entry point is the product operation, not the codec: `shrinkImage(bytes, { maxSide, maxBytes })`. Codec functions stay exported for people who need them.
- Defaults are what an upload path wants: upright pixels, alpha composited on white, JPEG for photos, PNG for graphics/alpha, no private metadata (EXIF/XMP stripped; the ICC profile is kept because it defines the colors).

The reference use case is a web-app upload path: 2048 px long side, 1 MiB target, JPEG/PNG only, running in a Web Worker or a serverless action (e.g. Convex).

## Language target: ES2022

Keep `tsconfig` / tsdown at **ES2022**. ES2023–2025 do not change bit IO, Huffman, DCT, PNG filters, deflate, or VP8/VP8L.

| Edition | Verdict                                                                                                                  |
| ------- | ------------------------------------------------------------------------------------------------------------------------ |
| ES2023  | Safe everywhere we care about. Copy-array methods (`toSorted`, …) allocate — do not use on codec loops.                  |
| ES2024  | Resizable `ArrayBuffer` + `transfer` exist; a doubling `Uint8Array` is enough.                                           |
| ES2025  | `Float16Array` is shipped (Node 24, Safari 18.2+, CF Workers) and is the **wrong** numeric type for PNG/JPEG/WebP. Skip. |

Do not raise `target` for APIs we are not committed to calling.

## TypeScript

- **TypeScript 7.1** (`typescript@7.1.1-rc` until 7.1 is stable). `pnpm typecheck` runs the native `tsc` (`noEmit`); tsdown uses its declaration API for `.d.ts`. oxlint's type-aware rules run on `oxlint-tsgolint`, which bundles TypeScript 7.0, so `tsc` is the 7.1 gate.
- **Strict, erasable-syntax only.** Single root `tsconfig.json` (`strict`, `erasableSyntaxOnly`, `verbatimModuleSyntax`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noEmit`). Emit is **tsdown** only.
- Prefer real types over escapes (`any`, non-null `!`).
- Never use TSX (the `tsx` runner). Run TypeScript **directly through Node** — `node file.ts`, `node --test 'tests/**/*.ts'`. Type stripping is on by default since Node 22.18; do not add `--experimental-strip-types`. Local scripts need **Node ≥ 24**.
- Erasable syntax is the contract in three places and they must agree: `tsconfig` `erasableSyntaxOnly`, oxlint `typeCheck`, and Node strip-types. No enums, `namespace`, parameter properties, or `import =`. Never use `--experimental-transform-types`.

## Runtime / package

- **ES2022 ESM**, `"type": "module"`. No CJS, UMD, or dual packages. tsdown writes `package.json` `exports` from `entry` (`exports: true`) — add a subpath by adding an entry, never by hand. `.d.ts` files sit next to the JS, so no `types` conditions are needed.
- Library code: no `process`, `Buffer`, `document`, `window`, `fetch`, filesystem. Enforced by `no-restricted-globals` on `src/**`.
- `engines.node` is `>=22` for consumers of the emitted ESM; the dev toolchain (tests run `.ts` directly via type stripping) needs Node 24.
- Workers tracks Chrome V8, so language builtins are not the constraint. Avoid `SharedArrayBuffer` / `Atomics` (no threads on CF). Do not time inner loops with `Date.now()` / `performance.now()` on Workers — the clock freezes during CPU work.

## Layout

- `src/` — codecs + shared pixel types. Barrel: `src/index.ts`.
- `dist/` — tsdown emit (gitignored).
- `tests/` — `node:test` + `node:assert/strict`, import from `../dist/`.
- `ledger-<format>.md` — codec decisions (why, not how). Update when behavior or scope changes.
- `README.md` — short: install, use, defaults, a benchmark summary. `docs/reference.md` holds the full option tables, limits, memory and throughput. Re-measure (`pnpm bench`) when a codec hot path changes and update both.
- `vendor/` — local-only study copies (jsquash, heic-to, gifsicle-wasm-browser, cross-image, browser-image-compression), git-ignored. Not linted, formatted, or typechecked.

## Lint / format / build

- **oxlint** + **oxfmt** (not Biome). `.oxlintrc.json` / `.oxfmtrc.json` — `--init` defaults plus type-aware lint, `node:test` floating-promise allowlist, `no-restricted-globals` on `src/**`. Do not pile on house style.
- oxfmt: spaces, `printWidth` 100, double quotes.
- **tsdown**: ESM, `target: es2022`, `platform: "neutral"`, minify + `.d.ts`, no sourcemaps (not shipped in the package). `tsc` only typechecks (`noEmit`). `publint` checks the packed tarball on every build.

```bash
pnpm check          # oxfmt --check + oxlint + tsc (needs a build: tests import dist/)
pnpm typecheck      # tsc (TypeScript 7.1, noEmit)
pnpm fmt
pnpm lint           # type-aware rules + TS diagnostics
pnpm build          # tsdown → dist/
pnpm test           # build + node --test (pass tests/<file>.ts for one file)
pnpm bench          # 12 MP throughput table (--filter, --runs N, --json, --save, --compare)
pnpm bench:mem      # isolated subprocess peak RSS at 21 MP & 12 MP
pnpm bench:mem:check # enforce 21 MP / 12 MP peak memory ceilings
pnpm bench:check    # perf + 21 MP memory regression guards
```

## CI

- Every `uses:` in `.github/workflows` is pinned to a full commit SHA with the version in a trailing comment. Never replace a SHA with a tag.
- `.github/dependabot.yml` opens one grouped PR a week for action updates, only for releases at least 7 days old. Check the diff before merging; CI's wactions job (`npx wactions@<version> --strict`) audits the workflows on that PR; bump its pinned version when wactions releases.
- npm dependencies are not under Dependabot. Update them by hand with `pnpm update`; pnpm's one-day release-age cooldown and `trustPolicy: no-downgrade` apply.

## Releasing

Bump `version`, commit, then `git tag vX.Y.Z && git push origin vX.Y.Z` (push the tag by name: `--follow-tags` skips lightweight tags). `.github/workflows/release.yml` checks the tag matches `package.json`, runs check + test, and `pnpm publish`es through npm trusted publishing (OIDC, provenance attached automatically; no npm token exists). Never publish from a laptop after 0.1.0.

## Cloud environments & hill-climbing

This repo is designed to be hermetic in cloud agent environments (Codex Cloud, Claude Code Cloud Environments / Projects, GitHub Actions):

- **Setup**: `.node-version` pins Node `24`; `CLAUDE.md` imports `@AGENTS.md` so Codex and Claude Code share one source of truth. Run `pnpm install --frozen-lockfile` during environment setup.
- **No host tool assumptions**: `vendor/` is gitignored and absent in cloud clones. Do not rely on `sips`, `djpeg`, `jpegtran`, or network access in tests or benchmarks — `node:zlib` and embedded fixtures are the only test oracles.
- **Fast inner loop**:
  1. Save a baseline for the target hot path:
     `pnpm build && node --expose-gc scripts/bench.ts --filter jpeg --runs 3 --save /tmp/base.json`
  2. Edit `src/`, rebuild (`pnpm build`), run the targeted test file (`pnpm test tests/jpeg_decode_test.ts`), and compare:
     `node --expose-gc scripts/bench.ts --filter jpeg --runs 3 --compare /tmp/base.json`
  3. Before finishing, run the full gate: `pnpm check && pnpm test && pnpm bench:check`.
- **Memory invariants (do not regress)**:
  - `shrinkImage` streams **baseline JPEG** (2-MCU-row ring strip), **progressive JPEG** (compact 1/4/16-coeff scaled storage + 64-bit refinement mask), **sequential PNG** (64 KB sliding-window inflate + 2 scanline buffers), **lossy WebP (`VP8 `)** (2-macroblock-row sliding ring + fancy 4:2:0 upsampling), **BMP**, and **animated GIF/APNG** (single reusable canvas frame-by-frame) straight into a bounded ring-buffer resizer (`createRowResizer`, with streaming crop/`fit: "cover"`). Never re-introduce a full-resolution RGBA buffer, a full `dstW × srcH` Float32 resize intermediate, or full-size multi-frame decode arrays on `shrinkImage`.
  - 21 MP baseline JPEG, 21 MP progressive JPEG, 21 MP sequential PNG, and 21 MP lossy VP8 WebP `shrinkImage → 2048` (plus 40-frame GIF shrink and 12 MP VP8L decode) must stay well inside 64 MB extra working memory (`pnpm bench:mem:check`), so 21 MP uploads succeed in Cloudflare Workers (128 MB) and Convex isolates (64 MB).
  - Never trade compression ratio or pixel accuracy for speed without an explicit test and ledger note; verify output byte sizes in `bench.ts` stay equal or smaller.
