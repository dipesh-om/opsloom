import { type QueueMessage, uuidv7 } from '@wb/types';
import { sql } from 'kysely';
import { DbService } from '../../src/db/db.service';
import type { JobContext } from '../../src/modules/jobs/consumer.decorator';
import { EventBus } from '../../src/modules/jobs/event-bus';
import { DEFAULT_JOBS_CONFIG, JOBS_CONFIG, type JobsConfig } from '../../src/modules/jobs/jobs.config';
import { JobsService } from '../../src/modules/jobs/jobs.service';
import { RetryLaterError } from '../../src/modules/jobs/retry-later.error';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { drainQueue } from '../support/jobs';
import { deadLetters, purgeDeadLetters, purgeOutbox } from '../support/outbox';

// Track N Task 13f (Rev 7 H10, key Rev 7b F9): EventBus listeners each run in their own savepoint and are recorded
// per listener in event_deliveries (workspace_id, idempotency_key, subscriber); a failing listener is retried and
// dead-lettered alone. Runs on the real wb_events queue through the single WbEventsConsumer.

type Impl = (m: QueueMessage, ctx: JobContext) => Promise<void>;

/** Mutable on purpose: tests lower maxAttempts and restore it. */
const config: JobsConfig = { ...DEFAULT_JOBS_CONFIG };

