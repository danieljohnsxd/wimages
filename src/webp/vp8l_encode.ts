import { BitWriter } from "../deflate/bits.ts";
import { canonicalCodes, codeLengthsFromFreq } from "../deflate/huffman.ts";
import type { ImageMetadata } from "../metadata.ts";
import type { PixelBuffer } from "../pixels.ts";
import { buildVp8x, webpRangeError, writeWebpChunks, type WebpChunk } from "./riff.ts";
import { CODE_LENGTH_ORDER, predictPixel } from "./vp8l.ts";

const PREDICTOR_CANDIDATES = [1, 2, 7, 11, 12, 13] as const;
const MAX_MATCH_LEN = 4096;
const WINDOW_SIZE = 32768;
const WINDOW_MASK = WINDOW_SIZE - 1;
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;

function subPixels(a: number, b: number): number {
  const aa = ((a >>> 24) - (b >>> 24)) & 0xff;
  const rr = (((a >>> 16) & 0xff) - ((b >>> 16) & 0xff)) & 0xff;
  const gg = (((a >>> 8) & 0xff) - ((b >>> 8) & 0xff)) & 0xff;
  const bb = ((a & 0xff) - (b & 0xff)) & 0xff;
  return ((aa << 24) | (rr << 16) | (gg << 8) | bb) >>> 0;
}

function subSampleSize(size: number, bits: number): number {
  return (size + (1 << bits) - 1) >>> bits;
}

function prefixEncode(value: number): {
  readonly code: number;
  readonly extraBits: number;
  readonly extraVal: number;
} {
  // value >= 1
  if (value <= 4) {
    return { code: value - 1, extraBits: 0, extraVal: 0 };
  }
  const v = value - 1;
  const highestBit = 31 - Math.clz32(v);
  const secondBit = (v >>> (highestBit - 1)) & 1;
  const extraBits = highestBit - 1;
  const code = 2 * highestBit + secondBit;
  const extraVal = v & ((1 << extraBits) - 1);
  return { code, extraBits, extraVal };
}

/** Map a linear backward distance to a VP8L 2D plane code (1..120) when cheap, else `dist + 120`. */
function distanceToPlaneCode(dist: number, width: number): number {
  if (dist === 1) {
    return 2; // (1, 0)
  }
  if (dist === width) {
    return 1; // (0, 1)
  }
  if (dist === width + 1) {
    return 3; // (1, 1)
  }
  if (dist === width - 1 && width > 1) {
    return 4; // (-1, 1)
  }
  if (dist === 2) {
    return 6; // (2, 0)
  }
  if (dist === width * 2) {
    return 5; // (0, 2)
  }
  return dist + 120;
}

type EncodedTree = {
  readonly single: number;
  readonly lengths: Uint8Array;
  readonly codes: Uint16Array;
};

function writeSimpleSymbol(bw: BitWriter, sym: number): void {
  if (sym <= 1) {
    bw.writeBits(0, 1);
    bw.writeBits(sym, 1);
  } else {
    bw.writeBits(1, 1);
    bw.writeBits(sym, 8);
  }
}

function writeTreeCode(bw: BitWriter, tree: EncodedTree, sym: number): void {
  if (tree.single >= 0) {
    return;
  }
  bw.writeBits(tree.codes[sym] ?? 0, tree.lengths[sym] ?? 0);
}

/**
 * Write a complete normal VP8L Huffman tree covering all `freq.length` symbols
 * (no trailing trim so `use_max_symbol = 0` always consumes exact tokens).
 */
