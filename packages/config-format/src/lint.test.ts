import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadFixture, withLateFeeUses } from './__fixtures__/load.ts';
import { lintPackage } from './lint.ts';
import { renderPackage } from './render.ts';
import type { PackageModel } from './model.ts';
import { parsePackage } from './parse.ts';

const model = (): PackageModel => withLateFeeUses(structuredClone(parsePackage(loadFixture()).model));
const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ scheme: `s${i}`, daily_fee: 1, grace_days: 0 }));
const codes = (m: PackageModel) => lintPackage(m).map((i) => i.code);

describe('[platform] lintPackage', () => {
  it('lint: the fixture package has no issues', () => {
    assert.deepEqual(lintPackage(model()), []);
  });

  it('lint: a reference to a missing column is unresolved_ref with the referencing file path', () => {
    const m = model();
    m.forms.receive_form!.sections[0]!.fields[0]!.column = 'odometer_missing';
    const issues = lintPackage(m).filter((i) => i.code === 'unresolved_ref');
    assert.equal(issues.length, 1);
    assert.equal(issues[0]!.path, 'forms/receive_form.yaml#sections.0.fields.0.column');
    assert.equal(issues[0]!.severity, 'error');
    assert.match(issues[0]!.message, /column:car_handovers\.odometer_missing/);
  });

  it('lint: connector emitter operation and fire_transition transitionKey resolve when they exist, and a non-connector emitter config is not followed', () => {
    const m = model();
    Object.assign(m.workflows.car_handover!.workflow.emitters[0]!, { target: 'connector', config: { operation: 'crm.search_lead' } });
    m.workflows.car_handover!.transitions.close!.commitEffects = [{ key: 'f', kind: 'fire_transition', table: 'car_handovers', transitionKey: 'receive' }];
    assert.deepEqual(lintPackage(m), []);
    Object.assign(m.workflows.car_handover!.workflow.emitters[0]!, { target: 'webhook', config: { operation: 'crm.nope' } });
    assert.deepEqual(lintPackage(m), []);
    m.workflows.car_handover!.transitions.close!.commitEffects = [{ key: 'u', kind: 'update_row', table: 'car_handovers', transitionKey: 'nope' }];
    assert.deepEqual(lintPackage(m), [], 'only a fire_transition effect names a transition');
  });

  it('lint: a systemOnly step with transforms, pre-calls or a form is system_only_shape, as the deploy refuses it', () => {
    const m = withLateFeeUses(model());
    const tr = m.workflows.car_handover!.transitions.receive!;
    const paths = () => lintPackage(m).filter((i) => i.code === 'system_only_shape').map((i) => i.path.split('#')[1]);
    assert.deepEqual(paths(), [], 'a step anyone may fire may carry all three');
    tr.systemOnly = true;
    assert.deepEqual(paths(), ['formKey', 'preCalls', 'transforms']);
    assert.match(lintPackage(m).find((i) => i.path.endsWith('#transforms'))!.message, /A systemOnly transition cannot have transforms \('receive'\)/);
    tr.formKey = null;
    tr.preCalls = [];
    assert.deepEqual(paths(), ['transforms']);
    tr.transforms = [];
    assert.deepEqual(paths(), []);
  });

  it('lint: a for_each effect runs create_row or fire_transition only', () => {
    const m = model();
    const each = (effect: Record<string, unknown>) => [{ key: 'each', kind: 'for_each', table: '', over: 'transforms.plan.items', effect }] as never;
    m.workflows.car_handover!.transitions.close!.commitEffects = each({ key: 'c', kind: 'create_row', table: 'car_handovers', values: {} });
    assert.deepEqual(codes(m), []);
    for (const kind of ['ledger_post', 'for_each', 'update_row']) {
      m.workflows.car_handover!.transitions.close!.commitEffects = each({ key: 'x', kind, table: '' });
      const issues = lintPackage(m).filter((i) => i.code === 'for_each_inner_kind');
      assert.equal(issues.length, 1, kind);
      assert.equal(issues[0]!.path, 'workflows/car_handover/transitions/close.yaml#commitEffects.0.effect.kind');
    }
  });

  it('lint: a report filter the build would refuse is invalid_filter, with where it is', () => {
    const at = (over: Record<string, unknown>, cols: Record<string, unknown>[] = []) => {
      const m = model();
      m.tables.car_handovers!.table.columns.push({ key: 'due_on', label: 'Due on', type: 'date' } as never, ...(cols as never[]));
      Object.assign(m.reports.handovers_by_hub!.definition, over);
      return lintPackage(m).filter((i) => i.code === 'invalid_filter').map((i) => i.path);
    };
    const f = (column: string, op: string, value?: unknown) => ({ column, op, value });
    const file = 'reports/handovers_by_hub.yaml#definition';
    assert.deepEqual(at({ filters: [f('due_on', 'lt', { relative: 'today' }), f('created_at', 'gte', { relative: 'this_month' }), f('due_on', 'is_empty')] }), []);
    assert.deepEqual(at({ filters: [f('due_on', 'lt', { relative: 'next_decade' })] }), [`${file}.filters.0.value`]);
    assert.deepEqual(at({ filters: [{ any: [f('due_on', 'is_empty'), f('due_on', 'contains', 'x')] }] }), [`${file}.filters.0.any.1.op`]);
    assert.deepEqual(at({ measures: [{ key: 'n', label: 'N', fn: 'count', where: [f('created_at', 'eq', 'yesterday')] }] }), [`${file}.measures.0.where.0.value`]);
    // a column of a joined table is checked by its own type; one the package does not hold is the reference check's business
    const joins = [{ as: 'h', from: 'source', link: 'fee' }];
    const link = [{ key: 'fee', label: 'Fee', type: 'link', link: { table: 'fee_schemes' } }];
    assert.deepEqual(at({ joins, filters: [f('h.daily_fee', 'gt', 1)] }, link), []);
    assert.deepEqual(at({ joins, filters: [f('h.daily_fee', 'gt', { relative: 'today' })] }, link), [`${file}.filters.0.value`]);
    assert.deepEqual(at({ filters: [f('nope', 'gt', 1), f('zz.nope', 'gt', 1)] }), []);
  });

  it('lint: every kind of reference is checked', () => {
    const missing: Array<[string, (m: PackageModel) => void, string]> = [
      ['a role', (m) => void (m.tables.car_handovers!.access.grants[0]!.role = 'nobody'), 'tables/car_handovers/access.yaml#grants.0.role'],
      ['a function', (m) => void (m.workflows.car_handover!.transitions.receive!.checks[0]!.function!.functionId = 'nope'), 'workflows/car_handover/transitions/receive.yaml#checks.0.function.functionId'],
      ['a rule', (m) => void (m.tables.car_handovers!.table.columns.find((c) => c.calc)!.calc!.rule = 'nope'), 'tables/car_handovers/table.yaml#columns.3.calc.rule'],
      ['an operation', (m) => void (m.forms.receive_form!.actions[0]!.operation = 'crm.nope'), 'forms/receive_form.yaml#actions.0.operation'],
      ['a form', (m) => void (m.workflows.car_handover!.transitions.receive!.formKey = 'nope'), 'workflows/car_handover/transitions/receive.yaml#formKey'],
      ['a state', (m) => void (m.workflows.car_handover!.transitions.close!.toStateKey = 'nope'), 'workflows/car_handover/transitions/close.yaml#toStateKey'],
      ['a table', (m) => void (m.inflows.crm_leads!.sync.table = 'nope'), 'inflows/crm_leads/sync.yaml#table'],
      ['a module', (m) => void (m.tables.fee_schemes!.table.module = 'nope'), 'tables/fee_schemes/table.yaml#module'],
      ['a view column', (m) => void (m.tables.car_handovers!.views.pending!.sorts[0]!.column = 'nope'), 'tables/car_handovers/views/pending.yaml#sorts.0.column'],
      ['a report column', (m) => void (m.reports.handovers_by_hub!.definition.dimensions[0]!.ref = 'nope'), 'reports/handovers_by_hub.yaml#definition.dimensions.0.ref'],
      ['a state-lock column', (m) => void (m.workflows.car_handover!.workflow.stateLocks[0]!.column = 'car_handovers.nope'), 'workflows/car_handover/workflow.yaml#stateLocks.0.column'],
      ['a connector emitter operation', (m) => void Object.assign(m.workflows.car_handover!.workflow.emitters[0]!, { target: 'connector', config: { operation: 'crm.nope' } }), 'workflows/car_handover/workflow.yaml#emitters.0.config.operation'],
      ['a fire_transition effect', (m) => void (m.workflows.car_handover!.transitions.close!.commitEffects = [{ key: 'f', kind: 'fire_transition', table: 'car_handovers', transitionKey: 'nope' }]), 'workflows/car_handover/transitions/close.yaml#commitEffects.0.transitionKey'],
      ['an access-test role', (m) => void (m.accessTests.driver_cannot_read_phone!.role = 'nope'), 'tests/access/driver_cannot_read_phone.yaml#role'],
    ];
    for (const [what, mutate, path] of missing) {
      const m = model();
      mutate(m);
      const hit = lintPackage(m).filter((i) => i.code === 'unresolved_ref').map((i) => i.path);
      assert.ok(hit.includes(path), `${what}: ${hit.join(', ')}`);
      assert.equal(hit[0], path, what);
    }
  });

  it('lint: the system roles owner, admin and member need no role file', () => {
    const m = model();
    m.workflows.car_handover!.transitions.close!.allowedRoles = ['owner', 'admin', 'member', 'hub_manager'];
    assert.deepEqual(codes(m), []);
  });

  it('lint: a link cell naming a row that does not exist is unresolved_ref', () => {
    const m = model();
    m.tables.fee_schemes!.table.columns.push({ key: 'fallback', label: 'Fallback', position: 4, type: 'link', link: { table: 'fee_schemes', onDelete: 'restrict' } });
    m.tables.fee_schemes!.rows!.rows[0]!.fallback = 'slab_missing';
    const issues = lintPackage(m).filter((i) => i.code === 'unresolved_ref');
    assert.deepEqual(issues.map((i) => i.path), ['tables/fee_schemes/rows.yaml#rows.0.fallback']);
  });

  it('lint: config table with 5001 rows is config_too_many_rows', () => {
    const m = model();
    m.tables.fee_schemes!.rows = { rows: rows(5001) };
    const issues = lintPackage(m).filter((i) => i.code === 'config_too_many_rows');
    assert.equal(issues.length, 1);
    assert.equal(issues[0]!.path, 'tables/fee_schemes/rows.csv');
  });

  it('lint: config table with 5000 rows is not config_too_many_rows', () => {
    const m = model();
    m.tables.fee_schemes!.rows = { rows: rows(5000) };
    assert.deepEqual(codes(m), []);
  });

  it('lint: config table with a masked column is config_personal_column', () => {
    const m = model();
    m.tables.fee_schemes!.table.columns.push({ key: 'phone', label: 'Phone', position: 4, type: 'phone', mask: { kind: 'last', n: 4 } });
    const issues = lintPackage(m).filter((i) => i.code === 'config_personal_column');
    assert.deepEqual(issues.map((i) => i.path), ['tables/fee_schemes/table.yaml#columns.3']);
  });

  it('lint: rows issues name the rows file that renderPackage writes, at the yaml/csv boundary', () => {
    for (const n of [200, 201]) {
      const m = model();
      m.tables.fee_schemes!.rows = { rows: [...rows(n - 1), { scheme: 's0', daily_fee: 1, grace_days: 0 }] };
      const dup = lintPackage(m).filter((i) => i.code === 'duplicate_key');
      assert.equal(dup.length, 1);
      const file = dup[0]!.path.split('#')[0]!;
      assert.equal(file, n === 200 ? 'tables/fee_schemes/rows.yaml' : 'tables/fee_schemes/rows.csv');
      assert.ok(renderPackage(m).has(file), `${file} is written by render`);
    }
  });

  it('lint: config table with a file or photo column is config_file_column', () => {
    for (const type of ['file', 'photo_checklist'] as const) {
      const m = model();
      m.tables.fee_schemes!.table.columns.push({ key: 'doc', label: 'Doc', position: 4, type });
      assert.deepEqual(codes(m), ['config_file_column'], type);
    }
  });

  it('lint: config row linking to an operational table is config_links_operational', () => {
    const m = model();
    m.tables.fee_schemes!.table.columns.push({ key: 'car', label: 'Car', position: 4, type: 'link', link: { table: 'car_handovers', onDelete: 'restrict' } });
    m.tables.fee_schemes!.rows!.rows[0]!.car = 'CH-1';
    const issues = lintPackage(m).filter((i) => i.code === 'config_links_operational');
    assert.deepEqual(issues.map((i) => i.path), ['tables/fee_schemes/table.yaml#columns.3.link.table']);
  });

  it('lint: a config table needs a row key that is a column and present in every row', () => {
    const noKey = model();
    delete noKey.tables.fee_schemes!.table.rowKey;
    assert.deepEqual(lintPackage(noKey).filter((i) => i.code === 'config_no_row_key').map((i) => i.path), ['tables/fee_schemes/table.yaml']);
    const notColumn = model();
    notColumn.tables.fee_schemes!.table.rowKey = 'nope';
    assert.ok(lintPackage(notColumn).some((i) => i.code === 'config_no_row_key' && i.path === 'tables/fee_schemes/table.yaml#rowKey'));
    const blankRow = model();
    delete blankRow.tables.fee_schemes!.rows!.rows[1]!.scheme;
    assert.deepEqual(lintPackage(blankRow).filter((i) => i.code === 'config_no_row_key').map((i) => i.path), ['tables/fee_schemes/rows.yaml#rows.1']);
  });

  it('lint: two rows with the same row key are duplicate_key', () => {
    const m = model();
    m.tables.fee_schemes!.rows!.rows.push({ scheme: 'slab_premium', daily_fee: 1, grace_days: 0 });
    const issues = lintPackage(m).filter((i) => i.code === 'duplicate_key');
    assert.deepEqual(issues.map((i) => i.path), ['tables/fee_schemes/rows.yaml#rows.2.scheme']);
  });

  it('lint: two grants for one role and two column accesses for one (column, role) are duplicate_key', () => {
    const m = model();
    const a = m.tables.car_handovers!.access;
    a.grants.push({ ...a.grants[0]! });
    a.columns.push({ ...a.columns[0]! });
    assert.deepEqual(lintPackage(m).filter((i) => i.code === 'duplicate_key').map((i) => i.path).sort(), ['tables/car_handovers/access.yaml#columns', 'tables/car_handovers/access.yaml#grants']);
  });

  it('lint: duplicate column, state and check keys are duplicate_key', () => {
    const m = model();
    m.tables.car_handovers!.table.columns.push({ ...m.tables.car_handovers!.table.columns[0]! });
    m.workflows.car_handover!.workflow.states.push({ ...m.workflows.car_handover!.workflow.states[0]! });
    const t = m.workflows.car_handover!.transitions.receive!;
    t.checks.push({ ...t.checks[0]! });
    const paths = lintPackage(m).filter((i) => i.code === 'duplicate_key').map((i) => i.path).sort();
    assert.deepEqual(paths, ['tables/car_handovers/table.yaml', 'workflows/car_handover/transitions/receive.yaml', 'workflows/car_handover/workflow.yaml']);
  });

  it('lint: rows on a table that is not config data are rows_not_config', () => {
    const m = model();
    m.tables.car_handovers!.rows = { rows: [] };
    assert.deepEqual(lintPackage(m).filter((i) => i.code === 'rows_not_config').map((i) => i.path), ['tables/car_handovers/rows.yaml']);
  });

  it('lint: a previous input of a row check that names a missing column is unresolved_ref', () => {
    const m = model();
    const check = m.tables.car_handovers!.table.checks![0]!;
    check.inputs = { was: { previous: 'no_such_col' }, ok: { previous: 'odometer_in' } } as typeof check.inputs;
    const issues = lintPackage(m).filter((i) => i.code === 'unresolved_ref');
    assert.deepEqual(issues.map((i) => i.path), ['tables/car_handovers/table.yaml#checks.0.inputs.was.previous']);
  });

  it('lint: a pinned rule version is a warning, a null pin is not', () => {
    const m = model();
    m.tables.car_handovers!.table.columns.find((c) => c.calc)!.calc!.pin = 3;
    (m.workflows.car_handover!.transitions.receive!.transforms[0] as { pin: number }).pin = 2;
    const issues = lintPackage(m).filter((i) => i.code === 'pinned_rule_version');
    assert.deepEqual(issues.map((i) => [i.path, i.severity]), [
      ['tables/car_handovers/table.yaml#columns.3.calc.pin', 'warning'],
      ['workflows/car_handover/transitions/receive.yaml#transforms.0.pin', 'warning'],
    ]);
    assert.deepEqual(lintPackage(model()).filter((i) => i.code === 'pinned_rule_version'), []);

    const more = model();
    more.tables.car_handovers!.table.checks![0]!.pin = 4;
    more.inflows.crm_leads!.mapping.mapping[0]!.transform = { rule: 'late_fee', pin: 5, inputs: {} };
    assert.deepEqual(lintPackage(more).filter((i) => i.code === 'pinned_rule_version').map((i) => i.path), [
      'tables/car_handovers/table.yaml#checks.0.pin',
      'inflows/crm_leads/mapping.yaml#mapping.0.transform.pin',
    ]);
  });

  it('lint: a ${...} that is not an UPPER_SNAKE name is placeholder_name_invalid', () => {
    for (const bad of ['${lower}', '${}', '${1ABC}', '${HAS SPACE}', 'x ${A-B} y']) {
      const m = model();
      m.connectors.crm!.connector.baseUrl = bad;
      const issues = lintPackage(m).filter((i) => i.code === 'placeholder_name_invalid');
      assert.deepEqual(issues.map((i) => i.path), ['connectors/crm/connector.yaml#baseUrl'], bad);
    }
    const ok = model();
    ok.connectors.crm!.connector.baseUrl = 'https://${CRM_HOST}/v${API_VERSION}';
    assert.deepEqual(codes(ok), []);
  });

  it('lint: a ${...} in the source of a code rule is not a placeholder', () => {
    const m = model();
    m.rules.late_fee!.rule = { ...m.rules.late_fee!.rule, kind: 'code', body: { language: 'js', source: 'return `${days}`;' } } as never;
    assert.deepEqual(codes(m), []);
  });

  it('lint: a ${...} in the source of a function is not a placeholder', () => {
    const m = model();
    m.functions.odo_check!.code = 'export default (i) => `${i.a}`;\n';
    assert.deepEqual(codes(m), []);
  });
});
