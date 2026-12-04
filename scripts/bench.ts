/**
 * Throughput + size benchmark for README numbers and agent hill-climbing.
 *
 * ```
 *   pnpm bench                                  # 4000×3000 (12 MP), human table
 *   node --expose-gc scripts/bench.ts 1920 1080
 *   node --expose-gc scripts/bench.ts --filter jpeg --runs 3
 *   node --expose-gc scripts/bench.ts --json --save /tmp/base.json
 *   node --expose-gc scripts/bench.ts --compare /tmp/base.json
 * ```
 *
 * Synthetic photo-like content (smooth gradients + noise) so numbers are
 * reproducible across local machines and cloud containers. Runs a warmup pass
 * when `--runs > 1` and reports the median wall time so JIT noise stays low.
 * For true per-operation peak memory (no cross-call page reuse), run
 * `pnpm bench:mem`.
 */
import { readFileSync, writeFileSync } from "node:fs";
import {
  decodeGif,
  decodeJpeg,
  decodePng,
  decodeWebp,
  encodeGif,
  encodeJpeg,
  encodePng,
  encodeWebp,
  optimizeImage,
  resize,
  shrinkImage,
} from "../dist/index.js";

type BenchEntry = {
  readonly name: string;
  readonly ms: number;
  readonly bytes: number;
  readonly rssDeltaMb: number;
};

type BenchSnapshot = {
  readonly width: number;
  readonly height: number;
  readonly runs: number;
  readonly node: string;
  readonly entries: readonly BenchEntry[];
};

const rawArgs = process.argv.slice(2);
const positional: string[] = [];
let runs = 1;
let filter = "";
let jsonMode = false;
let savePath = "";
let comparePath = "";

for (let i = 0; i < rawArgs.length; i++) {
  const arg = rawArgs[i] ?? "";
  if (arg === "--json") {
    jsonMode = true;
  } else if (arg === "--runs") {
    runs = Math.max(1, Number(rawArgs[++i] ?? 1));
  } else if (arg.startsWith("--runs=")) {
    runs = Math.max(1, Number(arg.slice("--runs=".length)));
  } else if (arg === "--filter") {
    filter = (rawArgs[++i] ?? "").toLowerCase();
  } else if (arg.startsWith("--filter=")) {
    filter = arg.slice("--filter=".length).toLowerCase();
  } else if (arg === "--save") {
    savePath = rawArgs[++i] ?? "";
  } else if (arg.startsWith("--save=")) {
    savePath = arg.slice("--save=".length);
  } else if (arg === "--compare") {
    comparePath = rawArgs[++i] ?? "";
  } else if (arg.startsWith("--compare=")) {
    comparePath = arg.slice("--compare=".length);
  } else {
    positional.push(arg);
  }
}

const width = Number(positional[0] ?? 4000);
const height = Number(positional[1] ?? 3000);

function synth(w: number, h: number): { width: number; height: number; data: Uint8Array } {
  const data = new Uint8Array(w * h * 4);
  let seed = 0x9e3779b9;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const noise = (seed >>> 24) & 15;
      const i = (y * w + x) * 4;
      data[i] = ((x * 255) / w + noise) & 255;
      data[i + 1] = ((y * 255) / h + noise) & 255;
      data[i + 2] = (((x + y) * 127) / (w + h) + 64 + noise) & 255;
      data[i + 3] = 255;
    }
  }
  return { width: w, height: h, data };
}

function median(values: number[]): number {
  const sorted = values.slice();
  for (let i = 1; i < sorted.length; i++) {
    const v = sorted[i] ?? 0;
    let j = i - 1;
    while (j >= 0 && (sorted[j] ?? 0) > v) {
      sorted[j + 1] = sorted[j] ?? 0;
      j -= 1;
    }
    sorted[j + 1] = v;
  }
  const mid = sorted.length >> 1;
  return sorted[mid] ?? 0;
}

function field(obj: object, key: string): unknown {
  return Reflect.get(obj, key);
}

function parseSnapshot(text: string): BenchSnapshot {
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("invalid benchmark snapshot");
  }
  const rawEntries = field(parsed, "entries");
  if (!Array.isArray(rawEntries)) {
    throw new Error("invalid benchmark snapshot entries");
  }
  const list: BenchEntry[] = [];
  for (const item of rawEntries) {
    if (typeof item === "object" && item !== null) {
      const name = field(item, "name");
      const ms = field(item, "ms");
      const bytes = field(item, "bytes");
      const rssDeltaMb = field(item, "rssDeltaMb");
      if (typeof name === "string" && typeof ms === "number") {
        list.push({
          name,
          ms,
          bytes: typeof bytes === "number" ? bytes : 0,
          rssDeltaMb: typeof rssDeltaMb === "number" ? rssDeltaMb : 0,
        });
      }
    }
  }
  const w = field(parsed, "width");
  const h = field(parsed, "height");
  const r = field(parsed, "runs");
  const n = field(parsed, "node");
  return {
    width: typeof w === "number" ? w : 0,
    height: typeof h === "number" ? h : 0,
    runs: typeof r === "number" ? r : 1,
    node: typeof n === "string" ? n : "",
    entries: list,
  };
}

