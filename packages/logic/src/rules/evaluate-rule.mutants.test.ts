// Mutant-killing tests for evaluate-rule.ts: coerceValue for every type (exact errors), typeIssue, shapeIssues, the input
// binding (defaults, required, reserved names, coercion), runRuleRaw/evaluateRule (as_of, kinds, output type, call stack).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { LOGIC_LIMITS, type RuleDefinition } from '@wb/types';
import { Dec } from '../decimal.ts';
import { CoerceError, coerceValue, evaluateRule, runRuleRaw, shapeIssues, typeIssue, type RuleVersionLike } from './evaluate-rule.ts';
import { BRACKETED, COLLECT_TABLE, BALANCE_BAND, ROUNDING_LIST, longList, sourceOf, version } from './fixtures.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const L = LOGIC_LIMITS;
const err = (code: string, message: string, path: string, extra: Record<string, unknown> = {}) => ({ code, message, path, ...extra });
const def = (body: unknown, inputs: Any = {}, output: Any = 'number', params: Any = {}): RuleDefinition =>
  ({ kind: 'expression', inputs, params, output: { type: output }, tests: [], body }) as unknown as RuleDefinition;
const rv = (body: unknown, inputs: Any = {}, output: Any = 'number', params: Any = {}, key: string | null = 'r', versionNo: number | null = 1): RuleVersionLike =>
  ({ key, versionNo, definition: def(body, inputs, output, params) });
const run = (rule: RuleVersionLike, input: Record<string, unknown> = {}, opts: Any = {}) => evaluateRule(rule, input, opts);
/** The error of a failed coerceValue as {code, message, limit}. */
function coerceErr(v: unknown, type: Any, limits: Any = L) {
  try {
    coerceValue(v, type, limits);
  } catch (e) {
    assert.ok(e instanceof CoerceError, 'a CoerceError');
    return { code: e.code, message: e.message, limit: e.limit };
  }
  return assert.fail('expected a CoerceError');
}

