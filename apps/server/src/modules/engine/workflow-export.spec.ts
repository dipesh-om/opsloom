import { PlatformError } from '../../common/errors';
import { docToRows, importReport, refIdsOf, rowsToDoc, sensitiveIn, UNRESOLVED_ID, WorkflowExportDocSchema, type ExportSource, type WorkflowExtras } from './workflow-export';

const base = { workspace_id: 'ws', version_id: 'v1', created_at: new Date() };
const src = (): ExportSource => ({
  workflow: { key: 'leave', name: 'Leave', description: null, correlation_path: null },
  formKeys: new Map([['f1', 'leave_form']]),
  functionKeys: new Map([['fn1', 'fn_key']]),
  tableKeys: new Map([['tb1', 'leave_tbl']]),
  rows: {
    version: {
      ...base, id: 'v1', workflow_id: 'w1', version: 3, status: 'published', published_at: new Date(), published_by: 'u1',
      input_schema: {}, run_variables_schema: {}, start_form_id: 'f1', start_form_version_id: 'fv1',
      start_checks: [{ key: 'c', label: 'C', function: { functionId: 'fn1', versionId: 'pinned9', bindings: [] }, message: 'm', severity: 'block' }], start_effects: [],
    },
    states: [
      { ...base, id: 's1', key: 'start', name: 'Start', kind: 'initial', position: { x: 1, y: 2 }, waits_for_signal: false, color: null, assignee_rule: null },
      { ...base, id: 's2', key: 'done', name: 'Done', kind: 'final', position: null, waits_for_signal: false, color: null, assignee_rule: null },
    ],
    transitions: [
      {
        ...base, id: 't1', key: 'finish', name: 'Finish', from_state_id: 's1', to_state_id: 's2', form_id: 'f1', form_version_id: 'fv1',
        input_schema: null, is_automatic: false, priority: 0, checks: [], pre_calls: [], transforms: [], mappings: {}, allowed_roles: ['hr'],
        condition: null, hub_scope: null, require_assignee: false, four_eyes: null, escalate_after_hours: null, escalation_roles: [], on_precheck_failure: null,
        read_as: 'actor', commit_effects: [{ key: 'ef', kind: 'create_row', table: 'tb1', values: { note: 'hi', apiKey: 'k-1' } }], system_only: false, bulk_capable: false, optional: false,
      },
    ],
    emitters: [
      { ...base, id: 'e1', emit_on: 'state_enter', state_id: 's2', transition_id: null, target: 'webhook', config: { url: 'https://hooks.example.test/services/T0/B0/XXXXXXXXXXXXXXXXXXXXXXXX', apiKey: 'sk-live', headers: [{ name: 'Authorization', value: 'Bearer zzz' }], accessKey: 'ak' }, condition: null,
        payload_mapping: null, retry: null, on_failure: null, write_back: null, transform: null, enabled: true, position: 0 },
    ],
    timers: [{ ...base, id: 'tm2', state_id: 's1', key: 'escalate:finish', after_minutes: 60, business_hours: false, action: 'escalate', transition_key: 'finish', roles: [], channel: 'in_app' }, { ...base, id: 'tm1', state_id: 's1', key: 'nudge', after_minutes: 60, business_hours: false, action: 'notify', transition_key: null, roles: ['hr'], channel: 'in_app' }],
  },
});

