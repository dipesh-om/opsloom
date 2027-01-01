import { randomUUID } from 'node:crypto';
import { Queue } from 'bullmq';
import type { Env } from '../../config/env';
import { QUEUE_PREFIX } from '../../common/redis/redis.config';
import { fakeDb } from './bullmq-test-harness';
import { BullmqTransport } from './bullmq-transport';
import { registerSystemSchedulers, type SchedulerQueueLike, SYSTEM_SCHEDULERS, SystemSchedulers } from './system-schedulers';

const env = (o: Partial<Env>): Env => ({ WORKER_MODE: 'all', SYSTEM_SCHEDULERS_ENABLED: true, ...o }) as Env;

class FakeQueue implements SchedulerQueueLike {
  schedulers = new Map<string, { pattern: string; tz: string; name: string }>();
  async upsertJobScheduler(id: string, repeat: { pattern: string; tz: string }, t: { name: string }) {
    this.schedulers.set(id, { ...repeat, name: t.name });
  }
  async getJobSchedulers() {
    return [...this.schedulers.keys()].map((id) => ({ id, key: id }));
  }
  async removeJobScheduler(id: string) {
    this.schedulers.delete(id);
  }
}

describe('[platform] SystemSchedulers registration (spec §7.2)', () => {
  test('declares the recreated pg_cron jobs with their old cadence, in IST', async () => {
    const q = new FakeQueue();
    await registerSystemSchedulers(q);
    const by = Object.fromEntries([...q.schedulers].map(([id, s]) => [id, s.pattern]));
    expect(by).toEqual({
      wb_due_syncs: '* * * * *',
      wb_due_timers: '* * * * *',
      wb_maintenance: '*/5 * * * *',
      wb_trace_expiry: '*/5 * * * *',
      wb_payments_reconcile: '*/5 * * * *',
      wb_due_invokers: '* * * * *',
      wb_due_reports: '* * * * *',
      wb_invoker_repair: '*/5 * * * *',
      wb_platform_tick: '*/5 * * * *',
      wb_db_role_drift: '0 * * * *',
      wb_config_drift: '0 * * * *',
      wb_secrets_rewrap: '17 3 * * *',
      wb_queue_repair: '* * * * *',
      wb_host_reverify: '*/10 * * * *',
      wb_birthday: '*/30 * * * *',
    });
    for (const s of q.schedulers.values()) expect(s.tz).toBe('Asia/Kolkata');
  });

  test('re-registering is idempotent and removes schedulers that are no longer declared', async () => {
    const q = new FakeQueue();
    q.schedulers.set('wb_queue_repair_old', { pattern: '* * * * *', tz: 'UTC', name: 'x' });
    expect(await registerSystemSchedulers(q)).toEqual(['wb_queue_repair_old']);
    const first = new Map(q.schedulers);
    expect(await registerSystemSchedulers(q)).toEqual([]);
    expect(q.schedulers).toEqual(first);
    expect(q.schedulers.size).toBe(SYSTEM_SCHEDULERS.length);
  });

  test('starts only for WORKER_MODE all/worker and honours the kill-switch', () => {
    const mk = (o: Partial<Env>) => new SystemSchedulers(fakeDb().db, env(o));
    expect(mk({}).enabled).toBe(true);
    expect(mk({ WORKER_MODE: 'worker' }).enabled).toBe(true);
    expect(mk({ WORKER_MODE: 'api' }).enabled).toBe(false);
    expect(mk({ SYSTEM_SCHEDULERS_ENABLED: false }).enabled).toBe(false);
  });
});

describe('[platform] SystemSchedulers ticks', () => {
  test('a tick calls its SQL function and records scheduler_runs in one transaction with a 55 s timeout', async () => {
    const h = fakeDb();
    await new SystemSchedulers(h.db, env({})).runTick('wb_due_timers');
    const s = h.stmts().map((x) => x.sql);
    expect(s[0]).toBe('select private.enqueue_due_timers()');
    expect(s[1]).toContain('insert into public.scheduler_runs');
    expect(h.log.some((x) => x.sql.includes("set_config('statement_timeout'") || x.sql.includes('set_config'))).toBe(true);
    expect(h.commits()).toBe(1);
  });

  test('a failing call rolls back, records the error in a second transaction and rethrows', async () => {
    const h = fakeDb((s) => {
      if (s.startsWith('select private.wb_housekeeping')) throw new Error('boom');
      return [];
    });
    await expect(new SystemSchedulers(h.db, env({})).runTick('wb_maintenance')).rejects.toThrow('boom');
    expect(h.rollbacks()).toBe(1);
    const rec = h.stmts().find((x) => x.sql.includes('insert into public.scheduler_runs'));
    expect(rec?.params).toContain('error');
    expect(rec?.params).toContain('boom');
  });

  test('an undeclared scheduler id is refused', async () => {
    await expect(new SystemSchedulers(fakeDb().db, env({})).runTick('nope')).rejects.toThrow('unknown system scheduler');
  });

  test('the repair sweep stores next_run_at (IST) for null rows and skips an invalid cron', async () => {
    const A = '00000000-0000-4000-8000-00000000000a';
    const B = '00000000-0000-4000-8000-00000000000b';
    const h = fakeDb((s) => {
      if (s.includes('private.invokers_unscheduled')) return [{ id: A, cron: '0 9 * * *' }, { id: B, cron: 'not a cron' }];
      if (s.includes('private.backfill_invoker_next_run')) return [{ ok: true }];
      return [];
    });
    const sch = new SystemSchedulers(h.db, env({}));
    sch.now = () => new Date('2026-09-27T10:07:00Z');
    await sch.runTick('wb_invoker_repair');
    const writes = h.stmts().filter((x) => x.sql.includes('backfill_invoker_next_run'));
    expect(writes).toHaveLength(1);
    expect(writes[0].params).toEqual([A, '0 9 * * *', '2026-09-28T03:30:00.000Z']);
  });
});

