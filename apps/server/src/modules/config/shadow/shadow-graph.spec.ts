import type { PackageModel } from '@wb/config-format';
import { rowsToDoc, toEmitterDTO, toStateDTO, toTimerDTO, toTransitionDTO, toVersionDTO, type ExportSource, type GraphRows } from '../../engine/engine.service';
import { shadowSnapshot, type ShadowLookups } from './shadow-graph';

const base = { workspace_id: 'ws', version_id: 'v1', created_at: new Date(0) };
const rows = (): GraphRows => ({
  version: {
    ...base, id: 'v1', workflow_id: 'w1', version: 3, status: 'published', published_at: new Date(0), published_by: 'u1',
    input_schema: {}, run_variables_schema: {}, start_form_id: 'f1', start_form_version_id: 'fv1', start_checks: [], start_effects: [],
  },
  states: [
    { ...base, id: 's1', key: 'start', name: 'Start', kind: 'initial', position: { x: 1, y: 2 }, waits_for_signal: false, color: null, assignee_rule: null },
    { ...base, id: 's2', key: 'done', name: 'Done', kind: 'final', position: { x: 5, y: 2 }, waits_for_signal: false, color: null, assignee_rule: null },
  ],
  transitions: [
    {
      ...base, id: 't1', key: 'finish', name: 'Finish', from_state_id: 's1', to_state_id: 's2', form_id: 'f1', form_version_id: 'fv1',
      input_schema: null, is_automatic: false, priority: 0, checks: [], pre_calls: [], transforms: [], mappings: {}, allowed_roles: ['hr'],
      condition: null, hub_scope: null, require_assignee: false, four_eyes: null, escalate_after_hours: null, escalation_roles: [], on_precheck_failure: null,
      read_as: 'actor', commit_effects: [{ key: 'ef', kind: 'create_row', table: 'tb1', values: { note: 'hi' } }], system_only: false, bulk_capable: false, optional: false,
    },
  ],
  emitters: [
    { ...base, id: 'e1', emit_on: 'state_enter', state_id: 's2', transition_id: null, target: 'webhook', config: { url: 'https://hooks.example.test/notify' }, condition: null,
      payload_mapping: null, retry: null, on_failure: null, write_back: null, transform: null, enabled: true, position: 0 },
  ],
  timers: [{ ...base, id: 'tm1', state_id: 's1', key: 'nudge', after_minutes: 60, business_hours: false, action: 'notify', transition_key: null, roles: ['hr'], channel: 'in_app' }],
});

const lookups = (over: Partial<ShadowLookups> = {}): ShadowLookups => ({
  formIds: new Map([['leave_form', 'f1']]),
  functions: new Map([['fn_key', 'fn1']]),
  tables: new Map([['leave_tbl', 'tb1']]),
  ...over,
});

/** The package model of the published graph: the export document read back as the files hold it (states carry no assignee rule). */
const modelOf = (r: GraphRows, mutate: (doc: Record<string, any>) => void = () => undefined): PackageModel => {
  const src: ExportSource = {
    workflow: { key: 'leave', name: 'Leave', description: null, correlation_path: null },
    rows: r,
    formKeys: new Map([['f1', 'leave_form']]),
    functionKeys: new Map([['fn1', 'fn_key']]),
    tableKeys: new Map([['tb1', 'leave_tbl']]),
  };
  const doc = rowsToDoc(src) as Record<string, any>;
  doc.states = doc.states.map(({ assigneeRule: _a, ...s }: Record<string, unknown>) => s);
  mutate(doc);
  const { transitions, ...rest } = doc;
  return {
    forms: {},
    roles: {},
    tables: {},
    workflows: { leave: { workflow: { ...rest, bindings: [], invokers: [], access: { grants: [] }, stateLocks: [] }, transitions: Object.fromEntries((transitions as { key: string }[]).map((t) => [t.key, t])), samples: {} } },
  } as unknown as PackageModel;
};

/** What the engine loads for a published version (`GraphRepo.load` without the database). */
const publishedSnapshot = (r: GraphRows) => {
  const stateKeys = new Map(r.states.map((s) => [s.id, s.key]));
  const transitionKeys = new Map(r.transitions.map((t) => [t.id, t.key]));
  return {
    version: toVersionDTO(r.version),
    states: r.states.map((s) => toStateDTO(s)),
    transitions: r.transitions.map((t) => toTransitionDTO(t, (id) => (id ? (stateKeys.get(id) ?? '') : ''))),
    emitters: r.emitters.map((e) => toEmitterDTO(e, stateKeys, transitionKeys)),
    timers: r.timers.map(toTimerDTO),
  };
};