function writeFullPrefixTree(bw: BitWriter, freq: Uint32Array): EncodedTree {
  const n = freq.length;
  let nonZero = 0;
  let s0 = 0;
  let s1 = 0;
  for (let i = 0; i < n; i++) {
    if ((freq[i] ?? 0) > 0) {
      if (nonZero === 0) {
        s0 = i;
      } else if (nonZero === 1) {
        s1 = i;
      }
      nonZero += 1;
    }
  }

  if (nonZero === 0) {
    bw.writeBits(1, 1);
    bw.writeBits(0, 1);
    writeSimpleSymbol(bw, 0);
    return { single: 0, lengths: new Uint8Array(n), codes: new Uint16Array(n) };
  }
  if (nonZero === 1 && s0 < 256) {
    bw.writeBits(1, 1);
    bw.writeBits(0, 1);
    writeSimpleSymbol(bw, s0);
    return { single: s0, lengths: new Uint8Array(n), codes: new Uint16Array(n) };
  }
  if (nonZero === 2 && s0 < 256 && s1 < 256) {
    bw.writeBits(1, 1);
    bw.writeBits(1, 1);
    writeSimpleSymbol(bw, s0);
    bw.writeBits(s1, 8);
    const lengths = new Uint8Array(n);
    const codes = new Uint16Array(n);
    lengths[s0] = 1;
    codes[s0] = 0;
    lengths[s1] = 1;
    codes[s1] = 1;
    return { single: -1, lengths, codes };
  }

  const lengths = codeLengthsFromFreq(freq, 15);
  const codes = canonicalCodes(lengths);

  const rleSym: number[] = [];
  const rleExtraBits: number[] = [];
  const rleExtraVal: number[] = [];
  const clFreq = new Uint32Array(19);
  let i = 0;
  let prevNonZero = 8;
  while (i < n) {
    const l = lengths[i] ?? 0;
    let run = 1;
    while (i + run < n && (lengths[i + run] ?? 0) === l) {
      run += 1;
    }
    if (l === 0) {
      let rem = run;
      while (rem > 0) {
        if (rem >= 11) {
          const take = Math.min(138, rem);
          rleSym.push(18);
          rleExtraBits.push(7);
          rleExtraVal.push(take - 11);
          clFreq[18] = (clFreq[18] ?? 0) + 1;
          rem -= take;
        } else if (rem >= 3) {
          const take = Math.min(10, rem);
          rleSym.push(17);
          rleExtraBits.push(3);
          rleExtraVal.push(take - 3);
          clFreq[17] = (clFreq[17] ?? 0) + 1;
          rem -= take;
        } else {
          rleSym.push(0);
          rleExtraBits.push(0);
          rleExtraVal.push(0);
          clFreq[0] = (clFreq[0] ?? 0) + 1;
          rem -= 1;
        }
      }
    } else {
      let rem = run;
      if (l !== prevNonZero) {
        rleSym.push(l);
        rleExtraBits.push(0);
        rleExtraVal.push(0);
        clFreq[l] = (clFreq[l] ?? 0) + 1;
        prevNonZero = l;
        rem -= 1;
      }
      while (rem > 0) {
        if (rem >= 3) {
          const take = Math.min(6, rem);
          rleSym.push(16);
          rleExtraBits.push(2);
          rleExtraVal.push(take - 3);
          clFreq[16] = (clFreq[16] ?? 0) + 1;
          rem -= take;
        } else {
          rleSym.push(l);
          rleExtraBits.push(0);
          rleExtraVal.push(0);
          clFreq[l] = (clFreq[l] ?? 0) + 1;
          rem -= 1;
        }
      }
    }
    i += run;
  }

  let clNonZero = 0;
  for (let c = 0; c < 19; c++) {
    if ((clFreq[c] ?? 0) > 0) {
      clNonZero += 1;
    }
  }
  const clLengths = codeLengthsFromFreq(clFreq, 7);
  const clCodes = canonicalCodes(clLengths);

  let numCl = 19;
  while (numCl > 4 && (clLengths[CODE_LENGTH_ORDER[numCl - 1] ?? 0] ?? 0) === 0) {
    numCl -= 1;
  }

  bw.writeBits(0, 1);
  bw.writeBits(numCl - 4, 4);
  for (let c = 0; c < numCl; c++) {
    bw.writeBits(clLengths[CODE_LENGTH_ORDER[c] ?? 0] ?? 0, 3);
  }
  bw.writeBits(0, 1);

  for (let k = 0; k < rleSym.length; k++) {
    const sym = rleSym[k] ?? 0;
    if (clNonZero > 1) {
      bw.writeBits(clCodes[sym] ?? 0, clLengths[sym] ?? 0);
    }
    const eb = rleExtraBits[k] ?? 0;
    if (eb > 0) {
      bw.writeBits(rleExtraVal[k] ?? 0, eb);
    }
  }

  return { single: nonZero === 1 ? s0 : -1, lengths, codes };
}

