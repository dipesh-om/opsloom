// Workspace configuration as code, exporter B (workflows, forms, functions, rules, reports, connectors, inflows) and the service that joins
// exporters A and B in one tenant read transaction. Published versions only; every id becomes a key; no secret value leaves. Fictional data only.
import { randomUUID } from 'node:crypto';
import { diffPackages, lintPackage, parsePackage, renderPackage, scanSecrets, type PackageFiles, type PackageModel } from '@wb/config-format';
import { sql } from 'kysely';
import type { TableDTO } from '@wb/types';
import { DbService } from '../../src/db/db.service';
import type { TenantContext } from '../../src/common/request-context';
import { refusal } from '../../src/modules/config/export/export-common';
import { planChanges } from '../../src/modules/config/apply/apply-plan';
import { ConfigExportService } from '../../src/modules/config/export/config-export.service';
import { uuidsIn } from '../../src/modules/engine/export-mask';
import { GraphRepo } from '../../src/modules/engine/graph.repo';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { addRole, colReq, setColumnLevel, dropCreatedWorkspaces, makeConnector, makeForm, makeOperation, makeTable, makeWorkflowFixture, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { makeConnection, makeSync } from '../support/inflow';
import { SEED } from '../support/tokens';

jest.setTimeout(120_000);

/** A fictional credential: it must never appear in any exported file. */
const FICTIONAL_SECRET = 'fictional-crm-credential-0001-zzqx';

const ALNUM = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
/** A fictional random-looking token, built here from a seed (no literal in this file looks like a real credential). */
function fake(n: number, seed: number): string {
  let x = seed * 7919;
  let out = '';
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) % 2147483648;
    out += ALNUM[x % 62];
  }
  return out;
}
const FICTIONAL_EMAIL = 'ops.desk@example.test';
const FICTIONAL_PHONE = '+1 202 555 0143';

let t: TestApp;
let db: DbService;
let svc: ConfigExportService;
let ws: string;
let ctx: TenantContext;

beforeAll(async () => {
  t = await createTestApp();
  db = t.app.get(DbService);
  svc = new ConfigExportService(db, t.app.get(GraphRepo, { strict: false }));
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
});
beforeEach(async () => {
  ws = (await makeWorkspace('alice', { carol: 'member' })).id;
  ctx = { workspaceId: ws, actor: { kind: 'user', userId: SEED.users.alice, roles: [], attributes: {} }, requestId: 'req-config-export-logic' };
});

const text = (files: PackageFiles): string => [...files.values()].join('\n');
const json = (v: unknown): string => JSON.stringify(v ?? null);

const ODO_IN = { type: 'object', 'x-wb-type': 'object', properties: { odometer_out: { type: 'number', 'x-wb-type': 'number' } }, required: ['odometer_out'] };
const OK_OUT = { type: 'object', 'x-wb-type': 'object', properties: { ok: { type: 'boolean', 'x-wb-type': 'boolean' } }, required: ['ok'] };

async function seedFunction(key: string, opts: { published: boolean; archived?: boolean; tests?: unknown[]; code?: string }): Promise<string> {
  const [f] = await adminSql<{ id: string }>(
    `insert into public.functions (workspace_id, key, name, description, archived_at) values ($1, $2, $3, 'Checks an odometer', $4) returning id`,
    [ws, key, `Fn ${key}`, opts.archived ? new Date().toISOString() : null],
  );
  if (opts.published) {
    const tests = opts.tests ?? [{ name: 'accepts a reading', input: { odometer_out: 140 }, expect: { ok: true } }];
    const [v] = await adminSql<{ id: string }>(
      `insert into public.function_versions (workspace_id, function_id, version, status, input_schema, output_schema, code, tests, published_at)
       values ($1, $2, 1, 'published', $3::jsonb, $4::jsonb, $5, $6::jsonb, now()) returning id`,
      [ws, f.id, JSON.stringify(ODO_IN), JSON.stringify(OK_OUT), opts.code ?? 'return { ok: input.odometer_out > 0 };\n', JSON.stringify(tests)],
    );
    await adminSql(`update public.functions set published_version_id = $2 where id = $1`, [f.id, v.id]);
  }
  return f.id;
}

async function seedRule(key: string, opts: { published: boolean; archived?: boolean; tests?: unknown[] }): Promise<string> {
  const [r] = await adminSql<{ id: string }>(
    `insert into public.rules (workspace_id, key, name, kind, description, archived_at) values ($1, $2, $3, 'expression', 'Days late times fee', $4) returning id`,
    [ws, key, `Rule ${key}`, opts.archived ? new Date().toISOString() : null],
  );
  const inputs = { daily_fee: { type: 'currency', required: true }, days_late: { type: 'number', required: true } };
  const body = { '*': [{ var: 'days_late' }, { var: 'daily_fee' }] };
  const tests = opts.tests ?? [{ name: 'two days late', input: { daily_fee: 500, days_late: 2 }, expect: 1000 }];
  if (opts.published) {
    await adminSql(
      `insert into public.rule_versions (workspace_id, rule_id, version_no, status, effective_from, inputs, params, body, output, tests, content_hash, published_at)
       values ($1, $2, 1, 'retired', '2025-01-01', $3::jsonb, '{}'::jsonb, $4::jsonb, '{"type":"currency"}'::jsonb, '[]'::jsonb, 'h1', now()),
              ($1, $2, 2, 'published', '2026-01-01', $3::jsonb, '{}'::jsonb, $4::jsonb, '{"type":"currency"}'::jsonb, $5::jsonb, 'h2', now())`,
      [ws, r.id, JSON.stringify(inputs), JSON.stringify(body), JSON.stringify(tests)],
    );
  } else {
    await adminSql(
      `insert into public.rule_versions (workspace_id, rule_id, version_no, status, inputs, params, body, output, tests, content_hash)
       values ($1, $2, null, 'draft', $3::jsonb, '{}'::jsonb, $4::jsonb, '{"type":"currency"}'::jsonb, '[]'::jsonb, 'h3')`,
      [ws, r.id, JSON.stringify(inputs), JSON.stringify(body)],
    );
  }
  return r.id;
}

async function seedReport(key: string, tableId: string, hubColumnId: string, over: { deleted?: boolean; filters?: unknown[]; where?: unknown[] } = {}): Promise<string> {
  const def = {
    version: 1,
    source: { kind: 'table', tableId },
    joins: [],
    filters: over.filters ?? [],
    dimensions: [{ key: 'hub', label: 'Hub', ref: hubColumnId }],
    measures: [{ key: 'n', label: 'N', fn: 'count', ...(over.where ? { where: over.where } : {}) }],
  };
  const [r] = await adminSql<{ id: string }>(
    `insert into public.reports (workspace_id, key, name, definition, live_definition, live_hash, status, source_table_ids, schedule_cron, refresh_on_change, debounce_seconds, deleted_at)
     values ($1, $2, $2, $3::jsonb, $3::jsonb, 'h', 'ready', $4::uuid[], '0 6 * * *', false, 300, $5) returning id`,
    [ws, key, JSON.stringify(def), `{${tableId}}`, over.deleted ? new Date().toISOString() : null],
  );
  return r.id;
}

