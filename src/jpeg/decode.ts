import type { DecodeLimits } from "../limits.ts";
import type { PixelBuffer } from "../pixels.ts";
import { BitReader } from "./bits.ts";
import {
  checkJpegBudget,
  parseSofHeader,
  precisionMessage,
  skipJpegEntropy,
  unsupportedSofMessage,
} from "./budget.ts";
import { idct2, idct4, idct8 } from "./dct.ts";
import { jpegError, jpegRangeError } from "./error.ts";
import { applyOrientation, parseExifOrientation } from "./exif.ts";
import {
  buildDecodeTable,
  decodeAc,
  decodeAcScaled,
  decodeDc,
  skipAc,
  type HuffmanDecode,
} from "./huffman.ts";
import {
  decodeAcFirst,
  decodeAcFirstCompact,
  decodeAcRefine,
  decodeAcRefineCompact,
  decodeDcFirst,
  decodeDcRefine,
  resetProgressiveScan,
  type ProgressiveScan,
} from "./progressive.ts";
import { ZIGZAG } from "./tables.ts";
import { upsampleComponentRow } from "./upsample.ts";

export type JpegDecodeScale = "1/1" | "1/2" | "1/4" | "1/8";

export type JpegDecodeOptions = DecodeLimits & {
  /** Default `"apply"`: rotate/flip RGBA using EXIF tag 0x0112. */
  readonly orientation?: "apply" | "ignore";
  /**
   * Chroma reconstruction. Default `"fancy"` is libjpeg-turbo's triangle filter
   * (h2v1 / h2v2 / h1v2). `"nearest"` replicates samples (`djpeg -nosmooth`).
   */
  readonly upsample?: "fancy" | "nearest";
  /**
   * DCT-domain downscale factor (matches `djpeg -scale`). Default `"1/1"`.
   * `"1/2"`, `"1/4"`, and `"1/8"` run 4×4, 2×2, and 1×1 (DC-only) inverse DCTs,
   * shrinking output dimensions to `ceil(width / denom) × ceil(height / denom)`
   * with proportionally less CPU and memory.
   */
  readonly scale?: JpegDecodeScale;
};

export type JpegQuantTable = {
  readonly precision: 0 | 1;
  readonly values: Uint16Array;
};

export type JpegCoeffComponent = {
  readonly id: number;
  readonly h: number;
  readonly v: number;
  readonly qTable: number;
  readonly blocksW: number;
  readonly blocksH: number;
  readonly scanBlocksW: number;
  readonly scanBlocksH: number;
  /** Zigzag-order quantized coefficients, MCU-padded block grid. */
  readonly coeffs: Int16Array;
};

export type JpegCoefficients = {
  readonly width: number;
  readonly height: number;
  readonly progressive: boolean;
  readonly maxH: number;
  readonly maxV: number;
  readonly mcuCols: number;
  readonly mcuRows: number;
  readonly components: readonly JpegCoeffComponent[];
  readonly quantTables: ReadonlyArray<JpegQuantTable | undefined>;
  readonly orientation: number;
  readonly adobe: number | undefined;
  /** Original Adobe APP14 payload, copied verbatim on transcode. */
  readonly adobeBytes: Uint8Array | undefined;
};

export type JpegHeaderInfo = {
  readonly width: number;
  readonly height: number;
  readonly progressive: boolean;
  readonly orientation: number;
};

export type JpegStreamInfo = {
  readonly width: number;
  readonly height: number;
  readonly orientation: number;
};

/**
 * Scans per image. Every scan walks the whole block grid, so the scan count is a
 * CPU multiplier an attacker gets for ~10 bytes each. A real progressive file
 * has ~10 (libjpeg-turbo's default script); libjpeg-turbo's fuzz harnesses set
 * `TJPARAM_SCANLIMIT` to 100 and we use the same number.
 */
const MAX_SCANS = 100;

type Component = {
  id: number;
  h: number;
  v: number;
  qTable: number;
  dcTable: number;
  acTable: number;
  pred: number;
  /** MCU-padded block grid (interleaved scans write here). */
  blocksW: number;
  blocksH: number;
  /** Non-interleaved raster: ceil(compWidth/8) × ceil(compHeight/8). */
  scanBlocksW: number;
  scanBlocksH: number;
  coeffs: Int16Array;
  /** 64-bit per-block non-zero bitmask for compact 1/2 and 1/4 progressive decode. */
  nzMask: Uint32Array;
};

type StripComponent = {
  readonly id: number;
  readonly h: number;
  readonly v: number;
  readonly qTable: number;
  readonly planeW: number;
  readonly planeH: number;
  readonly ringH: number;
  readonly strip: Uint8Array;
};

type Frame = {
  width: number;
  height: number;
  progressive: boolean;
  maxH: number;
  maxV: number;
  mcuCols: number;
  mcuRows: number;
  components: Component[];
};

function u8(data: Uint8Array, i: number): number {
  const v = data[i];
  if (v === undefined) {
    throw jpegError("truncated");
  }
  return v;
}

function readUint16(data: Uint8Array, offset: number): number {
  return (u8(data, offset) << 8) | u8(data, offset + 1);
}

function skipFill(data: Uint8Array, pos: number): number {
  let i = pos;
  while (i < data.length && data[i] === 0xff) {
    i += 1;
  }
  return i;
}

function clamp8(x: number): number {
  const r = Math.round(x);
  if (r < 0) {
    return 0;
  }
  if (r > 255) {
    return 255;
  }
  return r;
}

// Top-left 4×4 DCT coefficients in zigzag order: source zigzag idx, 4×4 dst idx, 8×8 quant idx.
const ZZ4_SRC = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 12, 13, 17, 18, 24]);
const ZZ4_DST = new Uint8Array([0, 1, 4, 8, 5, 2, 3, 6, 9, 12, 13, 10, 7, 11, 14, 15]);
const ZZ4_NAT = new Uint8Array([0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 25, 18, 11, 19, 26, 27]);
const ZZ2_SRC = new Uint8Array([0, 1, 2, 4]);
const ZZ2_NAT = new Uint8Array([0, 1, 8, 9]);

function buildZzMap(src: Uint8Array): Int8Array {
  const map = new Int8Array(64);
  map.fill(-1);
  for (let i = 0; i < src.length; i++) {
    const k = src[i];
    if (k !== undefined) {
      map[k] = i;
    }
  }
  return map;
}

const ZZ4_MAP = buildZzMap(ZZ4_SRC);
const ZZ2_MAP = buildZzMap(ZZ2_SRC);

function coeffStrideForScale(scaleDenom: 1 | 2 | 4 | 8): number {
  if (scaleDenom === 8) {
    return 1;
  }
  if (scaleDenom === 4) {
    return 4;
  }
  if (scaleDenom === 2) {
    return 16;
  }
  return 64;
}

function dequantIdct(zz: ArrayLike<number>, quant: Uint16Array, scratch: Float64Array): void {
  scratch.fill(0);
  for (let i = 0; i < 64; i++) {
    const n = ZIGZAG[i] ?? 0;
    scratch[n] = (zz[i] ?? 0) * (quant[n] ?? 1);
  }
  idct8(scratch);
}

