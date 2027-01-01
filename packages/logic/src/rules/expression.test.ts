import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { RuleDefinition } from '@wb/types';
import { evaluateRule } from './evaluate-rule.ts';
import { validateRule } from './validate.ts';
import { BILLABLE_KM, TRAVEL_V1, sourceOf, version } from './fixtures.ts';

const ASOF = '2026-03-01';

describe('[rules] expression rules', () => {
  test('travel_allowance 185 km → 1000', () => assert.equal(evaluateRule(TRAVEL_V1, { visit_km: 185 }, { asOf: ASOF }).value, 1000));
  test('output type is enforced', () =>
    assert.equal(evaluateRule({ ...TRAVEL_V1, definition: { ...TRAVEL_V1.definition, output: { type: 'text' } } }, { visit_km: 1 }, { asOf: ASOF }).errors[0].code, 'output_type'));
  test('a text output may be empty; number, currency and boolean outputs may not', () => {
    const out = (type: unknown, body: unknown) =>
      evaluateRule(version('e', { kind: 'expression', inputs: {}, params: {}, output: { type }, tests: [], body } as RuleDefinition), {}, { asOf: ASOF });
    const ok = out('text', null);
    assert.deepEqual([ok.value, ok.errors], [null, []]);
    const table = (outputs: unknown[]) =>
      evaluateRule(
        version('t', {
          kind: 'decision_table', inputs: {}, params: {}, tests: [],
          output: { type: { record: { allowed: 'boolean', reason: 'text', amount: 'currency' } } },
          body: { hitPolicy: 'first', inputs: [], outputs: [{ name: 'allowed', type: 'boolean' }, { name: 'reason', type: 'text' }, { name: 'amount', type: 'currency' }], rows: [], default: outputs },
        } as unknown as RuleDefinition),
        {},
        { asOf: ASOF },
      );
    const rec = table([true, null, 5]);
    assert.deepEqual([rec.value, rec.errors], [{ allowed: true, reason: null, amount: 5 }, []]);
    assert.equal(table([true, 'x', null]).errors[0]?.code, 'output_type');
    assert.equal(table([null, 'x', 5]).errors[0]?.code, 'output_type');
    for (const type of ['number', 'currency', 'boolean', 'date']) assert.equal(out(type, null).errors[0]?.code, 'output_type', type);
    assert.equal(out('text', 5).errors[0].code, 'output_type');
  });
  test('validation finds unknown operators, type errors and name clashes', () => {
    assert.deepEqual(validateRule({ ...TRAVEL_V1.definition, body: { eval: [] } } as RuleDefinition, {}).map((p) => p.code), ['unknown_logic_op']);
    const clash = validateRule({ ...TRAVEL_V1.definition, params: { visit_km: { type: 'number', value: 1 } } } as RuleDefinition, {});
    assert.equal(clash[0].code, 'invalid_definition');
    const typed = validateRule({ ...TRAVEL_V1.definition, body: { '+': [{ var: 'visit_km' }, { param: 'rate_per_km' }] } } as RuleDefinition, {});
    assert.equal(typed[0].code, 'type_mismatch');
  });
  test('a valid rule has no problems', () => assert.deepEqual(validateRule(TRAVEL_V1.definition, {}), []));

  test('inputs: a missing required input, defaults, coercion', () => {
    assert.equal(evaluateRule(TRAVEL_V1, {}, { asOf: ASOF }).errors[0].code, 'missing_input');
    assert.equal(evaluateRule(TRAVEL_V1, { visit_km: null }, { asOf: ASOF }).errors[0].code, 'missing_input');
    assert.equal(evaluateRule(TRAVEL_V1, { visit_km: '185' }, { asOf: ASOF }).errors[0].code, 'type_mismatch');
    const withDefault = version('d', { ...TRAVEL_V1.definition, inputs: { visit_km: { type: 'number', required: false, default: 10 } } });
    assert.equal(evaluateRule(withDefault, {}, { asOf: ASOF }).value, 125);
    const dated = version('dt', { kind: 'expression', inputs: { d: { type: 'date', required: true } }, params: {}, output: { type: 'date' }, tests: [], body: { add_days: [{ var: 'd' }, 1] } });
    assert.equal(evaluateRule(dated, { d: '2026-02-28' }, { asOf: ASOF }).value, '2026-03-01');
    assert.equal(evaluateRule(dated, { d: '2026-02-30' }, { asOf: ASOF }).errors[0].code, 'type_mismatch');
  });
  test('as_of is a date the body can read and the checker knows', () => {
    const r = version('asof', { kind: 'expression', inputs: {}, params: {}, output: { type: 'date' }, tests: [], body: { add_days: [{ var: 'as_of' }, 1] } });
    assert.deepEqual(validateRule(r.definition, {}), []);
    assert.equal(evaluateRule(r, {}, { asOf: ASOF }).value, '2026-03-02');
    const bad = version('asof2', { ...r.definition, output: { type: 'number' }, body: { var: 'as_of' } } as RuleDefinition);
    assert.equal(validateRule(bad.definition, {})[0].code, 'type_mismatch');
    assert.equal(evaluateRule(r, {}, { asOf: 'tomorrow' }).errors[0].code, 'invalid_argument');
  });
  test('strict mode: division by zero is an error, never an empty', () => {
    const r = version('div', { kind: 'expression', inputs: { a: { type: 'number', required: true } }, params: {}, output: { type: 'number' }, tests: [], body: { '/': [1, { var: 'a' }] } });
    const t = evaluateRule(r, { a: 0 }, { asOf: ASOF });
    assert.equal(t.errors[0].code, 'division_by_zero');
    assert.equal(t.value, null);
  });
  test('only declared inputs reach the body; hostile names are inert', () => {
    const r = version('own', { kind: 'expression', inputs: {}, params: {}, output: { type: 'text' }, tests: [], body: { cat: [{ var: 'secret' }, 'x'] } });
    assert.equal(evaluateRule(r, { secret: 'hidden' }, { asOf: ASOF }).value, 'x');
    const proto = JSON.parse('{"__proto__": {"visit_km": 5}, "visit_km": 1}');
    assert.equal(evaluateRule(TRAVEL_V1, proto, { asOf: ASOF }).value, 80);
  });
  test('a trace names the nodes; the input is echoed', () => {
    const t = evaluateRule(TRAVEL_V1, { visit_km: 185 }, { asOf: ASOF, trace: true });
    assert.ok(t.nodes.length >= 3);
    assert.deepEqual(t.rule, { key: 'travel_allowance', versionNo: 1, kind: 'expression' });
  });
  test('a code rule is refused here', () => {
    const code = version('c', { kind: 'code', inputs: {}, params: {}, output: { type: 'number' }, tests: [], body: { language: 'js', source: 'return 1' } });
    assert.equal(evaluateRule(code, {}, { asOf: ASOF }).errors[0].code, 'code_rule_call');
  });
  test('the limits hold for a rule: ops and node counts', () => {
    const big = version('ops', { kind: 'expression', inputs: {}, params: {}, output: { type: 'number' }, tests: [], body: { count: [{ map: [{ var: 'xs' }, 1] }] } });
    void big;
    const loop = version('loop', { kind: 'expression', inputs: { xs: { type: { list: 'number' }, required: true } }, params: {}, output: { type: 'number' }, tests: [], body: { sum: [{ var: 'xs' }] } });
    const t = evaluateRule(loop, { xs: Array.from({ length: 3000 }, (_, i) => i) }, { asOf: ASOF, limits: { ops: 1000 } });
    assert.equal(t.errors[0].limit, 'ops');
    const deep = (n: number): unknown => (n === 0 ? 1 : { '+': [deep(n - 1), 1] });
    const tooBig = validateRule({ ...BILLABLE_KM.definition, body: deep(70) } as RuleDefinition, {});
    assert.equal(tooBig[0].code, 'limit');
  });

  test('a currency + number mix is a publish-time type_mismatch; a literal adopts the other operand kind', () => {
    const def = (body: unknown, output: unknown = { type: 'currency' }) =>
      version('mix', { kind: 'expression', inputs: { km: { type: 'number', required: true }, fee: { type: 'currency', required: true } }, params: {}, output, tests: [], body } as RuleDefinition);
    // Kinds are checked by validateRule (spec 4.4); evaluating does not look at them.
    const mixedDef = def({ '+': [{ var: 'fee' }, { var: 'km' }] });
    assert.ok(validateRule(mixedDef.definition, {}).some((p) => p.level === 'error' && p.code === 'type_mismatch'));
    const literal = evaluateRule(def({ '-': [0, { var: 'fee' }] }), { km: 1, fee: 2 }, { asOf: ASOF });
    assert.deepEqual([literal.value, literal.errors], [-2, []]);
  });
});

