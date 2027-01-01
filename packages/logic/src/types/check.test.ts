import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { columnRuleType, inferType, isAssignableType } from './check.ts';

describe('[rules] type checker', () => {
  const env = { inputs: { km: 'number', amount: 'currency', day: 'date' }, params: { rate: { type: 'currency', value: 5 } } } as const;
  const t = (e: unknown) => inferType(e, env as any);
  test('number × currency is currency; currency × currency is an error', () => {
    assert.equal(t({ '*': [{ var: 'km' }, { param: 'rate' }] }).type, 'currency');
    assert.equal(t({ '*': [{ var: 'amount' }, { param: 'rate' }] }).problems[0].code, 'type_mismatch');
  });
  test('division rules', () => {
    assert.equal(t({ '/': [{ var: 'amount' }, { var: 'km' }] }).type, 'currency');
    assert.equal(t({ '/': [{ var: 'amount' }, { param: 'rate' }] }).type, 'number');
  });
  test('if branches share a type; dates use date operators', () => {
    assert.equal(t({ if: [true, { var: 'km' }, 'x'] }).problems.length, 1);
    assert.equal(t({ '+': [{ var: 'day' }, 1] }).problems.length, 1);
    assert.equal(t({ add_days: [{ var: 'day' }, 1] }).type, 'date');
  });
  test('a bare number literal adopts the other operand kind; typed kinds still clash', () => {
    assert.equal(t({ '-': [0, { var: 'amount' }] }).type, 'currency');
    assert.equal(t({ max: [{ var: 'amount' }, 0] }).type, 'currency');
    assert.equal(t({ if: [true, { var: 'amount' }, 0] }).problems.length, 0);
    assert.equal(t({ '+': [{ var: 'amount' }, { var: 'km' }] }).problems[0].code, 'type_mismatch');
    assert.equal(t({ '+': [{ var: 'day' }, 1] }).problems.length, 1);
  });
  test('updated_at is a datetime like created_at', () => {
    assert.equal(columnRuleType('updated_at' as any), 'datetime');
    assert.equal(columnRuleType('created_at' as any), 'datetime');
  });
  test('legacy any env never complains', () => assert.equal(inferType({ '+': [{ var: 'x' }, 'y'] }, { inputs: {}, params: {} } as any).problems.length, 0));

  test('adoption is only for literals, and more shapes', () => {
    assert.equal(t({ '+': [{ var: 'amount' }, 5] }).type, 'currency');
    assert.equal(t({ '+': [{ var: 'amount' }, { '+': [1, 2] }] }).problems.length, 1, 'a computed number is not a bare literal');
    assert.equal(t({ '+': [{ var: 'amount' }, { param: 'rate' }] }).type, 'currency');
  });
  test('problems carry a JSON pointer path and level error', () => {
    const p = t({ '+': [1, { '*': [{ var: 'amount' }, { param: 'rate' }] }] }).problems[0];
    assert.equal(p.level, 'error');
    assert.equal(p.path, '/+/1');
  });
  test('comparisons need the same kind', () => {
    assert.equal(t({ '>': [{ var: 'amount' }, 0] }).problems.length, 0);
    assert.equal(t({ '>': [{ var: 'amount' }, { var: 'km' }] }).problems[0].code, 'type_mismatch');
    assert.equal(t({ '>': [{ var: 'km' }, 3] }).type, 'boolean');
  });
  test('assignability and column types', () => {
    assert.equal(isAssignableType('any', 'currency'), true);
    assert.equal(isAssignableType('currency', 'any'), true);
    assert.equal(isAssignableType('number', 'currency'), false);
    assert.equal(isAssignableType('currency', 'number'), false);
    assert.equal(isAssignableType({ list: 'text' }, { list: 'text' }), true);
    assert.equal(isAssignableType({ list: 'text' }, { list: 'number' }), false);
    assert.equal(columnRuleType('currency'), 'currency');
    assert.equal(columnRuleType('autonumber' as any), 'number'); // the plan's spelling too
    assert.equal(columnRuleType('auto_number'), 'number');
    assert.equal(columnRuleType('checkbox'), 'boolean');
    assert.equal(columnRuleType('created_at'), 'datetime');
    assert.deepEqual(columnRuleType('multi_select'), { list: 'text' });
    assert.equal(columnRuleType('single_select'), 'text');
    assert.equal(columnRuleType('email'), 'text');
    assert.equal(columnRuleType('member'), 'any');
  });
  test('list operators scope var to the element', () => {
    const e = { inputs: { lines: { list: { record: { qty: 'number', price: 'currency' } } } }, params: {} } as any;
    assert.equal(inferType({ sum: [{ var: 'lines' }, { '*': [{ var: 'qty' }, { var: 'price' }] }] }, e).type, 'currency');
    assert.equal(inferType({ sum: [{ var: 'lines' }, { '*': [{ var: 'price' }, { var: 'price' }] }] }, e).problems.length, 1);
  });
});