function dequantIdct4(zz: ArrayLike<number>, quant: Uint16Array, scratch: Float64Array): void {
  for (let i = 0; i < 16; i++) {
    const src = ZZ4_SRC[i]!;
    const dst = ZZ4_DST[i]!;
    const nat = ZZ4_NAT[i]!;
    scratch[dst] = (zz[src] ?? 0) * (quant[nat] ?? 1);
  }
  idct4(scratch);
}

function dequantIdct4Compact(
  coeffs: Int16Array,
  base: number,
  quant: Uint16Array,
  scratch: Float64Array,
): void {
  for (let i = 0; i < 16; i++) {
    const dst = ZZ4_DST[i]!;
    const nat = ZZ4_NAT[i]!;
    scratch[dst] = (coeffs[base + i] ?? 0) * (quant[nat] ?? 1);
  }
  idct4(scratch);
}

function dequantIdct2(zz: ArrayLike<number>, quant: Uint16Array, scratch: Float64Array): void {
  scratch[0] = (zz[0] ?? 0) * (quant[0] ?? 1);
  scratch[1] = (zz[1] ?? 0) * (quant[1] ?? 1);
  scratch[2] = (zz[2] ?? 0) * (quant[8] ?? 1);
  scratch[3] = (zz[4] ?? 0) * (quant[9] ?? 1);
  idct2(scratch);
}

function dequantIdct2Compact(
  coeffs: Int16Array,
  base: number,
  quant: Uint16Array,
  scratch: Float64Array,
): void {
  scratch[0] = (coeffs[base] ?? 0) * (quant[ZZ2_NAT[0]!] ?? 1);
  scratch[1] = (coeffs[base + 1] ?? 0) * (quant[ZZ2_NAT[1]!] ?? 1);
  scratch[2] = (coeffs[base + 2] ?? 0) * (quant[ZZ2_NAT[2]!] ?? 1);
  scratch[3] = (coeffs[base + 3] ?? 0) * (quant[ZZ2_NAT[3]!] ?? 1);
  idct2(scratch);
}

function blitU8Ring(
  strip: Uint8Array,
  planeW: number,
  ringH: number,
  blockX: number,
  blockY: number,
  block: Float64Array,
  blockSize = 8,
): void {
  const px = blockX * blockSize;
  const py = blockY * blockSize;
  for (let row = 0; row < blockSize; row++) {
    const dst = ((py + row) % ringH) * planeW + px;
    const src = row * blockSize;
    for (let col = 0; col < blockSize; col++) {
      strip[dst + col] = clamp8((block[src + col] ?? 0) + 128);
    }
  }
}

function coeffBlock(comp: Component, bx: number, by: number): Int16Array {
  const i = (by * comp.blocksW + bx) * 64;
  return comp.coeffs.subarray(i, i + 64);
}

function parseDqt(payload: Uint8Array, qTables: Array<JpegQuantTable | undefined>): void {
  let i = 0;
  while (i < payload.length) {
    const info = u8(payload, i);
    i += 1;
    const id = info & 0x0f;
    const precision = info >> 4;
    if (precision !== 0 && precision !== 1) {
      throw jpegError("invalid quantization table precision");
    }
    const sampleBytes = precision === 0 ? 1 : 2;
    if (i + 64 * sampleBytes > payload.length) {
      throw jpegError("truncated DQT");
    }
    const values = new Uint16Array(64);
    for (let k = 0; k < 64; k++) {
      const n = ZIGZAG[k] ?? 0;
      if (precision === 0) {
        values[n] = u8(payload, i);
        i += 1;
      } else {
        values[n] = readUint16(payload, i);
        i += 2;
      }
    }
    qTables[id] = { precision: precision === 0 ? 0 : 1, values };
  }
}

function parseDht(
  payload: Uint8Array,
  dcTables: Array<HuffmanDecode | undefined>,
  acTables: Array<HuffmanDecode | undefined>,
): void {
  let i = 0;
  while (i < payload.length) {
    const info = u8(payload, i);
    i += 1;
    const id = info & 0x0f;
    const cls = info >> 4;
    if (cls !== 0 && cls !== 1) {
      throw jpegError("invalid DHT class");
    }
    if (i + 16 > payload.length) {
      throw jpegError("truncated DHT");
    }
    const bits = payload.subarray(i, i + 16);
    i += 16;
    let nsym = 0;
    for (let b = 0; b < 16; b++) {
      nsym += bits[b] ?? 0;
    }
    if (nsym > 256 || i + nsym > payload.length) {
      throw jpegError("truncated DHT");
    }
    const vals = payload.subarray(i, i + nsym);
    i += nsym;
    const table = buildDecodeTable(bits, vals);
    if (cls === 0) {
      dcTables[id] = table;
    } else {
      acTables[id] = table;
    }
  }
}

function parseSof(payload: Uint8Array, progressive: boolean, maxPixels: number | undefined): Frame {
  const sof = parseSofHeader(payload);
  if (sof.precision !== 8) {
    throw jpegError(precisionMessage(sof.precision));
  }
  checkJpegBudget(sof, maxPixels);
  const components: Component[] = sof.components.map((c) => ({
    id: c.id,
    h: c.h,
    v: c.v,
    qTable: c.qTable,
    dcTable: 0,
    acTable: 0,
    pred: 0,
    blocksW: c.blocksW,
    blocksH: c.blocksH,
    scanBlocksW: c.scanBlocksW,
    scanBlocksH: c.scanBlocksH,
    coeffs: new Int16Array(0),
    nzMask: new Uint32Array(0),
  }));
  return {
    width: sof.width,
    height: sof.height,
    progressive,
    maxH: sof.maxH,
    maxV: sof.maxV,
    mcuCols: sof.mcuCols,
    mcuRows: sof.mcuRows,
    components,
  };
}

/**
 * Allocate per-component coefficient storage on the first scan.
 * Compact storage for scaled progressive decode: 1 Int16/block at 1/8,
 * 4 Int16 + 8 B non-zero mask at 1/4, 16 Int16 + 8 B non-zero mask at 1/2,
 * and full 64 Int16/block at 1/1.
 */
function ensureCoeffBuffers(frame: Frame, scaleDenom: 1 | 2 | 4 | 8): void {
  const stride = coeffStrideForScale(scaleDenom);
  const needMask = frame.progressive && (scaleDenom === 2 || scaleDenom === 4);
  for (const c of frame.components) {
    if (c.coeffs.length === 0) {
      const blocks = c.blocksW * c.blocksH;
      c.coeffs = new Int16Array(blocks * stride);
      if (needMask) {
        c.nzMask = new Uint32Array(blocks * 2);
      }
    }
  }
}

function parseAdobeTransform(payload: Uint8Array): number | undefined {
  if (payload.length < 12) {
    return undefined;
  }
  if (
    u8(payload, 0) !== 0x41 ||
    u8(payload, 1) !== 0x64 ||
    u8(payload, 2) !== 0x6f ||
    u8(payload, 3) !== 0x62 ||
    u8(payload, 4) !== 0x65
  ) {
    return undefined;
  }
  return u8(payload, 11);
}