describe('[rules] [evaluate-rule] coerceValue', () => {
  test('nothing is null, for every type', () => {
    for (const t of ['number', 'currency', 'text', 'boolean', 'date', 'datetime', { list: 'number' }, { record: { a: 'number' } }]) {
      assert.equal(coerceValue(null, t as Any, L), null);
      assert.equal(coerceValue(undefined, t as Any, L), null);
    }
  });
  test('numbers and currency: JS numbers become Decs, Decs pass through unchanged', () => {
    for (const t of ['number', 'currency'] as const) {
      const d = Dec.from('1.10');
      assert.equal(coerceValue(d, t, L), d);
      const c = coerceValue(0.1, t, L);
      assert.ok(c instanceof Dec);
      assert.equal(String(c), '0.1');
      assert.equal(String(coerceValue(0, t, L)), '0');
      assert.equal(String(coerceValue(-2.5, t, L)), '-2.5');
    }
  });
  test('numbers and currency: other values are a type_mismatch naming what was given', () => {
    for (const t of ['number', 'currency'] as const) {
      assert.deepEqual(coerceErr('5', t), { code: 'type_mismatch', message: `Expected a ${t}, got string.`, limit: undefined });
      assert.deepEqual(coerceErr(true, t), { code: 'type_mismatch', message: `Expected a ${t}, got boolean.`, limit: undefined });
      assert.deepEqual(coerceErr([1], t), { code: 'type_mismatch', message: `Expected a ${t}, got a list.`, limit: undefined });
      assert.deepEqual(coerceErr({ a: 1 }, t), { code: 'type_mismatch', message: `Expected a ${t}, got a record.`, limit: undefined });
      assert.deepEqual(coerceErr(() => 1, t), { code: 'type_mismatch', message: `Expected a ${t}, got function.`, limit: undefined });
    }
  });
  test('numbers and currency: a number that is not finite is refused with the reason', () => {
    for (const bad of [NaN, Infinity, -Infinity]) {
      assert.deepEqual(coerceErr(bad, 'number'), { code: 'type_mismatch', message: 'Expected a number: invalid_argument: not a finite number.', limit: undefined });
      assert.deepEqual(coerceErr(bad, 'currency'), { code: 'type_mismatch', message: 'Expected a currency: invalid_argument: not a finite number.', limit: undefined });
    }
  });
  test('text: only strings; the byte limit (UTF-8) with a formatted message', () => {
    assert.equal(coerceValue('', 'text', L), '');
    assert.equal(coerceValue('abc', 'text', L), 'abc');
    assert.deepEqual(coerceErr(5, 'text'), { code: 'type_mismatch', message: 'Expected a text, got number.', limit: undefined });
    assert.deepEqual(coerceErr([], 'text'), { code: 'type_mismatch', message: 'Expected a text, got a list.', limit: undefined });
    assert.deepEqual(coerceErr(true, 'text'), { code: 'type_mismatch', message: 'Expected a text, got boolean.', limit: undefined });
    const five = { ...L, textBytes: 5 };
    assert.equal(coerceValue('xxxxx', 'text', five), 'xxxxx');
    assert.deepEqual(coerceErr('xxxxxx', 'text', five), { code: 'limit', message: 'A text is longer than 5 bytes (textBytes).', limit: 'textBytes' });
    assert.equal(coerceValue('éé', 'text', five), 'éé', 'four bytes');
    assert.deepEqual(coerceErr('ééé', 'text', five), { code: 'limit', message: 'A text is longer than 5 bytes (textBytes).', limit: 'textBytes' });
    assert.equal(coerceValue('x'.repeat(102_400), 'text', L), 'x'.repeat(102_400));
    assert.deepEqual(coerceErr('x'.repeat(102_401), 'text'), { code: 'limit', message: 'A text is longer than 102,400 bytes (textBytes).', limit: 'textBytes' });
  });
  test('boolean: only booleans', () => {
    assert.equal(coerceValue(true, 'boolean', L), true);
    assert.equal(coerceValue(false, 'boolean', L), false);
    assert.deepEqual(coerceErr(0, 'boolean'), { code: 'type_mismatch', message: 'Expected a boolean, got number.', limit: undefined });
    assert.deepEqual(coerceErr('true', 'boolean'), { code: 'type_mismatch', message: 'Expected a boolean, got string.', limit: undefined });
    assert.deepEqual(coerceErr({}, 'boolean'), { code: 'type_mismatch', message: 'Expected a boolean, got a record.', limit: undefined });
  });
  test('date: a text that is a calendar date; the parser explains', () => {
    assert.equal(coerceValue('2026-02-28', 'date', L), '2026-02-28');
    assert.deepEqual(coerceErr(20260228, 'date'), { code: 'type_mismatch', message: 'Expected a date, got number.', limit: undefined });
    assert.deepEqual(coerceErr(null === undefined ? 0 : ['x'], 'date'), { code: 'type_mismatch', message: 'Expected a date, got a list.', limit: undefined });
    assert.deepEqual(coerceErr('2026-02-30', 'date'), { code: 'type_mismatch', message: 'not a real calendar date', limit: undefined });
    assert.deepEqual(coerceErr('2026-01-01T10:00:00Z', 'date'), { code: 'type_mismatch', message: '"2026-01-01T10:00:00Z" is not a date (YYYY-MM-DD)', limit: undefined });
    assert.deepEqual(coerceErr('', 'date'), { code: 'type_mismatch', message: '"" is not a date (YYYY-MM-DD)', limit: undefined });
  });
  test('datetime: an instant with an offset', () => {
    assert.equal(coerceValue('2026-02-28T10:00:00Z', 'datetime', L), '2026-02-28T10:00:00Z');
    assert.equal(coerceValue('2026-02-28T10:00:00+05:30', 'datetime', L), '2026-02-28T10:00:00+05:30');
    assert.deepEqual(coerceErr(5, 'datetime'), { code: 'type_mismatch', message: 'Expected a datetime, got number.', limit: undefined });
    assert.deepEqual(coerceErr('2026-02-28', 'datetime'), { code: 'type_mismatch', message: '"2026-02-28" is not an ISO datetime with a time zone offset', limit: undefined });
    assert.deepEqual(coerceErr('x', 'datetime'), { code: 'type_mismatch', message: '"x" is not an ISO datetime with a time zone offset', limit: undefined });
  });
  test('list: every element is coerced; non-lists and over-long lists are refused', () => {
    const out = coerceValue([1, null, 2.5], { list: 'number' }, L) as unknown[];
    assert.equal(out.length, 3);
    assert.equal(String(out[0]), '1');
    assert.equal(out[1], null);
    assert.equal(String(out[2]), '2.5');
    assert.ok(out[0] instanceof Dec);
    assert.deepEqual(coerceValue([], { list: 'text' }, L), []);
    assert.deepEqual(coerceValue([['a'], []], { list: { list: 'text' } }, L), [['a'], []]);
    assert.deepEqual(coerceErr({ a: 1 }, { list: 'number' }), { code: 'type_mismatch', message: 'Expected a list, got a record.', limit: undefined });
    assert.deepEqual(coerceErr('x', { list: 'number' }), { code: 'type_mismatch', message: 'Expected a list, got string.', limit: undefined });
    assert.deepEqual(coerceErr([1, 'x'], { list: 'number' }), { code: 'type_mismatch', message: 'Expected a number, got string.', limit: undefined });
    const two = { ...L, listItems: 2 };
    assert.equal((coerceValue([1, 2], { list: 'number' }, two) as unknown[]).length, 2);
    assert.deepEqual(coerceErr([1, 2, 3], { list: 'number' }, two), { code: 'limit', message: 'A list has more than 2 items (listItems).', limit: 'listItems' });
    assert.deepEqual(coerceErr(new Array(10_001).fill(1), { list: 'number' }), { code: 'limit', message: 'A list has more than 10,000 items (listItems).', limit: 'listItems' });
  });
  test('record: declared fields only, absent ones are null, values are coerced', () => {
    const t = { record: { a: 'number', b: 'text', c: { list: 'boolean' } } } as Any;
    const out = coerceValue({ a: 1, extra: 'dropped', c: [true] }, t, L) as Record<string, unknown>;
    assert.deepEqual(Object.keys(out), ['a', 'b', 'c']);
    assert.ok(out.a instanceof Dec);
    assert.equal(out.b, null);
    assert.deepEqual(out.c, [true]);
    assert.equal(Object.getPrototypeOf(out), null);
    assert.deepEqual(Object.keys(coerceValue({}, { record: {} }, L) as object), []);
    assert.deepEqual(Object.keys(coerceValue({ a: 1 }, { record: {} }, L) as object), []);
    assert.equal((coerceValue({ a: null }, { record: { a: 'number' } }, L) as Any).a, null);
  });
  test('record: inherited names are not fields; nested errors come from the field type', () => {
    const o = Object.create({ a: 5 });
    assert.equal((coerceValue(o, { record: { a: 'number' } }, L) as Any).a, null);
    assert.deepEqual(coerceErr({ a: 'x' }, { record: { a: 'number' } }), { code: 'type_mismatch', message: 'Expected a number, got string.', limit: undefined });
    assert.deepEqual(coerceErr({ a: { b: 1 } }, { record: { a: { record: { b: 'text' } } } }), { code: 'type_mismatch', message: 'Expected a text, got number.', limit: undefined });
  });
  test('record: not a record', () => {
    const t = { record: { a: 'number' } } as Any;
    assert.deepEqual(coerceErr(5, t), { code: 'type_mismatch', message: 'Expected a record, got number.', limit: undefined });
    assert.deepEqual(coerceErr('x', t), { code: 'type_mismatch', message: 'Expected a record, got string.', limit: undefined });
    assert.deepEqual(coerceErr([1], t), { code: 'type_mismatch', message: 'Expected a record, got a list.', limit: undefined });
    assert.deepEqual(coerceErr(Dec.from(1), t), { code: 'type_mismatch', message: 'Expected a record, got a record.', limit: undefined });
    assert.deepEqual(coerceErr(true, t), { code: 'type_mismatch', message: 'Expected a record, got boolean.', limit: undefined });
  });
  test('CoerceError carries code, message and the limit', () => {
    const e = new CoerceError('limit', 'm', 'listItems');
    assert.equal(e.code, 'limit');
    assert.equal(e.message, 'm');
    assert.equal(e.limit, 'listItems');
    assert.equal(new CoerceError('type_mismatch', 'm').limit, undefined);
    assert.ok(e instanceof Error);
  });
});

