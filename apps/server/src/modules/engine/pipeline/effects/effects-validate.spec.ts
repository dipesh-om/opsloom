import { FOR_EACH_MAX, type ColumnDTO, type CommitEffect, type EmitterDTO, type StateDTO, type TransitionDTO } from '@wb/types';
import type { GraphSnapshot } from '../../graph.repo';
import { validateGraph, type ValidateEnv } from '../../validate';
import { effectsProblems, type EffectsEnv, type EffectTransition } from './effects-validate';

const st = (key: string, kind: StateDTO['kind']): StateDTO => ({ id: `s_${key}`, versionId: 'v1', key, name: key, kind, position: { x: 0, y: 0 }, waitsForSignal: false, color: '', assigneeRule: null, signalUrl: null });
const tr = (key: string, over: Partial<TransitionDTO> = {}): TransitionDTO => ({
  id: `t_${key}`, versionId: 'v1', formVersionId: null, key, name: key, fromStateKey: 'start', toStateKey: 'done', formId: null, inputSchema: null, isAutomatic: false, priority: 0,
  checks: [], preCalls: [], transforms: [], mappings: {}, onPrecheckFailure: null, readAs: 'actor', commitEffects: [], systemOnly: false, bulkCapable: false, optional: false,
  allowedRoles: [], condition: null, hubScope: null, requireAssignee: false, fourEyes: null, escalateAfterHours: null, escalationRoles: [], ...over,
});
const graph = (transitions: TransitionDTO[], workflowId = 'w1'): GraphSnapshot =>
  ({
    workflow: { id: workflowId, key: workflowId, name: workflowId },
    version: { id: 'v1', workflowId, version: 1, status: 'draft', inputSchema: null, runVariablesSchema: null, startFormId: null, startFormVersionId: null, publishedAt: null, publishedBy: null },
    states: [st('start', 'initial'), st('done', 'final')],
    transitions,
    emitters: [] as EmitterDTO[],
    timers: [],
    binding: null,
  }) as unknown as GraphSnapshot;

const col = (key: string, type: string, over: Partial<ColumnDTO> = {}): ColumnDTO =>
  ({ id: `c_${key}`, tableId: 't', key, label: key, type, position: 0, required: false, unique: false, defaultValue: null, options: null, rules: null, width: null, hidden: false, isSystem: false, linkTableId: null, linkOnDelete: null, statusWorkflowId: null, deletedAt: null, ...over }) as unknown as ColumnDTO;

const fire = (key: string, table: string, transitionKey: string, over: Partial<CommitEffect> = {}): CommitEffect => ({ key, kind: 'fire_transition', table, target: { lookup: { column: 'code', value: 'x' } }, transitionKey, ...over });
const wfT = (key: string, over: Partial<EffectTransition> = {}): EffectTransition => ({ key, systemOnly: true, hasForm: false, hasPreCalls: false, hasTransforms: false, commitEffects: [], ...over });

const tableWith = (id: string, columns: ColumnDTO[] = [col('code', 'text', { unique: true })], archived = false) => ({ id, key: `k_${id}`, archived, columns });
const envOf = (tables: string[], bound: Record<string, { workflowId: string; transitions: EffectTransition[]; onCreate?: boolean; startEffects?: CommitEffect[] }[]>, extra: ColumnDTO[] = []): EffectsEnv => ({
  tables: new Map(tables.map((t) => [t, tableWith(t, [col('code', 'text', { unique: true }), ...extra])])),
  bound: new Map(Object.entries(bound).map(([t, list]) => [t, list.map((w) => ({ ...w, workflowKey: w.workflowId }))])),
});
const codes = (g: GraphSnapshot, env: EffectsEnv): string[] => effectsProblems(g, env).map((p) => `${p.level}:${p.code}`);

/** t0 (own, workflow w1) fires w2.t1 on table T2, which fires w3.t2 on T3, ... `fires` deep. */
function chain(fires: number): { g: GraphSnapshot; env: EffectsEnv } {
  const tables = Array.from({ length: fires }, (_, i) => `T${i + 2}`);
  const bound: Record<string, { workflowId: string; transitions: EffectTransition[] }[]> = {};
  for (let i = 0; i < fires; i++) {
    const next = i + 1 < fires ? [fire(`f${i + 2}`, `T${i + 3}`, `t${i + 2}`)] : [];
    bound[`T${i + 2}`] = [{ workflowId: `w${i + 2}`, transitions: [wfT(`t${i + 1}`, { commitEffects: next })] }];
  }
  // transition names: w2 defines t1, w3 defines t2, ...
  return { g: graph([tr('t0', { commitEffects: [fire('f1', 'T2', 't1')] })]), env: envOf(tables, bound) };
}