type ScanKind = {
  baseline: boolean;
  dc: "first" | "refine" | false;
  ac: "first" | "refine" | false;
};

function scanKind(progressive: boolean, ss: number, se: number, ah: number, al: number): ScanKind {
  if (!progressive) {
    if (ss !== 0 || se !== 63 || ah !== 0 || al !== 0) {
      throw jpegError("progressive spectral selection is not supported");
    }
    return { baseline: true, dc: false, ac: false };
  }
  if (ss < 0 || se < ss || se > 63 || al > 13 || ah > 13 || (ss === 0 && se !== 0)) {
    throw jpegError("invalid spectral selection");
  }
  const dc: ScanKind["dc"] = ss === 0 ? (ah === 0 ? "first" : "refine") : false;
  const ac: ScanKind["ac"] = se > 0 ? (ah === 0 ? "first" : "refine") : false;
  if (!dc && !ac) {
    throw jpegError("invalid spectral selection");
  }
  return { baseline: false, dc, ac };
}

type ParsedSos = {
  readonly scanComps: Component[];
  readonly ss: number;
  readonly se: number;
  readonly ah: number;
  readonly al: number;
  readonly kind: ScanKind;
  readonly dataStart: number;
};

function parseSosHeader(data: Uint8Array, sosOffset: number, frame: Frame): ParsedSos {
  const length = readUint16(data, sosOffset);
  if (length < 6 || sosOffset + length > data.length) {
    throw jpegError("truncated SOS");
  }
  const payload = data.subarray(sosOffset + 2, sosOffset + length);
  const nScan = u8(payload, 0);
  if (nScan < 1 || nScan > frame.components.length) {
    throw jpegError("invalid SOS component count");
  }
  let p = 1;
  const scanComps: Component[] = [];
  const seenScanIds = new Set<number>();
  for (let i = 0; i < nScan; i++) {
    const id = u8(payload, p);
    const tables = u8(payload, p + 1);
    p += 2;
    if (seenScanIds.has(id)) {
      throw jpegError("duplicate component id in SOS");
    }
    seenScanIds.add(id);
    const comp = frame.components.find((c) => c.id === id);
    if (comp === undefined) {
      throw jpegError("SOS component id is not in SOF");
    }
    comp.dcTable = tables >> 4;
    comp.acTable = tables & 0x0f;
    scanComps.push(comp);
  }
  const ss = u8(payload, p);
  const se = u8(payload, p + 1);
  const ahAl = u8(payload, p + 2);
  const ah = ahAl >> 4;
  const al = ahAl & 0x0f;
  const kind = scanKind(frame.progressive, ss, se, ah, al);
  return { scanComps, ss, se, ah, al, kind, dataStart: sosOffset + length };
}

function decodeScan(
  data: Uint8Array,
  sosOffset: number,
  frame: Frame,
  dcTables: Array<HuffmanDecode | undefined>,
  acTables: Array<HuffmanDecode | undefined>,
  restartInterval: number,
  scaleDenom: 1 | 2 | 4 | 8 = 1,
): number {
  ensureCoeffBuffers(frame, scaleDenom);
  const sos = parseSosHeader(data, sosOffset, frame);
  const { scanComps, ss, se, ah, al, kind, dataStart } = sos;

  // For 1/8 progressive decode, skip pure-AC scans entirely (DC is always ss=se=0).
  if (scaleDenom === 8 && !kind.baseline && ss > 0) {
    return skipJpegEntropy(data, dataStart);
  }

  const bits = new BitReader(data, dataStart);
  const zz = new Int32Array(64);
  const prog: ProgressiveScan = { ss, se, ah, al, eobrun: 0, acState: 0, acNext: 0 };
  const interleaved = scanComps.length > 1;
  const totalMcus = interleaved
    ? frame.mcuCols * frame.mcuRows
    : (() => {
        const c0 = scanComps[0];
        if (c0 === undefined) {
          throw jpegError("invalid SOS component count");
        }
        return c0.scanBlocksW * c0.scanBlocksH;
      })();

  let mcu = 0;
  while (mcu < totalMcus) {
    const interval =
      restartInterval > 0 ? Math.min(totalMcus - mcu, restartInterval) : totalMcus - mcu;
    for (const c of frame.components) {
      c.pred = 0;
    }
    resetProgressiveScan(prog);

    const intervalEnd = mcu + interval;
    for (let n = 0; n < interval; n++) {
      if (bits.exhausted) {
        if (restartInterval > 0 && bits.atRestart && intervalEnd < totalMcus) {
          mcu = intervalEnd;
          break;
        }
        return bits.offset;
      }
      if (interleaved) {
        const mx = mcu % frame.mcuCols;
        const my = Math.floor(mcu / frame.mcuCols);
        for (const comp of scanComps) {
          for (let v = 0; v < comp.v; v++) {
            for (let h = 0; h < comp.h; h++) {
              decodeDataUnit(
                bits,
                comp,
                mx * comp.h + h,
                my * comp.v + v,
                kind,
                dcTables,
                acTables,
                zz,
                prog,
                scaleDenom,
              );
            }
          }
        }
      } else {
        const comp = scanComps[0];
        if (comp === undefined) {
          throw jpegError("invalid SOS component count");
        }
        const bx = mcu % comp.scanBlocksW;
        const by = Math.floor(mcu / comp.scanBlocksW);
        decodeDataUnit(bits, comp, bx, by, kind, dcTables, acTables, zz, prog, scaleDenom);
      }
      mcu += 1;
    }

    if (mcu < totalMcus) {
      if (bits.exhausted && !bits.atRestart) {
        return bits.offset;
      }
      bits.consumeRestart();
    }
  }

  return bits.offset;
}