describe('[rules] [evaluate-rule] typeIssue', () => {
  test('numbers and currency accept JS numbers and Decs only', () => {
    for (const t of ['number', 'currency'] as const) {
      assert.equal(typeIssue(5, t), null);
      assert.equal(typeIssue(Dec.from(5), t), null);
      assert.equal(typeIssue('5', t), `Expected a ${t}, got string.`);
      assert.equal(typeIssue(null, t), `Expected a ${t}, got nothing.`);
      assert.equal(typeIssue(undefined, t), `Expected a ${t}, got nothing.`);
      assert.equal(typeIssue(true, t), `Expected a ${t}, got boolean.`);
      assert.equal(typeIssue([], t), `Expected a ${t}, got a list.`);
      assert.equal(typeIssue({}, t), `Expected a ${t}, got a record.`);
      assert.equal(typeIssue('5', t, '/out'), `Expected a ${t} at /out, got string.`);
    }
  });
  test('text may be empty (null); boolean may not', () => {
    assert.equal(typeIssue('x', 'text'), null);
    assert.equal(typeIssue('', 'text'), null);
    assert.equal(typeIssue(null, 'text'), null);
    assert.equal(typeIssue(undefined, 'text'), null);
    assert.equal(typeIssue(5, 'text'), 'Expected a text, got number.');
    assert.equal(typeIssue([], 'text', '/p'), 'Expected a text at /p, got a list.');
    assert.equal(typeIssue(true, 'boolean'), null);
    assert.equal(typeIssue(false, 'boolean'), null);
    assert.equal(typeIssue(null, 'boolean'), 'Expected a boolean, got nothing.');
    assert.equal(typeIssue('true', 'boolean'), 'Expected a boolean, got string.');
    assert.equal(typeIssue(1, 'boolean', '/b'), 'Expected a boolean at /b, got number.');
  });
  test('dates', () => {
    assert.equal(typeIssue('2026-02-28', 'date'), null);
    assert.equal(typeIssue('2026-02-28T10:00:00Z', 'datetime'), null);
    assert.equal(typeIssue(5, 'date'), 'Expected a date, got number.');
    assert.equal(typeIssue(null, 'datetime'), 'Expected a datetime, got nothing.');
    assert.equal(typeIssue('x', 'date'), 'Expected a date, got "x".');
    assert.equal(typeIssue('2026-02-28', 'datetime'), 'Expected a datetime, got "2026-02-28".');
    assert.equal(typeIssue('2026-02-28T10:00:00Z', 'date'), 'Expected a date, got "2026-02-28T10:00:00Z".');
    assert.equal(typeIssue('x', 'date', '/d'), 'Expected a date at /d, got "x".');
    assert.equal(typeIssue(5, 'datetime', '/d'), 'Expected a datetime at /d, got number.');
  });
  test('a long text in a message is cut at 40 characters', () => {
    assert.equal(typeIssue('y'.repeat(40), 'date'), `Expected a date, got "${'y'.repeat(40)}".`);
    assert.equal(typeIssue('y'.repeat(41), 'date'), `Expected a date, got "${'y'.repeat(40)}…".`);
    assert.equal(typeIssue('y'.repeat(100), 'datetime'), `Expected a datetime, got "${'y'.repeat(40)}…".`);
  });
  test('lists: the first bad element, with its index appended to the base path', () => {
    assert.equal(typeIssue([1, 2], { list: 'number' }), null);
    assert.equal(typeIssue([], { list: 'number' }), null);
    assert.equal(typeIssue('x', { list: 'number' }), 'Expected a list, got string.');
    assert.equal(typeIssue(null, { list: 'number' }), 'Expected a list, got nothing.');
    assert.equal(typeIssue({}, { list: 'number' }, '/o'), 'Expected a list at /o, got a record.');
    assert.equal(typeIssue([1, 'x', true], { list: 'number' }), 'Expected a number at /1, got string.');
    assert.equal(typeIssue([1, 'x'], { list: 'number' }, '/o'), 'Expected a number at /o/1, got string.');
    assert.equal(typeIssue([1, null], { list: 'number' }), 'Expected a number at /1, got nothing.');
    assert.equal(typeIssue([[1], [2, 'x']], { list: { list: 'number' } }), 'Expected a number at /1/1, got string.');
    assert.equal(typeIssue([[1], 'x'], { list: { list: 'number' } }), 'Expected a list at /1, got string.');
    assert.equal(typeIssue([['a'], ['b', 5]], { list: { list: 'text' } }), 'Expected a text at /1/1, got number.');
    assert.equal(typeIssue([5, 6], { list: 'text' }), 'Expected a text at /0, got number.');
  });
  test('records: declared fields, absent ones are null; the first problem in declaration order', () => {
    const t = { record: { a: 'number', b: 'text', c: 'boolean' } } as Any;
    assert.equal(typeIssue({ a: 1, b: 'x', c: true }, t), null);
    assert.equal(typeIssue({ a: 1, c: true }, t), null, 'an absent text is empty, which is fine');
    assert.equal(typeIssue({ a: 1, b: 'x', c: true, extra: [] }, t), null);
    assert.equal(typeIssue({ b: 'x', c: true }, t), 'Expected a number at /a, got nothing.');
    assert.equal(typeIssue({ b: 5, c: 'x' }, t), 'Expected a number at /a, got nothing.');
    assert.equal(typeIssue({ a: 1, b: 5, c: 'x' }, t), 'Expected a text at /b, got number.');
    assert.equal(typeIssue({ a: 1, b: 'x' }, t), 'Expected a boolean at /c, got nothing.');
    assert.equal(typeIssue({ a: 1, b: 'x', c: 'y' }, t, '/o'), 'Expected a boolean at /o/c, got string.');
    assert.equal(typeIssue({}, { record: {} }), null);
    assert.equal(typeIssue(Object.create({ a: 1 }), { record: { a: 'number' } }), 'Expected a number at /a, got nothing.', 'inherited is absent');
  });
  test('records: not a record', () => {
    const t = { record: { a: 'number' } } as Any;
    assert.equal(typeIssue(null, t), 'Expected a record, got nothing.');
    assert.equal(typeIssue(undefined, t), 'Expected a record, got nothing.');
    assert.equal(typeIssue(5, t), 'Expected a record, got number.');
    assert.equal(typeIssue('x', t), 'Expected a record, got string.');
    assert.equal(typeIssue([], t), 'Expected a record, got a list.');
    assert.equal(typeIssue(Dec.from(1), t), 'Expected a record, got a record.');
    assert.equal(typeIssue(5, t, '/o'), 'Expected a record at /o, got number.');
  });
  test('nested records and lists build the path as a whole', () => {
    const t = { record: { items: { list: { record: { qty: 'number', tag: 'text' } } }, meta: { record: { ok: 'boolean' } } } } as Any;
    assert.equal(typeIssue({ items: [{ qty: 1 }, { qty: 'x' }], meta: { ok: true } }, t), 'Expected a number at /items/1/qty, got string.');
    assert.equal(typeIssue({ items: [{ qty: 1 }], meta: { ok: 1 } }, t), 'Expected a boolean at /meta/ok, got number.');
    assert.equal(typeIssue({ items: [{ qty: 1, tag: 'a' }], meta: { ok: true } }, t), null);
    assert.equal(typeIssue({ items: [{ qty: 1 }], meta: { ok: 1 } }, t, '/root'), 'Expected a boolean at /root/meta/ok, got number.');
    assert.equal(typeIssue({ items: [{ qty: 1 }, 5], meta: null }, t), 'Expected a record at /items/1, got number.');
    assert.equal(typeIssue({ items: [], meta: null }, t), 'Expected a record at /meta, got nothing.');
  });
});

