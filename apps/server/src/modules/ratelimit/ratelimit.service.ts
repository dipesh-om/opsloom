import { Injectable, Optional } from '@nestjs/common';
import { sql } from 'kysely';
import { tryGetRequestContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import { RateLimitEvents } from './rate-limit-events';

export interface RateLimitOpts {
  capacity: number;
  refillPerMinute: number;
  /** Tokens this call takes; default 1. */
  cost?: number;
}

export interface RateLimitResult {
  allowed: boolean;
  /** Seconds until `cost` tokens are available (≥ 1) when denied; 0 when allowed. */
  retryAfterSeconds: number;
}

/** Options of the global `api` bucket (every request with a resolved workspace). Tests override the provider. */
export const RATE_LIMIT_CONFIG = Symbol('RATE_LIMIT_CONFIG');
export type RateLimitConfig = Pick<RateLimitOpts, 'capacity' | 'refillPerMinute'>;
export const DEFAULT_RATE_LIMIT_CONFIG: RateLimitConfig = { capacity: 600, refillPerMinute: 600 };

/** Dev-only (`RATE_LIMIT_SEED_EXEMPT`): the guard takes no tokens. Never honoured when NODE_ENV is production. */
export const RATE_LIMIT_EXEMPT = Symbol('RATE_LIMIT_EXEMPT');

/** (PROD1) the per-user bucket every signed-in caller takes before the workspace one; below the workspace limit so one user cannot drain it. */
export const USER_RATE_LIMIT_CONFIG = Symbol('USER_RATE_LIMIT_CONFIG');
export const DEFAULT_USER_RATE_LIMIT_CONFIG: RateLimitConfig = { capacity: 300, refillPerMinute: 300 };
/** (FF4) The per-API-key bucket `apikey:<id>`: each key of a workspace gets its own, on top of the workspace `api` bucket. */
export const API_KEY_RATE_LIMIT_CONFIG = Symbol('API_KEY_RATE_LIMIT_CONFIG');
export const DEFAULT_API_KEY_RATE_LIMIT_CONFIG: RateLimitConfig = { capacity: 300, refillPerMinute: 300 };

/** Seconds until `cost` tokens are back at `refillPerMinute`, rounded up, at least 1. */
export function retryAfter(b: { tokens: number; cost: number; refillPerMinute: number }): number {
  const seconds = ((b.cost - b.tokens) * 60) / b.refillPerMinute;
  // tolerate float noise such as 10.000000000000002
  return Math.max(1, Math.ceil(seconds - 1e-9));
}

function assertOpts(o: RateLimitOpts): asserts o is Required<RateLimitOpts> {
  const ok =
    Number.isFinite(o.capacity) && o.capacity > 0 &&
    Number.isFinite(o.refillPerMinute) && o.refillPerMinute > 0 &&
    Number.isFinite(o.cost) && (o.cost as number) >= 0 && (o.cost as number) <= o.capacity;
  if (!ok) throw new Error(`invalid rate limit options ${JSON.stringify(o)}`);
}

/**
 * Per-workspace token buckets on `rate_buckets` (N-3, 02 §3). `take` is one atomic upsert: concurrent takes on one
 * bucket serialise on its row (the `on conflict do update` re-reads the latest version under the row lock), so N
 * parallel takes against capacity C allow exactly min(N, C) before any refill. Refill is continuous: the tokens a take
 * sees are `least(capacity, tokens + elapsed seconds × refillPerMinute / 60)`.
 *
 * `clock_timestamp()` (not `now()`, the transaction start): a take that waited for the row lock must never see a
 * negative elapsed time against the take that just committed. Elapsed is also clamped at 0 against clock skew.
 */
@Injectable()
export class RateLimitService {
  constructor(
    private readonly db: DbService,
    /** (SP1-04) every denial is kept for the console's recent-429 list, whoever called `take`. */
    @Optional() private readonly events?: RateLimitEvents,
  ) {}

  async take(ws: string, bucketKey: string, opts: RateLimitOpts): Promise<RateLimitResult> {
    const o = { ...opts, cost: opts.cost ?? 1 };
    assertOpts(o);
    const requestId = tryGetRequestContext()?.requestId ?? 'ratelimit';
    const result = await this.db.withWorker(ws, requestId, async (tx) => {
      const available = sql`least(${o.capacity}::numeric,
        rate_buckets.tokens
        + greatest(0, extract(epoch from clock_timestamp() - rate_buckets.updated_at)) * ${o.refillPerMinute}::numeric / 60)`;
      const taken = await sql<{ tokens: string }>`
        insert into public.rate_buckets as rate_buckets (workspace_id, bucket_key, tokens, updated_at)
        values (${ws}::uuid, ${bucketKey}, ${o.capacity}::numeric - ${o.cost}::numeric, clock_timestamp())
        on conflict (workspace_id, bucket_key) do update
          set tokens = ${available} - ${o.cost}::numeric, updated_at = clock_timestamp()
          where ${available} >= ${o.cost}::numeric
        returning tokens`.execute(tx);
      if (taken.rows.length > 0) return { allowed: true, retryAfterSeconds: 0 };

      // Denied: the upsert holds the row lock, so this read sees the latest tokens.
      const cur = await sql<{ tokens: string }>`
        select ${available} as tokens from public.rate_buckets
        where workspace_id = ${ws}::uuid and bucket_key = ${bucketKey}`.execute(tx);
      const tokens = Number(cur.rows[0]?.tokens ?? 0);
      return { allowed: false, retryAfterSeconds: retryAfter({ tokens, cost: o.cost, refillPerMinute: o.refillPerMinute }) };
    });
    if (!result.allowed) this.events?.record(ws, bucketKey, result.retryAfterSeconds);
    return result;
  }

  /** Gives back `cost` tokens taken by `take` (capped at capacity); a bucket that does not exist is left alone. */
  async refund(ws: string, bucketKey: string, opts: RateLimitOpts): Promise<void> {
    const o = { ...opts, cost: opts.cost ?? 1 };
    assertOpts(o);
    const requestId = tryGetRequestContext()?.requestId ?? 'ratelimit';
    await this.db.withWorker(ws, requestId, async (tx) => {
      await sql`
        update public.rate_buckets set tokens = least(${o.capacity}::numeric, tokens + ${o.cost}::numeric)
        where workspace_id = ${ws}::uuid and bucket_key = ${bucketKey}`.execute(tx);
    });
  }
}
