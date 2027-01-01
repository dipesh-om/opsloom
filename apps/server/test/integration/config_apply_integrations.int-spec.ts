// Workspace configuration as code, task 16c-1: the apply engine with connectors (and their operations), inflows (connection, sync and mapping) and the
// links of their credentials to named secrets. Fictional data only. A credential is only ever a `{secret: NAME}` link: no value of a secret, no
// header, no record value and no personal value reaches an error, a deployment row, an audit entry or a log line (the canary below fails when one does).
import { createServer, type Server } from 'node:http';
import { Body, Controller, HttpCode, Logger, Module, Param, Post } from '@nestjs/common';
import { diffPackages, hashModel, renderPackage, type PackageModel } from '@wb/config-format';
import type { ApiKeyScope as Scope } from '@wb/types';
import request from 'supertest';
import type { TenantContext } from '../../src/common/request-context';
import { ApiKeyScope } from '../../src/modules/api-keys/api-key.decorators';
import { ConfigApplyService, type ApplyOptions } from '../../src/modules/config/apply/config-apply.service';
import { ConfigModule } from '../../src/modules/config/config.module';
import { ConfigExportService } from '../../src/modules/config/export/config-export.service';
import { TenantWorkspace } from '../../src/modules/tenant/tenant.decorators';
import { tenantContext } from '../../src/modules/tenant/tenant.guard';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { SEED, type SeedUser } from '../support/tokens';

/** Test-only: applies a posted package through a route a key can reach (`config:apply`). */
@Controller('test-config-apply-integrations/ws/:ws')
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
  const ctx = (user: SeedUser = 'alice'): TenantContext => ({ workspaceId: id, actor: { kind: 'user', userId: SEED.users[user], roles: [base[user] ?? 'member'], attributes: {} }, requestId: `req-cfg-int-${++seq}` });
  const current = () => exporter.exportModel(ctx());
  const hash = async () => hashModel(renderPackage(await current()));
  const go: W['go'] = async (desired, over = {}, who = 'alice') =>
    svc.applyModel(ctx(who), desired, { planHash: await hash(), approvedBy: SEED.users.bob, deployment: { environment: 'local', commit: 'c0ffee3' }, ...over });
  return { id, ctx, current, hash, go };
}

/** A module and a table the inflow loads into. */
function base(m: PackageModel): PackageModel {
  const d = clone(m);
  d.settings.modules = [{ key: 'fleet', name: 'Fleet', position: 0 }];
  d.tables.vehicles = {
    table: {
      key: 'vehicles', module: 'fleet', name: 'Vehicles', singularName: 'Vehicle', position: 0, recordPrefix: 'VEH', titleColumn: 'plate', data: 'operational',
      columns: [
        { key: 'plate', label: 'Plate', type: 'text', position: 5, required: true, unique: true },
        { key: 'seats', label: 'Seats', type: 'number', position: 6 },
      ],
    },
    access: { grants: [], columns: [] },
    views: {},
  };
  return d;
}

const CONNECTOR = {
  connector: { key: 'crm', name: 'CRM', description: null, baseUrl: 'https://crm.example.test/v1', authType: 'bearer', authConfig: {}, defaultHeaders: { Accept: 'application/json' }, timeoutMs: 5000 },
  operations: {
    search_lead: {
      key: 'search_lead', name: 'Search lead', description: null, method: 'GET', path: '/leads', query: { q: '{{inputs.term}}' }, headers: {}, body: null,
      inputs: [{ key: 'term', label: 'Term', type: 'string', required: true }], outputMapping: { id: '$.leads[0].id' }, outputSchema: null, successCondition: null, errorMessage: null, readOnly: true, idempotent: true,
    },
  },
};
const INFLOW = {
  // a csv source: a REST connection's `auth` kind is scrubbed to a placeholder by the exporter and refused by the apply (see the report)
  connection: { connector: 'csv', name: 'CRM leads', config: {} },
  sync: {
    key: 'crm_leads', name: 'CRM leads', table: 'vehicles', stream: 'file', params: {}, filters: null, trigger: 'manual', scheduleCron: null, upsertKey: 'plate',
    mode: 'full', cursorField: null, onDelete: 'keep', enabled: true,
  },
  mapping: { mapping: [{ source: '$.plate', column: 'plate' }, { source: '$.seats', column: 'seats' }] },
};
const WEBHOOK_INFLOW = {
  connection: { connector: 'webhook', name: 'Telematics hook', config: {} },
  sync: { key: 'telematics', name: 'Telematics', table: 'vehicles', stream: 'payload', params: {}, filters: null, trigger: 'webhook', scheduleCron: null, upsertKey: 'plate', mode: 'incremental', cursorField: null, onDelete: 'keep', enabled: true },
  mapping: { mapping: [{ source: '$.plate', column: 'plate' }] },
};

const withIntegrations = (m: PackageModel, extra: (d: PackageModel) => void = () => undefined): PackageModel => {
  const d = base(m);
  d.connectors.crm = clone(CONNECTOR) as never;
  d.inflows.crm_leads = clone(INFLOW) as never;
  extra(d);
  return d;
};

const deployments = (ws: string) => adminSql<{ id: string; result: string | null; verify: unknown }>(`select id, result, verify from public.config_deployments where workspace_id = $1 order by started_at, id`, [ws]);
const audit = (ws: string, action: string) => adminSql<{ actor_id: string; data: Record<string, unknown> }>(`select actor_id, data from public.audit_log where workspace_id = $1 and action = $2 order by created_at`, [ws, action]);
const count = async (sqlText: string, ws: string): Promise<number> => Number((await adminSql<{ n: string }>(`select count(*)::text n from ${sqlText}`, [ws]))[0]!.n);
const integrationRows = async (ws: string) => ({
  connectors: await count('public.connectors where workspace_id = $1', ws),
  operations: await count('public.connector_operations where workspace_id = $1', ws),
  connections: await count('public.inflow_connections where workspace_id = $1', ws),
  syncs: await count('public.inflow_syncs where workspace_id = $1', ws),
  secretNames: await count('public.config_secret_names where workspace_id = $1', ws),
  deployments: await count('public.config_deployments where workspace_id = $1', ws),
});
const setSecret = (ws: string, name: string, value: string) => as('alice').put(`/v1/workspaces/${ws}/config/secrets/${name}`).send({ value }).expect(200);
const postKey = (ws: string, key: string, model: PackageModel, opts: ApplyOptions) => http().post(`/test-config-apply-integrations/ws/${ws}`).set({ authorization: `Bearer ${key}` }).send({ model, opts });
const nothing = { connectors: 0, operations: 0, connections: 0, syncs: 0 };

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