describe('[rules] [evaluate-rule] shapeIssues', () => {
  test('expressions and code rules have no shape issues', () => {
    assert.deepEqual(shapeIssues(def(1)), []);
    assert.deepEqual(shapeIssues({ kind: 'code', inputs: {}, params: {}, output: { type: 'number' }, tests: [], body: { language: 'js', source: 'x' } } as Any), []);
    assert.deepEqual(shapeIssues(COLLECT_TABLE.definition), []);
    assert.deepEqual(shapeIssues(BALANCE_BAND.definition), []);
    assert.deepEqual(shapeIssues(BRACKETED.definition), []);
  });
  test('decision tables and term lists are checked with their own rules and the default limits', () => {
    const table = (body: unknown) => ({ kind: 'decision_table', inputs: {}, params: {}, output: { type: 'number' }, tests: [], body }) as Any;
    const list = (body: unknown) => ({ kind: 'term_list', inputs: {}, params: {}, output: { type: 'number' }, tests: [], body }) as Any;
    assert.deepEqual(shapeIssues(table({})), [{ code: 'invalid_definition', message: 'A decision table needs inputs, outputs and rows.', path: '' }]);
    assert.deepEqual(shapeIssues(list({})), [{ code: 'invalid_definition', message: 'A term list needs lines.', path: '' }]);
    assert.deepEqual(shapeIssues(table({ hitPolicy: 'first', inputs: [], outputs: [{ name: 'v', type: 'number' }], rows: Array.from({ length: 1001 }, () => ({ tests: [], outputs: [1] })), default: [0] })), [
      { code: 'limit', limit: 'tableRows', message: 'The table has 1,001 rows; the limit is 1,000 (tableRows).', path: '/rows' },
    ]);
    assert.deepEqual(shapeIssues(longList(201)), [
      { code: 'limit', limit: 'termLines', message: 'The term list has 201 lines; the limit is 200 (termLines).', path: '/lines' },
    ]);
    assert.deepEqual(shapeIssues(longList(200)), []);
  });
});

