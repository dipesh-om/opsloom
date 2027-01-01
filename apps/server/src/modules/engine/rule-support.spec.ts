import { engineRuleRefs, makeRuleEnvLoader, safeRuleErrors, startEffectRuleEnv, transitionExprs, visibleTraces } from './rule-support';
import { passes, passesChecked } from './templates';

const SOURCE = {
  resolve: (key: string) =>
    key === 'expense_auto_approve'
      ? ({ key, versionNo: 1, definition: { kind: 'expression', inputs: { amount: { type: 'number', required: true } }, params: {}, body: { '<=': [{ var: 'amount' }, 500] }, output: { type: 'boolean' }, tests: [] } } as never)
      : null,
  exists: (key: string) => key === 'expense_auto_approve',
};
const auto = (amount: number) => ({ rule: ['expense_auto_approve', { amount }] });

describe('[rules] engine rule support', () => {
  test('[rules] the transition expressions are the check rules, pass rules and effect conditions', () => {
    const t = { checks: [{ key: 'a', rule: { x: 1 } }, { key: 'f', function: {} }], pre_calls: [{ pass: { y: 2 } }, {}], commit_effects: [{ condition: { z: 3 } }, { key: 'e' }] };
    expect(transitionExprs(t)).toEqual([{ x: 1 }, { y: 2 }, { z: 3 }]);
    expect(transitionExprs({ checks: null })).toEqual([]);
  });

  test('[rules] effect {expr} values and rule transforms (their call and {expr} inputs) are expressions too', () => {
    const t = {
      commit_effects: [{ condition: { c: 1 }, values: { a: { expr: { v: 1 } }, b: 'plain', c: { column: 'x' } } }],
      transforms: [{ key: 'f', function: {} }, { key: 'r', rule: 'deposit_refund', pin: 2, inputs: { a: { expr: { e: 1 } }, b: { const: 1 } } }],
    };
    expect(transitionExprs(t)).toEqual([{ c: 1 }, { v: 1 }, { rule: ['deposit_refund', {}, { version: 2 }] }, { e: 1 }]);
    expect(engineRuleRefs(transitionExprs(t))).toEqual([{ key: 'deposit_refund', version: 2 }]);
  });

  test('[engine] a for_each inner value and condition, and a fired input (top level and inner), are expressions too', () => {
    const t = {
      commit_effects: [
        { key: 'fire', kind: 'fire_transition', input: { x: { expr: { rule: ['top_in', {}] } }, note: 'plain' } },
        {
          key: 'each',
          kind: 'for_each',
          effect: { key: 'add', kind: 'create_row', condition: { rule: ['in_cond', {}] }, values: { amount: { expr: { rule: ['split', {}] } } } },
        },
        { key: 'each2', kind: 'for_each', effect: { key: 'go', kind: 'fire_transition', input: { y: { expr: { rule: ['in_in', {}] } } } } },
      ],
    };
    expect(engineRuleRefs(transitionExprs(t)).map((r) => r.key).sort()).toEqual(['in_cond', 'in_in', 'split', 'top_in']);
  });

  test('[rules] refs are the distinct rules called, pinned ones apart', () => {
    const refs = engineRuleRefs([auto(1), auto(2), { rule: ['expense_auto_approve', {}, { version: 3 }] }, { '==': [1, 1] }]);
    expect(refs).toHaveLength(2);
    expect(refs).toEqual(expect.arrayContaining([{ key: 'expense_auto_approve' }, { key: 'expense_auto_approve', version: 3 }]));
  });

  test('[rules] no rule call, no database read', async () => {
    const tx = {};
    const resolver = { sourceFor: jest.fn() };
    const rules = { zone: jest.fn() };
    const load = makeRuleEnvLoader(resolver as never, rules as never);
    expect(await load(tx as never, 'ws', [{ '==': [1, 1] }, { '>': [{ var: 'row.a' }, 1] }])).toBeUndefined();
    expect(resolver.sourceFor).not.toHaveBeenCalled();
    expect(rules.zone).not.toHaveBeenCalled();
  });

  test('[rules] one source resolves every rule of the transition as of the date in the workspace zone', async () => {
    const resolver = { sourceFor: jest.fn().mockResolvedValue(SOURCE) };
    const rules = { zone: jest.fn().mockResolvedValue('Asia/Kolkata') };
    const env = await makeRuleEnvLoader(resolver as never, rules as never)({} as never, 'ws', [auto(1), auto(2)], { trace: true });
    expect(resolver.sourceFor).toHaveBeenCalledTimes(1);
    expect(resolver.sourceFor.mock.calls[0][2]).toEqual([{ ref: { key: 'expense_auto_approve' }, asOf: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) }]);
    expect(env).toMatchObject({ rules: SOURCE, traces: [] });
  });

  test('[rules] an automatic condition rule passes at 450 and not at 600', () => {
    const env = { rules: SOURCE as never, asOf: '2026-10-03' };
    expect(passes(auto(450), {}, env)).toBe(true);
    expect(passes(auto(600), {}, env)).toBe(false);
  });

  test('[rules] a rule call that cannot run is false, and old expressions are unchanged', () => {
    expect(passes({ rule: ['missing', {}] }, {}, { rules: SOURCE as never, asOf: '2026-10-03' })).toBe(false);
    expect(passes(null, {})).toBe(true);
    expect(passes({ '>': [{ var: 'row.a' }, 1] }, { row: { a: 2 } })).toBe(true);
  });
});