describe('[platform] config apply: connectors, operations and inflows', () => {
  let w: W;
  let desired: PackageModel;

  beforeAll(async () => {
    w = await newWs();
    desired = withIntegrations(await w.current());
  });

  test('round trip: an empty workspace gets the connector, its operation and the inflow, and the export equals the package', async () => {
    const dep = await w.go(desired);
    expect(dep.result).toBe('applied');
    expect(files(await w.current())).toEqual(files(desired));
    expect(await integrationRows(w.id)).toMatchObject({ connectors: 1, operations: 1, connections: 1, syncs: 1 });
    const [s] = await adminSql<{ key: string | null; webhook_secret_hash: string | null }>(`select key, webhook_secret_hash from public.inflow_syncs where workspace_id = $1`, [w.id]);
    expect(s).toMatchObject({ key: 'crm_leads', webhook_secret_hash: null });
  });

  test('applying the same package again writes nothing', async () => {
    const before = await integrationRows(w.id);
    const rows = await adminSql(`select to_jsonb(s) r from public.inflow_syncs s where workspace_id = $1 order by id`, [w.id]);
    const ops = await adminSql(`select to_jsonb(o) r from public.connector_operations o where workspace_id = $1 order by id`, [w.id]);
    const connectors = await adminSql(`select to_jsonb(c) r from public.connectors c where workspace_id = $1 order by id`, [w.id]);
    const connections = await adminSql(`select to_jsonb(c) r from public.inflow_connections c where workspace_id = $1 order by id`, [w.id]);
    const audited = () => adminSql<{ n: string }>(`select count(*)::text n from public.audit_log where workspace_id = $1 and action not in ('config.apply', 'config.deploy')`, [w.id]).then((r) => r[0]!.n);
    const auditBefore = await audited();
    const dep = await w.go(desired);
    expect(dep.result).toBe('applied');
    expect(await integrationRows(w.id)).toEqual({ ...before, deployments: before.deployments + 1 });
    expect(await adminSql(`select to_jsonb(s) r from public.inflow_syncs s where workspace_id = $1 order by id`, [w.id])).toEqual(rows);
    expect(await adminSql(`select to_jsonb(o) r from public.connector_operations o where workspace_id = $1 order by id`, [w.id])).toEqual(ops);
    expect(await adminSql(`select to_jsonb(c) r from public.connectors c where workspace_id = $1 order by id`, [w.id])).toEqual(connectors);
    expect(await adminSql(`select to_jsonb(c) r from public.inflow_connections c where workspace_id = $1 order by id`, [w.id])).toEqual(connections);
    expect(await audited()).toBe(auditBefore);
    expect((await audit(w.id, 'config.apply')).at(-1)!.data).toMatchObject({ added: 0, changed: 0, removed: 0, renamed: 0 });
  });

  test('a changed connector, operation, connection and sync are patched in place (same rows)', async () => {
    const ids = await adminSql<{ id: string }>(`select id from public.connectors where workspace_id = $1`, [w.id]);
    const d = clone(await w.current());
    d.connectors.crm!.connector.timeoutMs = 7000;
    d.connectors.crm!.operations.search_lead!.path = '/leads/search';
    d.inflows.crm_leads!.connection.name = 'CRM leads feed';
    d.inflows.crm_leads!.sync.onDelete = 'mark';
    d.inflows.crm_leads!.mapping.mapping = [{ source: '$.plate', column: 'plate' }];
    expect((await w.go(d)).result).toBe('applied');
    expect(files(await w.current())).toEqual(files(d));
    expect(await adminSql<{ id: string }>(`select id from public.connectors where workspace_id = $1`, [w.id])).toEqual(ids);
    expect(await integrationRows(w.id)).toMatchObject({ connectors: 1, operations: 1, connections: 1, syncs: 1 });
  });

  test('a webhook sync is made with no secret: its secret hash is null, a delivery is refused 401, and the url is only in the in-memory list', async () => {
    const d = clone(await w.current());
    d.inflows.telematics = clone(WEBHOOK_INFLOW) as never;
    let listed: readonly unknown[] = [];
    svc.setTestHook(async (e) => void (e.point === 'after_appliers' && (listed = [...e.webhooks])));
    expect((await w.go(d)).result).toBe('applied');
    const [s] = await adminSql<{ id: string; webhook_secret_hash: string | null }>(`select id, webhook_secret_hash from public.inflow_syncs where workspace_id = $1 and key = 'telematics'`, [w.id]);
    expect(s!.webhook_secret_hash).toBeNull();
    expect(files(await w.current())).toEqual(files(d));
    const r = await http().post(`/v1/inflow/webhooks/${s!.id}`).set('content-type', 'application/json').set('x-wb-secret', 'fictional-guess-0000').send('{"plate":"KA01AB1234"}');
    expect({ status: r.status, code: r.body?.code }).toEqual({ status: 401, code: 'invalid_signature' });
    expect(listed).toEqual([expect.objectContaining({ kind: 'inflow', key: 'telematics', status: 'new', secretSet: false, url: expect.stringContaining(s!.id) })]);
    const stored = JSON.stringify([await deployments(w.id), await adminSql(`select action, data from public.audit_log where workspace_id = $1`, [w.id])]);
    expect(stored).not.toContain(s!.id.concat('/'));
    expect(stored).not.toContain(`/v1/inflow/webhooks/${s!.id}`);
  });

  test('a keyless sync made in the builder is adopted by the apply (its key is stored, no second sync)', async () => {
    const own = await newWs();
    expect((await own.go(withIntegrations(await own.current()))).result).toBe('applied');
    await adminSql(`update public.inflow_syncs set key = null where workspace_id = $1`, [own.id]);
    const exported = await own.current();
    expect(Object.keys(exported.inflows)).toHaveLength(1);
    const d = clone(exported);
    const [k] = Object.keys(d.inflows);
    d.inflows[k!]!.sync.enabled = false;
    expect((await own.go(d)).result).toBe('applied');
    expect(await count('public.inflow_syncs where workspace_id = $1', own.id)).toBe(1);
    expect((await adminSql<{ enabled: boolean; key: string }>(`select enabled, key from public.inflow_syncs where workspace_id = $1`, [own.id]))[0]).toMatchObject({ enabled: false, key: k });
  });
});

describe('[platform] [security] config apply: integrations, failure and retry', () => {
  let w: W;
  beforeAll(async () => {
    w = await newWs();
  });

  test('a failure injected after the last applier leaves no connector, operation, connection or sync (no link either: see the secret-link tests)', async () => {
    const d = withIntegrations(await w.current());
    const before = await w.hash();
    svc.setTestHook(async (e) => {
      if (e.point === 'after_appliers') throw Object.assign(new Error('injected failure'), { code: '23505' });
    });
    await expect(w.go(d)).rejects.toMatchObject({ code: 'internal' });
    expect(await w.hash()).toBe(before);
    expect(await integrationRows(w.id)).toMatchObject({ ...nothing });
  });

  test('a failure injected after links were made takes the links and the new rows with it, and leaves the named secret and the own secret alone', async () => {
    const own = await newWs();
    await setSecret(own.id, 'CRM_TOKEN', 'fictional-value-4401');
    const names = () => adminSql(`select to_jsonb(n) r from public.config_secret_names n where workspace_id = $1 order by name`, [own.id]);
    const namesBefore = await names();
    const secretsBefore = await count('private.secrets where workspace_id = $1', own.id);
    expect(namesBefore).toHaveLength(1);
    const d = withIntegrations(await own.current(), (m) => {
      m.connectors.crm!.connector.secret = { secret: 'CRM_TOKEN' };
      m.inflows.crm_leads!.connection.secret = { secret: 'CRM_TOKEN' };
    });
    svc.setTestHook(async (e) => {
      if (e.point === 'after_appliers') throw Object.assign(new Error('injected failure'), { code: '23505' });
    });
    await expect(own.go(d)).rejects.toMatchObject({ code: 'internal' });
    svc.setTestHook(null);
    expect(await integrationRows(own.id)).toMatchObject({ ...nothing });
    expect(await names()).toEqual(namesBefore);
    expect(await count('private.secrets where workspace_id = $1', own.id)).toBe(secretsBefore);
    expect(await audit(own.id, 'config.secret.linked')).toEqual([]);
    // the own secret of an existing connector survives a failed change of a field that does not touch it
    expect((await own.go(withIntegrations(await own.current()))).result).toBe('applied');
    const id = (await adminSql<{ id: string }>(`select id from public.connectors where workspace_id = $1`, [own.id]))[0]!.id;
    await as('alice').put(`/v1/connectors/${id}/secret`).send({ secret: 'own-secret-value-3322' }).expect(204);
    const held = () => adminSql<{ held: boolean; secret_name: string | null; timeout_ms: number }>(`select secret_id is not null held, secret_name, timeout_ms from public.connectors where workspace_id = $1`, [own.id]);
    expect(await held()).toEqual([{ held: true, secret_name: null, timeout_ms: 5000 }]);
    const t = clone(await own.current());
    t.connectors.crm!.connector.timeoutMs = 9000;
    svc.setTestHook(async (e) => {
      if (e.point === 'after_appliers') throw Object.assign(new Error('injected failure'), { code: '23505' });
    });
    await expect(own.go(t)).rejects.toMatchObject({ code: 'internal' });
    svc.setTestHook(null);
    expect(await held()).toEqual([{ held: true, secret_name: null, timeout_ms: 5000 }]);
    // and applied (no failure) the same change keeps the own secret too: the fallback name the export gave it is not a link to make
    expect((await own.go(t)).result).toBe('applied');
    expect(await held()).toEqual([{ held: true, secret_name: null, timeout_ms: 9000 }]);
    expect(await audit(own.id, 'config.secret.linked')).toEqual([]);
  });

  test('a forced lock timeout retries the whole apply: one copy of each, post-commit work once', async () => {
    const d = withIntegrations(await w.current());
    const calls: string[][] = [];
    let attempts = 0;
    svc.setTestHook(async (e) => {
      if (e.point === 'after_appliers' && ++attempts === 1) throw Object.assign(new Error('lock timeout'), { code: '55P03', severity: 'ERROR' });
      if (e.point === 'post_commit') calls.push(e.names);
    });
    expect((await w.go(d)).result).toBe('applied');
    expect(attempts).toBe(2);
    expect(await integrationRows(w.id)).toMatchObject({ connectors: 1, operations: 1, connections: 1, syncs: 1 });
    expect(calls).toHaveLength(1);
    const clean = await newWs();
    const clean1: string[][] = [];
    svc.setTestHook(async (e) => void (e.point === 'post_commit' && clean1.push(e.names)));
    await clean.go(withIntegrations(await clean.current()));
    expect(calls[0]).toEqual(clean1[0]);
  });
});