/** Everything the five tests read: two tables, two roles, a published and a draft-only function, rules, forms, a workflow with all its extras, reports, a connector, an inflow. */
interface FixtureIds {
  vehicles: TableDTO;
  wf: { id: string; versionId: string; states: Record<string, string>; transitions: Record<string, string> };
  col: (tb: TableDTO, key: string) => string;
}
async function fixture(opts: { archivedCall?: boolean; personal?: boolean; beforePublish?: (f: FixtureIds) => Promise<void> } = {}) {
  await addRole(ws, 'hub_manager', []);
  const vehicles = await makeTable(ws, 'alice', 'vehicles', [
    colReq('text', { key: 'plate', label: 'Plate', required: true, unique: true }),
    colReq('text', { key: 'status', label: 'Status' }),
    colReq('text', { key: 'hub', label: 'Hub' }),
    colReq('number', { key: 'odometer_out', label: 'Odometer out' }),
    colReq('member', { key: 'assigned', label: 'Assigned' }),
    colReq('text', { key: 'api_token', label: 'Token' }),
    colReq('text', { key: 'pan_no', label: 'Tax ref' }),
  ]);
  const col = (tb: TableDTO, key: string) => tb.columns.find((c) => c.key === key)!.id;
  const odoFn = await seedFunction('odo_check', { published: true });
  await seedFunction('draft_fn', { published: false });
  await seedRule('late_fee', { published: true });
  await seedRule('draft_rule', { published: false });

  const receiveForm = await makeForm(ws, {
    tableId: vehicles.id,
    publish: true,
    definition: {
      schema_version: 3,
      settings: { store_at: null, submit_label: 'Receive', layout: 'single' },
      sections: [
        {
          id: 'main',
          title: 'Return',
          description: null,
          columns: 1,
          visible_if: null,
          fields: [
            { key: 'odometer_out', type: 'number', column: 'odometer_out', label: 'Odometer out', required: true },
            ...(opts.personal ? [{ key: 'note', type: 'text' as const, column: 'hub', label: 'Note', default: FICTIONAL_EMAIL, help: `Call ${FICTIONAL_PHONE}` }] : []),
          ],
        },
      ],
      actions: [],
    },
  });
  await adminSql(`update public.forms set key = 'receive_form', name = 'Receive form' where id = $1`, [receiveForm.formId]);
  const draftForm = await makeForm(ws, { tableId: vehicles.id });
  await adminSql(`update public.forms set key = 'draft_form', name = 'Draft form' where id = $1`, [draftForm.formId]);

  const wf = await makeWorkflowFixture(ws, {
    status: 'draft',
    states: ['pending', 'received', 'closed'],
    transitions: [
      { key: 'receive', allowedRoles: ['hub_manager'], from: 'pending', to: 'received' },
      { key: 'close', allowedRoles: ['admin'], from: 'received', to: 'closed' },
    ],
    bindTo: { tableId: vehicles.id, statusColumnKey: 'status' },
  });
  await adminSql(`update public.workflows set key = 'car_handover', name = 'Car handover' where id = $1`, [wf.id]);
  const check = {
    key: 'odo_ok',
    label: 'Odometer plausible',
    message: 'Odometer looks wrong',
    severity: 'block',
    function: { functionId: odoFn, versionId: null, bindings: [{ kind: 'row', name: 'row' }] },
  };
  await adminSql(`update public.transitions set checks = $2::jsonb, form_id = $3 where id = $1`, [wf.transitions.receive, JSON.stringify([check]), receiveForm.formId]);
  if (opts.archivedCall) {
    const usedFn = await seedFunction('used_archived', { published: true, archived: true });
    const old = { key: 'old', label: 'Old', message: 'm', severity: 'warn', function: { functionId: usedFn, versionId: null, bindings: [{ kind: 'row', name: 'row' }] } };
    await adminSql(`update public.transitions set checks = $2::jsonb where id = $1`, [wf.transitions.close, JSON.stringify([old])]);
  }
  await opts.beforePublish?.({ vehicles, wf, col });
  // a published version is locked: the graph is edited as a draft, then published
  await adminSql(`update public.workflow_versions set status = 'published', published_at = now() where workspace_id = $1 and id = $2`, [ws, wf.versionId]);
  await adminSql(`update public.workflows set published_version_id = $2 where id = $1`, [wf.id, wf.versionId]);
  await adminSql(`update public.table_workflows set start_policy = 'on_create' where workflow_id = $1`, [wf.id]);
  await adminSql(
    `insert into public.invokers (workspace_id, workflow_id, key, kind, mode, config, signal_transition_key, secret_hash)
     values ($1, $2, 'crm_webhook', 'webhook', 'signal', '{}'::jsonb, 'receive', 'hash-of-a-fictional-webhook-secret')`,
    [ws, wf.id],
  );
  await adminSql(`insert into public.invokers (workspace_id, workflow_id, key, kind, mode, config) values ($1, $2, 'daily_chase', 'schedule', 'start', '{"cron":"0 9 * * *"}'::jsonb)`, [ws, wf.id]);
  await adminSql(`insert into public.invokers (workspace_id, workflow_id, key, kind, mode, config, table_id) values ($1, $2, 'on_new_vehicle', 'row_created', 'start', '{}'::jsonb, $3)`, [ws, wf.id, vehicles.id]);
  await adminSql(
    `insert into public.workflow_access (workspace_id, workflow_id, role_key, can_start, can_view_runs) values ($1, $2, 'hub_manager', true, true), ($1, $2, 'admin', false, false)`,
    [ws, wf.id],
  );
  await adminSql(`insert into public.state_column_locks (workspace_id, workflow_id, state_key, column_id, level) values ($1, $2, 'received', $3, 'read')`, [ws, wf.id, col(vehicles, 'plate')]);
  await adminSql(
    `insert into public.workflow_test_samples (workspace_id, workflow_id, name, transition_key, input, actor, expected)
     values ($1, $2, 'Receive with a good odometer', 'receive', '{"odometer_out":1200}'::jsonb, '{"roles":["hub_manager"]}'::jsonb, '{"committed":true}'::jsonb)`,
    [ws, wf.id],
  );
  const draftWf = await makeWorkflowFixture(ws, { status: 'draft', transitions: [{ key: 'go', allowedRoles: ['admin'] }] });
  await adminSql(`update public.workflows set key = 'draft_flow', name = 'Draft flow' where id = $1`, [draftWf.id]);

  await seedReport('handovers_by_hub', vehicles.id, col(vehicles, 'hub'));
  const reportId = (await adminSql<{ id: string }>(`select id from public.reports where workspace_id = $1 and key = 'handovers_by_hub'`, [ws]))[0]!.id;
  await adminSql(`insert into public.report_access (workspace_id, report_id, role_key, actions) values ($1, $2, 'hub_manager', '{view}')`, [ws, reportId]);
  await adminSql(`insert into public.report_measure_overrides (workspace_id, report_id, measure_key, role_key, k_min, created_by) values ($1, $2, 'n', 'hub_manager', 5, $3)`, [ws, reportId, SEED.users.alice]);

  const crm = await makeConnector(ws, { key: 'crm', name: 'CRM', baseUrl: 'https://crm.example.test/v1', authType: 'bearer', defaultHeaders: { Accept: 'application/json' }, timeoutMs: 5000 });
  await as('alice').put(`/v1/connectors/${crm.id}/secret`).send({ secret: FICTIONAL_SECRET }).expect(204);
  await makeOperation(crm.id, { key: 'search_lead', name: 'Search lead', method: 'GET', path: '/leads', query: { q: '{{inputs.q}}' }, inputs: [{ key: 'q', label: 'Query', type: 'string', required: true }], outputMapping: { id: '$.leads[0].id' }, readOnly: true });

  const conn = await makeConnection(ws, { connectorKey: 'rest', name: 'CRM leads', config: { baseUrl: 'https://crm.example.test/v1', auth: 'bearer' } }, { secret: FICTIONAL_SECRET });
  const sync = await makeSync(vehicles.id, conn.id, {
    name: 'CRM leads',
    stream: 'endpoint',
    trigger: 'schedule',
    scheduleCron: '0 */6 * * *',
    mapping: [{ source: '$.plate', columnId: col(vehicles, 'plate') }, { source: '$.odo', columnId: col(vehicles, 'odometer_out') }],
    upsertKeyColumnId: col(vehicles, 'plate'),
  });
  return { vehicles, wf, draftWf, odoFn, crm, conn, sync, receiveForm, draftForm, col };
}

