import { randomUUID } from 'node:crypto';
import { type QueueMessage, uuidv7 } from '@wb/types';
import { DbService } from '../../src/db/db.service';
import { RealtimeAccess } from '../../src/modules/realtime/realtime.access';
import { QueueConsumer, type QueueHandler } from '../../src/modules/jobs/consumer.decorator';
import { DEFAULT_JOBS_CONFIG, JOBS_CONFIG, type JobsConfig } from '../../src/modules/jobs/jobs.config';
import { JobsService } from '../../src/modules/jobs/jobs.service';
import { DLQ_OF, QUEUE_OF_KIND, type QueueName } from '../../src/modules/jobs/queues';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql, runPlatformTick } from '../support/db';
import { colReq, dropAccessGrants, dropCreatedWorkspaces, makeAccessGrant, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { drainQueue } from '../support/jobs';
import { SEED } from '../support/tokens';

// Track X Task 6 (D4): suspension in the tenant path, jobs hold and realtime gate. The platform routes themselves are in
// platform_workspaces.int-spec.ts.

const QS = 'wb_maintenance' as QueueName;

@QueueConsumer(QS, { kinds: ['susp.run'] })
class SuspConsumer implements QueueHandler {
  handled: string[] = [];
  async handle(m: QueueMessage): Promise<unknown> {
    this.handled.push(m.idempotencyKey);
    return null;
  }
}
const consumer = new SuspConsumer();
const config: JobsConfig = { ...DEFAULT_JOBS_CONFIG, routes: { ...QUEUE_OF_KIND, 'susp.run': QS }, dlqOf: DLQ_OF };

const setStatus = (ws: string, status: 'active' | 'suspended' | 'deleting', reason: string | null = null): Promise<unknown[]> =>
  adminSql(
    `update public.workspaces set status = $2, status_reason = $3, purge_after = case when $2 = 'deleting' then now() + interval '30 days' end where id = $1`,
    [ws, status, reason],
  );
const suspendPath = (ws: string): string => `/v1/platform/workspaces/${ws}/suspend`;
const resumePath = (ws: string): string => `/v1/platform/workspaces/${ws}/resume`;

describe('[platform-admin] suspension in the tenant path', () => {
  let t: TestApp;
  let db: DbService;
  let jobs: JobsService;
  let ws: string;

  beforeAll(async () => {
    t = await createTestApp({
      providers: [
        { provide: JOBS_CONFIG, useValue: config },
        { provide: SuspConsumer, useValue: consumer },
      ],
    });
    db = t.app.get(DbService);
    jobs = t.app.get(JobsService);
    ws = (await makeWorkspace('alice', { carol: 'member', bob: 'admin' })).id;
  });
  beforeEach(async () => {
    await setStatus(ws, 'active');
    await dropAccessGrants();
  });
  afterAll(async () => {
    await adminSql(`delete from public.queue_outbox where queue = $1 and message ->> 'kind' = 'susp.run'`, [QS]);
    await dropAccessGrants();
    await dropCreatedWorkspaces();
    await t?.close();
    await closeAdminSql();
  });

  test('suspend locks every tenant route for members, owners included, with the reason', async () => {
    await as('quinn').post(suspendPath(ws)).send({ reason: 'payment overdue 60 days' }).expect(200);
    for (const u of ['alice', 'bob', 'carol'] as const) {
      for (const path of [`/v1/workspaces/${ws}`, `/v1/workspaces/${ws}/quotas`, `/v1/workspaces/${ws}/members`]) {
        const r = await as(u).get(path);
        expect(r.status).toBe(403);
        expect(r.body).toMatchObject({ code: 'workspace_suspended', details: { workspaceId: ws, reason: 'payment overdue 60 days' } });
      }
    }
    const list = (await as('alice').get('/v1/workspaces')).body as Array<{ id: string; status: string }>;
    expect(list.find((w) => w.id === ws)).toMatchObject({ status: 'suspended' });
  });

  test('entity routes of a suspended workspace are 403 workspace_suspended too', async () => {
    const t1 = await makeTable(ws, 'alice', `susp_${randomUUID().replaceAll('-', '').slice(0, 8)}`, [colReq('text', { key: 'note' })]);
    await setStatus(ws, 'suspended', 'abuse');
    const r = await as('alice').get(`/v1/tables/${t1.id}/rows`);
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('workspace_suspended');
    await setStatus(ws, 'active');
    expect((await as('alice').get(`/v1/tables/${t1.id}/rows`)).status).toBe(200);
  });

  test('a deleting workspace is gone for its members: 404 on tenant routes, absent from the list', async () => {
    await setStatus(ws, 'deleting');
    expect((await as('alice').get(`/v1/workspaces/${ws}/quotas`)).status).toBe(404);
    expect((await as('alice').get(`/v1/workspaces/${ws}/me`)).status).toBe(404);
    expect(((await as('alice').get('/v1/workspaces')).body as Array<{ id: string }>).some((w) => w.id === ws)).toBe(false);
  });

  test('a non-member of a suspended workspace still gets 404 (never learns it exists)', async () => {
    await setStatus(ws, 'suspended', 'abuse');
    expect((await as('zed').get(`/v1/workspaces/${ws}/quotas`)).status).toBe(404);
    expect((await as('zed').get(`/v1/workspaces/${ws}`)).status).toBe(404);
  });

  test('an entity route of a deleting workspace is 404', async () => {
    const t1 = await makeTable(ws, 'alice', `del_${randomUUID().replaceAll('-', '').slice(0, 8)}`, [colReq('text', { key: 'note' })]);
    await setStatus(ws, 'deleting');
    expect((await as('alice').get(`/v1/tables/${t1.id}/rows`)).status).toBe(404);
    await setStatus(ws, 'active');
    expect((await as('alice').get(`/v1/tables/${t1.id}/rows`)).status).toBe(200);
  });

  test('integrations/execute binds the workspace like the guard: suspended member 403 (writes and test:true too), non-member 404, deleting 404', async () => {
    const E = '/v1/integrations/execute';
    const call = (u: 'alice' | 'carol' | 'zed', over: Record<string, unknown> = {}) => as(u).post(E).send({ workspace_id: ws, operation: 'nope.nothing', inputs: {}, ...over });
    // active: the call gets past the binding (it fails later, on the unknown operation, not as a workspace error)
    expect((await call('alice')).body.code).not.toBe('workspace_suspended');
    await setStatus(ws, 'suspended', 'dispute');
    for (const over of [{}, { test: true }, { context: 'form_action' }]) {
      for (const u of ['alice', 'carol'] as const) {
        const r = await call(u, over);
        expect(r.status).toBe(403);
        expect(r.body).toMatchObject({ code: 'workspace_suspended', details: { workspaceId: ws, reason: 'dispute' } });
      }
    }
    expect((await call('zed')).status).toBe(404);
    await setStatus(ws, 'deleting');
    expect((await call('alice')).status).toBe(404);
    expect((await call('zed')).status).toBe(404);
  });

  test('the resumed workspace works again; the reason is cleared', async () => {
    await as('quinn').post(suspendPath(ws)).send({ reason: 'abuse investigation' }).expect(200);
    await as('quinn').post(resumePath(ws)).send({ reason: 'investigation closed' }).expect(200);
    expect((await as('alice').get(`/v1/workspaces/${ws}/quotas`)).status).toBe(200);
    expect(await adminSql(`select status, status_reason from public.workspaces where id = $1`, [ws])).toEqual([{ status: 'active', status_reason: null }]);
  });

  test('during a suspension the owner still sees /me (workspaceStatus) and can list and revoke platform access, and decide on hidden columns', async () => {
    const g = await makeAccessGrant('quinn', ws);
    const h = await makeAccessGrant('pat', ws, { includeHidden: 'pending' });
    await setStatus(ws, 'suspended', 'dispute');
    expect((await as('alice').get(`/v1/workspaces/${ws}/me`)).body.workspaceStatus).toBe('suspended');
    expect((await as('carol').get(`/v1/workspaces/${ws}/me`)).body.workspaceStatus).toBe('suspended');
    const listed = await as('alice').get(`/v1/workspaces/${ws}/platform-access`);
    expect(listed.status).toBe(200);
    expect(listed.body.items.map((x: { id: string }) => x.id)).toEqual(expect.arrayContaining([g.id, h.id]));
    expect((await as('alice').post(`/v1/workspaces/${ws}/platform-access/${h.id}/hidden-columns`).send({ decision: 'refuse', reason: 'not during a dispute' })).status).toBe(200);
    expect((await as('alice').post(`/v1/workspaces/${ws}/platform-access/${g.id}/revoke`).send({ reason: 'not during dispute' })).status).toBe(200);
  });

  test('/me reports an active workspace as active', async () => {
    expect((await as('alice').get(`/v1/workspaces/${ws}/me`)).body.workspaceStatus).toBe('active');
  });

  test('break-glass requests keep working while the workspace is suspended (read-only)', async () => {
    const g = await makeAccessGrant('quinn', ws);
    await setStatus(ws, 'suspended', 'dispute');
    const r = await as('quinn').get(`/v1/workspaces/${ws}/me`).set('x-wb-break-glass', g.id);
    expect(r.status).toBe(200);
    expect(r.body.breakGlass.grantId).toBe(g.id);
  });

  test('platform jobs (wb_platform) still run for a suspended workspace, and a new grant can be made', async () => {
    const g = await makeAccessGrant('quinn', ws);
    await adminSql(`update public.platform_access_grants set created_at = now() - interval '61 minutes', expires_at = now() - interval '1 second' where id = $1`, [g.id]);
    await setStatus(ws, 'suspended', 'dispute');
    await runPlatformTick();
    await drainQueue('wb_platform', { ignoreDelay: true });
    expect(await adminSql(`select expiry_processed_at is not null as done from public.platform_access_grants where id = $1`, [g.id])).toEqual([{ done: true }]);
    expect((await as('quinn').post(`/v1/platform/workspaces/${ws}/access-grants`).send({ reason: 'new grant after expiry' })).status).toBe(200);
  });

  test('jobs of a suspended workspace hold (not failed, not dead) and run after resume', async () => {
    const key = uuidv7();
    const m: QueueMessage = { workspaceId: ws, kind: 'susp.run', jobId: uuidv7(), idempotencyKey: key, depth: 0, rootRunId: null, payload: {} };
    await db.withWorker(ws, 'req-susp', (tx) => jobs.enqueue(tx, m));
    await as('quinn').post(suspendPath(ws)).send({ reason: 'abuse investigation' }).expect(200);
    // the relay's claim skips a suspended workspace's pending messages (held, not failed) and delivers them after resume
    expect(await drainQueue(QS, { ignoreDelay: true })).toBe(0);
    expect(consumer.handled).not.toContain(key);
    expect(await adminSql(`select state from public.queue_outbox where queue = $1 and message ->> 'idempotencyKey' = $2`, [QS, key])).toEqual([{ state: 'pending' }]);
    await as('quinn').post(resumePath(ws)).send({ reason: 'investigation closed' }).expect(200);
    await drainQueue(QS, { ignoreDelay: true });
    expect(consumer.handled).toContain(key);
  });

  test('a suspended workspace has no active realtime members (RealtimeAccess)', async () => {
    const access = t.app.get(RealtimeAccess);
    expect(await access.isActiveMember(ws, SEED.users.alice)).toBe(true);
    await setStatus(ws, 'suspended', 'dispute');
    expect(await access.isActiveMember(ws, SEED.users.alice)).toBe(false);
    expect(await access.isActiveMember(ws, SEED.users.carol)).toBe(false);
  });
});
