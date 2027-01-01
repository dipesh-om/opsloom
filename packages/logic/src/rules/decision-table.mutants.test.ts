// Mutant-killing tests for decision-table.ts: exact shape issues, cell operators, hit policies, trace, limits, and the
// publish checks (unreachable rows, gaps and the candidate values they try). Fixtures follow decision-table.test.ts.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { LOGIC_LIMITS, type RuleDefinition } from '@wb/types';
import { openSession } from '../eval/evaluate.ts';
import { evaluateRule } from './evaluate-rule.ts';
import { checkTable, evalDecisionTable, hasNoDefault, tableShapeIssues } from './decision-table.ts';
import { version } from './fixtures.ts';

const ASOF = '2026-09-01';
const DIV0 = { '/': [1, 0] };

type Row = { tests: unknown[]; outputs: unknown[] };
/** A one-input table over `x` (optional number), one numeric output. */
const tbl = (rows: Row[], extra: Record<string, unknown> = {}): any => ({
  hitPolicy: 'first',
  inputs: [{ name: 'x', expr: { var: 'x' } }],
  outputs: [{ name: 'v', type: 'number' }],
  rows,
  ...extra,
});
const rule = (body: any, out: unknown = { type: 'number' }, inputs: any = { x: { type: 'number', required: false } }, params: any = {}) =>
  version('t', { kind: 'decision_table', inputs, params, body, output: out, tests: [] } as unknown as RuleDefinition);
const run = (body: any, input: Record<string, unknown> = {}, opts: Record<string, unknown> = {}, out?: unknown, inputs?: any) => {
  const r = evaluateRule(rule(body, out, inputs), input, { asOf: ASOF, trace: true, ...opts });
  return { value: r.value, errors: r.errors, table: r.table };
};
const cell = (c: unknown, x: unknown) => run(tbl([{ tests: [c], outputs: [1] }]), { x });
const matches = (c: unknown, x: unknown) => cell(c, x).table?.matched.length === 1;

describe('[rules] hasNoDefault', () => {
  test('only null, undefined and an empty list are "no default"', () => {
    assert.equal(hasNoDefault(null), true);
    assert.equal(hasNoDefault(undefined), true);
    assert.equal(hasNoDefault([]), true);
    assert.equal(hasNoDefault([0]), false);
    assert.equal(hasNoDefault([null]), false);
    assert.equal(hasNoDefault(0), false);
    assert.equal(hasNoDefault(''), false);
    assert.equal(hasNoDefault({}), false);
    assert.equal(hasNoDefault(false), false);
  });
});

describe('[rules] tableShapeIssues', () => {
  const issues = (b: any, limits = LOGIC_LIMITS) => tableShapeIssues(b, limits);
  const bad = (message: string, path: string) => ({ code: 'invalid_definition', message, path });
  const ok = () => tbl([{ tests: [null], outputs: [1] }]);

  test('a well formed table has no issues', () => assert.deepEqual(issues(ok()), []));
  test('a body that is not a table', () => {
    const m = 'A decision table needs inputs, outputs and rows.';
    assert.deepEqual(issues(null as any), [bad(m, '')]);
    assert.deepEqual(issues('x' as any), [bad(m, '')]);
    assert.deepEqual(issues({ ...ok(), rows: undefined }), [bad(m, '')]);
    assert.deepEqual(issues({ ...ok(), rows: {} }), [bad(m, '')]);
    assert.deepEqual(issues({ ...ok(), inputs: undefined }), [bad(m, '')]);
    assert.deepEqual(issues({ ...ok(), inputs: 'x' }), [bad(m, '')]);
    assert.deepEqual(issues({ ...ok(), outputs: undefined }), [bad(m, '')]);
    assert.deepEqual(issues({ ...ok(), outputs: {} }), [bad(m, '')]);
  });
  test('the row limit is exact, with thousands separators, and is reported alone', () => {
    const rows = (n: number) => Array.from({ length: n }, () => ({ tests: [null], outputs: [1] }));
    assert.deepEqual(issues(tbl(rows(1000))), []);
    assert.deepEqual(issues(tbl(rows(1001))), [
      { code: 'limit', limit: 'tableRows', message: 'The table has 1,001 rows; the limit is 1,000 (tableRows).', path: '/rows' },
    ]);
    assert.deepEqual(issues(tbl(rows(3)), { ...LOGIC_LIMITS, tableRows: 2 } as never), [
      { code: 'limit', limit: 'tableRows', message: 'The table has 3 rows; the limit is 2 (tableRows).', path: '/rows' },
    ]);
    assert.deepEqual(issues(tbl(rows(2)), { ...LOGIC_LIMITS, tableRows: 2 } as never), []);
    // too many rows and too many columns: only the row problem is given
    assert.equal(issues({ ...tbl(rows(3), { outputs: [{ name: 'a' }, { name: 'b' }] }) }, { ...LOGIC_LIMITS, tableRows: 2, nodes: 1 } as never).length, 1);
  });
  test('the column limit counts inputs and outputs separately and is exact', () => {
    const cols = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `c${i}`, expr: 1 }));
    const lim = { ...LOGIC_LIMITS, nodes: 2 } as never;
    const tooMany = { code: 'limit', limit: 'nodes', message: 'The table has more than 2 columns (nodes).', path: '' };
    assert.deepEqual(issues({ hitPolicy: 'first', inputs: cols(3), outputs: [{ name: 'o' }], rows: [] }, lim), [tooMany]);
    assert.deepEqual(issues({ hitPolicy: 'first', inputs: [], outputs: cols(3), rows: [] }, lim), [tooMany]);
    assert.deepEqual(issues({ hitPolicy: 'first', inputs: cols(2), outputs: cols(2), rows: [] }, lim), []);
    const big = { ...LOGIC_LIMITS, nodes: 1000 } as never;
    assert.equal(issues({ hitPolicy: 'first', inputs: cols(1001), outputs: [{ name: 'o' }], rows: [] }, big)[0].message, 'The table has more than 1,000 columns (nodes).');
  });
  test('the hit policy must be first or collect', () => {
    const m = 'The hit policy must be "first" or "collect".';
    assert.deepEqual(issues(tbl([], { hitPolicy: 'all' })), [bad(m, '/hitPolicy')]);
    assert.deepEqual(issues(tbl([], { hitPolicy: undefined })), [bad(m, '/hitPolicy')]);
    assert.deepEqual(issues(tbl([], { hitPolicy: 'unique' })), [bad(m, '/hitPolicy')]);
    assert.deepEqual(issues(tbl([], { hitPolicy: 'first' })), []);
    assert.deepEqual(issues(tbl([], { hitPolicy: 'collect' })), []);
  });
  test('a table needs an output', () => {
    assert.deepEqual(issues(tbl([], { outputs: [] })), [bad('A decision table needs at least one output.', '/outputs')]);
  });
  test('column names are distinct within inputs and within outputs, and each is a text', () => {
    const inp = (...names: unknown[]) => names.map((name) => ({ name, expr: 1 }));
    assert.deepEqual(issues(tbl([], { inputs: inp('a', 'b', 'a') })), [bad('The inputs of a table need different names; "a" is repeated.', '/inputs/2/name')]);
    assert.deepEqual(issues(tbl([], { outputs: [{ name: 'a' }, { name: 'a' }] })), [bad('The outputs of a table need different names; "a" is repeated.', '/outputs/1/name')]);
    assert.deepEqual(issues(tbl([], { inputs: inp('a', 5) })), [bad('The inputs of a table need different names; "5" is repeated.', '/inputs/1/name')]);
    assert.deepEqual(issues(tbl([], { inputs: inp('a', undefined) })), [bad('The inputs of a table need different names; "undefined" is repeated.', '/inputs/1/name')]);
    assert.deepEqual(issues(tbl([], { inputs: [null] })), [bad('The inputs of a table need different names; "undefined" is repeated.', '/inputs/0/name')]);
    assert.deepEqual(issues(tbl([], { outputs: [{ name: 'o' }, null] })), [bad('The outputs of a table need different names; "undefined" is repeated.', '/outputs/1/name')]);
    // an input and an output may share a name; the empty text is a name
    assert.deepEqual(issues(tbl([], { inputs: inp('v'), outputs: [{ name: 'v' }] })), []);
    assert.deepEqual(issues(tbl([], { inputs: inp('') })), []);
  });
  test('reserved output names are refused with their place, and are not also counted as repeats; inputs may use them', () => {
    const r = (name: string, i: number) => bad(`The output name "${name}" is reserved; choose another.`, `/outputs/${i}/name`);
    assert.deepEqual(issues(tbl([], { outputs: [{ name: 'a' }, { name: '__proto__' }] })), [r('__proto__', 1)]);
    assert.deepEqual(issues(tbl([], { outputs: [{ name: 'constructor' }, { name: 'constructor' }] })), [r('constructor', 0), r('constructor', 1)]);
    assert.deepEqual(issues(tbl([], { outputs: [{ name: 'prototype' }] })), [r('prototype', 0)]);
    assert.deepEqual(issues(tbl([], { inputs: [{ name: 'constructor', expr: 1 }, { name: '__proto__', expr: 1 }, { name: 'prototype', expr: 1 }] })), []);
    assert.deepEqual(issues(tbl([], { outputs: [{ name: 'proto' }, { name: 'Constructor' }] })), []);
    // a name that is not a text is not reserved, it is just not a name
    assert.deepEqual(issues(tbl([], { outputs: [{ name: 7 }] })), [bad('The outputs of a table need different names; "7" is repeated.', '/outputs/0/name')]);
  });
  test('the default needs one value per output', () => {
    const d = (n: number, p = 1) => bad(`The default needs ${n} value${n === 1 ? '' : 's'}, one per output.`, '/default');
    assert.deepEqual(issues(tbl([], { default: [1, 2] })), [d(1)]);
    assert.deepEqual(issues(tbl([], { outputs: [{ name: 'a' }, { name: 'b' }], default: [1] })), [d(2)]);
    assert.deepEqual(issues(tbl([], { outputs: [{ name: 'a' }, { name: 'b' }], default: [1, 2, 3] })), [d(2)]);
    assert.deepEqual(issues(tbl([], { default: 'x' })), [d(1)]);
    assert.deepEqual(issues(tbl([], { default: {} })), [d(1)]);
    assert.deepEqual(issues(tbl([], { default: 0 })), [d(1)]);
    assert.deepEqual(issues(tbl([], { default: [1] })), []);
    assert.deepEqual(issues(tbl([], { outputs: [{ name: 'a' }, { name: 'b' }], default: [1, 2] })), []);
    for (const none of [null, undefined, []]) assert.deepEqual(issues(tbl([], { default: none })), [], String(none));
  });
  test('a row needs one test per input and one output per output column', () => {
    assert.deepEqual(issues(tbl([{ tests: [], outputs: [1] }])), [bad('Row 1 has 0 tests but the table has 1 inputs.', '/rows/0/tests')]);
    assert.deepEqual(issues(tbl([{ tests: [null], outputs: [1] }, { tests: [null, null], outputs: [1] }])), [bad('Row 2 has 2 tests but the table has 1 inputs.', '/rows/1/tests')]);
    assert.deepEqual(issues(tbl([{ tests: 'x' as any, outputs: [1] }])), [bad('Row 1 has 0 tests but the table has 1 inputs.', '/rows/0/tests')]);
    assert.deepEqual(issues(tbl([{ tests: [null], outputs: [] }])), [bad('Row 1 has 0 outputs but the table has 1.', '/rows/0/outputs')]);
    assert.deepEqual(issues(tbl([{ tests: [null], outputs: [1] }, { tests: [null], outputs: [1, 2, 3] }])), [bad('Row 2 has 3 outputs but the table has 1.', '/rows/1/outputs')]);
    assert.deepEqual(issues(tbl([{ tests: [null], outputs: 5 as any }])), [bad('Row 1 has 0 outputs but the table has 1.', '/rows/0/outputs')]);
    assert.deepEqual(issues(tbl([null as any])), [bad('Row 1 has 0 tests but the table has 1 inputs.', '/rows/0/tests'), bad('Row 1 has 0 outputs but the table has 1.', '/rows/0/outputs')]);
  });
  test('the cells of a row with the wrong number of tests are not looked at', () => {
    assert.deepEqual(issues(tbl([{ tests: [5, 6], outputs: [1] }])), [bad('Row 1 has 2 tests but the table has 1 inputs.', '/rows/0/tests')]);
  });
  test('every cell form is valid with its own number of operands, and no other', () => {
    const arity: Record<string, number> = { '==': 1, '!=': 1, '<': 1, '<=': 1, '>': 1, '>=': 1, between: 2, in: 1, empty: 0 };
    for (const [op, n] of Object.entries(arity)) {
      const withArgs = (k: number) => issues(tbl([{ tests: [{ [op]: Array.from({ length: k }, () => 1) }], outputs: [1] }]));
      assert.deepEqual(withArgs(n), [], `${op} with ${n}`);
      assert.deepEqual(withArgs(n + 1), [bad('Row 1, column 1: not a valid test.', '/rows/0/tests/0')], `${op} with ${n + 1}`);
      if (n > 0) assert.deepEqual(withArgs(n - 1), [bad('Row 1, column 1: not a valid test.', '/rows/0/tests/0')], `${op} with ${n - 1}`);
    }
  });
  test('cells that are not a one-key object of a known operator are named by row and column', () => {
    const t = (c: unknown, row = 0, col = 0) => issues({ ...tbl([], { inputs: [{ name: 'a', expr: 1 }, { name: 'b', expr: 1 }] }), rows: [...Array.from({ length: row }, () => ({ tests: [null, null], outputs: [1] })), { tests: col === 0 ? [c, null] : [null, c], outputs: [1] }] });
    for (const c of [5, 'x', true, [], [1], {}, { '==': 1, '!=': 2 }, { foo: [1] }, { constructor: [1] }, { toString: [] }, { __proto__x: [] }, { '==': 'a' }, { '==': {} }, undefined])
      assert.deepEqual(t(c), [bad('Row 1, column 1: not a valid test.', '/rows/0/tests/0')], JSON.stringify(c));
    assert.deepEqual(t({ foo: [1] }, 2, 1), [bad('Row 3, column 2: not a valid test.', '/rows/2/tests/1')]);
    assert.deepEqual(t(null, 1, 1), []);
  });
  test('issues come in the order: hit policy, outputs, names, default, then row by row', () => {
    const b = {
      hitPolicy: 'all',
      inputs: [{ name: 'a', expr: 1 }, { name: 'a', expr: 1 }],
      outputs: [{ name: 'o' }, { name: 'o' }],
      default: [1],
      rows: [{ tests: [5, null], outputs: [1] }, { tests: [], outputs: [] }],
    };
    assert.deepEqual(issues(b as any), [
      bad('The hit policy must be "first" or "collect".', '/hitPolicy'),
      bad('The inputs of a table need different names; "a" is repeated.', '/inputs/1/name'),
      bad('The outputs of a table need different names; "o" is repeated.', '/outputs/1/name'),
      bad('The default needs 2 values, one per output.', '/default'),
      bad('Row 1, column 1: not a valid test.', '/rows/0/tests/0'),
      bad('Row 1 has 1 outputs but the table has 2.', '/rows/0/outputs'),
      bad('Row 2 has 0 tests but the table has 2 inputs.', '/rows/1/tests'),
      bad('Row 2 has 0 outputs but the table has 2.', '/rows/1/outputs'),
    ]);
    assert.deepEqual(issues({ ...b, outputs: [] } as any).slice(0, 2), [bad('The hit policy must be "first" or "collect".', '/hitPolicy'), bad('A decision table needs at least one output.', '/outputs')]);
  });
  test('through evaluateRule the same issues become invalid_argument errors, a limit one keeps its limit', () => {
    const r = run(tbl([{ tests: [{ foo: [1] }], outputs: [1] }]));
    assert.deepEqual(r.errors, [{ code: 'invalid_argument', message: 'Row 1, column 1: not a valid test.', path: '/rows/0/tests/0' }]);
    assert.equal(r.value, null);
    const rows = Array.from({ length: 1001 }, () => ({ tests: [null], outputs: [1] }));
    assert.deepEqual(run(tbl(rows)).errors, [{ code: 'limit', message: 'The table has 1,001 rows; the limit is 1,000 (tableRows).', path: '/rows', limit: 'tableRows' }]);
  });
});