function decodeDataUnit(
  bits: BitReader,
  comp: Component,
  bx: number,
  by: number,
  kind: ScanKind,
  dcTables: Array<HuffmanDecode | undefined>,
  acTables: Array<HuffmanDecode | undefined>,
  zz: Int32Array,
  prog: ProgressiveScan,
  scaleDenom: 1 | 2 | 4 | 8 = 1,
): void {
  const blockIdx = by * comp.blocksW + bx;
  if (kind.baseline) {
    const dcTab = dcTables[comp.dcTable];
    const acTab = acTables[comp.acTable];
    if (dcTab === undefined || acTab === undefined) {
      throw jpegError("missing a Huffman table");
    }
    if (scaleDenom === 8) {
      const dc = decodeDc(bits, dcTab, comp.pred);
      comp.pred = dc;
      skipAc(bits, acTab);
      comp.coeffs[blockIdx] = dc;
      return;
    }
    if (scaleDenom === 4) {
      zz[0] = 0;
      zz[1] = 0;
      zz[2] = 0;
      zz[4] = 0;
      const dc = decodeDc(bits, dcTab, comp.pred);
      comp.pred = dc;
      zz[0] = dc;
      decodeAcScaled(bits, acTab, zz, 4);
      const base = blockIdx * 4;
      comp.coeffs[base] = zz[0];
      comp.coeffs[base + 1] = zz[1];
      comp.coeffs[base + 2] = zz[2];
      comp.coeffs[base + 3] = zz[4];
      return;
    }
    if (scaleDenom === 2) {
      zz.fill(0, 0, 25);
      const dc = decodeDc(bits, dcTab, comp.pred);
      comp.pred = dc;
      zz[0] = dc;
      decodeAcScaled(bits, acTab, zz, 24);
      const base = blockIdx * 16;
      for (let i = 0; i < 16; i++) {
        comp.coeffs[base + i] = zz[ZZ4_SRC[i]!] ?? 0;
      }
      return;
    }
    zz.fill(0);
    const dc = decodeDc(bits, dcTab, comp.pred);
    comp.pred = dc;
    zz[0] = dc;
    decodeAc(bits, acTab, zz);
    const dest = coeffBlock(comp, bx, by);
    for (let i = 0; i < 64; i++) {
      dest[i] = zz[i] ?? 0;
    }
    return;
  }

  if (scaleDenom === 8) {
    const slot = comp.coeffs.subarray(blockIdx, blockIdx + 1);
    if (kind.dc === "first") {
      const dcTab = dcTables[comp.dcTable];
      if (dcTab === undefined) {
        throw jpegError("missing a Huffman table");
      }
      comp.pred = decodeDcFirst(bits, dcTab, slot, comp.pred, prog.al);
    } else if (kind.dc === "refine") {
      decodeDcRefine(bits, slot, prog.al);
    }
    return;
  }

  if (scaleDenom === 2 || scaleDenom === 4) {
    const stride = scaleDenom === 2 ? 16 : 4;
    const base = blockIdx * stride;
    if (kind.dc === "first") {
      const dcTab = dcTables[comp.dcTable];
      if (dcTab === undefined) {
        throw jpegError("missing a Huffman table");
      }
      const slot = comp.coeffs.subarray(base, base + 1);
      comp.pred = decodeDcFirst(bits, dcTab, slot, comp.pred, prog.al);
    } else if (kind.dc === "refine") {
      const slot = comp.coeffs.subarray(base, base + 1);
      decodeDcRefine(bits, slot, prog.al);
    }
    if (kind.ac) {
      const acTab = acTables[comp.acTable];
      if (acTab === undefined) {
        throw jpegError("missing a Huffman table");
      }
      const zzMap = scaleDenom === 2 ? ZZ4_MAP : ZZ2_MAP;
      const maskBase = blockIdx * 2;
      if (kind.ac === "first") {
        decodeAcFirstCompact(bits, acTab, comp.coeffs, base, comp.nzMask, maskBase, zzMap, prog);
      } else {
        decodeAcRefineCompact(bits, acTab, comp.coeffs, base, comp.nzMask, maskBase, zzMap, prog);
      }
    }
    return;
  }

  const coeffs = coeffBlock(comp, bx, by);
  if (kind.dc === "first") {
    const dcTab = dcTables[comp.dcTable];
    if (dcTab === undefined) {
      throw jpegError("missing a Huffman table");
    }
    comp.pred = decodeDcFirst(bits, dcTab, coeffs, comp.pred, prog.al);
  } else if (kind.dc === "refine") {
    decodeDcRefine(bits, coeffs, prog.al);
  }
  if (kind.ac) {
    const acTab = acTables[comp.acTable];
    if (acTab === undefined) {
      throw jpegError("missing a Huffman table");
    }
    if (kind.ac === "first") {
      decodeAcFirst(bits, acTab, coeffs, prog);
    } else {
      decodeAcRefine(bits, acTab, coeffs, prog);
    }
  }
}

function findStripComponent(
  components: readonly StripComponent[],
  id: number,
): StripComponent | undefined {
  for (const c of components) {
    if (c.id === id) {
      return c;
    }
  }
  return undefined;
}

function upsampleStripRow(
  comp: StripComponent,
  maxH: number,
  maxV: number,
  width: number,
  height: number,
  outY: number,
  dst: Uint8Array,
  fancy: boolean,
): void {
  upsampleComponentRow(
    comp.strip,
    comp.planeW,
    comp.planeH,
    comp.h,
    comp.v,
    maxH,
    maxV,
    width,
    height,
    outY,
    dst,
    fancy,
    comp.ringH,
  );
}

/**
 * Row-by-row color converter backed by bounded per-component ring strips.
 * Writes directly into a single reusable RGBA scratch row (zero per-pixel
 * object allocation) and invokes `onRow(y, rgbaRow)`.
 */
