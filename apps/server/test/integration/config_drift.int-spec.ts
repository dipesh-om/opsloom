// Config as code Task 28: drift of a locked workspace (an edit made outside a deploy), the status route, and the hourly check that sets the gauge and the
// admin signal. Fictional data only; no value of any kind is read or reported, only object ids and counts.
import { hashModel, renderPackage, type PackageModel } from '@wb/config-format';
import { sql } from 'kysely';
import { StatusDTOSchema, SystemHealthDTOSchema } from '@wb/types';
import type { TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { ConfigApplyService } from '../../src/modules/config/apply/config-apply.service';
import { ConfigDriftService } from '../../src/modules/config/drift/config-drift';
import { ConfigExportService } from '../../src/modules/config/export/config-export.service';
import { SystemSchedulers } from '../../src/modules/jobs/system-schedulers';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

jest.setTimeout(240_000);

let t: TestApp;
let exporter: ConfigExportService;
let apply: ConfigApplyService;
let drift: ConfigDriftService;
let seq = 0;
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

const ctxOf = (id: string): TenantContext => ({ workspaceId: id, actor: { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} }, requestId: `req-drift-${++seq}` });

/** A workspace with a connector applied by a deploy, locked afterwards (lock mode itself is Task 27: the column is set directly). */
async function lockedWs(): Promise<string> {
  const id = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
  const ctx = ctxOf(id);
  const d: PackageModel = clone(await exporter.exportModel(ctx));
  d.connectors.crm = {
    connector: { key: 'crm', name: 'CRM', description: null, baseUrl: 'https://crm.example.test/v1', authType: 'bearer', authConfig: {}, defaultHeaders: { Accept: 'application/json' }, timeoutMs: 5000 },
    operations: {},
  } as never;
  await apply.applyModel(ctx, d, { planHash: hashModel(renderPackage(await exporter.exportModel(ctx))), approvedBy: SEED.users.bob, deployment: { environment: 'local', commit: 'c0ffee3' } });
  await adminSql(`update public.workspaces set config_mode = 'locked' where id = $1`, [id]);
  return id;
}

const inTx = <T>(id: string, fn: Parameters<DbService['withTenantRead']>[1]): Promise<T> => t.app.get(DbService).withTenantRead(ctxOf(id), fn, { primary: true }) as Promise<T>;

beforeAll(async () => {
  t = await createTestApp();
  exporter = t.app.get(ConfigExportService);
  apply = t.app.get(ConfigApplyService);
  drift = t.app.get(ConfigDriftService);
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
  await closeAdminSql();
});

