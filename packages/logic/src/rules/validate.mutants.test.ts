// Mutant-killing tests for validate.ts: every branch is pinned with the exact problem code, message and path.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Problem, RuleDefinition } from '@wb/types';
import { validateRule } from './validate.ts';
import { BILLABLE_KM, CODE_RULE, sourceOf, version } from './fixtures.ts';
import type { RuleSource } from './evaluate-rule.ts';

const E = (code: string, message: string, path: string): Problem => ({ level: 'error', code, message, path });
const W = (code: string, message: string, path: string): Problem => ({ level: 'warning', code, message, path });
const mismatch = (message: string, path: string) => E('type_mismatch', message, path);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const ex = (body: unknown, output: unknown = 'number', inputs: Any = {}, params: Any = {}, tests: Any[] = []): RuleDefinition =>
  ({ kind: 'expression', inputs, params, output: { type: output }, tests, body }) as unknown as RuleDefinition;
const dt = (inputs: Any[], outputs: Any[], rows: Any[], def: Any, output: unknown, extra: Any = {}, decl: Any = {}): RuleDefinition =>
  ({ kind: 'decision_table', inputs: decl, params: extra.params ?? {}, tests: extra.tests ?? [], output: { type: output }, body: { hitPolicy: extra.hit ?? 'first', inputs, outputs, rows, default: def } }) as unknown as RuleDefinition;
const unknownOps = (body: unknown, inputs: Any = {}) =>
  validateRule(ex(body, 'number', inputs)).filter((p) => p.code === 'unknown_logic_op');
const unk = (op: string, path: string) => E('unknown_logic_op', `Unknown operator "${op}".`, path);

describe('[rules] [validate] unknown operators: where each is reported', () => {
  test('a known operator is fine, whatever its shape', () => {
    assert.deepEqual(unknownOps({ '+': [1, null, 'x', {}, { '+': [2] }] }), []);
  });
  test('the root, an array argument and a single (non-array) argument', () => {
    assert.deepEqual(unknownOps({ foo: [1] }), [unk('foo', '')]);
    assert.deepEqual(unknownOps({ '+': [1, { foo: [] }] }), [unk('foo', '/+/1')]);
    assert.deepEqual(unknownOps({ '!': { foo: 1 } }), [unk('foo', '/!')]);
  });
  test('an object with more than one key is data, not a call', () => {
    assert.deepEqual(unknownOps({ '+': [1, { aa: 1, bb: 2 }] }), []);
  });
  test('each name once, at its first place, in reading order', () => {
    assert.deepEqual(unknownOps({ '+': [{ aa: 1 }, { bb: 1 }, { aa: 2 }] }), [unk('aa', '/+/0'), unk('bb', '/+/1')]);
  });
  test('names with ~ and / are escaped in the path of what they hold', () => {
    assert.deepEqual(unknownOps({ '+': [{ 'a/b~c': [{ zzz: 1 }] }] }), [unk('a/b~c', '/+/0'), unk('zzz', '/+/0/a~1b~0c/0')]);
  });
  test('the name of a var is walked when it is an expression; its default is data', () => {
    assert.deepEqual(unknownOps({ var: [{ foo: 1 }, 2] }), [unk('foo', '/var/0')]);
    assert.deepEqual(unknownOps({ var: { foo: 1 } }), [unk('foo', '/var')]);
    assert.deepEqual(unknownOps({ var: ['xx', { foo: 1 }] }, { xx: { type: 'number', required: false } }), []);
    assert.deepEqual(unknownOps({ var: 'as_of' }), []);
  });
  test('the key and the bound inputs of a rule call are walked, names escaped', () => {
    assert.deepEqual(unknownOps({ rule: ['kk', { a: { foo: 1 }, 'b/c': { bar: 1 } }] }), [unk('bar', '/rule/1/b~1c'), unk('foo', '/rule/1/a')]);
    assert.deepEqual(unknownOps({ rule: [{ foo: 1 }, {}] }), [unk('foo', '/rule/0')]);
    assert.deepEqual(unknownOps({ rule: ['kk', [{ foo: 1 }]] }), []);
    assert.deepEqual(unknownOps({ rule: ['kk', null] }), []);
  });
});

describe('[rules] [validate] a body literal adopts the declared kind (fits)', () => {
  const lit = (v: unknown, t: unknown) => validateRule(dt([], [{ name: 'vv', type: t }], [], [v], t));
  const bad = (v: unknown, t: unknown, got: string, want: string) => assert.deepEqual(lit(v, t), [mismatch(`Output "vv" is ${want}, got ${got}.`, '/default/0')]);
  test('numbers fit number and currency only', () => {
    assert.deepEqual(lit(5, 'number'), []);
    assert.deepEqual(lit(5, 'currency'), []);
    bad(5, 'text', 'number', 'text');
    bad(5, 'boolean', 'number', 'boolean');
    bad(5, 'date', 'number', 'date');
    bad(5, 'datetime', 'number', 'datetime');
    bad(5, { list: 'number' }, 'number', 'list of number');
    bad(5, { record: { a: 'number' } }, 'number', 'record');
  });
  test('texts fit text; a date text must be a real date; a datetime text must look like one', () => {
    assert.deepEqual(lit('2026-03-01', 'text'), []);
    assert.deepEqual(lit('2026-03-01', 'date'), []);
    bad('2026-13-45', 'date', 'text', 'date');
    bad('2026-03-01T10:00:00Z', 'date', 'text', 'date');
    assert.deepEqual(lit('2026-03-01T10:00:00Z', 'datetime'), []);
    assert.deepEqual(lit('2026-03-01T', 'datetime'), []);
    bad('2026-03-01', 'datetime', 'text', 'datetime');
    bad('x2026-03-01T', 'datetime', 'text', 'datetime');
    bad('26-03-01T', 'datetime', 'text', 'datetime');
    bad('2026-3-01T', 'datetime', 'text', 'datetime');
    bad('2026-03-1T', 'datetime', 'text', 'datetime');
    bad('abc', 'number', 'text', 'number');
    bad('a', 'currency', 'text', 'currency');
  });
  test('a boolean fits nothing else; null fits anything', () => {
    bad(true, 'text', 'boolean', 'text');
    assert.deepEqual(lit(true, 'boolean'), []);
    assert.deepEqual(lit(null, 'number'), []);
  });
});

