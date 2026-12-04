const WSIZE = 32768;
const WMASK = WSIZE - 1;
const MIN_MATCH = 3;
const MAX_MATCH = 258;
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;

export type Lz77Config = {
  readonly maxChain: number;
  readonly niceLength: number;
  readonly lazy: number;
  readonly insertAll: boolean;
};

/**
 * Reusable flat typed-array workspace for LZ77 matching across 32 KB blocks.
 * Eliminates per-token JS object allocations and per-block hash-table churn.
 *
 * Encoding in `(lits, dists)` for token `k`:
 * - `dists[k] === 0`: literal byte `lits[k]` (0..255)
 * - `dists[k] > 0`:   match of length `lits[k]` (3..258) at distance `dists[k]` (1..32768)
 */
export type Lz77Workspace = {
  readonly head: Int32Array;
  readonly prev: Int32Array;
  readonly lits: Uint16Array;
  readonly dists: Uint16Array;
};

export function createLz77Workspace(blockSize: number): Lz77Workspace {
  return {
    head: new Int32Array(HASH_SIZE),
    prev: new Int32Array(WSIZE),
    lits: new Uint16Array(blockSize),
    dists: new Uint16Array(blockSize),
  };
}

export function lz77Config(level: number): Lz77Config {
  switch (level) {
    case 1:
      return { maxChain: 4, niceLength: 8, lazy: 0, insertAll: false };
    case 2:
      return { maxChain: 8, niceLength: 16, lazy: 0, insertAll: false };
    case 3:
      return { maxChain: 16, niceLength: 32, lazy: 0, insertAll: false };
    case 4:
      return { maxChain: 32, niceLength: 16, lazy: 4, insertAll: false };
    case 5:
      return { maxChain: 64, niceLength: 32, lazy: 16, insertAll: true };
    case 6:
      return { maxChain: 128, niceLength: 128, lazy: 16, insertAll: true };
    case 7:
      return { maxChain: 256, niceLength: 258, lazy: 32, insertAll: true };
    case 8:
      return { maxChain: 1024, niceLength: 258, lazy: 64, insertAll: true };
    default:
      return { maxChain: 4096, niceLength: 258, lazy: 258, insertAll: true };
  }
}

/**
 * Run LZ77 over `data` (length ≤ workspace capacity) into `ws.lits`/`ws.dists`.
 * Returns the number of tokens emitted.
 */
export function lz77Block(data: Uint8Array, config: Lz77Config, ws: Lz77Workspace): number {
  const n = data.length;
  if (n === 0) {
    return 0;
  }

  const { head, prev, lits, dists } = ws;
  head.fill(-1);
  prev.fill(-1);

  const maxChain = config.maxChain;
  const niceLength = config.niceLength;
  const lazy = config.lazy;
  const insertAll = config.insertAll;
  const lastHashPos = n - 3;

  let matchLenOut = 0;
  let matchDistOut = 0;

  const findMatch = (pos: number): boolean => {
    if (pos > lastHashPos) {
      return false;
    }
    const b0 = data[pos] ?? 0;
    const b1 = data[pos + 1] ?? 0;
    const b2 = data[pos + 2] ?? 0;
    const h = ((b0 << 10) ^ (b1 << 5) ^ b2) & HASH_MASK;
    let p = head[h] ?? -1;
    let bestLen = MIN_MATCH - 1;
    let bestPos = -1;
    let chain = maxChain;
    const rem = n - pos;
    const maxLen = rem < MAX_MATCH ? rem : MAX_MATCH;
    let endByte = data[pos + bestLen] ?? 0;

    while (p >= 0 && chain > 0) {
      chain -= 1;
      const dist = pos - p;
      if (dist > 0 && dist <= WSIZE) {
        // Quick-reject on the byte that must match to beat `bestLen` plus first 2 bytes.
        if (
          (data[p + bestLen] ?? 0) === endByte &&
          (data[p] ?? 0) === b0 &&
          (data[p + 1] ?? 0) === b1
        ) {
          let len = 2;
          while (len < maxLen && (data[pos + len] ?? 0) === (data[p + len] ?? 0)) {
            len += 1;
          }
          if (len > bestLen) {
            bestLen = len;
            bestPos = p;
            if (len >= niceLength || len === maxLen) {
              break;
            }
            endByte = data[pos + bestLen] ?? 0;
          }
        }
      }
      const next = prev[p & WMASK] ?? -1;
      if (next >= p) {
        break;
      }
      p = next;
    }

    if (bestPos < 0 || bestLen < MIN_MATCH) {
      return false;
    }
    matchLenOut = bestLen;
    matchDistOut = pos - bestPos;
    return true;
  };

  let count = 0;
  let i = 0;
  while (i < n) {
    if (findMatch(i)) {
      const mLen = matchLenOut;
      const mDist = matchDistOut;
      if (lazy > 0 && i + 1 < n && mLen < lazy) {
        if (i <= lastHashPos) {
          const h =
            (((data[i] ?? 0) << 10) ^ ((data[i + 1] ?? 0) << 5) ^ (data[i + 2] ?? 0)) & HASH_MASK;
          prev[i & WMASK] = head[h] ?? -1;
          head[h] = i;
        }
        if (findMatch(i + 1) && matchLenOut > mLen) {
          lits[count] = data[i] ?? 0;
          dists[count] = 0;
          count += 1;
          i += 1;
          continue;
        }
        const end = i + mLen;
        if (insertAll) {
          const lim = end - 1 < lastHashPos ? end - 1 : lastHashPos;
          for (let p = i + 1; p <= lim; p++) {
            const h =
              (((data[p] ?? 0) << 10) ^ ((data[p + 1] ?? 0) << 5) ^ (data[p + 2] ?? 0)) & HASH_MASK;
            prev[p & WMASK] = head[h] ?? -1;
            head[h] = p;
          }
        } else if (i + 1 <= lastHashPos) {
          const p = i + 1;
          const h =
            (((data[p] ?? 0) << 10) ^ ((data[p + 1] ?? 0) << 5) ^ (data[p + 2] ?? 0)) & HASH_MASK;
          prev[p & WMASK] = head[h] ?? -1;
          head[h] = p;
        }
        lits[count] = mLen;
        dists[count] = mDist;
        count += 1;
        i = end;
        continue;
      }

      const end = i + mLen;
      if (insertAll) {
        const lim = end - 1 < lastHashPos ? end - 1 : lastHashPos;
        for (let p = i; p <= lim; p++) {
          const h =
            (((data[p] ?? 0) << 10) ^ ((data[p + 1] ?? 0) << 5) ^ (data[p + 2] ?? 0)) & HASH_MASK;
          prev[p & WMASK] = head[h] ?? -1;
          head[h] = p;
        }
      } else if (i <= lastHashPos) {
        const h =
          (((data[i] ?? 0) << 10) ^ ((data[i + 1] ?? 0) << 5) ^ (data[i + 2] ?? 0)) & HASH_MASK;
        prev[i & WMASK] = head[h] ?? -1;
        head[h] = i;
      }
      lits[count] = mLen;
      dists[count] = mDist;
      count += 1;
      i = end;
      continue;
    }

    lits[count] = data[i] ?? 0;
    dists[count] = 0;
    count += 1;
    if (i <= lastHashPos) {
      const h =
        (((data[i] ?? 0) << 10) ^ ((data[i + 1] ?? 0) << 5) ^ (data[i + 2] ?? 0)) & HASH_MASK;
      prev[i & WMASK] = head[h] ?? -1;
      head[h] = i;
    }
    i += 1;
  }

  return count;
}
