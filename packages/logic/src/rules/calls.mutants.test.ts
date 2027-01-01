// Mutant-killing tests for calls.ts: the `rule` operator (exact errors, messages, paths, resolve arguments, traces) and the
// static call graph (callsIn, collectRuleCalls, callGraphProblems).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Problem, RuleDefinition } from '@wb/types';
import { evaluate } from '../eval/evaluate.ts';
import { callGraphProblems, callsIn, collectRuleCalls } from './calls.ts';
import { evaluateRule, type RuleSource, type RuleVersionLike } from './evaluate-rule.ts';
import { BILLABLE_KM, CODE_RULE, sourceOf, version } from './fixtures.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const ASOF = '2026-03-01';
const ex = (key: string, body: unknown, versionNo = 1, inputs: Any = {}, output: Any = 'number'): RuleVersionLike =>
  version(key, { kind: 'expression', inputs, params: {}, output: { type: output }, tests: [], body } as unknown as RuleDefinition, versionNo);
const call = (key: unknown, bound: unknown = {}, ...rest: unknown[]) => ({ rule: [key, bound, ...rest] });
const E = (code: string, message: string, path: string, extra: Record<string, unknown> = {}) => ({ code, message, path, ...extra });
const G = (code: string, message: string, path?: string): Problem => ({ level: 'error', code, message, ...(path === undefined ? {} : { path }) });
/** A source that records every resolve and exists call. */
function spySource(rules: RuleVersionLike[], inForce?: Parameters<typeof sourceOf>[1]) {
  const inner = sourceOf(rules, inForce);
  const resolved: { key: string; opts: Any }[] = [];
  const src: RuleSource = {
    resolve(key, opts) { resolved.push({ key, opts }); return inner.resolve(key, opts); },
    exists: inner.exists,
  };
  return { src, resolved };
}
const strictEv = (expr: unknown, rules?: RuleSource, extra: Record<string, unknown> = {}) => evaluate(expr, {}, { mode: 'strict', rules, asOf: ASOF, ...extra } as Any);
const legacyEv = (expr: unknown, rules?: RuleSource, extra: Record<string, unknown> = {}) => evaluate(expr, {}, { mode: 'legacy', rules, asOf: ASOF, ...extra } as Any);

describe('[rules] [calls] the rule operator: argument checks', () => {
  const src = sourceOf([BILLABLE_KM]);
  test('the key must be a text: error, path, strict poisons and legacy is empty', () => {
    for (const key of [5, null, true, { a: 1 }, ['a']]) {
      const s = strictEv(call(key), src);
      assert.equal(s.value, null);
      assert.deepEqual(s.errors, [E('invalid_argument', 'rule needs the key of a rule, written as a text.', '/rule/0')]);
      const l = legacyEv(call(key), src);
      assert.equal(l.value, null);
      assert.deepEqual(l.errors, [E('invalid_argument', 'rule needs the key of a rule, written as a text.', '/rule/0')]);
    }
    assert.deepEqual(strictEv({ rule: 5 }, src).errors, [E('invalid_argument', 'rule needs the key of a rule, written as a text.', '/rule')]);
    assert.deepEqual(strictEv({ '+': [1, { rule: [5] }] }, src).errors, [E('invalid_argument', 'rule needs the key of a rule, written as a text.', '/+/1/rule/0')]);
  });
  test('legacy mode continues with an empty value; strict mode fails the whole expression', () => {
    assert.equal(strictEv({ coalesce: [call(5), 7] }, src).value, null);
    assert.equal(legacyEv({ coalesce: [call(5), 7] }, src).value, 7);
  });
  test('the version pin must be a whole number from 1', () => {
    for (const v of [0, -1, 1.5, '2', true, null, NaN, Infinity]) {
      const r = strictEv(call('billable_km', { visit_km: 1 }, { version: v }), src);
      // null is "no version" for a pin object? no: only an absent version is, so null is refused too
      assert.deepEqual(r.errors, [E('invalid_argument', 'The version of a rule call must be a whole number.', '/rule/2')], String(v));
    }
    assert.equal(legacyEv(call('billable_km', { visit_km: 1 }, { version: 0 }), src).value, null);
  });
  test('no pin, an empty pin or a pin that is not a record all mean the newest version', () => {
    for (const pin of [undefined, null, {}, { version: undefined }, [], [3], 3, 'x', true]) {
      const { src: s, resolved } = spySource([BILLABLE_KM]);
      const r = strictEv(call('billable_km', { visit_km: 1 }, pin), s);
      assert.deepEqual(r.errors, [], JSON.stringify(pin));
      assert.equal(r.value, 16);
      assert.deepEqual(resolved, [{ key: 'billable_km', opts: { asOf: ASOF } }]);
    }
  });
  test('a valid pin is passed to resolve with the date', () => {
    const { src: s, resolved } = spySource([BILLABLE_KM, { ...BILLABLE_KM, versionNo: 7 }]);
    assert.equal(strictEv(call('billable_km', { visit_km: 1 }, { version: 7 }), s).value, 16);
    assert.equal(strictEv(call('billable_km', { visit_km: 1 }, { version: 1 }), s).value, 16);
    assert.deepEqual(resolved, [{ key: 'billable_km', opts: { asOf: ASOF, version: 7 } }, { key: 'billable_km', opts: { asOf: ASOF, version: 1 } }]);
  });
  test('argument checks come first: a bad key beats a missing source, a bad pin beats a missing source', () => {
    assert.deepEqual(strictEv(call(5)).errors.map((e) => e.code), ['invalid_argument']);
    assert.deepEqual(strictEv(call('k', {}, { version: 0 })).errors.map((e) => e.code), ['invalid_argument']);
  });
});

