import { DelayedError } from 'bullmq';
import type { Env } from '../../config/env';
import { BullmqRunner, DeadLetteredError, DeliveryUnresolvedError } from './bullmq-runner';
import { fakeDb } from './bullmq-test-harness';
import { BullmqTransport, type OutboxJobData } from './bullmq-transport';
import { DEFAULT_JOBS_CONFIG } from './jobs.config';
import type { JobsRunner } from './jobs.runner';

const WS = 'aaaaaaaa-0000-0000-0000-000000000001';
const ENV = { WORKER_MODE: 'all' } as Env;
const data = (generation = 0): OutboxJobData => ({ workspaceId: WS, id: '0190aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee', generation, queue: 'wb_jobs', message: { workspaceId: WS, kind: 'invoke' } });

/** Outbox states the fake database serves in order (one entry per `select state, generation` read). */
function harness(states: { state: string; generation: number }[], dispatchWaitMs = 300) {
  let i = 0;
  const h = fakeDb((s) => (s.includes('select state, generation') ? (states[Math.min(i++, states.length - 1)] ? [states[Math.min(i - 1, states.length - 1)]] : []) : []));
  const deliver = jest.fn().mockResolvedValue(undefined);
  const runner = { deliver, consumerQueues: () => ['wb_jobs'] } as unknown as JobsRunner;
  const br = new BullmqRunner(h.db, { ...DEFAULT_JOBS_CONFIG }, ENV, runner, new BullmqTransport());
  br.setDispatchWaitMs(dispatchWaitMs);
  return { br, deliver, h };
}

describe('[platform] repeated outbox repair ends in a dead letter (spec §6.9)', () => {
  test('each repair adds one recorded attempt, so deliveries reach maxAttempts', async () => {
    const max = DEFAULT_JOBS_CONFIG.maxAttempts;
    const { br, deliver } = harness([{ state: 'dispatched', generation: max }, { state: 'consumed', generation: max }]);
    // repair_outbox bumps _wbAttempts once per repair; after max - 1 repairs the next delivery is the last allowed one
    await br.process('wb_jobs', { data: { ...data(max), message: { workspaceId: WS, kind: 'invoke', _wbAttempts: max - 1 } }, stalledCounter: 0 });
    expect(deliver.mock.calls[0][1].deliveries).toBe(max);
  });
});