describe('[rules] [validate] expression rules: the body against the output', () => {
  test('the message says what the body gives and what was declared', () => {
    assert.deepEqual(validateRule(ex(true, 'text')), [mismatch("The body gives boolean but the rule's output is text.", '/output/type')]);
    assert.deepEqual(validateRule(ex({ '+': [1] }, 'number')), []);
  });
  test('lists and records are described in full', () => {
    const xs = { xs: { type: { list: 'number' }, required: true } };
    assert.deepEqual(validateRule(ex({ var: 'xs' }, 'text', xs)), [mismatch("The body gives list of number but the rule's output is text.", '/output/type')]);
    const xss = { xs: { type: { list: { list: 'number' } }, required: true } };
    assert.deepEqual(validateRule(ex({ var: 'xs' }, { list: 'text' }, xss)), [mismatch("The body gives list of list of number but the rule's output is list of text.", '/output/type')]);
    assert.deepEqual(validateRule(ex({ '+': [1] }, { record: { a: 'number' } })), [mismatch("The body gives number but the rule's output is record.", '/output/type')]);
    assert.deepEqual(validateRule(ex({ '+': [1] }, { list: 'number' })), [mismatch("The body gives number but the rule's output is list of number.", '/output/type')]);
  });
  test('as_of is a date input of every rule', () => {
    assert.deepEqual(validateRule(ex({ var: 'as_of' }, 'date')), []);
    assert.deepEqual(validateRule(ex({ var: 'as_of' }, 'number')), [mismatch("The body gives date but the rule's output is number.", '/output/type')]);
  });
  test('declared inputs and params are typed', () => {
    assert.deepEqual(validateRule(ex({ var: 'tx' }, 'number', { tx: { type: 'text', required: true } })), [mismatch("The body gives text but the rule's output is number.", '/output/type')]);
    assert.deepEqual(validateRule(ex({ param: 'pp' }, 'number', {}, { pp: { type: 'text', value: 'a' } })), [mismatch("The body gives text but the rule's output is number.", '/output/type')]);
  });
  test('a type problem inside the body is reported alone, at its place, without the output mismatch', () => {
    assert.deepEqual(validateRule(ex({ '+': [1, 'a'] }, 'text')), [mismatch('Operands of "+" need the same kind of value, got number and text.', '')]);
    assert.deepEqual(validateRule(ex({ '+': [{ '+': [1, 'a'] }] }, 'text')), [mismatch('Operands of "+" need the same kind of value, got number and text.', '/+/0')]);
  });
});

describe('[rules] [validate] callee resolution (envOf)', () => {
  const v1 = BILLABLE_KM;
  const v2 = version('billable_km', { ...BILLABLE_KM.definition, output: { type: 'text' } } as RuleDefinition, 2);
  const dated = (r: { versionNo: number | null }, asOf: string) => (r.versionNo === 1 ? asOf < '2026-06-01' : asOf >= '2026-06-01');
  const call = (output: unknown, bound: unknown = { visit_km: 1 }, pin?: unknown) => ex({ rule: ['billable_km', bound, ...(pin ? [pin] : [])] }, output, { tx: { type: 'text', required: true } });
  const recorder = (inner: RuleSource, calls: unknown[], throws = false): RuleSource => ({
    resolve(k, o) {
      calls.push([k, o]);
      if (throws) throw new Error('boom');
      return inner.resolve(k, o);
    },
    exists: (k) => inner.exists?.(k) ?? false,
  });

  test('the callee output type is the type of the call, and the bound inputs are checked against its inputs', () => {
    const rules = sourceOf([v1]);
    assert.deepEqual(validateRule(call('number'), { rules }), []);
    assert.deepEqual(validateRule(call('text'), { rules }), [mismatch("The body gives number but the rule's output is text.", '/output/type')]);
    assert.deepEqual(validateRule(call('number', { visit_km: { var: 'tx' } }), { rules }), [mismatch('Input "visit_km" of "billable_km" is number, got text.', '/rule/1/visit_km')]);
    assert.deepEqual(validateRule(call('number', { visit_km: 1, zz: 'a' }), { rules }), []);
  });
  test('without a source, the call is untyped (any)', () => {
    assert.deepEqual(validateRule(call('text')), []);
  });
  test('the date defaults to the latest version and opts.asOf picks another', () => {
    const rules = sourceOf([v1, v2], dated);
    assert.deepEqual(validateRule(call('text'), { rules }), []); // v2 (text) in force on 9999-12-31
    assert.deepEqual(validateRule(call('text'), { rules, asOf: '2026-01-01' }), [mismatch("The body gives number but the rule's output is text.", '/output/type')]);
    assert.deepEqual(validateRule(call('number'), { rules, asOf: '2026-01-01' }), []);
    assert.deepEqual(validateRule(call('number'), { rules }), [mismatch("The body gives text but the rule's output is number.", '/output/type')]);
  });
  test('the resolver is asked with the date, and with the version only when the call pins one', () => {
    const calls: unknown[] = [];
    validateRule(call('text'), { rules: recorder(sourceOf([v1]), calls) });
    assert.deepEqual(calls[0], ['billable_km', { asOf: '9999-12-31' }]);
    const dated2: unknown[] = [];
    validateRule(call('text'), { rules: recorder(sourceOf([v1]), dated2), asOf: '2026-02-02' });
    assert.deepEqual(dated2[0], ['billable_km', { asOf: '2026-02-02' }]);
    const pinned: unknown[] = [];
    validateRule(call('text', { visit_km: 1 }, { version: 2 }), { rules: recorder(sourceOf([v1, v2]), pinned), asOf: '2026-02-02' });
    assert.deepEqual(pinned[0], ['billable_km', { asOf: '2026-02-02', version: 2 }]);
  });
  test('a pinned version gives its own output type', () => {
    const rules = sourceOf([v1, v2]);
    assert.deepEqual(validateRule(call('text', { visit_km: 1 }, { version: 2 }), { rules }), []);
    assert.deepEqual(validateRule(call('text', { visit_km: 1 }, { version: 1 }), { rules }), [mismatch("The body gives number but the rule's output is text.", '/output/type')]);
  });
  test('a throwing resolver and a missing callee leave the call untyped; the call graph reports them', () => {
    assert.deepEqual(validateRule(call('text'), { rules: recorder(sourceOf([v1]), [], true) }), [E('not_in_force', 'Rule "billable_km" has no version in force on 9999-12-31.', '/rule')]);
    assert.deepEqual(validateRule(ex({ rule: ['nope_rule', { visit_km: 1 }] }, 'text'), { rules: sourceOf([v1]) }), [E('unknown_rule', 'Rule "nope_rule" is unknown.', '/rule')]);
  });
  test('call graph problems: loops and code callees', () => {
    const own = ex({ rule: ['me_rule', {}] }, 'number');
    assert.deepEqual(validateRule(own, { rules: sourceOf([version('me_rule', own)]), key: 'me_rule' }), [E('call_loop', 'Rules call each other in a loop: me_rule → me_rule.', '/rule')]);
    assert.deepEqual(validateRule(ex({ rule: ['code_thing', {}] }, 'number'), { rules: sourceOf([CODE_RULE]) }), [E('code_rule_call', 'Rule "code_thing" is a code rule; an expression cannot call it.', '/rule')]);
  });
  test('a code rule has no call graph', () => {
    assert.deepEqual(validateRule({ kind: 'code', inputs: {}, params: {}, tests: [], output: { type: 'number' }, body: { language: 'js', source: '() => 1' } } as RuleDefinition, { rules: sourceOf([BILLABLE_KM]) }), []);
  });
});