describe('[rules] evalDecisionTable: cells', () => {
  test('equality and inequality, text and number', () => {
    assert.equal(matches({ '==': [5] }, 5), true);
    assert.equal(matches({ '==': [5] }, 6), false);
    assert.equal(matches({ '!=': [5] }, 6), true);
    assert.equal(matches({ '!=': [5] }, 5), false);
    assert.equal(matches({ '==': [5.5] }, 5.5), true);
  });
  test('each comparison at, below and above its operand', () => {
    const g = (op: string, below: boolean, at: boolean, above: boolean) => {
      assert.equal(matches({ [op]: [5] }, 4), below, `${op} below`);
      assert.equal(matches({ [op]: [5] }, 5), at, `${op} at`);
      assert.equal(matches({ [op]: [5] }, 6), above, `${op} above`);
    };
    g('<', true, false, false);
    g('<=', true, true, false);
    g('>', false, false, true);
    g('>=', false, true, true);
    g('==', false, true, false);
    g('!=', true, false, true);
  });
  test('between is inclusive at both ends and empty when the bounds are reversed', () => {
    assert.equal(matches({ between: [1, 5] }, 0.99), false);
    assert.equal(matches({ between: [1, 5] }, 1), true);
    assert.equal(matches({ between: [1, 5] }, 3), true);
    assert.equal(matches({ between: [1, 5] }, 5), true);
    assert.equal(matches({ between: [1, 5] }, 5.01), false);
    assert.equal(matches({ between: [5, 1] }, 3), false);
    assert.equal(matches({ between: [5, 1] }, 5), false);
    assert.equal(matches({ between: [3, 3] }, 3), true);
  });
  test('between takes its bounds from the operands, not from the input', () => {
    // lo/hi are not the input: 10 is inside [1, 20] although 10 > 1
    assert.equal(matches({ between: [1, 20] }, 10), true);
    assert.equal(matches({ between: [{ '+': [1, 1] }, { '*': [2, 3] }] }, 6), true);
    assert.equal(matches({ between: [{ '+': [1, 1] }, { '*': [2, 3] }] }, 7), false);
  });
  test('in tests membership; text and number lists', () => {
    assert.equal(matches({ in: [[1, 2, 3]] }, 2), true);
    assert.equal(matches({ in: [[1, 2, 3]] }, 4), false);
    assert.equal(matches({ in: [[]] }, 4), false);
    const txt = (x: unknown) => run(tbl([{ tests: [{ in: [['a', 'b']] }], outputs: [1] }]), { x }, {}, undefined, { x: { type: 'text', required: false } }).table?.matched.length === 1;
    assert.equal(txt('b'), true);
    assert.equal(txt('c'), false);
  });
  test('in needs a list; the error is placed on the operand', () => {
    const r = cell({ in: ['abc'] }, 1);
    assert.deepEqual(r.errors, [{ code: 'type_mismatch', message: '"in" needs a list of values.', path: '/rows/0/tests/0/in/0' }]);
    assert.equal(r.value, null);
    const second = run(tbl([{ tests: [{ '==': [2] }], outputs: [1] }, { tests: [{ in: [5] }], outputs: [2] }]), { x: 1 });
    assert.equal(second.errors[0].path, '/rows/1/tests/0/in/0');
  });
  test('empty matches a missing input, null and the empty text; nothing else', () => {
    assert.equal(matches({ empty: [] }, undefined), true);
    assert.equal(matches({ empty: [] }, null), true);
    assert.equal(matches({ empty: [] }, 0), false);
    assert.equal(matches({ empty: [] }, 1), false);
    const txt = (x: unknown) => run(tbl([{ tests: [{ empty: [] }], outputs: [1] }]), { x }, {}, undefined, { x: { type: 'text', required: false } }).table?.matched.length === 1;
    assert.equal(txt(''), true);
    assert.equal(txt(' '), false);
    assert.equal(txt('a'), false);
    assert.equal(txt('0'), false);
    const bool = (x: unknown) => run(tbl([{ tests: [{ empty: [] }], outputs: [1] }]), { x }, {}, undefined, { x: { type: 'boolean', required: false } }).table?.matched.length === 1;
    assert.equal(bool(false), false);
  });
  test('a null cell matches anything', () => {
    assert.equal(matches(null, 7), true);
    assert.equal(matches(null, null), true);
  });
  test('an undefined cell matches anything (a body that skipped the shape check)', () => {
    const s = openSession({ mode: 'strict', params: Object.create(null), asOf: ASOF, limits: LOGIC_LIMITS } as any);
    const trace: any = {};
    assert.equal(evalDecisionTable(s, tbl([{ tests: [undefined], outputs: [7] }]), { x: 1 }, trace), 7);
    assert.deepEqual(trace.table, { matched: [0], usedDefault: false });
  });
  test('operand expressions and params are evaluated; operand errors are placed on the operand', () => {
    assert.equal(matches({ '>=': [{ '+': [2, 3] }] }, 5), true);
    assert.deepEqual(cell({ '==': [DIV0] }, 1).errors, [{ code: 'division_by_zero', message: 'Division by zero.', path: '/rows/0/tests/0/==/0' }]);
    assert.deepEqual(cell({ '<=': [DIV0] }, 1).errors.map((e) => e.path), ['/rows/0/tests/0/<=/0']);
    // every bad operand is reported, not just the first
    assert.deepEqual(cell({ between: [DIV0, DIV0] }, 1).errors.map((e) => e.path), ['/rows/0/tests/0/between/0', '/rows/0/tests/0/between/1']);
    assert.deepEqual(cell({ between: [1, DIV0] }, 1).errors.map((e) => e.path), ['/rows/0/tests/0/between/1']);
    const r = run(tbl([{ tests: [{ '==': [2] }, ], outputs: [1] }, { tests: [{ '==': [DIV0] }], outputs: [2] }]), { x: 1 });
    assert.equal(r.errors[0].path, '/rows/1/tests/0/==/0');
  });
  test('a comparison the evaluator refuses is an error on the cell, and stops the table', () => {
    const r = run(tbl([{ tests: [{ '==': ['5'] }], outputs: [1] }, { tests: [null], outputs: [2] }]), { x: 5 });
    assert.equal(r.value, null);
    assert.equal(r.errors.length, 1);
    assert.equal(r.errors[0].code, 'type_mismatch');
    assert.equal(r.errors[0].path, '/rows/0/tests/0');
    assert.deepEqual(r.table?.matched, []);
  });
  test('the second column is not tested once the first has failed the row', () => {
    const body = tbl([{ tests: [{ '==': [1] }, { '==': [DIV0] }], outputs: [9] }, { tests: [null, null], outputs: [8] }], { inputs: [{ name: 'x', expr: { var: 'x' } }, { name: 'y', expr: { var: 'y' } }] });
    const r = run(body, { x: 2, y: 3 }, {}, undefined, { x: { type: 'number', required: false }, y: { type: 'number', required: false } });
    assert.deepEqual(r.errors, []);
    assert.equal(r.value, 8);
    assert.deepEqual(r.table?.matched, [1]);
    // both columns must match
    const two = (x: number, y: number) => run(tbl([{ tests: [{ '==': [1] }, { '==': [2] }], outputs: [9] }], { default: [0], inputs: [{ name: 'x', expr: { var: 'x' } }, { name: 'y', expr: { var: 'y' } }] }), { x, y }, {}, undefined, { x: { type: 'number', required: false }, y: { type: 'number', required: false } }).value;
    assert.equal(two(1, 2), 9);
    assert.equal(two(1, 3), 0);
    assert.equal(two(0, 2), 0);
  });
});

