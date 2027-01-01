import { canonicalJson } from './canonical-json';

// The pre-C12 inflow `row-hash` implementation: stored `_row_hash` values were computed with it.
function rowHashCanonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? 'null' : rowHashCanonical(v))).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const parts: string[] = [];
  for (const k of Object.keys(obj).sort()) {
    if (obj[k] === undefined) continue;
    parts.push(`${JSON.stringify(k)}:${rowHashCanonical(obj[k])}`);
  }
  return `{${parts.join(',')}}`;
}

let seed = 0x2f6e2b1;
const rnd = (): number => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed / 2 ** 32;
};
const pick = <T>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)];
const KEYS = ['id', 'name', 'Zed', 'a', 'b', 'é', 'url', 'kind', 'size', 'row_id', 'x y'];

function cell(depth: number): unknown {
  const r = rnd();
  if (r < 0.15) return null;
  if (r < 0.3) return pick(['', 'a"b', 'line\nbreak', '日本', 'x']);
  if (r < 0.45) return pick([0, -1, 1.5, 1e21, 42]);
  if (r < 0.5) return rnd() < 0.5;
  if (depth > 2) return 'leaf';
  if (r < 0.7) return Array.from({ length: Math.floor(rnd() * 4) }, () => (rnd() < 0.1 ? undefined : cell(depth + 1)));
  const o: Record<string, unknown> = {};
  for (let i = Math.floor(rnd() * 5); i > 0; i--) o[pick(KEYS)] = rnd() < 0.1 ? undefined : cell(depth + 1);
  return o;
}

describe('[inflow] canonicalJson is byte-identical to the stored row-hash form', () => {
  test('2000 random cell-value rows (links, files, multi-select, undefined) hash the same', () => {
    for (let i = 0; i < 2000; i++) {
      const row = cell(0);
      expect(canonicalJson(row)).toBe(rowHashCanonical(row));
    }
  });
});

describe('[platform] canonicalJson', () => {
  test('key order does not matter, array order does', () => {
    expect(canonicalJson({ b: 1, a: { d: 4, c: 3 } })).toBe(canonicalJson({ a: { c: 3, d: 4 }, b: 1 }));
    expect(canonicalJson({ xs: [3, 1, 2] })).toBe('{"xs":[3,1,2]}');
  });
  test('integer-like keys sort by code unit, not numerically', () => {
    expect(canonicalJson({ 2: 'b', 10: 'a', 1: 'c' })).toBe('{"1":"c","10":"a","2":"b"}');
  });
  test('undefined properties are dropped, undefined items and a missing value are null, toJSON is honoured', () => {
    expect(canonicalJson({ a: undefined, b: [undefined, 1] })).toBe('{"b":[null,1]}');
    expect(canonicalJson(undefined)).toBe('null');
    expect(canonicalJson({ at: new Date('2026-01-02T03:04:05.000Z') })).toBe('{"at":"2026-01-02T03:04:05.000Z"}');
  });
});