function encodeArgbStream(
  bw: BitWriter,
  argb: Uint32Array,
  width: number,
  colorCacheBits: number,
  isTopLevel: boolean,
  useLz77: boolean,
): void {
  const total = argb.length;
  const cacheSize = colorCacheBits > 0 ? 1 << colorCacheBits : 0;
  const cacheShift = 32 - colorCacheBits;
  const cache = colorCacheBits > 0 ? new Uint32Array(cacheSize) : undefined;
  const cacheValid = colorCacheBits > 0 ? new Uint8Array(cacheSize) : undefined;

  if (colorCacheBits > 0) {
    bw.writeBits(1, 1);
    bw.writeBits(colorCacheBits, 4);
  } else {
    bw.writeBits(0, 1);
  }
  if (isTopLevel) {
    bw.writeBits(0, 1); // no meta-Huffman (1 group)
  }

  // Tokens:
  //   kind 0 = literal (val = argb)
  //   kind 1 = color cache hit (val = slot)
  //   kind 2 = LZ77 match (val = length, dist = planeCode)
  const tokKind = new Uint8Array(total);
  const tokVal = new Uint32Array(total);
  const tokDist = new Uint32Array(total);
  let tokCount = 0;

  const freqG = new Uint32Array(256 + 24 + cacheSize);
  const freqR = new Uint32Array(256);
  const freqB = new Uint32Array(256);
  const freqA = new Uint32Array(256);
  const freqD = new Uint32Array(40);

  let head: Int32Array | undefined;
  let prev: Int32Array | undefined;
  if (useLz77 && total >= 4) {
    head = new Int32Array(HASH_SIZE);
    head.fill(-1);
    prev = new Int32Array(WINDOW_SIZE);
    prev.fill(-1);
  }

  const maxChain = 16;

  const hashAt = (p: number): number => {
    const a = argb[p] ?? 0;
    const b = argb[p + 1] ?? 0;
    return ((Math.imul(a, 0x1e35a7bd) ^ Math.imul(b, 0x9e3779b1)) >>> (32 - HASH_BITS)) & HASH_MASK;
  };

  const insertHash = (p: number): void => {
    if (head === undefined || prev === undefined || p + 1 >= total) {
      return;
    }
    const h = hashAt(p);
    prev[p & WINDOW_MASK] = head[h] ?? -1;
    head[h] = p;
  };

  const findMatch = (p: number): { readonly len: number; readonly dist: number } => {
    if (head === undefined || prev === undefined || p + 1 >= total) {
      return { len: 0, dist: 0 };
    }
    const h = hashAt(p);
    let cand = head[h] ?? -1;
    let bestLen = 1;
    let bestDist = 0;
    const maxLen = Math.min(MAX_MATCH_LEN, total - p);
    const p0 = argb[p] ?? 0;
    const p1 = argb[p + 1] ?? 0;
    let steps = 0;
    while (cand >= 0 && steps < maxChain) {
      const dist = p - cand;
      if (dist <= 0 || dist >= WINDOW_SIZE) {
        break;
      }
      if ((argb[cand] ?? 0) === p0 && (argb[cand + 1] ?? 0) === p1) {
        let len = 2;
        while (len < maxLen && (argb[cand + len] ?? 0) === (argb[p + len] ?? 0)) {
          len += 1;
        }
        if (len > bestLen) {
          bestLen = len;
          bestDist = dist;
          if (bestLen >= 64) {
            break;
          }
        }
      }
      cand = prev[cand & WINDOW_MASK] ?? -1;
      steps += 1;
    }
    return bestLen >= 2 ? { len: bestLen, dist: bestDist } : { len: 0, dist: 0 };
  };

  const emitPixel = (px: number): void => {
    if (cache !== undefined && cacheValid !== undefined) {
      const slot = Math.imul(px, 0x1e35a7bd) >>> cacheShift;
      if (cacheValid[slot] === 1 && cache[slot] === px) {
        tokKind[tokCount] = 1;
        tokVal[tokCount] = slot;
        tokCount += 1;
        const sym = 256 + 24 + slot;
        freqG[sym] = (freqG[sym] ?? 0) + 1;
        return;
      }
      cache[slot] = px;
      cacheValid[slot] = 1;
    }
    tokKind[tokCount] = 0;
    tokVal[tokCount] = px;
    tokCount += 1;
    const g = (px >>> 8) & 0xff;
    const r = (px >>> 16) & 0xff;
    const b = px & 0xff;
    const a = px >>> 24;
    freqG[g] = (freqG[g] ?? 0) + 1;
    freqR[r] = (freqR[r] ?? 0) + 1;
    freqB[b] = (freqB[b] ?? 0) + 1;
    freqA[a] = (freqA[a] ?? 0) + 1;
  };

  let pos = 0;
  while (pos < total) {
    const match = findMatch(pos);
    if (match.len >= 2) {
      if (match.len < 32 && pos + 1 < total) {
        insertHash(pos);
        const nextMatch = findMatch(pos + 1);
        if (nextMatch.len > match.len + 1) {
          emitPixel(argb[pos] ?? 0);
          pos += 1;
          continue;
        }
      } else {
        insertHash(pos);
      }

      const planeDist = distanceToPlaneCode(match.dist, width);
      const lenEnc = prefixEncode(match.len);
      const distEnc = prefixEncode(planeDist);
      tokKind[tokCount] = 2;
      tokVal[tokCount] = match.len;
      tokDist[tokCount] = planeDist;
      tokCount += 1;
      const gSym = 256 + lenEnc.code;
      freqG[gSym] = (freqG[gSym] ?? 0) + 1;
      freqD[distEnc.code] = (freqD[distEnc.code] ?? 0) + 1;

      if (cache !== undefined && cacheValid !== undefined) {
        for (let k = 0; k < match.len; k++) {
          const px = argb[pos + k] ?? 0;
          const slot = Math.imul(px, 0x1e35a7bd) >>> cacheShift;
          cache[slot] = px;
          cacheValid[slot] = 1;
        }
      }
      for (let k = 1; k < match.len; k++) {
        insertHash(pos + k);
      }
      pos += match.len;
      continue;
    }

    insertHash(pos);
    emitPixel(argb[pos] ?? 0);
    pos += 1;
  }

  const tG = writeFullPrefixTree(bw, freqG);
  const tR = writeFullPrefixTree(bw, freqR);
  const tB = writeFullPrefixTree(bw, freqB);
  const tA = writeFullPrefixTree(bw, freqA);
  const tD = writeFullPrefixTree(bw, freqD);

  for (let k = 0; k < tokCount; k++) {
    const kind = tokKind[k];
    if (kind === 0) {
      const px = tokVal[k] ?? 0;
      writeTreeCode(bw, tG, (px >>> 8) & 0xff);
      writeTreeCode(bw, tR, (px >>> 16) & 0xff);
      writeTreeCode(bw, tB, px & 0xff);
      writeTreeCode(bw, tA, px >>> 24);
    } else if (kind === 1) {
      writeTreeCode(bw, tG, 256 + 24 + (tokVal[k] ?? 0));
    } else {
      const lenEnc = prefixEncode(tokVal[k] ?? 1);
      const distEnc = prefixEncode(tokDist[k] ?? 1);
      writeTreeCode(bw, tG, 256 + lenEnc.code);
      if (lenEnc.extraBits > 0) {
        bw.writeBits(lenEnc.extraVal, lenEnc.extraBits);
      }
      writeTreeCode(bw, tD, distEnc.code);
      if (distEnc.extraBits > 0) {
        bw.writeBits(distEnc.extraVal, distEnc.extraBits);
      }
    }
  }
}

