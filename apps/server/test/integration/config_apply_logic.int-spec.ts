// Workspace configuration as code, task 16b: the apply engine with forms, functions, rules, reports and workflows (their states and transitions
// with them). Fictional data only. Everything a refusal or a failure leaves behind carries names, paths and codes, never a value, a function
// source or a rule body: the canary test below fails the suite when one does.
import { Body, Controller, HttpCode, Module, Param, Post } from '@nestjs/common';
import { Logger } from '@nestjs/common';
import { diffPackages, hashModel, objectHash, renderPackage, type PackageModel } from '@wb/config-format';
import type { ApiKeyScope as Scope } from '@wb/types';
import request from 'supertest';
import type { TenantContext } from '../../src/common/request-context';
import { ApiKeyScope } from '../../src/modules/api-keys/api-key.decorators';
import { ConfigApplyService, type ApplyOptions, type ApplyHookEvent } from '../../src/modules/config/apply/config-apply.service';
import { ConfigModule } from '../../src/modules/config/config.module';
import { ConfigExportService } from '../../src/modules/config/export/config-export.service';
import { TenantWorkspace } from '../../src/modules/tenant/tenant.decorators';
import { tenantContext } from '../../src/modules/tenant/tenant.guard';
import { DbService } from '../../src/db/db.service';
import { BindingResolver } from '../../src/modules/functions/binding-resolver';
import { PublishService } from '../../src/modules/engine/publish.service';
import { FormsService } from '../../src/modules/forms/forms.service';
import { assertPreflight } from '../../src/modules/config/apply/preflight';
import { withRole } from '../../src/modules/tables/ddl/ddl-executor';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { addRole, defineAttr, dropCreatedWorkspaces, grantPermissionRole, makeWorkflow, makeWorkspace } from '../support/factories';
import { todayIn } from '../../src/modules/rules/dto';
import { as } from '../support/http';
import { SEED, type SeedUser } from '../support/tokens';

/** Test-only: applies a posted package through a route a key can reach (`config:apply`), the way the later apply route will. */
@Controller('test-config-apply-logic/ws/:ws')
class ApplyProbeController {
  constructor(private readonly apply: ConfigApplyService) {}
  @Post()
  @HttpCode(200)
  @ApiKeyScope('config:apply')
  @TenantWorkspace()
  run(@Param('ws') _ws: string, @Body() body: { model: PackageModel; opts: ApplyOptions }): Promise<unknown> {
    return this.apply.applyModel(tenantContext(), body.model, body.opts);
  }
}
@Module({ imports: [ConfigModule], controllers: [ApplyProbeController] })
class ApplyProbeModule {}

jest.setTimeout(240_000);

let t: TestApp;
let exporter: ConfigExportService;
let svc: ConfigApplyService;
let seq = 0;
const http = () => request(t.app.getHttpServer());
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
const files = (m: PackageModel): Record<string, string> => Object.fromEntries(renderPackage(m));

interface W {
  id: string;
  ctx(user?: SeedUser): TenantContext;
  current(): Promise<PackageModel>;
  hash(): Promise<string>;
  go(desired: PackageModel, over?: Partial<ApplyOptions>, who?: SeedUser): ReturnType<ConfigApplyService['applyModel']>;
}

async function newWs(): Promise<W> {
  const id = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
  const base = { alice: 'owner', bob: 'admin', carol: 'member' } as Record<string, string>;
  const ctx = (user: SeedUser = 'alice'): TenantContext => ({ workspaceId: id, actor: { kind: 'user', userId: SEED.users[user], roles: [base[user] ?? 'member'], attributes: {} }, requestId: `req-cfg-logic-${++seq}` });
  const current = () => exporter.exportModel(ctx());
  const hash = async () => hashModel(renderPackage(await current()));
  const go: W['go'] = async (desired, over = {}, who = 'alice') =>
    svc.applyModel(ctx(who), desired, { planHash: await hash(), approvedBy: SEED.users.bob, deployment: { environment: 'local', commit: 'c0ffee2' }, ...over });
  return { id, ctx, current, hash, go };
}

const FORM = {
  key: 'pickup_form',
  name: 'Pickup form',
  description: 'Dispatchers record the seats',
  table: 'trips',
  settings: { store_at: null, submit_label: 'Record', layout: 'single' },
  sections: [{ id: 'main', title: 'Pickup', description: null, columns: 1, visible_if: null, fields: [{ key: 'seats', label: 'Seats', type: 'number', column: 'seats', required: true }] }],
  actions: [],
};
const FUNCTION = {
  meta: {
    key: 'seat_check',
    name: 'Seat check',
    description: 'Always accepts',
    inputSchema: { type: 'object', 'x-wb-type': 'object', properties: {} },
    outputSchema: { type: 'object', 'x-wb-type': 'object', properties: { ok: { type: 'boolean', 'x-wb-type': 'boolean' } }, required: ['ok'] },
  },
  code: '(input) => ({ ok: true })',
  tests: { tests: [{ name: 'accepts', input: {}, expect: { ok: true } }] },
};
/** A date some days from today (UTC day), so no test depends on the calendar: the seeded rule starts in a year, a later version a month after it. */
const daysFromToday = (n: number): string => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const SEEDED_FROM = daysFromToday(400);
const LATER_FROM = daysFromToday(430);
const RULE = {
  rule: {
    key: 'seat_fee',
    name: 'Seat fee',
    description: 'Seats times the fee',
    kind: 'expression',
    effectiveFrom: SEEDED_FROM,
    inputs: { seats: { required: true, type: 'number' }, fee: { required: true, type: 'currency' } },
    params: {},
    output: { type: 'currency' },
    body: { '*': [{ var: 'seats' }, { var: 'fee' }] },
  },
  tests: { tests: [{ name: 'three seats', input: { seats: 3, fee: 500 }, expect: 1500 }] },
};
const WORKFLOW = {
  workflow: {
    format: 'wb.workflow',
    formatVersion: 2,
    workflow: { key: 'trip_pickup', name: 'Trip pickup', description: 'Record a pickup', correlationPath: null },
    version: { inputSchema: {}, runVariablesSchema: {}, startFormKey: null, startChecks: [], startEffects: [] },
    states: [
      { key: 'waiting', name: 'Waiting', kind: 'initial', position: { x: 0, y: 0 }, waitsForSignal: false, color: null },
      { key: 'picked_up', name: 'Picked up', kind: 'final', position: { x: 240, y: 0 }, waitsForSignal: false, color: null },
    ],
    emitters: [],
    timers: [],
    bindings: [],
    invokers: [],
    access: { grants: [] },
    stateLocks: [],
  },
  transitions: {
    record: {
      key: 'record', name: 'Record pickup', fromStateKey: 'waiting', toStateKey: 'picked_up', formKey: 'pickup_form', isAutomatic: false, systemOnly: false, priority: 0, condition: null,
      allowedRoles: [],
      checks: [{ key: 'seats_ok', label: 'Seats plausible', message: 'Seats look wrong', severity: 'block', function: { functionId: 'seat_check', versionId: null, bindings: [] } }],
      preCalls: [], transforms: [], mappings: {}, commitEffects: [], escalateAfterHours: null, escalationRoles: [], fourEyes: null, inputSchema: null, onPrecheckFailure: null, readAs: 'actor', requireAssignee: false,
    },
  },
  samples: {},
};
const REPORT = {
  key: 'trips_by_seats',
  name: 'Trips by seats',
  definition: {
    version: 1,
    source: { kind: 'table', table: 'trips' },
    joins: [],
    filters: [],
    dimensions: [{ key: 'seats', label: 'Seats', ref: 'seats' }],
    measures: [{ key: 'trips', label: 'Trips', fn: 'count' }],
  },
  schedule: null,
  refreshOnChange: false,
  debounceSeconds: 300,
};

/** The fleet base: a module and a table (with a status-free layout) the logic objects stand on. */
function base(m: PackageModel): PackageModel {
  const d = clone(m);
  d.settings.modules = [{ key: 'ops', name: 'Operations', position: 0 }];
  d.settings.reports = { enabled: true };
  d.tables.trips = {
    table: {
      key: 'trips', module: 'ops', name: 'Trips', singularName: 'Trip', position: 0, recordPrefix: 'TRP', titleColumn: 'code', data: 'operational',
      columns: [
        { key: 'code', label: 'Code', type: 'text', position: 5, required: true, unique: true },
        { key: 'seats', label: 'Seats', type: 'number', position: 6 },
      ],
    },
    access: { grants: [], columns: [] },
    views: {},
  };
  return d;
}
/** The base plus a form, a function, a rule and a workflow that uses the form and the function. */
function logic(m: PackageModel, which: { report?: boolean } = {}): PackageModel {
  const d = base(m);
  d.functions.seat_check = clone(FUNCTION) as never;
  d.rules.seat_fee = clone(RULE) as never;
  d.forms.pickup_form = clone(FORM) as never;
  d.workflows.trip_pickup = clone(WORKFLOW) as never;
  if (which.report) d.reports.trips_by_seats = clone(REPORT) as never;
  return d;
}

const deployments = (ws: string) => adminSql<{ id: string; result: string | null; verify: { rows: { detail: string }[] } | null }>(`select id, result, verify from public.config_deployments where workspace_id = $1 order by started_at, id`, [ws]);
const appliedObjects = (ws: string) => adminSql<{ object_id: string; hash: string }>(`select object_id, hash from public.config_applied_objects where workspace_id = $1 order by object_id`, [ws]);
const audit = (ws: string, action: string) => adminSql<{ actor_id: string; data: Record<string, unknown> }>(`select actor_id, data from public.audit_log where workspace_id = $1 and action = $2 order by created_at`, [ws, action]);
const n = async (sqlText: string, ws: string): Promise<number> => Number((await adminSql<{ n: string }>(`select count(*)::text n from ${sqlText}`, [ws]))[0]!.n);
/** Every version row of the four versioned kinds (drafts included): an apply that changed nothing leaves these as they were. */
const versionRows = async (ws: string) => ({
  forms: await n('public.form_versions where workspace_id = $1', ws),
  functions: await n('public.function_versions where workspace_id = $1', ws),
  rules: await n('public.rule_versions where workspace_id = $1', ws),
  workflows: await n('public.workflow_versions where workspace_id = $1', ws),
});
const published = async (ws: string) => ({
  form: (await adminSql<{ v: string | null }>(`select published_version_id v from public.forms where workspace_id = $1 and key = 'pickup_form'`, [ws]))[0]?.v ?? null,
  fn: (await adminSql<{ v: string | null }>(`select published_version_id v from public.functions where workspace_id = $1 and key = 'seat_check'`, [ws]))[0]?.v ?? null,
  wf: (await adminSql<{ v: string | null }>(`select published_version_id v from public.workflows where workspace_id = $1 and key = 'trip_pickup'`, [ws]))[0]?.v ?? null,
});

beforeAll(async () => {
  t = await createTestApp({ imports: [ApplyProbeModule] });
  exporter = t.app.get(ConfigExportService);
  svc = t.app.get(ConfigApplyService);
});
afterEach(() => svc.setTestHook(null));
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
  await closeAdminSql();
});

describe('[platform] config apply: forms, functions, rules and workflows', () => {
  let w: W;
  let desired: PackageModel;

  beforeAll(async () => {
    w = await newWs();
    desired = logic(await w.current());
  });

  test('applies a package of a form, a function, a rule and a workflow and the workspace exports exactly what it says', async () => {
    const dep = await w.go(desired);
    expect(dep.result).toBe('applied');
    const after = await w.current();
    expect(diffPackages(after, desired, { appliedRenames: new Set() })).toEqual([]);
    expect(files(after)).toEqual(files(desired));
  });

  test('each published object has exactly one published version and the workflow pins the form and the function version published by the same apply', async () => {
    const p = await published(w.id);
    expect(p.form).not.toBeNull();
    expect(p.fn).not.toBeNull();
    expect(p.wf).not.toBeNull();
    const tr = (await adminSql<{ form_version_id: string | null; checks: { function: { versionId: string } }[] }>(`select form_version_id, checks from public.transitions where workspace_id = $1 and version_id = $2 and key = 'record'`, [w.id, p.wf]))[0]!;
    expect(tr.form_version_id).toBe(p.form);
    expect(tr.checks[0]!.function.versionId).toBe(p.fn);
    expect(await versionRows(w.id)).toEqual({ forms: 1, functions: 1, rules: 1, workflows: 1 });
    expect(await n(`public.rule_versions where workspace_id = $1 and status = 'published'`, w.id)).toBe(1);
  });

  test('rules keep their four eyes: the draft is saved by the caller and the rule is published by the approver, a different person', async () => {
    const rows = await adminSql<{ published_by: string | null }>(`select published_by from public.rule_versions where workspace_id = $1 and status = 'published'`, [w.id]);
    expect(rows).toEqual([{ published_by: SEED.users.bob }]);
    expect(rows[0]!.published_by).not.toBe(SEED.users.alice);
  });

  test('the objects it applied are recorded with the hash of their files', async () => {
    const f = renderPackage(desired);
    const rows = await appliedObjects(w.id);
    const ids = rows.map((r) => r.object_id);
    for (const id of ['form:pickup_form', 'function:seat_check', 'rule:seat_fee', 'workflow:trip_pickup']) expect(ids).toContain(id);
    for (const r of rows) expect(r.hash).toBe(objectHash(f, r.object_id));
  });

  test('applying the same package again changes nothing: no change, no new version of anything, the same published versions', async () => {
    const rowsBefore = await versionRows(w.id);
    const pubBefore = await published(w.id);
    const again = await w.go(desired);
    expect(again.result).toBe('applied');
    expect(await versionRows(w.id)).toEqual(rowsBefore);
    expect(await published(w.id)).toEqual(pubBefore);
    const rows = await audit(w.id, 'config.apply');
    expect(rows[rows.length - 1]!.data).toMatchObject({ added: 0, changed: 0, removed: 0, renamed: 0 });
  });

  test('a changed function, rule and form publish one new version each, and the workflow that uses them, its file unchanged, is republished pinned to the new versions', async () => {
    const before = await published(w.id);
    const rowsBefore = await versionRows(w.id);
    const d2 = clone(desired);
    d2.functions.seat_check!.code = '(input) => { const ok = true; return { ok }; }';
    d2.rules.seat_fee!.rule.effectiveFrom = LATER_FROM;
    d2.rules.seat_fee!.rule.body = { '*': [{ var: 'fee' }, { var: 'seats' }] };
    (d2.forms.pickup_form!.sections[0]!.fields[0] as { label: string }).label = 'Seats taken';
    // the workflow file is unchanged, but it uses the function and the form: spec 4.3 pins every reference to the version the same deploy publishes
    expect((await w.go(d2)).result).toBe('applied');
    const after = await published(w.id);
    expect(after.fn).not.toBe(before.fn);
    expect(after.form).not.toBe(before.form);
    expect(after.wf).not.toBe(before.wf);
    const tr = (await adminSql<{ form_version_id: string | null; checks: { function: { versionId: string } }[] }>(`select form_version_id, checks from public.transitions where workspace_id = $1 and version_id = $2 and key = 'record'`, [w.id, after.wf]))[0]!;
    expect(tr.form_version_id).toBe(after.form);
    expect(tr.checks[0]!.function.versionId).toBe(after.fn);
    expect(await versionRows(w.id)).toEqual({ forms: rowsBefore.forms + 1, functions: rowsBefore.functions + 1, rules: rowsBefore.rules + 1, workflows: rowsBefore.workflows + 1 });
    expect(await n(`public.function_versions where workspace_id = $1 and status = 'published'`, w.id)).toBe(1);
    expect(await n(`public.form_versions where workspace_id = $1 and status = 'published'`, w.id)).toBe(1);
    expect(files(await w.current())).toEqual(files(d2));
    desired = d2;
  });

  test('a second apply of the same package after a republish writes no version of anything', async () => {
    const rows = await versionRows(w.id);
    const pub = await published(w.id);
    expect((await w.go(desired)).result).toBe('applied');
    expect(await versionRows(w.id)).toEqual(rows);
    expect(await published(w.id)).toEqual(pub);
  });

  test('a workflow changed in the same apply as the function it calls pins the function version published in that apply', async () => {
    const before = await published(w.id);
    const d3 = clone(desired);
    d3.functions.seat_check!.code = '(input) => { const fine = true; return { ok: fine }; }';
    d3.workflows.trip_pickup!.transitions.record!.name = 'Record the pickup';
    expect((await w.go(d3)).result).toBe('applied');
    const after = await published(w.id);
    expect(after.fn).not.toBe(before.fn);
    expect(after.wf).not.toBe(before.wf);
    const tr = (await adminSql<{ form_version_id: string | null; checks: { function: { versionId: string } }[] }>(`select form_version_id, checks from public.transitions where workspace_id = $1 and version_id = $2 and key = 'record'`, [w.id, after.wf]))[0]!;
    expect(tr.checks[0]!.function.versionId).toBe(after.fn);
    expect(tr.form_version_id).toBe(after.form);
    expect(files(await w.current())).toEqual(files(d3));
    desired = d3;
  });

  test('a workflow that changes its states publishes one new version, and an unchanged re-apply writes none', async () => {
    const rowsBefore = await versionRows(w.id);
    const d4 = clone(desired);
    d4.workflows.trip_pickup!.workflow.states[0]!.name = 'Waiting for pickup';
    expect((await w.go(d4)).result).toBe('applied');
    expect((await versionRows(w.id)).workflows).toBe(rowsBefore.workflows + 1);
    const rows2 = await versionRows(w.id);
    expect((await w.go(d4)).result).toBe('applied');
    expect(await versionRows(w.id)).toEqual(rows2);
    expect(files(await w.current())).toEqual(files(d4));
    desired = d4;
  });
});

describe('[platform] config apply: a failure or a retry leaves one copy of everything', () => {
  let w: W;
  beforeAll(async () => {
    w = await newWs();
  });

  test('a failure after the last applier leaves no object and no version of any kind', async () => {
    const d = logic(await w.current());
    const before = await w.hash();
    svc.setTestHook(async (e) => {
      if (e.point === 'after_appliers') throw Object.assign(new Error('injected failure'), { code: '23505' });
    });
    await expect(w.go(d)).rejects.toMatchObject({ code: 'internal', message: 'The apply failed' });
    expect(await w.hash()).toBe(before);
    expect(await versionRows(w.id)).toEqual({ forms: 0, functions: 0, rules: 0, workflows: 0 });
    expect(await n('public.forms where workspace_id = $1', w.id)).toBe(0);
    expect(await n('public.functions where workspace_id = $1', w.id)).toBe(0);
    expect(await n('public.rules where workspace_id = $1', w.id)).toBe(0);
    expect(await n('public.workflows where workspace_id = $1', w.id)).toBe(0);
    expect(await appliedObjects(w.id)).toEqual([]);
    expect((await deployments(w.id)).map((x) => x.result)).toEqual(['failed']);
  });

  test('a forced lock timeout re-runs the body: one copy of each form, function, rule and workflow, and the post-commit work of a clean run, once', async () => {
    const d = logic(await w.current());
    const calls: string[][] = [];
    let attempts = 0;
    svc.setTestHook(async (e) => {
      if (e.point === 'after_appliers' && ++attempts === 1) throw Object.assign(new Error('lock timeout'), { code: '55P03', severity: 'ERROR' });
      if (e.point === 'post_commit') calls.push(e.names);
    });
    const dep = await w.go(d);
    expect(dep.result).toBe('applied');
    expect(attempts).toBe(2);
    expect(await n('public.forms where workspace_id = $1', w.id)).toBe(1);
    expect(await n('public.functions where workspace_id = $1', w.id)).toBe(1);
    expect(await n('public.rules where workspace_id = $1', w.id)).toBe(1);
    expect(await n('public.workflows where workspace_id = $1', w.id)).toBe(1);
    expect(await versionRows(w.id)).toEqual({ forms: 1, functions: 1, rules: 1, workflows: 1 });
    expect(calls).toHaveLength(1);
    const clean = await newWs();
    const clean1: string[][] = [];
    svc.setTestHook(async (e) => void (e.point === 'post_commit' && clean1.push(e.names)));
    await clean.go(logic(await clean.current()));
    expect(calls[0]).toEqual(clean1[0]);
  });
});

