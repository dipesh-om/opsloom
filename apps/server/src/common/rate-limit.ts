import { SetMetadata } from '@nestjs/common';

export const RATE_LIMIT_KEY = 'wb:rate-limit';

/** A route bucket (02 §3 RateLimitModule): `capacity` tokens, refilled continuously at `refillPerMinute`. */
export interface RouteRateLimit {
  bucket: string;
  capacity: number;
  refillPerMinute: number;
  /** One bucket per caller (`route:<bucket>:<caller>`) instead of one per workspace. */
  perCaller?: boolean;
}

/**
 * Adds the per-workspace bucket `route:<bucket>` (with `perCaller`: one bucket `route:<bucket>:<caller>` per user, or
 * per workflow / sync / internal service for non-user callers) to a tenant route, taken by the global `RateLimitGuard` after the
 * `api` bucket (N-3). The bucket is per workspace: routes without a resolved workspace (no `@TenantWorkspace()` /
 * `@TenantFrom`) are not limited; public routes resolve their own workspace and call `RateLimitService.take`.
 */
export const RateLimit = (bucket: string, opts: { capacity: number; refillPerMinute: number; perCaller?: boolean }): MethodDecorator & ClassDecorator =>
  SetMetadata(RATE_LIMIT_KEY, {
    bucket,
    capacity: opts.capacity,
    refillPerMinute: opts.refillPerMinute,
    ...(opts.perCaller ? { perCaller: true } : {}),
  } satisfies RouteRateLimit);
