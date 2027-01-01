/** Test-only generators: secret-looking values are built at run time from a seeded PRNG, never written out in a source file. */

/** A small seeded PRNG (mulberry32): the same seed gives the same sequence. */
export function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** the characters from `from` to `to`, built from code points so no alphabet is written out */
const range = (from: string, to: string): string => Array.from({ length: to.charCodeAt(0) - from.charCodeAt(0) + 1 }, (_, i) => String.fromCharCode(from.charCodeAt(0) + i)).join('');
export const DIGITS = range('0', '9');
export const LOWER = range('a', 'z');
export const UPPER = range('A', 'Z');
export const HEX = DIGITS + range('a', 'f');
export const ALNUM = UPPER + LOWER + DIGITS;
export const UPPER_ALNUM = UPPER + DIGITS;
export const LOWER_ALNUM = LOWER + DIGITS;

export function randomString(rng: () => number, alphabet: string, n: number): string {
  let out = '';
  for (let i = 0; i < n; i++) out += alphabet[Math.floor(rng() * alphabet.length)];
  return out;
}

/** A random string with at least one lower-case letter, one upper-case letter and one digit. */
export function randomMixed(rng: () => number, n: number): string {
  for (;;) {
    const s = randomString(rng, ALNUM, n);
    if (/[a-z]/.test(s) && /[A-Z]/.test(s) && /\d/.test(s)) return s;
  }
}
