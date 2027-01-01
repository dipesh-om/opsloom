import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, LOGIC_OPERATORS_V2 } from './evaluate.ts';

describe('[rules] new operators', () => {
  const S = (e: unknown, d: unknown = {}, o = {}) => evaluate(e, d, { mode: 'strict', ...o }).value;
  const E = (e: unknown, d: unknown = {}, o = {}) => evaluate(e, d, { mode: 'strict', ...o }).errors;
  test('param, coalesce, abs, floor, ceil', () => {
    assert.equal(S({ '*': [{ param: 'r' }, 2] }, {}, { params: { r: 2.5 } }), 5);
    assert.equal(S({ coalesce: [null, '', 0, 1] }), 0);
    assert.equal(S({ floor: [-1.21, 1] }), -1.3);
  });
  test('find, sum, count', () => {
    const slabs = [{ min: 0, max: 25, rent: 600 }, { min: 26, max: 40, rent: 550 }];
    assert.deepEqual(S({ find: [{ var: 's' }, { '<=': [{ var: 'min' }, 30, { var: 'max' }] }] }, { s: slabs }), slabs[1]);
    assert.equal(S({ sum: [[0.1, 0.2, 0.3]] }), 0.6);
    assert.equal(S({ count: [[1, 2, 3], { '>': [{ var: '' }, 1] }] }), 2);
  });
  test('dates: business day of a 02:30 IST trip is the previous day', () =>
    assert.equal(S({ local_date: [{ add_minutes: ['2026-09-10T21:00:00Z', -240] }, 'Asia/Kolkata'] }), '2026-09-10'));
  test('week and month starts, day of week', () => {
    assert.equal(S({ week_start: ['2026-10-02'] }), '2026-09-28');
    assert.equal(S({ day_of_week: ['2026-10-02'] }), 5);
    assert.equal(S({ month_start: ['2026-10-02'] }), '2026-10-01');
    assert.equal(S({ days_between: ['2025-11-01', '2026-09-30'] }), 333);
  });
  test('as_of is readable without mapping', () => assert.equal(S({ var: 'as_of' }, {}, { asOf: '2026-10-02' }), '2026-10-02'));

  test('the allowlist holds every new operator', () => {
    for (const op of ['param', 'find', 'sum', 'count', 'coalesce', 'abs', 'floor', 'ceil', 'lower', 'upper', 'trim', 'days_between', 'add_days', 'add_minutes', 'local_date', 'day_of_week', 'week_start', 'month_start']) {
      assert.ok(LOGIC_OPERATORS_V2.includes(op), op);
    }
    assert.equal(LOGIC_OPERATORS_V2.includes('rule'), true); // Task 10 registered it
  });
  test('param: own properties only; an unknown param is invalid_argument', () => {
    assert.equal(E({ param: 'nope' }, {}, { params: {} })[0].code, 'invalid_argument');
    assert.equal(E({ param: 'toString' }, {}, { params: {} })[0].code, 'invalid_argument');
    assert.equal(E({ param: '__proto__' }, {}, { params: {} })[0].code, 'invalid_argument');
    assert.equal(E({ param: 'x' })[0].code, 'invalid_argument');
    assert.equal(S({ param: 'x' }, {}, { params: { x: { a: 1 } } }) !== null, true);
  });
  test('as_of: data wins, an unset as_of is missing_input (strict), it is not a declared-input error', () => {
    assert.equal(S({ var: 'as_of' }, { as_of: '2026-01-01' }, { asOf: '2026-10-02' }), '2026-01-01');
    assert.equal(S({ var: 'as_of' }), null);
    assert.equal(E({ var: 'as_of' })[0].code, 'missing_input');
    assert.equal(S({ var: 'as_of' }, {}, { asOf: '2026-10-02', inputs: { as_of: { type: 'date', required: true } } }), '2026-10-02');
  });
  test('between: three-operand < and <= in strict mode; legacy too (compat-notes item 10)', () => {
    assert.equal(S({ '<=': [1, 2, 3] }), true);
    assert.equal(S({ '<=': [1, 4, 3] }), false);
    assert.equal(S({ '<': [1, 1, 3] }), false);
    assert.equal(S({ '<': [1, 2, 3] }), true);
    assert.equal(E({ '<': [1, 2, 'a'] })[0].code, 'type_mismatch');
    assert.equal(evaluate({ '<=': [1, 4, 3] }, {}, { mode: 'legacy' }).value, false);
    assert.equal(evaluate({ '<': [1, 5, 3] }, {}, { mode: 'legacy' }).value, false);
    assert.equal(evaluate({ '<=': [1, 3, 3] }, {}, { mode: 'legacy' }).value, true);
  });
  test('find: none gives empty; the test sees the element as the root', () => {
    assert.equal(S({ find: [[1, 2], { '>': [{ var: '' }, 5] }] }), null);
    assert.equal(S({ find: [[1, 2, 3], { '>': [{ var: '' }, 1] }] }), 2);
    assert.equal(S({ find: [5, true] }), null);
  });
  test('sum: exact, empty is 0, with an expression, type errors by mode', () => {
    assert.equal(S({ sum: [[]] }), 0);
    assert.equal(S({ sum: [{ var: 'xs' }, { '*': [{ var: 'q' }, { var: 'p' }] }] }, { xs: [{ q: 3, p: 0.1 }, { q: 1, p: 0.2 }] }), 0.5);
    assert.equal(E({ sum: [[1, 'a']] })[0].code, 'type_mismatch');
    assert.equal(S({ sum: [[1, 'a']] }), null);
    const lr = evaluate({ sum: [[1, 'a']] }, {}, { mode: 'legacy' });
    assert.equal(lr.value, null);
    assert.equal(lr.errors.length, 0);
    assert.equal(evaluate({ sum: [[1, '2']] }, {}, { mode: 'legacy' }).value, 3);
    assert.equal(E({ sum: [5] })[0].code, 'type_mismatch');
  });
  test('count', () => {
    assert.equal(S({ count: [[1, 2, 3]] }), 3);
    assert.equal(S({ count: [[]] }), 0);
    assert.equal(evaluate({ count: [null] }, {}, { mode: 'legacy' }).value, 0);
    assert.equal(E({ count: [5] })[0].code, 'type_mismatch');
  });
  test('coalesce stops at the first non-empty argument and is lazy', () => {
    assert.equal(S({ coalesce: [null, '', { '+': [1, 2] }, { '/': [1, 0] }] }), 3);
    assert.equal(S({ coalesce: [] }), null);
    assert.equal(S({ coalesce: [null, ''] }), null);
    assert.equal(S({ coalesce: [false, 1] }), false);
  });
  test('abs, floor, ceil are exact and never negative zero', () => {
    assert.equal(S({ abs: [-0.1] }), 0.1);
    assert.equal(S({ abs: [0.3] }), 0.3);
    assert.equal(S({ floor: [2.7] }), 2);
    assert.equal(S({ ceil: [2.1] }), 3);
    assert.equal(S({ ceil: [-1.29, 1] }), -1.2);
    assert.equal(S({ floor: [1234.5678, 2] }), 1234.56);
    assert.equal(S({ ceil: [1234.5671, 2] }), 1234.57);
    assert.equal(Object.is(S({ ceil: [-0.4] }), 0), true);
    assert.equal(S({ floor: [1.5, 99] }), 1.5);
    assert.equal(E({ abs: ['x'] })[0].code, 'type_mismatch');
    assert.equal(evaluate({ abs: ['x'] }, {}, { mode: 'legacy' }).value, null);
  });
  test('lower, upper, trim: text only', () => {
    assert.equal(S({ lower: ['AbC'] }), 'abc');
    assert.equal(S({ upper: ['abc'] }), 'ABC');
    assert.equal(S({ trim: ['  a b \n'] }), 'a b');
    assert.equal(S({ upper: ['i'] }), 'I'); // locale independent: no Turkish dotless i
    assert.equal(String(S({ lower: ['İ'] })).length >= 1, true);
    assert.equal(E({ lower: [5] })[0].code, 'type_mismatch');
    assert.equal(evaluate({ trim: [5] }, {}, { mode: 'legacy' }).value, null);
    assert.equal(evaluate({ trim: [null] }, {}, { mode: 'legacy' }).value, null);
  });
  test('date operators', () => {
    assert.equal(S({ days_between: ['2026-09-30', '2025-11-01'] }), -333);
    assert.equal(S({ days_between: ['2026-02-28', '2026-03-01'] }), 1);
    assert.equal(S({ days_between: ['2024-02-28', '2024-03-01'] }), 2);
    assert.equal(S({ add_days: ['2026-02-28', 1] }), '2026-03-01');
    assert.equal(S({ add_days: ['2026-01-01', -1] }), '2025-12-31');
    assert.equal(S({ add_minutes: ['2026-09-10T23:30:00Z', 45] }), '2026-09-11T00:15:00Z');
    assert.equal(S({ add_minutes: ['2026-09-10T23:30:00+05:30', 0] }), '2026-09-10T18:00:00Z');
    assert.equal(S({ local_date: ['2026-09-10T20:00:00Z', 'Asia/Kolkata'] }), '2026-09-11');
    assert.equal(S({ local_date: ['2026-09-10T20:00:00Z', 'UTC'] }), '2026-09-10');
    assert.equal(S({ day_of_week: ['2026-10-04'] }), 7);
    assert.equal(S({ day_of_week: ['2026-09-28'] }), 1);
    assert.equal(S({ week_start: ['2026-09-28'] }), '2026-09-28');
    assert.equal(S({ week_start: ['2026-10-04'] }), '2026-09-28');
    assert.equal(S({ month_start: ['2026-12-31'] }), '2026-12-01');
  });
  test('date errors: bad zone, bad text, non-integer day count', () => {
    assert.equal(E({ local_date: ['2026-09-10T20:00:00Z', 'Mars/Base'] })[0].code, 'invalid_argument');
    assert.equal(E({ add_days: ['2026-13-01', 1] })[0].code, 'invalid_argument');
    assert.equal(E({ add_days: ['2026-02-30', 1] })[0].code, 'invalid_argument');
    assert.equal(E({ add_days: ['not a date', 1] })[0].code, 'invalid_argument');
    assert.equal(E({ add_days: ['2026-01-01', 1.5] })[0].code, 'invalid_argument');
    assert.equal(E({ add_minutes: ['2026-01-01', 5] })[0].code, 'invalid_argument');
    assert.equal(E({ day_of_week: [5] })[0].code, 'type_mismatch');
    assert.equal(S({ add_days: ['2026-01-01', 1e12] }), null);
    assert.equal(E({ add_days: ['2026-01-01', 1e12] })[0].code, 'invalid_argument');
  });
  test('no clock: nothing reads Date.now', () => {
    const realNow = Date.now;
    Date.now = () => { throw new Error('clock read'); };
    try { assert.equal(S({ add_days: ['2026-01-01', 1] }), '2026-01-02'); } finally { Date.now = realNow; }
  });
});