describe('[platform] [security] config apply: what is refused, with nothing written', () => {
  let w: W;
  let key: string;
  const post = (model: PackageModel, opts: ApplyOptions) => http().post(`/test-config-apply-logic/ws/${w.id}`).set({ authorization: `Bearer ${key}` }).send({ model, opts });
  const nothingWritten = async (before: string, rows: Awaited<ReturnType<typeof versionRows>>, deps: number): Promise<void> => {
    expect(await w.hash()).toBe(before);
    expect(await versionRows(w.id)).toEqual(rows);
    expect((await deployments(w.id)).length).toBe(deps);
  };

  beforeAll(async () => {
    w = await newWs();
    key = ((await as('alice').post(`/v1/workspaces/${w.id}/api-keys`).send({ name: `k-${++seq}`, scopes: ['config:apply' satisfies Scope] })).body as { key: string }).key;
    await adminSql(`insert into public.workspace_roles (workspace_id, key, name, permissions) values ($1, 'wsmgr', 'Workspace manager', array['manage_workspace'])`, [w.id]);
    await adminSql(`update public.workspace_members set role_keys = array['wsmgr'] where workspace_id = $1 and user_id = $2`, [w.id, SEED.users.carol]);
    expect((await w.go(base(await w.current()))).result).toBe('applied'); // the base: a module and a table
  });

  test('a function whose tests fail is refused before the transaction, naming the code only, and nothing is written', async () => {
    const d = logic(await w.current());
    d.functions.seat_check!.tests = { tests: [{ name: 'rejects', input: {}, expect: { ok: false } }] };
    const before = await w.hash();
    const deps = (await deployments(w.id)).length;
    const rows = await versionRows(w.id);
    const err = (await w.go(d).then(() => null, (e: unknown) => e)) as { code: string; details: unknown };
    expect(err).toMatchObject({ code: 'invalid_definition', details: { reason: 'function_tests_failed', functions: ['function:seat_check'] } });
    expect(JSON.stringify(err.details)).not.toContain('rejects');
    await nothingWritten(before, rows, deps);
  });

  test('a function with no tests is refused', async () => {
    const d = logic(await w.current());
    d.functions.seat_check!.tests = { tests: [] };
    const before = await w.hash();
    const deps = (await deployments(w.id)).length;
    const rows = await versionRows(w.id);
    await expect(w.go(d)).rejects.toMatchObject({ code: 'invalid_definition', details: { reason: 'function_no_tests' } });
    await nothingWritten(before, rows, deps);
  });

  test('a person with manage_workspace but without manage_forms cannot apply a form, and nothing is written', async () => {
    const d = base(await w.current());
    d.forms.pickup_form = clone(FORM) as never;
    const before = await w.hash();
    const deps = (await deployments(w.id)).length;
    const rows = await versionRows(w.id);
    const err = await w.go(d, { approvedBy: SEED.users.bob }, 'carol').then(() => null, (e: unknown) => e);
    expect(err).toMatchObject({ code: 'missing_permission', details: { permission: 'manage_forms' } });
    await nothingWritten(before, rows, deps);
  });

  test('a person without manage_functions, manage_rules or design_workflows is refused for those kinds', async () => {
    for (const [perm, add] of [
      ['manage_functions', (d: PackageModel) => void (d.functions.seat_check = clone(FUNCTION) as never)],
      ['manage_rules', (d: PackageModel) => void (d.rules.seat_fee = clone(RULE) as never)],
    ] as const) {
      const d = base(await w.current());
      add(d);
      const before = await w.hash();
      const deps = (await deployments(w.id)).length;
      const rows = await versionRows(w.id);
      const err = await w.go(d, { approvedBy: SEED.users.bob }, 'carol').then(() => null, (e: unknown) => e);
      expect(err).toMatchObject({ code: 'missing_permission', details: { permission: perm } });
      await nothingWritten(before, rows, deps);
    }
  });

  test('a key applies a form, and cannot apply a workflow that reads as the workflow or a report that grants access', async () => {
    const withForm = base(await w.current());
    withForm.forms.pickup_form = clone(FORM) as never;
    const ok = await post(withForm, { planHash: await w.hash(), approvedBy: SEED.users.bob, deployment: { environment: 'local' } });
    expect({ status: ok.status, result: ok.body?.result }).toEqual({ status: 200, result: 'applied' });

    const readAs = clone(withForm);
    readAs.functions.seat_check = clone(FUNCTION) as never;
    readAs.workflows.trip_pickup = clone(WORKFLOW) as never;
    (readAs.workflows.trip_pickup!.transitions.record as { readAs: string }).readAs = 'workflow';
    let before = await w.hash();
    let deps = (await deployments(w.id)).length;
    let rows = await versionRows(w.id);
    const r = await post(readAs, { planHash: before, approvedBy: SEED.users.bob, deployment: { environment: 'local' } });
    expect({ status: r.status, reason: r.body?.details?.reason, ids: r.body?.details?.changes }).toEqual({ status: 403, reason: 'principal_cannot_grant', ids: ['workflow:trip_pickup'] });
    await nothingWritten(before, rows, deps);

    const rep = clone(withForm);
    rep.reports.trips_by_seats = { ...clone(REPORT), access: { grants: [{ role: 'admin', actions: ['view'] }], overrides: [] } } as never;
    before = await w.hash();
    deps = (await deployments(w.id)).length;
    rows = await versionRows(w.id);
    const r2 = await post(rep, { planHash: before, approvedBy: SEED.users.bob, deployment: { environment: 'local' } });
    expect({ status: r2.status, reason: r2.body?.details?.reason }).toEqual({ status: 403, reason: 'principal_cannot_grant' });
    await nothingWritten(before, rows, deps);
  });

  test('a state lock on a workflow with no binding is refused by code, and nothing is written', async () => {
    const cases: [string, (d: PackageModel) => void][] = [
      ['workflow_state_lock_unbound', (d) => void (d.workflows.trip_pickup!.workflow.stateLocks = [{ state: 'picked_up', column: 'trips.seats', level: 'read' }])],
    ];
    for (const [reason, mutate] of cases) {
      const d = logic(await w.current());
      mutate(d);
      const before = await w.hash();
      const deps = (await deployments(w.id)).length;
      const rows = await versionRows(w.id);
      const err = await w.go(d).then(() => null, (e: unknown) => e);
      expect(err).toMatchObject({ code: 'invalid_definition', details: { reason: 'unsupported_change', changes: expect.arrayContaining([{ id: 'workflow:trip_pickup', reason }]) } });
      await nothingWritten(before, rows, deps);
    }
  });
});

describe('[platform] config apply: removing what a published workflow still uses', () => {
  let w: W;
  let desired: PackageModel;
  beforeAll(async () => {
    w = await newWs();
    desired = logic(await w.current());
    expect((await w.go(desired)).result).toBe('applied');
  });

  test.each([
    ['function', 'function:seat_check', (d: PackageModel) => void delete d.functions.seat_check],
    ['form', 'form:pickup_form', (d: PackageModel) => void delete d.forms.pickup_form],
  ])('removing the %s a published workflow references is refused before anything is written', async (_k, id, mutate) => {
    const d = clone(desired);
    mutate(d);
    const before = await w.hash();
    const deps = (await deployments(w.id)).length;
    const rows = await versionRows(w.id);
    const err = await w.go(d).then(() => null, (e: unknown) => e);
    expect(err).toMatchObject({ code: 'invalid_definition', details: { reason: 'object_in_use', objects: [id] } });
    expect(await w.hash()).toBe(before);
    expect(await versionRows(w.id)).toEqual(rows);
    expect((await deployments(w.id)).length).toBe(deps);
  });

  test('a rule nothing uses is removed (archived), and so is a form once the workflow no longer uses it', async () => {
    const d = clone(desired);
    delete d.rules.seat_fee;
    d.workflows.trip_pickup!.transitions.record!.formKey = null;
    delete d.forms.pickup_form;
    expect((await w.go(d)).result).toBe('applied');
    expect(await n(`public.rules where workspace_id = $1 and archived_at is not null`, w.id)).toBe(1);
    expect(await n(`public.forms where workspace_id = $1 and archived_at is not null`, w.id)).toBe(1);
    expect(files(await w.current())).toEqual(files(d));
  });
});

describe('[platform] config apply: reports', () => {
  test('a report is created, changed, scheduled and removed, and round trips', async () => {
    const w = await newWs();
    const d = logic(await w.current(), { report: true });
    expect((await w.go(d)).result).toBe('applied');
    expect(files(await w.current())).toEqual(files(d));
    expect(await n('public.reports where workspace_id = $1 and deleted_at is null', w.id)).toBe(1);

    const d2 = clone(d);
    d2.reports.trips_by_seats!.schedule = '0 6 * * *';
    d2.reports.trips_by_seats!.definition.measures = [{ key: 'trips', label: 'All trips', fn: 'count' }] as never;
    expect((await w.go(d2)).result).toBe('applied');
    expect(files(await w.current())).toEqual(files(d2));
    const rowsAgain = await deployments(w.id);
    expect((await w.go(d2)).result).toBe('applied');
    expect((await audit(w.id, 'config.apply')).pop()!.data).toMatchObject({ added: 0, changed: 0, removed: 0 });
    expect((await deployments(w.id)).length).toBe(rowsAgain.length + 1);

    const d3 = clone(d2);
    delete d3.reports.trips_by_seats;
    expect((await w.go(d3)).result).toBe('applied');
    expect(await n('public.reports where workspace_id = $1 and deleted_at is null', w.id)).toBe(0);
  });
});

describe('[platform] [security] config apply: nothing a function runs on, or a rule is made of, is stored in a row, an audit entry or a log', () => {
  test('canary: function source, rule body and test data, with a failing function test and an error thrown inside the apply, stay out of the deployment, the audit log and the logs', async () => {
    const source = 'canary_fn_source_7731';
    const bodyVar = 'canary_rule_body_5520';
    const testData = 'canary_test_input_9907';
    const logs: string[] = [];
    const keep = (...args: unknown[]) => void logs.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    const spies = (['log', 'error', 'warn', 'debug', 'verbose', 'fatal'] as const).map((m) => jest.spyOn(Logger.prototype, m).mockImplementation(keep as never));
    const con = (['log', 'error', 'warn', 'info', 'debug'] as const).map((m) => jest.spyOn(console, m).mockImplementation(keep as never));
    const own = await newWs();
    const d = logic(await own.current());
    d.functions.seat_check!.code = `(input) => ({ ok: input.${source} === undefined })`;
    d.functions.seat_check!.tests = { tests: [{ name: 'accepts', input: { note: testData }, expect: { ok: true } }] };
    d.rules.seat_fee!.rule.inputs = { [bodyVar]: { required: true, type: 'number' } } as never;
    d.rules.seat_fee!.rule.output = { type: 'number' };
    d.rules.seat_fee!.rule.body = { var: bodyVar };
    d.rules.seat_fee!.tests = { tests: [{ name: 'one', input: { [bodyVar]: 4 }, expect: 4 }] };
    try {
      const failing = clone(d);
      failing.functions.seat_check!.tests = { tests: [{ name: 'rejects', input: { note: testData }, expect: { ok: false } }] };
      await own.go(failing).then(() => null, () => null);
      svc.setTestHook(async (e) => {
        if (e.point === 'after_appliers') throw new Error(`upstream said ${source} ${bodyVar} ${testData}`);
      });
      await own.go(d).then(() => null, () => null);
      svc.setTestHook(null);
      expect((await own.go(d)).result).toBe('applied');
    } finally {
      [...spies, ...con].forEach((s) => s.mockRestore());
    }
    const stored = JSON.stringify([await deployments(own.id), await adminSql(`select action, data from public.audit_log where workspace_id = $1`, [own.id])]);
    for (const c of [source, bodyVar, testData]) {
      expect(stored).not.toContain(c);
      expect(logs.join('\n')).not.toContain(c);
    }
  });
});


// ---- review round 1 ------------------------------------------------------------------------------------------------------------------------

/** A role with these permissions held by carol (and only these, on top of her member role). */
async function carolWith(ws: string, perms: string[]): Promise<void> {
  const role = `r${++seq}`;
  await adminSql(`insert into public.workspace_roles (workspace_id, key, name, permissions) values ($1, $2, $2, $3::text[])`, [ws, role, perms]);
  await adminSql(`update public.workspace_members set role_keys = array[$3]::text[] where workspace_id = $1 and user_id = $2`, [ws, SEED.users.carol, role]);
}
const exhaustedBy = async (w: W, d: PackageModel, who: SeedUser = 'alice', over: Partial<ApplyOptions> = {}): Promise<unknown> => w.go(d, over, who).then(() => null, (e: unknown) => e);
const publishedStates = (ws: string) =>
  adminSql<{ key: string; assignee_rule: unknown }>(
    `select s.key, s.assignee_rule from public.states s join public.workflows w on w.workspace_id = s.workspace_id and w.published_version_id = s.version_id where w.workspace_id = $1 and w.key = 'trip_pickup' order by s.key`,
    [ws],
  );

describe('[platform] config apply: review round 1 (workflow, rules, forms, reports)', () => {
  test('MUST 1: a state keeps its assignee rule when the workflow changes (the files carry none)', async () => {
    const w = await newWs();
    const d = logic(await w.current());
    expect((await w.go(d)).result).toBe('applied');
    const rule = JSON.stringify({ kind: 'role', roleKey: 'admin', onEmpty: { kind: 'unassigned' } });
    await adminSql(`begin; set local session_replication_role = replica; update public.states set assignee_rule = '${rule}'::jsonb where workspace_id = '${w.id}' and key = 'waiting' and version_id = (select published_version_id from public.workflows where workspace_id = '${w.id}' and key = 'trip_pickup'); commit;`);
    const d2 = clone(await w.current());
    d2.workflows.trip_pickup!.workflow.states = d2.workflows.trip_pickup!.workflow.states.map((s) => (s.key === 'waiting' ? { ...s, name: 'Waiting for pickup' } : s));
    expect((await w.go(d2)).result).toBe('applied');
    const states = await publishedStates(w.id);
    expect(states.find((s) => s.key === 'waiting')!.assignee_rule).toEqual({ kind: 'role', roleKey: 'admin', onEmpty: { kind: 'unassigned' } });
    expect(states.find((s) => s.key === 'picked_up')!.assignee_rule).toBeNull();
    expect(states.length).toBe(2);
  });

  test('MUST 2: a workflow whose functions read a table of their own applies for a person, keeps the table key, and is refused for a key, which writes nothing', async () => {
    const w = await newWs();
    const k = ((await as('alice').post(`/v1/workspaces/${w.id}/api-keys`).send({ name: `k-${++seq}`, scopes: ['config:apply' satisfies Scope] })).body as { key: string }).key;
    const d = logic(await w.current());
    (d.workflows.trip_pickup!.transitions.record as { checks: unknown[] }).checks = [];
    expect((await w.go(d)).result).toBe('applied');
    const d2 = clone(await w.current());
    d2.workflows.trip_pickup!.workflow.version.startChecks = [{ key: 's1', label: 'Start', message: 'no', severity: 'block', function: { functionId: 'seat_check', versionId: null, bindings: [{ name: 'tables', kind: 'schema', tables: ['trips'] }] } }] as never;
    const before = await w.hash();
    const rows = await versionRows(w.id);
    const r = await http().post(`/test-config-apply-logic/ws/${w.id}`).set({ authorization: `Bearer ${k}` }).send({ model: d2, opts: { planHash: before, approvedBy: SEED.users.bob, deployment: { environment: 'local' } } });
    expect({ status: r.status, reason: r.body?.details?.reason }).toEqual({ status: 403, reason: 'principal_cannot_grant' });
    expect(await w.hash()).toBe(before);
    expect(await versionRows(w.id)).toEqual(rows);
    expect((await w.go(d2)).result).toBe('applied');
    const back = await w.current();
    expect(back.workflows.trip_pickup!.workflow.version.startChecks).toMatchObject([{ function: { bindings: [{ kind: 'schema', tables: ['trips'] }] } }]);
  });

  test('MUST 2: the in-transaction check counts a start check that reads a table as the workflow: a key is refused, a person without manage access is refused, a person with it passes', async () => {
    const w = await newWs();
    expect((await w.go(logic(await w.current()))).result).toBe('applied');
    const fnId = (await adminSql<{ id: string }>(`select id from public.functions where workspace_id = $1 and key = 'seat_check'`, [w.id]))[0]!.id;
    const check = { key: 's1', label: 'Start', message: 'no', severity: 'block', function: { functionId: fnId, versionId: null, bindings: [{ name: 'tables', kind: 'schema', tables: ['trips'] }] } } as never;
    const made = await makeWorkflow(w.id, 'alice', { key: `solo_${++seq}`, states: [{ key: 'start', name: 'start', kind: 'initial' }, { key: 'done', name: 'done', kind: 'final' }] as never, transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }] as never, version: { startChecks: [check] } });
    const ctx: TenantContext = { workspaceId: w.id, actor: { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} }, requestId: `req-cfg-logic-${++seq}` };
    const run = (key: boolean) => t.app.get(DbService).withDdl(ctx, null, (tx) => t.app.get(PublishService).assertReadAsManageInTx(tx, ctx, made.versionId, { key }));
    await expect(run(true)).rejects.toMatchObject({ code: 'forbidden', details: { reason: 'principal_cannot_grant' } });
    await expect(run(false)).resolves.toBeUndefined();
    // a member with no manage access to the table is refused, naming the permission
    const carol: TenantContext = { ...ctx, actor: { kind: 'user', userId: SEED.users.carol, roles: ['member'], attributes: {} } };
    await expect(t.app.get(DbService).withDdl(carol, null, (tx) => t.app.get(PublishService).assertReadAsManageInTx(tx, carol, made.versionId, { key: false }))).rejects.toMatchObject({ code: 'missing_permission', details: { permission: 'manage' } });
  });

  test('MUST 3: a rule file without effectiveFrom takes today and converges on a second apply; a date before today, or before the published version, is refused before the transaction', async () => {
    const w = await newWs();
    // a zone whose date is not the UTC date right now (+14 or -11: one of them always differs), so the UTC fallback could not pass
    const zone = todayIn('Pacific/Kiritimati') !== todayIn(null) ? 'Pacific/Kiritimati' : 'Pacific/Pago_Pago';
    await adminSql(`update public.workspaces set settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{timezone}', $2::jsonb, true) where id = $1`, [w.id, JSON.stringify(zone)]);
    const none = logic(await w.current());
    delete (none.rules.seat_fee!.rule as { effectiveFrom?: string }).effectiveFrom;
    expect((await w.go(none)).result).toBe('applied');
    const published = (await adminSql<{ effective_from: string }>(`select to_char(v.effective_from, 'YYYY-MM-DD') as effective_from from public.rule_versions v join public.rules r on r.id = v.rule_id where r.workspace_id = $1 and r.key = 'seat_fee' and v.status = 'published'`, [w.id]))[0]!.effective_from;
    expect(published).toBe(todayIn(zone));
    expect(published).not.toBe(todayIn(null));
    const once = await w.hash();
    const again = logic(await w.current());
    delete (again.rules.seat_fee!.rule as { effectiveFrom?: string }).effectiveFrom;
    expect((await w.go(again)).result).toBe('applied');
    expect(await w.hash()).toBe(once);
    expect(await n('public.rule_versions where workspace_id = $1', w.id)).toBe(1);
  });

  test('MUST 3b: dates the file states are still checked', async () => {
    const w = await newWs();

    const past = logic(await w.current());
    past.rules.seat_fee!.rule.effectiveFrom = '2020-01-01';
    expect(await exhaustedBy(w, past)).toMatchObject({ code: 'invalid_definition', details: { reason: 'rule_effective_date_past', objects: ['rule:seat_fee'] } });
    expect(await n('public.rules where workspace_id = $1', w.id)).toBe(0);

    const d = logic(await w.current());
    expect((await w.go(d)).result).toBe('applied');
    const earlier = clone(await w.current());
    earlier.rules.seat_fee!.rule.effectiveFrom = daysFromToday(30); // after today, before the published SEEDED_FROM
    earlier.rules.seat_fee!.rule.body = { '*': [{ var: 'seats' }, { var: 'fee' }, 1] };
    const rows = await versionRows(w.id);
    expect(await exhaustedBy(w, earlier)).toMatchObject({ code: 'invalid_definition', details: { reason: 'rule_effective_date_past', objects: ['rule:seat_fee'] } });
    expect(await versionRows(w.id)).toEqual(rows);
    const dateless = clone(await w.current()); // a changed rule without a date would take today, before the published SEEDED_FROM: refused before the transaction too
    delete (dateless.rules.seat_fee!.rule as { effectiveFrom?: string }).effectiveFrom;
    dateless.rules.seat_fee!.rule.body = { '*': [{ var: 'seats' }, { var: 'fee' }, 2] };
    expect(await exhaustedBy(w, dateless)).toMatchObject({ code: 'invalid_definition', details: { reason: 'rule_effective_date_past', objects: ['rule:seat_fee'] } });
    expect(await versionRows(w.id)).toEqual(rows);
  });

  test('MUST 3c: a rule file with effectiveFrom null counts as no date and converges on a second apply', async () => {
    const w = await newWs();
    const none = logic(await w.current());
    (none.rules.seat_fee!.rule as { effectiveFrom?: string | null }).effectiveFrom = null;
    expect((await w.go(none)).result).toBe('applied');
    const once = await w.hash();
    const again = logic(await w.current());
    (again.rules.seat_fee!.rule as { effectiveFrom?: string | null }).effectiveFrom = null;
    expect((await w.go(again)).result).toBe('applied');
    expect(await w.hash()).toBe(once);
    expect(await n('public.rule_versions where workspace_id = $1', w.id)).toBe(1);
  });

  test('SHOULD 5: the approver must hold publish_rules (checked before the transaction), and the rule publish is audited with the way it came about', async () => {
    const w = await newWs();
    await adminSql(`insert into public.workspace_roles (workspace_id, key, name, permissions) values ($1, 'wsmgr', 'Workspace manager', array['manage_workspace'])`, [w.id]);
    await adminSql(`update public.workspace_members set role_keys = array['wsmgr'] where workspace_id = $1 and user_id = $2`, [w.id, SEED.users.carol]);
    const d = logic(await w.current());
    expect(await exhaustedBy(w, d, 'alice', { approvedBy: SEED.users.carol })).toMatchObject({ code: 'four_eyes', details: { reason: 'approver_cannot_publish_rules' } });
    expect(await n('public.rules where workspace_id = $1', w.id)).toBe(0);

    const dep = await w.go(d);
    const [entry] = await audit(w.id, 'config.rule.published');
    expect(entry!.data).toMatchObject({ via: 'config_apply', deploymentId: dep.id, callerUserId: SEED.users.alice });
    expect(entry!.actor_id).toBe(SEED.users.bob);
  });

  test('SHOULD 5: with rules.publisherMustDiffer ON the apply publishes (caller edits, approver publishes); a key apply audits its key id', async () => {
    for (const on of [true, false]) {
      const w = await newWs();
      await adminSql(`update public.workspaces set settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{rules,publisherMustDiffer}', $2::jsonb, true) where id = $1`, [w.id, JSON.stringify(on)]);
      expect((await w.go(base(await w.current()))).result).toBe('applied');
      const k = ((await as('alice').post(`/v1/workspaces/${w.id}/api-keys`).send({ name: `k-${++seq}`, scopes: ['config:apply' satisfies Scope] })).body as { key: string }).key;
      const d = logic(await w.current());
      delete (d as { workflows: Record<string, unknown> }).workflows.trip_pickup;
      const r = await http().post(`/test-config-apply-logic/ws/${w.id}`).set({ authorization: `Bearer ${k}` }).send({ model: d, opts: { planHash: await w.hash(), approvedBy: SEED.users.bob, deployment: { environment: 'local' } } });
      expect({ on, status: r.status }).toEqual({ on, status: 200 });
      const v = await adminSql<{ published_by: string | null; editors: string[] }>(`select published_by, editors from public.rule_versions where workspace_id = $1 and status = 'published'`, [w.id]);
      expect(v[0]!.published_by).toBe(SEED.users.bob);
      expect(v[0]!.editors).not.toContain(SEED.users.bob);
      const [entry] = await audit(w.id, 'config.rule.published');
      expect(entry!.data).toHaveProperty('apiKeyId');
      // the publish itself is audited with the key too (the approver is the publisher, the key is the way it came about)
      const [pub] = await audit(w.id, 'rule.published');
      expect(pub!.actor_id).toBe(SEED.users.bob);
      expect(pub!.data).toHaveProperty('apiKeyId');
    }
  });

  test('SHOULD 6: a changed form is published with serverOnly recomputed, as a save does (a package that leaves the flag off still gets it), and the same package applied again changes nothing', async () => {
    const w = await newWs();
    const d = base(await w.current());
    d.roles.dispatcher = { key: 'dispatcher', name: 'Dispatcher', permissions: [], moduleAccess: [{ module: 'ops', actions: ['view'] }] } as never;
    d.tables.trips!.table.columns.push({ key: 'pay', label: 'Pay', type: 'number', position: 7 } as never);
    d.tables.trips!.access = { grants: [{ role: 'dispatcher', actions: ['create', 'edit', 'view'] }], columns: [{ column: 'pay', role: 'dispatcher', level: 'hidden' }] } as never;
    const form = clone(FORM) as { sections: { fields: unknown[] }[]; actions: unknown[]; settings: unknown; key: string; name: string; description: string; table: string };
    form.sections[0]!.fields = [
      { key: 'pay', label: 'Pay', type: 'number', column: 'pay' },
      { key: 'cap', label: 'Cap', type: 'computed', rules: { expression: { '+': [{ var: 'form.pay' }, 1] } } },
    ];
    expect((await w.go(d)).result).toBe('applied'); // the access first: forms are applied before table access, in one apply
    const withForm = clone(await w.current());
    withForm.forms.pickup_form = form as never;
    expect((await w.go(withForm)).result).toBe('applied');
    const flag = async () =>
      (await adminSql<{ definition: { sections: { fields: { key: string; serverOnly?: boolean }[] }[] } }>(`select v.definition from public.form_versions v join public.forms f on f.published_version_id = v.id and f.workspace_id = v.workspace_id where f.workspace_id = $1 and f.key = 'pickup_form'`, [w.id]))[0]!.definition.sections[0]!.fields.find((f) => f.key === 'cap')!.serverOnly;
    expect(await flag()).toBe(true);
    const d2 = clone(await w.current());
    const f2 = d2.forms.pickup_form as unknown as { settings: { submit_label: string }; sections: { fields: { key: string; serverOnly?: boolean }[] }[] };
    f2.settings.submit_label = 'Save pay';
    delete f2.sections[0]!.fields.find((f) => f.key === 'cap')!.serverOnly;
    expect((await w.go(d2)).result).toBe('applied');
    expect(await flag()).toBe(true);
    // the flag is derived: the file may carry it or not, applying the same package again writes no form version
    const rows = await versionRows(w.id);
    expect((await w.go(d2)).result).toBe('applied');
    expect(await versionRows(w.id)).toEqual(rows);
  });

  test('SHOULD 7: changing the access of a report keeps the admin and owner grants the package cannot hold (both rows stay)', async () => {
    const w = await newWs();
    const d = logic(await w.current(), { report: true });
    expect((await w.go(d)).result).toBe('applied');
    const rid = (await adminSql<{ id: string }>(`select id from public.reports where workspace_id = $1 and key = 'trips_by_seats'`, [w.id]))[0]!.id;
    await adminSql(`insert into public.report_access (workspace_id, report_id, role_key, actions) values ($1, $2, 'admin', array['view']), ($1, $2, 'owner', array['view'])`, [w.id, rid]);
    const d2 = clone(await w.current());
    d2.reports.trips_by_seats!.access = { grants: [{ role: 'member', actions: ['view'] }], overrides: [] } as never;
    expect((await w.go(d2)).result).toBe('applied');
    const rows = await adminSql<{ role_key: string }>(`select role_key from public.report_access where workspace_id = $1 and report_id = $2 order by role_key`, [w.id, rid]);
    expect(rows.map((r) => r.role_key)).toEqual(['admin', 'member', 'owner']);
  });

  test('SHOULD 8: a function, a form and a rule removed once cannot be added again under the same key: the plan refuses it (server_omitted_archived) before anything is written', async () => {
    const w = await newWs();
    const d = base(await w.current());
    d.functions.seat_check = clone(FUNCTION) as never;
    d.rules.seat_fee = clone(RULE) as never;
    d.forms.pickup_form = clone(FORM) as never;
    expect((await w.go(d)).result).toBe('applied');
    const gone = clone(await w.current());
    delete gone.functions.seat_check;
    delete gone.rules.seat_fee;
    delete gone.forms.pickup_form;
    expect((await w.go(gone)).result).toBe('applied'); // all three removed (archived)
    expect(await n('public.functions where workspace_id = $1 and archived_at is not null', w.id)).toBe(1);
    for (const [kind, add] of [
      ['function', (m: PackageModel) => void (m.functions.seat_check = clone(FUNCTION) as never)],
      ['form', (m: PackageModel) => void (m.forms.pickup_form = clone(FORM) as never)],
      ['rule', (m: PackageModel) => void (m.rules.seat_fee = clone(RULE) as never)],
    ] as const) {
      const m = base(await w.current());
      add(m);
      const before = await w.hash();
      const deps = (await deployments(w.id)).length;
      // the plan already blocks a key whose archived object the export left out; the preflight check is the backstop for the one it did not
      expect({ kind, err: await exhaustedBy(w, m) }).toMatchObject({ err: { code: 'conflict', details: { reason: 'server_omitted_archived' } } });
      expect(await w.hash()).toBe(before);
      expect((await deployments(w.id)).length).toBe(deps);
    }
  });

  test('NOTE: a function, a rule and a workflow that hold a draft are refused before the transaction (draft_exists), with the object id', async () => {
    const w = await newWs();
    const d = logic(await w.current());
    expect((await w.go(d)).result).toBe('applied');
    const idOf = async (table: string) => (await adminSql<{ id: string }>(`select id from public.${table} where workspace_id = $1 limit 1`, [w.id]))[0]!.id;
    const fnId = await idOf('functions');
    const wfId = await idOf('workflows');
    const ruleId = await idOf('rules');
    expect((await as('alice').post(`/v1/functions/${fnId}/draft`).send({})).status).toBe(200);
    expect((await as('alice').post(`/v1/workflows/${wfId}/draft`).send({})).status).toBe(200);
    const ruleDraft = { inputs: RULE.rule.inputs, params: {}, body: RULE.rule.body, output: { type: 'number' }, tests: [] };
    expect((await as('alice').put(`/v1/workspaces/${w.id}/rules/${ruleId}/draft`).send(ruleDraft)).status).toBeLessThan(300);
    // a changed function also republishes the workflow that uses it, which holds a draft too
    const kinds: [string, (m: PackageModel) => void, string[]][] = [
      ['function', (m) => void (m.functions.seat_check!.code = '(input) => { const fine = true; return { ok: fine }; }'), ['function:seat_check', 'workflow:trip_pickup']],
      ['workflow', (m) => void (m.workflows.trip_pickup!.workflow.states = m.workflows.trip_pickup!.workflow.states.map((s) => ({ ...s, name: `${s.name}!` }))), ['workflow:trip_pickup']],
      ['rule', (m) => { m.rules.seat_fee!.rule.effectiveFrom = LATER_FROM; m.rules.seat_fee!.rule.body = { '*': [{ var: 'seats' }, { var: 'fee' }, 1] }; }, ['rule:seat_fee']],
    ];
    for (const [kind, edit, objects] of kinds) {
      const m = clone(await w.current());
      edit(m);
      const before = await w.hash();
      const rows = await versionRows(w.id);
      expect({ kind, err: await exhaustedBy(w, m) }).toMatchObject({ err: { code: 'conflict', details: { reason: 'draft_exists', objects } } });
      expect(await w.hash()).toBe(before);
      expect(await versionRows(w.id)).toEqual(rows);
    }
  });

  test('a workflow that only uses a changed function, and holds an open draft, is refused before the transaction (draft_exists) and nothing is written', async () => {
    const w = await newWs();
    expect((await w.go(logic(await w.current()))).result).toBe('applied');
    const wfId = (await adminSql<{ id: string }>(`select id from public.workflows where workspace_id = $1 limit 1`, [w.id]))[0]!.id;
    expect((await as('alice').post(`/v1/workflows/${wfId}/draft`).send({})).status).toBe(200);
    const m = clone(await w.current());
    m.functions.seat_check!.code = '(input) => { const fine = true; return { ok: fine }; }';
    const before = await w.hash();
    const rows = await versionRows(w.id);
    expect(await exhaustedBy(w, m)).toMatchObject({ code: 'conflict', details: { reason: 'draft_exists', objects: ['workflow:trip_pickup'] } });
    expect(await w.hash()).toBe(before);
    expect(await versionRows(w.id)).toEqual(rows);
  });

  test('NOTE: removing a form that a workflow of the package still uses is refused before the transaction (object_in_use)', async () => {
    const w = await newWs();
    const d = logic(await w.current());
    expect((await w.go(d)).result).toBe('applied');
    const gone = clone(await w.current());
    delete gone.forms.pickup_form;
    expect(await exhaustedBy(w, gone)).toMatchObject({ code: 'invalid_definition', details: { reason: 'object_in_use', objects: ['form:pickup_form'] } });
  });

  test('SHOULD 10: a rule that a workflow transform calls cannot be removed (early refusal, nothing written)', async () => {
    const w = await newWs();
    const d = logic(await w.current());
    expect((await w.go(d)).result).toBe('applied');
    const used = clone(await w.current());
    (used.workflows.trip_pickup!.transitions.record as { transforms: unknown[] }).transforms = [{ rule: 'seat_fee', inputs: { seats: { column: 'seats' }, fee: { value: 500 } }, map: {} }];
    delete used.rules.seat_fee;
    const before = await w.hash();
    expect(await exhaustedBy(w, used)).toMatchObject({ code: 'invalid_definition', details: { reason: 'object_in_use', objects: ['rule:seat_fee'] } });
    expect(await w.hash()).toBe(before);
  });

  test('SHOULD 10: a rule that a form calls cannot be archived: the rule service refuses inside the transaction and everything rolls back', async () => {
    const w = await newWs();
    const d = logic(await w.current());
    expect((await w.go(d)).result).toBe('applied');
    const withCall = clone(await w.current());
    (withCall.forms.pickup_form!.sections[0] as { visible_if: unknown }).visible_if = { rule: ['seat_fee', { seats: 1, fee: 1 }] };
    expect((await w.go(withCall)).result).toBe('applied');
    const gone = clone(withCall);
    delete gone.rules.seat_fee;
    (gone.forms.pickup_form!.sections[0] as { visible_if: unknown }).visible_if = { rule: ['seat_fee', { seats: 1, fee: 1 }] };
    const before = await w.hash();
    expect(await exhaustedBy(w, gone)).toMatchObject({ code: 'conflict' });
    expect(await w.hash()).toBe(before);
  });
});

