import { draftStub, type Change, type PackageModel } from '@wb/config-format';
import { todayIn } from '../../rules/dto';
import { assertApplicable, calcColumnsLast, firedWorkflowsFirst, dataRoleChange, keepRuleDates, planChanges, requiredPermissions, settleDraftOnly, withoutArchivedRows } from './apply-plan';
import { lateRules } from './preflight';

const ch = (op: Change['op'], kind: Change['kind'], key: string, extra: Partial<Change> = {}): Change => ({ op, id: `${kind}:${key}`, kind, key, ...extra });
const model = (tables: string[] = [], forms: Record<string, { table: string | null }> = {}): PackageModel =>
  ({ tables: Object.fromEntries(tables.map((t) => [t, { table: { key: t, module: 'ops', columns: [] } }])), forms, functions: {}, rules: {}, reports: {}, workflows: {}, attributes: [], accessTests: {}, connectors: {}, inflows: {}, roles: {}, settings: { modules: [], defaultRoleKeys: [], mfaRequiredRoles: [] } }) as unknown as PackageModel;
const refusal = (changes: Change[], current = model(), desired = model(), key = false): unknown => {
  try {
    assertApplicable(changes, current, desired, { key });
    return null;
  } catch (e) {
    return e;
  }
};

describe('[platform] apply plan checks', () => {
  it('accepts a plain change', () => {
    expect(refusal([ch('change', 'settings', 'settings', { fields: [{ path: 'timezone', before: 'x', after: 'UTC' }] })])).toBeNull();
  });

  it('refuses a kind the engine never applies (environment) whole, naming the kind only: no key, no value, and the supported change next to it is not named', () => {
    const err = refusal([ch('add', 'table', 'jobs-canary'), ch('change', 'environment', 'staging-canary')]) as { code: string; details: { reason: string; kinds: string[] }; message: string };
    expect(err).toMatchObject({ code: 'invalid_definition', details: { reason: 'unsupported_kind', kinds: ['environment'] } });
    expect(JSON.stringify(err)).not.toMatch(/canary/);
  });

  it('refuses a table that is removed and added again under the same key', () => {
    expect(refusal([ch('remove', 'table', 'trips'), ch('add', 'table', 'trips')])).toMatchObject({ code: 'invalid_definition', details: { reason: 'table_removed_and_readded' } });
  });

  it('refuses a module removed while a table of the workspace is in it, removed or not', () => {
    const cur = model(['trips']);
    (cur.tables.trips!.table as { module: string }).module = 'ops';
    expect(refusal([ch('remove', 'table', 'trips'), ch('remove', 'module', 'ops')], cur)).toMatchObject({ details: { reason: 'module_not_empty' } });
    expect(refusal([ch('remove', 'module', 'ops')], model())).toBeNull();
  });

  it('refuses for a key what grants: a role, a module add, access, role defaults, mfa roles, and a rename that rewrites forms', () => {
    const grants: Change[][] = [
      [ch('change', 'role', 'dispatcher')],
      [ch('add', 'module', 'ops')],
      [ch('change', 'tableAccess', 'trips')],
      [ch('change', 'settings', 'settings', { fields: [{ path: 'defaultRoleKeys', before: [], after: ['a'] }] })],
      [ch('change', 'settings', 'settings', { fields: [{ path: 'mfaRequiredRoles', before: [], after: ['a'] }] })],
      [ch('rename', 'column', 'trips.km', { fromKey: 'trips.distance' })],
    ];
    const cur = model(['trips'], { intake: { table: 'trips' } });
    for (const changes of grants) {
      expect(refusal(changes, cur, cur, true)).toMatchObject({ code: 'forbidden', details: { reason: 'principal_cannot_grant', changes: [changes[0]!.id] } });
      if (changes[0]!.kind !== 'column') expect(refusal(changes, cur, cur, false)).toBeNull();
    }
    expect(refusal([ch('change', 'settings', 'settings', { fields: [{ path: 'timezone', before: 'x', after: 'UTC' }] })], cur, cur, true)).toBeNull();
    expect(refusal([ch('rename', 'column', 'trips.km', { fromKey: 'trips.distance' })], model(['trips']), model(['trips']), true)).toBeNull();
  });

  it('counts a mask or a calc override change as granting, on an existing column and on a new one with one', () => {
    const cur = model(['trips']);
    const des = model(['trips']);
    (des.tables.trips!.table as { columns: unknown[] }).columns = [{ key: 'phone', mask: { kind: 'full' } }];
    for (const path of ['mask', 'mask.n', 'calcHiddenOverride']) {
      expect(refusal([ch('change', 'column', 'trips.phone', { fields: [{ path, before: 1, after: 2 }] })], cur, cur, true)).toMatchObject({ details: { reason: 'principal_cannot_grant', changes: ['column:trips.phone'] } });
    }
    expect(refusal([ch('add', 'column', 'trips.phone')], cur, des, true)).toMatchObject({ details: { reason: 'principal_cannot_grant' } });
    expect(refusal([ch('change', 'column', 'trips.phone', { fields: [{ path: 'label', before: 'a', after: 'b' }] })], cur, cur, true)).toBeNull();
    expect(refusal([ch('change', 'column', 'trips.phone', { fields: [{ path: 'mask', before: 1, after: 2 }] })], cur, cur, false)).toBeNull();
  });

  it('asks a person for the permissions of the routes of the same objects', () => {
    const need = requiredPermissions([ch('add', 'form', 'f'), ch('change', 'rule', 'r'), ch('add', 'function', 'x'), ch('add', 'report', 'rp')], model(), model());
    expect(need).toEqual(['manage_forms', 'manage_functions', 'manage_reports', 'manage_rules']);
    expect(requiredPermissions([ch('remove', 'rule', 'r')], model(), model())).toEqual(['manage_rules']);
  });

  it('asks for manage_integrations for connectors and operations, and manage_inflow for inflows', () => {
    expect(requiredPermissions([ch('add', 'connector', 'crm'), ch('change', 'operation', 'crm.find')], model(), model())).toEqual(['manage_integrations']);
    expect(requiredPermissions([ch('add', 'inflow', 'leads')], model(), model())).toEqual(['manage_inflow']);
  });

  it('a key never applies a change that carries a credential, and applies one that does not', () => {
    const conn = (secret?: { secret: string }, extra: Record<string, unknown> = {}): PackageModel => {
      const m = model();
      (m as { connectors: unknown }).connectors = { crm: { connector: { key: 'crm', ...(secret ? { secret } : {}), ...extra }, operations: {} } };
      return m;
    };
    const flow = (secret?: { secret: string }): PackageModel => {
      const m = model();
      (m as { inflows: unknown }).inflows = { leads: { connection: { connector: 'csv', name: 'L', config: {}, ...(secret ? { secret } : {}) }, sync: { key: 'leads', table: 'trips' }, mapping: {} } };
      return m;
    };
    const s = { secret: 'CRM_TOKEN' };
    const grants = { details: { reason: 'principal_cannot_grant' } };
    expect(refusal([ch('add', 'connector', 'crm')], conn(), conn(s), true)).toMatchObject(grants);
    expect(refusal([ch('add', 'connector', 'crm')], conn(), conn(), true)).toBeNull();
    expect(refusal([ch('change', 'connector', 'crm', { fields: [{ path: 'timeoutMs', before: 1, after: 2 }] })], conn(s), conn(s), true)).toBeNull();
    expect(refusal([ch('change', 'connector', 'crm', { fields: [{ path: 'baseUrl', before: 'a', after: 'b' }] })], conn(s), conn(s), true)).toMatchObject(grants);
    expect(refusal([ch('change', 'connector', 'crm', { fields: [{ path: 'secret.secret', before: 'A', after: 'B' }] })], conn({ secret: 'A' }), conn({ secret: 'B' }), true)).toMatchObject(grants);
    expect(refusal([ch('add', 'inflow', 'leads')], flow(), flow(s), true)).toMatchObject(grants);
    expect(refusal([ch('change', 'inflow', 'leads', { fields: [{ path: 'connection.config.baseUrl', before: 'a', after: 'b' }] })], flow(s), flow(s), true)).toMatchObject(grants);
    expect(refusal([ch('change', 'inflow', 'leads', { fields: [{ path: 'sync.enabled', before: true, after: false }] })], flow(s), flow(s), true)).toBeNull();
    expect(refusal([ch('add', 'connector', 'crm')], conn(), conn(s), false)).toBeNull();
  });
});

