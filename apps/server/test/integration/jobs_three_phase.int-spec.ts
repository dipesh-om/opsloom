import { Logger } from '@nestjs/common';
import { type QueueMessage, uuidv7 } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import type { Pool } from 'pg';
import { DbService, PG_POOL } from '../../src/db/db.service';
import type { DB } from '../../src/db/schema.generated';
import { CircuitOpenError } from '../../src/modules/jobs/circuit-open.error';
import { type JobContext, QueueConsumer, type QueueHandler } from '../../src/modules/jobs/consumer.decorator';
import type { FinishDead, FinishRetry } from '../../src/modules/jobs/finish-retry';
import { DEFAULT_JOBS_CONFIG, JOBS_CONFIG, type JobsConfig } from '../../src/modules/jobs/jobs.config';
import { JobsRunner } from '../../src/modules/jobs/jobs.runner';
import { MetricsService } from '../../src/modules/health/metrics.service';
import { JobsService } from '../../src/modules/jobs/jobs.service';
import { DLQ_OF, QUEUE_OF_KIND, type QueueName } from '../../src/modules/jobs/queues';
import { RetryLaterError } from '../../src/modules/jobs/retry-later.error';
import { isReconcile, type PerformContext, type PreparedBase, type Reconcile } from '../../src/modules/jobs/three-phase';
import { BullmqRunner, DeadLetteredError, DeliveryUnresolvedError } from '../../src/modules/jobs/bullmq-runner';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { drainQueue } from '../support/jobs';
import { type Mocks, startMocks } from '../support/mocks';
import { outboxRows, purgeDeadLetters, purgeOutbox, redeliverAbandoned } from '../support/outbox';

// Track N Task 13d (Rev 7 H1, H9; Rev 7b F2, F8): three-phase queue handlers — prepare (tx) → perform (no tx) →
// finish (tx, fenced) — FinishRetry / FinishDead, idempotent redelivery, reconcile, and the maximum job age.
// Review Focus 6 (no transaction held across perform; a lost connection in finish does not duplicate an upstream
// effect) and 10 (a FinishRetry keeps its integration_calls row and breaker record).
// Runs on the idle `wb_platform` queue (queue names are CHECK-constrained; no app consumer), driven in-process by `drainQueue`. The perform phase calls the
// mock server's `POST /__mock/effects` with `Idempotency-Key: PerformContext.idempotencyKey`.

const TEST_QUEUE = 'wb_platform' as QueueName;
const OP_KEY = 'test.effects';

interface Prepared extends PreparedBase {
  body: unknown;
}
type Outcome =
  { class: 'ok'; status: number; effectId: number; replayed: boolean } | { class: 'retryable'; status: number } | { class: 'unknown'; error: string };

let mocks: Mocks;