describe('[rules] evalDecisionTable: inputs, outputs, hit policies, default', () => {
  const two = { x: { type: 'number', required: false }, y: { type: 'number', required: false } };
  test('every input column is evaluated, and every failing one is reported at its own place', () => {
    const body = { ...tbl([{ tests: [null, null], outputs: [1] }]), inputs: [{ name: 'x', expr: DIV0 }, { name: 'y', expr: DIV0 }] };
    const r = run(body, {}, {}, undefined, two);
    assert.deepEqual(r.errors, [
      { code: 'division_by_zero', message: 'Division by zero.', path: '/inputs/0/expr' },
      { code: 'division_by_zero', message: 'Division by zero.', path: '/inputs/1/expr' },
    ]);
    assert.deepEqual(r.table, { matched: [], usedDefault: false });
    const second = { ...body, inputs: [{ name: 'x', expr: { var: 'x' } }, { name: 'y', expr: DIV0 }] };
    assert.deepEqual(run(second, { x: 1 }, {}, undefined, two).errors.map((e) => e.path), ['/inputs/1/expr']);
  });
  test('first returns the first match and stops; the trace names only that row', () => {
    const r = run(tbl([{ tests: [{ '>=': [1] }], outputs: [10] }, { tests: [{ '>=': [1] }], outputs: [20] }]), { x: 5 });
    assert.equal(r.value, 10);
    assert.deepEqual(r.table, { matched: [0], usedDefault: false });
    const later = run(tbl([{ tests: [{ '>=': [9] }], outputs: [10] }, { tests: [{ '>=': [1] }], outputs: [20] }]), { x: 5 });
    assert.deepEqual(later.table, { matched: [1], usedDefault: false });
    // a row after the match is never evaluated
    const after = run(tbl([{ tests: [null], outputs: [10] }, { tests: [{ '==': [DIV0] }], outputs: [DIV0] }]), { x: 5 });
    assert.deepEqual(after.errors, []);
    assert.equal(after.value, 10);
  });
  test('collect returns every match, in row order, as a list; the trace names them all', () => {
    const body = tbl([{ tests: [{ '>=': [1] }], outputs: [10] }, { tests: [{ '>=': [9] }], outputs: [20] }, { tests: [{ '<=': [5] }], outputs: [30] }], { hitPolicy: 'collect' });
    const r = run(body, { x: 5 }, {}, { type: { list: 'number' } });
    assert.deepEqual(r.value, [10, 30]);
    assert.deepEqual(r.table, { matched: [0, 2], usedDefault: false });
    const none = run(body, { x: 0.5 }, {}, { type: { list: 'number' } });
    assert.deepEqual(none.value, [30]);
    assert.deepEqual(none.table?.matched, [2]);
  });
  test('collect with no match and no default is no_match', () => {
    const body = tbl([{ tests: [{ '>=': [9] }], outputs: [20] }], { hitPolicy: 'collect' });
    assert.deepEqual(run(body, { x: 1 }, {}, { type: { list: 'number' } }).errors, [{ code: 'no_match', message: 'No row of the table matches, and there is no default.', path: '/rows' }]);
  });
  test('several outputs give a record by output name, with their own errors placed per output', () => {
    const body = tbl([{ tests: [null], outputs: [1, 'p'] }], { outputs: [{ name: 'a', type: 'number' }, { name: 'b', type: 'text' }] });
    const out = { type: { record: { a: 'number', b: 'text' } } };
    assert.deepEqual(run(body, {}, {}, out).value, { a: 1, b: 'p' });
    const bad = tbl([{ tests: [null], outputs: [DIV0, DIV0] }], { outputs: [{ name: 'a', type: 'number' }, { name: 'b', type: 'number' }] });
    assert.deepEqual(run(bad, {}, {}, out).errors.map((e) => e.path), ['/rows/0/outputs/0', '/rows/0/outputs/1']);
    const second = tbl([{ tests: [null], outputs: [1, DIV0] }], { outputs: [{ name: 'a', type: 'number' }, { name: 'b', type: 'number' }] });
    assert.deepEqual(run(second, {}, {}, out).errors.map((e) => e.path), ['/rows/0/outputs/1']);
  });
  test('a single output is the bare value', () => {
    assert.equal(run(tbl([{ tests: [null], outputs: [4] }])).value, 4);
  });
  test('the default is used when no row matches: a value for first, a one item list for collect; the trace says so', () => {
    const f = run(tbl([{ tests: [{ '==': [1] }], outputs: [10] }], { default: [99] }), { x: 2 });
    assert.equal(f.value, 99);
    assert.deepEqual(f.table, { matched: [], usedDefault: true });
    const c = run(tbl([{ tests: [{ '==': [1] }], outputs: [10] }], { hitPolicy: 'collect', default: [99] }), { x: 2 }, {}, { type: { list: 'number' } });
    assert.deepEqual(c.value, [99]);
    assert.deepEqual(c.table, { matched: [], usedDefault: true });
    const m = tbl([{ tests: [{ '==': [1] }], outputs: [1, 'p'] }], { hitPolicy: 'collect', outputs: [{ name: 'a', type: 'number' }, { name: 'b', type: 'text' }], default: [7, 'd'] });
    assert.deepEqual(run(m, { x: 2 }, {}, { type: { list: { record: { a: 'number', b: 'text' } } } }).value, [{ a: 7, b: 'd' }]);
  });
  test('the default is not used when a row matches', () => {
    const r = run(tbl([{ tests: [{ '==': [1] }], outputs: [10] }], { default: [99] }), { x: 1 });
    assert.equal(r.value, 10);
    assert.equal(r.table?.usedDefault, false);
    const c = run(tbl([{ tests: [{ '==': [1] }], outputs: [10] }], { hitPolicy: 'collect', default: [99] }), { x: 1 }, {}, { type: { list: 'number' } });
    assert.deepEqual(c.value, [10]);
    assert.equal(c.table?.usedDefault, false);
  });
  test('a failing default is reported at /default/<output>', () => {
    const r = run(tbl([{ tests: [{ '==': [1] }], outputs: [10] }], { default: [DIV0] }), { x: 2 });
    assert.deepEqual(r.errors, [{ code: 'division_by_zero', message: 'Division by zero.', path: '/default/0' }]);
    assert.deepEqual(r.table, { matched: [], usedDefault: true });
    assert.equal(r.value, null);
  });
  test('no default is no_match, placed at /rows; an empty default list and a null default are the same', () => {
    for (const d of [undefined, null, []]) {
      const r = run(tbl([{ tests: [{ '==': [1] }], outputs: [10] }], { default: d }), { x: 2 });
      assert.deepEqual(r.errors, [{ code: 'no_match', message: 'No row of the table matches, and there is no default.', path: '/rows' }]);
      assert.deepEqual(r.table, { matched: [], usedDefault: false });
    }
  });
  test('a failing row output is placed at its row and output, and stops the table', () => {
    const r = run(tbl([{ tests: [{ '==': [1] }], outputs: [1] }, { tests: [null], outputs: [DIV0] }, { tests: [null], outputs: [3] }]), { x: 2 });
    assert.deepEqual(r.errors, [{ code: 'division_by_zero', message: 'Division by zero.', path: '/rows/1/outputs/0' }]);
    assert.deepEqual(r.table, { matched: [1], usedDefault: false });
    const c = run(tbl([{ tests: [null], outputs: [DIV0] }, { tests: [null], outputs: [3] }], { hitPolicy: 'collect' }), { x: 2 }, {}, { type: { list: 'number' } });
    assert.deepEqual(c.errors.map((e) => e.path), ['/rows/0/outputs/0']);
    assert.deepEqual(c.table?.matched, [0]);
  });
});