describe('[platform] config drift', () => {
  test('no drift right after apply', async () => {
    const id = await lockedWs();
    expect(await inTx(id, (tx) => drift.computeDrift(tx, ctxOf(id)))).toEqual([]);
    const res = await as('alice').get(`/v1/workspaces/${id}/config/status`).expect(200);
    const s = StatusDTOSchema.parse(res.body);
    expect(s).toMatchObject({ mode: 'locked', unlockedUntil: null, drift: [] });
    expect(s.lastDeployment).toMatchObject({ environment: 'local', commit: 'c0ffee3' });
  });

  test('an edit during unlock shows one drift item for that object', async () => {
    const id = await lockedWs();
    await adminSql(`update public.connectors set name = 'CRM (edited by hand)' where workspace_id = $1 and key = 'crm'`, [id]);
    const items = await inTx<{ objectId: string; appliedHash: string; currentHash: string }[]>(id, (tx) => drift.computeDrift(tx, ctxOf(id)));
    expect(items.map((i) => i.objectId)).toEqual(['connector:crm']);
    expect(items[0]!.appliedHash).not.toBe(items[0]!.currentHash);
    const s = StatusDTOSchema.parse((await as('alice').get(`/v1/workspaces/${id}/config/status`).expect(200)).body);
    expect(s.drift.map((i) => i.objectId)).toEqual(['connector:crm']);
    // no value of the edit leaves the server
    expect(JSON.stringify(s)).not.toContain('edited by hand');
  });

  test('an open workspace and a workspace with no deployment are not checked', async () => {
    const id = await lockedWs();
    await adminSql(`update public.connectors set name = 'CRM (edited by hand)' where workspace_id = $1 and key = 'crm'`, [id]);
    await adminSql(`update public.workspaces set config_mode = 'open' where id = $1`, [id]);
    expect(StatusDTOSchema.parse((await as('alice').get(`/v1/workspaces/${id}/config/status`).expect(200)).body)).toMatchObject({ mode: 'open', drift: [] });
    const fresh = (await makeWorkspace('alice', {})).id;
    await adminSql(`update public.workspaces set config_mode = 'locked' where id = $1`, [fresh]);
    expect(StatusDTOSchema.parse((await as('alice').get(`/v1/workspaces/${fresh}/config/status`).expect(200)).body)).toMatchObject({ mode: 'locked', lastDeployment: null, drift: [] });
  });

  test('a member without a config permission is refused', async () => {
    const id = await lockedWs();
    await as('carol').get(`/v1/workspaces/${id}/config/status`).expect(403);
  });

  test('the hourly scheduler sets the gauge and the admin signal', async () => {
    const id = await lockedWs();
    await adminSql(`update public.connectors set name = 'CRM (edited by hand)' where workspace_id = $1 and key = 'crm'`, [id]);
    await t.app.get(SystemSchedulers).runTick('wb_config_drift');
    const run = await adminSql<{ last_status: string }>(`select last_status from public.scheduler_runs where job = 'wb_config_drift'`);
    expect(run[0]?.last_status).toBe('ok');
    const stats = await t.app.get(DbService).withQueue('drift-test', async (tx) => (await sql<{ kind: string; n: string }>`select kind, n::text from private.platform_scrape_stats()`.execute(tx)).rows);
    expect(Number(stats.find((r) => r.kind === 'config_drift')?.n)).toBeGreaterThanOrEqual(1);
    const h = SystemHealthDTOSchema.parse((await as('vera').get('/v1/platform/system/health')).body);
    expect(h.signals).toContainEqual(expect.objectContaining({ key: 'config_drift', severity: 'warning', link: '/workspaces' }));
    // reverting the edit clears the count on the next tick
    await adminSql(`update public.connectors set name = 'CRM' where workspace_id = $1 and key = 'crm'`, [id]);
    await t.app.get(SystemSchedulers).runTick('wb_config_drift');
    expect((await adminSql<{ n: number }>(`select config_drift_items n from public.workspaces where id = $1`, [id]))[0]!.n).toBe(0);
  });

  test('an object deleted during unlock is drift with no current hash', async () => {
    const id = await lockedWs();
    await adminSql(`delete from public.connectors where workspace_id = $1 and key = 'crm'`, [id]);
    const items = await inTx<{ objectId: string; currentHash: string | null }[]>(id, (tx) => drift.computeDrift(tx, ctxOf(id)));
    expect(items).toEqual([expect.objectContaining({ objectId: 'connector:crm', currentHash: null })]);
    expect(StatusDTOSchema.parse((await as('alice').get(`/v1/workspaces/${id}/config/status`).expect(200)).body).drift).toHaveLength(1);
  });

  test('the platform helpers refuse a tenant session and work for the queue', async () => {
    const id = await lockedWs();
    const db = t.app.get(DbService);
    for (const call of [sql`select * from private.config_drift_candidates(5)`, sql`select private.config_drift_record(${id}::uuid, 0, false)`, sql`select private.config_drift_clear_stale()`]) {
      await expect(db.withTenant(ctxOf(id), (tx) => call.execute(tx))).rejects.toMatchObject({ message: expect.stringContaining('platform_forbidden') });
      await expect(db.withQueue('drift-guard', (tx) => call.execute(tx))).resolves.toBeDefined();
    }
  });

  test('a check that cannot run is counted, and the other workspaces are still checked', async () => {
    const bad = await lockedWs();
    const good = await lockedWs();
    await adminSql(`update public.connectors set name = 'CRM (edited by hand)' where workspace_id = $1 and key = 'crm'`, [good]);
    const real = exporter.exportStateInTx.bind(exporter);
    const spy = jest.spyOn(exporter, 'exportStateInTx').mockImplementation((tx, ctx, rr) => (ctx.workspaceId === bad ? Promise.reject(new Error('export broke')) : real(tx, ctx, rr)));
    try {
      await expect(t.app.get(SystemSchedulers).runTick('wb_config_drift')).rejects.toThrow(/could not run/);
    } finally {
      spy.mockRestore();
    }
    const rows = await adminSql<{ id: string; items: number; failed: boolean; checked: boolean }>(`select id, config_drift_items items, config_drift_failed failed, config_drift_checked_at is not null checked from public.workspaces where id = any($1)`, [[bad, good]]);
    expect(rows.find((r) => r.id === bad)).toMatchObject({ items: 0, failed: true, checked: true });
    expect(rows.find((r) => r.id === good)).toMatchObject({ items: 1, failed: false, checked: true });
    expect((await adminSql<{ last_status: string }>(`select last_status from public.scheduler_runs where job = 'wb_config_drift'`))[0]?.last_status).toBe('error');
    const stats = await t.app.get(DbService).withQueue('drift-test', async (tx) => (await sql<{ kind: string; n: string }>`select kind, n::text from private.platform_scrape_stats()`.execute(tx)).rows);
    expect(Number(stats.find((r) => r.kind === 'config_drift')?.n)).toBeGreaterThanOrEqual(2);
    // the next healthy tick clears the failed state
    await t.app.get(SystemSchedulers).runTick('wb_config_drift');
    expect((await adminSql<{ failed: boolean }>(`select config_drift_failed failed from public.workspaces where id = $1`, [bad]))[0]!.failed).toBe(false);
  });
});