describe('[rules] [calls] depth, loops and unknown callees', () => {
  const noop = ex('k', 1);
  test('depth: the call is refused once callDepth is reached; the limit is named', () => {
    const src = sourceOf([noop]);
    const ok = strictEv(call('k'), src, { callDepth: 9 });
    assert.deepEqual(ok.errors, []);
    assert.equal(ok.value, 1);
    const bad = strictEv(call('k'), src, { callDepth: 10 });
    assert.deepEqual(bad.errors, [E('call_depth', 'Rules call each other more than 10 deep (callDepth).', '', { limit: 'callDepth' })]);
    assert.equal(bad.value, null);
    const deep = strictEv({ '+': [1, call('k')] }, src, { callDepth: 12 });
    assert.deepEqual(deep.errors, [E('call_depth', 'Rules call each other more than 10 deep (callDepth).', '/+/1', { limit: 'callDepth' })]);
  });
  test('depth uses the limit in force', () => {
    const src = sourceOf([noop]);
    assert.deepEqual(strictEv(call('k'), src, { callDepth: 1, limits: { callDepth: 2 } }).errors, []);
    assert.deepEqual(strictEv(call('k'), src, { callDepth: 2, limits: { callDepth: 2 } }).errors, [
      E('call_depth', 'Rules call each other more than 2 deep (callDepth).', '', { limit: 'callDepth' }),
    ]);
  });
  test('depth is checked before the source is looked at, legacy gives an empty value and the error', () => {
    const r = legacyEv(call('k'), undefined, { callDepth: 10 });
    assert.equal(r.value, null);
    assert.deepEqual(r.errors.map((e) => e.code), ['call_depth']);
  });
  test('a loop through the call stack: the chain is spelt out', () => {
    const src = sourceOf([noop, ex('a', 1)]);
    assert.deepEqual(strictEv(call('a'), src, { callStack: ['a'] }).errors, [E('call_loop', 'Rule "a" calls itself (through a → a).', '')]);
    assert.deepEqual(strictEv(call('a'), src, { callStack: ['x', 'a'] }).errors, [E('call_loop', 'Rule "a" calls itself (through x → a → a).', '')]);
    assert.deepEqual(strictEv({ '+': [1, call('a')] }, src, { callStack: ['a', 'b'] }).errors, [E('call_loop', 'Rule "a" calls itself (through a → b → a).', '/+/1')]);
    assert.deepEqual(strictEv(call('k'), src, { callStack: ['a'] }).errors, []);
    assert.deepEqual(legacyEv(call('a'), src, { callStack: ['a'] }).errors.map((e) => e.code), ['call_loop']);
  });
  test('a rule that calls itself at run time reports the loop with the whole chain', () => {
    const a = ex('a', call('b'));
    const b = ex('b', call('a'));
    const t = evaluateRule(a, {}, { asOf: ASOF, rules: sourceOf([a, b]) });
    assert.deepEqual(t.errors, [E('call_loop', 'In rule "b": Rule "a" calls itself (through a → b → a).', '', { rule: 'b' })]);
  });
  test('no source: unknown_rule', () => {
    assert.deepEqual(strictEv(call('k')).errors, [E('unknown_rule', 'Rule "k" is unknown.', '')]);
    assert.equal(legacyEv(call('k')).value, null);
  });
  test('a source that has no such rule: unknown_rule; with exists it is not_in_force', () => {
    assert.deepEqual(strictEv(call('nope'), sourceOf([noop])).errors, [E('unknown_rule', 'Rule "nope" is unknown.', '')]);
    const never = sourceOf([noop], () => false);
    assert.deepEqual(strictEv(call('k'), never).errors, [E('not_in_force', `Rule "k" has no version in force on ${ASOF}.`, '')]);
    assert.deepEqual(strictEv({ '+': [1, call('k')] }, never).errors, [E('not_in_force', `Rule "k" has no version in force on ${ASOF}.`, '/+/1')]);
    assert.equal(legacyEv(call('k'), never).value, null);
  });
  test('not_in_force names a pinned version, and an empty date when there is none', () => {
    const never = sourceOf([noop], () => false);
    assert.deepEqual(strictEv(call('k', {}, { version: 3 }), never).errors, [E('not_in_force', `Rule "k" has no version in force on ${ASOF} (version 3).`, '')]);
    assert.deepEqual(strictEv(call('k'), never, { asOf: undefined }).errors, [E('not_in_force', 'Rule "k" has no version in force on .', '')]);
  });
  test('a source without exists, or one that throws, is unknown_rule / not_in_force by exists', () => {
    const noExists: RuleSource = { resolve: () => null };
    assert.deepEqual(strictEv(call('k'), noExists).errors, [E('unknown_rule', 'Rule "k" is unknown.', '')]);
    const throwing: RuleSource = { resolve: () => { throw new Error('boom'); } };
    assert.deepEqual(strictEv(call('k'), throwing).errors, [E('unknown_rule', 'Rule "k" is unknown.', '')]);
    const throwingExists: RuleSource = { resolve: () => { throw new Error('boom'); }, exists: () => true };
    assert.deepEqual(strictEv(call('k'), throwingExists).errors, [E('not_in_force', `Rule "k" has no version in force on ${ASOF}.`, '')]);
    assert.equal(legacyEv(call('k'), throwing).value, null);
  });
  test('the date asked of the source: asOf, or the empty text when there is none (never a clock)', () => {
    const { src, resolved } = spySource([noop]);
    strictEv(call('k'), src);
    strictEv(call('k'), src, { asOf: undefined });
    assert.deepEqual(resolved, [{ key: 'k', opts: { asOf: ASOF } }, { key: 'k', opts: { asOf: '' } }]);
    assert.equal(strictEv(call('k'), src, { asOf: undefined }).value, 1);
  });
  test('a code rule cannot be called', () => {
    const src = sourceOf([CODE_RULE]);
    assert.deepEqual(strictEv(call('code_thing'), src).errors, [E('code_rule_call', 'Rule "code_thing" is a code rule; an expression cannot call it.', '')]);
    assert.equal(legacyEv(call('code_thing'), src).value, null);
  });
});

