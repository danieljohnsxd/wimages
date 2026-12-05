import { canonicalCodes } from "./huffman.ts";
import { CL_ORDER, DIST_BASE, DIST_EXTRA, LEN_BASE, LEN_EXTRA } from "./tables.ts";

const WIN_SIZE = 32768;
const STREAM_BUF_SIZE = 65536;

class ChunkBitReader {
  private readonly chunks: readonly Uint8Array[];
  private readonly startOffset: number;
  private chunkIdx = 0;
  private cur: Uint8Array = EMPTY;
  private curPos = 0;
  private curLen = 0;
  private totalBeforeCur = 0;
  private readonly totalLen: number;
  private acc = 0;
  private bits = 0;

  constructor(chunks: readonly Uint8Array[], startOffset = 0) {
    this.chunks = chunks;
    this.startOffset = startOffset;
    let total = 0;
    for (let i = 0; i < chunks.length; i++) {
      total += chunks[i]?.length ?? 0;
    }
    this.totalLen = total;

    let skip = startOffset;
    let seen = 0;
    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i] ?? EMPTY;
      if (skip < c.length) {
        this.chunkIdx = i;
        this.cur = c;
        this.curPos = skip;
        this.curLen = c.length;
        this.totalBeforeCur = seen;
        return;
      }
      skip -= c.length;
      seen += c.length;
    }
    this.chunkIdx = chunks.length;
    this.cur = EMPTY;
    this.curPos = 0;
    this.curLen = 0;
    this.totalBeforeCur = total;
  }

  /** Bytes consumed relative to `startOffset`, not counting unused peeked bits. */
  get offset(): number {
    return this.totalBeforeCur + this.curPos - this.startOffset - (this.bits >> 3);
  }

  private get remainingBytes(): number {
    return this.totalLen - (this.totalBeforeCur + this.curPos);
  }

  private advanceChunk(): boolean {
    while (this.curPos >= this.curLen) {
      this.totalBeforeCur += this.curLen;
      this.chunkIdx += 1;
      if (this.chunkIdx >= this.chunks.length) {
        this.cur = EMPTY;
        this.curPos = 0;
        this.curLen = 0;
        return false;
      }
      const next = this.chunks[this.chunkIdx] ?? EMPTY;
      this.cur = next;
      this.curPos = 0;
      this.curLen = next.length;
    }
    return true;
  }

  /** Pull real input bytes until `need` bits are buffered, or the input ends. */
  private pull(need: number): void {
    while (this.bits < need) {
      if (this.curPos >= this.curLen && !this.advanceChunk()) {
        break;
      }
      const b = this.cur[this.curPos] ?? 0;
      this.curPos += 1;
      this.acc |= b << this.bits;
      this.bits += 8;
    }
  }

  private hasBits(n: number): boolean {
    if (this.bits >= n) {
      return true;
    }
    const need = n - this.bits;
    return this.remainingBytes >= (need + 7) >> 3;
  }

  /**
   * Next `n` bits, padding with zeros past the end of input so a short final
   * Huffman symbol can be looked up in a table wider than the remaining bits.
   */
  peek(n: number): number {
    if (n === 0) {
      return 0;
    }
    this.pull(n);
    return this.acc & ((1 << n) - 1);
  }

  /** Consume `n` real bits. Throws if the stream does not contain them. */
  read(n: number): number {
    if (n === 0) {
      return 0;
    }
    if (!this.hasBits(n)) {
      throw new Error("truncated deflate stream");
    }
    this.pull(n);
    const v = this.acc & ((1 << n) - 1);
    this.acc >>>= n;
    this.bits -= n;
    return v;
  }

  alignToByte(): void {
    const rewind = this.bits >> 3;
    if (rewind > 0) {
      let rem = rewind;
      while (rem > 0) {
        if (this.curPos >= rem) {
          this.curPos -= rem;
          rem = 0;
        } else {
          rem -= this.curPos;
          this.chunkIdx -= 1;
          if (this.chunkIdx < 0) {
            this.chunkIdx = 0;
            this.cur = this.chunks[0] ?? EMPTY;
            this.curLen = this.cur.length;
            this.curPos = 0;
            this.totalBeforeCur = 0;
            break;
          }
          const prev = this.chunks[this.chunkIdx] ?? EMPTY;
          this.cur = prev;
          this.curLen = prev.length;
          this.curPos = prev.length;
          this.totalBeforeCur -= prev.length;
        }
      }
    }
    this.acc = 0;
    this.bits = 0;
  }

  readBytes(n: number): Uint8Array {
    this.alignToByte();
    if (n > this.remainingBytes) {
      throw new Error("truncated deflate stream");
    }
    if (n === 0) {
      return EMPTY;
    }
    if (this.curPos >= this.curLen) {
      this.advanceChunk();
    }
    if (this.curPos + n <= this.curLen) {
      const out = this.cur.subarray(this.curPos, this.curPos + n);
      this.curPos += n;
      return out;
    }
    const out = new Uint8Array(n);
    let written = 0;
    while (written < n) {
      if (this.curPos >= this.curLen) {
        this.advanceChunk();
      }
      const take = Math.min(n - written, this.curLen - this.curPos);
      out.set(this.cur.subarray(this.curPos, this.curPos + take), written);
      this.curPos += take;
      written += take;
    }
    return out;
  }
}

