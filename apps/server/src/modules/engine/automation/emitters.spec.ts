import { buildRoot, type EngineRoot } from '../roots';
import { chainFor, type EmitterRow, fireOrder, INPUTS_SNAPSHOT_BYTES, planEmitters, toEmitterRow } from './emitters';

// Task 8: the pure parts of the emitter outbox. Writing events and jobs, the invoke handler and the loop guard run
// against the database in test/integration/workflow_standalone.int-spec.ts.

const st = (key: string, kind: string) => ({ id: `s-${key}`, key, name: key, kind });
const tr = (key: string) => ({ id: `t-${key}`, key, name: key });
let seq = 0;
const em = (o: Partial<EmitterRow> = {}): EmitterRow => ({
  id: `e${++seq}`,
  versionId: 'v',
  emitOn: 'state_enter',
  stateId: 's',
  transitionId: null,
  target: 'event',
  config: { eventType: 'x' },
  condition: null,
  payloadMapping: { a: '$.run.context.amount' },
  retry: null,
  onFailure: null,
  writeBack: null,
  transform: null,
  enabled: true,
  position: 0,
  ...o,
});
const root = (o: { state?: string; context?: Record<string, unknown>; row?: Record<string, never> | null } = {}): EngineRoot =>
  buildRoot({
    run: {
      id: 'r1',
      runNo: 1,
      workflowKey: 'po',
      state: o.state ?? 'a',
      status: 'running',
      context: o.context ?? {},
      depth: 0,
      correlationKey: null,
      startedBy: null,
      startedByRoles: [],
      parentRunId: null,
    },
    actor: { id: null, kind: 'system', roles: [], attributes: {} },
    row: o.row ?? null,
  });
const run = (o: { depth?: number; rootRunId?: string | null } = {}) => ({ id: 'r1', depth: o.depth ?? 0, rootRunId: o.rootRunId ?? null });
const job = (o: { depth?: number; rootRunId?: string | null } = {}) => ({ depth: o.depth ?? 0, rootRunId: o.rootRunId ?? null });

