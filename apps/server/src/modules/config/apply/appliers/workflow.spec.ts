import type { Change, PackageModel } from '@wb/config-format';
import { assertApplicable, requiredPermissions } from '../apply-plan';
import { workflowApplier } from './workflow';
import { workflowParts } from './workflow-parts';

type Wf = Record<string, unknown>;
const binding = { table: 'handovers', statusColumn: 'status', startPolicy: 'manual', restartPolicy: 'never' };
const bundle = (over: Wf = {}): unknown => ({
  workflow: {
    format: 'wb.workflow',
    formatVersion: 2,
    workflow: { key: 'handover', name: 'Handover', description: null, correlationPath: null },
    version: { inputSchema: {}, runVariablesSchema: {}, startFormKey: null, startChecks: [], startEffects: [] },
    states: [{ key: 'new', name: 'New', kind: 'initial', position: { x: 0, y: 0 }, waitsForSignal: false, color: null }],
    emitters: [],
    timers: [],
    bindings: [],
    invokers: [],
    access: { grants: [] },
    stateLocks: [],
    ...over,
  },
  transitions: {},
  samples: {},
});
const column = (extra: Wf = {}): unknown => ({ key: 'status', label: 'Status', type: 'status', statusWorkflow: 'handover', ...extra });
const model = (wf: Wf | null, opts: { columns?: unknown[] } = {}): PackageModel =>
  ({
    forms: {},
    inflows: {},
    roles: { hub: {}, desk: {}, gone: {} },
    tables: { handovers: { table: { key: 'handovers', module: 'ops', columns: opts.columns ?? [], views: {} } } },
    workflows: wf === null ? {} : { handover: bundle(wf) },
  }) as unknown as PackageModel;
const change = (op: Change['op'] = 'change'): Change => ({ op, id: 'workflow:handover', kind: 'workflow', key: 'handover' });
const why = (current: PackageModel, desired: PackageModel, op: Change['op'] = 'change'): string | undefined => workflowApplier.unsupported!(change(op), { current, desired });
const grant = (role: string, over: Wf = {}): unknown => ({ role, canStart: true, startCondition: null, canViewRuns: true, canDesign: false, canPublish: false, ...over });
const lock = (column = 'handovers.status', level = 'read'): unknown => ({ state: 'new', column, level });
const withStatus = { columns: [column()] };