/** Drop what a package cannot say: ids, version numbers, publish stamps, pins. */
const comparable = (g: { version: any; states: any[]; transitions: any[]; emitters: any[]; timers: any[] }) => ({
  version: { inputSchema: g.version.inputSchema, runVariablesSchema: g.version.runVariablesSchema, startChecks: g.version.startChecks, startEffects: g.version.startEffects, startFormId: g.version.startFormId },
  states: g.states.map(({ id: _i, versionId: _v, signalUrl: _u, ...s }) => s),
  transitions: g.transitions.map(({ id: _i, versionId: _v, formVersionId: _f, ...t }) => t),
  emitters: g.emitters.map(({ id: _i, versionId: _v, ...e }) => e),
  timers: g.timers.map(({ id: _i, versionId: _v, stateId: _s, ...t }) => t),
});

describe('[platform] config shadow: the graph a package would publish', () => {
  it('shadowSnapshot of an unchanged workflow equals the published GraphSnapshot', () => {
    const shadow = shadowSnapshot(modelOf(rows()), 'leave', lookups());
    expect(shadow).toBeDefined();
    expect(comparable(shadow!.version)).toEqual(comparable(publishedSnapshot(rows())));
  });

  it('shows a changed transition, and leaves the published rows alone', () => {
    const before = JSON.stringify(rows());
    const shadow = shadowSnapshot(modelOf(rows(), (d) => { d.transitions[0].allowedRoles = ['hr', 'desk']; }), 'leave', lookups());
    expect(shadow!.version.transitions[0]!.allowedRoles).toEqual(['hr', 'desk']);
    expect(shadow!.transitions.get('finish')!.allowed_roles).toEqual(['hr', 'desk']);
    expect(JSON.stringify(rows())).toBe(before);
  });

  it('shows a new state and a transition into it by key', () => {
    const shadow = shadowSnapshot(
      modelOf(rows(), (d) => {
        d.states.push({ key: 'review', name: 'Review', kind: 'normal', position: { x: 3, y: 2 }, waitsForSignal: false, color: null });
        d.transitions.push({ ...d.transitions[0], key: 'send', name: 'Send', toStateKey: 'review', formKey: null });
      }),
      'leave',
      lookups(),
    );
    expect(shadow!.version.states.map((s) => s.key)).toEqual(['start', 'done', 'review']);
    const send = shadow!.version.transitions.find((t) => t.key === 'send')!;
    expect(send).toMatchObject({ fromStateKey: 'start', toStateKey: 'review', formId: null });
    expect(shadow!.transitions.get('send')!.to_state_id).toBe('s:review');
  });

  it('gives a function and a form that this apply creates the ids the caller reserved for them', () => {
    const shadow = shadowSnapshot(
      modelOf(rows(), (d) => {
        d.transitions[0].formKey = 'new_form';
        d.transitions[0].checks = [{ key: 'c', label: 'C', function: { functionId: 'new_fn', versionId: null, bindings: [] }, message: 'm', severity: 'block' }];
      }),
      'leave',
      lookups({ formIds: new Map([['new_form', 'form-reserved']]), functions: new Map([['new_fn', 'fn-reserved']]) }),
    );
    const t = shadow!.version.transitions[0]!;
    expect(t.formId).toBe('form-reserved');
    expect((t.checks[0] as { function?: { functionId: string } }).function?.functionId).toBe('fn-reserved');
  });

  it('points a reference nobody resolved at the id no row has, instead of at the key', () => {
    const shadow = shadowSnapshot(
      modelOf(rows(), (d) => { d.transitions[0].commitEffects = [{ key: 'ef', kind: 'create_row', table: 'unknown_tbl', values: {} }]; }),
      'leave',
      lookups(),
    );
    expect((shadow!.version.transitions[0]!.commitEffects[0] as { table: string }).table).toBe('00000000-0000-0000-0000-000000000000');
  });

  it('is undefined for a workflow the package does not hold, and for files that do not fit the document', () => {
    expect(shadowSnapshot(modelOf(rows()), 'other', lookups())).toBeUndefined();
    expect(shadowSnapshot(modelOf(rows(), (d) => { d.transitions[0].priority = 'high'; }), 'leave', lookups())).toBeUndefined();
  });
});