describe('[rules] [evaluate-rule] binding the inputs', () => {
  const inp = (type: Any, extra: Any = {}) => ({ x: { type, ...extra } });
  test('a given value is used, an absent or null one takes the default, then required, then null', () => {
    const r = rv({ var: 'x' }, inp('number', { required: false, default: 7 }));
    assert.equal(run(r, { x: 3 }).value, 3);
    assert.equal(run(r, {}).value, 7);
    assert.equal(run(r, { x: null }).value, 7);
    assert.equal(run(r, { x: undefined }).value, 7);
    assert.deepEqual(run(r, { x: 3 }).errors, []);
    const zero = rv({ var: 'x' }, inp('number', { default: 0 }));
    assert.equal(run(zero, {}).value, 0);
    const no = rv({ var: 'x' }, inp('boolean', { default: false }), 'boolean');
    assert.equal(run(no, {}).value, false);
    const t = rv({ var: 'x' }, inp('text', { default: '' }), 'text');
    assert.equal(run(t, {}).value, '');
  });
  test('an optional input without a default is empty; a null default is no default', () => {
    const r = rv({ var: 'x' }, inp('text'), 'text');
    assert.equal(run(r, {}).value, null);
    assert.deepEqual(run(r, {}).errors, []);
    const nd = rv({ var: 'x' }, inp('text', { default: null }), 'text');
    assert.equal(run(nd, {}).value, null);
    const req = rv({ var: 'x' }, inp('text', { required: true, default: null }), 'text');
    assert.deepEqual(run(req, {}).errors, [err('missing_input', 'Missing required input "x".', '/inputs/x')]);
    const opt = rv({ coalesce: [{ var: 'x' }, 'none'] }, inp('text', { required: false }), 'text');
    assert.equal(run(opt, {}).value, 'none');
  });
  test('required: missing, null and undefined are the same error; a default satisfies it', () => {
    const r = rv({ var: 'x' }, inp('number', { required: true }));
    for (const input of [{}, { x: null }, { x: undefined }]) {
      const t = run(r, input);
      assert.deepEqual(t.errors, [err('missing_input', 'Missing required input "x".', '/inputs/x')]);
      assert.equal(t.value, null);
    }
    const withDefault = rv({ var: 'x' }, inp('number', { required: true, default: 4 }));
    assert.equal(run(withDefault, {}).value, 4);
    assert.deepEqual(run(withDefault, {}).errors, []);
    assert.equal(run(r, { x: 0 }).value, 0);
  });
  test('every problem of every input is collected, in declaration order; the body does not run', () => {
    const r = rv({ '/': [1, 0] }, { a: { type: 'number', required: true }, b: { type: 'text', required: true }, c: { type: 'number' }, d: { type: 'boolean' } });
    const t = run(r, { c: 'x', d: 5 });
    assert.deepEqual(t.errors, [
      err('missing_input', 'Missing required input "a".', '/inputs/a'),
      err('missing_input', 'Missing required input "b".', '/inputs/b'),
      err('type_mismatch', 'Input "c": Expected a number, got string.', '/inputs/c'),
      err('type_mismatch', 'Input "d": Expected a boolean, got number.', '/inputs/d'),
    ]);
    assert.equal(t.value, null);
  });
  test('coercion errors name the input, carry the limit and keep the path escaped', () => {
    const r = rv({ var: 'a/b~c' }, { 'a/b~c': { type: 'text', required: true } }, 'text');
    assert.deepEqual(run(r, {}).errors, [err('missing_input', 'Missing required input "a/b~c".', '/inputs/a~1b~0c')]);
    assert.deepEqual(run(r, { 'a/b~c': 5 }).errors, [err('type_mismatch', 'Input "a/b~c": Expected a text, got number.', '/inputs/a~1b~0c')]);
    const lim = run(rv({ var: 'x' }, inp('text'), 'text'), { x: 'abcdef' }, { limits: { textBytes: 5 } });
    assert.deepEqual(lim.errors, [err('limit', 'Input "x": A text is longer than 5 bytes (textBytes).', '/inputs/x', { limit: 'textBytes' })]);
    const lst = run(rv({ count: [{ var: 'x' }] }, inp({ list: 'number' })), { x: [1, 2, 3] }, { limits: { listItems: 2 } });
    assert.deepEqual(lst.errors, [err('limit', 'Input "x": A list has more than 2 items (listItems).', '/inputs/x', { limit: 'listItems' })]);
    const dt = run(rv({ var: 'x' }, inp('date'), 'date'), { x: '2026-13-01' }, {});
    assert.equal(dt.errors[0].code, 'type_mismatch');
    assert.equal(dt.errors[0].path, '/inputs/x');
    assert.ok(dt.errors[0].message.startsWith('Input "x": '));
  });
  test('inputs of every type reach the body coerced', () => {
    assert.equal(run(rv({ '+': [{ var: 'x' }, 0.2] }, inp('number')), { x: 0.1 }).value, 0.3);
    assert.equal(run(rv({ var: 'x' }, inp('currency'), 'currency'), { x: 12.5 }).value, 12.5);
    assert.equal(run(rv({ var: 'x' }, inp('date'), 'date'), { x: '2026-02-28' }).value, '2026-02-28');
    assert.equal(run(rv({ var: 'x' }, inp('datetime'), 'datetime'), { x: '2026-02-28T10:00:00Z' }).value, '2026-02-28T10:00:00Z');
    assert.deepEqual(run(rv({ var: 'x' }, inp({ list: 'number' }), { list: 'number' }), { x: [1, 2] }).value, [1, 2]);
    assert.deepEqual(run(rv({ var: 'x' }, inp({ record: { a: 'text' } }), { record: { a: 'text' } }), { x: { a: 'q', zzz: 1 } }).value, { a: 'q' });
  });
  test('only declared inputs reach the body; inherited values are not inputs', () => {
    const r = rv({ var: 'other' }, inp('number'), 'text');
    assert.equal(run(r, { x: 1, other: 5 }).value, null);
    const inherited = rv({ var: 'x' }, inp('number', { required: true }));
    assert.deepEqual(run(inherited, Object.create({ x: 5 })).errors, [err('missing_input', 'Missing required input "x".', '/inputs/x')]);
    assert.deepEqual(run(rv({ var: 'x' }, {}, 'text'), { x: 5 }).errors, []);
  });
  test('reserved names are refused and the other inputs are still checked', () => {
    for (const name of ['__proto__', 'constructor', 'prototype']) {
      const inputs = JSON.parse(`{"${name}": {"type":"number"}, "ok": {"type":"number","required":true}}`);
      const t = run(rv(1, inputs), {});
      assert.deepEqual(t.errors, [
        err('invalid_argument', `The input name "${name}" is reserved; choose another.`, `/inputs/${name}`),
        err('missing_input', 'Missing required input "ok".', '/inputs/ok'),
      ]);
      assert.equal(t.value, null);
    }
  });
  test('a rule with no declared inputs works with any given', () => {
    assert.equal(run(rv(5), { a: 1 }).value, 5);
    const noInputs = { key: 'r', versionNo: 1, definition: { ...def(5), inputs: undefined } } as Any;
    assert.equal(run(noInputs, {}).value, 5);
  });
  test('the input of the trace: the given object, or a plain copy when tracing', () => {
    const given = { x: 1.5, extra: 'e' };
    const r = rv({ var: 'x' }, inp('number'));
    assert.equal(run(r, given).input, given);
    const traced = run(r, given, { trace: true });
    assert.deepEqual(traced.input, { x: 1.5, extra: 'e' });
    assert.notEqual(traced.input, given);
  });
});