describe('[rules] evalDecisionTable: limits', () => {
  const nRows = (n: number, out: unknown = 1) => Array.from({ length: n }, () => ({ tests: [null], outputs: [out] }));
  const listOut = { type: { list: 'number' } };
  test('collect stops when the list itself passes outputBytes: 2 bytes for [] and one comma per item', () => {
    const body = tbl(nRows(3), { hitPolicy: 'collect' });
    const at = (limit: number) => run(body, { x: 1 }, { limits: { outputBytes: limit } }, listOut);
    assert.deepEqual(at(8).errors, []);
    assert.deepEqual(at(8).value, [1, 1, 1]);
    assert.deepEqual(at(7).errors, [{ code: 'limit', message: 'A value is larger than 7 bytes (outputBytes).', path: '/rows/2', limit: 'outputBytes' }]);
    const early = at(5).errors;
    assert.deepEqual(early, [{ code: 'limit', message: 'A value is larger than 5 bytes (outputBytes).', path: '/rows/1', limit: 'outputBytes' }]);
    assert.equal(at(7).value, null);
  });
  test('the limit message has thousands separators', () => {
    const body = tbl(nRows(1, 'y'.repeat(2000)), { hitPolicy: 'collect', outputs: [{ name: 'v', type: 'text' }] });
    const r = run(body, { x: 1 }, { limits: { outputBytes: 1000 } }, { type: { list: 'text' } });
    assert.equal(r.errors[0].message, 'A value is larger than 1,000 bytes (outputBytes).');
    assert.equal(r.errors[0].path, '/rows/0');
  });
  const minOps = (b: any, input: Record<string, unknown>, out?: unknown) => {
    for (let L = 1; L < 2000; L++) if (run(b, input, { limits: { ops: L }, trace: false }, out).errors.length === 0) return L;
    return -1;
  };
  test('each row visited costs one op, plus its cell evaluation', () => {
    const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ tests: [{ '==': [i] }], outputs: [i] }));
    assert.equal(minOps(tbl(rows(1)), { x: 0 }), 5);
    assert.equal(minOps(tbl(rows(3)), { x: 2 }), 13);
    assert.equal(minOps(tbl(rows(5)), { x: 4 }), 21);
  });
  test('a collected output costs one op per 128 bytes of its JSON, rounded down', () => {
    const ops = (len: number) => minOps(tbl(nRows(1, 'y'.repeat(len)), { hitPolicy: 'collect', outputs: [{ name: 'v', type: 'text' }] }), { x: 1 }, { type: { list: 'text' } });
    assert.equal(ops(125), 2); // 127 bytes
    assert.equal(ops(126), 3); // 128 bytes
    assert.equal(ops(253), 3); // 255 bytes
    assert.equal(ops(254), 4); // 256 bytes
    // a first-hit table does not weigh its result
    assert.equal(minOps(tbl(nRows(1, 'y'.repeat(300)), { outputs: [{ name: 'v', type: 'text' }] }), { x: 1 }, { type: 'text' }), 2);
  });
});

// ---- checkTable: unreachable rows ---------------------------------------------------------------------------------------

/** A first-hit table of `cols` input columns whose rows are the given cell lists; `default` set unless overridden. */
const grid = (rows: unknown[][], cols = 1, extra: Record<string, unknown> = {}): any => ({
  hitPolicy: 'first',
  inputs: Array.from({ length: cols }, (_, c) => ({ name: `c${c}`, expr: { var: `c${c}` } })),
  outputs: [{ name: 'v', type: 'number' }],
  rows: rows.map((tests, r) => ({ tests, outputs: [r] })),
  default: [-1],
  ...extra,
});
const unreachable = (b: any, params: Record<string, unknown> = {}) => checkTable(b, params).filter((p) => p.code === 'unreachable_row');
/** Is row 2 hidden by row 1 when they test one column with `a` then `b`? */
const hides = (a: unknown, b: unknown, params: Record<string, unknown> = {}) => unreachable(grid([[a], [b]]), params).length === 1;