/** What every exported package must satisfy: it parses and re-renders to itself, lints clean, has no id, and does not drift under diff. */
function expectClean(m: PackageModel, files: PackageFiles): void {
  const parsed = parsePackage(files);
  expect(parsed.issues).toEqual([]);
  expect(uuidsIn(Object.fromEntries(files))).toEqual([]);
  expect(scanSecrets(files)).toEqual([]);
  expect(text(files)).not.toMatch(/•••/);
  expect(text(files)).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/);
  expect(lintPackage(m).filter((i) => i.severity === 'error')).toEqual([]);
  expect(lintPackage(m).filter((i) => i.code === 'unresolved_ref')).toEqual([]);
  expect(diffPackages(m, parsed.model, { appliedRenames: new Set() })).toEqual([]);
  expect(renderPackage(parsed.model)).toEqual(files);
}

describe('[platform] config export B', () => {
  it('export workflows as wb.workflow v2 with invokers, binding, access, locks and samples', async () => {
    await fixture();
    const m = await svc.exportModel(ctx);
    const b = m.workflows.car_handover!;
    expect(b.workflow.format).toBe('wb.workflow');
    expect(b.workflow.formatVersion).toBe(2);
    expect(b.workflow.states.map((s) => s.key).sort()).toEqual(['closed', 'pending', 'received']);
    expect(b.workflow.bindings).toEqual([{ table: 'vehicles', statusColumn: 'status', startPolicy: 'on_create', restartPolicy: 'never' }]);
    expect(b.workflow.invokers.map((i) => i.key).sort()).toEqual(['crm_webhook', 'daily_chase', 'on_new_vehicle']);
    expect(b.workflow.invokers.find((i) => i.key === 'crm_webhook')).toMatchObject({ kind: 'webhook', mode: 'signal', signalTransition: 'receive' });
    expect(b.workflow.invokers.find((i) => i.key === 'on_new_vehicle')).toMatchObject({ kind: 'row_created', table: 'vehicles' });
    // owner and admin are not roles of the package: their grants are not written
    expect(b.workflow.access.grants).toEqual([{ role: 'hub_manager', canStart: true, startCondition: null, canViewRuns: true, canDesign: false, canPublish: false }]);
    expect(b.workflow.stateLocks).toEqual([{ state: 'received', column: 'vehicles.plate', level: 'read' }]);
    expect(Object.keys(b.transitions).sort()).toEqual(['close', 'receive']);
    expect(b.transitions.receive).toMatchObject({ formKey: 'receive_form', fromStateKey: 'pending', toStateKey: 'received', allowedRoles: ['hub_manager'] });
    expect(json(b.transitions.receive!.checks)).toContain('"functionId":"odo_check"');
    expect(Object.values(b.samples)).toHaveLength(1);
    expect(Object.values(b.samples)[0]).toMatchObject({ name: 'Receive with a good odometer', transition: 'receive', input: { odometer_out: 1200 }, actor: { roles: ['hub_manager'], attributes: {} }, expected: { committed: true } });
    // the webhook's secret hash never leaves
    const files = await svc.exportFiles(ctx);
    expect(text(files)).not.toContain('hash-of-a-fictional-webhook-secret');
    expectClean(m, files);
  });

  it('export functions writes index.js and tests.yaml; usedBy lists callers', async () => {
    await fixture();
    const files = await svc.exportFiles(ctx);
    expect(files.get('functions/odo_check/index.js')).toBe('return { ok: input.odometer_out > 0 };\n');
    expect(files.get('functions/odo_check/tests.yaml')).toContain('accepts a reading');
    expect(files.get('functions/odo_check/function.yaml')).toMatch(/usedBy:\n {2}- transition:car_handover\.receive/);
    // a function with no published version is left out (no empty body stands in for it)
    expect(files.has('functions/draft_fn/index.js')).toBe(false);
    const m = await svc.exportModel(ctx);
    expect(m.functions.odo_check!.meta).not.toHaveProperty('usedBy');
    expectClean(m, files);
  });

  it('export rules, forms, reports keyed; report definition in key form', async () => {
    const f = await fixture();
    const m = await svc.exportModel(ctx);
    expect(m.rules.late_fee!.rule).toMatchObject({ key: 'late_fee', kind: 'expression', effectiveFrom: '2026-01-01', output: { type: 'currency' } });
    expect(m.rules.late_fee!.tests.tests).toHaveLength(1);
    expect(m.rules).not.toHaveProperty('draft_rule');
    expect(m.forms.receive_form).toMatchObject({ key: 'receive_form', table: 'vehicles' });
    expect(m.forms.receive_form!.sections[0]!.fields[0]).toMatchObject({ column: 'odometer_out' });
    expect(m.forms).not.toHaveProperty('draft_form');
    const report = m.reports.handovers_by_hub!;
    expect(report.definition).toMatchObject({ source: { kind: 'table', table: 'vehicles' }, dimensions: [{ key: 'hub', ref: 'hub' }] });
    expect(JSON.stringify(report.definition)).not.toContain(f.vehicles.id);
    expect(report).toMatchObject({ schedule: '0 6 * * *', refreshOnChange: false, debounceSeconds: 300 });
    expect(report.access).toEqual({ grants: [{ role: 'hub_manager', actions: ['view'] }], overrides: [{ measure: 'n', role: 'hub_manager', kMin: 5 }] });
    expectClean(m, await svc.exportFiles(ctx));
  });

  it('connector secrets export as names, never values', async () => {
    const f = await fixture();
    const other = await makeConnector(ws, { key: 'billing', name: 'Billing', baseUrl: 'https://billing.example.test', authType: 'api_key_header', authConfig: { headerName: 'X-Key' } });
    await as('alice').put(`/v1/connectors/${other.id}/secret`).send({ secret: `${FICTIONAL_SECRET}-b` }).expect(204);
    // the first connector's secret is linked to a named secret of the workspace
    const [sid] = await adminSql<{ secret_id: string }>(`select secret_id from public.connectors where id = $1`, [f.crm.id]);
    await adminSql(`insert into public.config_secret_names (workspace_id, name, secret_id) values ($1, 'CRM_API_KEY', $2)`, [ws, sid.secret_id]);
    await adminSql(`update public.connectors set secret_name = 'CRM_API_KEY' where id = $1`, [f.crm.id]);
    const files = await svc.exportFiles(ctx);
    const m = await svc.exportModel(ctx);
    expect(m.connectors.crm!.connector.secret).toEqual({ secret: 'CRM_API_KEY' });
    expect(m.connectors.billing!.connector.secret).toEqual({ secret: 'BILLING_SECRET' });
    expect(m.connectors.crm!.operations.search_lead).toMatchObject({ method: 'GET', path: '/leads' });
    const inflow = Object.values(m.inflows)[0]!;
    expect(inflow.connection).toMatchObject({ connector: 'rest', secret: { secret: expect.stringMatching(/^[A-Z][A-Z0-9_]*$/) } });
    expect(inflow.sync).toMatchObject({ table: 'vehicles', stream: 'endpoint', trigger: 'schedule', upsertKey: 'plate' });
    expect(inflow.mapping.mapping.map((e) => e.column)).toEqual(['odometer_out', 'plate']);
    const all = text(files);
    expect(all).not.toContain(FICTIONAL_SECRET);
    expect(all).not.toContain('fictional-crm-credential');
    expectClean(m, files);
  });

  it('exported files parse with zero issues and lint with zero errors', async () => {
    await fixture();
    const m = await svc.exportModel(ctx);
    const files = renderPackage(m);
    expect(parsePackage(files).issues).toEqual([]);
    expect(lintPackage(m).filter((i) => i.severity === 'error')).toEqual([]);
    expect(lintPackage(m).filter((i) => i.code === 'unresolved_ref')).toEqual([]);
    expectClean(m, files);
    // two exports of the same workspace render byte-identical
    expect(await svc.exportFiles(ctx)).toEqual(files);
  });

  it('an archived object nothing refers to is left out; an archived one that is referred to stays, so no reference dangles', async () => {
    const f = await fixture({ archivedCall: true });
    await seedFunction('lone_archived', { published: true, archived: true });
    await seedRule('lone_rule', { published: true, archived: true });
    await adminSql(`update public.forms set archived_at = now() where id = $1`, [f.draftForm.formId]);
    await seedReport('gone_report', f.vehicles.id, f.col(f.vehicles, 'hub'), { deleted: true });
    const m = await svc.exportModel(ctx);
    expect(Object.keys(m.functions)).not.toContain('lone_archived');
    expect(Object.keys(m.functions)).toContain('used_archived');
    expect(Object.keys(m.rules)).not.toContain('lone_rule');
    expect(Object.keys(m.forms)).not.toContain('draft_form');
    expect(Object.keys(m.reports)).not.toContain('gone_report');
    expectClean(m, await svc.exportFiles(ctx));
  });

  it('an archived table is absent and takes the bindings, forms and invokers that point at it with it, without failing the export', async () => {
    const f = await fixture();
    await adminSql(`update public.data_tables set archived_at = now() where id = $1`, [f.vehicles.id]);
    const m = await svc.exportModel(ctx);
    expect(Object.keys(m.tables)).not.toContain('vehicles');
    const b = m.workflows.car_handover!;
    expect(b.workflow.bindings).toEqual([]);
    expect(b.workflow.invokers.map((i) => i.key)).not.toContain('on_new_vehicle');
    expect(m.forms.receive_form!.table ?? null).toBeNull();
    expect(Object.keys(m.reports)).not.toContain('handovers_by_hub');
    expectClean(m, await svc.exportFiles(ctx));
  });

  it('errors carry no id or value', async () => {
    // function tests holding a person's email and a user id cannot be written safely: the export refuses, naming only paths
    await fixture();
    await seedFunction('leaky_tests', { published: true, tests: [{ name: 'a person', input: { owner: FICTIONAL_EMAIL, id: SEED.users.alice }, expect: { ok: true } }] });
    const err = await svc.exportFiles(ctx).then(() => null, (e: Error) => e);
    expect(err).not.toBeNull();
    expect(err!.message).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/i);
    expect(err!.message).not.toContain(FICTIONAL_EMAIL);
    expect(err!.message).not.toContain('@');
    expect(err!.message).toContain('leaky_tests');
  });

  it('every credential shape in connectors, operations and connections is replaced by a name', async () => {
    const f = await fixture();
    const tok = [fake(40, 1), fake(32, 2), fake(30, 3), fake(30, 4), fake(30, 5)];
    const ghp = `ghp_${fake(36, 6)}`;
    const jwt = `eyJ${fake(20, 7)}.${fake(20, 8)}.${fake(20, 9)}`;
    const hex = [...fake(48, 10)].map((c) => (ALNUM.indexOf(c) % 16).toString(16)).join('');
    const lower = 'fictional lower';
    const leak = await makeConnector(ws, {
      key: 'leaky',
      name: 'Leaky',
      baseUrl: `https://hooks.example.test/services/T0FICTION/B0FICTION/${tok[0]}`,
      authType: 'basic',
      authConfig: { password: { secret: lower }, apiKey: '{{ fictional-literal }}', username: 'svc' },
      defaultHeaders: { 'X-Api-Key': tok[1]! },
    });
    await makeOperation(leak.id, {
      key: 'post_note',
      name: 'Post note',
      method: 'POST',
      path: `/services/T0FICTION/B0FICTION/${tok[0]}?api_key=${tok[2]}`,
      query: { api_key: tok[3]!, q: '{{inputs.q}}' },
      headers: { 'X-Token': tok[4]! },
      body: { note: ghp, client_assertion: jwt, reference: hex, text: '{{inputs.q}}' },
      inputs: [{ key: 'q', label: 'Q', type: 'string', required: false }],
    });
    await adminSql(`update public.inflow_connections set config = $2::jsonb where id = $1`, [f.conn.id, JSON.stringify({ baseUrl: 'https://crm.example.test/v1', apiKey: tok[3], token: tok[4], retries: 3, verify: true })]);
    const files = await svc.exportFiles(ctx);
    const all = text(files);
    for (const secret of [...tok, ghp, jwt, hex, lower, 'fictional-literal']) expect(all).not.toContain(secret);
    expect(scanSecrets(files)).toEqual([]);
    const m = await svc.exportModel(ctx);
    const op = m.connectors.leaky!.operations.post_note!;
    expect(json(op)).toMatch(/\$\{[A-Z0-9_]+\}/);
    expect(json(m.connectors.leaky)).toContain('"baseUrl"');
    const inflow = Object.values(m.inflows)[0]!;
    // the plain base url stays; whatever the format's scan treats as a credential field leaf (any non-name leaf of a connection config) becomes a name
    expect(inflow.connection.config).toMatchObject({ baseUrl: 'https://crm.example.test/v1', apiKey: expect.stringMatching(/^\$\{[A-Z0-9_]+\}$/) });
    expect(json(inflow.connection.config)).not.toContain(tok[3]!);
    expectClean(m, files);
  });

  it('personal filters, defaults and help are dropped; the rest stays', async () => {
    const f = await fixture({ personal: true });
    await seedReport('personal_report', f.vehicles.id, f.col(f.vehicles, 'hub'), {
      filters: [
        { column: f.col(f.vehicles, 'hub'), op: 'eq', value: 'North' },
        { column: f.col(f.vehicles, 'assigned'), op: 'eq', value: SEED.users.alice },
        { column: f.col(f.vehicles, 'plate'), op: 'eq', value: FICTIONAL_EMAIL },
      ],
    });
    const m = await svc.exportModel(ctx);
    const filters = (m.reports.personal_report!.definition as unknown as { filters: unknown[] }).filters;
    expect(filters).toEqual([{ column: 'hub', op: 'eq', value: 'North' }]);
    const note = m.forms.receive_form!.sections[0]!.fields.find((x) => x.key === 'note')!;
    expect(note).not.toHaveProperty('default');
    expect(note).not.toHaveProperty('help');
    expect(note).toMatchObject({ column: 'hub', label: 'Note' });
    expectClean(m, await svc.exportFiles(ctx));
  });

  const refusals: { name: string; arrange: () => Promise<void>; at: RegExp }[] = [
    {
      name: 'a binding start condition naming a person',
      arrange: async () => {
        await fixture();
        await adminSql(`update public.table_workflows set start_condition = $2::jsonb where workflow_id = (select id from public.workflows where workspace_id = $1 and key = 'car_handover')`, [ws, JSON.stringify({ '==': [{ var: 'row.owner' }, FICTIONAL_EMAIL] })]);
      },
      at: /car_handover/,
    },
    {
      name: 'a published graph effect value holding a user id',
      arrange: async () => {
        await fixture({
          beforePublish: async (x) => {
            const effects = [{ key: 'assign', kind: 'update_row', table: x.vehicles.id, values: { assigned: SEED.users.alice } }];
            await adminSql(`update public.transitions set commit_effects = $2::jsonb where id = $1`, [x.wf.transitions.close, JSON.stringify(effects)]);
          },
        });
      },
      at: /car_handover/,
    },
    { name: 'function tests with an email', arrange: async () => { await fixture(); await seedFunction('fn_personal', { published: true, tests: [{ name: 'p', input: { owner: FICTIONAL_EMAIL }, expect: { ok: true } }] }); }, at: /fn_personal/ },
    { name: 'rule tests with an email', arrange: async () => { await fixture(); await seedRule('rule_personal', { published: true, tests: [{ name: 'p', input: { daily_fee: 1, days_late: 1, who: FICTIONAL_EMAIL }, expect: 1 }] }); }, at: /rule_personal/ },
    {
      name: 'a sample expectation holding a phone number',
      arrange: async () => {
        const f = await fixture();
        await adminSql(`update public.workflow_test_samples set expected = $2::jsonb where workflow_id = $1`, [f.wf.id, JSON.stringify({ committed: true, contact: FICTIONAL_PHONE })]);
      },
      at: /car_handover/,
    },
    {
      name: 'inflow sync filters holding an email',
      arrange: async () => {
        const f = await fixture();
        await adminSql(`update public.inflow_syncs set filters = $2::jsonb where id = $1`, [f.sync.id, JSON.stringify({ '==': [{ var: 'owner' }, FICTIONAL_EMAIL] })]);
      },
      at: /inflow /,
    },
  ];
  for (const r of refusals) {
    it(`refuses, naming only a path, for ${r.name}`, async () => {
      await r.arrange();
      const err = await svc.exportFiles(ctx).then(() => null, (e: Error) => e);
      expect(err).not.toBeNull();
      expect(err!.message).toMatch(r.at);
      expect(err!.message).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/i);
      expect(err!.message).not.toContain('@');
      expect(err!.message).not.toContain('555');
    });
  }

  it('fan-out invokers are exported by table key; a gone table drops the invoker', async () => {
    const f = await fixture();
    const other = await makeTable(ws, 'alice', 'trips', [colReq('text', { key: 'label', label: 'Label' }), colReq('member', { key: 'driver', label: 'Driver' })]);
    const cfg = {
      cron: '0 7 * * *',
      fanOut: {
        tableId: f.vehicles.id,
        filters: [{ column: 'hub', op: 'eq', value: 'North' }, { column: 'assigned', op: 'eq', value: SEED.users.alice }],
        keyTemplate: '{{row.plate}}',
        chunkSize: 50,
        chunkDelaySeconds: 1,
        ready: { tableId: other.id, filters: [{ column: 'label', op: 'eq', value: 'done' }], minRows: 1, waitHours: 2 },
      },
    };
    await adminSql(`insert into public.invokers (workspace_id, workflow_id, key, kind, mode, config) values ($1, $2, 'fan_chase', 'schedule', 'start', $3::jsonb)`, [ws, f.wf.id, JSON.stringify(cfg)]);
    const m = await svc.exportModel(ctx);
    const inv = m.workflows.car_handover!.workflow.invokers.find((i) => i.key === 'fan_chase')!;
    const fan = (inv.config as { fanOut: { table: string; filters: unknown[]; ready: { table: string } } }).fanOut;
    expect(fan.table).toBe('vehicles');
    expect(fan.ready.table).toBe('trips');
    expect(fan.filters).toEqual([{ column: 'hub', op: 'eq', value: 'North' }]);
    expect(json(inv)).not.toContain('tableId');
    const files = await svc.exportFiles(ctx);
    expectClean(m, files);
    await adminSql(`update public.data_tables set archived_at = now() where id = $1`, [other.id]);
    const m2 = await svc.exportModel(ctx);
    expect(m2.workflows.car_handover!.workflow.invokers.map((i) => i.key)).not.toContain('fan_chase');
    expectClean(m2, await svc.exportFiles(ctx));
  });

  it('legacy keyless syncs never take a stored key and get stable suffixes whatever their ids', async () => {
    const f = await fixture();
    const base = { connectionId: f.conn.id };
    await makeSync(f.vehicles.id, base.connectionId, { name: 'Leads' });
    await adminSql(`update public.inflow_syncs set key = null where workspace_id = $1 and name = 'Leads'`, [ws]);
    await adminSql(`update public.inflow_syncs set key = 'leads' where workspace_id = $1 and name = 'CRM leads'`, [ws]);
    // a stored `leads` stays `leads` next to a legacy row named Leads
    const m = await svc.exportModel(ctx);
    expect(Object.keys(m.inflows).sort()).toEqual(['leads', 'leads-2']);
    expect(m.inflows.leads!.sync.name).toBe('CRM leads');
    // two same-name legacy rows: swap their ids, the key to content mapping does not move
    const a = await makeSync(f.vehicles.id, f.conn.id, { name: 'Twin', params: { path: '/a' } });
    const b = await makeSync(f.vehicles.id, f.conn.id, { name: 'Twin', params: { path: '/b' } });
    await adminSql(`update public.inflow_syncs set key = null where id in ($1, $2)`, [a.id, b.id]);
    const before = await svc.exportModel(ctx);
    const pathOf = (mm: PackageModel) => Object.fromEntries(Object.entries(mm.inflows).filter(([k]) => k.startsWith('twin')).map(([k, v]) => [k, json(v.sync.params)]));
    const tmp = randomUUID();
    await adminSql(`update public.inflow_syncs set id = $2 where id = $1`, [a.id, tmp]);
    await adminSql(`update public.inflow_syncs set id = $2 where id = $1`, [b.id, a.id]);
    await adminSql(`update public.inflow_syncs set id = $2 where id = $1`, [tmp, b.id]);
    const swapped = await svc.exportModel(ctx);
    expect(pathOf(swapped)).toEqual(pathOf(before));
    expect(Object.keys(pathOf(before))).toHaveLength(2);
  });

  it('keyless lists render and parse back to the same model', async () => {
    const f = await fixture({
      beforePublish: async (x) => {
        await adminSql(`update public.transitions set allowed_roles = '{hub_manager,admin}' where id = $1`, [x.wf.transitions.receive]);
      },
    });
    await seedFunction('multi_fn', { published: true, tests: [{ name: 'zeta', input: { odometer_out: 1 }, expect: { ok: true } }, { name: 'alpha', input: { odometer_out: 2 }, expect: { ok: true } }] });
    await seedRule('multi_rule', { published: true, tests: [{ name: 'zz', input: { daily_fee: 1, days_late: 1 }, expect: 1 }, { name: 'aa', input: { daily_fee: 2, days_late: 1 }, expect: 2 }] });
    await adminSql(`insert into public.state_column_locks (workspace_id, workflow_id, state_key, column_id, level) values ($1, $2, 'received', $3, 'read')`, [ws, f.wf.id, f.col(f.vehicles, 'status')]);
    const m = await svc.exportModel(ctx);
    expect(m.functions.multi_fn!.tests.tests.map((x) => x.name)).toEqual(['alpha', 'zeta']);
    expect(m.rules.multi_rule!.tests.tests.map((x) => x.name)).toEqual(['aa', 'zz']);
    expect(m.workflows.car_handover!.workflow.stateLocks.map((l) => l.column)).toEqual(['vehicles.plate', 'vehicles.status']);
    const files = await svc.exportFiles(ctx);
    expect(diffPackages(m, parsePackage(renderPackage(m)).model, { appliedRenames: new Set() })).toEqual([]);
    expectClean(m, files);
  });

  it('a workflow with a binding start condition, several roles and timers is stable under render and parse', async () => {
    const f = await fixture({
      beforePublish: async (x) => {
        await adminSql(`update public.transitions set allowed_roles = '{hub_manager,admin}' where id = $1`, [x.wf.transitions.receive]);
        const [st] = await adminSql<{ id: string }>(`select id from public.states where version_id = $1 and key = 'pending'`, [x.wf.versionId]);
        for (const [key, roles] of [['zz_nudge', ['hub_manager', 'admin']], ['aa_nudge', ['hub_manager']]] as const) {
          await adminSql(
            `insert into public.state_timers (workspace_id, version_id, state_id, key, after_minutes, action, roles, channel) values ($1, $2, $3, $4, 60, 'notify', $5::text[], 'in_app')`,
            [ws, x.wf.versionId, st.id, key, `{${roles.join(',')}}`],
          );
        }
      },
    });
    await adminSql(`update public.table_workflows set start_condition = $2::jsonb where workflow_id = $1`, [f.wf.id, JSON.stringify({ '==': [{ var: 'row.status' }, 'new'] })]);
    const m = await svc.exportModel(ctx);
    const b = m.workflows.car_handover!;
    expect(b.workflow.bindings[0]).toMatchObject({ startCondition: { '==': [{ var: 'row.status' }, 'new'] } });
    expect(b.workflow.timers.map((x) => x.key)).toEqual(['aa_nudge', 'zz_nudge']);
    expect(b.transitions.receive!.allowedRoles).toEqual([...b.transitions.receive!.allowedRoles].sort());
    expectClean(m, await svc.exportFiles(ctx));
  });

  it('a mask is never written: a masked value becomes a name, and an effect on a gone table is dropped', async () => {
    let ghost = '';
    const f = await fixture({
      beforePublish: async (x) => {
        const g = await makeTable(ws, 'alice', 'ghost', [colReq('text', { key: 'label', label: 'Label' })]);
        ghost = g.id;
        const effects = [
          { key: 'stamp', kind: 'create_row', table: x.vehicles.id, values: { plate: 'FIC-1', status: 'api_token_value' } },
          { key: 'tok', kind: 'update_row', table: x.vehicles.id, values: { plate: 'FIC-1', api_token: fake(30, 11) } },
          { key: 'ghost', kind: 'create_row', table: g.id, values: { label: 'x' } },
        ];
        await adminSql(`update public.transitions set commit_effects = $2::jsonb where id = $1`, [x.wf.transitions.close, JSON.stringify(effects)]);
      },
    });
    await adminSql(`update public.data_tables set archived_at = now() where id = $1`, [ghost]);
    const files = await svc.exportFiles(ctx);
    const out = text(files);
    expect(out).not.toContain('•••');
    expect(out).not.toMatch(/table: ''/);
    const m = await svc.exportModel(ctx);
    const effects = json(m.workflows.car_handover!.transitions.close);
    expect(effects).not.toContain('"key":"ghost"');
    expect(effects).toContain('"key":"stamp"');
    expect(f.vehicles.id).toBeTruthy();
    expectClean(m, files);
  });

  it('the export reads in one repeatable-read snapshot', async () => {
    await fixture();
    const iso = await db.withTenantRead(ctx, async (tx) => (await sql<{ transaction_isolation: string }>`show transaction_isolation`.execute(tx)).rows[0]!.transaction_isolation, { snapshot: true });
    expect(iso).toBe('repeatable read');
    const spy = jest.spyOn(db, 'withTenantRead');
    await svc.exportModel(ctx);
    expect(spy.mock.calls[0]![2]).toMatchObject({ snapshot: true });
    spy.mockRestore();
  });

  it('secret-name fallbacks never collide with a linked name and stay one name per connection', async () => {
    const f = await fixture();
    const crm2 = await makeConnector(ws, { key: 'other', name: 'Other', baseUrl: 'https://o.example.test', authType: 'bearer' });
    await as('alice').put(`/v1/connectors/${crm2.id}/secret`).send({ secret: `${FICTIONAL_SECRET}-o` }).expect(204);
    const billing = await makeConnector(ws, { key: 'billing', name: 'Billing', baseUrl: 'https://b.example.test', authType: 'bearer' });
    await as('alice').put(`/v1/connectors/${billing.id}/secret`).send({ secret: `${FICTIONAL_SECRET}-b` }).expect(204);
    const [sid] = await adminSql<{ secret_id: string }>(`select secret_id from public.connectors where id = $1`, [crm2.id]);
    await adminSql(`insert into public.config_secret_names (workspace_id, name, secret_id) values ($1, 'BILLING_SECRET', $2)`, [ws, sid.secret_id]);
    await adminSql(`update public.connectors set secret_name = 'BILLING_SECRET' where id = $1`, [crm2.id]);
    await makeSync(f.vehicles.id, f.conn.id, { name: 'Second sync on the same connection', upsertKeyColumnId: f.col(f.vehicles, 'plate') });
    const m = await svc.exportModel(ctx);
    expect(m.connectors.other!.connector.secret).toEqual({ secret: 'BILLING_SECRET' });
    const names = (m.connectors.billing!.connector.secret as { secret: string }).secret;
    expect(names).not.toBe('BILLING_SECRET');
    const secrets = Object.values(m.inflows).map((i) => json(i.connection.secret));
    expect(secrets).toHaveLength(2);
    expect(new Set(secrets).size).toBe(1);
    expectClean(m, await svc.exportFiles(ctx));
  });

  it('the final gate refuses a function whose source holds a credential, naming a path only', async () => {
    await fixture();
    const tok = `ghp_${fake(36, 12)}`;
    await seedFunction('gated_fn', { published: true, code: `const t = '${tok}';\nreturn { ok: true };\n` });
    const err = await svc.exportFiles(ctx).then(() => null, (e: Error) => e);
    expect(err).not.toBeNull();
    expect(err!.message).not.toContain(tok);
    expect(err!.message).toContain('gated_fn');
  });

  describe('review R333CN', () => {
    const maskColumn = (tableId: string, key: string) => adminSql(`update public.data_columns set mask = '{"kind":"last","n":4}'::jsonb where table_id = $1 and key = $2`, [tableId, key]);
    const SECRET_VALUE = 'ZZFICTION9999';

    it('filters on a masked or restricted column leave reports (filters and measure where) and fan-out filters', async () => {
      const f = await fixture();
      await maskColumn(f.vehicles.id, 'pan_no');
      await setColumnLevel(ws, f.vehicles.id, 'status', 'member', 'hidden');
      const hub = { column: f.col(f.vehicles, 'hub'), op: 'eq', value: 'North' };
      await seedReport('masked_report', f.vehicles.id, f.col(f.vehicles, 'hub'), {
        filters: [hub, { column: f.col(f.vehicles, 'pan_no'), op: 'eq', value: SECRET_VALUE }, { column: f.col(f.vehicles, 'status'), op: 'eq', value: SECRET_VALUE }],
        where: [hub, { column: f.col(f.vehicles, 'pan_no'), op: 'eq', value: SECRET_VALUE }],
      });
      const cfg = { cron: '0 7 * * *', fanOut: { tableId: f.vehicles.id, filters: [{ column: 'hub', op: 'eq', value: 'North' }, { column: 'pan_no', op: 'eq', value: SECRET_VALUE }], keyTemplate: '{{rowId}}', chunkSize: 50, chunkDelaySeconds: 1 } };
      await adminSql(`insert into public.invokers (workspace_id, workflow_id, key, kind, mode, config) values ($1, $2, 'fan_masked', 'schedule', 'start', $3::jsonb)`, [ws, f.wf.id, JSON.stringify(cfg)]);
      const m = await svc.exportModel(ctx);
      const def = m.reports.masked_report!.definition as unknown as { filters: unknown[]; measures: { where?: unknown[] }[] };
      expect(def.filters).toEqual([{ column: 'hub', op: 'eq', value: 'North' }]);
      expect(def.measures[0]!.where).toEqual([{ column: 'hub', op: 'eq', value: 'North' }]);
      const inv = m.workflows.car_handover!.workflow.invokers.find((i) => i.key === 'fan_masked')!;
      expect((inv.config as { fanOut: { filters: unknown[] } }).fanOut.filters).toEqual([{ column: 'hub', op: 'eq', value: 'North' }]);
      const files = await svc.exportFiles(ctx);
      expect(text(files)).not.toContain(SECRET_VALUE);
      expectClean(m, files);
    });

    const syncRefusals: { name: string; over: (col: (k: string) => string) => Record<string, unknown> }[] = [
      { name: 'filter', over: () => ({ filters: { '==': [{ var: 'pan' }, SECRET_VALUE] } }) },
      { name: 'params', over: () => ({ params: { pan: SECRET_VALUE } }) },
    ];
    for (const c of syncRefusals) {
      it(`an inflow sync ${c.name} on a masked column fails closed with a path only`, async () => {
        const f = await fixture();
        await maskColumn(f.vehicles.id, 'pan_no');
        const sync = await makeSync(f.vehicles.id, f.conn.id, { name: 'Tax sync', mapping: [{ source: '$.pan', columnId: f.col(f.vehicles, 'pan_no') }], upsertKeyColumnId: null });
        await adminSql(`update public.inflow_syncs set ${c.name === 'filter' ? 'filters' : 'params'} = $2::jsonb where id = $1`, [sync.id, JSON.stringify(Object.values(c.over(() => ''))[0])]);
        const err = await svc.exportFiles(ctx).then(() => null, (e: Error) => e);
        expect(err).not.toBeNull();
        expect(err!.message).toMatch(/inflow tax-sync/);
        expect(err!.message).not.toContain(SECRET_VALUE);
      });
    }

    it('secret names are exported as stored; a lower-case name cannot exist; a fallback never equals an unlinked name', async () => {
      const f = await fixture();
      const sid = async (id: string) => (await adminSql<{ secret_id: string }>(`select secret_id from public.connectors where id = $1`, [id]))[0]!.secret_id;
      // CRM_KEY is linked as it is stored
      await adminSql(`insert into public.config_secret_names (workspace_id, name, secret_id) values ($1, 'CRM_KEY', $2)`, [ws, await sid(f.crm.id)]);
      await adminSql(`update public.connectors set secret_name = 'CRM_KEY' where id = $1`, [f.crm.id]);
      // a named secret nobody is linked to: BILLING_SECRET
      const other = await makeConnector(ws, { key: 'other', name: 'Other', baseUrl: 'https://o.example.test', authType: 'bearer' });
      await as('alice').put(`/v1/connectors/${other.id}/secret`).send({ secret: `${FICTIONAL_SECRET}-o` }).expect(204);
      await adminSql(`insert into public.config_secret_names (workspace_id, name, secret_id) values ($1, 'BILLING_SECRET', $2)`, [ws, await sid(other.id)]);
      const billing = await makeConnector(ws, { key: 'billing', name: 'Billing', baseUrl: 'https://b.example.test', authType: 'bearer' });
      await as('alice').put(`/v1/connectors/${billing.id}/secret`).send({ secret: `${FICTIONAL_SECRET}-b` }).expect(204);
      const m = await svc.exportModel(ctx);
      expect(m.connectors.crm!.connector.secret).toEqual({ secret: 'CRM_KEY' });
      const fallback = (m.connectors.billing!.connector.secret as { secret: string }).secret;
      expect(fallback).not.toBe('BILLING_SECRET');
      expect(fallback).toMatch(/^BILLING_SECRET_2$|^BILLING_SECRET/);
      // a name in lower case cannot exist: the table refuses it, so the exporter never meets one
      await expect(adminSql(`insert into public.config_secret_names (workspace_id, name, secret_id) values ($1, 'crm_key', $2)`, [ws, await sid(other.id)])).rejects.toThrow(/config_secret_names_name_check/);
    });

    it('an object without a published version is left out and listed in omitted; nothing dangles', async () => {
      await fixture();
      const { model, omitted } = await svc.exportWithOmitted(ctx);
      for (const [kind, key] of [['rule', 'draft_rule'], ['function', 'draft_fn'], ['form', 'draft_form'], ['workflow', 'draft_flow']] as const) {
        expect(omitted).toContainEqual({ kind, key, reason: 'unpublished' });
      }
      expect(Object.keys(model.rules)).not.toContain('draft_rule');
      expect(Object.keys(model.workflows)).not.toContain('draft_flow');
      const files = renderPackage(model);
      expect([...files.keys()].some((k) => k.includes('draft_rule') || k.includes('draft_fn') || k.includes('draft_form') || k.includes('draft_flow'))).toBe(false);
      expect(lintPackage(model).filter((i) => i.code === 'unresolved_ref')).toEqual([]);
      expectClean(model, files);
    });

    it('a pull (drafts: true) writes each object without a published version as a draft-only stub and lint warns; an apply export still omits them', async () => {
      await fixture();
      const files = await svc.exportFiles(ctx, { drafts: true });
      for (const p of ['workflows/draft_flow/workflow.yaml', 'forms/draft_form.yaml', 'functions/draft_fn/function.yaml', 'rules/draft_rule/rule.yaml']) {
        expect(files.get(p)).toMatch(/^status: draft-only$/m);
      }
      expect(files.get('functions/draft_fn/index.js')).toBe('');
      const { model, issues } = parsePackage(files);
      expect(issues.filter((i) => i.severity === 'error')).toEqual([]);
      expect(lintPackage(model).filter((i) => i.code === 'unpublished_object').map((i) => i.path).sort()).toEqual([
        'forms/draft_form.yaml', 'functions/draft_fn/function.yaml', 'rules/draft_rule/rule.yaml', 'workflows/draft_flow/workflow.yaml',
      ]);
      expect(lintPackage(model).filter((i) => i.severity === 'error')).toEqual([]);
      expect(uuidsIn(Object.fromEntries(files))).toEqual([]);
      expect(scanSecrets(files)).toEqual([]);
      // the published ones are unchanged by the option
      expect(model.workflows.car_handover!.workflow.status).toBeUndefined();
      // the state an apply compares against is as before: nothing draft-only in it, the objects are omitted
      const state = await svc.exportWithOmitted(ctx);
      expect(Object.keys(state.model.forms)).not.toContain('draft_form');
      expect(state.omitted).toContainEqual({ kind: 'form', key: 'draft_form', reason: 'unpublished' });
    });

    it('the round trip holds: the pulled files (with stubs) planned against the workspace give no change and no refusal', async () => {
      await fixture();
      const { model: desired } = parsePackage(await svc.exportFiles(ctx, { drafts: true }));
      const { model: current, omitted } = await svc.exportWithOmitted(ctx);
      expect(planChanges(current, desired, new Set(), omitted).filter((c) => c.kind !== 'module')).toEqual([]);
    });

    it('the round trip holds when a published object calls a draft-only function: it stays out of the pull as in the apply export, so the plan does not refuse', async () => {
      await fixture({
        beforePublish: async (x) => {
          const draftFn = (await adminSql<{ id: string }>(`select id from public.functions where workspace_id = $1 and key = 'draft_fn'`, [ws]))[0]!.id;
          const check = { key: 'g', label: 'G', message: 'm', severity: 'block', function: { functionId: draftFn, versionId: null, bindings: [{ kind: 'row', name: 'row' }] } };
          await adminSql(`update public.transitions set checks = $2::jsonb where id = $1`, [x.wf.transitions.close, JSON.stringify([check])]);
        },
      });
      const files = await svc.exportFiles(ctx, { drafts: true });
      expect(files.get('functions/draft_fn/function.yaml')).toMatch(/^status: draft-only$/m);
      expect([...files.keys()].some((k) => k.startsWith('workflows/car_handover/'))).toBe(false);
      const { model: current, omitted } = await svc.exportWithOmitted(ctx);
      expect(omitted.find((o) => o.kind === 'workflow' && o.key === 'car_handover')).toMatchObject({ reason: 'depends_on_omitted' });
      expect(planChanges(current, parsePackage(files).model, new Set(), omitted).filter((c) => c.kind !== 'module')).toEqual([]);
    });

    it('the round trip holds when a table is bound to a workflow that was never published: the table stays in the pull and the plan leaves it alone; a changed table is refused', async () => {
      await fixture();
      const trips = await makeTable(ws, 'alice', 'trips', [colReq('text', { key: 'label', label: 'Label' }), colReq('text', { key: 'stage', label: 'Stage' })]);
      const bound = await makeWorkflowFixture(ws, { status: 'draft', transitions: [{ key: 'go', allowedRoles: ['admin'] }], bindTo: { tableId: trips.id, statusColumnKey: 'stage' } });
      await adminSql(`update public.workflows set key = 'trip_flow', name = 'Trip flow' where id = $1`, [bound.id]);
      await adminSql(`update public.data_columns set type = 'status', status_workflow_id = $3 where workspace_id = $1 and table_id = $2 and key = 'stage'`, [ws, trips.id, bound.id]);
      const files = await svc.exportFiles(ctx, { drafts: true });
      expect(files.get('workflows/trip_flow/workflow.yaml')).toMatch(/^status: draft-only$/m);
      expect(files.get('tables/trips/table.yaml')).toMatch(/statusWorkflow: trip_flow/);
      const { model: current, omitted } = await svc.exportWithOmitted(ctx);
      const desired = parsePackage(files).model;
      expect(planChanges(current, desired, new Set(), omitted).filter((c) => c.kind !== 'module')).toEqual([]);
      desired.tables.trips!.table.columns.find((c) => c.key === 'label')!.label = 'Label changed';
      expect(() => planChanges(current, desired, new Set(), omitted)).toThrow(expect.objectContaining({ details: expect.objectContaining({ reason: 'unpublished_reference' }) }));
    });

    it('the round trip holds when a table calc uses a draft-only rule; a changed table that refers to the stub is still refused', async () => {
      await fixture();
      const ruleCalc = JSON.stringify({ rule: 'draft_rule', pin: null, inputs: {}, asOf: null });
      await adminSql(`update public.data_columns set calc = $2::jsonb where workspace_id = $1 and key = 'odometer_out'`, [ws, ruleCalc]);
      const files = await svc.exportFiles(ctx, { drafts: true });
      expect(files.get('rules/draft_rule/rule.yaml')).toMatch(/^status: draft-only$/m);
      const { model: current, omitted } = await svc.exportWithOmitted(ctx);
      const desired = parsePackage(files).model;
      expect(planChanges(current, desired, new Set(), omitted).filter((c) => c.kind !== 'module')).toEqual([]);
      desired.tables.vehicles!.table.columns.find((c) => c.key === 'odometer_out')!.label = 'Odometer changed';
      expect(() => planChanges(current, desired, new Set(), omitted)).toThrow(expect.objectContaining({ details: expect.objectContaining({ reason: 'unpublished_reference' }) }));
    });

    it('GET /config/export (what wb pull reads) carries the draft-only stubs', async () => {
      await fixture();
      const res = await as('alice').get(`/v1/workspaces/${ws}/config/export`).expect(200);
      expect(Object.keys(res.body.files)).toEqual(expect.arrayContaining(['workflows/draft_flow/workflow.yaml', 'forms/draft_form.yaml', 'functions/draft_fn/function.yaml', 'rules/draft_rule/rule.yaml']));
      expect(res.body.omitted).not.toContainEqual(expect.objectContaining({ key: 'draft_form' }));
    });

    it('whatever refers to an unpublished object is omitted with it, so no reference dangles', async () => {
      const f = await fixture({
        beforePublish: async (x) => {
          const draftFn = (await adminSql<{ id: string }>(`select id from public.functions where workspace_id = $1 and key = 'draft_fn'`, [ws]))[0]!.id;
          const check = { key: 'g', label: 'G', message: 'm', severity: 'block', function: { functionId: draftFn, versionId: null, bindings: [{ kind: 'row', name: 'row' }] } };
          await adminSql(`update public.transitions set checks = $2::jsonb where id = $1`, [x.wf.transitions.close, JSON.stringify([check])]);
        },
      });
      expect(f.wf.id).toBeTruthy();
      const { model, omitted } = await svc.exportWithOmitted(ctx);
      expect(Object.keys(model.workflows)).not.toContain('car_handover');
      expect(omitted.find((o) => o.kind === 'workflow' && o.key === 'car_handover')).toMatchObject({ reason: 'depends_on_omitted' });
      expect(lintPackage(model).filter((i) => i.code === 'unresolved_ref')).toEqual([]);
    });

    it('omitted also lists a report that has no key form, an archived object nothing uses, a sync on an archived table and a connection without a sync', async () => {
      const f = await fixture();
      await seedFunction('lone_archived', { published: true, archived: true });
      const other = await makeTable(ws, 'alice', 'trips', [colReq('text', { key: 'label', label: 'Label' })]);
      await seedReport('trip_report', other.id, other.columns.find((c) => c.key === 'label')!.id);
      await makeSync(other.id, f.conn.id, { name: 'Trip sync' });
      await makeConnection(ws, { connectorKey: 'rest', name: 'Idle connection', config: { baseUrl: 'https://idle.example.test', auth: 'bearer' } });
      await adminSql(`update public.data_tables set archived_at = now() where id = $1`, [other.id]);
      const { model, omitted } = await svc.exportWithOmitted(ctx);
      expect(omitted).toContainEqual({ kind: 'function', key: 'lone_archived', reason: 'archived' });
      expect(omitted).toContainEqual({ kind: 'report', key: 'trip_report', reason: 'key_form' });
      expect(omitted).toContainEqual({ kind: 'inflow', key: 'trip-sync', reason: 'table_archived' });
      expect(omitted).toContainEqual({ kind: 'connection', key: 'idle-connection', reason: 'no_sync' });
      expect(Object.keys(model.reports)).not.toContain('trip_report');
      // exportModel keeps returning the model alone
      expect(await svc.exportModel(ctx)).toEqual(model);
    });

    it('function code with an email, a phone number or an id is refused with a path only', async () => {
      await fixture();
      await seedFunction('code_personal', { published: true, code: `const to = '${FICTIONAL_EMAIL}';\nreturn { ok: true };\n` });
      const err = await svc.exportFiles(ctx).then(() => null, (e: Error) => e);
      expect(err).not.toBeNull();
      expect(err!.message).toContain('code_personal');
      expect(err!.message).not.toContain(FICTIONAL_EMAIL);
      expect(err!.message).not.toContain('@');
    });

    it('a refusal masks an email that sits in a path as well as an id', () => {
      const e = refusal('something', 'workflow w', [`samples.ravi.fictional@example.test.input`, `tables.${SEED.users.alice}.x`]);
      expect(e.message).not.toContain('@');
      expect(e.message).not.toContain('ravi.fictional');
      expect(e.message).not.toContain(SEED.users.alice);
      expect(JSON.stringify(e)).not.toContain('@');
    });

    it('a refusal never carries an email, even one that is a map key', async () => {
      await fixture();
      await seedFunction('key_personal', { published: true, tests: [{ name: 'k', input: { 'ravi.fictional@example.test': 1, odometer_out: 1 }, expect: { ok: true } }] });
      const err = await svc.exportFiles(ctx).then(() => null, (e: Error) => e);
      expect(err).not.toBeNull();
      expect(err!.message).not.toContain('@');
      expect(err!.message).not.toContain('ravi.fictional');
    });

    it('a sample with a user actor id refuses naming the sample key, never the id', async () => {
      const f = await fixture();
      await adminSql(`update public.workflow_test_samples set actor = $2::jsonb where workflow_id = $1`, [f.wf.id, JSON.stringify({ id: SEED.users.alice, roles: ['hub_manager'] })]);
      const err = await svc.exportFiles(ctx).then(() => null, (e: Error) => e);
      expect(err).not.toBeNull();
      expect(err!.message).toContain('receive-with-a-good-odometer');
      expect(err!.message).not.toContain(SEED.users.alice);
    });
  });
});