/** The upstream call: POST /__mock/effects; 5xx → retryable, a dropped socket → unknown. */
async function callEffects(prepared: Prepared, ctx: PerformContext): Promise<Outcome> {
  let res: Response;
  try {
    res = await fetch(`${mocks.url}/__mock/effects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': ctx.idempotencyKey },
      body: JSON.stringify(prepared.body),
      signal: ctx.signal,
    });
  } catch (err) {
    return { class: 'unknown', error: (err as Error).message };
  }
  if (res.status >= 500) return { class: 'retryable', status: res.status };
  const body = (await res.json()) as { effect: { id: number }; replayed: boolean };
  return { class: 'ok', status: res.status, effectId: body.effect.id, replayed: body.replayed };
}

@QueueConsumer(TEST_QUEUE, { kinds: ['test.call'] })
class ThreePhaseConsumer implements QueueHandler<Prepared, Outcome> {
  idempotent = true;
  retryInSeconds = 120;
  /** Per-test overrides; each defaults to the plain behaviour below. */
  onPrepare: ((tx: Transaction<DB>, msg: QueueMessage, ctx: JobContext) => Promise<Prepared | null | undefined>) | null = null;
  onPerform: ((prepared: Prepared, ctx: PerformContext) => Promise<Outcome | undefined>) | null = null;
  onFinish: ((tx: Transaction<DB>, result: Outcome | Reconcile, msg: QueueMessage, ctx: JobContext) => Promise<unknown>) | null = null;
  prepares = 0;
  performs = 0;
  finishes: (Outcome | Reconcile)[] = [];
  dead: { msg: QueueMessage; error: string }[] = [];
  onDeadImpl: ((ctx: JobContext) => Promise<void>) | null = null;

  async prepare(tx: Transaction<DB>, msg: QueueMessage, ctx: JobContext): Promise<Prepared | null> {
    this.prepares++;
    const own = await this.onPrepare?.(tx, msg, ctx);
    if (own !== undefined) return own;
    return { requestHash: `h:${JSON.stringify(msg.payload)}`, idempotent: this.idempotent, body: msg.payload };
  }

  async perform(prepared: Prepared, ctx: PerformContext): Promise<Outcome> {
    this.performs++;
    const own = await this.onPerform?.(prepared, ctx);
    if (own !== undefined) return own;
    return callEffects(prepared, ctx);
  }

  async finish(tx: Transaction<DB>, result: Outcome | Reconcile, msg: QueueMessage, ctx: JobContext): Promise<unknown> {
    this.finishes.push(result);
    if (this.onFinish) {
      const own = await this.onFinish(tx, result, msg, ctx);
      if (own !== undefined) return own;
    }
    return plainFinish(tx, result, msg, this.idempotent, this.retryInSeconds);
  }

  async onDead(msg: QueueMessage, error: string, ctx: JobContext): Promise<void> {
    await this.onDeadImpl?.(ctx);
    this.dead.push({ msg, error });
  }
}

/** The action's on_failure write (a marker row). */
const onFailure = (tx: Transaction<DB>, ws: string, why: string) =>
  sql`insert into public.audit_log (workspace_id, action, data) values (${ws}::uuid, 'test.on_failure', ${JSON.stringify({ why })}::jsonb)`.execute(
    tx,
  );

/** Like O's finishCall: one integration_calls row + a breaker record per attempt, then done / FinishRetry / on_failure. */
async function plainFinish(
  tx: Transaction<DB>,
  result: Outcome | Reconcile,
  msg: QueueMessage,
  idempotent: boolean,
  retryIn: number,
): Promise<unknown> {
  const ws = msg.workspaceId;
  if (isReconcile(result)) {
    await onFailure(tx, ws, result.reason);
    return { reconciled: result.reason };
  }
  const ok = result.class === 'ok';
  await sql`
    insert into public.integration_calls (workspace_id, operation_key, context, ok, status_code, output)
    values (${ws}::uuid, ${OP_KEY}, 'test', ${ok}, ${'status' in result ? result.status : null}, ${JSON.stringify({ job: msg.jobId })}::jsonb)`.execute(
    tx,
  );
  await sql`
    insert into public.circuit_breakers (workspace_id, operation_key, consecutive_failures) values (${ws}::uuid, ${OP_KEY}, ${ok ? 0 : 1})
    on conflict (workspace_id, operation_key) do update
      set consecutive_failures = case when ${ok} then 0 else public.circuit_breakers.consecutive_failures + 1 end`.execute(tx);
  if (result.class === 'ok') return { effectId: result.effectId };
  if (result.class === 'retryable') return { retryInSeconds: retryIn } satisfies FinishRetry;
  // unknown outcome: an idempotent operation retries with the same key; a non-idempotent one takes on_failure
  if (idempotent) return { retryInSeconds: 1 } satisfies FinishRetry;
  await onFailure(tx, ws, 'unknown_outcome');
  return { unknownOutcome: true };
}

@QueueConsumer(TEST_QUEUE, { kinds: ['test.single'] })
class SingleConsumer implements QueueHandler {
  impl: (msg: QueueMessage, ctx: JobContext) => Promise<unknown> = async () => ({ single: true });
  dead: string[] = [];
  async handle(msg: QueueMessage, ctx: JobContext): Promise<unknown> {
    return this.impl(msg, ctx);
  }
  async onDead(_msg: QueueMessage, error: string): Promise<void> {
    this.dead.push(error);
  }
}

/** Mutable on purpose: tests shorten the visibility timeout or change max_age and restore it. */
const config: JobsConfig = {
  ...DEFAULT_JOBS_CONFIG,
  routes: { ...QUEUE_OF_KIND, 'test.call': TEST_QUEUE, 'test.single': TEST_QUEUE },
  dlqOf: { ...DLQ_OF, [TEST_QUEUE]: 'wb_dlq' },
};
const baseConfig = { ...config };

const handler = new ThreePhaseConsumer();
const single = new SingleConsumer();

interface JobRow {
  status: string;
  phase: string;
  attempt: number;
  attempts: number;
  request_hash: string | null;
  dead_reason: string | null;
  last_error: string | null;
  result: unknown;
}
const jobRow = async (ws: string, jobId: string): Promise<JobRow> =>
  (
    await adminSql<JobRow>(
      `select status, phase, attempt, attempts, request_hash, dead_reason, last_error, result from public.jobs where workspace_id = $1 and id = $2`,
      [ws, jobId],
    )
  )[0];
/** The live (pending / dispatched) outbox rows of the test queue for this spec's workspace; `ahead` = seconds until due. */
const queued = async (): Promise<{ msg_id: string; state: string; generation: number; ahead: number }[]> =>
  adminSql(
    `select id::text msg_id, state, generation, extract(epoch from available_at - clock_timestamp())::float8 ahead from public.queue_outbox
     where queue = $1 and state in ('pending', 'dispatched') order by created_at, id`,
    [TEST_QUEUE],
  );
/** What the repair sweep + the clock do: abandoned (still dispatched) deliveries go back to pending, and every pending row is due now. */
const makeDue = async () => {
  await redeliverAbandoned(TEST_QUEUE);
  await adminSql(`update public.queue_outbox set available_at = clock_timestamp() where queue = $1 and state = 'pending'`, [TEST_QUEUE]);
};
const run = (): Promise<number> => drainQueue(TEST_QUEUE, { maxRounds: 1 });
const count = async (q: string, params: unknown[]): Promise<number> => Number((await adminSql<{ n: string }>(q, params))[0].n);
const callsOf = (ws: string) => count(`select count(*) n from public.integration_calls where workspace_id = $1 and operation_key = $2`, [ws, OP_KEY]);
const onFailures = (ws: string) => count(`select count(*) n from public.audit_log where workspace_id = $1 and action = 'test.on_failure'`, [ws]);
const breakerFailures = async (ws: string): Promise<number | undefined> =>
  (
    await adminSql<{ n: number }>(`select consecutive_failures n from public.circuit_breakers where workspace_id = $1 and operation_key = $2`, [
      ws,
      OP_KEY,
    ])
  )[0]?.n;
const deadLetterOf = async (key: string) =>
  (
    await adminSql<{ message: Record<string, unknown> }>(`select message from public.dead_letters where message->'message'->>'idempotencyKey' = $1`, [key])
  ).map((r) => r.message);
const effectCalls = async (): Promise<{ headers: Record<string, string> }[]> =>
  (await mocks.requests('/__mock/effects')) as { headers: Record<string, string> }[];
/** Updates a jobs row without the touch trigger resetting updated_at (the stale-in-flight case). */
const rawJobUpdate = (setClause: string, ws: string, jobId: string) =>
  adminSql(
    `begin; set local session_replication_role = replica; update public.jobs set ${setClause} where workspace_id = '${ws}' and id = '${jobId}'; commit;`,
  );

describe('[platform] three-phase job handlers', () => {
  let t: TestApp;
  let db: DbService;
  let jobs: JobsService;
  let runner: JobsRunner;
  let bull: BullmqRunner;
  let pool: Pool;
  let ws: string;
  const keys: string[] = [];

  /** Enqueues a message for `ws` (with a `jobs` row unless `ledger: false`). */
  async function send(opts: { kind?: string; ledger?: boolean; payload?: Record<string, unknown>; maxAttempts?: number; ageHours?: number } = {}) {
    const kind = opts.kind ?? 'test.call';
    const jobId = opts.ledger === false ? '' : uuidv7();
    const idempotencyKey = uuidv7();
    keys.push(idempotencyKey);
    if (opts.ledger !== false) {
      await adminSql(
        `insert into public.jobs (workspace_id, id, kind, queue, idempotency_key, max_attempts, created_at)
         values ($1, $2, $3, $4, $5, $6, now() - make_interval(hours => $7))`,
        [ws, jobId, kind, TEST_QUEUE, idempotencyKey, opts.maxAttempts ?? 10, opts.ageHours ?? 0],
      );
    }
    const m: QueueMessage = { workspaceId: ws, kind, jobId, idempotencyKey, depth: 0, rootRunId: null, payload: opts.payload ?? { n: 1 } };
    const msgId = await db.withWorker(ws, 'req-test', (tx) => jobs.enqueue(tx, m));
    return { msgId, jobId, key: idempotencyKey, m };
  }

  /** BullMQ's stalled redelivery of a dispatched row (its worker died): same generation, `stalledCounter` incremented. */
  async function redeliverStalled(msgId: string, stalledCounter: number): Promise<void> {
    const r = (await outboxRows(TEST_QUEUE, 'dispatched')).find((x) => x.id === msgId);
    if (!r) throw new Error('redeliverStalled: the row is not dispatched');
    try {
      await bull.process(TEST_QUEUE, { data: { workspaceId: ws, id: msgId, generation: r.generation, queue: TEST_QUEUE, message: r.message }, stalledCounter } as never);
    } catch (e) {
      if (!(e instanceof DeadLetteredError) && !(e instanceof DeliveryUnresolvedError)) throw e;
    }
  }

  beforeAll(async () => {
    mocks = await startMocks();
    t = await createTestApp({
      providers: [
        { provide: JOBS_CONFIG, useValue: config },
        { provide: ThreePhaseConsumer, useValue: handler },
        { provide: SingleConsumer, useValue: single },
      ],
    });
    db = t.app.get(DbService);
    jobs = t.app.get(JobsService);
    runner = t.app.get(JobsRunner);
    bull = t.app.get(BullmqRunner);
    pool = t.app.get<Pool>(PG_POOL);
    ws = (await makeWorkspace('alice')).id;
  });

  beforeEach(async () => {
    await purgeOutbox(TEST_QUEUE);
    await mocks.reset();
    Object.assign(config, baseConfig);
    Object.assign(handler, {
      idempotent: true,
      retryInSeconds: 120,
      onPrepare: null,
      onPerform: null,
      onFinish: null,
      prepares: 0,
      performs: 0,
      finishes: [],
      dead: [],
      onDeadImpl: null,
    });
    single.impl = async () => ({ single: true });
    single.dead = [];
    runner.testHooks.beforeFinish = undefined;
    await adminSql(`delete from public.integration_calls where workspace_id = $1`, [ws]);
    await adminSql(`delete from public.circuit_breakers where workspace_id = $1`, [ws]);
    await adminSql(`delete from public.audit_log where workspace_id = $1 and action = 'test.on_failure'`, [ws]);
  });

  afterAll(async () => {
    await purgeDeadLetters(keys);
    await purgeOutbox(TEST_QUEUE);
    await dropCreatedWorkspaces();
    await t?.close();
    await closeAdminSql();
    await mocks?.close();
  });

  test('no transaction is open while perform runs', async () => {
    // the probe is not vacuous: a transaction held open by this app shows up as `idle in transaction`
    const heldProbe = await db.withWorker(ws, 'probe', async (tx) => {
      await sql`select 1`.execute(tx);
      return count(`select count(*) n from pg_stat_activity where usename = 'wb_service' and state like 'idle in transaction%'`, []);
    });
    expect(heldProbe).toBeGreaterThanOrEqual(1);

    const { jobId } = await send();
    const seen: { checkedOut: number; idleInTx: number }[] = [];
    handler.onPerform = async () => {
      seen.push({
        // in-process: no pooled client is checked out (so no transaction of this app is open)
        checkedOut: pool.totalCount - pool.idleCount,
        // database side: no server backend is sitting in a transaction
        idleInTx: await count(`select count(*) n from pg_stat_activity where usename = 'wb_service' and state like 'idle in transaction%'`, []),
      });
      return undefined;
    };
    expect(await run()).toBe(1);
    expect(seen).toEqual([{ checkedOut: 0, idleInTx: 0 }]);
    expect((await jobRow(ws, jobId)).phase).toBe('done');
  });

  test('prepare commits phase in_flight, attempt 1 and request_hash before perform starts', async () => {
    const { jobId } = await send({ payload: { n: 7 } });
    let during: JobRow | null = null;
    handler.onPerform = async () => {
      during = await jobRow(ws, jobId);
      return undefined;
    };
    await run();
    expect(during).toMatchObject({ phase: 'in_flight', attempt: 1, request_hash: 'h:{"n":7}', status: 'pending', attempts: 0 });
  });

  test('finish writes phase done, deletes the message and records the result', async () => {
    const { jobId, key } = await send();
    expect(await run()).toBe(1);
    expect(await queued()).toEqual([]);
    const row = await jobRow(ws, jobId);
    expect(row).toMatchObject({ status: 'done', phase: 'done', attempt: 1, attempts: 0 });
    expect(row.result).toEqual({ effectId: expect.any(Number) });
    expect(await callsOf(ws)).toBe(1);
    const [call] = await effectCalls();
    expect(call.headers['idempotency-key']).toBe(key);
    expect(handler.finishes).toHaveLength(1);
  });

  test('redelivery of an in_flight idempotent job re-sends the same Idempotency-Key; one upstream effect', async () => {
    const { jobId, key } = await send();
    // the worker "crashes" after perform, before finish: nothing recorded, the claim stays until its vt
    runner.testHooks.beforeFinish = async () => {
      throw new Error('ProcessCrash');
    };
    await run();
    expect(await jobRow(ws, jobId)).toMatchObject({ phase: 'in_flight', attempt: 1, attempts: 0, status: 'pending' });
    expect(handler.finishes).toHaveLength(0);

    runner.testHooks.beforeFinish = undefined;
    await makeDue();
    expect(await run()).toBe(1);
    const calls = await effectCalls();
    expect(calls.map((c) => c.headers['idempotency-key'])).toEqual([key, key]);
    expect(await mocks.effects()).toEqual({ calls: 2, distinct: 1 });
    expect(await jobRow(ws, jobId)).toMatchObject({ phase: 'done', status: 'done', attempt: 2, attempts: 0 });
    expect(await callsOf(ws)).toBe(1);
  });

  test('redelivery of an in_flight non-idempotent job goes to reconcile, not a blind retry', async () => {
    handler.idempotent = false;
    const { jobId } = await send();
    runner.testHooks.beforeFinish = async () => {
      throw new Error('ProcessCrash');
    };
    await run();
    runner.testHooks.beforeFinish = undefined;
    await makeDue();
    await run();
    expect(handler.performs).toBe(1);
    expect((await effectCalls()).length).toBe(1);
    expect(handler.finishes).toEqual([{ reconcile: true, reason: 'in_flight_not_idempotent' }]);
    expect(await onFailures(ws)).toBe(1);
    expect(await jobRow(ws, jobId)).toMatchObject({ phase: 'done', status: 'done', result: { reconciled: 'in_flight_not_idempotent' } });
    expect(await queued()).toEqual([]);
  });

  test('a changed request on redelivery reconciles (request_changed)', async () => {
    const { jobId } = await send();
    runner.testHooks.beforeFinish = async () => {
      throw new Error('ProcessCrash');
    };
    await run();
    runner.testHooks.beforeFinish = undefined;
    handler.onPrepare = async (_tx, msg) => ({ requestHash: 'something-else', idempotent: true, body: msg.payload });
    await makeDue();
    await run();
    expect(handler.performs).toBe(1);
    expect(handler.finishes).toEqual([{ reconcile: true, reason: 'request_changed' }]);
    expect(await jobRow(ws, jobId)).toMatchObject({ phase: 'done', result: { reconciled: 'request_changed' } });
  });

  test('partition: the connection is killed in finish → finish retried in-process, no duplicate upstream effect', async () => {
    const { jobId } = await send();
    let kills = 0;
    handler.onFinish = async (tx) => {
      if (kills >= 1) return undefined;
      kills++;
      const r = await sql<{ pid: number }>`select pg_backend_pid() pid`.execute(tx);
      await adminSql(`select pg_terminate_backend($1)`, [r.rows[0].pid]);
      await new Promise((res) => setTimeout(res, 100));
      return undefined; // plainFinish now runs on the dead connection and fails
    };
    expect(await run()).toBe(1);
    expect(kills).toBe(1);
    expect(handler.finishes.length).toBe(2); // the kept result, finished again
    expect(handler.performs).toBe(1);
    expect(await jobRow(ws, jobId)).toMatchObject({ phase: 'done', status: 'done', attempt: 1, attempts: 0 });
    expect(await callsOf(ws)).toBe(1); // the write-back exactly once
    expect(await mocks.effects()).toEqual({ calls: 1, distinct: 1 });
    expect(await queued()).toEqual([]);
  });

  test('partition that outlasts the finish retries → redelivered, idempotent re-send, still one effect', async () => {
    const { jobId } = await send();
    let kills = 0;
    handler.onFinish = async (tx) => {
      if (kills >= 4) return undefined;
      kills++;
      const r = await sql<{ pid: number }>`select pg_backend_pid() pid`.execute(tx);
      await adminSql(`select pg_terminate_backend($1)`, [r.rows[0].pid]);
      await new Promise((res) => setTimeout(res, 100));
      return undefined;
    };
    await run();
    expect(kills).toBe(4); // the first finish + 3 in-process retries
    expect(await jobRow(ws, jobId)).toMatchObject({ phase: 'in_flight', attempt: 1, attempts: 0 });
    const [msg] = await queued();
    expect(msg.state).toBe('dispatched'); // not re-sent early: only the repair sweep / a stall redelivery brings it back

    await makeDue();
    await run();
    expect(await mocks.effects()).toEqual({ calls: 2, distinct: 1 });
    expect(await jobRow(ws, jobId)).toMatchObject({ phase: 'done', status: 'done', attempt: 2 });
    expect(await callsOf(ws)).toBe(1);
  }, 45_000);

  test('a stale finish (attempt moved on) writes nothing', async () => {
    const { jobId } = await send();
    const warn = jest.spyOn(Logger.prototype, 'warn');
    handler.onPerform = async () => {
      await adminSql(`update public.jobs set attempt = attempt + 1 where workspace_id = $1 and id = $2`, [ws, jobId]);
      return undefined;
    };
    try {
      await run();
      expect(handler.finishes).toHaveLength(0);
      expect(await callsOf(ws)).toBe(0);
      expect(await jobRow(ws, jobId)).toMatchObject({ phase: 'in_flight', attempt: 2, status: 'pending', attempts: 0 });
      expect((await queued()).length).toBe(1); // left to whoever owns the attempt now
      expect(warn.mock.calls.some(([m]) => String(m).includes('stale_finish'))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  test('a job dead-lettered by a poisoned redelivery while an earlier delivery is still in perform is not finished as done', async () => {
    const { jobId, key, msgId } = await send({ maxAttempts: 1 });
    handler.onPerform = async () => {
      // the worker looked dead: BullMQ stall-redelivers the row (delivery 2 > max_attempts 1) and it is dead-lettered without running prepare
      await redeliverStalled(msgId, 1);
      return undefined;
    };
    await run();
    expect(handler.finishes).toHaveLength(0); // the late finish is stale: nothing written, no second onDead
    expect(await callsOf(ws)).toBe(0);
    expect(await jobRow(ws, jobId)).toMatchObject({ status: 'dead', dead_reason: 'max_attempts' });
    expect(handler.dead).toHaveLength(1);
    expect(await deadLetterOf(key)).toHaveLength(1);
    expect(await queued()).toEqual([]);
  });

  test('reconcile_jobs marks an in_flight job older than 3× vt as reconcile; a non-idempotent one is finished with stale_in_flight', async () => {
    handler.idempotent = false;
    const { jobId } = await send();
    await rawJobUpdate(`phase = 'in_flight', attempt = 1, request_hash = 'h:{"n":1}', updated_at = now() - interval '4 minutes'`, ws, jobId);
    await adminSql(`select private.reconcile_jobs()`);
    expect((await jobRow(ws, jobId)).phase).toBe('reconcile');
    await run();
    expect(handler.performs).toBe(0);
    expect(handler.finishes).toEqual([{ reconcile: true, reason: 'stale_in_flight' }]);
    expect(await jobRow(ws, jobId)).toMatchObject({ phase: 'done', status: 'done', attempt: 2, result: { reconciled: 'stale_in_flight' } });
  });

  test('[engine] a stale in-flight idempotent job (reconcile_jobs) is performed again, not reconciled', async () => {
    const { jobId } = await send();
    await rawJobUpdate(`phase = 'in_flight', attempt = 1, request_hash = 'h:{"n":1}', updated_at = now() - interval '4 minutes'`, ws, jobId);
    await adminSql(`select private.reconcile_jobs()`);
    expect((await jobRow(ws, jobId)).phase).toBe('reconcile');
    await run();
    expect(handler.performs).toBe(1);
    expect(await jobRow(ws, jobId)).toMatchObject({ phase: 'done', status: 'done', attempt: 2 });
  });

  test('single-phase handle(tx) handlers still work unchanged', async () => {
    const { jobId } = await send({ kind: 'test.single' });
    expect(await run()).toBe(1);
    expect(await jobRow(ws, jobId)).toMatchObject({ status: 'done', attempts: 0, result: { single: true } });
    expect(await queued()).toEqual([]);
  });

  test('a three-phase message without a jobs row runs all phases and writes no jobs row; prepare → null acks', async () => {
    const before = await count(`select count(*) n from public.jobs where workspace_id = $1`, [ws]);
    await send({ ledger: false });
    expect(await run()).toBe(1);
    expect(handler.performs).toBe(1);
    expect(handler.finishes).toHaveLength(1);
    expect(await callsOf(ws)).toBe(1);
    expect(await queued()).toEqual([]);
    expect(await count(`select count(*) n from public.jobs where workspace_id = $1`, [ws])).toBe(before);

    // prepare → null: the message is acked, perform/finish skipped (with and without a ledger row)
    handler.onPrepare = async () => null;
    await send({ ledger: false });
    const { jobId } = await send();
    expect(await run()).toBe(2);
    expect(handler.performs).toBe(1);
    expect(handler.finishes).toHaveLength(1);
    expect(await queued()).toEqual([]);
    expect(await jobRow(ws, jobId)).toMatchObject({ status: 'done', phase: 'done', attempt: 0 });
  });

  test('a duplicate delivery of a done job is acknowledged without running prepare', async () => {
    const { jobId } = await send();
    await rawJobUpdate(`phase = 'done', status = 'done'`, ws, jobId);
    expect(await run()).toBe(1);
    expect(handler.prepares).toBe(0);
    expect(await queued()).toEqual([]);
  });

  test('a throwing perform is a failed attempt: phase failed, retried with a fresh prepare', async () => {
    const { jobId } = await send();
    handler.onPerform = async () => {
      throw new Error('upstream exploded');
    };
    await run();
    expect(await jobRow(ws, jobId)).toMatchObject({ phase: 'failed', status: 'failed', attempts: 1, attempt: 1, last_error: 'upstream exploded' });
    handler.onPerform = null;
    await makeDue();
    await run();
    expect(await jobRow(ws, jobId)).toMatchObject({ phase: 'done', status: 'done', attempts: 1, attempt: 2 });
  });

  test('a hanging perform is aborted through its signal before the visibility timeout', async () => {
    config.visibilityTimeoutSeconds = 7; // → perform deadline 2 s
    const { jobId } = await send();
    let aborted = false;
    handler.onPerform = (_p, ctx) =>
      new Promise<never>(() => {
        ctx.signal.addEventListener('abort', () => {
          aborted = true;
        });
      });
    const t0 = Date.now();
    await run();
    expect(Date.now() - t0).toBeLessThan(6_000);
    expect(aborted).toBe(true);
    expect(await jobRow(ws, jobId)).toMatchObject({ phase: 'failed', status: 'failed', attempts: 1, last_error: 'perform_timeout' });
  });

  test('a hanging non-idempotent perform stays in_flight (outcome unknown): the next delivery reconciles, never re-sends', async () => {
    config.visibilityTimeoutSeconds = 7; // → perform deadline 2 s (+ 2 s grace)
    handler.idempotent = false;
    const { jobId } = await send();
    handler.onPerform = () => new Promise<never>(() => undefined); // ignores its signal
    await run();
    expect(await jobRow(ws, jobId)).toMatchObject({ phase: 'in_flight', status: 'failed', attempts: 1, last_error: 'perform_timeout' });
    handler.onPerform = null;
    await makeDue();
    await run();
    expect(handler.performs).toBe(1);
    expect(handler.finishes).toEqual([{ reconcile: true, reason: 'in_flight_not_idempotent' }]);
    expect(await jobRow(ws, jobId)).toMatchObject({ phase: 'done', status: 'done' });
  });

  test('a perform that honours its abort signal hands its own outcome to finish', async () => {
    config.visibilityTimeoutSeconds = 7;
    handler.idempotent = false;
    const { jobId } = await send();
    handler.onPerform = (_p, ctx) =>
      new Promise<Outcome>((resolve) => ctx.signal.addEventListener('abort', () => resolve({ class: 'unknown', error: 'aborted' })));
    await run();
    expect(handler.finishes).toEqual([{ class: 'unknown', error: 'aborted' }]);
    expect(await onFailures(ws)).toBe(1);
    expect(await jobRow(ws, jobId)).toMatchObject({ phase: 'done', status: 'done', result: { unknownOutcome: true } });
  });

  test('prepare → null leaves jobs.result as prepare wrote it; a dead job\'s stray delivery is acknowledged unrun', async () => {
    const { jobId } = await send();
    handler.onPrepare = async (tx, msg) => {
      await sql`update public.jobs set result = '{"single": 1}'::jsonb where workspace_id = ${msg.workspaceId}::uuid and id = ${msg.jobId}::uuid`.execute(tx);
      return null;
    };
    await run();
    expect(await jobRow(ws, jobId)).toMatchObject({ status: 'done', phase: 'done', result: { single: 1 } });

    handler.onPrepare = null;
    handler.prepares = 0;
    const dead = await send();
    await rawJobUpdate(`status = 'dead', dead_reason = 'max_attempts', phase = 'failed'`, ws, dead.jobId);
    expect(await run()).toBe(1);
    expect(handler.prepares).toBe(0);
    expect(await queued()).toEqual([]);
    expect(await jobRow(ws, dead.jobId)).toMatchObject({ status: 'dead', phase: 'failed' });
  });

  describe('FinishRetry, FinishDead and maximum job age', () => {
    test('a FinishRetry whose row moved to another generation meanwhile still keeps its delay and the finish writes', async () => {
      const { jobId, msgId } = await send();
      await mocks.fault({ method: 'POST', path: '/__mock/effects', status: 503, times: 1 });
      handler.onPerform = async (prepared, ctx) => {
        // another delivery took over the row (a new generation) but has not reached its prepare yet
        await adminSql(`update public.queue_outbox set generation = generation + 1 where id = $1::uuid`, [msgId]);
        return callEffects(prepared, ctx);
      };
      await run();
      const row = await jobRow(ws, jobId);
      expect(row).toMatchObject({ phase: 'failed', status: 'failed', attempts: 1, last_error: 'finish_retry' });
      expect(await callsOf(ws)).toBe(1);
      const left = await queued();
      expect(left).toHaveLength(1);
      expect(left[0].msg_id).toBe(msgId); // the same row id: a retry is a new generation, never a fresh copy
      expect(left[0].ahead).toBeGreaterThanOrEqual(118);
    });

    test('a finish returning FinishRetry keeps its integration_calls row and breaker record, marks the job failed and re-sends after the delay', async () => {
      const { jobId } = await send();
      await mocks.fault({ method: 'POST', path: '/__mock/effects', status: 503, times: 1 });
      await run();
      expect(await callsOf(ws)).toBe(1);
      expect(await breakerFailures(ws)).toBe(1);
      expect(await jobRow(ws, jobId)).toMatchObject({ phase: 'failed', status: 'failed', attempts: 1, attempt: 1, last_error: 'finish_retry' });
      const [msg] = await queued();
      expect(msg.ahead).toBeGreaterThanOrEqual(118); // max(120, backoffSeconds(1) < 10)
      expect(msg.ahead).toBeLessThanOrEqual(121);

      await makeDue();
      await run();
      expect(await callsOf(ws)).toBe(2); // both attempts kept
      expect(await breakerFailures(ws)).toBe(0);
      expect(await jobRow(ws, jobId)).toMatchObject({ phase: 'done', status: 'done', attempts: 1, attempt: 2 });
      expect(await queued()).toEqual([]);
    });

    test('FinishRetry at max_attempts dead-letters with dead_reason max_attempts and keeps the last finish writes', async () => {
      const { jobId, key } = await send({ maxAttempts: 2 });
      await mocks.fault({ method: 'POST', path: '/__mock/effects', status: 503, times: 2 });
      await run();
      await makeDue();
      await run();
      expect(await jobRow(ws, jobId)).toMatchObject({ status: 'dead', dead_reason: 'max_attempts', attempts: 2, last_error: 'finish_retry' });
      expect(await callsOf(ws)).toBe(2);
      expect(handler.dead).toHaveLength(1);
      const dlq = await deadLetterOf(key);
      expect(dlq).toHaveLength(1);
      expect(dlq[0]).toMatchObject({ queue: TEST_QUEUE, attempts: 2, reason: 'max_attempts' });
      expect(await queued()).toEqual([]);
    });

    test('an idempotent operation with an unknown outcome retries with the same Idempotency-Key', async () => {
      const { jobId, key } = await send();
      await mocks.fault({ method: 'POST', path: '/__mock/effects', times: 1, drop: true });
      await run();
      expect(await jobRow(ws, jobId)).toMatchObject({ phase: 'failed', status: 'failed', attempts: 1 });
      await makeDue();
      await run();
      const calls = await effectCalls();
      expect(calls.map((c) => c.headers['idempotency-key'])).toEqual([key, key]);
      expect(await mocks.effects()).toEqual({ calls: 2, distinct: 1 });
      expect(await jobRow(ws, jobId)).toMatchObject({ phase: 'done', status: 'done' });
    });

    test('a non-idempotent operation with an unknown outcome goes to reconcile (on_failure), never re-performed', async () => {
      handler.idempotent = false;
      const { jobId } = await send();
      await mocks.fault({ method: 'POST', path: '/__mock/effects', times: 1, drop: true });
      await run();
      expect((await effectCalls()).length).toBe(1);
      expect(await jobRow(ws, jobId)).toMatchObject({ phase: 'done', status: 'done', result: { unknownOutcome: true } });
      expect(await onFailures(ws)).toBe(1);
      expect(await queued()).toEqual([]);
    });

    test('a throw from finish still rolls back everything', async () => {
      const { jobId } = await send();
      handler.onFinish = async (tx, result, msg) => {
        await plainFinish(tx, result, msg, true, 120);
        throw new Error('finish bug');
      };
      await run();
      expect(await callsOf(ws)).toBe(0);
      expect(await breakerFailures(ws)).toBeUndefined();
      expect(await jobRow(ws, jobId)).toMatchObject({ phase: 'in_flight', status: 'failed', attempts: 1, last_error: 'finish bug' });
      expect((await queued()).length).toBe(1);
    });

    test('a FinishDead keeps its finish writes; the job is dead with its reason and onDead runs (unless runOnFailure false)', async () => {
      const a = await send();
      handler.onFinish = async (tx, result, msg) => {
        await plainFinish(tx, result, msg, true, 120);
        return { reason: 'permanent' } satisfies FinishDead;
      };
      await run();
      expect(await callsOf(ws)).toBe(1);
      expect(await jobRow(ws, a.jobId)).toMatchObject({ status: 'dead', dead_reason: 'permanent' });
      expect(handler.dead).toHaveLength(1);
      expect((await deadLetterOf(a.key))[0]).toMatchObject({ reason: 'permanent' });

      const b = await send();
      handler.onFinish = async () => ({ reason: 'reconcile_failed', runOnFailure: false }) satisfies FinishDead;
      await run();
      expect(await jobRow(ws, b.jobId)).toMatchObject({ status: 'dead', dead_reason: 'reconcile_failed', phase: 'failed' });
      expect(handler.dead).toHaveLength(1);
      expect(await queued()).toEqual([]);

      // a reconciled job that finish declares dead keeps phase 'reconcile' (D's `reconcile` → dead)
      const c = await send();
      await rawJobUpdate(`phase = 'reconcile', attempt = 1, request_hash = 'h:{"n":1}'`, ws, c.jobId);
      handler.idempotent = false; // an idempotent job in phase reconcile is performed again
      await run();
      expect(handler.performs).toBe(2);
      expect(await jobRow(ws, c.jobId)).toMatchObject({ status: 'dead', dead_reason: 'reconcile_failed', phase: 'reconcile', attempt: 2 });
    });

    test('a throwing onDead after a FinishDead / dead FinishRetry cannot roll back finish\'s integration_calls and breaker rows (Review Focus 10)', async () => {
      // FinishDead: onDead fails twice, then succeeds (retried after the finish transaction committed)
      const a = await send();
      let failures = 2;
      handler.onDeadImpl = async () => {
        if (failures-- > 0) throw new Error('onDead broken');
      };
      handler.onFinish = async (tx, result, msg) => {
        await plainFinish(tx, result, msg, true, 120);
        return { reason: 'permanent' } satisfies FinishDead;
      };
      await run();
      expect(await callsOf(ws)).toBe(1);
      expect(await breakerFailures(ws)).toBe(0);
      expect(await jobRow(ws, a.jobId)).toMatchObject({ status: 'dead', dead_reason: 'permanent' });
      expect(handler.dead).toHaveLength(1);
      expect(await deadLetterOf(a.key)).toHaveLength(1);

      // FinishRetry at max_attempts: onDead always fails; the job stays dead-lettered, finish's rows kept
      handler.onDeadImpl = async () => {
        throw new Error('onDead broken');
      };
      handler.onFinish = null;
      handler.dead = [];
      await adminSql(`delete from public.integration_calls where workspace_id = $1`, [ws]);
      const b = await send({ maxAttempts: 1 });
      await mocks.fault({ method: 'POST', path: '/__mock/effects', status: 503, times: 1 });
      await run();
      expect(await callsOf(ws)).toBe(1);
      expect(await breakerFailures(ws)).toBe(1);
      expect(await jobRow(ws, b.jobId)).toMatchObject({ status: 'dead', dead_reason: 'max_attempts', attempts: 1 });
      expect(handler.dead).toHaveLength(0);
      expect(await deadLetterOf(b.key)).toHaveLength(1);
      expect(await queued()).toEqual([]);
    }, 30_000);

    // Review S1: onDead runs FIRST inside the finish transaction (savepoint), so a connector's "fail the run in onDead"
    // commits atomically with the dead-lettering; only a throw there falls back to the after-commit retries.
    const audit = (why: string) => count(`select count(*) n from public.audit_log where workspace_id = $1 and action = 'test.on_dead' and data->>'why' = $2`, [ws, why]);
    const onDeadWrite = (why: string) => async (ctx: JobContext) => {
      await sql`insert into public.audit_log (workspace_id, action, data) values (${ws}::uuid, 'test.on_dead', ${JSON.stringify({ why })}::jsonb)`.execute(ctx.tx);
    };
    const txid = async (tx: Transaction<DB>): Promise<string> => (await sql<{ id: string }>`select txid_current()::text id`.execute(tx)).rows[0].id;

    test('onDead runs inside the finish transaction of a FinishDead: same transaction, its writes commit with the dead-lettering', async () => {
      await adminSql(`delete from public.audit_log where workspace_id = $1 and action = 'test.on_dead'`, [ws]);
      const a = await send();
      let finishTx = '';
      let deadTx = '';
      handler.onFinish = async (tx, result, msg) => {
        await plainFinish(tx, result, msg, true, 120);
        finishTx = await txid(tx);
        return { reason: 'permanent' } satisfies FinishDead;
      };
      handler.onDeadImpl = async (ctx) => {
        deadTx = await txid(ctx.tx);
        await onDeadWrite('atomic')(ctx);
      };
      await run();
      expect(finishTx).not.toBe('');
      expect(deadTx).toBe(finishTx);
      expect(handler.dead).toHaveLength(1);
      expect(await audit('atomic')).toBe(1);
      expect(await callsOf(ws)).toBe(1);
      expect(await jobRow(ws, a.jobId)).toMatchObject({ status: 'dead', dead_reason: 'permanent' });
    });

    test('a throwing onDead in the finish transaction rolls back only its own writes (finish rows stay); the after-commit retry then runs it, and a total failure is counted', async () => {
      await adminSql(`delete from public.audit_log where workspace_id = $1 and action = 'test.on_dead'`, [ws]);
      const metrics = t.app.get(MetricsService);
      const failed = async (): Promise<number> => {
        const m = /wb_job_on_dead_failed_total\{queue="[^"]*"\} (\d+)/.exec(await metrics.metrics());
        return m ? Number(m[1]) : 0;
      };
      const before = await failed();

      // first try (in the finish transaction) writes then throws: its write is rolled back; the fallback succeeds
      const a = await send();
      let calls = 0;
      handler.onFinish = async (tx, result, msg) => {
        await plainFinish(tx, result, msg, true, 120);
        return { reason: 'permanent' } satisfies FinishDead;
      };
      handler.onDeadImpl = async (ctx) => {
        await onDeadWrite(`try${++calls}`)(ctx);
        if (calls === 1) throw new Error('onDead broken once');
      };
      await run();
      expect(calls).toBe(2);
      expect(await audit('try1')).toBe(0); // rolled back to the savepoint
      expect(await audit('try2')).toBe(1);
      expect(await callsOf(ws)).toBe(1); // finish's own writes stay
      expect(await jobRow(ws, a.jobId)).toMatchObject({ status: 'dead', dead_reason: 'permanent' });
      expect(await failed()).toBe(before);

      // always throws: 1 in the finish transaction + 4 after commit, no onDead write survives, the job stays dead, the counter goes up once
      calls = 0;
      handler.dead = [];
      handler.onDeadImpl = async (ctx) => {
        await onDeadWrite(`always${++calls}`)(ctx);
        throw new Error('onDead broken');
      };
      const b = await send();
      await run();
      expect(calls).toBe(5);
      expect(await count(`select count(*) n from public.audit_log where workspace_id = $1 and action = 'test.on_dead' and data->>'why' like 'always%'`, [ws])).toBe(0);
      expect(await jobRow(ws, b.jobId)).toMatchObject({ status: 'dead', dead_reason: 'permanent' });
      expect(await failed()).toBe(before + 1);
    }, 30_000);

    test('a paused job older than MAX_JOB_AGE goes dead with dead_reason max_age', async () => {
      expect(config.maxJobAgeSeconds).toBe(24 * 3600); // MAX_JOB_AGE default 24h
      const { jobId, key } = await send({ ageHours: 25 });
      handler.onPrepare = async () => {
        throw new RetryLaterError(30, 'queue_depth_pause', { countsAsAttempt: false });
      };
      await run();
      expect(await jobRow(ws, jobId)).toMatchObject({
        status: 'dead',
        dead_reason: 'max_age',
        attempts: 0,
        last_error: 'max_age: queue_depth_pause',
      });
      const dlq = await deadLetterOf(key);
      expect(dlq).toHaveLength(1);
      expect(dlq[0]).toMatchObject({ reason: 'max_age', error: 'max_age: queue_depth_pause' });
      expect(handler.dead).toHaveLength(1);
      expect(await queued()).toEqual([]);
    });

    test('breaker-blocked, FinishRetry and failing single-phase jobs past MAX_JOB_AGE also die with max_age; a young paused job keeps pausing', async () => {
      const breaker = await send({ ageHours: 25 });
      handler.onPrepare = async () => {
        throw new CircuitOpenError(60, OP_KEY);
      };
      await run();
      expect(await jobRow(ws, breaker.jobId)).toMatchObject({
        status: 'dead',
        dead_reason: 'max_age',
        last_error: `max_age: circuit_open: ${OP_KEY}`,
      });

      handler.onPrepare = null;
      const retry = await send({ ageHours: 25 });
      await mocks.fault({ method: 'POST', path: '/__mock/effects', status: 503, times: 1 });
      await run();
      expect(await jobRow(ws, retry.jobId)).toMatchObject({
        status: 'dead',
        dead_reason: 'max_age',
        attempts: 1,
        last_error: 'max_age: finish_retry',
      });
      expect(await callsOf(ws)).toBe(1); // the finish writes still committed

      const failing = await send({ kind: 'test.single', ageHours: 25 });
      single.impl = async () => {
        throw new Error('boom');
      };
      await run();
      expect(await jobRow(ws, failing.jobId)).toMatchObject({ status: 'dead', dead_reason: 'max_age', last_error: 'max_age: boom' });
      expect(single.dead).toEqual(['max_age: boom']);

      const young = await send({ ageHours: 1 });
      handler.onPrepare = async () => {
        throw new RetryLaterError(30, 'queue_depth_pause', { countsAsAttempt: false });
      };
      await run();
      expect(await jobRow(ws, young.jobId)).toMatchObject({ status: 'pending', dead_reason: null, attempts: 0 });
      const left = await queued();
      expect(left).toHaveLength(1);
      expect(left[0].ahead).toBeGreaterThan(25);
    });
  });
});