describe('[rules] checkTable: unreachable rows', () => {
  test('the problem names both rows, the level, the code and the place', () => {
    assert.deepEqual(checkTable(grid([[null], [{ '==': [1] }]]), {}), [
      { level: 'error', code: 'unreachable_row', message: 'Row 2 can never be reached: row 1 already matches everything it matches.', path: '/rows/1' },
    ]);
  });
  test('each hidden row is reported once, against the first row that hides it', () => {
    const p = checkTable(grid([[{ '>=': [0] }], [{ '>=': [5] }], [{ '>=': [6] }], [{ '<': [0] }]]), {});
    assert.deepEqual(p.map((x) => [x.path, x.message]), [
      ['/rows/1', 'Row 2 can never be reached: row 1 already matches everything it matches.'],
      ['/rows/2', 'Row 3 can never be reached: row 1 already matches everything it matches.'],
    ]);
    const later = checkTable(grid([[{ '>=': [10] }], [{ '>=': [0] }], [{ '>=': [11] }]]), {}); // rows 1 and 2 both hide row 3: the first wins
    assert.deepEqual(later.map((x) => x.message), ['Row 3 can never be reached: row 1 already matches everything it matches.']);
    const third = checkTable(grid([[{ '<': [0] }], [{ '>': [100] }], [{ '>': [200] }]]), {});
    assert.deepEqual(third.map((x) => x.message), ['Row 3 can never be reached: row 2 already matches everything it matches.']);
  });
  test('only a first-hit table has unreachable rows', () => {
    assert.deepEqual(checkTable(grid([[null], [null]], 1, { hitPolicy: 'collect' }), {}), []);
    assert.deepEqual(checkTable(grid([[null], [null]], 1, { hitPolicy: 'all' }), {}), []);
  });
  test('a row hidden in every column of several is reported; one open column is enough to be reachable', () => {
    assert.equal(unreachable(grid([[null, { '>=': [0] }], [{ '==': [1] }, { '>=': [5] }]], 2)).length, 1);
    assert.equal(unreachable(grid([[{ '<': [1] }, null], [null, null]], 2)).length, 0);
    assert.equal(unreachable(grid([[null, { '<': [1] }], [{ '==': [1] }, { '>=': [5] }]], 2)).length, 0);
    assert.equal(unreachable(grid([[{ '==': [1] }, null], [{ '==': [2] }, null]], 2)).length, 0);
  });
  test('any covers everything, including a cell it cannot analyse; none covers nothing but is covered by everything', () => {
    assert.equal(hides(null, null), true);
    assert.equal(hides(null, { '==': [1] }), true);
    assert.equal(hides(null, { empty: [] }), true);
    assert.equal(hides(null, { '>': [{ var: 'c0' }] }), true); // b cannot be analysed, a is "any"
    assert.equal(hides({ '==': [1] }, null), false);
    assert.equal(hides({ '>': [{ var: 'c0' }] }, null), false);
    assert.equal(hides({ between: [5, 1] }, { between: [5, 1] }), true);
    assert.equal(hides({ '==': [1] }, { between: [5, 1] }), true);
    assert.equal(hides({ between: [5, 1] }, { '==': [1] }), false);
    assert.equal(hides({ between: [5, 1] }, null), false);
  });
  test('cells that cannot be analysed never hide a row, and a row behind one is reachable', () => {
    const dyn = { '>=': [{ var: 'c0' }] };
    assert.equal(hides(dyn, dyn), false);
    assert.equal(hides(dyn, { '>=': [1] }), false);
    assert.equal(hides({ '>=': [1] }, dyn), false);
    for (const odd of [5, 'x', true, { foo: [1] }, { '==': 5 }, {}, { in: [5] }, { '==': [[1, 2]] }, { '!=': [[1]] }, { '<': [[1]] }, { '<': [true] }, { '<': [null] }, { '>': [{ var: 'z' }] }])
      assert.equal(hides(odd, odd), false, JSON.stringify(odd));
    assert.equal(hides(null, 5), true);
  });
  test('empty covers empty and sets made only of empties', () => {
    const e = { empty: [] };
    assert.equal(hides(e, e), true);
    assert.equal(hides(e, { '==': [''] }), true);
    assert.equal(hides(e, { '==': [null] }), true);
    assert.equal(hides(e, { in: [['', null]] }), true);
    assert.equal(hides(e, { in: [['', 'x']] }), false);
    assert.equal(hides(e, { in: [[]] }), true);
    assert.equal(hides(e, { '==': ['x'] }), false);
    assert.equal(hides(e, { '!=': [''] }), false);
    assert.equal(hides(e, { '<': [5] }), false);
  });
  test('what covers empty: a set with both empties, or a not-set without any', () => {
    const e = { empty: [] };
    assert.equal(hides({ in: [[null, '']] }, e), true);
    assert.equal(hides({ in: [['']] }, e), false);
    assert.equal(hides({ in: [[null]] }, e), false);
    assert.equal(hides({ in: [['', 'x', null]] }, e), true);
    assert.equal(hides({ '==': [''] }, e), false);
    assert.equal(hides({ '!=': ['x'] }, e), true);
    assert.equal(hides({ '!=': [5] }, e), true);
    assert.equal(hides({ '!=': [''] }, e), false);
    assert.equal(hides({ '!=': [null] }, e), false);
    assert.equal(hides({ '>=': [1] }, e), false);
    assert.equal(hides({ between: [1, 2] }, e), false);
  });
  test('a set covers a set that is inside it, comparing loosely', () => {
    assert.equal(hides({ in: [[1, 2, 3]] }, { '==': [2] }), true);
    assert.equal(hides({ in: [[1, 2, 3]] }, { in: [[3, 1]] }), true);
    assert.equal(hides({ in: [[1, 2, 3]] }, { in: [[3, 4]] }), false);
    assert.equal(hides({ '==': [1] }, { in: [[1, 1]] }), true);
    assert.equal(hides({ '==': [1] }, { '==': [2] }), false);
    assert.equal(hides({ in: [['5']] }, { '==': [5] }), true);
    assert.equal(hides({ in: [[5]] }, { '==': ['5'] }), true);
    assert.equal(hides({ in: [['a', 'b']] }, { '==': ['b'] }), true);
    assert.equal(hides({ in: [['a', 'b']] }, { '==': ['c'] }), false);
    assert.equal(hides({ in: [[1, 2]] }, { '==': [true] }), false);
    assert.equal(hides({ in: [[true]] }, { '==': ['true'] }), true);
  });
  test('a set covers an interval only when it is a single point of it', () => {
    assert.equal(hides({ '==': [2] }, { between: [2, 2] }), true);
    assert.equal(hides({ in: [[1, 2]] }, { between: [2, 2] }), true);
    assert.equal(hides({ '==': [3] }, { between: [2, 2] }), false);
    assert.equal(hides({ '==': [2] }, { between: [2, 3] }), false);
    assert.equal(hides({ '==': [2] }, { '<=': [2] }), false);
    assert.equal(hides({ '==': [2] }, { '>=': [2] }), false);
    assert.equal(hides({ '==': ['a'] }, { between: ['a', 'a'] }), true);
    assert.equal(hides({ '==': ['a'] }, { between: ['a', 'b'] }), false);
    assert.equal(hides({ '==': [2] }, { between: ['a', 'a'] }), false);
    assert.equal(hides({ '==': [2] }, { '!=': [2] }), false);
    assert.equal(hides({ '==': [2] }, { empty: [] }), false);
  });
  test('a not-set covers what avoids its values', () => {
    assert.equal(hides({ '!=': [3] }, { '==': [4] }), true);
    assert.equal(hides({ '!=': [3] }, { '==': [3] }), false);
    assert.equal(hides({ '!=': [3] }, { in: [[4, 5]] }), true);
    assert.equal(hides({ '!=': [3] }, { in: [[4, 3]] }), false);
    assert.equal(hides({ '!=': [3] }, { '!=': [3] }), true);
    assert.equal(hides({ '!=': [3] }, { '!=': [4] }), false);
    assert.equal(hides({ '!=': [3] }, { '<': [2] }), true);
    assert.equal(hides({ '!=': [3] }, { '<': [3] }), true);
    assert.equal(hides({ '!=': [3] }, { '<=': [3] }), false);
    assert.equal(hides({ '!=': [3] }, { '>': [3] }), true);
    assert.equal(hides({ '!=': [3] }, { '>=': [3] }), false);
    assert.equal(hides({ '!=': [3] }, { between: [4, 9] }), true);
    assert.equal(hides({ '!=': [3] }, { between: [1, 9] }), false);
    assert.equal(hides({ '!=': ['m'] }, { '<': ['a'] }), true);
    assert.equal(hides({ '!=': [null] }, { '<': [5] }), true);
    assert.equal(hides({ '!=': [true] }, { '<': [5] }), true);
    assert.equal(hides({ '!=': [3] }, { empty: [] }), true);
    assert.equal(hides({ '!=': [3] }, null), false);
  });
  test('an interval covers the points inside it and the intervals inside it', () => {
    assert.equal(hides({ '>=': [0] }, { '==': [5] }), true);
    assert.equal(hides({ '>=': [0] }, { '==': [-1] }), false);
    assert.equal(hides({ '>=': [0] }, { in: [[1, 2]] }), true);
    assert.equal(hides({ '>=': [0] }, { in: [[1, -2]] }), false);
    assert.equal(hides({ '>=': [0] }, { in: [[1, null]] }), false);
    assert.equal(hides({ '>=': [0] }, { in: [[1, true]] }), false);
    assert.equal(hides({ '>=': [0] }, { in: [[1, 'a']] }), false);
    assert.equal(hides({ '>': [0] }, { '==': [0] }), false);
    assert.equal(hides({ '>=': [0] }, { '==': [0] }), true);
    assert.equal(hides({ '<': [0] }, { '==': [0] }), false);
    assert.equal(hides({ '<=': [0] }, { '==': [0] }), true);
    assert.equal(hides({ '>=': [0] }, { '!=': [5] }), false);
    assert.equal(hides({ '>=': [0] }, { empty: [] }), false);
    assert.equal(hides({ '>=': [0] }, null), false);
  });
  test('interval against interval: lower bounds', () => {
    assert.equal(hides({ '>=': [5] }, { '>=': [4] }), false);
    assert.equal(hides({ '>=': [5] }, { '>=': [5] }), true);
    assert.equal(hides({ '>=': [5] }, { '>=': [6] }), true);
    assert.equal(hides({ '>': [5] }, { '>=': [5] }), false);
    assert.equal(hides({ '>': [5] }, { '>': [5] }), true);
    assert.equal(hides({ '>=': [5] }, { '>': [5] }), true);
    assert.equal(hides({ '>': [5] }, { '>': [6] }), true);
    assert.equal(hides({ '>': [5] }, { '>': [4] }), false);
    assert.equal(hides({ '>=': [5] }, { '<=': [9] }), false); // b has no lower bound
    assert.equal(hides({ '>=': [5] }, { between: [5, 9] }), true);
    assert.equal(hides({ '>=': [5] }, { between: [4, 9] }), false);
  });
  test('interval against interval: upper bounds', () => {
    assert.equal(hides({ '<=': [5] }, { '<=': [6] }), false);
    assert.equal(hides({ '<=': [5] }, { '<=': [5] }), true);
    assert.equal(hides({ '<=': [5] }, { '<=': [4] }), true);
    assert.equal(hides({ '<': [5] }, { '<=': [5] }), false);
    assert.equal(hides({ '<': [5] }, { '<': [5] }), true);
    assert.equal(hides({ '<=': [5] }, { '<': [5] }), true);
    assert.equal(hides({ '<': [5] }, { '<': [4] }), true);
    assert.equal(hides({ '<': [5] }, { '<': [6] }), false);
    assert.equal(hides({ '<=': [5] }, { '>=': [1] }), false); // b has no upper bound
    assert.equal(hides({ '<=': [5] }, { between: [1, 5] }), true);
    assert.equal(hides({ '<=': [5] }, { between: [1, 6] }), false);
  });
  test('interval against interval: both bounds, and mixed kinds', () => {
    assert.equal(hides({ between: [0, 10] }, { between: [2, 5] }), true);
    assert.equal(hides({ between: [0, 10] }, { between: [-1, 5] }), false);
    assert.equal(hides({ between: [0, 10] }, { between: [2, 11] }), false);
    assert.equal(hides({ between: [0, 10] }, { between: [0, 10] }), true);
    assert.equal(hides({ between: [0, 10] }, { '>=': [2] }), false);
    assert.equal(hides({ between: [0, 10] }, { '<=': [2] }), false);
    assert.equal(hides({ '>=': [5] }, { '>=': ['a'] }), false); // a number bound and a text bound do not order
    assert.equal(hides({ '<=': [5] }, { '<=': ['a'] }), false);
    assert.equal(hides({ '>=': ['a'] }, { '>=': ['b'] }), true);
    assert.equal(hides({ '>=': ['b'] }, { '>=': ['a'] }), false);
    assert.equal(hides({ '<=': ['b'] }, { '<=': ['a'] }), true);
    assert.equal(hides({ '<=': ['2026-01-31'] }, { '<=': ['2026-01-02'] }), true);
    assert.equal(hides({ '>=': [0] }, { '!=': [0] }), false);
  });
  test('a text bound is orderable unless it looks like a number', () => {
    assert.equal(hides({ '>=': ['5a'] }, { '>=': ['5b'] }), true);
    assert.equal(hides({ '>=': ['a5'] }, { '>=': ['a6'] }), true);
    assert.equal(hides({ '>=': ['5.'] }, { '>=': ['5.1'] }), false); // "5.1" is a number
    assert.equal(hides({ '>=': ['.5'] }, { '>=': ['.6'] }), true);
    assert.equal(hides({ '>=': [' 5'] }, { '>=': [' 6'] }), true);
    assert.equal(hides({ '>=': ['5 '] }, { '>=': ['6 '] }), true);
    assert.equal(hides({ '>=': ['-4x'] }, { '>=': ['-5x'] }), true);
    assert.equal(hides({ '>=': ['x-4'] }, { '>=': ['x-5'] }), true);
    for (const n of ['5', '55', '-5', '-55', '5.5', '5.55', '-5.55', '0']) assert.equal(hides({ '>=': [n] }, { '>=': [n] }), false, n);
    assert.equal(hides({ '>=': ['5'] }, { '>=': ['6'] }), false);
    assert.equal(hides({ between: ['5', '6'] }, { between: ['5', '6'] }), false);
    assert.equal(hides({ between: ['a', '6'] }, { between: ['a', '6'] }), false);
    assert.equal(hides({ between: ['6', 'a'] }, { between: ['6', 'a'] }), false);
  });
  test('between with both ends text or both numbers; a mix is not analysed; reversed is none', () => {
    assert.equal(hides({ between: ['a', 'c'] }, { between: ['b', 'c'] }), true);
    assert.equal(hides({ between: [1, 'a'] }, { between: [1, 'a'] }), false);
    assert.equal(hides({ between: ['a', 1] }, { between: ['a', 1] }), false);
    assert.equal(hides({ between: [null, 3] }, { between: [null, 3] }), false);
    assert.equal(hides({ between: [3, null] }, { between: [3, null] }), false);
    assert.equal(hides({ between: [3, true] }, { between: [3, true] }), false);
    assert.equal(hides({ between: ['c', 'a'] }, { '==': ['b'] }), false);
    assert.equal(hides({ '==': ['b'] }, { between: ['c', 'a'] }), true);
  });
  test('comparison operands that are not orderable are not analysed', () => {
    for (const op of ['<', '<=', '>', '>=']) {
      for (const bad of [null, true, false, [1], [], '7', '-7.5'])
        assert.equal(hides({ [op]: [bad] }, { [op]: [bad] }), false, `${op} ${JSON.stringify(bad)}`);
      assert.equal(hides({ [op]: [1] }, { [op]: [1] }), true, op);
      assert.equal(hides({ [op]: ['x'] }, { [op]: ['x'] }), true, op);
    }
  });
  test('params are constants: an operand can be a param, by name or in a list, plain or stored with its type', () => {
    const p = { lim: 5 };
    assert.equal(hides({ '>=': [{ param: 'lim' }] }, { '>=': [6] }, p), true);
    assert.equal(hides({ '>=': [{ param: 'lim' }] }, { '>=': [4] }, p), false);
    assert.equal(hides({ '>=': [{ param: ['lim'] }] }, { '>=': [6] }, p), true);
    assert.equal(hides({ '>=': [{ param: ['lim', 'extra'] }] }, { '>=': [6] }, p), true);
    assert.equal(hides({ '>=': [{ param: 'lim' }] }, { '>=': [6] }, { lim: { type: 'currency', value: 5 } }), true);
    assert.equal(hides({ '>=': [{ param: 'lim' }] }, { '>=': [4] }, { lim: { type: 'currency', value: 5 } }), false);
    assert.equal(hides({ '>=': [6] }, { '>=': [{ param: 'lim' }] }, { lim: { type: 'number', value: 7 } }), true);
    assert.equal(hides({ in: [[{ param: 'lim' }, 1]] }, { '==': [5] }, p), true);
    assert.equal(hides({ in: [{ param: 'tags' }] }, { '==': ['b'] }, { tags: ['a', 'b'] }), true);
    assert.equal(hides({ '==': [{ param: 'name' }] }, { '==': ['x'] }, { name: 'x' }), true);
    assert.equal(hides({ '==': [{ param: 'flag' }] }, { '==': [true] }, { flag: true }), true);
    assert.equal(hides({ '==': [{ param: 'none' }] }, { empty: [] }, { none: null }), false);
    // not constants
    assert.equal(hides({ '>=': [{ param: 'nope' }] }, { '>=': [{ param: 'nope' }] }, p), false);
    assert.equal(hides({ '>=': [{ param: 7 }] }, { '>=': [{ param: 7 }] }, p), false);
    assert.equal(hides({ '>=': [{ param: [7] }] }, { '>=': [{ param: [7] }] }, p), false);
    assert.equal(hides({ '>=': [{ param: 'lim', other: 1 }] }, { '>=': [{ param: 'lim', other: 1 }] }, p), false);
    assert.equal(hides({ '>=': [{ other: 'lim' }] }, { '>=': [{ other: 'lim' }] }, p), false);
    assert.equal(hides({ '>=': [{ param: 'lim' }] }, { '>=': [{ param: 'lim' }] }, { lim: { type: 'number' } }), false);
    assert.equal(hides({ '>=': [{ param: 'lim' }] }, { '>=': [{ param: 'lim' }] }, { lim: { value: 5 } }), false);
    assert.equal(hides({ '>=': [{ param: 'toString' }] }, { '>=': [{ param: 'toString' }] }, {}), false);
    assert.equal(hides({ '>=': [{ param: 'lim' }] }, { '>=': [{ param: 'lim' }] }, null as any), false);
  });
  test('a param whose value is itself a param reference is followed', () => {
    assert.equal(hides({ '>=': [{ param: 'a' }] }, { '>=': [6] }, { a: { param: 'b' }, b: 5 }), true);
  });
  test('operands that are not finite numbers are not constants', () => {
    for (const bad of [Infinity, NaN, 1e400]) assert.equal(hides({ '>=': [bad] }, { '>=': [bad] }), false, String(bad));
    assert.equal(hides({ in: [[1, Infinity]] }, { '==': [1] }), false);
  });
  test('lists in lists, and lists holding anything but constants, are not constants', () => {
    assert.equal(hides({ in: [[1, [2]]] }, { '==': [1] }), false);
    assert.equal(hides({ in: [[1, { var: 'z' }]] }, { '==': [1] }), false);
    assert.equal(hides({ in: [[1, { '+': [1, 1] }]] }, { '==': [1] }), false);
    assert.equal(hides({ in: [[1, undefined]] }, { '==': [1] }), true); // undefined reads as empty
    assert.equal(hides({ in: [[1, null]] }, { '==': [1] }), true);
  });
  test('a body without rows or inputs gives no problems', () => {
    assert.deepEqual(checkTable({ ...grid([[null]]), rows: undefined } as any, {}), []);
    assert.deepEqual(checkTable({ ...grid([[null]]), inputs: undefined } as any, {}), []);
    assert.deepEqual(checkTable({ ...grid([[null]]), rows: 'x' } as any, {}), []);
    assert.deepEqual(checkTable({ ...grid([[null]]), inputs: {} } as any, {}), []);
  });
  test('a table of more than 1000 rows is left to the shape check; 1000 is checked', () => {
    const rows = (n: number) => Array.from({ length: n }, () => [null]);
    assert.equal(checkTable(grid(rows(1001)), {}).length, 0);
    assert.equal(checkTable(grid(rows(1000)), {}).length, 999);
    assert.equal(checkTable(grid(rows(1001), 1, { default: null }), {}).length, 0);
  });
  test('a row without tests reads as "any" in every column', () => {
    const b = grid([[{ '==': [1] }], [{ '==': [1] }]]);
    b.rows[0] = null;
    assert.deepEqual(unreachable(b).map((p) => p.path), ['/rows/1']);
    const c = grid([[{ '==': [1] }], [{ '==': [1] }]]);
    c.rows[0] = { outputs: [1] };
    assert.deepEqual(unreachable(c).map((p) => p.path), ['/rows/1']);
  });
});