describe('[rules] [validate] decision table cell checks', () => {
  const O = [{ name: 'a', type: 'number' }];
  const xin = { xv: { type: 'number', required: true } };
  const lists = { ...xin, xs: { type: { list: 'number' }, required: true }, ts: { type: { list: 'text' }, required: true } };
  const one = (cell: unknown, inExpr: unknown = { var: 'xv' }, decl: Any = xin) => validateRule(dt([{ name: 'x', expr: inExpr }], O, [{ tests: [cell], outputs: [1] }], [0], 'number', {}, decl));
  const cmp = (a: string, b: string) => `Compared values need the same kind of value, got ${a} and ${b}.`;
  const at = '/rows/0/tests/0';

  test('between checks both bounds against the input', () => {
    assert.deepEqual(one({ between: [1, 5] }), []);
    assert.deepEqual(one({ between: ['a', 5] }), [mismatch(cmp('number', 'text'), at)]);
    assert.deepEqual(one({ between: [1, 'b'] }), [mismatch(cmp('number', 'text'), at)]);
  });
  test('every comparison operator is checked, and empty is not', () => {
    for (const op of ['==', '!=', '<', '<=', '>', '>=']) assert.deepEqual(one({ [op]: ['a'] }), [mismatch(cmp('number', 'text'), at)], op);
    assert.deepEqual(one({ '!=': [true] }), [mismatch(cmp('number', 'boolean'), at)]);
    assert.deepEqual(one({ '>=': [5] }), []);
    assert.deepEqual(one({ empty: [] }), []);
  });
  test('in with a written list checks each element', () => {
    assert.deepEqual(one({ in: [[1, 2]] }), []);
    assert.deepEqual(one({ in: [[1, 'a']] }), [mismatch(cmp('number', 'text'), at)]);
    assert.deepEqual(one({ in: [['a', 1]] }), [mismatch(cmp('number', 'text'), at)]);
  });
  test('in with a list-typed expression checks the element type', () => {
    assert.deepEqual(one({ in: [{ var: 'xs' }] }, { var: 'xv' }, lists), []);
    assert.deepEqual(one({ in: [{ var: 'ts' }] }, { var: 'xv' }, lists), [mismatch(cmp('number', 'text'), at)]);
  });
  test('in with something that is not a list', () => {
    assert.deepEqual(one({ in: [{ var: 'xv' }] }), [mismatch('"in" needs a list of values, got number.', `${at}/in/0`)]);
    assert.deepEqual(one({ in: ['abc'] }), [mismatch('"in" needs a list of values, got text.', `${at}/in/0`)]);
    assert.deepEqual(one({ in: [true] }), [mismatch('"in" needs a list of values, got boolean.', `${at}/in/0`)]);
  });
  test('in with an untyped or null operand is accepted; type problems in the operand are placed under in/0', () => {
    assert.deepEqual(one({ in: [null] }), []);
    assert.deepEqual(one({ in: [{ var: 'nope' }] }), []);
    assert.deepEqual(one({ in: [{ '+': [1, 'a'] }] }), [mismatch('Operands of "+" need the same kind of value, got number and text.', `${at}/in/0`)]);
  });
  test('an input of unknown type accepts any cell', () => {
    assert.deepEqual(one({ '>=': ['a'] }, { if: [true, null, null] }), []);
    assert.deepEqual(one({ in: [[1, 'a']] }, { if: [true, null, null] }), []);
  });
  test('a problem is reported per cell with the cell path (row and column)', () => {
    const rows = [{ tests: [null, { '>=': [1] }], outputs: [1] }, { tests: [{ '>=': ['a'] }, { '<': ['b'] }], outputs: [1] }];
    const r = validateRule(dt([{ name: 'x', expr: { var: 'xv' } }, { name: 'y', expr: { var: 'xv' } }], O, rows, [0], 'number', {}, xin));
    assert.deepEqual(r, [mismatch(cmp('number', 'text'), '/rows/1/tests/0'), mismatch(cmp('number', 'text'), '/rows/1/tests/1')]);
  });
});

