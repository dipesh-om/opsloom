// Track R: exact assertions for the inflow operators: a failing argument stops the operator (and nothing else runs),
// the empty cases of `missing` / `missing_some`, and the operation count of the list operators.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from './evaluate.ts';

const fail = { '/': [1, 0] }; // a division by zero: an error, so the node is POISON
const strict = (expr: unknown, data: unknown = {}, extra: Record<string, unknown> = {}) => evaluate(expr, data, { mode: 'strict', ...extra });
const legacy = (expr: unknown, data: unknown = {}) => evaluate(expr, data, { mode: 'legacy' }).value;
/** The one error of a failed rule: nothing after the failing node may have run (a second error would show it). */
const onlyDivZero = (r: ReturnType<typeof evaluate>) => {
  assert.equal(r.value, null);
  assert.deepEqual(r.errors.map((e) => e.code), ['division_by_zero']);
};
const ops = (expr: unknown) => {
  const shared = { ops: 0, tally: { nodes: 0, spent: 0 }, weigh: () => 1 };
  evaluate(expr, {}, { mode: 'legacy', shared });
  return shared.ops;
};

describe('[rules] inflow: a failing argument or element is the result, nothing is salvaged', () => {
  test('missing, missing_some and merge', () => {
    onlyDivZero(strict({ missing: [fail] }));
    onlyDivZero(strict({ missing_some: [fail, ['a']] }));
    onlyDivZero(strict({ missing_some: [1, [fail]] }));
    onlyDivZero(strict({ merge: [fail, [1]] }));
    onlyDivZero(strict({ merge: [[1], fail] }));
  });

  test('a failing list', () => {
    for (const op of ['filter', 'map', 'all', 'some', 'none']) onlyDivZero(strict({ [op]: [fail, true] }));
    onlyDivZero(strict({ reduce: [fail, 1, 0] }));
  });

  test('a failing element rule stops at the first element, for every list operator', () => {
    for (const op of ['filter', 'map', 'all', 'some', 'none']) onlyDivZero(strict({ [op]: [[1, 2], fail] }));
    onlyDivZero(strict({ reduce: [[1, 2], fail, 0] }));
  });

  test('a failing initial value of reduce', () => {
    onlyDivZero(strict({ reduce: [[1, 2], { var: 'current' }, fail] }));
  });

  test('reduce: a failing step is not forgotten by a later one that succeeds', () => {
    // step 1 divides by zero; step 2 would be 1 / (2 - 1) = 1
    onlyDivZero(strict({ reduce: [[1, 2], { '/': [1, { '-': [{ var: 'current' }, 1] }] }, 0] }));
  });

  test('all stops at the first falsy element: later elements are not evaluated', () => {
    const r = strict({ all: [[0, 'x'], { '*': [{ var: '' }, 1] }] }); // 'x' * 1 would be a type error
    assert.equal(r.value, false);
    assert.deepEqual(r.errors, []);
    assert.equal(strict({ all: [[1, 'x'], { '*': [{ var: '' }, 1] }] }).errors[0].code, 'type_mismatch');
  });

  test('the results of the operators on healthy input stay as they are', () => {
    assert.equal(strict({ all: [[1, 2], { var: '' }] }).value, true);
    assert.equal(strict({ some: [[0, 2], { var: '' }] }).value, true);
    assert.equal(strict({ none: [[0, 0], { var: '' }] }).value, true);
    assert.deepEqual(strict({ filter: [[0, 2, 3], { var: '' }] }).value, [2, 3]);
    assert.deepEqual(strict({ map: [[1, 2], { '*': [{ var: '' }, 2] }] }).value, [2, 4]);
    assert.equal(strict({ reduce: [[1, 2, 3], { '+': [{ var: 'current' }, { var: 'accumulator' }] }, 10] }).value, 16);
  });
});

describe('[rules] inflow: missing and missing_some', () => {
  test('a null or undefined key reads the whole data, which is not empty', () => {
    assert.deepEqual(legacy({ missing: [null] }, {}), []);
    assert.deepEqual(legacy({ missing: { var: 'ks' } }, { ks: [undefined] }), []);
    assert.deepEqual(legacy({ missing: { var: 'ks' } }, { ks: [null, 'a'] }), ['a']);
    // and a key that is the text "null" or "undefined" is that property
    assert.deepEqual(legacy({ missing: ['null'] }, {}), ['null']);
    assert.deepEqual(legacy({ missing: ['undefined'] }, { undefined: 1 }), []);
  });

  test('missing_some: an empty need counts as 0', () => {
    for (const need of [null, '', '  ', '\t']) assert.deepEqual(legacy({ missing_some: [need, ['a']] }, {}), [], JSON.stringify(need));
    assert.deepEqual(legacy({ missing_some: { var: 'args' } }, { args: [undefined, ['a']] }), []);
    assert.deepEqual(legacy({ missing_some: [{ var: 'n' }, ['a']] }, { n: undefined }), []);
    // a need that is not a number at all is not met
    assert.deepEqual(legacy({ missing_some: ['x', ['a']] }, {}), ['a']);
  });

  test('missing_some: keys that are not a list are none, so a need of 1 is not met and nothing is listed', () => {
    assert.deepEqual(legacy({ missing_some: [1, 'a'] }, {}), []);
    assert.deepEqual(legacy({ missing_some: [1, null] }, { a: 1 }), []);
  });

  test('missing_some: the need is met by the keys that are present', () => {
    assert.deepEqual(legacy({ missing_some: [1, ['a', 'b']] }, { b: 1 }), []);
    assert.deepEqual(legacy({ missing_some: [2, ['a', 'b']] }, { b: 1 }), ['a']);
    assert.deepEqual(legacy({ missing_some: [0, ['a', 'b']] }, {}), []);
  });
});

describe('[rules] inflow: list operators count their work', () => {
  test('reduce ticks once per element, with the operator and the rule evaluations', () => {
    assert.equal(ops({ reduce: [[1, 2, 3], { var: 'current' }, 0] }), 1 + 3 + 3);
    assert.equal(ops({ reduce: [[], { var: 'current' }, 0] }), 1);
    assert.equal(ops({ reduce: [5, { var: 'current' }, 0] }), 1);
  });

  test('merge ticks once per item copied (once for a part that is not a list)', () => {
    assert.equal(ops({ merge: [[1, 2], [3]] }), 1 + 2 + 1);
    assert.equal(ops({ merge: [1, [2, 3], 4] }), 1 + 1 + 2 + 1);
    assert.equal(ops({ merge: [] }), 1);
  });

  test('map ticks once per element', () => {
    assert.equal(ops({ map: [[1, 2], { var: '' }] }), 1 + 2 + 2);
  });

  test('inside a list operator a declared input is not looked up (the element is the data root)', () => {
    const inputs = { x: { required: true } };
    for (const expr of [{ reduce: [[1], { var: 'x' }, 0] }, { map: [[1], { var: 'x' }] }, { filter: [[1], { var: 'x' }] }]) {
      const r = strict(expr, {}, { inputs });
      assert.deepEqual(r.errors, [], JSON.stringify(expr));
    }
    assert.equal(strict({ var: 'x' }, {}, { inputs }).errors[0].code, 'missing_input');
  });
});
