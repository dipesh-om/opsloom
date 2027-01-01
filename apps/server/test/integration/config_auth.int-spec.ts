// Workspace configuration as code, task 8: the auth gate (`configGate`) and `GET /config/export`. Fictional data only.
// A route reachable by an API key must hold a masked-column canary (api-key-routes-canary.spec.ts): the export through a key never
// carries a masked column's value.
import { Controller, Get, Module, Param } from '@nestjs/common';
import { type ApiKeyScope as Scope } from '@wb/types';
import request from 'supertest';
import { tenantContext } from '../../src/modules/tenant/tenant.guard';
import { DbService } from '../../src/db/db.service';
import { ApiKeyScope } from '../../src/modules/api-keys/api-key.decorators';
import { configAuditEntry, configGate, configWriteContext, type ConfigNeed } from '../../src/modules/config/config-auth';
import { TenantWorkspace } from '../../src/modules/tenant/tenant.decorators';
import { writeAuditEntry } from '../../src/modules/workspace/audit.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, grantPermissionRole, makeForm, makeTable, makeWorkspace, setColumnLevel } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

/**
 * Test-only probes: each runs `configGate` for the `need` in its path and writes one audit entry as the gate's actor. The three routes
 * differ only in the scope the key guard demands, so a key can reach the gate with a scope that does NOT cover the need.
 */
@Controller('test-config-gate/ws/:ws')
class ProbeController {
  constructor(private readonly db: DbService) {}
  private run(need: ConfigNeed): Promise<unknown> {
    const ctx = tenantContext();
    return this.db.withTenant(ctx, async (tx) => {
      const actor = await configGate(tx, ctx, need);
      await writeAuditEntry(tx, configWriteContext(ctx, actor), configAuditEntry(actor, { action: 'config.probe', targetType: 'workspace', targetId: ctx.workspaceId, data: { need } }));
      return { actor, caller: ctx.actor.userId };
    });
  }
  @Get('r/:need')
  @ApiKeyScope('config:read')
  @TenantWorkspace()
  read(@Param('need') need: ConfigNeed): Promise<unknown> {
    return this.run(need);
  }
  @Get('p/:need')
  @ApiKeyScope('config:plan')
  @TenantWorkspace()
  plan(@Param('need') need: ConfigNeed): Promise<unknown> {
    return this.run(need);
  }
  @Get('a/:need')
  @ApiKeyScope('config:apply')
  @TenantWorkspace()
  apply(@Param('need') need: ConfigNeed): Promise<unknown> {
    return this.run(need);
  }
}
@Module({ controllers: [ProbeController] })
class ProbeModule {}

jest.setTimeout(120_000);

const MASKED_VALUE = 'masked-sample-7731';
let t: TestApp;
let ws: string;
const http = () => request(t.app.getHttpServer());
const exportUrl = () => `/v1/workspaces/${ws}/config/export`;
const bearer = (key: string) => ({ authorization: `Bearer ${key}` });

const mint = async (scopes: Scope[], inWs = ws): Promise<{ id: string; key: string }> => {
  const r = await as('alice').post(`/v1/workspaces/${inWs}/api-keys`).send({ name: `k-${Math.random().toString(36).slice(2, 8)}`, scopes });
  expect(r.status).toBe(201);
  return r.body as { id: string; key: string };
};
const probe = (route: 'r' | 'p' | 'a', need: ConfigNeed, key: string, inWs = ws) => http().get(`/test-config-gate/ws/${inWs}/${route}/${need}`).set(bearer(key));
const auditRows = (action: string) => adminSql<{ actor_id: string; data: Record<string, unknown> }>(`select actor_id, data from public.audit_log where workspace_id = $1 and action = $2 order by created_at`, [ws, action]);