describe('[platform] apply plan: config data rows', () => {
  const withRows = (rows: Record<string, unknown>[], cols: string[] = ['code']): PackageModel => {
    const m = model(['levels']);
    const b = m.tables.levels as unknown as { table: { columns: { key: string }[]; data?: string; rowKey?: string }; rows?: { rows: Record<string, unknown>[] } };
    b.table.columns = cols.map((key) => ({ key }));
    b.table.data = 'config';
    b.table.rowKey = 'code';
    b.rows = { rows };
    return m;
  };

  it('a row marked archived: true is compared as gone, unless the table has a column of that key', () => {
    const out = withoutArchivedRows(withRows([{ code: 'a' }, { code: 'b', archived: true }]));
    expect(out.tables.levels!.rows!.rows).toEqual([{ code: 'a' }]);
    const keep = withRows([{ code: 'b', archived: true }], ['code', 'archived']);
    expect(withoutArchivedRows(keep)).toBe(keep);
  });

  it('a package without archived rows is returned as it is', () => {
    const m = withRows([{ code: 'a' }]);
    expect(withoutArchivedRows(m)).toBe(m);
  });

  it('a data role change is a new config table, or a changed data/rowKey; a plain change is not', () => {
    const op = withRows([]);
    const cfg = model(['levels']);
    expect(dataRoleChange(ch('add', 'table', 'levels'), model(), op)).toBe(true);
    expect(dataRoleChange(ch('add', 'table', 'levels'), model(), cfg)).toBe(false);
    expect(dataRoleChange(ch('change', 'table', 'levels'), cfg, op)).toBe(true);
    expect(dataRoleChange(ch('change', 'table', 'levels'), op, op)).toBe(false);
    expect(dataRoleChange(ch('remove', 'table', 'levels'), op, model())).toBe(false);
  });

  it('a person needs manage_tables for a role flip, and an API key is refused it', () => {
    const flip = [ch('change', 'table', 'levels')];
    expect(requiredPermissions(flip, model(['levels']), withRows([]))).toContain('manage_tables');
    expect(refusal(flip, model(['levels']), withRows([]), true)).toMatchObject({ details: { reason: 'principal_cannot_grant' } });
    expect(refusal(flip, withRows([]), withRows([]), true)).toBeNull();
  });
});

