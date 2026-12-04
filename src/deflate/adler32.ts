const BASE = 65521;
const NMAX = 5552;

/** Incremental Adler-32 update over `data[offset .. offset + length)`. Pass `state = 1` initially. */
export function adler32Update(
  state: number,
  data: Uint8Array,
  offset: number,
  length: number,
): number {
  let s1 = state & 0xffff;
  let s2 = (state >>> 16) & 0xffff;
  let i = offset;
  const limit = offset + length;
  while (i < limit) {
    const end = i + NMAX < limit ? i + NMAX : limit;
    for (; i < end; i++) {
      s1 += data[i] ?? 0;
      s2 += s1;
    }
    s1 %= BASE;
    s2 %= BASE;
  }
  return ((s2 << 16) | s1) >>> 0;
}

/** Adler-32 of `data` (zlib trailer). */
export function adler32(data: Uint8Array): number {
  return adler32Update(1, data, 0, data.length);
}
