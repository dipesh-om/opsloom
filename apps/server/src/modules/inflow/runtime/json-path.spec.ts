import { PlatformError } from '../../../common/errors';
import { extractRecords, parsePath, readPath } from './json-path';

const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    return e instanceof PlatformError ? e.code : `not a PlatformError: ${String(e)}`;
  }
  return undefined;
};

describe('[inflow] record extraction', () => {
  test('recordPath variants', () => {
    expect(extractRecords({ data: { items: [1, 2] } }, '$.data.items')).toEqual([1, 2]);
    expect(extractRecords([{ a: 1 }], '$')).toEqual([{ a: 1 }]);
    expect(extractRecords({ a: 1 }, '$')).toEqual([{ a: 1 }]);
    expect(extractRecords({ data: null }, '$.data')).toEqual([]);
    expect(extractRecords({}, '$.data')).toEqual([]);
    expect(readPath({ 'Vendor Name': 'x' }, '$["Vendor Name"]')).toBe('x');
  });

  test('readPath: nesting, quoted segments with escapes, absent values', () => {
    const v = { a: { b: { c: 0 } }, 'x.y': 1, 'q"uote': 2, 'back\\slash': 3, n: null };
    expect(readPath(v, '$')).toBe(v);
    expect(readPath(v, '$.a.b.c')).toBe(0);
    expect(readPath(v, '$.a["b"].c')).toBe(0);
    expect(readPath(v, '$["x.y"]')).toBe(1);
    expect(readPath(v, '$["q\\"uote"]')).toBe(2);
    expect(readPath(v, '$["back\\\\slash"]')).toBe(3);
    expect(readPath(v, '$.n')).toBeNull();
    expect(readPath(v, '$.n.deeper')).toBeUndefined();
    expect(readPath(v, '$.missing')).toBeUndefined();
    expect(readPath(v, '$.a.b.c.d')).toBeUndefined(); // through a primitive
    expect(readPath('str', '$.length')).toBeUndefined();
  });

  test('readPath never reads inherited or prototype properties', () => {
    expect(readPath({}, '$.__proto__')).toBeUndefined();
    expect(readPath({}, '$.constructor')).toBeUndefined();
    expect(readPath({}, '$.toString')).toBeUndefined();
    expect(readPath({}, '$["__proto__"]')).toBeUndefined();
    expect(readPath(Object.create({ inherited: 1 }), '$.inherited')).toBeUndefined();
    // an own "__proto__" key (as JSON.parse produces) is readable
    expect(readPath(JSON.parse('{"__proto__": {"x": 1}}'), '$.__proto__.x')).toBe(1);
  });

  test('arrays: only canonical index segments, never length or methods', () => {
    const v = { items: ['a', 'b'] };
    expect(readPath(v, '$.items["1"]')).toBe('b');
    expect(readPath(v, '$.items["01"]')).toBeUndefined();
    expect(readPath(v, '$.items.length')).toBeUndefined();
    expect(readPath(v, '$.items.map')).toBeUndefined();
    expect(readPath(v, '$.items["5"]')).toBeUndefined();
  });

  test('numeric index segments read arrays (one dialect with forms)', () => {
    const v = { items: [{ id: 1 }, { id: 2 }] };
    expect(readPath(v, '$.items[1].id')).toBe(2);
    expect(readPath(v, '$.items[5]')).toBeUndefined();
    expect(extractRecords([[1], [2]], '$[1]')).toEqual([2]);
    expect(parsePath('$.a[0]["b"]')).toEqual(['a', '0', 'b']);
  });

  test('extractRecords wraps a non-array value and returns the array itself', () => {
    const arr = [1];
    expect(extractRecords({ d: arr }, '$.d')).toBe(arr);
    expect(extractRecords({ d: { id: 1 } }, '$.d')).toEqual([{ id: 1 }]);
    expect(extractRecords(null, '$')).toEqual([]);
  });

  test('unsupported syntax throws invalid_config', () => {
    for (const bad of ['', 'data', '$.', '$..a', "$['a']", '$.a[*]', '$.*', '$["a"', '$["a]', '$.a b', '$ ', '$.1a', '$["a"]x', '$["\\x"]']) {
      expect([bad, codeOf(() => readPath({}, bad))]).toEqual([bad, 'invalid_config']);
    }
    expect(codeOf(() => readPath({}, 42 as unknown as string))).toBe('invalid_config');
  });

  test('parsePath returns the segments', () => {
    expect(parsePath('$')).toEqual([]);
    expect(parsePath('$.a_1["b c"].$d')).toEqual(['a_1', 'b c', '$d']);
  });
});