describe('[platform] draft-only objects in a plan', () => {
  const published = (name: string) => ({ key: 'intake', name, settings: { store_at: null, submit_label: 'Send', layout: 'single' }, sections: [], actions: [] });
  const withForms = (forms: Record<string, unknown>): PackageModel => ({ ...model(), forms, renames: [], environments: {} }) as unknown as PackageModel;
  const planned = (current: PackageModel, desired: PackageModel) => planChanges(current, desired, new Set(), []).filter((c) => c.kind !== 'module');

  it('a stub in the files never changes, adds or removes anything: the object stays as the workspace has it', () => {
    const stub = draftStub.form({ key: 'intake', name: 'Intake' });
    expect(planned(withForms({ intake: published('Intake form') }), withForms({ intake: stub }))).toEqual([]);
    expect(planned(withForms({}), withForms({ intake: stub }))).toEqual([]);
    expect(planned(withForms({ intake: published('Intake form') }), withForms({}))).toEqual([ch('remove', 'form', 'intake')]);
  });

  it('a published file over an object the workspace holds only as a draft is still blocked, as before', () => {
    const changes = planChanges(withForms({}), withForms({ intake: published('Intake form') }), new Set(), [{ kind: 'form', key: 'intake', reason: 'unpublished' }]);
    expect(changes.find((c) => c.id === 'form:intake')?.blocked).toEqual({ reason: 'server_omitted_unpublished' });
  });

  it('an object that refers to a stub the workspace has no published version of is refused; one the workspace holds published is not', () => {
    const wf = draftStub.workflow({ key: 'onboarding', name: 'Onboarding' });
    wf.workflow.version.startFormKey = 'intake';
    const desired = { ...withForms({ intake: draftStub.form({ key: 'intake', name: 'Intake' }) }), workflows: { onboarding: { ...wf, workflow: { ...wf.workflow, status: undefined } } } } as unknown as PackageModel;
    expect(() => planChanges(withForms({}), desired, new Set(), [])).toThrow(expect.objectContaining({ code: 'invalid_definition', details: expect.objectContaining({ reason: 'unpublished_reference' }) }));
    expect(() => planChanges(withForms({ intake: published('Intake form') }), desired, new Set(), [])).not.toThrow();
  });

  describe('a table that refers to a draft-only rule', () => {
    const tableWith = (note: string): PackageModel => {
      const m = withForms({});
      (m as { tables: unknown }).tables = { vehicles: { table: { key: 'vehicles', module: 'ops', columns: [{ key: 'ok', label: note, type: 'boolean', calc: { rule: 'draft_rule', inputs: {} } }] }, views: {}, access: { grants: [], columns: [], rows: [] } } };
      return m;
    };
    const withStub = (m: PackageModel): PackageModel => ({ ...m, rules: { draft_rule: draftStub.rule({ key: 'draft_rule', name: 'Draft rule' }) } }) as unknown as PackageModel;

    it('is left alone when the plan does not touch it (the workspace already holds it: the round trip of a pull)', () => {
      expect(planned(tableWith('Ok'), withStub(tableWith('Ok')))).toEqual([]);
    });

    it('is refused when the plan changes it, or adds it', () => {
      const refused = expect.objectContaining({ code: 'invalid_definition', details: expect.objectContaining({ reason: 'unpublished_reference' }) });
      expect(() => planChanges(tableWith('Ok'), withStub(tableWith('Changed')), new Set(), [])).toThrow(refused);
      expect(() => planChanges(withForms({}), withStub(tableWith('Ok')), new Set(), [])).toThrow(refused);
    });
  });

  it('after planning, a stub in desired stands for what the workspace holds (the published object), or for nothing; the input is not changed', () => {
    const stub = draftStub.form({ key: 'intake', name: 'Intake' });
    const desired = withForms({ intake: stub, other: stub });
    const settled = settleDraftOnly(withForms({ intake: published('Intake form') }), desired);
    expect(settled.forms).toEqual({ intake: published('Intake form') });
    expect(desired.forms).toEqual({ intake: stub, other: stub });
  });
});