describe('[rules] [evaluate-rule] evaluating a rule', () => {
  test('the trace names the rule, the date and the value', () => {
    const r = rv({ '+': [1, 2] }, {}, 'number', {}, 'my_rule', 4);
    const t = run(r, {}, { asOf: '2026-02-28' });
    assert.deepEqual(t.rule, { key: 'my_rule', versionNo: 4, kind: 'expression' });
    assert.equal(t.asOf, '2026-02-28');
    assert.equal(t.value, 3);
    assert.deepEqual(t.errors, []);
    assert.deepEqual(t.nodes, []);
    assert.deepEqual(t.calls, []);
    assert.equal(run(r, {}).asOf, '');
    assert.deepEqual(run(rv(1, {}, 'number', {}, null, null), {}).rule, { key: null, versionNo: null, kind: 'expression' });
    assert.equal(evaluateRule(r, {}, {}).value, 3);
  });
  test('tracing records nodes; not tracing records none', () => {
    const r = rv({ '+': [1, 2] });
    assert.ok(run(r, {}, { trace: true }).nodes.length > 0);
    assert.deepEqual(run(r, {}, { trace: false }).nodes, []);
  });
  test('params are the declared values', () => {
    const r = rv({ '+': [{ param: 'p' }, { param: 'q' }] }, {}, 'number', { p: { type: 'number', value: 5 }, q: { type: 'number', value: 0.5 } });
    assert.equal(run(r, {}).value, 5.5);
  });
  test('the date of evaluation must be a date; the message quotes it', () => {
    const r = rv(1);
    assert.deepEqual(run(r, {}, { asOf: 'nonsense' }).errors, [err('invalid_argument', '"nonsense" is not a date (YYYY-MM-DD).', '')]);
    assert.deepEqual(run(r, {}, { asOf: '2026-02-30' }).errors, [err('invalid_argument', '"2026-02-30" is not a date (YYYY-MM-DD).', '')]);
    assert.deepEqual(run(r, {}, { asOf: '' }).errors, [err('invalid_argument', '"" is not a date (YYYY-MM-DD).', '')]);
    assert.equal(run(r, {}, { asOf: 'nonsense' }).value, null);
    assert.deepEqual(run(r, {}, { asOf: '2026-02-28' }).errors, []);
    // a good date, a bad one, the good one again
    assert.deepEqual(run(r, {}, { asOf: '2026-02-28' }).errors, []);
    assert.equal(run(r, {}, { asOf: 'bad' }).errors.length, 1);
    assert.deepEqual(run(r, {}, { asOf: '2026-02-28' }).errors, []);
    assert.deepEqual(run(r, {}, {}).errors, []);
  });
  test('the date is checked before the kind and before the inputs', () => {
    const code = { key: 'c', versionNo: 1, definition: { kind: 'code', inputs: {}, params: {}, output: { type: 'number' }, tests: [], body: { language: 'js', source: 'x' } } } as Any;
    assert.deepEqual(run(code, {}, { asOf: 'bad' }).errors.map((e) => e.code), ['invalid_argument']);
    assert.ok(run(code, {}, { asOf: 'bad' }).errors[0].message.startsWith('"bad" is not a date'));
    const r = rv(1, { x: { type: 'number', required: true } });
    assert.deepEqual(run(r, {}, { asOf: 'bad' }).errors.map((e) => e.code), ['invalid_argument']);
  });
  test('a code rule is not run as an expression; an unknown kind is refused', () => {
    const code = { key: 'c', versionNo: 1, definition: { kind: 'code', inputs: {}, params: {}, output: { type: 'number' }, tests: [], body: { language: 'js', source: 'x' } } } as Any;
    assert.deepEqual(run(code, {}).errors, [err('code_rule_call', 'A code rule runs through runRule, not as an expression.', '')]);
    assert.equal(run(code, {}).value, null);
    const odd = { key: 'o', versionNo: 1, definition: { kind: 'wasm', inputs: {}, params: {}, output: { type: 'number' }, tests: [], body: {} } } as Any;
    assert.deepEqual(run(odd, {}).errors, [err('invalid_argument', 'Unknown rule kind "wasm".', '')]);
    const none = { key: 'o', versionNo: 1, definition: { ...odd.definition, kind: undefined } } as Any;
    assert.deepEqual(run(none, {}).errors, [err('invalid_argument', 'Unknown rule kind "undefined".', '')]);
  });
  test('the shape of a table or list is judged first: its problems become errors at their paths', () => {
    const badTable = version('t', { kind: 'decision_table', inputs: {}, params: {}, output: { type: 'number' }, tests: [], body: {} } as Any);
    assert.deepEqual(run(badTable, {}).errors, [err('invalid_argument', 'A decision table needs inputs, outputs and rows.', '')]);
    const badList = version('l', { kind: 'term_list', inputs: {}, params: {}, output: { type: 'number' }, tests: [], body: {} } as Any);
    assert.deepEqual(run(badList, {}).errors, [err('invalid_argument', 'A term list needs lines.', '')]);
    const big = version('b', longList(201));
    assert.deepEqual(run(big, {}).errors, [err('limit', 'The term list has 201 lines; the limit is 200 (termLines).', '/lines', { limit: 'termLines' })]);
    assert.deepEqual(run(version('b2', longList(200)), {}).errors, []);
    // several issues are all reported
    const manyIssues = version('m', { kind: 'term_list', inputs: {}, params: {}, output: { type: 'number' }, tests: [], body: { lines: [{ sign: 2, source: 1 }, { sign: 0, source: 1 }], round: 99 } } as Any);
    assert.deepEqual(run(manyIssues, {}).errors.map((e) => e.path), ['/lines/0/sign', '/lines/1/sign', '/round']);
    assert.ok(run(manyIssues, {}).errors.every((e) => e.code === 'invalid_argument'));
  });
  test('the shape is judged against the limits in force, and not remembered across limits or edits', () => {
    const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ tests: [null], outputs: [i] }));
    const body = { hitPolicy: 'first', inputs: [{ name: 'x', expr: 1 }], outputs: [{ name: 'v', type: 'number' }], rows: rows(3), default: [0] };
    const t = version('t', { kind: 'decision_table', inputs: {}, params: {}, output: { type: 'number' }, tests: [], body } as Any);
    assert.deepEqual(run(t, {}).errors, []);
    assert.deepEqual(run(t, {}, { limits: { tableRows: 2 } }).errors, [err('limit', 'The table has 3 rows; the limit is 2 (tableRows).', '/rows', { limit: 'tableRows' })]);
    assert.deepEqual(run(t, {}).errors, [], 'back to the default limit');
    assert.deepEqual(run(t, {}, { limits: { tableRows: 3 } }).errors, []);
    body.rows.push(...rows(998));
    assert.deepEqual(run(t, {}).errors, [err('limit', 'The table has 1,001 rows; the limit is 1,000 (tableRows).', '/rows', { limit: 'tableRows' })]);
    body.rows.length = 3;
    assert.deepEqual(run(t, {}).errors, []);
    // a column added in place makes the rows too short
    body.inputs.push({ name: 'y', expr: 1 });
    assert.deepEqual(run(t, {}).errors.map((e) => e.path), ['/rows/0/tests', '/rows/1/tests', '/rows/2/tests']);
    body.inputs.pop();
    assert.deepEqual(run(t, {}).errors, []);
    // an output added in place makes the default too short
    body.outputs.push({ name: 'w', type: 'number' });
    assert.ok(run(t, {}).errors.some((e) => e.path === '/default'));
    body.outputs.pop();
    assert.deepEqual(run(t, {}).errors, []);
    // a default removed in place
    const def0 = body.default;
    (body as Any).default = [1, 2];
    assert.ok(run(t, {}).errors.some((e) => e.path === '/default'));
    (body as Any).default = def0;
    assert.deepEqual(run(t, {}).errors, []);
  });
  test('a term list edited in place, and judged against termLines in force', () => {
    const body: Any = { lines: [{ sign: 1, source: 1 }, { sign: 1, source: 2 }], brackets: [{ lines: [0, 1], when: true }], round: null };
    const t = version('t', { kind: 'term_list', inputs: {}, params: {}, output: { type: 'number' }, tests: [], body } as Any);
    assert.deepEqual(run(t, {}).errors, []);
    assert.deepEqual(run(t, {}, { limits: { termLines: 1 } }).errors, [err('limit', 'The term list has 2 lines; the limit is 1 (termLines).', '/lines', { limit: 'termLines' })]);
    body.lines.pop();
    assert.ok(run(t, {}).errors.some((e) => e.path === '/brackets/0/lines/1'), 'the bracket now names a line that is gone');
    body.lines.push({ sign: 1, source: 2 });
    assert.deepEqual(run(t, {}).errors, []);
    body.brackets.push({ lines: [], when: true });
    assert.deepEqual(run(t, {}, { limits: { termLines: 2 } }).errors, []);
    assert.deepEqual(run(t, {}, { limits: { termLines: 1 } }).errors.length, 1);
  });
  test('an expression body evaluates strictly: a failing operator fails the rule', () => {
    const t = run(rv({ '/': [1, 0] }), {});
    assert.equal(t.value, null);
    assert.equal(t.errors.length, 1);
    assert.equal(t.errors[0].code, 'division_by_zero');
    assert.equal(t.errors[0].path, '');
  });
  test('a term list with a number or currency output takes the total; other outputs get the whole record', () => {
    const cur = version('c', { ...ROUNDING_LIST.definition, output: { type: 'currency' } } as RuleDefinition);
    assert.equal(run(cur, { a: 1.25, b: 2 }).value, 3.25);
    const num = version('n', { ...ROUNDING_LIST.definition, output: { type: 'number' } } as RuleDefinition);
    assert.equal(run(num, { a: 1, b: 2 }).value, 3);
    const whole = run(ROUNDING_LIST, { a: 1, b: 2 });
    assert.deepEqual(whole.errors, []);
    assert.equal((whole.value as Any).total, 3);
    assert.equal((whole.value as Any).lines.length, 2);
  });
  test('a term list that fails does not read a total from the failure', () => {
    const cur = version('c', { ...ROUNDING_LIST.definition, output: { type: 'currency' } } as RuleDefinition);
    const t = run(cur, {});
    assert.equal(t.value, null);
    assert.deepEqual(t.errors.map((e) => e.code), ['missing_input', 'missing_input']);
  });
  test('a decision table evaluates against its inputs', () => {
    assert.equal(run(BALANCE_BAND, { balance: 6000 }).value, 'orange');
    assert.equal(run(BALANCE_BAND, { balance: 1 }).value, 'green');
    assert.deepEqual(run(BALANCE_BAND, {}).errors, [err('missing_input', 'Missing required input "balance".', '/inputs/balance')]);
  });
});

