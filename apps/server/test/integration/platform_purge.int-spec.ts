import { createHash, randomUUID } from 'node:crypto';
import { DdlPool } from '../../src/db/ddl-pool';
import { JobsRunner } from '../../src/modules/jobs/jobs.runner';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, runPlatformTick } from '../support/db';
import { colReq, dataSchemaOf, dropAccessGrants, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { putTestObject, testObjectExists } from '../support/storage';

jest.setTimeout(120_000);

const REASON = 'customer request 812';
const BUCKETS = ['table-files', 'inflow-imports'] as const;
const p = (ws: string, verb: 'suspend' | 'resume' | 'delete' | 'restore'): string => `/v1/platform/workspaces/${ws}/${verb}`;

/** Objects put per bucket (the backend has no list): the helpers below report which of them still exist. */
const putPaths: Record<string, string[]> = {};
async function putObject(bucket: (typeof BUCKETS)[number], objectPath: string, content: string): Promise<void> {
  await putTestObject(bucket, objectPath, content, 'text/plain');
  (putPaths[bucket] ??= []).push(objectPath);
}

describe('[platform-admin] delete, restore, purge', () => {
  let t: TestApp;
  /**
   * The legacy `runOnce` claim reads `queue_ready` flags, which the outbox no longer has, so this delivers the pending
   * `wb_platform` outbox rows straight to `JobsRunner.deliver` (what the BullMQ worker does after the relay).
   */
  const drainQueue = async (queue: 'wb_platform', opts: { ignoreDelay?: boolean; maxRounds?: number } = {}): Promise<number> => {
    let total = 0;
    for (let round = 0; round < (opts.maxRounds ?? 50); round++) {
      const rows = await adminSql<{ id: string; generation: number; message: unknown }>(
        `select id::text, generation, message from public.queue_outbox where queue = $1 and state in ('pending', 'dispatched') order by available_at, id`,
        [queue],
      );
      if (rows.length === 0) break;
      // the relay's step: pending -> dispatched (the delivery is fenced on it)
      await adminSql(`update public.queue_outbox set state = 'dispatched', dispatched_at = now() where queue = $1 and state = 'pending'`, [queue]);
      for (const r of rows) await t.app.get(JobsRunner).deliver(queue, { msgId: r.id, claim: r.generation, deliveries: 1, message: r.message });
      total += rows.length;
    }
    return total;
  };
  const storageList = async (bucket: (typeof BUCKETS)[number], prefix: string): Promise<string[]> => {
    const out: string[] = [];
    for (const path of (putPaths[bucket] ?? []).filter((x) => x.startsWith(prefix))) if (await testObjectExists(bucket, path)) out.push(path);
    return out;
  };
  const meta = async (ws: string): Promise<{ slug: string; key: string }> => (await adminSql<{ slug: string; key: string }>(`select slug, key from public.workspaces where id = $1`, [ws]))[0];

  /** A workspace with a table, rows, history, notifications, Storage objects in both buckets, a queued message and its flag. */
  async function workspaceWithData(owner: 'alice' | 'zed'): Promise<{ id: string; slug: string; key: string; schema: string }> {
    const { id } = await makeWorkspace(owner);
    const table = await makeTable(id, owner, `purge_${randomUUID().replaceAll('-', '').slice(0, 8)}`, [colReq('text', { key: 'note' })]);
    for (let i = 0; i < 3; i++) await as(owner).post(`/v1/tables/${table.id}/rows`).send({ values: { note: `row ${i}` } }).expect(201);
    await putObject('table-files', `${id}/${table.id}/${randomUUID()}/${randomUUID()}-a.txt`, 'one');
    await putObject('table-files', `${id}/${table.id}/${randomUUID()}-b.txt`, 'two');
    await putObject('inflow-imports', `${id}/${randomUUID()}/${randomUUID()}-c.txt`, 'three');
    await adminSql(`select private.queue_send('wb_events', $1::jsonb, 0)`, [JSON.stringify({ workspaceId: id, kind: 'row.created', jobId: 'x', idempotencyKey: `purge-${id}`, depth: 0, rootRunId: null, payload: {} })]);
    return { id, ...(await meta(id)), schema: dataSchemaOf(id) };
  }
  const deleting = async (ws: string): Promise<void> => {
    await as('quinn').post(p(ws, 'suspend')).send({ reason: REASON }).expect(200);
    const m = await meta(ws);
    await as('pat').post(p(ws, 'delete')).send({ confirmSlug: m.slug, reason: REASON }).expect(200);
  };
  const makeDue = (ws: string): Promise<unknown[]> => adminSql(`update public.workspaces set purge_after = now() - interval '1 minute' where id = $1`, [ws]);
  const tick = (): Promise<number> => runPlatformTick();
  const exists = async (ws: string): Promise<boolean> => (await adminSql(`select 1 from public.workspaces where id = $1`, [ws])).length > 0;
  const schemaExists = async (s: string): Promise<boolean> => (await adminSql(`select 1 from pg_namespace where nspname = $1`, [s])).length > 0;

  beforeAll(async () => {
    t = await createTestApp();
  });
  afterEach(() => {
    t.app.get(JobsRunner).testHooks.beforeFinish = undefined;
    jest.restoreAllMocks();
  });
  afterAll(async () => {
    await dropAccessGrants();
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('delete needs a suspended workspace, the exact slug and delete_workspaces', async () => {
    const { id: ws } = await makeWorkspace('alice');
    const { slug } = await meta(ws);
    expect((await as('pat').post(p(ws, 'delete')).send({ confirmSlug: slug, reason: REASON })).body.code).toBe('workspace_not_suspended');
    await as('quinn').post(p(ws, 'suspend')).send({ reason: REASON }).expect(200);
    expect((await as('quinn').post(p(ws, 'delete')).send({ confirmSlug: slug, reason: REASON })).body.code).toBe('missing_permission');
    expect((await as('pat').post(p(ws, 'delete')).send({ confirmSlug: 'wrong', reason: REASON })).body.code).toBe('confirmation_mismatch');
    expect((await as('pat').post(p(ws, 'delete')).send({ confirmSlug: slug })).status).toBe(422);
    const d = await as('pat').post(p(ws, 'delete')).send({ confirmSlug: slug, reason: REASON });
    expect(d.status).toBe(200);
    expect(d.body).toMatchObject({ id: ws, status: 'deleting' });
    expect(Date.parse(d.body.purgeAfter)).toBeGreaterThan(Date.now() + 6 * 86_400_000);
    expect(await adminSql(`select count(*)::int as n from public.platform_audit_log where workspace_id = $1 and action = 'platform.workspace.deleted'`, [ws])).toEqual([{ n: 1 }]);
    expect(((await as('alice').get('/v1/workspaces')).body as Array<{ id: string }>).map((w) => w.id)).not.toContain(ws);
    expect((await as('alice').get(`/v1/workspaces/${ws}/me`)).status).toBe(404);
    // an already deleting workspace is not suspended
    expect((await as('pat').post(p(ws, 'delete')).send({ confirmSlug: slug, reason: REASON })).body.code).toBe('workspace_not_suspended');
  });

  test('restore of an active or suspended workspace is invalid_workspace_transition and changes nothing', async () => {
    const { id: ws } = await makeWorkspace('alice');
    const r = await as('pat').post(p(ws, 'restore')).send({ reason: 'not being deleted' });
    expect(r.body.code).toBe('invalid_workspace_transition');
    expect(await adminSql(`select status from public.workspaces where id = $1`, [ws])).toEqual([{ status: 'active' }]);
  });
  test('restore within the grace period returns to suspended; after purge_after it is purge_started; admins cannot restore', async () => {
    const { id: ws } = await makeWorkspace('alice');
    await deleting(ws);
    expect((await as('quinn').post(p(ws, 'restore')).send({ reason: 'customer changed mind' })).body.code).toBe('missing_permission');
    const r = await as('pat').post(p(ws, 'restore')).send({ reason: 'customer changed mind' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'suspended', purgeAfter: null });
    expect(await adminSql(`select purge_after from public.workspaces where id = $1`, [ws])).toEqual([{ purge_after: null }]);
    const { id: ws2 } = await makeWorkspace('alice');
    await deleting(ws2);
    await makeDue(ws2);
    expect((await as('pat').post(p(ws2, 'restore')).send({ reason: 'customer changed mind' })).body.code).toBe('purge_started');
    // a restore of a workspace that is not deleting is an invalid transition
    expect((await as('pat').post(p(ws, 'restore')).send({ reason: 'customer changed mind' })).body.code).toBe('invalid_workspace_transition');
  });

  test('purge removes storage objects, the schema, tenant rows, queued messages and the workspace; the tombstone stays', async () => {
    const ws = await workspaceWithData('alice');
    expect(await schemaExists(ws.schema)).toBe(true);
    expect((await storageList('table-files', `${ws.id}/`)).length).toBe(2);
    await deleting(ws.id);
    await makeDue(ws.id);
    await tick();
    await drainQueue('wb_platform', { ignoreDelay: true });
    expect(await exists(ws.id)).toBe(false);
    expect(await schemaExists(ws.schema)).toBe(false);
    for (const b of BUCKETS) expect(await storageList(b, `${ws.id}/`)).toHaveLength(0);
    for (const tbl of ['row_history', 'audit_log', 'notifications', 'queue_outbox', 'workspace_members', 'data_tables']) {
      expect(await adminSql(`select 1 from public.${tbl} where workspace_id = $1`, [ws.id])).toHaveLength(0);
    }
    const tomb = await adminSql<{ action: string; actor_id: string | null; slug: string; key: string; via: string }>(
      `select action, actor_id, data->>'slug' as slug, data->>'key' as key, data->>'via' as via from public.platform_audit_log where workspace_id = $1 and action = 'platform.workspace.purged'`,
      [ws.id],
    );
    expect(tomb).toEqual([{ action: 'platform.workspace.purged', actor_id: null, slug: ws.slug, key: ws.key, via: 'purge_job' }]);
    // the earlier platform rows of the workspace survive too
    expect(Number((await adminSql<{ n: number }>(`select count(*)::int as n from public.platform_audit_log where workspace_id = $1`, [ws.id]))[0].n)).toBeGreaterThanOrEqual(3);
  });

  test('purge is idempotent: a crash after perform re-runs to completion', async () => {
    const ws = await workspaceWithData('alice');
    await deleting(ws.id);
    await makeDue(ws.id);
    let crashed = 0;
    t.app.get(JobsRunner).testHooks.beforeFinish = async () => {
      if (crashed++ === 0) throw new Error('crash before finish');
    };
    await tick();
    await drainQueue('wb_platform', { ignoreDelay: true, maxRounds: 1 });
    expect(await exists(ws.id)).toBe(true);
    expect(await schemaExists(ws.schema)).toBe(false); // perform's work stays done
    for (const b of BUCKETS) expect(await storageList(b, `${ws.id}/`)).toHaveLength(0);
    await drainQueue('wb_platform', { ignoreDelay: true });
    expect(await exists(ws.id)).toBe(false);
    expect(await adminSql(`select 1 from public.platform_audit_log where workspace_id = $1 and action = 'platform.workspace.purged'`, [ws.id])).toHaveLength(1);
  });

  test('purge never runs for a restored workspace (prepare re-checks)', async () => {
    const ws = await workspaceWithData('alice');
    await deleting(ws.id);
    await makeDue(ws.id);
    await tick();
    await adminSql(`update public.workspaces set status = 'suspended', purge_after = null where id = $1`, [ws.id]);
    await drainQueue('wb_platform', { ignoreDelay: true });
    expect(await adminSql(`select status from public.workspaces where id = $1`, [ws.id])).toEqual([{ status: 'suspended' }]);
    expect(await schemaExists(ws.schema)).toBe(true);
    expect((await storageList('table-files', `${ws.id}/`)).length).toBe(2);
    expect(await adminSql(`select 1 from public.platform_audit_log where workspace_id = $1 and action = 'platform.workspace.purged'`, [ws.id])).toHaveLength(0);
  });

  test('the schema drop runs on the session-mode DDL pool, as wb_ddl', async () => {
    const ws = await workspaceWithData('alice');
    await deleting(ws.id);
    await makeDue(ws.id);
    const seen: string[] = [];
    const pool = t.app.get(DdlPool);
    const real = pool.withSession.bind(pool);
    jest.spyOn(pool, 'withSession').mockImplementation((opts, fn) =>
      real(opts, (s) => fn({ ...s, exec: (sqlText: string, params?: unknown[]) => (seen.push(sqlText), s.exec(sqlText, params)) } as typeof s)),
    );
    await tick();
    await drainQueue('wb_platform', { ignoreDelay: true });
    // the schema, then the workspace's database role (X2), both as wb_ddl on the session pool
    expect(seen).toEqual([`drop schema if exists "${ws.schema}" cascade`, `select private.drop_ws_role('${ws.id}'::uuid)`]);
    expect(await exists(ws.id)).toBe(false);
    expect(await adminSql(`select 1 from pg_roles where rolname = $1`, [`wb_ws_${ws.id.replaceAll('-', '')}`])).toEqual([]);
  });

  test('a role that still holds a foreign grant fails the job and the workspace stays deleting; once the grant is gone a retry purges it', async () => {
    const ws = await workspaceWithData('alice');
    const role = `wb_ws_${ws.id.replaceAll('-', '')}`;
    await deleting(ws.id);
    await makeDue(ws.id);
    // a grant outside the workspace schema that wb_ddl does not own: the drop of the role fails on it, every attempt
    await adminSql(`grant select on public.workspaces to ${role}`);
    try {
      await tick();
      await drainQueue('wb_platform', { ignoreDelay: true, maxRounds: 1 });
      expect(await exists(ws.id)).toBe(true);
      expect(await adminSql(`select status from public.workspaces where id = $1`, [ws.id])).toEqual([{ status: 'deleting' }]);
      expect(await schemaExists(ws.schema)).toBe(false); // the earlier steps stay done
      expect(await adminSql(`select 1 from pg_roles where rolname = $1`, [role])).toHaveLength(1);
      expect(await adminSql(`select 1 from public.platform_audit_log where workspace_id = $1 and action = 'platform.workspace.purged'`, [ws.id])).toHaveLength(0);
    } finally {
      await adminSql(`revoke select on public.workspaces from ${role}`);
    }
    await drainQueue('wb_platform', { ignoreDelay: true });
    expect(await exists(ws.id)).toBe(false);
    expect(await adminSql(`select 1 from pg_roles where rolname = $1`, [role])).toEqual([]);
  });

  test("purging A leaves B's tenant rows, schema, grants and Storage prefix byte-identical", async () => {
    const a = await workspaceWithData('alice');
    const b = await workspaceWithData('zed');
    const digest = async (w: { id: string; schema: string }): Promise<string> => {
      const tables = await adminSql<{ table_name: string }>(`select table_name from information_schema.tables where table_schema = $1 order by 1`, [w.schema]);
      const parts: unknown[] = [
        await adminSql(`select to_jsonb(x) as r from public.workspaces x where id = $1`, [w.id]),
        await adminSql(`select to_jsonb(x) as r from public.workspace_members x where workspace_id = $1 order by x::text`, [w.id]),
        await adminSql(`select to_jsonb(x) as r from public.data_tables x where workspace_id = $1 order by x::text`, [w.id]),
        await adminSql(`select to_jsonb(x) as r from public.row_history x where workspace_id = $1 order by x::text`, [w.id]),
        await adminSql(`select to_jsonb(x) as r from public.audit_log x where workspace_id = $1 order by x::text`, [w.id]),
        await adminSql(`select to_jsonb(x) as r from public.table_access x where workspace_id = $1 order by x::text`, [w.id]),
        await adminSql(`select to_jsonb(x) as r from public.workspace_roles x where workspace_id = $1 order by x::text`, [w.id]),
        await adminSql(`select to_jsonb(x) as r from public.queue_outbox x where workspace_id = $1 order by x::text`, [w.id]),
        await adminSql(`select nspname, nspacl::text as acl from pg_namespace where nspname = $1`, [w.schema]),
        tables,
      ];
      for (const tb of tables) parts.push(await adminSql(`select to_jsonb(x) as r from "${w.schema}"."${tb.table_name}" x order by x::text`));
      for (const bucket of BUCKETS) parts.push(await storageList(bucket, `${w.id}/`));
      return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
    };
    const before = await digest(b);
    await deleting(a.id);
    await makeDue(a.id);
    await tick();
    await drainQueue('wb_platform', { ignoreDelay: true });
    expect(await exists(a.id)).toBe(false);
    expect(await exists(b.id)).toBe(true);
    expect(await digest(b)).toBe(before);
  });
});
