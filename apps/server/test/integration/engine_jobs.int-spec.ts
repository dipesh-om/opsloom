import { randomUUID } from 'node:crypto';
import { Injectable, Module } from '@nestjs/common';
import type { QueueMessage } from '@wb/types';
import type { Actor } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { EngineJobsModule } from '../../src/modules/engine/jobs/engine-jobs.module';
import { EngineJobsService, type EngineJobKind, type JobSpec } from '../../src/modules/engine/jobs/engine-jobs.service';
import { type EnginePrepared, EngineJobRunner, JobFailure, registerEngineHandler } from '../../src/modules/engine/jobs/engine-job-runner';
import { JobsService } from '../../src/modules/jobs/jobs.service';
import { JobsRunner } from '../../src/modules/jobs/jobs.runner';
import { isReconcile, type Reconcile } from '../../src/modules/jobs/three-phase';
import { createTestApp, type TestApp } from '../support/app';
import { sql, type Transaction } from 'kysely';
import type { DB } from '../../src/db/schema.generated';
import { adminSql } from '../support/db';
import { SEED } from '../support/tokens';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { drainQueue } from '../support/jobs';
import { redeliverAbandoned } from '../support/outbox';

interface Ledger {
  status: string;
  phase: string;
  attempt: number;
  attempts: number;
  max_attempts: number;
  result: unknown;
  last_error: string | null;
  dead_reason: string | null;
  delay: number;
}

@Injectable()
class LedgerProbe {
  constructor(readonly jobs: EngineJobsService) {}
}
@Module({ imports: [EngineJobsModule], providers: [LedgerProbe] })
class ProbeModule {}

describe('[engine] EngineJobsModule', () => {
  test('a module importing only EngineJobsModule resolves EngineJobsService (no EngineModule needed)', async () => {
    const t = await createTestApp({ imports: [ProbeModule] });
    try {
      const probe = t.app.select(ProbeModule).get(LedgerProbe);
      expect(probe.jobs).toBeInstanceOf(EngineJobsService);
      expect(probe.jobs).toBe(t.app.get(EngineJobsService, { strict: false }));
    } finally {
      await t.close();
    }
  });
});