describe('[platform] [security] config apply: secret links', () => {
  const VALUE = 'canary-crm-secret-5521';
  let w: W;
  beforeAll(async () => {
    w = await newWs();
    expect((await w.go(withIntegrations(await w.current()))).result).toBe('applied');
    await setSecret(w.id, 'CRM_TOKEN', VALUE);
  });
  const linked = async () => (await adminSql<{ secret_name: string | null; held: boolean }>(`select secret_name, secret_id is not null held from public.connectors where workspace_id = $1 and key = 'crm'`, [w.id]))[0]!;

  test('a {secret: NAME} link is applied for a session; the value is never read, and the export carries the name', async () => {
    const d = clone(await w.current());
    d.connectors.crm!.connector.secret = { secret: 'CRM_TOKEN' };
    expect((await w.go(d)).result).toBe('applied');
    expect(await linked()).toEqual({ secret_name: 'CRM_TOKEN', held: true });
    expect((await w.current()).connectors.crm!.connector.secret).toEqual({ secret: 'CRM_TOKEN' });
    const [entry] = await audit(w.id, 'config.secret.linked');
    expect(entry!.data).toMatchObject({ name: 'CRM_TOKEN', via: 'config_apply' });
    expect(JSON.stringify(await audit(w.id, 'config.secret.linked'))).not.toContain(VALUE);
  });

  test('an inflow connection link is applied too, and a second apply writes nothing', async () => {
    const d = clone(await w.current());
    d.inflows.crm_leads!.connection.secret = { secret: 'CRM_TOKEN' };
    expect((await w.go(d)).result).toBe('applied');
    expect((await adminSql<{ secret_name: string | null }>(`select secret_name from public.inflow_connections where workspace_id = $1`, [w.id]))[0]!.secret_name).toBe('CRM_TOKEN');
    const links = (await audit(w.id, 'config.secret.linked')).length;
    expect((await w.go(d)).result).toBe('applied');
    expect((await audit(w.id, 'config.secret.linked')).length).toBe(links);
  });

  test('a key never applies a credential-bearing change: refused as granting, nothing written', async () => {
    const own = await newWs();
    expect((await own.go(withIntegrations(await own.current()))).result).toBe('applied');
    await setSecret(own.id, 'CRM_TOKEN', VALUE);
    const k = (await as('alice').post(`/v1/workspaces/${own.id}/api-keys`).send({ name: `k-${++seq}`, scopes: ['config:apply' satisfies Scope] })).body as { key: string };
    const d = clone(await own.current());
    d.connectors.crm!.connector.secret = { secret: 'CRM_TOKEN' };
    const before = await own.hash();
    const r = await postKey(own.id, k.key, d, { planHash: before, approvedBy: SEED.users.bob, deployment: { environment: 'local' } });
    expect({ status: r.status, reason: r.body?.details?.reason, changes: r.body?.details?.changes }).toEqual({ status: 403, reason: 'principal_cannot_grant', changes: ['connector:crm'] });
    expect(JSON.stringify(r.body)).not.toContain(VALUE);
    expect((await adminSql<{ secret_name: string | null }>(`select secret_name from public.connectors where workspace_id = $1`, [own.id]))[0]!.secret_name).toBeNull();
    // ... while a key applies a change with no credential in it
    const plain = clone(await own.current());
    plain.connectors.crm!.connector.timeoutMs = 9000;
    const ok = await postKey(own.id, k.key, plain, { planHash: await own.hash(), approvedBy: SEED.users.bob, deployment: { environment: 'local' } });
    expect({ status: ok.status, result: ok.body?.result }).toEqual({ status: 200, result: 'applied' });
  });

  test('a link over a secret the connector holds of its own is refused, with a code, and nothing is written', async () => {
    const own = await newWs();
    expect((await own.go(withIntegrations(await own.current()))).result).toBe('applied');
    await setSecret(own.id, 'CRM_TOKEN', VALUE);
    const id = (await adminSql<{ id: string }>(`select id from public.connectors where workspace_id = $1`, [own.id]))[0]!.id;
    await as('alice').put(`/v1/connectors/${id}/secret`).send({ secret: 'own-secret-value-7788' }).expect(204);
    const d = clone(await own.current());
    expect(d.connectors.crm!.connector.secret).toEqual({ secret: 'CRM_SECRET' });
    d.connectors.crm!.connector.secret = { secret: 'CRM_TOKEN' };
    const before = await integrationRows(own.id);
    const err = (await own.go(d).then(() => null, (e: unknown) => e)) as { code: string; details: { reason: string }; message: string };
    expect(err).toMatchObject({ code: 'conflict', details: { reason: 'secret_would_replace_own', objects: ['connector:crm'] } });
    expect(JSON.stringify(err)).not.toContain('own-secret-value-7788');
    expect(await integrationRows(own.id)).toEqual(before);
    expect((await adminSql<{ held: boolean; secret_name: string | null }>(`select secret_id is not null held, secret_name from public.connectors where workspace_id = $1`, [own.id]))[0]).toEqual({ held: true, secret_name: null });
  });

  test('a link to a secret that is not set in the workspace is refused before the transaction: the name only, nothing written', async () => {
    const own = await newWs();
    const d = withIntegrations(await own.current());
    d.connectors.crm!.connector.secret = { secret: 'NOT_SET_HERE' };
    d.inflows.crm_leads!.connection.secret = { secret: 'ALSO_NOT_SET' };
    const before = await integrationRows(own.id);
    const err = (await own.go(d).then(() => null, (e: unknown) => e)) as { code: string; details: { reason: string; names: string[] } };
    expect(err).toMatchObject({ code: 'invalid_definition', details: { reason: 'secret_missing', names: ['ALSO_NOT_SET', 'NOT_SET_HERE'] } });
    expect(await integrationRows(own.id)).toEqual(before);
    expect(await deployments(own.id)).toEqual([]);
  });

  test('[security] a literal credential in a connector or an inflow is refused with the path and the code, never the value', async () => {
    const own = await newWs();
    const literal = 'canary-literal-token-7f3e9a2b11';
    for (const put of [
      (d: PackageModel) => void (d.connectors.crm!.connector.authConfig = { token: literal }),
      (d: PackageModel) => void (d.connectors.crm!.connector.defaultHeaders = { Authorization: `Bearer ${literal}` }),
      (d: PackageModel) => void (d.inflows.crm_leads!.connection.config = { baseUrl: 'https://crm.example.test/v1', apiKey: literal }),
    ]) {
      const d = withIntegrations(await own.current(), put);
      const before = await integrationRows(own.id);
      const err = (await own.go(d).then(() => null, (e: unknown) => e)) as { code: string; details: { reason: string } };
      expect(err).toMatchObject({ code: 'invalid_config', details: { reason: 'literal_secret' } });
      expect(JSON.stringify(err)).not.toContain(literal);
      expect(await integrationRows(own.id)).toEqual(before);
    }
    expect(await adminSql(`select 1 from private.secrets where workspace_id = $1`, [own.id])).toEqual([]);
  });
});