describe('[rules] [validate] decision table outputs', () => {
  const xin = { xv: { type: 'number', required: true } };
  const X = [{ name: 'x', expr: { var: 'xv' } }];
  const ROW = (outs: unknown[]) => [{ tests: [{ '>=': [0] }], outputs: outs }];
  const AB = [{ name: 'a', type: 'number' }, { name: 'b', type: 'text' }];
  test('a cell of the wrong type names the output, both kinds, and the cell', () => {
    assert.deepEqual(validateRule(dt(X, [{ name: 'a', type: 'number' }], ROW(['s']), [0], 'number', {}, xin)), [mismatch('Output "a" is number, got text.', '/rows/0/outputs/0')]);
    assert.deepEqual(validateRule(dt(X, AB, ROW([1, 5]), [0, 'z'], { record: { a: 'number', b: 'text' } }, {}, xin)), [mismatch('Output "b" is text, got number.', '/rows/0/outputs/1')]);
  });
  test('the default row is checked per cell', () => {
    assert.deepEqual(validateRule(dt(X, [{ name: 'a', type: 'number' }], ROW([1]), [{ '==': [1, 1] }], 'number', {}, xin)), [mismatch('Output "a" is number, got boolean.', '/default/0')]);
    assert.deepEqual(validateRule(dt(X, AB, ROW([1, 'q']), [0, 7], { record: { a: 'number', b: 'text' } }, {}, xin)), [mismatch('Output "b" is text, got number.', '/default/1')]);
  });
  test('a type problem inside a cell is the only problem for that cell', () => {
    assert.deepEqual(validateRule(dt(X, [{ name: 'a', type: 'number' }], ROW([{ '+': [1, 'a'] }]), [0], 'number', {}, xin)), [mismatch('Operands of "+" need the same kind of value, got number and text.', '/rows/0/outputs/0')]);
    assert.deepEqual(validateRule(dt(X, [{ name: 'a', type: 'number' }], ROW([1]), [{ '+': [1, 'a'] }], 'number', {}, xin)), [mismatch('Operands of "+" need the same kind of value, got number and text.', '/default/0')]);
  });
  test('an input expression with a type problem is reported at /inputs/i/expr', () => {
    assert.deepEqual(validateRule(dt([{ name: 'x', expr: { '+': [1, 'a'] } }], [{ name: 'a', type: 'number' }], [{ tests: [null], outputs: [1] }], [0], 'number', {}, xin)), [mismatch('Operands of "+" need the same kind of value, got number and text.', '/inputs/0/expr')]);
  });
  test('the derived output: one output is itself, several are a record, collect wraps in a list', () => {
    const rec = { record: { a: 'number', b: 'text' } };
    assert.deepEqual(validateRule(dt(X, AB, ROW([1, 'q']), [0, 'z'], rec, {}, xin)), []);
    assert.deepEqual(validateRule(dt(X, AB, ROW([1, 'q']), [0, 'z'], 'number', {}, xin)), [mismatch("The table gives record but the rule's output is number.", '/output/type')]);
    assert.deepEqual(validateRule(dt(X, [{ name: 'a', type: 'number' }], ROW([1]), [0], 'text', {}, xin)), [mismatch("The table gives number but the rule's output is text.", '/output/type')]);
    const col = (output: unknown, outs = AB, hit = 'collect') => validateRule(dt(X, outs, ROW(outs.length === 1 ? [1] : [1, 'q']), outs.length === 1 ? [0] : [0, 'z'], output, { hit }, xin));
    assert.deepEqual(col({ list: rec }), []);
    assert.deepEqual(col(rec), [mismatch("The table gives list of record but the rule's output is record.", '/output/type')]);
    assert.deepEqual(col({ list: 'number' }, [{ name: 'a', type: 'number' }]), []);
    assert.deepEqual(col('number', [{ name: 'a', type: 'number' }]), [mismatch("The table gives list of number but the rule's output is number.", '/output/type')]);
    assert.deepEqual(col({ list: 'number' }, [{ name: 'a', type: 'number' }], 'first'), [mismatch("The table gives number but the rule's output is list of number.", '/output/type')]);
  });
});

describe('[rules] [validate] decision table gaps and saved tests', () => {
  const O = [{ name: 'a', type: 'number' }];
  const xin = { xv: { type: 'number', required: true } };
  const X = [{ name: 'x', expr: { var: 'xv' } }];
  const GAPROWS = [{ tests: [{ '>=': [10] }], outputs: [1] }, { tests: [{ '<=': [1] }], outputs: [2] }];
  const gapMsg = 'No row matches x = 2 (just above 1), and there is no default.';
  const gapWarning = W('table_gap', gapMsg, '/rows');
  const gap = (tests: Any[], def: unknown = null, opts = {}) => validateRule(dt(X, O, GAPROWS, def, 'number', { tests }, xin), opts);
  const tested = (name: string, i: number) => E('table_gap_tested', `Saved test "${name}" matches no row, and the table has no default.`, `/tests/${i}`);

  test('a gap without a default is a warning with an example; an empty default list is no default', () => {
    assert.deepEqual(gap([]), [gapWarning]);
    assert.deepEqual(gap([], []), [gapWarning]);
    assert.deepEqual(gap([], [0]), []);
  });
  test('a table with no rows and no default has a gap', () => {
    assert.deepEqual(validateRule(dt(X, O, [], null, 'number', {}, xin)), [W('table_gap', 'The table has no rows and no default, so no input matches.', '/rows')]);
  });
  test('a saved test in the gap makes it an error (and replaces the warning)', () => {
    assert.deepEqual(gap([{ name: 'in gap', input: { xv: 5 }, expect: 1 }]), [tested('in gap', 0)]);
    assert.deepEqual(gap([{ name: 'in gap', input: { xv: 5 }, expect: null }]), [tested('in gap', 0)]);
    assert.deepEqual(gap([{ name: 'in gap', input: { xv: 5 }, expect: {} }]), [tested('in gap', 0)]);
    assert.deepEqual(gap([{ name: 'in gap', input: { xv: 5 }, expect: { $error: 'limit' } }]), [tested('in gap', 0)]);
    assert.deepEqual(gap([{ name: 'in gap', input: { xv: 5 }, expect: 'text' }]), [tested('in gap', 0)]);
  });
  test('a test that expects no_match is not an error', () => {
    assert.deepEqual(gap([{ name: 'in gap', input: { xv: 5 }, expect: { $error: 'no_match' } }]), [gapWarning]);
  });
  test('only the tests that fall in the gap are reported, each at its own index', () => {
    const tests = [
      { name: 'broken', input: {}, expect: 1 }, // fails for another reason (a missing input)
      { name: 'fine', input: { xv: 20 }, expect: 1 },
      { name: 'in gap', input: { xv: 5 }, expect: 1 },
      { name: 'expects it', input: { xv: 6 }, expect: { $error: 'no_match' } },
      { name: 'in gap too', input: { xv: 7 }, expect: 1 },
    ];
    assert.deepEqual(gap(tests), [tested('in gap', 2), tested('in gap too', 4)]);
  });
  test('tests that all match leave only the warning', () => {
    assert.deepEqual(gap([{ name: 'fine', input: { xv: 20 }, expect: 1 }]), [gapWarning]);
  });
  test('a default means saved tests are not run', () => {
    assert.deepEqual(gap([{ name: 'in gap', input: { xv: 5 }, expect: 1 }], [0]), []);
  });
  test('a complete table has no gap even with saved tests', () => {
    const rows = [{ tests: [{ '>=': [0] }], outputs: [1] }, { tests: [{ '<': [0] }], outputs: [2] }];
    assert.deepEqual(validateRule(dt(X, O, rows, null, 'number', { tests: [{ name: 't', input: { xv: 5 }, expect: 1 }] }, xin)), []);
  });
  test('at most 200 saved tests are run', () => {
    const fine = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `t${i}`, input: { xv: 20 }, expect: 1 }));
    const inGap = { name: 'late', input: { xv: 5 }, expect: 1 };
    assert.deepEqual(gap([...fine(199), inGap]), [tested('late', 199)]);
    assert.deepEqual(gap([...fine(200), inGap]), [gapWarning]);
  });
  test('the evaluation date of a saved test: its own asOf, else the option, else the latest', () => {
    const rows = [{ tests: [{ '>=': ['2026-01-01'] }], outputs: [1] }];
    const d = (tests: Any[], opts = {}) => validateRule(dt([{ name: 'd', expr: { var: 'as_of' } }], O, rows, null, 'number', { tests }, {}), opts);
    const warn = W('table_gap', 'No row matches d = "2025-12-31", and there is no default.', '/rows');
    assert.deepEqual(d([{ name: 't', input: {}, expect: 1 }]), [warn]);
    assert.deepEqual(d([{ name: 't', input: {}, asOf: '2025-01-01', expect: 1 }]), [tested('t', 0)]);
    assert.deepEqual(d([{ name: 't', input: {}, expect: 1 }], { asOf: '2025-01-01' }), [tested('t', 0)]);
    assert.deepEqual(d([{ name: 't', input: {}, asOf: '2027-01-01', expect: 1 }], { asOf: '2025-01-01' }), [warn]);
    assert.deepEqual(d([{ name: 't', input: {}, asOf: '2025-01-01', expect: 1 }], { asOf: '2027-01-01' }), [tested('t', 0)]);
  });
  test('saved tests call rules through the source', () => {
    const callee = version('lim_rule', ex({ '+': [{ var: 'visit_km' }, 100] }, 'number', { visit_km: { type: 'number', required: true } }));
    const rows = [{ tests: [{ '>=': [{ rule: ['lim_rule', { visit_km: 1 }] }] }], outputs: [1] }];
    const mk = (tests: Any[], opts: Any = {}) => validateRule(dt(X, O, rows, null, 'number', { tests }, xin), opts);
    const r = mk([{ name: 't', input: { xv: 5 }, expect: 1 }], { rules: sourceOf([callee]) });
    assert.deepEqual(r.filter((p) => p.code === 'table_gap_tested'), [tested('t', 0)]);
    // without the source the call cannot run: the table errors for another reason, not a gap
    const none = mk([{ name: 't', input: { xv: 5 }, expect: 1 }]);
    assert.deepEqual(none.filter((p) => p.code === 'table_gap_tested'), []);
  });
  test('unreachable rows are errors alongside the gap warning', () => {
    const rows = [{ tests: [{ '>=': [0] }], outputs: [1] }, { tests: [{ '>=': [5] }], outputs: [2] }];
    assert.deepEqual(validateRule(dt(X, O, rows, null, 'number', {}, xin)), [
      E('unreachable_row', 'Row 2 can never be reached: row 1 already matches everything it matches.', '/rows/1'),
      W('table_gap', 'No row matches x = -1 (just below 0), and there is no default.', '/rows'),
    ]);
  });
  test('an unchecked table keeps its warning, and saved tests in a gap still make an error', () => {
    const rows = [{ tests: [{ '>=': [{ '+': [{ var: 'xv' }, 100] }] }], outputs: [1] }];
    const unchecked = W('table_gap_unchecked', 'Not every input could be checked for a gap (row 1 compares with a value worked out at run time), and there is no default.', '/rows');
    assert.deepEqual(validateRule(dt(X, O, rows, null, 'number', {}, xin)), [unchecked]);
    assert.deepEqual(validateRule(dt(X, O, rows, null, 'number', { tests: [{ name: 't', input: { xv: 1 }, expect: 1 }] }, xin)), [unchecked, tested('t', 0)]);
  });
  test('the rule params are known to the gap search', () => {
    const rows = [{ tests: [{ '>=': [{ param: 'lim' }] }], outputs: [1] }, { tests: [{ '<': [{ param: 'lim' }] }], outputs: [2] }];
    assert.deepEqual(validateRule(dt(X, O, rows, null, 'number', { params: { lim: { type: 'number', value: 10 } } }, xin)), []);
  });
});

