import { BitWriter } from "./bits.ts";
import { codeLengthsFromFreq, makeTable, rleCodeLengths, type HuffmanTable } from "./huffman.ts";
import { createLz77Workspace, lz77Block, lz77Config, type Lz77Workspace } from "./lz77.ts";
import {
  CL_ORDER,
  DIST_BASE,
  DIST_EXTRA,
  distCode,
  fixedDistLengths,
  fixedLitLenLengths,
  LEN_EXTRA,
  LEN_EXTRA_BITS_LUT,
  LEN_EXTRA_VAL_LUT,
  LEN_SYM_LUT,
} from "./tables.ts";

const STORED_MAX = 65535;
const LITLEN_SYMS = 286;
const DIST_SYMS = 30;
const EOB = 256;
const BLOCK = 32768;

const FIXED_LIT_TABLE = makeTable(fixedLitLenLengths());
const FIXED_DIST_TABLE = makeTable(fixedDistLengths());

function trimTrailingZeros(lengths: Uint8Array, minKeep: number): Uint8Array {
  let n = lengths.length;
  while (n > minKeep && (lengths[n - 1] ?? 0) === 0) {
    n -= 1;
  }
  return lengths.subarray(0, n);
}

/** RFC 1951: a block with no matches still emits one distance code of length 1. */
function ensureDistanceCode(dist: Uint8Array): void {
  for (let i = 0; i < dist.length; i++) {
    if ((dist[i] ?? 0) > 0) {
      return;
    }
  }
  dist[0] = 1;
}

function distLengthsForHeader(dist: Uint8Array): Uint8Array {
  const used = trimTrailingZeros(dist, 1);
  for (let i = 0; i < used.length; i++) {
    if ((used[i] ?? 0) > 0) {
      return used;
    }
  }
  return new Uint8Array([1]);
}

function writeSymbol(w: BitWriter, table: HuffmanTable, sym: number): void {
  const len = table.lengths[sym] ?? 0;
  const code = table.codes[sym] ?? 0;
  if (len === 0) {
    throw new Error("deflate: missing Huffman code");
  }
  w.writeBits(code, len);
}

function writeTokens(
  w: BitWriter,
  lits: Uint16Array,
  dists: Uint16Array,
  count: number,
  lit: HuffmanTable,
  dist: HuffmanTable,
): void {
  const litCodes = lit.codes;
  const litLens = lit.lengths;
  const distCodes = dist.codes;
  const distLens = dist.lengths;

  for (let i = 0; i < count; i++) {
    const d = dists[i] ?? 0;
    const v = lits[i] ?? 0;
    if (d === 0) {
      const len = litLens[v] ?? 0;
      if (len === 0) {
        throw new Error("deflate: missing Huffman code");
      }
      w.writeBits(litCodes[v] ?? 0, len);
      continue;
    }
    const lsym = LEN_SYM_LUT[v] ?? 257;
    const llen = litLens[lsym] ?? 0;
    if (llen === 0) {
      throw new Error("deflate: missing Huffman code");
    }
    w.writeBits(litCodes[lsym] ?? 0, llen);
    const lextraBits = LEN_EXTRA_BITS_LUT[v] ?? 0;
    if (lextraBits > 0) {
      w.writeBits(LEN_EXTRA_VAL_LUT[v] ?? 0, lextraBits);
    }
    const dsym = distCode(d);
    const dlen = distLens[dsym] ?? 0;
    if (dlen === 0) {
      throw new Error("deflate: missing Huffman code");
    }
    w.writeBits(distCodes[dsym] ?? 0, dlen);
    const dextraBits = DIST_EXTRA[dsym] ?? 0;
    if (dextraBits > 0) {
      w.writeBits(d - (DIST_BASE[dsym] ?? 1), dextraBits);
    }
  }
  writeSymbol(w, lit, EOB);
}