describe('[platform] workflow applier: what an apply takes of a workflow beyond its graph', () => {
  it('takes a new binding whose status column the table file describes, and no binding at all', () => {
    expect(why(model(null), model({ bindings: [binding] }, withStatus), 'add')).toBeUndefined();
    expect(why(model(null), model({}), 'add')).toBeUndefined();
  });

  it('refuses a binding whose status column is not the one the table file describes', () => {
    expect(why(model(null), model({ bindings: [binding] }), 'add')).toBe('workflow_binding_column_mismatch');
    expect(why(model(null), model({ bindings: [binding] }, { columns: [column({ statusWorkflow: 'other' })] }), 'add')).toBe('workflow_binding_column_mismatch');
    expect(why(model(null), model({ bindings: [binding] }, { columns: [column({ type: 'text' })] }), 'add')).toBe('workflow_binding_column_mismatch');
  });

  it('refuses a new binding when the table holds a column under that key already', () => {
    expect(why(model({}, withStatus), model({ bindings: [binding] }, withStatus))).toBe('workflow_binding_column_exists');
  });

  it('refuses a rebind, a second binding and the removal of a binding', () => {
    const cur = model({ bindings: [binding] }, withStatus);
    expect(why(cur, model({ bindings: [{ ...binding, table: 'other' }] }, withStatus))).toBe('workflow_binding_rebind');
    expect(why(cur, model({ bindings: [{ ...binding, statusColumn: 'state' }] }, withStatus))).toBe('workflow_binding_rebind');
    expect(why(cur, model({ bindings: [binding, { ...binding, table: 'other' }] }, withStatus))).toBe('workflow_bindings_multiple');
    expect(why(cur, model({}, withStatus))).toBe('workflow_binding_remove');
    expect(why(cur, model({ bindings: [{ ...binding, startPolicy: 'on_create' }] }, withStatus))).toBeUndefined();
  });

  it('takes new, changed and removed grants and locks', () => {
    const cur = model({ bindings: [binding], access: { grants: [grant('hub')] }, stateLocks: [lock()] }, withStatus);
    expect(why(cur, model({ bindings: [binding], access: { grants: [grant('hub'), grant('desk')] }, stateLocks: [lock(), lock('handovers.reg', 'hidden')] }, withStatus))).toBeUndefined();
    expect(why(cur, model({ bindings: [binding], access: { grants: [grant('hub', { canStart: false })] }, stateLocks: [lock('handovers.status', 'hidden')] }, withStatus))).toBeUndefined();
    expect(why(cur, model({ bindings: [binding], access: { grants: [] }, stateLocks: [lock()] }, withStatus))).toBeUndefined();
    expect(why(cur, model({ bindings: [binding], access: { grants: [grant('hub')] }, stateLocks: [] }, withStatus))).toBeUndefined();
  });

  it('refuses a lock when the workflow has no binding, or one to another table (the lock names a column of the bound table)', () => {
    expect(why(model({}), model({ stateLocks: [lock()] }))).toBe('workflow_state_lock_unbound');
    expect(why(model(null), model({ bindings: [binding], stateLocks: [lock('other.status')] }, withStatus), 'add')).toBe('workflow_state_lock_unbound');
    expect(why(model(null), model({ bindings: [binding], stateLocks: [lock()] }, withStatus), 'add')).toBeUndefined();
  });

  const inv = (over: Record<string, unknown> = {}): unknown => ({ key: 'hook', kind: 'webhook', mode: 'start', config: {}, ...over });
  const transition = (key: string): unknown => ({ key, name: key, fromStateKey: 'new', toStateKey: 'new', formKey: null, inputSchema: null, isAutomatic: false, priority: 0, checks: [], preCalls: [], transforms: [], mappings: {}, allowedRoles: [], condition: null, requireAssignee: false, fourEyes: null, escalateAfterHours: null, escalationRoles: [], onPrecheckFailure: null, readAs: 'actor', commitEffects: [], systemOnly: false });
  const withInvokers = (invokers: unknown[], extra: Wf = {}): PackageModel => model({ invokers, ...extra });
  const withSamples = (samples: Record<string, unknown>, transitions: string[] = ['go']): PackageModel => {
    const m = model({});
    const b = m.workflows.handover as unknown as { samples: unknown; transitions: Record<string, unknown> };
    b.samples = samples;
    b.transitions = Object.fromEntries(transitions.map((t) => [t, transition(t)]));
    return m;
  };
  const sample = (over: Record<string, unknown> = {}): unknown => ({ key: 'happy-path', name: 'Happy path', transition: 'go', input: {}, actor: { roles: [], attributes: {} }, expected: {}, ...over });

  it('takes the invokers and samples of the files, and the removal of either', () => {
    expect(why(model({}), withInvokers([inv()]))).toBeUndefined();
    expect(why(withInvokers([inv()]), withInvokers([inv({ enabled: false })]))).toBeUndefined();
    expect(why(withInvokers([inv()]), model({}))).toBeUndefined();
    expect(why(model({}), withSamples({ 'happy-path': sample() }))).toBeUndefined();
    expect(why(withSamples({ 'happy-path': sample() }), model({}))).toBeUndefined();
  });

  it('refuses an invoker that cannot be made as the files say, by code', () => {
    expect(why(model({}), withInvokers([inv(), inv()]))).toBe('workflow_invoker_duplicate');
    expect(why(model({}), withInvokers([inv({ kind: 'manual', mode: 'signal', signalTransition: 'go', config: {} })], {}))).toBe('workflow_invoker_transition');
    expect(why(model({}), withInvokers([inv({ table: 'nowhere' })]))).toBe('workflow_invoker_table');
    const des = withInvokers([inv({ kind: 'manual', mode: 'signal', signalTransition: 'go', config: {} })]);
    (des.workflows.handover as unknown as { transitions: Record<string, unknown> }).transitions = { go: transition('go') };
    expect(why(model({}), des)).toBe('workflow_invoker_signal_path');
    expect(why(model({}), withInvokers([inv({ kind: 'inflow_event', mode: 'start', table: 'handovers', config: { syncId: 'crm_leads' } })]))).toBe('workflow_invoker_inflow_new');
    expect(why(withInvokers([inv({ inputMapping: { a: '$.payload.a' } })]), withInvokers([inv()]))).toBe('workflow_invoker_mapping_clear');
  });

  it('refuses a duplicate name and an unknown transition', () => {
    // a key that is not the name as a key is the stored key now, not a refusal
    expect(why(model({}), withSamples({ x: sample({ key: 'x' }) }))).toBeUndefined();
    expect(why(model({}), withSamples({ a: sample(), b: sample({ key: 'happy-path-2' }) }))).toBe('workflow_sample_duplicate');
    expect(why(model({}), withSamples({ 'happy-path': sample({ transition: 'nowhere' }) }))).toBe('workflow_sample_transition');
    expect(why(model({}), withSamples({ 'happy-path': sample({ expected: { toState: 'done' } }) }))).toBe('workflow_sample_invalid');
  });

  it('refuses a sample the export cannot write back as the file says, by code', () => {
    const one = (over: Record<string, unknown>): string | undefined => why(model({}), withSamples({ 'happy-path': sample(over) }));
    expect(one({ actor: { roles: [], attributes: { region: 'north' } } })).toBe('workflow_sample_actor_attributes');
    expect(one({ actor: { id: 'u1', roles: [], attributes: {} } })).toBe('workflow_sample_actor_id');
    expect(one({ input: { rider: 'rider.fictional@example.test' } })).toBe('workflow_sample_sensitive');
    expect(one({ input: { nested: [{ apiKey: 'x' }] } })).toBe('workflow_sample_secret_key');
    expect(one({ input: { seats: 3 }, expected: { committed: true } })).toBeUndefined();
  });

  it('still refuses a graph rename', () => {
    expect(workflowApplier.unsupported!({ ...change(), fields: [{ path: 'renames.states.a' }] } as unknown as Change, { current: model({}), desired: model({}) })).toBe('workflow_graph_rename');
  });

  it('still refuses removing and renaming a workflow', () => {
    expect(why(model({}), model(null), 'remove')).toBe('workflow_remove');
    expect(why(model({}), model({}), 'rename')).toBe('workflow_rename');
  });
});

