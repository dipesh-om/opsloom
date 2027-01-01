// Workspace configuration as code, task 16a: the transactional apply engine with the workspace and schema kinds. Fictional data only.
// Everything a refusal or a failure leaves behind (an error detail, a deployment row, an audit entry, a log line) carries names, paths and
// codes, never a value: the leak canary below fails the suite when one does.
import { Body, Controller, HttpCode, Module, Param, Post } from '@nestjs/common';
import { Logger } from '@nestjs/common';
import { diffPackages, hashModel, objectHash, renderPackage, renameHash, type PackageModel } from '@wb/config-format';
import type { ApiKeyScope as Scope } from '@wb/types';
import request from 'supertest';
import type { TenantContext } from '../../src/common/request-context';
import { ApiKeyScope } from '../../src/modules/api-keys/api-key.decorators';
import { ConfigApplyService, type ApplyOptions, type ApplyHookEvent } from '../../src/modules/config/apply/config-apply.service';
import { ConfigModule } from '../../src/modules/config/config.module';
import { ConfigExportService } from '../../src/modules/config/export/config-export.service';
import { TenantWorkspace } from '../../src/modules/tenant/tenant.decorators';
import { tenantContext } from '../../src/modules/tenant/tenant.guard';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeForm, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { SEED, type SeedUser } from '../support/tokens';

