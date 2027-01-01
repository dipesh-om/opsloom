import { Injectable } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import type { DB } from '../../../db/schema.generated';
import { retryAfter } from '../../ratelimit/ratelimit.service';

export type BucketResult = { ok: true } | { ok: false; waitSeconds: number };

/** Seconds until one token is available at `perMinute` refill, given the (possibly negative) tokens now. At least 1. */
export function waitSecondsFor(tokens: number, perMinute: number): number {
  return retryAfter({ tokens, cost: 1, refillPerMinute: perMinute });
}

export function assertPerMinute(perMinute: number): void {
  if (!Number.isFinite(perMinute) || perMinute <= 0) throw new Error(`invalid rate limit ${perMinute}: requests per minute must be positive`);
}

/**
 * Track E Task 8: the per-connection token bucket on N's `rate_buckets`, inside the caller's transaction (03 Track N
 * note: E keeps a transaction-scoped helper rather than `RateLimitService.take`, which opens its own transaction). One
 * statement: the upsert takes the row lock, so N concurrent takes against a bucket of capacity C allow exactly
 * min(N, C) before any refill. Capacity = one minute of requests (at least 1), refill continuous at `perMinute / 60` per second.
 *
 * `clock_timestamp()`, not `now()`: a take that waited for the row lock must not see a negative elapsed time against the
 * take that just committed. The token is spent only if the transaction commits; a page worker takes it in `prepare`,
 * which commits before the fetch.
 */
@Injectable()
export class InflowRateBucket {
  async take(tx: Transaction<DB>, ws: string, key: string, perMinute: number): Promise<BucketResult> {
    assertPerMinute(perMinute);
    const capacity = Math.max(1, perMinute); // a bucket must hold at least one whole token
    const available = sql`least(${capacity}::numeric,
      rate_buckets.tokens
      + greatest(0, extract(epoch from clock_timestamp() - rate_buckets.updated_at)) * ${perMinute}::numeric / 60)`;
    const taken = await sql<{ tokens: string }>`
      insert into public.rate_buckets as rate_buckets (workspace_id, bucket_key, tokens, updated_at)
      values (${ws}::uuid, ${key}, ${capacity}::numeric - 1, clock_timestamp())
      on conflict (workspace_id, bucket_key) do update
        set tokens = ${available} - 1, updated_at = clock_timestamp()
        where ${available} >= 1
      returning tokens`.execute(tx);
    if (taken.rows.length > 0) return { ok: true };
    // Denied: the upsert holds the row lock, so this read sees the latest tokens.
    const cur = await sql<{ tokens: string }>`
      select ${available} as tokens from public.rate_buckets
      where workspace_id = ${ws}::uuid and bucket_key = ${key}`.execute(tx);
    return { ok: false, waitSeconds: waitSecondsFor(Number(cur.rows[0]?.tokens ?? 0), perMinute) };
  }
}
