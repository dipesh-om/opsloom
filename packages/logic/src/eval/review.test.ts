// Regression tests for the Opus review of Tasks 4-6 (evaluator core, inflow operators, strict mode, new operators).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { localDate, DateArgError } from './dates.ts';
import { evaluate, resolvePath } from './evaluate.ts';

const L = (e: unknown, d: unknown = {}) => evaluate(e, d, { mode: 'legacy' });
const S = (e: unknown, d: unknown = {}, o = {}) => evaluate(e, d, { mode: 'strict', ...o });

describe('[rules] review: legacy var paths are the forms resolvePath plus spec §4.1 text letters and length', () => {
  const data = JSON.parse('{"s":"héy","a":[1,2,3],"o":{"constructor":5,"__proto__":6,"prototype":7,"length":9}}');
  const paths = ['s.0', 's.-1', 's.length', 'a.length', 'a.-1', 'o.constructor', 'o.__proto__', 'o.prototype', 'o.length', 'o.toString', 'a.constructor', 's.constructor'];
  const extended: Record<string, unknown> = { 's.0': 'h', 's.-1': 'y', 's.length': 3, 'a.length': 3 };
  // what the retired v1 evaluator returned for the paths that are not extended
  const old: Record<string, unknown> = { 'a.-1': 3, 'o.constructor': 5, 'o.__proto__': 6, 'o.prototype': 7, 'o.length': 9, 'o.toString': null, 'a.constructor': null, 's.constructor': null };
  for (const p of paths) {
    test(`var "${p}" ${p in extended ? 'reads the letter or length (spec §4.1)' : 'keeps the old answer'}`, () => {
      assert.deepEqual(L({ var: p }, data).value, p in extended ? extended[p] : old[p]);
    });
  }
  test('missing (inflow) uses the same legacy paths', () => {
    assert.deepEqual(L({ missing: ['s.0', 'a.length', 's.9'] }, data).value, ['s.9']);
  });
  test('a record with own prototype-named keys leaves legacy mode as it came in', () => {
    const v = L({ var: 'o' }, data).value as Record<string, unknown>;
    assert.equal(Object.getPrototypeOf(v), Object.prototype);
    assert.deepEqual(Object.keys(v), ['constructor', '__proto__', 'prototype', 'length']);
    assert.equal(JSON.stringify(v), JSON.stringify(data.o));
  });
  test('strict mode keeps the spec paths (string index, length, prototype names resolve to nothing)', () => {
    assert.equal(S({ var: 's.0' }, data).value, 'h');
    assert.equal(S({ var: 'a.length' }, data).value, 3);
    assert.equal(S({ var: 'o.constructor' }, data).value, null);
    const v = S({ var: 'o' }, data).value as Record<string, unknown>;
    assert.deepEqual(Object.keys(v), ['length']);
    assert.equal(resolvePath(data, 's.length'), 3);
  });
});

describe('[rules] review: comparisons of long numeric text', () => {
  test('numerals past the Dec digit limit still compare exactly, with no error', () => {
    const a = '1' + '0'.repeat(300);
    const b = '1' + '0'.repeat(299) + '1';
    const r = L({ '<': [a, b] });
    assert.deepEqual(r.errors, []);
    assert.equal(r.value, true);
    assert.equal(L({ '>=': ['-' + a, '-' + b] }).value, true);
    assert.equal(L({ '==': [{ '<': ['000123.4500', '123.45'] }, false] }).value, true);
    assert.equal(L({ '<=': ['000123.4500', '123.45'] }).value, true);
    assert.equal(L({ '<': ['-0.0', '0'] }).value, false);
    assert.equal(L({ '<': ['-1.5', '-1.25'] }).value, true);
    assert.equal(L({ '>': ['10', '9.999'] }).value, true);
  });
});

describe('[rules] review: strict comparisons and places', () => {
  test('== and != between a number and a text are type errors in strict mode', () => {
    assert.equal(S({ '==': [1, '1'] }).errors[0]?.code, 'type_mismatch');
    assert.equal(S({ '!=': [{ var: 'a' }, 1] }, { a: '1' }).errors[0]?.code, 'type_mismatch');
    assert.equal(S({ '==': [1, 1] }).value, true);
    assert.equal(S({ '==': [null, 0] }).value, false);
    assert.equal(L({ '==': [1, '1'] }).value, true);
  });
  test('ordering a boolean, a list or a record is a type error in strict mode', () => {
    assert.equal(S({ '>': [true, 1] }).errors[0]?.code, 'type_mismatch');
    assert.equal(S({ '<': [[1], [2]] }).errors[0]?.code, 'type_mismatch');
    assert.equal(S({ '>': [null, 1] }).value, false);
    assert.equal(L({ '>': [true, 1] }).value, true);
  });
  test('round, floor and ceil places must be a whole number in strict mode', () => {
    for (const op of ['round', 'floor', 'ceil']) {
      assert.equal(S({ [op]: [1.21, 'a'] }).errors[0]?.code, 'type_mismatch', op);
      assert.equal(S({ [op]: [1.21, '1'] }).errors[0]?.code, 'type_mismatch', op);
      assert.equal(S({ [op]: [1.21, { var: 'p' }] }).errors[0]?.code, 'type_mismatch', op);
      assert.equal(S({ [op]: [1.21, 1.5] }).errors[0]?.code, 'invalid_argument', op);
      assert.equal(S({ [op]: [1.25, 1] }).errors.length, 0, op);
    }
    assert.equal(L({ round: [1.25, 'a'] }).value, 1);
  });
  test('substr start and length must be numbers in strict mode', () => {
    assert.equal(S({ substr: ['abc', 'x'] }).errors[0]?.code, 'type_mismatch');
    assert.equal(S({ substr: ['abc', 1, 'x'] }).errors[0]?.code, 'type_mismatch');
    assert.equal(S({ substr: ['abc', 1, 1] }).value, 'b');
    assert.equal(L({ substr: ['abc', 'x'] }).value, 'abc');
  });
});