describe('[engine] workflow export', () => {
  test('doc is keyed: no ids, no workspace, form by key, secrets masked, validates against the schema', () => {
    const doc = rowsToDoc(src());
    expect(WorkflowExportDocSchema.parse(doc)).toEqual(doc);
    expect(doc).toMatchObject({ format: 'wb.workflow', formatVersion: 1, workflow: { key: 'leave' } });
    expect(doc.transitions[0]).toMatchObject({ key: 'finish', fromStateKey: 'start', toStateKey: 'done', formKey: 'leave_form' });
    expect(doc.emitters[0]).toMatchObject({ stateKey: 'done', transitionKey: null });
    expect(doc.version.startChecks[0]?.function?.versionId).toBeNull();
    expect(doc.timers.map((t) => t.key)).toEqual(['nudge']);
    expect(doc.emitters[0]?.config).toEqual({ url: 'https://hooks.example.test/services/T0/B0/•••', apiKey: '•••', headers: [{ name: 'Authorization', value: '•••' }], accessKey: '•••' });
    // function and table refs hold KEYS; the pin is gone
    expect(doc.version.startChecks[0]?.function?.functionId).toBe('fn_key');
    expect(doc.transitions[0]?.commitEffects[0]).toMatchObject({ table: 'leave_tbl', values: { note: 'hi', apiKey: '•••' } });
    const text = JSON.stringify(doc);
    for (const leak of ['"id"', 'workspace', 'ws"', 'fv1', 'sk-live', 'published', 'pinned9', 'fn1', 'tb1', 'Bearer', '"ak"', 'k-1', 'XXXXXXXX']) expect(text).not.toContain(leak);
  });

  test('round trip: docToRows restores graph rows by key, form ids resolved by key, unknown form → null', () => {
    const doc = rowsToDoc(src());
    const back = docToRows(doc, new Map([['leave_form', 'F9']]));
    expect(back.states.map((s) => s.key)).toEqual(['start', 'done']);
    const t = back.transitions[0]!;
    expect(back.states.find((s) => s.id === t.from_state_id)?.key).toBe('start');
    expect(back.states.find((s) => s.id === t.to_state_id)?.key).toBe('done');
    expect(t.form_id).toBe('F9');
    expect(back.version.start_form_id).toBe('F9');
    expect(back.emitters[0]?.state_id).toBe(back.states[1]?.id);
    expect(back.timers[0]?.state_id).toBe(back.states[0]?.id);
    expect(docToRows(doc, new Map()).transitions[0]?.form_id).toBeNull();
    // the masked secret did not travel: the imported emitter is off until it is filled in
    expect(back.emitters[0]?.enabled).toBe(false);
  });

  test('bulkCapable round trips: export, schema parse, import (a missing field reads as false)', () => {
    const on = src();
    on.rows.transitions[0]!.bulk_capable = true;
    const doc = rowsToDoc(on);
    expect(doc.transitions[0]?.bulkCapable).toBe(true);
    const parsed = WorkflowExportDocSchema.parse(JSON.parse(JSON.stringify(doc)));
    expect(docToRows(parsed, new Map([['leave_form', 'F9']])).transitions[0]?.bulk_capable).toBe(true);
    expect(rowsToDoc(src()).transitions[0]?.bulkCapable).toBe(false);
    const { bulkCapable: _dropped, ...older } = doc.transitions[0]!;
    const withoutField = { ...doc, transitions: [older] };
    expect(docToRows(WorkflowExportDocSchema.parse(withoutField), new Map()).transitions[0]?.bulk_capable).toBe(false);
  });

  test('optional round trips: export, schema parse, import (a missing field reads as false)', () => {
    const on = src();
    on.rows.transitions[0]!.optional = true;
    const doc = rowsToDoc(on);
    expect(doc.transitions[0]?.optional).toBe(true);
    const parsed = WorkflowExportDocSchema.parse(JSON.parse(JSON.stringify(doc)));
    expect(docToRows(parsed, new Map([['leave_form', 'F9']])).transitions[0]?.optional).toBe(true);
    expect(rowsToDoc(src()).transitions[0]?.optional).toBe(false);
    const { optional: _dropped, ...older } = doc.transitions[0]!;
    const withoutField = { ...doc, transitions: [older] };
    expect(docToRows(WorkflowExportDocSchema.parse(withoutField), new Map()).transitions[0]?.optional).toBe(false);
  });

  test('import resolves function / table keys; an unknown one points at the nil id and is reported; masked paths and foreign ids are listed', () => {
    const doc = rowsToDoc(src());
    const lookups = { functions: new Map([['fn_key', 'FN9']]), tables: new Map() };
    const rows = docToRows(doc, new Map(), lookups);
    expect(JSON.stringify(rows.version.start_checks)).toContain('"functionId":"FN9"');
    expect((rows.transitions[0]?.commit_effects as unknown as { table: string }[])[0]?.table).toBe(UNRESOLVED_ID);
    const rep = importReport(doc, lookups);
    expect(rep.unresolved).toEqual(["table 'leave_tbl'"]);
    expect(rep.maskedPaths).toEqual(expect.arrayContaining(['emitters.0.config.apiKey', 'transitions.0.commitEffects.0.values.apiKey']));
    const withId = { ...doc, emitters: [{ ...doc.emitters[0]!, config: { target: '0190a1b2-aaaa-7bbb-8ccc-0123456789ab' } }] };
    expect(importReport(withId, lookups).foreignIds).toEqual(['emitters.0.0.target']);
  });

  describe('a for_each effect', () => {
    const loop = (inner: Record<string, unknown>) => ({ key: 'each', kind: 'for_each', table: '', over: 'transforms.plan.items', as: 'item', max: 50, onItemFailure: 'skip', effect: inner });
    const fire = { key: 'flag', kind: 'fire_transition', table: 'tb1', target: { id: '{{item.id}}' }, transitionKey: 'flag', input: { note: '{{item.note}}', apiKey: 'k-2' } };
    const withEffects = (effects: unknown[]): ExportSource => {
      const s0 = src();
      return { ...s0, rows: { ...s0.rows, transitions: [{ ...s0.rows.transitions[0]!, commit_effects: effects as never }] } };
    };
    const lookups = { functions: new Map([['fn_key', 'FN9']]), tables: new Map([['leave_tbl', 'T1']]) };

    test('export writes the table of the inner effect as a key and masks its secret-named input; import maps it back to an id, unchanged otherwise', () => {
      const doc = rowsToDoc(withEffects([loop(fire)]));
      const e = doc.transitions[0]!.commitEffects[0]!;
      expect(e).toMatchObject({ kind: 'for_each', table: '', over: 'transforms.plan.items', max: 50, onItemFailure: 'skip', effect: { table: 'leave_tbl', target: { id: '{{item.id}}' }, transitionKey: 'flag' } });
      expect(e.effect?.input).toEqual({ note: '{{item.note}}', apiKey: '•••' });
      const back = docToRows(doc, new Map(), lookups).transitions[0]!.commit_effects as unknown as { effect: Record<string, unknown> }[];
      expect(back[0]!.effect).toMatchObject({ table: 'T1', target: { id: '{{item.id}}' }, transitionKey: 'flag' });
    });

    test('[engine] a fired input is masked as a bag, top level and inner; a template stays', () => {
      const input = { key: 'x', accessKey: 'y', dsn: 'z', amount: '{{item.a}}' };
      const top = { key: 'go', kind: 'fire_transition', table: 'tb1', target: { id: '{{row.id}}' }, transitionKey: 'flag', input };
      const doc = rowsToDoc(withEffects([top, loop({ ...top, key: 'flag' })]));
      const [own, each] = doc.transitions[0]!.commitEffects;
      const masked = { key: '•••', accessKey: '•••', dsn: '•••', amount: '{{item.a}}' };
      expect(own!.input).toEqual(masked);
      expect(each!.effect?.input).toEqual(masked);
    });

    test('the table of the inner effect is listed for lookup, reported when unresolved, and its create_row values are masked as a bag', () => {
      const rows = withEffects([loop({ key: 'add', kind: 'create_row', table: 'tb1', values: { fee: '{{item.fee}}', apiKey: 'k-3' } })]).rows;
      expect(refIdsOf(rows).tables).toContain('tb1');
      const doc = rowsToDoc(withEffects([loop({ key: 'add', kind: 'create_row', table: 'tb1', values: { fee: '{{item.fee}}', apiKey: 'k-3' } })]));
      expect(doc.transitions[0]!.commitEffects[0]!.effect?.values).toEqual({ fee: '{{item.fee}}', apiKey: '•••' });
      expect(importReport(doc, { functions: new Map(), tables: new Map() }).unresolved).toContain("table 'leave_tbl'");
      expect(docToRows(doc, new Map(), { functions: new Map(), tables: new Map() }).transitions[0]!.commit_effects).toEqual(expect.arrayContaining([expect.objectContaining({ effect: expect.objectContaining({ table: UNRESOLVED_ID }) })]));
    });
  });

  describe('the table of a function binding is a key', () => {
    const lookupRef = (table: string) => ({ functionId: 'fn1', versionId: null, bindings: [{ name: 'fee', kind: 'lookup', table }] });
    const withBinding = (table: string, effects: unknown[] = []): ExportSource => {
      const s0 = src();
      return { ...s0, rows: { ...s0.rows, transitions: [{ ...s0.rows.transitions[0]!, checks: [{ key: 'c', label: 'C', function: lookupRef(table), message: 'm', severity: 'block' }] as never, commit_effects: effects as never }] } };
    };
    const tableOf = (v: unknown): string => (v as { function: { bindings: { table: string }[] } }[])[0]!.function.bindings[0]!.table;

    test('import keeps it as a key (the runtime looks it up by key); only the table of an effect becomes an id', () => {
      const doc = rowsToDoc(withBinding('tb1', [{ key: 'ef', kind: 'create_row', table: 'tb1', values: {} }]));
      expect(tableOf(doc.transitions[0]!.checks)).toBe('leave_tbl');
      const rows = docToRows(doc, new Map(), { functions: new Map([['fn_key', 'FN9']]), tables: new Map([['leave_tbl', 'T1']]) });
      expect(tableOf(rows.transitions[0]!.checks)).toBe('leave_tbl');
      expect((rows.transitions[0]!.commit_effects as unknown as { table: string }[])[0]!.table).toBe('T1');
      // a key the workspace lacks stays a key too, and is reported (publish names it)
      const lone = docToRows(doc, new Map(), { functions: new Map([['fn_key', 'FN9']]), tables: new Map() });
      expect(tableOf(lone.transitions[0]!.checks)).toBe('leave_tbl');
      expect(importReport(doc, { functions: new Map([['fn_key', 'FN9']]), tables: new Map() }).unresolved).toContain("table 'leave_tbl'");
    });

    test('export writes a key as it is, a legacy id as its key, and an id nothing holds as an empty string', () => {
      expect(tableOf(rowsToDoc(withBinding('leave_tbl')).transitions[0]!.checks)).toBe('leave_tbl');
      expect(tableOf(rowsToDoc(withBinding('tb1')).transitions[0]!.checks)).toBe('leave_tbl');
      expect(tableOf(rowsToDoc(withBinding('0190a1b2-aaaa-7bbb-8ccc-0123456789ab')).transitions[0]!.checks)).toBe('');
    });

    test('an exported builder workflow imports to rows that hold the table KEY (not an id), and exports as the same key', () => {
      const doc = rowsToDoc(withBinding('leave_tbl'));
      const rows = docToRows(doc, new Map(), { functions: new Map([['fn_key', 'FN9']]), tables: new Map([['leave_tbl', 'T1']]) });
      // the middle rows hold the key (before the fix an import turned it into the id of the table)
      expect(tableOf(rows.transitions[0]!.checks)).toBe('leave_tbl');
      const again = rowsToDoc({ ...src(), rows: { ...rows, version: { ...rows.version, start_form_id: null }, transitions: rows.transitions }, functionKeys: new Map([['FN9', 'fn_key']]), tableKeys: new Map([['T1', 'leave_tbl']]) });
      expect(tableOf(again.transitions[0]!.checks)).toBe('leave_tbl');
    });
  });

  test('import reports the forms and role keys that are dropped here (known sets given); without them nothing is claimed', () => {
    const doc = rowsToDoc(src());
    const lookups = { functions: new Map([['fn_key', 'FN9'], ['x', 'y']]), tables: new Map([['leave_tbl', 'T1']]) };
    expect(importReport(doc, lookups).dropped).toEqual([]);
    const rep = importReport(doc, lookups, { forms: new Set(), roles: new Set(['other']) });
    expect(rep.dropped).toEqual(["form 'leave_form'", "role 'hr'"]);
    expect(importReport(doc, lookups, { forms: new Set(['leave_form']), roles: new Set(['hr']) }).dropped).toEqual([]);
  });

  test('schema rejects a fireTransition or timer transition that the document does not have', () => {
    const doc = rowsToDoc(src());
    const bad = (patch: Record<string, unknown>) => WorkflowExportDocSchema.safeParse({ ...doc, ...patch }).success;
    expect(bad({ transitions: [{ ...doc.transitions[0]!, onPrecheckFailure: { fireTransition: 'ghost' } }] })).toBe(false);
    expect(bad({ emitters: [{ ...doc.emitters[0]!, onFailure: { fireTransition: 'ghost' } }] })).toBe(false);
    expect(bad({ timers: [{ ...doc.timers[0]!, transitionKey: 'ghost' }] })).toBe(false);
  });

  test('schema caps item counts and nesting depth', () => {
    const doc = rowsToDoc(src());
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ ...doc.states[1]!, key: `s${i}` }));
    expect(WorkflowExportDocSchema.safeParse({ ...doc, states: [doc.states[0], ...many(300)] }).success).toBe(false);
    expect(WorkflowExportDocSchema.safeParse({ ...doc, emitters: Array.from({ length: 250 }, (_, i) => ({ ...doc.emitters[0]!, key: `e${i}` })) }).success).toBe(false);
    let deep: unknown = 'x';
    for (let i = 0; i < 40; i++) deep = { a: deep };
    const r = WorkflowExportDocSchema.safeParse({ ...doc, emitters: [{ ...doc.emitters[0]!, config: deep }] });
    expect(r.success).toBe(false);
    // a deeply nested type schema is allowed (it is exported raw), a pathological one is not
    let schema: unknown = { type: 'string' };
    for (let i = 0; i < 15; i++) schema = { type: 'object', properties: { a: schema } };
    expect(WorkflowExportDocSchema.safeParse({ ...doc, version: { ...doc.version, inputSchema: schema } }).success).toBe(true);
    let ok: unknown = 'x';
    for (let i = 0; i < 8; i++) ok = { a: ok };
    expect(WorkflowExportDocSchema.safeParse({ ...doc, emitters: [{ ...doc.emitters[0]!, config: ok }] }).success).toBe(true);
  });

  test('schema rejects values the DB or the edit routes would reject', () => {
    const doc = rowsToDoc(src());
    const bad = (patch: Record<string, unknown>) => WorkflowExportDocSchema.safeParse({ ...doc, ...patch }).success;
    expect(bad({ states: [{ ...doc.states[0]!, kind: 'bogus' }, doc.states[1]] })).toBe(false);
    expect(bad({ states: [doc.states[0], { ...doc.states[1]!, kind: 'initial' }] })).toBe(false);
    expect(bad({ transitions: [{ ...doc.transitions[0]!, readAs: 'x' }] })).toBe(false);
    expect(bad({ transitions: [{ ...doc.transitions[0]!, checks: {} }] })).toBe(false);
    expect(bad({ transitions: [{ ...doc.transitions[0]!, transforms: [1] }] })).toBe(false);
    expect(bad({ transitions: [{ ...doc.transitions[0]!, priority: -1 }] })).toBe(false);
    expect(bad({ transitions: [{ ...doc.transitions[0]!, commitEffects: Array(11).fill({ key: 'k', kind: 'create_row', table: 't' }) }] })).toBe(false);
    expect(bad({ emitters: [{ ...doc.emitters[0]!, emitOn: 'enter' }] })).toBe(false);
    expect(bad({ emitters: [{ ...doc.emitters[0]!, target: 'bogus' }] })).toBe(false);
    expect(bad({ timers: [{ ...doc.timers[0]!, action: 'bogus' }] })).toBe(false);
    expect(bad({ timers: [{ ...doc.timers[0]!, afterMinutes: 0 }] })).toBe(false);
    expect(bad({ timers: [{ ...doc.timers[0]!, key: 'escalate:x' }] })).toBe(false);
    expect(bad({ version: { ...doc.version, startChecks: {} } })).toBe(false);
  });

  test('schema rejects a wrong format, a newer formatVersion and dangling keys', () => {
    const doc = rowsToDoc(src());
    expect(WorkflowExportDocSchema.safeParse({ ...doc, format: 'x' }).success).toBe(false);
    expect(WorkflowExportDocSchema.safeParse({ ...doc, formatVersion: 3 }).success).toBe(false);
    const dangling = { ...doc, transitions: [{ ...doc.transitions[0]!, toStateKey: 'nope' }] };
    expect(WorkflowExportDocSchema.safeParse(dangling).success).toBe(false);
  });
});