/** Test-only: applies a posted package through a route a key can reach (`config:apply`), the way the later apply route will. */
@Controller('test-config-apply/ws/:ws')
class ApplyProbeController {
  constructor(private readonly apply: ConfigApplyService) {}
  @Post()
  @HttpCode(200)
  @ApiKeyScope('config:apply')
  @TenantWorkspace()
  run(@Param('ws') _ws: string, @Body() body: { model: PackageModel; opts: ApplyOptions }): Promise<unknown> {
    return this.apply.applyModel(tenantContext(), body.model, body.opts);
  }
  /** The same call behind the plan and the read scope: the key passes the route's guard and must be refused by the config gate itself. */
  @Post('plan')
  @HttpCode(200)
  @ApiKeyScope('config:plan')
  @TenantWorkspace()
  runPlan(@Param('ws') _ws: string, @Body() body: { model: PackageModel; opts: ApplyOptions }): Promise<unknown> {
    return this.apply.applyModel(tenantContext(), body.model, body.opts);
  }
  @Post('read')
  @HttpCode(200)
  @ApiKeyScope('config:read')
  @TenantWorkspace()
  runRead(@Param('ws') _ws: string, @Body() body: { model: PackageModel; opts: ApplyOptions }): Promise<unknown> {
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
// a JSON copy: `structuredClone` builds its objects in another realm under jest, and the format's renderer refuses them as not plain
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

interface W {
  id: string;
  ctx(user?: SeedUser): TenantContext;
  current(): Promise<PackageModel>;
  hash(): Promise<string>;
  /** Applies `desired` as a plan-based apply approved by bob (an admin), planned against the workspace as it is now. */
  go(desired: PackageModel, over?: Partial<ApplyOptions>, who?: SeedUser): ReturnType<ConfigApplyService['applyModel']>;
}
const files = (m: PackageModel): Record<string, string> => Object.fromEntries(renderPackage(m));

async function newWs(): Promise<W> {
  const id = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
  const base = { alice: 'owner', bob: 'admin', carol: 'member' } as Record<string, string>;
  const ctx = (user: SeedUser = 'alice'): TenantContext => ({ workspaceId: id, actor: { kind: 'user', userId: SEED.users[user], roles: [base[user] ?? 'member'], attributes: {} }, requestId: `req-cfg-apply-${++seq}` });
  const current = () => exporter.exportModel(ctx());
  const hash = async () => hashModel(renderPackage(await current()));
  const go: W['go'] = async (desired, over = {}, who = 'alice') =>
    svc.applyModel(ctx(who), desired, { planHash: await hash(), approvedBy: SEED.users.bob, deployment: { environment: 'local', commit: 'c0ffee1' }, ...over });
  return { id, ctx, current, hash, go };
}

/** The fleet package: two modules, two attributes, two roles, two tables (a link between them), access, a view. Built on whatever the workspace exports now. */
function fleet(base: PackageModel): PackageModel {
  const d = clone(base);
  d.settings.timezone = 'Asia/Kolkata';
  d.settings.businessHours = { days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' };
  d.settings.modules = [
    { key: 'fleet', name: 'Fleet', position: 0 },
    { key: 'depot', name: 'Depots', description: 'Hubs and yards', position: 1 },
  ];
  d.attributes = [
    { key: 'region', label: 'Region', type: 'select', options: [{ value: 'north', label: 'North' }, { value: 'south', label: 'South' }], source: null, position: 0 },
    { key: 'home_depot', label: 'Home depot', type: 'select', options: null, source: { table: 'depots', labelColumn: 'name' }, position: 1 },
  ];
  d.roles.dispatcher = {
    key: 'dispatcher',
    name: 'Dispatcher',
    description: 'Plans trips',
    permissions: ['manage_forms'],
    moduleAccess: [{ module: 'depot', actions: ['view'] }, { module: 'fleet', actions: ['comment', 'view'] }],
  };
  d.roles.auditor = { key: 'auditor', name: 'Auditor', permissions: [] };
  d.tables.depots = {
    table: {
      key: 'depots', module: 'depot', name: 'Depots', singularName: 'Depot', position: 0, recordPrefix: 'DEP', titleColumn: 'name', data: 'operational',
      columns: [
        { key: 'code', label: 'Code', type: 'text', position: 5, required: true, unique: true },
        { key: 'name', label: 'Name', type: 'text', position: 6 },
      ],
    },
    access: { grants: [], columns: [] },
    views: {},
  };
  d.tables.vehicles = {
    table: {
      key: 'vehicles', module: 'fleet', name: 'Vehicles', singularName: 'Vehicle', icon: 'car', color: 'blue', position: 0, recordPrefix: 'VEH', titleColumn: 'plate', data: 'operational',
      columns: [
        { key: 'plate', label: 'Plate', type: 'text', position: 5, required: true, unique: true },
        { key: 'kind', label: 'Kind', type: 'single_select', position: 6, options: { choices: [{ value: 'car', label: 'Car' }, { value: 'van', label: 'Van' }] } },
        { key: 'seats', label: 'Seats', type: 'number', position: 7, width: 80 },
        { key: 'depot', label: 'Depot', type: 'link', position: 8, link: { table: 'depots', onDelete: 'restrict' } },
        { key: 'notes', label: 'Notes', type: 'long_text', position: 9, hidden: true },
      ],
    },
    access: {
      grants: [{ role: 'dispatcher', actions: ['create', 'edit', 'view'] }],
      columns: [{ column: 'notes', role: 'dispatcher', level: 'hidden' }],
    },
    views: {
      open: { key: 'open', name: 'Open vehicles', isDefault: true, filters: [], sorts: [{ column: 'plate', dir: 'asc' }], columns: [{ key: 'plate', position: 0 }, { key: 'kind', position: 1, width: 120 }] },
    },
  };
  d.tables.scratch = {
    table: { key: 'scratch', module: 'depot', name: 'Scratch', singularName: 'Scratch', position: 1, recordPrefix: 'SCR', data: 'operational', columns: [{ key: 'memo', label: 'Memo', type: 'text', position: 5 }] },
    access: { grants: [], columns: [] },
    views: {},
  };
  return d;
}

const deployments = (ws: string) =>
  adminSql<{ id: string; result: string | null; actor_kind: string; actor_id: string | null; api_key_id: string | null; commit: string | null; environment: string; plan_id: string | null; finished_at: Date | null; verify: { rows: { objectId: string; check: string; status: string; detail: string }[] } | null }>(
    `select id, result, actor_kind, actor_id, api_key_id, commit, environment, plan_id, finished_at, verify from public.config_deployments where workspace_id = $1 order by started_at, id`,
    [ws],
  );
const appliedObjects = (ws: string) => adminSql<{ object_id: string; hash: string; deployment_id: string }>(`select object_id, hash, deployment_id from public.config_applied_objects where workspace_id = $1 order by object_id`, [ws]);
const audit = (ws: string, action: string) => adminSql<{ actor_id: string; data: Record<string, unknown> }>(`select actor_id, data from public.audit_log where workspace_id = $1 and action = $2 order by created_at`, [ws, action]);
const count = async (sqlText: string, ws: string): Promise<number> => Number((await adminSql<{ n: string }>(`select count(*)::text n from ${sqlText}`, [ws]))[0]!.n);
const moduleCount = (ws: string) => count('public.modules where workspace_id = $1', ws);
const tableCount = (ws: string) => count('public.data_tables where workspace_id = $1', ws);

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

describe('[platform] config apply: workspace and schema kinds', () => {
  let w: W;
  let desired: PackageModel;
  let first: Awaited<ReturnType<W['go']>>;

  beforeAll(async () => {
    w = await newWs();
    desired = fleet(await w.current());
    first = await w.go(desired);
  });

  test('applies a subset package and the workspace exports exactly what the package says', async () => {
    expect(first).toMatchObject({ planId: null, commit: 'c0ffee1', environment: 'local', actorKind: 'user', result: 'applied', verify: null, watch: null });
    expect(first.finishedAt).not.toBeNull();
    const after = await w.current();
    expect(files(after)).toEqual(files(desired));
    expect(diffPackages(after, desired, { appliedRenames: new Set() })).toEqual([]);
  });

  test('applying the same package again changes nothing: no new object, same hashes, counts of zero', async () => {
    const before = await appliedObjects(w.id);
    const hashBefore = await w.hash();
    const again = await w.go(desired);
    expect(again.result).toBe('applied');
    expect(await w.hash()).toBe(hashBefore);
    expect((await appliedObjects(w.id)).map((o) => [o.object_id, o.hash])).toEqual(before.map((o) => [o.object_id, o.hash]));
    const rows = await audit(w.id, 'config.apply');
    expect(rows).toHaveLength(2);
    expect(rows[1]!.data).toMatchObject({ added: 0, changed: 0, removed: 0, renamed: 0 });
  });

  test('the objects it applied are recorded with the hash of their files', async () => {
    const f = renderPackage(desired);
    const rows = await appliedObjects(w.id);
    const ids = rows.map((r) => r.object_id);
    for (const id of ['settings:settings', 'module:fleet', 'module:depot', 'role:dispatcher', 'attribute:region', 'table:vehicles', 'column:vehicles.plate', 'tableAccess:vehicles', 'view:vehicles.open']) {
      expect(ids).toContain(id);
    }
    for (const r of rows) expect(r.hash).toBe(objectHash(f, r.object_id));
    const dep = new Set((await deployments(w.id)).map((d) => d.id));
    for (const r of rows) expect(dep.has(r.deployment_id)).toBe(true);
  });

  test('a deployment row names the actor, the commit and the environment, and the audit entry holds counts only', async () => {
    const [d] = await deployments(w.id);
    expect(d).toMatchObject({ result: 'applied', actor_kind: 'user', actor_id: SEED.users.alice, api_key_id: null, commit: 'c0ffee1', environment: 'local', plan_id: null });
    expect(d!.finished_at).not.toBeNull();
    const [a] = await audit(w.id, 'config.apply');
    expect(a!.actor_id).toBe(SEED.users.alice);
    expect(Object.keys(a!.data).sort()).toEqual(['added', 'approvedBy', 'changed', 'deploymentId', 'removed', 'renamed']); // counts and ids only
    expect(a!.data.deploymentId).toBe(d!.id);
    expect(typeof a!.data.added).toBe('number');
    expect(a!.data.added as number).toBeGreaterThan(10);
  });

  test('a link column, the title column, the attribute source and the module grants all resolved to the right objects', async () => {
    const [link] = await adminSql<{ target: string }>(
      `select t.key target from public.data_columns c join public.data_tables t on t.id = c.link_table_id where c.workspace_id = $1 and c.key = 'depot' and c.deleted_at is null`,
      [w.id],
    );
    expect(link!.target).toBe('depots');
    const [title] = await adminSql<{ key: string }>(`select c.key from public.data_tables t join public.data_columns c on c.id = t.title_column_id where t.workspace_id = $1 and t.key = 'vehicles'`, [w.id]);
    expect(title!.key).toBe('plate');
    const [attr] = await adminSql<{ source: { labelColumn: string } }>(`select options_source source from public.workspace_attributes where workspace_id = $1 and key = 'home_depot'`, [w.id]);
    expect(attr!.source.labelColumn).toBe('name');
    const member = await adminSql<{ key: string }>(`select m.key from public.module_access a join public.modules m on m.id = a.module_id where a.workspace_id = $1 and a.role_key = 'member'`, [w.id]);
    expect(member).toEqual([]); // the defaults a new module seeds are not in the package, so they do not stay
  });

  test('changes, a column rename (rows keep their data), a removed column, a removed table and a removed role all converge', async () => {
    const veh = (await adminSql<{ id: string }>(`select id from public.data_tables where workspace_id = $1 and key = 'vehicles'`, [w.id]))[0]!.id;
    expect((await as('alice').post(`/v1/tables/${veh}/rows`).send({ values: { plate: 'XX00ZZ0000', seats: 4 } })).status).toBe(201);
    const d2 = clone(desired);
    d2.settings.timezone = 'Asia/Dubai';
    d2.settings.modules[0]!.name = 'Fleet ops';
    d2.roles.dispatcher!.permissions = ['manage_forms', 'manage_tables'];
    d2.roles.dispatcher!.moduleAccess = [{ module: 'fleet', actions: ['view'] }];
    delete d2.roles.auditor;
    const v = d2.tables.vehicles!;
    v.table.name = 'Cars';
    v.table.columns = v.table.columns.filter((c) => c.key !== 'notes').map((c) => (c.key === 'seats' ? { ...c, key: 'seat_count', label: 'Seat count', position: 6 } : c.key === 'kind' ? { ...c, label: 'Body type', position: 7 } : c));
    v.table.columns.push({ key: 'colour', label: 'Colour', type: 'text', position: 9 });
    v.access = { grants: [{ role: 'dispatcher', actions: ['view'] }], columns: [] };
    v.views.open!.name = 'Open cars';
    v.views.all = { key: 'all', name: 'All cars', filters: [], sorts: [], columns: [{ key: 'plate', position: 0 }] };
    d2.renames = [{ kind: 'column', from: 'vehicles.seats', to: 'vehicles.seat_count' }];
    delete d2.tables.scratch;
    const dep = await w.go(d2);
    expect(dep.result).toBe('applied');
    const after = await w.current();
    expect(files(after)).toEqual(files(d2));
    const rows = (await as('alice').get(`/v1/tables/${veh}/rows`)).body as { rows: { values?: Record<string, unknown>; seat_count?: unknown }[] };
    expect(JSON.stringify(rows)).toContain('XX00ZZ0000');
    expect(JSON.stringify(rows)).toMatch(/"seat_count":\s*4/);
    const applied = (await adminSql<{ entry_hash: string }>(`select entry_hash from public.config_renames_applied where workspace_id = $1`, [w.id])).map((r) => r.entry_hash);
    expect(applied).toEqual([renameHash({ kind: 'column', from: 'vehicles.seats', to: 'vehicles.seat_count' })]);
    const ids = (await appliedObjects(w.id)).map((o) => o.object_id);
    expect(ids).not.toContain('table:scratch');
    expect(ids).not.toContain('role:auditor');
    expect(ids).not.toContain('column:vehicles.seats');
    expect(ids).toContain('column:vehicles.seat_count');
    desired = d2;
  });

  test('a rename already applied is not replayed: the same package applies again as no change', async () => {
    const before = await w.hash();
    const dep = await w.go(desired);
    expect(dep.result).toBe('applied');
    expect(await w.hash()).toBe(before);
    expect((await adminSql(`select 1 from public.config_renames_applied where workspace_id = $1`, [w.id])).length).toBe(1);
  });
});

describe('[platform] [security] config apply: refusals before anything is written', () => {
  let w: W;
  beforeAll(async () => {
    w = await newWs();
  });

  test('a placeholder in a credential field refuses the apply, naming the name and the path only', async () => {
    const before = await w.hash();
    const d = clone(await w.current());
    d.settings.timezone = 'Asia/Kolkata';
    d.connectors.erp = { connector: { key: 'erp', name: 'ERP', baseUrl: 'https://erp.example.test', authType: 'bearer', authConfig: { token: '${ERP_TOKEN}' } }, operations: {} } as never;
    const err = (await w.go(d, { values: { ERP_TOKEN: 'canary-value-5521' } }).then(() => null, (e: unknown) => e)) as { code: string; details: { reason: string; blocked: { name: string; path: string }[] } };
    expect(err).toMatchObject({ code: 'invalid_config', details: { reason: 'blocked_placeholder', blocked: [{ name: 'ERP_TOKEN', path: expect.stringContaining('connectors.erp') }] } });
    expect(JSON.stringify(err)).not.toContain('canary-value-5521');
    expect(await w.hash()).toBe(before);
    expect(await deployments(w.id)).toEqual([]);
  });

  test('a change the server cannot take (an object it holds but could not export) is refused with a code no accept list overrides', async () => {
    const { formId } = await makeForm(w.id);
    const [form] = await adminSql<{ key: string }>(`select key from public.forms where id = $1`, [formId]);
    const before = await w.hash();
    const d = clone(await w.current());
    d.settings.timezone = 'Asia/Kolkata';
    d.forms[form!.key] = { key: form!.key, name: 'Intake', table: null, settings: { store_at: null, submit_label: 'Submit', layout: 'single' }, sections: [], actions: [] } as never;
    for (const accept of [undefined, ['server_omitted_unpublished']]) {
      const err = (await w.go(d, accept ? { accept } : {}).then(() => null, (e: unknown) => e)) as { code: string; details: { reason: string; objects: string[] } };
      expect(err).toMatchObject({ code: 'conflict', details: { reason: 'server_omitted_unpublished', objects: [`form:${form!.key}`] } });
    }
    expect(await w.hash()).toBe(before);
  });

  test('a package that carries the config policy key is refused, naming the key only, and nothing is written', async () => {
    const before = await w.hash();
    const d = clone(await w.current());
    d.settings.timezone = 'Asia/Kolkata';
    (d.settings as Record<string, unknown>).configPolicy = { fourEyes: 'strict' };
    const err = (await w.go(d).then(() => null, (e: unknown) => e)) as { code: string; details: unknown };
    expect(err).toMatchObject({ code: 'forbidden', details: { reason: 'config_policy_key', key: 'settings.configPolicy' } });
    expect(JSON.stringify(err)).not.toContain('strict');
    expect(await w.hash()).toBe(before);
    expect(await deployments(w.id)).toEqual([]);
    const [s] = await adminSql<{ config: unknown }>(`select settings->'configPolicy' config from public.workspaces where id = $1`, [w.id]);
    expect(s!.config).toBeNull();
  });

  test('a member without manage_workspace cannot apply, and a break-glass session is refused', async () => {
    const d = clone(await w.current());
    d.settings.timezone = 'Asia/Kolkata';
    await expect(w.go(d, {}, 'carol')).rejects.toMatchObject({ code: 'missing_permission' });
    const bg = { ...w.ctx(), actor: { ...w.ctx().actor, breakGlass: { grantId: 'g', expiresAt: '2099-01-01T00:00:00Z', includeHidden: false, includeHiddenState: 'none' as const } } };
    await expect(svc.applyModel(bg, d, { planHash: await w.hash(), approvedBy: SEED.users.bob, deployment: { environment: 'local' } })).rejects.toMatchObject({ code: 'forbidden' });
    expect(await deployments(w.id)).toEqual([]);
  });

  test('a plan hash of an older state is stale: nothing is applied and the failed deployment carries a code only', async () => {
    const stale = await w.hash();
    await as('alice').post(`/v1/workspaces/${w.id}/modules`).send({ key: 'moved_under_us', name: 'Moved under us' });
    const d = clone(await w.current());
    d.settings.timezone = 'Asia/Kolkata';
    const before = await w.hash();
    await expect(w.go(d, { planHash: stale })).rejects.toMatchObject({ code: 'conflict', details: { reason: 'plan_stale' } });
    expect(await w.hash()).toBe(before);
    const [dep] = await deployments(w.id);
    expect(dep).toMatchObject({ result: 'failed' });
    expect(dep!.verify!.rows).toEqual([expect.objectContaining({ check: 'apply', status: 'failing', detail: 'conflict:plan_stale' })]);
    expect(await appliedObjects(w.id)).toEqual([]);
  });

  test('a plan-based apply needs the plan hash', async () => {
    const d = clone(await w.current());
    d.settings.timezone = 'Asia/Kolkata';
    await expect(svc.applyModel(w.ctx(), d, { approvedBy: SEED.users.bob, deployment: { environment: 'local' } })).rejects.toMatchObject({ code: 'invalid_config', details: { reason: 'plan_hash_required' } });
  });
});

describe('[platform] config apply: failure, retry and what a failure may leave', () => {
  let w: W;
  beforeAll(async () => {
    w = await newWs();
  });

  test('a failure after the last applier rolls everything back and records a failed deployment with a code only', async () => {
    const d = fleet(await w.current());
    const before = await w.hash();
    svc.setTestHook(async (e) => {
      if (e.point === 'after_appliers') throw Object.assign(new Error('injected failure'), { code: '23505' });
    });
    await expect(w.go(d)).rejects.toMatchObject({ code: 'internal', message: 'The apply failed' });
    expect(await w.hash()).toBe(before);
    expect(await moduleCount(w.id)).toBe(0);
    expect(await tableCount(w.id)).toBe(0);
    expect(await appliedObjects(w.id)).toEqual([]);
    expect(await audit(w.id, 'config.apply')).toEqual([]);
    const rows = await deployments(w.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ result: 'failed', actor_kind: 'user', actor_id: SEED.users.alice });
    expect(rows[0]!.finished_at).not.toBeNull();
    expect(rows[0]!.verify!.rows).toEqual([expect.objectContaining({ objectId: 'deployment', check: 'apply', status: 'failing', detail: '23505' })]);
  });

  test('an unexpected failure in the checks before the transaction records a failed deployment with a code only; a refusal still writes no row', async () => {
    const d = fleet(await w.current());
    const before = await w.hash();
    const had = (await deployments(w.id)).length;
    svc.setTestHook(async (e) => {
      if (e.point === 'gated') throw Object.assign(new Error('injected failure before the transaction'), { code: '57014' });
    });
    await expect(w.go(d)).rejects.toMatchObject({ code: 'internal', message: 'The apply failed' });
    svc.setTestHook(null);
    expect(await w.hash()).toBe(before);
    const rows = await deployments(w.id);
    expect(rows).toHaveLength(had + 1);
    expect(rows.at(-1)).toMatchObject({ result: 'failed', actor_kind: 'user', actor_id: SEED.users.alice });
    expect(rows.at(-1)!.verify!.rows).toEqual([expect.objectContaining({ objectId: 'deployment', check: 'apply', status: 'failing', detail: '57014' })]);
    expect(JSON.stringify(rows.at(-1))).not.toContain('injected failure');
  });

  test('the workspace is not left with a half-applied package when an applier in the middle fails', async () => {
    const d = fleet(await w.current());
    const before = await w.hash();
    svc.setTestHook(async (e) => {
      if (e.point === 'applier' && e.change.id === 'view:vehicles.open') throw new Error('injected failure in a view');
    });
    await expect(w.go(d)).rejects.toMatchObject({ code: 'internal', message: 'The apply failed' });
    expect(await w.hash()).toBe(before);
    expect(await tableCount(w.id)).toBe(0);
    // the DDL of the tables it created went with the transaction: no physical table of this workspace is left
    const physical = await adminSql(
      `select t.table_name from information_schema.tables t join public.workspaces w on t.table_schema = 'data_' || w.key where w.id = $1 and t.table_name in ('vehicles', 'depots', 'scratch')`,
      [w.id],
    );
    expect(physical).toEqual([]);
  });

  test('a forced lock timeout retries the whole apply: one copy of everything, post-commit work once and the same as a clean run', async () => {
    const d = fleet(await w.current());
    const calls: string[][] = [];
    let attempts = 0;
    svc.setTestHook(async (e) => {
      if (e.point === 'after_appliers' && ++attempts === 1) throw Object.assign(new Error('lock timeout'), { code: '55P03', severity: 'ERROR' });
      if (e.point === 'post_commit') calls.push(e.names);
    });
    const dep = await w.go(d);
    expect(dep.result).toBe('applied');
    expect(attempts).toBe(2);
    expect(await moduleCount(w.id)).toBe(2);
    expect(await count(`public.data_tables where workspace_id = $1 and key in ('vehicles', 'depots', 'scratch')`, w.id)).toBe(3);
    expect(await count(`public.config_deployments where workspace_id = $1 and result = 'applied'`, w.id)).toBe(1);
    expect(files(await w.current())).toEqual(files(d));
    expect(calls).toHaveLength(1);

    const clean = await newWs();
    const clean1: string[][] = [];
    svc.setTestHook(async (e) => void (e.point === 'post_commit' && clean1.push(e.names)));
    await clean.go(fleet(await clean.current()));
    expect(clean1).toHaveLength(1);
    expect(calls[0]).toEqual(clean1[0]);
  });

  test('[security] a failure message with a secret-looking value never reaches the deployment row, the audit log or a log line', async () => {
    const canary = 'canary-8841-sk_live_do_not_log';
    const logs: string[] = [];
    const keep = (...args: unknown[]) => void logs.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    const spies = (['log', 'error', 'warn', 'debug', 'verbose', 'fatal'] as const).map((m) => jest.spyOn(Logger.prototype, m).mockImplementation(keep as never));
    const con = (['log', 'error', 'warn', 'info', 'debug'] as const).map((m) => jest.spyOn(console, m).mockImplementation(keep as never));
    const own = await newWs();
    try {
      svc.setTestHook(async (e) => {
        if (e.point === 'after_appliers') throw new Error(`upstream said: ${canary}`);
      });
      await expect(own.go(fleet(await own.current()))).rejects.toMatchObject({ code: 'internal', message: 'The apply failed' }); // a stranger's error is rethrown bare: its message is not repeated
    } finally {
      [...spies, ...con].forEach((s) => s.mockRestore());
    }
    const stored = JSON.stringify([await deployments(own.id), await adminSql(`select action, data from public.audit_log where workspace_id = $1`, [own.id])]);
    expect(stored).not.toContain(canary);
    expect(logs.join('\n')).not.toContain(canary);
    expect((await deployments(own.id))[0]!.verify!.rows[0]!.detail).toBe('internal');
  });
});

describe('[platform] [security] config apply: four eyes and the policy', () => {
  let w: W;
  beforeAll(async () => {
    w = await newWs();
  });
  const tz = async (value: string): Promise<PackageModel> => {
    const d = clone(await w.current());
    d.settings.timezone = value;
    return d;
  };
  const timezone = async (): Promise<string | null> => (await adminSql<{ tz: string | null }>(`select settings->>'timezone' tz from public.workspaces where id = $1`, [w.id]))[0]!.tz;
  const policy = (user: SeedUser, body: unknown) => as(user).put(`/v1/workspaces/${w.id}/config/policy`).send(body as object);

  test('a plan-based apply needs an approver who is not the actor, who may manage the workspace', async () => {
    const d = await tz('Asia/Kolkata');
    const hash = await w.hash();
    const dave = SEED.users.carol; // a plain member
    const cases: [Partial<ApplyOptions> & { approvedBy?: string | null }, string][] = [
      [{ approvedBy: undefined }, 'approval_required'],
      [{ approvedBy: SEED.users.alice }, 'self_approval'],
      [{ approvedBy: dave }, 'approver_not_allowed'],
      [{ approvedBy: '99999999-0000-4000-8000-000000000000' }, 'approver_not_allowed'],
    ];
    for (const [over, reason] of cases) {
      const o: ApplyOptions = { planHash: hash, deployment: { environment: 'local' }, ...(over.approvedBy ? { approvedBy: over.approvedBy } : {}) };
      await expect(svc.applyModel(w.ctx(), d, o)).rejects.toMatchObject({ code: 'four_eyes', details: { reason } });
    }
    expect(await timezone()).not.toBe('Asia/Kolkata');
    expect(await deployments(w.id)).toEqual([]);
    expect((await w.go(d)).result).toBe('applied'); // bob, an admin, approves
    expect(await timezone()).toBe('Asia/Kolkata');
  });

  test('the policy route: an admin sets it, it is audited and persisted, a body outside the enum or empty is 422', async () => {
    const r = await policy('bob', { fourEyes: 'strict' });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ fourEyes: 'strict' });
    const [s] = await adminSql<{ config: unknown }>(`select settings->'configPolicy' config from public.workspaces where id = $1`, [w.id]);
    expect(s!.config).toEqual({ fourEyes: 'strict' });
    const rows = await audit(w.id, 'config.policy.update');
    expect(rows.at(-1)).toMatchObject({ actor_id: SEED.users.bob, data: { fourEyes: 'strict' } });
    for (const bad of [{ fourEyes: 'exempt' }, {}, { openMode: true }, { fourEyes: 'strict', extra: 1 }]) expect((await policy('alice', bad)).status).toBe(422);
    expect((await policy('carol', { fourEyes: 'strict' })).status).toBe(403);
    expect((await policy('alice', { fourEyes: 'strict' })).body).toEqual({ fourEyes: 'strict' });
  });

  test('[security] an API key is refused on the policy route, whatever its scopes', async () => {
    const before = (await audit(w.id, 'config.policy.update')).length;
    for (const scopes of [['config:apply'], ['config:read', 'config:plan', 'config:apply']] as Scope[][]) {
      const k = (await as('alice').post(`/v1/workspaces/${w.id}/api-keys`).send({ name: `k-${++seq}`, scopes })).body as { key: string };
      const r = await http().put(`/v1/workspaces/${w.id}/config/policy`).set({ authorization: `Bearer ${k.key}` }).send({ fourEyes: 'strict' });
      expect(r.status).toBe(403);
    }
    expect((await audit(w.id, 'config.policy.update')).length).toBe(before);
  });

  test('[security] the policy is in no export and no other route can write it', async () => {
    expect((await policy('alice', { fourEyes: 'strict' })).status).toBe(200);
    const current = await w.current();
    expect(Object.keys(current.settings)).not.toContain('configPolicy');
    expect(Object.values(files(current)).join('\n')).not.toMatch(/openMode|fourEyes|configPolicy/);
    const stored = async () => (await adminSql<{ config: unknown }>(`select settings->'configPolicy' config from public.workspaces where id = $1`, [w.id]))[0]!.config;
    const patch = await as('alice').patch(`/v1/workspaces/${w.id}`).send({ settings: { configPolicy: { fourEyes: 'strict' } } });
    expect(patch.status).toBe(403);
    expect(patch.body).toMatchObject({ code: 'forbidden' });
    expect(await stored()).toEqual({ fourEyes: 'strict' });
    // another settings update keeps the policy
    expect((await as('alice').patch(`/v1/workspaces/${w.id}`).send({ settings: { timezone: 'Asia/Kolkata' } })).status).toBe(200);
    expect(await stored()).toEqual({ fourEyes: 'strict' });
    // and an apply of a changed timezone keeps it too
    const d = clone(await w.current());
    d.settings.timezone = 'Asia/Dubai';
    await w.go(d);
    expect(await stored()).toEqual({ fourEyes: 'strict' });
  });
});