describe('[platform] [security] config apply: permissions of a person per kind', () => {
  const setup = async (): Promise<{ w: W; applied: PackageModel }> => {
    const w = await newWs();
    await adminSql(`insert into public.workspace_roles (workspace_id, key, name, permissions) values ($1, 'wsmgr', 'Workspace manager', array['manage_workspace'])`, [w.id]);
    const applied = logic(await w.current(), { report: true });
    expect((await w.go(applied)).result).toBe('applied');
    return { w, applied };
  };
  const asCarol = async (w: W, perms: string[], d: PackageModel): Promise<unknown> => {
    await carolWith(w.id, ['manage_workspace', ...perms]);
    d.roles = (await w.current()).roles;
    const before = await w.hash();
    const rows = await versionRows(w.id);
    const err = await exhaustedBy(w, d, 'carol', { approvedBy: SEED.users.bob });
    expect(await w.hash()).toBe(before);
    expect(await versionRows(w.id)).toEqual(rows);
    return err;
  };
  const touchWorkflow = (m: PackageModel): PackageModel => {
    const c = clone(m);
    c.workflows.trip_pickup!.workflow.states = c.workflows.trip_pickup!.workflow.states.map((s) => ({ ...s, name: `${s.name}!` }));
    return c;
  };

  test('design_workflows and publish_workflows are each asked for a workflow change', async () => {
    const { w, applied } = await setup();
    const d = touchWorkflow(clone(applied));
    expect(await asCarol(w, ['publish_workflows'], d)).toMatchObject({ code: 'missing_permission', details: { permission: 'design_workflows' } });
    expect(await asCarol(w, ['design_workflows'], d)).toMatchObject({ code: 'missing_permission', details: { permission: 'publish_workflows' } });
  });

  test('manage_forms is asked of a person for a form change (the workflow that uses the form is republished, so it needs design and publish too)', async () => {
    const { w, applied } = await setup();
    const d = clone(applied);
    (d.forms.pickup_form!.sections[0]!.fields[0] as { label: string }).label = 'Seats taken';
    expect(await asCarol(w, [], d)).toMatchObject({ code: 'missing_permission', details: { permission: 'design_workflows' } });
    expect(await asCarol(w, ['design_workflows', 'publish_workflows'], d)).toMatchObject({ code: 'missing_permission', details: { permission: 'manage_forms' } });
  });

  test('a kind permission revoked from the caller between the checks and the transaction refuses the apply inside it, and nothing is written', async () => {
    const { w, applied } = await setup();
    const d = clone(applied);
    (d.forms.pickup_form!.sections[0]!.fields[0] as { label: string }).label = 'Seats taken';
    await adminSql(`insert into public.workspace_roles (workspace_id, key, name, permissions) values ($1, 'nofm', 'No forms', array['manage_workspace', 'design_workflows', 'publish_workflows'])`, [w.id]);
    await carolWith(w.id, ['manage_workspace', 'manage_forms', 'design_workflows', 'publish_workflows']);
    d.roles = (await w.current()).roles;
    const before = await w.hash();
    const rows = await versionRows(w.id);
    svc.setTestHook(async (e) => {
      if (e.point === 'after_prepare') await adminSql(`update public.workspace_members set role_keys = array['nofm'] where workspace_id = $1 and user_id = $2`, [w.id, SEED.users.carol]);
    });
    expect(await exhaustedBy(w, d, 'carol', { approvedBy: SEED.users.bob })).toMatchObject({ code: 'missing_permission', details: { permission: 'manage_forms' } });
    expect(await w.hash()).toBe(before);
    expect(await versionRows(w.id)).toEqual(rows);
    expect((await deployments(w.id)).at(-1)!.result).toBe('failed');
  });

  test('publish_rules is the approver\'s, not the caller\'s: a caller with manage_rules only may apply a rule', async () => {
    const { w, applied } = await setup();
    const d = clone(applied);
    d.rules.seat_fee!.rule.effectiveFrom = LATER_FROM;
    d.rules.seat_fee!.rule.body = { '*': [{ var: 'seats' }, { var: 'fee' }, 1] };
    d.rules.seat_fee!.tests = { tests: [{ name: 'three seats', input: { seats: 3, fee: 500 }, expect: 1500 }] };
    await carolWith(w.id, ['manage_workspace', 'manage_rules']);
    d.roles = (await w.current()).roles;
    expect((await w.go(d, { approvedBy: SEED.users.bob }, 'carol')).result).toBe('applied');
  });

  test('manage_reports is asked for a report, and manage_access for a report access change', async () => {
    const { w, applied } = await setup();
    const rep = clone(applied);
    rep.reports.trips_by_seats!.schedule = '0 6 * * *';
    expect(await asCarol(w, [], rep)).toMatchObject({ code: 'missing_permission', details: { permission: 'manage_reports' } });
    const acc = clone(applied);
    acc.reports.trips_by_seats!.access = { grants: [{ role: 'member', actions: ['view'] }], overrides: [] } as never;
    expect(await asCarol(w, ['manage_reports'], acc)).toMatchObject({ code: 'missing_permission', details: { permission: 'manage_access' } });
  });

  test('ledger_post is asked of a person for a workflow that posts to the ledger, and a key cannot apply one', async () => {
    const { w, applied } = await setup();
    const d = touchWorkflow(clone(applied));
    (d.workflows.trip_pickup!.transitions.record as { commitEffects: unknown[] }).commitEffects = [
      { key: 'p', kind: 'ledger_post', table: '', ledger: { lines: [{ account: 'cust', bucket: 'available', amount: '-500' }, { account: 'shop', bucket: 'available', amount: '500' }] } },
    ];
    expect(await asCarol(w, ['design_workflows', 'publish_workflows'], d)).toMatchObject({ code: 'missing_permission', details: { permission: 'ledger_post' } });
    const k = ((await as('alice').post(`/v1/workspaces/${w.id}/api-keys`).send({ name: `k-${++seq}`, scopes: ['config:apply' satisfies Scope] })).body as { key: string }).key;
    const r = await http().post(`/test-config-apply-logic/ws/${w.id}`).set({ authorization: `Bearer ${k}` }).send({ model: d, opts: { planHash: await w.hash(), approvedBy: SEED.users.bob, deployment: { environment: 'local' } } });
    expect({ status: r.status, reason: r.body?.details?.reason }).toEqual({ status: 403, reason: 'principal_cannot_grant' });
  });
});

describe('[platform] [security] config apply: a key acts as its creator, with the rights of its creator per kind', () => {
  const setupKey = async (creatorPerms: string[]): Promise<{ w: W; applied: PackageModel; send: (d: PackageModel) => Promise<{ status: number; body: { code?: string; result?: string; details?: { permission?: string } } }> }> => {
    const w = await newWs();
    const applied = logic(await w.current(), { report: true });
    expect((await w.go(applied)).result).toBe('applied');
    const made = await as('bob').post(`/v1/workspaces/${w.id}/api-keys`).send({ name: `k-${++seq}`, scopes: ['config:apply' satisfies Scope] });
    expect(made.status).toBeLessThan(300);
    const k = (made.body as { key: string }).key;
    // the creator (bob, an admin when the key is made) is now an ordinary member holding only what the test gives
    const role = `r${++seq}`;
    await adminSql(`insert into public.workspace_roles (workspace_id, key, name, permissions) values ($1, $2, $2, $3::text[])`, [w.id, role, ['manage_workspace', ...creatorPerms]]);
    await adminSql(`update public.workspace_members set role = 'member', role_keys = array[$3]::text[] where workspace_id = $1 and user_id = $2`, [w.id, SEED.users.bob, role]);
    const send = async (d: PackageModel) => {
      const r = await http().post(`/test-config-apply-logic/ws/${w.id}`).set({ authorization: `Bearer ${k}` }).send({ model: d, opts: { planHash: await w.hash(), approvedBy: SEED.users.alice, deployment: { environment: 'local' } } });
      return r as never;
    };
    return { w, applied: clone(await w.current()), send };
  };
  // [permission asked, kind, the edit, the other permissions the creator holds so that this one is the first missing (they are asked in alphabetical order)]
  const wf = ['design_workflows', 'publish_workflows'];
  const edits: [string, string, (m: PackageModel) => void, string[]][] = [
    ['manage_functions', 'function', (m) => void (m.functions.seat_check!.code = '(input) => { const fine = true; return { ok: fine }; }'), wf],
    ['manage_rules', 'rule', (m) => { m.rules.seat_fee!.rule.effectiveFrom = LATER_FROM; m.rules.seat_fee!.rule.body = { '*': [{ var: 'seats' }, { var: 'fee' }, 1] }; m.rules.seat_fee!.tests = { tests: [{ name: 'three seats', input: { seats: 3, fee: 500 }, expect: 1500 }] }; }, []],
    ['design_workflows', 'workflow', (m) => void (m.workflows.trip_pickup!.workflow.states = m.workflows.trip_pickup!.workflow.states.map((s) => ({ ...s, name: `${s.name}!` }))), []],
    ['publish_workflows', 'workflow', (m) => void (m.workflows.trip_pickup!.workflow.states = m.workflows.trip_pickup!.workflow.states.map((s) => ({ ...s, name: `${s.name}?` }))), ['design_workflows']],
    ['manage_forms', 'form', (m) => void ((m.forms.pickup_form!.sections[0]!.fields[0] as { label: string }).label = 'Seats taken'), wf],
    ['manage_reports', 'report', (m) => void (m.reports.trips_by_seats!.schedule = '0 6 * * *'), []],
  ];

  test.each(edits)('a key whose creator lacks %s cannot apply a %s change, and nothing is written', async (perm, _kind, edit, others) => {
    const { w, applied, send } = await setupKey(others);
    const d = clone(applied);
    edit(d);
    const before = await w.hash();
    const rows = await versionRows(w.id);
    const r = await send(d);
    expect({ status: r.status, code: r.body.code, permission: r.body.details?.permission }).toEqual({ status: 403, code: 'missing_permission', permission: perm });
    expect(await w.hash()).toBe(before);
    expect(await versionRows(w.id)).toEqual(rows);
  });

  test.each(edits)('a key whose creator holds %s (and the others it needs) applies a %s change', async (perm, _kind, edit, others) => {
    const { w, applied, send } = await setupKey([perm, ...others, ...(_kind === 'workflow' ? wf : [])]);
    const d = clone(applied);
    edit(d);
    const r = await send(d);
    expect({ status: r.status, result: r.body.result }).toEqual({ status: 200, result: 'applied' });
    expect(await w.hash()).not.toBe(hashModel(renderPackage(applied)));
  });

  test('a key whose creator loses a kind permission between the checks and the transaction is refused inside it, and nothing is written', async () => {
    const { w, send } = await setupKey(['manage_functions', ...wf]);
    await adminSql(`insert into public.workspace_roles (workspace_id, key, name, permissions) values ($1, 'nofn', 'No functions', array['manage_workspace', 'design_workflows', 'publish_workflows'])`, [w.id]);
    const d = clone(await w.current());
    edits[0]![2](d);
    const before = await w.hash();
    const rows = await versionRows(w.id);
    svc.setTestHook(async (e) => {
      if (e.point === 'after_prepare') await adminSql(`update public.workspace_members set role_keys = array['nofn'] where workspace_id = $1 and user_id = $2`, [w.id, SEED.users.bob]);
    });
    const r = await send(d);
    expect({ status: r.status, code: r.body.code }).toEqual({ status: 403, code: 'missing_permission' });
    expect(await w.hash()).toBe(before);
    expect(await versionRows(w.id)).toEqual(rows);
  });

});