describe('[platform] workflow parts: what differs from the workspace', () => {
  it('lists the new and changed grants and locks and names what the package drops', () => {
    const cur = model({ bindings: [binding], access: { grants: [grant('hub'), grant('gone')] }, stateLocks: [lock()] }, withStatus);
    const des = model({ bindings: [binding], access: { grants: [grant('hub', { canDesign: true }), grant('desk')] }, stateLocks: [lock(), lock('handovers.reg')] }, withStatus);
    const p = workflowParts(cur, des, 'handover');
    expect(p.grants.map((g) => g.role)).toEqual(['hub', 'desk']);
    expect(p.locks.map((l) => l.column)).toEqual(['handovers.reg']);
    expect(p).toMatchObject({ binding: false, removed: { binding: false, grants: true, locks: false }, removedGrants: ['gone'], removedLocks: [] });
  });

  it('a hand-written empty start list or null condition is no change of the binding, and asks no manage_tables', () => {
    const cur = model({ bindings: [binding] }, withStatus);
    const des = model({ bindings: [{ ...binding, startChecks: [], startEffects: [], startCondition: null }] }, withStatus);
    expect(workflowParts(cur, des, 'handover').binding).toBe(false);
    expect(workflowParts(des, cur, 'handover').binding).toBe(false);
    expect(requiredPermissions([change()], cur, des)).not.toContain('manage_tables');
  });

  it('a workflow that is new has everything to add', () => {
    const p = workflowParts(model(null), model({ bindings: [binding], access: { grants: [grant('hub')] }, stateLocks: [lock()] }, withStatus), 'handover');
    expect(p).toMatchObject({ binding: true });
    expect(p.grants).toHaveLength(1);
    expect(p.locks).toHaveLength(1);
  });
});

describe('[platform] workflow applier: rights and granting', () => {
  const ids = (cs: Change[], cur: PackageModel, des: PackageModel, key: boolean): unknown => {
    try {
      assertApplicable(cs, cur, des, { key });
      return null;
    } catch (e) {
      return e;
    }
  };
  const withGrant = model({ bindings: [binding], access: { grants: [grant('hub')] } }, withStatus);
  const withLock = model({ bindings: [binding], stateLocks: [lock()] }, withStatus);
  const bound = model({ bindings: [binding] }, withStatus);
  const bare = model({}, withStatus);

  it('refuses a grant of owner, admin or a role the package lacks, and a duplicate grant or lock', () => {
    const g = (...roles: string[]) => model({ bindings: [binding], access: { grants: roles.map((r) => grant(r)) } }, withStatus);
    expect(why(bound, g('admin'))).toBe('workflow_access_role');
    expect(why(bound, g('owner'))).toBe('workflow_access_role');
    expect(why(bound, g('nobody'))).toBe('workflow_access_role');
    expect(why(bound, g('hub', 'hub'))).toBe('workflow_access_duplicate');
    expect(why(bound, g('hub', 'desk'))).toBeUndefined();
    expect(why(bound, model({ bindings: [binding], stateLocks: [lock(), lock('handovers.status', 'hidden')] }, withStatus))).toBe('workflow_state_lock_duplicate');
  });

  it('asks manage_tables when the binding stays but its start checks call a function the apply publishes', () => {
    const calling = model({ bindings: [{ ...binding, startChecks: [{ key: 'c', label: 'c', message: 'm', severity: 'block', function: { functionId: 'fn_a', versionId: null, bindings: [] } }] }] }, withStatus);
    const fn: Change = { op: 'change', id: 'function:fn_a', kind: 'function', key: 'fn_a' };
    expect(requiredPermissions([change(), fn], calling, calling)).toContain('manage_tables');
    expect(requiredPermissions([change()], calling, calling)).not.toContain('manage_tables');
  });

  it('asks manage_tables for a binding and manage_access for grants and locks, on top of the workflow rights', () => {
    expect(requiredPermissions([change()], bare, bound)).toEqual(['design_workflows', 'manage_tables', 'publish_workflows']);
    expect(requiredPermissions([change()], bound, withGrant)).toEqual(['design_workflows', 'manage_access', 'publish_workflows']);
    expect(requiredPermissions([change()], bound, withLock)).toEqual(['design_workflows', 'manage_access', 'publish_workflows']);
    expect(requiredPermissions([change()], bound, bound)).toEqual(['design_workflows', 'publish_workflows']);
  });

  it('asks ledger_post for a binding whose start effects post to the ledger', () => {
    const posting = model({ bindings: [{ ...binding, startEffects: [{ kind: 'ledger_post', table: '' }] }] }, withStatus);
    expect(requiredPermissions([change()], bare, posting)).toContain('ledger_post');
  });

  it('refuses for a key a workflow that grants or locks (principal_cannot_grant), and takes a binding (the key acts as its creator)', () => {
    expect(ids([change()], bound, withGrant, true)).toMatchObject({ code: 'forbidden', details: { reason: 'principal_cannot_grant', changes: ['workflow:handover'] } });
    expect(ids([change()], bound, withLock, true)).toMatchObject({ code: 'forbidden', details: { reason: 'principal_cannot_grant' } });
    // a new or changed binding is no longer granting: the creator's rights (manage_tables) are asked as for a person
    expect(ids([change()], model({}), bound, true)).toBeNull();
    expect(ids([change()], bound, model({ bindings: [{ ...binding, startPolicy: 'on_create' }] }, withStatus), true)).toBeNull();
    expect(ids([change()], bound, model({ bindings: [binding], access: { grants: [] } }, withStatus), true)).toBeNull();
    expect(ids([change()], model({}), bound, false)).toBeNull();
    expect(ids([change()], bound, withGrant, false)).toBeNull();
    expect(requiredPermissions([change()], model({}), bound)).toContain('manage_tables');
  });
});