describe('[platform] [security] config apply: API keys act as their creator', () => {
  let w: W;
  beforeAll(async () => {
    w = await newWs();
  });
  const post = (key: string, model: PackageModel, opts: ApplyOptions) => http().post(`/test-config-apply/ws/${w.id}`).set({ authorization: `Bearer ${key}` }).send({ model, opts });
  const mint = async (scopes: Scope[]) => (await as('alice').post(`/v1/workspaces/${w.id}/api-keys`).send({ name: `k-${++seq}`, scopes })).body as { id: string; key: string };

  test('an API key with config:apply applies as its creator, with the key on the deployment and the audit entry', async () => {
    const k = await mint(['config:apply']);
    const d = clone(await w.current());
    d.settings.timezone = 'Asia/Kolkata';
    const r = await post(k.key, d, { planHash: await w.hash(), approvedBy: SEED.users.bob, deployment: { environment: 'local', commit: 'abc1234' } });
    expect({ status: r.status, body: r.status === 200 ? null : r.body }).toEqual({ status: 200, body: null });
    expect(r.body).toMatchObject({ actorKind: 'api_key', result: 'applied', commit: 'abc1234' });
    const dep = (await deployments(w.id)).at(-1)!;
    expect(dep).toMatchObject({ actor_kind: 'api_key', actor_id: SEED.users.alice, api_key_id: k.id, result: 'applied' });
    expect((await audit(w.id, 'config.apply')).at(-1)).toMatchObject({ actor_id: SEED.users.alice, data: { apiKeyId: k.id } });
    expect((await audit(w.id, 'config.apply')).at(-1)!.data).not.toHaveProperty('callerUserId');
  });

  test('a key cannot approve its own creator: the person who minted the key is not an approver', async () => {
    const k = await mint(['config:apply']);
    const d = clone(await w.current());
    d.settings.timezone = 'Asia/Dubai';
    const hash = await w.hash();
    const self = await post(k.key, d, { planHash: hash, approvedBy: SEED.users.alice, deployment: { environment: 'local' } });
    expect({ status: self.status, reason: self.body?.details?.reason }).toEqual({ status: 403, reason: 'self_approval' });
    const none = await post(k.key, d, { planHash: hash, deployment: { environment: 'local' } });
    expect({ status: none.status, reason: none.body?.details?.reason }).toEqual({ status: 403, reason: 'approval_required' });
  });

  test('a key with only config:plan or config:read cannot apply: the config gate itself refuses it', async () => {
    const d = clone(await w.current());
    const hash = await w.hash();
    for (const [route, scope] of [['plan', 'config:plan'], ['read', 'config:read']] as const) {
      const k = await mint([scope]);
      const r = await http().post(`/test-config-apply/ws/${w.id}/${route}`).set({ authorization: `Bearer ${k.key}` }).send({ model: d, opts: { planHash: hash, approvedBy: SEED.users.bob, deployment: { environment: 'local' } } });
      expect({ status: r.status, code: r.body.code, mentionsScope: String(r.body.message).includes('config:apply') }).toEqual({ status: 403, code: 'forbidden', mentionsScope: true });
    }
  });

  test('no `principal` option is accepted: a session apply is attributed to the calling admin whatever it passes', async () => {
    const d = clone(await w.current());
    d.settings.timezone = 'Asia/Tokyo';
    // @ts-expect-error `principal` is not an apply option any more
    const dep = await w.go(d, { principal: 'system' });
    expect(dep.result).toBe('applied');
    expect((await deployments(w.id)).at(-1)).toMatchObject({ actor_kind: 'user', actor_id: SEED.users.alice, api_key_id: null });
    expect((await audit(w.id, 'config.apply')).at(-1)).toMatchObject({ actor_id: SEED.users.alice });
  });

  test('a key whose creator is removed or no longer an admin is refused with nothing written; four eyes counts the creator', async () => {
    const d = clone(await w.current());
    d.settings.timezone = 'Pacific/Auckland';
    const hash = await w.hash();
    const deps = (await deployments(w.id)).length;
    const auditCount = (await audit(w.id, 'config.apply')).length;
    const ok = { planHash: hash, approvedBy: SEED.users.bob, deployment: { environment: 'local' } };
    // api_keys.created_by is immutable: the creator's standing changes, in workspaces of their own
    const own = await newWs();
    const ownKey = (await as('alice').post(`/v1/workspaces/${own.id}/api-keys`).send({ name: `k-${++seq}`, scopes: ['config:apply'] })).body as { id: string; key: string };
    const dd = clone(await own.current());
    dd.settings.timezone = 'Pacific/Auckland';
    const ownHash = await own.hash();
    const postIn = (key: string, o: ApplyOptions) => http().post(`/test-config-apply/ws/${own.id}`).set({ authorization: `Bearer ${key}` }).send({ model: dd, opts: o });
    for (const set of [`status = 'suspended'`, `role = 'member'`]) {
      await adminSql(`update public.workspace_members set ${set} where workspace_id = $1 and user_id = $2`, [own.id, SEED.users.alice]);
      const r = await postIn(ownKey.key, { ...ok, planHash: ownHash });
      expect({ status: r.status, reason: r.body?.details?.reason }).toEqual({ status: 403, reason: 'key_creator_unavailable' });
      await adminSql(`update public.workspace_members set status = 'active', role = 'owner' where workspace_id = $1 and user_id = $2`, [own.id, SEED.users.alice]);
    }
    await adminSql(`delete from public.workspace_members where workspace_id = $1 and user_id = $2`, [own.id, SEED.users.alice]);
    expect((await postIn(ownKey.key, { ...ok, planHash: ownHash })).body?.details?.reason).toBe('key_creator_unavailable');
    expect((await adminSql<{ tz: string | null }>(`select settings->>'timezone' tz from public.workspaces where id = $1`, [own.id]))[0]!.tz).not.toBe('Pacific/Auckland');
    expect(await deployments(own.id)).toEqual([]);
    expect(await audit(own.id, 'config.apply')).toEqual([]);
    expect(await w.hash()).toBe(hash);
    expect((await deployments(w.id)).length).toBe(deps);
    expect((await audit(w.id, 'config.apply')).length).toBe(auditCount);
    // a creator who is an admin applies, and is that person in the deployment row; naming the creator as the approver is a self-approval
    const bobsKey = (await as('bob').post(`/v1/workspaces/${w.id}/api-keys`).send({ name: `k-${++seq}`, scopes: ['config:apply'] })).body as { id: string; key: string };
    const self = await post(bobsKey.key, d, ok);
    expect({ status: self.status, reason: self.body?.details?.reason }).toEqual({ status: 403, reason: 'self_approval' });
    const done = await post(bobsKey.key, d, { ...ok, approvedBy: SEED.users.alice });
    expect({ status: done.status, body: done.status === 200 ? null : done.body }).toEqual({ status: 200, body: null });
    expect((await deployments(w.id)).at(-1)).toMatchObject({ actor_kind: 'api_key', actor_id: SEED.users.bob, api_key_id: bobsKey.id, result: 'applied' });
    expect((await audit(w.id, 'config.apply')).at(-1)).toMatchObject({ actor_id: SEED.users.bob, data: { apiKeyId: bobsKey.id, approvedBy: SEED.users.alice } });
  });

  test('a key (even one made by an admin) cannot make a change that grants (a role, a module, a grant): refused before anything is written', async () => {
    const k = await mint(['config:apply']);
    const before = await w.hash();
    const deps = (await deployments(w.id)).length;
    const cases: [string, (d: PackageModel) => void, string][] = [
      ['a role', (d) => void (d.roles.dispatcher = { key: 'dispatcher', name: 'Dispatcher', permissions: [] }), 'role:dispatcher'],
      ['a module add', (d) => void (d.settings.modules = [{ key: 'ops', name: 'Ops', position: 0 }]), 'module:ops'],
      ['a default role', (d) => void (d.settings.defaultRoleKeys = ['dispatcher']), 'settings:settings'],
    ];
    for (const [, mutate, id] of cases) {
      const d = clone(await w.current());
      mutate(d);
      const r = await post(k.key, d, { planHash: before, approvedBy: SEED.users.bob, deployment: { environment: 'local' } });
      expect({ status: r.status, reason: r.body?.details?.reason, ids: r.body?.details?.changes }).toEqual({ status: 403, reason: 'principal_cannot_grant', ids: expect.arrayContaining([id]) });
    }
    expect(await w.hash()).toBe(before);
    expect((await deployments(w.id)).length).toBe(deps); // refused before the transaction: no deployment row
    expect(await moduleCount(w.id)).toBe(0);
  });
});

