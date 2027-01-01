import { randomUUID } from 'node:crypto';
import { DelayedError, Queue, Worker } from 'bullmq';
import IORedis from 'ioredis';
import { concurrencyRetryDelayMs, WorkspaceConcurrencyLimiter } from './concurrency-limiter';

const REDIS = { host: '127.0.0.1', port: Number(process.env.WB_TEST_REDIS_PORT ?? 56179), maxRetriesPerRequest: null as null };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('[platform] WorkspaceConcurrencyLimiter on Redis (FF1)', () => {
  let probe: IORedis;
  const queue = `ff1_${randomUUID().replace(/-/g, '')}`; // unique per run: never a production key
  const keys: string[] = [];
  const slot = (ws: string, member: string = randomUUID()) => {
    const key = WorkspaceConcurrencyLimiter.key(queue, 'kind', ws);
    keys.push(key);
    return { key, member };
  };

  beforeAll(async () => {
    probe = new IORedis({ ...REDIS, lazyConnect: true });
    await probe.connect();
  });
  afterAll(async () => {
    if (keys.length) await probe.del(...keys);
    await probe.quit();
  });

  test('limit 1: the second delivery of a workspace is refused while another workspace still runs', async () => {
    const l = new WorkspaceConcurrencyLimiter(REDIS);
    const a1 = slot('ws-a');
    const a2 = slot('ws-a');
    const b1 = slot('ws-b');
    expect(await l.acquire(a1, 1)).toBe(true);
    expect(await l.acquire(a2, 1)).toBe(false);
    expect(await l.acquire(b1, 1)).toBe(true);
    await l.release(a1);
    expect(await l.acquire(a2, 1)).toBe(true);
    await l.close();
  });

  test('limit 2 admits two and refuses the third; two processes share the count', async () => {
    const one = new WorkspaceConcurrencyLimiter(REDIS);
    const two = new WorkspaceConcurrencyLimiter(REDIS);
    expect(await one.acquire(slot('ws-c'), 2)).toBe(true);
    expect(await two.acquire(slot('ws-c'), 2)).toBe(true);
    expect(await one.acquire(slot('ws-c'), 2)).toBe(false);
    await Promise.all([one.close(), two.close()]);
  });

  test('a killed worker leaves no slot: it lapses by itself; a live delivery that renews keeps it', async () => {
    // no wall-clock: the slot's score is its expiry on Redis's clock, so "the ttl ran out" is made by moving the dead slot's score into
    // the past on the probe connection (the same ZREMRANGEBYSCORE path a real lapse takes); a stalled runner cannot change the outcome
    const ttl = 60_000;
    const l = new WorkspaceConcurrencyLimiter(REDIS, ttl);
    const dead = slot('ws-d');
    const alive = slot('ws-e');
    try {
      expect(await l.acquire(dead, 1)).toBe(true);
      expect(await l.acquire(alive, 1)).toBe(true);
      expect(await l.acquire(slot('ws-d'), 1)).toBe(false); // held until it lapses
      // what the module wrote is "now + ttl" on Redis's clock, so a score moved into the past below is the same thing as a lapse
      const [sec, usec] = await probe.time();
      const redisNow = Number(sec) * 1000 + Math.floor(Number(usec) / 1000);
      const written = Number(await probe.zscore(dead.key, dead.member));
      expect(written).toBeGreaterThan(redisNow + ttl - 10_000);
      expect(written).toBeLessThanOrEqual(redisNow + ttl);
      // a renew pushes the expiry forward: the live slot is first set to expire soon (no waiting), and the renew takes it back to now + ttl
      await probe.zadd(alive.key, 'XX', redisNow + 1_000, alive.member);
      expect(await l.renew(alive)).toBe(true);
      expect(Number(await probe.zscore(alive.key, alive.member))).toBeGreaterThan(redisNow + ttl - 10_000);
      // the dead one's time runs out, the renewed one's does not
      await probe.zadd(dead.key, 'XX', 1, dead.member);
      expect(await l.acquire(slot('ws-d'), 1)).toBe(true); // the dead one is gone by itself
      expect(await l.acquire(slot('ws-e'), 1)).toBe(false); // the renewed one is still held
      expect(await l.renew(dead)).toBe(false); // a lapsed slot is not resurrected
    } finally {
      await l.close();
    }
  });

  test('the retry delay grows with each refusal to a 60 s cap, with jitter', () => {
    expect(concurrencyRetryDelayMs(1, () => 0)).toBe(500);
    expect(concurrencyRetryDelayMs(1, () => 0.999)).toBeLessThan(1_000);
    expect(concurrencyRetryDelayMs(4, () => 0.999)).toBeLessThan(8_000);
    expect(concurrencyRetryDelayMs(4, () => 0.999)).toBeGreaterThan(4_000);
    for (const n of [7, 20, 1000]) expect(concurrencyRetryDelayMs(n, () => 0.999)).toBeLessThan(60_000);
    expect(concurrencyRetryDelayMs(1000, () => 0)).toBe(30_000);
    expect(concurrencyRetryDelayMs(undefined, () => 0)).toBe(500);
  });

  test('a real Worker: three jobs of one workspace at limit 1 run one at a time, another workspace runs alongside, and the delay spends no attempt', async () => {
    const qname = `ff1w_${randomUUID().replace(/-/g, '')}`;
    const l = new WorkspaceConcurrencyLimiter(REDIS);
    const q = new Queue(qname, { connection: REDIS, prefix: '{wb}' });
    const running = new Map<string, number>();
    let peakA = 0;
    let otherDuringA = 0;
    // latches instead of a sleep: the first A job is held in its body until B has looked and seen A running, and B looks only once an A
    // job is running, so the overlap does not depend on how fast this machine is; the bounded wait only turns a hang into a failure
    const latch = (stuck: string) => {
      let open!: () => void;
      const opened = new Promise<void>((r) => (open = r));
      return {
        open,
        wait: () => {
          let timer: NodeJS.Timeout;
          const timeout = new Promise<never>((_, rej) => (timer = setTimeout(() => rej(new Error(stuck)), 10_000)));
          return Promise.race([opened, timeout]).finally(() => clearTimeout(timer));
        },
      };
    };
    const aRunning = latch('A never started: B waited 10 s for an A job to be running');
    const bLooked = latch('B never saw A running: the first A job waited 10 s for B to look');
    let aHolder: string | null = null;
    const done: string[] = [];
    const worker = new Worker(
      qname,
      async (job, token) => {
        const ws = job.data.ws as string;
        const s = slot(ws, `${job.id}`);
        if (!(await l.acquire(s, 1))) {
          await job.moveToDelayed(Date.now() + 150, token);
          throw new DelayedError();
        }
        try {
          running.set(ws, (running.get(ws) ?? 0) + 1);
          peakA = Math.max(peakA, running.get('A') ?? 0);
          if (ws === 'A' && aHolder === null) {
            aHolder = `${job.id}`;
            aRunning.open();
            await bLooked.wait(); // held until B has looked: B runs alongside, and the other A jobs are refused meanwhile
          }
          if (ws === 'B') {
            await aRunning.wait();
            if ((running.get('A') ?? 0) > 0) otherDuringA++;
            bLooked.open();
          }
          done.push(`${ws}:${job.id}`);
        } finally {
          running.set(ws, (running.get(ws) ?? 1) - 1);
          await l.release(s);
        }
      },
      { connection: REDIS, prefix: '{wb}', concurrency: 10 },
    );
    worker.on('error', () => undefined);
    // a latch that times out throws inside the job: surface its named message, not just "expected length 4"
    const failures: string[] = [];
    worker.on('failed', (_job, err) => failures.push(err.message));
    try {
      await q.addBulk([1, 2, 3].map((i) => ({ name: 'j', data: { ws: 'A' }, opts: { jobId: `a${i}`, attempts: 1 } })).concat([{ name: 'j', data: { ws: 'B' }, opts: { jobId: 'b1', attempts: 1 } }]));
      const until = Date.now() + 15_000;
      while (done.length < 4 && failures.length === 0 && Date.now() < until) await sleep(50);
      expect(failures).toEqual([]);
      expect(done).toHaveLength(4);
      expect(peakA).toBe(1);
      expect(otherDuringA).toBe(1);
      for (const id of ['a1', 'a2', 'a3']) {
        const j = await q.getJob(id);
        expect(await j?.getState()).toBe('completed');
        expect(j?.attemptsMade).toBe(1); // only the run that completed; the delays spent none
        expect(j?.failedReason).toBeFalsy();
      }
    } finally {
      await worker.close();
      await q.obliterate({ force: true }).catch(() => undefined);
      await q.close();
      await l.close();
    }
  }, 20_000);
});