describe('[workflows] effects validation', () => {
  test('fire depth 4 is refused', () => {
    const { g, env } = chain(4);
    expect(codes(g, env)).toContain('error:effect_depth');
  });
  test('depth 3 passes', () => {
    const { g, env } = chain(3);
    expect(codes(g, env)).toEqual([]);
  });
  test('a cycle (a.close fires b.sync fires a.close) is refused', () => {
    const g = graph([tr('close', { systemOnly: true, commitEffects: [fire('f', 'TB', 'sync')] })], 'a');
    const env = envOf(['TA', 'TB'], {
      TB: [{ workflowId: 'b', transitions: [wfT('sync', { commitEffects: [fire('g', 'TA', 'close')] })] }],
      TA: [{ workflowId: 'a', transitions: [wfT('close', { commitEffects: [fire('f', 'TB', 'sync')] })] }],
    });
    expect(codes(g, env)).toContain('error:effect_cycle');
  });
  test('a fired transition that is not system_only is refused', () => {
    const g = graph([tr('t0', { commitEffects: [fire('f', 'T2', 'go')] })]);
    expect(codes(g, envOf(['T2'], { T2: [{ workflowId: 'w2', transitions: [wfT('go', { systemOnly: false })] }] }))).toContain('error:effect_not_system_only');
  });
  test('effect_transition: no binding, or two bindings, define the key', () => {
    const g = graph([tr('t0', { commitEffects: [fire('f', 'T2', 'go')] })]);
    expect(codes(g, envOf(['T2'], { T2: [] }))).toContain('error:effect_transition');
    const two = [{ workflowId: 'w2', transitions: [wfT('go')] }, { workflowId: 'w3', transitions: [wfT('go')] }];
    expect(codes(g, envOf(['T2'], { T2: two }))).toContain('error:effect_transition');
    expect(codes(g, envOf(['T2'], { T2: two.slice(0, 1) }))).toEqual([]);
  });
  test('11 effects over the whole tree are refused (own 6 + fired 5), 10 pass', () => {
    const own = (n: number) => Array.from({ length: n }, (_, i) => ({ key: `c${i}`, kind: 'create_row' as const, table: 'T2', values: { code: 'x' } }));
    expect(codes(graph([tr('t0', { commitEffects: own(11) })]), envOf(['T2'], {}))).toContain('error:effect_limit');
    expect(codes(graph([tr('t0', { commitEffects: own(10) })]), envOf(['T2'], {}))).not.toContain('error:effect_limit');
    const fired = wfT('go', { commitEffects: own(5).map((e) => ({ ...e, key: `d${e.key}` })) });
    const g = graph([tr('t0', { commitEffects: [...own(5), fire('f', 'T2', 'go')] })]);
    expect(codes(g, envOf(['T2'], { T2: [{ workflowId: 'w2', transitions: [fired] }] }))).toContain('error:effect_limit');
  });
  test('system_only with a form, pre-calls or transforms', () => {
    const g = graph([tr('x', { systemOnly: true, formId: 'f' }), tr('y', { systemOnly: true, preCalls: [{ key: 'p' } as never] })]);
    expect(codes(g, envOf([], {})).filter((c) => c === 'error:system_only_shape')).toHaveLength(2);
    // through validateGraph too (the wiring)
    const env = { roles: new Set<string>(), attributes: new Set<string>(), operations: new Map(), eventTypes: new Map(), tableColumns: null, signalKeys: [], tables: new Map(), guard: { allowPrivate: false }, loopPath: null, heldStateKeys: new Map(), publishedStateKeys: null, functionProblems: [], formProblems: [] } as unknown as ValidateEnv;
    expect(validateGraph(graph([tr('x', { systemOnly: true, formId: 'f' })]), env).map((p) => p.code)).toContain('system_only_shape');
  });
  test('system_only_shape: a systemOnly step with transforms is refused, a step a person fires is not', () => {
    const shape = (systemOnly: boolean) => codes(graph([tr('x', { systemOnly, transforms: [{ key: 'x' } as never] })]), envOf([], {})).filter((c) => c === 'error:system_only_shape');
    expect(shape(true)).toHaveLength(1);
    expect(shape(false)).toHaveLength(0);
  });
  test('an effect that fires a step with transforms is refused', () => {
    const g = graph([tr('t0', { commitEffects: [fire('f', 'T2', 'done')] })]);
    expect(codes(g, envOf(['T2'], { T2: [{ workflowId: 'wf2', transitions: [wfT('done', { hasTransforms: true })] }] }))).toContain('error:system_only_shape');
  });
  test('effect_shape per kind', () => {
    const at = (e: CommitEffect) => codes(graph([tr('t0', { commitEffects: [e] })]), envOf(['T2'], {}));
    expect(at({ key: 'a', kind: 'create_row', table: 'T2', target: { effect: 'z' } })).toContain('error:effect_shape');
    expect(at({ key: 'a', kind: 'update_row', table: 'T2', values: {} })).toContain('error:effect_shape');
    expect(at({ key: 'a', kind: 'update_row', table: 'T2', target: { lookup: { column: 'code', value: 'x' } } })).toContain('error:effect_shape');
    expect(at({ key: 'a', kind: 'fire_transition', table: 'T2', target: { lookup: { column: 'code', value: 'x' } } })).toContain('error:effect_shape');
    expect(at({ key: 'a', kind: 'fire_transition', table: 'T2', target: { lookup: { column: 'code', value: 'x' } }, transitionKey: 'go', values: {} })).toContain('error:effect_shape');
  });
  test('effect_target: unknown or archived table, lookup column, effect reference', () => {
    const upd = (target: CommitEffect['target'], table = 'T2'): CommitEffect => ({ key: 'a', kind: 'update_row', table, target, values: {} });
    const run = (e: CommitEffect, env = envOf(['T2'], {})) => codes(graph([tr('t0', { commitEffects: [e] })]), env);
    expect(run(upd({ lookup: { column: 'code', value: 'x' } }, 'nope'))).toContain('error:effect_target');
    const archived: EffectsEnv = { tables: new Map([['T2', tableWith('T2', [], true)]]), bound: new Map() };
    expect(run(upd({ lookup: { column: 'code', value: 'x' } }), archived)).toContain('error:effect_target');
    expect(run(upd({ lookup: { column: 'missing', value: 'x' } }))).toContain('error:effect_target');
    expect(run(upd({ effect: 'later' }))).toContain('error:effect_target');
    expect(run(upd({ linkColumn: 'vendor' }))).toContain('error:effect_target'); // no bound table
    expect(run(upd({ lookup: { column: 'code', value: 'x' } }))).toEqual([]);
  });
  test('effect_target: an effect reference must be an EARLIER create_row of the same table', () => {
    const create: CommitEffect = { key: 'mk', kind: 'create_row', table: 'T2', values: { code: 'x' } };
    const upd = (target: CommitEffect['target']): CommitEffect => ({ key: 'a', kind: 'update_row', table: 'T2', target, values: {} });
    const env = envOf(['T2'], {});
    expect(codes(graph([tr('t0', { commitEffects: [create, upd({ effect: 'mk' })] })]), env)).toEqual([]);
    expect(codes(graph([tr('t0', { commitEffects: [upd({ effect: 'mk' }), create] })]), env)).toContain('error:effect_target');
  });
  test('effect_mapping_type: values against the columns of the effect table', () => {
    const n = { type: 'number', 'x-wb-type': 'number' };
    const env = envOf(['T2'], {}, [col('qty', 'number'), col('note', 'text')]);
    const g = (values: Record<string, unknown>, inputSchema: unknown = { type: 'object', 'x-wb-type': 'object', properties: { amount: n, label: { type: 'string', 'x-wb-type': 'text' } }, required: ['amount', 'label'] }) =>
      graph([tr('t0', { inputSchema: inputSchema as never, commitEffects: [{ key: 'a', kind: 'update_row', table: 'T2', target: { lookup: { column: 'code', value: 'x' } }, values }] })]);
    expect(codes(g({ qty: '{{input.amount}}', note: 'plain text' }), env)).toEqual([]);
    expect(codes(g({ qty: '{{input.label}}' }), env)).toContain('error:effect_mapping_type');
    expect(codes(g({ nope: 1 }), env)).toContain('error:effect_mapping_type');
  });
  test('effect_mapping_type: a photo checklist column takes an object, not a text', () => {
    const env = envOf(['T2'], {}, [col('photos', 'photo_checklist')]);
    const g = (values: Record<string, unknown>) =>
      graph([tr('t0', { commitEffects: [{ key: 'a', kind: 'create_row', table: 'T2', values }] })]);
    expect(codes(g({ code: 'x', photos: 'a text' }), env)).toContain('error:effect_mapping_type');
  });
  test('effects.<key> references type against the earlier effect and a missing required column is refused on create', () => {
    const env = envOf(['T2'], {}, [col('qty', 'number'), col('req', 'text', { required: true })]);
    const create = (values: Record<string, unknown>): CommitEffect => ({ key: 'mk', kind: 'create_row', table: 'T2', values });
    expect(codes(graph([tr('t0', { commitEffects: [create({ code: 'x' })] })]), env)).toContain('error:effect_mapping_type'); // req missing
    const ok = create({ code: 'x', req: 'r' });
    const use: CommitEffect = { key: 'u', kind: 'update_row', table: 'T2', target: { effect: 'mk' }, values: { qty: '{{effects.mk.values.qty}}' } };
    expect(codes(graph([tr('t0', { commitEffects: [ok, use] })]), env)).toEqual([]);
    const bad: CommitEffect = { ...use, values: { qty: '{{effects.mk.values.req}}' } };
    expect(codes(graph([tr('t0', { commitEffects: [ok, bad] })]), env)).toContain('error:effect_mapping_type');
  });
  test('an effect into the workflow\'s OWN workflow judges the DRAFT transitions, not the published ones', () => {
    const bound = (g: GraphSnapshot, tableId: string): GraphSnapshot => ({ ...g, binding: { tableId, statusColumnId: 'c_status' } }) as unknown as GraphSnapshot;
    // the published w1 has `go` as a plain transition; the draft makes it systemOnly (and fires it from t0)
    const draft = bound(graph([tr('go', { systemOnly: true }), tr('t0', { commitEffects: [fire('f', 'T2', 'go')] })], 'w1'), 'T2');
    expect(codes(draft, envOf(['T2'], { T2: [{ workflowId: 'w1', transitions: [wfT('go', { systemOnly: false })] }] }))).toEqual([]);
    // a transition the published version does not have yet, and a workflow never published
    expect(codes(draft, envOf(['T2'], { T2: [{ workflowId: 'w1', transitions: [] }] }))).toEqual([]);
    expect(codes(draft, envOf(['T2'], { T2: [] }))).toEqual([]);
    // and the reverse: a draft that drops systemOnly is refused although the published version had it
    const plain = bound(graph([tr('go'), tr('t0', { commitEffects: [fire('f', 'T2', 'go')] })], 'w1'), 'T2');
    expect(codes(plain, envOf(['T2'], { T2: [{ workflowId: 'w1', transitions: [wfT('go', { systemOnly: true })] }] }))).toContain('error:effect_not_system_only');
  });
  test('{{row.id}} types as a link to the bound table: a created row can link back to the run\'s own row', () => {
    const bound = (g: GraphSnapshot): GraphSnapshot => ({ ...g, binding: { tableId: 'T1', statusColumnId: 'c_status' } }) as unknown as GraphSnapshot;
    const env = envOf(['T1', 'T2'], {}, [col('origin', 'link', { linkTableId: 'T1' }), col('other', 'link', { linkTableId: 'T3' })]);
    const create = (values: Record<string, unknown>) => bound(graph([tr('t0', { commitEffects: [{ key: 'mk', kind: 'create_row', table: 'T2', values: { code: 'x', ...values } }] })]));
    expect(codes(create({ origin: '{{row.id}}' }), env)).toEqual([]);
    expect(codes(create({ other: '{{row.id}}' }), env)).toContain('error:effect_mapping_type');
  });
  test('a text value (a template over text, or a uuid literal) fits a link column; a value that cannot be an id still does not (#953)', () => {
    const UUID = '0190c8a2-7b1e-7c3a-9d2f-4a5b6c7d8e9f';
    const inputSchema = { type: 'object', 'x-wb-type': 'object', properties: { ref: { type: 'string', 'x-wb-type': 'text' }, n: { type: 'number', 'x-wb-type': 'number' } }, required: ['ref', 'n'] };
    const env = envOf(['T1', 'T2'], {}, [col('origin', 'link', { linkTableId: 'T1' })]);
    const create = (values: Record<string, unknown>) => graph([tr('t0', { inputSchema: inputSchema as never, commitEffects: [{ key: 'mk', kind: 'create_row', table: 'T2', values: { code: 'x', ...values } }] })]);
    expect(codes(create({ origin: '{{input.ref}}' }), env)).toEqual([]);
    expect(codes(create({ origin: UUID }), env)).toEqual([]);
    expect(codes(create({ origin: 'not an id' }), env)).toContain('error:effect_mapping_type');
    expect(codes(create({ origin: '{{input.n}}' }), env)).toContain('error:effect_mapping_type');
    // a fired step's input
    const linkIn = { type: 'object', 'x-wb-type': 'object', properties: { owner: { type: 'string', 'x-wb-type': 'link', format: 'uuid', 'x-wb-table': 'T1' } }, required: ['owner'] };
    const bound = { T2: [{ workflowId: 'w2', transitions: [wfT('go', { inputSchema: linkIn as never })] }] };
    const f = (input: Record<string, unknown>) => graph([tr('t0', { inputSchema: inputSchema as never, commitEffects: [fire('f', 'T2', 'go', { target: { id: '{{row.id}}' }, input })] })]);
    expect(codes(f({ owner: '{{input.ref}}' }), envOf(['T1', 'T2'], bound))).toEqual([]);
    expect(codes(f({ owner: '{{input.n}}' }), envOf(['T1', 'T2'], bound))).toContain('error:fire_input');
    expect(codes(f({ owner: 'not an id' }), envOf(['T1', 'T2'], bound))).toContain('error:fire_input');
  });
  test('a systemOnly transition whose check reads calls.* is refused (the post check pass never runs for a fired transition)', () => {
    const check = (key: string, rule: unknown) => ({ key, label: key, rule: rule as never, message: key, severity: 'block' as const });
    const g = graph([
      tr('x', { systemOnly: true, checks: [check('ok', { '==': [1, 1] }), check('bad', { '==': [{ var: 'calls.p.status' }, 200] })] }),
      tr('y', { systemOnly: false, checks: [check('fine', { '==': [{ var: 'calls.p.status' }, 200] })] }),
    ]);
    const problems = effectsProblems(g, envOf([], {})).filter((p) => p.code === 'system_only_shape');
    expect(problems.map((p) => [p.level, p.path])).toEqual([['error', 'transitions.x.checks.bad']]);
  });
  test('linkColumn: a binding whose table failed to load is not reported as an unbound workflow', () => {
    const g = { ...graph([tr('t0', { commitEffects: [{ key: 'a', kind: 'update_row', table: 'T2', target: { linkColumn: 'vendor' }, values: {} }] })]), binding: { tableId: 'GONE', statusColumnId: 's' } } as unknown as GraphSnapshot;
    const msgs = effectsProblems(g, envOf(['T2'], {})).map((p) => p.message);
    expect(msgs.some((m) => m.includes('could not be loaded'))).toBe(true);
    expect(msgs.some((m) => m.includes('bound to a table'))).toBe(false);
  });
});