describe('[platform] [security] config apply: a key apply is audited as its creator and rechecks the creator in the transaction', () => {
  const keyOf = async (w: W) => (await as('alice').post(`/v1/workspaces/${w.id}/api-keys`).send({ name: `k-${++seq}`, scopes: ['config:apply'] })).body as { id: string; key: string };
  const withKm = async (w: W, col: string): Promise<PackageModel> => {
    const d = clone(await w.current());
    d.tables.trips!.table.columns = [...d.tables.trips!.table.columns, { key: col, label: col, type: 'number', position: 9 }];
    return d;
  };
  const objectAudits = (w: string) => adminSql<{ action: string; actor_id: string; data: Record<string, unknown> }>(`select action, actor_id, data from public.audit_log where workspace_id = $1 and action = 'column.add' and data->>'key' = any(array['km', 'weight']) order by created_at`, [w]);

  test('a column added by a key apply has an audit entry naming the key and the creator; a session apply names no key', async () => {
    const w = await newWs();
    await makeTable(w.id, 'alice', 'trips', [colReq('text', { key: 'driver' })], { moduleId: undefined });
    const k = await keyOf(w);
    const viaKey = await http().post(`/test-config-apply/ws/${w.id}`).set({ authorization: `Bearer ${k.key}` }).send({ model: await withKm(w, 'km'), opts: { planHash: await w.hash(), approvedBy: SEED.users.bob, deployment: { environment: 'local' } } });
    expect({ status: viaKey.status, body: viaKey.status === 200 ? null : viaKey.body }).toEqual({ status: 200, body: null });
    const [made] = await objectAudits(w.id);
    expect(made).toMatchObject({ actor_id: SEED.users.alice, data: { apiKeyId: k.id } });
    await w.go(await withKm(w, 'weight'));
    const rows = await objectAudits(w.id);
    expect(rows).toHaveLength(2);
    expect(rows[1]!.data).not.toHaveProperty('apiKeyId');
  });

  test('a creator suspended or demoted between the checks and the transaction is refused inside it: nothing applied, a failed deployment row', async () => {
    const w = await newWs();
    const k = await keyOf(w);
    const d = clone(await w.current());
    d.settings.timezone = 'Asia/Kolkata';
    const hash = await w.hash();
    for (const set of [`status = 'suspended'`, `role = 'member'`]) {
      svc.setTestHook(async (e) => {
        if (e.point === 'after_prepare') await adminSql(`update public.workspace_members set ${set} where workspace_id = $1 and user_id = $2`, [w.id, SEED.users.alice]);
      });
      const r = await http().post(`/test-config-apply/ws/${w.id}`).set({ authorization: `Bearer ${k.key}` }).send({ model: d, opts: { planHash: hash, approvedBy: SEED.users.bob, deployment: { environment: 'local' } } });
      svc.setTestHook(null);
      expect({ status: r.status, reason: r.body?.details?.reason }).toEqual({ status: 403, reason: 'key_creator_unavailable' });
      await adminSql(`update public.workspace_members set status = 'active', role = 'owner' where workspace_id = $1 and user_id = $2`, [w.id, SEED.users.alice]);
    }
    expect((await deployments(w.id)).map((x) => ({ result: x.result, api_key_id: x.api_key_id }))).toEqual([{ result: 'failed', api_key_id: k.id }, { result: 'failed', api_key_id: k.id }]);
    expect(await audit(w.id, 'config.apply')).toEqual([]);
    expect(await w.hash()).toBe(hash);
  });
});