describe('[platform] BullmqRunner outcome mapping (spec §6.6)', () => {
  test('success: fence passes, the handler delivery runs with generation as the claim, the row ends consumed -> job completes', async () => {
    const { br, deliver } = harness([{ state: 'dispatched', generation: 0 }, { state: 'consumed', generation: 0 }]);
    expect(await br.process('wb_jobs', { data: data(), stalledCounter: 0 })).toBe('consumed');
    expect(deliver).toHaveBeenCalledWith('wb_jobs', { msgId: data().id, workspaceId: WS, claim: 0, deliveries: 1, message: data().message });
  });

  test('the fence and the outcome read the row through private.queue_outbox_state, never the tenant table', async () => {
    const { br, h } = harness([{ state: 'dispatched', generation: 0 }, { state: 'consumed', generation: 0 }]);
    await br.process('wb_jobs', { data: data(), stalledCounter: 0 });
    const reads = h.stmts().filter((s) => s.sql.includes('select state, generation'));
    expect(reads).toHaveLength(2);
    for (const r of reads) {
      expect(r.sql).toContain('from private.queue_outbox_state(');
      expect(r.sql).not.toContain('public.queue_outbox');
      expect(r.params).toEqual([WS, data().id]);
    }
  });

  test('deliveries count recorded failures and stalls, never the generation (pauses move it)', async () => {
    const { br, deliver } = harness([{ state: 'dispatched', generation: 9 }, { state: 'consumed', generation: 9 }]);
    const d = { ...data(9), message: { workspaceId: WS, kind: 'invoke', _wbAttempts: 2 } };
    await br.process('wb_jobs', { data: d, stalledCounter: 1 });
    expect(deliver.mock.calls[0][1]).toMatchObject({ claim: 9, deliveries: 4, message: { workspaceId: WS, kind: 'invoke' } });
    expect(deliver.mock.calls[0][1].message).not.toHaveProperty('_wbAttempts');
    const paused = harness([{ state: 'dispatched', generation: 9 }, { state: 'consumed', generation: 9 }]);
    await paused.br.process('wb_jobs', { data: data(9), stalledCounter: 0 }); // nine pauses, no failure
    expect(paused.deliver.mock.calls[0][1]).toMatchObject({ deliveries: 1 });
  });

  test('fence miss (consumed, cancelled, dead or another generation): acked without running the handler', async () => {
    for (const row of [{ state: 'consumed', generation: 0 }, { state: 'cancelled', generation: 0 }, { state: 'dead', generation: 0 }, { state: 'dispatched', generation: 5 }]) {
      const { br, deliver } = harness([row]);
      expect(await br.process('wb_jobs', { data: data(), stalledCounter: 0 })).toBe('fence_miss');
      expect(deliver).not.toHaveBeenCalled();
    }
    const { br, deliver } = harness([]); // row gone
    expect(await br.process('wb_jobs', { data: data(), stalledCounter: 0 })).toBe('fence_miss');
    expect(deliver).not.toHaveBeenCalled();
  });

  test('failure (retry / pause): the handler tx wrote a new pending generation; the BullMQ job still completes', async () => {
    const { br } = harness([{ state: 'dispatched', generation: 0 }, { state: 'pending', generation: 1 }]);
    expect(await br.process('wb_jobs', { data: data(), stalledCounter: 0 })).toBe('superseded');
  });

  test('dead: the job throws DeadLetteredError so it lands in the failed set (7 days)', async () => {
    const { br } = harness([{ state: 'dispatched', generation: 0 }, { state: 'dead', generation: 0 }]);
    await expect(br.process('wb_jobs', { data: data(), stalledCounter: 0 })).rejects.toBeInstanceOf(DeadLetteredError);
  });

  test('infrastructure failure: the row is still dispatched afterwards -> the job fails and repair replays it', async () => {
    const { br } = harness([{ state: 'dispatched', generation: 0 }, { state: 'dispatched', generation: 0 }]);
    await expect(br.process('wb_jobs', { data: data(), stalledCounter: 0 })).rejects.toBeInstanceOf(DeliveryUnresolvedError);
  });

  test('an unexpected error from the delivery propagates (job -> failed set, row stays dispatched for repair)', async () => {
    const { br, deliver } = harness([{ state: 'dispatched', generation: 0 }]);
    deliver.mockRejectedValue(new Error('db unreachable'));
    await expect(br.process('wb_jobs', { data: data(), stalledCounter: 0 })).rejects.toThrow('db unreachable');
  });

  test('picked up before the relay committed its dispatched mark: waits, then runs', async () => {
    // the order is the served states (pending, pending, dispatched), not the clock; the wait budget is only a ceiling here, so a loaded box (slow reads, late timers) cannot trip it. The budget running out is the next test.
    const { br, deliver } = harness([{ state: 'pending', generation: 0 }, { state: 'pending', generation: 0 }, { state: 'dispatched', generation: 0 }, { state: 'consumed', generation: 0 }], 60_000);
    expect(await br.process('wb_jobs', { data: data(), stalledCounter: 0 })).toBe('consumed');
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  test('never dispatched within the wait: the job fails (repair replays), the handler never runs', async () => {
    const { br, deliver } = harness([{ state: 'pending', generation: 0 }]);
    br.setDispatchWaitMs(150);
    await expect(br.process('wb_jobs', { data: data(), stalledCounter: 0 })).rejects.toBeInstanceOf(DeliveryUnresolvedError);
    expect(deliver).not.toHaveBeenCalled();
  });

  test('is inert outside a worker process; start refuses without REDIS_URL', () => {
    const runner = { consumerQueues: () => ['wb_jobs'] } as unknown as JobsRunner;
    const db = fakeDb().db;
    const mk = (env: Partial<Env>, t = new BullmqTransport()) => new BullmqRunner(db, { ...DEFAULT_JOBS_CONFIG }, { ...ENV, ...env } as Env, runner, t);
    expect(mk({}).enabled).toBe(true);
    expect(mk({ WORKER_MODE: 'api' }).enabled).toBe(false);
    expect(() => mk({}).start()).toThrow(/REDIS_URL/);
    const off = mk({ WORKER_MODE: 'api' });
    off.onApplicationBootstrap();
    expect(off.isRunning()).toBe(false);
  });
});

/** The fence read of a job sees `dispatched`, every later read of it `consumed` (the handler committed). */
function perJobStates() {
  const seen = new Map<string, number>();
  return (s: string, params: unknown[]) => {
    if (!s.includes('select state, generation')) return [];
    const id = String(params[1]);
    const n = seen.get(id) ?? 0;
    seen.set(id, n + 1);
    return [{ state: n === 0 ? 'dispatched' : 'consumed', generation: 0 }];
  };
}

describe('[platform] per-workspace concurrency in the BullMQ runner (FF1)', () => {
  const OTHER = 'bbbbbbbb-0000-0000-0000-000000000001';
  const slots = new Map<string, number>();
  const limiter = {
    renewEveryMs: 10_000,
    acquire: jest.fn(async (s: { key: string }, limit: number) => {
      const n = slots.get(s.key) ?? 0;
      if (n >= limit) return false;
      slots.set(s.key, n + 1);
      return true;
    }),
    renew: jest.fn(async () => true),
    release: jest.fn(async (s: { key: string }) => void slots.set(s.key, (slots.get(s.key) ?? 1) - 1)),
  };
  const job = (ws: string, id: string) => ({ data: { ...data(), workspaceId: ws, id, message: { workspaceId: ws, kind: 'invoke' } }, stalledCounter: 0, moveToDelayed: jest.fn().mockResolvedValue(undefined) });

  function build(limit: number) {
    const waiting: (() => void)[] = [];
    const gate = { release: () => waiting.shift()?.() };
    let running = 0;
    let peak = 0;
    const deliver = jest.fn(async () => {
      running++;
      peak = Math.max(peak, running);
      await new Promise<void>((r) => waiting.push(r));
      running--;
    });
    const runner = { deliver, consumerQueues: () => ['wb_jobs'], concurrencyOf: () => ({ consumer: 'invoke', limit }), concurrencyTable: () => [] } as unknown as JobsRunner;
    const h = fakeDb(perJobStates());
    const br = new BullmqRunner(h.db, { ...DEFAULT_JOBS_CONFIG }, ENV, runner, new BullmqTransport(), limiter as never);
    br.setDispatchWaitMs(50);
    return { br, deliver, peak: () => peak, gate, fenceReads: () => h.stmts().filter((x) => x.sql.includes('select state, generation')).length };
  }
  beforeEach(() => {
    slots.clear();
    jest.clearAllMocks();
  });

  test('limit 1: a second job of the same workspace is delayed (no attempt spent, nothing delivered) while another workspace runs', async () => {
    const { br, deliver, gate } = build(1);
    const first = job(WS, 'id-1');
    const second = job(WS, 'id-2');
    const other = job(OTHER, 'id-3');
    const p1 = br.process('wb_jobs', first, 'tok');
    await new Promise((r) => setTimeout(r, 20));
    await expect(br.process('wb_jobs', second, 'tok')).rejects.toBeInstanceOf(DelayedError);
    expect(second.moveToDelayed).toHaveBeenCalledTimes(1);
    expect(second.moveToDelayed.mock.calls[0][0]).toBeGreaterThan(Date.now());
    expect(second.moveToDelayed.mock.calls[0][1]).toBe('tok');
    const p3 = br.process('wb_jobs', other, 'tok'); // the other workspace is not held back
    await new Promise((r) => setTimeout(r, 20));
    expect(deliver).toHaveBeenCalledTimes(2);
    gate.release();
    await new Promise((r) => setTimeout(r, 20));
    gate.release();
    await Promise.all([p1, p3]);
  });

  test('a refused job costs Redis only: no outbox fence query, and the delay grows with its attempts started', async () => {
    const holder = build(1);
    const first = job(WS, 'id-1');
    const p1 = holder.br.process('wb_jobs', first, 'tok');
    await new Promise((r) => setTimeout(r, 20));
    const refused = job(WS, 'id-2') as ReturnType<typeof job> & { attemptsStarted: number };
    refused.attemptsStarted = 5;
    const before = holder.fenceReads();
    await expect(holder.br.process('wb_jobs', refused, 'tok')).rejects.toBeInstanceOf(DelayedError);
    expect(holder.fenceReads()).toBe(before); // the refusal never touched Postgres
    const wait = refused.moveToDelayed.mock.calls[0][0] - Date.now();
    expect(wait).toBeGreaterThan(8_000);
    expect(wait).toBeLessThanOrEqual(16_000);
    holder.gate.release();
    await p1;
  });

  test('the slot is released when the fence misses or the job fails, not only after a delivery', async () => {
    const h = fakeDb(() => []); // the outbox row is gone: fence miss
    const runner = { deliver: jest.fn(), consumerQueues: () => ['wb_jobs'], concurrencyOf: () => ({ consumer: 'invoke', limit: 1 }), concurrencyTable: () => [] } as unknown as JobsRunner;
    const br = new BullmqRunner(h.db, { ...DEFAULT_JOBS_CONFIG }, ENV, runner, new BullmqTransport(), limiter as never);
    expect(await br.process('wb_jobs', job(WS, 'id-9'), 'tok')).toBe('fence_miss');
    expect(limiter.release).toHaveBeenCalledTimes(1);
    expect([...slots.values()]).toEqual([0]);
  });

  test('the slot is released when the delivery throws, so a failure does not hold the workspace', async () => {
    const { br, deliver } = build(1);
    deliver.mockRejectedValueOnce(new Error('boom'));
    await expect(br.process('wb_jobs', job(WS, 'id-1'), 'tok')).rejects.toThrow('boom');
    expect(limiter.release).toHaveBeenCalledTimes(1);
    expect([...slots.values()]).toEqual([0]);
  });

  test('without a limiter nothing changes: the job is delivered', async () => {
    const h = fakeDb(perJobStates());
    const deliver = jest.fn().mockResolvedValue(undefined);
    const runner = { deliver, consumerQueues: () => ['wb_jobs'], concurrencyOf: () => null, concurrencyTable: () => [] } as unknown as JobsRunner;
    const br = new BullmqRunner(h.db, { ...DEFAULT_JOBS_CONFIG }, ENV, runner, new BullmqTransport());
    br.setDispatchWaitMs(50);
    await br.process('wb_jobs', job(WS, 'id-1'));
    expect(deliver).toHaveBeenCalledTimes(1);
  });
});