describe('[rules] an input named constructor or prototype is refused, never read as empty', () => {
  // `var` never reads these path segments, so such an input used to be bound and then silently read as nothing: with a
  // default in the var, the rule gave the default (0) instead of the input's value.
  const def = (name: string) =>
    ({ kind: 'expression', inputs: { [name]: { type: 'currency', required: false, default: 0 } }, params: {}, output: { type: 'currency' }, tests: [], body: { '*': [{ var: [name, 0] }, 2] } }) as RuleDefinition;
  for (const name of ['constructor', 'prototype']) {
    test(`evaluateRule on an unvalidated definition: ${name}`, () => {
      const r = evaluateRule(version('p', def(name)), { [name]: 500 }, { asOf: ASOF });
      assert.equal(r.value, null);
      assert.equal(r.errors[0].code, 'invalid_argument');
      assert.equal(r.errors[0].path, `/inputs/${name}`);
      assert.match(r.errors[0].message, new RegExp(`"${name}" is reserved`));
    });
    test(`validateRule: ${name}`, () => {
      const p = validateRule(def(name));
      assert.equal(p[0]?.code, 'invalid_definition');
      assert.equal(p[0]?.path, `/inputs/${name}`);
    });
  }
  test('an ordinary name is read', () => assert.equal(evaluateRule(version('p', def('rate')), { rate: 500 }, { asOf: ASOF }).value, 1000));
});

describe('[rules] output type problems name the place (speed work keeps the wording)', () => {
  const out = (type: unknown, body: unknown) =>
    evaluateRule(version('p', { kind: 'expression', inputs: {}, params: {}, output: { type }, tests: [], body } as RuleDefinition), {}, { asOf: ASOF });
  test('a bad element of a list of records', () => {
    const r = out({ list: { record: { n: 'number', m: 'number' } } }, [{ n: 1, m: 1 }, { n: 'x', m: 1 }]);
    assert.equal(r.errors[0].code, 'output_type');
    assert.equal(r.errors[0].message, 'Expected a number at /1/n, got string.');
  });
  test('a bad top-level value has no place', () => assert.equal(out('boolean', 1).errors[0].message, 'Expected a boolean, got number.'));
});