describe('[engine] emitter planning', () => {
  test('firing order on a transition into a final state', () =>
    expect(fireOrder(st('a', 'normal'), tr('go'), st('z', 'final'))).toEqual(['state_exit', 'transition', 'state_enter', 'run_completed']));
  test('into an error state ends with run_failed; a start fires state_enter of the initial state only', () => {
    expect(fireOrder(st('a', 'normal'), tr('go'), st('e', 'error'))).toEqual(['state_exit', 'transition', 'state_enter', 'run_failed']);
    expect(fireOrder(null, null, st('i', 'initial'))).toEqual(['state_enter']);
    expect(fireOrder(st('a', 'normal'), null, st('b', 'normal'))).toEqual(['state_exit', 'state_enter']); // a signal or timer move names no transition
  });

  test('condition false skips; {} mapping sends the context; notify text rendered now', () => {
    const plans = planEmitters(
      [em({ condition: { '>': [{ var: 'run.context.amount' }, 100] } }), em({ payloadMapping: {} }), em({ target: 'notify', config: { title: 'In {{run.state}}' } })],
      'state_enter',
      { stateId: 's' },
      root({ state: 'review', context: { amount: 5 } }),
    );
    expect(plans).toHaveLength(2);
    expect(plans[0].payload).toEqual({ amount: 5 });
    expect(plans[1].config.title).toBe('In review');
    // the raw template and the root travel with the plan, so the handler can render it again for one recipient
    expect(plans[1].render).toMatchObject({ title: 'In {{run.state}}', root: { run: { state: 'review' } } });
    expect(plans[0].render).toBeUndefined();
  });

  test('a bound run sends {...context, row} for {}', () => {
    const [p] = planEmitters([em({ payloadMapping: {} })], 'state_enter', { stateId: 's' }, root({ context: { amount: 5 }, row: { name: 'x' } as never }));
    expect(p.payload).toEqual({ amount: 5, row: { name: 'x' } });
  });

  test('matches the hook and the state or transition; disabled emitters are skipped; order is position then id', () => {
    const list = [
      em({ id: 'b', position: 1 }),
      em({ id: 'a', position: 1 }),
      em({ id: 'c', position: 0 }),
      em({ id: 'off', enabled: false }),
      em({ id: 'other-state', stateId: 'zz' }),
      em({ id: 'exit', emitOn: 'state_exit' }),
      em({ id: 'tr', emitOn: 'transition', stateId: null, transitionId: 't1' }),
      em({ id: 'done', emitOn: 'run_completed', stateId: null }),
    ];
    const ids = (hook: Parameters<typeof planEmitters>[1], m: { stateId?: string; transitionId?: string }) => planEmitters(list, hook, m, root()).map((p) => p.emitter.id);
    expect(ids('state_enter', { stateId: 's' })).toEqual(['c', 'a', 'b']);
    expect(ids('state_exit', { stateId: 's' })).toEqual(['exit']);
    expect(ids('transition', { transitionId: 't1' })).toEqual(['tr']);
    expect(ids('transition', { transitionId: 't2' })).toEqual([]);
    expect(ids('run_completed', {})).toEqual(['done']);
  });

  test('payloadMapping renders over the root', () => {
    const [p] = planEmitters([em({ payloadMapping: { order: '$.run.context.order_id', note: 'run {{run.runNo}}' } })], 'state_enter', { stateId: 's' }, root({ context: { order_id: 'O-1' } }));
    expect(p.payload).toEqual({ order: 'O-1', note: 'run 1' });
  });

  test('a connector plan snapshots its inputs at commit over {payload, run, row}', () => {
    const [p] = planEmitters(
      [em({ target: 'connector', config: { operation: 'erp.create', inputs: { name: '{{row.name}}', amt: '$.payload.amount' } }, payloadMapping: { amount: '$.run.context.amount' } })],
      'state_enter',
      { stateId: 's' },
      root({ context: { amount: 7 }, row: { name: 'Acme' } as never }),
    );
    expect(p.inputsSnapshot).toEqual({ name: 'Acme', amt: 7 });
  });

  test('a snapshot that cannot be stored is 422 invalid_inputs (Rev 7b F7); a snapshot at the cap is fine', () => {
    const big = (n: number) =>
      planEmitters([em({ target: 'connector', config: { operation: 'erp.create', inputs: { blob: '$.run.context.blob' } }, payloadMapping: {} })], 'state_enter', { stateId: 's' }, root({ context: { blob: 'x'.repeat(n) } }));
    expect(() => big(INPUTS_SNAPSHOT_BYTES + 1)).toThrow(expect.objectContaining({ code: 'invalid_inputs', status: 422 }));
    expect(big(1000)[0].inputsSnapshot).toEqual({ blob: 'x'.repeat(1000) });
    // a cyclic value (not JSON) cannot be stored either
    const cyc: Record<string, unknown> = {};
    cyc.self = cyc;
    expect(() =>
      planEmitters([em({ target: 'connector', config: { operation: 'erp.create', inputs: { c: '$.run.context.c' } }, payloadMapping: {} })], 'state_enter', { stateId: 's' }, root({ context: { c: cyc } })),
    ).toThrow(expect.objectContaining({ code: 'invalid_inputs' }));
  });

  test('chain depth counts up across signal ping-pong', () => {
    expect(chainFor(run({ depth: 0 }), job({ depth: 4, rootRunId: 'R' }))).toEqual({ depth: 5, rootRunId: 'R' });
    expect(chainFor(run({ depth: 2, rootRunId: 'X' }))).toEqual({ depth: 3, rootRunId: 'X' });
    expect(chainFor(run({ depth: 0, rootRunId: null }))).toEqual({ depth: 1, rootRunId: 'r1' });
    expect(chainFor(run({ depth: 6, rootRunId: 'X' }), job({ depth: 1, rootRunId: null }))).toEqual({ depth: 7, rootRunId: 'X' });
  });

  test('toEmitterRow maps the database row', () => {
    const r = toEmitterRow({
      workspace_id: 'w', id: 'e', version_id: 'v', emit_on: 'transition', state_id: null, transition_id: 't', target: 'webhook', config: { url: 'u' },
      condition: null, payload_mapping: null, retry: null, on_failure: null, write_back: null, transform: null, enabled: true, position: 3, created_at: new Date(),
    } as never);
    expect(r).toMatchObject({ id: 'e', emitOn: 'transition', transitionId: 't', payloadMapping: {}, position: 3 });
  });
});

describe('[rules] emitter conditions with a failing rule call', () => {
  const env = { rules: { resolve: () => null, exists: () => false } as never, asOf: '2026-10-03' };
  test('[rules] the emitter does not fire, and the caller is told which one', () => {
    const bad = em({ condition: { rule: ['missing', {}] } as never });
    const seen: string[] = [];
    expect(planEmitters([bad], 'state_enter', { stateId: 's' }, root(), env, (id) => seen.push(id))).toEqual([]);
    expect(seen).toEqual([bad.id]);
  });
  test('[rules] a plain false condition is not reported', () => {
    const seen: string[] = [];
    planEmitters([em({ condition: { '==': [1, 2] } as never })], 'state_enter', { stateId: 's' }, root(), env, (id) => seen.push(id));
    expect(seen).toEqual([]);
  });
});