beforeAll(async () => {
  t = await createTestApp({ imports: [ProbeModule] });
  ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member', dave: 'member' })).id;
  await grantPermissionRole(ws, 'carol', 'tabler', ['manage_tables']);
  await grantPermissionRole(ws, 'dave', 'reader', ['manage_integrations']);
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
  await closeAdminSql();
});

describe('[platform] [security] config export: sessions', () => {
  test('a session with manage_tables can export; without it, 403', async () => {
    const ok = await as('carol').get(exportUrl());
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ formatVersion: 1 });
    expect(Object.keys((ok.body as { files: Record<string, string> }).files).length).toBeGreaterThan(0);
    for (const who of ['bob', 'dave'] as const) {
      const denied = await as(who).get(exportUrl());
      expect(denied.status).toBe(403);
    }
    expect((await as('alice').get(exportUrl())).status).toBe(200);
  });

  test('the response writes an unpublished form as a draft-only stub and does not list it as omitted', async () => {
    const { formId } = await makeForm(ws);
    const [form] = await adminSql<{ key: string }>(`select key from public.forms where id = $1`, [formId]);
    const r = await as('alice').get(exportUrl());
    expect(r.status).toBe(200);
    const body = r.body as { files: Record<string, string>; omitted: { kind: string; key: string; reason: string }[] };
    expect(body.omitted).not.toContainEqual(expect.objectContaining({ key: form!.key }));
    expect(body.files[`forms/${form!.key}.yaml`]).toMatch(/^status: draft-only$/m);
  });

  test('a role holding only manage_workspace can export; a break-glass session is refused for plan and apply', async () => {
    const own = (await makeWorkspace('alice', { bob: 'member' })).id;
    await grantPermissionRole(own, 'bob', 'wsman', ['manage_workspace']);
    expect((await as('bob').get(`/v1/workspaces/${own}/config/export`)).status).toBe(200);
    const ctx = { workspaceId: ws, actor: { kind: 'user' as const, userId: SEED.users.alice, roles: [], attributes: {}, breakGlass: { grantId: 'g', expiresAt: '2099-01-01T00:00:00Z', includeHidden: false, includeHiddenState: 'none' as const } }, requestId: 'req-config-auth-bg' };
    const db = t.app.get(DbService);
    for (const need of ['plan', 'apply'] as const) {
      await expect(db.withTenant(ctx, (tx) => configGate(tx, ctx, need))).rejects.toMatchObject({ code: 'forbidden' });
    }
  });
});

describe('[platform] [security] config export: API keys', () => {
  test('a key with config:read can export; a rows:read key, and a plan or apply key alone, get 403', async () => {
    const good = await mint(['config:read']);
    const ok = await http().get(exportUrl()).set(bearer(good.key));
    expect(ok.status).toBe(200);
    expect((ok.body as { formatVersion: number }).formatVersion).toBe(1);
    for (const scopes of [['rows:read'], ['config:plan'], ['config:apply']] as Scope[][]) {
      const k = await mint(scopes);
      expect((await http().get(exportUrl()).set(bearer(k.key))).status).toBe(403);
    }
  });

  test('[access] a masked column value never leaves the export through a key', async () => {
    // a config-data table (its rows are exported): a row key, a plain text column and a masked TEXT column holding a value
    const tbl = await makeTable(ws, 'alice', 'tariffs', [colReq('text', { key: 'code' }), colReq('text', { key: 'label' }), colReq('text', { key: 'note' })]);
    await adminSql(`update public.data_tables set data_role = 'config', row_key_column_id = (select id from public.data_columns where table_id = $1 and key = 'code') where id = $1`, [tbl.id]);
    await setColumnLevel(ws, tbl.id, 'note', 'member', 'masked');
    expect((await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { code: 'gold', label: 'Gold', note: MASKED_VALUE } })).status).toBe(201);
    const k = await mint(['config:read']);
    const r = await http().get(exportUrl()).set(bearer(k.key));
    expect({ status: r.status, body: r.status === 200 ? null : r.body }).toEqual({ status: 200, body: null });
    const files = (r.body as { files: Record<string, string> }).files;
    // the rows are exported (so the canary can fail), the masked column's value is not
    expect(Object.values(files).join('\n')).toContain('Gold');
    expect(JSON.stringify(r.body)).not.toContain(MASKED_VALUE);
  });
});