describe('[platform] calcColumnsLast', () => {
  const col = (key: string, calc?: unknown) => ({ key, label: key, type: 'number', position: 5, ...(calc ? { calc } : {}) });
  const desired = (columns: unknown[]): PackageModel => ({ tables: { snap: { table: { key: 'snap', module: 'ops', columns } } } }) as unknown as PackageModel;
  const keys = (changes: Change[]) => changes.map((c) => c.key);

  it('moves calculated columns after the plain ones, and a calculated column after the one it reads, keeping the other changes where they are', () => {
    const d = desired([col('a_double', { rule: 'r', inputs: { value: { column: 'deployable' } } }), col('deployable', { rule: 'r', inputs: { t: { column: 'total' }, p: { column: 'pending' } } }), col('pending'), col('total')]);
    const changes = [ch('add', 'table', 'snap'), ch('add', 'column', 'snap.a_double'), ch('add', 'column', 'snap.deployable'), ch('add', 'column', 'snap.pending'), ch('add', 'column', 'snap.total'), ch('add', 'rows', 'snap')];
    expect(keys(calcColumnsLast(changes, d))).toEqual(['snap', 'snap.pending', 'snap.total', 'snap.deployable', 'snap.a_double', 'snap']);
  });

  it('leaves the order alone when no column is calculated, and removed columns where they are', () => {
    const d = desired([col('b'), col('a')]);
    const changes = [ch('add', 'column', 'snap.b'), ch('add', 'column', 'snap.a'), ch('remove', 'column', 'snap.old')];
    expect(calcColumnsLast(changes, d)).toBe(changes);
  });
});