describe('[rules] [calls] binding the inputs', () => {
  const callee = ex('callee', { '+': [{ var: 'a' }, { var: 'b' }] }, 1, { a: { type: 'number', required: true }, b: { type: 'number', default: 10 } });
  const src = sourceOf([callee]);
  test('inputs are evaluated in the caller and handed over by name', () => {
    assert.equal(strictEv(call('callee', { a: { '+': [1, 2] }, b: 4 }), src).value, 7);
    assert.equal(strictEv(call('callee', { a: 1 }), src).value, 11);
    assert.equal(legacyEv(call('callee', { a: 1 }), src).value, 11);
  });
  test('no inputs at all: null or undefined bound; the callee reports what it misses', () => {
    for (const bound of [null, undefined]) {
      const r = strictEv({ rule: ['callee', bound] }, src);
      assert.equal(r.value, null);
      assert.deepEqual(r.errors, [E('missing_input', 'In rule "callee": Missing required input "a".', '', { rule: 'callee' })]);
    }
    assert.deepEqual(strictEv({ rule: 'callee' }, src).errors, [E('missing_input', 'In rule "callee": Missing required input "a".', '', { rule: 'callee' })]);
  });
  test('the inputs of a call must be a record (not a list, text, number)', () => {
    for (const bound of [[1], 'x', 5, true]) {
      const s = strictEv(call('callee', bound), src);
      assert.deepEqual(s.errors, [E('invalid_argument', 'The inputs of a rule call must be a record of expressions.', '/rule/1')]);
      const l = legacyEv(call('callee', bound), src);
      assert.equal(l.value, null);
      assert.deepEqual(l.errors, [E('invalid_argument', 'The inputs of a rule call must be a record of expressions.', '/rule/1')]);
    }
    assert.deepEqual(strictEv({ '+': [1, call('callee', [1])] }, src).errors.map((e) => e.path), ['/+/1/rule/1']);
  });
  test('an undeclared input: an error in strict mode (path of the input), ignored in legacy', () => {
    const s = strictEv(call('callee', { a: 1, bogus: 2 }), src);
    assert.equal(s.value, null);
    assert.deepEqual(s.errors, [E('invalid_argument', 'Rule "callee" has no input "bogus".', '/rule/1/bogus')]);
    const l = legacyEv(call('callee', { a: 1, bogus: 2 }), src);
    assert.equal(l.value, 11);
    assert.deepEqual(l.errors, []);
    // every undeclared input is reported, in order
    assert.deepEqual(strictEv(call('callee', { x: 1, a: 1, y: 2 }), src).errors.map((e) => e.message), ['Rule "callee" has no input "x".', 'Rule "callee" has no input "y".']);
    // inherited names are not declared inputs
    assert.deepEqual(strictEv(call('callee', { a: 1, toString: 2 }), src).errors.map((e) => e.message), ['Rule "callee" has no input "toString".']);
    assert.deepEqual(strictEv(call('callee', { a: 1, constructor: 2 }), src).errors.map((e) => e.message), ['Rule "callee" has no input "constructor".']);
  });
  test('an undeclared input is not passed on to the callee', () => {
    const seen = ex('seen', { var: 'x' }, 1, { a: { type: 'number' } }, 'number');
    const traced = legacyEv(call('seen', { a: 1, x: 2 }), sourceOf([seen]), { trace: true });
    assert.deepEqual(traced.calls![0].input, { a: 1 });
    assert.equal(traced.value, null);
  });
  test('an input that fails in the caller: reported at its own path, escaped; the callee does not run', () => {
    const { src: s, resolved } = spySource([callee]);
    const r = strictEv(call('callee', { a: { '/': [1, 0] } }), s);
    assert.equal(r.value, null);
    assert.equal(r.errors.length, 1);
    assert.equal(r.errors[0].path, '/rule/1/a');
    assert.equal(r.errors[0].code, 'division_by_zero');
    const r2 = strictEv(call('callee', { 'a/b~c': { '/': [1, 0] } }), s);
    assert.deepEqual(r2.errors.map((e) => e.path), ['/rule/1/a~1b~0c']);
    assert.equal(resolved.length, 2);
    const l = legacyEv(call('callee', { a: { '/': [1, 0] } }), s);
    assert.equal(l.value, null);
  });
  test('a failing input that is also undeclared reports only its own error; later inputs are still evaluated', () => {
    const r = strictEv(call('callee', { zzz: { '/': [1, 0] }, yyy: 1 }), src);
    assert.deepEqual(r.errors.map((e) => `${e.code}@${e.path}`), ['division_by_zero@/rule/1/zzz', 'invalid_argument@/rule/1/yyy']);
    const both = strictEv(call('callee', { a: { '/': [1, 0] }, b: { '/': [2, 0] } }), src);
    assert.deepEqual(both.errors.map((e) => e.path), ['/rule/1/a', '/rule/1/b']);
  });
  test('legacy: a failing input is empty, so the callee runs and misses it', () => {
    const r = legacyEv({ coalesce: [call('callee', { a: { rule: [5] } }), 1] }, src);
    assert.equal(r.value, 1);
    assert.deepEqual(r.errors.map((e) => e.code), ['invalid_argument', 'missing_input']);
  });
  test('the inputs built here are weighed against the output cap', () => {
    const big = ex('big', { count: [{ var: 'xs' }] }, 1, { xs: { type: { list: 'number' } } });
    const r = strictEv(call('big', { xs: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] }), sourceOf([big]), { limits: { listItems: 5 } });
    assert.equal(r.value, null);
    assert.ok(r.errors.length > 0);
    assert.equal(r.errors[0].limit, 'listItems');
  });
});