describe('[platform] config apply: a table that already exists in the workspace', () => {
  test('is matched by key, not duplicated; an existing column gets only the fields that differ', async () => {
    const w = await newWs();
    const built = await makeTable(w.id, 'alice', 'trips', [colReq('text', { key: 'driver' }), colReq('number', { key: 'km' })], { moduleId: undefined });
    const cur = await w.current();
    const d = clone(cur);
    d.tables.trips!.table.columns = d.tables.trips!.table.columns.map((c) => (c.key === 'km' ? { ...c, label: 'Kilometres', width: 90 } : c));
    const dep = await w.go(d);
    expect(dep.result).toBe('applied');
    expect(files(await w.current())).toEqual(files(d));
    expect(await count(`public.data_tables where workspace_id = $1 and key = 'trips'`, w.id)).toBe(1);
    expect((await adminSql<{ id: string }>(`select id from public.data_tables where workspace_id = $1 and key = 'trips'`, [w.id]))[0]!.id).toBe(built.id);
    const hookEvents: ApplyHookEvent[] = [];
    svc.setTestHook(async (e) => void hookEvents.push(e));
    await w.go(d);
    expect(hookEvents.filter((e) => e.point === 'applier')).toEqual([]); // nothing to do: no applier ran
  });
});

describe('[platform] [security] config apply: review round 1', () => {
  let w: W;
  beforeAll(async () => {
    w = await newWs();
  });
  const tz = async (value: string): Promise<PackageModel> => {
    const d = clone(await w.current());
    d.settings.timezone = value;
    return d;
  };
  const reasonOf = (e: unknown): unknown => (e as { details?: { reason?: unknown } }).details?.reason;

  test('an approver demoted or suspended between the checks and the transaction no longer approves', async () => {
    const d = await tz('Asia/Kolkata');
    for (const change of [`update public.workspace_members set role = 'member' where workspace_id = $1 and user_id = '${SEED.users.bob}'`, `update public.workspace_members set status = 'suspended' where workspace_id = $1 and user_id = '${SEED.users.bob}'`]) {
      svc.setTestHook(async (e) => {
        if (e.point === 'after_prepare') await adminSql(change, [w.id]);
      });
      const err = await w.go(d).then(() => null, (e: unknown) => e);
      expect(err).toMatchObject({ code: 'four_eyes', details: { reason: 'approver_not_allowed' } });
      svc.setTestHook(null);
      await adminSql(`update public.workspace_members set role = 'admin', status = 'active' where workspace_id = $1 and user_id = '${SEED.users.bob}'`, [w.id]);
    }
  });

  test('an approver who is suspended or demoted when the apply is called is refused', async () => {
    const d = await tz('Asia/Kolkata');
    for (const set of [`status = 'suspended'`, `role = 'member'`]) {
      await adminSql(`update public.workspace_members set ${set} where workspace_id = $1 and user_id = '${SEED.users.bob}'`, [w.id]);
      await expect(w.go(d)).rejects.toMatchObject({ code: 'four_eyes', details: { reason: 'approver_not_allowed' } });
      await adminSql(`update public.workspace_members set role = 'admin', status = 'active' where workspace_id = $1 and user_id = '${SEED.users.bob}'`, [w.id]);
    }
  });

  test('a second apply while one runs is refused at once, not queued behind the lock', async () => {
    const d = await tz('Asia/Kolkata');
    let inner: unknown = 'not run';
    svc.setTestHook(async (e) => {
      if (e.point !== 'after_appliers') return;
      svc.setTestHook(null);
      inner = await w.go(await tz('Asia/Dubai')).then(() => null, (x: unknown) => x);
    });
    expect((await w.go(d)).result).toBe('applied');
    expect(inner).toMatchObject({ code: 'conflict', details: { reason: 'apply_in_progress' } });
  });

  test('a package that flips a populated table to config data is refused (config_table_has_rows) and nothing is written', async () => {
    const own = await newWs();
    const built = await makeTable(own.id, 'alice', 'trips', [colReq('text', { key: 'driver' })], { moduleId: undefined });
    expect((await as('alice').post(`/v1/tables/${built.id}/rows`).send({ values: { driver: 'Asha' } })).status).toBe(201);
    const d = clone(await own.current());
    d.tables.trips!.table.data = 'config';
    d.tables.trips!.table.rowKey = 'driver';
    const before = await own.hash();
    const err = await own.go(d).then(() => null, (e: unknown) => e);
    expect(err).toMatchObject({ code: 'invalid_definition', details: { reason: 'config_table_has_rows' } });
    expect(JSON.stringify(err)).not.toContain('Asha');
    expect(await own.hash()).toBe(before);
    // refused inside the transaction (it rolled back): the one trace is a failed deployment that holds the code only
    const failed = await deployments(own.id);
    expect(failed).toHaveLength(1);
    expect(JSON.stringify(failed)).toContain('invalid_definition:config_table_has_rows');
    expect(JSON.stringify(failed)).not.toContain('Asha');
  });

  test('a role grant whose scope names an attribute added in the same package applies', async () => {
    const own = await newWs();
    const d = clone(await own.current());
    d.settings.modules = [{ key: 'fleet', name: 'Fleet', position: 0 }];
    d.attributes = [{ key: 'region', label: 'Region', type: 'select', options: [{ value: 'north', label: 'North' }], source: null, position: 0 }];
    const scoped = { view: { '==': [{ var: 'actor.attributes.region' }, 'north'] } };
    d.roles.dispatcher = { key: 'dispatcher', name: 'Dispatcher', permissions: [], moduleAccess: [{ module: 'fleet', actions: ['view'], scopes: scoped }] } as never;
    expect((await own.go(d)).result).toBe('applied');
    expect(files(await own.current())).toEqual(files(d));
  });

  test('a module removed with its tables is refused before anything is written', async () => {
    const own = await newWs();
    const d = fleet(await own.current());
    await own.go(d);
    const gone = clone(d);
    gone.settings.modules = gone.settings.modules.filter((m) => m.key !== 'depot');
    delete gone.tables.depots;
    delete gone.tables.scratch;
    gone.tables.vehicles!.table.columns = gone.tables.vehicles!.table.columns.filter((c) => c.key !== 'depot');
    gone.attributes = gone.attributes.filter((a) => a.key !== 'home_depot');
    const before = await own.hash();
    const deps = (await deployments(own.id)).length;
    await expect(own.go(gone)).rejects.toMatchObject({ code: 'invalid_definition', details: { reason: 'module_not_empty' } });
    expect(await own.hash()).toBe(before);
    expect((await deployments(own.id)).length).toBe(deps);
  });

  test('every applied object has a hash of its files: attributes share a file, and an object that already matched gets a baseline', async () => {
    const own = await newWs();
    await makeTable(own.id, 'alice', 'trips', [colReq('text', { key: 'driver' })], { moduleId: undefined });
    const d = clone(await own.current());
    d.attributes = [{ key: 'region', label: 'Region', type: 'select', options: [{ value: 'north', label: 'North' }], source: null, position: 0 }, { key: 'zone', label: 'Zone', type: 'select', options: [{ value: 'a', label: 'A' }], source: null, position: 1 }] as never;
    await own.go(d);
    const rows = await adminSql<{ object_id: string; hash: string }>(`select object_id, hash from public.config_applied_objects where workspace_id = $1`, [own.id]);
    const f = renderPackage(d);
    expect(rows.map((r) => r.object_id)).toEqual(expect.arrayContaining(['table:trips', 'column:trips.driver', 'attribute:region', 'attribute:zone']));
    for (const r of rows) expect(r.hash).toBe(objectHash(f, r.object_id));
    const d2 = clone(d);
    d2.attributes[0]!.label = 'Zone';
    await own.go(d2);
    const f2 = renderPackage(d2);
    const again = await adminSql<{ object_id: string; hash: string }>(`select object_id, hash from public.config_applied_objects where workspace_id = $1`, [own.id]);
    for (const r of again) expect(r.hash).toBe(objectHash(f2, r.object_id));
  });

  test('a view with a saved search is refused (a package never carries one)', async () => {
    const own = await newWs();
    const d = fleet(await own.current());
    d.tables.vehicles!.views.open!.search = 'van';
    await expect(own.go(d)).rejects.toMatchObject({ code: 'invalid_definition', details: { reason: 'unsupported_change', changes: [{ id: 'view:vehicles.open', reason: 'view_search' }] } });
  });

  test('a change that became unsupported between the checks and the transaction is refused inside it, with a failed deployment of a code', async () => {
    const own = await newWs();
    const d = clone(await own.current());
    d.settings.modules = [{ key: 'ops', name: 'Ops', position: 0 }];
    d.tables.jobs = { table: { key: 'jobs', module: 'ops', name: 'Jobs', singularName: 'Job', position: 0, recordPrefix: 'JOB', data: 'operational', columns: [] }, access: { grants: [], columns: [] }, views: {} };
    const opts: ApplyOptions = { planHash: await own.hash(), approvedBy: SEED.users.bob, deployment: { environment: 'local' } };
    svc.setTestHook(async (e) => {
      if (e.point !== 'after_prepare') return;
      await makeTable(own.id, 'alice', 'jobs', [colReq('text', { key: 'code' })], { moduleId: undefined });
      opts.planHash = await own.hash(); // the plan is current again: the refusal comes from the changes, not from a stale plan
    });
    const err = await svc.applyModel(own.ctx(), d, opts).then(() => null, (e: unknown) => e);
    expect(err).toMatchObject({ code: 'invalid_definition', details: { reason: 'unsupported_change' } });
    const [dep] = await deployments(own.id);
    expect(dep).toMatchObject({ result: 'failed' });
    expect(dep!.verify!.rows[0]!.detail).toBe('invalid_definition:unsupported_change');
    expect(reasonOf(err)).toBe('unsupported_change');
  });
});