describe('[platform] [security] config apply: rights per kind and refusals', () => {
  let w: W;
  beforeAll(async () => {
    w = await newWs();
    await adminSql(`insert into public.workspace_roles (workspace_id, key, name, permissions) values ($1, 'wsmgr', 'Workspace manager', array['manage_workspace'])`, [w.id]);
    await adminSql(`update public.workspace_members set role_keys = array['wsmgr'] where workspace_id = $1 and user_id = $2`, [w.id, SEED.users.carol]);
    expect((await w.go(base(await w.current()))).result).toBe('applied');
  });

  test('a person with manage_workspace but without manage_integrations or manage_inflow is refused, nothing written', async () => {
    const conn = base(await w.current());
    conn.connectors.crm = clone(CONNECTOR) as never;
    const before = await integrationRows(w.id);
    expect(await w.go(conn, { approvedBy: SEED.users.bob }, 'carol').then(() => null, (e: unknown) => e)).toMatchObject({ code: 'missing_permission', details: { permission: 'manage_integrations' } });
    const flow = await w.current();
    flow.inflows.crm_leads = clone(INFLOW) as never;
    expect(await w.go(flow, { approvedBy: SEED.users.bob }, 'carol').then(() => null, (e: unknown) => e)).toMatchObject({ code: 'missing_permission', details: { permission: 'manage_inflow' } });
    expect(await integrationRows(w.id)).toEqual(before);
  });

  test('a key acts as its creator: a creator without manage_integrations or manage_inflow is refused, nothing written', async () => {
    const own = await newWs();
    await adminSql(`insert into public.workspace_roles (workspace_id, key, name, permissions) values ($1, 'wsmgr', 'Workspace manager', array['manage_workspace'])`, [own.id]);
    expect((await own.go(base(await own.current()))).result).toBe('applied');
    const k = (await as('alice').post(`/v1/workspaces/${own.id}/api-keys`).send({ name: `k-${++seq}`, scopes: ['config:apply' satisfies Scope] })).body as { key: string };
    await adminSql(`update public.workspace_members set role = 'member', role_keys = array['wsmgr'] where workspace_id = $1 and user_id = $2`, [own.id, SEED.users.alice]);
    const conn = base(await own.current());
    conn.connectors.crm = clone(CONNECTOR) as never;
    const flow = base(await own.current());
    flow.inflows.crm_leads = clone(INFLOW) as never;
    const before = await integrationRows(own.id);
    for (const [model, permission] of [[conn, 'manage_integrations'], [flow, 'manage_inflow']] as const) {
      const hash = hashModel(renderPackage(await own.current()));
      const r = await http().post(`/test-config-apply-integrations/ws/${own.id}`).set({ authorization: `Bearer ${k.key}` }).send({ model, opts: { planHash: hash, approvedBy: SEED.users.bob, deployment: { environment: 'local' } } });
      expect({ status: r.status, code: r.body?.code, permission: r.body?.details?.permission }).toEqual({ status: 403, code: 'missing_permission', permission });
    }
    expect(await integrationRows(own.id)).toEqual(before);
  });

  test.each([
    ['a connector removal', (d: PackageModel) => void delete d.connectors.crm, 'integration_removal_unsupported', 'connector:crm'],
    ['an inflow removal', (d: PackageModel) => void delete d.inflows.crm_leads, 'integration_removal_unsupported', 'inflow:crm_leads'],
    ['an operation removal', (d: PackageModel) => void delete d.connectors.crm!.operations.search_lead, 'operation_removal_unsupported', 'connector:crm'],
    ['a dropped secret link', (d: PackageModel) => void delete d.connectors.crm!.connector.secret, 'secret_unlink_unsupported', 'connector:crm'],
  ])('%s is refused by code before anything is written', async (_name, edit, reason, id) => {
    const own = await newWs();
    await setSecret(own.id, 'CRM_TOKEN', 'canary-value-1');
    const first = withIntegrations(await own.current(), (d) => void (d.connectors.crm!.connector.secret = { secret: 'CRM_TOKEN' }));
    expect((await own.go(first)).result).toBe('applied');
    const d = clone(await own.current());
    edit(d);
    const before = await integrationRows(own.id);
    const err = (await own.go(d).then(() => null, (e: unknown) => e)) as { code: string; details: { reason: string; changes: { id: string; reason: string }[] } };
    expect(err).toMatchObject({ code: 'invalid_definition', details: { reason: 'unsupported_change', changes: [{ id, reason }] } });
    expect(await integrationRows(own.id)).toEqual(before);
  });

  test('a connector rename (renames.yaml) is refused connector_rename; the format cannot name an inflow rename, so a renamed inflow is a removal', async () => {
    const own = await newWs();
    expect((await own.go(withIntegrations(await own.current()))).result).toBe('applied');
    const before = await integrationRows(own.id);
    const d = clone(await own.current());
    d.connectors.crm_two = { ...d.connectors.crm!, connector: { ...d.connectors.crm!.connector, key: 'crm_two' } } as never;
    delete d.connectors.crm;
    d.renames = [{ kind: 'connector', from: 'crm', to: 'crm_two' }];
    const err = (await own.go(d).then(() => null, (e: unknown) => e)) as { code: string; details: { reason: string; changes: unknown[] } };
    expect(err).toMatchObject({ code: 'invalid_definition', details: { reason: 'unsupported_change', changes: [{ id: 'connector:crm_two', reason: 'connector_rename' }] } });
    expect(await integrationRows(own.id)).toEqual(before);
    // an inflow under a new key is a removal of the old one (and an add of the new one): refused by the removal code
    const f = clone(await own.current());
    f.inflows.crm_leads_two = { ...f.inflows.crm_leads!, sync: { ...f.inflows.crm_leads!.sync, key: 'crm_leads_two' } } as never;
    delete f.inflows.crm_leads;
    const err2 = (await own.go(f).then(() => null, (e: unknown) => e)) as { code: string; details: { changes: { id: string; reason: string }[] } };
    expect(err2).toMatchObject({ code: 'invalid_definition', details: { reason: 'unsupported_change' } });
    expect(err2.details.changes).toEqual(expect.arrayContaining([{ id: 'inflow:crm_leads', reason: 'integration_removal_unsupported' }]));
    expect(await integrationRows(own.id)).toEqual(before);
  });
});

describe('[platform] [security] config apply: integrations leak canary', () => {
  test('no secret value, header, record value or personal value reaches an error, a deployment row, an audit entry or a log line', async () => {
    const VALUE = 'canary-9931-sk_live_never_log';
    const PERSONAL = 'rider.canary@example.test';
    const logs: string[] = [];
    const keep = (...args: unknown[]) => void logs.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    const spies = (['log', 'error', 'warn', 'debug', 'verbose', 'fatal'] as const).map((m) => jest.spyOn(Logger.prototype, m).mockImplementation(keep as never));
    const con = (['log', 'error', 'warn', 'info', 'debug'] as const).map((m) => jest.spyOn(console, m).mockImplementation(keep as never));
    const own = await newWs();
    const errors: unknown[] = [];
    try {
      await setSecret(own.id, 'CRM_TOKEN', VALUE);
      const d = withIntegrations(await own.current(), (m) => {
        m.connectors.crm!.connector.secret = { secret: 'CRM_TOKEN' };
        m.inflows.crm_leads!.connection.secret = { secret: 'CRM_TOKEN' };
        m.inflows.crm_leads!.sync.filters = { '==': [{ var: 'owner' }, PERSONAL] } as never;
      });
      // the first apply carries a personal value in a filter: the export's own rule refuses it (it could not be exported back), and nothing is left written
      const first = await own.go(d).then((r) => r, (e: unknown) => e);
      errors.push(first);
      expect(first).toMatchObject({ message: expect.stringContaining('personal value that cannot be left out') });
      expect(await integrationRows(own.id)).toMatchObject({ ...nothing });
      errors.push(await own.go(withIntegrations(await own.current(), (m) => void (m.connectors.crm!.connector.secret = { secret: 'MISSING_ONE' }))).then((r) => r, (e: unknown) => e));
      svc.setTestHook(async (e) => {
        if (e.point === 'after_appliers') throw new Error(`upstream said: ${VALUE}`);
      });
      const again = withIntegrations(await own.current());
      again.connectors.crm!.connector.timeoutMs = 8000;
      errors.push(await own.go(again).then((r) => r, (e: unknown) => e));
    } finally {
      [...spies, ...con].forEach((s) => s.mockRestore());
    }
    const stored = JSON.stringify([
      errors,
      await deployments(own.id),
      await adminSql(`select action, data from public.audit_log where workspace_id = $1`, [own.id]),
    ]);
    for (const secret of [VALUE, 'Bearer ']) expect(stored).not.toContain(secret);
    expect(stored).not.toContain(PERSONAL);
    expect(logs.join('\n')).not.toContain(VALUE);
    expect(logs.join('\n')).not.toContain(PERSONAL);
  });
});

type Refusal = { code: string; details: { reason: string; [k: string]: unknown } };
const refusal = (p: Promise<unknown>): Promise<Refusal> => p.then(() => { throw new Error('expected a refusal'); }, (e: unknown) => e as Refusal);
const apiKey = async (ws: string): Promise<string> => ((await as('alice').post(`/v1/workspaces/${ws}/api-keys`).send({ name: `k-${++seq}`, scopes: ['config:apply' satisfies Scope] })).body as { key: string }).key;
const CSV_TWO = {
  connection: { connector: 'csv', name: 'Second feed', config: {} },
  sync: { key: 'crm_leads_two', name: 'Second feed', table: 'vehicles', stream: 'file', params: {}, filters: null, trigger: 'manual', scheduleCron: null, upsertKey: 'plate', mode: 'full', cursorField: null, onDelete: 'keep', enabled: true },
  mapping: { mapping: [{ source: '$.plate', column: 'plate' }] },
};

