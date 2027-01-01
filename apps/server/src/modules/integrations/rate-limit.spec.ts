import { PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import type { DbService } from '../../db/db.service';
import type { RateLimitOpts, RateLimitResult, RateLimitService } from '../ratelimit/ratelimit.service';
import { IntegrationsRateLimiter, SERVICE_BUCKET } from './rate-limit';

const WS = '11111111-1111-4111-8111-111111111111';
const OP = { id: '55555555-5555-4555-8555-555555555555', key: 'mock.pincode' };
const ctx = (kind: 'user' | 'workflow' | 'system'): TenantContext => ({ workspaceId: WS, requestId: 'r', actor: { kind, userId: kind === 'user' ? '44444444-4444-4444-8444-444444444444' : null, roles: [], attributes: {} } });

function build(result: RateLimitResult, userAllowed = true) {
  const takes: { ws: string; key: string; opts: RateLimitOpts }[] = [];
  const buckets = { take: async (ws: string, key: string, opts: RateLimitOpts) => (takes.push({ ws, key, opts }), result) } as unknown as RateLimitService;
  let tenantCalls = 0;
  const db = { withTenant: async () => (tenantCalls++, userAllowed) } as unknown as DbService;
  return { limiter: new IntegrationsRateLimiter(db, buckets), takes, tenantCalls: () => tenantCalls };
}

describe('[integrations] rate limiter (unit)', () => {
  test('service identities take the workspace bucket integrations:<operationId> (600, 10/s), not the user table', async () => {
    const f = build({ allowed: true, retryAfterSeconds: 0 });
    await f.limiter.take(ctx('workflow'), OP);
    await f.limiter.take(ctx('system'), OP);
    expect(f.takes).toEqual([
      { ws: WS, key: `integrations:${OP.id}`, opts: SERVICE_BUCKET },
      { ws: WS, key: `integrations:${OP.id}`, opts: SERVICE_BUCKET },
    ]);
    expect(SERVICE_BUCKET).toEqual({ capacity: 600, refillPerMinute: 600 });
    expect(f.tenantCalls()).toBe(0);
  });

  test('an empty bucket is rate_limited (429) with retryAfterSeconds', async () => {
    const f = build({ allowed: false, retryAfterSeconds: 3 });
    const err = await f.limiter.take(ctx('workflow'), OP).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PlatformError);
    expect(err).toMatchObject({ code: 'rate_limited', details: { retryAfterSeconds: 3 } });
  });

  test('user actors use the per-actor slot, never the bucket', async () => {
    const f = build({ allowed: false, retryAfterSeconds: 1 });
    await f.limiter.take(ctx('user'), OP);
    expect(f.tenantCalls()).toBe(1);
    expect(f.takes).toEqual([]);
  });

  test('a rejected user call is rate_limited with retryAfterSeconds to the end of the window (1..60)', async () => {
    const f = build({ allowed: true, retryAfterSeconds: 0 }, false);
    const err = (await f.limiter.take(ctx('user'), OP).catch((e: unknown) => e)) as PlatformError;
    expect(err).toBeInstanceOf(PlatformError);
    expect(err).toMatchObject({ code: 'rate_limited' });
    const secs = (err.details as { retryAfterSeconds: number }).retryAfterSeconds;
    expect(Number.isInteger(secs) && secs >= 1 && secs <= 60).toBe(true);
    expect(f.takes).toEqual([]);
  });
});