describe('[rules] [evaluate-rule] the output type', () => {
  test('a value of another type is an output_type error with the reason; the value is empty', () => {
    const t = run(rv('x', {}, 'number'), {});
    assert.deepEqual(t.errors, [err('output_type', 'Expected a number, got string.', '')]);
    assert.equal(t.value, null);
    assert.deepEqual(run(rv(1, {}, 'text'), {}).errors, [err('output_type', 'Expected a text, got number.', '')]);
    assert.deepEqual(run(rv(1, {}, 'boolean'), {}).errors, [err('output_type', 'Expected a boolean, got number.', '')]);
    assert.deepEqual(run(rv('2026-02-30', {}, 'date'), {}).errors, [err('output_type', 'Expected a date, got "2026-02-30".', '')]);
    assert.deepEqual(run(rv('2026-02-28', {}, 'datetime'), {}).errors, [err('output_type', 'Expected a datetime, got "2026-02-28".', '')]);
    assert.deepEqual(run(rv(null, {}, 'number'), {}).errors, [err('output_type', 'Expected a number, got nothing.', '')]);
    assert.deepEqual(run(rv(null, {}, 'currency'), {}).errors, [err('output_type', 'Expected a currency, got nothing.', '')]);
  });
  test('empty text is a valid text output', () => {
    const t = run(rv(null, {}, 'text'), {});
    assert.deepEqual(t.errors, []);
    assert.equal(t.value, null);
  });
  test('lists and records report the place inside the output', () => {
    assert.deepEqual(run(rv([1, 'x'], {}, { list: 'number' }), {}).errors, [err('output_type', 'Expected a number at /1, got string.', '')]);
    assert.deepEqual(run(rv({ var: 'x' }, { x: { type: { record: { a: 'text' } } } }, { record: { a: 'number' } }), { x: { a: 'x' } }).errors, [err('output_type', 'Expected a number at /a, got string.', '')]);
    assert.deepEqual(run(rv(5, {}, { list: 'number' }), {}).errors, [err('output_type', 'Expected a list, got number.', '')]);
    assert.deepEqual(run(rv({ var: 'x' }, { x: { type: { record: { a: 'number' } } } }, { record: { a: 'number' } }), { x: { a: 1 } }).value, { a: 1 });
    assert.deepEqual(run(rv([1, 2], {}, { list: 'number' }), {}).value, [1, 2]);
  });
  test('the output of a number is a plain number in the trace, with Decs exact in a call', () => {
    assert.equal(run(rv({ '+': [0.1, 0.2] }), {}).value, 0.3);
  });
  test('a value over the output cap is a limit error and the value is empty', () => {
    const r = rv({ map: [Array.from({ length: 100 }, () => 1), 'x'.repeat(100)] }, {}, { list: 'text' });
    const t = run(r, {}, { limits: { outputBytes: 1000 } });
    assert.equal(t.value, null);
    assert.equal(t.errors[0].limit, 'outputBytes');
    assert.equal(t.errors[0].code, 'limit');
    assert.deepEqual(run(r, {}, { limits: { outputBytes: 100_000 } }).errors, []);
  });
});