describe('[platform] config apply: review round 2', () => {
  const ownerCtx = (ws: string): TenantContext => ({ workspaceId: ws, actor: { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} }, requestId: `req-cfg-logic-${++seq}` });
  /** A computed field over `pay`, a column the dispatcher role will see or not. */
  const payForm = (label = 'Pay') => {
    const form = clone(FORM) as { sections: { fields: unknown[] }[] };
    form.sections[0]!.fields = [
      { key: 'pay', label, type: 'number', column: 'pay' },
      { key: 'cap', label: 'Cap', type: 'computed', rules: { expression: { '+': [{ var: 'form.pay' }, 1] } } },
    ];
    return form;
  };
  const payPackage = (m: PackageModel, hidden: boolean, label = 'Pay'): PackageModel => {
    const d = base(m);
    d.roles.dispatcher = { key: 'dispatcher', name: 'Dispatcher', permissions: [], moduleAccess: [{ module: 'ops', actions: ['view'] }] } as never;
    d.tables.trips!.table.columns.push({ key: 'pay', label: 'Pay', type: 'number', position: 7 } as never);
    d.tables.trips!.access = { grants: [{ role: 'dispatcher', actions: ['create', 'edit', 'view'] }], columns: hidden ? [{ column: 'pay', role: 'dispatcher', level: 'hidden' }] : [] } as never;
    d.forms.pickup_form = payForm(label) as never;
    return d;
  };
  const capFlag = async (ws: string) =>
    (await adminSql<{ definition: { sections: { fields: { key: string; serverOnly?: boolean }[] }[] } }>(`select v.definition from public.form_versions v join public.forms f on f.published_version_id = v.id and f.workspace_id = v.workspace_id where f.workspace_id = $1 and f.key = 'pickup_form'`, [ws]))[0]!.definition.sections[0]!.fields.find((f) => f.key === 'cap')!.serverOnly ?? false;

  test('removing a function writes a config.function.archived audit entry with the deployment, the caller and no values', async () => {
    const w = await newWs();
    const d = base(await w.current());
    d.functions.seat_check = clone(FUNCTION) as never;
    expect((await w.go(d)).result).toBe('applied');
    const gone = clone(await w.current());
    delete gone.functions.seat_check;
    const dep = await w.go(gone);
    const id = (await adminSql<{ id: string }>(`select id from public.functions where workspace_id = $1 and key = 'seat_check'`, [w.id]))[0]!.id;
    const [entry] = await audit(w.id, 'config.function.archived');
    expect(entry!.actor_id).toBe(SEED.users.alice);
    expect(entry!.data).toEqual({ via: 'config_apply', deploymentId: dep.id, callerUserId: SEED.users.alice });
    expect((await adminSql<{ target_id: string }>(`select target_id from public.audit_log where workspace_id = $1 and action = 'config.function.archived'`, [w.id]))[0]!.target_id).toBe(id);
  });

  test('a form with a computed field over a column hidden here, promoted from a workspace where it is visible, converges: a second apply writes no form version', async () => {
    const w = await newWs();
    expect((await w.go(payPackage(await w.current(), true))).result).toBe('applied'); // access and form in one package
    expect(await capFlag(w.id)).toBe(true);
    // the package from the other workspace: the same files, the flag off (as an export from where the column is visible writes them)
    const promoted = clone(await w.current());
    const f = promoted.forms.pickup_form as unknown as { sections: { fields: { key: string; serverOnly?: boolean }[] }[] };
    for (const x of f.sections[0]!.fields) delete x.serverOnly;
    (f as unknown as { settings: { submit_label: string } }).settings.submit_label = 'Save pay';
    expect((await w.go(promoted)).result).toBe('applied');
    expect(await capFlag(w.id)).toBe(true);
    const rows = await versionRows(w.id);
    const dep = await w.go(promoted);
    expect(dep.result).toBe('applied');
    expect(await versionRows(w.id)).toEqual(rows);
    const rowsAudit = await audit(w.id, 'config.apply');
    expect(rowsAudit[rowsAudit.length - 1]!.data).toMatchObject({ added: 0, changed: 0 });
    // the file with the flag on is the same file as far as the plan is concerned
    for (const x of f.sections[0]!.fields) if (x.key === 'cap') x.serverOnly = true;
    expect((await w.go(promoted)).result).toBe('applied');
    expect(await versionRows(w.id)).toEqual(rows);
  });

  test('an apply that hides a column and changes a form that reads it in one package marks the field serverOnly, and applying it again changes nothing', async () => {
    const w = await newWs();
    expect((await w.go(payPackage(await w.current(), false))).result).toBe('applied');
    expect(await capFlag(w.id)).toBe(false);
    const both = payPackage(await w.current(), true, 'Pay due');
    expect((await w.go(both)).result).toBe('applied');
    expect(await capFlag(w.id)).toBe(true);
    const rows = await versionRows(w.id);
    expect((await w.go(both)).result).toBe('applied');
    expect(await versionRows(w.id)).toEqual(rows);
    const a = await audit(w.id, 'config.apply');
    expect(a[a.length - 1]!.data).toMatchObject({ added: 0, changed: 0, removed: 0, renamed: 0 });
  });

  test('a rule change and a change of a caller that follows it in one package is refused by code (rule_caller_change_same_apply), and nothing is written', async () => {
    const w = await newWs();
    const d = logic(await w.current());
    delete (d as { workflows: Record<string, unknown> }).workflows.trip_pickup;
    (d.forms.pickup_form!.sections[0] as { visible_if: unknown }).visible_if = { rule: ['seat_fee', { seats: 1, fee: 1 }] };
    expect((await w.go(d)).result).toBe('applied');
    const next = clone(await w.current());
    next.rules.seat_fee!.rule.effectiveFrom = LATER_FROM;
    next.rules.seat_fee!.rule.inputs = { seats: { required: true, type: 'number' }, rate: { required: true, type: 'currency' } } as never;
    next.rules.seat_fee!.rule.body = { '*': [{ var: 'seats' }, { var: 'rate' }] };
    next.rules.seat_fee!.tests = { tests: [{ name: 'three seats', input: { seats: 3, rate: 500 }, expect: 1500 }] };
    (next.forms.pickup_form!.sections[0] as { visible_if: unknown }).visible_if = { rule: ['seat_fee', { seats: 1, rate: 1 }] };
    const before = await w.hash();
    const rows = await versionRows(w.id);
    expect(await exhaustedBy(w, next)).toMatchObject({ code: 'invalid_definition', details: { reason: 'rule_caller_change_same_apply', objects: ['form:pickup_form', 'rule:seat_fee'] } });
    expect(await w.hash()).toBe(before);
    expect(await versionRows(w.id)).toEqual(rows);
  });

  test.each(['function', 'form', 'rule'] as const)('the preflight itself refuses a %s added under the key of an archived one (%s_removed_and_readded), with the object id', async (kind) => {
    const w = await newWs();
    const d = base(await w.current());
    d.functions.seat_check = clone(FUNCTION) as never;
    d.rules.seat_fee = clone(RULE) as never;
    d.forms.pickup_form = clone(FORM) as never;
    expect((await w.go(d)).result).toBe('applied');
    const gone = clone(await w.current());
    delete gone.functions.seat_check;
    delete gone.rules.seat_fee;
    delete gone.forms.pickup_form;
    expect((await w.go(gone)).result).toBe('applied');
    const key = { function: 'seat_check', form: 'pickup_form', rule: 'seat_fee' }[kind];
    const ctx = ownerCtx(w.id);
    const run = () =>
      t.app.get(DbService).withDdl(ctx, null, (tx) => assertPreflight(tx, w.id, [{ op: 'add', id: `${kind}:${key}`, kind, key }], gone, d, '2026-10-18'));
    await expect(run()).rejects.toMatchObject({ code: 'invalid_definition', details: { reason: `${kind}_removed_and_readded`, objects: [`${kind}:${key}`] } });
  });

  test('FormsService.archiveInTx with refuseInUse refuses a form a published workflow still uses (conflict), and archives one nothing uses', async () => {
    const w = await newWs();
    expect((await w.go(logic(await w.current()))).result).toBe('applied');
    const formId = (await adminSql<{ id: string }>(`select id from public.forms where workspace_id = $1 and key = 'pickup_form'`, [w.id]))[0]!.id;
    const ctx = ownerCtx(w.id);
    const archive = () => t.app.get(DbService).withDdl(ctx, null, (tx) => withRole(tx, 'wb_app', () => t.app.get(FormsService).archiveInTx(tx, ctx, formId, { refuseInUse: true })));
    await expect(archive()).rejects.toMatchObject({ code: 'conflict' });
    expect(await n('public.forms where workspace_id = $1 and archived_at is not null', w.id)).toBe(0);
    // once no workflow version uses it, it goes
    const d = clone(await w.current());
    (d.workflows.trip_pickup!.transitions.record as { formKey: string | null }).formKey = null;
    expect((await w.go(d)).result).toBe('applied');
    await expect(archive()).resolves.toBeDefined();
    expect(await n('public.forms where workspace_id = $1 and archived_at is not null', w.id)).toBe(1);
  });

  // --- assignee rules of states --------------------------------------------------------------------------------------------------------
  /** The workflow with a third state, `loading` (a normal one between `waiting` and `picked_up`). */
  const withLoading = (m: PackageModel): PackageModel => {
    const d = clone(m);
    const wf = d.workflows.trip_pickup!;
    wf.workflow.states = [wf.workflow.states[0]!, { key: 'loading', name: 'Loading', kind: 'normal', position: { x: 120, y: 80 }, waitsForSignal: false, color: null } as never, wf.workflow.states[1]!];
    const rec = wf.transitions.record!;
    wf.transitions.record = { ...rec, toStateKey: 'loading' } as never;
    wf.transitions.finish = { ...clone(rec), key: 'finish', name: 'Finish', fromStateKey: 'loading', toStateKey: 'picked_up', formKey: null, checks: [] } as never;
    return d;
  };
  const ruleRow = JSON.stringify({ kind: 'role', roleKey: 'admin', onEmpty: { kind: 'unassigned' } });
  const setRule = (ws: string, state: string) =>
    adminSql(`begin; set local session_replication_role = replica; update public.states set assignee_rule = '${ruleRow}'::jsonb where workspace_id = '${ws}' and key = '${state}' and version_id = (select published_version_id from public.workflows where workspace_id = '${ws}' and key = 'trip_pickup'); commit;`);
  const startWith = async (): Promise<W> => {
    const w = await newWs();
    expect((await w.go(withLoading(logic(await w.current())))).result).toBe('applied');
    return w;
  };

  test('a workflow state added by an apply starts with no assignee rule, and the states that had one keep theirs', async () => {
    const w = await newWs();
    expect((await w.go(logic(await w.current()))).result).toBe('applied');
    await setRule(w.id, 'waiting');
    expect((await w.go(withLoading(await w.current()))).result).toBe('applied');
    const states = await publishedStates(w.id);
    expect(states.map((x) => x.key)).toEqual(['loading', 'picked_up', 'waiting']);
    expect(states.find((x) => x.key === 'loading')!.assignee_rule).toBeNull();
    expect(states.find((x) => x.key === 'waiting')!.assignee_rule).toEqual(JSON.parse(ruleRow));
  });

  test('a state that holds an assignee rule and becomes final in the files drops the rule, and the workflow publishes', async () => {
    const w = await startWith();
    await setRule(w.id, 'loading');
    const d = clone(await w.current());
    const wf = d.workflows.trip_pickup!;
    wf.workflow.states = wf.workflow.states.map((x) => (x.key === 'loading' ? ({ ...x, kind: 'final' } as never) : x));
    delete wf.transitions.finish;
    expect((await w.go(d)).result).toBe('applied');
    const states = await publishedStates(w.id);
    expect(states.find((x) => x.key === 'loading')).toMatchObject({ assignee_rule: null });
    expect(files(await w.current())).toEqual(files(d));
  });

  test('a state removed from the files takes its assignee rule with it', async () => {
    const w = await startWith();
    await setRule(w.id, 'loading');
    const d = clone(await w.current());
    const wf = d.workflows.trip_pickup!;
    wf.workflow.states = wf.workflow.states.filter((x) => x.key !== 'loading');
    delete wf.transitions.finish;
    wf.transitions.record = { ...wf.transitions.record!, toStateKey: 'picked_up' } as never;
    expect((await w.go(d)).result).toBe('applied');
    const states = await publishedStates(w.id);
    expect(states.map((x) => x.key)).toEqual(['picked_up', 'waiting']);
    expect(states.every((x) => x.assignee_rule === null)).toBe(true);
  });

  test.each([
    ['lookup', { name: 'x', kind: 'lookup', table: 'trips', column: 'code', expr: 'ZZ-0' }],
    ['query', { name: 'x', kind: 'query', table: 'trips' }],
    ['row with a table', { name: 'x', kind: 'row', table: 'trips' }],
  ])('a workflow whose function reads a table through a %s binding applies and the table stays a key', async (_n, binding) => {
    const w = await newWs();
    const d = logic(await w.current());
    (d.workflows.trip_pickup!.transitions.record as { checks: unknown[] }).checks = [];
    expect((await w.go(d)).result).toBe('applied');
    const d2 = clone(await w.current());
    d2.workflows.trip_pickup!.workflow.version.startChecks = [{ key: 's1', label: 'Start', message: 'no', severity: 'block', function: { functionId: 'seat_check', versionId: null, bindings: [binding] } }] as never;
    expect((await w.go(d2)).result).toBe('applied');
    const stored = await adminSql<{ t: string | null }>(
      `select (s.start_checks #>> '{0,function,bindings,0,table}') as t from public.workflow_versions s join public.workflows f on f.id = s.workflow_id where f.workspace_id = $1 and f.key = 'trip_pickup' and s.status = 'published'`,
      [w.id],
    );
    expect(stored[0]?.t).toBe('trips');
    expect((await w.current()).workflows.trip_pickup!.workflow.version.startChecks).toMatchObject([{ function: { bindings: [binding] } }]);
    const rowsAfter = await versionRows(w.id);
    expect((await w.go(clone(await w.current()))).result).toBe('applied');
    expect(await versionRows(w.id)).toEqual(rowsAfter);
  });
});

describe('[platform] config apply: post-commit work of a bound workflow, once per attempt', () => {
  test('a forced lock timeout on a bound workflow changed through apply queues publish.sync_status_column once', async () => {
    const w = await newWs();
    expect((await w.go(base(await w.current()))).result).toBe('applied');
    const tableId = (await adminSql<{ id: string }>(`select id from public.data_tables where workspace_id = $1 and key = 'trips'`, [w.id]))[0]!.id;
    const bound = await as('alice')
      .post(`/v1/tables/${tableId}/workflows`)
      .send({ workflowKey: 'trip_flow', workflowName: 'Trip flow', statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'manual', restartPolicy: 'never' });
    expect(bound.status).toBeLessThan(300);
    const wfId = (await adminSql<{ id: string }>(`select id from public.workflows where workspace_id = $1 and key = 'trip_flow'`, [w.id]))[0]!.id;
    const draftId = (await as('alice').get(`/v1/workflows/${wfId}`)).body.draftVersionId as string;
    expect((await as('alice').post(`/v1/workflow-versions/${draftId}/publish`)).status).toBe(200);

    const d = clone(await w.current());
    const wf = d.workflows.trip_flow!;
    wf.workflow.states = wf.workflow.states.map((s) => (s.kind === 'initial' ? { ...s, name: 'Begun' } : s));
    const calls: string[][] = [];
    let attempts = 0;
    svc.setTestHook(async (e) => {
      if (e.point === 'after_appliers' && ++attempts === 1) throw Object.assign(new Error('lock timeout'), { code: '55P03', severity: 'ERROR' });
      if (e.point === 'post_commit') calls.push(e.names);
    });
    expect((await w.go(d)).result).toBe('applied');
    expect(attempts).toBe(2);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.filter((x) => x === 'publish.sync_status_column')).toHaveLength(1);
    expect(await n(`public.workflow_versions where workspace_id = $1 and workflow_id = '${wfId}' and status = 'published'`, w.id)).toBe(1);
  });
});

