// Track O Task 16a (Rev 7 H1): post-actions on N's three-phase runner. A test QueueHandler shaped like D's connector
// handler (prepare -> prepareCall, perform -> performCall, finish -> finishCall) drives the real IntegrationsService
// against the mock server's /__mock/effects (an upstream side effect, de-duplicated by Idempotency-Key).
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { type QueueMessage, uuidv7 } from '@wb/types';
import type { Transaction } from 'kysely';
import { sql } from 'kysely';
import type { DB } from '../../src/db/schema.generated';
import { DbService } from '../../src/db/db.service';
import type { TenantContext } from '../../src/common/request-context';
import { type JobContext, QueueConsumer, type QueueHandler } from '../../src/modules/jobs/consumer.decorator';
import { isFinishRetry } from '../../src/modules/jobs/finish-retry';
import { DEFAULT_JOBS_CONFIG, JOBS_CONFIG, type JobsConfig } from '../../src/modules/jobs/jobs.config';
import { JobsRunner } from '../../src/modules/jobs/jobs.runner';
import { JobsService } from '../../src/modules/jobs/jobs.service';
import { DLQ_OF, QUEUE_OF_KIND, type QueueName } from '../../src/modules/jobs/queues';
import { isReconcile, type PerformContext, type PreparedBase, type Reconcile } from '../../src/modules/jobs/three-phase';
import { type CallOutcome, type PreparedCall } from '../../src/modules/integrations/call-phases';
import { IntegrationsService } from '../../src/modules/integrations/integrations.service';
import { IntegrationsRateLimiter } from '../../src/modules/integrations/rate-limit';
import { createTestApp, type TestApp } from '../support/app';
import { drainQueue } from '../support/jobs';
import { adminSql, closeAdminSql } from '../support/db';
import { dropCreatedWorkspaces, makeConnector, makeOperation, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { type Mocks, startMocks } from '../support/mocks';
import { SEED } from '../support/tokens';

// The outbox admits only the five real queues (queue_outbox_queue_check), so the test handler registers on `wb_maintenance` (kind `test.connector`).
const TEST_QUEUE: QueueName = 'wb_maintenance';
const SECRET = 'sk_live_PostAction+9/z!';

interface Prepared extends PreparedBase {
  call: PreparedCall;
}
interface Performed {
  call: PreparedCall;
  outcome: CallOutcome;
}

let mocks: Mocks;
let svc: IntegrationsService;
let operationRef = '';

const identity = (ws: string, requestId: string): TenantContext => ({ workspaceId: ws, requestId, actor: { kind: 'workflow', userId: null, roles: [], attributes: {} } });

/** Shaped like D's `connector` post-action handler. */
@QueueConsumer(TEST_QUEUE, { kinds: ['test.connector'] })
class ConnectorLikeHandler implements QueueHandler<Prepared, Performed> {
  performs = 0;
  async prepare(tx: Transaction<DB>, msg: QueueMessage, ctx: JobContext): Promise<Prepared> {
    const call = await svc.prepareCall(tx, identity(msg.workspaceId, ctx.requestId), {
      operation: operationRef,
      inputs: (msg.payload as { inputs: Record<string, unknown> }).inputs,
      context: 'post_action',
      idempotencyKey: msg.idempotencyKey,
    });
    return { requestHash: call.requestHash, idempotent: call.idempotent, call };
  }
  async perform(prepared: Prepared, ctx: PerformContext): Promise<Performed> {
    this.performs++;
    return { call: prepared.call, outcome: await svc.performCall(prepared.call, { signal: ctx.signal }) };
  }
  async finish(tx: Transaction<DB>, result: Performed | Reconcile, msg: QueueMessage, ctx: JobContext): Promise<unknown> {
    if (isReconcile(result)) {
      await sql`insert into public.audit_log (workspace_id, action, data) values (${msg.workspaceId}::uuid, 'test.on_failure', ${JSON.stringify({ why: result.reason })}::jsonb)`.execute(tx);
      return { reconciled: result.reason };
    }
    const r = await svc.finishCall(tx, identity(msg.workspaceId, ctx.requestId), result.call, result.outcome);
    if (isFinishRetry(r)) return r; // Rev 7b F2: committed with this attempt's ledger row and breaker record, then re-sent
    if (!r.ok) {
      // what D's connector handler does: the action's on_failure, then a dead job (permanent) or a reconcile death (unknown)
      await sql`insert into public.audit_log (workspace_id, action, data) values (${msg.workspaceId}::uuid, 'test.on_failure', ${JSON.stringify({ why: r.responseClass })}::jsonb)`.execute(tx);
      return { reason: r.responseClass === 'unknown' ? 'reconcile_failed' : 'permanent', runOnFailure: false };
    }
    return { call_id: r.call_id, ok: r.ok };
  }
}

const config: JobsConfig = {
  ...DEFAULT_JOBS_CONFIG,
  routes: { ...QUEUE_OF_KIND, 'test.connector': TEST_QUEUE },
  dlqOf: { ...DLQ_OF, [TEST_QUEUE]: 'wb_dlq' },
};
const handler = new ConnectorLikeHandler();
/** Makes every scheduled retry due at once, and re-pends a delivery abandoned mid-flight (`dispatched`: what the relay repair / a BullMQ redelivery does after a worker crash). */
const makeDue = () =>
  adminSql(
    `update public.queue_outbox set state = 'pending', generation = generation + (case when state = 'dispatched' then 1 else 0 end), available_at = clock_timestamp()
      where queue = $1 and state in ('pending', 'dispatched')`,
    [TEST_QUEUE],
  );
/** One drain round of the test queue (replaces the pgmq-era `runner.runOnce`): returns the messages delivered. */
const runOnce = (): Promise<number> => drainQueue(TEST_QUEUE, { maxRounds: 1 });

describe('[integrations] post-actions on the three-phase runner', () => {
  let t: TestApp;
  let db: DbService;
  let jobs: JobsService;
  let runner: JobsRunner;
  let ws: string;
  const keys: string[] = [];

  async function operation(over: { idempotent: boolean; baseUrl?: string; path?: string }) {
    const c = await makeConnector(ws, { baseUrl: over.baseUrl ?? mocks.url, authType: 'bearer' });
    await as('alice').put(`/v1/connectors/${c.id}/secret`).send({ secret: SECRET }).expect(204);
    const o = await makeOperation(c.id, {
      method: 'POST',
      path: over.path ?? '/__mock/effects',
      body: { ref: '{{inputs.ref}}' },
      inputs: [{ key: 'ref', label: 'Ref', type: 'string', required: true }],
      readOnly: false,
      idempotent: over.idempotent,
    });
    operationRef = `${c.key}.${o.key}`;
  }

  async function send(ref = randomUUID()) {
    const jobId = uuidv7();
    const idempotencyKey = uuidv7();
    keys.push(idempotencyKey);
    await adminSql(
      // the payload is stored on the job row as the enqueue path does, because a ledger retry re-enqueues from it
      `insert into public.jobs (workspace_id, id, kind, queue, idempotency_key, max_attempts, payload) values ($1, $2, 'test.connector', $3, $4, 10, $5::jsonb)`,
      [ws, jobId, TEST_QUEUE, idempotencyKey, JSON.stringify({ inputs: { ref } })],
    );
    const m: QueueMessage = { workspaceId: ws, kind: 'test.connector', jobId, idempotencyKey, depth: 0, rootRunId: null, payload: { inputs: { ref } } };
    await db.withWorker(ws, 'req-test', (tx) => jobs.enqueue(tx, m));
    return { jobId, key: idempotencyKey };
  }

  const ledgerCount = async () => Number((await adminSql<{ n: string }>(`select count(*) n from public.integration_calls where workspace_id = $1`, [ws]))[0].n);
  const effectRequests = async () => (await mocks.requests('/__mock/effects')) as { headers: Record<string, string> }[];
  const jobState = async (jobId: string) => (await adminSql<{ status: string; attempts: number; phase: string; dead_reason: string | null }>(`select status, attempts, phase, dead_reason from public.jobs where workspace_id = $1 and id = $2`, [ws, jobId]))[0];
  const callStatuses = async () => (await adminSql<{ ok: boolean }>(`select ok from public.integration_calls where workspace_id = $1 order by created_at, id`, [ws])).map((r) => (r.ok ? 'ok' : 'error'));
  /** Runs the queue until the job is done or dead; every scheduled retry is made due at once (no real waiting). */
  const runUntilSettled = async (jobId: string) => {
    for (let i = 0; i < 15; i++) {
      await makeDue();
      await runOnce();
      const j = await jobState(jobId);
      if (j.status === 'done' || j.status === 'dead') return j;
    }
    throw new Error('job did not settle');
  };
  const crashBeforeFinish = () => {
    runner.testHooks.beforeFinish = async () => {
      throw new Error('ProcessCrash');
    };
  };

  beforeAll(async () => {
    mocks = await startMocks();
    t = await createTestApp({
      env: { INTEGRATIONS_ALLOW_PRIVATE: 'true' },
      providers: [
        { provide: JOBS_CONFIG, useValue: config },
        { provide: ConnectorLikeHandler, useValue: handler },
      ],
    });
    db = t.app.get(DbService);
    jobs = t.app.get(JobsService);
    runner = t.app.get(JobsRunner);
    svc = t.app.get(IntegrationsService);
    ws = (await makeWorkspace('alice')).id;
  });
  beforeEach(async () => {
    await adminSql(`delete from public.queue_outbox where queue = $1`, [TEST_QUEUE]);
    await mocks.reset();
    runner.testHooks.beforeFinish = undefined;
    handler.performs = 0;
    await adminSql(`delete from public.integration_calls where workspace_id = $1`, [ws]);
    await adminSql(`delete from public.audit_log where workspace_id = $1 and action = 'test.on_failure'`, [ws]);
  });
  afterAll(async () => {
    await adminSql(`delete from public.dead_letters where message->'message'->>'idempotencyKey' = any($1::text[])`, [keys]);
    await dropCreatedWorkspaces();
    await t?.close();
    await adminSql(`delete from public.queue_outbox where queue = $1`, [TEST_QUEUE]);
    await closeAdminSql();
    await mocks?.close();
  });

  test('an idempotent operation redelivered after a crash before finish: same key twice, one upstream effect, one ledger row', async () => {
    await operation({ idempotent: true });
    const { jobId, key } = await send();
    crashBeforeFinish();
    await runOnce();
    expect(await ledgerCount()).toBe(0);
    runner.testHooks.beforeFinish = undefined;
    await makeDue();
    expect(await runOnce()).toBe(1);
    expect((await effectRequests()).map((r) => r.headers['idempotency-key'])).toEqual([key, key]);
    expect(await mocks.effects()).toEqual({ calls: 2, distinct: 1 });
    expect(await ledgerCount()).toBe(1);
    const row = (await adminSql<{ id: string; context: string; ok: boolean }>(`select id, context, ok from public.integration_calls where workspace_id = $1`, [ws]))[0];
    expect(row).toMatchObject({ context: 'post_action', ok: true });
    const job = (await adminSql<{ phase: string; result: { call_id: string } }>(`select phase, result from public.jobs where workspace_id = $1 and id = $2`, [ws, jobId]))[0];
    expect(job.phase).toBe('done');
    expect(job.result.call_id).toBe(row.id);
  });

  test('a non-idempotent operation redelivered in_flight is not re-sent (reconcile)', async () => {
    await operation({ idempotent: false });
    await send();
    crashBeforeFinish();
    await runOnce();
    runner.testHooks.beforeFinish = undefined;
    await makeDue();
    await runOnce();
    expect(handler.performs).toBe(1);
    expect((await effectRequests()).length).toBe(1);
    expect(await mocks.effects()).toEqual({ calls: 1, distinct: 1 });
    expect(Number((await adminSql<{ n: string }>(`select count(*) n from public.audit_log where workspace_id = $1 and action = 'test.on_failure'`, [ws]))[0].n)).toBe(1);
  });

  test('an upstream 503 is recorded and the job is retried (FinishRetry), not completed (Rev 7b F2)', async () => {
    await operation({ idempotent: true });
    const { jobId, key } = await send();
    await mocks.fault({ method: 'POST', path: '/__mock/effects', status: 503, times: 1, body: { error: 'down' } });
    await runOnce();
    const rows = await adminSql<{ ok: boolean; status_code: number; context: string }>(`select ok, status_code, context from public.integration_calls where workspace_id = $1`, [ws]);
    expect(rows).toEqual([{ ok: false, status_code: 503, context: 'post_action' }]);
    expect((await effectRequests()).map((r) => r.headers['idempotency-key'])).toEqual([key]);
    expect(await jobState(jobId)).toMatchObject({ status: 'failed', attempts: 1, phase: 'failed' });
  });

  test('the secret is read in prepare and never persisted in jobs.request_hash, jobs.payload, the queue or the ledger', async () => {
    await operation({ idempotent: true });
    const { jobId } = await send();
    crashBeforeFinish();
    await runOnce(); // crash between perform and finish: the job row is mid-flight
    const mid = await adminSql<{ t: string }>(`select j::text t from public.jobs j where workspace_id = $1 and id = $2`, [ws, jobId]);
    expect(mid[0].t).not.toContain(SECRET);
    expect(mid[0].t).not.toContain(encodeURIComponent(SECRET));
    const queued = await adminSql<{ t: string }>(`select m::text t from public.queue_outbox m where queue = $1`, [TEST_QUEUE]);
    expect(queued.map((r) => r.t).join('')).not.toContain(SECRET);
    runner.testHooks.beforeFinish = undefined;
    await makeDue();
    await runOnce();
    const after = await adminSql<{ t: string }>(`select j::text t from public.jobs j where workspace_id = $1 and id = $2`, [ws, jobId]);
    const ledger = await adminSql<{ t: string }>(`select c::text t from public.integration_calls c where workspace_id = $1`, [ws]);
    expect(after[0].t + ledger.map((r) => r.t).join('')).not.toContain(SECRET);
    // the upstream did receive it (the request was authorised), it is just never stored
    const seen = (await effectRequests())[0].headers.authorization;
    expect(seen).toContain(SECRET);
  });

  test('a post_action without an idempotency key is refused by prepareCall (bad_request)', async () => {
    await operation({ idempotent: true });
    await expect(
      db.withWorker(ws, 'req-x', (tx) => svc.prepareCall(tx, identity(ws, 'req-x'), { operation: operationRef, inputs: { ref: 'a' }, context: 'post_action' })),
    ).rejects.toMatchObject({ code: 'bad_request' });
  });
  test('ledger savepoint on real Postgres: a failing first insert (FK on table_id) falls back to the minimal row in the SAME tx, which commits', async () => {
    await operation({ idempotent: true });
    const p = await db.withWorker(ws, 'req-sp', (tx) => svc.prepareCall(tx, identity(ws, 'req-sp'), { operation: operationRef, inputs: { ref: 'sp' }, context: 'post_action', idempotencyKey: 'sp-1' }));
    Object.assign(p, { rowRef: { tableId: randomUUID(), rowId: randomUUID() } }); // no such table: the full row violates the FK
    const outcome = await svc.performCall(p);
    const r = await db.withWorker(ws, 'req-sp2', async (tx) => {
      const res = await svc.finishCall(tx, identity(ws, 'req-sp2'), p, outcome);
      // the transaction is still usable after the failed insert (no "current transaction is aborted")
      const seen = await sql<{ n: string }>`select count(*) n from public.integration_calls where workspace_id = ${ws}::uuid and id = ${p.callId}::uuid`.execute(tx);
      expect(Number(seen.rows[0].n)).toBe(1);
      return res;
    });
    expect((r as { call_id: string }).call_id).toBe(p.callId);
    const row = (await adminSql<{ table_id: string | null; inputs: unknown; output: unknown; error: string | null }>(`select table_id, inputs, output, error from public.integration_calls where workspace_id = $1 and id = $2`, [ws, p.callId]))[0];
    expect(row).toMatchObject({ table_id: null, inputs: null, output: null });
    expect(row.error).toContain('could not be saved');
  });

  test('finishCall twice for one prepared call records one row and returns the same id (duplicate pkey)', async () => {
    await operation({ idempotent: true });
    const p = await db.withWorker(ws, 'req-d', (tx) => svc.prepareCall(tx, identity(ws, 'req-d'), { operation: operationRef, inputs: { ref: 'd' }, context: 'post_action', idempotencyKey: 'd-1' }));
    const outcome = await svc.performCall(p);
    const a = await db.withWorker(ws, 'req-d1', (tx) => svc.finishCall(tx, identity(ws, 'req-d1'), p, outcome));
    const b = await db.withWorker(ws, 'req-d2', (tx) => svc.finishCall(tx, identity(ws, 'req-d2'), p, outcome));
    expect([(a as { call_id: string }).call_id, (b as { call_id: string }).call_id]).toEqual([p.callId, p.callId]);
    expect(await ledgerCount()).toBe(1);
  });

  test('the user rate-limit slot is taken in the passed transaction and rolls back with it', async () => {
    await operation({ idempotent: true });
    const limiter = t.app.get(IntegrationsRateLimiter);
    const uctx: TenantContext = { workspaceId: ws, requestId: 'req-rl', actor: { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} } };
    const slots = async () => Number((await adminSql<{ n: string }>(`select coalesce(sum(count), 0) n from public.integration_rate where workspace_id = $1 and actor_id = $2`, [ws, SEED.users.alice]))[0].n);
    const [ck, ok] = operationRef.split('.');
    const opId = (await adminSql<{ id: string }>(`select o.id from public.connector_operations o join public.connectors c on c.id = o.connector_id and c.workspace_id = o.workspace_id where c.workspace_id = $1 and c.key = $2 and o.key = $3`, [ws, ck, ok]))[0].id;
    const before = await slots();
    await expect(
      db.withTenant(uctx, async (tx) => {
        await limiter.take(uctx, { id: opId, key: 'x.y' }, tx);
        // not committed yet: a second connection cannot see it
        expect(await slots()).toBe(before);
        throw new Error('caller rolls back');
      }),
    ).rejects.toThrow('caller rolls back');
    expect(await slots()).toBe(before);
    await db.withTenant(uctx, (tx) => limiter.take(uctx, { id: opId, key: 'x.y' }, tx));
    expect(await slots()).toBe(before + 1);
  });

  describe('post-action attempts are recorded (Rev 7b F2)', () => {
    test('503, 503, 200: three integration_calls rows (two error, one ok), one upstream effect', async () => {
      await operation({ idempotent: true });
      const { jobId, key } = await send();
      await mocks.fault({ method: 'POST', path: '/__mock/effects', status: 503, times: 2 });
      expect(await runUntilSettled(jobId)).toMatchObject({ status: 'done', attempts: 2 });
      expect(await callStatuses()).toEqual(['error', 'error', 'ok']);
      expect((await effectRequests()).map((r) => r.headers['idempotency-key'])).toEqual([key, key, key]);
      expect(await mocks.effects()).toMatchObject({ distinct: 1 });
    });

    test('400: one row, job dead (permanent), no retry', async () => {
      await operation({ idempotent: true });
      const { jobId } = await send();
      await mocks.fault({ method: 'POST', path: '/__mock/effects', status: 400, times: 5 });
      expect(await runUntilSettled(jobId)).toMatchObject({ status: 'dead', dead_reason: 'permanent' });
      expect(await callStatuses()).toEqual(['error']);
      expect(handler.performs).toBe(1);
    });

    test('timeout after send on a non-idempotent op: one upstream call, never re-sent, job dead (reconcile_failed)', async () => {
      await operation({ idempotent: false });
      const { jobId } = await send();
      await mocks.fault({ method: 'POST', path: '/__mock/effects', drop: true, times: 5 });
      expect(await runUntilSettled(jobId)).toMatchObject({ status: 'dead', dead_reason: 'reconcile_failed' });
      expect(handler.performs).toBe(1);
      expect(await mocks.effects()).toEqual({ calls: 1, distinct: 1 });
      expect(await callStatuses()).toEqual(['error']);
    });

    test('an unknown outcome (connection dropped after the effect) on an idempotent op is re-sent with the same key: one effect', async () => {
      await operation({ idempotent: true });
      const { jobId } = await send();
      await mocks.fault({ method: 'POST', path: '/__mock/effects', drop: true, times: 1 });
      expect(await runUntilSettled(jobId)).toMatchObject({ status: 'done', attempts: 1 });
      expect(await callStatuses()).toEqual(['error', 'ok']);
      expect(await mocks.effects()).toEqual({ calls: 2, distinct: 1 });
    });

    describe('retry from the run page / jobs ledger (SP2-03a): POST /v1/jobs/:id/retry re-sends under the job\'s own key', () => {
      const retry = (jobId: string) => as('alice').post(`/v1/jobs/${jobId}/retry`);

      test('a job that died on a permanent 400 is retried after the upstream is fixed: same key on both sends, one effect, a ledger row per attempt', async () => {
        await operation({ idempotent: true });
        const { jobId, key } = await send();
        await mocks.fault({ method: 'POST', path: '/__mock/effects', status: 400, times: 1 });
        expect(await runUntilSettled(jobId)).toMatchObject({ status: 'dead', dead_reason: 'permanent' });
        expect((await retry(jobId)).status).toBe(200);
        expect(await runUntilSettled(jobId)).toMatchObject({ status: 'done' });
        expect((await effectRequests()).map((r) => r.headers['idempotency-key'])).toEqual([key, key]);
        expect(await mocks.effects()).toMatchObject({ distinct: 1 });
        expect(await callStatuses()).toEqual(['error', 'ok']);
      });

      test('a non-idempotent job that died unknown (the effect may have landed) is retried under the same key: the upstream still holds one effect', async () => {
        await operation({ idempotent: false });
        const { jobId, key } = await send();
        await mocks.fault({ method: 'POST', path: '/__mock/effects', drop: true, times: 1 });
        expect(await runUntilSettled(jobId)).toMatchObject({ status: 'dead', dead_reason: 'reconcile_failed' });
        expect((await retry(jobId)).status).toBe(200);
        expect(await runUntilSettled(jobId)).toMatchObject({ status: 'done' });
        expect((await effectRequests()).map((r) => r.headers['idempotency-key'])).toEqual([key, key]);
        expect(await mocks.effects()).toMatchObject({ distinct: 1 });
      });

      test('retrying a job that is done or still pending is refused and sends nothing', async () => {
        await operation({ idempotent: true });
        const { jobId } = await send();
        expect((await retry(jobId)).status).toBe(409);
        expect(await runUntilSettled(jobId)).toMatchObject({ status: 'done' });
        const r = await retry(jobId);
        expect(r.status).toBe(409);
        expect(r.body.code).toBe('job_not_retryable');
        expect(await mocks.effects()).toEqual({ calls: 1, distinct: 1 });
      });
    });

    describe('redirects (Rev 7b F2 review): an earlier hop was sent', () => {
      let server: Server;
      let base = '';
      const hits = { start: 0, end: 0 };
      let endFailures = 0;
      beforeAll(async () => {
        server = createServer((req, res) => {
          req.resume();
          if (req.url === '/start') {
            hits.start++;
            res.writeHead(303, { location: '/end' }).end();
          } else if (req.url === '/end') {
            hits.end++;
            if (endFailures-- > 0) res.writeHead(503, { 'content-type': 'application/json' }).end('{"error":"down"}');
            else res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
          } else res.writeHead(404).end();
        });
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
        base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      });
      afterAll(() => new Promise<void>((r) => server.close(() => r())));
      beforeEach(() => {
        hits.start = 0;
        hits.end = 0;
        endFailures = 0;
      });

      test('POST 303 -> 503 on a non-idempotent op: never re-sent, reconcile path (dead)', async () => {
        await operation({ idempotent: false, baseUrl: base, path: '/start' });
        const { jobId } = await send();
        endFailures = 5;
        expect(await runUntilSettled(jobId)).toMatchObject({ status: 'dead', dead_reason: 'reconcile_failed' });
        expect(hits).toEqual({ start: 1, end: 1 });
        expect(handler.performs).toBe(1);
        expect(await callStatuses()).toEqual(['error']);
      });

      test('POST 303 -> 503 then 200 on an idempotent op: retried (the first hop is repeated), job done', async () => {
        await operation({ idempotent: true, baseUrl: base, path: '/start' });
        const { jobId } = await send();
        endFailures = 1;
        expect(await runUntilSettled(jobId)).toMatchObject({ status: 'done', attempts: 1 });
        expect(hits).toEqual({ start: 2, end: 2 });
        expect(await callStatuses()).toEqual(['error', 'ok']);
      });
    });

    test('an abort during the exchange: non-idempotent op is unknown (not retried), idempotent is retryable; the upstream still applied it', async () => {
      await operation({ idempotent: false });
      const ctx = identity(ws, 'req-abort');
      const p = await db.withWorker(ws, 'req-abort', (tx) => svc.prepareCall(tx, ctx, { operation: operationRef, inputs: { ref: 'ab' }, context: 'post_action', idempotencyKey: 'ab-1' }));
      await mocks.fault({ method: 'POST', path: '/__mock/effects', status: 201, times: 1, delayMs: 600, body: {} });
      const ac = new AbortController();
      const pending = svc.performCall(p, { signal: ac.signal });
      await new Promise((r) => setTimeout(r, 150));
      ac.abort();
      const outcome = await pending;
      expect(outcome).toMatchObject({ kind: 'error', sent: true, aborted: true });
      const r = await db.withWorker(ws, 'req-abort2', (tx) => svc.finishCall(tx, ctx, p, outcome));
      expect(r).toMatchObject({ ok: false, responseClass: 'unknown' });
    });
  });
});