const baselineMap = new Map<string, BenchEntry>();
if (comparePath !== "") {
  const prev = parseSnapshot(readFileSync(comparePath, "utf8"));
  for (const e of prev.entries) {
    baselineMap.set(e.name, e);
  }
}

const entries: BenchEntry[] = [];

function shouldRun(label: string): boolean {
  return filter === "" || label.toLowerCase().includes(filter);
}

function measure<T>(label: string, fn: () => T, alwaysCompute = false): T | undefined {
  const runIt = shouldRun(label);
  if (!runIt && !alwaysCompute) {
    return undefined;
  }
  if (!runIt) {
    return fn();
  }
  if (runs > 1) {
    fn();
  }
  if (globalThis.gc) {
    globalThis.gc();
  }
  const rss0 = process.memoryUsage().rss;
  const times: number[] = [];
  let out!: T;
  for (let r = 0; r < runs; r++) {
    const t0 = performance.now();
    out = fn();
    times.push(performance.now() - t0);
  }
  const rss1 = process.memoryUsage().rss;
  const ms = median(times);
  const bytes = out instanceof Uint8Array ? out.length : 0;
  const rssDeltaMb = (rss1 - rss0) / 1048576;
  const entry: BenchEntry = {
    name: label,
    ms: Number(ms.toFixed(1)),
    bytes,
    rssDeltaMb: Number(rssDeltaMb.toFixed(1)),
  };
  entries.push(entry);

  if (!jsonMode) {
    const size = bytes > 0 ? `${(bytes / 1024).toFixed(0)} KB` : "";
    const prev = baselineMap.get(label);
    let delta = "";
    if (prev !== undefined && prev.ms > 0) {
      const pct = ((ms - prev.ms) / prev.ms) * 100;
      const sign = pct >= 0 ? "+" : "";
      delta = `  (${sign}${pct.toFixed(1)}% vs ${prev.ms.toFixed(0)} ms)`;
    }
    console.log(
      `${label.padEnd(28)} ${ms.toFixed(0).padStart(6)} ms  rss +${rssDeltaMb
        .toFixed(0)
        .padStart(4)} MB  ${size.padEnd(9)}${delta}`,
    );
  }
  return out;
}

const img = synth(width, height);
if (!jsonMode) {
  console.log(
    `${width}×${height} (${((width * height) / 1e6).toFixed(1)} MP), runs=${runs}, node ${process.version}`,
  );
}

const needJpg =
  shouldRun("decodeJpeg") ||
  shouldRun("shrinkImage 12MP jpeg") ||
  shouldRun("optimizeImage 12MP jpeg");
const jpg = measure("encodeJpeg balanced", () => encodeJpeg(img, { quality: "balanced" }), needJpg);
if (jpg !== undefined) {
  measure("decodeJpeg", () => decodeJpeg(jpg));
}

const jpgH = measure(
  "encodeJpeg high",
  () => encodeJpeg(img, { quality: "high" }),
  shouldRun("decodeJpeg high"),
);
if (jpgH !== undefined) {
  measure("decodeJpeg high", () => decodeJpeg(jpgH));
}

const jpgP = measure(
  "encodeJpeg progressive",
  () => encodeJpeg(img, { quality: "balanced", progressive: true }),
  shouldRun("decodeJpeg progressive"),
);
if (jpgP !== undefined) {
  measure("decodeJpeg progressive", () => decodeJpeg(jpgP));
}

const png = measure("encodePng", () => encodePng(img), shouldRun("decodePng"));
if (png !== undefined) {
  measure("decodePng", () => decodePng(png));
}

const webp = measure("encodeWebp", () => encodeWebp(img), shouldRun("decodeWebp"));
if (webp !== undefined) {
  measure("decodeWebp", () => decodeWebp(webp));
}

if (width * height <= 4_000_000) {
  const gif = measure("encodeGif", () => encodeGif(img), shouldRun("decodeGif"));
  if (gif !== undefined) {
    measure("decodeGif", () => decodeGif(gif));
  }
}

measure("resize → 2048 (lanczos3)", () => resize(img, { maxSide: 2048 }));
if (jpg !== undefined) {
  measure("shrinkImage 12MP jpeg", () => shrinkImage(jpg).bytes);
  measure("optimizeImage 12MP jpeg", () => optimizeImage(jpg).bytes);
}

const snapshot: BenchSnapshot = {
  width,
  height,
  runs,
  node: process.version,
  entries,
};

if (savePath !== "") {
  writeFileSync(savePath, JSON.stringify(snapshot, null, 2));
}
if (jsonMode) {
  console.log(JSON.stringify(snapshot, null, 2));
}
