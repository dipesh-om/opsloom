// Supabase reduction Q0 (§6.11): BullMQ on a real Redis. Skipped unless REDIS_URL or WB_TEST_REDIS_URL is set (the
// track's sidecar: `node scripts/redis.mjs up <base>`). Touches only its own uniquely named queue, never FLUSHALL.
import { randomUUID } from 'node:crypto';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { QUEUE_PREFIX, redisConnectionOptions } from '../../src/common/redis/redis.config';

const url = process.env.WB_TEST_REDIS_URL || process.env.REDIS_URL;
const d = url ? describe : describe.skip;

d('[platform] BullMQ on a real Redis', () => {
  const opts = redisConnectionOptions({ REDIS_URL: url, REDIS_PASSWORD: process.env.REDIS_PASSWORD, REDIS_TLS_CA: process.env.REDIS_TLS_CA })!;
  const name = `q0-${randomUUID()}`;
  let admin: Redis;
  let queueConn: Redis;
  let queue: Queue;

  beforeAll(() => {
    admin = new Redis(opts);
    queueConn = new Redis(opts);
    queue = new Queue(name, { connection: queueConn, prefix: QUEUE_PREFIX });
  });
  afterAll(async () => {
    // obliterate removes only this queue's keys (force: even with active/waiting jobs); else SCAN+DEL only our prefix
    await queue?.obliterate({ force: true }).catch(async () => {
      let cursor = '0';
      do {
        const [next, keys] = await admin.scan(cursor, 'MATCH', `${QUEUE_PREFIX}:${name}:*`, 'COUNT', 500);
        cursor = next;
        if (keys.length) await admin.del(...keys);
      } while (cursor !== '0');
    });
    await queue?.close();
    queueConn?.disconnect();
    admin?.disconnect();
  });

  test('maxmemory-policy is noeviction (eviction would corrupt queue state)', async () => {
    // INFO memory, not CONFIG GET: managed Redis (Memorystore) disables CONFIG
    const policy = /^maxmemory_policy:(.*)$/m.exec(await admin.info('memory'))?.[1]?.trim();
    if (policy !== 'noeviction') {
      throw new Error(`Redis at the test URL has maxmemory_policy=${policy}; BullMQ requires "noeviction". Start it with --maxmemory-policy noeviction.`);
    }
  });

  test('every key of a queue carries the {wb} hash tag', async () => {
    await queue.add('plain', { n: 1 });
    await queue.add('delayed', { n: 2 }, { delay: 60_000 });
    await queue.add('prio', { n: 3 }, { priority: 5, jobId: 'fixed-id' });
    await queue.upsertJobScheduler(`sch-${name}`, { every: 3_600_000 }, { name: 'tick', data: {} });

    const mine: string[] = [];
    let cursor = '0';
    do {
      const [next, keys] = await admin.scan(cursor, 'MATCH', `${QUEUE_PREFIX}:${name}:*`, 'COUNT', 500);
      cursor = next;
      mine.push(...keys);
    } while (cursor !== '0');
    expect(mine.length).toBeGreaterThanOrEqual(5);
    expect(mine.every((k) => k.startsWith(`{wb}:${name}:`))).toBe(true);

    // nothing of this queue lives outside the tag (a key without the braces would hash to another slot)
    let c2 = '0';
    const stray: string[] = [];
    do {
      const [next, keys] = await admin.scan(c2, 'MATCH', `*${name}*`, 'COUNT', 500);
      c2 = next;
      stray.push(...keys.filter((k) => !k.startsWith('{wb}:')));
    } while (c2 !== '0');
    expect(stray).toEqual([]);
  });

  test('delayed job comes back through the same prefix', async () => {
    const counts = await queue.getJobCounts('wait', 'delayed', 'prioritized');
    expect(counts.delayed).toBeGreaterThanOrEqual(1);
  });
});