describe('[platform] [security] config apply: the approval requirement of a CSV sync', () => {
  /** A workspace where carol holds manage_workspace + manage_inflow + manage_integrations but is a plain member (not owner or admin). */
  async function setup(): Promise<W> {
    const own = await newWs();
    await adminSql(`insert into public.workspace_roles (workspace_id, key, name, permissions) values ($1, 'flowmgr', 'Flow manager', array['manage_workspace','manage_inflow','manage_integrations'])`, [own.id]);
    await adminSql(`update public.workspace_members set role_keys = array['flowmgr'] where workspace_id = $1 and user_id = $2`, [own.id, SEED.users.carol]);
    const d = withIntegrations(await own.current(), (m) => void (m.inflows.crm_leads!.sync.requireApproval = true));
    expect((await own.go(d)).result).toBe('applied');
    return own;
  }
  const flag = (ws: string) => adminSql<{ require_approval: boolean }>(`select require_approval from public.inflow_syncs where workspace_id = $1 order by key`, [ws]);

  test('clearing requireApproval through apply: a session user who is not owner or admin is refused, nothing written; the owner is applied', async () => {
    const own = await setup();
    expect(await flag(own.id)).toEqual([{ require_approval: true }]);
    const d = clone(await own.current());
    delete d.inflows.crm_leads!.sync.requireApproval;
    const before = await integrationRows(own.id);
    const err = await refusal(own.go(d, {}, 'carol'));
    expect(err).toMatchObject({ code: 'forbidden', details: { field: 'requireApproval' } });
    expect(await flag(own.id)).toEqual([{ require_approval: true }]);
    expect(await integrationRows(own.id)).toEqual({ ...before, deployments: expect.any(Number) });
    expect((await own.go(d, {}, 'alice')).result).toBe('applied');
    expect(await flag(own.id)).toEqual([{ require_approval: false }]);
  });

  test('clearing requireApproval through apply by a key: the creator who is not owner or admin is refused, nothing written', async () => {
    const own = await setup();
    const k = await apiKey(own.id);
    await adminSql(`update public.workspace_members set role = 'member', role_keys = array['flowmgr'] where workspace_id = $1 and user_id = $2`, [own.id, SEED.users.alice]);
    const d = clone(await own.current());
    delete d.inflows.crm_leads!.sync.requireApproval;
    const r = await postKey(own.id, k, d, { planHash: await own.hash(), approvedBy: SEED.users.bob, deployment: { environment: 'local' } });
    expect({ status: r.status, code: r.body?.code, field: r.body?.details?.field }).toEqual({ status: 403, code: 'forbidden', field: 'requireApproval' });
    expect(await flag(own.id)).toEqual([{ require_approval: true }]);
  });

  test('clearing requireApproval through apply by a key whose creator is the owner is applied (the key transaction sees the creator membership)', async () => {
    const own = await setup();
    const k = await apiKey(own.id);
    const d = clone(await own.current());
    delete d.inflows.crm_leads!.sync.requireApproval;
    const r = await postKey(own.id, k, d, { planHash: await own.hash(), approvedBy: SEED.users.bob, deployment: { environment: 'local' } });
    // a key's transaction carries no user: if the membership row is not visible there, the clear fails closed even for an owner's key; either way it is stated here
    const cleared = (await flag(own.id))[0]!.require_approval === false;
    expect({ status: r.status, cleared }).toEqual({ status: 200, cleared: true });
      });

  test('creating a CSV sync with no approval beside a flagged one: a non-owner/admin session is refused, the owner is applied', async () => {
    const own = await setup();
    const d = clone(await own.current());
    d.inflows.crm_leads_two = clone(CSV_TWO) as never;
    const before = await integrationRows(own.id);
    const err = await refusal(own.go(d, {}, 'carol'));
    expect(err).toMatchObject({ code: 'forbidden', details: { field: 'requireApproval' } });
    expect((await integrationRows(own.id)).syncs).toBe(before.syncs);
    expect((await own.go(d, {}, 'alice')).result).toBe('applied');
    expect(await flag(own.id)).toEqual([{ require_approval: true }, { require_approval: false }]);
  });

  test('flagging a sync while an unflagged CSV sync is on the table is refused (unflagged_twin), nothing written', async () => {
    const own = await newWs();
    const d = withIntegrations(await own.current(), (m) => void (m.inflows.crm_leads_two = clone(CSV_TWO) as never));
    expect((await own.go(d)).result).toBe('applied');
    const f = clone(await own.current());
    f.inflows.crm_leads!.sync.requireApproval = true;
    const err = await refusal(own.go(f));
    expect(err.details).toMatchObject({ reason: 'unflagged_twin' });
    expect(await flag(own.id)).toEqual([{ require_approval: false }, { require_approval: false }]);
  });
});

