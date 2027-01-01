import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { Redis } from 'ioredis';
import { redisConnectionOptions } from '../../common/redis/redis.config';
import { ENV, type Env } from '../../config/env';

/**
 * The two ioredis connections of the socket.io Redis adapter (pub and sub, separate from BullMQ's; supabase-reduction
 * design §10.2). Only built when `REDIS_URL` is set; otherwise `connections` is null and the gateway keeps socket.io's
 * in-memory adapter (single process). `maxRetriesPerRequest: null` keeps the subscriber retrying across a Redis restart
 * instead of failing commands. Nothing relies on key eviction (the adapter uses pub/sub channels only). Closed on destroy.
 */
@Injectable()
export class RealtimeRedis implements OnModuleDestroy {
  readonly #logger = new Logger(RealtimeRedis.name);
  #closeWithAdapter = false;
  #closing: Promise<void> | null = null;
  readonly connections: { pub: Redis; sub: Redis } | null;

  constructor(@Inject(ENV) env: Env) {
    if (!env.REDIS_URL) {
      this.connections = null;
      return;
    }
    const make = (): Redis => {
      // Q0's options carry TLS/AUTH and `maxRetriesPerRequest: null`.
      const r = new Redis(redisConnectionOptions(env) ?? {});
      r.on('error', (err: Error) => this.#logger.warn({ err: err.message }, 'realtime redis connection error'));
      return r;
    };
    this.connections = { pub: make(), sub: make() };
  }

  /**
   * Hands shutdown to `RealtimeIoAdapter.dispose`: `Server.close()` runs after module destroy and makes the Redis adapter
   * fire (unawaited) unsubscribes, which reject if the connections were already quit.
   */
  closeWithAdapter(): void {
    this.#closeWithAdapter = true;
  }

  async onModuleDestroy(): Promise<void> {
    if (!this.#closeWithAdapter) await this.close();
  }

  /** Quits both connections; idempotent. */
  close(): Promise<void> {
    this.#closing ??= this.#quit();
    return this.#closing;
  }

  async #quit(): Promise<void> {
    if (!this.connections) return;
    const { pub, sub } = this.connections;
    // The adapter's close() fires unsubscribes without awaiting them; let their replies land (these commands queue behind
    // them) before QUIT, so shutdown does not leave rejected promises behind.
    await Promise.allSettled([sub.unsubscribe(), sub.punsubscribe()]);
    await Promise.allSettled([pub.quit(), sub.quit()]);
  }
}