describe('[rules] [calls] the result of a call', () => {
  test('the callee runs strictly as of the same date, with its own params', () => {
    const rateRule = ex('rate', { '*': [{ param: 'r' }, { var: 'n' }] }, 1, { n: { type: 'number', required: true } });
    (rateRule.definition as Any).params = { r: { type: 'currency', value: 5 } };
    (rateRule.definition as Any).output = { type: 'currency' };
    const r = strictEv(call('rate', { n: 3 }), sourceOf([rateRule]));
    assert.deepEqual(r.errors, []);
    assert.equal(String(r.value), '15');
  });
  test('the callee keeps full precision when its value is used by the caller', () => {
    const third = ex('third', { '+': [0.1, 0.2] });
    const r = strictEv({ '-': [call('third'), 0.3] }, sourceOf([third]));
    assert.equal(r.value, 0);
    assert.deepEqual(r.errors, []);
  });
  test('a callee failure in strict mode: wrapped message, the callee path is the call path, rule named, limit kept', () => {
    const bad = ex('bad', { '/': [1, 0] });
    const s = strictEv({ '+': [1, call('bad')] }, sourceOf([bad]));
    assert.equal(s.value, null);
    assert.equal(s.errors.length, 1);
    assert.equal(s.errors[0].code, 'division_by_zero');
    assert.match(s.errors[0].message, /^In rule "bad": /);
    assert.equal(s.errors[0].path, '/+/1');
    assert.equal(s.errors[0].rule, 'bad');
    assert.equal(s.errors[0].limit, undefined);
  });
  test('a callee failure in legacy mode: an empty value and the same error', () => {
    const bad = ex('bad', { '/': [1, 0] });
    const l = legacyEv({ coalesce: [call('bad'), 1] }, sourceOf([bad]));
    assert.equal(l.value, 1);
    assert.equal(l.errors.length, 1);
    assert.equal(l.errors[0].path, '/coalesce/0');
    assert.equal(l.errors[0].rule, 'bad');
  });
  test('every error of the callee is carried; one that names a deeper rule keeps that rule', () => {
    const inner = ex('inner', { '/': [1, 0] });
    const outer = ex('outer', call('inner'));
    const s = strictEv(call('outer'), sourceOf([inner, outer]));
    assert.equal(s.errors.length, 1);
    assert.equal(s.errors[0].rule, 'inner');
    assert.match(s.errors[0].message, /^In rule "outer": In rule "inner": /);
    const two = ex('two', { '+': [{ '/': [1, 0] }, { rule: [5] }] });
    const m = strictEv(call('two'), sourceOf([two]));
    assert.deepEqual(m.errors.map((e) => e.code), ['division_by_zero', 'invalid_argument']);
    assert.deepEqual(m.errors.map((e) => e.path), ['', '']);
    assert.deepEqual(m.errors.map((e) => e.rule), ['two', 'two']);
    assert.deepEqual(m.errors.map((e) => e.message.startsWith('In rule "two": ')), [true, true]);
  });
  test('a limit hit inside the callee is carried to the caller', () => {
    const wide = ex('wide', { count: [{ var: 'xs' }] }, 1, { xs: { type: { list: 'number' } } });
    const r = strictEv(call('wide', { xs: [1, 2, 3] }), sourceOf([wide]), { limits: { listItems: 2 } });
    assert.equal(r.errors[0].limit, 'listItems');
    const ops = ex('ops', { sum: [{ map: [[1, 2, 3, 4, 5, 6, 7, 8, 9, 10], { '+': [{ var: '' }, 1] }] }] });
    const o = strictEv(call('ops'), sourceOf([ops]), { limits: { ops: 20 } });
    assert.ok(o.errors.some((e) => e.limit === 'ops'));
    assert.equal(o.value, null);
  });
  test('a callee that spent the budget ends the whole evaluation', () => {
    const ops = ex('ops', { sum: [{ map: [[1, 2, 3, 4, 5, 6, 7, 8, 9, 10], { '+': [{ var: '' }, 1] }] }] });
    const r = legacyEv({ '+': [call('ops'), call('ops'), call('ops')] }, sourceOf([ops]), { limits: { ops: 40 } });
    assert.ok(r.errors.some((e) => e.limit === 'ops'));
    assert.equal(r.errors.filter((e) => e.limit === 'ops' && e.path === '/+/0').length >= 1, true);
  });
  test('the calls of a callee are nested one level deeper', () => {
    const c = ex('c', 5);
    const b = ex('b', call('c'));
    const a = ex('a', call('b'));
    const t = evaluateRule(a, {}, { asOf: ASOF, rules: sourceOf([a, b, c]), trace: true });
    assert.equal(t.value, 5);
    assert.equal(t.calls.length, 1);
    assert.equal(t.calls[0].rule.key, 'b');
    assert.equal(t.calls[0].calls.length, 1);
    assert.equal(t.calls[0].calls[0].rule.key, 'c');
    assert.equal(t.calls[0].calls[0].calls.length, 0);
    // a deep chain of exactly callDepth calls works, one more does not
    const chain = (n: number) => Array.from({ length: n }, (_, i) => (i === n - 1 ? ex(`r${i}`, 1) : ex(`r${i}`, call(`r${i + 1}`))));
    const ten = chain(11);
    assert.deepEqual(evaluateRule(ten[0], {}, { asOf: ASOF, rules: sourceOf(ten) }).errors, []);
    const eleven = chain(12);
    const bad = evaluateRule(eleven[0], {}, { asOf: ASOF, rules: sourceOf(eleven) });
    assert.equal(bad.errors[0].code, 'call_depth');
    assert.equal(bad.errors[0].limit, 'callDepth');
    assert.equal(bad.errors[0].rule, 'r10');
    assert.equal(bad.errors[0].message.endsWith('Rules call each other more than 10 deep (callDepth).'), true);
  });
  test('trace: the call is recorded with its input, value and the version it ran', () => {
    const v3 = ex('billable_km', BILLABLE_KM.definition.body, 3);
    (v3.definition as Any).inputs = BILLABLE_KM.definition.inputs;
    (v3.definition as Any).params = (BILLABLE_KM.definition as Any).params;
    const caller = ex('caller', { '+': [1, call('billable_km', { visit_km: 5 })] });
    const t = evaluateRule(caller, {}, { asOf: ASOF, rules: sourceOf([v3, caller]), trace: true });
    assert.equal(t.value, 21);
    assert.deepEqual(t.calls.map((c) => [c.rule.key, c.rule.versionNo, c.value, c.input]), [['billable_km', 3, 20, { visit_km: 5 }]]);
    const n = t.nodes.filter((x) => x.op === 'rule_version');
    assert.deepEqual(n.map((x) => ({ path: x.path, text: x.text, value: x.value })), [{ path: '/+/1', text: 'billable_km version 3', value: 3 }]);
  });
  test('trace: an unversioned callee is named so', () => {
    const anon = { key: 'anon', versionNo: null, definition: ex('anon', 4).definition } as RuleVersionLike;
    const caller = ex('caller', call('anon'));
    const t = evaluateRule(caller, {}, { asOf: ASOF, rules: sourceOf([anon, caller]), trace: true });
    assert.equal(t.value, 4);
    const n = t.nodes.filter((x) => x.op === 'rule_version');
    assert.deepEqual(n.map((x) => ({ path: x.path, text: x.text, value: x.value })), [{ path: '', text: 'anon version unversioned', value: null }]);
  });
  test('without tracing nothing is recorded', () => {
    const caller = ex('caller', call('billable_km', { visit_km: 5 }));
    const t = evaluateRule(caller, {}, { asOf: ASOF, rules: sourceOf([BILLABLE_KM, caller]) });
    assert.equal(t.value, 20);
    assert.deepEqual(t.calls, []);
    assert.deepEqual(t.nodes, []);
    const e = strictEv(call('billable_km', { visit_km: 5 }), sourceOf([BILLABLE_KM]));
    assert.equal(e.calls, undefined);
    assert.equal(e.nodes, undefined);
  });
  test('trace of a failed call: the call is still listed with its errors', () => {
    const bad = ex('bad', { '/': [1, 0] });
    const t = evaluateRule(ex('c', call('bad')), {}, { asOf: ASOF, rules: sourceOf([bad]), trace: true });
    assert.equal(t.calls.length, 1);
    assert.equal(t.calls[0].errors[0].code, 'division_by_zero');
    assert.equal(t.calls[0].value, null);
  });
});

