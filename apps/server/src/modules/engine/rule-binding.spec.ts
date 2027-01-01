import type { ColumnDTO, RuleDefinition, RuleTransform } from '@wb/types';
import type { NewVersion } from '../rules/caller-checks';
import type { GraphSnapshot } from './graph.repo';
import { graphCallerProblems } from './workflow-caller-checks';
import { graphExprs, graphRuleRefs, transformProblems } from './rule-binding';

const def = (inputs: RuleDefinition['inputs'], output: unknown = { record: { allowed: 'boolean', amount: 'number' } }): RuleDefinition =>
  ({ kind: 'decision_table', inputs, params: {}, body: {}, output: { type: output }, tests: [] }) as unknown as RuleDefinition;
const req = (type: string) => ({ type, required: true }) as RuleDefinition['inputs'][string];
const x = (over: Partial<RuleTransform> = {}): RuleTransform => ({ key: 'refund', rule: 'deposit_refund', inputs: { days: { input: 'days' } }, map: { allowed: { run: 'r.a' }, amount: { column: 'amt' } }, ...over }) as RuleTransform;
const cols = [{ key: 'amt', type: 'number' }, { key: 'flag', type: 'checkbox' }] as unknown as ColumnDTO[];
const codes = (ps: { code: string }[]): string[] => ps.map((p) => p.code);

describe('[rules] rule transform binding', () => {
  test('[rules] a transform that fits its rule has no problem', () => {
    expect(transformProblems(x(), def({ days: req('number') }), 'p', cols)).toEqual([]);
  });

  test('[rules] no version, a code rule and a non-record output are errors', () => {
    expect(codes(transformProblems(x(), null, 'p', cols))).toEqual(['unknown_rule']);
    expect(codes(transformProblems(x(), { ...def({}), kind: 'code' } as RuleDefinition, 'p', cols))).toEqual(['rule_code_unsupported']);
    expect(codes(transformProblems(x({ map: {} }), def({ days: req('number') }, 'number'), 'p', cols))).toEqual(['transform_output']);
  });

  test('[rules] an unknown input, a required input left unmapped and a field the rule does not give', () => {
    const d = def({ days: req('number'), paid: req('number') });
    expect(codes(transformProblems(x({ inputs: { days: { input: 'd' }, ghost: { const: 1 } } }), d, 'p', cols)).sort()).toEqual(['missing_input', 'unknown_input']);
    expect(codes(transformProblems(x({ map: { nope: { run: 'a' } } }), def({ days: req('number') }), 'p', cols))).toEqual(['unknown_output_field']);
    // an input with a default is not required to be mapped
    expect(transformProblems(x(), def({ days: req('number'), paid: { type: 'number', required: true, default: 0 } }), 'p', cols)).toEqual([]);
  });

  test('[rules] a field whose type does not fit the mapped column is a type_mismatch', () => {
    expect(codes(transformProblems(x({ map: { allowed: { column: 'amt' } } }), def({ days: req('number') }), 'p', cols))).toEqual(['type_mismatch']);
    expect(transformProblems(x({ map: { allowed: { column: 'flag' } } }), def({ days: req('number') }), 'p', cols)).toEqual([]);
  });
});

const graphOf = (over: Partial<{ transforms: unknown[]; checks: unknown[]; effects: unknown[] }> = {}): GraphSnapshot =>
  ({
    workflow: { id: 'w' },
    version: { id: 'v1', startChecks: [], startEffects: [] },
    transitions: [{ key: 'go', checks: over.checks ?? [], preCalls: [{ key: 'p', pass: { rule: ['gate', {}] } }], transforms: over.transforms ?? [], commitEffects: over.effects ?? [] }],
    emitters: [{ id: 'e1', condition: { rule: ['em', {}, { version: 2 }] } }],
    binding: null,
  }) as unknown as GraphSnapshot;