function createRowEmitter(
  width: number,
  height: number,
  components: readonly StripComponent[],
  adobeTransform: number | undefined,
  fancy: boolean,
  onRow: (y: number, rgbaRow: Uint8Array) => void,
): (y: number) => void {
  const n = components.length;
  const row0 = new Uint8Array(width);
  const row1 = new Uint8Array(width);
  const row2 = new Uint8Array(width);
  const row3 = new Uint8Array(width);
  const rgbaRow = new Uint8Array(width * 4);

  let maxH = 1;
  let maxV = 1;
  for (const c of components) {
    if (c.h > maxH) {
      maxH = c.h;
    }
    if (c.v > maxV) {
      maxV = c.v;
    }
  }

  if (n === 1) {
    const yComp = components[0];
    if (yComp === undefined) {
      throw jpegError("missing a scan");
    }
    return (y: number): void => {
      upsampleStripRow(yComp, yComp.h, yComp.v, width, height, y, row0, fancy);
      let o = 0;
      for (let x = 0; x < width; x++) {
        const gy = row0[x] ?? 0;
        rgbaRow[o] = gy;
        rgbaRow[o + 1] = gy;
        rgbaRow[o + 2] = gy;
        rgbaRow[o + 3] = 255;
        o += 4;
      }
      onRow(y, rgbaRow);
    };
  }

  const c0 = components[0];
  const c1 = components[1];
  const c2 = components[2];
  if (c0 === undefined || c1 === undefined || c2 === undefined) {
    throw jpegError("missing color components");
  }

  if (n === 4) {
    const c3 = components[3];
    if (c3 === undefined) {
      throw jpegError("missing color components");
    }
    const ycck = adobeTransform === 2;
    return (y: number): void => {
      upsampleStripRow(c0, maxH, maxV, width, height, y, row0, fancy);
      upsampleStripRow(c1, maxH, maxV, width, height, y, row1, fancy);
      upsampleStripRow(c2, maxH, maxV, width, height, y, row2, fancy);
      upsampleStripRow(c3, maxH, maxV, width, height, y, row3, fancy);
      let o = 0;
      for (let x = 0; x < width; x++) {
        const a = row0[x] ?? 0;
        const b = row1[x] ?? 0;
        const c = row2[x] ?? 0;
        const k = row3[x] ?? 0;
        if (ycck) {
          const cb0 = b - 128;
          const cr0 = c - 128;
          const rr = clamp8(a + 1.402 * cr0);
          const gg = clamp8(a - 0.344136 * cb0 - 0.714136 * cr0);
          const bb = clamp8(a + 1.772 * cb0);
          rgbaRow[o] = clamp8((rr * k) / 255);
          rgbaRow[o + 1] = clamp8((gg * k) / 255);
          rgbaRow[o + 2] = clamp8((bb * k) / 255);
        } else {
          rgbaRow[o] = clamp8((a * k) / 255);
          rgbaRow[o + 1] = clamp8((b * k) / 255);
          rgbaRow[o + 2] = clamp8((c * k) / 255);
        }
        rgbaRow[o + 3] = 255;
        o += 4;
      }
      onRow(y, rgbaRow);
    };
  }

  if (adobeTransform === 0) {
    return (y: number): void => {
      upsampleStripRow(c0, maxH, maxV, width, height, y, row0, fancy);
      upsampleStripRow(c1, maxH, maxV, width, height, y, row1, fancy);
      upsampleStripRow(c2, maxH, maxV, width, height, y, row2, fancy);
      let o = 0;
      for (let x = 0; x < width; x++) {
        rgbaRow[o] = row0[x] ?? 0;
        rgbaRow[o + 1] = row1[x] ?? 0;
        rgbaRow[o + 2] = row2[x] ?? 0;
        rgbaRow[o + 3] = 255;
        o += 4;
      }
      onRow(y, rgbaRow);
    };
  }

  const yComp = findStripComponent(components, 1) ?? c0;
  const cbComp = findStripComponent(components, 2) ?? c1;
  const crComp = findStripComponent(components, 3) ?? c2;
  return (y: number): void => {
    upsampleStripRow(yComp, maxH, maxV, width, height, y, row0, fancy);
    upsampleStripRow(cbComp, maxH, maxV, width, height, y, row1, fancy);
    upsampleStripRow(crComp, maxH, maxV, width, height, y, row2, fancy);
    let o = 0;
    for (let x = 0; x < width; x++) {
      const yv = row0[x] ?? 0;
      const cb0 = (row1[x] ?? 0) - 128;
      const cr0 = (row2[x] ?? 0) - 128;
      rgbaRow[o] = clamp8(yv + 1.402 * cr0);
      rgbaRow[o + 1] = clamp8(yv - 0.344136 * cb0 - 0.714136 * cr0);
      rgbaRow[o + 2] = clamp8(yv + 1.772 * cb0);
      rgbaRow[o + 3] = 255;
      o += 4;
    }
    onRow(y, rgbaRow);
  };
}

function decodeAndBlitBaselineBlock(
  bits: BitReader,
  comp: Component,
  sc: StripComponent,
  dcTab: HuffmanDecode,
  acTab: HuffmanDecode,
  qv: Uint16Array,
  bx: number,
  by: number,
  blockSize: number,
  zz: Int32Array,
  scratch: Float64Array,
): void {
  if (blockSize === 1) {
    const dc = decodeDc(bits, dcTab, comp.pred);
    comp.pred = dc;
    skipAc(bits, acTab);
    sc.strip[(by % sc.ringH) * sc.planeW + bx] = clamp8(dc * (qv[0] ?? 1) * 0.125 + 128);
    return;
  }
  if (blockSize === 2) {
    zz[1] = 0;
    zz[2] = 0;
    zz[4] = 0;
    const dc = decodeDc(bits, dcTab, comp.pred);
    comp.pred = dc;
    zz[0] = dc;
    decodeAcScaled(bits, acTab, zz, 4);
    dequantIdct2(zz, qv, scratch);
    blitU8Ring(sc.strip, sc.planeW, sc.ringH, bx, by, scratch, 2);
    return;
  }
  if (blockSize === 4) {
    zz.fill(0, 0, 25);
    const dc = decodeDc(bits, dcTab, comp.pred);
    comp.pred = dc;
    zz[0] = dc;
    decodeAcScaled(bits, acTab, zz, 24);
    dequantIdct4(zz, qv, scratch);
    blitU8Ring(sc.strip, sc.planeW, sc.ringH, bx, by, scratch, 4);
    return;
  }
  zz.fill(0);
  const dc = decodeDc(bits, dcTab, comp.pred);
  comp.pred = dc;
  zz[0] = dc;
  decodeAc(bits, acTab, zz);
  dequantIdct(zz, qv, scratch);
  blitU8Ring(sc.strip, sc.planeW, sc.ringH, bx, by, scratch, 8);
}

/**
 * Stream a single-scan baseline JPEG MCU row by MCU row directly to `onRow`,
 * holding only a 2-MCU-row ring strip per component (~270 KB at 5600 px width,
 * shrinking proportionally with `scaleDenom`) instead of full-image Int16
 * coefficients and Uint8 component planes.
 */