const EMPTY = new Uint8Array(0);

type HuffDec = {
  readonly max: number;
  readonly symbols: Int16Array;
  readonly lengths: Uint8Array;
};

function makeDecoder(codeLengths: Uint8Array, allowEmpty = false): HuffDec {
  let max = 0;
  for (let i = 0; i < codeLengths.length; i++) {
    const len = codeLengths[i] ?? 0;
    if (len > max) {
      max = len;
    }
  }
  if (max === 0) {
    if (allowEmpty) {
      return { max: 0, symbols: new Int16Array(0), lengths: EMPTY };
    }
    throw new Error("empty Huffman table");
  }
  // Reject oversubscribed trees (Kraft sum > 1) before building the lookup table.
  const size = 1 << max;
  let kraft = 0;
  for (let i = 0; i < codeLengths.length; i++) {
    const len = codeLengths[i] ?? 0;
    if (len > 0) {
      kraft += 1 << (max - len);
    }
  }
  if (kraft > size) {
    throw new Error("deflate: oversubscribed Huffman table");
  }
  const codes = canonicalCodes(codeLengths);
  const symbols = new Int16Array(size).fill(-1);
  const lengths = new Uint8Array(size);
  for (let sym = 0; sym < codeLengths.length; sym++) {
    const len = codeLengths[sym] ?? 0;
    if (len === 0) {
      continue;
    }
    const code = codes[sym] ?? 0;
    const step = 1 << len;
    for (let i = code; i < size; i += step) {
      symbols[i] = sym;
      lengths[i] = len;
    }
  }
  return { max, symbols, lengths };
}

function decodeSymbol(r: ChunkBitReader, dec: HuffDec): number {
  const peek = r.peek(dec.max);
  const len = dec.lengths[peek] ?? 0;
  const sym = dec.symbols[peek] ?? -1;
  if (len === 0 || sym < 0) {
    throw new Error("invalid Huffman code");
  }
  r.read(len);
  return sym;
}

function fixedLitDecoder(): HuffDec {
  const lengths = new Uint8Array(288);
  for (let i = 0; i < 144; i++) {
    lengths[i] = 8;
  }
  for (let i = 144; i < 256; i++) {
    lengths[i] = 9;
  }
  for (let i = 256; i < 280; i++) {
    lengths[i] = 7;
  }
  for (let i = 280; i < 288; i++) {
    lengths[i] = 8;
  }
  return makeDecoder(lengths);
}

function fixedDistDecoder(): HuffDec {
  return makeDecoder(new Uint8Array(32).fill(5));
}

const FIXED_LIT = fixedLitDecoder();
const FIXED_DIST = fixedDistDecoder();

function readCodeLengths(r: ChunkBitReader, cl: HuffDec, count: number): Uint8Array {
  const lengths = new Uint8Array(count);
  let i = 0;
  let prev = 0;
  while (i < count) {
    const sym = decodeSymbol(r, cl);
    if (sym < 16) {
      lengths[i] = sym;
      prev = sym;
      i += 1;
      continue;
    }
    let repeat = 0;
    let value = 0;
    if (sym === 16) {
      if (i === 0) {
        throw new Error("deflate: repeat with no previous length");
      }
      repeat = 3 + r.read(2);
      value = prev;
    } else if (sym === 17) {
      repeat = 3 + r.read(3);
      value = 0;
    } else if (sym === 18) {
      repeat = 11 + r.read(7);
      value = 0;
    } else {
      throw new Error("deflate: invalid code-length symbol");
    }
    if (i + repeat > count) {
      throw new Error("deflate: code-length run overflows");
    }
    for (let n = 0; n < repeat; n++) {
      lengths[i] = value;
      i += 1;
    }
    if (sym === 16) {
      prev = value;
    }
  }
  return lengths;
}

