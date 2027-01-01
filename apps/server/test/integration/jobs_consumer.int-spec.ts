import { type QueueMessage, uuidv7 } from '@wb/types';
import { sql } from 'kysely';
import { ENV, parseEnv } from '../../src/config/env';
import { DbService } from '../../src/db/db.service';
import { CircuitOpenError } from '../../src/modules/jobs/circuit-open.error';
import { consumerMetadataOf, type JobContext, QueueConsumer, type QueueHandler } from '../../src/modules/jobs/consumer.decorator';
import { DeadJobError } from '../../src/modules/jobs/dead-job.error';
import { EventBus } from '../../src/modules/jobs/event-bus';
import { DEFAULT_JOBS_CONFIG, JOBS_CONFIG, type JobsConfig } from '../../src/modules/jobs/jobs.config';
import { JobsRunner } from '../../src/modules/jobs/jobs.runner';
import { JobsService } from '../../src/modules/jobs/jobs.service';
import { DLQ_OF, QUEUE_OF_KIND, type QueueName } from '../../src/modules/jobs/queues';
import { RetryLaterError } from '../../src/modules/jobs/retry-later.error';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { drainQueue } from '../support/jobs';
import { outboxDepth, outboxRows, purgeDeadLetters, purgeOutbox, sendToOutbox } from '../support/outbox';
import { BullmqRunner, DeadLetteredError, DeliveryUnresolvedError } from '../../src/modules/jobs/bullmq-runner';

// Track N Task 5: the queue consumer framework (outbox + BullMQ delivery, driven in-process by `drainQueue`) — claim, handle, retry, dead-letter, jobs ledger, EventBus fan-out.
// Runs on the idle `wb_platform` queue (no app consumer; queue names are CHECK-constrained, so no custom test queue) so no real consumer interferes.

const TEST_QUEUE = 'wb_platform' as QueueName;

type Impl = (msg: QueueMessage, ctx: JobContext) => Promise<unknown>;

@QueueConsumer(TEST_QUEUE, { kinds: ['test.run'] })
class TestConsumer implements QueueHandler {
  impl: Impl = async () => ({ ok: true });
  handled = 0;
  dead: { msg: QueueMessage; error: string; ctx: JobContext }[] = [];
  async handle(msg: QueueMessage, ctx: JobContext): Promise<unknown> {
    this.handled++;
    return this.impl(msg, ctx);
  }
  async onDead(msg: QueueMessage, error: string, ctx: JobContext): Promise<void> {
    this.dead.push({ msg, error, ctx });
  }
}

/** Mutable on purpose: individual tests shorten the visibility timeout and restore it. */
const config: JobsConfig = {
  ...DEFAULT_JOBS_CONFIG,
  routes: { ...QUEUE_OF_KIND, 'test.run': TEST_QUEUE, 'test.orphan': TEST_QUEUE },
  dlqOf: { ...DLQ_OF, [TEST_QUEUE]: 'wb_dlq' },
};

const handler = new TestConsumer();

/** Seconds until the live outbox row is due again (a retry / pause writes a new generation under the same id); null when no live row. */
const vtAhead = async (msgId: string): Promise<number | null> => {
  const [row] = await adminSql<{ s: number }>(
    `select extract(epoch from available_at - clock_timestamp())::float8 s from public.queue_outbox where id = $1::uuid and state in ('pending', 'dispatched')`,
    [msgId],
  );
  return row ? row.s : null;
};
const makeDue = (msgId: string) => adminSql(`update public.queue_outbox set available_at = clock_timestamp() where id = $1::uuid and state = 'pending'`, [msgId]);
const queued = (): Promise<number> => outboxDepth(TEST_QUEUE);
const run = (opts: { ignoreDelay?: boolean } = {}): Promise<number> => drainQueue(TEST_QUEUE, { maxRounds: 1, ...opts });
const jobRow = async (ws: string, jobId: string) =>
  (
    await adminSql<{ status: string; attempts: number; result: unknown; last_error: string | null; run_after: Date; dead_reason: string | null }>(
      `select status, attempts, result, last_error, run_after, dead_reason from public.jobs where workspace_id = $1 and id = $2`,
      [ws, jobId],
    )
  )[0];