describe('[platform] config apply: each change the engine does not apply is refused with nothing written', () => {
  let w: W;
  let base: PackageModel;
  beforeAll(async () => {
    w = await newWs();
    await makeTable(w.id, 'alice', 'trips', [colReq('text', { key: 'driver' }), colReq('number', { key: 'km' })], { moduleId: undefined });
    await makeTable(w.id, 'alice', 'depots', [colReq('text', { key: 'name' })], { moduleId: undefined });
    base = await w.current();
    base.roles.dispatcher = { key: 'dispatcher', name: 'Dispatcher', permissions: [] };
    await w.go(base);
    base = await w.current();
  });
  const refuse = async (reason: string, id: string, mutate: (d: PackageModel) => void): Promise<void> => {
    const d = clone(base);
    mutate(d);
    const before = await w.hash();
    const deps = (await deployments(w.id)).length;
    const err = await w.go(d).then(() => null, (e: unknown) => e);
    expect(err).toMatchObject({ code: 'invalid_definition', details: { reason: 'unsupported_change', changes: expect.arrayContaining([{ id, reason }]) } });
    expect(await w.hash()).toBe(before);
    expect((await deployments(w.id)).length).toBe(deps);
  };
  const col = (d: PackageModel, key: string) => d.tables.trips!.table.columns.find((c) => c.key === key)!;

  test('table_rename', () =>
    refuse('table_rename', 'table:rides', (d) => {
      d.tables.rides = { ...d.tables.trips!, table: { ...d.tables.trips!.table, key: 'rides' } };
      delete d.tables.trips;
      d.renames = [{ kind: 'table', from: 'trips', to: 'rides' }];
    }));
  test('table_module_move', () =>
    refuse('table_module_move', 'table:trips', (d) => {
      d.settings.modules = [...d.settings.modules, { key: 'other', name: 'Other', position: 9 }];
      d.tables.trips!.table.module = 'other';
    }));
  test('table_description', () => refuse('table_description', 'table:trips', (d) => void (d.tables.trips!.table.description = 'Trips of the fleet')));
  test('table_data_role (an operational table with a row key: the file is incoherent)', () =>
    refuse('table_data_role', 'table:trips', (d) => {
      d.tables.trips!.table.rowKey = 'driver';
    }));
  test('column_type_change', () => refuse('column_type_change', 'column:trips.km', (d) => void (col(d, 'km').type = 'text')));
  test('column_default_change', () => refuse('column_default_change', 'column:trips.km', (d) => void (col(d, 'km').defaultValue = 7)));
  test('column_rules_change', () => refuse('column_rules_change', 'column:trips.km', (d) => void (col(d, 'km').rules = { min: 1 } as never)));
  test('column_link_change', () => refuse('column_link_change', 'column:trips.driver', (d) => void (col(d, 'driver').link = { table: 'depots', onDelete: 'restrict' } as never)));
  test('column_options_change (options other than choices)', () => refuse('column_options_change', 'column:trips.km', (d) => void (col(d, 'km').options = { precision: 3 } as never)));
  test('column_status_workflow', () =>
    refuse('column_status_workflow', 'column:trips.stage', (d) => void d.tables.trips!.table.columns.push({ key: 'stage', label: 'Stage', type: 'status', position: 9, statusWorkflow: 'pickup' } as never)));
  test('role_rename', () =>
    refuse('role_rename', 'role:planner', (d) => {
      d.roles.planner = { ...d.roles.dispatcher!, key: 'planner' };
      delete d.roles.dispatcher;
      d.renames = [{ kind: 'role', from: 'dispatcher', to: 'planner' }];
    }));
});