describe('[platform] [security] config apply: shared connections, relinks and refusals', () => {
  test('a connection shared by two syncs: a change through one inflow is refused (inflow_connection_shared), nothing written; an unchanged apply changes no connection row', async () => {
    const own = await newWs();
    const d = withIntegrations(await own.current(), (m) => void (m.inflows.crm_leads_two = clone(CSV_TWO) as never));
    expect((await own.go(d)).result).toBe('applied');
    // two syncs made in the builder on one connection
    await adminSql(`update public.inflow_syncs set connection_id = (select connection_id from public.inflow_syncs where workspace_id = $1 and key = 'crm_leads') where workspace_id = $1 and key = 'crm_leads_two'`, [own.id]);
    await adminSql(`delete from public.inflow_connections where workspace_id = $1 and key = 'crm_leads_two'`, [own.id]);
    const shared = await own.current();
    expect(shared.inflows.crm_leads!.connection).toEqual(shared.inflows.crm_leads_two!.connection);
    const connRows = () => adminSql(`select to_jsonb(c) r from public.inflow_connections c where workspace_id = $1 order by id`, [own.id]);
    expect((await own.go(shared)).result).toBe('applied');
    const unchanged = await connRows();
    expect((await own.go(shared)).result).toBe('applied');
    expect(await connRows()).toEqual(unchanged);
    const rows = () => adminSql(`select to_jsonb(c) r from public.inflow_connections c where workspace_id = $1 order by id`, [own.id]);
    const before = await rows();
    expect(before).toHaveLength(1);
    const edit = clone(shared);
    edit.inflows.crm_leads!.connection.name = 'Renamed feed';
    const err = await refusal(own.go(edit));
    expect(err).toMatchObject({ code: 'invalid_definition', details: { reason: 'inflow_connection_shared', inflows: ['crm_leads', 'crm_leads_two'] } });
    expect(await rows()).toEqual(before);
    // the sync fields of one of them still apply (the connection is not touched)
    const ok = clone(shared);
    ok.inflows.crm_leads!.sync.onDelete = 'mark';
    expect((await own.go(ok)).result).toBe('applied');
  });

  test('a baseUrl change of a connector linked to a named secret clears the link and re-links the same name; the secret is untouched and nothing leaks', async () => {
    const own = await newWs();
    const VALUE = 'canary-relink-value-6612';
    await setSecret(own.id, 'CRM_TOKEN', VALUE);
    expect((await own.go(withIntegrations(await own.current(), (m) => void (m.connectors.crm!.connector.secret = { secret: 'CRM_TOKEN' })))).result).toBe('applied');
    const names = () => adminSql(`select to_jsonb(n) r from public.config_secret_names n where workspace_id = $1 order by name`, [own.id]);
    const link = async () => (await adminSql<{ secret_name: string | null; held: boolean }>(`select secret_name, secret_id is not null held from public.connectors where workspace_id = $1 and key = 'crm'`, [own.id]))[0]!;
    const namesBefore = await names();
    const links = (await audit(own.id, 'config.secret.linked')).length;
    for (const [i, edit] of [
      (m: PackageModel) => void (m.connectors.crm!.connector.baseUrl = 'https://crm-two.example.test/v1'),
      (m: PackageModel) => void ((m.connectors.crm!.connector.authType = 'api_key_header'), (m.connectors.crm!.connector.authConfig = { header: 'X-Crm-Key' })),
    ].entries()) {
      const d = clone(await own.current());
      edit(d);
      expect((await own.go(d)).result).toBe('applied');
      expect(await link()).toEqual({ secret_name: 'CRM_TOKEN', held: true });
      expect((await audit(own.id, 'connector.secret_cleared')).length).toBe(i + 1);
      expect((await audit(own.id, 'config.secret.linked')).length).toBe(links + i + 1);
      expect(await names()).toEqual(namesBefore);
    }
    expect((await audit(own.id, 'connector.secret_cleared')).map((e) => Object.keys(e.data).sort())).toEqual([['reason'], ['reason']]);
    expect(JSON.stringify([await audit(own.id, 'connector.secret_cleared'), await audit(own.id, 'config.secret.linked')])).not.toContain(VALUE);
  });

  test('an inflow connection change that is not an origin change keeps its link; a REST connection (auth placeholder) is refused whole as inflow_rest_auth_unsupported', async () => {
    const own = await newWs();
    await setSecret(own.id, 'CRM_TOKEN', 'canary-conn-value-1180');
    expect((await own.go(withIntegrations(await own.current(), (m) => void (m.inflows.crm_leads!.connection.secret = { secret: 'CRM_TOKEN' })))).result).toBe('applied');
    const d = clone(await own.current());
    d.inflows.crm_leads!.connection.name = 'Leads feed two';
    const links = (await audit(own.id, 'config.secret.linked')).length;
    expect((await own.go(d)).result).toBe('applied');
    expect((await adminSql<{ secret_name: string | null }>(`select secret_name from public.inflow_connections where workspace_id = $1`, [own.id]))[0]!.secret_name).toBe('CRM_TOKEN');
    expect((await audit(own.id, 'config.secret.linked')).length).toBe(links);
    // a REST connection: the export writes `auth: ${...}` and the apply refuses the package with its own code (known refusal), no value
    const rest = clone(await own.current());
    rest.inflows.crm_leads!.connection = { connector: 'rest', name: 'Leads REST', config: { baseUrl: 'https://crm.example.test/v1', auth: '${LEADS_CONN_AUTH}' }, secret: { secret: 'CRM_TOKEN' } } as never;
    const before = await integrationRows(own.id);
    const err = await refusal(own.go(rest));
    expect(err).toMatchObject({ code: 'invalid_config', details: { reason: 'inflow_rest_auth_unsupported', inflows: ['crm_leads'] } });
    expect(JSON.stringify(err)).not.toContain('LEADS_CONN_AUTH');
    expect(await integrationRows(own.id)).toEqual(before);
  });

  test('a change of a run-bound field of a sync with a queued or running run is refused (sync_running), nothing written', async () => {
    const own = await newWs();
    expect((await own.go(withIntegrations(await own.current()))).result).toBe('applied');
    const [sync] = await adminSql<{ id: string; table_id: string }>(`select id, table_id from public.inflow_syncs where workspace_id = $1`, [own.id]);
    await adminSql(`insert into public.inflow_runs (workspace_id, sync_id, status, trigger) values ($1, $2, 'running', 'manual')`, [own.id, sync!.id]);
    const d = clone(await own.current());
    d.inflows.crm_leads!.sync.onDelete = 'mark';
    const before = await integrationRows(own.id);
    const err = await refusal(own.go(d));
    expect(err).toMatchObject({ code: 'sync_running' });
    expect(await integrationRows(own.id)).toEqual({ ...before, deployments: expect.any(Number) });
    expect((await adminSql<{ on_delete: string }>(`select on_delete from public.inflow_syncs where workspace_id = $1`, [own.id]))[0]!.on_delete).toBe('keep');
    // a field a run does not read waits for nothing
    const ok = clone(await own.current());
    ok.inflows.crm_leads!.sync.enabled = false;
    expect((await own.go(ok)).result).toBe('applied');
  });

  test('an own secret exported under its fallback name: an origin or auth edit is refused secret_name_required (the object id only); other edits keep it', async () => {
    const own = await newWs();
    expect((await own.go(withIntegrations(await own.current()))).result).toBe('applied');
    const id = (await adminSql<{ id: string }>(`select id from public.connectors where workspace_id = $1`, [own.id]))[0]!.id;
    await as('alice').put(`/v1/connectors/${id}/secret`).send({ secret: 'own-secret-value-9910' }).expect(204);
    const d = clone(await own.current());
    expect(d.connectors.crm!.connector.secret).toEqual({ secret: 'CRM_SECRET' });
    d.connectors.crm!.connector.baseUrl = 'https://crm-two.example.test/v1';
    const before = await integrationRows(own.id);
    const err = await refusal(own.go(d));
    expect(err).toMatchObject({ code: 'conflict', details: { reason: 'secret_name_required', objects: ['connector:crm'] } });
    expect(JSON.stringify(err)).not.toContain('CRM_SECRET');
    expect(JSON.stringify(err)).not.toContain('own-secret-value-9910');
    expect(await integrationRows(own.id)).toEqual(before);
    expect((await adminSql<{ held: boolean; secret_name: string | null }>(`select secret_id is not null held, secret_name from public.connectors where workspace_id = $1`, [own.id]))[0]).toEqual({ held: true, secret_name: null });
  });

  test('a builder connection with no sync keeps its key: a new inflow under that key is refused (inflow_connection_key_taken), the key only', async () => {
    const own = await newWs();
    expect((await own.go(withIntegrations(await own.current()))).result).toBe('applied');
    await adminSql(`delete from public.inflow_syncs where workspace_id = $1`, [own.id]);
    expect(await count('public.inflow_connections where workspace_id = $1', own.id)).toBe(1);
    const d = clone(await own.current());
    d.inflows.crm_leads = clone(INFLOW) as never;
    const before = await integrationRows(own.id);
    const err = await refusal(own.go(d));
    expect(err).toMatchObject({ code: 'conflict', details: { reason: 'inflow_connection_key_taken', keys: ['crm_leads'] } });
    expect(await integrationRows(own.id)).toEqual(before);
  });

  test('a connector holding a secret whose stored base URL cannot be read is refused (connector_base_url_unparsable), the link is not dropped silently', async () => {
    const own = await newWs();
    await setSecret(own.id, 'CRM_TOKEN', 'canary-unparsable-4471');
    expect((await own.go(withIntegrations(await own.current(), (m) => void (m.connectors.crm!.connector.secret = { secret: 'CRM_TOKEN' })))).result).toBe('applied');
    const stored = await adminSql(`update public.connectors set base_url = 'https://crm.example.test:99999/v1' where workspace_id = $1 returning base_url`, [own.id]).then((r) => r, () => null);
    expect(stored).not.toBeNull();
    const d = clone(await own.current());
    d.connectors.crm!.connector.timeoutMs = 9000;
    const err = await refusal(own.go(d));
    expect(err).toMatchObject({ code: 'conflict', details: { reason: 'connector_base_url_unparsable', objects: ['connector:crm'] } });
    expect((await adminSql<{ secret_name: string | null; held: boolean }>(`select secret_name, secret_id is not null held from public.connectors where workspace_id = $1`, [own.id]))[0]).toEqual({ secret_name: 'CRM_TOKEN', held: true });
  });
});