function residualCost(px: number): number {
  let cost = 0;
  for (let shift = 0; shift < 32; shift += 8) {
    const v = (px >>> shift) & 0xff;
    cost += v > 128 ? 256 - v : v;
  }
  return cost;
}

function applyPredictorTransform(
  argb: Uint32Array,
  width: number,
  height: number,
  sizeBits: number,
): { readonly residuals: Uint32Array; readonly modes: Uint32Array; readonly sw: number } {
  const sw = subSampleSize(width, sizeBits);
  const sh = subSampleSize(height, sizeBits);
  const modes = new Uint32Array(sw * sh);
  const tileSize = 1 << sizeBits;

  for (let ty = 0; ty < sh; ty++) {
    const y0 = Math.max(1, ty * tileSize);
    const y1 = Math.min(height, (ty + 1) * tileSize);
    for (let tx = 0; tx < sw; tx++) {
      const x0 = Math.max(1, tx * tileSize);
      const x1 = Math.min(width, (tx + 1) * tileSize);
      let bestMode = 1;
      let bestCost = Infinity;
      for (let mi = 0; mi < PREDICTOR_CANDIDATES.length; mi++) {
        const mode = PREDICTOR_CANDIDATES[mi] ?? 1;
        let cost = 0;
        for (let y = y0; y < y1; y++) {
          const row = y * width;
          for (let x = x0; x < x1; x++) {
            const pos = row + x;
            const pred = predictPixel(
              mode,
              argb[pos - 1] ?? 0,
              argb[pos - width] ?? 0,
              argb[pos - width - 1] ?? 0,
              argb[pos - width + 1] ?? 0,
            );
            cost += residualCost(subPixels(argb[pos] ?? 0, pred));
          }
        }
        if (cost < bestCost) {
          bestCost = cost;
          bestMode = mode;
        }
      }
      modes[ty * sw + tx] = (0xff000000 | (bestMode << 8)) >>> 0;
    }
  }

  const residuals = new Uint32Array(argb.length);
  if (argb.length > 0) {
    residuals[0] = subPixels(argb[0] ?? 0, 0xff000000);
  }
  for (let x = 1; x < width; x++) {
    residuals[x] = subPixels(argb[x] ?? 0, argb[x - 1] ?? 0);
  }
  for (let y = 1; y < height; y++) {
    const ty = (y >>> sizeBits) * sw;
    const row = y * width;
    residuals[row] = subPixels(argb[row] ?? 0, argb[row - width] ?? 0);
    for (let x = 1; x < width; x++) {
      const mode = ((modes[ty + (x >>> sizeBits)] ?? 0) >>> 8) & 0x0f;
      const pos = row + x;
      const pred = predictPixel(
        mode,
        argb[pos - 1] ?? 0,
        argb[pos - width] ?? 0,
        argb[pos - width - 1] ?? 0,
        argb[pos - width + 1] ?? 0,
      );
      residuals[pos] = subPixels(argb[pos] ?? 0, pred);
    }
  }
  return { residuals, modes, sw };
}