function readDynamic(r: ChunkBitReader): { readonly lit: HuffDec; readonly dist: HuffDec } {
  const hlit = r.read(5) + 257;
  const hdist = r.read(5) + 1;
  if (hlit > 286 || hdist > 30) {
    throw new Error("deflate: invalid dynamic Huffman counts");
  }
  const hclen = r.read(4) + 4;
  const clLengths = new Uint8Array(19);
  for (let i = 0; i < hclen; i++) {
    const sym = CL_ORDER[i] ?? 0;
    clLengths[sym] = r.read(3);
  }
  const cl = makeDecoder(clLengths);
  const all = readCodeLengths(r, cl, hlit + hdist);
  return {
    lit: makeDecoder(all.subarray(0, hlit)),
    // RFC 1951 §3.2.7 allows a literals-only dynamic block with HDIST=1 and a single 0-length code.
    dist: makeDecoder(all.subarray(hlit), true),
  };
}

interface InflateSink {
  push(b: number): void;
  append(bytes: Uint8Array): void;
  copy(distance: number, length: number): void;
}

class BufferOutput implements InflateSink {
  private buf: Uint8Array;
  private len = 0;
  private readonly max: number | undefined;

  constructor(hint: number, maxOutput?: number) {
    if (maxOutput !== undefined && (!Number.isFinite(maxOutput) || maxOutput < 0)) {
      throw new RangeError("deflate: maxOutput must be a non-negative number");
    }
    this.max = maxOutput;
    let cap = hint > 0 ? hint : 1024;
    if (this.max !== undefined) {
      cap = Math.min(cap, this.max);
    }
    this.buf = new Uint8Array(cap);
  }

  push(b: number): void {
    this.ensure(1);
    this.buf[this.len] = b;
    this.len += 1;
  }

  append(bytes: Uint8Array): void {
    this.ensure(bytes.length);
    this.buf.set(bytes, this.len);
    this.len += bytes.length;
  }

  copy(distance: number, length: number): void {
    if (distance < 1 || distance > this.len) {
      throw new Error("deflate: invalid match distance");
    }
    this.ensure(length);
    let from = this.len - distance;
    if (distance >= length) {
      this.buf.copyWithin(this.len, from, from + length);
      this.len += length;
      return;
    }
    for (let i = 0; i < length; i++) {
      this.buf[this.len] = this.buf[from] ?? 0;
      this.len += 1;
      from += 1;
    }
  }

  finish(): Uint8Array {
    return this.buf.subarray(0, this.len);
  }

  private ensure(extra: number): void {
    const need = this.len + extra;
    if (this.max !== undefined && need > this.max) {
      throw new Error(`deflate: output exceeds maxOutput (${need} > ${this.max})`);
    }
    if (need <= this.buf.length) {
      return;
    }
    let cap = this.buf.length === 0 ? 1 : this.buf.length;
    while (cap < need) {
      cap *= 2;
    }
    if (this.max !== undefined && cap > this.max) {
      cap = this.max;
    }
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }
}

/**
 * Bounded 64 KB sliding-window sink for streaming inflate. Flushes newly
 * produced bytes to `onChunk` while retaining the trailing 32 KB LZ77 window.
 */
class WindowOutput implements InflateSink {
  private readonly win = new Uint8Array(STREAM_BUF_SIZE);
  private wpos = 0;
  private flushed = 0;
  private total = 0;
  private readonly max: number | undefined;
  private readonly onChunk: (buf: Uint8Array, offset: number, length: number) => void;

  constructor(
    onChunk: (buf: Uint8Array, offset: number, length: number) => void,
    maxOutput?: number,
  ) {
    if (maxOutput !== undefined && (!Number.isFinite(maxOutput) || maxOutput < 0)) {
      throw new RangeError("deflate: maxOutput must be a non-negative number");
    }
    this.max = maxOutput;
    this.onChunk = onChunk;
  }

  get totalOutput(): number {
    return this.total;
  }

  private checkLimit(extra: number): void {
    const need = this.total + extra;
    if (this.max !== undefined && need > this.max) {
      throw new Error(`deflate: output exceeds maxOutput (${need} > ${this.max})`);
    }
  }

  private slide(): void {
    if (this.wpos > this.flushed) {
      this.onChunk(this.win, this.flushed, this.wpos - this.flushed);
      this.flushed = this.wpos;
    }
    if (this.wpos > WIN_SIZE) {
      this.win.copyWithin(0, this.wpos - WIN_SIZE, this.wpos);
      this.wpos = WIN_SIZE;
      this.flushed = WIN_SIZE;
    }
  }

  push(b: number): void {
    this.checkLimit(1);
    if (this.wpos >= STREAM_BUF_SIZE) {
      this.slide();
    }
    this.win[this.wpos] = b;
    this.wpos += 1;
    this.total += 1;
  }

  append(bytes: Uint8Array): void {
    const n = bytes.length;
    if (n === 0) {
      return;
    }
    this.checkLimit(n);
    let off = 0;
    while (off < n) {
      if (this.wpos >= STREAM_BUF_SIZE) {
        this.slide();
      }
      const space = STREAM_BUF_SIZE - this.wpos;
      const take = n - off < space ? n - off : space;
      this.win.set(bytes.subarray(off, off + take), this.wpos);
      this.wpos += take;
      this.total += take;
      off += take;
    }
  }