describe('[workflows] start effects validation (Rev 5a)', () => {
  const withStart = (startEffects: CommitEffect[], opts: { bound?: boolean } = {}): GraphSnapshot => {
    const g = graph([]) as unknown as { version: Record<string, unknown>; binding: unknown };
    if (opts.bound) g.binding = { id: 'b', tableId: 'T1', workflowId: 'w1', statusColumnId: 'sc', startPolicy: 'on_create', startCondition: null, restartPolicy: 'never', startChecks: [], startEffects };
    else g.version = { ...g.version, startEffects };
    return g as unknown as GraphSnapshot;
  };
  const create = (key: string, values: Record<string, unknown> = { code: 'x' }): CommitEffect => ({ key, kind: 'create_row', table: 'T2', values });
  test('a valid create_row start effect passes; an unknown table is effect_target at startEffects.<key>', () => {
    expect(codes(withStart([create('a')]), envOf(['T2'], {}))).toEqual([]);
    const p = effectsProblems(withStart([create('a')]), envOf([], {}));
    expect(p).toEqual([expect.objectContaining({ code: 'effect_target', path: 'startEffects.a.table' })]);
  });
  test('11 start effects are effect_limit; a later one may link the id an earlier one created', () => {
    const many = Array.from({ length: 11 }, (_, i) => create(`c${i}`));
    expect(codes(withStart(many), envOf(['T2'], {}))).toContain('error:effect_limit');
    const linked: CommitEffect = { key: 'u', kind: 'update_row', table: 'T2', target: { effect: 'a' }, values: { code: 'y' } };
    expect(codes(withStart([create('a'), linked]), envOf(['T2'], {}))).toEqual([]);
    expect(codes(withStart([linked, create('a')]), envOf(['T2'], {}))).toContain('error:effect_target');
  });
  test('a bound workflow reads its start effects from the binding and may fire a system_only transition', () => {
    const f = fire('f', 'T2', 'go');
    const env = envOf(['T1', 'T2'], { T2: [{ workflowId: 'w2', transitions: [wfT('go')] }] });
    expect(codes(withStart([f], { bound: true }), env)).toEqual([]);
    expect(codes(withStart([f], { bound: true }), envOf(['T1', 'T2'], { T2: [{ workflowId: 'w2', transitions: [wfT('go', { systemOnly: false })] }] }))).toContain('error:effect_not_system_only');
  });
  test('the fire chain of a start counts depth like a transition (4 deep is refused)', () => {
    const { g: g4, env } = chain(4);
    const start = withStart([fire('f1', 'T2', 't1')]);
    expect(codes(start, env)).toContain('error:effect_depth');
    expect(g4).toBeDefined();
  });
});


