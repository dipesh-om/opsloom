import { Inject, Injectable } from '@nestjs/common';
import { type PlatformLimitsDTO, type WorkspaceLimitsDTO } from '@wb/types';
import { sql } from 'kysely';
import { PlatformError } from '../../common/errors';
import { DbService } from '../../db/db.service';
import { JOBS_CONFIG, type JobsConfig } from '../jobs/jobs.config';
import { RATE_LIMIT_EVENTS_CAPACITY as RECENT_CAPACITY, RateLimitEvents } from '../ratelimit/rate-limit-events';
import { API_KEY_RATE_LIMIT_CONFIG, RATE_LIMIT_CONFIG, type RateLimitConfig, USER_RATE_LIMIT_CONFIG } from '../ratelimit/ratelimit.service';
import { type BucketRow, sortBuckets, toBucketDTO } from './limits.logic';
import type { PlatformContext } from './platform-context';

const BUCKET_LIMIT = 100;

/**
 * Read-only view of the limits this API enforces (SP1-04): the effective per-bucket and job settings, the buckets of one
 * workspace with their current fill, and the newest 429s this instance answered. Nothing here edits a limit.
 */
@Injectable()
export class PlatformLimitsService {
  constructor(
    private readonly db: DbService,
    private readonly events: RateLimitEvents,
    @Inject(RATE_LIMIT_CONFIG) private readonly api: RateLimitConfig,
    @Inject(USER_RATE_LIMIT_CONFIG) private readonly user: RateLimitConfig,
    @Inject(API_KEY_RATE_LIMIT_CONFIG) private readonly apiKey: RateLimitConfig,
    @Inject(JOBS_CONFIG) private readonly jobs: JobsConfig,
  ) {}

  overview(): PlatformLimitsDTO {
    return {
      rateLimits: [
        { scope: 'workspace', bucket: 'api', ...pick(this.api) },
        { scope: 'user', bucket: 'user', ...pick(this.user) },
        { scope: 'api_key', bucket: 'apikey', ...pick(this.apiKey) },
      ],
      jobs: {
        perWorkspaceConcurrency: this.jobs.perWorkspaceConcurrency,
        perWorkspaceConcurrencyOverrides: { ...this.jobs.perWorkspaceConcurrencyOverrides },
        maxInFlight: this.jobs.maxInFlight,
        maxJobAgeSeconds: this.jobs.maxJobAgeSeconds,
        queueDepthPause: this.jobs.queueDepthPause,
      },
      recentRateLimited: { scope: 'this_instance', since: this.events.since, capacity: RECENT_CAPACITY, items: this.events.recent() },
    };
  }

  /** The workspace's buckets touched in the last day, lowest fill first. Read as the worker role scoped to this one workspace (`platform_viewer` minimum, re-checked in Postgres); the query only selects. */
  async workspace(ctx: PlatformContext, ws: string): Promise<WorkspaceLimitsDTO> {
    const now = new Date();
    const rows = await this.db.withPlatformWorker(ctx, ws, 'platform_viewer', async (tx) => {
      const exists = await sql<{ one: number }>`select 1 as one from public.workspaces where id = ${ws}::uuid`.execute(tx);
      if (exists.rows.length === 0) throw new PlatformError('not_found', 'Not found');
      return (
        await sql<BucketRow>`
          select bucket_key, tokens::float8 as tokens, updated_at from public.rate_buckets
          where workspace_id = ${ws}::uuid and updated_at > now() - interval '1 day'
          order by updated_at desc limit 500`.execute(tx)
      ).rows;
    });
    const cfgs = { api: this.api, user: this.user, apiKey: this.apiKey };
    return { workspaceId: ws, at: now.toISOString(), buckets: sortBuckets(rows.map((r) => toBucketDTO(r, cfgs, now))).slice(0, BUCKET_LIMIT) };
  }
}

const pick = (c: RateLimitConfig) => ({ capacity: c.capacity, refillPerMinute: c.refillPerMinute });

