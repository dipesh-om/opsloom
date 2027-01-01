import { randomUUID } from 'node:crypto';
import IORedis from 'ioredis';
import { fakeDb } from './bullmq-test-harness';
import { BullmqTransport, outboxJobId, parseJobId } from './bullmq-transport';

const WS = 'aaaaaaaa-0000-0000-0000-000000000001';
const ID = '0190aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee';
const KEY = { queue: 'wb_jobs', msgId: ID, workspaceId: WS };

function run<T>(reply: (s: string) => unknown[], fn: (t: BullmqTransport, tx: never) => Promise<T>) {
  const h = fakeDb(reply);
  const t = new BullmqTransport();
  return h.db.withQueue('transport-spec', (tx) => fn(t as never, tx as never)).then((result) => ({ result, stmts: h.stmts() }));
}

describe('[platform] BullmqTransport (SQL on queue_outbox)', () => {
  test('without Redis options the transport serves SQL but refuses to build a BullMQ Queue', () => {
    expect(() => new BullmqTransport().queue('wb_jobs')).toThrow(/REDIS_URL/);
  });

  test('jobId is <outbox id>-<generation> and round-trips (BullMQ refuses a single ":")', () => {
    expect(outboxJobId(ID, 3)).toBe(`${ID}-3`);
    expect(parseJobId(`${ID}-3`)).toEqual({ id: ID, generation: 3 });
    expect(parseJobId('nope')).toBeNull();
  });

  test('send inserts one pending row with a client-side id, job_id from the message, then notifies wb_outbox', async () => {
    const r = await run(() => [], (t, tx) => t.send(tx, 'wb_jobs', { workspaceId: WS, jobId: ID, kind: 'invoke' }, 30));
    expect(r.result).toMatch(/^[0-9a-f-]{36}$/);
    expect(r.stmts).toHaveLength(2);
    expect(r.stmts[0].sql).toContain('insert into public.queue_outbox (workspace_id, id, queue, message, job_id, available_at)');
    expect(r.stmts[0].params).toEqual(['wb_jobs', 30, [WS], [r.result], ['{"workspaceId":"aaaaaaaa-0000-0000-0000-000000000001","jobId":"0190aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee","kind":"invoke"}'], [ID]]);
    expect(r.stmts[1].sql).toContain("pg_notify('wb_outbox'");
  });

  test('sendBatch returns the ids in input order; a ledger-less message has a null job_id; a bad workspace is refused', async () => {
    const r = await run(() => [], (t, tx) => t.sendBatch(tx, 'inflow_jobs', [{ workspaceId: WS, jobId: '' }, { workspaceId: WS }], 0));
    expect(r.result).toHaveLength(2);
    expect(r.stmts[0].params[2]).toEqual([WS, WS]);
    expect(r.stmts[0].params[3]).toEqual(r.result);
    expect(r.stmts[0].params[5]).toEqual([null, null]);
    await expect(run(() => [], (t, tx) => t.send(tx, 'wb_jobs', { workspaceId: 'x' }, 0))).rejects.toThrow(/no valid workspaceId/);
    await expect(run(() => [], (t, tx) => t.send(tx, 'nope', { workspaceId: WS }, 0))).rejects.toThrow(/unknown queue/);
    expect((await run(() => [], (t, tx) => t.sendBatch(tx, 'wb_jobs', [], 0))).stmts).toHaveLength(0);
  });

  test('lockClaim is fenced on state=dispatched and the generation (none when the claim is null)', async () => {
    const hit = (s: string) => (s.startsWith('select 1 from') ? [{ x: 1 }] : []);
    const fenced = await run(hit, (t, tx) => t.lockClaim(tx, { ...KEY, claim: 2 }));
    expect(fenced.result).toBe(true);
    expect(fenced.stmts[0].sql).toContain("state = 'dispatched' and generation = $3::int for update");
    expect(fenced.stmts[0].params).toEqual([WS, ID, 2]);
    const any = await run(hit, (t, tx) => t.lockClaim(tx, { ...KEY, claim: null }));
    expect(any.stmts[0].sql).not.toContain('generation =');
    expect((await run(() => [], (t, tx) => t.lockClaim(tx, { ...KEY, claim: 2 }))).result).toBe(false);
  });

  test('ack is the consumed fence: only from dispatched, on the generation; false when nothing matched', async () => {
    const r = await run((s) => (s.startsWith('update') ? [{ x: 1 }] : []), (t, tx) => t.ack(tx, { ...KEY, claim: 1 }));
    expect(r.result).toBe(true);
    expect(r.stmts[0].sql).toContain("set state = 'consumed', consumed_at = now()");
    expect(r.stmts[0].sql).toContain("state = 'dispatched' and generation = $3::int");
    expect((await run(() => [], (t, tx) => t.ack(tx, { ...KEY, claim: 1 }))).result).toBe(false);
  });

  test('retryIn and resend write a new generation back to pending (same id); a lost claim throws', async () => {
    const hit = (s: string) => (s.startsWith('update') ? [{ x: 1 }] : []);
    const retry = await run(hit, (t, tx) => t.retryIn(tx, { ...KEY, claim: 4 }, 40));
    expect(retry.stmts[0].sql).toContain("state = 'pending', generation = generation + 1, dispatched_at = null");
    expect(retry.stmts[0].sql).toContain('and generation = $4::int');
    expect(retry.stmts[0].params.slice(0, 1)).toEqual([40]);
    expect(retry.stmts[1].sql).toContain('pg_notify');
    const resend = await run(hit, (t, tx) => t.resend(tx, KEY, { k: 1 }, 5));
    expect(resend.result).toBe(ID);
    expect(resend.stmts[0].sql).toContain("message = case when message ? '_wbAttempts'");
    expect(resend.stmts[0].sql).not.toContain('jsonb_set');
    // a pause (resend) keeps the attempt counter; a failure (retryIn) bumps it; replay clears it
    expect(retry.stmts[0].sql).toContain('jsonb_set(message');
    const counted = await run(hit, (t, tx) => t.resend(tx, KEY, { k: 1, _wbAttempts: 7 }, 5, { countAttempt: true }));
    expect(counted.stmts[0].sql).toContain('jsonb_set(');
    expect(JSON.stringify(counted.stmts[0].params)).not.toContain('_wbAttempts":7');
    const fenced = await run(hit, (t, tx) => t.resend(tx, { ...KEY, claim: 4 }, { k: 1 }, 5));
    expect(fenced.stmts[0].sql).toContain('and generation = $');
    expect(fenced.stmts[0].params).toContain(4);
    await expect(run(() => [], (t, tx) => t.retryIn(tx, { ...KEY, claim: 4 }, 1))).rejects.toThrow(/claim lost/);
  });

  test('deadLetter writes dead_letters (truth) and marks the source row dead; without `from` only the insert', async () => {
    const dead = { queue: 'wb_jobs', message: { workspaceId: WS, jobId: ID }, error: 'boom', attempts: 3 };
    const moved = await run(() => [], (t, tx) => t.deadLetter(tx, 'wb_dlq', dead, KEY));
    expect(moved.stmts[0].sql).toContain('insert into public.dead_letters (workspace_id, queue, source_queue, message, error, job_id)');
    expect(moved.stmts[0].params).toEqual([WS, 'wb_dlq', 'wb_jobs', JSON.stringify(dead), 'boom', ID]);
    expect(moved.stmts[1].sql).toContain("set state = 'dead'");
    expect((await run(() => [], (t, tx) => t.deadLetter(tx, 'wb_dlq', dead))).stmts).toHaveLength(1);
  });

  test('deadLetter of an invalid body resolves the workspace from the outbox row', async () => {
    const r = await run((s) => (s.includes('select workspace_id::text') ? [{ workspace_id: WS }] : []), (t, tx) => t.deadLetter(tx, 'wb_dlq', { queue: 'wb_jobs', message: 'garbage', error: 'invalid_message' }, { ...KEY, workspaceId: '' }));
    expect(r.stmts.map((s) => s.sql.split(' ')[0])).toEqual(['select', 'insert', 'update']);
  });

  test('cancel marks pending or dispatched rows cancelled', async () => {
    const r = await run(() => [], (t, tx) => t.cancel(tx, KEY));
    expect(r.stmts[0].sql).toContain("set state = 'cancelled'");
  });

  test('lockMessage returns the live generation or null', async () => {
    expect((await run((s) => (s.includes('select generation') ? [{ generation: 5 }] : []), (t, tx) => t.lockMessage(tx, KEY))).result).toBe(5);
    expect((await run(() => [], (t, tx) => t.lockMessage(tx, KEY))).result).toBeNull();
  });
});

