import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RateLimit, RATE_LIMIT_KEY } from '../../common/rate-limit';
import { PlatformError } from '../../common/errors';
import { runWithRequestContext } from '../../common/request-context';
import { RateLimitGuard } from './ratelimit.guard';
import { retryAfter, type RateLimitOpts, type RateLimitService } from './ratelimit.service';

// Track N Task 9: per-workspace token buckets (the atomic statement itself is pinned in rate_limit.int-spec.ts).

describe('[platform] retry-after arithmetic', () => {
  test('retryAfterSeconds rounds up and is at least 1', () => {
    expect(retryAfter({ tokens: 0.2, cost: 1, refillPerMinute: 60 })).toBe(1);
    expect(retryAfter({ tokens: 0, cost: 1, refillPerMinute: 6 })).toBe(10);
  });

  test('a full enough bucket still reports 1, never 0 or negative', () => {
    expect(retryAfter({ tokens: 5, cost: 1, refillPerMinute: 60 })).toBe(1);
  });

  test('cost above 1 waits for the whole deficit', () => {
    expect(retryAfter({ tokens: 1, cost: 5, refillPerMinute: 60 })).toBe(4);
    expect(retryAfter({ tokens: 0.5, cost: 2, refillPerMinute: 1 })).toBe(90);
  });
});

class Probe {
  plain(): void {}
  @RateLimit('probe', { capacity: 1, refillPerMinute: 1 })
  limited(): void {}
}

describe('[platform] RateLimitGuard', () => {
  const API = { capacity: 600, refillPerMinute: 600 };
  const ctxFor = (handler: keyof Probe, setHeader = jest.fn()): ExecutionContext =>
    ({
      getHandler: () => Probe.prototype[handler],
      getClass: () => Probe,
      getType: () => 'http', switchToHttp: () => ({ getResponse: () => ({ setHeader }) }),
    }) as unknown as ExecutionContext;

  function guardWith(results: Record<string, { allowed: boolean; retryAfterSeconds: number }>) {
    const calls: [string, string, RateLimitOpts][] = [];
    const svc = {
      take: jest.fn(async (ws: string, key: string, opts: RateLimitOpts) => {
        calls.push([ws, key, opts]);
        return results[key] ?? { allowed: true, retryAfterSeconds: 0 };
      }),
    } as unknown as RateLimitService;
    return { guard: new RateLimitGuard(new Reflector(), svc, API), calls };
  }

  const inRequest = <T>(workspaceId: string | undefined, fn: () => T): T =>
    runWithRequestContext({ requestId: 'r1', actor: null, ...(workspaceId ? { workspaceId } : {}) }, fn);

  test('@RateLimit stores the route bucket', () => {
    expect(Reflect.getMetadata(RATE_LIMIT_KEY, Probe.prototype.limited)).toEqual({ bucket: 'probe', capacity: 1, refillPerMinute: 1 });
  });

  test('a request without a workspace takes nothing', async () => {
    const { guard, calls } = guardWith({});
    await expect(inRequest(undefined, () => guard.canActivate(ctxFor('limited')))).resolves.toBe(true);
    expect(calls).toEqual([]);
  });

  test('a tenant request takes the api bucket, then the route bucket', async () => {
    const { guard, calls } = guardWith({});
    await expect(inRequest('ws1', () => guard.canActivate(ctxFor('limited')))).resolves.toBe(true);
    expect(calls).toEqual([
      ['ws1', 'api', API],
      ['ws1', 'route:probe', { capacity: 1, refillPerMinute: 1 }],
    ]);
  });

  test('an api denial is rate_limited with retryAfterSeconds and Retry-After, and skips the route bucket', async () => {
    const { guard, calls } = guardWith({ api: { allowed: false, retryAfterSeconds: 7 } });
    const setHeader = jest.fn();
    const err = await inRequest('ws1', () => guard.canActivate(ctxFor('limited', setHeader))).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PlatformError);
    expect(err).toMatchObject({ code: 'rate_limited', details: { retryAfterSeconds: 7 } });
    expect(setHeader).toHaveBeenCalledWith('Retry-After', '7');
    expect(calls.map((c) => c[1])).toEqual(['api']);
  });

  test('a route denial is rate_limited', async () => {
    const { guard } = guardWith({ 'route:probe': { allowed: false, retryAfterSeconds: 60 } });
    await expect(inRequest('ws1', () => guard.canActivate(ctxFor('limited')))).rejects.toMatchObject({
      code: 'rate_limited',
      details: { retryAfterSeconds: 60 },
    });
  });

  test('routes without @RateLimit take only the api bucket', async () => {
    const { guard, calls } = guardWith({});
    await inRequest('ws1', () => guard.canActivate(ctxFor('plain')));
    expect(calls.map((c) => c[1])).toEqual(['api']);
  });
});