/** A v1 document as an older server wrote it (literal, so a change to `rowsToDoc` cannot hide a break). */
const V1_DOC = {
  format: 'wb.workflow',
  formatVersion: 1,
  workflow: { key: 'leave', name: 'Leave', description: null, correlationPath: null },
  version: { inputSchema: {}, runVariablesSchema: {}, startFormKey: null, startChecks: [], startEffects: [] },
  states: [
    { key: 'start', name: 'Start', kind: 'initial', position: null, waitsForSignal: false, color: null, assigneeRule: null },
    { key: 'done', name: 'Done', kind: 'final', position: null, waitsForSignal: false, color: null, assigneeRule: null },
  ],
  transitions: [
    {
      key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done', formKey: null, inputSchema: null, isAutomatic: false, priority: 0,
      checks: [], preCalls: [], transforms: [], mappings: {}, allowedRoles: ['hr'], condition: null, requireAssignee: false, fourEyes: null,
      escalateAfterHours: null, escalationRoles: [], onPrecheckFailure: null, readAs: 'actor', commitEffects: [], systemOnly: false, bulkCapable: false, optional: false, hubScope: null,
    },
  ],
  emitters: [],
  timers: [],
};

const extras = (): WorkflowExtras => ({
  invokers: [
    { key: 'nightly', kind: 'schedule', mode: 'start', config: { cron: '0 6 * * *', payload: { note: 'hi' } }, inputMapping: null, signalTransitionKey: null, tableKey: null, enabled: true },
    { key: 'intake', kind: 'webhook', mode: 'signal', config: { correlationPath: 'ref' }, inputMapping: { ref: '$.input.ref' }, signalTransitionKey: 'finish', tableKey: 'leave_tbl', enabled: false },
  ],
  binding: { table: 'leave_tbl', statusColumn: 'status' },
  access: [{ role: 'hr', actions: ['design', 'start'] }],
  transitionAccess: [{ transition: 'finish', allowedRoles: ['hr'], condition: null, requireAssignee: false, fourEyes: null, escalateAfterHours: null, escalationRoles: [] }],
  stateLocks: [{ state: 'done', column: 'amount', level: 'read' }],
  samples: [{ name: 'happy path', transitionKey: 'finish', input: { note: 'ok' }, actor: { roles: ['hr'] }, rowSnapshot: { amount: 5 }, expected: { committed: true } }],
});