describe('[platform] EventBus delivery ledger', () => {
  let t: TestApp;
  let db: DbService;
  let jobs: JobsService;
  let ws: string;
  const keys: string[] = [];
  const calls = { a: 0, b: 0 };
  const impl: { a: Impl; b: Impl } = { a: async () => undefined, b: async () => undefined };

  /** Inserts an audit_log row in the listener's transaction (rolled back with its savepoint on a throw). */
  const audit = (ctx: JobContext, m: QueueMessage, action: string) =>
    sql`insert into public.audit_log (workspace_id, action, target_id) values (${m.workspaceId}::uuid, ${action}, ${m.idempotencyKey})`.execute(ctx.tx);

  async function send(key = uuidv7()): Promise<{ msgId: string; m: QueueMessage }> {
    keys.push(key);
    const m: QueueMessage = { workspaceId: ws, kind: 'row.created', jobId: uuidv7(), idempotencyKey: key, depth: 0, rootRunId: null, payload: {} };
    const msgId = await db.withWorker(ws, 'req-test', (tx) => jobs.enqueue(tx, m));
    return { msgId, m };
  }
  // one delivery round of every due wb_events message (a retry is a new generation, picked up by the next call)
  const run = () => drainQueue('wb_events', { ignoreDelay: true, maxRounds: 1 });
  const queuedOf = (key: string) =>
    adminSql<{ msg_id: string; generation: number; ahead: number }>(
      `select id::text msg_id, generation, extract(epoch from available_at - clock_timestamp())::float8 ahead from public.queue_outbox
       where queue = 'wb_events' and state in ('pending', 'dispatched') and message->>'idempotencyKey' = $1`,
      [key],
    );
  const deliveries = (key: string) =>
    adminSql<{ subscriber: string; status: string; attempts: number; last_error: string | null }>(
      `select subscriber, status, attempts, last_error from public.event_deliveries where workspace_id = $1 and idempotency_key = $2 and subscriber in ('a', 'b') order by subscriber`, // (real subscribers such as collab.follows also see row.created)
      [ws, key],
    );
  const audited = async (key: string) =>
    (await adminSql<{ action: string }>(`select action from public.audit_log where workspace_id = $1 and target_id = $2 order by id`, [ws, key])).map(
      (r) => r.action,
    );
  const deadLettersOf = async (key: string) =>
    (await deadLetters([key])).map((r) => ({ message: r.message as Record<string, unknown> & { message: QueueMessage; subscriber: string } }));

  beforeAll(async () => {
    t = await createTestApp({ providers: [{ provide: JOBS_CONFIG, useValue: config }] });
    db = t.app.get(DbService);
    jobs = t.app.get(JobsService);
    ws = (await makeWorkspace('alice')).id;
    const bus = t.app.get(EventBus);
    // (subscribers normally register in onModuleInit; nothing has been claimed from wb_events before this point)
    bus.subscribe(
      'row.created',
      async (m, ctx) => {
        if (m.workspaceId !== ws) return;
        calls.a++;
        await impl.a(m, ctx);
      },
      { subscriber: 'a' },
    );
    bus.subscribe(
      'row.created',
      async (m, ctx) => {
        if (m.workspaceId !== ws) return;
        calls.b++;
        await impl.b(m, ctx);
      },
      { subscriber: 'b' },
    );
  });

  beforeEach(async () => {
    // (also an earlier test's kept message, which would run again under ignoreDelay)
    // `run()` counts every due message, so one an earlier spec in the same run left for another workspace would inflate it: clear the whole queue
    await purgeOutbox('wb_events');
    config.maxAttempts = DEFAULT_JOBS_CONFIG.maxAttempts;
    calls.a = 0;
    calls.b = 0;
    impl.a = async (m, ctx) => void (await audit(ctx, m, 'a'));
    impl.b = async (m, ctx) => void (await audit(ctx, m, 'b'));
  });

  afterAll(async () => {
    await purgeDeadLetters(keys);
    await purgeOutbox('wb_events', { idempotencyKeys: keys });
    await dropCreatedWorkspaces();
    await t?.close();
    await closeAdminSql();
  });

  test("(Review Focus 8) a failing listener's writes roll back to its savepoint; the other listener's writes commit", async () => {
    impl.a = async (m, ctx) => {
      await audit(ctx, m, 'a');
      throw new Error('boom');
    };
    const { m } = await send();
    expect(await run()).toBe(1);
    expect(await audited(m.idempotencyKey)).toEqual(['b']);
    expect(await deliveries(m.idempotencyKey)).toEqual([
      { subscriber: 'a', status: 'failed', attempts: 1, last_error: 'boom' },
      { subscriber: 'b', status: 'done', attempts: 0, last_error: null },
    ]);
    expect(await queuedOf(m.idempotencyKey)).toHaveLength(1); // kept for a's retry
  });

  test('a listener whose SQL error aborted the transaction is contained by its savepoint', async () => {
    impl.a = async (_m, ctx) => void (await sql`select 1 / 0`.execute(ctx.tx));
    const { m } = await send();
    await run();
    expect(await audited(m.idempotencyKey)).toEqual(['b']);
    expect((await deliveries(m.idempotencyKey)).map((d) => [d.subscriber, d.status])).toEqual([
      ['a', 'failed'],
      ['b', 'done'],
    ]);
  });

  test('the retry runs only the failed listener', async () => {
    impl.a = async () => {
      throw new Error('boom');
    };
    const { m } = await send();
    await run();
    expect(calls).toEqual({ a: 1, b: 1 });
    impl.a = async (mm, ctx) => void (await audit(ctx, mm, 'a'));
    expect(await run()).toBe(1);
    expect(calls).toEqual({ a: 2, b: 1 });
    expect((await deliveries(m.idempotencyKey)).map((d) => [d.subscriber, d.status, d.attempts])).toEqual([
      ['a', 'done', 1],
      ['b', 'done', 0],
    ]);
    expect(await audited(m.idempotencyKey)).toEqual(['b', 'a']);
    expect(await queuedOf(m.idempotencyKey)).toHaveLength(0); // everyone done: the message is deleted
  });

  test('a listener that keeps failing is dead-lettered alone', async () => {
    config.maxAttempts = 3;
    impl.a = async () => {
      throw new Error('always');
    };
    const { m } = await send();
    for (let i = 0; i < 3; i++) expect(await run()).toBe(1);
    expect(await run()).toBe(0);
    expect(calls).toEqual({ a: 3, b: 1 });
    expect(await deliveries(m.idempotencyKey)).toEqual([
      { subscriber: 'a', status: 'dead', attempts: 3, last_error: 'always' },
      { subscriber: 'b', status: 'done', attempts: 0, last_error: null },
    ]);
    const dls = await deadLettersOf(m.idempotencyKey);
    expect(dls).toHaveLength(1);
    expect(dls[0].message).toMatchObject({ queue: 'wb_events', subscriber: 'a', error: 'always', attempts: 3, reason: 'max_attempts', message: m });
    expect(await queuedOf(m.idempotencyKey)).toHaveLength(0);
  });

  test('duplicate delivery of a fully delivered message runs nobody', async () => {
    const { m } = await send();
    await run();
    expect(calls).toEqual({ a: 1, b: 1 });
    // the same QueueMessage sent again (new outbox row, same idempotencyKey)
    await db.withWorker(ws, 'req-test', (tx) => jobs.enqueue(tx, m));
    expect(await run()).toBe(1);
    expect(calls).toEqual({ a: 1, b: 1 });
    expect(await queuedOf(m.idempotencyKey)).toHaveLength(0);
    expect(await audited(m.idempotencyKey)).toEqual(['a', 'b']);
  });

  test('(Rev 7b F9) a DLQ re-send does not redeliver to a listener that already succeeded', async () => {
    config.maxAttempts = 2;
    impl.a = async () => {
      throw new Error('always');
    };
    const { m, msgId } = await send();
    await run();
    await run();
    expect((await deliveries(m.idempotencyKey)).map((d) => [d.subscriber, d.status])).toEqual([
      ['a', 'dead'],
      ['b', 'done'],
    ]);
    const [dl] = await deadLettersOf(m.idempotencyKey);
    expect(dl.message.subscriber).toBe('a');

    // the documented replay (platform.md): reset the dead listener's row and re-send DeadLetter.message, in one transaction
    impl.a = async (mm, ctx) => void (await audit(ctx, mm, 'a'));
    const replayedId = await db.withWorker(ws, 'req-replay', async (tx) => {
      await sql`
        update public.event_deliveries set status = 'pending', attempts = 0
        where (workspace_id, idempotency_key, subscriber) = (${dl.message.message.workspaceId}::uuid, ${dl.message.message.idempotencyKey}, ${dl.message.subscriber})`.execute(tx);
      return jobs.enqueue(tx, dl.message.message);
    });
    expect(replayedId).not.toBe(msgId);
    expect(await run()).toBe(1);
    expect(calls).toEqual({ a: 3, b: 1 });
    const rows = await deliveries(m.idempotencyKey);
    expect(rows.map((d) => [d.subscriber, d.status])).toEqual([
      ['a', 'done'],
      ['b', 'done'],
    ]);
    const [{ n }] = await adminSql<{ n: string }>(
      `select count(*) n from public.event_deliveries where workspace_id = $1 and idempotency_key in ($2, $3, $4) and subscriber in ('a', 'b')`,
      [ws, m.idempotencyKey, msgId, replayedId],
    );
    expect(Number(n)).toBe(2); // exactly the two rows for the key, none keyed by a msg_id
  });

  test('(Rev 7b F9) a keepMessage re-send (a new generation) still finds the ledger rows', async () => {
    let failures = 1;
    impl.a = async () => {
      if (failures-- > 0) throw new Error('once');
    };
    const { m, msgId } = await send();
    await run();
    const [kept] = await queuedOf(m.idempotencyKey);
    expect(kept.msg_id !== msgId || kept.generation > 0).toBe(true); // a kept re-send: a fresh row or a new generation
    expect(kept.ahead).toBeLessThanOrEqual(10); // backoffSeconds(1): full jitter under 5 * 2^1
    await run();
    expect(calls).toEqual({ a: 2, b: 1 });
    expect((await deliveries(m.idempotencyKey)).map((d) => [d.subscriber, d.status, d.attempts])).toEqual([
      ['a', 'done', 1],
      ['b', 'done', 0],
    ]);
    expect(await queuedOf(m.idempotencyKey)).toHaveLength(0);
  });

  test('a listener paused with countsAsAttempt false stays pending, keeps its attempts, and the message is kept for the delay', async () => {
    impl.a = async () => {
      throw new RetryLaterError(30, 'queue_depth_pause', { countsAsAttempt: false });
    };
    const { m } = await send();
    await run();
    expect(await deliveries(m.idempotencyKey)).toEqual([
      { subscriber: 'a', status: 'pending', attempts: 0, last_error: 'queue_depth_pause' },
      { subscriber: 'b', status: 'done', attempts: 0, last_error: null },
    ]);
    const [kept] = await queuedOf(m.idempotencyKey);
    expect(kept.ahead).toBeGreaterThan(25);
    expect(kept.ahead).toBeLessThanOrEqual(30);
  });
});