// ---- checkTable: gaps ---------------------------------------------------------------------------------------------------

const noDefault = (rows: unknown[][], cols = 1, extra: Record<string, unknown> = {}) => grid(rows, cols, { default: null, hitPolicy: 'collect', ...extra });
const gaps = (b: any, columns?: any[], params: Record<string, unknown> = {}) => checkTable(b, params, columns).filter((p) => p.code.startsWith('table_gap'));
/** The example of the first gap, or the problem code when it is not a plain gap; 'none' when the table is complete. */
const gapOf = (b: any, columns?: any[], params: Record<string, unknown> = {}): string => {
  const g = gaps(b, columns, params);
  if (g.length === 0) return 'none';
  assert.equal(g.length, 1);
  assert.equal(g[0].level, 'warning');
  assert.equal(g[0].path, '/rows');
  if (g[0].code !== 'table_gap') return g[0].code;
  const m = /^No row matches (.*), and there is no default\.$/.exec(g[0].message);
  assert.ok(m, g[0].message);
  return m[1];
};
const NUM = [{ kind: 'number' }];

describe('[rules] checkTable: gaps', () => {
  test('with a default there is no gap check, and the unreachable errors are all that is reported', () => {
    assert.deepEqual(checkTable(grid([[{ '>=': [5] }]]), {}), []);
    assert.deepEqual(checkTable(grid([[{ '>=': [5] }]], 1, { default: [0] }), {}), []);
    assert.deepEqual(checkTable(grid([], 1, { default: [0] }), {}), []);
    assert.equal(checkTable(grid([[null], [null]]), {}).length, 1);
  });
  test('a null, missing or empty-list default is no default', () => {
    for (const d of [null, undefined, []]) {
      const p = checkTable(grid([[{ '>=': [5] }]], 1, { default: d }), {});
      assert.equal(p.length, 1, JSON.stringify(d));
      assert.equal(p[0].code, 'table_gap');
    }
  });
  test('no rows and no default: no input matches', () => {
    assert.deepEqual(checkTable(grid([], 1, { default: null }), {}), [
      { level: 'warning', code: 'table_gap', message: 'The table has no rows and no default, so no input matches.', path: '/rows' },
    ]);
  });
  test('the gap is a warning with the first uncovered example, per column name', () => {
    assert.deepEqual(checkTable(noDefault([[{ '>=': [5] }]]), {}), [
      { level: 'warning', code: 'table_gap', message: 'No row matches c0 = 4 (just below 5), and there is no default.', path: '/rows' },
    ]);
  });
  test('an unreachable error and a gap warning are both reported, errors first', () => {
    const p = checkTable(grid([[null], [{ '==': [1] }]], 1, { default: null }), {});
    assert.deepEqual(p.map((x) => x.code), ['unreachable_row']);
    const q = checkTable(grid([[{ '>=': [5] }], [{ '>=': [6] }]], 1, { default: null }), {});
    assert.deepEqual(q.map((x) => [x.level, x.code]), [['error', 'unreachable_row'], ['warning', 'table_gap']]);
  });
  test('number candidates: just below, the value, just above, and between neighbours', () => {
    assert.equal(gapOf(noDefault([[{ '>=': [5] }]])), 'c0 = 4 (just below 5)');
    assert.equal(gapOf(noDefault([[{ '<': [5] }]])), 'c0 = 5');
    assert.equal(gapOf(noDefault([[{ '<': [5] }], [{ '>': [5] }]])), 'c0 = 5');
    assert.equal(gapOf(noDefault([[{ '<=': [3] }], [{ '>=': [5] }]])), 'c0 = 4 (just above 3)');
    assert.equal(gapOf(noDefault([[{ '<=': [3] }], [{ '>': [3] }]])), 'none');
    assert.equal(gapOf(noDefault([[{ '<=': [3] }], [{ '>=': [3] }]])), 'none');
    assert.equal(gapOf(noDefault([[{ '<=': [2] }], [{ '==': [3] }], [{ '==': [7] }], [{ '>=': [8] }]])), 'c0 = 2.5 (between 2 and 3)');
    assert.equal(gapOf(noDefault([[{ '<=': [2] }], [{ '==': [3] }], [{ between: [4, 7] }], [{ '>=': [8] }]])), 'c0 = 2.5 (between 2 and 3)');
  });
  test('numbers are tried in order whatever the order of the rows', () => {
    assert.equal(gapOf(noDefault([[{ '==': [10] }], [{ '==': [2] }]])), 'c0 = 1 (just below 2)');
    assert.equal(gapOf(noDefault([[{ '==': [2] }], [{ '==': [10] }]])), 'c0 = 1 (just below 2)');
    assert.equal(gapOf(noDefault([[{ '>=': [10] }], [{ '>=': [2] }]])), 'c0 = 1 (just below 2)');
  });
  test('the step is the smallest decimal place of the thresholds, up to 6', () => {
    assert.equal(gapOf(noDefault([[{ '>=': [0.5] }]])), 'c0 = 0.4 (just below 0.5)');
    assert.equal(gapOf(noDefault([[{ '>=': [0.25] }]])), 'c0 = 0.24 (just below 0.25)');
    assert.equal(gapOf(noDefault([[{ '>=': [0.25] }], [{ '<': [0.1] }]])), 'c0 = 0.1');
    assert.equal(gapOf(noDefault([[{ '>=': [0.1234567] }]])), 'c0 = 0.1234557 (just below 0.1234567)');
    assert.equal(gapOf(noDefault([[{ '>=': [10] }]])), 'c0 = 9 (just below 10)');
    assert.equal(gapOf(noDefault([[{ '>=': [-3] }]])), 'c0 = -4 (just below -3)');
    assert.equal(gapOf(noDefault([[{ '>': [1.5] }, ], [{ '<': [1.5] }]])), 'c0 = 1.5');
    assert.equal(gapOf(noDefault([[{ '<=': [0.2] }], [{ '>=': [0.4] }]])), 'c0 = 0.3 (just above 0.2)');
  });
  test('a half-way point between neighbours is tried when the step would skip it', () => {
    assert.equal(gapOf(noDefault([[{ '<=': [1] }], [{ '==': [2] }], [{ '>=': [3] }]])), 'c0 = 1.5 (between 1 and 2)');
    assert.equal(gapOf(noDefault([[{ '<=': [0] }], [{ '==': [0.5] }], [{ '>=': [1] }]])), 'c0 = 0.1 (just above 0)');
  });
  test('without column information the kind of the thresholds decides; a number column is not tried with true or empty', () => {
    assert.equal(gapOf(noDefault([[{ '<': [5] }], [{ '>=': [5] }]])), 'none');
    assert.equal(gapOf(noDefault([[{ '<': [5] }], [{ '>=': [5] }]]), [undefined]), 'none');
    assert.equal(gapOf(noDefault([[{ '<': [5] }], [{ '>=': [5] }]]), []), 'none');
  });
  test('a nullable column is also tried with empty, unless a row accepts empty', () => {
    const rows = [[{ '<': [5] }], [{ '>=': [5] }]];
    assert.equal(gapOf(noDefault(rows), [{ kind: 'number', nullable: true }]), 'c0 = empty');
    assert.equal(gapOf(noDefault(rows), [{ kind: 'number', nullable: false }]), 'none');
    assert.equal(gapOf(noDefault(rows), [{ kind: 'number' }]), 'none');
    assert.equal(gapOf(noDefault(rows), [{ nullable: true }]), 'c0 = empty');
    assert.equal(gapOf(noDefault([...rows, [{ empty: [] }]]), [{ kind: 'number', nullable: true }]), 'none');
    assert.equal(gapOf(noDefault([...rows, [null]]), [{ kind: 'number', nullable: true }]), 'none');
  });
  test('a cell that tests for empty makes empty a value to try', () => {
    assert.equal(gapOf(noDefault([[{ '<': [5] }], [{ '>=': [5] }], [{ '==': [null] }]])), 'none');
    assert.equal(gapOf(noDefault([[{ '<': [5] }], [{ '>=': [5] }], [{ '!=': [null] }]])), 'c0 = empty');
    assert.equal(gapOf(noDefault([[{ '<': [5] }], [{ '>=': [5] }], [{ in: [[null, 1]] }]])), 'none');
    assert.equal(gapOf(noDefault([[{ '<': [5] }], [{ '>=': [5] }], [{ '==': [''] }]])), 'c0 = "\\u0000" (just above "")'); // numbers and a text: the kind is unknown, so texts are tried too
    assert.equal(gapOf(noDefault([[{ '>=': [5] }], [{ empty: [] }]])), 'c0 = 4 (just below 5)');
  });
  test('an empty cell only table: every kind of value is tried when the kind is unknown', () => {
    assert.equal(gapOf(noDefault([[{ empty: [] }]])), 'c0 = true');
    assert.equal(gapOf(noDefault([[{ empty: [] }]]), [{ kind: 'number' }]), 'c0 = 0 (any number)');
    assert.equal(gapOf(noDefault([[{ empty: [] }]]), [{ kind: 'boolean' }]), 'c0 = true');
    assert.equal(gapOf(noDefault([[{ empty: [] }]]), [{ kind: 'date' }]), 'c0 = "2000-01-01" (any date)');
    assert.equal(gapOf(noDefault([[{ empty: [] }]]), [{ kind: 'text' }]), 'c0 = "\\u0000" (below every threshold)');
    assert.equal(gapOf(noDefault([[{ empty: [] }], [{ in: [[true, false]] }]])), 'none');
  });
  test('boolean columns try true and false', () => {
    assert.equal(gapOf(noDefault([[{ '==': [true] }]])), 'c0 = false');
    assert.equal(gapOf(noDefault([[{ '==': [false] }]])), 'c0 = true');
    assert.equal(gapOf(noDefault([[{ '==': [true] }], [{ '==': [false] }]])), 'none');
    assert.equal(gapOf(noDefault([[{ '==': [true] }]]), [{ kind: 'boolean' }]), 'c0 = false');
    assert.equal(gapOf(noDefault([[{ '==': [true] }], [{ '==': [false] }]]), [{ kind: 'boolean', nullable: true }]), 'c0 = empty');
    assert.equal(gapOf(noDefault([[{ '==': [true] }], [{ '!=': [true] }]])), 'none');
  });
  test('a boolean is not tried in a number or text column', () => {
    assert.equal(gapOf(noDefault([[{ '<': [5] }], [{ '>=': [5] }]]), [{ kind: 'number' }]), 'none');
    assert.equal(gapOf(noDefault([[{ '==': [true] }]]), [{ kind: 'number' }]), 'c0 = 0 (any number)');
    assert.equal(gapOf(noDefault([[{ '==': [true] }]]), [{ kind: 'text' }]), 'c0 = "\\u0000" (below every threshold)');
  });
  test('text candidates: each threshold, just above it, below every threshold, and the empty text', () => {
    assert.equal(gapOf(noDefault([[{ '<=': ['a'] }], [{ '>=': ['c'] }]])), 'c0 = "a\\u0000" (just above "a")');
    assert.equal(gapOf(noDefault([[{ '>=': ['b'] }]])), 'c0 = "\\u0000" (below every threshold)');
    assert.equal(gapOf(noDefault([[{ '>=': ['b'] }], [{ '<': ['b'] }]])), 'none');
    assert.equal(gapOf(noDefault([[{ '==': ['b'] }], [{ '==': ['a'] }]])), 'c0 = "a\\u0000" (just above "a")');
    assert.equal(gapOf(noDefault([[{ '<': ['b'] }], [{ '>': ['b'] }]])), 'c0 = "b"');
    assert.equal(gapOf(noDefault([[{ '<': ['b'] }], [{ '>=': ['b'] }]])), 'none');
    assert.equal(gapOf(noDefault([[{ '<': ['b'] }], [{ '>=': ['b'] }]]), [{ kind: 'text' }]), 'none');
  });
  test('a text column that cannot be empty still tries the empty text', () => {
    // "" sorts below every other text, so a table starting at "a" misses it
    assert.equal(gapOf(noDefault([[{ '>=': ['a'] }]]), [{ kind: 'text' }]), 'c0 = "\\u0000" (below every threshold)');
    assert.equal(gapOf(noDefault([[{ '>=': ['\u0000'] }]]), [{ kind: 'text' }]), 'c0 = "" (the empty text)');
    assert.equal(gapOf(noDefault([[{ '>=': ['\u0000'] }]])), 'c0 = "" (the empty text)');
  });
  test('a text column given only numbers or nothing to test is tried with the text placeholders', () => {
    assert.equal(gapOf(noDefault([[{ '==': [1] }]]), [{ kind: 'text' }]), 'c0 = "\\u0000" (below every threshold)');
  });
  test('a number column given text thresholds only gets a stand-in number', () => {
    assert.equal(gapOf(noDefault([[{ '>=': ['a'] }]]), [{ kind: 'number' }]), 'c0 = 0 (any number)');
    assert.equal(gapOf(noDefault([[{ '>=': ['a'] }], [null]]), [{ kind: 'number' }]), 'none');
  });
  test('dates step by a day', () => {
    const date = [{ kind: 'date' }];
    assert.equal(gapOf(noDefault([[{ '<=': ['2026-01-01'] }], [{ '>=': ['2026-01-03'] }]]), date), 'c0 = "2026-01-02"');
    assert.equal(gapOf(noDefault([[{ '<=': ['2026-01-01'] }], [{ '>=': ['2026-01-02'] }]]), date), 'none');
    assert.equal(gapOf(noDefault([[{ '>=': ['2026-03-01'] }]]), date), 'c0 = "2026-02-28"');
    assert.equal(gapOf(noDefault([[{ '>=': ['2024-03-01'] }]]), date), 'c0 = "2024-02-29"');
    assert.equal(gapOf(noDefault([[{ '<=': ['2026-02-28'] }], [{ '>=': ['2026-03-02'] }]]), date), 'c0 = "2026-03-01"');
    assert.equal(gapOf(noDefault([[{ '<=': ['2025-12-31'] }], [{ '>=': ['2026-01-02'] }]]), date), 'c0 = "2026-01-01"');
    assert.equal(gapOf(noDefault([[{ '>=': ['2026-01-01'] }]]), date), 'c0 = "2025-12-31"');
    assert.equal(gapOf(noDefault([[{ '>=': ['0999-01-02'] }]]), date), 'c0 = "0999-01-01"');
    assert.equal(gapOf(noDefault([[{ '<': ['2026-01-05'] }], [{ '>': ['2026-01-05'] }]]), date), 'c0 = "2026-01-05"');
    assert.equal(gapOf(noDefault([[{ '==': ['2026-01-10'] }], [{ '==': ['2026-01-02'] }]]), date), 'c0 = "2026-01-01"');
    assert.equal(gapOf(noDefault([[{ '<=': ['2026-01-01'] }], [{ '>=': ['2026-01-01'] }]]), date), 'none');
  });
  test('dates at the ends of the calendar have no neighbour beyond it', () => {
    const date = [{ kind: 'date' }];
    assert.equal(gapOf(noDefault([[{ '<=': ['9999-12-30'] }]]), date), 'c0 = "9999-12-31"');
    assert.equal(gapOf(noDefault([[{ '<=': ['9999-12-31'] }]]), date), 'none');
  });
  test('a date column text that is not a date has no neighbours', () => {
    const date = [{ kind: 'date' }];
    for (const t of ['abc', 'x2026-01-01', '2026-01-01x', '2026-1-01', '2026-01-011']) assert.equal(gapOf(noDefault([[{ '>=': [t] }]]), date), 'none', t);
    // a text that looks like a number cannot be ordered, so the search is not complete
    assert.equal(gapOf(noDefault([[{ '>=': ['20260101'] }]]), date), 'table_gap_unchecked');
  });
  test('a date column with no date thresholds is tried with a stand-in date', () => {
    assert.equal(gapOf(noDefault([[{ '>=': [5] }]]), [{ kind: 'date' }]), 'c0 = "2000-01-01" (any date)');
    assert.equal(gapOf(noDefault([[{ '>=': [5] }], [null]]), [{ kind: 'date' }]), 'none');
  });
  test('a date column does not try the text placeholders', () => {
    assert.equal(gapOf(noDefault([[{ '>=': ['2026-01-01'] }, ], [{ '<': ['2026-01-01'] }]]), [{ kind: 'date' }]), 'none');
  });
  test('a number column does not try dates or texts', () => {
    assert.equal(gapOf(noDefault([[{ '<': [5] }], [{ '>=': [5] }]]), [{ kind: 'number' }]), 'none');
  });
  test('columns are joined in order, the last varying fastest', () => {
    const rows = [[{ '>=': [5] }, { '>=': [1] }]];
    assert.equal(gapOf(noDefault(rows, 2)), 'c0 = 4 (just below 5), c1 = 0 (just below 1)');
    assert.equal(gapOf(noDefault([[{ '>=': [5] }, null], [{ '<': [5] }, { '>=': [1] }]], 2)), 'c0 = 4 (just below 5), c1 = 0 (just below 1)');
    assert.equal(gapOf(noDefault([[{ '>=': [5] }, null], [{ '<': [5] }, { '>=': [1] }]], 2), [{ kind: 'number' }, { kind: 'number' }]), 'c0 = 4 (just below 5), c1 = 0 (just below 1)');
    assert.equal(gapOf(noDefault([[{ '>=': [5] }, { '>=': [1] }], [{ '<': [5] }, null]], 2)), 'c0 = 5, c1 = 0 (just below 1)');
    assert.equal(gapOf(noDefault([[{ '==': [1] }, { '==': [1] }], [{ '==': [1] }, { '!=': [1] }], [{ '!=': [1] }, null]], 2)), 'none');
  });
  test('the column names in the example are the input names', () => {
    const b = noDefault([[{ '>=': [5] }]]);
    b.inputs[0].name = 'exposure';
    assert.equal(gapOf(b), 'exposure = 4 (just below 5)');
  });
  test('a complete table has no gap, with every combination tried', () => {
    assert.equal(gapOf(noDefault([[{ '<': [5] }, null], [{ '>=': [5] }, { '<': [1] }], [{ '>=': [5] }, { '>=': [1] }]], 2)), 'none');
    assert.equal(gapOf(noDefault([[{ '<': [5] }, null], [{ '>=': [5] }, { '<': [1] }]], 2)), 'c0 = 5, c1 = 1');
    assert.equal(gapOf(noDefault([[{ '<': [5] }, { '<': [1] }], [{ '>=': [5] }, null]], 2)), 'c0 = 4 (just below 5), c1 = 1');
  });
  test('rows that match no value of a column leave a gap through "none" regions', () => {
    assert.equal(gapOf(noDefault([[{ between: [5, 1] }]]), NUM), 'c0 = 0 (any number)');
    assert.equal(gapOf(noDefault([[{ between: [1, 5] }]])), 'c0 = 0 (just below 1)');
  });
  test('the empty kinds: an empty row matches only empty, a set matches by text, a not-set excludes', () => {
    const t = [{ nullable: true, kind: 'text' }];
    assert.equal(gapOf(noDefault([[{ '==': [''] }], [{ '>=': ['\u0000'] }]]), t), 'c0 = empty');
    assert.equal(gapOf(noDefault([[{ '==': [''] }], [{ '!=': [''] }]]), t), 'none'); // empty is not equal to the empty text, so != "" has it
    assert.equal(gapOf(noDefault([[{ empty: [] }], [{ '!=': [''] }]]), t), 'none');
    assert.equal(gapOf(noDefault([[{ empty: [] }], [{ '!=': ['a'] }], [{ '==': ['a'] }]]), t), 'none');
    assert.equal(gapOf(noDefault([[{ '==': [''] }], [{ '!=': [''] }]]), [{ kind: 'text' }]), 'none');
  });
  test('a set matches by text, as the evaluator compares scalars', () => {
    assert.equal(gapOf(noDefault([[{ in: [['true', 'false']] }]]), [{ kind: 'boolean' }]), 'none');
    assert.equal(gapOf(noDefault([[{ '==': ['true'] }]]), [{ kind: 'boolean' }]), 'c0 = false');
    assert.equal(gapOf(noDefault([[{ in: [[1, 2]] }, ], [{ '!=': [1] }]])), 'none');
  });
  test('a comparison row does not match booleans or empty', () => {
    assert.equal(gapOf(noDefault([[{ '>=': [5] }], [{ '<': [5] }]]), [{ kind: 'number', nullable: true }]), 'c0 = empty');
    assert.equal(gapOf(noDefault([[{ '!=': [5] }], [{ '==': [5] }]])), 'none');
  });
});

