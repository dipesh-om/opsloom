import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../eval/evaluate.ts';
import { evaluateRule } from './evaluate-rule.ts';
import { validateRule } from './validate.ts';
import { collectRuleCalls } from './calls.ts';
import { BILLABLE_KM, CALLS_CODE, CODE_RULE, TRAVEL_VIA_CALL, LOOP_A, LOOP_B, sourceOf, version } from './fixtures.ts';

const ASOF = '2026-03-01';
const calling = (key: string, callee: string, extra: Record<string, unknown> = {}) =>
  version(key, { kind: 'expression', inputs: {}, params: {}, output: { type: 'number' }, tests: [], body: { rule: [callee, {}, ...(extra.pin ? [extra.pin] : [])] } });

const cpuMs = (): number => { const u = process.cpuUsage(); return (u.user + u.system) / 1000; }; // process CPU time: does not grow when other processes compete for the cores
describe('[rules] calls between rules', () => {
  const src = sourceOf([BILLABLE_KM, TRAVEL_VIA_CALL, LOOP_A, LOOP_B, CODE_RULE]);
  test('a call runs as of the same date, and its trace nests', () => {
    const t = evaluateRule(TRAVEL_VIA_CALL, { visit_km: 185 }, { asOf: ASOF, rules: src, trace: true });
    assert.equal(t.value, 1000);
    assert.equal(t.calls[0].rule.key, 'billable_km');
    assert.equal(t.calls[0].asOf, ASOF);
    assert.equal(t.calls[0].value, 200);
  });
  test('without an asOf a call still runs when the source answers, and the trace names the version used', () => {
    const v2 = { ...BILLABLE_KM, versionNo: 2 };
    const t = evaluateRule(TRAVEL_VIA_CALL, { visit_km: 185 }, { rules: sourceOf([v2, TRAVEL_VIA_CALL]), trace: true });
    assert.deepEqual(t.errors, []);
    assert.ok(t.nodes.some((n) => n.op === 'rule_version' && n.text === 'billable_km version 2' && n.value === 2));
    assert.equal(evaluateRule(TRAVEL_VIA_CALL, { visit_km: 185 }, { asOf: 'nonsense', rules: sourceOf([v2, TRAVEL_VIA_CALL]) }).errors[0].code, 'invalid_argument');
  });
  test('loops, depth and code callees are refused', () => {
    assert.equal(validateRule(LOOP_A.definition, { rules: src, key: 'loop_a' })[0].code, 'call_loop');
    assert.equal(evaluateRule(CALLS_CODE, {}, { asOf: ASOF, rules: sourceOf([CODE_RULE, CALLS_CODE]) }).errors[0].code, 'code_rule_call');
    assert.equal(validateRule(CALLS_CODE.definition, { rules: sourceOf([CODE_RULE, CALLS_CODE]), key: 'calls_code' })[0].code, 'code_rule_call');
    // At run time too (a source that was never validated).
    const t = evaluateRule(LOOP_A, {}, { asOf: ASOF, rules: src });
    assert.equal(t.errors[0].code, 'call_loop');
  });
  test('legacy callers get empty plus the error', () => {
    const r = evaluate({ rule: ['missing_rule', {}] }, {}, { mode: 'legacy', rules: src, asOf: ASOF });
    assert.equal(r.value, null);
    assert.equal(r.errors[0].code, 'unknown_rule');
    const ok = evaluate({ '+': [1, { rule: ['billable_km', { visit_km: 5 }] }] }, {}, { mode: 'legacy', rules: src, asOf: ASOF });
    assert.equal(ok.value, 21);
    const failing = evaluate({ rule: ['billable_km', {}] }, {}, { mode: 'legacy', rules: src, asOf: ASOF });
    assert.equal(failing.value, null);
    assert.equal(failing.errors[0].code, 'missing_input');
  });
  test('strict callers fail when the callee fails; the error names the callee', () => {
    const caller = calling('caller', 'billable_km');
    const t = evaluateRule(caller, {}, { asOf: ASOF, rules: sourceOf([BILLABLE_KM, caller]) });
    assert.equal(t.value, null);
    assert.equal(t.errors[0].code, 'missing_input');
    assert.equal(t.errors[0].rule, 'billable_km');
  });
  test('unknown_rule, not_in_force and pinned versions', () => {
    const v2 = version('billable_km', { ...BILLABLE_KM.definition, params: { base_km_per_day: { type: 'number', value: 20 } } }, 2);
    const dated = sourceOf([BILLABLE_KM, v2], (r, asOf) => (r.versionNo === 1 ? asOf < '2026-06-01' : asOf >= '2026-06-01'));
    const caller = version('c', { kind: 'expression', inputs: {}, params: {}, output: { type: 'number' }, tests: [], body: { rule: ['billable_km', { visit_km: 5 }] } });
    assert.equal(evaluateRule(caller, {}, { asOf: ASOF, rules: dated }).value, 20);
    assert.equal(evaluateRule(caller, {}, { asOf: '2026-07-01', rules: dated }).value, 25);
    const never = sourceOf([BILLABLE_KM], () => false);
    assert.equal(evaluateRule(caller, {}, { asOf: ASOF, rules: never }).errors[0].code, 'not_in_force');
    assert.equal(evaluateRule(calling('x', 'nope'), {}, { asOf: ASOF, rules: never }).errors[0].code, 'unknown_rule');
    const pinned = version('p', { kind: 'expression', inputs: {}, params: {}, output: { type: 'number' }, tests: [], body: { rule: ['billable_km', { visit_km: 5 }, { version: 2 }] } });
    assert.equal(evaluateRule(pinned, {}, { asOf: ASOF, rules: dated }).value, 25);
  });
  test('the call depth is at most 10, at run time and in validation', () => {
    const chain = (n: number) => Array.from({ length: n }, (_, i) => (i === n - 1 ? version(`r${i}`, { kind: 'expression', inputs: {}, params: {}, output: { type: 'number' }, tests: [], body: { '+': [1] } }) : calling(`r${i}`, `r${i + 1}`)));
    const ok = chain(11); // r0 → … → r10: ten calls
    assert.equal(evaluateRule(ok[0], {}, { asOf: ASOF, rules: sourceOf(ok) }).value, 1);
    const tooDeep = chain(12);
    const t = evaluateRule(tooDeep[0], {}, { asOf: ASOF, rules: sourceOf(tooDeep) });
    assert.equal(t.errors[0].code, 'call_depth');
    assert.equal(t.errors[0].limit, 'callDepth');
    assert.equal(validateRule(tooDeep[0].definition, { rules: sourceOf(tooDeep), key: 'r0' })[0].code, 'call_depth');
    assert.deepEqual(validateRule(ok[0].definition, { rules: sourceOf(ok), key: 'r0' }), []);
  });
  test('the callee spends the caller\'s operation budget (a hostile fan-out cannot multiply it)', () => {
    const work = version('work', { kind: 'expression', inputs: {}, params: {}, output: { type: 'number' }, tests: [], body: { sum: [{ map: [[1, 2, 3, 4, 5, 6, 7, 8, 9, 10], { '+': [{ var: '' }, 1] }] }] } });
    const many = version('many', { kind: 'expression', inputs: {}, params: {}, output: { type: 'number' }, tests: [], body: { sum: [{ map: [Array.from({ length: 3000 }, () => 1), { rule: ['work', {}] }] }] } });
    const s = sourceOf([work, many]);
    const t = evaluateRule(many, {}, { asOf: ASOF, rules: s });
    assert.equal(t.errors.find((e) => e.limit === 'ops')?.limit, 'ops');
    const fine = evaluateRule(many, {}, { asOf: ASOF, rules: s, limits: { ops: 1_000_000 } });
    assert.equal(fine.value, 3000 * 65);
  });
  test('values a callee builds are weighed against the output cap', () => {
    const big = version('big', { kind: 'expression', inputs: {}, params: {}, output: { type: { list: 'text' } }, tests: [], body: { map: [Array.from({ length: 1000 }, () => 1), 'x'.repeat(1000)] } });
    const wrap = version('wrap', { kind: 'expression', inputs: {}, params: {}, output: { type: 'number' }, tests: [], body: { count: [{ merge: [{ rule: ['big', {}] }, { rule: ['big', {}] }, { rule: ['big', {}] }] }] } });
    const t = evaluateRule(wrap, {}, { asOf: ASOF, rules: sourceOf([big, wrap]), limits: { outputBytes: 4_000_000 } });
    assert.equal(t.value, 3000);
    const small = evaluateRule(wrap, {}, { asOf: ASOF, rules: sourceOf([big, wrap]), limits: { outputBytes: 1_500_000 } });
    assert.equal(small.errors[0].limit, 'outputBytes');
    const tiny = evaluateRule(wrap, {}, { asOf: ASOF, rules: sourceOf([big, wrap]), limits: { outputBytes: 500_000 } });
    assert.equal(tiny.errors[0].limit, 'outputBytes');
  });
  test('trace volume is shared with the callees', () => {
    const t = evaluateRule(TRAVEL_VIA_CALL, { visit_km: 1 }, { asOf: ASOF, rules: src, trace: true });
    assert.equal(t.calls.length, 1);
    const many = version('many2', { kind: 'expression', inputs: {}, params: {}, output: { type: 'number' }, tests: [], body: { count: [{ map: [Array.from({ length: 3000 }, () => 1), { rule: ['billable_km', { visit_km: 1 }] }] }] } });
    const traced = evaluateRule(many, {}, { asOf: ASOF, rules: sourceOf([BILLABLE_KM, many]), trace: true, limits: { ops: 1_000_000 } });
    assert.ok(traced.calls.length < 5000, `calls kept: ${traced.calls.length}`);
    assert.ok(traced.nodes.some((n) => n.op === '…truncated'));
  });
  test('an undeclared input in a strict call is an error; validation checks the call types', () => {
    const bad = version('b', { kind: 'expression', inputs: {}, params: {}, output: { type: 'number' }, tests: [], body: { rule: ['billable_km', { visit_km: 1, bogus: 2 }] } });
    assert.equal(evaluateRule(bad, {}, { asOf: ASOF, rules: src }).errors[0].code, 'invalid_argument');
    const wrongType = version('w', { kind: 'expression', inputs: {}, params: {}, output: { type: 'number' }, tests: [], body: { rule: ['billable_km', { visit_km: 'x' }] } });
    assert.equal(validateRule(wrongType.definition, { rules: src })[0].code, 'type_mismatch');
    const missing = version('m', { kind: 'expression', inputs: {}, params: {}, output: { type: 'number' }, tests: [], body: { rule: ['gone', {}] } });
    assert.equal(validateRule(missing.definition, { rules: src })[0].code, 'unknown_rule');
  });
  test('validation finds a chain that is too deep through a rule it already walked on a shorter path', () => {
    const ex = (key: string, body: unknown) => version(key, { kind: 'expression', inputs: {}, params: {}, output: { type: 'number' }, tests: [], body } as never);
    // top → a → d (short), and top → b → c1 → … → c8 → a → d: the second path is eleven calls deep.
    const rs = [ex('top', { '+': [{ rule: ['a', {}] }, { rule: ['b', {}] }] }), ex('a', { rule: ['d', {}] }), ex('d', 1), ex('b', { rule: ['c1', {}] })];
    for (let i = 1; i <= 8; i++) rs.push(ex(`c${i}`, { rule: [i === 8 ? 'a' : `c${i + 1}`, {}] }));
    const s = sourceOf(rs);
    assert.equal(evaluateRule(rs[0], {}, { asOf: ASOF, rules: s }).errors[0].code, 'call_depth');
    assert.equal(validateRule(rs[0].definition, { rules: s, key: 'top' })[0]?.code, 'call_depth');
  });
  test('a wide diamond of calls is walked quickly at validation', () => {
    const ex = (key: string, body: unknown) => version(key, { kind: 'expression', inputs: {}, params: {}, output: { type: 'number' }, tests: [], body } as never);
    // Ten layers of ten rules, each calling every rule of the next layer: 10^10 paths, 1,000 edges.
    const rs = [ex('top', { '+': Array.from({ length: 10 }, (_, j) => ({ rule: [`l0_${j}`, {}] })) })];
    for (let l = 0; l < 9; l++) for (let j = 0; j < 10; j++) rs.push(ex(`l${l}_${j}`, { '+': Array.from({ length: 10 }, (_, k) => ({ rule: [`l${l + 1}_${k}`, {}] })) }));
    for (let j = 0; j < 10; j++) rs.push(ex(`l9_${j}`, 1));
    const t0 = cpuMs();
    assert.deepEqual(validateRule(rs[0].definition, { rules: sourceOf(rs), key: 'top' }), []);
    assert.ok(cpuMs() - t0 < 20_000);
  });
  test('a 1,000-row table whose cells call rules, and a fan-out of calls into it, spend one budget and stay fast', () => {
    const leaf = version('leaf', { kind: 'expression', inputs: {}, params: {}, output: { type: 'number' }, tests: [], body: { '+': [1, 1] } } as never);
    const rows = Array.from({ length: 1000 }, (_, i) => ({ tests: [{ '==': [{ '+': [i, { rule: ['leaf', {}] }] }] }], outputs: [{ rule: ['leaf', {}] }] }));
    const table = version('table', { kind: 'decision_table', inputs: { x: { type: 'number', required: true } }, params: {}, output: { type: 'number' }, tests: [], body: { hitPolicy: 'first', inputs: [{ name: 'x', expr: { var: 'x' } }], outputs: [{ name: 'v', type: 'number' }], rows, default: [0] } } as never);
    const fan = version('fan', { kind: 'expression', inputs: { xs: { type: { list: 'number' }, required: true } }, params: {}, output: { type: 'number' }, tests: [], body: { count: [{ map: [{ var: 'xs' }, { rule: ['table', { x: 2 }] }] }] } } as never);
    const src = sourceOf([leaf, table, fan]);
    const last = evaluateRule(table, { x: 1001 }, { asOf: ASOF, rules: src });
    assert.equal(last.value, 2); // the last row: 1,000 rows, each calling a rule
    const t0 = cpuMs();
    const r = evaluateRule(fan, { xs: Array.from({ length: 10_000 }, () => 0) }, { asOf: ASOF, rules: src, trace: true });
    assert.equal(r.errors[0]?.limit, 'ops');
    assert.ok(cpuMs() - t0 < 30_000, `${cpuMs() - t0} ms cpu`);
  });
  test('collectRuleCalls lists every written call with its place, pins and nested calls; code rules have none', () => {
    const calls = collectRuleCalls({ kind: 'expression', body: { '+': [{ rule: ['a_rule', { x: { rule: ['b_rule', {}] } }] }, { rule: ['c_rule', {}, { version: 2 }] }, { var: ['not_a_rule', { rule: ['ghost', {}] }] }] } });
    assert.deepEqual(calls.map((c) => [c.key, c.version ?? null]).sort(), [['a_rule', null], ['b_rule', null], ['c_rule', 2]]);
    assert.ok(calls.every((c) => c.path.startsWith('/+/')));
    const table = collectRuleCalls({ kind: 'decision_table', body: { hitPolicy: 'first', inputs: [], outputs: [], rows: [{ tests: [], outputs: [{ rule: ['t_rule', {}] }] }], default: [{ rule: ['d_rule', {}] }] } });
    assert.deepEqual(table.map((c) => c.path).sort(), ['/default/0/rule', '/rows/0/outputs/0/rule']);
    assert.deepEqual(collectRuleCalls({ kind: 'code', body: { language: 'js', source: "(i) => 1 /* {rule:['x']} */" } }), []);
  });
});
