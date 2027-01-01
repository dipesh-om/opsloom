import type { WorkspaceBucketDTO } from '@wb/types';
import { describeBucketKey } from '../ratelimit/rate-limit-events';
import type { RateLimitConfig } from '../ratelimit/ratelimit.service';

export interface BucketRow {
  bucket_key: string;
  tokens: number;
  updated_at: Date | string;
}

export interface BucketConfigs {
  api: RateLimitConfig;
  user: RateLimitConfig;
  apiKey: RateLimitConfig;
}

const tail = (id: string): string => `…${id.slice(-6)}`;
const round = (n: number): number => Math.round(n * 100) / 100;

/** Tokens now: the stored count plus the refill since `updatedAt`, capped at the capacity (the same rule `RateLimitService.take` applies). */
export function currentTokens(stored: number, updatedAt: Date, now: Date, cfg: RateLimitConfig): number {
  const elapsed = Math.max(0, (now.getTime() - updatedAt.getTime()) / 1000);
  return Math.min(cfg.capacity, stored + (elapsed * cfg.refillPerMinute) / 60);
}

/** One stored bucket as the console shows it. Ids are cut to their last six characters; route buckets (capacity declared on the route) show tokens only. */
export function toBucketDTO(row: BucketRow, cfgs: BucketConfigs, now: Date): WorkspaceBucketDTO {
  const updatedAt = new Date(row.updated_at);
  const { kind, label } = describeBucketKey(row.bucket_key);
  const cfg = kind === 'workspace' ? cfgs.api : kind === 'user' ? cfgs.user : kind === 'api_key' ? cfgs.apiKey : null;
  const shown =
    kind === 'user' ? `user ${tail(row.bucket_key.slice('user:'.length))}` : kind === 'api_key' ? `key ${tail(row.bucket_key.slice('apikey:'.length))}` : label;
  if (!cfg) return { kind, label: shown, tokens: round(Number(row.tokens)), capacity: null, refillPerMinute: null, fillPercent: null, updatedAt: updatedAt.toISOString() };
  const tokens = currentTokens(Number(row.tokens), updatedAt, now, cfg);
  return {
    kind,
    label: shown,
    tokens: round(tokens),
    capacity: cfg.capacity,
    refillPerMinute: cfg.refillPerMinute,
    fillPercent: Math.round((tokens / cfg.capacity) * 100),
    updatedAt: updatedAt.toISOString(),
  };
}

/** Lowest fill (a drained bucket) leads, route buckets (no fill) after, newest first within equals. */
export function sortBuckets(b: WorkspaceBucketDTO[]): WorkspaceBucketDTO[] {
  return [...b].sort((x, y) => (x.fillPercent ?? 101) - (y.fillPercent ?? 101) || y.updatedAt.localeCompare(x.updatedAt));
}