function streamBaselineScan(
  data: Uint8Array,
  sos: ParsedSos,
  frame: Frame,
  qTables: ReadonlyArray<JpegQuantTable | undefined>,
  dcTables: ReadonlyArray<HuffmanDecode | undefined>,
  acTables: ReadonlyArray<HuffmanDecode | undefined>,
  restartInterval: number,
  adobeTransform: number | undefined,
  fancy: boolean,
  scaleDenom: 1 | 2 | 4 | 8,
  onRow: (y: number, rgbaRow: Uint8Array) => void,
): number {
  const { scanComps, dataStart } = sos;
  for (const c of frame.components) {
    if (qTables[c.qTable] === undefined) {
      throw jpegError("missing a quantization table");
    }
  }
  const dcTabs: HuffmanDecode[] = [];
  const acTabs: HuffmanDecode[] = [];
  const quantVals: Uint16Array[] = [];
  for (const c of scanComps) {
    const dcTab = dcTables[c.dcTable];
    const acTab = acTables[c.acTable];
    const quant = qTables[c.qTable];
    if (dcTab === undefined || acTab === undefined) {
      throw jpegError("missing a Huffman table");
    }
    if (quant === undefined) {
      throw jpegError("missing a quantization table");
    }
    dcTabs.push(dcTab);
    acTabs.push(acTab);
    quantVals.push(quant.values);
  }

  const blockSize = 8 / scaleDenom;
  const outW = Math.ceil(frame.width / scaleDenom);
  const outH = Math.ceil(frame.height / scaleDenom);
  const interleaved = scanComps.length > 1;
  const stripsById = new Map<number, StripComponent>();
  const stripComps: StripComponent[] = frame.components.map((c) => {
    const planeW = c.blocksW * blockSize;
    const planeH = c.blocksH * blockSize;
    const unitV = interleaved ? c.v : 1;
    const ringH = unitV * 2 * blockSize;
    const sc: StripComponent = {
      id: c.id,
      h: c.h,
      v: c.v,
      qTable: c.qTable,
      planeW,
      planeH,
      ringH,
      strip: new Uint8Array(planeW * ringH),
    };
    stripsById.set(c.id, sc);
    return sc;
  });
  const scanStrips: StripComponent[] = scanComps.map((c) => stripsById.get(c.id)!);

  const emitRow = createRowEmitter(outW, outH, stripComps, adobeTransform, fancy, onRow);

  const cols = interleaved ? frame.mcuCols : (scanComps[0]?.scanBlocksW ?? 0);
  const rows = interleaved ? frame.mcuRows : (scanComps[0]?.scanBlocksH ?? 0);
  const mcuH = (interleaved ? frame.maxV : 1) * blockSize;
  const totalMcus = cols * rows;

  const bits = new BitReader(data, dataStart);
  const zz = new Int32Array(64);
  const scratch = new Float64Array(64);

  for (const c of frame.components) {
    c.pred = 0;
  }

  let mcu = 0;
  let mcuInInterval = 0;
  let skipUntilMcu = -1;
  let scanStopped = false;
  let nextOutY = 0;

  for (let my = 0; my < rows; my++) {
    // Pre-fill this MCU row's ring half with 128 (gray = IDCT of all zeros)
    // so truncated scans closed with EOI match the coefficient-store path.
    const half = my & 1;
    for (const sc of stripComps) {
      const unitV = interleaved ? sc.v : 1;
      const halfRows = unitV * blockSize;
      const start = half * halfRows * sc.planeW;
      sc.strip.fill(128, start, start + halfRows * sc.planeW);
    }

    if (!scanStopped) {
      for (let mx = 0; mx < cols; mx++) {
        if (restartInterval > 0 && mcuInInterval === restartInterval) {
          if (bits.exhausted && !bits.atRestart) {
            scanStopped = true;
            break;
          }
          bits.consumeRestart();
          for (const c of frame.components) {
            c.pred = 0;
          }
          mcuInInterval = 0;
          skipUntilMcu = -1;
        }

        if (mcu < skipUntilMcu) {
          mcu += 1;
          mcuInInterval += 1;
          continue;
        }

        if (bits.exhausted) {
          if (restartInterval > 0 && bits.atRestart) {
            const intervalEnd = Math.min(totalMcus, mcu - mcuInInterval + restartInterval);
            if (intervalEnd < totalMcus) {
              skipUntilMcu = intervalEnd;
              mcu += 1;
              mcuInInterval += 1;
              continue;
            }
          }
          scanStopped = true;
          break;
        }

        if (interleaved) {
          for (let ci = 0; ci < scanComps.length; ci++) {
            const comp = scanComps[ci]!;
            const sc = scanStrips[ci]!;
            const dcTab = dcTabs[ci]!;
            const acTab = acTabs[ci]!;
            const qv = quantVals[ci]!;
            for (let v = 0; v < comp.v; v++) {
              const by = my * comp.v + v;
              for (let h = 0; h < comp.h; h++) {
                decodeAndBlitBaselineBlock(
                  bits,
                  comp,
                  sc,
                  dcTab,
                  acTab,
                  qv,
                  mx * comp.h + h,
                  by,
                  blockSize,
                  zz,
                  scratch,
                );
              }
            }
          }
        } else {
          decodeAndBlitBaselineBlock(
            bits,
            scanComps[0]!,
            scanStrips[0]!,
            dcTabs[0]!,
            acTabs[0]!,
            quantVals[0]!,
            mx,
            my,
            blockSize,
            zz,
            scratch,
          );
        }

        mcu += 1;
        mcuInInterval += 1;
      }
    }

    // Hold back the very last row of this MCU row until the next MCU row is
    // decoded so fancy vertical upsampling has both neighbors in the 2-MCU ring.
    const readyEnd = my === rows - 1 ? outH : Math.min(outH, (my + 1) * mcuH - 1);
    while (nextOutY < readyEnd) {
      emitRow(nextOutY);
      nextOutY += 1;
    }
  }

  return bits.offset;
}

/**
 * Stream IDCT + upsampling + color conversion MCU row by MCU row from decoded
 * coefficients (used for progressive SOF2 and multi-scan baseline SOF0). Avoids
 * materializing full-image Uint8 component planes.
 */
function streamCoeffsToRows(
  coeffs: JpegCoefficients,
  fancy: boolean,
  scaleDenom: 1 | 2 | 4 | 8,
  onRow: (y: number, rgbaRow: Uint8Array) => void,
): void {
  const blockSize = 8 / scaleDenom;
  const outW = Math.ceil(coeffs.width / scaleDenom);
  const outH = Math.ceil(coeffs.height / scaleDenom);

  const quantVals: Uint16Array[] = [];
  const stripComps: StripComponent[] = coeffs.components.map((c) => {
    const quant = coeffs.quantTables[c.qTable];
    if (quant === undefined) {
      throw jpegError("missing a quantization table");
    }
    quantVals.push(quant.values);
    const planeW = c.blocksW * blockSize;
    const planeH = c.blocksH * blockSize;
    const ringH = c.v * 2 * blockSize;
    return {
      id: c.id,
      h: c.h,
      v: c.v,
      qTable: c.qTable,
      planeW,
      planeH,
      ringH,
      strip: new Uint8Array(planeW * ringH),
    };
  });

  const emitRow = createRowEmitter(outW, outH, stripComps, coeffs.adobe, fancy, onRow);

  const scratch = new Float64Array(64);
  const mcuH = coeffs.maxV * blockSize;
  const coeffStride = coeffStrideForScale(scaleDenom);
  let nextOutY = 0;

  for (let my = 0; my < coeffs.mcuRows; my++) {
    for (let ci = 0; ci < coeffs.components.length; ci++) {
      const comp = coeffs.components[ci]!;
      const sc = stripComps[ci]!;
      const qv = quantVals[ci]!;
      for (let v = 0; v < comp.v; v++) {
        const by = my * comp.v + v;
        if (by >= comp.blocksH) {
          continue;
        }
        const rowOff = by * comp.blocksW * coeffStride;
        for (let bx = 0; bx < comp.blocksW; bx++) {
          const i = rowOff + bx * coeffStride;
          if (blockSize === 1) {
            sc.strip[(by % sc.ringH) * sc.planeW + bx] = clamp8(
              (comp.coeffs[i] ?? 0) * (qv[0] ?? 1) * 0.125 + 128,
            );
          } else if (blockSize === 2) {
            dequantIdct2Compact(comp.coeffs, i, qv, scratch);
            blitU8Ring(sc.strip, sc.planeW, sc.ringH, bx, by, scratch, 2);
          } else if (blockSize === 4) {
            dequantIdct4Compact(comp.coeffs, i, qv, scratch);
            blitU8Ring(sc.strip, sc.planeW, sc.ringH, bx, by, scratch, 4);
          } else {
            dequantIdct(comp.coeffs.subarray(i, i + 64), qv, scratch);
            blitU8Ring(sc.strip, sc.planeW, sc.ringH, bx, by, scratch, 8);
          }
        }
      }
    }

    const readyEnd = my === coeffs.mcuRows - 1 ? outH : Math.min(outH, (my + 1) * mcuH - 1);
    while (nextOutY < readyEnd) {
      emitRow(nextOutY);
      nextOutY += 1;
    }
  }
}

/**
 * Parse JPEG header (SOF0/SOF2 + EXIF orientation) without allocating buffers
 * or decoding scans. Validates `maxPixels` and unsupported SOF variants.
 */