const deadLetterOf = async (key: string) =>
  (await adminSql<{ message: Record<string, unknown> }>(`select message from public.dead_letters where message->'message'->>'idempotencyKey' = $1`, [key]))[0]
    ?.message;

describe('[platform] job consumer framework', () => {
  let t: TestApp;
  let db: DbService;
  let jobs: JobsService;
  let runner: JobsRunner;
  let bull: BullmqRunner;
  let ws: string;
  const keys: string[] = [];

  /** Enqueues a message for `ws` (with a `jobs` ledger row unless `ledger: false`) and returns its ids. */
  async function send(opts: { kind?: string; ledger?: boolean; workspaceId?: string } = {}) {
    const workspaceId = opts.workspaceId ?? ws;
    const kind = opts.kind ?? 'test.run';
    const jobId = uuidv7();
    const idempotencyKey = uuidv7();
    keys.push(idempotencyKey);
    if (opts.ledger !== false) {
      await adminSql(`insert into public.jobs (workspace_id, id, kind, queue, idempotency_key) values ($1, $2, $3, $4, $5)`, [
        workspaceId, jobId, kind, config.routes[kind], idempotencyKey,
      ]);
    }
    const m: QueueMessage = { workspaceId, kind, jobId, idempotencyKey, depth: 0, rootRunId: null, payload: { n: 1 } };
    const msgId = await db.withWorker(workspaceId, 'req-test', (tx) => jobs.enqueue(tx, m));
    return { msgId, jobId, m };
  }

  /** The envelope's recorded-failure counter, as if `n` earlier deliveries had failed without reaching a final outcome. */
  const setAttempts = (msgId: string, n: number) =>
    adminSql(`update public.queue_outbox set message = jsonb_set(message, '{_wbAttempts}', to_jsonb($2::int)) where id = $1::uuid`, [msgId, n]);

  /** A delivery the relay dispatched whose worker died: BullMQ redelivers the same generation with `stalledCounter` incremented. */
  async function redeliver(msgId: string, stalledCounter: number): Promise<void> {
    await adminSql(`update public.queue_outbox set state = 'dispatched', dispatched_at = now() where id = $1::uuid and state in ('pending', 'dispatched')`, [msgId]);
    const [row] = await outboxRows(TEST_QUEUE, undefined, { workspaceId: ws });
    const r = (await outboxRows(TEST_QUEUE, 'dispatched', { workspaceId: ws })).find((x) => x.id === msgId) ?? row;
    try {
      await bull.process(TEST_QUEUE, { data: { workspaceId: ws, id: msgId, generation: r.generation, queue: TEST_QUEUE, message: r.message }, stalledCounter } as never);
    } catch (e) {
      if (!(e instanceof DeadLetteredError) && !(e instanceof DeliveryUnresolvedError)) throw e;
    }
  }

  beforeAll(async () => {
    t = await createTestApp({
      providers: [
        { provide: JOBS_CONFIG, useValue: config },
        { provide: TestConsumer, useValue: handler },
      ],
    });
    db = t.app.get(DbService);
    jobs = t.app.get(JobsService);
    runner = t.app.get(JobsRunner);
    bull = t.app.get(BullmqRunner);
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
  });

  beforeEach(async () => {
    await purgeOutbox(TEST_QUEUE, { workspaceId: ws });
    handler.impl = async () => ({ ok: true });
    handler.handled = 0;
    handler.dead = [];
  });

  afterAll(async () => {
    await purgeDeadLetters(keys);
    await purgeOutbox('wb_events', { idempotencyKeys: keys });
    await purgeOutbox(TEST_QUEUE, { workspaceId: ws });
    await dropCreatedWorkspaces();
    await t?.close();
    await closeAdminSql();
  });

  test('the test consumer is discovered from a provider value', () => {
    expect(consumerMetadataOf(handler)?.queue).toBe(TEST_QUEUE);
  });

  test('a handled message is deleted and its jobs row becomes done with the result', async () => {
    const { jobId } = await send();
    expect(await run()).toBe(1);
    expect(await queued()).toBe(0);
    expect(await jobRow(ws, jobId)).toMatchObject({ status: 'done', attempts: 0, result: { ok: true } });
  });

  test("a throwing handler's writes roll back and the message is retried", async () => {
    const { msgId, jobId } = await send();
    handler.impl = async (_m, ctx) => {
      await sql`insert into public.audit_log (workspace_id, action) values (${ws}::uuid, 'test.rollback')`.execute(ctx.tx);
      throw new Error('boom');
    };
    expect(await run()).toBe(1);
    const [{ n }] = await adminSql<{ n: string }>(`select count(*) n from public.audit_log where workspace_id = $1 and action = 'test.rollback'`, [ws]);
    expect(Number(n)).toBe(0);
    const ahead = await vtAhead(msgId);
    expect(ahead).not.toBeNull();
    expect(ahead as number).toBeGreaterThanOrEqual(-1); // full jitter after failure 1: [0, 10) s (Task 13c)
    expect(ahead as number).toBeLessThanOrEqual(10.5);
    const row = await jobRow(ws, jobId);
    expect(row).toMatchObject({ status: 'failed', attempts: 1, last_error: 'boom' });
    expect(row.run_after.getTime()).toBeGreaterThan(Date.now() - 5_000);

    // the retry sees a clean state and succeeds
    await makeDue(msgId);
    const seen: number[] = [];
    handler.impl = async (_m, ctx) => {
      seen.push(ctx.attempt);
      const r = await sql<{ n: string }>`select count(*) n from public.audit_log where action = 'test.rollback'`.execute(ctx.tx);
      return { audit: Number(r.rows[0].n) };
    };
    expect(await run()).toBe(1);
    expect(seen).toEqual([2]);
    expect(await jobRow(ws, jobId)).toMatchObject({ status: 'done', attempts: 1, result: { audit: 0 } });
  });

  // Task 13c (Rev 7 H7) replaces Task 5's "backoff doubles per attempt" and "after 5 attempts" cases.
  test('failure delay stays within the full-jitter bound per attempt', async () => {
    const { msgId } = await send();
    handler.impl = async () => {
      throw new Error('boom');
    };
    for (let n = 1; n <= 6; n++) {
      await makeDue(msgId);
      expect(await run()).toBe(1);
      const ahead = (await vtAhead(msgId)) as number;
      expect(ahead).toBeGreaterThanOrEqual(-1);
      expect(ahead).toBeLessThanOrEqual(Math.min(3600, 5 * 2 ** n) + 1);
    }
  });

  test('after 10 attempts the message moves to wb_dlq and jobs.status is dead', async () => {
    const { msgId, jobId, m } = await send();
    handler.impl = async () => {
      throw new Error('boom');
    };
    for (let i = 0; i < 9; i++) {
      await makeDue(msgId);
      expect(await run()).toBe(1);
    }
    expect(await queued()).toBe(1);
    expect(await jobRow(ws, jobId)).toMatchObject({ status: 'failed', attempts: 9 });
    await makeDue(msgId);
    expect(await run()).toBe(1);
    expect(await queued()).toBe(0);
    const dl = await deadLetterOf(m.idempotencyKey);
    expect(dl).toMatchObject({ queue: TEST_QUEUE, message: m, error: 'boom', attempts: 10, reason: 'max_attempts' });
    expect(await jobRow(ws, jobId)).toMatchObject({ status: 'dead', attempts: 10, last_error: 'boom', dead_reason: 'max_attempts' });
  });

  test('jobs.max_attempts on the ledger row overrides the default', async () => {
    const { msgId, jobId, m } = await send();
    await adminSql(`update public.jobs set max_attempts = 3 where workspace_id = $1 and id = $2`, [ws, jobId]);
    handler.impl = async () => {
      throw new Error('boom');
    };
    for (let i = 0; i < 3; i++) {
      await makeDue(msgId);
      expect(await run()).toBe(1);
    }
    expect(await queued()).toBe(0);
    expect(await deadLetterOf(m.idempotencyKey)).toMatchObject({ attempts: 3, reason: 'max_attempts' });
    expect(await jobRow(ws, jobId)).toMatchObject({ status: 'dead', attempts: 3, dead_reason: 'max_attempts' });
    expect(handler.handled).toBe(3);
  });

  test('without a ledger row the message dead-letters after JOBS_CONFIG.maxAttempts failures', async () => {
    const { msgId, m } = await send({ ledger: false });
    handler.impl = async () => {
      throw new Error('boom');
    };
    for (let i = 0; i < config.maxAttempts; i++) {
      await makeDue(msgId);
      expect(await run()).toBe(1);
    }
    expect(await queued()).toBe(0);
    expect(await deadLetterOf(m.idempotencyKey)).toMatchObject({ attempts: 10, reason: 'max_attempts' });
  });

  test('RetryLaterError delay wins when larger than the backoff (Retry-After honoured)', async () => {
    const { msgId, jobId } = await send();
    handler.impl = async () => {
      throw new RetryLaterError(600, 'rate limited');
    };
    expect(await run()).toBe(1);
    expect(Math.round((await vtAhead(msgId)) as number)).toBe(600);
    const row = await jobRow(ws, jobId);
    expect(row).toMatchObject({ status: 'failed', attempts: 1, last_error: 'rate limited' });
    expect(Math.abs((row.run_after.getTime() - Date.now()) / 1000 - 600)).toBeLessThan(5);
  });

  test('RetryLaterError with replaceBackoff waits exactly delaySeconds', async () => {
    const { msgId, jobId } = await send();
    await adminSql(`update public.jobs set attempts = 8 where workspace_id = $1 and id = $2`, [ws, jobId]);
    handler.impl = async () => {
      throw new RetryLaterError(3, 'fixed', { replaceBackoff: true });
    };
    expect(await run()).toBe(1);
    const ahead = (await vtAhead(msgId)) as number;
    expect(ahead).toBeGreaterThan(1.5); // (backoffSeconds(9) alone could be up to 2559 s)
    expect(ahead).toBeLessThanOrEqual(3.5);
  });

  test('CircuitOpenError retries after the open window with last_error circuit_open', async () => {
    const { msgId, jobId } = await send();
    handler.impl = async () => {
      throw new CircuitOpenError(45, 'erp.post');
    };
    expect(await run()).toBe(1);
    expect(await vtAhead(msgId)).toBeGreaterThanOrEqual(44); // the same row id, a new generation due after the open window
    const row = await jobRow(ws, jobId);
    expect(row).toMatchObject({ status: 'pending', attempts: 0, last_error: 'circuit_open: erp.post' });
    expect((row.run_after.getTime() - Date.now()) / 1000).toBeGreaterThanOrEqual(40);
    expect(handler.dead).toHaveLength(0);
  });

  test('a RetryLaterError with countsAsAttempt false consumes no attempt', async () => {
    const { jobId, m } = await send();
    const seen: number[] = [];
    handler.impl = async (_m, ctx) => {
      seen.push(ctx.attempt);
      if (seen.length <= 12) throw new RetryLaterError(30, 'queue_depth_pause', { countsAsAttempt: false });
      return { ok: true };
    };
    for (let i = 0; i < 12; i++) expect(await run({ ignoreDelay: true })).toBe(1);
    expect(await queued()).toBe(1);
    expect(await deadLetterOf(m.idempotencyKey)).toBeUndefined();
    expect(await jobRow(ws, jobId)).toMatchObject({ status: 'pending', attempts: 0, last_error: 'queue_depth_pause' });
    expect(await run({ ignoreDelay: true })).toBe(1);
    expect(seen).toEqual(Array(13).fill(1)); // a pause consumes no attempt: every redelivery is attempt 1
    expect(await queued()).toBe(0);
    expect(await jobRow(ws, jobId)).toMatchObject({ status: 'done', attempts: 0, result: { ok: true } });
    expect(handler.dead).toHaveLength(0);
  });

  test('a paused message without a ledger row never dead-letters for the pause', async () => {
    const { m } = await send({ ledger: false });
    let calls = 0;
    handler.impl = async () => {
      calls++;
      if (calls <= config.maxAttempts + 2) throw new RetryLaterError(30, 'queue_depth_pause', { countsAsAttempt: false });
      return null;
    };
    for (let i = 0; i < config.maxAttempts + 3; i++) expect(await run({ ignoreDelay: true })).toBe(1);
    expect(await queued()).toBe(0);
    expect(await deadLetterOf(m.idempotencyKey)).toBeUndefined();
    expect(handler.dead).toHaveLength(0);
  });

  test('jobs.attempts counts failures only', async () => {
    const first = await send();
    expect(await run()).toBe(1);
    expect(await jobRow(ws, first.jobId)).toMatchObject({ status: 'done', attempts: 0 });

    const { msgId, jobId } = await send();
    let calls = 0;
    handler.impl = async () => {
      if (++calls <= 2) throw new Error('boom');
      return { ok: true };
    };
    for (let i = 0; i < 3; i++) {
      await makeDue(msgId);
      expect(await run()).toBe(1);
    }
    expect(await jobRow(ws, jobId)).toMatchObject({ status: 'done', attempts: 2, result: { ok: true } });
  });

  test('failures before a pause still count: the pause re-send does not reset jobs.attempts', async () => {
    const { jobId, m } = await send();
    await adminSql(`update public.jobs set max_attempts = 3 where workspace_id = $1 and id = $2`, [ws, jobId]);
    const script = ['boom', 'boom', 'pause', 'boom'];
    handler.impl = async () => {
      const step = script.shift();
      if (step === 'pause') throw new RetryLaterError(1, 'queue_depth_pause', { countsAsAttempt: false });
      throw new Error(step ?? 'unexpected');
    };
    for (let i = 0; i < 4; i++) expect(await run({ ignoreDelay: true })).toBe(1);
    expect(await queued()).toBe(0);
    expect(await deadLetterOf(m.idempotencyKey)).toMatchObject({ attempts: 3, reason: 'max_attempts' });
    expect(await jobRow(ws, jobId)).toMatchObject({ status: 'dead', attempts: 3 });
  });

  test('DeadJobError dead-letters on the first attempt', async () => {
    const { jobId, m } = await send();
    handler.impl = async () => {
      throw new DeadJobError('initiator disabled');
    };
    expect(await run()).toBe(1);
    expect(await queued()).toBe(0);
    expect(await deadLetterOf(m.idempotencyKey)).toMatchObject({ error: 'initiator disabled', attempts: 1, reason: 'dead_job' });
    expect(await jobRow(ws, jobId)).toMatchObject({ status: 'dead', attempts: 1, dead_reason: 'dead_job' });
  });

  test('RetryLaterError(delaySeconds) overrides the backoff for that attempt', async () => {
    const { msgId, jobId } = await send();
    handler.impl = async () => {
      throw new RetryLaterError(30, 'upstream busy');
    };
    expect(await run()).toBe(1);
    expect(Math.round((await vtAhead(msgId)) as number)).toBe(30);
    expect(await jobRow(ws, jobId)).toMatchObject({ status: 'failed', attempts: 1, last_error: 'upstream busy' });
  });

  test("a handler's onDead runs when the message dead-letters (max attempts or DeadJobError)", async () => {
    const first = await send();
    handler.impl = async () => {
      throw new DeadJobError('gone');
    };
    await run();
    expect(handler.dead).toHaveLength(1);
    expect(handler.dead[0]).toMatchObject({ msg: first.m, error: 'gone', ctx: { msgId: first.msgId, attempt: 1, queue: TEST_QUEUE } });

    const second = await send();
    handler.impl = async () => {
      throw new Error('boom');
    };
    for (let i = 0; i < 10; i++) {
      await makeDue(second.msgId);
      await run();
    }
    expect(handler.dead).toHaveLength(2);
    expect(handler.dead[1]).toMatchObject({ msg: second.m, error: 'boom', ctx: { attempt: 10 } });
  });

  test('a message with no consumer is dead-lettered with error no_consumer', async () => {
    const { m, jobId } = await send({ kind: 'test.orphan' });
    expect(await run()).toBe(1);
    expect(await queued()).toBe(0);
    expect(await deadLetterOf(m.idempotencyKey)).toMatchObject({ queue: TEST_QUEUE, message: m, error: 'no_consumer' });
    expect(await jobRow(ws, jobId)).toMatchObject({ status: 'dead', last_error: 'no_consumer' });
    expect(handler.handled).toBe(0);
  });
  test('a claimed body that is not a QueueMessage is dead-lettered as invalid_message without a handler', async () => {
    const marker = uuidv7();
    await sendToOutbox(TEST_QUEUE, { workspaceId: ws, kind: 'test.run', marker });
    try {
      expect(await run()).toBe(1);
      expect(await queued()).toBe(0);
      expect(handler.handled).toBe(0);
      const [dl] = await adminSql<{ message: Record<string, unknown> }>(`select message from public.dead_letters where message->'message'->>'marker' = $1`, [marker]);
      expect(dl?.message).toMatchObject({ queue: TEST_QUEUE, error: 'invalid_message', attempts: 1 });
    } finally {
      await adminSql(`delete from public.dead_letters where message->'message'->>'marker' = $1`, [marker]);
    }
  });

  test('the single wb_events consumer only dispatches; EventBus subscribers see row.created without their own @QueueConsumer', async () => {
    const bus = t.app.get(EventBus);
    const calls: string[] = [];
    // (subscribers normally register in onModuleInit; nothing has been claimed from wb_events before this point)
    bus.subscribe('row.created', async (m) => {
      if (m.workspaceId === ws) calls.push('d');
    });
    bus.subscribe('row.created', async (m, ctx) => {
      if (m.workspaceId === ws) calls.push(`p:${ctx.queue}`);
    });
    const { m } = await send({ kind: 'row.created', ledger: false });
    await drainQueue('wb_events');
    expect(calls).toEqual(['d', 'p:wb_events']);
    expect(await outboxDepth('wb_events', { idempotencyKeys: [m.idempotencyKey] })).toBe(0);
  });

  test('a delivery that never reported back is redelivered by BullMQ (stalled) with attempt 2', async () => {
    const { msgId } = await send();
    const attempts: number[] = [];
    handler.impl = async (_m, ctx) => {
      attempts.push(ctx.attempt);
      return null;
    };
    await redeliver(msgId, 1);
    expect(attempts).toEqual([2]);
    expect(await vtAhead(msgId)).toBeNull();
  });

  test('a delivery whose claim was lost (the row moved to another generation) rolls back its writes and records nothing', async () => {
    const { msgId, jobId } = await send();
    handler.impl = async (_m, ctx) => {
      await sql`insert into public.audit_log (workspace_id, action) values (${ws}::uuid, 'test.claim_lost')`.execute(ctx.tx);
      // another worker claims the message meanwhile (as if this delivery's visibility timeout had run out)
      await adminSql(`update public.queue_outbox set generation = generation + 1 where id = $1::uuid`, [msgId]);
      return { ok: true };
    };
    expect(await run()).toBe(1);
    const [{ n }] = await adminSql<{ n: string }>(`select count(*) n from public.audit_log where workspace_id = $1 and action = 'test.claim_lost'`, [ws]);
    expect(Number(n)).toBe(0);
    expect(await queued()).toBe(1); // left to the worker that owns it now
    expect(await jobRow(ws, jobId)).toMatchObject({ status: 'pending', attempts: 0, result: null });
  });

  test('a failing delivery whose claim was lost records no failure (the new owner decides)', async () => {
    const { msgId, jobId } = await send();
    handler.impl = async () => {
      await adminSql(`update public.queue_outbox set generation = generation + 1 where id = $1::uuid`, [msgId]);
      throw new Error('boom');
    };
    expect(await run()).toBe(1);
    expect((await outboxRows(TEST_QUEUE, undefined, { workspaceId: ws })).map((r) => [r.id, r.generation, r.state])).toEqual([[msgId, 1, 'dispatched']]); // not moved to a retry generation
    expect(await jobRow(ws, jobId)).toMatchObject({ status: 'pending', attempts: 0, last_error: null });
    expect(handler.dead).toHaveLength(0);
  });

  test('a message redelivered past maxAttempts (its worker died every time) is dead-lettered without running the handler', async () => {
    const { msgId, jobId, m } = await send();
    await setAttempts(msgId, 10);
    expect(await run()).toBe(1); // delivery 11 of this message; jobs.max_attempts is 10
    expect(handler.handled).toBe(0);
    expect(await queued()).toBe(0);
    // the 10 deliveries that never reported back count as failures
    expect(await deadLetterOf(m.idempotencyKey)).toMatchObject({ error: 'max_attempts_exceeded', attempts: 10, reason: 'max_attempts' });
    expect(await jobRow(ws, jobId)).toMatchObject({ status: 'dead', attempts: 10, dead_reason: 'max_attempts' });
    expect(handler.dead).toHaveLength(1);
  });

  test("the redelivery guard uses the job's max_attempts (a raised limit is not cut short)", async () => {
    const { msgId, jobId } = await send();
    await adminSql(`update public.jobs set max_attempts = 20 where workspace_id = $1 and id = $2`, [ws, jobId]);
    await setAttempts(msgId, 14);
    expect(await run()).toBe(1);
    expect(handler.handled).toBe(1);
    expect(await jobRow(ws, jobId)).toMatchObject({ status: 'done', attempts: 0 });

    const low = await send();
    await adminSql(`update public.jobs set max_attempts = 3 where workspace_id = $1 and id = $2`, [ws, low.jobId]);
    await setAttempts(low.msgId, 3);
    expect(await run()).toBe(1);
    expect(handler.handled).toBe(1); // not run again
    expect(await jobRow(ws, low.jobId)).toMatchObject({ status: 'dead', attempts: 3, dead_reason: 'max_attempts' });
  });

  test('a throwing onDead after a DeadJobError is retried in the dead-letter step only (the handler runs once), then the message is dead-lettered anyway', async () => {
    const { msgId, jobId, m } = await send();
    handler.impl = async () => {
      throw new DeadJobError('gone');
    };
    const onDead = jest.spyOn(handler, 'onDead').mockImplementation(async (_m, _e, ctx) => {
      await sql`insert into public.audit_log (workspace_id, action) values (${ws}::uuid, 'test.on_dead')`.execute(ctx.tx);
      throw new Error('onDead broken');
    });
    try {
      let deliveries = 0;
      while ((await queued()) > 0 && deliveries < 30) {
        await makeDue(msgId);
        deliveries += await run();
      }
      // one delivery: the dead-letter transaction is retried in-process (1 + 3 rounds), the last without onDead's writes
      expect(deliveries).toBe(1);
      expect(onDead).toHaveBeenCalledTimes(1 + 3);
      expect(handler.handled).toBe(1);
      expect(await deadLetterOf(m.idempotencyKey)).toMatchObject({ attempts: 1, reason: 'dead_job' });
      expect(await jobRow(ws, jobId)).toMatchObject({ status: 'dead', dead_reason: 'dead_job', attempts: 1 });
      const [{ n }] = await adminSql<{ n: string }>(`select count(*) n from public.audit_log where workspace_id = $1 and action = 'test.on_dead'`, [ws]);
      expect(Number(n)).toBe(0); // onDead's own writes rolled back
    } finally {
      onDead.mockRestore();
    }
  });

  test('a throwing onDead on a redelivered-past-max message is retried for a bounded number of deliveries, then the message is dead-lettered anyway', async () => {
    const { msgId, jobId, m } = await send();
    await setAttempts(msgId, 10);
    const onDead = jest.spyOn(handler, 'onDead').mockImplementation(async (_m, _e, ctx) => {
      await sql`insert into public.audit_log (workspace_id, action) values (${ws}::uuid, 'test.on_dead')`.execute(ctx.tx);
      throw new Error('onDead broken');
    });
    try {
      let deliveries = 0;
      while ((await queued()) > 0 && deliveries < 30) {
        await redeliver(msgId, deliveries); // the rolled-back delivery recorded nothing: BullMQ's stall redelivery is the next one
        deliveries++;
      }
      // deliveries 11, 12, 13 of the message (jobs.max_attempts 10 + 3 extra): the first two roll back, the last dead-letters
      expect(deliveries).toBe(3);
      expect(onDead).toHaveBeenCalledTimes(3);
      expect(handler.handled).toBe(0);
      expect(await deadLetterOf(m.idempotencyKey)).toMatchObject({ reason: 'max_attempts' });
      expect(await jobRow(ws, jobId)).toMatchObject({ status: 'dead', dead_reason: 'max_attempts' });
      const [{ n }] = await adminSql<{ n: string }>(`select count(*) n from public.audit_log where workspace_id = $1 and action = 'test.on_dead'`, [ws]);
      expect(Number(n)).toBe(0);
    } finally {
      onDead.mockRestore();
    }
  });

  // (deleted: 'a long handler is not delivered twice (heartbeat extends vt)': there is no visibility timeout; BullMQ renews its worker lock)

  test('handlers run with worker claims for the message workspace only', async () => {
    await send();
    const seen: { total: number; foreign: number }[] = [];
    handler.impl = async (m, ctx) => {
      const r = await sql<{ total: string; foreign: string }>`
        select count(*) total, count(*) filter (where workspace_id <> ${m.workspaceId}::uuid) "foreign" from public.workspace_members`.execute(ctx.tx);
      seen.push({ total: Number(r.rows[0].total), foreign: Number(r.rows[0].foreign) });
      expect(ctx.requestId).toBe(`job:${TEST_QUEUE}:${ctx.msgId}`);
      return null;
    };
    expect(await run()).toBe(1);
    expect(seen).toEqual([{ total: 2, foreign: 0 }]);
  });

  test('drainQueue loops rounds until the queue is empty and returns the total processed', async () => {
    await send();
    await send();
    await send();
    expect(await drainQueue(TEST_QUEUE)).toBe(3);
    expect(await drainQueue(TEST_QUEUE)).toBe(0);
  });

  test('drainQueue with ignoreDelay claims messages that are not due yet', async () => {
    const { msgId } = await send();
    await adminSql(`update public.queue_outbox set available_at = clock_timestamp() + interval '1 hour' where id = $1::uuid`, [msgId]);
    expect(await drainQueue(TEST_QUEUE)).toBe(0);
    expect(await drainQueue(TEST_QUEUE, { ignoreDelay: true })).toBe(1);
  });

  // (deleted: 'runOnce refuses a queue that is not configured': runOnce is gone from the delivery path; queue names are CHECK-constrained)
});