describe('[rules] [validate] what each table column can hold (columnInfo)', () => {
  const O = [{ name: 'a', type: 'number' }];
  const col = (type: unknown, cells: unknown[], inExpr: unknown, decl: Any) =>
    validateRule(dt([{ name: 'c', expr: inExpr }], O, cells.map((c) => ({ tests: [c], outputs: [1] })), null, 'number', {}, decl));
  const V = { var: 'tv' };
  const gapAt = (example: string) => [W('table_gap', `No row matches ${example}, and there is no default.`, '/rows')];
  const num = (extra: Any = {}) => ({ tv: { type: 'number', required: false, ...extra } });
  const SPLIT = [{ '>=': [0] }, { '<': [0] }];

  test('the kind of value tried follows the type of the column', () => {
    assert.deepEqual(col('n', [{ '>=': [1] }], V, { tv: { type: 'currency', required: true } }), gapAt('c = 0 (just below 1)'));
    assert.deepEqual(col('n', [{ '>=': [1] }], V, { tv: { type: 'number', required: true } }), gapAt('c = 0 (just below 1)'));
    assert.deepEqual(col('t', [{ '==': ['a'] }], V, { tv: { type: 'text', required: true } }), gapAt('c = "a\\u0000" (just above "a")'));
    assert.deepEqual(col('t', [{ '==': ['2026-01-01T00:00:00Z'] }], V, { tv: { type: 'datetime', required: true } }), gapAt('c = "2026-01-01T00:00:00Z\\u0000" (just above "2026-01-01T00:00:00Z")'));
    assert.deepEqual(col('d', [{ '>=': ['2026-01-01'] }], V, { tv: { type: 'date', required: true } }), gapAt('c = "2025-12-31"'));
    assert.deepEqual(col('b', [{ '==': [true] }], V, { tv: { type: 'boolean', required: true } }), gapAt('c = false'));
    assert.deepEqual(col('l', [{ empty: [] }], V, { tv: { type: { list: 'number' }, required: true } }), gapAt('c = true'));
  });
  test('an optional input can be empty', () => {
    assert.deepEqual(col('n', SPLIT, V, num()), gapAt('c = empty'));
  });
  test('a required input, or one with a default, or as_of, cannot', () => {
    assert.deepEqual(col('n', SPLIT, V, { tv: { type: 'number', required: true } }), []);
    assert.deepEqual(col('n', SPLIT, { var: ['tv'] }, { tv: { type: 'number', required: true } }), []);
    assert.deepEqual(col('n', SPLIT, V, num({ default: 3 })), []);
    assert.deepEqual(col('n', SPLIT, V, num({ default: 0 })), []);
    assert.deepEqual(col('n', [{ '>=': ['2026-01-01'] }, { '<': ['2026-01-01'] }], { var: 'as_of' }, {}), []);
  });
  test('a null default is no default', () => {
    assert.deepEqual(col('n', SPLIT, V, num({ default: null })), gapAt('c = empty'));
  });
  test('a fallback written in the var makes it non-empty; a null or missing one does not', () => {
    assert.deepEqual(col('n', SPLIT, { var: ['tv', 5] }, num()), []);
    assert.deepEqual(col('n', SPLIT, { var: ['tv', null] }, num()), gapAt('c = empty'));
    assert.deepEqual(col('n', SPLIT, { var: ['tv'] }, num()), gapAt('c = empty'));
  });
  test('a column that is not a plain var can be empty', () => {
    assert.deepEqual(col('n', SPLIT, { '+': [V, 1] }, { tv: { type: 'number', required: true } }), gapAt('c = empty'));
    assert.deepEqual(col('n', SPLIT, { var: [{ cat: ['t', 'v'] }] }, { tv: { type: 'number', required: true } }), gapAt('c = empty'));
  });
  test('an input called like an inherited property is not declared', () => {
    assert.deepEqual(col('n', SPLIT, { var: 'toString' }, { tv: { type: 'number', required: true } }), gapAt('c = empty'));
  });
});