export function peekJpegHeader(bytes: Uint8Array, maxPixels?: number): JpegHeaderInfo {
  if (bytes.length < 2) {
    throw jpegError("empty input");
  }
  if (u8(bytes, 0) !== 0xff || u8(bytes, 1) !== 0xd8) {
    throw jpegError("invalid signature");
  }
  let pos = 2;
  let width = 0;
  let height = 0;
  let progressive = false;
  let hasSof = false;
  let orientation = 1;

  while (pos < bytes.length) {
    if (u8(bytes, pos) !== 0xff) {
      throw jpegError("expected marker");
    }
    pos = skipFill(bytes, pos);
    if (pos >= bytes.length) {
      break;
    }
    const marker = u8(bytes, pos);
    pos += 1;
    if (marker === 0xd9 || marker === 0xda) {
      break;
    }
    if (marker === 0x00 || marker === 0xff) {
      throw jpegError("invalid marker");
    }
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      continue;
    }
    const length = readUint16(bytes, pos);
    if (length < 2 || pos + length > bytes.length) {
      throw jpegError("truncated segment");
    }
    const payload = bytes.subarray(pos + 2, pos + length);
    pos += length;

    if (marker === 0xc0 || marker === 0xc2) {
      if (hasSof) {
        throw jpegError("more than one frame");
      }
      const sof = parseSofHeader(payload);
      if (sof.precision !== 8) {
        throw jpegError(precisionMessage(sof.precision));
      }
      checkJpegBudget(sof, maxPixels);
      width = sof.width;
      height = sof.height;
      progressive = marker === 0xc2;
      hasSof = true;
    } else if (marker !== 0xc4 && marker !== 0xc8 && marker >= 0xc1 && marker <= 0xcf) {
      const named = unsupportedSofMessage(marker);
      throw jpegError(named ?? `unsupported frame type 0xFF${marker.toString(16)}`);
    } else if (marker === 0xe1) {
      const parsed = parseExifOrientation(payload);
      if (orientation === 1 && parsed !== 1) {
        orientation = parsed;
      }
    }
  }

  if (!hasSof) {
    throw jpegError("missing a scan");
  }
  return { width, height, progressive, orientation };
}

/**
 * Header + entropy decode to quantized zigzag coefficients. No dequant / IDCT /
 * color convert. Baseline and progressive inputs share this representation.
 */
export function decodeJpegCoefficients(
  bytes: Uint8Array,
  maxPixels?: number,
  scaleDenom: 1 | 2 | 4 | 8 = 1,
): JpegCoefficients {
  if (bytes.length < 2) {
    throw jpegError("empty input");
  }
  if (u8(bytes, 0) !== 0xff || u8(bytes, 1) !== 0xd8) {
    throw jpegError("invalid signature");
  }

  let pos = 2;
  const qTables: Array<JpegQuantTable | undefined> = [];
  const dcTables: Array<HuffmanDecode | undefined> = [];
  const acTables: Array<HuffmanDecode | undefined> = [];
  let frame: Frame | undefined;
  let restartInterval = 0;
  let adobeTransform: number | undefined;
  let adobeBytes: Uint8Array | undefined;
  let orientation = 1;
  let decoded = false;
  let scans = 0;

  while (pos < bytes.length) {
    if (u8(bytes, pos) !== 0xff) {
      throw jpegError("expected marker");
    }
    pos = skipFill(bytes, pos);
    if (pos >= bytes.length) {
      break;
    }
    const marker = u8(bytes, pos);
    pos += 1;

    if (marker === 0xd9) {
      break;
    }
    if (marker === 0x00 || marker === 0xff) {
      throw jpegError("invalid marker");
    }
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      continue;
    }

    if (marker === 0xda) {
      if (frame === undefined) {
        throw jpegError("SOS before SOF");
      }
      scans += 1;
      if (scans > MAX_SCANS) {
        throw jpegError(`more than ${MAX_SCANS} scans`);
      }
      pos = decodeScan(bytes, pos, frame, dcTables, acTables, restartInterval, scaleDenom);
      decoded = true;
      continue;
    }

    const length = readUint16(bytes, pos);
    if (length < 2 || pos + length > bytes.length) {
      throw jpegError("truncated segment");
    }
    const payload = bytes.subarray(pos + 2, pos + length);
    pos += length;

    if (marker === 0xdb) {
      parseDqt(payload, qTables);
    } else if (marker === 0xc4) {
      parseDht(payload, dcTables, acTables);
    } else if (marker === 0xc0 || marker === 0xc2) {
      if (frame !== undefined) {
        throw jpegError("more than one frame");
      }
      frame = parseSof(payload, marker === 0xc2, maxPixels);
    } else if (marker !== 0xc4 && marker !== 0xc8 && marker >= 0xc1 && marker <= 0xcf) {
      const named = unsupportedSofMessage(marker);
      throw jpegError(named ?? `unsupported frame type 0xFF${marker.toString(16)}`);
    } else if (marker === 0xdd) {
      if (payload.length < 2) {
        throw jpegError("truncated DRI");
      }
      restartInterval = readUint16(payload, 0);
    } else if (marker === 0xe1) {
      const parsed = parseExifOrientation(payload);
      if (orientation === 1 && parsed !== 1) {
        orientation = parsed;
      }
    } else if (marker === 0xee) {
      const t = parseAdobeTransform(payload);
      if (t !== undefined) {
        adobeTransform = t;
        adobeBytes = payload;
      }
    }
  }

  if (!decoded || frame === undefined) {
    throw jpegError("missing a scan");
  }

  for (const c of frame.components) {
    if (qTables[c.qTable] === undefined) {
      throw jpegError("missing a quantization table");
    }
  }

  const components: JpegCoeffComponent[] = frame.components.map((c) => ({
    id: c.id,
    h: c.h,
    v: c.v,
    qTable: c.qTable,
    blocksW: c.blocksW,
    blocksH: c.blocksH,
    scanBlocksW: c.scanBlocksW,
    scanBlocksH: c.scanBlocksH,
    coeffs: c.coeffs,
  }));

  return {
    width: frame.width,
    height: frame.height,
    progressive: frame.progressive,
    maxH: frame.maxH,
    maxV: frame.maxV,
    mcuCols: frame.mcuCols,
    mcuRows: frame.mcuRows,
    components,
    quantTables: qTables,
    orientation,
    adobe: adobeTransform,
    adobeBytes,
  };
}

/**
 * Decode a JPEG and stream its file-order RGBA rows `0 .. height - 1` to
 * `onRow`. `onHeader` is called once dimensions and EXIF orientation are known,
 * before the first row is emitted.
 *
 * Baseline single-scan JPEGs decode straight through a 2-MCU-row ring strip
 * without allocating coefficient buffers or full planes. Progressive and
 * multi-scan JPEGs accumulate coefficients, then stream IDCT row by row.
 */