describe('[rules] review: strict inputs', () => {
  test('a nested path into a missing input with a default reads the default', () => {
    const inputs = { trip: { type: { record: { km: 'number' } }, required: true, default: { km: 5 } } } as never;
    assert.equal(S({ var: 'trip.km' }, {}, { inputs }).value, 5);
    assert.equal(S({ var: 'trip.km' }, { trip: null }, { inputs }).value, 5);
    assert.equal(S({ var: 'trip.km' }, { trip: { km: 2 } }, { inputs }).value, 2);
  });
  test('as_of with no evaluation date is missing_input in strict mode; `$.as_of` is the same input', () => {
    assert.equal(S({ var: 'as_of' }).errors[0]?.code, 'missing_input');
    assert.equal(S({ var: '$.as_of' }, {}, { asOf: '2026-10-02' }).value, '2026-10-02');
    assert.equal(S({ var: ['as_of', '2026-01-01'] }).value, '2026-01-01');
    assert.equal(L({ var: 'as_of' }).errors.length, 0);
  });
});

describe('[rules] review: local_date stays within 0001..9999', () => {
  test('a local date past 9999 or before 0001 is refused, never printed with five digits or as 1 BC', () => {
    assert.throws(() => localDate('9999-12-31T23:00:00Z', 'Asia/Kolkata'), DateArgError);
    assert.throws(() => localDate('0001-01-01T00:00:00Z', 'America/New_York'), DateArgError);
    assert.equal(localDate('0001-01-01T05:00:00Z', 'America/New_York'), '0001-01-01');
    assert.equal(localDate('9999-12-31T18:29:59Z', 'Asia/Kolkata'), '9999-12-31');
  });
  test('zones with half and quarter hour offsets, and a DST zone around the change', () => {
    assert.equal(localDate('2026-09-10T18:29:59Z', 'Asia/Kolkata'), '2026-09-10');
    assert.equal(localDate('2026-09-10T18:30:00Z', 'Asia/Kolkata'), '2026-09-11');
    assert.equal(localDate('2026-09-10T18:14:59Z', 'Asia/Kathmandu'), '2026-09-10');
    assert.equal(localDate('2026-09-10T18:15:00Z', 'Asia/Kathmandu'), '2026-09-11');
    assert.equal(localDate('2026-09-10T09:59:59Z', 'Pacific/Kiritimati'), '2026-09-10');
    assert.equal(localDate('2026-09-10T10:00:00Z', 'Pacific/Kiritimati'), '2026-09-11');
    assert.equal(localDate('2026-03-08T04:59:59Z', 'America/New_York'), '2026-03-07');
    assert.equal(localDate('2026-03-08T05:00:00Z', 'America/New_York'), '2026-03-08');
    assert.equal(localDate('2026-11-01T04:30:00Z', 'America/New_York'), '2026-11-01');
    assert.equal(localDate('1850-01-01T18:00:00Z', 'Asia/Kolkata'), '1850-01-01');
    assert.equal(localDate('1850-01-01T18:07:00Z', 'Asia/Kolkata'), '1850-01-02');
  });
});

describe('[rules] review: error paths are JSON pointers', () => {
  test('"/" and "~" in operator names are escaped; a single non-list argument has no index', () => {
    assert.equal(S({ '+': [{ '/': [1, 0] }, 1] }).errors[0].path, '/+/0');
    assert.equal(S({ '+': [{ '/': [{ '/': [1, 0] }, 1] }, 1] }).errors[0].path, '/+/0/~1/0');
    assert.equal(S({ '!': { '/': [1, 0] } }).errors[0].path, '/!');
    assert.equal(S({ '-': { var: 'km' } }, {}, { inputs: { km: { type: 'number', required: true } } }).errors[0].path, '/-');
  });
});

describe('[rules] review: missing_some counts like the Inflow filter today', () => {
  test('an empty need count is 0 (Number(null) in the Inflow missing_some)', () => {
    assert.deepEqual(L({ missing_some: [null, ['a']] }).value, []);
    assert.deepEqual(L({ missing_some: ['', ['a']] }).value, []);
    assert.deepEqual(L({ missing_some: ['x', ['a']] }).value, ['a']);
  });
});
