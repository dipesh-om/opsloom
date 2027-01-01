import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, LOGIC_OPERATORS_V2 } from './evaluate.ts';

describe('[rules] inflow operators', () => {
  const L = (e: unknown, d: unknown = {}) => evaluate(e, d, { mode: 'legacy' }).value;
  test('missing and missing_some', () => {
    assert.deepEqual(L({ missing: ['a', 'b'] }, { a: 1 }), ['b']);
    assert.deepEqual(L({ missing: [['a', 'b']] }, { a: 1, b: '' }), ['b']);
    assert.deepEqual(L({ missing: 'a' }, {}), ['a']);
    assert.deepEqual(L({ missing_some: [1, ['a', 'b']] }, { a: 1 }), []);
    assert.deepEqual(L({ missing_some: [2, ['a', 'b', 'c']] }, { a: 1 }), ['b', 'c']);
  });
  test('list operators', () => {
    assert.deepEqual(L({ filter: [{ var: 'xs' }, { '>': [{ var: '' }, 1] }] }, { xs: [1, 2, 3] }), [2, 3]);
    assert.equal(L({ reduce: [{ var: 'xs' }, { '+': [{ var: 'current' }, { var: 'accumulator' }] }, 0] }, { xs: [0.1, 0.2] }), 0.3);
    assert.equal(L({ some: [[1, 2], { '>': [{ var: '' }, 1] }] }), true);
    assert.deepEqual(L({ merge: [[1], 2, [3]] }), [1, 2, 3]);
    assert.equal(L({ '?:': [false, 1, 2] }), 2);
  });
  test('map binds the element as the root; paths are own-property paths', () => {
    assert.deepEqual(L({ map: [{ var: 'xs' }, { '*': [{ var: 'p' }, 2] }] }, { xs: [{ p: 1 }, { p: 2.5 }] }), [2, 5]);
    assert.deepEqual(L({ map: [{ var: 'xs' }, { var: 'constructor' }] }, { xs: [{}] }), [null]);
  });
  test('json-logic-js edge semantics: non-lists, empty lists, reduce without an initial value', () => {
    assert.deepEqual(L({ filter: [1, true] }), []);
    assert.deepEqual(L({ map: [null, 1] }), []);
    assert.equal(L({ reduce: [5, 1, 'init'] }), 'init');
    assert.equal(L({ reduce: [[1, 2], { var: 'current' }] }), 2);
    assert.equal(L({ all: [[], true] }), false);
    assert.equal(L({ all: [[1, 2], { '>': [{ var: '' }, 0] }] }), true);
    assert.equal(L({ all: [[1, 0], { var: '' }] }), false);
    assert.equal(L({ none: [[1, 2], { '>': [{ var: '' }, 5] }] }), true);
    assert.equal(L({ none: [[], true] }), true);
    assert.equal(L({ some: [[], true] }), false);
    assert.deepEqual(L({ merge: [] }), []);
    assert.deepEqual(L({ merge: [[1, [2]], [[3]]] }), [1, [2], [3]]);
  });
  test('the allowlist grew by the ten inflow operators', () => {
    for (const op of ['missing', 'missing_some', '?:', 'filter', 'map', 'reduce', 'all', 'none', 'some', 'merge']) {
      assert.ok(LOGIC_OPERATORS_V2.includes(op), op);
    }
  });
  test('the list operators are exact in strict mode too', () => {
    const r = evaluate({ reduce: [[0.1, 0.2, 0.3], { '+': [{ var: 'current' }, { var: 'accumulator' }] }, 0] }, {}, { mode: 'strict' });
    assert.equal(r.value, 0.6);
  });
});
