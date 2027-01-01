// Workspace configuration as code, task 27: lock mode and the break-glass unlock. Fictional data only.
// A locked workspace refuses every configuration write that does not come through apply (`config_locked`); operational data is unaffected.
import type { Transaction } from 'kysely';
import { runWithRequestContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import type { DB } from '../../src/db/schema.generated';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflowFixture } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';
import { approve, call, deploy, fixtureFiles, makePlan, mintKey, planBody, newPlanWs, url, type PlanWs } from '../support/config-plan';

jest.setTimeout(300_000);

let t: TestApp;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
  await closeAdminSql();
});

const lock = (w: PlanWs, mode: 'open' | 'locked', who: 'alice' | 'bob' = 'alice') => call(t, who, 'post', url(w, 'lock')).send(mode === 'open' ? { mode, reason: 'fictional reopen' } : { mode });
const unlock = (w: PlanWs, body: Record<string, unknown>, who: 'alice' | 'bob' = 'alice') => call(t, who, 'post', url(w, 'unlock')).send(body);
const addColumn = (tableId: string, key: string) => as('alice').post(`/v1/tables/${tableId}/columns`).send(colReq('text', { key }));
const reason = (r: { body?: { details?: { reason?: string } } }) => r.body?.details?.reason;

describe('[platform] [security] config lock mode', () => {
  test('a locked workspace refuses a configuration write but still takes row writes', async () => {
    const w = await newPlanWs();
    const tbl = await makeTable(w.id, 'alice', 'fines', [colReq('text', { key: 'note' })]);
    expect((await addColumn(tbl.id, 'before_lock')).status).toBe(201);
    expect((await lock(w, 'locked')).status).toBe(200);
    const r = await addColumn(tbl.id, 'after_lock');
    expect({ status: r.status, reason: reason(r) }).toEqual({ status: 403, reason: 'config_locked' });
    expect((await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { note: 'fictional' } })).status).toBe(201);
    expect((await as('alice').patch(`/v1/tables/${tbl.id}`).send({ name: 'Renamed' })).status).toBe(403);
    // an open workspace edits as before
    expect((await lock(w, 'open')).status).toBe(200);
    expect((await addColumn(tbl.id, 'after_open')).status).toBe(201);
  });

  test('lock and unlock are for the owner, with a session', async () => {
    const w = await newPlanWs();
    expect((await lock(w, 'locked', 'bob')).status).toBe(403);
    expect((await adminSql(`select config_mode from public.workspaces where id = $1`, [w.id]))[0].config_mode).toBe('open');
    expect((await lock(w, 'locked')).status).toBe(200);
    expect((await unlock(w, { minutes: 5, reason: 'urgent fictional fix' }, 'bob')).status).toBe(403);
    const key = await mintKey(w, ['config:apply', 'config:plan', 'config:read']);
    for (const p of ['lock', 'unlock']) expect((await call(t, { key: key.key }, 'post', url(w, p)).send({ mode: 'open', minutes: 5, reason: 'key attempt' })).status).toBe(403);
    expect((await adminSql(`select config_mode from public.workspaces where id = $1`, [w.id]))[0].config_mode).toBe('locked');
  });

  test('unlock for 5 minutes allows edits, audits the reason and notifies the owners', async () => {
    const w = await newPlanWs();
    const tbl = await makeTable(w.id, 'alice', 'fines', [colReq('text', { key: 'note' })]);
    expect((await lock(w, 'locked')).status).toBe(200);
    expect((await addColumn(tbl.id, 'x1')).status).toBe(403);
    const u = await unlock(w, { minutes: 5, reason: 'fictional hotfix for the fines table' });
    expect(u.status).toBe(200);
    expect(u.body).toMatchObject({ mode: 'locked' });
    expect(new Date(u.body.unlockedUntil as string).getTime()).toBeGreaterThan(Date.now() + 4 * 60_000);
    expect((await addColumn(tbl.id, 'x2')).status).toBe(201);
    const audit = await adminSql(`select data from public.audit_log where workspace_id = $1 and action = 'config.unlock'`, [w.id]);
    expect(audit.length).toBe(1);
    expect(JSON.stringify(audit[0].data)).toContain('fictional hotfix');
    // the owner and the admins are told, not only the one who unlocked
    const notes = await adminSql<{ user_id: string }>(`select user_id from public.notifications where workspace_id = $1 and kind = 'platform_access'`, [w.id]);
    expect(notes.map((n) => n.user_id).sort()).toEqual([SEED.users.alice, SEED.users.bob, SEED.users.carol].sort());
    // the window ends: edits are refused again
    await adminSql(`update public.workspaces set config_unlocked_until = now() - interval '1 minute' where id = $1`, [w.id]);
    const late = await addColumn(tbl.id, 'x3');
    expect({ status: late.status, reason: reason(late) }).toEqual({ status: 403, reason: 'config_locked' });
  });

  test('unlock is refused on an open workspace and out of range', async () => {
    const w = await newPlanWs();
    const open = await unlock(w, { minutes: 5, reason: 'not needed' });
    expect({ status: open.status, reason: reason(open) }).toEqual({ status: 409, reason: 'not_locked' });
    expect((await lock(w, 'locked')).status).toBe(200);
    for (const minutes of [0, 241, 1.5]) expect((await unlock(w, { minutes, reason: 'out of range' })).status).toBe(422);
    expect((await unlock(w, { minutes: 5, reason: '' })).status).toBe(422);
  });

  test('locking again ends an unlock window', async () => {
    const w = await newPlanWs();
    expect((await lock(w, 'locked')).status).toBe(200);
    expect((await unlock(w, { minutes: 30, reason: 'fictional short window' })).status).toBe(200);
    expect((await lock(w, 'locked')).status).toBe(200);
    expect((await adminSql(`select config_unlocked_until from public.workspaces where id = $1`, [w.id]))[0].config_unlocked_until).toBeNull();
  });

  test('a locked workspace refuses writes across the configuration routes (the interceptor runs before the body is read)', async () => {
    const w = await newPlanWs();
    const tbl = await makeTable(w.id, 'alice', 'fines', [colReq('text', { key: 'note' })]);
    const wf = await makeWorkflowFixture(w.id, { status: 'draft', transitions: [{ key: 'go', allowedRoles: ['owner'] }] });
    expect((await lock(w, 'locked')).status).toBe(200);
    const routes: [string, string][] = [
      ['post', `/v1/workflows/${wf.id}/samples/from-dry-run`],
      ['post', `/v1/workspaces/${w.id}/event-types`],
      ['put', `/v1/workspaces/${w.id}/roles/fictional_role`],
      ['put', `/v1/workspaces/${w.id}/attributes/fictional_attr`],
      ['patch', `/v1/workspaces/${w.id}`],
      ['post', `/v1/workspaces/${w.id}/workflows`],
      ['post', `/v1/workspaces/${w.id}/forms`],
      ['post', `/v1/workspaces/${w.id}/functions`],
      ['post', `/v1/workspaces/${w.id}/rules`],
      ['post', `/v1/workspaces/${w.id}/reports`],
      ['put', `/v1/tables/${tbl.id}/access/member`],
      ['post', `/v1/tables/${tbl.id}/views`],
      ['put', `/v1/tables/${tbl.id}/keys/fictional`],
    ];
    for (const [method, path] of routes) {
      const r = await (as('alice') as unknown as Record<string, (p: string) => { send(b: unknown): Promise<{ status: number; body?: { details?: { reason?: string } } }> }>)[method]!(path).send({});
      expect({ route: `${method} ${path.replace(w.id, ':ws').replace(tbl.id, ':table')}`, status: r.status, reason: reason(r) }).toMatchObject({ status: 403, reason: 'config_locked' });
    }
  });

  test('me carries the lock state for the banner: commit, unlock window and who; nothing while open', async () => {
    const w = await newPlanWs();
    const me = async (who: 'alice' | 'dave' = 'alice') => (await as(who).get(`/v1/workspaces/${w.id}/me`)).body as { configLock?: Record<string, unknown> };
    expect((await me()).configLock).toBeUndefined();
    await adminSql(`insert into public.config_deployments (workspace_id, commit, environment, actor_kind, result, finished_at) values ($1, 'abc1234def', 'prod', 'user', 'applied', now())`, [w.id]);
    expect((await lock(w, 'locked')).status).toBe(200);
    // every member sees it, not only a builder
    for (const who of ['alice', 'dave'] as const) expect((await me(who)).configLock).toEqual({ mode: 'locked', commit: 'abc1234def', unlockedUntil: null, unlockedBy: null });
    expect((await unlock(w, { minutes: 10, reason: 'fictional banner check' })).status).toBe(200);
    const open = (await me('dave')).configLock!;
    expect(open).toMatchObject({ mode: 'locked', commit: 'abc1234def' });
    expect(typeof open.unlockedUntil).toBe('string');
    expect(typeof open.unlockedBy).toBe('string');
    expect(JSON.stringify(open)).not.toContain('banner check');
    expect((await lock(w, 'open')).status).toBe(200);
    expect((await me()).configLock).toBeUndefined();
  });
  test('the rows of a config-data table are configuration: refused while locked, archive and restore too; operational tables still write', async () => {
    const w = await newPlanWs();
    const cfg = await makeTable(w.id, 'alice', 'levels', [colReq('text', { key: 'code' }), colReq('text', { key: 'label' })]);
    const ops = await makeTable(w.id, 'alice', 'fines', [colReq('text', { key: 'note' })]);
    const codeId = (await adminSql<{ id: string }>(`select id from public.data_columns where table_id = $1 and key = 'code'`, [cfg.id]))[0]!.id;
    expect((await as('alice').put(`/v1/columns/${codeId}/unique`).send({ value: true })).status).toBe(200);
    expect((await as('alice').put(`/v1/columns/${codeId}/required`).send({ value: true })).status).toBe(200);
    expect((await as('alice').patch(`/v1/tables/${cfg.id}`).send({ dataRole: 'config', rowKeyColumn: codeId })).status).toBe(200);
    const row = await as('alice').post(`/v1/tables/${cfg.id}/rows`).send({ values: { code: 'gold', label: 'Gold' } });
    expect(row.status).toBe(201);
    const archived = await as('alice').post(`/v1/tables/${cfg.id}/rows`).send({ values: { code: 'tin', label: 'Tin' } });
    expect((await as('alice').post(`/v1/tables/${cfg.id}/rows/${archived.body.id}/archive`).send({})).status).toBe(200);
    expect((await lock(w, 'locked')).status).toBe(200);
    const refused = async (r: Promise<{ status: number; body?: { details?: { reason?: string } } }>) => {
      const x = await r;
      return { status: x.status, reason: reason(x) };
    };
    const no = { status: 403, reason: 'config_locked' };
    expect(await refused(as('alice').post(`/v1/tables/${cfg.id}/rows`).send({ values: { code: 'silver', label: 'Silver' } }))).toEqual(no);
    expect(await refused(as('alice').patch(`/v1/tables/${cfg.id}/rows/${row.body.id}`).send({ values: { label: 'Changed' }, expectedVersion: row.body.version }))).toEqual(no);
    expect(await refused(as('alice').patch(`/v1/tables/${cfg.id}/rows`).send({ rowIds: [row.body.id], values: { label: 'Changed' } }))).toEqual(no);
    expect(await refused(as('alice').post(`/v1/tables/${cfg.id}/rows/${row.body.id}/archive`).send({}))).toEqual(no);
    expect(await refused(as('alice').post(`/v1/tables/${cfg.id}/rows/${archived.body.id}/restore`).send({}))).toEqual(no);
    expect(await refused(as('alice').post(`/v1/tables/${cfg.id}/rows/archive`).send({ rowIds: [row.body.id] }))).toEqual(no);
    // operational data is not configuration
    expect((await as('alice').post(`/v1/tables/${ops.id}/rows`).send({ values: { note: 'fictional' } })).status).toBe(201);
    // an unlock window lifts it
    expect((await unlock(w, { minutes: 5, reason: 'fictional level change' })).status).toBe(200);
    expect((await as('alice').patch(`/v1/tables/${cfg.id}/rows/${row.body.id}`).send({ values: { label: 'Changed' }, expectedVersion: row.body.version })).status).toBe(200);
  });

  test('an apply still writes config rows and plan-based changes in a locked workspace, while the UI route and push stay refused', async () => {
    const w = await newPlanWs();
    expect((await as('alice').put(url(w, 'secrets/CRM_KEY')).send({ value: 'fictional-crm-key-1' })).status).toBe(200);
    const plan = await makePlan(t, w, planBody(fixtureFiles()));
    expect((await approve(t, w, plan.id)).status).toBe(200);
    expect((await lock(w, 'locked')).status).toBe(200);
    const r = await deploy(t, w, { planId: plan.id });
    if (r.status !== 201) throw new Error(`deploy ${r.status} ${JSON.stringify(r.body)}`);
    expect((await adminSql(`select 1 from public.config_deployments where workspace_id = $1 and result = 'applied'`, [w.id])).length).toBe(1);
    // the config rows of the package were upserted by the apply, though the same writes are refused from the UI
    const fees = (await adminSql<{ id: string }>(`select id from public.data_tables where workspace_id = $1 and key = 'fee_schemes'`, [w.id]))[0]!;
    const rows = await as('alice').get(`/v1/tables/${fees.id}/rows`);
    expect(rows.status).toBe(200);
    expect((rows.body.rows ?? rows.body.items ?? []).length).toBeGreaterThan(0);
    const tbl = (await adminSql<{ id: string }>(`select id from public.data_tables where workspace_id = $1 limit 1`, [w.id]))[0]!;
    expect(reason(await addColumn(tbl.id, 'after_apply'))).toBe('config_locked');
    const push = await call(t, 'alice', 'post', url(w, 'push')).send(planBody(fixtureFiles()));
    expect({ status: push.status, reason: reason(push) }).toEqual({ status: 403, reason: 'config_locked' });
  });

  test('an API key is refused on a tagged route of a locked workspace', async () => {
    const w = await newPlanWs();
    const tbl = await makeTable(w.id, 'alice', 'fines', [colReq('text', { key: 'note' })]);
    const key = await mintKey(w, ['config:apply', 'config:plan', 'config:read']);
    expect((await lock(w, 'locked')).status).toBe(200);
    const r = await call(t, { key: key.key }, 'post', `/v1/tables/${tbl.id}/columns`).send(colReq('text', { key: 'by_key' }));
    expect(r.status).toBe(403);
  });

  test('opening a locked workspace needs a reason, is audited and announced like an unlock; locking is not held to that', async () => {
    const w = await newPlanWs();
    expect((await lock(w, 'locked')).status).toBe(200);
    const bare = await call(t, 'alice', 'post', url(w, 'lock')).send({ mode: 'open' });
    expect(bare.status).toBe(422);
    expect((await adminSql(`select config_mode from public.workspaces where id = $1`, [w.id]))[0].config_mode).toBe('locked');
    const ok = await call(t, 'alice', 'post', url(w, 'lock')).send({ mode: 'open', reason: 'fictional end of freeze' });
    expect(ok.status).toBe(200);
    const audit = await adminSql<{ data: Record<string, unknown> }>(`select data from public.audit_log where workspace_id = $1 and action = 'config.lock' order by id desc limit 1`, [w.id]);
    expect(audit[0]!.data).toEqual({ from: 'locked', to: 'open', reason: 'fictional end of freeze' });
    const notes = await adminSql(`select user_id from public.notifications where workspace_id = $1 and kind = 'platform_access'`, [w.id]);
    expect(notes.length).toBe(3);
    // open -> locked needs no reason
    expect((await lock(w, 'locked')).status).toBe(200);
  });

  // The re-check lives in the transaction wrappers, not in the tests: these run the wrappers inside a request marked `configWrite` (what the interceptor does) with NO explicit check.
  describe('a tagged request re-checks inside its own write transaction', () => {
    const scoped = <T>(w: PlanWs, fn: () => Promise<T>): Promise<T> =>
      runWithRequestContext({ requestId: 'int-config-lock', actor: w.ctx().actor, workspaceId: w.id, configWrite: true } as never, fn);
    const kinds = {
      withTenant: (db: DbService, w: PlanWs, body: (tx: Transaction<DB>) => Promise<void>) => scoped(w, () => db.withTenant(w.ctx(), body)),
      withDdl: (db: DbService, w: PlanWs, body: (tx: Transaction<DB>) => Promise<void>) => scoped(w, () => db.withDdl(w.ctx(), null, body)),
    };

    test.each(Object.keys(kinds) as (keyof typeof kinds)[])('%s: a write in flight is not overtaken by lock: the lock waits for it', async (kind) => {
      const w = await newPlanWs();
      const tbl = await makeTable(w.id, 'alice', 'fines', [colReq('text', { key: 'note' })]);
      const db = t.app.get(DbService);
      let release!: () => void;
      const hold = new Promise<void>((r) => (release = r));
      let inside!: () => void;
      const started = new Promise<void>((r) => (inside = r));
      const writer = kinds[kind](db, w, async () => {
        inside();
        await hold;
      });
      await started;
      let locked = false;
      const locking = lock(w, 'locked').then((r) => ((locked = true), r));
      await new Promise((r) => setTimeout(r, 1500));
      expect(locked).toBe(false);
      release();
      await writer;
      expect((await locking).status).toBe(200);
      expect(reason(await addColumn(tbl.id, 'after'))).toBe('config_locked');
    });

    test.each(Object.keys(kinds) as (keyof typeof kinds)[])('%s: a request that passed the interceptor before the lock is refused inside the transaction, and writes nothing', async (kind) => {
      const w = await newPlanWs();
      const db = t.app.get(DbService);
      expect((await lock(w, 'locked')).status).toBe(200);
      let ran = false;
      await expect(
        kinds[kind](db, w, async () => {
          ran = true;
        }),
      ).rejects.toMatchObject({ details: { reason: 'config_locked' } });
      expect(ran).toBe(false);
      // an unmarked request (apply, operational code) is not held to it
      await expect(db.withTenant(w.ctx(), async () => 'ok')).resolves.toBe('ok');
    });
  });
});
