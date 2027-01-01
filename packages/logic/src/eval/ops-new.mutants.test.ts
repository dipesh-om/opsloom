// Track R: exact assertions for the v2 operators: error messages and paths, the failing-operand cases, the operation
// counts, and the "element is the data root" scoping of the list operators.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from './evaluate.ts';

const fail = { '/': [1, 0] };
const strict = (expr: unknown, data: unknown = {}, extra: Record<string, unknown> = {}) => evaluate(expr, data, { mode: 'strict', ...extra });
const legacy = (expr: unknown, data: unknown = {}, extra: Record<string, unknown> = {}) => evaluate(expr, data, { mode: 'legacy', ...extra });
const errs = (r: ReturnType<typeof evaluate>) => r.errors.map((e) => `${e.code} ${e.path} ${e.message}`);
const onlyDivZero = (expr: unknown) => {
  const r = strict(expr);
  assert.equal(r.value, null, JSON.stringify(expr));
  assert.deepEqual(r.errors.map((e) => e.code), ['division_by_zero'], JSON.stringify(expr));
};
const ops = (expr: unknown, data: unknown = {}) => {
  const shared = { ops: 0, tally: { nodes: 0, spent: 0 }, weigh: () => 1 };
  evaluate(expr, data, { mode: 'legacy', shared });
  return shared.ops;
};

describe('[rules] new operators: errors are exact', () => {
  test('param: an unknown name, a name that is not a text, no params at all', () => {
    assert.deepEqual(errs(strict({ param: 'x' }, {}, { params: { y: 1 } })), ['invalid_argument  Unknown param "x".']);
    assert.deepEqual(errs(strict({ param: 'x' })), ['invalid_argument  Unknown param "x".']);
    assert.deepEqual(errs(strict({ param: 5 }, {}, { params: { 5: 1 } })), ['invalid_argument  Unknown param "".']);
    assert.deepEqual(errs(strict({ param: [null] }, {}, { params: { y: 1 } })), ['invalid_argument  Unknown param "".']);
    assert.equal(strict({ param: 'y' }, {}, { params: { y: 1 } }).value, 1);
    assert.equal(strict({ param: 'y' }, {}, { params: { y: 0 } }).value, 0);
    onlyDivZero({ param: fail });
  });

  test('a wrong operand type names the operator and what it needs (strict), and is empty in legacy mode', () => {
    const cases: [unknown, string][] = [
      [{ sum: [5] }, 'invalid sum needs a list.'],
      [{ count: [5] }, 'invalid count needs a list.'],
      [{ lower: [5] }, 'invalid lower needs a text.'],
      [{ upper: [5] }, 'invalid upper needs a text.'],
      [{ trim: [null] }, 'invalid trim needs a text.'],
      [{ add_days: [5, 1] }, 'invalid add_days needs a date or text.'],
      [{ days_between: ['2026-10-01', 5] }, 'invalid days_between needs a date or text.'],
      [{ day_of_week: [5] }, 'invalid day_of_week needs a date or text.'],
    ];
    for (const [expr, text] of cases) {
      const op = Object.keys(expr as object)[0];
      const r = strict(expr);
      assert.deepEqual(errs(r), [`type_mismatch  ${text.replace('invalid ', '')}`], op);
      assert.equal(r.value, null);
    }
    assert.equal(legacy({ lower: [5] }).value, null);
    assert.equal(legacy({ add_days: [5, 1] }).value, null);
    assert.equal(legacy({ sum: [5] }).value, null);
    assert.equal(legacy({ count: [5] }).value, 0);
  });

  test('date operators: a bad date, zone or count is invalid_argument with the operator in front', () => {
    const r = strict({ day_of_week: ['nope'] });
    assert.equal(r.value, null);
    assert.equal(r.errors.length, 1);
    assert.equal(r.errors[0].code, 'invalid_argument');
    assert.equal(r.errors[0].path, '');
    assert.match(r.errors[0].message, /^day_of_week: .+\.$/);
    const z = strict({ local_date: ['2026-10-01T00:00:00Z', 'Not/AZone'] });
    assert.equal(z.errors[0].code, 'invalid_argument');
    assert.match(z.errors[0].message, /^local_date: .+\.$/);
    const n = strict({ add_days: ['2026-10-01', 1.5] });
    assert.equal(n.errors[0].code, 'invalid_argument');
    assert.match(n.errors[0].message, /^add_days: .+\.$/);
  });

  test('a number operand of a date operator that is not a number is a type error at its own pointer', () => {
    const r = strict({ add_days: ['2026-10-01', 'x'] });
    assert.deepEqual(errs(r), ['type_mismatch /add_days/1 Expected a number, got string.']);
    assert.equal(r.value, null);
    assert.equal(legacy({ add_days: ['2026-10-01', 'x'] }).errors.length, 0);
  });
});