describe('[rules] [validate] term lists', () => {
  const IN = { cu: { type: 'currency', required: true }, nu: { type: 'number', required: true }, tx: { type: 'text', required: true }, an: { type: { list: 'number' }, required: true } };
  const REC = (t: unknown) => ({ record: { total: t, lines: { list: { record: { index: 'number', amount: t, skipped: 'boolean' } } } } });
  const tl = (lines: Any[], output: unknown, extra: Any = {}) => validateRule({ kind: 'term_list', inputs: IN, params: {}, tests: [], output: { type: output }, body: { lines, round: null, ...extra } } as unknown as RuleDefinition);
  const L = (source: unknown, extra: Any = {}) => ({ sign: 1, source, ...extra });
  const cu = { var: 'cu' };
  const nu = { var: 'nu' };
  const tx = { var: 'tx' };
  const none = { var: 'nope' };
  const shorthand = (got: string) => mismatch(`A term list outputs {total, lines}, or the shorthand "currency" (its total); this one is ${got}.`, '/output/type');
  const recMsg = mismatch('A term list outputs {total, lines}; the declared output does not match (total is currency or number; lines are {index, amount, skipped}).', '/output/type');
  const notRec = mismatch('A term list outputs {total, lines}, or the shorthand "currency" (its total).', '/output/type');
  const mixed = mismatch('The lines of a list must all be currency or all numbers.', '/lines');

  test('the shorthand follows the kind of the lines', () => {
    assert.deepEqual(tl([L(cu)], 'currency'), []);
    assert.deepEqual(tl([L(nu)], 'number'), []);
    assert.deepEqual(tl([L(cu)], 'number'), [shorthand('number')]);
    assert.deepEqual(tl([L(nu)], 'currency'), [shorthand('currency')]);
  });
  test('the shorthand is only currency or number', () => {
    assert.deepEqual(tl([L(cu)], 'text'), [shorthand('text')]);
    assert.deepEqual(tl([L(cu)], 'boolean'), [shorthand('boolean')]);
    assert.deepEqual(tl([], 'text'), [shorthand('text')]);
    assert.deepEqual(tl([], 'currency'), []);
    assert.deepEqual(tl([], 'number'), []);
  });
  test('lines of both kinds are refused', () => {
    assert.deepEqual(tl([L(cu), L(nu)], 'currency'), [mixed]);
    assert.deepEqual(tl([L(nu), L(cu)], 'number'), [mixed]);
    assert.deepEqual(tl([L(cu), L(cu)], 'currency'), []);
  });
  test('a currency multiplier on a number makes a currency amount; on a currency it is refused', () => {
    assert.deepEqual(tl([L(cu, { multiplier: cu })], 'currency'), [mismatch('A currency amount times a currency multiplier is not allowed.', '/lines/0/multiplier')]);
    assert.deepEqual(tl([L(nu, { multiplier: cu })], 'currency'), []);
    assert.deepEqual(tl([L(nu, { multiplier: cu })], 'number'), [shorthand('number')]);
    assert.deepEqual(tl([L(cu, { multiplier: nu })], 'currency'), []);
    assert.deepEqual(tl([L(nu, { multiplier: nu })], 'number'), []);
    assert.deepEqual(tl([L(nu, { multiplier: nu })], 'currency'), [shorthand('currency')]);
  });
  test('the multiplier of the second line is reported at that line', () => {
    assert.deepEqual(tl([L(cu), L(cu, { multiplier: cu })], 'currency'), [mismatch('A currency amount times a currency multiplier is not allowed.', '/lines/1/multiplier')]);
  });
  test('type problems in a source, multiplier, when or bracket are placed at it', () => {
    const bad = 'Operands of "+" need the same kind of value, got number and text.';
    const plus = { '+': [1, 'a'] };
    assert.deepEqual(tl([L(plus)], 'currency'), [mismatch(bad, '/lines/0/source')]);
    assert.deepEqual(tl([L(cu), L(cu, { multiplier: plus })], 'currency'), [mismatch(bad, '/lines/1/multiplier')]);
    assert.deepEqual(tl([L(cu, { when: plus })], 'currency'), [mismatch(bad, '/lines/0/when')]);
    assert.deepEqual(tl([L(cu)], 'currency', { brackets: [{ lines: [0], when: plus }] }), [mismatch(bad, '/brackets/0/when')]);
    assert.deepEqual(tl([L(cu)], 'currency', { brackets: [{ lines: [0], when: true }] }), []);
    assert.deepEqual(tl([L(cu, { when: true })], 'currency'), []);
  });
  test('a line must be a number or currency', () => {
    assert.deepEqual(tl([L(tx)], 'currency'), [mismatch('A line must be a number or currency, got text.', '/lines/0/source')]);
    assert.deepEqual(tl([L(cu), L({ var: 'an' })], 'currency'), [mismatch('A line must be a number or currency, got list of number.', '/lines/1/source')]);
    assert.deepEqual(tl([L(true)], 'currency'), [mismatch('A line must be a number or currency, got boolean.', '/lines/0/source')]);
  });
  test('a line of unknown type leaves the total unknown', () => {
    assert.deepEqual(tl([L(none)], 'currency'), []);
    assert.deepEqual(tl([L(none), L(cu)], 'currency'), []);
    assert.deepEqual(tl([L(none), L(cu)], 'number'), []);
    assert.deepEqual(tl([L({ if: [true, null, null] })], 'currency'), []);
    assert.deepEqual(tl([L(none), L(nu)], 'text'), [shorthand('text')]);
    assert.deepEqual(tl([L(none)], REC('currency')), []);
    assert.deepEqual(tl([L(none)], REC('number')), []);
    assert.deepEqual(tl([L(none)], REC('text')), [recMsg]);
  });
  test('the record output: total and lines of the same kind', () => {
    assert.deepEqual(tl([L(cu)], REC('currency')), []);
    assert.deepEqual(tl([L(nu)], REC('number')), []);
    assert.deepEqual(tl([L(cu)], REC('number')), [recMsg]);
    assert.deepEqual(tl([L(nu)], REC('currency')), [recMsg]);
    assert.deepEqual(tl([], REC('number')), []);
    assert.deepEqual(tl([], REC('currency')), []);
    assert.deepEqual(tl([], REC('text')), [recMsg]);
    assert.deepEqual(tl([L(cu)], REC('text')), [recMsg]);
  });
  test('the record output must have a numeric total and the lines shape', () => {
    assert.deepEqual(tl([L(cu)], { record: { lines: REC('currency').record.lines } }), [recMsg]);
    assert.deepEqual(tl([L(cu)], { record: { total: 'currency', lines: { list: { record: { index: 'number', amount: 'text', skipped: 'boolean' } } } } }), [recMsg]);
    assert.deepEqual(tl([L(cu)], { record: { ...REC('currency').record, extra: 'text' } }), [recMsg]);
  });
  test('an output that is neither the shorthand nor a record', () => {
    assert.deepEqual(tl([L(cu)], { list: 'number' }), [notRec]);
  });
});

