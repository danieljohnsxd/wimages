/**
 * Isolated peak-memory + throughput harness for large images (21 MP / 12 MP).
 *
 * Each case runs in a fresh child Node process so `process.resourceUsage().maxRSS`
 * and sampled V8 `heapUsed + external` reflect that operation alone — never
 * polluted by pages retained from earlier calls in the same process.
 *
 * ```
 *   pnpm build && node scripts/bench_mem.ts
 *   node scripts/bench_mem.ts --json
 *   node scripts/bench_mem.ts --check
 *   node scripts/bench_mem.ts --filter shrink
 * ```
 *
 * Designed for hill-climbing inside Cloudflare Workers (128 MB) and Convex
 * (64 MB isolate) budgets: `extraRssMb` is `peakRssMb - baselineRssMb`, where
 * `baselineRssMb` is measured in a fresh child that only imports `../dist/index.js`
 * and holds the encoded input bytes.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decodeJpeg,
  decodePng,
  decodeWebp,
  encodeGif,
  encodeJpeg,
  encodePng,
  encodeWebp,
  resize,
  shrinkImage,
} from "../dist/index.js";
import { COEFF_UPDATE_PROBS } from "../src/webp/vp8_tables.ts";

type CaseId =
  | "shrink-21mp-jpeg-baseline"
  | "shrink-21mp-jpeg-headshot"
  | "shrink-21mp-jpeg-cover"
  | "shrink-21mp-jpeg-progressive"
  | "shrink-21mp-jpeg-progressive-headshot"
  | "decode-21mp-jpeg-1-8"
  | "shrink-21mp-png"
  | "shrink-21mp-webp-vp8"
  | "shrink-gif-anim"
  | "decode-12mp-jpeg-baseline"
  | "decode-12mp-png"
  | "decode-12mp-webp-vp8l"
  | "resize-12mp-to-2048";

type CaseSpec = {
  readonly id: CaseId;
  readonly label: string;
  /** Max allowed extra peak RSS (MB) above a clean child holding the input. */
  readonly maxExtraRssMb: number;
  readonly fixture:
    | "jpg21b"
    | "jpg21p"
    | "png21"
    | "webp21vp8"
    | "gif40"
    | "jpg12b"
    | "png12"
    | "webp12vp8l"
    | "raw12";
};

type WorkerReport = {
  readonly id: string;
  readonly ms: number;
  readonly maxRssBytes: number;
  readonly peakV8Bytes: number;
  readonly arrayBuffersBytes: number;
  readonly outBytes: number;
  readonly detail: string;
};

const W21 = 5600;
const H21 = 3750; // 21,000,000 pixels (21.0 MP)
const W12 = 4000;
const H12 = 3000; // 12,000,000 pixels (12.0 MP)

const CASES: readonly CaseSpec[] = [
  {
    id: "shrink-21mp-jpeg-baseline",
    label: "shrinkImage 21MP baseline JPEG → 2048",
    maxExtraRssMb: 55,
    fixture: "jpg21b",
  },
  {
    id: "shrink-21mp-jpeg-headshot",
    label: "shrinkImage 21MP baseline JPEG → 192",
    maxExtraRssMb: 25,
    fixture: "jpg21b",
  },
  {
    id: "shrink-21mp-jpeg-cover",
    label: "shrinkImage 21MP JPEG → 192×192 cover",
    maxExtraRssMb: 25,
    fixture: "jpg21b",
  },
  {
    id: "shrink-21mp-jpeg-progressive",
    label: "shrinkImage 21MP progressive JPEG → 2048",
    maxExtraRssMb: 60,
    fixture: "jpg21p",
  },
  {
    id: "shrink-21mp-jpeg-progressive-headshot",
    label: "shrinkImage 21MP prog JPEG → 192",
    maxExtraRssMb: 25,
    fixture: "jpg21p",
  },
  {
    id: "decode-21mp-jpeg-1-8",
    label: 'decodeJpeg 21MP baseline (scale "1/8")',
    maxExtraRssMb: 25,
    fixture: "jpg21b",
  },
  {
    id: "shrink-21mp-png",
    label: "shrinkImage 21MP sequential PNG → 2048",
    maxExtraRssMb: 55,
    fixture: "png21",
  },
  {
    id: "shrink-21mp-webp-vp8",
    label: "shrinkImage 21MP lossy VP8 WebP → 2048",
    maxExtraRssMb: 55,
    fixture: "webp21vp8",
  },
  {
    id: "shrink-gif-anim",
    label: "shrinkImage 40×640×480 GIF → 256",
    maxExtraRssMb: 50,
    fixture: "gif40",
  },
  {
    id: "decode-12mp-jpeg-baseline",
    label: "decodeJpeg 12MP baseline",
    maxExtraRssMb: 75,
    fixture: "jpg12b",
  },
  {
    id: "decode-12mp-png",
    label: "decodePng 12MP sequential",
    maxExtraRssMb: 75,
    fixture: "png12",
  },
  {
    id: "decode-12mp-webp-vp8l",
    label: "decodeWebp 12MP lossless VP8L",
    maxExtraRssMb: 75,
    fixture: "webp12vp8l",
  },
  {
    id: "resize-12mp-to-2048",
    label: "resize 12MP → 2048 (lanczos3)",
    maxExtraRssMb: 35,
    fixture: "raw12",
  },
];