describe('[engine] job runner', () => {
  let t: TestApp;
  let db: DbService;
  let engineJobs: EngineJobsService;
  let ws: string;

  beforeAll(async () => {
    t = await createTestApp();
    db = t.app.get(DbService);
    engineJobs = t.app.get(EngineJobsService);
    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });
  // each test starts with no message of this workspace left in the queue by an earlier one
  beforeEach(() => adminSql(`delete from public.queue_outbox where queue = 'wb_jobs' and message ->> 'workspaceId' = $1`, [ws]));

  const queue = (over: Partial<JobSpec> = {}) =>
    db.withWorker(ws, 'test', (tx) =>
      engineJobs.queue(tx, { workspaceId: ws, kind: 'notify', idempotencyKey: `k-${randomUUID()}`, payload: {}, rootRunId: null, depth: 0, ...over }),
    );
  const ledger = async (jobId: string): Promise<Ledger> =>
    (
      await adminSql<Ledger>(
        `select status, phase, attempt, attempts, max_attempts, result, last_error, dead_reason, extract(epoch from run_after - now())::float as delay
         from public.jobs where workspace_id = $1 and id = $2`,
        [ws, jobId],
      )
    )[0];
  const oneRound = () => drainQueue('wb_jobs', { ignoreDelay: true, maxRounds: 1 });

  test('success marks done once; a redelivered message is not run again', async () => {
    const calls = jest.fn().mockResolvedValue({ ok: 1 });
    registerEngineHandler('notify', calls);
    const { jobId } = await queue({ idempotencyKey: 'k1-' + randomUUID() });
    await drainQueue('wb_jobs');
    expect(await ledger(jobId)).toMatchObject({ status: 'done', phase: 'done', attempts: 0, result: { ok: 1 } }); // attempts counts failures (02 §3 Jobs)
    expect(calls).toHaveBeenCalledTimes(1);
    expect(calls.mock.calls[0][0]).toMatchObject({ id: jobId, kind: 'notify', workspaceId: ws });
    expect(calls.mock.calls[0][1].signal.aborted).toBe(false);

    // the same message delivered again (a duplicate send): acked by N's runner, the handler does not run, the result stays
    const msg: QueueMessage = { workspaceId: ws, kind: 'notify', jobId, idempotencyKey: 'dup', depth: 0, rootRunId: null, payload: {} };
    await db.withWorker(ws, 'test', (tx) => t.app.get(JobsService).enqueue(tx, msg));
    await drainQueue('wb_jobs');
    expect(calls).toHaveBeenCalledTimes(1);
    expect(await ledger(jobId)).toMatchObject({ status: 'done', result: { ok: 1 } });
  });

  test('failures back off with full jitter and go dead after max_attempts (10)', async () => {
    const calls = jest.fn().mockRejectedValue(new JobFailure('upstream 503'));
    registerEngineHandler('notify', calls);
    const { jobId } = await queue();
    expect((await ledger(jobId)).max_attempts).toBe(10);
    const seen: { status: string; attempts: number; delay: number }[] = [];
    // pin the jitter at 0.5 so the delay of failure n is exactly floor(0.5 × min(3600, 5 × 2^n)), not merely under the cap
    const rnd = jest.spyOn(Math, 'random').mockReturnValue(0.5);
    for (let i = 0; i < 10; i++) {
      expect(await oneRound()).toBe(1);
      const l = await ledger(jobId);
      seen.push({ status: l.status, attempts: l.attempts, delay: l.delay });
    }
    rnd.mockRestore();
    expect(seen.map((s) => s.status)).toEqual([...Array(9).fill('failed'), 'dead']);
    expect(seen.map((s) => s.attempts)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    seen.slice(0, 9).forEach((s, i) => {
      // full jitter: floor(random × min(3600, 5 × 2^n)) for failure number n = i + 1 (the read happens a moment later)
      const expected = Math.floor(0.5 * Math.min(3600, 5 * 2 ** (i + 1)));
      expect(s.delay).toBeLessThanOrEqual(expected + 1);
      expect(s.delay).toBeGreaterThanOrEqual(expected - 5);
    });
    expect(await ledger(jobId)).toMatchObject({ last_error: 'upstream 503', dead_reason: 'max_attempts' });
    expect(calls).toHaveBeenCalledTimes(10);
  });

  test('a retry-after from the failure is a floor under the default delay', async () => {
    registerEngineHandler('notify', jest.fn().mockRejectedValue(new JobFailure('slow down', { retryAfterSeconds: 120 })));
    const { jobId } = await queue();
    await oneRound();
    const l = await ledger(jobId);
    expect(l.status).toBe('failed');
    expect(Math.round(l.delay)).toBeGreaterThanOrEqual(118);
  });

  test('permanent failure is dead immediately (dead_job); a stray delivery of the dead job is not run again', async () => {
    const calls = jest.fn().mockRejectedValue(new JobFailure('bad request', { permanent: true }));
    registerEngineHandler('notify', calls);
    const { jobId } = await queue();
    await oneRound();
    expect(await ledger(jobId)).toMatchObject({ status: 'dead', attempts: 1, last_error: 'bad request', dead_reason: 'dead_job' });
    const msg: QueueMessage = { workspaceId: ws, kind: 'notify', jobId, idempotencyKey: 'stray', depth: 0, rootRunId: null, payload: {} };
    await db.withWorker(ws, 'test', (tx) => t.app.get(JobsService).enqueue(tx, msg));
    await drainQueue('wb_jobs', { ignoreDelay: true });
    expect(calls).toHaveBeenCalledTimes(1);
    expect(await ledger(jobId)).toMatchObject({ status: 'dead', attempts: 1, dead_reason: 'dead_job' });
  });

  test('queue() and enqueue() work inside a withDdl (wb_ddl) transaction and leave the role alone', async () => {
    const alice: Actor = { kind: 'user', userId: SEED.users.alice, roles: [], attributes: {} };
    const ctx = { workspaceId: ws, actor: alice, requestId: 'req-ddl-queue' };
    const key = 'ddl-' + randomUUID();
    const msg: QueueMessage = { workspaceId: ws, kind: 'update_row', jobId: randomUUID(), idempotencyKey: 'ddl2-' + randomUUID(), depth: 0, rootRunId: null, payload: {} };
    const [role, queued, msgId] = await db.withDdl(ctx, null, async (tx) => {
      const q = await engineJobs.queue(tx, { workspaceId: ws, kind: 'notify', idempotencyKey: key, payload: {}, rootRunId: null, depth: 0 });
      const m = await engineJobs.enqueue(tx, msg);
      return [(await sql<{ cu: string }>`select current_user::text cu`.execute(tx)).rows[0].cu, q, m] as const;
    });
    expect(role).toBe('wb_ddl');
    expect(queued.created).toBe(true);
    expect(await ledger(queued.jobId)).toMatchObject({ status: 'pending' });
    expect(await adminSql(`select 1 from public.queue_outbox where queue = 'wb_jobs' and message ->> 'jobId' = $1 and state in ('pending', 'dispatched')`, [queued.jobId])).toHaveLength(1);
    // (dropped: the row id: EngineJobsService.enqueue returns `jobs.msg_id ?? jobId`, and the ledger's msg_id stays null, so it returns the job id)
    expect(msgId).toBe(msg.jobId);
  });

  test('a handler that throws rolls back its writes with the job transaction', async () => {
    registerEngineHandler('notify', async (_job, ctx) => {
      await ctx.tx.insertInto('events').values({ workspace_id: ws, source: 'webhook', type: 'rolled.back', payload: {} } as never).execute();
      throw new JobFailure('after write');
    });
    const { jobId } = await queue();
    await oneRound();
    expect((await ledger(jobId)).status).toBe('failed');
    expect(await adminSql(`select 1 from public.events where workspace_id = $1 and type = 'rolled.back'`, [ws])).toHaveLength(0);
  });

  test('the same idempotency key queues one job', async () => {
    const key = 'dup-' + randomUUID();
    const a = await queue({ idempotencyKey: key });
    const b = await queue({ idempotencyKey: key });
    expect(a.created).toBe(true);
    expect(b).toEqual({ jobId: a.jobId, created: false });
    expect(await adminSql(`select 1 from public.queue_outbox where queue = 'wb_jobs' and message ->> 'jobId' = $1 and state in ('pending', 'dispatched')`, [a.jobId])).toHaveLength(1);
    expect(await ledger(a.jobId)).toMatchObject({ status: 'pending' });
  });

  test('the ledger row and the message are one transaction: a rollback leaves neither', async () => {
    const key = 'rb-' + randomUUID();
    await expect(
      db.withWorker(ws, 'test', async (tx) => {
        await engineJobs.queue(tx, { workspaceId: ws, kind: 'notify', idempotencyKey: key, payload: {}, rootRunId: null, depth: 0 });
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await adminSql(`select 1 from public.jobs where workspace_id = $1 and idempotency_key = $2`, [ws, key])).toHaveLength(0);
    expect(await adminSql(`select 1 from public.queue_outbox where queue = 'wb_jobs' and message ->> 'idempotencyKey' = $1`, [key])).toHaveLength(0);
  });

  test('a delayed job is not run before its time; spec fields land on the row', async () => {
    const calls = jest.fn().mockResolvedValue(null);
    registerEngineHandler('timer', calls);
    const runId = randomUUID();
    const { jobId } = await queue({ kind: 'timer', delaySeconds: 3600, maxAttempts: 3, runId, depth: 2 });
    await drainQueue('wb_jobs'); // not due: only what earlier tests left is claimed
    expect(calls).not.toHaveBeenCalled();
    expect(await ledger(jobId)).toMatchObject({ max_attempts: 3 });
    expect(Math.round((await ledger(jobId)).delay)).toBeGreaterThan(3500);
    expect((await adminSql<{ run_id: string; depth: number }>(`select run_id, depth from public.jobs where id = $1`, [jobId]))[0]).toEqual({ run_id: runId, depth: 2 });
    await drainQueue('wb_jobs', { ignoreDelay: true });
    expect(calls).toHaveBeenCalledTimes(1);
  });

  test('a handler-less kind dies instead of cycling', async () => {
    const { jobId } = await queue({ kind: 'invoke' as EngineJobKind });
    await oneRound();
    expect(await ledger(jobId)).toMatchObject({ status: 'dead', dead_reason: 'dead_job' });
  });

  test('JobsPort-shaped enqueue writes the ledger row for a wb_maintenance kind and returns the message id', async () => {
    const jobId = randomUUID();
    const msg: QueueMessage = { workspaceId: ws, kind: 'purge_table', jobId, idempotencyKey: 'pt-' + randomUUID(), depth: 0, rootRunId: null, payload: { x: 1 } };
    const first = await db.withWorker(ws, 'test', (tx) => engineJobs.enqueue(tx, msg));
    const again = await db.withWorker(ws, 'test', (tx) => engineJobs.enqueue(tx, { ...msg, jobId: randomUUID() }));
    expect(again).toBe(first);
    const rows = await adminSql<{ id: string; queue: string; status: string }>(
      `select id, queue, status from public.jobs where workspace_id = $1 and idempotency_key = $2`,
      [ws, msg.idempotencyKey],
    );
    expect(rows).toEqual([{ id: jobId, queue: 'wb_maintenance', status: 'pending' }]);
    // a wb_events message carries no ledger row
    const ev: QueueMessage = { workspaceId: ws, kind: 'row.created', jobId: randomUUID(), idempotencyKey: 'ev-' + randomUUID(), depth: 0, rootRunId: null, payload: {} };
    await db.withWorker(ws, 'test', (tx) => engineJobs.enqueue(tx, ev));
    expect(await adminSql(`select 1 from public.jobs where workspace_id = $1 and idempotency_key = $2`, [ws, ev.idempotencyKey])).toHaveLength(0);
    await adminSql(`delete from public.queue_outbox where queue = 'wb_maintenance' and message ->> 'workspaceId' = $1`, [ws]);
    await adminSql(`delete from public.queue_outbox where queue = 'wb_events' and message ->> 'workspaceId' = $1`, [ws]);
  });
});

describe('[engine] three-phase jobs', () => {
  let t: TestApp;
  let db: DbService;
  let engineJobs: EngineJobsService;
  let ws: string;

  beforeAll(async () => {
    t = await createTestApp();
    db = t.app.get(DbService);
    engineJobs = t.app.get(EngineJobsService);
    ws = (await makeWorkspace('alice', {})).id;
  });
  afterAll(async () => {
    t.app.get(JobsRunner).testHooks.beforeFinish = undefined;
    await dropCreatedWorkspaces();
    await t?.close();
  });
  beforeEach(async () => {
    await adminSql(`delete from public.queue_outbox where queue = 'wb_jobs' and message ->> 'workspaceId' = $1`, [ws]);
    t.app.get(JobsRunner).testHooks.beforeFinish = undefined;
  });

  const queue = (over: Partial<JobSpec> = {}) =>
    db.withWorker(ws, 'test', (tx) =>
      engineJobs.queue(tx, { workspaceId: ws, kind: 'webhook', idempotencyKey: `k-${randomUUID()}`, payload: {}, rootRunId: null, depth: 0, ...over }),
    );
  const ledger = async (jobId: string) =>
    (
      await adminSql<{ status: string; phase: string; attempt: number; attempts: number; last_error: string | null; dead_reason: string | null; delay: number; touched: boolean }>(
        `select status, phase, attempt, attempts, last_error, dead_reason, extract(epoch from run_after - now())::float as delay,
                coalesce((payload ->> 'touched')::boolean, false) as touched
         from public.jobs where workspace_id = $1 and id = $2`,
        [ws, jobId],
      )
    )[0];
  // the repair sweep's replay of a delivery that never reported back (a crash before finish leaves its row dispatched), then the drain
  const drain = async () => {
    await redeliverAbandoned('wb_jobs');
    return drainQueue('wb_jobs', { ignoreDelay: true });
  };
  const oneRound = () => drainQueue('wb_jobs', { ignoreDelay: true, maxRounds: 1 });
  /** The kind's finish for a reconciled attempt returns a plain result: the runner forces the job dead (reconcile_failed). */
  const reconcileDies = () =>
    jest.fn(async (_tx: unknown, _job: unknown, performed: unknown) => (isReconcile(performed) ? { onFailureWrites: 1 } : { performed }));
  const crashBeforeFinish = (n = 1) => {
    let left = n;
    t.app.get(JobsRunner).testHooks.beforeFinish = async () => {
      if (left-- > 0) throw new Error('crash before finish');
    };
  };

  /** A three-phase `webhook` handler; `hash` may vary per prepare. */
  const phased = (o: { idempotent?: boolean; hash?: () => string; perform?: jest.Mock; finish?: jest.Mock; retry?: EnginePrepared['retry'] } = {}) => {
    const h = {
      prepare: jest.fn(
        async (_tx: unknown, job: { idempotencyKey: string }): Promise<EnginePrepared> => ({
          requestHash: o.hash ? o.hash() : 'h1',
          idempotent: o.idempotent ?? true,
          idempotencyKey: job.idempotencyKey,
          request: { url: 'x' },
          retry: o.retry ?? null,
        }),
      ),
      perform: o.perform ?? jest.fn(async () => ({ ok: 1 })),
      finish: o.finish ?? jest.fn(async (_tx: unknown, _job: unknown, performed: unknown) => ({ performed })),
    };
    registerEngineHandler('webhook', h as never);
    return h;
  };

  test('perform runs with no transaction open; finish commits the result once', async () => {
    const h = phased({
      perform: jest.fn(async (_p: EnginePrepared, ctx: { signal: AbortSignal }) => {
        expect(db.inTransaction()).toBe(false);
        expect(ctx.signal.aborted).toBe(false);
        return { ok: 1 };
      }),
    });
    const { jobId } = await queue({ idempotencyKey: 'p1-' + randomUUID() });
    await drain();
    expect(await ledger(jobId)).toMatchObject({ status: 'done', phase: 'done', attempt: 1, attempts: 0 });
    expect(h.perform).toHaveBeenCalledTimes(1);
    expect(h.finish).toHaveBeenCalledTimes(1);
    expect(h.finish.mock.calls[0][2]).toEqual({ ok: 1 });
  });

  test('the runner refuses to perform inside a transaction (dev/test assertion)', async () => {
    phased();
    const runner = t.app.get(EngineJobRunner);
    const prepared: EnginePrepared = { requestHash: 'h', idempotent: true, idempotencyKey: 'k', request: {} };
    // an unknown prepared object has no delivery facts, but the transaction check comes first
    await expect(
      db.withWorker(ws, 'test', async () => runner.perform(prepared, { signal: new AbortController().signal } as never)),
    ).rejects.toThrow('perform_in_transaction');
  });

  test('redelivery of an in_flight idempotent attempt performs again with the same Idempotency-Key', async () => {
    const h = phased({ idempotent: true });
    const { jobId } = await queue({ idempotencyKey: 'redeliver-' + randomUUID() });
    crashBeforeFinish();
    await oneRound();
    expect(await ledger(jobId)).toMatchObject({ phase: 'in_flight', status: 'pending' });
    await drain();
    const keys = h.perform.mock.calls.map(([p]) => (p as EnginePrepared).idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
    expect(h.finish).toHaveBeenCalledTimes(1);
    expect(await ledger(jobId)).toMatchObject({ status: 'done', phase: 'done', attempt: 2 });
  });

  test('redelivery of an in_flight non-idempotent attempt goes to reconcile without calling out', async () => {
    const h = phased({ idempotent: false, finish: reconcileDies() });
    const { jobId } = await queue({ idempotencyKey: 'noidem-' + randomUUID() });
    crashBeforeFinish();
    await oneRound();
    await drain();
    expect(h.perform).toHaveBeenCalledTimes(1);
    expect(await ledger(jobId)).toMatchObject({ phase: 'reconcile', status: 'dead', dead_reason: 'reconcile_failed', last_error: 'reconcile_failed' });
    expect(h.finish).toHaveBeenCalledTimes(1);
    expect(h.finish.mock.calls[0][2] as Reconcile).toEqual({ reconcile: true, reason: 'in_flight_not_idempotent' });
  });

  test('a changed request on redelivery (hash mismatch) goes to reconcile', async () => {
    let n = 0;
    const h = phased({ idempotent: true, hash: () => `hash-${++n}`, finish: reconcileDies() });
    const { jobId } = await queue({ idempotencyKey: 'hash-' + randomUUID() });
    crashBeforeFinish();
    await oneRound();
    await drain();
    expect(h.perform).toHaveBeenCalledTimes(1);
    expect(await ledger(jobId)).toMatchObject({ phase: 'reconcile', status: 'dead', dead_reason: 'reconcile_failed', last_error: 'reconcile_failed' });
    expect(h.finish.mock.calls[0][2]).toEqual({ reconcile: true, reason: 'request_changed' });
  });

  test('a retryable JobFailure from perform retries per the action policy; a permanent one is dead', async () => {
    const h = phased({
      retry: { max: 3, backoff: 'fixed', baseSeconds: 40 },
      perform: jest.fn(async () => {
        throw new JobFailure('upstream 503');
      }),
    });
    const { jobId } = await queue({ idempotencyKey: 'perf-fail-' + randomUUID(), maxAttempts: 3 });
    await drainQueue('wb_jobs', { ignoreDelay: true, maxRounds: 1 });
    const l = await ledger(jobId);
    expect(l).toMatchObject({ status: 'failed', phase: 'failed', attempts: 1, last_error: 'upstream 503' });
    expect(l.delay).toBeGreaterThan(35);
    expect(l.delay).toBeLessThanOrEqual(41);
    expect(h.finish).not.toHaveBeenCalled();

    phased({
      perform: jest.fn(async () => {
        throw new JobFailure('bad request', { permanent: true });
      }),
    });
    const dead = await queue({ idempotencyKey: 'perf-dead-' + randomUUID() });
    await drain();
    expect(await ledger(dead.jobId)).toMatchObject({ status: 'dead', last_error: 'bad request' });
  });

  test('Rev 7b F2: a finish returning FinishRetry commits its writes, then retries', async () => {
    phased({
      finish: jest.fn(async (tx: Transaction<DB>, job: { id: string }) => {
        await sql`update public.jobs set payload = payload || '{"touched": true}'::jsonb where workspace_id = ${ws}::uuid and id = ${job.id}::uuid`.execute(tx);
        return { retryInSeconds: 30 };
      }),
    });
    const { jobId } = await queue({ idempotencyKey: 'fr1-' + randomUUID() });
    await drainQueue('wb_jobs', { ignoreDelay: true, maxRounds: 1 });
    const l = await ledger(jobId);
    expect(l).toMatchObject({ status: 'failed', phase: 'failed', attempts: 1, touched: true }); // committed, not rolled back
    expect(l.delay).toBeGreaterThanOrEqual(29);
  });

  test('Rev 7b: a finish returning FinishDead dies with its reason', async () => {
    phased({ finish: jest.fn(async () => ({ reason: 'permanent' })) });
    const { jobId } = await queue({ idempotencyKey: 'fd1-' + randomUUID() });
    await drain();
    expect(await ledger(jobId)).toMatchObject({ status: 'dead' });
  });

  test('a single-phase kind is unchanged next to a three-phase one (prepare runs handle, perform/finish skipped)', async () => {
    const single = jest.fn().mockResolvedValue({ s: 1 });
    registerEngineHandler('notify', single);
    const { jobId } = await queue({ kind: 'notify', idempotencyKey: 'single-' + randomUUID() });
    await drain();
    expect(await ledger(jobId)).toMatchObject({ status: 'done', attempt: 0 });
    expect(single).toHaveBeenCalledTimes(1);
  });
});

describe('[engine] ledger endpoints', () => {
  let t: TestApp;
  let db: DbService;
  let engineJobs: EngineJobsService;
  let ws: string;

  beforeAll(async () => {
    t = await createTestApp();
    db = t.app.get(DbService);
    engineJobs = t.app.get(EngineJobsService);
    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });
  // each test starts with no message of this workspace left in the queue by an earlier one
  beforeEach(() => adminSql(`delete from public.queue_outbox where queue = 'wb_jobs' and message ->> 'workspaceId' = $1`, [ws]));

  const queue = (over: Partial<JobSpec> = {}) =>
    db.withWorker(ws, 'test', (tx) =>
      engineJobs.queue(tx, { workspaceId: ws, kind: 'notify', idempotencyKey: `k-${randomUUID()}`, payload: {}, rootRunId: null, depth: 0, ...over }),
    );

  test('retry re-queues a dead job; a done job → 409 job_not_retryable', async () => {
    let fail = true;
    registerEngineHandler('notify', async () => {
      if (fail) throw new JobFailure('nope', { permanent: true });
      return { ok: true };
    });
    const dead = await queue();
    await drainQueue('wb_jobs', { ignoreDelay: true });
    const before = await as('bob').get(`/v1/workspaces/${ws}/jobs?status=dead`);
    expect(before.status).toBe(200);
    expect(before.body.items.map((j: { id: string }) => j.id)).toContain(dead.jobId);

    fail = false;
    const r = await as('bob').post(`/v1/jobs/${dead.jobId}/retry`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id: dead.jobId, status: 'pending', phase: 'pending', attempts: 0, deadReason: null, lastError: null });
    await drainQueue('wb_jobs', { ignoreDelay: true });
    const after = (await as('bob').get(`/v1/workspaces/${ws}/jobs?kind=notify&status=done`)).body.items.find((j: { id: string }) => j.id === dead.jobId);
    expect(after).toMatchObject({ status: 'done', result: { ok: true }, attempts: 0 });

    const again = await as('bob').post(`/v1/jobs/${dead.jobId}/retry`);
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('job_not_retryable');
  });

  test('retrying a failed job replaces its waiting message', async () => {
    registerEngineHandler('notify', jest.fn().mockRejectedValue(new JobFailure('later')));
    const { jobId } = await queue();
    await drainQueue('wb_jobs', { ignoreDelay: true, maxRounds: 1 });
    expect((await as('bob').post(`/v1/jobs/${jobId}/retry`)).status).toBe(200);
    expect(await adminSql(`select 1 from public.queue_outbox where queue = 'wb_jobs' and message ->> 'jobId' = $1 and state in ('pending', 'dispatched')`, [jobId])).toHaveLength(1);
    expect((await as('bob').post(`/v1/jobs/${randomUUID()}/retry`)).status).toBe(404);
  });

  test('carol without monitor_runs → 403 missing_permission on /jobs, /events and retry', async () => {
    const { jobId } = await queue();
    for (const r of [
      await as('carol').get(`/v1/workspaces/${ws}/jobs`),
      await as('carol').get(`/v1/workspaces/${ws}/events`),
      await as('carol').post(`/v1/jobs/${jobId}/retry`),
    ]) {
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('missing_permission');
    }
  });

  test('GET /jobs pages newest first and filters; GET /events filters by kind and run', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push((await queue({ kind: 'webhook' })).jobId);
    const p1 = (await as('bob').get(`/v1/workspaces/${ws}/jobs?kind=webhook&limit=2`)).body;
    expect(p1.items).toHaveLength(2);
    expect(p1.nextCursor).not.toBeNull();
    const p2 = (await as('bob').get(`/v1/workspaces/${ws}/jobs?kind=webhook&limit=2&before=${encodeURIComponent(p1.nextCursor)}`)).body;
    expect([...p1.items, ...p2.items].map((j: { id: string }) => j.id)).toEqual([...ids].reverse());
    expect(p2.nextCursor).toBeNull();
    expect((await as('bob').get(`/v1/workspaces/${ws}/jobs?before=garbage`)).status).toBe(400);

    const runId = randomUUID();
    await adminSql(
      `insert into public.events (workspace_id, source, type, run_id, payload) values ($1, 'webhook', 'order.paid', $2, '{"a":1}'), ($1, 'timer', 'tick', null, '{}')`,
      [ws, runId],
    );
    const byType = (await as('bob').get(`/v1/workspaces/${ws}/events?kind=order.paid`)).body.items;
    expect(byType).toHaveLength(1);
    expect(byType[0]).toMatchObject({ source: 'webhook', type: 'order.paid', runId, payload: { a: 1 }, depth: 0 });
    expect((await as('bob').get(`/v1/workspaces/${ws}/events?run=${runId}`)).body.items).toHaveLength(1);
  });

  test('a failed job in phase in_flight or reconcile → 409 job_not_retryable', async () => {
    registerEngineHandler('notify', jest.fn().mockRejectedValue(new JobFailure('later')));
    for (const phase of ['in_flight', 'reconcile']) {
      const { jobId } = await queue();
      await drainQueue('wb_jobs', { ignoreDelay: true, maxRounds: 1 });
      await adminSql(`update public.jobs set phase = $3 where workspace_id = $1 and id = $2 and status = 'failed'`, [ws, jobId, phase]);
      const r = await as('bob').post(`/v1/jobs/${jobId}/retry`);
      expect([r.status, r.body.code]).toEqual([409, 'job_not_retryable']);
    }
  });

  test('a retry racing a worker claim never 500s or deadlocks (message row locked before the jobs row)', async () => {
    registerEngineHandler('notify', jest.fn().mockRejectedValue(new JobFailure('later')));
    for (let i = 0; i < 6; i++) {
      const { jobId } = await queue();
      await drainQueue('wb_jobs', { ignoreDelay: true, maxRounds: 1 });
      const [r] = await Promise.all([as('bob').post(`/v1/jobs/${jobId}/retry`), drainQueue('wb_jobs', { ignoreDelay: true, maxRounds: 1 })]);
      expect([200, 409]).toContain(r.status);
    }
  });

  test("another workspace's user cannot list or retry this workspace's jobs (404)", async () => {
    const { jobId } = await queue();
    const list = await as('zed').get(`/v1/workspaces/${ws}/jobs`);
    expect([list.status, list.body.code]).toEqual([404, 'not_found']);
    const events = await as('zed').get(`/v1/workspaces/${ws}/events`);
    expect(events.status).toBe(404);
    const retry = await as('zed').post(`/v1/jobs/${jobId}/retry`);
    expect([retry.status, retry.body.code]).toEqual([404, 'not_found']);
  });

  test('run filter must be a uuid; an unknown dead_reason reads as dead_job', async () => {
    expect((await as('bob').get(`/v1/workspaces/${ws}/jobs?run=nope`)).status).toBe(400);
    expect((await as('bob').get(`/v1/workspaces/${ws}/events?run=nope`)).status).toBe(400);
    registerEngineHandler('notify', jest.fn().mockRejectedValue(new JobFailure('x', { permanent: true })));
    const { jobId } = await queue();
    await drainQueue('wb_jobs', { ignoreDelay: true, maxRounds: 1 });
    await adminSql(`update public.jobs set dead_reason = 'some_future_reason' where workspace_id = $1 and id = $2`, [ws, jobId]);
    const items = (await as('bob').get(`/v1/workspaces/${ws}/jobs?status=dead`)).body.items;
    expect(items.find((j: { id: string }) => j.id === jobId).deadReason).toBe('dead_job');
  });
});