describe('[rules] [validate] validateRule: the schema, the shape, defaults, params and code', () => {
  const lt = { kind: 'term_list', inputs: {}, params: {}, tests: [], output: { type: 'number' } };
  const tbl = (extra: Any) => ({ kind: 'decision_table', inputs: { xv: { type: 'number', required: true } }, params: {}, tests: [], output: { type: 'number' }, body: { hitPolicy: 'first', inputs: [{ name: 'x', expr: { var: 'xv' } }], outputs: [{ name: 'a', type: 'number' }], rows: [], default: [1], ...extra } }) as unknown as RuleDefinition;
  const inv = (message: string, path: string) => E('invalid_definition', message, path);

  test('a definition that is not an object is reported at the root', () => {
    assert.deepEqual(validateRule(null as unknown as RuleDefinition), [inv('Invalid input: expected object, received null', '')]);
    assert.deepEqual(validateRule(42 as unknown as RuleDefinition), [inv('Invalid input: expected object, received number', '')]);
  });
  test('a schema failure is invalid_definition at the pointer of the field; nothing else runs', () => {
    assert.deepEqual(validateRule({ kind: 'nope' } as unknown as RuleDefinition), [inv("Invalid discriminator value. Expected 'expression' | 'decision_table' | 'term_list' | 'code'", '/kind')]);
    assert.deepEqual(validateRule({ ...ex({ '+': [1] }), tests: [{ name: 1 }] } as unknown as RuleDefinition), [
      inv('Invalid input: expected string, received number', '/tests/0/name'),
      inv('Invalid input: expected record, received undefined', '/tests/0/input'),
      inv('Invalid input: expected nonoptional, received undefined', '/tests/0/expect'),
    ]);
  });
  test('path segments are escaped', () => {
    assert.deepEqual(validateRule(ex({ '+': [1] }, 'number', { 'a/b~c': { type: 'number', required: true } })), [inv('Invalid key in record', '/inputs/a~1b~0c')]);
    assert.deepEqual(validateRule(ex({ '+': [1] }, 'number', {}, { 'a/b': { type: 'number', value: 1 } })), [inv('Invalid key in record', '/params/a~1b')]);
  });
  test('at most 200 schema problems are returned', () => {
    const r = validateRule(ex({ '+': [1] }, 'number', {}, {}, Array.from({ length: 250 }, () => ({}))));
    assert.equal(r.length, 200);
    assert.deepEqual(r[199], inv('Invalid input: expected record, received undefined', '/tests/66/input'));
  });
  test('a shape problem stops the checks and keeps its own code and path', () => {
    assert.deepEqual(validateRule(tbl({ default: [1, 2] })), [inv('The default needs 1 value, one per output.', '/default')]);
    assert.deepEqual(validateRule(tbl({ outputs: [], default: null })), [inv('A decision table needs at least one output.', '/outputs')]);
    assert.deepEqual(validateRule(tbl({ rows: Array.from({ length: 1001 }, () => ({ tests: [null], outputs: [1] })) })), [E('limit', 'The table has 1,001 rows; the limit is 1,000 (tableRows).', '/rows')]);
    const body = { lines: [{ sign: 1, source: { '+': [1] } }], round: null };
    assert.deepEqual(validateRule({ ...lt, body: { ...body, brackets: [{ lines: [9], when: true }] } } as unknown as RuleDefinition), [inv('Bracket 1 names line 9, which does not exist (lines are numbered from 0).', '/brackets/0/lines/0')]);
    assert.deepEqual(validateRule({ ...lt, body: { ...body, round: 11 } } as unknown as RuleDefinition), [inv('Rounding must be null (none) or a whole number of places from 0 to 10.', '/round')]);
  });
  test('at most 200 shape problems are returned', () => {
    const body = { lines: [{ sign: 1, source: { '+': [1] } }], round: null, brackets: Array.from({ length: 100 }, () => ({ lines: [9, 9, 9], when: true })) };
    const r = validateRule({ ...lt, body } as unknown as RuleDefinition);
    assert.equal(r.length, 200);
    assert.deepEqual(r[2], inv('Bracket 1 names more lines than the list has.', '/brackets/0/lines'));
    assert.deepEqual(r[199], inv('Bracket 67 names line 9, which does not exist (lines are numbered from 0).', '/brackets/66/lines/1'));
  });
  test('the default of an input must be of its type', () => {
    const d = (type: unknown, def: unknown) => validateRule(ex({ '+': [1] }, 'number', { aa: { type, required: false, default: def } }));
    assert.deepEqual(d('number', 'x'), [inv('The default of input "aa" is not a number: Expected a number, got string.', '/inputs/aa/default')]);
    assert.deepEqual(d({ list: 'number' }, 5), [inv('The default of input "aa" is not a list of number: Expected a list, got number.', '/inputs/aa/default')]);
    assert.deepEqual(d({ record: { z: 'number' } }, 5), [inv('The default of input "aa" is not a record: Expected a record, got number.', '/inputs/aa/default')]);
    assert.deepEqual(d('number', 5), []);
    assert.deepEqual(d('number', 0), [] );
    assert.deepEqual(d('text', null), []);
    assert.deepEqual(d('number', undefined), []);
  });
  test('every bad default is reported, in input order', () => {
    const r = validateRule(ex({ '+': [1] }, 'number', {
      aa: { type: 'number', required: false, default: 'x' },
      bb: { type: 'date', required: false, default: 'nope' },
      cc: { type: 'boolean', required: false, default: 1 },
    }));
    assert.deepEqual(r, [
      inv('The default of input "aa" is not a number: Expected a number, got string.', '/inputs/aa/default'),
      inv('The default of input "bb" is not a date: "nope" is not a date (YYYY-MM-DD)', '/inputs/bb/default'),
      inv('The default of input "cc" is not a boolean: Expected a boolean, got number.', '/inputs/cc/default'),
    ]);
  });
  test('the value of a param must be of its type', () => {
    const p = (type: unknown, value: unknown) => validateRule(ex({ '+': [1] }, 'number', {}, { pp: { type, value } }));
    assert.deepEqual(p('number', 'x'), [inv('The value of param "pp" is not a number: Expected a number, got string.', '/params/pp/value')]);
    assert.deepEqual(p('date', '2026-13-01'), [inv('The value of param "pp" is not a date: not a real calendar date', '/params/pp/value')]);
    assert.deepEqual(p({ list: { list: 'text' } }, 'x'), [inv('The value of param "pp" is not a list of list of text: Expected a list, got string.', '/params/pp/value')]);
    assert.deepEqual(p('number', null), []);
    assert.deepEqual(p('number', 1), []);
    assert.deepEqual(p({ list: 'text' }, ['a']), []);
  });
  test('a bad default and a bad param are both reported, defaults first', () => {
    const r = validateRule(ex({ '+': [1] }, 'number', { aa: { type: 'number', required: false, default: 'x' } }, { pp: { type: 'number', value: 'y' } }));
    assert.deepEqual(r.map((p) => p.path), ['/inputs/aa/default', '/params/pp/value']);
  });
  test('a code rule must be one function expression; its defaults are still checked; it has no call graph', () => {
    const code = (source: string, extra: Any = {}) => ({ kind: 'code', inputs: {}, params: {}, tests: [], output: { type: 'number' }, body: { language: 'js', source }, ...extra }) as unknown as RuleDefinition;
    const notFn = inv('The code must be a function expression, such as (input, params, h) => output.', '/body/source');
    assert.deepEqual(validateRule(code('(input, params, h) => 1')), []);
    assert.deepEqual(validateRule(code('return 1')), [notFn]);
    assert.deepEqual(validateRule(code('return 1', { inputs: { aa: { type: 'number', required: false, default: 'x' } } })), [notFn, inv('The default of input "aa" is not a number: Expected a number, got string.', '/inputs/aa/default')]);
    assert.deepEqual(validateRule(code('() => 1'), { rules: sourceOf([BILLABLE_KM]) }), []);
  });
  test('code is not walked as an expression: nothing in a code body is an unknown operator', () => {
    const code = { kind: 'code', inputs: {}, params: {}, tests: [], output: { type: 'number' }, body: { language: 'js', source: '() => 1' } } as unknown as RuleDefinition;
    assert.deepEqual(validateRule(code, { rules: sourceOf([]) }), []);
  });
});