describe('[rules] checkTable: gaps that cannot be searched', () => {
  const unchecked = (why: string) => ({ level: 'warning', code: 'table_gap_unchecked', message: `Not every input could be checked for a gap (${why}), and there is no default.`, path: '/rows' });
  test('a cell compared with a value worked out at run time', () => {
    const dyn = { '>': [{ var: 'c0' }] };
    assert.deepEqual(checkTable(noDefault([[dyn]]), {}), [unchecked('row 1 compares with a value worked out at run time')]);
    assert.deepEqual(checkTable(noDefault([[{ '>=': [1] }], [{ '<': [1] }], [dyn]]), {}), [unchecked('row 3 compares with a value worked out at run time')]);
    assert.deepEqual(checkTable(noDefault([[dyn], [{ '<': [1] }], [dyn]]), {}), [unchecked('row 1 compares with a value worked out at run time')]);
    assert.deepEqual(checkTable(noDefault([[null, { '>=': [1] }], [null, dyn]], 2), {}), [unchecked('row 2 compares with a value worked out at run time')]);
    assert.deepEqual(checkTable(noDefault([[5]]), {}), [unchecked('row 1 compares with a value worked out at run time')]);
  });
  test('with a default there is nothing to say about gaps', () => {
    assert.deepEqual(checkTable(grid([[{ '>': [{ var: 'c0' }] }]]), {}), []);
  });
  test('first-hit unreachable errors come before the unchecked warning', () => {
    const p = checkTable(grid([[null], [{ '==': [1] }], [{ '>': [{ var: 'c0' }] }]], 1, { default: null }), {});
    assert.deepEqual(p.map((x) => x.code), ['unreachable_row', 'unreachable_row', 'table_gap_unchecked']);
  });
  /** `n` rows with `k` distinct thresholds in one column and `any` rows after them, collected so none is unreachable. */
  const wide = (k: number, rows: number, cols = 1) => {
    const out: unknown[][] = [];
    for (let i = 0; i < k; i++) out.push(Array.from({ length: cols }, () => ({ '>=': [10 * i] })));
    while (out.length < rows) out.push(Array.from({ length: cols }, () => null));
    return noDefault(out, cols);
  };
  test('the budget is 2,000,000 value-row tests', () => {
    const info = [{ kind: 'number', nullable: true }] as never; // 4 candidates per threshold
    assert.deepEqual(checkTable(wide(500, 1000), {}, info), []); // 2000 candidates x 1000 rows
    assert.deepEqual(checkTable(wide(501, 1000), {}, info), [unchecked('the table is too large')]);
    assert.deepEqual(checkTable(wide(500, 1000), {}, [{ kind: 'number' }] as never), []); // 1999 x 1000
  });
  test('more than 10,000 combinations of values are not tried; exactly 10,000 are', () => {
    const info = [{ kind: 'number', nullable: true }, { kind: 'number', nullable: true }] as never;
    assert.deepEqual(checkTable(wide(25, 26, 2), {}, info), []); // 100 x 100
    const more = checkTable(wide(26, 27, 2), {}, info); // 104 x 104
    assert.deepEqual(more, [unchecked('more than 10,000 combinations of values')]);
  });
  test('a gap found within the first 10,000 combinations is still reported', () => {
    const rows = wide(26, 27, 2);
    rows.rows[26].tests = [{ '<': [0] }, null];
    const info = [{ kind: 'number', nullable: true }, { kind: 'number', nullable: true }] as never;
    assert.equal(gapOf(rows, info), 'c0 = 0, c1 = -1 (just below 0)');
  });
});