  copy(distance: number, length: number): void {
    if (distance < 1 || distance > this.total || distance > this.wpos) {
      throw new Error("deflate: invalid match distance");
    }
    this.checkLimit(length);
    if (this.wpos + length > STREAM_BUF_SIZE) {
      this.slide();
    }
    let from = this.wpos - distance;
    if (distance >= length) {
      this.win.copyWithin(this.wpos, from, from + length);
      this.wpos += length;
      this.total += length;
      return;
    }
    for (let i = 0; i < length; i++) {
      this.win[this.wpos] = this.win[from] ?? 0;
      this.wpos += 1;
      from += 1;
    }
    this.total += length;
  }

  finish(): void {
    if (this.wpos > this.flushed) {
      this.onChunk(this.win, this.flushed, this.wpos - this.flushed);
      this.flushed = this.wpos;
    }
  }
}

function inflateBlock(r: ChunkBitReader, out: InflateSink, lit: HuffDec, dist: HuffDec): void {
  const litMax = lit.max;
  const litLens = lit.lengths;
  const litSyms = lit.symbols;
  const distMax = dist.max;
  const distLens = dist.lengths;
  const distSyms = dist.symbols;

  for (;;) {
    const lPeek = r.peek(litMax);
    const lLen = litLens[lPeek] ?? 0;
    const sym = litSyms[lPeek] ?? -1;
    if (lLen === 0 || sym < 0) {
      throw new Error("invalid Huffman code");
    }
    r.read(lLen);

    if (sym < 256) {
      out.push(sym);
      continue;
    }
    if (sym === 256) {
      return;
    }
    const li = sym - 257;
    const base = LEN_BASE[li];
    const extraBits = LEN_EXTRA[li];
    if (base === undefined || extraBits === undefined) {
      throw new Error("deflate: invalid length symbol");
    }
    const length = extraBits > 0 ? base + r.read(extraBits) : base;

    const dPeek = r.peek(distMax);
    const dLen = distLens[dPeek] ?? 0;
    const ds = distSyms[dPeek] ?? -1;
    if (dLen === 0 || ds < 0) {
      throw new Error("invalid Huffman code");
    }
    r.read(dLen);

    const dbase = DIST_BASE[ds];
    const dextra = DIST_EXTRA[ds];
    if (dbase === undefined || dextra === undefined) {
      throw new Error("deflate: invalid distance symbol");
    }
    const distance = dextra > 0 ? dbase + r.read(dextra) : dbase;
    out.copy(distance, length);
  }
}

function runInflate(r: ChunkBitReader, out: InflateSink): void {
  for (;;) {
    const last = r.read(1) === 1;
    const type = r.read(2);
    if (type === 0) {
      const bytes = r.readBytes(4);
      const len = (bytes[0] ?? 0) | ((bytes[1] ?? 0) << 8);
      const nlen = (bytes[2] ?? 0) | ((bytes[3] ?? 0) << 8);
      if ((len ^ 0xffff) !== nlen) {
        throw new Error("deflate: bad stored-block length");
      }
      out.append(r.readBytes(len));
    } else if (type === 1) {
      inflateBlock(r, out, FIXED_LIT, FIXED_DIST);
    } else if (type === 2) {
      const tables = readDynamic(r);
      inflateBlock(r, out, tables.lit, tables.dist);
    } else {
      throw new Error("deflate: reserved block type");
    }
    if (last) {
      break;
    }
  }
}

export type InflateResult = {
  readonly output: Uint8Array;
  readonly consumed: number;
};

export type InflateStreamResult = {
  readonly totalOutput: number;
  readonly consumed: number;
};

/** Raw RFC 1951 inflate (no zlib wrapper). `maxOutput` caps decompressed size. */
export function inflateRaw(data: Uint8Array, expectedSize = 0, maxOutput?: number): InflateResult {
  const r = new ChunkBitReader([data], 0);
  const out = new BufferOutput(expectedSize, maxOutput);
  runInflate(r, out);
  return { output: out.finish(), consumed: r.offset };
}

/**
 * Streaming raw RFC 1951 inflate across one or more input chunks with a fixed
 * 64 KB sliding window. `onChunk` receives slices of the internal window —
 * consume or copy them before returning.
 */
export function inflateRawStream(
  chunks: readonly Uint8Array[],
  startOffset: number,
  onChunk: (buf: Uint8Array, offset: number, length: number) => void,
  maxOutput?: number,
): InflateStreamResult {
  const r = new ChunkBitReader(chunks, startOffset);
  const out = new WindowOutput(onChunk, maxOutput);
  runInflate(r, out);
  out.finish();
  return { totalOutput: out.totalOutput, consumed: r.offset };
}
