import IORedis, { type Redis, type RedisOptions } from 'ioredis';
import { QUEUE_PREFIX } from '../../common/redis/redis.config';

/**
 * Per-(queue, consumer, workspace) concurrency slots in Redis, shared by every worker process (FF1). A slot is a member of a
 * sorted set scored by its expiry (Redis `TIME` + `ttlMs`), so a worker that is killed leaves nothing behind: its slot lapses
 * on its own, and acquire first drops the lapsed ones. A live delivery renews its slot on the BullMQ lock cadence.
 */
const ACQUIRE = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[2]) then return 0 end
redis.call('ZADD', KEYS[1], now + tonumber(ARGV[3]), ARGV[1])
redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[3]) * 2)
return 1`;
const RENEW = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
if redis.call('ZSCORE', KEYS[1], ARGV[1]) == false then return 0 end
redis.call('ZADD', KEYS[1], 'XX', now + tonumber(ARGV[2]), ARGV[1])
redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[2]) * 2)
return 1`;

/**
 * How long a refused delivery waits before it is offered again: 1 s after the first refusal, doubling to a 60 s cap, with jitter
 * (half to full) so a backlog does not retry in step. `refusals` counts the times this job was already started (BullMQ's
 * `attemptsStarted`), so a workspace with a big backlog costs Redis a refusal per job per minute, not per second.
 */
export function concurrencyRetryDelayMs(refusals = 1, random: () => number = Math.random): number {
  const base = Math.min(60_000, 1_000 * 2 ** Math.min(Math.max(refusals, 1) - 1, 6));
  return Math.floor(base / 2 + random() * (base / 2));
}

export interface ConcurrencySlot {
  key: string;
  member: string;
}

export class WorkspaceConcurrencyLimiter {
  #redis: Promise<Redis> | null = null;

  constructor(
    private readonly connection: RedisOptions,
    private readonly ttlMs = 60_000,
  ) {}

  get renewEveryMs(): number {
    return Math.floor(this.ttlMs / 2);
  }

  #client(): Promise<Redis> {
    // never an offline queue: a Redis outage must fail the delivery quickly (it is retried), not hang the worker
    this.#redis ??= (async () => {
      const r = new IORedis({ ...this.connection, lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 1 });
      r.on('error', () => undefined);
      try {
        await r.connect();
      } catch (e) {
        this.#redis = null; // the next delivery tries again
        r.disconnect();
        throw e;
      }
      return r;
    })();
    return this.#redis;
  }

  static key(queue: string, consumer: string, workspaceId: string): string {
    return `${QUEUE_PREFIX}:conc:${queue}:${consumer}:${workspaceId}`;
  }

  /** true = the slot is taken; false = `limit` slots of this key are already live. */
  async acquire(slot: ConcurrencySlot, limit: number): Promise<boolean> {
    return (await (await this.#client()).eval(ACQUIRE, 1, slot.key, slot.member, limit, this.ttlMs)) === 1;
  }

  async renew(slot: ConcurrencySlot): Promise<boolean> {
    return (await (await this.#client()).eval(RENEW, 1, slot.key, slot.member, this.ttlMs)) === 1;
  }

  async release(slot: ConcurrencySlot): Promise<void> {
    await (await this.#client()).zrem(slot.key, slot.member);
  }

  async close(): Promise<void> {
    const pending = this.#redis;
    this.#redis = null;
    const r = await pending?.catch(() => undefined);
    await r?.quit().catch(() => undefined);
  }
}