// Real BullMQ on the track's local Redis (127.0.0.1:56179; unique queue names per test, never FLUSHALL).
const REDIS = { host: '127.0.0.1', port: Number(process.env.WB_TEST_REDIS_PORT ?? 56179), maxRetriesPerRequest: null as null };

describe('[platform] BullmqTransport on Redis (jobId dedupe, prefix {wb})', () => {
  let transport: BullmqTransport;
  let probe: IORedis;
  const queue = `q3t_${randomUUID().replace(/-/g, '')}`; // unique per run: never the production queue names

  beforeAll(async () => {
    probe = new IORedis({ ...REDIS, lazyConnect: true });
    await probe.connect();
  });
  afterAll(async () => {
    await probe.quit();
  });
  beforeEach(() => {
    transport = new BullmqTransport(REDIS);
  });
  afterEach(async () => {
    await transport.queue(queue).obliterate({ force: true }).catch(() => undefined); // only this test's own queue
    await transport.close();
  });

  async function addUnique(id: string, generation: number, delayMs = 0) {
    await transport.addBulk(queue, [{ workspaceId: WS, id, queue, generation, message: { workspaceId: WS }, delayMs }]);
  }

  test('addBulk uses jobId <id>-<generation> under the {wb} prefix; re-adding the same generation is ignored', async () => {
    const id = randomUUID();
    const q = transport.queue(queue);
    await addUnique(id, 0);
    await addUnique(id, 0); // a relay crash between addBulk and commit re-adds
    const job = await q.getJob(outboxJobId(id, 0));
    expect(job?.id).toBe(`${id}-0`);
    expect(job?.opts.attempts).toBe(1);
    expect((await q.getJobCounts('waiting', 'delayed')).waiting).toBeGreaterThanOrEqual(1);
    expect(await probe.exists(`{wb}:${queue}:${id}-0`)).toBe(1);
    expect(await transport.jobState(queue, id, 0)).toBe('waiting');
    // a new generation is a different job
    await addUnique(id, 1);
    expect(await transport.jobState(queue, id, 1)).toBe('waiting');
    const waitingIds = (await q.getWaiting()).map((j) => j.id).filter((j) => j?.startsWith(id));
    expect(waitingIds.sort()).toEqual([`${id}-0`, `${id}-1`]);
    await q.remove(`${id}-0`);
    await q.remove(`${id}-1`);
  });

  test('a failed or completed job of the same id is replaced (not a silent no-op); a live one is left alone', async () => {
    const q = transport.queue(queue);
    for (const set of ['failed', 'completed'] as const) {
      const id = randomUUID();
      await transport.addBulk(queue, [{ workspaceId: WS, id, queue, generation: 0, message: { old: true }, delayMs: 0 }]);
      // move the job into the terminal set exactly as BullMQ leaves it (wait list -> failed / completed zset)
      await probe.lrem(`{wb}:${queue}:wait`, 0, `${id}-0`);
      await probe.zadd(`{wb}:${queue}:${set}`, Date.now(), `${id}-0`);
      expect(await transport.jobState(queue, id, 0)).toBe(set);
      await transport.addBulk(queue, [{ workspaceId: WS, id, queue, generation: 0, message: { fresh: true }, delayMs: 0 }]);
      expect(await transport.jobState(queue, id, 0)).toBe('waiting');
      expect((await q.getJob(`${id}-0`))?.data.message).toEqual({ fresh: true });
      // a live (waiting) job is left alone
      await transport.addBulk(queue, [{ workspaceId: WS, id, queue, generation: 0, message: { second: true }, delayMs: 0 }]);
      expect((await q.getJob(`${id}-0`))?.data.message).toEqual({ fresh: true });
      await q.remove(`${id}-0`);
    }
  });

  test('producer Queues do not queue commands offline: with Redis down addBulk fails fast, and a stuck add hits the timeout', async () => {
    const dead = new BullmqTransport({ host: '127.0.0.1', port: 1, maxRetriesPerRequest: null, retryStrategy: () => 200 });
    dead.setAddTimeoutMs(1500);
    const t0 = Date.now();
    await expect(dead.addBulk(queue, [{ workspaceId: WS, id: randomUUID(), queue, generation: 0, message: {}, delayMs: 0 }])).rejects.toThrow();
    expect(Date.now() - t0).toBeLessThan(5000);
    await dead.close();
  });

  test('a delayed row becomes a delayed job; an unknown generation is unknown', async () => {
    const id = randomUUID();
    await addUnique(id, 0, 30_000);
    expect(await transport.jobState(queue, id, 0)).toBe('delayed');
    expect(await transport.jobState(queue, id, 9)).toBe('unknown');
    await transport.queue(queue).remove(`${id}-0`);
  });
});