describe('[platform] [security] config apply: pack connectors, hidden syncs and key refusals', () => {
  /** A connector made by Payments (a pack): the connector service refuses to change it, so does the apply. */
  async function withPack(): Promise<W> {
    const own = await newWs();
    await setSecret(own.id, 'CRM_TOKEN', 'canary-pack-value-3301');
    expect((await own.go(withIntegrations(await own.current()))).result).toBe('applied');
    const id = (await adminSql<{ id: string }>(`select id from public.connectors where workspace_id = $1 and key = 'crm'`, [own.id]))[0]!.id;
    await adminSql(`insert into public.payment_connectors (workspace_id, connector_id, provider, environment, config) values ($1, $2, 'razorpay', 'sandbox', '{"keyId":"rzp_test_Fict000001"}')`, [own.id, id]);
    return own;
  }
  const packState = (ws: string) => adminSql(`select to_jsonb(c) r from public.connectors c where workspace_id = $1`, [ws]);

  test('a secret-only change on a pack connector is refused (connector_managed_by_payments) for a person, nothing written; an unchanged one passes', async () => {
    const own = await withPack();
    const d = clone(await own.current());
    d.connectors.crm!.connector.secret = { secret: 'CRM_TOKEN' };
    const before = await integrationRows(own.id);
    const rows = await packState(own.id);
    const links = (await audit(own.id, 'config.secret.linked')).length;
    const err = await refusal(own.go(d));
    expect(err).toMatchObject({ code: 'conflict', details: { reason: 'connector_managed_by_payments', connectors: ['crm'] } });
    expect(JSON.stringify(err)).not.toContain('CRM_TOKEN');
    expect(await integrationRows(own.id)).toEqual(before);
    expect(await packState(own.id)).toEqual(rows);
    expect((await audit(own.id, 'config.secret.linked')).length).toBe(links);
    // the pack connector as exported, unchanged, does not make an apply fail or look changed; another change in the package applies
    const same = clone(await own.current());
    same.inflows.crm_leads!.sync.onDelete = 'mark';
    expect((await own.go(same)).result).toBe('applied');
    expect(await packState(own.id)).toEqual(rows);
    expect((await audit(own.id, 'config.apply')).at(-1)!.data).toMatchObject({ added: 0, changed: 1, removed: 0 });
  });

  test('a change on a pack connector (a patch of any field) is refused for a person too', async () => {
    const own = await withPack();
    const d = clone(await own.current());
    d.connectors.crm!.connector.timeoutMs = 9000;
    const rows = await packState(own.id);
    expect(await refusal(own.go(d))).toMatchObject({ code: 'conflict', details: { reason: 'connector_managed_by_payments', connectors: ['crm'] } });
    expect(await packState(own.id)).toEqual(rows);
  });

  test('a key with a change on a pack connector (secret link, or a patch) is refused, nothing written', async () => {
    const own = await withPack();
    const k = await apiKey(own.id);
    const rows = await packState(own.id);
    const before = await integrationRows(own.id);
    const link = clone(await own.current());
    link.connectors.crm!.connector.secret = { secret: 'CRM_TOKEN' };
    const patch = clone(await own.current());
    patch.connectors.crm!.connector.timeoutMs = 9000;
    const a = await postKey(own.id, k, link, { planHash: await own.hash(), approvedBy: SEED.users.bob, deployment: { environment: 'local' } });
    const b = await postKey(own.id, k, patch, { planHash: await own.hash(), approvedBy: SEED.users.bob, deployment: { environment: 'local' } });
    expect([a.status, b.status]).toEqual([403, 409]);
    expect(a.body?.details?.reason).toBe('principal_cannot_grant');
    expect(b.body?.details?.reason).toBe('connector_managed_by_payments');
    expect(await packState(own.id)).toEqual(rows);
    expect(await integrationRows(own.id)).toEqual(before);
  });

  test('a sync left out of the export (its table is archived) still counts as sharing the connection: a connection change is refused, the number only', async () => {
    const own = await newWs();
    const d = withIntegrations(await own.current(), (m) => {
      m.tables.drivers = { table: { ...clone(m.tables.vehicles!.table), key: 'drivers', name: 'Drivers', singularName: 'Driver', recordPrefix: 'DRV', position: 1 }, access: { grants: [], columns: [] }, views: {} } as never;
      m.inflows.crm_leads_two = { ...clone(CSV_TWO), sync: { ...clone(CSV_TWO).sync, table: 'drivers' } } as never;
    });
    expect((await own.go(d)).result).toBe('applied');
    await adminSql(`update public.inflow_syncs set connection_id = (select connection_id from public.inflow_syncs where workspace_id = $1 and key = 'crm_leads') where workspace_id = $1 and key = 'crm_leads_two'`, [own.id]);
    await adminSql(`delete from public.inflow_connections where workspace_id = $1 and key = 'crm_leads_two'`, [own.id]);
    await adminSql(`update public.data_tables set archived_at = now() where workspace_id = $1 and key = 'drivers'`, [own.id]);
    const cur = await own.current();
    expect(Object.keys(cur.inflows)).toEqual(['crm_leads']);
    const edit = clone(cur);
    edit.inflows.crm_leads!.connection.name = 'Renamed feed';
    const rows = () => adminSql(`select to_jsonb(c) r from public.inflow_connections c where workspace_id = $1 order by id`, [own.id]);
    const before = await rows();
    expect(await refusal(own.go(edit))).toMatchObject({ code: 'invalid_definition', details: { reason: 'inflow_connection_shared', inflows: ['crm_leads'], hiddenSyncs: 1 } });
    expect(await rows()).toEqual(before);
    // the sync fields still apply
    const ok = clone(cur);
    ok.inflows.crm_leads!.sync.onDelete = 'mark';
    expect((await own.go(ok)).result).toBe('applied');
  });

  test('a key adding an inflow whose connection links a secret is refused (principal_cannot_grant), nothing written', async () => {
    const own = await newWs();
    expect((await own.go(base(await own.current()))).result).toBe('applied');
    await setSecret(own.id, 'CRM_TOKEN', 'canary-key-inflow-8812');
    const k = await apiKey(own.id);
    const d = clone(await own.current());
    d.inflows.crm_leads = { ...clone(INFLOW), connection: { ...clone(INFLOW).connection, secret: { secret: 'CRM_TOKEN' } } } as never;
    const before = await integrationRows(own.id);
    const r = await postKey(own.id, k, d, { planHash: await own.hash(), approvedBy: SEED.users.bob, deployment: { environment: 'local' } });
    expect({ status: r.status, reason: r.body?.details?.reason, changes: r.body?.details?.changes }).toEqual({ status: 403, reason: 'principal_cannot_grant', changes: ['inflow:crm_leads'] });
    expect(await integrationRows(own.id)).toEqual(before);
  });

  test('a key changing the baseUrl of a connector linked to a secret is refused (principal_cannot_grant: the change clears the link), nothing written', async () => {
    const own = await newWs();
    await setSecret(own.id, 'CRM_TOKEN', 'canary-key-baseurl-5530');
    expect((await own.go(withIntegrations(await own.current(), (m) => void (m.connectors.crm!.connector.secret = { secret: 'CRM_TOKEN' })))).result).toBe('applied');
    const k = await apiKey(own.id);
    const d = clone(await own.current());
    d.connectors.crm!.connector.baseUrl = 'https://crm-two.example.test/v1';
    const rows = await packState(own.id);
    const r = await postKey(own.id, k, d, { planHash: await own.hash(), approvedBy: SEED.users.bob, deployment: { environment: 'local' } });
    expect({ status: r.status, reason: r.body?.details?.reason, changes: r.body?.details?.changes }).toEqual({ status: 403, reason: 'principal_cannot_grant', changes: ['connector:crm'] });
    expect(await packState(own.id)).toEqual(rows);
  });
});

describe('[platform] config apply: a schedule-trigger inflow sync and the schedule gate', () => {
  const QA = { deployment: { environment: 'qa', commit: 'c0ffee3' } };
  const PROD = { deployment: { environment: 'production', commit: 'c0ffee3' } };
  /**
   * The package a workspace holds with its feed a scheduled one. Neither connector that can run on a schedule can be made by an apply yet (a REST connection is refused
   * `inflow_rest_auth_unsupported`; a Sheets spreadsheet id is a literal in a credential field of the connection file), so the feed is made as a CSV one by the apply and
   * turned into a Sheets feed on a schedule in the rows, as a builder would have it; the package is then what the export says of it.
   */
  const feed = async (qa: boolean): Promise<{ w: W; d: () => Promise<PackageModel> }> => {
    const w = await newWs();
    expect((await w.go(withIntegrations(await w.current()), PROD)).result).toBe('applied');
    await adminSql(`update public.inflow_connections set connector_key = 'google_sheets', config = '{}'::jsonb where workspace_id = $1`, [w.id]);
    await adminSql(`update public.inflow_syncs set stream = 'rows', trigger = 'schedule', schedule_cron = '0 6 * * *', next_run_at = now() + interval '1 hour', enabled = true where workspace_id = $1`, [w.id]);
    const d = async (): Promise<PackageModel> => {
      const m = clone(await w.current());
      if (qa) m.environments.qa = { key: 'qa', server: 'https://qa.example.test', workspace: 'qa-ws', lock: 'open', schedules: [] } as never;
      return m;
    };
    return { w, d };
  };
  const syncState = async (ws: string) => (await adminSql<{ enabled: boolean; scheduled: boolean; trigger: string }>(`select enabled, (next_run_at is not null) scheduled, trigger from public.inflow_syncs where workspace_id = $1`, [ws]))[0];
  const runStatuses = async (ws: string) => (await adminSql<{ status: string }>(`select status from public.inflow_runs where workspace_id = $1 order by status`, [ws])).map((r) => r.status);

  test('production leaves a running schedule sync as it is (nothing paused, nothing written)', async () => {
    const { w, d } = await feed(false);
    const before = await integrationRows(w.id);
    const r = await w.go(await d(), PROD);
    expect({ result: r.result, warnings: r.warnings }).toEqual({ result: 'applied', warnings: [] });
    expect(await syncState(w.id)).toEqual({ enabled: true, scheduled: true, trigger: 'schedule' });
    expect(await integrationRows(w.id)).toEqual({ ...before, deployments: expect.any(Number) });
  });

  test('QA pauses a running schedule sync with a run in flight: the run is not cancelled, the apply is not refused (sync_running), a second apply writes nothing, and production runs it again', async () => {
    const { w, d } = await feed(true);
    const [sync] = await adminSql<{ id: string }>(`select id from public.inflow_syncs where workspace_id = $1`, [w.id]);
    await adminSql(`insert into public.inflow_runs (workspace_id, sync_id, status, trigger) values ($1, $2, 'running', 'schedule')`, [w.id, sync!.id]);
    const file = await d();
    const r = await w.go(clone(file), QA);
    expect({ result: r.result, warnings: r.warnings }).toEqual({ result: 'applied', warnings: [{ code: 'schedule_paused', key: 'inflow:crm_leads' }] });
    // the sync is paused and unscheduled; the runs that were in flight are as they were
    expect(await syncState(w.id)).toEqual({ enabled: false, scheduled: false, trigger: 'schedule' });
    expect(await runStatuses(w.id)).toEqual(['running']);
    // a second apply: still paused, still told so, and nothing is written (the paused sync is what the gate makes of the file)
    const before = await integrationRows(w.id);
    const again = await w.go(clone(file), QA);
    expect({ result: again.result, warnings: again.warnings }).toEqual({ result: 'applied', warnings: [{ code: 'schedule_paused', key: 'inflow:crm_leads' }] });
    expect(await integrationRows(w.id)).toEqual({ ...before, deployments: expect.any(Number) });
    expect(await syncState(w.id)).toEqual({ enabled: false, scheduled: false, trigger: 'schedule' });
    expect(await runStatuses(w.id)).toEqual(['running']);
    // production applies the same file as enabled: the schedule runs again
    const m = await d();
    m.inflows.crm_leads!.sync.enabled = true;
    const prod = await w.go(m, PROD);
    expect({ result: prod.result, warnings: prod.warnings }).toEqual({ result: 'applied', warnings: [] });
    expect(await syncState(w.id)).toEqual({ enabled: true, scheduled: true, trigger: 'schedule' });
    expect(await runStatuses(w.id)).toEqual(['running']);
  });
});