describe('[rules] [calls] callsIn', () => {
  test('finds every call in reading order with its pointer', () => {
    assert.deepEqual(callsIn({ '+': [call('a'), call('b')] }, ''), [{ key: 'a', path: '/+/0/rule' }, { key: 'b', path: '/+/1/rule' }]);
    assert.deepEqual(callsIn(call('a'), 'base'), [{ key: 'a', path: 'base/rule' }]);
    assert.deepEqual(callsIn({ rule: 'a' }, ''), [{ key: 'a', path: '/rule' }]);
    assert.deepEqual(callsIn([call('a'), [call('b')]], ''), [{ key: 'a', path: '/0/rule' }, { key: 'b', path: '/1/0/rule' }]);
    assert.deepEqual(callsIn({ '+': [1, { '*': [2, call('x')] }, call('y')] }, ''), [{ key: 'x', path: '/+/1/*/1/rule' }, { key: 'y', path: '/+/2/rule' }]);
  });
  test('a single (non-list) argument has no index', () => {
    assert.deepEqual(callsIn({ '!': call('a') }, ''), [{ key: 'a', path: '/!/rule' }]);
    assert.deepEqual(callsIn({ '!': [call('a')] }, ''), [{ key: 'a', path: '/!/0/rule' }]);
  });
  test('operator names are escaped', () => {
    assert.deepEqual(callsIn({ 'a/b~c': [call('k')] }, ''), [{ key: 'k', path: '/a~1b~0c/0/rule' }]);
    assert.deepEqual(callsIn({ 'a/b~c': call('k') }, ''), [{ key: 'k', path: '/a~1b~0c/rule' }]);
  });
  test('the pin: only a numeric version is kept', () => {
    assert.deepEqual(callsIn(call('a', {}, { version: 2 }), ''), [{ key: 'a', version: 2, path: '/rule' }]);
    assert.deepEqual(callsIn(call('a', {}, { version: 0 }), ''), [{ key: 'a', version: 0, path: '/rule' }]);
    for (const pin of [{ version: '2' }, {}, null, undefined, 3, 'x']) assert.deepEqual(callsIn(call('a', {}, pin), ''), [{ key: 'a', path: '/rule' }], JSON.stringify(pin));
    assert.deepEqual(Object.keys(callsIn(call('a', {}, { version: 2 }), '')[0]), ['key', 'version', 'path']);
  });
  test('the bound inputs are searched, with escaped names; lists and non-records are not', () => {
    const found = callsIn(call('a', { x: call('b'), 'y/z~': call('c') }), '');
    assert.deepEqual(found[0], { key: 'a', path: '/rule' });
    assert.deepEqual(found.slice(1).sort((p, q) => p.key.localeCompare(q.key)), [{ key: 'b', path: '/rule/1/x/rule' }, { key: 'c', path: '/rule/1/y~1z~0/rule' }]);
    assert.deepEqual(callsIn(call('a', [call('b')]), ''), [{ key: 'a', path: '/rule' }]);
    assert.deepEqual(callsIn(call('a', null), ''), [{ key: 'a', path: '/rule' }]);
    assert.deepEqual(callsIn(call('a', 'x'), ''), [{ key: 'a', path: '/rule' }]);
    assert.deepEqual(callsIn(call('a', { x: { '+': [1, call('b')] } }), ''), [{ key: 'a', path: '/rule' }, { key: 'b', path: '/rule/1/x/+/1/rule' }]);
  });
  test('the arguments of a rule call beyond the bound inputs are not searched', () => {
    assert.deepEqual(callsIn(call('a', {}, { version: 1, extra: call('b') }), ''), [{ key: 'a', version: 1, path: '/rule' }]);
  });
  test('a key that is not a written text is not listed, but its inputs still are', () => {
    assert.deepEqual(callsIn(call(5, { x: call('b') }), ''), [{ key: 'b', path: '/rule/1/x/rule' }]);
    assert.deepEqual(callsIn(call({ var: 'k' }), ''), []);
    assert.deepEqual(callsIn(call(null), ''), []);
  });
  test('var is skipped (its default is data); other operators are searched', () => {
    assert.deepEqual(callsIn({ var: ['x', call('a')] }, ''), []);
    assert.deepEqual(callsIn({ var: call('a') }, ''), []);
    assert.deepEqual(callsIn({ coalesce: [{ var: 'x' }, call('a')] }, ''), [{ key: 'a', path: '/coalesce/1/rule' }]);
  });
  test('records of several keys, scalars and null are data', () => {
    assert.deepEqual(callsIn({ a: call('x'), b: 1 }, ''), []);
    assert.deepEqual(callsIn({}, ''), []);
    assert.deepEqual(callsIn(null, ''), []);
    assert.deepEqual(callsIn(5, ''), []);
    assert.deepEqual(callsIn('rule', ''), []);
    assert.deepEqual(callsIn(undefined, ''), []);
    assert.deepEqual(callsIn([1, null, 'x', {}], ''), []);
  });
  test('the same callee twice is listed twice; calls nest in order of reading', () => {
    assert.deepEqual(callsIn({ '+': [call('a'), call('a')] }, ''), [{ key: 'a', path: '/+/0/rule' }, { key: 'a', path: '/+/1/rule' }]);
    assert.deepEqual(callsIn(call('a', { x: call('b', { y: call('c') }) }), '').map((c) => c.key), ['a', 'b', 'c']);
  });
  test('a deeply nested expression is walked without overflowing the stack', () => {
    let e: unknown = call('deep');
    for (let i = 0; i < 50000; i++) e = { '+': [e, 1] };
    assert.equal(callsIn(e, '').length, 1);
  });
});

