import { randomUUID } from 'node:crypto';
import { PlatformDeadLetterDTOSchema, PlatformJobDTOSchema, QueueStatsDTOSchema, QueueWorkspaceDepthDTOSchema, RetryJobsResultDTOSchema } from '@wb/types';
import { DbService } from '../../src/db/db.service';
import { EngineService } from '../../src/modules/engine/engine.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropAccessGrants, dropCreatedWorkspaces, makeAccessGrant, makePlatformMember, makeWorkspace } from '../support/factories';
import { as, http } from '../support/http';
import { PLATFORM_GATE_CASES } from '../support/platform-gate-cases';
import { SEED, type SeedUser } from '../support/tokens';

const CASES = PLATFORM_GATE_CASES.filter((c) => /\/(queues|jobs|dlq)\b/.test(c.template));
const WORK_QUEUES = ['inflow_jobs', 'wb_events', 'wb_jobs', 'wb_maintenance', 'wb_platform'];

const setWorkspaceStatus = (ws: string, status: 'active' | 'suspended'): Promise<unknown[]> => adminSql(`update public.workspaces set status = $2 where id = $1`, [ws, status]);

async function makeDeadJob(ws: string, o: { payload?: unknown; lastError?: string; status?: 'dead' | 'failed' | 'done' } = {}): Promise<{ id: string; key: string }> {
  const key = `pj-${randomUUID()}`;
  const [row] = await adminSql<{ id: string }>(
    `insert into public.jobs (workspace_id, kind, queue, idempotency_key, payload, status, phase, dead_reason, attempts, last_error)
     values ($1, 'invoke', 'wb_jobs', $2, $3::jsonb, $4, 'failed', case when $4 = 'dead' then 'max_attempts' end, 10, $5) returning id`,
    [ws, key, JSON.stringify(o.payload ?? { n: 1 }), o.status ?? 'dead', o.lastError ?? 'boom'],
  );
  return { id: row.id, key };
}
/** `queued` is whether the job has a live (pending or dispatched) queue_outbox row; jobs.msg_id no longer links to a queue. */
const jobState = async (ws: string, id: string): Promise<{ status: string; attempts: number; queued: boolean }> =>
  (await adminSql<{ status: string; attempts: number; queued: boolean }>(
    `select status, attempts, exists (select 1 from public.queue_outbox o where o.workspace_id = j.workspace_id and o.job_id = j.id and o.state in ('pending', 'dispatched')) as queued
     from public.jobs j where j.workspace_id = $1 and j.id = $2`,
    [ws, id],
  ))[0];

interface Dead {
  msgId: string;
  key: string;
  errorText: string;
}
/** A public.dead_letters row (live: discarded_at and replayed_at null), the shape the queue consumers write. */
async function insertDeadLetter(ws: string, sourceQueue: string, message: unknown, o: { subscriber?: string | null; error?: string | null } = {}): Promise<string> {
  const [{ id }] = await adminSql<{ id: string }>(
    `insert into public.dead_letters (workspace_id, queue, source_queue, message, error, subscriber) values ($1, 'wb_dlq', $2, $3::jsonb, $4, $5) returning id::text as id`,
    [ws, sourceQueue, JSON.stringify(message), o.error ?? null, o.subscriber ?? null],
  );
  return id;
}
/** A listener dead letter as the EventBus writes it: an `event_deliveries` row `dead` and the DeadLetter on wb_dlq. */
async function makeListenerDeadLetter(ws: string, o: { subscriber?: string; payload?: unknown; jobId?: string } = {}): Promise<Dead> {
  const key = `evt-${randomUUID()}`;
  const subscriber = o.subscriber ?? 'collab.follows';
  const errorText = `listener failed: (email)=(${randomUUID().slice(0, 8)}@x.io)`;
  await adminSql(
    `insert into public.event_deliveries (workspace_id, idempotency_key, subscriber, status, attempts, last_error) values ($1, $2, $3, 'dead', 5, $4)`,
    [ws, key, subscriber, errorText],
  );
  const dead = {
    queue: 'wb_events',
    message: { workspaceId: ws, kind: 'row.created', jobId: o.jobId ?? '', idempotencyKey: key, depth: 0, rootRunId: null, payload: o.payload ?? { body: 'SECRET-BODY' } },
    error: errorText,
    attempts: 5,
    deadAt: new Date().toISOString(),
    reason: 'max_attempts',
    subscriber,
  };
  const id = await insertDeadLetter(ws, 'wb_events', dead, { subscriber, error: errorText });
  return { msgId: id, key, errorText };
}
const eventDelivery = async (ws: string, key: string, subscriber: string): Promise<{ status: string; attempts: number; last_error: string | null }> =>
  (await adminSql<{ status: string; attempts: number; last_error: string | null }>(
    `select status, attempts, last_error from public.event_deliveries where workspace_id = $1 and idempotency_key = $2 and subscriber = $3`,
    [ws, key, subscriber],
  ))[0];