describe('[platform] config apply: a switched-off connector (SP-CB-02b)', () => {
  const offOf = (m: PackageModel, enabled: boolean | undefined): PackageModel => {
    const d = clone(m);
    const c = d.connectors.crm!.connector as { enabled?: boolean };
    if (enabled === undefined) delete c.enabled;
    else c.enabled = enabled;
    return d;
  };
  const stateOf = async (ws: string) => (await adminSql<{ enabled: boolean }>(`select enabled from public.connectors where workspace_id = $1 and key = 'crm'`, [ws]))[0]!.enabled;

  test('round trip: a connector made switched off arrives switched off, and export -> apply -> export is identical', async () => {
    const w = await newWs();
    const d = offOf(withIntegrations(await w.current()), false);
    expect((await w.go(d)).result).toBe('applied');
    expect(await stateOf(w.id)).toBe(false);
    expect((await audit(w.id, 'connector.created')).at(-1)!.data).toMatchObject({ enabled: false });
    const first = files(await w.current());
    expect(first).toEqual(files(d));
    expect(first['connectors/crm/connector.yaml']).toContain('enabled: false');
    expect((await w.go(await w.current())).result).toBe('applied');
    expect(files(await w.current())).toEqual(first);
    expect(await stateOf(w.id)).toBe(false);
  });

  test('a changed flag is a plan change and is applied through the service: the audit names the toggle, the row id stays', async () => {
    const w = await newWs();
    expect((await w.go(withIntegrations(await w.current()))).result).toBe('applied');
    const [{ id }] = await adminSql<{ id: string }>(`select id from public.connectors where workspace_id = $1`, [w.id]);
    const before = await w.current();
    expect(files(before)['connectors/crm/connector.yaml']).not.toContain('enabled');
    const off = offOf(before, false);
    const plan = diffPackages(before, off, { appliedRenames: new Set() });
    expect(plan.filter((c) => c.kind === 'connector')).toEqual([expect.objectContaining({ key: 'crm', op: 'change', fields: [expect.objectContaining({ path: 'enabled' })] })]);
    expect((await w.go(off)).result).toBe('applied');
    expect(await stateOf(w.id)).toBe(false);
    expect(await audit(w.id, 'connector.disabled')).toHaveLength(1);
    expect((await adminSql<{ id: string }>(`select id from public.connectors where workspace_id = $1`, [w.id]))[0]!.id).toBe(id);
    // the file that says nothing means on: it switches the connector back on, and the plan shows it
    const on = offOf(before, undefined);
    expect((await w.go(on)).result).toBe('applied');
    expect(await stateOf(w.id)).toBe(true);
    expect(await audit(w.id, 'connector.enabled')).toHaveLength(1);
    expect(files(await w.current())).toEqual(files(on));
  });
});

describe('[platform] config apply: an oauth2 clientId that links to a named secret', () => {
  const oauthLinked = (d: PackageModel): PackageModel => {
    d.connectors.crm!.connector.authType = 'oauth2_client_credentials';
    d.connectors.crm!.connector.authConfig = { tokenUrl: 'https://auth.example.test/token', clientId: { secret: 'PAY_CLIENT_ID' } };
    return d;
  };

  test('a package with the link applies (the name is set) and the export keeps the link', async () => {
    const own = await newWs();
    await setSecret(own.id, 'PAY_CLIENT_ID', 'fictional-client-id-value');
    const d = oauthLinked(withIntegrations(await own.current()));
    expect((await own.go(d)).result).toBe('applied');
    expect((await adminSql<{ auth_config: unknown }>(`select auth_config from public.connectors where workspace_id = $1`, [own.id]))[0]!.auth_config).toEqual(d.connectors.crm!.connector.authConfig);
    // the export keeps the link (it scrubs the token URL to a placeholder, as for any url in an auth config)
    expect((await own.current()).connectors.crm!.connector.authConfig['clientId']).toEqual({ secret: 'PAY_CLIENT_ID' });
  });

  test('a link to a name that is not set is refused as secret_missing, the name only, nothing written', async () => {
    const own = await newWs();
    const d = oauthLinked(withIntegrations(await own.current()));
    const before = await integrationRows(own.id);
    const err = (await own.go(d).then(() => null, (e: unknown) => e)) as { code: string; details: { reason: string; names: string[] } };
    expect(err).toMatchObject({ code: 'invalid_definition', details: { reason: 'secret_missing', names: ['PAY_CLIENT_ID'] } });
    expect(JSON.stringify(err)).not.toContain('fictional');
    expect(await integrationRows(own.id)).toEqual(before);
  });
});

describe('[platform] [integrations] a clientId link applied by a config apply is resolved when the operation is run', () => {
  const tokenForms: URLSearchParams[] = [];
  const apiAuth: (string | undefined)[] = [];
  let server: Server;
  let base = '';
  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        if (req.url === '/token') {
          tokenForms.push(new URLSearchParams(body));
          res.writeHead(200, { 'content-type': 'application/json' }).end('{"access_token":"fictional-access-token","token_type":"bearer","expires_in":3600}');
        } else {
          apiAuth.push(req.headers.authorization);
          res.writeHead(200, { 'content-type': 'application/json' }).end('{"leads":[{"id":"L1"}]}');
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));
  beforeEach(() => {
    tokenForms.length = 0;
    apiAuth.length = 0;
  });

  const linkedModel = (m: PackageModel): PackageModel => {
    const d = withIntegrations(m);
    const c = d.connectors.crm!.connector as Record<string, unknown>;
    c.baseUrl = base;
    c.authType = 'oauth2_client_credentials';
    c.authConfig = { tokenUrl: `${base}/token`, clientId: { secret: 'PAY_CLIENT_ID' } };
    c.secret = { secret: 'PAY_CLIENT_SECRET' };
    return d;
  };
  const run = (ws: string) => as('alice').post('/v1/integrations/execute').send({ workspace_id: ws, operation: 'crm.search_lead', inputs: { term: 'x' }, test: true });

  test('apply a link, then run the operation: the token request carries the linked value as client_id, and it is not in the result', async () => {
    const own = await newWs();
    await setSecret(own.id, 'PAY_CLIENT_ID', 'fictional-client-id-value');
    await setSecret(own.id, 'PAY_CLIENT_SECRET', 'fictional-client-secret-value');
    expect((await own.go(linkedModel(await own.current()))).result).toBe('applied');
    const r = await run(own.id);
    expect(r.status).toBe(200);
    expect(tokenForms.map((f) => [f.get('client_id'), f.get('client_secret')])).toEqual([['fictional-client-id-value', 'fictional-client-secret-value']]);
    expect(apiAuth).toEqual(['Bearer fictional-access-token']);
    expect(JSON.stringify(r.body)).not.toContain('fictional-client-id-value');
  });

  test('a name set only in another workspace is not sent: the token request has no client_id from it', async () => {
    const mine = await newWs();
    const other = await newWs();
    await setSecret(other.id, 'PAY_CLIENT_ID', 'fictional-other-ws-value');
    await setSecret(mine.id, 'PAY_CLIENT_ID', 'fictional-client-id-value');
    await setSecret(mine.id, 'PAY_CLIENT_SECRET', 'fictional-client-secret-value');
    expect((await mine.go(linkedModel(await mine.current()))).result).toBe('applied');
    // the name is deleted from this workspace after the apply; the other workspace still holds one under the same name
    await adminSql(`delete from public.config_secret_names where workspace_id = $1 and name = 'PAY_CLIENT_ID'`, [mine.id]);
    await run(mine.id);
    expect(tokenForms.map((f) => f.get('client_id'))).not.toContain('fictional-other-ws-value');
    expect(JSON.stringify(tokenForms.map((f) => [...f.entries()]))).not.toContain('fictional-other-ws-value');
  });
});