describe('[workflows] wb.workflow formatVersion 2', () => {
  test('v1 documents still parse and import unchanged', () => {
    const doc = WorkflowExportDocSchema.parse(V1_DOC);
    expect(doc.formatVersion).toBe(1);
    expect(doc).toEqual(V1_DOC);
    const rows = docToRows(doc, new Map());
    expect(rows.states.map((s) => s.key)).toEqual(['start', 'done']);
    expect(rows.transitions[0]?.allowed_roles).toEqual(['hr']);
    // without extras the exporter still writes exactly the v1 document
    const out = rowsToDoc(src());
    expect(out.formatVersion).toBe(1);
    expect('invokers' in out).toBe(false);
    expect('samples' in out).toBe(false);
    // a v1 document may not carry v2 fields
    expect(WorkflowExportDocSchema.safeParse({ ...V1_DOC, invokers: [] }).success).toBe(false);
  });

  test('v2 round trip: rowsToDoc with extras then schema parse keeps invokers, binding, access, locks, samples', () => {
    const e = extras();
    const doc = rowsToDoc({ ...src(), extras: e, sampleColumns: ['amount'] });
    expect(doc.formatVersion).toBe(2);
    const back = WorkflowExportDocSchema.parse(JSON.parse(JSON.stringify(doc)));
    expect(back).toEqual(doc);
    expect(back).toMatchObject({ invokers: e.invokers, binding: e.binding, access: e.access, transitionAccess: e.transitionAccess, stateLocks: e.stateLocks, samples: e.samples });
    // a binding of null (the workflow is bound to no table) is kept as null
    expect(rowsToDoc({ ...src(), extras: { binding: null } }).binding).toBeNull();
    // import of the extras is out of scope: the rows are the v1 rows
    expect(docToRows(back, new Map()).states.map((s) => s.key)).toEqual(['start', 'done']);
  });

  test('v2 invoker config never contains a webhook secret or secret_hash', () => {
    const dirty: WorkflowExtras = {
      invokers: [
        { key: 'intake', kind: 'webhook', mode: 'start', config: { secret: 's-1', secret_hash: '$2a$10$abc', secretHash: 'h', hasSecret: true, inputSchema: { type: 'object', secret: 'deep-1' }, nested: [{ webhookSecret: 'w-1', ok: 1 }] }, inputMapping: null, signalTransitionKey: null, tableKey: null, enabled: true },
        { key: 'nightly', kind: 'schedule', mode: 'start', config: { cron: '0 6 * * *', payload: { apiKey: 'k-9', note: 'hi', headers: [{ name: 'Authorization', value: 'Bearer zzz' }], callback: 'https://hooks.example.test/a?token=abc12345' } }, inputMapping: null, signalTransitionKey: null, tableKey: null, enabled: true },
      ],
    };
    const doc = rowsToDoc({ ...src(), extras: dirty });
    const text = JSON.stringify(doc.invokers);
    for (const leak of ['s-1', '$2a$10$abc', 'secret_hash', 'secretHash', 'hasSecret', 'deep-1', 'w-1', 'k-9', 'Bearer', 'abc12345']) expect(text).not.toContain(leak);
    expect(doc.invokers?.[0]?.config).toEqual({ inputSchema: { type: 'object' }, nested: [{ ok: 1 }] });
    expect(doc.invokers?.[1]?.config).toMatchObject({ cron: '0 6 * * *', payload: { apiKey: '•••', note: 'hi' } });
    expect(WorkflowExportDocSchema.safeParse(doc).success).toBe(true);
  });

  test('sample row snapshots are masked with maskDeep', () => {
    const e: WorkflowExtras = {
      samples: [{ name: 's', transitionKey: 'finish', input: { apiKey: 'k-1', note: 'hi' }, actor: { roles: [] },
        rowSnapshot: { amount: 5, accessKey: 'ak-1', link: 'https://files.example.test/a?token=abc12345', headers: [{ name: 'Authorization', value: 'Bearer zzz' }] }, expected: {} }],
    };
    const s = rowsToDoc({ ...src(), extras: e, sampleColumns: ['amount', 'accessKey', 'link', 'headers'] }).samples![0]!;
    expect(s.rowSnapshot).toEqual({ amount: 5, accessKey: '•••', link: 'https://files.example.test/a?token=•••', headers: [{ name: 'Authorization', value: '•••' }] });
    expect(s.input).toEqual({ apiKey: '•••', note: 'hi' });
    expect(JSON.stringify(s)).not.toMatch(/ak-1|abc12345|zzz|k-1/);
  });

  test('sample personal data: row snapshot only with allowed columns, no actor attributes, no email-, phone- or uuid-shaped value', () => {
    const sample = (patch: Record<string, unknown> = {}): WorkflowExtras => ({
      samples: [{ name: 's', transitionKey: 'finish', input: { note: 'ok' }, actor: { id: 'tester', roles: ['hr'], attributes: { dept: 'ops' } } as never, rowSnapshot: { amount: 5, city: 'Metropolis' }, expected: {}, ...patch }],
    });
    const out = (e: WorkflowExtras, cols?: string[]) => rowsToDoc({ ...src(), extras: e, ...(cols === undefined ? {} : { sampleColumns: cols }) }).samples![0]!;
    // no allowed set: the snapshot is dropped; an allowed set keeps only those columns
    expect(out(sample()).rowSnapshot).toBeNull();
    expect(out(sample(), ['amount']).rowSnapshot).toEqual({ amount: 5 });
    // the actor keeps roles and a plain label, never attributes
    expect(out(sample(), []).actor).toEqual({ id: 'tester', roles: ['hr'] });
    // an actor id that is an email or a uuid is dropped
    expect(out(sample({ actor: { id: 'a.b@example.test', roles: [] } })).actor).toEqual({ roles: [] });
    // a uuid is refused outright (path only), including a letter-first one that the label pattern alone would let through
    for (const id of ['0190a1b2-aaaa-7bbb-8ccc-0123456789ab', 'a190a1b2-aaaa-7bbb-8ccc-0123456789ab']) {
      expect(() => out(sample({ actor: { id, roles: [] } }))).toThrow(/samples\[0\]\.actor\.id/);
      expect(() => out(sample({ actor: { id, roles: [] } }))).not.toThrow(new RegExp(id));
    }
    // personal-looking values are refused, naming the path and not the value
    expect(() => out(sample({ input: { who: 'someone@example.test' } }))).toThrow(/samples\[0\]\.input\.who/);
    expect(() => out(sample({ input: { tel: 'call +1 (555) 010-9999' } }))).toThrow(/samples\[0\]\.input\.tel/);
    expect(() => out(sample({ input: { ref: '0190a1b2-aaaa-7bbb-8ccc-0123456789ab' } }))).toThrow(/samples\[0\]\.input\.ref/);
    expect(() => out(sample({ rowSnapshot: { owner: 'someone@example.test' } }), ['owner'])).toThrow(/rowSnapshot\.owner/);
    // the same column left out of the allowed set is simply not exported
    expect(out(sample({ rowSnapshot: { owner: 'someone@example.test' } }), ['amount']).rowSnapshot).toEqual({});
    let msg = '';
    try { out(sample({ input: { who: 'someone@example.test' } })); } catch (e) { msg = String(e); }
    expect(msg).not.toContain('someone@');
    // dates are not phone numbers
    expect(out(sample({ input: { on: '2026-10-16T10:00:00Z' } })).input).toEqual({ on: '2026-10-16T10:00:00Z' });
    // a hand-edited file cannot carry them either
    const doc = rowsToDoc({ ...src(), extras: sample() });
    const bad = (patch: Record<string, unknown>) => WorkflowExportDocSchema.safeParse({ ...doc, samples: [{ ...doc.samples![0]!, ...patch }] }).success;
    expect(bad({})).toBe(true);
    expect(bad({ input: { who: 'someone@example.test' } })).toBe(false);
    expect(bad({ rowSnapshot: { id: '0190a1b2-aaaa-7bbb-8ccc-0123456789ab' } })).toBe(false);
    expect(bad({ actor: { roles: [], attributes: { dept: 'ops' } } })).toBe(false);
    expect(bad({ actor: { id: 'a@b.test', roles: [] } })).toBe(false);
  });

  test('internal ids: a uuid in invoker config, mapping or samples is refused (path only) by the exporter and the schema', () => {
    const id = '0190a1b2-aaaa-7bbb-8ccc-0123456789ab';
    const inv = (config: Record<string, unknown>, inputMapping: Record<string, unknown> | null = null): WorkflowExtras => ({
      invokers: [{ key: 'nightly', kind: 'schedule', mode: 'start', config, inputMapping, signalTransitionKey: null, tableKey: null, enabled: true }],
    });
    expect(() => rowsToDoc({ ...src(), extras: inv({ cron: '0 6 * * *', fanOut: { tableId: id, keyTemplate: '{{rowId}}' } }) })).toThrow(/invokers\[0\]\.config\.fanOut\.tableId/);
    expect(() => rowsToDoc({ ...src(), extras: inv({ cron: '0 6 * * *', fanOut: { ready: { tableId: id } } }) })).toThrow(/fanOut\.ready\.tableId/);
    expect(() => rowsToDoc({ ...src(), extras: inv({ syncId: id }) })).toThrow(/config\.syncId/);
    expect(() => rowsToDoc({ ...src(), extras: inv({}, { t: [id] }) })).toThrow(/inputMapping\.t\.0/);
    let msg = '';
    try { rowsToDoc({ ...src(), extras: inv({ syncId: id }) }); } catch (e) { msg = String(e); }
    expect(msg).not.toContain(id);
    // keys are fine, and the schema refuses the same in a hand-edited file
    const ok = rowsToDoc({ ...src(), extras: inv({ cron: '0 6 * * *', fanOut: { table: 'leave_tbl', keyTemplate: '{{rowId}}' } }) });
    expect(WorkflowExportDocSchema.safeParse(ok).success).toBe(true);
    const handEdited = { ...ok, invokers: [{ ...ok.invokers![0]!, config: { fanOut: { tableId: id } } }] };
    expect(WorkflowExportDocSchema.safeParse(handEdited).success).toBe(false);
    expect(WorkflowExportDocSchema.safeParse({ ...ok, invokers: [{ ...ok.invokers![0]!, inputMapping: { a: id } }] }).success).toBe(false);
  });

  test('an input mapping keyed like a secret word round-trips; access actions are unique and sorted', () => {
    const e: WorkflowExtras = {
      invokers: [{ key: 'intake', kind: 'webhook', mode: 'start', config: {}, inputMapping: { key: '$.input.k', code: '$.input.c' }, signalTransitionKey: null, tableKey: null, enabled: true }],
      access: [{ role: 'hr', actions: ['view_runs', 'design', 'view_runs', 'start'] }],
    };
    const doc = rowsToDoc({ ...src(), extras: e });
    expect(doc.invokers![0]!.inputMapping).toEqual({ key: '$.input.k', code: '$.input.c' });
    expect(doc.access![0]!.actions).toEqual(['design', 'start', 'view_runs']);
    expect(WorkflowExportDocSchema.safeParse({ ...doc, access: [{ role: 'hr', actions: ['design', 'design'] }] }).success).toBe(false);
  });

  test('schema rejects unknown fields in extras, formatVersion 3, dangling keys and duplicates', () => {
    const doc = rowsToDoc({ ...src(), extras: extras() });
    const bad = (patch: Record<string, unknown>) => WorkflowExportDocSchema.safeParse({ ...doc, ...patch }).success;
    expect(bad({})).toBe(true);
    expect(bad({ formatVersion: 3 })).toBe(false);
    expect(bad({ surprise: 1 })).toBe(false);
    expect(bad({ invokers: [{ ...doc.invokers![0]!, id: 'x' }] })).toBe(false);
    expect(bad({ binding: { table: 't', statusColumn: 'c', id: 'x' } })).toBe(false);
    expect(bad({ access: [{ role: 'hr', actions: ['design'], extra: 1 }] })).toBe(false);
    expect(bad({ access: [{ role: 'hr', actions: ['bogus'] }] })).toBe(false);
    expect(bad({ stateLocks: [{ state: 'done', column: 'c', level: 'read', id: 'x' }] })).toBe(false);
    expect(bad({ samples: [{ ...doc.samples![0]!, createdBy: 'u1' }] })).toBe(false);
    expect(bad({ invokers: [{ ...doc.invokers![0]!, signalTransitionKey: 'ghost' }] })).toBe(false);
    expect(bad({ stateLocks: [{ state: 'ghost', column: 'c', level: 'read' }] })).toBe(false);
    expect(bad({ samples: [{ ...doc.samples![0]!, transitionKey: 'ghost' }] })).toBe(false);
    expect(bad({ transitionAccess: [{ ...doc.transitionAccess![0]!, transition: 'ghost' }] })).toBe(false);
    expect(bad({ invokers: [doc.invokers![0], doc.invokers![0]] })).toBe(false);
    expect(bad({ samples: [doc.samples![0], doc.samples![0]] })).toBe(false);
    expect(bad({ access: [doc.access![0], doc.access![0]] })).toBe(false);
  });

  test('schema caps the size of every extras list', () => {
    const doc = rowsToDoc({ ...src(), extras: extras() });
    const bad = (patch: Record<string, unknown>) => WorkflowExportDocSchema.safeParse({ ...doc, ...patch }).success;
    const many = <T,>(n: number, f: (i: number) => T) => Array.from({ length: n }, (_, i) => f(i));
    expect(bad({ invokers: many(101, (i) => ({ ...doc.invokers![0]!, key: `i${i}` })) })).toBe(false);
    expect(bad({ samples: many(51, (i) => ({ ...doc.samples![0]!, name: `s${i}` })) })).toBe(false);
    expect(bad({ access: many(201, (i) => ({ role: `r${i}`, actions: ['start'] })) })).toBe(false);
    expect(bad({ stateLocks: many(2001, (i) => ({ state: 'done', column: `c${i}`, level: 'read' })) })).toBe(false);
    expect(bad({ samples: many(50, (i) => ({ ...doc.samples![0]!, name: `s${i}` })) })).toBe(true);
  });

  test('the v2 document refers to everything by key: no internal ids, timestamps or editor names', () => {
    const e = extras();
    e.invokers![0]!.config = { cron: '0 6 * * *', fanOut: { table: 'leave_tbl', keyTemplate: '{{rowId}}' } };
    const doc = rowsToDoc({ ...src(), extras: e });
    const text = JSON.stringify(doc);
    expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    for (const leak of ['"id"', 'workspace', 'createdAt', 'created_at', 'updatedAt', 'createdBy', 'created_by', 'workflowId', 'tableId', 'published']) expect(text).not.toContain(leak);
    expect(doc.invokers?.[1]).toMatchObject({ tableKey: 'leave_tbl', signalTransitionKey: 'finish' });
  });
});