/** `process.resourceUsage().maxRSS` is in KiB on both macOS and Linux in Node. */
function maxRssBytes(): number {
  return process.resourceUsage().maxRSS * 1024;
}

function synth(w: number, h: number): { width: number; height: number; data: Uint8Array } {
  const data = new Uint8Array(w * h * 4);
  let seed = 0x9e3779b9;
  for (let y = 0; y < h; y++) {
    const gy = ((y * 255) / h) | 0;
    const row = y * w * 4;
    for (let x = 0; x < w; x++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const noise = (seed >>> 24) & 15;
      const i = row + (x << 2);
      data[i] = (((x * 255) / w) | 0) + noise;
      data[i + 1] = gy + noise;
      data[i + 2] = ((((x + y) * 127) / (w + h)) | 0) + 64 + noise;
      data[i + 3] = 255;
    }
  }
  return { width: w, height: h, data };
}

function synthScreenshot(
  w: number,
  h: number,
): { width: number; height: number; data: Uint8Array } {
  // Realistic large PNG (UI / screenshot / flat bands + noise strip): compresses well to a few MB
  // on disk while still having 21 MP of pixels (84 MB raw RGBA) on decode.
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const band = (y >> 6) & 7;
    const baseR = 24 + band * 28;
    const baseG = 32 + ((band * 41) & 127);
    const baseB = 48 + ((band * 23) & 127);
    const row = y * w * 4;
    for (let x = 0; x < w; x++) {
      const i = row + (x << 2);
      const col = (x >> 8) & 3;
      data[i] = (baseR + col * 12) & 255;
      data[i + 1] = (baseG + col * 8) & 255;
      data[i + 2] = (baseB + col * 16) & 255;
      data[i + 3] = 255;
    }
  }
  return { width: w, height: h, data };
}

function synthGifAnim(frameCount: number, w: number, h: number): Uint8Array {
  const frames: Array<{ width: number; height: number; data: Uint8Array; delay: number }> = [];
  for (let f = 0; f < frameCount; f++) {
    const data = new Uint8Array(w * h * 4);
    const cx = Math.floor(((f + 0.5) / frameCount) * (w - 80)) + 40;
    const cy = Math.floor(h / 2 + Math.sin(f * 0.4) * (h * 0.25));
    for (let y = 0; y < h; y++) {
      const row = y * w * 4;
      const bg = ((y >> 4) & 1) === 0 ? 30 : 45;
      for (let x = 0; x < w; x++) {
        const i = row + (x << 2);
        const dx = x - cx;
        const dy = y - cy;
        if (dx * dx + dy * dy <= 1600) {
          data[i] = 240;
          data[i + 1] = 80 + ((f * 5) & 127);
          data[i + 2] = 40;
        } else {
          data[i] = bg;
          data[i + 1] = bg + 10;
          data[i + 2] = bg + 25;
        }
        data[i + 3] = 255;
      }
    }
    frames.push({ width: w, height: h, data, delay: 50 });
  }
  return encodeGif(frames, { loop: 0, maxColors: 64 });
}

/**
 * Hermetic RFC 6386 VP8 keyframe generator (normal loop filter + DC_PRED macroblocks) so
 * 21 MP streaming VP8 memory checks run without any external encoder binary.
 */