describe('[rules] new operators: a failing operand is the result, nothing runs on it', () => {
  test('lists', () => {
    for (const op of ['find', 'sum', 'count']) {
      onlyDivZero({ [op]: [fail, true] });
      onlyDivZero({ [op]: [[1, 2], fail] });
    }
    onlyDivZero({ sum: [[fail]] });
  });

  test('values', () => {
    onlyDivZero({ abs: [fail] });
    for (const op of ['floor', 'ceil']) {
      onlyDivZero({ [op]: [fail] });
      onlyDivZero({ [op]: [1.5, fail] });
    }
    for (const op of ['lower', 'upper', 'trim']) onlyDivZero({ [op]: [fail] });
    for (const e of [{ day_of_week: [fail] }, { add_days: [fail, 1] }, { add_days: ['2026-10-01', fail] }, { days_between: [fail, '2026-10-01'] }]) onlyDivZero(e);
  });

  test('floor and ceil of something that is not a number: one type error', () => {
    for (const op of ['floor', 'ceil']) {
      const r = strict({ [op]: ['a', 1] });
      assert.deepEqual(errs(r), [`type_mismatch  Expected a number, got string.`]);
      assert.equal(r.value, null);
    }
  });

  test('find returns the element or null, and stops at the first match', () => {
    assert.equal(strict({ find: [[0, 2, 3], { var: '' }] }).value, 2);
    assert.equal(strict({ find: [[0, 0], { var: '' }] }).value, null);
    assert.equal(strict({ find: [5, true] }).value, null);
    assert.deepEqual(strict({ find: [5, true] }).errors, []);
    // 'x' * 1 would be a type error, so the search must stop at 1
    assert.equal(strict({ find: [[1, 'x'], { '*': [{ var: '' }, 1] }] }).value, 1);
  });

  test('coalesce skips null and empty text but not 0 or false', () => {
    assert.equal(legacy({ coalesce: ['', 'a'] }).value, 'a');
    assert.equal(legacy({ coalesce: ['', 0] }).value, 0);
    assert.equal(legacy({ coalesce: [null, false] }).value, false);
    assert.equal(legacy({ coalesce: ['', null] }).value, null);
    assert.equal(legacy({ coalesce: [] }).value, null);
  });
});

describe('[rules] new operators: scoping and work', () => {
  test('inside find, sum and count a declared input is not looked up (the element is the data root)', () => {
    const inputs = { x: { required: true } };
    for (const expr of [{ find: [[1], { var: 'x' }] }, { sum: [[1], { var: 'x' }] }, { count: [[1], { var: 'x' }] }]) {
      assert.deepEqual(strict(expr, {}, { inputs }).errors.map((e) => e.code).filter((c) => c === 'missing_input'), [], JSON.stringify(expr));
    }
  });

  test('operations of find, sum, count', () => {
    // find over 3 elements with a rule of 2 nodes (> and var), all falsy: 1 + 3 ticks + 3 * 2
    assert.equal(ops({ find: [[1, 2, 3], { '>': [{ var: '' }, 5] }] }), 1 + 3 + 6);
    assert.equal(ops({ sum: [[1, 2, 3], { var: '' }] }), 1 + 3 + 3);
    assert.equal(ops({ sum: [[1, 2, 3]] }), 1 + 3);
    assert.equal(ops({ count: [[1, 2, 3], { var: '' }] }), 1 + 3 + 3);
    assert.equal(ops({ count: [[1, 2, 3]] }), 1);
  });

  test('a text operator is charged one operation per 128 characters', () => {
    assert.equal(ops({ lower: ['a'.repeat(127)] }), 1);
    assert.equal(ops({ lower: ['A'.repeat(256)] }), 1 + 2);
    assert.equal(ops({ trim: [' '.repeat(384)] }), 1 + 3);
  });

  test('sum reports a bad element at the pointer of the list, or of the rule when there is one', () => {
    assert.deepEqual(errs(strict({ sum: [['a']] })), ['type_mismatch /sum/0 Expected a number, got string.']);
    assert.deepEqual(errs(strict({ sum: [[{ p: 'a', q: 1 }], { var: 'p' }] })), ['type_mismatch /sum/1 Expected a number, got string.']);
  });
});
