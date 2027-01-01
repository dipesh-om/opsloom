import { createHash } from 'node:crypto';
import { canonicalJson } from '../../common/canonical-json';
import { inputsHash } from './audit';
import { unwrapResult } from './invoke';

// The implementation `audit.ts` had before E13, kept here only to pin how the hash moved.
function legacyCanonicalJson(v: unknown): string {
  const sortKeysDeep = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(sortKeysDeep);
    if (x !== null && typeof x === 'object') {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(x as Record<string, unknown>).sort()) out[k] = sortKeysDeep((x as Record<string, unknown>)[k]);
      return out;
    }
    return x;
  };
  return JSON.stringify(sortKeysDeep(v));
}

describe('[functions] canonicalJson / inputsHash', () => {
  test('key order does not affect the canonical form or its hash', () => {
    const a = canonicalJson({ b: 1, a: { d: 4, c: 3 } });
    const b = canonicalJson({ a: { c: 3, d: 4 }, b: 1 });
    expect(a).toBe(b);
    expect(a).toBe('{"a":{"c":3,"d":4},"b":1}');
    expect(inputsHash({ b: 1, a: 2 })).toBe(inputsHash({ a: 2, b: 1 }));
  });

  test('array order is preserved (not sorted)', () => {
    expect(canonicalJson({ xs: [3, 1, 2] })).toBe('{"xs":[3,1,2]}');
    expect(inputsHash([1, 2])).not.toBe(inputsHash([2, 1]));
  });

  test('inputsHash is a 64-char hex sha256', () => {
    expect(inputsHash({})).toMatch(/^[0-9a-f]{64}$/);
  });

  test('different inputs hash differently', () => {
    expect(inputsHash({ a: 1 })).not.toBe(inputsHash({ a: 2 }));
  });
});

describe('[functions] inputsHash on the shared canonicalJson (E13)', () => {
  const oldHash = (v: unknown): string => createHash('sha256').update(legacyCanonicalJson(v)).digest('hex');

  test('equals the previous hash for every input without integer-like keys or toJSON values', () => {
    const corpus: unknown[] = [
      {}, [], null, 0, 1, 'a', '1', true, { b: 1, a: { d: [3, { z: 1, y: null }], c: 'x' } }, [1, 'a', null, { k: 'v' }],
      { u: undefined, n: null, s: 'é\u2028"\\' }, { xs: [undefined, 1] }, { nested: { deep: { deeper: { a: 1, B: 2, _: 3 } } } },
      { id: 'a1', '1a': 1, a1: 2, 'x y': 3 }, { n: 1.5, big: 1e21, neg: -0.25 },
    ];
    for (const v of corpus) expect(inputsHash(v)).toBe(oldHash(v));
  });

  test('documented differences: integer-like keys sort by code unit, Date is its ISO string, an own __proto__ key is kept, undefined hashes as null instead of throwing', () => {
    expect(inputsHash({ '10': 1, '2': 2 })).not.toBe(oldHash({ '10': 1, '2': 2 }));
    const d = new Date('2026-01-02T03:04:05.000Z');
    expect(inputsHash({ d })).toBe(createHash('sha256').update('{"d":"2026-01-02T03:04:05.000Z"}').digest('hex'));
    expect(inputsHash({ d })).not.toBe(oldHash({ d }));
    // an own `__proto__` key (JSON.parse creates one): the old rebuild set the prototype and dropped it, the shared one keeps it
    const proto = JSON.parse('{"a":1,"__proto__":{"x":1}}') as unknown;
    expect(inputsHash(proto)).toBe(createHash('sha256').update('{"__proto__":{"x":1},"a":1}').digest('hex'));
    expect(inputsHash(proto)).not.toBe(oldHash(proto));
    expect(() => oldHash(undefined)).toThrow();
    expect(inputsHash(undefined)).toBe(createHash('sha256').update('null').digest('hex'));
  });
});

describe('[functions] unwrapResult', () => {
  test('returns the output of an ok result', () => {
    expect(unwrapResult({ ok: true, output: { score: 1 }, durationMs: 1 })).toEqual({ score: 1 });
  });

  test('throws the result error as a PlatformError', () => {
    expect(() => unwrapResult({ ok: false, error: { code: 'function_error', message: 'boom' }, durationMs: 1 })).toThrow(
      expect.objectContaining({ code: 'function_error', message: 'boom' }),
    );
  });
});