describe('[platform] workflow applier: the hub scope of a transition (SP-CB-06)', () => {
  const scope = { '==': [{ var: 'row.hub' }, { var: 'actor.attributes.hub' }] };
  const fullTransition = {
    key: 'go', name: 'Go', fromStateKey: null, toStateKey: 'new', formKey: null, inputSchema: null, isAutomatic: false, priority: 0, checks: [], preCalls: [], transforms: [], mappings: {},
    allowedRoles: [], condition: null, requireAssignee: false, fourEyes: null, escalateAfterHours: null, escalationRoles: [], onPrecheckFailure: null, readAs: 'actor', commitEffects: [], systemOnly: false,
  };
  const withT = (hubScope?: unknown): PackageModel => {
    const m = model({}) as unknown as { workflows: { handover: { transitions: Record<string, unknown> } } };
    m.workflows.handover.transitions = { go: { ...fullTransition, ...(hubScope === undefined ? {} : { hubScope }) } };
    return m as unknown as PackageModel;
  };

  it('sees a set or changed scope as a part, and an omitted one as a removal an apply does not make', () => {
    expect(workflowParts(withT(), withT(scope), 'handover').hub).toEqual(['go']);
    expect(workflowParts(withT(scope), withT({ '==': [{ var: 'row.hub' }, 'x'] }), 'handover').hub).toEqual(['go']);
    expect(workflowParts(withT(scope), withT(scope), 'handover').hub).toEqual([]);
    expect(workflowParts(withT(scope), withT(), 'handover').removed.hub).toBe(true);
    expect(workflowParts(withT(scope), withT(null), 'handover').removed.hub).toBe(true);
    expect(workflowParts(withT(), withT(), 'handover').removed.hub).toBe(false);
    const omitted = model({}) as unknown as { workflows: { handover: { transitions: Record<string, unknown> } } };
    omitted.workflows.handover.transitions = {};
    expect(workflowParts(withT(scope), omitted as unknown as PackageModel, 'handover').removed.hub).toBe(true);
    expect(why(withT(scope), omitted as unknown as PackageModel)).toBe('workflow_hub_scope_remove');
    expect(why(withT(scope), withT())).toBe('workflow_hub_scope_remove');
    expect(why(withT(), withT(scope))).toBeUndefined();
  });

  it('counts a set or changed scope as granting (an API key never applies it) and asks for manage_access', () => {
    const cs = [change()];
    expect(() => assertApplicable(cs, withT(), withT(scope), { key: true })).toThrow();
    expect(() => assertApplicable(cs, withT(scope), withT(scope), { key: true })).not.toThrow();
    expect(requiredPermissions(cs, withT(), withT(scope))).toContain('manage_access');
    expect(requiredPermissions(cs, withT(scope), withT(scope))).not.toContain('manage_access');
  });
});