describe('[platform] a rule file without effectiveFrom', () => {
  const rule = (effectiveFrom?: string, body: unknown = { var: 'a' }) => ({ rule: { key: 'r', name: 'R', kind: 'expression', ...(effectiveFrom ? { effectiveFrom } : {}), inputs: {}, params: {}, output: { type: 'number' }, body }, tests: { tests: [] } });
  const withRule = (r: ReturnType<typeof rule>): PackageModel => ({ ...model(), rules: { r } }) as unknown as PackageModel;
  const dateOf = (m: PackageModel): unknown => (m.rules.r!.rule as { effectiveFrom?: string }).effectiveFrom;

  it('keeps the date of the same rule the workspace holds, so the plan has no change', () => {
    expect(dateOf(keepRuleDates(withRule(rule('2026-11-01')), withRule(rule())))).toBe('2026-11-01');
  });
  it('keeps the date when the file lists the same content in another key order (the export orders keys its own way)', () => {
    const have = withRule(rule('2026-11-01'));
    const r = have.rules.r!;
    const reordered = { ...have, rules: { r: { tests: r.tests, rule: Object.fromEntries(Object.entries(rule().rule).reverse()) } } } as unknown as PackageModel;
    expect(dateOf(keepRuleDates(have, reordered))).toBe('2026-11-01');
  });
  it('counts a null date in the file as no date, and keeps the held date', () => {
    const file = withRule(rule());
    (file.rules.r!.rule as { effectiveFrom?: string | null }).effectiveFrom = null;
    expect(dateOf(keepRuleDates(withRule(rule('2026-11-01')), file))).toBe('2026-11-01');
  });
  it('leaves a new rule and a changed rule without a date (the publish takes today)', () => {
    expect(dateOf(keepRuleDates(model(), withRule(rule())))).toBeUndefined();
    expect(dateOf(keepRuleDates(withRule(rule('2026-11-01')), withRule(rule(undefined, { var: 'b' }))))).toBeUndefined();
  });
  it('leaves a rule whose tests alone changed without a date (a new version takes today)', () => {
    const file = withRule(rule());
    file.rules.r!.tests = { tests: [{ name: 't', input: {}, expect: 1 }] } as never;
    expect(dateOf(keepRuleDates(withRule(rule('2026-11-01')), file))).toBeUndefined();
  });
  it('leaves a date the file states as it is, past or future', () => {
    expect(dateOf(keepRuleDates(withRule(rule('2026-11-01')), withRule(rule('2020-01-01'))))).toBe('2020-01-01');
    expect(dateOf(keepRuleDates(withRule(rule('2026-11-01')), withRule(rule('2099-01-01'))))).toBe('2099-01-01');
  });
  it('takes the workspace date at the midnight edge of IST: 18:29 UTC is still the 13th, 18:30 UTC is the 14th', () => {
    expect(todayIn('Asia/Kolkata', new Date('2026-11-13T18:29:59Z'))).toBe('2026-11-13');
    expect(todayIn('Asia/Kolkata', new Date('2026-11-13T18:30:00Z'))).toBe('2026-11-14');
  });
});