const dlqContains = async (msgId: string): Promise<boolean> =>
  (await adminSql(`select 1 from public.dead_letters where id = $1::uuid and discarded_at is null and replayed_at is null`, [msgId])).length > 0;
const archived = async (msgId: string): Promise<boolean> =>
  (await adminSql(`select 1 from public.dead_letters where id = $1::uuid and (discarded_at is not null or replayed_at is not null)`, [msgId])).length > 0;
const queued = (ws: string, key: string): Promise<Array<{ message: Record<string, unknown> }>> =>
  adminSql(`select message from public.queue_outbox where queue = 'wb_events' and message ->> 'idempotencyKey' = $1 and workspace_id = $2::uuid`, [key, ws]);
const auditCount = async (ws: string, action: string): Promise<number> =>
  (await adminSql<{ n: number }>(`select count(*)::int as n from public.audit_log where workspace_id = $1 and action = $2`, [ws, action]))[0].n;
const platformAuditCount = async (ws: string, action: string): Promise<number> =>
  (await adminSql<{ n: number }>(`select count(*)::int as n from public.platform_audit_log where workspace_id = $1 and action = $2`, [ws, action]))[0].n;

describe('[platform-admin] jobs and queues', () => {
  let t: TestApp;
  let a: { id: string };
  let b: { id: string };

  beforeAll(async () => {
    t = await createTestApp();
    a = await makeWorkspace('alice');
    b = await makeWorkspace('zed');
  });
  afterEach(async () => {
    await dropAccessGrants();
    await makePlatformMember('quinn', 'platform_admin');
    await setWorkspaceStatus(b.id, 'active');
  });
  afterAll(async () => {
    await adminSql(`delete from public.dead_letters where workspace_id = any($1::uuid[])`, [[a.id, b.id]]);
    await dropCreatedWorkspaces();
    await t?.close();
  });

  describe('queues', () => {
    test('queue stats list every work queue with depth and DLQ depth', async () => {
      const r = await as('vera').get('/v1/platform/queues');
      expect(r.status).toBe(200);
      expect(r.body.map((q: { queue: string }) => q.queue).sort()).toEqual(WORK_QUEUES);
      for (const q of r.body) expect(Object.keys(QueueStatsDTOSchema.parse(q)).sort()).toEqual(Object.keys(q).sort());
    });

    test('paused workspaces are counted from live queue_outbox rows; the per-queue list is ordered by depth', async () => {
      await adminSql(
        `insert into queue_outbox (workspace_id, queue, message)
         select t.ws, 'wb_jobs', jsonb_build_object('workspaceId', t.ws, 'kind', 'invoke', 'jobId', '', 'idempotencyKey', 'pj-paused-' || t.ws || g, 'depth', 0, 'payload', '{}'::jsonb)
         from (values ($1::uuid, 100001), ($2::uuid, 100002)) as t(ws, n), generate_series(1, t.n) g`,
        [a.id, b.id],
      );
      try {
        expect((await as('vera').get('/v1/platform/queues')).body.find((q: { queue: string }) => q.queue === 'wb_jobs').pausedWorkspaces).toBeGreaterThanOrEqual(2);
        const r = await as('vera').get('/v1/platform/queues/wb_jobs/workspaces?limit=2');
        expect(r.status).toBe(200);
        r.body.forEach((x: unknown) => QueueWorkspaceDepthDTOSchema.parse(x));
        expect(r.body.map((x: { workspaceId: string }) => x.workspaceId)).toEqual([b.id, a.id]);
        expect((await as('vera').get('/v1/platform/queues/not_a_queue/workspaces')).status).toBe(422);
        expect((await as('vera').get('/v1/platform/queues/wb_dlq/workspaces')).status).toBe(422);
      } finally {
        await adminSql(`delete from queue_outbox where workspace_id = any($1::uuid[]) and message ->> 'idempotencyKey' like 'pj-paused-%'`, [[a.id, b.id]]);
      }
    });
  });

  describe('jobs', () => {
    test('dead jobs across workspaces, filterable, metadata only', async () => {
      const [ja, jb] = [await makeDeadJob(a.id, { payload: { secret: 'P-A' } }), await makeDeadJob(b.id, { payload: { secret: 'P-B' } })];
      const all = (await as('vera').get('/v1/platform/jobs?status=dead&limit=200')).body;
      expect(all.items.map((j: { id: string }) => j.id)).toEqual(expect.arrayContaining([ja.id, jb.id]));
      for (const j of all.items) expect(Object.keys(PlatformJobDTOSchema.parse(j)).sort()).toEqual(Object.keys(j).sort());
      expect(JSON.stringify(all)).not.toMatch(/P-A|P-B|payload|idempotencyKey|pj-/);
      const mine = (await as('vera').get(`/v1/platform/jobs?status=dead&workspace=${a.id}`)).body;
      expect(mine.items.length).toBeGreaterThanOrEqual(1);
      expect(mine.items.every((j: { workspaceId: string }) => j.workspaceId === a.id)).toBe(true);
      expect((await as('vera').get('/v1/platform/jobs?workspace=not-a-uuid')).status).toBe(422);
    });

    test('keyset pagination walks the list without repeats', async () => {
      for (let i = 0; i < 3; i++) await makeDeadJob(a.id);
      const seen: string[] = [];
      let before: string | null = null;
      for (let page = 0; page < 20; page++) {
        const r: { body: { items: Array<{ id: string }>; nextCursor: string | null } } = await as('vera').get(`/v1/platform/jobs?workspace=${a.id}&limit=2${before ? `&before=${encodeURIComponent(before)}` : ''}`);
        seen.push(...r.body.items.map((j) => j.id));
        before = r.body.nextCursor;
        if (!before) break;
      }
      expect(new Set(seen).size).toBe(seen.length);
      expect(seen.length).toBeGreaterThanOrEqual(3);
    });

    test('error text is only a code without a grant; an excerpt needs a live grant with an approved hidden-columns flag', async () => {
      const j = await makeDeadJob(b.id, { lastError: 'duplicate key value violates unique constraint (email)=(secret@x.io)' });
      const find = async (who: SeedUser) => (await as(who).get(`/v1/platform/jobs?workspace=${b.id}&status=dead`)).body.items.find((x: { id: string }) => x.id === j.id);
      expect(await find('quinn')).toMatchObject({ errorExcerpt: null });
      expect(JSON.stringify(await find('quinn'))).not.toContain('secret@x.io');
      const g = await makeAccessGrant('quinn', b.id); // a grant without the flag
      expect((await find('quinn')).errorExcerpt).toBeNull();
      await adminSql(`update public.platform_access_grants set include_hidden = 'pending' where id = $1`, [g.id]);
      expect((await find('quinn')).errorExcerpt).toBeNull(); // requested, not approved
      await adminSql(`update public.platform_access_grants set include_hidden = 'approved' where id = $1`, [g.id]);
      expect((await find('quinn')).errorExcerpt).toContain('secret@x.io');
      expect((await find('vera')).errorExcerpt).toBeNull(); // the grant is quinn's, not the viewer's
      await adminSql(`update public.platform_access_grants set revoked_at = now() where id = $1`, [g.id]);
      expect((await find('quinn')).errorExcerpt).toBeNull(); // revoked
    });

    test('a grant on another workspace shows no excerpt here', async () => {
      const j = await makeDeadJob(b.id, { lastError: 'insert failed: (codename)=(NIGHTINGALE)' });
      await makeAccessGrant('quinn', a.id, { includeHidden: 'approved' });
      const r = (await as('quinn').get(`/v1/platform/jobs?workspace=${b.id}&status=dead`)).body.items.find((x: { id: string }) => x.id === j.id);
      expect(JSON.stringify(r)).not.toContain('NIGHTINGALE');
    });

    test('bulk retry: dead to pending per workspace, skipped for non-active workspaces, audited per workspace', async () => {
      const [ja, jb] = [await makeDeadJob(a.id), await makeDeadJob(b.id)];
      await setWorkspaceStatus(b.id, 'suspended');
      const before = await auditCount(a.id, 'platform.jobs.retry');
      const missing = randomUUID();
      const res = await as('quinn').post('/v1/platform/jobs/retry').send({ ids: [ja.id, jb.id, missing], reason: 'upstream fixed' });
      expect(res.status).toBe(200);
      expect(RetryJobsResultDTOSchema.parse(res.body)).toEqual({
        retried: [ja.id],
        skipped: expect.arrayContaining([
          { id: jb.id, code: 'job_not_retryable' },
          { id: missing, code: 'not_found' },
        ]),
      });
      expect(res.body.skipped).toHaveLength(2);
      expect(await jobState(a.id, ja.id)).toMatchObject({ status: 'pending', attempts: 0 });
      expect((await jobState(a.id, ja.id)).queued).toBe(true);
      expect(await jobState(b.id, jb.id)).toMatchObject({ status: 'dead', attempts: 10 });
      expect(await auditCount(a.id, 'platform.jobs.retry')).toBe(before + 1);
      expect(await auditCount(b.id, 'platform.jobs.retry')).toBe(0);
      expect(await platformAuditCount(a.id, 'platform.jobs.retry')).toBeGreaterThanOrEqual(1);
    });

    test('a job the ledger refuses is skipped and does not undo the others', async () => {
      const [done, dead] = [await makeDeadJob(a.id, { status: 'done' }), await makeDeadJob(a.id)];
      const res = await as('quinn').post('/v1/platform/jobs/retry').send({ ids: [done.id, dead.id], reason: 'upstream fixed' });
      expect(res.body).toEqual({ retried: [dead.id], skipped: [{ id: done.id, code: 'job_not_retryable' }] });
      expect((await jobState(a.id, done.id)).status).toBe('done');
      expect((await jobState(a.id, dead.id)).status).toBe('pending');
    });

    test('an unexpected error in one workspace skips only its ids as internal; the others still retry', async () => {
      const [ja, jb] = [await makeDeadJob(a.id), await makeDeadJob(b.id)];
      const engine = t.app.get(EngineService, { strict: false });
      const real = engine.retryJobInTx.bind(engine);
      const spy = jest.spyOn(engine, 'retryJobInTx').mockImplementation((tx, ws, id) => (ws === b.id ? Promise.reject(new Error('boom: SECRET-DETAIL')) : real(tx, ws, id)));
      try {
        const res = await as('quinn').post('/v1/platform/jobs/retry').send({ ids: [jb.id, ja.id], reason: 'upstream fixed' });
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ retried: [ja.id], skipped: [{ id: jb.id, code: 'internal' }] });
        expect(JSON.stringify(res.body)).not.toContain('SECRET-DETAIL');
      } finally {
        spy.mockRestore();
      }
      expect((await jobState(a.id, ja.id)).status).toBe('pending');
      expect((await jobState(b.id, jb.id)).status).toBe('dead');
      expect(await auditCount(b.id, 'platform.jobs.retry')).toBe(0);
    });

    test('a workspace suspended between the target lookup and the retry is skipped (status re-checked in the transaction)', async () => {
      const [ja, jb] = [await makeDeadJob(a.id), await makeDeadJob(b.id)];
      const db = t.app.get(DbService, { strict: false });
      const real = db.withPlatformWorker.bind(db);
      const spy = jest.spyOn(db, 'withPlatformWorker').mockImplementation(async (ctx, ws, role, fn, opts) => {
        if (ws === b.id) await setWorkspaceStatus(b.id, 'suspended');
        return real(ctx, ws, role, fn, opts);
      });
      try {
        const res = await as('quinn').post('/v1/platform/jobs/retry').send({ ids: [ja.id, jb.id], reason: 'upstream fixed' });
        expect(res.body).toEqual({ retried: [ja.id], skipped: [{ id: jb.id, code: 'job_not_retryable' }] });
      } finally {
        spy.mockRestore();
      }
      expect((await jobState(b.id, jb.id)).status).toBe('dead');
    });

    test('when every id is skipped, one platform audit row still records the attempt (and no workspace row)', async () => {
      const done = await makeDeadJob(a.id, { status: 'done' });
      const count = async (): Promise<number> => (await adminSql<{ n: number }>(`select count(*)::int as n from public.platform_audit_log where action = 'platform.jobs.retry_attempted'`))[0].n;
      const before = await count();
      const res = await as('quinn').post('/v1/platform/jobs/retry').send({ ids: [done.id, randomUUID()], reason: 'nothing doing' });
      expect(res.body.retried).toEqual([]);
      expect(res.body.skipped).toHaveLength(2);
      expect(await count()).toBe(before + 1);
      expect(await auditCount(a.id, 'platform.jobs.retry_attempted')).toBe(0);
    });

    test('retry of A job never changes B jobs (cross-tenant isolation)', async () => {
      const [ja, jb] = [await makeDeadJob(a.id), await makeDeadJob(b.id)];
      const bBefore = await jobState(b.id, jb.id);
      expect((await as('quinn').post('/v1/platform/jobs/retry').send({ ids: [ja.id], reason: 'only A' })).body.retried).toEqual([ja.id]);
      expect(await jobState(b.id, jb.id)).toEqual(bBefore);
      expect(await auditCount(b.id, 'platform.jobs.retry')).toBe(0);
      // the message sent for A's job names workspace A
      expect((await adminSql<{ ws: string }>(`select message ->> 'workspaceId' as ws from public.queue_outbox where queue = 'wb_jobs' and job_id = $1::uuid and state in ('pending', 'dispatched')`, [ja.id]))[0].ws).toBe(a.id);
    });

    test('ids: at most 100, at least 1, uuid-shaped; a non-uuid id is skipped as not_found', async () => {
      const bad = async (ids: string[]) => expect((await as('quinn').post('/v1/platform/jobs/retry').send({ ids, reason: 'x' })).status).toBe(422);
      await bad([]);
      await bad(Array.from({ length: 101 }, () => randomUUID()));
      expect((await as('quinn').post('/v1/platform/jobs/retry').send({ ids: ['nope'], reason: 'x' })).body).toEqual({ retried: [], skipped: [{ id: 'nope', code: 'not_found' }] });
    });

    test('viewer cannot retry', async () => {
      const j = await makeDeadJob(a.id);
      const r = await as('vera').post('/v1/platform/jobs/retry').send({ ids: [j.id], reason: 'upstream fixed' });
      expect([r.status, r.body.code]).toEqual([403, 'missing_permission']);
      expect((await jobState(a.id, j.id)).status).toBe('dead');
    });
  });

  describe('dead letters', () => {
    test('the DLQ list is metadata only: no payload, no message body, error text only as a code', async () => {
      const dl = await makeListenerDeadLetter(a.id, { subscriber: 'collab.follows', payload: { body: 'SECRET-BODY' } });
      const r = await as('vera').get('/v1/platform/dlq/wb_dlq?limit=200');
      expect(r.status).toBe(200);
      for (const x of r.body.items) expect(Object.keys(PlatformDeadLetterDTOSchema.parse(x)).sort()).toEqual(Object.keys(x).sort());
      const mine = r.body.items.find((x: { msgId: string }) => x.msgId === dl.msgId);
      expect(mine).toMatchObject({ workspaceId: a.id, kind: 'row.created', subscriber: 'collab.follows', reason: 'max_attempts', attempts: 5, errorExcerpt: null, queue: 'wb_dlq' });
      expect(JSON.stringify(r.body)).not.toMatch(/SECRET-BODY|payload|idempotencyKey|evt-/);
      expect(JSON.stringify(r.body)).not.toContain(dl.errorText);
      const filtered = (await as('vera').get(`/v1/platform/dlq/wb_dlq?workspace=${b.id}`)).body;
      expect(filtered.items.some((x: { msgId: string }) => x.msgId === dl.msgId)).toBe(false);
      expect((await as('vera').get('/v1/platform/dlq/wb_jobs')).status).toBe(422);
    });

    test('the DLQ excerpt follows the same grant rule as the job excerpt', async () => {
      const dl = await makeListenerDeadLetter(a.id);
      const find = async () => (await as('quinn').get(`/v1/platform/dlq/wb_dlq?workspace=${a.id}`)).body.items.find((x: { msgId: string }) => x.msgId === dl.msgId);
      expect((await find()).errorExcerpt).toBeNull();
      await makeAccessGrant('quinn', a.id, { includeHidden: 'approved' });
      expect((await find()).errorExcerpt).toBe(dl.errorText);
    });

    test('replay re-sends a listener dead letter, resets its delivery row and archives the message', async () => {
      const dl = await makeListenerDeadLetter(a.id, { subscriber: 'collab.follows' });
      const res = await as('quinn').post(`/v1/platform/dlq/wb_dlq/${dl.msgId}/replay`).send({ reason: 'listener bug fixed' });
      expect(res.status).toBe(204);
      expect(await eventDelivery(a.id, dl.key, 'collab.follows')).toMatchObject({ status: 'pending', attempts: 0, last_error: null });
      const sent = await queued(a.id, dl.key);
      expect(sent).toHaveLength(1);
      expect(sent[0].message).toMatchObject({ workspaceId: a.id, kind: 'row.created', payload: { body: 'SECRET-BODY' } });
      expect(await dlqContains(dl.msgId)).toBe(false);
      expect(await archived(dl.msgId)).toBe(true);
      expect(await auditCount(a.id, 'platform.dlq.replay')).toBeGreaterThanOrEqual(1);
      expect((await as('quinn').post(`/v1/platform/dlq/wb_dlq/${dl.msgId}/replay`).send({ reason: 'again' })).status).toBe(404);
    });

    test("replaying A's dead letter sends a message whose workspaceId is A, and touches nothing of B", async () => {
      const [da, db] = [await makeListenerDeadLetter(a.id), await makeListenerDeadLetter(b.id)];
      await as('quinn').post(`/v1/platform/dlq/wb_dlq/${da.msgId}/replay`).send({ reason: 'only A' }).expect(204);
      expect((await queued(a.id, da.key))[0].message.workspaceId).toBe(a.id);
      expect(await queued(b.id, db.key)).toHaveLength(0);
      expect(await queued(b.id, da.key)).toHaveLength(0);
      expect(await eventDelivery(b.id, db.key, 'collab.follows')).toMatchObject({ status: 'dead', attempts: 5 });
      expect(await dlqContains(db.msgId)).toBe(true);
      expect(await auditCount(b.id, 'platform.dlq.replay')).toBe(0);
    });

    test('a ledger job dead letter replays through the ledger retry', async () => {
      const j = await makeDeadJob(a.id);
      const id = await insertDeadLetter(
        a.id,
        'wb_jobs',
        {
          queue: 'wb_jobs',
          error: 'boom',
          attempts: 10,
          deadAt: new Date().toISOString(),
          reason: 'max_attempts',
          message: { workspaceId: a.id, kind: 'invoke', jobId: j.id, idempotencyKey: j.key, depth: 0, rootRunId: null, payload: {} },
        },
        { error: 'boom' },
      );
      await as('quinn').post(`/v1/platform/dlq/wb_dlq/${id}/replay`).send({ reason: 'upstream fixed' }).expect(204);
      expect(await jobState(a.id, j.id)).toMatchObject({ status: 'pending', attempts: 0 });
      expect(await dlqContains(id)).toBe(false);
    });

    test('replay re-checks the workspace status in the transaction (suspended after the dead letter was read)', async () => {
      const dl = await makeListenerDeadLetter(b.id);
      const db = t.app.get(DbService, { strict: false });
      const real = db.withPlatformWorker.bind(db);
      const spy = jest.spyOn(db, 'withPlatformWorker').mockImplementation(async (ctx, ws, role, fn, opts) => {
        await setWorkspaceStatus(ws, 'suspended');
        return real(ctx, ws, role, fn, opts);
      });
      try {
        const r = await as('quinn').post(`/v1/platform/dlq/wb_dlq/${dl.msgId}/replay`).send({ reason: 'race' });
        expect([r.status, r.body.code]).toEqual([409, 'job_not_retryable']);
      } finally {
        spy.mockRestore();
      }
      expect(await dlqContains(dl.msgId)).toBe(true);
    });

    test('replay for a non-active workspace is refused and leaves the dead letter; discard still works', async () => {
      const dl = await makeListenerDeadLetter(b.id);
      await setWorkspaceStatus(b.id, 'suspended');
      const r = await as('quinn').post(`/v1/platform/dlq/wb_dlq/${dl.msgId}/replay`).send({ reason: 'try anyway' });
      expect([r.status, r.body.code]).toEqual([409, 'job_not_retryable']);
      expect(await dlqContains(dl.msgId)).toBe(true);
      expect(await eventDelivery(b.id, dl.key, 'collab.follows')).toMatchObject({ status: 'dead' });
      await as('quinn').post(`/v1/platform/dlq/wb_dlq/${dl.msgId}/discard`).send({ reason: 'obsolete event' }).expect(204);
      expect(await dlqContains(dl.msgId)).toBe(false);
    });

    test('discard archives the message and audits it; an unknown or malformed id is 404 / 422', async () => {
      const dl = await makeListenerDeadLetter(a.id);
      await as('quinn').post(`/v1/platform/dlq/wb_dlq/${dl.msgId}/discard`).send({ reason: 'obsolete event' }).expect(204);
      expect(await dlqContains(dl.msgId)).toBe(false);
      expect(await archived(dl.msgId)).toBe(true);
      expect(await eventDelivery(a.id, dl.key, 'collab.follows')).toMatchObject({ status: 'dead' }); // discard changes no delivery
      expect(await platformAuditCount(a.id, 'platform.dlq.discard')).toBeGreaterThanOrEqual(1);
      expect(await auditCount(a.id, 'platform.dlq.discard')).toBeGreaterThanOrEqual(1);
      expect((await as('quinn').post(`/v1/platform/dlq/wb_dlq/${dl.msgId}/discard`).send({ reason: 'again' })).status).toBe(404);
      expect((await as('quinn').post('/v1/platform/dlq/wb_dlq/abc/discard').send({ reason: 'x' })).status).toBe(422);
      expect((await as('quinn').post(`/v1/platform/dlq/wb_dlq/${dl.msgId}/discard`).send({})).status).toBe(422);
    });

    test('an unknown dead-letter id (valid uuid shape) cannot be replayed or discarded', async () => {
      const id = randomUUID();
      expect((await as('quinn').post(`/v1/platform/dlq/wb_dlq/${id}/replay`).send({ reason: 'x' })).status).toBe(404);
      expect((await as('quinn').post(`/v1/platform/dlq/wb_dlq/${id}/discard`).send({ reason: 'x' })).status).toBe(404);
    });

    test('viewer cannot replay or discard', async () => {
      const dl = await makeListenerDeadLetter(a.id);
      for (const op of ['replay', 'discard']) {
        const r = await as('vera').post(`/v1/platform/dlq/wb_dlq/${dl.msgId}/${op}`).send({ reason: 'not allowed' });
        expect([r.status, r.body.code]).toEqual([403, 'missing_permission']);
      }
      expect(await dlqContains(dl.msgId)).toBe(true);
    });
  });

  describe('gate', () => {
    test('every route has a gate row', () => expect(CASES.map((c) => c.template).sort()).toEqual(
      ['/v1/platform/dlq/:queue', '/v1/platform/dlq/:queue/:msgId/discard', '/v1/platform/dlq/:queue/:msgId/replay', '/v1/platform/jobs', '/v1/platform/jobs/retry', '/v1/platform/queues', '/v1/platform/queues/:queue/workspaces'],
    ));

    test.each(CASES.map((c) => [`${c.method.toUpperCase()} ${c.template}`, c] as const))('%s: workspace members are not platform members; unauthenticated is 401', async (_n, c) => {
      for (const u of ['alice', 'bob', 'carol'] as const) {
        const r = await as(u)[c.method](c.path()).send(c.body ?? {});
        expect([r.status, r.body.code]).toEqual([403, 'not_platform_member']);
      }
      const anon = await http()[c.method](c.path()).send(c.body ?? {});
      expect([anon.status, anon.body.code]).toEqual([401, 'unauthenticated']);
    });

    test.each(CASES.filter((c) => c.mutating).map((c) => [`${c.method.toUpperCase()} ${c.template}`, c] as const))('%s: a viewer is missing manage_platform_jobs and the refusal is audited', async (_n, c) => {
      const count = async (): Promise<number> =>
        (await adminSql<{ n: number }>(`select coalesce(sum((data->>'count')::int), 0)::int as n from platform_audit_log where actor_id = $1 and action = $2`, [SEED.users.vera, `denied.platform.${c.action}`]))[0].n;
      const before = await count();
      const r = await as('vera')[c.method](c.path()).send(c.body ?? {});
      expect(r.status).toBe(403);
      expect(r.body).toMatchObject({ code: 'missing_permission', details: { permission: 'manage_platform_jobs' } });
      expect(await count()).toBe(before + 1);
    });

    test.each(CASES.filter((c) => !c.mutating).map((c) => [`${c.method.toUpperCase()} ${c.template}`, c] as const))('%s: open to every platform role', async (_n, c) => {
      for (const u of ['vera', 'quinn', 'pat'] as const) expect((await as(u)[c.method](c.path())).status).toBe(200);
    });
  });
});