describe('[workflows] wb.workflow v2 review fixes', () => {
  const ID = '0190a1b2-aaaa-7bbb-8ccc-0123456789ab';
  const sample = (patch: Record<string, unknown> = {}): WorkflowExtras => ({
    samples: [{ name: 's', transitionKey: 'finish', input: { note: 'ok' }, actor: { id: 'tester', roles: ['hr'] }, rowSnapshot: { amount: 5 }, expected: {}, ...patch }],
  });
  const exp = (e: WorkflowExtras, cols: string[] = ['amount', 'owner']) => rowsToDoc({ ...src(), extras: e, sampleColumns: cols });
  const message = (f: () => unknown): string => { try { f(); } catch (e) { return String((e as Error).message); } return ''; };
  const timed = (f: () => unknown): number => { const t = process.hrtime.bigint(); try { f(); } catch { /* refusal is fine */ } return Number(process.hrtime.bigint() - t) / 1e6; };
  const schemaOk = (doc: object, patch: Record<string, unknown>) => WorkflowExportDocSchema.safeParse({ ...doc, ...patch }).success;

  test('long strings are bounded: no quadratic scan, oversized values refused by exporter and schema', () => {
    const doc = exp(sample());
    const big = 'a'.repeat(200_000);
    const manyAt = 'a@'.repeat(100_000);
    expect(timed(() => exp(sample({ input: { t: big } })))).toBeLessThan(1000);
    expect(timed(() => exp(sample({ input: { t: manyAt } })))).toBeLessThan(1000);
    expect(() => exp(sample({ input: { t: big } }))).toThrow(/samples\[0\]\.input\.t/);
    expect(timed(() => WorkflowExportDocSchema.safeParse({ ...doc, samples: [{ ...doc.samples![0]!, input: { t: big } }] }))).toBeLessThan(1000);
    expect(timed(() => WorkflowExportDocSchema.safeParse({ ...doc, samples: [{ ...doc.samples![0]!, rowSnapshot: { t: manyAt } }] }))).toBeLessThan(1000);
    expect(schemaOk(doc, { samples: [{ ...doc.samples![0]!, input: { t: big } }] })).toBe(false);
    expect(schemaOk(doc, { samples: [{ ...doc.samples![0]!, rowSnapshot: { t: 'x'.repeat(10_001) } }] })).toBe(false);
    expect(schemaOk(doc, { samples: [{ ...doc.samples![0]!, input: { t: 'x'.repeat(10_000) } }] })).toBe(true);
    // a string at the cap is still scanned and masked: the URL pattern in maskUrl rescans a long run of letters from every start (quadratic in the run,
    // about 100 to 250 ms for 10000 characters on an idle box, ten times that on a loaded runner). The cap is what bounds it, so the bound here is only
    // a backstop against a lost cap (200000 characters would take minutes, and the checks above fail first).
    expect(timed(() => exp(sample({ input: { t: `${'a'.repeat(5000)}@${'b'.repeat(4990)}` } })))).toBeLessThan(8000);
    // invoker config strings are capped too
    const inv = (config: Record<string, unknown>): WorkflowExtras => ({ invokers: [{ key: 'n', kind: 'schedule', mode: 'start', config, inputMapping: null, signalTransitionKey: null, tableKey: null, enabled: true }] });
    expect(() => exp(inv({ payload: big }))).toThrow(/invokers\[0\]\.config\.payload/);
    const ok = exp(inv({ cron: '0 6 * * *' }));
    expect(schemaOk(ok, { invokers: [{ ...ok.invokers![0]!, config: { payload: big } }] })).toBe(false);
  });

  test('a letter-first uuid is not a label; ids passed instead of keys fail', () => {
    expect(() => exp(sample({ actor: { id: 'a190a1b2-aaaa-7bbb-8ccc-0123456789ab', roles: [] } }))).toThrow(/actor\.id/);
    const doc = exp(extras());
    const k = (e: WorkflowExtras) => () => exp(e);
    expect(k({ binding: { table: ID, statusColumn: 'status' } })).toThrow(/binding\.table/);
    expect(k({ binding: { table: 't', statusColumn: ID } })).toThrow(/binding\.statusColumn/);
    expect(k({ stateLocks: [{ state: 'done', column: ID, level: 'read' }] })).toThrow(/stateLocks\.0\.column|stateLocks\[0\]/);
    expect(k({ access: [{ role: ID, actions: ['start'] }] })).toThrow(/access\.0\.role/);
    expect(k({ transitionAccess: [{ transition: 'finish', allowedRoles: [ID], condition: null, requireAssignee: false, fourEyes: null, escalateAfterHours: null, escalationRoles: [] }] })).toThrow(/transitionAccess\.0\.allowedRoles\.0/);
    expect(message(k({ binding: { table: ID, statusColumn: 'status' } }))).not.toContain(ID);
    expect(schemaOk(doc, { binding: { table: ID, statusColumn: 'status' } })).toBe(false);
    expect(schemaOk(doc, { stateLocks: [{ state: 'done', column: ID, level: 'read' }] })).toBe(false);
    expect(schemaOk(doc, { access: [{ role: ID, actions: ['start'] }] })).toBe(false);
  });

  test('access and transition-access conditions are masked and scanned like v1 transition conditions', () => {
    const ta = (condition: unknown): WorkflowExtras => ({ transitionAccess: [{ transition: 'finish', allowedRoles: [], condition: condition as never, requireAssignee: false, fourEyes: null, escalateAfterHours: null, escalationRoles: [] }] });
    const ac = (startCondition: unknown): WorkflowExtras => ({ access: [{ role: 'hr', actions: ['start'], startCondition: startCondition as never }] });
    expect(() => exp(ac({ '==': [{ var: 'actor.id' }, ID] }))).toThrow(/access\[0\]\.startCondition\.==\.1/);
    expect(() => exp(ta({ '==': [{ var: 'row.owner' }, 'someone@example.test'] }))).toThrow(/transitionAccess\[0\]\.condition/);
    expect(() => exp(ta({ '==': [{ var: 'row.phone' }, '+91 90000 00008'] }))).toThrow(/transitionAccess\[0\]\.condition/);
    expect(message(() => exp(ta({ '==': [{ var: 'x' }, 'someone@example.test'] })))).not.toContain('someone@');
    // masked like a v1 condition: a URL token literal does not leave
    const doc = exp(ta({ '==': [{ var: 'link' }, 'https://files.example.test/a?token=abc12345'] }));
    expect(JSON.stringify(doc.transitionAccess)).not.toContain('abc12345');
    // numbers in a rule are thresholds, not phone numbers
    expect(exp(ac({ '>': [{ var: 'amount' }, 9000000008] })).access![0]!.startCondition).toEqual({ '>': [{ var: 'amount' }, 9000000008] });
    const good = exp(extras());
    expect(schemaOk(good, { access: [{ role: 'hr', actions: ['start'], startCondition: { '==': [{ var: 'a' }, ID] } }] })).toBe(false);
    expect(schemaOk(good, { transitionAccess: [{ ...good.transitionAccess![0]!, condition: { '==': [{ var: 'a' }, 'x@example.test'] } }] })).toBe(false);
  });

  test('personal-data scan: numbers, object keys (placeholder), sample names; refusal is a typed validation error with paths', () => {
    expect(() => exp(sample({ input: { mobile: 9000000008 } }))).toThrow(/samples\[0\]\.input\.mobile/);
    expect(() => exp(sample({ rowSnapshot: { owner: 919000000008 } }))).toThrow(/rowSnapshot\.owner/);
    expect(exp(sample({ input: { at: 1760000000000, n: 42, big: 100000 } })).samples![0]!.input).toEqual({ at: 1760000000000, n: 42, big: 100000 });
    const keyMsg = message(() => exp(sample({ input: { 'someone@example.test': { deep: 1 }, 'a-key': ID } })));
    expect(keyMsg).toContain('samples[0].input.<key>');
    expect(keyMsg).not.toContain('someone');
    expect(message(() => exp(sample({ input: { '0190a1b2-aaaa-7bbb-8ccc-0123456789ab': { z: 'x@example.test' } } })))).not.toContain('0190a1b2');
    expect(() => exp(sample({ name: 'call 9000000008' }))).toThrow(/samples\[0\]\.name/);
    expect(() => exp(sample({ name: 'someone@example.test' }))).toThrow(/samples\[0\]\.name/);
    let err: unknown;
    try { exp(sample({ input: { who: 'someone@example.test' } })); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(PlatformError);
    expect(err).toMatchObject({ code: 'validation_failed', details: { paths: ['samples[0].input.who'] } });
    expect(JSON.stringify(err)).not.toContain('someone@');
    // the schema agrees, with correct issue paths
    const doc = exp(sample());
    const paths = (patch: Record<string, unknown>) => {
      const r = WorkflowExportDocSchema.safeParse({ ...doc, samples: [{ ...doc.samples![0]!, ...patch }] });
      return r.success ? [] : r.error.issues.map((i) => i.path.join('.'));
    };
    expect(paths({ input: { mobile: 9000000008 } })).toEqual(['samples.0.input.mobile']);
    expect(paths({ rowSnapshot: { owner: 'someone@example.test' } })).toEqual(['samples.0.rowSnapshot.owner']);
    expect(paths({ input: { 'someone@example.test': 1 } })).toEqual(['samples.0.input.<key>']);
    expect(paths({ name: 'x@example.test' })).toEqual(['samples.0.name']);
    const inv = exp({ invokers: [{ key: 'n', kind: 'schedule', mode: 'start', config: {}, inputMapping: null, signalTransitionKey: null, tableKey: null, enabled: true }] });
    const r = WorkflowExportDocSchema.safeParse({ ...inv, invokers: [{ ...inv.invokers![0]!, inputMapping: { a: ID } }] });
    expect(r.success ? [] : r.error.issues.map((i) => i.path.join('.'))).toEqual(['invokers.0.inputMapping.a']);
  });

  test('phone heuristic: dates, references and epochs pass, real phone numbers are refused', () => {
    const out = (v: unknown) => exp(sample({ input: { v } })).samples![0]!.input;
    for (const ok of ['2026-10-16 10:00:00', '16-10-2026 10:30', '2026-10-16T10:00:00.123+05:30', 'INV-2026-10-0001', '1760000000000', '1760000000', 'order 2026-10-16 and 16/10/2026']) expect(out(ok)).toEqual({ v: ok });
    for (const bad of ['+91 90000 00008', '9000000008', 'tel: 90000-00008', 'call +1 (555) 010-9999', '90000 00008 and 2026-10-16', 'on 2026-10-16 call 9000000008']) expect(() => out(bad)).toThrow(/samples\[0\]\.input\.v/);
  });

  // #963: an amount with a decimal point (18500000.00) is not a phone number, however many digits it has
  test('phone heuristic: an amount with a decimal point passes, a dotted or plain phone number is still read as one', () => {
    const phone = (v: string) => sensitiveIn({ v }, { personal: true }).length > 0;
    for (const ok of ['18500000.00', '1850000000.50', 'paid 18500000.00 today', '1,85,00,000.00', '-18500000.25']) expect(phone(ok)).toBe(false);
    for (const bad of ['9000000008', '555.123.4567', '98765.43210.12', 'amount 18500000.00 call 9000000008']) expect(phone(bad)).toBe(true);
  });

  // the gate runs in every personal-data scan of a config export, so a phone number shaped like a decimal must still be refused
  test('phone heuristic: a phone number written with a decimal point, a space or a dash around it is still read as one', () => {
    const phone = (v: string) => sensitiveIn({ v }, { personal: true }).length > 0;
    for (const ok of ['-1850000000.5', '1850000000.50', '18500000.0']) expect(phone(ok)).toBe(false);
    const bad = ['9000000008.0', '9000000008.00', '98765.43210', 'Ph: 98765.43210', '+91 98765.43210', '+91.9000000008', '+919000000008.5', '90000 00008.5', '90000-00008.00', '0.9000000008'];
    for (const b of bad) expect([b, phone(b)]).toEqual([b, true]);
  });

  test('secret-like key names are dropped whole; secretary and secretQuestion are not dropped (they may still be masked)', () => {
    const e: WorkflowExtras = { invokers: [{ key: 'i', kind: 'webhook', mode: 'start', config: { secret: 'a', clientSecret: 'b', webhook_secret: 'c', secretary: 'Pat', secretQuestion: 'pet?' }, inputMapping: null, signalTransitionKey: null, tableKey: null, enabled: true }] };
    expect(Object.keys(exp(e).invokers![0]!.config).sort()).toEqual(['secretQuestion', 'secretary']);
  });

  test('duplicate transitionAccess / stateLocks / access entries are rejected', () => {
    const doc = exp(extras());
    expect(schemaOk(doc, { transitionAccess: [doc.transitionAccess![0], doc.transitionAccess![0]] })).toBe(false);
    expect(schemaOk(doc, { stateLocks: [doc.stateLocks![0], doc.stateLocks![0]] })).toBe(false);
    expect(schemaOk(doc, { stateLocks: [doc.stateLocks![0], { ...doc.stateLocks![0]!, column: 'other' }] })).toBe(true);
  });
});

describe('[workflows] transition hubScope in export and import', () => {
  const scope = { '==': [{ var: 'row.hub' }, { var: 'actor.attributes.hub' }] };
  test('hubScope survives an export, a parse and an import', () => {
    const s = src();
    s.rows.transitions[0]!.hub_scope = scope as never;
    const doc = WorkflowExportDocSchema.parse(JSON.parse(JSON.stringify(rowsToDoc(s))));
    expect(doc.transitions[0]?.hubScope).toEqual(scope);
    expect(docToRows(doc, new Map()).transitions[0]?.hub_scope).toEqual(scope);
  });
  test('a document without hubScope imports as no scope', () => {
    const doc = WorkflowExportDocSchema.parse(rowsToDoc(src()));
    expect(doc.transitions[0]?.hubScope).toBeNull();
    expect(docToRows(doc, new Map()).transitions[0]?.hub_scope).toBeNull();
  });
});