function synthVp8(w: number, h: number): Uint8Array {
  const out: number[] = [];
  let low = 0;
  let range = 255;
  let count = -24;
  const writeBit = (bit: number, prob: number): void => {
    const split = 1 + (((range - 1) * prob) >> 8);
    if (bit !== 0) {
      low += split;
      range -= split;
    } else {
      range = split;
    }
    let shift = 0;
    while (range < 128) {
      range <<= 1;
      shift += 1;
    }
    count += shift;
    if (count >= 0) {
      const offset = shift - count;
      const shifted = low * (1 << offset);
      if (shifted >= 0x100000000) {
        let i = out.length - 1;
        while (i >= 0 && out[i] === 0xff) {
          out[i] = 0;
          i -= 1;
        }
        if (i >= 0) {
          out[i] = (out[i] ?? 0) + 1;
        }
      }
      out.push(Math.floor(shifted / 0x1000000) & 0xff);
      low = shifted % 0x1000000;
      shift = count;
      count -= 8;
    }
    low *= 1 << shift;
  };
  const writeLit = (val: number, bits: number): void => {
    for (let i = bits - 1; i >= 0; i -= 1) {
      writeBit((val >>> i) & 1, 128);
    }
  };

  writeBit(0, 128); // colorSpace
  writeBit(0, 128); // clamping
  writeBit(0, 128); // segEnabled
  writeBit(0, 128); // filterType = normal
  writeLit(20, 6); // filterLevel = 20
  writeLit(0, 3); // sharpness = 0
  writeBit(0, 128); // modeRefDeltaEnabled
  writeLit(0, 2); // log2NbrOfDctPartitions = 0 (1 partition)
  writeLit(40, 7); // yAcQi
  for (let i = 0; i < 5; i += 1) {
    writeBit(0, 128); // no quant deltas
  }
  writeBit(0, 128); // refreshEntropyProbs
  for (let i = 0; i < COEFF_UPDATE_PROBS.length; i += 1) {
    writeBit(0, COEFF_UPDATE_PROBS[i] ?? 255);
  }
  writeBit(1, 128); // mbNoSkipCoeff
  writeLit(1, 8); // probSkipFalse = 1
  const mbCols = (w + 15) >> 4;
  const mbRows = (h + 15) >> 4;
  for (let my = 0; my < mbRows; my += 1) {
    for (let mx = 0; mx < mbCols; mx += 1) {
      writeBit(1, 1); // skip = 1
      writeBit(1, 145);
      writeBit(0, 156);
      writeBit(0, 163); // Y = DC_PRED
      writeBit(0, 142); // UV = DC_PRED
    }
  }
  for (let i = 0; i < 32; i += 1) {
    writeBit(0, 128);
  }

  const part0 = new Uint8Array(out);
  const part1 = new Uint8Array(4);
  const payload = new Uint8Array(10 + part0.length + part1.length);
  const tag = (1 << 4) | (part0.length << 5);
  payload[0] = tag & 0xff;
  payload[1] = (tag >>> 8) & 0xff;
  payload[2] = (tag >>> 16) & 0xff;
  payload[3] = 0x9d;
  payload[4] = 0x01;
  payload[5] = 0x2a;
  payload[6] = w & 0xff;
  payload[7] = (w >>> 8) & 0xff;
  payload[8] = h & 0xff;
  payload[9] = (h >>> 8) & 0xff;
  payload.set(part0, 10);
  payload.set(part1, 10 + part0.length);

  const pad = payload.length & 1;
  const riff = new Uint8Array(20 + payload.length + pad);
  riff.set([0x52, 0x49, 0x46, 0x46], 0);
  const dv = new DataView(riff.buffer);
  dv.setUint32(4, 12 + payload.length + pad, true);
  riff.set([0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20], 8);
  dv.setUint32(16, payload.length, true);
  riff.set(payload, 20);
  return riff;
}