export function decodeJpegToRows(
  bytes: Uint8Array,
  options: JpegDecodeOptions | undefined,
  onHeader: (info: JpegStreamInfo) => void,
  onRow: (y: number, rgbaRow: Uint8Array) => void,
): JpegStreamInfo {
  const scaleDenom = validateDecodeOptions(options);
  const fancy = options?.upsample !== "nearest";

  if (bytes.length < 2) {
    throw jpegError("empty input");
  }
  if (u8(bytes, 0) !== 0xff || u8(bytes, 1) !== 0xd8) {
    throw jpegError("invalid signature");
  }

  let pos = 2;
  const qTables: Array<JpegQuantTable | undefined> = [];
  const dcTables: Array<HuffmanDecode | undefined> = [];
  const acTables: Array<HuffmanDecode | undefined> = [];
  let frame: Frame | undefined;
  let restartInterval = 0;
  let adobeTransform: number | undefined;
  let orientation = 1;
  let scans = 0;

  while (pos < bytes.length) {
    if (u8(bytes, pos) !== 0xff) {
      throw jpegError("expected marker");
    }
    pos = skipFill(bytes, pos);
    if (pos >= bytes.length) {
      break;
    }
    const marker = u8(bytes, pos);
    pos += 1;

    if (marker === 0xd9) {
      break;
    }
    if (marker === 0x00 || marker === 0xff) {
      throw jpegError("invalid marker");
    }
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      continue;
    }

    if (marker === 0xda) {
      if (frame === undefined) {
        throw jpegError("SOS before SOF");
      }
      scans += 1;
      if (scans > MAX_SCANS) {
        throw jpegError(`more than ${MAX_SCANS} scans`);
      }

      const sos = parseSosHeader(bytes, pos, frame);
      if (!frame.progressive && sos.scanComps.length === frame.components.length) {
        const info: JpegStreamInfo = {
          width: Math.ceil(frame.width / scaleDenom),
          height: Math.ceil(frame.height / scaleDenom),
          orientation,
        };
        onHeader(info);
        pos = streamBaselineScan(
          bytes,
          sos,
          frame,
          qTables,
          dcTables,
          acTables,
          restartInterval,
          adobeTransform,
          fancy,
          scaleDenom,
          onRow,
        );
        // Validate any trailing markers up to EOI (e.g. scan-count bomb check).
        while (pos < bytes.length) {
          if (u8(bytes, pos) !== 0xff) {
            throw jpegError("expected marker");
          }
          pos = skipFill(bytes, pos);
          if (pos >= bytes.length) {
            break;
          }
          const m2 = u8(bytes, pos);
          pos += 1;
          if (m2 === 0xd9) {
            break;
          }
          if (m2 === 0x00 || m2 === 0xff) {
            throw jpegError("invalid marker");
          }
          if ((m2 >= 0xd0 && m2 <= 0xd7) || m2 === 0x01) {
            continue;
          }
          if (m2 === 0xda) {
            scans += 1;
            if (scans > MAX_SCANS) {
              throw jpegError(`more than ${MAX_SCANS} scans`);
            }
          }
          const len2 = readUint16(bytes, pos);
          if (len2 < 2 || pos + len2 > bytes.length) {
            throw jpegError("truncated segment");
          }
          pos = m2 === 0xda ? skipJpegEntropy(bytes, pos + len2) : pos + len2;
        }
        return info;
      }

      // Progressive or multi-scan baseline: accumulate all scans into compact coefficients
      // (1/4/16/64 Int16 per block by scale), then stream MCU-row IDCT without full planes.
      const coeffs = decodeJpegCoefficients(bytes, options?.maxPixels, scaleDenom);
      const info: JpegStreamInfo = {
        width: Math.ceil(coeffs.width / scaleDenom),
        height: Math.ceil(coeffs.height / scaleDenom),
        orientation: coeffs.orientation,
      };
      onHeader(info);
      streamCoeffsToRows(coeffs, fancy, scaleDenom, onRow);
      return info;
    }

    const length = readUint16(bytes, pos);
    if (length < 2 || pos + length > bytes.length) {
      throw jpegError("truncated segment");
    }
    const payload = bytes.subarray(pos + 2, pos + length);
    pos += length;

    if (marker === 0xdb) {
      parseDqt(payload, qTables);
    } else if (marker === 0xc4) {
      parseDht(payload, dcTables, acTables);
    } else if (marker === 0xc0 || marker === 0xc2) {
      if (frame !== undefined) {
        throw jpegError("more than one frame");
      }
      frame = parseSof(payload, marker === 0xc2, options?.maxPixels);
    } else if (marker !== 0xc4 && marker !== 0xc8 && marker >= 0xc1 && marker <= 0xcf) {
      const named = unsupportedSofMessage(marker);
      throw jpegError(named ?? `unsupported frame type 0xFF${marker.toString(16)}`);
    } else if (marker === 0xdd) {
      if (payload.length < 2) {
        throw jpegError("truncated DRI");
      }
      restartInterval = readUint16(payload, 0);
    } else if (marker === 0xe1) {
      const parsed = parseExifOrientation(payload);
      if (orientation === 1 && parsed !== 1) {
        orientation = parsed;
      }
    } else if (marker === 0xee) {
      const t = parseAdobeTransform(payload);
      if (t !== undefined) {
        adobeTransform = t;
      }
    }
  }

  throw jpegError("missing a scan");
}

function validateDecodeOptions(options: JpegDecodeOptions | undefined): 1 | 2 | 4 | 8 {
  // Untyped JS callers can pass anything: check the runtime value, not the type.
  const upsample: unknown = options?.upsample;
  if (upsample !== undefined && upsample !== "fancy" && upsample !== "nearest") {
    throw jpegRangeError('upsample must be "fancy" or "nearest"');
  }
  const orientation: unknown = options?.orientation;
  if (orientation !== undefined && orientation !== "apply" && orientation !== "ignore") {
    throw jpegRangeError('orientation must be "apply" or "ignore"');
  }
  const scale: unknown = options?.scale;
  if (scale === undefined || scale === "1/1") {
    return 1;
  }
  if (scale === "1/2") {
    return 2;
  }
  if (scale === "1/4") {
    return 4;
  }
  if (scale === "1/8") {
    return 8;
  }
  throw jpegRangeError('scale must be "1/1", "1/2", "1/4", or "1/8"');
}

/** JPEG decode: SOF0/SOF2 bytes in, packed RGBA out. Arithmetic / 12-bit throw. */
export function decodeJpeg(bytes: Uint8Array, options?: JpegDecodeOptions): PixelBuffer {
  let width = 0;
  let height = 0;
  let data = new Uint8Array(0);
  const info = decodeJpegToRows(
    bytes,
    options,
    (header) => {
      width = header.width;
      height = header.height;
      data = new Uint8Array(width * height * 4);
    },
    (y, rgbaRow) => {
      data.set(rgbaRow, y * width * 4);
    },
  );
  const rgba: PixelBuffer = { width, height, data };
  const mode = options?.orientation ?? "apply";
  if (mode === "ignore" || info.orientation === 1) {
    return rgba;
  }
  return applyOrientation(rgba, info.orientation);
}