describe('[rules] dry-run traces are masked to the caller columns', () => {
  const traces = [{ rule: { key: 'r' } }] as never;
  test('[rules] shown when the caller sees every column, or there is no row', () => {
    expect(visibleTraces({ traces }, { values: { a: 1, b: 2 } }, { a: 1, b: 2 })).toBe(traces);
    expect(visibleTraces({ traces }, null, null)).toBe(traces);
  });
  test('[rules] left out when the caller cannot see a column', () => {
    expect(visibleTraces({ traces }, { values: { a: 1 } }, { a: 1, b: 2 })).toBeUndefined();
    expect(visibleTraces({ traces }, null, { a: 1 })).toBeUndefined();
  });
  test('[rules] none without a trace request', () => {
    expect(visibleTraces({}, null, null)).toBeUndefined();
    expect(visibleTraces(undefined, null, null)).toBeUndefined();
  });
  test('[rules] passesChecked reports a rule error apart from false', () => {
    const env = { rules: SOURCE as never, asOf: '2026-10-03' };
    expect(passesChecked({ rule: ['missing', {}] }, {}, env)).toEqual({ passed: false, errored: true });
    expect(passesChecked(auto(600), {}, env)).toEqual({ passed: false, errored: false });
    expect(passesChecked(auto(1), {}, env)).toEqual({ passed: true, errored: false });
  });
});

describe('[rules] start effects rule environment', () => {
  test('[rules] a start effect that calls a rule (condition or {expr} value) loads the environment; none, or no loader, loads nothing', async () => {
    const env = { rules: SOURCE as never, asOf: '2026-10-03' };
    const load = jest.fn(async () => env);
    expect(await startEffectRuleEnv(load, {} as never, 'ws', [{ condition: auto(1) }])).toBe(env);
    expect(await startEffectRuleEnv(load, {} as never, 'ws', [{ values: { a: { expr: auto(2) } } }])).toBe(env);
    expect(load).toHaveBeenCalledTimes(2);
    expect(await startEffectRuleEnv(load, {} as never, 'ws', [{ condition: { '==': [1, 1] } }])).toBeUndefined();
    expect(await startEffectRuleEnv(undefined, {} as never, 'ws', [{ condition: auto(1) }])).toBeUndefined();
    expect(load).toHaveBeenCalledTimes(2);
  });
});

describe('[rules] safeRuleErrors', () => {
  test('[rules] keeps code, path, rule and limit and drops the message', () => {
    const out = safeRuleErrors([{ code: 'invalid_argument', message: '"secret-value" is not a date', path: '/a' } as never, { code: 'limit', message: 'x', limit: 'depth', rule: 'r' } as never]);
    expect(out).toEqual([{ code: 'invalid_argument', path: '/a' }, { code: 'limit', rule: 'r', limit: 'depth' }]);
    expect(JSON.stringify(out)).not.toContain('secret-value');
  });
});
