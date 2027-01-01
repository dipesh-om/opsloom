import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, LOGIC_OPERATORS_V2, resolvePath, resolveLegacyPath } from './evaluate.ts';

describe('[rules] evaluator core', () => {
  const L = (e: unknown, d: unknown = {}) => evaluate(e, d, { mode: 'legacy' }).value;
  test('literals, arrays and var', () => {
    assert.deepEqual(L([1, { var: 'a' }], { a: 2 }), [1, 2]);
    assert.equal(L({ var: 'a.-1' }, { a: [1, 2, 3] }), 3);
    assert.equal(L({ var: 'a.__proto__' }, { a: {} }), null);
    assert.equal(L({ var: 'a.constructor' }, { a: {} }), null);
  });
  test('0.1 + 0.2 is 0.3 (the one intended change)', () => assert.equal(L({ '+': [0.1, 0.2] }), 0.3));
  test('legacy forgives: non-number operand and x / 0 give empty', () => {
    assert.equal(L({ '+': [1, 'x'] }), null);
    assert.equal(L({ '/': [1, 0] }), null);
    assert.equal(L({ '>': [null, 0] }), false);
  });
  test('unknown operators are errors, never evaluated', () => {
    const r = evaluate({ eval: ['1'] }, {}, { mode: 'legacy' });
    assert.equal(r.value, null);
    assert.equal(r.errors[0].code, 'invalid_argument');
    assert.equal(r.errors[0].message, 'Unsupported rule operator "eval".');
  });
  test('operator names are never looked up on a prototype', () => {
    for (const op of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf']) {
      const r = evaluate({ [op]: [1] }, {}, { mode: 'legacy' });
      assert.equal(r.value, null, op);
      assert.equal(r.errors[0].code, 'invalid_argument', op);
    }
  });
  test('the allowlist holds the 26 forms operators', () => {
    assert.equal(LOGIC_OPERATORS_V2.length >= 26, true);
    for (const op of ['var', '==', '===', '!=', '!==', '>', '>=', '<', '<=', 'and', 'or', '!', '!!', 'in', 'if', '+', '-', '*', '/', '%', 'min', 'max', 'round', 'cat', 'substr', 'length']) {
      assert.ok(LOGIC_OPERATORS_V2.includes(op), op);
    }
  });
  test('exact arithmetic and rounding half away from zero', () => {
    assert.equal(L({ round: [{ '*': [{ '/': [10, 3] }, 3] }, 2] }), 10);
    assert.equal(L({ round: [-0.005, 2] }), -0.01);
    assert.equal(Object.is(L({ round: [-0.004, 2] }), 0), true);
    assert.equal(L({ round: [1.005, 2] }), 1.01);
    assert.equal(L({ '-': [0.3, 0.1] }), 0.2);
    assert.equal(Object.is(L({ '-': [0] }), 0), true);
    assert.equal(L({ '%': [-7, 3] }), -1);
    assert.equal(L({ '*': [{ var: 'a' }, 2] }, { a: '4' }), 8);
  });
  test('min, max, comparisons, text operators', () => {
    assert.equal(L({ min: [3, 0.5, 2] }), 0.5);
    assert.equal(L({ max: [3, '10', 2] }), 10);
    assert.equal(L({ '<': [2, '10'] }), true);
    assert.equal(L({ '==': ['10', 10] }), true);
    assert.equal(L({ '===': ['10', 10] }), true);
    assert.equal(L({ cat: ['a', 1, null, { '+': [0.1, 0.2] }] }), 'a10.3');
    assert.equal(L({ substr: ['hello', -3, -1] }), 'll');
    assert.equal(L({ length: ['héllo'] }), 5);
    assert.equal(L({ in: ['b', ['a', 'b']] }), true);
    assert.equal(L({ in: ['ell', 'hello'] }), true);
  });
  test('control flow and truthiness', () => {
    assert.equal(L({ if: [false, 1, 0, 2, 3] }), 3);
    assert.equal(L({ and: [1, 'x', 0, 5] }), 0);
    assert.equal(L({ or: [0, '', 'z'] }), 'z');
    assert.equal(L({ '!!': [{ '-': [0.1, 0.1] }] }), false);
    assert.equal(L({ '!': [[]] }), true);
  });
  test('var default is returned raw, results never carry prototype keys or Dec', () => {
    assert.equal(L({ var: ['nope', 7] }), 7);
    const out = L({ var: 'o' }, { o: { a: 1 } }) as object;
    assert.equal(Object.getPrototypeOf(out), Object.prototype);
    const lit = evaluate(JSON.parse('{"a":1,"__proto__":{"x":1},"constructor":2}'), {}, { mode: 'legacy' }).value as Record<string, unknown>;
    assert.equal(Object.getPrototypeOf(lit), Object.prototype);
    assert.equal(({} as Record<string, unknown>).x, undefined);
    assert.equal(Object.prototype.hasOwnProperty.call(lit, 'a'), true);
  });
  test('never throws; huge or deep input becomes an error', () => {
    let deep: unknown = 1;
    for (let i = 0; i < 100000; i++) deep = { '!': [deep] };
    const r = evaluate(deep, {}, { mode: 'legacy' });
    assert.equal(r.value, null);
    assert.equal(r.errors[0].code, 'limit');
    const big = evaluate({ '*': ['1e999', 1] }, {}, { mode: 'legacy' });
    assert.equal(big.value, null);
  });
});

describe('[rules] resolvePath', () => {
  test('own properties, negative and string indices, length, root', () => {
    const d = { a: [10, 20, 30], s: 'héy', o: { k: 1 } };
    assert.equal(resolvePath(d, '$'), d);
    assert.equal(resolvePath(d, ''), d);
    assert.equal(resolvePath(d, '$.a.0'), 10);
    assert.equal(resolvePath(d, 'a.-1'), 30);
    assert.equal(resolvePath(d, 'a.3'), undefined);
    assert.equal(resolvePath(d, 'a.1.5'), undefined);
    assert.equal(resolvePath(d, 's.1'), 'é');
    assert.equal(resolvePath(d, 's.-1'), 'y');
    assert.equal(resolvePath(d, 's.length'), 3);
    assert.equal(resolvePath(d, 'a.length'), 3);
    assert.equal(resolvePath(d, 'o.k'), 1);
    assert.equal(resolvePath(d, 'o.toString'), undefined);
    assert.equal(resolvePath(d, 'o.prototype'), undefined);
    assert.equal(resolvePath(JSON.parse('{"__proto__":1,"constructor":2,"prototype":3}'), '__proto__'), undefined);
    assert.equal(resolvePath(JSON.parse('{"constructor":2}'), 'constructor'), undefined);
  });
  test('legacy paths read a text\'s letters and the length of a text or list (spec §4.1), and own constructor keys', () => {
    const d = { s: 'héy', a: [10, 20, 30] };
    assert.equal(resolveLegacyPath(d, 's.1'), 'é');
    assert.equal(resolveLegacyPath(d, 's.-1'), 'y');
    assert.equal(resolveLegacyPath(d, 's.length'), 3);
    assert.equal(resolveLegacyPath(d, 'a.length'), 3);
    assert.equal(resolveLegacyPath(d, 's.9'), undefined);
    assert.equal(resolveLegacyPath(d, 'a.toString'), undefined);
    assert.equal(resolveLegacyPath(JSON.parse('{"constructor":2}'), 'constructor'), 2);
  });
});
