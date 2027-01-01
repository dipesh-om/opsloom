// Deterministic randomness for the bulk fleet simulator (track S, Task 2): a seeded PRNG, draw helpers and ids.
// Every helper takes the generator first: `pick(rng, list)`. The same seed always gives the same data.

/** mulberry32: small seeded PRNG returning floats in [0, 1). */
export function mulberry32(seed) {
  let a = seed | 0;
  return function next() {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A uniform element of a non-empty list. */
export function pick(rng, list) {
  if (!list.length) throw new Error('pick: empty list');
  return list[Math.floor(rng() * list.length)];
}

/** A weighted draw from `[value, weight][]` (weights need not sum to 1). */
export function weighted(rng, pairs) {
  let total = 0;
  for (const [, w] of pairs) total += w;
  if (!(total > 0)) throw new Error('weighted: no positive weight');
  let x = rng() * total;
  for (const [v, w] of pairs) {
    x -= w;
    if (x < 0) return v;
  }
  return pairs[pairs.length - 1][0];
}

/** A uniform integer in [min, max] (both inclusive). */
export function int(rng, min, max) {
  return min + Math.floor(rng() * (max - min + 1));
}

/** True with probability p. */
export function chance(rng, p) {
  return rng() < p;
}

/** A standard normal draw (Box-Muller). */
export function normal(rng) {
  const u = 1 - rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rng());
}

/** A log-normal draw with the given median and sigma of the log, clamped to [min, max]. */
export function logNormal(rng, median, sigma, min = 0, max = Infinity) {
  return Math.min(max, Math.max(min, median * Math.exp(sigma * normal(rng))));
}

/** A shuffled copy (Fisher-Yates). */
export function shuffled(rng, list) {
  const a = list.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** 32-bit string hash (FNV-1a). */
export function hash32(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

const mix = (x) => {
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b);
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
  return (x ^ (x >>> 16)) >>> 0;
};

/** A generator for a named stream of a seed: `streamRng(seed, 'vehicles')`; independent of every other stream. */
export function streamRng(seed, name) {
  return mulberry32(mix(hash32(name) ^ mix(seed >>> 0)));
}

/** Largest-remainder split of `total` by non-negative weights (sums exactly to `total`). */
export function split(total, weights) {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (!(sum > 0)) throw new Error('split: no positive weight');
  const raw = weights.map((w) => (w / sum) * total);
  const out = raw.map(Math.floor);
  let left = total - out.reduce((a, b) => a + b, 0);
  const order = raw.map((r, i) => [r - Math.floor(r), i]).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (let k = 0; left > 0; k++, left--) out[order[k % order.length][1]]++;
  return out;
}

const BASE_MS = Date.UTC(2025, 0, 1);
const hex = (n, w) => n.toString(16).padStart(w, '0');

/**
 * A deterministic UUIDv7-layout id for row `i` of `table`: a 48-bit millisecond prefix (BASE + i, so ids sort by `i`
 * inside a table), version 7, variant 10 and a PRNG tail from (seed, table, i). Links resolve without reading back.
 * @param {number} seed
 * @param {string} table
 * @param {number} i
 * @returns {string}
 */
export function idFor(seed, table, i) {
  const ts = BASE_MS + i;
  const r = mulberry32(mix(hash32(table) ^ mix((seed >>> 0) ^ mix(i + 1))));
  const a = Math.floor(r() * 0x1000);
  const b = 0x8000 | Math.floor(r() * 0x4000);
  const c = Math.floor(r() * 0x100000000);
  const d = Math.floor(r() * 0x10000);
  const t = hex(ts, 12);
  return `${t.slice(0, 8)}-${t.slice(8)}-7${hex(a, 3)}-${hex(b, 4)}-${hex(c, 8)}${hex(d, 4)}`;
}