describe('[platform] [security] config apply: review round 2', () => {
  test('a placeholder with no value refuses the apply before any write, naming the name only', async () => {
    const w = await newWs();
    const before = await w.hash();
    const d = clone(await w.current());
    d.settings.timezone = 'Asia/Kolkata';
    (d.settings as Record<string, unknown>).branding = { host: '${LOGIN_HOST}' };
    const err = (await w.go(d, { values: {} }).then(() => null, (e: unknown) => e)) as { code: string; details: unknown };
    expect(err).toMatchObject({ code: 'invalid_config', details: { reason: 'unresolved_placeholder', unresolved: ['LOGIN_HOST'] } });
    expect(await w.hash()).toBe(before);
    expect(await deployments(w.id)).toEqual([]);
    expect((await w.go(d, { values: { LOGIN_HOST: 'fleet.example.test' } })).result).toBe('applied'); // with a value it applies
  });

  test('the audit entry names the approver by id (the calling admin is the actor of the entry), and still holds no value', async () => {
    const w = await newWs();
    const d = clone(await w.current());
    d.settings.timezone = 'Asia/Kolkata';
    await w.go(d);
    const [e] = await audit(w.id, 'config.apply');
    expect(e!.data).toMatchObject({ approvedBy: SEED.users.bob });
    expect(e!.actor_id).toBe(SEED.users.alice);
    expect(Object.keys(e!.data).sort()).toEqual(['added', 'approvedBy', 'changed', 'deploymentId', 'removed', 'renamed']);
    expect(JSON.stringify(e!.data)).not.toContain('Kolkata');
  });

  test('a plan id that is not a uuid is refused up front, with nothing written and no failed row', async () => {
    const w = await newWs();
    const d = clone(await w.current());
    d.settings.timezone = 'Asia/Kolkata';
    const before = await w.hash();
    await expect(w.go(d, { planId: 'not-a-uuid' })).rejects.toMatchObject({ code: 'invalid_config', details: { reason: 'invalid_plan_id' } });
    expect(await w.hash()).toBe(before);
    expect(await deployments(w.id)).toEqual([]);
  });
});

describe('[platform] [security] config apply: a change of who sees a column is a grant', () => {
  let w: W;
  let key: string;
  const post = (model: PackageModel, opts: ApplyOptions) => http().post(`/test-config-apply/ws/${w.id}`).set({ authorization: `Bearer ${key}` }).send({ model, opts });
  const withPhone = async (mask: unknown, hiddenOverride?: boolean): Promise<PackageModel> => {
    const d = clone(await w.current());
    const c = d.tables.trips!.table.columns.find((x) => x.key === 'phone')! as Record<string, unknown>;
    if (mask === undefined) delete c.mask;
    else c.mask = mask;
    if (hiddenOverride !== undefined) c.calcHiddenOverride = hiddenOverride;
    return d;
  };
  const maskOf = async (): Promise<unknown> => (await adminSql<{ mask: unknown }>(`select c.mask from public.data_columns c join public.data_tables t on t.id = c.table_id where t.workspace_id = $1 and t.key = 'trips' and c.key = 'phone'`, [w.id]))[0]!.mask;

  beforeAll(async () => {
    w = await newWs();
    await makeTable(w.id, 'alice', 'trips', [colReq('text', { key: 'phone' })], { moduleId: undefined });
    key = ((await as('alice').post(`/v1/workspaces/${w.id}/api-keys`).send({ name: `k-${++seq}`, scopes: ['config:apply'] })).body as { key: string }).key;
    // a member whose only config-relevant permission is manage_workspace: no manage_access
    await adminSql(`insert into public.workspace_roles (workspace_id, key, name, permissions) values ($1, 'wsmgr', 'Workspace manager', array['manage_workspace'])`, [w.id]);
    await adminSql(`update public.workspace_members set role_keys = array['wsmgr'] where workspace_id = $1 and user_id = $2`, [w.id, SEED.users.carol]);
  });

  test('a human who manages access and the table sets a mask; a key loosening it is refused with nothing written', async () => {
    expect((await w.go(await withPhone({ kind: 'last', n: 2 }))).result).toBe('applied');
    expect(await maskOf()).toEqual({ kind: 'last', n: 2 });
    const loose = await withPhone({ kind: 'last', n: 4 });
    const before = await w.hash();
    const deps = (await deployments(w.id)).length;
    const r = await post(loose, { planHash: before, approvedBy: SEED.users.bob, deployment: { environment: 'local' } });
    expect({ status: r.status, reason: r.body?.details?.reason, ids: r.body?.details?.changes }).toEqual({ status: 403, reason: 'principal_cannot_grant', ids: ['column:trips.phone'] });
    const override = await withPhone({ kind: 'last', n: 2 }, true);
    expect((await post(override, { planHash: before, approvedBy: SEED.users.bob, deployment: { environment: 'local' } })).body?.details?.reason).toBe('principal_cannot_grant');
    expect(await w.hash()).toBe(before);
    expect(await maskOf()).toEqual({ kind: 'last', n: 2 });
    expect((await deployments(w.id)).length).toBe(deps);
  });

  test('a human with manage_workspace only cannot make the change through apply that the column route would refuse', async () => {
    const loose = await withPhone({ kind: 'last', n: 4 });
    const before = await w.hash();
    const err = await w.go(loose, { approvedBy: SEED.users.bob }, 'carol').then(() => null, (e: unknown) => e);
    expect(err).toMatchObject({ code: 'missing_permission', details: { permission: 'manage_access' } });
    expect(await w.hash()).toBe(before);
    expect(await maskOf()).toEqual({ kind: 'last', n: 2 });
  });

  test('a human with manage_access and manage on the table applies it', async () => {
    expect((await w.go(await withPhone({ kind: 'last', n: 4 }))).result).toBe('applied');
    expect(await maskOf()).toEqual({ kind: 'last', n: 4 });
  });

  test('a human with manage_workspace and manage_access but no manage on the table is refused, with nothing written', async () => {
    await adminSql(`insert into public.workspace_roles (workspace_id, key, name, permissions) values ($1, 'accmgr', 'Access manager', array['manage_workspace', 'manage_access'])`, [w.id]);
    await adminSql(`update public.workspace_members set role_keys = array['accmgr'] where workspace_id = $1 and user_id = $2`, [w.id, SEED.users.carol]);
    const loose = await withPhone(undefined); // the mask dropped: everyone who sees the table sees the whole value
    const before = await w.hash();
    const deps = (await deployments(w.id)).length;
    const err = await w.go(loose, { approvedBy: SEED.users.bob }, 'carol').then(() => null, (e: unknown) => e);
    expect(err).toMatchObject({ code: 'forbidden', details: { reason: 'table_manage_required', table: 'trips' } });
    expect(await w.hash()).toBe(before);
    expect(await maskOf()).toEqual({ kind: 'last', n: 4 });
    expect((await deployments(w.id)).length).toBe(deps);
  });
});