/** O(316) exact bit count from symbol frequency histograms (no token pass). */
function bitsFromFreqs(
  litFreq: Uint32Array,
  distFreq: Uint32Array,
  litLens: Uint8Array,
  distLens: Uint8Array,
): number {
  let bits = 0;
  for (let s = 0; s <= EOB; s++) {
    const f = litFreq[s] ?? 0;
    if (f > 0) {
      bits += f * (litLens[s] ?? 0);
    }
  }
  for (let s = 257; s < LITLEN_SYMS; s++) {
    const f = litFreq[s] ?? 0;
    if (f > 0) {
      bits += f * ((litLens[s] ?? 0) + (LEN_EXTRA[s - 257] ?? 0));
    }
  }
  for (let d = 0; d < DIST_SYMS; d++) {
    const f = distFreq[d] ?? 0;
    if (f > 0) {
      bits += f * ((distLens[d] ?? 0) + (DIST_EXTRA[d] ?? 0));
    }
  }
  return bits;
}

function countFreqs(
  lits: Uint16Array,
  dists: Uint16Array,
  count: number,
  litFreq: Uint32Array,
  distFreq: Uint32Array,
): void {
  litFreq.fill(0);
  distFreq.fill(0);
  litFreq[EOB] = 1;
  for (let i = 0; i < count; i++) {
    const d = dists[i] ?? 0;
    const v = lits[i] ?? 0;
    if (d === 0) {
      litFreq[v] = (litFreq[v] ?? 0) + 1;
    } else {
      const lsym = LEN_SYM_LUT[v] ?? 257;
      const dsym = distCode(d);
      litFreq[lsym] = (litFreq[lsym] ?? 0) + 1;
      distFreq[dsym] = (distFreq[dsym] ?? 0) + 1;
    }
  }
}

function writeDynamicHeader(
  w: BitWriter,
  litLen: Uint8Array,
  dist: Uint8Array,
): { readonly lit: HuffmanTable; readonly dist: HuffmanTable } {
  const litUsed = trimTrailingZeros(litLen, 257);
  const distUsed = distLengthsForHeader(dist);

  const hlit = litUsed.length - 257;
  const hdist = distUsed.length - 1;

  const combined = new Uint8Array(litUsed.length + distUsed.length);
  combined.set(litUsed);
  combined.set(distUsed, litUsed.length);
  const rle = rleCodeLengths(combined);

  const clFreq = new Uint32Array(19);
  for (let i = 0; i < rle.length;) {
    const sym = rle[i] ?? 0;
    clFreq[sym] = (clFreq[sym] ?? 0) + 1;
    if (sym === 16 || sym === 17 || sym === 18) {
      i += 2;
    } else {
      i += 1;
    }
  }

  const clLen = codeLengthsFromFreq(clFreq, 7, 2);
  let clCount = 4;
  for (let i = 0; i < CL_ORDER.length; i++) {
    const sym = CL_ORDER[i] ?? 0;
    if ((clLen[sym] ?? 0) > 0) {
      clCount = i + 1;
    }
  }
  if (clCount < 4) {
    clCount = 4;
  }

  const clTable = makeTable(clLen);
  w.writeBits(hlit, 5);
  w.writeBits(hdist, 5);
  w.writeBits(clCount - 4, 4);
  for (let i = 0; i < clCount; i++) {
    const sym = CL_ORDER[i] ?? 0;
    w.writeBits(clLen[sym] ?? 0, 3);
  }

  for (let i = 0; i < rle.length;) {
    const sym = rle[i] ?? 0;
    writeSymbol(w, clTable, sym);
    if (sym === 16) {
      w.writeBits(rle[i + 1] ?? 0, 2);
      i += 2;
    } else if (sym === 17) {
      w.writeBits(rle[i + 1] ?? 0, 3);
      i += 2;
    } else if (sym === 18) {
      w.writeBits(rle[i + 1] ?? 0, 7);
      i += 2;
    } else {
      i += 1;
    }
  }

  const litFull = new Uint8Array(LITLEN_SYMS);
  litFull.set(litUsed);
  const distFull = new Uint8Array(DIST_SYMS);
  distFull.set(distUsed);
  return { lit: makeTable(litFull), dist: makeTable(distFull) };
}

