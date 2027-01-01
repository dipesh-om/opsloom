import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RATE_LIMIT_KEY } from '../../common/rate-limit';
import { runWithRequestContext } from '../../common/request-context';
import { RateLimitGuard } from '../ratelimit/ratelimit.guard';
import type { RateLimitOpts, RateLimitResult } from '../ratelimit/ratelimit.service';
import { SensitiveBackfillController } from './sensitive-backfill.controller';

// The two route buckets of the backfill routes (per workspace): start 30/min, scrub 10/min. The real guard is driven with a limiter that
// does real bucket arithmetic and no refill, against the real handlers' metadata.
const proto = SensitiveBackfillController.prototype;

function limiter() {
  const tokens = new Map<string, number>();
  return {
    take: async (_ws: string, key: string, opts: RateLimitOpts): Promise<RateLimitResult> => {
      const left = tokens.get(key) ?? opts.capacity;
      if (left < 1) return { allowed: false, retryAfterSeconds: 3 };
      tokens.set(key, left - 1);
      return { allowed: true, retryAfterSeconds: 0 };
    },
  };
}

async function hit(guard: RateLimitGuard, handler: (...a: never[]) => unknown): Promise<string> {
  const ctx = {
    getHandler: () => handler,
    getClass: () => SensitiveBackfillController,
    getType: () => 'http',
    switchToHttp: () => ({ getResponse: () => ({ setHeader: () => undefined }) }),
  } as unknown as ExecutionContext;
  const actor = { kind: 'user', userId: 'u1', roles: [], attributes: {} } as never;
  return runWithRequestContext({ requestId: 'r', actor, workspaceId: 'ws-1' }, () => guard.canActivate(ctx).then(() => 'ok', (e: { code?: string }) => e.code ?? 'error'));
}

describe('[platform] [security] SensitiveBackfillController rate limits', () => {
  test('the routes declare start 30/min and scrub 10/min as per-workspace buckets', () => {
    expect(Reflect.getMetadata(RATE_LIMIT_KEY, proto.start)).toEqual({ bucket: 'sensitive-backfill', capacity: 30, refillPerMinute: 30 });
    expect(Reflect.getMetadata(RATE_LIMIT_KEY, proto.scrub)).toEqual({ bucket: 'sensitive-backfill-scrub', capacity: 10, refillPerMinute: 10 });
  });

  test('the 31st start in a workspace is rate_limited, and exhausting start does not touch scrub', async () => {
    const guard = new RateLimitGuard(new Reflector(), limiter() as never, { capacity: 1000, refillPerMinute: 1000 });
    for (let i = 0; i < 30; i++) expect(await hit(guard, proto.start)).toBe('ok');
    expect(await hit(guard, proto.start)).toBe('rate_limited');
    expect(await hit(guard, proto.scrub)).toBe('ok');
  });

  test('the 11th scrub in a workspace is rate_limited', async () => {
    const guard = new RateLimitGuard(new Reflector(), limiter() as never, { capacity: 1000, refillPerMinute: 1000 });
    for (let i = 0; i < 10; i++) expect(await hit(guard, proto.scrub)).toBe('ok');
    expect(await hit(guard, proto.scrub)).toBe('rate_limited');
  });
});