describe('[platform] [security] configGate need levels and attribution', () => {
  test('user sessions: read and plan need manage_workspace or manage_tables; apply needs manage_workspace', async () => {
    const need = (who: 'alice' | 'bob' | 'carol', route: 'r' | 'p' | 'a', n: ConfigNeed) => as(who).get(`/test-config-gate/ws/${ws}/${route}/${n}`).then((r) => r.status);
    expect([await need('carol', 'r', 'read'), await need('carol', 'r', 'plan')]).toEqual([200, 200]);
    expect(await need('carol', 'r', 'apply')).toBe(403);
    expect([await need('alice', 'r', 'read'), await need('alice', 'r', 'plan'), await need('alice', 'r', 'apply')]).toEqual([200, 200, 200]);
    expect([await need('bob', 'r', 'read'), await need('bob', 'r', 'plan'), await need('bob', 'r', 'apply')]).toEqual([403, 403, 403]);
  });

  test('keys: each scope covers only its own need (a plan key cannot apply, an apply key cannot plan or read)', async () => {
    const read = await mint(['config:read']);
    const plan = await mint(['config:plan']);
    const apply = await mint(['config:apply']);
    expect([(await probe('r', 'read', read.key)).status, (await probe('r', 'plan', read.key)).status, (await probe('r', 'apply', read.key)).status]).toEqual([200, 403, 403]);
    expect([(await probe('p', 'plan', plan.key)).status, (await probe('p', 'read', plan.key)).status, (await probe('p', 'apply', plan.key)).status]).toEqual([200, 403, 403]);
    expect([(await probe('a', 'apply', apply.key)).status, (await probe('a', 'plan', apply.key)).status, (await probe('a', 'read', apply.key)).status]).toEqual([200, 403, 403]);
  });

  test('key actor writes are attributed to the key creator, with the api key id in audit', async () => {
    const apply = await mint(['config:apply']);
    const r = await probe('a', 'apply', apply.key);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ actor: { kind: 'key', userId: SEED.users.alice, apiKeyId: apply.id } });
    const rows = (await auditRows('config.probe')).filter((a) => a.data.apiKeyId === apply.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor_id: SEED.users.alice, data: { need: 'apply', apiKeyId: apply.id } });
    // never a system principal (there is none): a key acts as its creator
    await adminSql(`insert into public.migration_principals (workspace_id) values ($1) on conflict (workspace_id) do nothing`, [ws]);
    const [sys] = await adminSql<{ system_user_id: string }>(`select system_user_id from public.migration_principals where workspace_id = $1`, [ws]);
    expect(sys!.system_user_id).toBeTruthy();
    expect((r.body as { actor: { userId: string } }).actor.userId).not.toBe(sys!.system_user_id);
  });

  test('a session is attributed to the calling admin, with no key id', async () => {
    const own = await as('alice').get(`/test-config-gate/ws/${ws}/a/apply`);
    expect(own.status).toBe(200);
    const body = own.body as { actor: { kind: string; userId: string }; caller: string };
    expect(body.actor).toEqual({ kind: 'user', userId: body.caller });
    expect((await auditRows('config.probe')).some((a) => a.actor_id === body.caller && a.data.apiKeyId === undefined)).toBe(true);
  });
});