/** Encode packed RGBA pixels into a raw `VP8L` chunk payload (without RIFF framing). */
export function encodeVp8lPayload(image: PixelBuffer): {
  readonly payload: Uint8Array;
  readonly hasAlpha: boolean;
} {
  const { width, height, data } = image;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw webpRangeError("width and height must be positive integers");
  }
  if (width > 16384 || height > 16384) {
    throw webpRangeError("WebP dimensions must be at most 16384x16384");
  }
  if (data.length !== width * height * 4) {
    throw webpRangeError("RGBA data length must equal width * height * 4");
  }

  const total = width * height;
  const argb = new Uint32Array(total);
  let hasAlpha = false;
  const paletteMap = new Map<number, number>();
  let paletteExceeded = false;

  for (let i = 0; i < total; i++) {
    const o = i << 2;
    const r = data[o] ?? 0;
    const g = data[o + 1] ?? 0;
    const b = data[o + 2] ?? 0;
    const a = data[o + 3] ?? 0;
    if (a !== 255) {
      hasAlpha = true;
    }
    const px = ((a << 24) | (r << 16) | (g << 8) | b) >>> 0;
    argb[i] = px;
    if (!paletteExceeded && !paletteMap.has(px)) {
      paletteMap.set(px, paletteMap.size);
      if (paletteMap.size > 256) {
        paletteExceeded = true;
      }
    }
  }

  const bw = new BitWriter();
  bw.writeBits(0x2f, 8);
  bw.writeBits(width - 1, 14);
  bw.writeBits(height - 1, 14);
  bw.writeBits(hasAlpha ? 1 : 0, 1);
  bw.writeBits(0, 3); // version 0

  if (!paletteExceeded && paletteMap.size > 0) {
    // Palette / Color-Indexing transform (huge win for UI, icons, screenshots, graphics).
    const palColors = [...paletteMap.keys()];
    palColors.sort((a, b) => a - b);
    const colorToIdx = new Map<number, number>();
    const palDelta = new Uint32Array(palColors.length);
    for (let i = 0; i < palColors.length; i++) {
      const c = palColors[i] ?? 0;
      colorToIdx.set(c, i);
      palDelta[i] = i === 0 ? c : subPixels(c, palColors[i - 1] ?? 0);
    }

    bw.writeBits(1, 1); // transform present
    bw.writeBits(3, 2); // COLOR_INDEXING_TRANSFORM
    bw.writeBits(palColors.length - 1, 8);
    encodeArgbStream(bw, palDelta, palColors.length, 0, false, false);

    const widthBits =
      palColors.length <= 2 ? 3 : palColors.length <= 4 ? 2 : palColors.length <= 16 ? 1 : 0;
    const packedW = subSampleSize(width, widthBits);
    const packed = new Uint32Array(packedW * height);
    if (widthBits === 0) {
      for (let i = 0; i < total; i++) {
        const idx = colorToIdx.get(argb[i] ?? 0) ?? 0;
        packed[i] = (0xff000000 | (idx << 8)) >>> 0;
      }
    } else {
      const bpp = 8 >>> widthBits;
      const packMask = (1 << widthBits) - 1;
      for (let y = 0; y < height; y++) {
        const srcRow = y * width;
        const dstRow = y * packedW;
        for (let x = 0; x < width; x++) {
          const idx = colorToIdx.get(argb[srcRow + x] ?? 0) ?? 0;
          const slot = dstRow + (x >>> widthBits);
          const shift = (x & packMask) * bpp;
          const prevG = ((packed[slot] ?? 0) >>> 8) & 0xff;
          packed[slot] = (0xff000000 | ((prevG | (idx << shift)) << 8)) >>> 0;
        }
      }
    }
    bw.writeBits(0, 1); // end transforms
    // Palette pixels only vary in the green channel (R/B/A are 0-bit constant trees),
    // so a color cache cannot save bits and would only bloat tree 0.
    encodeArgbStream(bw, packed, packedW, 0, true, true);
    return { payload: bw.finish().slice(), hasAlpha };
  }

  // Truecolor path: Subtract-Green + 16×16 adaptive spatial Predictor + lazy LZ77.
  bw.writeBits(1, 1); // transform present
  bw.writeBits(2, 2); // SUBTRACT_GREEN_TRANSFORM
  for (let i = 0; i < total; i++) {
    const px = argb[i] ?? 0;
    const g = (px >>> 8) & 0xff;
    const r = (((px >>> 16) & 0xff) - g) & 0xff;
    const b = ((px & 0xff) - g) & 0xff;
    argb[i] = ((px & 0xff00ff00) | (r << 16) | b) >>> 0;
  }

  let streamPixels: Uint32Array = argb;
  if (width >= 8 && height >= 8) {
    const sizeBits = 4; // 16×16 tiles
    const pred = applyPredictorTransform(argb, width, height, sizeBits);
    bw.writeBits(1, 1); // transform present
    bw.writeBits(0, 2); // PREDICTOR_TRANSFORM
    bw.writeBits(sizeBits - 2, 3);
    encodeArgbStream(bw, pred.modes, pred.sw, 0, false, true);
    streamPixels = pred.residuals;
  }

  bw.writeBits(0, 1); // end transforms
  encodeArgbStream(bw, streamPixels, width, 6, true, true);
  return { payload: bw.finish().slice(), hasAlpha };
}