function runWorker(id: string, fixturePath: string): void {
  const input = fixturePath === "" ? new Uint8Array(0) : new Uint8Array(readFileSync(fixturePath));
  let outBytes = 0;
  let detail = "";

  if (id === "baseline") {
    const mu = process.memoryUsage();
    const report: WorkerReport = {
      id,
      ms: 0,
      maxRssBytes: maxRssBytes(),
      peakV8Bytes: mu.heapUsed + mu.external,
      arrayBuffersBytes: mu.arrayBuffers,
      outBytes: input.length,
      detail: "baseline",
    };
    process.stdout.write(JSON.stringify(report));
    return;
  }

  let raw12: { width: number; height: number; data: Uint8Array } | undefined;
  if (id === "resize-12mp-to-2048") {
    raw12 = { width: W12, height: H12, data: input };
  }

  const t0 = performance.now();
  if (id === "shrink-21mp-jpeg-baseline" || id === "shrink-21mp-jpeg-progressive") {
    const res = shrinkImage(input, { maxSide: 2048, maxBytes: 1 << 20 });
    outBytes = res.bytes.length;
    detail = `${res.format} ${res.width}x${res.height}`;
  } else if (id === "shrink-21mp-jpeg-headshot" || id === "shrink-21mp-jpeg-progressive-headshot") {
    const res = shrinkImage(input, { maxSide: 192, maxBytes: 1 << 20 });
    outBytes = res.bytes.length;
    detail = `${res.format} ${res.width}x${res.height}`;
  } else if (id === "shrink-21mp-jpeg-cover") {
    const res = shrinkImage(input, {
      width: 192,
      height: 192,
      fit: "cover",
      gravity: "top",
      maxBytes: 1 << 20,
    });
    outBytes = res.bytes.length;
    detail = `${res.format} ${res.width}x${res.height}`;
  } else if (id === "decode-21mp-jpeg-1-8") {
    const img = decodeJpeg(input, { scale: "1/8" });
    outBytes = img.data.length;
    detail = `${img.width}x${img.height}`;
  } else if (id === "shrink-21mp-png" || id === "shrink-21mp-webp-vp8") {
    const res = shrinkImage(input, { maxSide: 2048, maxBytes: 1 << 20 });
    outBytes = res.bytes.length;
    detail = `${res.format} ${res.width}x${res.height}`;
  } else if (id === "shrink-gif-anim") {
    const res = shrinkImage(input, { maxSide: 256, maxBytes: 1 << 20 });
    outBytes = res.bytes.length;
    detail = `${res.format} ${res.width}x${res.height}`;
  } else if (id === "decode-12mp-jpeg-baseline") {
    const img = decodeJpeg(input);
    outBytes = img.data.length;
    detail = `${img.width}x${img.height}`;
  } else if (id === "decode-12mp-png") {
    const img = decodePng(input);
    outBytes = img.data.length;
    detail = `${img.width}x${img.height}`;
  } else if (id === "decode-12mp-webp-vp8l") {
    const img = decodeWebp(input);
    outBytes = img.data.length;
    detail = `${img.width}x${img.height}`;
  } else if (id === "resize-12mp-to-2048" && raw12 !== undefined) {
    const img = resize(raw12, { maxSide: 2048 });
    outBytes = img.data.length;
    detail = `${img.width}x${img.height}`;
  } else {
    throw new Error(`unknown worker case: ${id}`);
  }
  const ms = performance.now() - t0;
  const mu = process.memoryUsage();
  const report: WorkerReport = {
    id,
    ms,
    maxRssBytes: maxRssBytes(),
    peakV8Bytes: mu.heapUsed + mu.external,
    arrayBuffersBytes: mu.arrayBuffers,
    outBytes,
    detail,
  };
  process.stdout.write(JSON.stringify(report));
}

function field(obj: object, key: string): unknown {
  return Reflect.get(obj, key);
}

function parseWorkerReport(text: string): WorkerReport {
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("invalid worker report");
  }
  const id = field(parsed, "id");
  const ms = field(parsed, "ms");
  const maxRss = field(parsed, "maxRssBytes");
  const peakV8 = field(parsed, "peakV8Bytes");
  const ab = field(parsed, "arrayBuffersBytes");
  const out = field(parsed, "outBytes");
  const detail = field(parsed, "detail");
  return {
    id: typeof id === "string" ? id : "",
    ms: typeof ms === "number" ? ms : 0,
    maxRssBytes: typeof maxRss === "number" ? maxRss : 0,
    peakV8Bytes: typeof peakV8 === "number" ? peakV8 : 0,
    arrayBuffersBytes: typeof ab === "number" ? ab : 0,
    outBytes: typeof out === "number" ? out : 0,
    detail: typeof detail === "string" ? detail : "",
  };
}