describe('[rules] [validate] size and strict-mode checks on every expression', () => {
  const nest = (n: number) => {
    let e: unknown = true;
    for (let i = 0; i < n; i++) e = { '!': e };
    return e;
  };
  test('a too-deep or too-large expression is a limit problem and stops the type checks', () => {
    assert.deepEqual(validateRule(ex(nest(70), 'boolean')), [E('limit', 'The expression is nested 71 levels deep; the limit is 64 (depth).', '')]);
    assert.deepEqual(validateRule(ex(nest(63), 'boolean')), []);
    assert.deepEqual(validateRule(ex({ '+': Array.from({ length: 5001 }, () => 1) })), [E('limit', 'The expression has 5,002 nodes; the limit is 5,000 (nodes).', '')]);
    assert.deepEqual(validateRule(ex({ '+': Array.from({ length: 4990 }, () => 1) })), []);
  });
  test('an oversized expression does not hide problems in the others, and type checks are skipped', () => {
    const big = { '+': Array.from({ length: 5001 }, () => 1) };
    const table = dt(
      [{ name: 'x', expr: big }, { name: 'y', expr: { zork: 1 } }],
      [{ name: 'a', type: 'number' }],
      [{ tests: [null, null], outputs: [{ '+': [] }] }],
      [{ '+': [1, 'a'] }],
      'number',
      {},
      { xv: { type: 'number', required: true } },
    );
    assert.deepEqual(validateRule(table), [
      E('limit', 'The expression has 5,002 nodes; the limit is 5,000 (nodes).', '/inputs/0/expr'),
      unk('zork', '/inputs/1/expr'),
      E('invalid_definition', '"+" needs at least one operand.', '/rows/0/outputs/0'),
    ]);
  });
  test('strict mode: operand counts', () => {
    assert.deepEqual(validateRule(ex({ '+': [] })), [E('invalid_definition', '"+" needs at least one operand.', '')]);
    assert.deepEqual(validateRule(ex({ '-': [1, 2, 3] })), [E('invalid_definition', '"-" needs one or two operands.', '')]);
    assert.deepEqual(validateRule(ex({ '-': 1 })), []);
    assert.deepEqual(validateRule(ex({ '+': [1, { '*': [] }] })), [E('invalid_definition', '"*" needs at least one operand.', '/+/1')]);
  });
  test('an unknown operator and a strict problem are both reported, the unknown one first', () => {
    const r = validateRule(ex({ '+': [{ foo: 1 }, { '*': [] }] }));
    assert.equal(r[0].code, 'unknown_logic_op');
    assert.equal(r[1].code, 'invalid_definition');
    assert.equal(r[1].path, '/+/1');
  });
  test('a rule is checked in no mode but strict: no problems for a clean table of every cell kind', () => {
    const xin = { xv: { type: 'number', required: true } };
    const rows = [
      { tests: [{ between: [0, 5] }], outputs: [1] },
      { tests: [{ in: [[7, 8]] }], outputs: [2] },
      { tests: [{ '!=': [6] }], outputs: [3] },
    ];
    assert.deepEqual(validateRule(dt([{ name: 'x', expr: { var: 'xv' } }], [{ name: 'a', type: 'number' }], rows, [0], 'number', {}, xin)), []);
  });
});