describe('[rules] workflow version usages and caller check', () => {
  test('[rules] usages cover checks, pre-calls, effect conditions and values, transform rules and inputs, emitters', () => {
    const g = graphOf({
      checks: [{ key: 'c', rule: { '==': [{ rule: ['chk', { a: 1 }] }, true] } }],
      effects: [{ key: 'fx', condition: { rule: ['cond', {}] }, values: { v: { expr: { rule: ['val', {}] } }, w: 'plain' } }],
      transforms: [x({ pin: 3, inputs: { days: { expr: { rule: ['inner', {}] } } } }), { key: 'f', function: {}, map: {} }],
    });
    const refs = graphRuleRefs(g);
    expect(refs.map((r) => `${r.ruleKey}:${r.pin ?? 'follow'}`).sort()).toEqual(['chk:follow', 'cond:follow', 'deposit_refund:3', 'em:2', 'gate:follow', 'inner:follow', 'val:follow']);
    expect(refs.find((r) => r.ruleKey === 'deposit_refund')?.path).toBe('transitions.go.transforms.refund');
    expect(graphExprs(g).map((e) => e.path)).toContain('transitions.go.commitEffects.fx.values.v');
  });

  test('[rules] a for_each counts the rules its own condition and its inner effect call, with the inner path', () => {
    const g = graphOf({
      effects: [{ key: 'each', kind: 'for_each', table: '', over: 'transforms.plan.items', condition: { rule: ['outer', {}] }, effect: { key: 'add', kind: 'create_row', table: 't', condition: { rule: ['inner_cond', {}] }, values: { fee: { expr: { rule: ['inner_val', {}] } }, w: 'plain' } } }],
    });
    const paths = graphExprs(g).map((e) => e.path);
    expect(paths).toEqual(expect.arrayContaining(['transitions.go.commitEffects.each.condition', 'transitions.go.commitEffects.each.effect.condition', 'transitions.go.commitEffects.each.effect.values.fee']));
    const refs = graphRuleRefs(g);
    expect(refs.find((r) => r.ruleKey === 'inner_val')?.path).toContain('transitions.go.commitEffects.each.effect.values.fee');
    expect(refs.find((r) => r.ruleKey === 'inner_cond')?.path).toContain('transitions.go.commitEffects.each.effect.condition');
    expect(refs.find((r) => r.ruleKey === 'outer')?.path).toContain('transitions.go.commitEffects.each.condition');
  });

  test('[engine] a fired input {expr} is recorded, top level and inside a for_each, with its path', () => {
    const g = graphOf({
      effects: [
        { key: 'fire', kind: 'fire_transition', table: 't', input: { x: { expr: { rule: ['top_in', {}] } }, note: 'plain' } },
        { key: 'each', kind: 'for_each', table: '', over: 'transforms.plan.items', effect: { key: 'go', kind: 'fire_transition', table: 't', input: { y: { expr: { rule: ['in_in', {}] } } } } },
      ],
    });
    const refs = graphRuleRefs(g);
    expect(refs.find((r) => r.ruleKey === 'top_in')?.path).toContain('transitions.go.commitEffects.fire.input.x');
    expect(refs.find((r) => r.ruleKey === 'in_in')?.path).toContain('transitions.go.commitEffects.each.effect.input.y');
  });

  const next = (inputs: RuleDefinition['inputs'], previous: RuleDefinition['inputs'] | null): NewVersion => ({
    ruleId: 'r', key: 'deposit_refund', versionNo: 2, asOf: '2026-10-03', definition: def(inputs), previous: previous ? def(previous) : null,
  });

  test('[rules] a new required input the transform does not map breaks the workflow version', () => {
    const g = graphOf({ transforms: [x()] });
    const ps = graphCallerProblems(g, next({ days: req('number'), tier: req('text') }, { days: req('number') }), null);
    expect(ps).toEqual([expect.objectContaining({ code: 'missing_input', path: 'transitions.go.transforms.refund.inputs' })]);
  });

  test('[rules] a problem the version already had with the previous version is not a break', () => {
    const g = graphOf({ transforms: [x()] });
    expect(graphCallerProblems(g, next({ days: req('number'), tier: req('text') }, { days: req('number'), tier: req('text') }), null)).toEqual([]);
  });

  test('[rules] a pinned transform is not re-checked; a following call with a missing input is', () => {
    expect(graphCallerProblems(graphOf({ transforms: [x({ pin: 1 })] }), next({ days: req('number'), tier: req('text') }, { days: req('number') }), null)).toEqual([]);
    const g = graphOf({ checks: [{ key: 'c', rule: { rule: ['deposit_refund', { days: 1 }] } }] });
    const ps = graphCallerProblems(g, next({ days: req('number'), tier: req('text') }, { days: req('number') }), null);
    expect(ps).toEqual([expect.objectContaining({ code: 'missing_input' })]);
    expect(ps[0]!.path).toMatch(/^transitions\.go\.checks\.c/);
  });
});

describe('[rules] rule transform {column} inputs', () => {
  const d = def({ days: req('number') });
  test('[rules] a column that is not on the table is unknown_column', () => {
    expect(codes(transformProblems(x({ inputs: { days: { column: 'ghost' } } }), d, 'p', cols))).toEqual(['unknown_column']);
  });
  test('[rules] a column whose type does not fit the input is a type_mismatch; one that fits, and unknown columns lists, pass', () => {
    expect(codes(transformProblems(x({ inputs: { days: { column: 'flag' } } }), d, 'p', cols))).toEqual(['type_mismatch']);
    expect(transformProblems(x({ inputs: { days: { column: 'amt' } } }), d, 'p', cols)).toEqual([]);
    expect(transformProblems(x({ inputs: { days: { column: 'ghost' } } }), d, 'p', null)).toEqual([]);
  });
});
