import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadFixture, withLateFeeUses } from './__fixtures__/load.ts';
import { lintPackage } from './lint.ts';
import type { PackageModel } from './model.ts';
import { parsePackage } from './parse.ts';
import { renderPackage } from './render.ts';
import { buildRefGraph } from './refs.ts';
import { RENAME_KINDS } from './schemas/renames.ts';
import { renameInModel } from './rename.ts';

const model = (): PackageModel => withLateFeeUses(structuredClone(parsePackage(loadFixture()).model));
const refs = (m: PackageModel, id: string): number => buildRefGraph(m).edges.filter((e) => e.to === id).length;

describe('[platform] rename in the package model', () => {
  it('renames a column everywhere the graph reads it, rekeys it, and journals it; the input model is not changed', () => {
    const m = model();
    const snap = structuredClone(m);
    const before = refs(m, 'column:car_handovers.reg_no');
    const r = renameInModel(m, 'column', 'car_handovers.reg_no', 'car_handovers.plate');
    assert.ok(r.ok);
    assert.deepEqual(m, snap);
    assert.equal(refs(r.model, 'column:car_handovers.plate'), before);
    assert.equal(refs(r.model, 'column:car_handovers.reg_no'), 0);
    assert.equal(r.references, before);
    assert.deepEqual(r.model.renames.at(-1), { kind: 'column', from: 'car_handovers.reg_no', to: 'car_handovers.plate' });
    assert.deepEqual(r.model.renames.slice(0, -1), m.renames);
    assert.deepEqual(lintPackage(r.model).filter((i) => i.severity === 'error'), []);
  });

  it('renames a table: record, key, qualified column paths and the bindings that name it', () => {
    const r = renameInModel(model(), 'table', 'car_handovers', 'drops');
    assert.ok(r.ok);
    assert.ok(r.model.tables.drops && !r.model.tables.car_handovers);
    assert.equal(r.model.tables.drops!.table.key, 'drops');
    assert.equal(r.model.workflows.car_handover!.workflow.bindings[0]!.table, 'drops');
    assert.equal(r.model.workflows.car_handover!.workflow.stateLocks[0]!.column, 'drops.reg_no');
    assert.equal(r.model.tables.drops!.table.columns.find((c) => c.key === 'status')!.key, 'status');
    assert.deepEqual(lintPackage(r.model).filter((i) => i.severity === 'error'), []);
  });

  it('refuses an existing target, a missing source, a system key, a malformed key, a moved parent and an unknown kind', () => {
    const m = model();
    const reason = (kind: string, from: string, to: string): string | undefined => {
      const r = renameInModel(m, kind, from, to);
      return r.ok ? undefined : r.reason;
    };
    assert.equal(reason('column', 'car_handovers.notes', 'car_handovers.days_late'), 'exists');
    assert.equal(reason('column', 'car_handovers.nope', 'car_handovers.x'), 'missing');
    assert.equal(reason('column', 'car_handovers.created_by', 'car_handovers.x'), 'system');
    assert.equal(reason('role', 'admin', 'boss'), 'system');
    assert.equal(reason('table', 'car_handovers', 'Bad Key'), 'invalid');
    assert.equal(reason('column', 'car_handovers.status', 'fee_schemes.status'), 'invalid');
    assert.equal(reason('column', 'car_handovers.notes', 'car_handovers.notes'), 'exists');
    assert.equal(reason('widget', 'a', 'b'), 'kind');
  });

  it('handles every journal kind on the fixture', () => {
    const cases: Record<string, [string, string]> = {
      table: ['car_handovers', 'drops'], column: ['car_handovers.reg_no', 'car_handovers.plate'], workflow: ['car_handover', 'car_drop'],
      state: ['car_handover.pending_receive', 'car_handover.waiting'], transition: ['car_handover.receive', 'car_handover.accept'], form: ['receive_form', 'drop_form'],
      function: ['odo_check', 'odo_verify'], rule: ['late_fee', 'late_charge'], report: ['handovers_by_hub', 'drops_by_hub'], connector: ['crm', 'leads_crm'],
      operation: ['crm.search_lead', 'crm.find_lead'], role: ['hub_manager', 'hub_lead'],
    };
    assert.deepEqual(Object.keys(cases).sort(), [...RENAME_KINDS].sort());
    for (const [kind, [from, to]] of Object.entries(cases)) {
      const r = renameInModel(model(), kind, from, to);
      assert.ok(r.ok, kind);
      // through the files, as the CLI writes them: the keys inside the files must agree with their names
      const again = parsePackage(renderPackage(r.model));
      assert.deepEqual([...again.issues, ...lintPackage(again.model)].filter((i) => i.severity === 'error'), [], kind);
    }
  });

  it('refuses the keys the server refuses (case, reserved words, Postgres system columns, length) for a column and a table', () => {
    const m = model();
    const long = `a${'b'.repeat(69)}`;
    for (const bad of ['Plate', 'id', 'ctid', 'xmin', 'select', long, 'pg_x', 'd_x', '_x']) {
      const c = renameInModel(m, 'column', 'car_handovers.reg_no', `car_handovers.${bad}`);
      assert.ok(!c.ok && c.reason === (['id', 'ctid', 'xmin', 'select', 'pg_x', 'd_x'].includes(bad) ? 'reserved' : 'invalid'), `column ${bad}`);
      // `id`, `ctid` and `xmin` are fixed COLUMN keys only; a table may use them
      if (['id', 'ctid', 'xmin'].includes(bad)) continue;
      const t = renameInModel(m, 'table', 'car_handovers', bad);
      assert.ok(!t.ok && (t.reason === 'invalid' || t.reason === 'reserved'), `table ${bad}`);
    }
    for (const kind of ['form', 'role', 'rule', 'function', 'report']) {
      const from = { form: 'receive_form', role: 'hub_manager', rule: 'late_fee', function: 'odo_check', report: 'handovers_by_hub' }[kind]!;
      const r = renameInModel(m, kind, from, 'Upper');
      assert.ok(!r.ok && r.reason === 'invalid', kind);
    }
  });

  // The oracle is plain text: every place the old key still appears in the written package, found by searching the files, not by the reference graph.
  const leftovers = (m: PackageModel, needle: RegExp): string[] =>
    [...renderPackage(m)].filter(([path, text]) => path !== 'workspace/renames.yaml' && needle.test(text)).map(([path]) => path);

  it('a state rename changes the value of the status column choice and keeps its label', () => {
    const r = renameInModel(model(), 'state', 'car_handover.pending_receive', 'car_handover.waiting');
    assert.ok(r.ok);
    const status = r.model.tables.car_handovers!.table.columns.find((c) => c.key === 'status')!;
    const choices = (status.options as { choices: { label: string; value: string }[] }).choices;
    assert.deepEqual(choices[0], { label: 'Pending receive', value: 'waiting' });
    assert.deepEqual(choices[1], { label: 'Received', value: 'received' });
  });

  it('a column rename follows a previous input of a row check, and leaves the other columns of the check alone', () => {
    const m = model();
    const check = m.tables.car_handovers!.table.checks![0]!;
    check.inputs = { was: { previous: 'reg_no' }, now: { column: 'reg_no' }, other: { previous: 'odometer_in' } } as typeof check.inputs;
    const r = renameInModel(m, 'column', 'car_handovers.reg_no', 'car_handovers.plate');
    assert.ok(r.ok);
    assert.deepEqual(r.model.tables.car_handovers!.table.checks![0]!.inputs, { was: { previous: 'plate' }, now: { column: 'plate' }, other: { previous: 'odometer_in' } });
    assert.deepEqual(lintPackage(r.model).filter((i) => i.code === 'unresolved_ref'), []);
  });

  it('a column rename also follows {{row.<key>}} templates and leaves no other text mention of the old key', () => {
    const r = renameInModel(model(), 'column', 'car_handovers.reg_no', 'car_handovers.plate');
    assert.ok(r.ok);
    assert.deepEqual(leftovers(r.model, /\breg_no\b/), []);
    const text = renderPackage(r.model).get('workflows/car_handover/transitions/receive.yaml')!;
    assert.match(text, /\{\{row\.plate\}\}/);
  });

  it('a {{row.<key>}} of another column is not touched', () => {
    const r = renameInModel(model(), 'column', 'car_handovers.days_late', 'car_handovers.lateness');
    assert.ok(r.ok);
    assert.match(renderPackage(r.model).get('workflows/car_handover/transitions/receive.yaml')!, /\{\{row\.reg_no\}\}/);
  });

  it('a state rename follows the state key a view filters the status column on', () => {
    // the fixture's view holds no status filter (an apply cannot yet create a view on a status column the binding makes); the model gets one here
    const m = model();
    m.tables.car_handovers!.views.pending!.filters = [{ column: 'status', op: 'eq', value: 'pending_receive' }];
    const r = renameInModel(m, 'state', 'car_handover.pending_receive', 'car_handover.waiting');
    assert.ok(r.ok);
    assert.deepEqual(leftovers(r.model, /\bpending_receive\b/), []);
    assert.deepEqual(r.model.tables.car_handovers!.views.pending!.filters[0], { column: 'status', op: 'eq', value: 'waiting' });
  });
  it('a column rename follows row.<key> text in the table\'s forms (prefill, visible_if, required_if, read_only_if, action inputs) and leaves other columns and labels alone', () => {
    const m = model();
    const form = m.forms.receive_form!;
    const f = form.sections[0]!.fields[0]! as unknown as Record<string, unknown>;
    f.prefill = 'row.reg_no';
    f.visible_if = { '==': [{ var: 'row.reg_no' }, 'x'] };
    f.required_if = { '!=': [{ var: 'row.reg_no' }, null] };
    f.read_only_if = { '==': [{ var: 'row.reg_no' }, 'y'] };
    (form.sections[0]!.fields[1]! as unknown as Record<string, unknown>).prefill = 'row.notes';
    form.sections[0]!.visible_if = { var: 'row.reg_no' };
    form.actions[0]!.inputs = { plate: '{{row.reg_no}}', other: 'row.notes' };
    form.actions[0]!.when = { var: 'row.reg_no' };
    const r = renameInModel(m, 'column', 'car_handovers.reg_no', 'car_handovers.plate');
    assert.ok(r.ok);
    const out = r.model.forms.receive_form!;
    const g = out.sections[0]!.fields[0]! as unknown as Record<string, unknown>;
    assert.equal(g.prefill, 'row.plate');
    assert.deepEqual(g.visible_if, { '==': [{ var: 'row.plate' }, 'x'] });
    assert.deepEqual(g.required_if, { '!=': [{ var: 'row.plate' }, null] });
    assert.deepEqual(g.read_only_if, { '==': [{ var: 'row.plate' }, 'y'] });
    assert.deepEqual(out.sections[0]!.visible_if, { var: 'row.plate' });
    assert.deepEqual(out.actions[0]!.inputs, { plate: '{{row.plate}}', other: 'row.notes' });
    assert.deepEqual(out.actions[0]!.when, { var: 'row.plate' });
    assert.equal((out.sections[0]!.fields[1]! as unknown as Record<string, unknown>).prefill, 'row.notes');
    assert.deepEqual(leftovers(r.model, /\breg_no\b/), []);
  });

  it('a form field\'s rules.expression and rules.text follow a column rename; other rules members stay', () => {
    const m = model();
    const fields = m.forms.receive_form!.sections[0]!.fields as unknown as Record<string, unknown>[];
    fields[0]!.rules = { expression: { '*': [{ var: 'row.reg_no' }, 2] }, options: ['row.reg_no'] };
    fields[1]!.rules = { text: 'Plate {{row.reg_no}} / row.notes' };
    const r = renameInModel(m, 'column', 'car_handovers.reg_no', 'car_handovers.plate');
    assert.ok(r.ok);
    const out = r.model.forms.receive_form!.sections[0]!.fields as unknown as Record<string, Record<string, unknown>>;
    assert.deepEqual(out[0]!.rules, { expression: { '*': [{ var: 'row.plate' }, 2] }, options: ['row.reg_no'] });
    assert.equal((out[1]!.rules as Record<string, unknown>).text, 'Plate {{row.plate}} / row.notes');
  });

  it('a form field\'s rules.path, rules.inputs and function bindings follow on this table; a binding on another table keeps its column', () => {
    const m = model();
    const other = m.tables.fee_schemes!.table;
    other.columns.push({ ...structuredClone(m.tables.car_handovers!.table.columns.find((c) => c.key === 'reg_no')!), key: 'reg_no' });
    const fields = m.forms.receive_form!.sections[0]!.fields as unknown as Record<string, unknown>[];
    fields[0]!.rules = { path: 'row.reg_no', inputs: { n: '{{row.reg_no}}', fixed: 'row.reg_no_x' } };
    fields[1]!.rules = {
      function: {
        functionId: 'f',
        versionId: null,
        bindings: [
          { name: 'p', kind: 'lookup', table: 'fee_schemes', column: 'reg_no' },
          { name: 'c', kind: 'lookup', table: 'car_handovers', column: 'reg_no' },
        ],
      },
    };
    const r = renameInModel(m, 'column', 'car_handovers.reg_no', 'car_handovers.plate');
    assert.ok(r.ok);
    const out = r.model.forms.receive_form!.sections[0]!.fields as unknown as Record<string, Record<string, unknown>>;
    assert.deepEqual(out[0]!.rules, { path: 'row.plate', inputs: { n: '{{row.plate}}', fixed: 'row.reg_no_x' } });
    assert.deepEqual((out[1]!.rules as { function: { bindings: unknown[] } }).function.bindings, [
      { name: 'p', kind: 'lookup', table: 'fee_schemes', column: 'reg_no' },
      { name: 'c', kind: 'lookup', table: 'car_handovers', column: 'plate' },
    ]);
  });

  it('a link_filter of a link field to the renamed table follows, in a form of another table too (bare vars; form.<field> stays)', () => {
    const m = model();
    m.forms.receive_form!.table = 'fee_schemes';
    const f = m.forms.receive_form!.sections[0]!.fields[0]! as unknown as Record<string, unknown>;
    f.rules = { table: 'car_handovers', link_filter: { and: [{ '==': [{ var: 'reg_no' }, { var: 'form.reg_no' }] }, { in: [{ var: ['reg_no'] }, ['a']] }] } };
    const r = renameInModel(m, 'column', 'car_handovers.reg_no', 'car_handovers.plate');
    assert.ok(r.ok);
    const g = r.model.forms.receive_form!.sections[0]!.fields[0]! as unknown as { rules: { link_filter: unknown } };
    assert.deepEqual(g.rules.link_filter, { and: [{ '==': [{ var: 'plate' }, { var: 'form.reg_no' }] }, { in: [{ var: ['plate'] }, ['a']] }] });
  });

  it('a bound link field (no rules.table) follows through its link column; a link column to another table does not', () => {
    const m = model();
    m.forms.receive_form!.table = 'fee_schemes';
    m.tables.fee_schemes!.table.columns.push({ key: 'car', label: 'Car', position: 4, type: 'link', link: { table: 'car_handovers', onDelete: 'restrict' } });
    m.tables.fee_schemes!.table.columns.push({ key: 'self', label: 'Self', position: 5, type: 'link', link: { table: 'fee_schemes', onDelete: 'restrict' } });
    const fields = m.forms.receive_form!.sections[0]!.fields as unknown as Record<string, unknown>[];
    const lf = { '==': [{ var: 'reg_no' }, 1] };
    fields[0] = { key: 'c1', column: 'car', rules: { link_filter: structuredClone(lf) } };
    fields[1] = { key: 'c2', column: 'self', rules: { link_filter: structuredClone(lf) } };
    const r = renameInModel(m, 'column', 'car_handovers.reg_no', 'car_handovers.plate');
    assert.ok(r.ok);
    const out = r.model.forms.receive_form!.sections[0]!.fields as unknown as { rules: { link_filter: unknown } }[];
    assert.deepEqual(out[0]!.rules.link_filter, { '==': [{ var: 'plate' }, 1] });
    assert.deepEqual(out[1]!.rules.link_filter, lf);
  });

  it('templates inside a function binding (expr, filters[].value) follow in a form of this table; a lookup binding of this table follows in a form of another table, its own columns stay', () => {
    const m = model();
    const fn = (table: string) => ({ functionId: 'f', versionId: null, bindings: [{ name: 'p', kind: 'lookup', table, column: 'reg_no', expr: '{{row.reg_no}}', filters: [{ column: 'reg_no', op: 'eq', value: '{{row.reg_no}}' }] }] });
    m.tables.fee_schemes!.table.columns.push({ ...structuredClone(m.tables.car_handovers!.table.columns.find((c) => c.key === 'reg_no')!), key: 'reg_no' });
    const fields = m.forms.receive_form!.sections[0]!.fields as unknown as Record<string, unknown>[];
    fields[1]!.rules = { function: fn('fee_schemes') };
    const own = renameInModel(m, 'column', 'car_handovers.reg_no', 'car_handovers.plate');
    assert.ok(own.ok);
    const b = (own.model.forms.receive_form!.sections[0]!.fields[1]! as unknown as { rules: { function: { bindings: Record<string, unknown>[] } } }).rules.function.bindings[0]!;
    assert.deepEqual(b, { name: 'p', kind: 'lookup', table: 'fee_schemes', column: 'reg_no', expr: '{{row.plate}}', filters: [{ column: 'reg_no', op: 'eq', value: '{{row.plate}}' }] });

    // the same fixture, a form of another table that looks the renamed table up: the binding follows, the form's own row template does not
    const o = model();
    o.forms.receive_form!.table = 'fee_schemes';
    (o.forms.receive_form!.sections[0]!.fields as unknown as Record<string, unknown>[])[1]!.rules = { function: fn('car_handovers') };
    const other = renameInModel(o, 'column', 'car_handovers.reg_no', 'car_handovers.plate');
    assert.ok(other.ok);
    const ob = (other.model.forms.receive_form!.sections[0]!.fields[1]! as unknown as { rules: { function: { bindings: Record<string, unknown>[] } } }).rules.function.bindings[0]!;
    assert.deepEqual(ob, { name: 'p', kind: 'lookup', table: 'car_handovers', column: 'plate', expr: '{{row.reg_no}}', filters: [{ column: 'plate', op: 'eq', value: '{{row.reg_no}}' }] });
  });

  it('table and workflow files: a `$.row.<key>` path follows; a label, a description and a message that say row.<key> are text', () => {
    const m = model();
    const t = m.tables.car_handovers!.table as unknown as Record<string, unknown>;
    t.description = 'The row.reg_no is the plate';
    t.scopeProbe = { path: '$.row.reg_no', note: 'row.reg_no_x', message: 'row.reg_no', label: 'row.reg_no' };
    const r = renameInModel(m, 'column', 'car_handovers.reg_no', 'car_handovers.plate');
    assert.ok(r.ok);
    const out = r.model.tables.car_handovers!.table as unknown as Record<string, unknown>;
    assert.equal(out.description, 'The row.reg_no is the plate');
    assert.deepEqual(out.scopeProbe, { path: '$.row.plate', note: 'row.reg_no_x', message: 'row.reg_no', label: 'row.reg_no' });
  });

  it('a form of another table keeps its row.<key> text', () => {
    const m = model();
    m.forms.receive_form!.table = 'fee_schemes';
    (m.forms.receive_form!.sections[0]!.fields[0]! as unknown as Record<string, unknown>).prefill = 'row.reg_no';
    const r = renameInModel(m, 'column', 'car_handovers.reg_no', 'car_handovers.plate');
    assert.ok(r.ok);
    assert.equal((r.model.forms.receive_form!.sections[0]!.fields[0]! as unknown as Record<string, unknown>).prefill, 'row.reg_no');
  });

  it('refuses to rename a workflow status column, as the server does', () => {
    const r = renameInModel(model(), 'column', 'car_handovers.status', 'car_handovers.phase');
    assert.ok(!r.ok && r.reason === 'status');
  });

  it('refuses a column of type status even when no workflow names it', () => {
    const m = model();
    m.workflows = {};
    (m.tables.car_handovers!.table.columns.find((c) => c.key === 'status') as unknown as { type: string }).type = 'status';
    const r = renameInModel(m, 'column', 'car_handovers.status', 'car_handovers.phase');
    assert.ok(!r.ok && r.reason === 'status');
  });

  it('row.<link>.<key> in the access scopes of another table follows a rename of the linked table\'s column', () => {
    const m = model();
    m.tables.car_handovers!.access.grants[0]!.scopes = { view: { '==': [{ var: 'row.scheme.grace_days' }, 3] } };
    const r = renameInModel(m, 'column', 'fee_schemes.grace_days', 'fee_schemes.grace');
    assert.ok(r.ok);
    assert.deepEqual(r.model.tables.car_handovers!.access.grants[0]!.scopes, { view: { '==': [{ var: 'row.scheme.grace' }, 3] } });
  });
});
