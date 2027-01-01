import { Controller, Get, Inject, Logger, Res } from '@nestjs/common';
import type { Response } from 'express';
import type { Pool } from 'pg';
import { z } from 'zod';
import { Contract } from '../../common/contract';
import { Public } from '../../common/decorators';
import { PlatformError } from '../../common/errors';
import { PG_POOL } from '../../db/db.service';
import { BullmqTransport } from '../jobs/bullmq-transport';
import { MetricsService } from './metrics.service';

const READY_TIMEOUT_MS = 3_000;

type Check = 'ok' | 'down';

/** Rejects after `ms`; the timer is cleared either way. */
async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('readiness timeout')), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

@Controller('health')
@Public()
export class HealthController {
  readonly #logger = new Logger('HealthController');

  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly transport: BullmqTransport,
  ) {}

  /** Liveness: the process is up. */
  @Get()
  @Contract({ response: z.object({ status: z.literal('ok') }) })
  live(): { status: 'ok' } {
    return { status: 'ok' };
  }

  /**
   * Readiness (02 §3 HealthModule): the database answers through the service's own pool and Redis (BullMQ) answers a
   * PING through `BullmqTransport.ping`. Failure → 503 `not_ready` with `details {db, redis}` (`ok|down`). Bounded by
   * `READY_TIMEOUT_MS`.
   */
  @Get('ready')
  @Contract({ response: z.object({ db: z.literal('ok'), redis: z.literal('ok') }) })
  async ready(): Promise<{ db: 'ok'; redis: 'ok' }> {
    const deadline = Date.now() + READY_TIMEOUT_MS;
    const left = () => Math.max(1, deadline - Date.now());
    let db: Check = 'ok';
    let redis: Check = 'ok';
    try {
      await withTimeout(this.pool.query('select 1'), left());
    } catch {
      db = 'down';
    }
    try {
      await withTimeout(this.transport.ping(), left());
    } catch (err) {
      redis = 'down';
      this.#logger.warn(`not ready: redis check failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (db !== 'ok') throw new PlatformError('not_ready', 'Database unavailable', { db, redis });
    if (redis !== 'ok') throw new PlatformError('not_ready', 'Redis unavailable', { db, redis });
    return { db: 'ok', redis: 'ok' };
  }
}

/**
 * `GET /metrics` (public, 02 §3 HealthModule): Prometheus text exposition format 0.0.4 of `MetricsService`'s
 * registry. Outside `/v1`, so it needs no `@Contract` and is not in the OpenAPI document (it is not JSON).
 */
@Controller('metrics')
@Public()
export class MetricsController {
  constructor(private readonly metrics: MetricsService) {}

  @Get()
  async scrape(@Res({ passthrough: true }) res: Response): Promise<string> {
    const body = await this.metrics.metrics();
    res.setHeader('content-type', this.metrics.contentType);
    return body;
  }
}