function spawnCase(id: string, fixturePath: string): WorkerReport {
  const scriptPath = process.argv[1];
  if (scriptPath === undefined) {
    throw new Error("missing script path");
  }
  const res = spawnSync(process.execPath, [scriptPath, "--worker", id, fixturePath], {
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error(`worker ${id} failed (exit ${res.status}):\n${res.stderr}\n${res.stdout}`);
  }
  return parseWorkerReport(res.stdout);
}

function main(): void {
  const args = process.argv.slice(2);
  if (args[0] === "--worker") {
    runWorker(args[1] ?? "", args[2] ?? "");
    return;
  }

  const jsonMode = args.includes("--json");
  const checkMode = args.includes("--check");
  const filterIdx = args.indexOf("--filter");
  const filter = filterIdx >= 0 ? (args[filterIdx + 1] ?? "") : "";

  const selected = CASES.filter(
    (c) => filter === "" || c.id.includes(filter) || c.label.includes(filter),
  );
  const needed = new Set(selected.map((c) => c.fixture));

  const dir = join(tmpdir(), `wimages-mem-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  const paths: Record<string, string> = {};

  try {
    if (needed.has("jpg21b") || needed.has("jpg21p")) {
      const img21 = synth(W21, H21);
      if (needed.has("jpg21b")) {
        const p = join(dir, "21mp-base.jpg");
        writeFileSync(p, encodeJpeg(img21, { quality: "balanced" }));
        paths["jpg21b"] = p;
      }
      if (needed.has("jpg21p")) {
        const p = join(dir, "21mp-prog.jpg");
        writeFileSync(p, encodeJpeg(img21, { quality: "balanced", progressive: true }));
        paths["jpg21p"] = p;
      }
    }
    if (needed.has("png21")) {
      const img21s = synthScreenshot(W21, H21);
      const p = join(dir, "21mp.png");
      writeFileSync(p, encodePng(img21s));
      paths["png21"] = p;
    }
    if (needed.has("webp21vp8")) {
      const p = join(dir, "21mp.webp");
      writeFileSync(p, synthVp8(W21, H21));
      paths["webp21vp8"] = p;
    }
    if (needed.has("gif40")) {
      const p = join(dir, "anim40.gif");
      writeFileSync(p, synthGifAnim(40, 640, 480));
      paths["gif40"] = p;
    }
    if (
      needed.has("jpg12b") ||
      needed.has("png12") ||
      needed.has("webp12vp8l") ||
      needed.has("raw12")
    ) {
      const img12 = synth(W12, H12);
      if (needed.has("jpg12b")) {
        const p = join(dir, "12mp-base.jpg");
        writeFileSync(p, encodeJpeg(img12, { quality: "balanced" }));
        paths["jpg12b"] = p;
      }
      if (needed.has("png12")) {
        const p = join(dir, "12mp.png");
        writeFileSync(p, encodePng(img12));
        paths["png12"] = p;
      }
      if (needed.has("webp12vp8l")) {
        const p = join(dir, "12mp.webp");
        writeFileSync(p, encodeWebp(img12));
        paths["webp12vp8l"] = p;
      }
      if (needed.has("raw12")) {
        const p = join(dir, "12mp.rgba");
        writeFileSync(p, img12.data);
        paths["raw12"] = p;
      }
    }

    const baselines = new Map<string, WorkerReport>();
    for (const key of needed) {
      const p = paths[key] ?? "";
      baselines.set(key, spawnCase("baseline", p));
    }

    const results: Array<{
      readonly id: string;
      readonly label: string;
      readonly ms: number;
      readonly peakRssMb: number;
      readonly extraRssMb: number;
      readonly maxExtraRssMb: number;
      readonly ok: boolean;
      readonly inputKb: number;
      readonly outKb: number;
      readonly detail: string;
    }> = [];

    let failed = 0;
    for (const spec of selected) {
      const p = paths[spec.fixture] ?? "";
      const base = baselines.get(spec.fixture);
      const rep = spawnCase(spec.id, p);
      const peakRssMb = rep.maxRssBytes / 1048576;
      const baseRssMb = (base?.maxRssBytes ?? 0) / 1048576;
      const extraRssMb = Math.max(0, peakRssMb - baseRssMb);
      const ok = extraRssMb <= spec.maxExtraRssMb;
      if (!ok) {
        failed += 1;
      }
      results.push({
        id: spec.id,
        label: spec.label,
        ms: Number(rep.ms.toFixed(1)),
        peakRssMb: Number(peakRssMb.toFixed(1)),
        extraRssMb: Number(extraRssMb.toFixed(1)),
        maxExtraRssMb: spec.maxExtraRssMb,
        ok,
        inputKb: Math.round((base?.outBytes ?? 0) / 1024),
        outKb: Math.round(rep.outBytes / 1024),
        detail: rep.detail,
      });
    }

    if (jsonMode) {
      console.log(
        JSON.stringify(
          { node: process.version, platform: process.platform, arch: process.arch, results },
          null,
          2,
        ),
      );
    } else {
      console.log(
        `Peak memory (isolated subprocess per case), node ${process.version} (${process.platform}/${process.arch})`,
      );
      for (const r of results) {
        const status = checkMode ? (r.ok ? "ok   " : "FAIL ") : "";
        console.log(
          `${status}${r.label.padEnd(40)} ${r.ms.toFixed(0).padStart(6)} ms  peak ${r.peakRssMb
            .toFixed(1)
            .padStart(5)} MB  extra +${r.extraRssMb
            .toFixed(1)
            .padStart(
              5,
            )} MB (cap ${r.maxExtraRssMb} MB)  ${r.inputKb}KB → ${r.outKb}KB (${r.detail})`,
        );
      }
    }

    if (checkMode && failed > 0) {
      process.exitCode = 1;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

main();