describe('[rules] [evaluate-rule] runRuleRaw', () => {
  test('the raw value keeps its Dec; a failure is POISON-like and has no value', () => {
    const ok = runRuleRaw(rv({ '+': [0.1, 0.2] }), {}, {});
    assert.ok(ok.raw instanceof Dec);
    assert.equal(String(ok.raw), '0.3');
    assert.equal(ok.trace.value, 0.3);
    const bad = runRuleRaw(rv({ '/': [1, 0] }), {}, {});
    assert.notEqual(bad.raw, null);
    assert.equal(bad.trace.value, null);
    assert.equal(bad.trace.errors.length, 1);
    const same = evaluateRule(rv({ '/': [1, 0] }), {}, {});
    assert.deepEqual(same.errors, bad.trace.errors);
  });
  test('the call stack grows by the rule\'s own key', () => {
    const self = rv({ rule: ['a', {}] }, {}, 'number', {}, 'a');
    const t = run(self, {}, { asOf: '2026-02-28', rules: sourceOf([self]), callStack: ['x'] });
    assert.deepEqual(t.errors.map((e) => e.message), ['Rule "a" calls itself (through x → a → a).']);
    const t2 = run(self, {}, { asOf: '2026-02-28', rules: sourceOf([self]) });
    assert.deepEqual(t2.errors.map((e) => e.message), ['Rule "a" calls itself (through a → a).']);
  });
  test('a rule without a key leaves the call stack as given', () => {
    const leaf = rv(7, {}, 'number', {}, 'leaf');
    const anon = rv({ rule: ['leaf', {}] }, {}, 'number', {}, null);
    const s = sourceOf([leaf]);
    assert.equal(run(anon, {}, { asOf: '2026-02-28', rules: s }).value, 7);
    assert.equal(run(anon, {}, { asOf: '2026-02-28', rules: s, callStack: [] }).value, 7);
    const loopBack = rv({ rule: ['x', {}] }, {}, 'number', {}, null);
    const t = run(loopBack, {}, { asOf: '2026-02-28', rules: sourceOf([loopBack, rv(1, {}, 'number', {}, 'x')]), callStack: ['x'] });
    assert.deepEqual(t.errors.map((e) => e.message), ['Rule "x" calls itself (through x → x).']);
  });
  test('callDepth starts the count of enclosing calls', () => {
    const leaf = rv(7, {}, 'number', {}, 'leaf');
    const caller = rv({ rule: ['leaf', {}] }, {}, 'number', {}, 'caller');
    const s = sourceOf([leaf, caller]);
    assert.equal(run(caller, {}, { asOf: '2026-02-28', rules: s, callDepth: 9 }).value, 7);
    assert.deepEqual(run(caller, {}, { asOf: '2026-02-28', rules: s, callDepth: 10 }).errors.map((e) => e.code), ['call_depth']);
    assert.equal(run(caller, {}, { asOf: '2026-02-28', rules: s, callDepth: 0 }).value, 7);
  });
  test('the limits given are the limits in force', () => {
    const r = rv({ count: [[1, 2, 3]] });
    assert.equal(run(r, {}).value, 3);
    assert.ok(run(r, {}, { limits: { nodes: 2 } }).errors.length > 0);
  });
});