/** Wrap a VP8L payload + optional metadata into a complete RIFF/WEBP file. */
export function wrapVp8lContainer(
  width: number,
  height: number,
  vp8lPayload: Uint8Array,
  hasAlpha: boolean,
  metadata: ImageMetadata | undefined,
): Uint8Array {
  const icc = metadata?.icc !== undefined && metadata.icc.length > 0 ? metadata.icc : undefined;
  const exif = metadata?.exif !== undefined && metadata.exif.length > 0 ? metadata.exif : undefined;
  const xmp = metadata?.xmp !== undefined && metadata.xmp.length > 0 ? metadata.xmp : undefined;
  if (icc === undefined && exif === undefined && xmp === undefined) {
    return writeWebpChunks([{ fourcc: "VP8L", data: vp8lPayload }]);
  }
  const chunks: WebpChunk[] = [
    {
      fourcc: "VP8X",
      data: buildVp8x(width, height, {
        icc: icc !== undefined,
        alpha: hasAlpha,
        exif: exif !== undefined,
        xmp: xmp !== undefined,
      }),
    },
  ];
  if (icc !== undefined) {
    chunks.push({ fourcc: "ICCP", data: icc });
  }
  chunks.push({ fourcc: "VP8L", data: vp8lPayload });
  if (exif !== undefined) {
    chunks.push({ fourcc: "EXIF", data: exif });
  }
  if (xmp !== undefined) {
    chunks.push({ fourcc: "XMP ", data: xmp });
  }
  return writeWebpChunks(chunks);
}