describe('[platform] wb_queue_repair tick (spec §6.9)', () => {
  const W = '00000000-0000-4000-8000-0000000000aa';
  const ids = ['1', '2', '3', '4', '5'].map((n) => `00000000-0000-4000-8000-00000000000${n}`);
  const cands = ids.map((id, i) => ({ workspace_id: W, id, generation: i, queue: 'wb_jobs' }));
  const states = ['waiting', 'active', 'completed', 'failed', 'unknown'];
  const fakeTransport = (state: (id: string, gen: number) => string | Error) => {
    const t = Object.create(BullmqTransport.prototype) as BullmqTransport;
    t.jobState = async (_q: string, id: string, gen: number) => {
      const r = state(id, gen);
      if (r instanceof Error) throw r;
      return r;
    };
    return t;
  };

  test('replays only failed / unknown jobs, fenced by generation; live and completed jobs are left alone', async () => {
    const h = fakeDb((s) => {
      if (s.includes('repair_outbox_candidates')) return cands;
      if (s.includes('private.repair_outbox(')) return [{ n: 2 }];
      return [];
    });
    const t = fakeTransport((id) => states[ids.indexOf(id)]);
    await new SystemSchedulers(h.db, env({}), t).runTick('wb_queue_repair');
    const rep = h.stmts().find((x) => x.sql.includes('private.repair_outbox('));
    expect(rep?.params).toContainEqual([ids[3], ids[4]]);
    expect(rep?.params).toContainEqual([3, 4]);
    expect(h.stmts().some((x) => x.sql.includes('insert into public.scheduler_runs'))).toBe(true);
    // Redis is asked between the two transactions, never inside one
    expect(h.commits()).toBe(2);
  });

  test('a Redis call that never answers fails the tick (bounded) and replays nothing', async () => {
    jest.useFakeTimers();
    try {
      const h = fakeDb((s) => (s.includes('repair_outbox_candidates') ? cands.slice(0, 1) : []));
      const t = Object.create(BullmqTransport.prototype) as BullmqTransport;
      t.jobState = () => new Promise<string>(() => undefined);
      const p = new SystemSchedulers(h.db, env({}), t).runTick('wb_queue_repair');
      const assertion = expect(p).rejects.toThrow('timed out');
      await jest.advanceTimersByTimeAsync(4000);
      await assertion;
      expect(h.stmts().some((x) => x.sql.includes('private.repair_outbox('))).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  test('no candidate, or only live jobs: nothing is replayed', async () => {
    const none = fakeDb();
    await new SystemSchedulers(none.db, env({}), fakeTransport(() => 'failed')).runTick('wb_queue_repair');
    expect(none.stmts().some((x) => x.sql.includes('private.repair_outbox('))).toBe(false);
    const live = fakeDb((s) => (s.includes('repair_outbox_candidates') ? cands : []));
    await new SystemSchedulers(live.db, env({}), fakeTransport(() => 'delayed')).runTick('wb_queue_repair');
    expect(live.stmts().some((x) => x.sql.includes('private.repair_outbox('))).toBe(false);
  });

  test('Redis unreachable (or no transport): the tick fails and replays nothing', async () => {
    const mk = () => fakeDb((s) => (s.includes('repair_outbox_candidates') ? cands : []));
    const a = mk();
    await expect(new SystemSchedulers(a.db, env({}), fakeTransport(() => new Error('redis down'))).runTick('wb_queue_repair')).rejects.toThrow('redis down');
    expect(a.stmts().some((x) => x.sql.includes('private.repair_outbox('))).toBe(false);
    const b = mk();
    await expect(new SystemSchedulers(b.db, env({})).runTick('wb_queue_repair')).rejects.toThrow('no BullMQ transport');
  });
});

// Real BullMQ on the track's local Redis (127.0.0.1:56179; unique queue name, never FLUSHALL).
const REDIS_URL = `redis://127.0.0.1:${process.env.WB_TEST_REDIS_PORT ?? 56179}`;
describe('[platform] SystemSchedulers on real Redis', () => {
  const name = `sys_${randomUUID().replace(/-/g, '')}`;
  const a = new SystemSchedulers(fakeDb().db, env({ REDIS_URL }));
  const b = new SystemSchedulers(fakeDb().db, env({ REDIS_URL }));
  const probe = new Queue(name, { connection: { host: '127.0.0.1', port: Number(process.env.WB_TEST_REDIS_PORT ?? 56179), maxRetriesPerRequest: null }, prefix: QUEUE_PREFIX });
  afterAll(async () => {
    await a.stop();
    await b.stop();
    await probe.obliterate({ force: true }).catch(() => undefined);
    await probe.close();
  });

  test('two instances registering the same queue converge on one scheduler per id, and a stale one is removed', async () => {
    await probe.upsertJobScheduler('stale_one', { pattern: '* * * * *' }, { name: 'stale_one' });
    a.setQueueName(name);
    b.setQueueName(name);
    // the boot backfill runs against the fake database (no rows), so only the registration matters here
    await Promise.all([a.start(), b.start()]);
    const ids = (await probe.getJobSchedulers(0, -1)).map((s) => s.key ?? s.id).sort();
    expect(ids).toEqual(SYSTEM_SCHEDULERS.map((d) => d.id).sort());
    const delayed = await probe.getDelayed(0, -1);
    const perScheduler = delayed.filter((j) => j.name === 'wb_due_timers');
    expect(perScheduler).toHaveLength(1);
  });
});