describe('[workflows] on_create start effects reached by create_row (review B2)', () => {
  const create = (key: string, table: string): CommitEffect => ({ key, kind: 'create_row', table, values: { code: 'x' } });
  const bindingOf = (tableId: string, startEffects: CommitEffect[], workflowId = 'w1') => ({ id: 'b', tableId, workflowId, statusColumnId: 'sc', startPolicy: 'on_create', startCondition: null, restartPolicy: 'never', startChecks: [], startEffects });
  const boundGraph = (tableId: string, startEffects: CommitEffect[], workflowId = 'w1'): GraphSnapshot => {
    const g = graph([], workflowId) as unknown as { binding: unknown };
    g.binding = bindingOf(tableId, startEffects, workflowId);
    return g as unknown as GraphSnapshot;
  };
  const onCreate = (workflowId: string, startEffects: CommitEffect[]) => ({ workflowId, transitions: [], onCreate: true, startEffects });
  test('an on_create start effect that creates a row in its own table is an effect_cycle', () => {
    const g = boundGraph('T1', [create('loop', 'T1')]);
    const env = envOf(['T1'], { T1: [onCreate('w1', [create('loop', 'T1')])] });
    expect(codes(g, env)).toContain('error:effect_cycle');
  });
  test('T1 -> T2 -> T1 through two on_create bindings is an effect_cycle (reported from either workflow)', () => {
    const env = envOf(['T1', 'T2'], { T1: [onCreate('w1', [create('a', 'T2')])], T2: [onCreate('w2', [create('b', 'T1')])] });
    expect(codes(boundGraph('T1', [create('a', 'T2')]), env)).toContain('error:effect_cycle');
    expect(codes(boundGraph('T2', [create('b', 'T1')], 'w2'), env)).toContain('error:effect_cycle');
  });
  test('a transition effect that creates a row whose on_create start loops is reported', () => {
    const g = graph([tr('t0', { commitEffects: [create('c', 'T2')] })]);
    const env = envOf(['T2', 'T3'], { T2: [onCreate('w2', [create('d', 'T3')])], T3: [onCreate('w3', [create('e', 'T2')])] });
    expect(codes(g, env)).toContain('error:effect_cycle');
  });
  test('a chain of on_create starts 4 deep is effect_depth; 3 deep and unbound tables pass; starts that are not on_create are not followed', () => {
    const link = (n: number, to: string) => onCreate(`w${n}`, [create(`c${n}`, to)]);
    const deep = envOf(['T1', 'T2', 'T3', 'T4', 'T5'], { T2: [link(2, 'T3')], T3: [link(3, 'T4')], T4: [link(4, 'T5')], T5: [{ workflowId: 'w5', transitions: [], onCreate: true, startEffects: [] }] });
    expect(codes(graph([tr('t0', { commitEffects: [create('c', 'T2')] })]), deep)).toContain('error:effect_depth');
    const shallow = envOf(['T2', 'T3', 'T4'], { T2: [link(2, 'T3')], T3: [link(3, 'T4')] });
    expect(codes(graph([tr('t0', { commitEffects: [create('c', 'T2')] })]), shallow)).toEqual([]);
    const manual = envOf(['T2'], { T2: [{ workflowId: 'w2', transitions: [], onCreate: false, startEffects: [create('x', 'T2')] }] });
    expect(codes(graph([tr('t0', { commitEffects: [create('c', 'T2')] })]), manual)).toEqual([]);
  });
  test('the start effects of the reached on_create workflow count toward the 10-effect limit', () => {
    const many = Array.from({ length: 10 }, (_, i) => create(`m${i}`, 'T3'));
    const env = envOf(['T2', 'T3'], { T2: [onCreate('w2', many)] });
    expect(codes(graph([tr('t0', { commitEffects: [create('c', 'T2')] })]), env)).toContain('error:effect_limit');
  });
});