describe('[platform] [security] config apply: an unexpected error reaches nobody with its message (HTTP path)', () => {
  test('canary: an error with a canary message thrown inside the apply, over the key route: response, logs, row and audit are clean', async () => {
    const canary = 'canary_http_6642_sk_live';
    const logs: string[] = [];
    const keep = (...args: unknown[]) => void logs.push(args.map((a) => (typeof a === 'string' ? a : a instanceof Error ? `${a.message} ${a.stack}` : JSON.stringify(a))).join(' '));
    const spies = (['log', 'error', 'warn', 'debug', 'verbose', 'fatal'] as const).map((m) => jest.spyOn(Logger.prototype, m).mockImplementation(keep as never));
    const w = await newWs();
    expect((await w.go(base(await w.current()))).result).toBe('applied');
    const k = ((await as('alice').post(`/v1/workspaces/${w.id}/api-keys`).send({ name: `k-${++seq}`, scopes: ['config:apply' satisfies Scope] })).body as { key: string }).key;
    const d = logic(await w.current());
    delete (d as { workflows: Record<string, unknown> }).workflows.trip_pickup;
    let body: unknown;
    try {
      svc.setTestHook(async (e) => {
        if (e.point === 'after_appliers') throw new Error(`upstream said ${canary}`);
      });
      const r = await http().post(`/test-config-apply-logic/ws/${w.id}`).set({ authorization: `Bearer ${k}` }).send({ model: d, opts: { planHash: await w.hash(), approvedBy: SEED.users.bob, deployment: { environment: 'local' } } });
      body = { status: r.status, body: r.body };
      expect(r.status).toBe(500);
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
    const stored = JSON.stringify([await deployments(w.id), await adminSql(`select action, data from public.audit_log where workspace_id = $1`, [w.id])]);
    expect(JSON.stringify(body)).not.toContain(canary);
    expect(stored).not.toContain(canary);
    expect(logs.join('\n')).not.toContain(canary);
    expect((await deployments(w.id)).at(-1)!.result).toBe('failed');
  });

  test('canary: a failing rule test, over the key route: the error, the failed row, the audit and the logs carry no test input, expected or actual value', async () => {
    const seats = 70731;
    const fee = 40091;
    const expected = 91827364;
    const actual = seats * fee;
    const logs: string[] = [];
    const keep = (...args: unknown[]) => void logs.push(args.map((a) => (typeof a === 'string' ? a : a instanceof Error ? `${a.message} ${a.stack}` : JSON.stringify(a))).join(' '));
    const spies = (['log', 'error', 'warn', 'debug', 'verbose', 'fatal'] as const).map((m) => jest.spyOn(Logger.prototype, m).mockImplementation(keep as never));
    const w = await newWs();
    expect((await w.go(base(await w.current()))).result).toBe('applied');
    const k = ((await as('alice').post(`/v1/workspaces/${w.id}/api-keys`).send({ name: `k-${++seq}`, scopes: ['config:apply' satisfies Scope] })).body as { key: string }).key;
    const d = base(await w.current());
    d.rules.seat_fee = clone(RULE) as never;
    d.rules.seat_fee!.tests = { tests: [{ name: 'wrong_total', input: { seats, fee }, expect: expected }] };
    let body: unknown;
    try {
      const r = await http().post(`/test-config-apply-logic/ws/${w.id}`).set({ authorization: `Bearer ${k}` }).send({ model: d, opts: { planHash: await w.hash(), approvedBy: SEED.users.bob, deployment: { environment: 'local' } } });
      body = { status: r.status, body: r.body };
      expect(r.status).toBe(422);
      expect(r.body).toMatchObject({ code: 'tests_failed', details: { failed: 1, tests: ['wrong_total'] } });
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
    const stored = JSON.stringify([await deployments(w.id), await adminSql(`select action, data from public.audit_log where workspace_id = $1`, [w.id])]);
    for (const c of [String(seats), String(fee), String(expected), String(actual)]) {
      expect(JSON.stringify(body)).not.toContain(c);
      expect(stored).not.toContain(c);
      expect(logs.join('\n')).not.toContain(c);
    }
    expect((await deployments(w.id)).at(-1)!.result).toBe('failed');
  });
});

/** The logic package with trip_pickup bound to trips: a status column `stage` the binding makes, a grant and a state lock. */
function bound(m: PackageModel, extra: { grant?: boolean; lock?: boolean } = { grant: true, lock: true }): PackageModel {
  const d = logic(m);
  d.workflows.trip_pickup!.workflow.bindings = [{ table: 'trips', statusColumn: 'stage', startPolicy: 'manual', restartPolicy: 'never' }] as never;
  if (!d.tables.trips!.table.columns.some((c) => c.key === 'stage')) d.tables.trips!.table.columns.push({ key: 'stage', label: 'Stage', type: 'status', position: 9, statusWorkflow: 'trip_pickup', options: { choices: [{ value: 'waiting', label: 'Waiting' }, { value: 'picked_up', label: 'Picked up' }] } } as never);
  if (extra.grant) d.workflows.trip_pickup!.workflow.access = { grants: [{ role: 'dispatcher', canStart: true, startCondition: null, canViewRuns: true, canDesign: false, canPublish: false }] };
  if (extra.lock) d.workflows.trip_pickup!.workflow.stateLocks = [{ state: 'picked_up', column: 'trips.seats', level: 'read' }];
  return d;
}
const bindingState = async (ws: string) => ({
  bindings: await n('public.table_workflows where workspace_id = $1', ws),
  stage: await n(`public.data_columns where workspace_id = $1 and key = 'stage' and deleted_at is null`, ws),
  grants: await n('public.workflow_access where workspace_id = $1', ws),
  locks: await n('public.state_column_locks where workspace_id = $1', ws),
});

describe('[platform] config apply: workflow bindings, access grants and state locks', () => {
  test('a binding with its status column, a grant and a state lock apply in one package, round-trip, and applying them again changes nothing', async () => {
    const w = await newWs();
    await addRole(w.id, 'dispatcher', []);
    const d = bound(await w.current());
    expect((await w.go(d)).result).toBe('applied');
    expect(await bindingState(w.id)).toEqual({ bindings: 1, stage: 1, grants: 1, locks: 1 });
    const after = await w.current();
    expect(diffPackages(after, d, { appliedRenames: new Set() })).toEqual([]);
    expect(files(after)).toEqual(files(d));
    const rows = await versionRows(w.id);
    expect((await w.go(clone(d))).result).toBe('applied');
    expect(await versionRows(w.id)).toEqual(rows);
    expect(await bindingState(w.id)).toEqual({ bindings: 1, stage: 1, grants: 1, locks: 1 });
    expect((await audit(w.id, 'config.apply')).at(-1)!.data).toMatchObject({ added: 0, changed: 0, removed: 0, renamed: 0 });
  });

  test('column levels on the status column the binding makes apply in the same package, round-trip, and applying them again changes nothing', async () => {
    const w = await newWs();
    const d = bound(await w.current(), {});
    d.roles.dispatcher = { key: 'dispatcher', name: 'Dispatcher', permissions: [], moduleAccess: [{ module: 'ops', actions: ['view'] }] } as never;
    d.tables.trips!.access = {
      grants: [{ role: 'dispatcher', actions: ['edit', 'view'] }],
      columns: [
        { column: 'seats', role: 'dispatcher', level: 'read' },
        { column: 'stage', role: 'dispatcher', level: 'hidden' },
      ],
    } as never;
    expect((await w.go(d)).result).toBe('applied');
    const levels = () =>
      adminSql<{ key: string; role_key: string; level: string }>(
        `select c.key, a.role_key, a.level from public.column_access a join public.data_columns c on c.id = a.column_id and c.workspace_id = a.workspace_id where a.workspace_id = $1 order by c.key`,
        [w.id],
      );
    const want = [
      { key: 'seats', role_key: 'dispatcher', level: 'read' },
      { key: 'stage', role_key: 'dispatcher', level: 'hidden' },
    ];
    expect(await levels()).toEqual(want);
    const after = await w.current();
    expect(diffPackages(after, d, { appliedRenames: new Set() })).toEqual([]);
    expect((await w.go(clone(d))).result).toBe('applied');
    expect(await levels()).toEqual(want);
    expect((await audit(w.id, 'config.apply')).at(-1)!.data).toMatchObject({ added: 0, changed: 0, removed: 0, renamed: 0 });
  });

  test('a form that reads the new status column is marked serverOnly when the same package hides that column, and a level on a column nothing makes is still refused', async () => {
    const w = await newWs();
    const d = bound(await w.current(), {});
    d.roles.dispatcher = { key: 'dispatcher', name: 'Dispatcher', permissions: [], moduleAccess: [{ module: 'ops', actions: ['view'] }] } as never;
    d.tables.trips!.access = { grants: [{ role: 'dispatcher', actions: ['edit', 'view'] }], columns: [{ column: 'stage', role: 'dispatcher', level: 'hidden' }] } as never;
    (d.forms.pickup_form as unknown as { sections: { fields: unknown[] }[] }).sections[0]!.fields.push({ key: 'cap', label: 'Cap', type: 'computed', rules: { expression: { var: 'row.stage' } } });

    const typo = clone(d);
    typo.tables.trips!.access!.columns = [{ column: 'stagee', role: 'dispatcher', level: 'hidden' }] as never;
    const before = await w.hash();
    expect(await exhaustedBy(w, typo)).toMatchObject({ code: 'invalid_config', details: { reason: 'unknown_reference', kind: 'column', key: 'trips.stagee' } });
    expect(await w.hash()).toBe(before);

    expect((await w.go(d)).result).toBe('applied');
    const form = await adminSql<{ definition: { sections: { fields: { key: string; serverOnly?: boolean }[] }[] } }>(
      `select v.definition from public.form_versions v join public.forms f on f.published_version_id = v.id and f.workspace_id = v.workspace_id where f.workspace_id = $1 and f.key = 'pickup_form'`,
      [w.id],
    );
    expect(form[0]!.definition.sections[0]!.fields.find((f) => f.key === 'cap')!.serverOnly).toBe(true);
  });

  test('a change of the binding (start policy) applies', async () => {
    const w = await newWs();
    await addRole(w.id, 'dispatcher', []);
    expect((await w.go(bound(await w.current()))).result).toBe('applied');
    const d = clone(await w.current());
    (d.workflows.trip_pickup!.workflow.bindings![0] as { startPolicy: string }).startPolicy = 'on_create';
    expect((await w.go(d)).result).toBe('applied');
    expect((await w.current()).workflows.trip_pickup!.workflow.bindings![0]).toMatchObject({ startPolicy: 'on_create' });
  });

  test('a state lock with no binding is refused by code, and so is the removal of a binding; nothing is written', async () => {
    const w = await newWs();
    await addRole(w.id, 'dispatcher', []);
    const noBinding = logic(await w.current());
    noBinding.workflows.trip_pickup!.workflow.stateLocks = [{ state: 'picked_up', column: 'trips.seats', level: 'read' }];
    expect(await exhaustedBy(w, noBinding)).toMatchObject({ code: 'invalid_definition', details: { reason: 'unsupported_change', changes: expect.arrayContaining([{ id: 'workflow:trip_pickup', reason: 'workflow_state_lock_unbound' }]) } });
    expect(await n('public.workflows where workspace_id = $1', w.id)).toBe(0);
    expect((await w.go(bound(await w.current()))).result).toBe('applied');
    const before = await w.hash();
    const rows = await versionRows(w.id);
    const state = await bindingState(w.id);
    for (const [reason, mutate] of [
      ['workflow_binding_remove', (d: PackageModel) => void ((d.workflows.trip_pickup!.workflow.bindings = []), (d.workflows.trip_pickup!.workflow.access = { grants: [] }), (d.workflows.trip_pickup!.workflow.stateLocks = []))],
    ] as const) {
      const d = clone(await w.current());
      mutate(d);
      expect(await exhaustedBy(w, d)).toMatchObject({ code: 'invalid_definition', details: { reason: 'unsupported_change', changes: expect.arrayContaining([{ id: 'workflow:trip_pickup', reason }]) } });
    }
    expect(await w.hash()).toBe(before);
    expect(await versionRows(w.id)).toEqual(rows);
    expect(await bindingState(w.id)).toEqual(state);
  });

  test('a key cannot apply an access grant or a state lock (principal_cannot_grant), and nothing is written', async () => {
    const w = await newWs();
    await addRole(w.id, 'dispatcher', []);
    const k = ((await as('alice').post(`/v1/workspaces/${w.id}/api-keys`).send({ name: `k-${++seq}`, scopes: ['config:apply' satisfies Scope] })).body as { key: string }).key;
    expect((await w.go(bound(await w.current(), {}))).result).toBe('applied');
    for (const extra of [{ grant: true }, { lock: true }]) {
      const d = bound(await w.current(), extra);
      const before = await w.hash();
      const rows = await versionRows(w.id);
      const deps = (await deployments(w.id)).length;
      const r = await http().post(`/test-config-apply-logic/ws/${w.id}`).set({ authorization: `Bearer ${k}` }).send({ model: d, opts: { planHash: before, approvedBy: SEED.users.bob, deployment: { environment: 'local' } } });
      expect({ status: r.status, reason: r.body?.details?.reason, ids: r.body?.details?.changes }).toEqual({ status: 403, reason: 'principal_cannot_grant', ids: ['workflow:trip_pickup'] });
      expect(await w.hash()).toBe(before);
      expect(await versionRows(w.id)).toEqual(rows);
      expect((await deployments(w.id)).length).toBe(deps);
      expect(await bindingState(w.id)).toMatchObject({ grants: 0, locks: 0 });
    }
  });

  test('a key applies a binding when its creator holds the rights: it acts as the creator, the result warns that runs auto-start', async () => {
    const w = await newWs();
    await addRole(w.id, 'dispatcher', []);
    const k = ((await as('alice').post(`/v1/workspaces/${w.id}/api-keys`).send({ name: `k-${++seq}`, scopes: ['config:apply' satisfies Scope] })).body as { key: string }).key;
    expect((await w.go(logic(await w.current()))).result).toBe('applied');
    const d = bound(await w.current(), {});
    const r = await http().post(`/test-config-apply-logic/ws/${w.id}`).set({ authorization: `Bearer ${k}` }).send({ model: d, opts: { planHash: await w.hash(), approvedBy: SEED.users.bob, deployment: { environment: 'local' } } });
    expect({ status: r.status, result: r.body?.result, warnings: r.body?.warnings }).toEqual({ status: 200, result: 'applied', warnings: [{ code: 'workflow_binding_autostart', key: 'trip_pickup' }] });
    expect(await bindingState(w.id)).toMatchObject({ bindings: 1, stage: 1 });
    // the warning is a code and a key: it is in no stored row
    expect(JSON.stringify([await deployments(w.id), await adminSql(`select action, data from public.audit_log where workspace_id = $1`, [w.id])])).not.toContain('autostart');
    // applying the same package again: nothing changes, no warning
    const again = await http().post(`/test-config-apply-logic/ws/${w.id}`).set({ authorization: `Bearer ${k}` }).send({ model: d, opts: { planHash: await w.hash(), approvedBy: SEED.users.bob, deployment: { environment: 'local' } } });
    expect({ status: again.status, warnings: again.body?.warnings }).toEqual({ status: 200, warnings: [] });
  });

  test('a key whose creator lacks design_workflows cannot apply a binding, and nothing is written', async () => {
    const w = await newWs();
    await addRole(w.id, 'dispatcher', []);
    expect((await w.go(logic(await w.current()))).result).toBe('applied');
    const made = await as('bob').post(`/v1/workspaces/${w.id}/api-keys`).send({ name: `k-${++seq}`, scopes: ['config:apply' satisfies Scope] });
    expect(made.status).toBeLessThan(300);
    const k = (made.body as { key: string }).key;
    await adminSql(`insert into public.workspace_roles (workspace_id, key, name, permissions) values ($1, 'nodesign', 'nodesign', array['manage_workspace', 'manage_tables', 'publish_workflows'])`, [w.id]);
    await adminSql(`update public.workspace_members set role = 'member', role_keys = array['nodesign']::text[] where workspace_id = $1 and user_id = $2`, [w.id, SEED.users.bob]);
    const d = bound(await w.current(), {});
    const before = await w.hash();
    const rows = await versionRows(w.id);
    const deps = (await deployments(w.id)).length;
    const r = await http().post(`/test-config-apply-logic/ws/${w.id}`).set({ authorization: `Bearer ${k}` }).send({ model: d, opts: { planHash: before, approvedBy: SEED.users.alice, deployment: { environment: 'local' } } });
    expect({ status: r.status, code: r.body?.code, permission: r.body?.details?.permission }).toEqual({ status: 403, code: 'missing_permission', permission: 'design_workflows' });
    expect(await w.hash()).toBe(before);
    expect(await versionRows(w.id)).toEqual(rows);
    expect((await deployments(w.id)).length).toBe(deps);
    expect(await bindingState(w.id)).toEqual({ bindings: 0, stage: 0, grants: 0, locks: 0 });
  });

  test('a key whose creator lacks manage_tables cannot apply a binding, and nothing is written', async () => {
    const w = await newWs();
    await addRole(w.id, 'dispatcher', []);
    expect((await w.go(logic(await w.current()))).result).toBe('applied');
    const made = await as('bob').post(`/v1/workspaces/${w.id}/api-keys`).send({ name: `k-${++seq}`, scopes: ['config:apply' satisfies Scope] });
    expect(made.status).toBeLessThan(300);
    const k = (made.body as { key: string }).key;
    // the creator is an ordinary member holding what a workflow apply asks but not manage_tables
    await adminSql(`insert into public.workspace_roles (workspace_id, key, name, permissions) values ($1, 'wfonly', 'wfonly', array['manage_workspace', 'design_workflows', 'publish_workflows'])`, [w.id]);
    await adminSql(`update public.workspace_members set role = 'member', role_keys = array['wfonly']::text[] where workspace_id = $1 and user_id = $2`, [w.id, SEED.users.bob]);
    const d = bound(await w.current(), {});
    const before = await w.hash();
    const rows = await versionRows(w.id);
    const deps = (await deployments(w.id)).length;
    const r = await http().post(`/test-config-apply-logic/ws/${w.id}`).set({ authorization: `Bearer ${k}` }).send({ model: d, opts: { planHash: before, approvedBy: SEED.users.alice, deployment: { environment: 'local' } } });
    expect({ status: r.status, code: r.body?.code, permission: r.body?.details?.permission }).toEqual({ status: 403, code: 'missing_permission', permission: 'manage_tables' });
    expect(await w.hash()).toBe(before);
    expect(await versionRows(w.id)).toEqual(rows);
    expect((await deployments(w.id)).length).toBe(deps);
    expect(await bindingState(w.id)).toEqual({ bindings: 0, stage: 0, grants: 0, locks: 0 });
  });

  test('a new status column named by a view, a form or a related view of the same package is refused by code before the transaction, nothing written', async () => {
    const w = await newWs();
    await addRole(w.id, 'dispatcher', []);
    const none = { bindings: 0, stage: 0, grants: 0, locks: 0 };
    // the binding makes the column after the views and the forms: one that names it would fail half way (it found no column), so the apply refuses first
    const cases: [string, (d: PackageModel) => void][] = [
      ['view filter', (d) => void (d.tables.trips!.views = { waiting: { key: 'waiting', name: 'Waiting', isDefault: false, filters: [{ column: 'stage', op: 'eq', value: 'waiting' }], sorts: [], columns: [] } } as never)],
      ['view column', (d) => void (d.tables.trips!.views = { waiting: { key: 'waiting', name: 'Waiting', isDefault: false, filters: [], sorts: [], columns: [{ key: 'stage', position: 0 }] } } as never)],
      ['related view', (d) => void ((d.tables.trips!.table as { settings?: unknown }).settings = { relatedViews: [{ key: 'by_stage', label: 'By stage', source: { kind: 'step', statusColumn: 'stage' }, placements: ['tab'] }] })],
      ['form field', (d) => void (d.forms.pickup_form as unknown as { sections: { fields: unknown[] }[] }).sections[0]!.fields.push({ key: 'stage', label: 'Stage', type: 'text', column: 'stage', required: false })],
    ];
    for (const [name, mutate] of cases) {
      const d = bound(await w.current(), {});
      mutate(d);
      const before = await w.hash();
      expect([name, await exhaustedBy(w, d)]).toEqual([name, expect.objectContaining({ code: 'invalid_definition', details: expect.objectContaining({ reason: 'unsupported_change', changes: expect.arrayContaining([{ id: 'column:trips.stage', reason: 'column_status_used_before_binding' }]) }) })]);
      expect(await w.hash()).toBe(before);
      expect(await bindingState(w.id)).toEqual(none);
    }
    // the same package without them applies
    const d = bound(await w.current(), {});
    expect((await w.go(d)).result).toBe('applied');
    expect(await bindingState(w.id)).toMatchObject({ bindings: 1, stage: 1 });
  });

  test('a person with everything but manage_access cannot apply a grant or a lock, and nothing is written', async () => {
    const w = await newWs();
    await addRole(w.id, 'dispatcher', []);
    await grantPermissionRole(w.id, 'carol', 'wfdesigner', ['manage_workspace', 'manage_tables', 'design_workflows', 'publish_workflows']);
    expect((await w.go(bound(await w.current(), {}))).result).toBe('applied');
    const d = bound(await w.current());
    const before = await w.hash();
    const rows = await versionRows(w.id);
    expect(await exhaustedBy(w, d, 'carol', { approvedBy: SEED.users.bob })).toMatchObject({ code: 'missing_permission', details: { permission: 'manage_access' } });
    expect(await w.hash()).toBe(before);
    expect(await versionRows(w.id)).toEqual(rows);
    expect(await bindingState(w.id)).toMatchObject({ grants: 0, locks: 0 });
  });

  test('a binding is refused without manage_tables, and nothing is written', async () => {
    const w = await newWs();
    await addRole(w.id, 'dispatcher', []);
    await grantPermissionRole(w.id, 'carol', 'wfdesigner', ['manage_workspace', 'design_workflows', 'publish_workflows', 'manage_access']);
    expect((await w.go(logic(await w.current()))).result).toBe('applied');
    const before = await w.hash();
    const state = await bindingState(w.id);
    expect(await exhaustedBy(w, bound(await w.current(), {}), 'carol', { approvedBy: SEED.users.bob })).toMatchObject({ code: 'missing_permission', details: { permission: 'manage_tables' } });
    expect(await w.hash()).toBe(before);
    expect(await bindingState(w.id)).toEqual(state);
  });

  test('a failure after the appliers rolls back the binding, the status column, the grant and the lock', async () => {
    const w = await newWs();
    await addRole(w.id, 'dispatcher', []);
    expect((await w.go(logic(await w.current()))).result).toBe('applied');
    const before = await w.hash();
    const rows = await versionRows(w.id);
    svc.setTestHook(async (e) => {
      if (e.point === 'after_appliers') throw Object.assign(new Error('injected failure'), { code: '23505' });
    });
    await expect(w.go(bound(await w.current()))).rejects.toMatchObject({ code: 'internal' });
    expect(await w.hash()).toBe(before);
    expect(await versionRows(w.id)).toEqual(rows);
    expect(await bindingState(w.id)).toEqual({ bindings: 0, stage: 0, grants: 0, locks: 0 });
  });

  test('a forced lock timeout re-runs the body: one binding, one status column, one grant, one lock', async () => {
    const w = await newWs();
    await addRole(w.id, 'dispatcher', []);
    let attempts = 0;
    svc.setTestHook(async (e) => {
      if (e.point === 'after_appliers' && ++attempts === 1) throw Object.assign(new Error('lock timeout'), { code: '55P03', severity: 'ERROR' });
    });
    expect((await w.go(bound(await w.current()))).result).toBe('applied');
    expect(attempts).toBe(2);
    expect(await bindingState(w.id)).toEqual({ bindings: 1, stage: 1, grants: 1, locks: 1 });
  });

  test('canary: on a failed apply, a grant condition value never reaches the failed row, the audit or the logs', async () => {
    const canary = 'canary_grant_5521_zq';
    const logs: string[] = [];
    const keep = (...args: unknown[]) => void logs.push(args.map((a) => (typeof a === 'string' ? a : a instanceof Error ? `${a.message} ${a.stack}` : JSON.stringify(a))).join(' '));
    const spies = (['log', 'error', 'warn', 'debug', 'verbose', 'fatal'] as const).map((m) => jest.spyOn(Logger.prototype, m).mockImplementation(keep as never));
    const w = await newWs();
    await addRole(w.id, 'dispatcher', []);
    const d = bound(await w.current());
    d.workflows.trip_pickup!.workflow.access = { grants: [{ role: 'dispatcher', canStart: true, startCondition: { '==': [{ var: 'row.code' }, canary] } as never, canViewRuns: true, canDesign: false, canPublish: false }] };
    try {
      svc.setTestHook(async (e) => {
        if (e.point === 'after_appliers') throw new Error(`upstream said ${canary}`);
      });
      await w.go(d).catch(() => null);
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
    const stored = JSON.stringify([await deployments(w.id), await adminSql(`select action, data from public.audit_log where workspace_id = $1`, [w.id])]);
    expect(stored).not.toContain(canary);
    expect(logs.join('\n')).not.toContain(canary);
  });

  test('a grant the export hides (owner, admin, a role the package lacks), a duplicate grant and a duplicate lock are refused by code before anything is written; a valid package applies twice as a no-op', async () => {
    const w = await newWs();
    await addRole(w.id, 'dispatcher', []);
    expect((await w.go(logic(await w.current()))).result).toBe('applied');
    const before = await w.hash();
    const rows = await versionRows(w.id);
    const state = await bindingState(w.id);
    const grant = (role: string) => ({ role, canStart: true, startCondition: null, canViewRuns: true, canDesign: false, canPublish: false });
    const cases: [string, (d: PackageModel) => void][] = [
      ['workflow_access_role', (d) => void (d.workflows.trip_pickup!.workflow.access = { grants: [grant('admin')] })],
      ['workflow_access_role', (d) => void (d.workflows.trip_pickup!.workflow.access = { grants: [grant('owner')] })],
      ['workflow_access_role', (d) => void (d.workflows.trip_pickup!.workflow.access = { grants: [grant('ghost_role_zz')] })],
      ['workflow_access_duplicate', (d) => void (d.workflows.trip_pickup!.workflow.access = { grants: [grant('dispatcher'), grant('dispatcher')] })],
      ['workflow_state_lock_duplicate', (d) => void (d.workflows.trip_pickup!.workflow.stateLocks = [{ state: 'picked_up', column: 'trips.seats', level: 'read' }, { state: 'picked_up', column: 'trips.seats', level: 'hidden' }])],
    ];
    for (const [reason, mutate] of cases) {
      const d = bound(await w.current());
      mutate(d);
      const err = await exhaustedBy(w, d);
      expect(err).toMatchObject({ code: 'invalid_definition', details: { reason: 'unsupported_change', changes: [{ id: 'workflow:trip_pickup', reason }] } });
      expect(JSON.stringify(err)).not.toContain('ghost_role_zz');
    }
    expect(await w.hash()).toBe(before);
    expect(await versionRows(w.id)).toEqual(rows);
    expect(await bindingState(w.id)).toEqual(state);
    const ok = bound(await w.current());
    expect((await w.go(ok)).result).toBe('applied');
    const rows2 = await versionRows(w.id);
    expect((await w.go(clone(ok))).result).toBe('applied');
    expect(await versionRows(w.id)).toEqual(rows2);
    expect(await bindingState(w.id)).toEqual({ bindings: 1, stage: 1, grants: 1, locks: 1 });
  });

  test('re-pinning the start checks of a binding to a function this apply publishes needs manage_tables, and is refused without it with nothing written', async () => {
    const w = await newWs();
    await addRole(w.id, 'dispatcher', []);
    await grantPermissionRole(w.id, 'carol', 'fndesigner', ['manage_workspace', 'manage_functions', 'design_workflows', 'publish_workflows']);
    const d = bound(await w.current(), {});
    d.workflows.trip_pickup!.workflow.bindings![0]!.startChecks = [{ key: 'b1', label: 'Start', message: 'no', severity: 'block', function: { functionId: 'seat_check', versionId: null, bindings: [] } }] as never;
    expect((await w.go(d)).result).toBe('applied');
    const pinned = () => adminSql<{ c: unknown }>(`select start_checks c from public.table_workflows where workspace_id = $1`, [w.id]);
    const first = await pinned();
    const d2 = clone(await w.current());
    d2.functions.seat_check!.code = '(input) => { const fine = true; return { ok: fine }; }';
    const before = await w.hash();
    const rows = await versionRows(w.id);
    expect(await exhaustedBy(w, d2, 'carol', { approvedBy: SEED.users.bob })).toMatchObject({ code: 'missing_permission', details: { permission: 'manage_tables' } });
    expect(await w.hash()).toBe(before);
    expect(await versionRows(w.id)).toEqual(rows);
    expect(await pinned()).toEqual(first);
    // with the right (alice) it applies, and the binding holds the new pin
    expect((await w.go(d2)).result).toBe('applied');
    expect(await pinned()).not.toEqual(first);
  });

  test('a function that looks up a table: the stored published version and the stored binding keep the table KEY, a legacy id in the store exports as the key, and a re-apply writes the key back', async () => {
    const w = await newWs();
    await addRole(w.id, 'dispatcher', []);
    const d = logic(await w.current());
    (d.workflows.trip_pickup!.transitions.record as { checks: unknown[] }).checks = [];
    const look = { name: 'x', kind: 'lookup', table: 'trips', column: 'code', expr: 'ZZ-0' };
    const startChecks = (msg: string) => [{ key: 's1', label: 'Start', message: msg, severity: 'block', function: { functionId: 'seat_check', versionId: null, bindings: [look] } }] as never;
    d.workflows.trip_pickup!.workflow.version.startChecks = startChecks('no');
    expect((await w.go(d)).result).toBe('applied');
    const stored = async () => (await adminSql<{ t: string }>(`select start_checks->0->'function'->'bindings'->0->>'table' t from public.workflow_versions v join public.workflows f on f.published_version_id = v.id where f.workspace_id = $1 and f.key = 'trip_pickup'`, [w.id]))[0]!.t;
    // the stored graph holds the key (before the fix an apply turned it into an id)
    expect(await stored()).toBe('trips');
    const row = (await adminSql<{ c: { function: { bindings: unknown[] } }[] }>(`select start_checks c from public.workflow_versions v join public.workflows f on f.published_version_id = v.id where f.workspace_id = $1 and f.key = 'trip_pickup'`, [w.id]))[0]!;
    // a row the lookup can find: with no row the answer is null whether or not the table key resolves
    const tripsId = (await adminSql<{ id: string }>(`select id from public.data_tables where workspace_id = $1 and key = 'trips'`, [w.id]))[0]!.id;
    expect((await as('alice').post(`/v1/tables/${tripsId}/rows`).send({ values: { code: 'ZZ-0', seats: 2 } })).status).toBe(201);
    const found = await t.app.get(BindingResolver).resolve(w.ctx(), row.c[0]!.function.bindings as never, {});
    expect(found).toEqual({ x: expect.objectContaining({ values: expect.objectContaining({ code: 'ZZ-0' }) }) });
    // a legacy id in the store exports as the key
    const tableId = (await adminSql<{ id: string }>(`select id from public.data_tables where workspace_id = $1 and key = 'trips'`, [w.id]))[0]!.id;
    await adminSql(`update public.workflow_versions set start_checks = jsonb_set(start_checks, '{0,function,bindings,0,table}', to_jsonb($2::text)) where workspace_id = $1 and status = 'published'`, [w.id, tableId]);
    expect(await stored()).toBe(tableId);
    const exported = await w.current();
    expect(exported.workflows.trip_pickup!.workflow.version.startChecks).toMatchObject([{ function: { bindings: [{ table: 'trips' }] } }]);
    // an apply of a changed workflow writes the key back
    const d2 = clone(exported);
    d2.workflows.trip_pickup!.workflow.version.startChecks = startChecks('no again');
    expect((await w.go(d2)).result).toBe('applied');
    expect(await stored()).toBe('trips');
  });
});

// ---- task 16c-2b-1: invokers, schedules, samples and the removal of grants and locks -------------------------------------------------------------------------

const PROD = { deployment: { environment: 'production', commit: 'c0ffee2' } };
const QA = { deployment: { environment: 'qa', commit: 'c0ffee2' } };
const HOOK = { key: 'crm_webhook', kind: 'webhook', mode: 'start', config: {}, enabled: true };
const CHASE = { key: 'daily_chase', kind: 'schedule', mode: 'start', config: { cron: '0 9 * * *' }, enabled: true };
const SAMPLE = { key: 'happy-path', name: 'Happy path', transition: 'record', input: { seats: 3 }, actor: { roles: [], attributes: {} }, expected: { committed: true } };
const CHASE_ID = 'workflow:trip_pickup.daily_chase';

/** The logic package with these invokers and samples on trip_pickup, and (for a dev or QA apply) an environment file `qa` that runs the schedules listed. */
function auto(m: PackageModel, over: { invokers?: unknown[]; samples?: ({ key: string } & Record<string, unknown>)[]; qaRuns?: string[]; bind?: boolean } = {}): PackageModel {
  const d = over.bind ? bound(m, {}) : logic(m);
  const wf = d.workflows.trip_pickup!;
  wf.workflow.invokers = clone(over.invokers ?? []) as never;
  wf.samples = Object.fromEntries((over.samples ?? []).map((s) => [s.key, clone(s)])) as never;
  if (over.qaRuns) d.environments.qa = { key: 'qa', server: 'https://qa.example.test', workspace: 'qa-ws', lock: 'open', schedules: over.qaRuns } as never;
  return d;
}
const invokerRows = (ws: string) =>
  adminSql<{ key: string; kind: string; enabled: boolean; secret: boolean; scheduled: boolean }>(
    `select key, kind, enabled, (secret_hash is not null) secret, (next_run_at is not null) scheduled from public.invokers where workspace_id = $1 order by key`,
    [ws],
  );
const sampleNames = async (ws: string): Promise<string[]> => (await adminSql<{ name: string }>(`select name from public.workflow_test_samples where workspace_id = $1 order by name`, [ws])).map((r) => r.name);
const sampleBuckets = (ws: string) => n(`public.rate_buckets where workspace_id = $1 and bucket_key like 'route:workflow-samples:%'`, ws);
const stored = async (ws: string): Promise<string> => JSON.stringify([await deployments(ws), await adminSql(`select action, data from public.audit_log where workspace_id = $1`, [ws])]);
const captureLogs = (): { logs: string[]; restore: () => void } => {
  const logs: string[] = [];
  const keep = (...args: unknown[]) => void logs.push(args.map((a) => (typeof a === 'string' ? a : a instanceof Error ? `${a.message} ${a.stack}` : JSON.stringify(a))).join(' '));
  const spies = (['log', 'error', 'warn', 'debug', 'verbose', 'fatal'] as const).map((m) => jest.spyOn(Logger.prototype, m).mockImplementation(keep as never));
  return { logs, restore: () => spies.forEach((s) => s.mockRestore()) };
};

describe('[platform] config apply: invokers', () => {
  test('a webhook with no secret and a schedule apply with their keys and round-trip; the URL is in the response, in no stored row, audit entry or log; a delivery is refused; applying again changes nothing', async () => {
    const cap = captureLogs();
    const w = await newWs();
    const d = auto(await w.current(), { invokers: [HOOK, CHASE] });
    let r: Awaited<ReturnType<W['go']>>;
    try {
      r = await w.go(d, PROD);
    } finally {
      cap.restore();
    }
    expect(r.result).toBe('applied');
    expect(await invokerRows(w.id)).toEqual([
      { key: 'crm_webhook', kind: 'webhook', enabled: true, secret: false, scheduled: false },
      { key: 'daily_chase', kind: 'schedule', enabled: true, secret: false, scheduled: true },
    ]);
    const after = await w.current();
    expect(diffPackages(after, d, { appliedRenames: new Set() })).toEqual([]);
    expect(files(after)).toEqual(files(d));
    expect(r.warnings).toEqual([]);
    expect(r.webhooks).toEqual([{ kind: 'invoker', key: 'trip_pickup.crm_webhook', url: expect.stringMatching(/\/v1\/invokers\/[0-9a-f-]{36}\/webhook$/), status: 'new', secretSet: false }]);
    const url = r.webhooks[0]!.url;
    const path = new URL(url, 'http://x.invalid').pathname;
    expect(await stored(w.id)).not.toContain(path);
    expect(logs(cap)).not.toContain(path);
    // a webhook made by an apply has no secret: every delivery is refused until a person sets one
    for (const hdr of [{}, { 'x-invoker-secret': 'anything-at-all' }]) {
      const res = await http().post(path).set(hdr).send({ order_id: 'W-1' });
      expect({ status: res.status, code: res.body?.code }).toEqual({ status: 401, code: 'invalid_secret' });
    }
    const rows = await versionRows(w.id);
    const again = await w.go(clone(d), PROD);
    expect(again.result).toBe('applied');
    expect(again.webhooks).toEqual([]);
    expect(await versionRows(w.id)).toEqual(rows);
    expect(await invokerRows(w.id)).toHaveLength(2);
    expect((await audit(w.id, 'config.apply')).at(-1)!.data).toMatchObject({ added: 0, changed: 0, removed: 0, renamed: 0 });
  });

  test('a changed invoker is updated and a removed one is deleted (its schedule with it); the files round-trip each time', async () => {
    const w = await newWs();
    expect((await w.go(auto(await w.current(), { invokers: [HOOK, CHASE] }), PROD)).result).toBe('applied');
    const changed = auto(await w.current(), { invokers: [{ ...CHASE, config: { cron: '0 10 * * 1' } }] });
    expect((await w.go(changed, PROD)).result).toBe('applied');
    expect(await invokerRows(w.id)).toEqual([{ key: 'daily_chase', kind: 'schedule', enabled: true, secret: false, scheduled: true }]);
    expect((await adminSql<{ c: string }>(`select config->>'cron' c from public.invokers where workspace_id = $1`, [w.id]))[0]!.c).toBe('0 10 * * 1');
    expect(files(await w.current())).toEqual(files(changed));
    const none = auto(await w.current(), { invokers: [] });
    expect((await w.go(none, PROD)).result).toBe('applied');
    expect(await invokerRows(w.id)).toEqual([]);
    expect(files(await w.current())).toEqual(files(none));
  });

  test('an invoker the files cannot say safely is refused by code, and nothing is written', async () => {
    const w = await newWs();
    expect((await w.go(auto(await w.current()), PROD)).result).toBe('applied');
    const cases: [string, unknown[]][] = [
      ['workflow_invoker_duplicate', [HOOK, { ...HOOK, kind: 'manual' }]],
      ['workflow_invoker_signal_path', [{ key: 'sig', kind: 'manual', mode: 'signal', config: {}, signalTransition: 'record' }]],
      ['workflow_invoker_transition', [{ key: 'sig', kind: 'manual', mode: 'signal', config: { correlationPath: '$.ref' }, signalTransition: 'nowhere' }]],
      ['workflow_invoker_table', [{ key: 'rows', kind: 'row_event', mode: 'start', config: {}, table: 'no_such_table' }]],
    ];
    for (const [reason, invokers] of cases) {
      const before = await w.hash();
      const rows = await versionRows(w.id);
      const deps = (await deployments(w.id)).length;
      const err = await exhaustedBy(w, auto(await w.current(), { invokers }), 'alice', PROD);
      expect(err).toMatchObject({ code: 'invalid_definition', details: { reason: 'unsupported_change', changes: expect.arrayContaining([{ id: 'workflow:trip_pickup', reason }]) } });
      expect(await w.hash()).toBe(before);
      expect(await versionRows(w.id)).toEqual(rows);
      expect((await deployments(w.id)).length).toBe(deps);
      expect(await invokerRows(w.id)).toEqual([]);
    }
  });
});

describe('[platform] config apply: schedules in an environment', () => {
  test('in QA a schedule the environment file does not list is applied paused, the result says so, and applying again changes nothing', async () => {
    const w = await newWs();
    const d = auto(await w.current(), { invokers: [CHASE], qaRuns: [] });
    const r = await w.go(d, QA);
    expect(r.result).toBe('applied');
    expect(r.warnings).toEqual([{ code: 'schedule_paused', key: CHASE_ID }]);
    expect(await invokerRows(w.id)).toEqual([{ key: 'daily_chase', kind: 'schedule', enabled: false, secret: false, scheduled: false }]);
    const rows = await versionRows(w.id);
    const again = await w.go(clone(d), QA);
    expect(again.warnings).toEqual([{ code: 'schedule_paused', key: CHASE_ID }]);
    expect(await versionRows(w.id)).toEqual(rows);
    expect((await audit(w.id, 'config.apply')).at(-1)!.data).toMatchObject({ added: 0, changed: 0, removed: 0 });
    // the warning is a code and a key: it is in no stored row
    expect(await stored(w.id)).not.toContain('schedule_paused');
  });

  test('a schedule the environment file lists runs, with no warning', async () => {
    const w = await newWs();
    const r = await w.go(auto(await w.current(), { invokers: [CHASE], qaRuns: ['workflow: trip_pickup.daily_chase'] }), QA);
    expect(r.warnings).toEqual([]);
    expect(await invokerRows(w.id)).toEqual([{ key: 'daily_chase', kind: 'schedule', enabled: true, secret: false, scheduled: true }]);
  });

  test('a schedule that already runs is paused by an apply in QA that does not list it', async () => {
    const w = await newWs();
    expect((await w.go(auto(await w.current(), { invokers: [CHASE] }), PROD)).result).toBe('applied');
    expect((await invokerRows(w.id))[0]).toMatchObject({ enabled: true, scheduled: true });
    const r = await w.go(auto(await w.current(), { invokers: [CHASE], qaRuns: [] }), QA);
    expect(r.warnings).toEqual([{ code: 'schedule_paused', key: CHASE_ID }]);
    expect(await invokerRows(w.id)).toEqual([{ key: 'daily_chase', kind: 'schedule', enabled: false, secret: false, scheduled: false }]);
  });

  test('production runs the schedule as the files say, whatever an environment file lists', async () => {
    const w = await newWs();
    const r = await w.go(auto(await w.current(), { invokers: [CHASE], qaRuns: [] }), PROD);
    expect(r.warnings).toEqual([]);
    expect(await invokerRows(w.id)).toEqual([{ key: 'daily_chase', kind: 'schedule', enabled: true, secret: false, scheduled: true }]);
  });

  test('an environment the package has no file for is not guessed at: a schedule that would start there is refused, nothing is written', async () => {
    const w = await newWs();
    const before = await w.hash();
    const rows = await versionRows(w.id);
    const err = await exhaustedBy(w, auto(await w.current(), { invokers: [CHASE] }), 'alice', QA);
    expect(err).toMatchObject({ code: 'invalid_config', details: { reason: 'schedule_environment_unknown', schedules: [CHASE_ID] } });
    expect(await w.hash()).toBe(before);
    expect(await versionRows(w.id)).toEqual(rows);
    expect(await invokerRows(w.id)).toEqual([]);
    expect(await deployments(w.id)).toHaveLength(0);
  });
});

describe('[platform] config apply: samples', () => {
  test('a sample is created, changed and removed, takes no write token, round-trips, and applying again changes nothing', async () => {
    const w = await newWs();
    const d = auto(await w.current(), { samples: [SAMPLE] });
    expect((await w.go(d, PROD)).result).toBe('applied');
    expect(await sampleNames(w.id)).toEqual(['Happy path']);
    expect(await sampleBuckets(w.id)).toBe(0);
    const after = await w.current();
    expect(diffPackages(after, d, { appliedRenames: new Set() })).toEqual([]);
    expect(files(after)).toEqual(files(d));
    const rows = await versionRows(w.id);
    expect((await w.go(clone(d), PROD)).result).toBe('applied');
    expect(await versionRows(w.id)).toEqual(rows);
    expect(await sampleNames(w.id)).toEqual(['Happy path']);
    const changed = auto(await w.current(), { samples: [{ ...SAMPLE, input: { seats: 4 } }] });
    expect((await w.go(changed, PROD)).result).toBe('applied');
    expect(files(await w.current())).toEqual(files(changed));
    expect(await sampleBuckets(w.id)).toBe(0);
    const none = auto(await w.current(), { samples: [] });
    expect((await w.go(none, PROD)).result).toBe('applied');
    expect(await sampleNames(w.id)).toEqual([]);
    expect(await sampleBuckets(w.id)).toBe(0);
  });

  test('a sample keeps the key the files give it, not its name as a key: it round-trips, a rename of the name keeps the key, applying again changes nothing', async () => {
    const w = await newWs();
    const d = auto(await w.current(), { samples: [{ ...SAMPLE, key: 'another_key' }] });
    expect((await w.go(d, PROD)).result).toBe('applied');
    const after = await w.current();
    expect(diffPackages(after, d, { appliedRenames: new Set() })).toEqual([]);
    expect(files(after)).toEqual(files(d));
    const renamed = auto(await w.current(), { samples: [{ ...SAMPLE, key: 'another_key', name: 'Seats recorded' }] });
    expect((await w.go(renamed, PROD)).result).toBe('applied');
    expect(await sampleNames(w.id)).toEqual(['Seats recorded']);
    expect(files(await w.current())).toEqual(files(renamed));
    const rows = await versionRows(w.id);
    expect((await w.go(clone(renamed), PROD)).result).toBe('applied');
    expect(await versionRows(w.id)).toEqual(rows);
    expect(await sampleNames(w.id)).toEqual(['Seats recorded']);
  });

  test('a sample edited through the public API keeps the key the files gave it: the export shows the same file, the API never shows the key', async () => {
    const w = await newWs();
    const d = auto(await w.current(), { samples: [{ ...SAMPLE, key: 'another_key' }] });
    expect((await w.go(d, PROD)).result).toBe('applied');
    const wf = (await adminSql<{ id: string }>(`select id from public.workflows where workspace_id = $1 and key = 'trip_pickup'`, [w.id]))[0]!.id;
    const sid = (await adminSql<{ id: string }>(`select id from public.workflow_test_samples where workspace_id = $1`, [w.id]))[0]!.id;
    const res = await as('alice').put(`/v1/workflows/${wf}/samples/${sid}`).send({ actor: { roles: [], attributes: {} }, input: { seats: 5 } });
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain('another_key');
    expect(JSON.stringify(res.body)).not.toContain('configKey');
    const list = await as('alice').get(`/v1/workflows/${wf}/samples`);
    expect(JSON.stringify(list.body)).not.toContain('configKey');
    expect((await adminSql<{ k: string }>(`select actor->>'configKey' as k from public.workflow_test_samples where workspace_id = $1`, [w.id]))[0]!.k).toBe('another_key');
    const cur = await w.current();
    expect(Object.keys(cur.workflows.trip_pickup!.samples ?? {})).toEqual(['another_key']);
    expect(files(cur)).toEqual(files(auto(await w.current(), { samples: [{ ...SAMPLE, key: 'another_key', input: { seats: 5 } }] })));
  });

  test('a file that renames only the key of a sample (same name) applies: the name of the sample the same apply removes is not taken', async () => {
    const w = await newWs();
    expect((await w.go(auto(await w.current(), { samples: [{ ...SAMPLE, key: 'receive_ok' }] }), PROD)).result).toBe('applied');
    const d = auto(await w.current(), { samples: [{ ...SAMPLE, key: 'receive_good' }] });
    expect((await w.go(d, PROD)).result).toBe('applied');
    expect(await sampleNames(w.id)).toEqual(['Happy path']);
    expect(Object.keys((await w.current()).workflows.trip_pickup!.samples ?? {})).toEqual(['receive_good']);
    expect(files(await w.current())).toEqual(files(d));
  });

  test('a sample added under the key a hidden sample holds is refused before anything is written, with a code and the workflow, and no key', async () => {
    const w = await newWs();
    expect((await w.go(auto(await w.current()), PROD)).result).toBe('applied');
    // a sample the export does not show (its transition is not in the published graph) with a stored key
    await adminSql(`insert into public.workflow_test_samples (workspace_id, workflow_id, name, transition_key, input, actor, expected) select $1, id, 'Hidden one', 'vanished', '{"seats": 1}', '{"roles": [], "attributes": {}, "configKey": "taken_key_zq"}', '{}' from public.workflows where workspace_id = $1 and key = 'trip_pickup'`, [w.id]);
    const before = await w.hash();
    const rows = await versionRows(w.id);
    const deps = (await deployments(w.id)).length;
    const d = auto(await w.current(), { samples: [{ ...SAMPLE, key: 'taken_key_zq' }] });
    const err = await exhaustedBy(w, d, 'alice', PROD);
    expect(err).toMatchObject({ code: 'conflict', details: { reason: 'workflow_sample_key_taken', objects: ['workflow:trip_pickup'] } });
    expect(JSON.stringify(err)).not.toContain('taken_key_zq');
    expect(await w.hash()).toBe(before);
    expect(await versionRows(w.id)).toEqual(rows);
    expect((await deployments(w.id)).length).toBe(deps);
    expect(await sampleNames(w.id)).toEqual(['Hidden one']);
  });

  const hide = (ws: string, name: string, key?: string) =>
    adminSql(`insert into public.workflow_test_samples (workspace_id, workflow_id, name, transition_key, input, actor, expected) select $1, id, $2, 'vanished', '{"seats": 1}', $3::jsonb, '{}' from public.workflows where workspace_id = $1 and key = 'trip_pickup'`, [ws, name, JSON.stringify({ roles: [], attributes: {}, ...(key !== undefined ? { configKey: key } : {}) })]);

  test('a sample renamed into the name a hidden sample holds is refused by code before anything is written', async () => {
    const w = await newWs();
    expect((await w.go(auto(await w.current(), { samples: [SAMPLE] }), PROD)).result).toBe('applied');
    await hide(w.id, 'Hidden one');
    const before = await w.hash();
    const rows = await versionRows(w.id);
    const deps = (await deployments(w.id)).length;
    const err = await exhaustedBy(w, auto(await w.current(), { samples: [{ ...SAMPLE, name: 'Hidden one' }] }), 'alice', PROD);
    expect(err).toMatchObject({ code: 'conflict', details: { reason: 'workflow_sample_name_taken', objects: ['workflow:trip_pickup'] } });
    expect(await w.hash()).toBe(before);
    expect(await versionRows(w.id)).toEqual(rows);
    expect((await deployments(w.id)).length).toBe(deps);
    expect(await sampleNames(w.id)).toEqual(['Happy path', 'Hidden one']);
  });

  test('swapping the names of two samples applies (the unique name index never sees a clash), and applying again changes nothing', async () => {
    const w = await newWs();
    const base = await w.current();
    const first = auto(base, { samples: [{ ...SAMPLE, key: 'k1', name: 'Alpha' }, { ...SAMPLE, key: 'k2', name: 'Bravo', input: { seats: 4 } }] });
    expect((await w.go(first, PROD)).result).toBe('applied');
    const swapped = auto(await w.current(), { samples: [{ ...SAMPLE, key: 'k1', name: 'Bravo' }, { ...SAMPLE, key: 'k2', name: 'Alpha', input: { seats: 4 } }] });
    expect((await w.go(swapped, PROD)).result).toBe('applied');
    const byKey = async () => Object.fromEntries((await adminSql<{ k: string; name: string }>(`select actor->>'configKey' k, name from public.workflow_test_samples where workspace_id = $1`, [w.id])).map((r) => [r.k, r.name]));
    expect(await byKey()).toEqual({ k1: 'Bravo', k2: 'Alpha' });
    expect(files(await w.current())).toEqual(files(swapped));
    const rows = await versionRows(w.id);
    const sampleAudits = () => n(`public.audit_log where workspace_id = $1 and action like 'workflow.sample.%'`, w.id);
    const audits = await sampleAudits();
    expect((await w.go(clone(swapped), PROD)).result).toBe('applied');
    expect(await versionRows(w.id)).toEqual(rows);
    expect(await sampleAudits()).toBe(audits);
    expect(await byKey()).toEqual({ k1: 'Bravo', k2: 'Alpha' });
  });

  test('a chain of renames applies (k1 A to B, k2 B to C, k3 C to D), and applying again changes nothing', async () => {
    const w = await newWs();
    const base = await w.current();
    const first = auto(base, { samples: [{ ...SAMPLE, key: 'k1', name: 'Alpha' }, { ...SAMPLE, key: 'k2', name: 'Bravo', input: { seats: 4 } }, { ...SAMPLE, key: 'k3', name: 'Charlie', input: { seats: 5 } }] });
    expect((await w.go(first, PROD)).result).toBe('applied');
    const chained = auto(await w.current(), { samples: [{ ...SAMPLE, key: 'k1', name: 'Bravo' }, { ...SAMPLE, key: 'k2', name: 'Charlie', input: { seats: 4 } }, { ...SAMPLE, key: 'k3', name: 'Delta', input: { seats: 5 } }] });
    expect((await w.go(chained, PROD)).result).toBe('applied');
    const byKey = async () => Object.fromEntries((await adminSql<{ k: string; name: string }>(`select actor->>'configKey' k, name from public.workflow_test_samples where workspace_id = $1`, [w.id])).map((r) => [r.k, r.name]));
    expect(await byKey()).toEqual({ k1: 'Bravo', k2: 'Charlie', k3: 'Delta' });
    expect(files(await w.current())).toEqual(files(chained));
    const rows = await versionRows(w.id);
    const sampleAudits = () => n(`public.audit_log where workspace_id = $1 and action like 'workflow.sample.%'`, w.id);
    const audits = await sampleAudits();
    expect((await w.go(clone(chained), PROD)).result).toBe('applied');
    expect(await versionRows(w.id)).toEqual(rows);
    expect(await sampleAudits()).toBe(audits);
    expect(await byKey()).toEqual({ k1: 'Bravo', k2: 'Charlie', k3: 'Delta' });
  });

  test('a visible sample with no stored key that exports under the key a hidden sample holds is not stamped with it: refused, nothing written, one holder of the key', async () => {
    const w = await newWs();
    expect((await w.go(auto(await w.current()), PROD)).result).toBe('applied');
    await hide(w.id, 'Hidden one', 'happy-path');
    // a sample made outside config: no stored key, so the export numbers it by its name
    await adminSql(`insert into public.workflow_test_samples (workspace_id, workflow_id, name, transition_key, input, actor, expected) select $1, id, 'Happy path', 'record', '{"seats": 3}', '{"roles": [], "attributes": {}}', '{"committed": true}' from public.workflows where workspace_id = $1 and key = 'trip_pickup'`, [w.id]);
    const cur = (await w.current()).workflows.trip_pickup!.samples ?? {};
    expect(Object.keys(cur)).toEqual(['happy-path']);
    const before = await w.hash();
    const rows = await versionRows(w.id);
    const holders = () => n(`public.workflow_test_samples where workspace_id = $1 and actor->>'configKey' = 'happy-path'`, w.id);
    expect(await holders()).toBe(1);
    const err = await exhaustedBy(w, auto(await w.current(), { samples: [{ ...SAMPLE, input: { seats: 5 } }] }), 'alice', PROD);
    expect(err).toMatchObject({ code: 'conflict', details: { reason: 'workflow_sample_key_taken', objects: ['workflow:trip_pickup'] } });
    expect(await w.hash()).toBe(before);
    expect(await versionRows(w.id)).toEqual(rows);
    expect(await holders()).toBe(1);
  });

  test('a sample key taken after the preflight is caught again inside the apply, which rolls back whole', async () => {
    const w = await newWs();
    expect((await w.go(auto(await w.current()), PROD)).result).toBe('applied');
    const before = await w.hash();
    const rows = await versionRows(w.id);
    // the hook runs after the preflight and before the workflow applier: another session saves a sample that holds the key the package adds
    let saved = false;
    svc.setTestHook(async (e) => {
      if (e.point === 'applier' && e.change.kind === 'workflow' && !saved) {
        saved = true;
        await hide(w.id, 'Saved meanwhile', 'late_key_zq');
      }
    });
    const err = await exhaustedBy(w, auto(await w.current(), { samples: [{ ...SAMPLE, key: 'late_key_zq' }] }), 'alice', PROD);
    expect(saved).toBe(true);
    expect(err).toMatchObject({ code: 'conflict', details: { reason: 'workflow_sample_key_taken', objects: ['workflow:trip_pickup'] } });
    svc.setTestHook(null);
    expect(await w.hash()).toBe(before);
    expect(await versionRows(w.id)).toEqual(rows);
    expect(await sampleNames(w.id)).toEqual(['Saved meanwhile']);
  });

  test('a sample the files cannot say safely is refused by code, and nothing is written', async () => {
    const w = await newWs();
    expect((await w.go(auto(await w.current()), PROD)).result).toBe('applied');
    const cases: [string, ({ key: string } & Record<string, unknown>)[]][] = [
      ['workflow_sample_transition', [{ ...SAMPLE, transition: 'nowhere' }]],
      ['workflow_sample_invalid', [{ ...SAMPLE, expected: { toState: 'picked_up' } }]],
      ['workflow_sample_duplicate', [SAMPLE, { ...SAMPLE, key: 'happy-path-2' }]],
      // what the export cannot write back as the file says: refused by code, never stored to show as a change on every apply
      ['workflow_sample_actor_attributes', [{ ...SAMPLE, actor: { roles: [], attributes: { region: 'north_canary_qz' } } }]],
      ['workflow_sample_actor_id', [{ ...SAMPLE, actor: { id: '00000000-0000-4000-8000-0000000000aa', roles: [], attributes: {} } }]],
      ['workflow_sample_sensitive', [{ ...SAMPLE, input: { rider: 'rider.fictional@example.test' } }]],
      ['workflow_sample_sensitive', [{ ...SAMPLE, input: { riderId: '00000000-0000-4000-8000-0000000000bb' } }]],
      ['workflow_sample_secret_key', [{ ...SAMPLE, input: { seats: 3, nested: { apiKey: 'canary_sample_8841_qz' } } }]],
    ];
    for (const [reason, samples] of cases) {
      const before = await w.hash();
      const rows = await versionRows(w.id);
      const deps = (await deployments(w.id)).length;
      const d = auto(await w.current(), { samples });
      const err = await exhaustedBy(w, d, 'alice', PROD);
      expect(err).toMatchObject({ code: 'invalid_definition', details: { reason: 'unsupported_change', changes: expect.arrayContaining([{ id: 'workflow:trip_pickup', reason }]) } });
      expect(await w.hash()).toBe(before);
      expect(await versionRows(w.id)).toEqual(rows);
      expect((await deployments(w.id)).length).toBe(deps);
      expect(await sampleNames(w.id)).toEqual([]);
      // no value of the file is in the error
      expect(JSON.stringify(err)).not.toMatch(/canary|example\.test|00000000-0000-4000/);
    }
    // a valid sample still applies, and applying it again is a no-op
    const ok = auto(await w.current(), { samples: [SAMPLE] });
    expect((await w.go(ok, PROD)).result).toBe('applied');
    const rows = await versionRows(w.id);
    expect((await w.go(clone(ok), PROD)).result).toBe('applied');
    expect(await versionRows(w.id)).toEqual(rows);
    expect(await sampleNames(w.id)).toEqual(['Happy path']);
  });

  test('a sample is found by the key the export shows: a sample whose transition is gone from the published graph is never changed or removed by a file', async () => {
    const w = await newWs();
    expect((await w.go(auto(await w.current()), PROD)).result).toBe('applied');
    // two samples whose names slug alike; the one the rows list first has a transition the published graph does not have (the export does not show it)
    for (const name of ['Happy path', 'happy path']) {
      await adminSql(`insert into public.workflow_test_samples (workspace_id, workflow_id, name, transition_key, input, actor, expected) select $1, id, $2, 'record', '{"seats": 1}', '{"roles": []}', '{}' from public.workflows where workspace_id = $1 and key = 'trip_pickup'`, [w.id, name]);
    }
    const first = (await adminSql<{ id: string }>(`select id from public.workflow_test_samples where workspace_id = $1 order by name, id limit 1`, [w.id]))[0]!.id;
    await adminSql(`update public.workflow_test_samples set transition_key = 'vanished' where workspace_id = $1 and id = $2`, [w.id, first]);
    const hidden = async () => (await adminSql<{ input: unknown; transition_key: string }>(`select input, transition_key from public.workflow_test_samples where workspace_id = $1 and id = $2`, [w.id, first]))[0];
    const cur = await w.current();
    const shown = Object.keys(cur.workflows.trip_pickup!.samples ?? {});
    expect(shown).toEqual(['happy-path']);
    const name = (cur.workflows.trip_pickup!.samples as Record<string, { name: string }>)['happy-path']!.name;
    const changed = auto(cur, { samples: [{ ...SAMPLE, name, input: { seats: 4 } }] });
    expect((await w.go(changed, PROD)).result).toBe('applied');
    expect(await hidden()).toEqual({ input: { seats: 1 }, transition_key: 'vanished' });
    expect((await adminSql<{ input: unknown }>(`select input from public.workflow_test_samples where workspace_id = $1 and id <> $2`, [w.id, first]))[0]!.input).toEqual({ seats: 4 });
    expect((await w.go(auto(await w.current(), { samples: [] }), PROD)).result).toBe('applied');
    expect(await hidden()).toEqual({ input: { seats: 1 }, transition_key: 'vanished' });
    expect(await sampleNames(w.id)).toHaveLength(1);
  });
});

describe('[platform] config apply: removing grants and state locks', () => {
  test('a grant and a lock the files no longer carry are removed, with an audit entry for the grant, and applying again changes nothing', async () => {
    const w = await newWs();
    await addRole(w.id, 'dispatcher', []);
    expect((await w.go(bound(await w.current()))).result).toBe('applied');
    expect(await bindingState(w.id)).toEqual({ bindings: 1, stage: 1, grants: 1, locks: 1 });
    const d = bound(await w.current(), {});
    expect((await w.go(d)).result).toBe('applied');
    expect(await bindingState(w.id)).toEqual({ bindings: 1, stage: 1, grants: 0, locks: 0 });
    expect(files(await w.current())).toEqual(files(d));
    expect((await audit(w.id, 'access.workflow')).at(-1)!.data).toMatchObject({ roleKey: 'dispatcher', after: null });
    const rows = await versionRows(w.id);
    expect((await w.go(clone(d))).result).toBe('applied');
    expect(await versionRows(w.id)).toEqual(rows);
    expect(await bindingState(w.id)).toEqual({ bindings: 1, stage: 1, grants: 0, locks: 0 });
  });

  test('one grant of two is removed and the other stays', async () => {
    const w = await newWs();
    await addRole(w.id, 'dispatcher', []);
    await addRole(w.id, 'auditor', []);
    const grant = (role: string) => ({ role, canStart: true, startCondition: null, canViewRuns: true, canDesign: false, canPublish: false });
    const two = bound(await w.current(), {});
    two.workflows.trip_pickup!.workflow.access = { grants: [grant('auditor'), grant('dispatcher')] };
    expect((await w.go(two)).result).toBe('applied');
    const one = bound(await w.current(), {});
    one.workflows.trip_pickup!.workflow.access = { grants: [grant('auditor')] };
    expect((await w.go(one)).result).toBe('applied');
    expect((await adminSql<{ role_key: string }>(`select role_key from public.workflow_access where workspace_id = $1`, [w.id])).map((r) => r.role_key)).toEqual(['auditor']);
  });

  test('the removal of a binding stays refused by code, and nothing is written', async () => {
    const w = await newWs();
    await addRole(w.id, 'dispatcher', []);
    expect((await w.go(bound(await w.current(), {}))).result).toBe('applied');
    const before = await w.hash();
    const rows = await versionRows(w.id);
    const err = await exhaustedBy(w, logic(await w.current()));
    expect(err).toMatchObject({ code: 'invalid_definition', details: { reason: 'unsupported_change', changes: expect.arrayContaining([{ id: 'workflow:trip_pickup', reason: 'workflow_binding_remove' }]) } });
    expect(await w.hash()).toBe(before);
    expect(await versionRows(w.id)).toEqual(rows);
    expect(await bindingState(w.id)).toMatchObject({ bindings: 1 });
  });
});

describe('[platform] config apply: invokers, samples and removals roll back and retry as one', () => {
  const full = (m: PackageModel): PackageModel => auto(m, { bind: true, invokers: [HOOK, CHASE], samples: [SAMPLE] });
  const nothingYet = async (w: W) => {
    expect(await invokerRows(w.id)).toEqual([]);
    expect(await sampleNames(w.id)).toEqual([]);
    expect(await bindingState(w.id)).toEqual({ bindings: 0, stage: 0, grants: 0, locks: 0 });
  };

  test('a failure after the appliers rolls back the binding, the invokers, the schedule and the sample', async () => {
    const w = await newWs();
    expect((await w.go(logic(await w.current()), PROD)).result).toBe('applied');
    const before = await w.hash();
    const rows = await versionRows(w.id);
    svc.setTestHook(async (e) => {
      if (e.point === 'after_appliers') throw Object.assign(new Error('injected failure'), { code: '23505' });
    });
    await expect(w.go(full(await w.current()), PROD)).rejects.toMatchObject({ code: 'internal' });
    expect(await w.hash()).toBe(before);
    expect(await versionRows(w.id)).toEqual(rows);
    await nothingYet(w);
    expect(await sampleBuckets(w.id)).toBe(0);
  });

  test('a failure while removing rolls the removals back: the invoker, the sample, the grant and the lock all stay', async () => {
    const w = await newWs();
    await addRole(w.id, 'dispatcher', []);
    const have = auto(await w.current(), { bind: true, invokers: [CHASE], samples: [SAMPLE] });
    have.workflows.trip_pickup!.workflow.access = { grants: [{ role: 'dispatcher', canStart: true, startCondition: null, canViewRuns: true, canDesign: false, canPublish: false }] };
    have.workflows.trip_pickup!.workflow.stateLocks = [{ state: 'picked_up', column: 'trips.seats', level: 'read' }];
    expect((await w.go(have, PROD)).result).toBe('applied');
    const before = await w.hash();
    svc.setTestHook(async (e) => {
      if (e.point === 'after_appliers') throw Object.assign(new Error('injected failure'), { code: '23505' });
    });
    await expect(w.go(auto(await w.current(), { bind: true, invokers: [], samples: [] }), PROD)).rejects.toMatchObject({ code: 'internal' });
    expect(await w.hash()).toBe(before);
    expect((await invokerRows(w.id)).map((r) => r.key)).toEqual(['daily_chase']);
    expect(await sampleNames(w.id)).toEqual(['Happy path']);
    expect(await bindingState(w.id)).toEqual({ bindings: 1, stage: 1, grants: 1, locks: 1 });
  });

  test('a forced lock timeout re-runs the body: one of each invoker, one sample, one binding, one grant and one lock', async () => {
    const w = await newWs();
    await addRole(w.id, 'dispatcher', []);
    let attempts = 0;
    svc.setTestHook(async (e) => {
      if (e.point === 'after_appliers' && ++attempts === 1) throw Object.assign(new Error('lock timeout'), { code: '55P03', severity: 'ERROR' });
    });
    const d = full(await w.current());
    d.workflows.trip_pickup!.workflow.access = { grants: [{ role: 'dispatcher', canStart: true, startCondition: null, canViewRuns: true, canDesign: false, canPublish: false }] };
    d.workflows.trip_pickup!.workflow.stateLocks = [{ state: 'picked_up', column: 'trips.seats', level: 'read' }];
    const r = await w.go(d, PROD);
    expect(r.result).toBe('applied');
    expect(attempts).toBe(2);
    expect((await invokerRows(w.id)).map((x) => x.key)).toEqual(['crm_webhook', 'daily_chase']);
    expect(await sampleNames(w.id)).toEqual(['Happy path']);
    expect(await bindingState(w.id)).toEqual({ bindings: 1, stage: 1, grants: 1, locks: 1 });
    expect(r.webhooks).toHaveLength(1);
    expect(await deployments(w.id)).toHaveLength(1);
  });
});

describe('[platform] [security] config apply: nothing a webhook URL, a sample or a schedule key carries is stored or logged', () => {
  test('canary: sample input and a webhook URL stay out of the deployment rows, the audit log and the logs, on a good apply and on a failed one', async () => {
    const canary = 'canary_sample_8841_qz';
    const cap = captureLogs();
    const w = await newWs();
    const sample = { ...SAMPLE, input: { seats: 3, note: canary } };
    let url = '';
    try {
      const r = await w.go(auto(await w.current(), { invokers: [HOOK], samples: [sample] }), PROD);
      url = new URL(r.webhooks[0]!.url, 'http://x.invalid').pathname;
      svc.setTestHook(async (e) => {
        if (e.point === 'after_appliers') throw new Error(`upstream said ${canary}`);
      });
      await w.go(auto(await w.current(), { invokers: [HOOK, CHASE], samples: [{ ...sample, input: { seats: 5, note: canary } }], qaRuns: [] }), PROD).catch(() => null);
    } finally {
      cap.restore();
    }
    const rows = await stored(w.id);
    expect(rows).not.toContain(canary);
    expect(rows).not.toContain(url);
    expect(logs(cap)).not.toContain(canary);
    expect(logs(cap)).not.toContain(url);
    // the sample itself holds its values (it is the workspace's own data)
    expect(await sampleNames(w.id)).toEqual(['Happy path']);
  });
});

function logs(c: { logs: string[] }): string {
  return c.logs.join('\n');
}

describe('[platform] [security] config apply: the rights each new part asks, for a person and for a key', () => {
  const grant = { role: 'dispatcher', canStart: true, startCondition: null, canViewRuns: true, canDesign: false, canPublish: false };
  const withGrant = async (): Promise<{ w: W; granted: PackageModel }> => {
    const w = await newWs();
    await addRole(w.id, 'dispatcher', []);
    await adminSql(`insert into public.workspace_roles (workspace_id, key, name, permissions) values ($1, 'wsmgr', 'Workspace manager', array['manage_workspace'])`, [w.id]);
    const granted = bound(await w.current(), { grant: true, lock: true });
    expect((await w.go(granted, PROD)).result).toBe('applied');
    return { w, granted: bound(await w.current(), { grant: true, lock: true }) };
  };
  const NEW_PARTS: [string, (m: PackageModel) => PackageModel][] = [
    ['an invoker', (m) => auto(m, { bind: true, invokers: [HOOK] })],
    ['a sample', (m) => auto(m, { bind: true, samples: [SAMPLE] })],
  ];

  test.each(NEW_PARTS)('%s is a workflow change: design_workflows is asked of a person, then publish_workflows, and nothing is written', async (_name, make) => {
    const { w } = await withGrant();
    const attempt = async (perms: string[]): Promise<unknown> => {
      await carolWith(w.id, ['manage_workspace', ...perms]);
      const d = make(await w.current());
      d.workflows.trip_pickup!.workflow.access = { grants: [grant] };
      d.workflows.trip_pickup!.workflow.stateLocks = [{ state: 'picked_up', column: 'trips.seats', level: 'read' }];
      const before = await w.hash();
      const rows = await versionRows(w.id);
      const err = await exhaustedBy(w, d, 'carol', { ...PROD, approvedBy: SEED.users.bob });
      if (err !== null) {
        expect(await w.hash()).toBe(before);
        expect(await versionRows(w.id)).toEqual(rows);
      }
      return err;
    };
    expect(await attempt(['publish_workflows'])).toMatchObject({ code: 'missing_permission', details: { permission: 'design_workflows' } });
    expect(await attempt(['design_workflows'])).toMatchObject({ code: 'missing_permission', details: { permission: 'publish_workflows' } });
    expect(await attempt(['design_workflows', 'publish_workflows'])).toBeNull();
  });

  test('removing a grant or a lock asks manage_access of a person, and with it the removal applies', async () => {
    const { w } = await withGrant();
    await carolWith(w.id, ['manage_workspace', 'design_workflows', 'publish_workflows']);
    const noGrant = bound(await w.current(), { lock: true });
    const noLock = bound(await w.current(), { grant: true });
    for (const d of [noGrant, noLock]) {
      const before = await w.hash();
      const rows = await versionRows(w.id);
      expect(await exhaustedBy(w, d, 'carol', { ...PROD, approvedBy: SEED.users.bob })).toMatchObject({ code: 'missing_permission', details: { permission: 'manage_access' } });
      expect(await w.hash()).toBe(before);
      expect(await versionRows(w.id)).toEqual(rows);
      expect(await bindingState(w.id)).toMatchObject({ grants: 1, locks: 1 });
    }
    await carolWith(w.id, ['manage_workspace', 'design_workflows', 'publish_workflows', 'manage_access']);
    expect((await w.go(bound(await w.current(), {}), { ...PROD, approvedBy: SEED.users.bob }, 'carol')).result).toBe('applied');
    expect(await bindingState(w.id)).toMatchObject({ grants: 0, locks: 0 });
  });

  describe('a key acts as its creator', () => {
    const keyed = async (creatorPerms: string[]) => {
      const { w } = await withGrant();
      const made = await as('bob').post(`/v1/workspaces/${w.id}/api-keys`).send({ name: `k-${++seq}`, scopes: ['config:apply' satisfies Scope] });
      expect(made.status).toBeLessThan(300);
      const k = (made.body as { key: string }).key;
      const role = `r${++seq}`;
      await adminSql(`insert into public.workspace_roles (workspace_id, key, name, permissions) values ($1, $2, $2, $3::text[])`, [w.id, role, creatorPerms]);
      await adminSql(`update public.workspace_members set role = 'member', role_keys = array[$3]::text[] where workspace_id = $1 and user_id = $2`, [w.id, SEED.users.bob, role]);
      const send = async (d: PackageModel) => http().post(`/test-config-apply-logic/ws/${w.id}`).set({ authorization: `Bearer ${k}` }).send({ model: d, opts: { planHash: await w.hash(), approvedBy: SEED.users.alice, ...PROD } });
      return { w, send };
    };
    const rights = ['manage_workspace', 'design_workflows', 'publish_workflows'];

    test.each(NEW_PARTS)('a key whose creator holds design and publish applies %s, and one whose creator lacks design_workflows is refused with nothing written', async (_name, make) => {
      const lacking = await keyed(['manage_workspace', 'publish_workflows']);
      const dl = make(await lacking.w.current());
      dl.workflows.trip_pickup!.workflow.access = { grants: [grant] };
      dl.workflows.trip_pickup!.workflow.stateLocks = [{ state: 'picked_up', column: 'trips.seats', level: 'read' }];
      const before = await lacking.w.hash();
      const refused = await lacking.send(dl);
      expect({ status: refused.status, code: refused.body.code, permission: refused.body.details?.permission }).toEqual({ status: 403, code: 'missing_permission', permission: 'design_workflows' });
      expect(await lacking.w.hash()).toBe(before);
      const { w, send } = await keyed(rights);
      const d = make(await w.current());
      d.workflows.trip_pickup!.workflow.access = { grants: [grant] };
      d.workflows.trip_pickup!.workflow.stateLocks = [{ state: 'picked_up', column: 'trips.seats', level: 'read' }];
      const r = await send(d);
      expect({ status: r.status, result: r.body.result }).toEqual({ status: 200, result: 'applied' });
    });

    test('a key cannot remove a grant or a lock (principal_cannot_grant), and nothing is written', async () => {
      const { w, send } = await keyed([...rights, 'manage_access']);
      for (const d of [bound(await w.current(), { lock: true }), bound(await w.current(), { grant: true })]) {
        const before = await w.hash();
        const rows = await versionRows(w.id);
        const r = await send(d);
        expect({ status: r.status, reason: r.body?.details?.reason }).toEqual({ status: 403, reason: 'principal_cannot_grant' });
        expect(await w.hash()).toBe(before);
        expect(await versionRows(w.id)).toEqual(rows);
        expect(await bindingState(w.id)).toMatchObject({ grants: 1, locks: 1 });
      }
    });
  });
});

// ---- review of #373: the fan-out is judged as the creating person inside the transaction, invokers carry no secret, a removed transition goes with its samples ---------

describe('[platform] [security] config apply: fan-out invokers are judged as the person, inside the transaction', () => {
  const FAN = { key: 'weekly_chase', kind: 'schedule', mode: 'start', config: { cron: '0 9 * * 1', fanOut: { table: 'trips', keyTemplate: '{{rowId}}' } }, inputMapping: { ref: '$.payload.rowId' }, enabled: true };
  const mintKey = async (w: W, creator: 'bob' | 'alice' = 'bob'): Promise<string> => {
    const made = await as(creator).post(`/v1/workspaces/${w.id}/api-keys`).send({ name: `k-${++seq}`, scopes: ['config:apply' satisfies Scope] });
    expect(made.status).toBeLessThan(300);
    return (made.body as { key: string }).key;
  };
  const sendKey = async (w: W, k: string, d: PackageModel) =>
    http().post(`/test-config-apply-logic/ws/${w.id}`).set({ authorization: `Bearer ${k}` }).send({ model: d, opts: { planHash: await w.hash(), approvedBy: SEED.users.alice, ...PROD } });

  test('a fan-out over a table the same package adds is allowed for a session, and over an existing table for a key whose creator sees every row; round-trips, and applying again changes nothing', async () => {
    const w = await newWs();
    const d = auto(await w.current(), { invokers: [FAN] });
    expect((await w.go(d, PROD)).result).toBe('applied');
    expect((await invokerRows(w.id)).map((r) => r.key)).toEqual(['weekly_chase']);
    const rows = await versionRows(w.id);
    expect((await w.go(clone(await w.current()), PROD)).result).toBe('applied');
    expect(await versionRows(w.id)).toEqual(rows);
    // a key whose creator is an admin: a fan-out over a table that is there (a key cannot add a table: that grants)
    const k = await newWs();
    expect((await k.go(auto(await k.current()), PROD)).result).toBe('applied');
    const key = await mintKey(k);
    const r = await sendKey(k, key, auto(await k.current(), { invokers: [FAN] }));
    expect({ status: r.status, result: r.body?.result, body: r.status === 200 ? null : JSON.stringify(r.body) }).toEqual({ status: 200, result: 'applied', body: null });
    expect((await invokerRows(k.id)).map((x) => x.key)).toEqual(['weekly_chase']);
  });

  test('a key whose creator can view only some rows of the table is refused (the key itself would see every row), and nothing is written', async () => {
    const w = await newWs();
    expect((await w.go(auto(await w.current()), PROD)).result).toBe('applied');
    const key = await mintKey(w);
    // the creator (bob, an admin when the key is made) becomes an ordinary member who sees only the rows they made
    const role = `r${++seq}`;
    await adminSql(`insert into public.workspace_roles (workspace_id, key, name, permissions) values ($1, $2, $2, array['manage_workspace', 'design_workflows', 'publish_workflows'])`, [w.id, role]);
    await adminSql(`update public.workspace_members set role = 'member', role_keys = array[$3]::text[] where workspace_id = $1 and user_id = $2`, [w.id, SEED.users.bob, role]);
    const tripsId = (await adminSql<{ id: string }>(`select id from public.data_tables where workspace_id = $1 and key = 'trips'`, [w.id]))[0]!.id;
    for (const r of ['member', role]) await adminSql(`insert into public.table_access (workspace_id, table_id, role_key, actions, scopes) values ($1, $2, $3, array['view'], $4::jsonb) on conflict (workspace_id, table_id, role_key) do update set actions = excluded.actions, scopes = excluded.scopes`, [w.id, tripsId, r, JSON.stringify({ view: { '==': [{ var: 'row.created_by' }, { var: 'actor.id' }] } })]);
    const cur = await w.current();
    const d = auto(cur, { invokers: [FAN] });
    d.tables.trips!.access = clone(cur.tables.trips!.access);
    const before = await w.hash();
    const rows = await versionRows(w.id);
    const r = await sendKey(w, key, d);
    expect({ status: r.status, body: JSON.stringify(r.body) }).toMatchObject({ status: 422, body: expect.stringMatching(/some rows/) });
    expect(await w.hash()).toBe(before);
    expect(await versionRows(w.id)).toEqual(rows);
    expect(await invokerRows(w.id)).toEqual([]);
  });
});

describe('[platform] [security] config apply: an invoker carries no secret of its own', () => {
  const refused = async (invokers: unknown[], reason: string, over: Partial<ApplyOptions> = {}): Promise<void> => {
    const w = await newWs();
    expect((await w.go(auto(await w.current()), PROD)).result).toBe('applied');
    const before = await w.hash();
    const rows = await versionRows(w.id);
    const deps = (await deployments(w.id)).length;
    const err = await exhaustedBy(w, auto(await w.current(), { invokers }), 'alice', { ...PROD, ...over });
    expect(err).toMatchObject({ code: 'invalid_definition', details: { reason: 'unsupported_change', changes: expect.arrayContaining([{ id: 'workflow:trip_pickup', reason }]) } });
    // the bare digits only count outside a hex run: the stored ids are random UUIDs, and one (c888419f-...) matched 8841 on CI
    expect(JSON.stringify(err)).not.toMatch(/canary|sk_|(?<![0-9a-f-])8841/);
    expect(await w.hash()).toBe(before);
    expect(await versionRows(w.id)).toEqual(rows);
    expect((await deployments(w.id)).length).toBe(deps);
    expect(await invokerRows(w.id)).toEqual([]);
    expect(await stored(w.id)).not.toMatch(/canary|(?<![0-9a-f-])8841/);
  };

  test('a secret-looking key in the config or the input mapping is refused by code, nothing written, no value in the error', async () => {
    await refused([{ key: 'push', kind: 'manual', mode: 'start', config: { defaults: { apiToken: 'canary_literal_8841' } }, enabled: true }], 'workflow_invoker_secret_key');
    await refused([{ key: 'push', kind: 'schedule', mode: 'start', config: { cron: '0 9 * * *', payload: { apiToken: 'canary_literal_8841' } }, enabled: true }], 'workflow_invoker_secret_key');
    await refused([{ key: 'push', kind: 'manual', mode: 'start', config: {}, inputMapping: { authorization: 'canary_literal_8841' }, enabled: true }], 'workflow_invoker_secret_key');
  });

  test('a secret-looking value under an innocent key is refused by code too', async () => {
    await refused([{ key: 'push', kind: 'schedule', mode: 'start', config: { cron: '0 9 * * *', payload: { note: 'sk_live_canary_8841_AbCdEfGh_1234567890' } }, enabled: true }], 'workflow_invoker_secret_value');
  });

  test('a value that a placeholder fills (not a secret) still applies, and applying again changes nothing', async () => {
    const w = await newWs();
    const inv = { key: 'push', kind: 'schedule', mode: 'start', config: { cron: '0 9 * * *', payload: { region: '${REGION}' } }, enabled: true };
    const over = { ...PROD, values: { REGION: 'north' } };
    const d = auto(await w.current(), { invokers: [inv] });
    expect((await w.go(d, over)).result).toBe('applied');
    expect((await adminSql<{ r: string }>(`select config->'payload'->>'region' r from public.invokers where workspace_id = $1`, [w.id]))[0]!.r).toBe('north');
    const rows = await versionRows(w.id);
    expect((await w.go(clone(d), over)).result).toBe('applied');
    expect(await versionRows(w.id)).toEqual(rows);
    expect((await invokerRows(w.id)).map((r) => r.key)).toEqual(['push']);
  });
});

describe('[platform] config apply: a transition that goes with its samples, and the key of a hidden invoker', () => {
  /** The logic package with a second transition `cancel`, and these samples (key, name, transition). */
  const withCancel = (m: PackageModel, samples: [string, string][]): PackageModel => {
    const d = auto(m, { samples: samples.map(([name, transition]) => ({ ...SAMPLE, key: name.toLowerCase().replace(/ /g, '-'), name, transition })) });
    const wf = d.workflows.trip_pickup!;
    wf.transitions.cancel = { ...clone(wf.transitions.record!), key: 'cancel', name: 'Cancel', formKey: null, checks: [] } as never;
    return d;
  };
  const remainingSamples = async (ws: string) => (await adminSql<{ name: string; transition_key: string }>(`select name, transition_key from public.workflow_test_samples where workspace_id = $1 order by name`, [ws])).map((r) => `${r.name}:${r.transition_key}`);

  test('removing a transition together with its samples applies; the other samples stay; applying again changes nothing', async () => {
    const w = await newWs();
    const d1 = withCancel(await w.current(), [['Happy path', 'record'], ['Cancel path', 'cancel']]);
    expect((await w.go(d1, PROD)).result).toBe('applied');
    expect(await remainingSamples(w.id)).toEqual(['Cancel path:cancel', 'Happy path:record']);
    const cur = await w.current();
    const d2 = clone(cur);
    const wf = d2.workflows.trip_pickup!;
    delete wf.transitions.cancel;
    wf.samples = Object.fromEntries(Object.entries(wf.samples ?? {}).filter(([, s]) => s.transition !== 'cancel'));
    expect((await w.go(d2, PROD)).result).toBe('applied');
    expect(await remainingSamples(w.id)).toEqual(['Happy path:record']);
    expect(files(await w.current())).toEqual(files(d2));
    const rows = await versionRows(w.id);
    expect((await w.go(clone(d2), PROD)).result).toBe('applied');
    expect(await versionRows(w.id)).toEqual(rows);
    expect(await remainingSamples(w.id)).toEqual(['Happy path:record']);
  });

  test('a transition that goes and comes back with its samples: no sample is doubled or lost, the export equals the package, and applying again changes nothing', async () => {
    const w = await newWs();
    const d1 = withCancel(await w.current(), [['Happy path', 'record'], ['Cancel path', 'cancel']]);
    expect((await w.go(d1, PROD)).result).toBe('applied');
    const gone = clone(await w.current());
    delete gone.workflows.trip_pickup!.transitions.cancel;
    gone.workflows.trip_pickup!.samples = Object.fromEntries(Object.entries(gone.workflows.trip_pickup!.samples ?? {}).filter(([, s]) => s.transition !== 'cancel'));
    expect((await w.go(gone, PROD)).result).toBe('applied');
    expect(await remainingSamples(w.id)).toEqual(['Happy path:record']);
    expect((await w.go(clone(d1), PROD)).result).toBe('applied');
    expect(await remainingSamples(w.id)).toEqual(['Cancel path:cancel', 'Happy path:record']);
    const back = await w.current();
    expect(diffPackages(back, d1, { appliedRenames: new Set() })).toEqual([]);
    expect(files(back)).toEqual(files(d1));
    const rows = await versionRows(w.id);
    expect((await w.go(clone(d1), PROD)).result).toBe('applied');
    expect(await versionRows(w.id)).toEqual(rows);
    expect(await remainingSamples(w.id)).toEqual(['Cancel path:cancel', 'Happy path:record']);
  });

  test('two names that slug alike: removing the one of the removed transition deletes that one, not the other', async () => {
    const w = await newWs();
    expect((await w.go(withCancel(await w.current(), []), PROD)).result).toBe('applied');
    // a file cannot say two names that slug alike, but a workspace can hold them (made in the app)
    for (const [name, transition] of [['Zed run', 'record'], ['zed run', 'cancel']]) {
      await adminSql(`insert into public.workflow_test_samples (workspace_id, workflow_id, name, transition_key, input, actor, expected) select $1, id, $2, $3, '{"seats": 1}', '{"roles": []}', '{}' from public.workflows where workspace_id = $1 and key = 'trip_pickup'`, [w.id, name, transition]);
    }
    expect(Object.keys((await w.current()).workflows.trip_pickup!.samples ?? {})).toHaveLength(2);
    const d2 = clone(await w.current());
    const wf = d2.workflows.trip_pickup!;
    delete wf.transitions.cancel;
    wf.samples = Object.fromEntries(Object.entries(wf.samples ?? {}).filter(([, s]) => s.transition !== 'cancel'));
    expect((await w.go(d2, PROD)).result).toBe('applied');
    expect(await remainingSamples(w.id)).toEqual(['Zed run:record']);
  });

  test('an invoker added under the key of a hidden invoker is refused before anything is written, with a code', async () => {
    const w = await newWs();
    const d1 = withCancel(await w.current(), []);
    expect((await w.go(d1, PROD)).result).toBe('applied');
    // an invoker the export does not show (its signal transition is not in the published graph)
    await adminSql(
      `insert into public.invokers (workspace_id, workflow_id, key, kind, mode, config, signal_transition_key, enabled) select $1, id, 'sig', 'manual', 'signal', '{"correlationPath": "$.ref"}'::jsonb, 'vanished', true from public.workflows where workspace_id = $1 and key = 'trip_pickup'`,
      [w.id],
    );
    expect(await invokerRows(w.id)).toHaveLength(1);
    const before = await w.hash();
    const rows = await versionRows(w.id);
    const d = auto(await w.current(), { invokers: [{ key: 'sig', kind: 'manual', mode: 'start', config: {}, enabled: true }] });
    d.workflows.trip_pickup!.transitions.cancel = clone(d1.workflows.trip_pickup!.transitions.cancel!);
    const err = await exhaustedBy(w, d, 'alice', PROD);
    expect(err).toMatchObject({ code: 'conflict', details: { reason: 'workflow_invoker_key_taken', objects: ['workflow:trip_pickup'] } });
    expect(await w.hash()).toBe(before);
    expect(await versionRows(w.id)).toEqual(rows);
    expect(await invokerRows(w.id)).toHaveLength(1);
  });
});

describe('[platform] config apply: schedule invoker keys are checked before anything is written', () => {
  test.each([['api_token_chase'], ['Daily-Secret'], ['password_reset_chase']])('a schedule invoker whose key looks secret (%s) is refused with a code and the workflow, never the key', async (key) => {
    const w = await newWs();
    const before = await w.hash();
    const rows = await versionRows(w.id);
    const err = await exhaustedBy(w, auto(await w.current(), { invokers: [{ ...CHASE, key }] }), 'alice', PROD);
    expect(err).toMatchObject({ code: 'invalid_definition', details: { reason: 'workflow_invoker_key_secret_like', objects: ['workflow:trip_pickup'] } });
    expect(JSON.stringify(err)).not.toContain(key);
    expect(await w.hash()).toBe(before);
    expect(await versionRows(w.id)).toEqual(rows);
  });

  test('the same check holds when the key is added to a workflow the workspace already has', async () => {
    const w = await newWs();
    expect((await w.go(auto(await w.current(), { invokers: [CHASE] }), PROD)).result).toBe('applied');
    const err = await exhaustedBy(w, auto(await w.current(), { invokers: [CHASE, { ...CHASE, key: 'token_chase' }] }), 'alice', PROD);
    expect(err).toMatchObject({ code: 'invalid_definition', details: { reason: 'workflow_invoker_key_secret_like', objects: ['workflow:trip_pickup'] } });
    expect(await invokerRows(w.id)).toHaveLength(1);
  });

  test('two invokers of one workflow with the same key are refused, with a code', async () => {
    const w = await newWs();
    const err = await exhaustedBy(w, auto(await w.current(), { invokers: [CHASE, { ...CHASE, config: { cron: '0 10 * * *' } }] }), 'alice', PROD);
    expect(err).toMatchObject({ code: 'invalid_definition', details: { reason: 'unsupported_change' } });
    expect(await invokerRows(w.id)).toHaveLength(0);
  });

  test('an ordinary schedule key applies', async () => {
    const w = await newWs();
    expect((await w.go(auto(await w.current(), { invokers: [{ ...CHASE, key: 'weekly_digest' }] }), PROD)).result).toBe('applied');
  });
});

describe('[platform] config apply: a transition hub scope (SP-CB-06)', () => {
  const HUB = { '==': [{ var: 'row.seats' }, { var: 'actor.attributes.hub' }] };
  const withHub = (d: PackageModel, hubScope: unknown): PackageModel => {
    (d.workflows.trip_pickup!.transitions.record as { hubScope?: unknown }).hubScope = hubScope;
    return d;
  };
  const storedScope = async (ws: string): Promise<unknown> =>
    (
      await adminSql<{ hub_scope: unknown }>(
        `select t.hub_scope from public.transitions t join public.workflows w on w.workspace_id = t.workspace_id and w.published_version_id = t.version_id where w.workspace_id = $1 and w.key = 'trip_pickup' and t.key = 'record'`,
        [ws],
      )
    )[0]?.hub_scope ?? null;
  const keyFor = async (ws: string): Promise<string> => ((await as('alice').post(`/v1/workspaces/${ws}/api-keys`).send({ name: `k-${++seq}`, scopes: ['config:apply' satisfies Scope] })).body as { key: string }).key;

  test('a scope applies, round-trips through the export, and applying it again changes nothing; clearing it is refused by code', async () => {
    const w = await newWs();
    await addRole(w.id, 'dispatcher', []);
    await defineAttr(w.id, 'hub', 'number');
    const d = withHub(bound(await w.current()), HUB);
    expect((await w.go(d)).result).toBe('applied');
    expect(await storedScope(w.id)).toEqual(HUB);
    const after = await w.current();
    expect((after.workflows.trip_pickup!.transitions.record as { hubScope?: unknown }).hubScope).toEqual(HUB);
    expect(diffPackages(after, d, { appliedRenames: new Set() })).toEqual([]);
    const rows = await versionRows(w.id);
    expect((await w.go(clone(d))).result).toBe('applied');
    expect(await versionRows(w.id)).toEqual(rows);
    const cleared = withHub(clone(await w.current()), null);
    expect(await exhaustedBy(w, cleared)).toMatchObject({ code: 'invalid_definition', details: { reason: 'unsupported_change', changes: expect.arrayContaining([{ id: 'workflow:trip_pickup', reason: 'workflow_hub_scope_remove' }]) } });
    expect(await storedScope(w.id)).toEqual(HUB);
  });

  /** The package with a second, unscoped transition between the scoped one's two states, or one whose mapping writes the column the scope reads. */
  const sidestepped = (d: PackageModel, how: 'duplicate' | 'writer'): PackageModel => {
    const t = d.workflows.trip_pickup!.transitions;
    const record = t.record as Record<string, unknown>;
    t.side_door = { ...clone(record), key: 'side_door', name: 'Side door', hubScope: null, formKey: null, checks: [], ...(how === 'writer' ? { inputSchema: { type: 'object', 'x-wb-type': 'object', properties: { seats: { type: 'number', 'x-wb-type': 'number' } } }, mappings: { seats: { column: 'seats' } } } : {}) } as never;
    if (how === 'writer') (t.side_door as { fromStateKey: string; toStateKey: string }).toStateKey = 'waiting';
    return d;
  };

  test.each(['duplicate', 'writer'] as const)('the strict guard holds on the apply path (%s): a designer who is not an admin is refused and audited, nothing is written; an admin applies it, audited as allowed', async (how) => {
    const w = await newWs();
    await addRole(w.id, 'dispatcher', []);
    await grantPermissionRole(w.id, 'carol', 'wfdesigner', ['manage_workspace', 'manage_tables', 'design_workflows', 'publish_workflows', 'manage_access']);
    await defineAttr(w.id, 'hub', 'number');
    expect((await w.go(withHub(bound(await w.current()), HUB))).result).toBe('applied');
    const rows = await versionRows(w.id);
    const refused = await exhaustedBy(w, sidestepped(clone(await w.current()), how), 'carol');
    expect(refused).toMatchObject({ code: 'not_grantable', details: { reason: 'hub_scope_bypass', transitions: [{ key: 'side_door', via: how === 'duplicate' ? 'unscoped_duplicate' : 'writes_scoped_column' }] } });
    expect(JSON.stringify((refused as { details: unknown }).details)).not.toMatch(/actor\.attributes/);
    expect(await versionRows(w.id)).toEqual(rows);
    expect((await audit(w.id, 'workflow.hub_scope_bypass')).map((a) => a.data.outcome)).toEqual(['refused']);
    expect((await w.go(sidestepped(clone(await w.current()), how), { approvedBy: SEED.users.alice }, 'bob')).result).toBe('applied');
    expect((await audit(w.id, 'workflow.hub_scope_bypass')).map((a) => a.data.outcome)).toEqual(['refused', 'allowed']);
  });

  test('a key cannot apply a scope (principal_cannot_grant), and nothing is written', async () => {
    const w = await newWs();
    await addRole(w.id, 'dispatcher', []);
    await defineAttr(w.id, 'hub', 'number');
    expect((await w.go(bound(await w.current(), {}))).result).toBe('applied');
    const k = await keyFor(w.id);
    const d = withHub(bound(await w.current(), {}), HUB);
    const before = await w.hash();
    const rows = await versionRows(w.id);
    const r = await http().post(`/test-config-apply-logic/ws/${w.id}`).set({ authorization: `Bearer ${k}` }).send({ model: d, opts: { planHash: before, approvedBy: SEED.users.bob, deployment: { environment: 'local' } } });
    expect({ status: r.status, reason: r.body?.details?.reason, ids: r.body?.details?.changes }).toEqual({ status: 403, reason: 'principal_cannot_grant', ids: ['workflow:trip_pickup'] });
    expect(await w.hash()).toBe(before);
    expect(await versionRows(w.id)).toEqual(rows);
    expect(await storedScope(w.id)).toBeNull();
  });
});
