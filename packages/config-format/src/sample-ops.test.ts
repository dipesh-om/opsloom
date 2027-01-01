import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { readTree } from '../../../scripts/config-as-code/conformance/support.ts';
import { unmaskMatrix, accessKey } from './access-matrix.ts';
import { lintPackage } from './lint.ts';
import { parsePackage } from './parse.ts';
import { renderPackage } from './render.ts';
import { scanSecrets } from './secrets-scan.ts';

// The Sample Ops package (examples/sample-ops): a fictional field-service workspace that is the platform's demo, e2e fixture and conformance input.
const DIR = join(import.meta.dirname, '../../../examples/sample-ops');
const USER_COLUMN_TYPES = [
  'text', 'long_text', 'email', 'url', 'phone', 'number', 'currency', 'date', 'datetime', 'checkbox', 'single_select', 'multi_select', 'member', 'link', 'file', 'photo_checklist', 'location', 'status',
];
const files = readTree(DIR);
const pkg = new Map([...files].filter(([p]) => p !== 'README.md' && !p.startsWith('e2e/')) /* e2e/ holds the kit's tests, not package files */);
const { model, issues } = parsePackage(pkg);
const cols = (t: string) => model.tables[t]!.table.columns;

describe('[platform] sample-ops package', () => {
  it('parses without issues, lints clean and renders back byte for byte', () => {
    assert.deepEqual(issues, []);
    assert.deepEqual(lintPackage(model), []);
    const out = renderPackage(model);
    assert.deepEqual([...out.keys()], [...pkg.keys()]);
    for (const [path, text] of pkg) assert.equal(out.get(path), text, path);
    assert.deepEqual(scanSecrets(pkg), []);
  });

  it('holds every user column type, a link, a calc column, a row check and a retired choice', () => {
    const types = new Set(Object.values(model.tables).flatMap((t) => t.table.columns.map((c) => c.type)));
    for (const t of USER_COLUMN_TYPES) assert.ok(types.has(t as never), `no column of type ${t}`);
    assert.ok(cols('work_orders').some((c) => c.type === 'link' && c.link?.table === 'sites'));
    assert.ok(cols('work_orders').some((c) => c.calc?.rule === 'labour_cost'));
    assert.ok(cols('work_orders').some((c) => c.calc?.rule === 'sla_band'));
    assert.ok((model.tables.work_orders!.table.checks ?? []).length > 0);
    const priority = cols('work_orders').find((c) => c.key === 'priority')!;
    assert.ok((priority.options as { choices: { value: string; archived?: boolean }[] }).choices.some((c) => c.value === 'urgent_legacy' && c.archived));
    const sla = model.tables.sla_policies!;
    assert.equal(sla.table.data, 'config');
    assert.ok((sla.rows?.rows.length ?? 0) > 0);
  });

  it('has roles dispatcher, technician, supervisor, finance and viewer (and the system role member an export always lists) with region scope', () => {
    assert.deepEqual(Object.keys(model.roles).sort(), ['dispatcher', 'finance', 'member', 'region_editor', 'region_viewer', 'supervisor', 'technician', 'viewer']);
    assert.ok(model.attributes.some((a) => a.key === 'region' && a.type === 'select'));
    const scope = JSON.stringify(model.tables.sites!.access.grants.find((g) => g.role === 'technician')?.scopes);
    assert.ok(scope.includes('actor.attributes.region'), 'a technician sees the sites of their own region');
    assert.equal(model.roles.supervisor!.memberScope, 'team_lead');
    assert.ok(model.attributes.some((a) => a.key === 'team_lead' && a.type === 'member'));
  });

  it('customer_phone is masked for every role but supervisor, who may unmask', () => {
    const unmask = unmaskMatrix(model);
    assert.deepEqual([...unmask].filter((k) => k.endsWith('|customer_phone')), [accessKey('supervisor', 'work_orders', 'customer_phone')]);
    for (const [role, r] of Object.entries(model.roles)) assert.equal(r.permissions.includes('unmask_data'), role === 'supervisor', role);
    for (const [name, t] of Object.entries(model.accessTests)) assert.equal(name, t.key);
  });

  it('the look: every state colour, and each status column holds its workflow states (key, label, colour, order)', () => {
    const colours = (wf: string) => Object.fromEntries(model.workflows[wf]!.workflow.states.map((s) => [s.key, s.color]));
    assert.deepEqual(colours('work_order'), { assigned: '#2563eb', done: '#16a34a', in_progress: '#2563eb', invoiced: '#16a34a', open: '#64748b' });
    assert.deepEqual(colours('inspection'), { approved: '#16a34a', draft: '#64748b', submitted: '#d97706' });
    // The server copies a published workflow's states into its status column (graph.repo.ts statusOptions: initial, normal, final, error; stable within a kind),
    // colour included; a status column that differs makes the next config apply refuse (column_status_workflow).
    const rank: Record<string, number> = { initial: 0, normal: 1, final: 2, error: 3 };
    for (const [table, wf] of [['work_orders', 'work_order'], ['inspections', 'inspection']] as const) {
      const states = model.workflows[wf]!.workflow.states.map((st, i) => ({ st, i })).sort((a, b) => (rank[a.st.kind] ?? 1) - (rank[b.st.kind] ?? 1) || a.i - b.i);
      const want = states.map(({ st }) => ({ value: st.key, label: st.name, ...(st.color ? { color: st.color } : {}) }));
      const status = cols(table).find((c) => c.type === 'status')!;
      assert.deepEqual((status.options as { choices: unknown[] }).choices, want, `${table}.${status.key} must equal the states of ${wf}`);
    }
  });

  it('the look: priority colours, the field_service module icon and the work-order card layout', () => {
    const priority = cols('work_orders').find((c) => c.key === 'priority')!;
    const choices = (priority.options as { choices: { value: string; color?: string }[] }).choices;
    assert.deepEqual(Object.fromEntries(choices.map((c) => [c.value, c.color])), { low: '#64748b', normal: '#64748b', high: '#dc2626', urgent_legacy: '#dc2626' });
    const mod = model.settings.modules!.find((m) => m.key === 'field_service')!;
    assert.equal(mod.icon, 'wrench');
    assert.equal(mod.color, null);
    const sections = model.tables.work_orders!.table.settings!.recordLayout!.sections;
    assert.deepEqual(sections.map((x) => [x.id, x.title, x.columns, x.collapsed === true, x.fields]), [
      ['visit', 'Visit', 2, false, ['title', 'status', 'site', 'asset', 'priority']],
      ['schedule', 'Schedule and people', 2, false, ['scheduled_at', 'technician', 'customer_phone']],
      ['costs', 'Costs and SLA', 2, true, ['labour_hours', 'labour_cost', 'sla_band']],
      ['record-info', 'Record info', 2, true, ['row_no', 'created_at', 'updated_at', 'created_by', 'updated_by']],
    ]);
  });

  it('work_order runs open, assigned, in_progress, done, invoiced with four-eyes on invoice, an SLA timer and a schedule invoker', () => {
    const wf = model.workflows.work_order!;
    assert.deepEqual(wf.workflow.states.map((s) => s.key).sort(), ['assigned', 'done', 'in_progress', 'invoiced', 'open']);
    assert.deepEqual(wf.workflow.states.filter((s) => s.kind === 'initial' || s.kind === 'final').map((s) => s.key).sort(), ['invoiced', 'open']);
    assert.deepEqual(Object.keys(wf.transitions).sort(), ['assign', 'complete', 'invoice', 'start']);
    assert.ok(wf.transitions.invoice!.fourEyes);
    assert.deepEqual(wf.transitions.invoice!.allowedRoles, ['finance']);
    assert.equal(wf.transitions.complete!.formKey, 'complete_work');
    assert.ok(wf.transitions.complete!.checks.length > 0);
    assert.ok(wf.workflow.timers.some((t) => t.stateKey === 'assigned'));
    assert.ok(wf.workflow.invokers.some((i) => i.key === 'daily_digest' && i.kind === 'schedule'));
    assert.ok(wf.workflow.emitters.some((e) => e.target === 'notify'));
    assert.deepEqual(Object.keys(wf.samples).sort(), ['assign_ok', 'complete_needs_signature', 'invoice_needs_second_approver']);
  });

  it('inspection has a photo checklist, a location and an ocr field', () => {
    const types = Object.fromEntries(cols('inspections').map((c) => [c.key, c.type]));
    assert.equal(types.checklist, 'photo_checklist');
    assert.equal(types.gps, 'location');
    assert.equal(types.ocr_text, 'long_text');
    assert.ok(model.workflows.inspection!.transitions.submit!.formKey === 'inspection');
    assert.deepEqual(Object.keys(model.workflows.inspection!.samples), ['submit_ok']);
  });

  it('labour_cost and sla_band have tests; reports work_orders_by_region and sla_breaches exist', () => {
    assert.ok(model.rules.labour_cost!.tests.tests.length > 0);
    assert.ok(model.rules.sla_band!.tests.tests.length > 0);
    assert.ok(model.functions.hours_plausible!.tests.tests.length > 0);
    assert.deepEqual(Object.keys(model.reports).sort(), ['sla_breaches', 'work_orders_by_region']);
  });

  it('parts_supplier has one read and one write operation; site_import is a CSV inflow', () => {
    const ops = Object.values(model.connectors.parts_supplier!.operations);
    assert.equal(ops.filter((o) => o.readOnly).length, 1);
    assert.equal(ops.filter((o) => !o.readOnly).length, 1);
    assert.equal(model.inflows.site_import!.connection.connector, 'csv');
  });

  it('lead_intake is a webhook inflow into leads, deduplicated on the unique lead_ref column', () => {
    const sync = model.inflows.lead_intake!.sync;
    assert.equal(model.inflows.lead_intake!.connection.connector, 'webhook');
    assert.equal(sync.trigger, 'webhook');
    assert.equal(sync.table, 'leads');
    assert.equal(sync.upsertKey, 'lead_ref');
    assert.equal(cols('leads').find((c) => c.key === 'lead_ref')!.unique, true);
  });

  it('no customer-name term, emails on example.test, phones are the synthetic +91900000 set', () => {
    for (const [path, text] of files) {
      assert.ok(!/c[a]rrum|\bVEH-|\bHUB-|\bDP-0/i.test(text), `${path} names a customer term`);
      for (const m of text.matchAll(/[\w.+-]+@([\w.-]+)/g)) assert.equal(m[1], 'example.test', `${path}: ${m[0]}`);
      for (const m of text.matchAll(/\+?\d[\d ]{9,}\d/g)) assert.ok(/^\+?(\d{2} ?)?(0000|900000)/.test(m[0]), `${path}: ${m[0]} is not in the synthetic range`);
    }
  });
});
