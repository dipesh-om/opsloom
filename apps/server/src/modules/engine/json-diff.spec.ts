import { jsonDiff } from './json-diff';

describe('[platform] jsonDiff (port of private.jsonb_diff)', () => {
  test('equal values give no diff; object key order does not count', () => {
    expect(jsonDiff({ a: 1, b: { c: [1, 2] } }, { b: { c: [1, 2] }, a: 1 })).toEqual({});
  });

  test('a missing key reads as null: missing vs explicit null is no diff at the top level', () => {
    expect(jsonDiff({ a: null }, {})).toEqual({});
    expect(jsonDiff({}, { a: null })).toEqual({});
    expect(jsonDiff({ a: 1 }, {})).toEqual({ a: { from: 1, to: null } });
  });

  test('nested objects diff by dot path; arrays and scalars compare whole', () => {
    expect(jsonDiff({ a: { b: 1, c: 2 }, l: [1, 2] }, { a: { b: 1, c: 3 }, l: [2, 1] })).toEqual({ 'a.c': { from: 2, to: 3 }, l: { from: [1, 2], to: [2, 1] } });
    expect(jsonDiff({ a: 1 }, { a: '1' })).toEqual({ a: { from: 1, to: '1' } });
    expect(jsonDiff({ a: true }, { a: 1 })).toEqual({ a: { from: true, to: 1 } });
    expect(jsonDiff({ a: [] }, { a: {} })).toEqual({ a: { from: [], to: {} } });
  });

  test('missing and null are equal at diff level, but a null key vs a missing key inside an array element differs (jsonb keeps the null key)', () => {
    expect(jsonDiff({ a: { x: null } }, { a: {} })).toEqual({});
    expect(jsonDiff({ l: [{ x: null }] }, { l: [{}] })).toEqual({ l: { from: [{ x: null }], to: [{}] } });
  });

  test('objects that differ only in nested key order or deep equal arrays of objects are equal', () => {
    expect(jsonDiff({ l: [{ a: 1, b: 2 }] }, { l: [{ b: 2, a: 1 }] })).toEqual({});
    expect(jsonDiff({ l: [{ a: 1 }] }, { l: [{ a: 1 }, { a: 2 }] })).toEqual({ l: { from: [{ a: 1 }], to: [{ a: 1 }, { a: 2 }] } });
  });

  test('walks 3 levels, deeper objects compare as one value', () => {
    expect(jsonDiff({ a: { b: { c: { d: 1 } } } }, { a: { b: { c: { d: 2 } } } })).toEqual({ 'a.b.c.d': { from: 1, to: 2 } });
    expect(jsonDiff({ a: { b: { c: { d: { e: 1 } } } } }, { a: { b: { c: { d: { e: 2 } } } } })).toEqual({ 'a.b.c.d': { from: { e: 1 }, to: { e: 2 } } });
  });

  test('a non-object side reads as {} and keys come out sorted', () => {
    expect(jsonDiff(null, { b: 1, a: 2 })).toEqual({ a: { from: null, to: 2 }, b: { from: null, to: 1 } });
    expect(Object.keys(jsonDiff(null, { b: 1, a: 2 }))).toEqual(['a', 'b']);
  });

  test('a __proto__ key is an own key of the result, not a prototype write', () => {
    const a = JSON.parse('{"__proto__": 1}');
    const out = jsonDiff(a, {});
    expect(Object.keys(out)).toEqual(['__proto__']);
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
  });
});