describe('[rules] type checker under review (money laws)', () => {
  const env = {
    inputs: { km: 'number', amount: 'currency', fee: 'currency', day: 'date', at: 'datetime', name: 'text', blob: 'any', lines: { list: 'currency' }, nums: { list: 'number' } },
    params: { rate: { type: 'currency', value: 5 }, n: 'number' },
  } as const;
  const t = (e: unknown) => inferType(e, env as any);
  const errs = (e: unknown) => t(e).problems.length;

  test('an untyped operand does not hide a clash between two typed ones', () => {
    assert.equal(errs({ '+': [{ var: 'blob' }, { var: 'amount' }, { var: 'km' }] }), 1);
    assert.equal(errs({ '+': [{ var: 'undeclared' }, { var: 'amount' }, { param: 'n' }] }), 1);
    assert.equal(errs({ max: [{ var: 'amount' }, { var: 'blob' }, { var: 'km' }] }), 1);
    assert.equal(errs({ if: [{ var: 'blob' }, { var: 'amount' }, { var: 'blob' }, { var: 'km' }] }), 1);
    assert.equal(errs({ coalesce: [{ var: 'blob' }, { var: 'amount' }, { var: 'km' }] }), 1);
    assert.equal(errs({ '==': [{ var: 'blob' }, { var: 'amount' }, { var: 'km' }] }), 1);
    assert.equal(errs({ '*': [{ var: 'blob' }, { var: 'amount' }, { var: 'fee' }] }), 1, 'currency × currency');
    // an untyped operand next to typed ones that agree, or next to literals only, is still fine
    assert.equal(errs({ '+': [{ var: 'blob' }, { var: 'amount' }, { var: 'fee' }, 5] }), 0);
    assert.equal(errs({ '+': [{ var: 'blob' }, 'x'] }), 0);
    assert.equal(errs({ '*': [{ var: 'blob' }, { var: 'amount' }, 2] }), 0);
  });

  test('a bare literal is a JSON number (the text -5 is one); a computed constant is not', () => {
    assert.equal(t({ '+': [{ var: 'amount' }, -5] }).type, 'currency');
    assert.equal(t({ '-': [0, { var: 'amount' }] }).type, 'currency');
    assert.equal(t({ '*': [{ var: 'amount' }, 0.18] }).type, 'currency');
    assert.equal(errs({ '+': [{ var: 'amount' }, { '+': [1, 2] }] }), 1);
    assert.equal(errs({ '+': [{ var: 'amount' }, { '-': [5] }] }), 1);
    assert.equal(errs({ '+': [{ var: 'amount' }, { if: [{ var: 'blob' }, 50, 0] }] }), 1);
    assert.equal(errs({ '+': [{ var: 'amount' }, { param: 'n' }] }), 1, 'a number param never adopts');
    assert.equal(t({ if: [true, { var: 'amount' }, 0] }).type, 'currency');
    assert.equal(t({ if: [true, 0, { var: 'amount' }] }).type, 'currency');
    assert.equal(t({ max: [0, { var: 'amount' }, 1] }).type, 'currency');
    assert.equal(t({ min: [{ var: 'amount' }, 0] }).type, 'currency');
    assert.equal(t({ coalesce: [{ var: 'amount' }, 0] }).type, 'currency');
    assert.equal(t({ round: [{ '*': [{ var: 'amount' }, 1.5] }, 2] }).type, 'currency');
    assert.equal(t({ '%': [{ var: 'amount' }, 2] }).type, 'currency');
    assert.equal(errs({ '%': [{ var: 'amount' }, { var: 'km' }] }), 1);
  });

  test('× and ÷ follow the table', () => {
    assert.equal(t({ '*': [{ var: 'km' }, { var: 'amount' }] }).type, 'currency');
    assert.equal(t({ '*': [2, 3] }).type, 'number');
    assert.equal(errs({ '*': [{ var: 'amount' }, { var: 'fee' }] }), 1);
    assert.equal(t({ '/': [{ var: 'amount' }, { var: 'fee' }] }).type, 'number');
    assert.equal(t({ '/': [{ var: 'amount' }, 4] }).type, 'currency');
    assert.equal(errs({ '/': [{ var: 'km' }, { var: 'amount' }] }), 1);
    assert.equal(errs({ '/': [100, { var: 'amount' }] }), 1, 'a literal never becomes currency as a divisor');
  });

  test('dates: arithmetic is refused; a text literal stands for a date only when it is one', () => {
    assert.equal(errs({ '-': [{ var: 'day' }, { var: 'day' }] }), 1);
    assert.equal(errs({ '+': [{ var: 'at' }, 60] }), 1);
    assert.equal(errs({ '>=': [{ var: 'day' }, '2026-04-01'] }), 0);
    assert.equal(errs({ '<': ['2026-04-01', { var: 'day' }] }), 0);
    assert.equal(errs({ '<': [{ var: 'at' }, '2026-04-01T10:00:00Z'] }), 0);
    assert.equal(errs({ '>=': [{ var: 'day' }, 'soon'] }), 1);
    assert.equal(errs({ '>=': [{ var: 'day' }, '2026-02-30'] }), 1);
    assert.equal(errs({ '>=': [{ var: 'day' }, '2026-04-01T10:00:00Z'] }), 1, 'a datetime text is not a date');
    assert.equal(errs({ '<': [{ var: 'day' }, { var: 'at' }] }), 1);
    assert.equal(errs({ add_days: ['not a date', 1] }), 1);
    assert.equal(t({ add_days: ['2026-04-01', 1] }).type, 'date');
    assert.equal(errs({ add_days: [{ var: 'day' }, { var: 'amount' }] }), 1);
  });

  test('reduce: a literal start adopts the element kind; the step must keep the accumulator kind', () => {
    const sumLines = { reduce: [{ var: 'lines' }, { '+': [{ var: 'current' }, { var: 'accumulator' }] }, 0] };
    assert.deepEqual(t(sumLines).problems, []);
    assert.equal(t(sumLines).type, 'currency');
    assert.equal(t({ reduce: [{ var: 'nums' }, { '+': [{ var: 'current' }, { var: 'accumulator' }] }, 0] }).type, 'number');
    assert.equal(errs({ '+': [{ var: 'km' }, sumLines] }), 1, 'the currency total does not mix with a number');
    assert.equal(errs({ reduce: [{ var: 'nums' }, { cat: [{ var: 'accumulator' }, 'x'] }, 0] }), 1, 'the step changes the kind');
    assert.equal(errs({ reduce: [{ var: 'lines' }, { '+': [{ var: 'current' }, { var: 'accumulator' }] }, { param: 'n' }] }), 1, 'a number param start stays a number');
  });

  test('a var default and a literal record are data, not expressions', () => {
    // The evaluator returns the default raw, so an operator inside it is never run: it is a record, not a sum.
    const p = t({ var: ['amount', { '+': [{ var: 'km' }, { var: 'amount' }] }] }).problems;
    assert.deepEqual(p.map((x) => [x.path, x.message]), [['/var/1', 'The default is record but the value is currency.']]);
    assert.equal(errs({ var: ['amount', 'none'] }), 1, 'a text default for a currency input');
    assert.equal(t({ var: ['amount', 0] }).type, 'currency');
    assert.deepEqual(t({ a: { '+': [{ var: 'km' }, { var: 'amount' }] }, b: 1 }).problems, []);
    assert.deepEqual(t({ a: 'x', b: 1 }).type, { record: { a: 'text', b: 'number' } });
  });

  test('a legacy expression over untyped data still has no problems', () => {
    const legacy = { inputs: {}, params: {} } as any;
    for (const e of [
      { '+': [{ var: 'x' }, 'y'] },
      { '==': [{ var: 'status' }, 'open'] },
      { and: [{ '>': [{ var: 'age' }, 18] }, { in: [{ var: 'c' }, ['a', 'b']] }] },
      { '+': [{ var: 'a' }, { length: { var: 'b' } }, '1'] },
      { if: [{ var: 'a' }, { var: 'b' }, 0] },
      { '<': [{ var: 'd' }, '2026-01-01'] },
      { '*': [{ var: 'p' }, { var: 'q' }, { var: 'r' }] },
    ]) assert.deepEqual(inferType(e, legacy).problems, [], JSON.stringify(e));
  });
});