describe('[workflows] for_each, id targets and fired-transition input', () => {
  const T = 'T2';
  const listOut = (items: Record<string, unknown> = { title: { type: 'string', 'x-wb-type': 'text' }, count: { type: 'number', 'x-wb-type': 'number' } }) => ({
    type: 'object', 'x-wb-type': 'object',
    properties: { rows: { type: 'array', 'x-wb-type': 'list', items: { type: 'object', 'x-wb-type': 'object', properties: items, required: Object.keys(items) } }, total: { type: 'number', 'x-wb-type': 'number' } },
  }) as never;
  const env = (over: Partial<EffectsEnv> = {}, bound: Parameters<typeof envOf>[1] = {}, extra: ColumnDTO[] = [col('title', 'text')]): EffectsEnv => ({
    ...envOf([T], bound, extra),
    transformOutputs: { t0: { fn: listOut() } },
    ...over,
  });
  const create = (values: Record<string, unknown>, key = 'c'): CommitEffect => ({ key, kind: 'create_row', table: T, values });
  const each = (over: Partial<CommitEffect> = {}): CommitEffect => ({ key: 'e', kind: 'for_each', table: '', over: 'transforms.fn.rows', effect: create({ code: '{{item.title}}' }), ...over });
  const run = (e: CommitEffect, en: EffectsEnv = env()) => effectsProblems(graph([tr('t0', { commitEffects: [e] })]), en);
  const has = (ps: ReturnType<typeof run>, code: string, path?: string) => ps.some((p) => p.code === code && (path === undefined || p.path === path));
  const AT = 'transitions.t0.commitEffects.e';

  test('a valid for_each has no problems', () => {
    expect(run(each())).toEqual([]);
    expect(run(each({ as: 'line', effect: create({ code: '{{line.title}}', title: '{{line.title}}' }) }))).toEqual([]);
  });
  test('over outside transforms., a non-list, a list of non-objects, a rule transform: for_each_source', () => {
    expect(has(run(each({ over: 'row.items' })), 'for_each_source', `${AT}.over`)).toBe(true);
    expect(has(run(each({ over: 'transforms.fn.total' })), 'for_each_source')).toBe(true);
    expect(has(run(each({ over: 'transforms.fn.missing' })), 'for_each_source')).toBe(true);
    const scalars = { type: 'object', 'x-wb-type': 'object', properties: { rows: { type: 'array', 'x-wb-type': 'list', items: { type: 'string', 'x-wb-type': 'text' } } } } as never;
    expect(has(run(each(), env({ transformOutputs: { t0: { fn: scalars } } })), 'for_each_source')).toBe(true);
    expect(has(run(each(), env({ transformOutputs: {} })), 'for_each_source')).toBe(true);
  });
  test('as equal to a root name or itemIndex: for_each_alias', () => {
    expect(has(run(each({ as: 'row' })), 'for_each_alias', `${AT}.as`)).toBe(true);
    expect(has(run(each({ as: 'itemIndex' })), 'for_each_alias')).toBe(true);
  });
  test('max above the bulk limit: for_each_max', () => {
    expect(has(run(each({ max: FOR_EACH_MAX + 100 })), 'for_each_max', `${AT}.max`)).toBe(true);
    expect(has(run(each({ max: FOR_EACH_MAX })), 'for_each_max')).toBe(false);
  });
  test('an inner ledger_post or for_each: for_each_inner', () => {
    expect(has(run(each({ effect: { key: 'l', kind: 'ledger_post', table: '' } })), 'for_each_inner', `${AT}.effect.kind`)).toBe(true);
    expect(has(run(each({ effect: each({ key: 'in' }) })), 'for_each_inner')).toBe(true);
  });
  test('inner values are typed against the item', () => {
    expect(has(run(each({ effect: create({ code: 'x', title: '{{item.missing}}' }) })), 'effect_mapping_type', `${AT}.effect.values`)).toBe(true);
    expect(has(run(each({ effect: create({ code: 'x', title: '{{item.count}}' }) })), 'effect_mapping_type')).toBe(true);
    expect(run(each({ effect: create({ code: 'x', title: '{{itemIndex}}' }) })).some((p) => p.code === 'effect_mapping_type')).toBe(true); // number into text
    const e = env({}, {}, [col('title', 'text', { required: true })]);
    expect(has(run(each({ effect: create({ code: 'x' }) }), e), 'effect_mapping_type', `${AT}.effect.values`)).toBe(true);
  });
  test('{ id } target must type as a string', () => {
    const fireTo = (id: string): CommitEffect => fire('f', T, 'go', { target: { id } });
    const bound = { [T]: [{ workflowId: 'w2', transitions: [wfT('go')] }] };
    expect(has(run(each({ effect: fireTo('{{item.count}}') }), env({}, bound)), 'target_id', `${AT}.effect.target.id`)).toBe(true);
    expect(run(each({ effect: fireTo('{{item.title}}') }), env({}, bound))).toEqual([]);
    expect(run(each({ effect: fireTo('0f1c2d3e-0000-4000-8000-000000000000') }), env({}, bound))).toEqual([]);
    // an own update_row by id: the template is typed against the transition root
    const upd = (id: string): CommitEffect => ({ key: 'u', kind: 'update_row', table: T, target: { id }, values: { code: 'x' } });
    expect(has(run(upd('{{run.runNo}}')), 'target_id', 'transitions.t0.commitEffects.u.target.id')).toBe(true);
    expect(run(upd('{{row.id}}'))).toEqual([]);
  });
  test('fire_transition input is checked against the target inputSchema', () => {
    const inSchema = { type: 'object', 'x-wb-type': 'object', properties: { title: { type: 'string', 'x-wb-type': 'text' } } } as never;
    const bound = (inputSchema: unknown) => ({ [T]: [{ workflowId: 'w2', transitions: [wfT('go', { inputSchema: inputSchema as never })] }] });
    const f = (input: Record<string, unknown>) => fire('f', T, 'go', { target: { id: '{{row.id}}' }, input });
    const own = (input: Record<string, unknown>, schema: unknown) => effectsProblems(graph([tr('t0', { commitEffects: [f(input)] })]), envOf([T], bound(schema)));
    expect(has(own({ title: 'x' }, null), 'fire_input', 'transitions.t0.commitEffects.f.input')).toBe(true);
    expect(has(own({ nope: 'x' }, inSchema), 'fire_input', 'transitions.t0.commitEffects.f.input.nope')).toBe(true);
    expect(own({ title: 'x' }, inSchema)).toEqual([]);
        expect(has(run(each({ effect: f({ title: '{{item.count}}' }) }), env({}, bound(inSchema))), 'fire_input', `${AT}.effect.input.title`)).toBe(true);
    expect(run(each({ effect: f({ title: '{{item.title}}' }) }), env({}, bound(inSchema)))).toEqual([]);
  });
  test('effect budget: a for_each counts as one; its inner tree has its own budget of 10', () => {
    const singles = Array.from({ length: 10 }, (_, i) => create({ code: 'x' }, `c${i}`));
    expect(codes(graph([tr('t0', { commitEffects: [...singles, each()] })]), env())).toContain('error:effect_limit');
    expect(codes(graph([tr('t0', { commitEffects: [...singles.slice(0, 9), each()] })]), env())).not.toContain('error:effect_limit');
    // the item's inner effect counts 1 of its own budget at run time (commit-effects child.effectCount += 1), so the fired transition gets 9
    const nine = Array.from({ length: 9 }, (_, i) => create({ code: 'x' }, `d${i}`));
    const g = graph([tr('t0', { commitEffects: [each({ effect: fire('f', T, 'go', { target: { id: '{{row.id}}' } }) })] })]);
    const en = env({}, { [T]: [{ workflowId: 'w2', transitions: [wfT('go', { commitEffects: nine })] }] });
    expect(codes(g, en)).not.toContain('error:effect_limit');
    const ten = [...nine, create({ code: 'x' }, 'd9')];
    expect(codes(g, env({}, { [T]: [{ workflowId: 'w2', transitions: [wfT('go', { commitEffects: ten })] }] }))).toContain('error:effect_limit');
  });
  test('[engine] a for_each whose items reach a ledger_post (a fired transition or an on_create start): for_each_inner', () => {
    const post: CommitEffect = { key: 'p', kind: 'ledger_post', table: '', ledger: { key: 'k', lines: [] } as never };
    const fired = each({ effect: fire('f', T, 'go', { target: { id: '{{row.id}}' } }) });
    const posting = env({}, { [T]: [{ workflowId: 'w2', transitions: [wfT('go', { commitEffects: [post] })] }] });
    expect(has(run(fired, posting), 'for_each_inner', `${AT}.effect`)).toBe(true);
    expect(has(run(fired, env({}, { [T]: [{ workflowId: 'w2', transitions: [wfT('go', { commitEffects: [create({ code: 'x' }, 'd')] })] }] })), 'for_each_inner')).toBe(false);
    const onCreate = env({}, { [T]: [{ workflowId: 'w3', transitions: [], onCreate: true, startEffects: [post] }] });
    expect(has(run(each(), onCreate), 'for_each_inner', `${AT}.effect`)).toBe(true);
  });
  test('[engine] a fired transition with required inputs needs them in input (top level and inner); a template counts', () => {
    const req = { type: 'object', 'x-wb-type': 'object', properties: { title: { type: 'string', 'x-wb-type': 'text' }, note: { type: 'string', 'x-wb-type': 'text' } }, required: ['title'] } as never;
    const bound = { [T]: [{ workflowId: 'w2', transitions: [wfT('go', { inputSchema: req })] }] };
    const f = (input?: Record<string, unknown>) => fire('f', T, 'go', { target: { id: '{{row.id}}' }, ...(input !== undefined ? { input } : {}) });
    const own = (e: CommitEffect) => effectsProblems(graph([tr('t0', { commitEffects: [e] })]), envOf([T], bound));
    expect(has(own(f()), 'fire_input', 'transitions.t0.commitEffects.f.input.title')).toBe(true);
    expect(has(own(f({ note: 'n' })), 'fire_input', 'transitions.t0.commitEffects.f.input.title')).toBe(true);
    expect(own(f({ title: 'x' }))).toEqual([]);
    expect(has(run(each({ effect: f() }), env({}, bound)), 'fire_input', `${AT}.effect.input.title`)).toBe(true);
    expect(run(each({ effect: f({ title: '{{item.title}}' }) }), env({}, bound))).toEqual([]);
    expect(run(each({ effect: f({ title: { expr: { var: 'item.title' } } }) }), env({}, bound))).toEqual([]);
  });
  test('a for_each in the start effects has no transforms to read: for_each_source', () => {
    const g = graph([tr('start', { commitEffects: [] })]);
    (g.version as { startEffects?: CommitEffect[] }).startEffects = [each()];
    expect(effectsProblems(g, env({ transformOutputs: { start: { fn: listOut() } } })).some((p) => p.code === 'for_each_source' && p.path === 'startEffects.e.over')).toBe(true);
  });
  test('fire depth is shared with the transition', () => {
    const { env: en } = chain(3);
    const deep = graph([tr('t0', { commitEffects: [each({ effect: fire('f1', 'T2', 't1', { target: { id: '{{row.id}}' } }) })] })]);
    expect(codes(deep, { ...en, transformOutputs: { t0: { fn: listOut() } } })).toEqual([]);
    const chain4 = chain(4);
    const deep4 = graph([tr('t0', { commitEffects: [each({ effect: fire('f1', 'T2', 't1', { target: { id: '{{row.id}}' } }) })] })]);
    expect(codes(deep4, { ...chain4.env, transformOutputs: { t0: { fn: listOut() } } })).toContain('error:effect_depth');
  });
});
