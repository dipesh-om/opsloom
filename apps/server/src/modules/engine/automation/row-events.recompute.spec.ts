import type { Transaction } from 'kysely';
import type { DB } from '../../../db/schema.generated';
import { BaseSink, matchRowEvent, type RowMatchSink } from './row-events.consumer';

const ID = '0199a0b2-7c1e-7d3a-9f00-0000000000aa';
const event = (origin: string) => ({ tableId: ID, rowId: ID, origin, actorId: null, runId: null, syncRunId: null, depth: 0, rootRunId: null, changedColumns: ['km'], previous: { km: 1 } });

function sink() {
  const invoked: unknown[] = [];
  const s: RowMatchSink = {
    plan: async () => ({ maxDepth: 5, invokers: [{ id: ID, workflowId: ID, kind: 'row_updated', config: {} }], bindings: [] }),
    kindOf: () => 'row.updated',
    row: async () => ({ km: 2 }),
    workflowOfRun: async () => null,
    syncOf: async () => null,
    invoke: async (m) => void invoked.push(m),
    start: async () => undefined,
    refuse: () => undefined,
  };
  return { s, invoked };
}

describe('[rules] matchRowEvent and recompute writes (Track R Task 49 review)', () => {
  test('a recompute write never fires an on-update automation', async () => {
    const { s, invoked } = sink();
    await matchRowEvent({} as Transaction<DB>, event('recompute') as never, s);
    expect(invoked).toEqual([]);
  });

  test('a user write of the same shape still does (control)', async () => {
    const { s, invoked } = sink();
    await matchRowEvent({} as Transaction<DB>, event('ui') as never, s);
    expect(invoked).toHaveLength(1);
  });
});

describe('[rules] row-event conditions with a failing rule call', () => {
  const missing = { rule: ['missing', {}] };
  const RULES = { rules: { resolve: () => null, exists: () => false } as never, asOf: '2026-10-03' };
  test('[rules] an errored condition does not fire and is logged', async () => {
    const { s, invoked } = sink();
    const logged: string[] = [];
    const plan = await s.plan(ID);
    s.plan = async () => ({ ...plan, invokers: [{ ...plan.invokers[0]!, config: { condition: missing } }] });
    s.ruleEnv = async () => RULES;
    s.ruleError = (w) => void logged.push(w);
    await matchRowEvent({} as Transaction<DB>, event('ui') as never, s);
    expect(invoked).toEqual([]);
    expect(logged.length).toBeGreaterThan(0);
  });
  test('[rules] a rule that passes now but errors before is no edge', async () => {
    const { s, invoked } = sink();
    const plan = await s.plan(ID);
    // the rule resolves for the current row and fails for the before row (its input is missing there)
    const DEF = { kind: 'expression', inputs: { km: { type: 'number', required: true } }, params: {}, body: { '>': [{ var: 'km' }, 0] }, output: { type: 'boolean' }, tests: [] };
    const cond = { rule: ['km_rule', { km: { var: 'row.km' } }] };
    s.plan = async () => ({ ...plan, invokers: [{ ...plan.invokers[0]!, config: { condition: cond } }] });
    s.ruleEnv = async () => ({ rules: { resolve: (k: string) => (k === 'km_rule' ? ({ key: k, versionNo: 1, definition: DEF } as never) : null), exists: () => true }, asOf: '2026-10-03' });
    s.row = async () => ({ km: 2 });
    await matchRowEvent({} as Transaction<DB>, { ...event('ui'), previous: { km: null } } as never, s);
    expect(invoked).toEqual([]);
  });
  test('[rules] the rule environment is resolved once per sink for the same rules', async () => {
    class TestSink extends BaseSink {}
    const load = jest.fn().mockResolvedValue({ rules: {}, asOf: '2026-10-03' });
    const sk = new (TestSink as never as new (...a: unknown[]) => RowMatchSink)({}, 'ws', {}, { rules: load, logger: { warn: jest.fn() } }, 'k');
    const call = { rule: ['r', {}] };
    await sk.ruleEnv!([call]);
    await sk.ruleEnv!([call, { '==': [1, 1] }]);
    await sk.ruleEnv!([{ rule: ['r', { a: 1 }] }]);
    expect(load).toHaveBeenCalledTimes(1);
    await sk.ruleEnv!([{ rule: ['other', {}] }]);
    expect(load).toHaveBeenCalledTimes(2);
  });
});