describe('[platform] [security] config apply: a role keeps its member scope (SP-CB-05)', () => {
  const scoped = (cur: PackageModel, scope: string | null): PackageModel => {
    const d = clone(cur);
    d.attributes = [{ key: 'reports_to', label: 'Reports to', type: 'member', options: null, source: null, position: 0 }];
    d.roles.hub_lead = { key: 'hub_lead', name: 'Hub lead', permissions: ['manage_members'], ...(scope !== null ? { memberScope: scope } : {}) };
    return d;
  };
  const stored = async (ws: string) =>
    (await adminSql<{ member_scope: string | null }>(`select member_scope from public.workspace_roles where workspace_id = $1 and key = 'hub_lead'`, [ws]))[0]?.member_scope;

  test('export then apply on a fresh workspace keeps the scope; a role exported with no scope stays whole-workspace', async () => {
    const a = await newWs();
    expect((await a.go(scoped(await a.current(), 'reports_to'))).result).toBe('applied');
    expect(await stored(a.id)).toBe('reports_to');
    const exported = await a.current();
    expect(exported.roles.hub_lead!.memberScope).toBe('reports_to');
    const b = await newWs();
    const d = clone(exported);
    expect((await b.go({ ...clone(await b.current()), attributes: d.attributes, roles: { ...(await b.current()).roles, hub_lead: d.roles.hub_lead! } })).result).toBe('applied');
    expect(await stored(b.id)).toBe('reports_to');
    const got = await b.current();
    expect(got.roles.hub_lead).toEqual(exported.roles.hub_lead);
    expect(got.attributes).toEqual(exported.attributes);
    const c = await newWs();
    await c.go(scoped(await c.current(), null));
    expect(await stored(c.id)).toBeNull();
    expect((await c.current()).roles.hub_lead!.memberScope).toBeUndefined();
  });

  test('a scope change is in the plan and applies; removing the scope in the package clears it', async () => {
    const w = await newWs();
    await w.go(scoped(await w.current(), 'reports_to'));
    const cur = await w.current();
    const none = clone(cur);
    delete none.roles.hub_lead!.memberScope;
    const plan = diffPackages(cur, none, { appliedRenames: new Set() });
    expect(plan.map((c) => c.id)).toEqual(['role:hub_lead']);
    expect(plan[0]!.fields?.map((f) => f.path)).toContain('memberScope');
    expect((await w.go(none)).result).toBe('applied');
    expect(await stored(w.id)).toBeNull();
  });

  test('a scope that fails the role rules fails the apply and writes nothing', async () => {
    const w = await newWs();
    const before = await w.hash();
    await expect(w.go(scoped(await w.current(), 'no_such_attribute'))).rejects.toMatchObject({ code: 'validation_failed' });
    expect(await stored(w.id)).toBeUndefined();
    expect(await w.hash()).toBe(before);
  });
});

describe('[platform] config apply: columns that trade keys in one apply (CAC-F3)', () => {
  let w: W;
  beforeAll(async () => {
    w = await newWs();
    const d = fleet(await w.current());
    d.tables.vehicles!.table.columns.push({ key: 'capacity', label: 'Capacity', type: 'number', position: 10 });
    expect((await w.go(d)).result).toBe('applied');
  });

  test('a swap of two column keys applies: each column keeps its data under its new key', async () => {
    const veh = (await adminSql<{ id: string }>(`select id from public.data_tables where workspace_id = $1 and key = 'vehicles'`, [w.id]))[0]!.id;
    expect((await as('alice').post(`/v1/tables/${veh}/rows`).send({ values: { plate: 'AA00BB0001', seats: 4, capacity: 9 } })).status).toBe(201);
    const d = clone(await w.current());
    const cols = d.tables.vehicles!.table.columns;
    d.tables.vehicles!.table.columns = cols.map((c) => (c.key === 'seats' ? { ...c, key: 'capacity', label: 'Capacity', position: 10 } : c.key === 'capacity' ? { ...c, key: 'seats', label: 'Seats', position: 7 } : c));
    d.renames = [
      { kind: 'column', from: 'vehicles.seats', to: 'vehicles.swap_tmp' },
      { kind: 'column', from: 'vehicles.capacity', to: 'vehicles.seats' },
      { kind: 'column', from: 'vehicles.swap_tmp', to: 'vehicles.capacity' },
    ];
    const dep = await w.go(d);
    expect(dep.result).toBe('applied');
    const rows = (await as('alice').get(`/v1/tables/${veh}/rows`)).body as unknown;
    expect(JSON.stringify(rows)).toMatch(/"capacity":\s*4/);
    expect(JSON.stringify(rows)).toMatch(/"seats":\s*9/);
    // the three entries of the package and the four steps taken (both columns went through a free key)
    expect((await adminSql(`select 1 from public.config_renames_applied where workspace_id = $1`, [w.id])).length).toBe(7);
    // what the export now says applies again as no change
    const after = await w.hash();
    expect((await w.go(clone(await w.current()))).result).toBe('applied');
    expect(await w.hash()).toBe(after);
  });
});

describe('[platform] config apply: a calculated column of a new table is made after the columns it reads', () => {
  const today = new Date().toISOString().slice(0, 10);
  const RULE = {
    rule: {
      key: 'deployable_rule', name: 'Deployable', description: 'Cars that can be put on the road', kind: 'expression', effectiveFrom: today,
      inputs: { total: { required: true, type: 'number' }, procured: { required: true, type: 'number' }, pending: { required: true, type: 'number' } },
      params: {}, output: { type: 'number' }, body: { '-': [{ '-': [{ var: 'total' }, { var: 'procured' }] }, { var: 'pending' }] },
    },
    tests: { tests: [{ name: 'plain', input: { total: 10, procured: 3, pending: 2 }, expect: 5 }] },
  };
  const calc = (rule: string, inputs: Record<string, string>) => ({ rule, pin: null, inputs: Object.fromEntries(Object.entries(inputs).map(([k, c]) => [k, { column: c }])), asOf: null });
  // `deployable` sorts before the three columns it reads: made in id order, it would be the first column of the table
  const snapshots = (extra: unknown[] = []) => ({
    table: {
      key: 'snapshots', module: 'ops', name: 'Snapshots', singularName: 'Snapshot', position: 0, recordPrefix: 'SNP', data: 'operational',
      columns: [
        { key: 'total_cars', label: 'Total cars', type: 'number', position: 5 },
        { key: 'procured', label: 'Procured', type: 'number', position: 6 },
        { key: 'pending_procurement', label: 'Pending procurement', type: 'number', position: 7 },
        { key: 'deployable', label: 'Deployable', type: 'number', position: 8, calc: calc('deployable_rule', { total: 'total_cars', procured: 'procured', pending: 'pending_procurement' }) },
        ...extra,
      ],
    },
    access: { grants: [], columns: [] },
    views: {},
  });
  const cols = async (ws: string) => (await adminSql<{ key: string }>(`select c.key from public.data_columns c join public.data_tables t on t.id = c.table_id where t.workspace_id = $1 and t.key = 'snapshots' order by c.position`, [ws])).map((r) => r.key);

  test('a new table with a calculated column over three siblings applies in one deployment', async () => {
    const w = await newWs();
    const withRule = clone(await w.current());
    withRule.settings.modules = [{ key: 'ops', name: 'Ops', position: 0 }];
    withRule.rules.deployable_rule = clone(RULE) as never;
    expect((await w.go(withRule)).result).toBe('applied');
    const d = clone(await w.current());
    d.tables.snapshots = snapshots() as never;
    const before = (await deployments(w.id)).length;
    expect((await w.go(d)).result).toBe('applied');
    expect((await deployments(w.id)).length).toBe(before + 1);
    expect(await cols(w.id)).toEqual(expect.arrayContaining(['total_cars', 'procured', 'pending_procurement', 'deployable']));
  });

  test('a calculated column over another calculated column of the same new table follows it', async () => {
    const w = await newWs();
    const withRule = clone(await w.current());
    withRule.settings.modules = [{ key: 'ops', name: 'Ops', position: 0 }];
    withRule.rules.deployable_rule = clone(RULE) as never;
    withRule.rules.double_rule = { rule: { ...RULE.rule, key: 'double_rule', name: 'Double', inputs: { value: { required: true, type: 'number' } }, body: { '*': [{ var: 'value' }, 2] } }, tests: { tests: [{ name: 'two', input: { value: 2 }, expect: 4 }] } } as never;
    expect((await w.go(withRule)).result).toBe('applied');
    const d = clone(await w.current());
    // `a_double` reads `deployable` and sorts before it
    d.tables.snapshots = snapshots([{ key: 'a_double', label: 'Double', type: 'number', position: 9, calc: calc('double_rule', { value: 'deployable' }) }]) as never;
    expect((await w.go(d)).result).toBe('applied');
    expect(await cols(w.id)).toEqual(expect.arrayContaining(['deployable', 'a_double']));
  });

  test('a calculated column added to an existing table over its existing columns still applies', async () => {
    const w = await newWs();
    const withRule = clone(await w.current());
    withRule.settings.modules = [{ key: 'ops', name: 'Ops', position: 0 }];
    withRule.rules.deployable_rule = clone(RULE) as never;
    const plain = snapshots() as { table: { columns: { key: string }[] } };
    plain.table.columns = plain.table.columns.filter((c) => c.key !== 'deployable');
    withRule.tables.snapshots = plain as never;
    expect((await w.go(withRule)).result).toBe('applied');
    const d = clone(await w.current());
    d.tables.snapshots = snapshots() as never;
    expect((await w.go(d)).result).toBe('applied');
    expect(await cols(w.id)).toContain('deployable');
  });
});