describe('[rules] [calls] collectRuleCalls', () => {
  test('an expression, with pointers from the body root', () => {
    assert.deepEqual(collectRuleCalls({ kind: 'expression', body: { '+': [call('a', {}, { version: 2 }), call('b')] } }), [
      { key: 'a', version: 2, path: '/+/0/rule' }, { key: 'b', path: '/+/1/rule' },
    ]);
  });
  test('a code rule has none', () => {
    assert.deepEqual(collectRuleCalls({ kind: 'code', body: { language: 'js', source: `rule('a')` } as Any }), []);
    assert.deepEqual(collectRuleCalls(CODE_RULE.definition), []);
  });
  test('decision tables: inputs, tests, outputs and default each have their pointer', () => {
    const body = {
      hitPolicy: 'first',
      inputs: [{ name: 'x', expr: call('in0') }],
      outputs: [{ name: 'v', type: 'number' }],
      rows: [{ tests: [{ '>=': [call('t0')] }, null], outputs: [call('o0')] }],
      default: [call('d0')],
    };
    assert.deepEqual(collectRuleCalls({ kind: 'decision_table', body }), [
      { key: 'in0', path: '/inputs/0/expr/rule' },
      { key: 't0', path: '/rows/0/tests/0/>=/0/rule' },
      { key: 'o0', path: '/rows/0/outputs/0/rule' },
      { key: 'd0', path: '/default/0/rule' },
    ]);
  });
  test('term lists: source, multiplier, when and bracket conditions', () => {
    const body = { lines: [{ source: call('s'), multiplier: call('m'), when: call('w') }, { source: 1 }], brackets: [{ when: call('b') }] };
    assert.deepEqual(collectRuleCalls({ kind: 'term_list', body: body as Any }), [
      { key: 's', path: '/lines/0/source/rule' }, { key: 'm', path: '/lines/0/multiplier/rule' }, { key: 'w', path: '/lines/0/when/rule' }, { key: 'b', path: '/brackets/0/when/rule' },
    ]);
  });
});