function dynamicHeaderBits(litLen: Uint8Array, dist: Uint8Array): number {
  const litUsed = trimTrailingZeros(litLen, 257);
  const distUsed = distLengthsForHeader(dist);
  const combined = new Uint8Array(litUsed.length + distUsed.length);
  combined.set(litUsed);
  combined.set(distUsed, litUsed.length);
  const rle = rleCodeLengths(combined);
  const clFreq = new Uint32Array(19);
  let extra = 0;
  for (let i = 0; i < rle.length;) {
    const sym = rle[i] ?? 0;
    clFreq[sym] = (clFreq[sym] ?? 0) + 1;
    if (sym === 16) {
      extra += 2;
      i += 2;
    } else if (sym === 17) {
      extra += 3;
      i += 2;
    } else if (sym === 18) {
      extra += 7;
      i += 2;
    } else {
      i += 1;
    }
  }
  const clLen = codeLengthsFromFreq(clFreq, 7, 2);
  let clCount = 4;
  for (let i = 0; i < CL_ORDER.length; i++) {
    const sym = CL_ORDER[i] ?? 0;
    if ((clLen[sym] ?? 0) > 0) {
      clCount = i + 1;
    }
  }
  let bits = 5 + 5 + 4 + clCount * 3 + extra;
  for (let i = 0; i < rle.length;) {
    const sym = rle[i] ?? 0;
    bits += clLen[sym] ?? 0;
    i += sym === 16 || sym === 17 || sym === 18 ? 2 : 1;
  }
  return bits;
}

function writeStored(w: BitWriter, data: Uint8Array, final: boolean): void {
  let offset = 0;
  while (offset < data.length || (offset === 0 && data.length === 0)) {
    const remaining = data.length - offset;
    const take = remaining > STORED_MAX ? STORED_MAX : remaining;
    const last = final && offset + take >= data.length;
    w.writeBits(last ? 1 : 0, 1);
    w.writeBits(0, 2);
    w.writeUint16LE(take);
    w.writeUint16LE(~take & 0xffff);
    w.writeBytes(data.subarray(offset, offset + take));
    offset += take;
    if (data.length === 0) {
      break;
    }
  }
}

function writeCompressedBlock(
  w: BitWriter,
  data: Uint8Array,
  ws: Lz77Workspace,
  count: number,
  litFreq: Uint32Array,
  distFreq: Uint32Array,
  final: boolean,
): void {
  countFreqs(ws.lits, ws.dists, count, litFreq, distFreq);
  const dynLitLen = codeLengthsFromFreq(litFreq, 15);
  const dynDist = codeLengthsFromFreq(distFreq, 15);
  ensureDistanceCode(dynDist);

  const dynBits =
    3 +
    dynamicHeaderBits(dynLitLen, dynDist) +
    bitsFromFreqs(litFreq, distFreq, dynLitLen, dynDist);
  const fixBits =
    3 + bitsFromFreqs(litFreq, distFreq, FIXED_LIT_TABLE.lengths, FIXED_DIST_TABLE.lengths);
  const storedBits = 3 + 32 + data.length * 8 + 7;

  if (storedBits <= dynBits && storedBits <= fixBits) {
    writeStored(w, data, final);
    return;
  }

  if (fixBits <= dynBits) {
    w.writeBits(final ? 1 : 0, 1);
    w.writeBits(1, 2);
    writeTokens(w, ws.lits, ws.dists, count, FIXED_LIT_TABLE, FIXED_DIST_TABLE);
    return;
  }

  w.writeBits(final ? 1 : 0, 1);
  w.writeBits(2, 2);
  const tables = writeDynamicHeader(w, dynLitLen, dynDist);
  writeTokens(w, ws.lits, ws.dists, count, tables.lit, tables.dist);
}

/** Raw deflate (no zlib wrapper). */
export function deflateRaw(data: Uint8Array, level: number): Uint8Array {
  const w = new BitWriter();
  if (level <= 0) {
    writeStored(w, data, true);
    return w.finish();
  }

  const config = lz77Config(level);
  if (data.length === 0) {
    writeStored(w, data, true);
    return w.finish();
  }

  const ws = createLz77Workspace(BLOCK);
  const litFreq = new Uint32Array(LITLEN_SYMS);
  const distFreq = new Uint32Array(DIST_SYMS);

  let offset = 0;
  while (offset < data.length) {
    const end = offset + BLOCK < data.length ? offset + BLOCK : data.length;
    const slice = data.subarray(offset, end);
    const count = lz77Block(slice, config, ws);
    writeCompressedBlock(w, slice, ws, count, litFreq, distFreq, end === data.length);
    offset = end;
  }
  return w.finish();
}