describe('[platform] the preflight date check of a rule (lateRules)', () => {
  const today = '2026-11-14';
  const rule = (effectiveFrom?: string | null) => ({ rule: { key: 'r', name: 'R', kind: 'expression', ...(effectiveFrom === undefined ? {} : { effectiveFrom }), inputs: {}, params: {}, output: { type: 'number' }, body: 1 }, tests: { tests: [] } });
  const model = (r?: ReturnType<typeof rule>): PackageModel => ({ rules: r ? { r } : {} }) as unknown as PackageModel;
  const ch = (op: 'add' | 'change'): Change => ({ op, id: 'rule:r', kind: 'rule', key: 'r' }) as Change;

  it('refuses a stated date before today', () => {
    expect(lateRules([ch('add')], model(), model(rule('2026-11-13')), today)).toEqual(['rule:r']);
    expect(lateRules([ch('add')], model(), model(rule(today)), today)).toEqual([]);
  });
  it('refuses a stated date before the version the workspace holds', () => {
    expect(lateRules([ch('change')], model(rule('2027-01-01')), model(rule('2026-12-01')), today)).toEqual(['rule:r']);
    expect(lateRules([ch('change')], model(rule('2027-01-01')), model(rule('2027-01-01')), today)).toEqual([]);
  });
  it('takes a rule with no date, or a null one, as dated today: refused only when the held version starts later', () => {
    for (const none of [undefined, null]) {
      expect(lateRules([ch('add')], model(), model(rule(none)), today)).toEqual([]);
      expect(lateRules([ch('change')], model(rule('2026-11-01')), model(rule(none)), today)).toEqual([]);
      expect(lateRules([ch('change')], model(rule('2027-01-01')), model(rule(none)), today)).toEqual(['rule:r']);
    }
  });
  it('looks at added and changed rules only', () => {
    expect(lateRules([{ op: 'remove', id: 'rule:r', kind: 'rule', key: 'r' } as Change], model(rule('2027-01-01')), model(), today)).toEqual([]);
    expect(lateRules([{ op: 'change', id: 'form:f', kind: 'form', key: 'f' } as Change], model(), model(rule('2020-01-01')), today)).toEqual([]);
  });
});

describe('[platform] workflows publish in the order of what they fire (#955)', () => {
  const wf = (table: string, transitions: Record<string, unknown[]>): unknown => ({ workflow: { bindings: [{ table }], version: { startEffects: [] } }, transitions: Object.fromEntries(Object.entries(transitions).map(([k, fx]) => [k, { key: k, commitEffects: fx }])) });
  const fire = (table: string, transitionKey: string): unknown => ({ key: 'f', kind: 'fire_transition', table, transitionKey });
  const des = (workflows: Record<string, unknown>): PackageModel => ({ workflows }) as unknown as PackageModel;
  const ids = (cs: Change[]): string[] => cs.map((c) => c.id);

  it('a workflow that fires a step of another goes after it, whatever the keys sort to (drawdown fires emi)', () => {
    const d = des({ drawdown: wf('drawdowns', { activate: [fire('emis', 'supersede')] }), emi: wf('emis', { supersede: [] }) });
    const changes = [ch('add', 'workflow', 'drawdown'), ch('add', 'workflow', 'emi')];
    expect(ids(firedWorkflowsFirst(changes, d))).toEqual(['workflow:emi', 'workflow:drawdown']);
  });

  it('keeps the order it has when nothing fires across workflows, when the fired one is not in the apply, and in a cycle; other kinds keep their places', () => {
    const plain = des({ a: wf('ta', { go: [] }), b: wf('tb', { go: [fire('ta', 'go')] }) });
    const cs = [ch('add', 'table', 't'), ch('add', 'workflow', 'a'), ch('add', 'workflow', 'b'), ch('add', 'report', 'r')];
    expect(ids(firedWorkflowsFirst(cs, plain))).toEqual(['table:t', 'workflow:a', 'workflow:b', 'report:r']);
    expect(ids(firedWorkflowsFirst([ch('add', 'workflow', 'b')], plain))).toEqual(['workflow:b']);
    const loop = des({ a: wf('ta', { go: [fire('tb', 'go')] }), b: wf('tb', { go: [fire('ta', 'go')] }) });
    expect(ids(firedWorkflowsFirst([ch('add', 'workflow', 'a'), ch('add', 'workflow', 'b')], loop))).toEqual(['workflow:a', 'workflow:b']);
  });

  it('finds a fire inside a for_each and a start effect of a binding', () => {
    const d = des({
      a: { workflow: { bindings: [{ table: 'ta', startEffects: [{ key: 'e', kind: 'for_each', effect: fire('tz', 'go') }] }], version: { startEffects: [] } }, transitions: {} },
      z: wf('tz', { go: [] }),
    });
    expect(ids(firedWorkflowsFirst([ch('add', 'workflow', 'a'), ch('add', 'workflow', 'z')], d))).toEqual(['workflow:z', 'workflow:a']);
  });
});