describe('[rules] [calls] callGraphProblems: the walk from a definition', () => {
  const top = (body: unknown) => ex('top', body).definition;
  const run = (def: RuleDefinition, rules: RuleVersionLike[], key: string | undefined = 'top', inForce?: Parameters<typeof sourceOf>[1]) =>
    callGraphProblems(def, sourceOf(rules, inForce), key, ASOF);
  test('a rule with no calls, and a call to an existing expression rule, have no problems', () => {
    assert.deepEqual(run(top(1), []), []);
    assert.deepEqual(run(top(call('a')), [ex('a', 1)]), []);
    assert.deepEqual(callGraphProblems(top(call('a')), sourceOf([ex('a', 1)]), undefined, ASOF), []);
  });
  test('a code rule at the top has no calls', () => {
    assert.deepEqual(callGraphProblems(CODE_RULE.definition, sourceOf([]), 'code_thing', ASOF), []);
  });
  test('unknown callee: code, message and the call path; each call reported in order', () => {
    assert.deepEqual(run(top({ '+': [call('x'), call('y')] }), []), [
      G('unknown_rule', 'Rule "x" is unknown.', '/+/0/rule'),
      G('unknown_rule', 'Rule "y" is unknown.', '/+/1/rule'),
    ]);
  });
  test('not_in_force when the rule exists but no version applies on the date', () => {
    assert.deepEqual(run(top(call('a')), [ex('a', 1)], 'top', () => false), [G('not_in_force', `Rule "a" has no version in force on ${ASOF}.`, '/rule')]);
    assert.deepEqual(callGraphProblems(top(call('a')), sourceOf([ex('a', 1)], () => false), 'top', ''), [G('not_in_force', 'Rule "a" has no version in force on .', '/rule')]);
  });
  test('a source with no exists, or one that throws', () => {
    const noExists: RuleSource = { resolve: () => null };
    assert.deepEqual(callGraphProblems(top(call('a')), noExists, 'top', ASOF), [G('unknown_rule', 'Rule "a" is unknown.', '/rule')]);
    const throwing: RuleSource = { resolve: () => { throw new Error('x'); } };
    assert.deepEqual(callGraphProblems(top(call('a')), throwing, 'top', ASOF), [G('unknown_rule', 'Rule "a" is unknown.', '/rule')]);
    const throwingExists: RuleSource = { resolve: () => { throw new Error('x'); }, exists: () => true };
    assert.deepEqual(callGraphProblems(top(call('a')), throwingExists, 'top', ASOF), [G('not_in_force', `Rule "a" has no version in force on ${ASOF}.`, '/rule')]);
  });
  test('an unknown or code callee below the top is not reported (it is that rule\'s own check)', () => {
    assert.deepEqual(run(top(call('a')), [ex('a', call('gone'))]), []);
    assert.deepEqual(run(top(call('a')), [ex('a', call('code_thing')), CODE_RULE]), []);
    assert.deepEqual(run(top(call('a')), [ex('a', call('b')), ex('b', call('gone'))], 'top', undefined), []);
  });
  test('a code callee at the top: code_rule_call with the call path', () => {
    assert.deepEqual(run(top({ '+': [1, call('code_thing')] }), [CODE_RULE]), [G('code_rule_call', 'Rule "code_thing" is a code rule; an expression cannot call it.', '/+/1/rule')]);
  });
  test('a call to itself at the top: call_loop with the path of the call', () => {
    assert.deepEqual(run(top(call('top')), []), [G('call_loop', 'Rules call each other in a loop: top → top.', '/rule')]);
  });
  test('a loop further down is reported without a path, naming the cycle only', () => {
    const a = ex('a', call('b'));
    const b = ex('b', call('a'));
    assert.deepEqual(run(top(call('a')), [a, b]), [G('call_loop', 'Rules call each other in a loop: a → b → a.')]);
    // the path starts at the repeated rule, not at the top
    const c = ex('c', call('d'));
    const d = ex('d', call('c'));
    assert.deepEqual(run(top({ '+': [call('c')] }), [c, d]), [G('call_loop', 'Rules call each other in a loop: c → d → c.')]);
    assert.equal(run(top(call('c')), [c, d])[0].path, undefined);
    assert.equal('path' in run(top(call('c')), [c, d])[0], false);
  });
  test('a loop back to the rule under check is found; without a key the rule is not on the path', () => {
    const a = ex('a', call('top'));
    assert.deepEqual(run(top(call('a')), [a]), [G('call_loop', 'Rules call each other in a loop: top → a → top.')]);
    assert.deepEqual(callGraphProblems(top(call('a')), sourceOf([a, ex('top', 1)]), undefined, ASOF), []);
    const self = ex('s', call('s'));
    assert.deepEqual(callGraphProblems(top(call('s')), sourceOf([self]), undefined, ASOF), [G('call_loop', 'Rules call each other in a loop: s → s.')]);
  });
  test('siblings are not on each other\'s path: a diamond and a shared callee are no loop', () => {
    const rs = [ex('a', call('c')), ex('b', call('c')), ex('c', 1)];
    assert.deepEqual(run(top({ '+': [call('a'), call('b')] }), rs), []);
    assert.deepEqual(run(top({ '+': [call('c'), call('c')] }), rs), []);
    // after finishing a branch the path is popped: a then b calling a sibling that called c earlier
    assert.deepEqual(run(top({ '+': [call('a'), call('c')] }), rs), []);
  });
  test('the same loop reached again is reported once', () => {
    const rs = [ex('x', call('z')), ex('y', call('w')), ex('w', call('z')), ex('z', call('z'))];
    const p = run(top({ '+': [call('x'), call('y')] }), rs);
    assert.deepEqual(p, [G('call_loop', 'Rules call each other in a loop: z → z.')]);
  });
  test('two loops with different cycles are both reported, in walk order', () => {
    const rs = [ex('p', call('p')), ex('q', call('q'))];
    assert.deepEqual(run(top({ '+': [call('p'), call('q')] }), rs), [
      G('call_loop', 'Rules call each other in a loop: p → p.'),
      G('call_loop', 'Rules call each other in a loop: q → q.'),
    ]);
  });
  test('depth: ten calls deep is fine, eleven is call_depth (without a path)', () => {
    const chain = (n: number) => Array.from({ length: n }, (_, i) => (i === n - 1 ? ex(`r${i}`, 1) : ex(`r${i}`, call(`r${i + 1}`))));
    const ok = chain(11);
    assert.deepEqual(callGraphProblems(ok[0].definition, sourceOf(ok), 'r0', ASOF), []);
    const bad = chain(12);
    assert.deepEqual(callGraphProblems(bad[0].definition, sourceOf(bad), 'r0', ASOF), [G('call_depth', 'Rules call each other more than 10 deep.')]);
    const longer = chain(15);
    assert.deepEqual(callGraphProblems(longer[0].definition, sourceOf(longer), 'r0', ASOF), [G('call_depth', 'Rules call each other more than 10 deep.')]);
  });
  test('a chain too deep from a call at the top is still a problem, and a rule reached by a longer path is walked again', () => {
    const rs = [ex('a', call('d')), ex('d', 1), ex('b', call('c1'))];
    for (let i = 1; i <= 8; i++) rs.push(ex(`c${i}`, call(i === 8 ? 'a' : `c${i + 1}`)));
    const p = run(top({ '+': [call('a'), call('b')] }), rs);
    assert.deepEqual(p, [G('call_depth', 'Rules call each other more than 10 deep.')]);
    // one step shorter: no problem
    const rs2 = [ex('a', call('d')), ex('d', 1), ex('b', call('c1'))];
    for (let i = 1; i <= 7; i++) rs2.push(ex(`c${i}`, call(i === 7 ? 'a' : `c${i + 1}`)));
    assert.deepEqual(run(top({ '+': [call('a'), call('b')] }), rs2), []);
  });
  test('the depth of a missing callee, a code callee or a loop is judged before the depth check', () => {
    const chain = Array.from({ length: 11 }, (_, i) => ex(`r${i}`, call(i === 10 ? 'gone' : `r${i + 1}`)));
    assert.deepEqual(callGraphProblems(chain[0].definition, sourceOf(chain), 'r0', ASOF), []);
    const chain2 = Array.from({ length: 11 }, (_, i) => ex(`r${i}`, call(i === 10 ? 'r0' : `r${i + 1}`)));
    assert.deepEqual(callGraphProblems(chain2[0].definition, sourceOf(chain2), 'r0', ASOF), [
      G('call_loop', 'Rules call each other in a loop: r0 → r1 → r2 → r3 → r4 → r5 → r6 → r7 → r8 → r9 → r10 → r0.'),
    ]);
  });
  test('version pins reach resolve; callees with different versions are each walked', () => {
    const { src, resolved } = spySource([ex('k', 1, 1), ex('k', call('top'), 2)]);
    const p = callGraphProblems(top({ '+': [call('k', {}, { version: 1 }), call('k', {}, { version: 2 }), call('k')] }), src, 'top', ASOF);
    assert.deepEqual(p, [G('call_loop', 'Rules call each other in a loop: top → k → top.')]);
    assert.deepEqual(resolved.slice(0, 2), [
      { key: 'k', opts: { asOf: ASOF, version: 1 } },
      { key: 'k', opts: { asOf: ASOF, version: 2 } },
    ]);
    assert.deepEqual(resolved[2], { key: 'k', opts: { asOf: ASOF } });
  });
  test('resolve is asked with the date only when a call has no pin', () => {
    const { src, resolved } = spySource([ex('k', 1)]);
    callGraphProblems(top(call('k')), src, 'top', ASOF);
    assert.deepEqual(resolved, [{ key: 'k', opts: { asOf: ASOF } }]);
    assert.equal('version' in resolved[0].opts, false);
  });
  test('a callee without a version number is identified by the pinned version', () => {
    const anonV: RuleVersionLike = { key: 'k', versionNo: null, definition: ex('k', call('top')).definition };
    const fine: RuleVersionLike = { key: 'k', versionNo: null, definition: ex('k', 1).definition };
    const s: RuleSource = { resolve: (key, o) => (key === 'k' ? (o.version === 2 ? anonV : fine) : null) };
    const p = callGraphProblems(top({ '+': [call('k', {}, { version: 1 }), call('k', {}, { version: 2 })] }), s, 'top', ASOF);
    assert.deepEqual(p, [G('call_loop', 'Rules call each other in a loop: top → k → top.')]);
  });
  test('problems from every expression of a table body carry that cell path', () => {
    const body = { hitPolicy: 'first', inputs: [{ name: 'x', expr: call('gone1') }], outputs: [{ name: 'v', type: 'number' }], rows: [{ tests: [{ '>=': [call('gone2')] }], outputs: [call('gone3')] }], default: [call('gone4')] };
    const def = { kind: 'decision_table', inputs: {}, params: {}, output: { type: 'number' }, tests: [], body } as unknown as RuleDefinition;
    assert.deepEqual(callGraphProblems(def, sourceOf([]), 'top', ASOF), [
      G('unknown_rule', 'Rule "gone1" is unknown.', '/inputs/0/expr/rule'),
      G('unknown_rule', 'Rule "gone2" is unknown.', '/rows/0/tests/0/>=/0/rule'),
      G('unknown_rule', 'Rule "gone3" is unknown.', '/rows/0/outputs/0/rule'),
      G('unknown_rule', 'Rule "gone4" is unknown.', '/default/0/rule'),
    ]);
  });
  test('every problem is an error with exactly level, code, message (and a path at the top)', () => {
    const p = run(top(call('gone')), []);
    assert.deepEqual(Object.keys(p[0]).sort(), ['code', 'level', 'message', 'path']);
    assert.equal(p[0].level, 'error');
  });
  test('a hostile chain of rules cannot overflow the stack', () => {
    const rs = Array.from({ length: 3000 }, (_, i) => ex(`r${i}`, call(`r${i + 1}`)));
    const p = callGraphProblems(rs[0].definition, sourceOf(rs), 'r0', ASOF);
    assert.deepEqual(p, [G('call_depth', 'Rules call each other more than 10 deep.')]);
  });
});