describe('[platform] [security] a key acts as its creator, who must still be able to', () => {
  // api_keys.created_by is immutable, so the creator's standing is what changes: each test has a workspace of its own, its keys made by alice
  const setAlice = (w: string, set: string) => adminSql(`update public.workspace_members set ${set} where workspace_id = $1 and user_id = $2`, [w, SEED.users.alice]);
  const refused = (r: { status: number; body: { code?: string; details?: { reason?: string } } }) => ({ status: r.status, code: r.body.code, reason: r.body.details?.reason });
  const gone = { status: 403, code: 'forbidden', reason: 'key_creator_unavailable' };

  test('a key whose creator is no longer a member is refused on every need, reads included, and nothing is written', async () => {
    const w = (await makeWorkspace('alice', { bob: 'admin' })).id;
    const k = await mint(['config:read', 'config:plan', 'config:apply'], w);
    await adminSql(`delete from public.workspace_members where workspace_id = $1 and user_id = $2`, [w, SEED.users.alice]);
    for (const [route, need] of [['r', 'read'], ['p', 'plan'], ['a', 'apply']] as const) expect(refused(await probe(route, need, k.key, w))).toEqual(gone);
    expect((await http().get(`/v1/workspaces/${w}/config/export`).set(bearer(k.key))).status).toBe(403);
    expect(await adminSql(`select 1 from public.audit_log where workspace_id = $1 and action = 'config.probe'`, [w])).toHaveLength(0);
  });

  test('a key whose creator is suspended is refused, and is served again when they return', async () => {
    const w = (await makeWorkspace('alice', { bob: 'admin' })).id;
    const k = await mint(['config:read', 'config:apply'], w);
    await setAlice(w, `status = 'suspended'`);
    expect(refused(await probe('r', 'read', k.key, w))).toEqual(gone);
    expect(refused(await probe('a', 'apply', k.key, w))).toEqual(gone);
    await setAlice(w, `status = 'active'`);
    expect((await probe('r', 'read', k.key, w)).status).toBe(200);
  });

  test('a creator who is a plain member now: the key is refused on every need, as a session would be', async () => {
    const w = (await makeWorkspace('alice', { bob: 'admin' })).id;
    const k = await mint(['config:read', 'config:plan', 'config:apply'], w);
    expect([(await probe('r', 'read', k.key, w)).status, (await probe('p', 'plan', k.key, w)).status, (await probe('a', 'apply', k.key, w)).status]).toEqual([200, 200, 200]);
    await setAlice(w, `role = 'member'`);
    for (const [route, need] of [['r', 'read'], ['p', 'plan'], ['a', 'apply']] as const) expect(refused(await probe(route, need, k.key, w))).toEqual(gone);
    await setAlice(w, `role = 'owner'`);
    expect((await probe('a', 'apply', k.key, w)).status).toBe(200);
  });

  test('a creator holding manage_tables only: the key reads and plans but cannot apply (the session rule)', async () => {
    const w = (await makeWorkspace('alice', { bob: 'admin' })).id;
    const k = await mint(['config:read', 'config:plan', 'config:apply'], w);
    await grantPermissionRole(w, 'alice', 'tabler', ['manage_tables']);
    await setAlice(w, `role = 'member'`);
    expect([(await probe('r', 'read', k.key, w)).status, (await probe('p', 'plan', k.key, w)).status]).toEqual([200, 200]);
    expect(refused(await probe('a', 'apply', k.key, w))).toEqual(gone);
  });

  test('a write context keeps the key id and names the creator', () => {
    const ctx = { workspaceId: ws, actor: { kind: 'system' as const, userId: null, roles: [], attributes: {}, apiKeyId: 'key-1' }, requestId: 'req-config-auth-wc' };
    const w = configWriteContext(ctx, { kind: 'key', userId: 'creator-1', apiKeyId: 'key-1' });
    expect(w.actor).toMatchObject({ userId: 'creator-1', apiKeyId: 'key-1', roles: [], attributes: {} });
    expect(configAuditEntry({ kind: 'key', userId: 'creator-1', apiKeyId: 'key-1' }, { action: 'config.probe', targetType: 'workspace', targetId: ws, data: { need: 'read' } }).data).toEqual({ need: 'read', apiKeyId: 'key-1' });
  });
});
