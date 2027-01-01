import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RateLimit } from '../../common/rate-limit';
import { runWithRequestContext, type RequestContext } from '../../common/request-context';
import { RateLimitGuard } from './ratelimit.guard';
import type { RateLimitOpts, RateLimitResult } from './ratelimit.service';

class Probe {
  @RateLimit('leads', { capacity: 5, refillPerMinute: 5, perCaller: true })
  perCaller(): void {}
  plain(): void {}
}

function setup(deny: (key: string) => boolean = () => false, perKey?: { capacity: number; refillPerMinute: number }, perUser?: { capacity: number; refillPerMinute: number }) {
  const taken: { key: string; opts: RateLimitOpts }[] = [];
  const limits = { take: async (_ws: string, key: string, opts: RateLimitOpts): Promise<RateLimitResult> => (taken.push({ key, opts }), deny(key) ? { allowed: false, retryAfterSeconds: 9 } : { allowed: true, retryAfterSeconds: 0 }) };
  const guard = new RateLimitGuard(new Reflector(), limits as never, { capacity: 1000, refillPerMinute: 1000 }, perKey, perUser);
  const headers: Record<string, string> = {};
  const run = (handler: keyof Probe, rc: Partial<RequestContext>) => {
    const ctx = { getHandler: () => Probe.prototype[handler], getClass: () => Probe, getType: () => 'http', switchToHttp: () => ({ getResponse: () => ({ setHeader: (k: string, v: string) => (headers[k] = v) }) }) } as unknown as ExecutionContext;
    return runWithRequestContext({ requestId: 'r', actor: null, workspaceId: 'ws-1', ...rc }, () => guard.canActivate(ctx).then(() => 'ok' as const, (e: { code: string; details?: unknown }) => e));
  };
  return { taken, run, headers };
}

const apiKeyRc = (id: string): Partial<RequestContext> => ({
  actor: { kind: 'system', userId: null, roles: [], attributes: {} },
  apiKey: { id, prefix: 'abcdefghij', workspaceId: 'ws-1', name: 'crm', scopes: ['leads:write'] },
});

describe('[security] RateLimitGuard per-key bucket (FF4)', () => {
  test('an API-key request takes its own apikey:<id> bucket first, then the workspace api bucket', async () => {
    const t = setup();
    expect(await t.run('plain', apiKeyRc('k1'))).toBe('ok');
    expect(t.taken.map((x) => x.key)).toEqual(['apikey:k1', 'api']);
    expect(t.taken[0]?.opts.capacity).toBeGreaterThan(0);
  });

  test('a throttled key never consumes workspace tokens (the per-key bucket is checked before the shared one)', async () => {
    const t = setup((k) => k === 'apikey:k1');
    for (let i = 0; i < 3; i++) expect(await t.run('plain', apiKeyRc('k1'))).toMatchObject({ code: 'rate_limited' });
    expect(t.taken.map((x) => x.key)).toEqual(['apikey:k1', 'apikey:k1', 'apikey:k1']);
  });

  test('a key over its limit is 429 rate_limited with Retry-After; another key of the workspace is unaffected', async () => {
    const t = setup((k) => k === 'apikey:k1');
    expect(await t.run('plain', apiKeyRc('k1'))).toMatchObject({ code: 'rate_limited', details: { retryAfterSeconds: 9 } });
    expect(t.headers['Retry-After']).toBe('9');
    expect(await t.run('plain', apiKeyRc('k2'))).toBe('ok');
  });

  test('a perCaller route bucket is per key', async () => {
    const t = setup();
    await t.run('perCaller', apiKeyRc('k1'));
    expect(t.taken.map((x) => x.key)).toEqual(['apikey:k1', 'api', 'route:leads:apikey:k1']);
  });

  test('the per-key limit is configurable', async () => {
    const t = setup(() => false, { capacity: 7, refillPerMinute: 3 });
    await t.run('plain', apiKeyRc('k1'));
    expect(t.taken[0]?.opts).toMatchObject({ capacity: 7, refillPerMinute: 3 });
  });

  test('user requests take no apikey bucket', async () => {
    const t = setup();
    await t.run('plain', userRc('u1'));
    expect(t.taken.map((x) => x.key)).not.toContain('apikey:u1');
  });
});

const userRc = (id: string): Partial<RequestContext> => ({ actor: { kind: 'user', userId: id, roles: [], attributes: {} } });

describe('[security] RateLimitGuard per-user bucket (PROD1)', () => {
  test('a signed-in request takes its own user:<id> bucket first, then the workspace api bucket', async () => {
    const t = setup();
    expect(await t.run('plain', userRc('u1'))).toBe('ok');
    expect(t.taken.map((x) => x.key)).toEqual(['user:u1', 'api']);
  });

  test('one user exhausting their bucket is refused without spending workspace tokens, and a second user of the workspace is unaffected', async () => {
    const t = setup((k) => k === 'user:u1');
    for (let i = 0; i < 3; i++) expect(await t.run('plain', userRc('u1'))).toMatchObject({ code: 'rate_limited', details: { retryAfterSeconds: 9 } });
    expect(t.taken.map((x) => x.key)).toEqual(['user:u1', 'user:u1', 'user:u1']);
    expect(await t.run('plain', userRc('u2'))).toBe('ok');
    expect(t.taken.slice(3).map((x) => x.key)).toEqual(['user:u2', 'api']);
  });

  test('the per-user limit is below the workspace limit by default and configurable', async () => {
    const d = setup();
    await d.run('plain', userRc('u1'));
    expect(d.taken[0]?.opts.capacity).toBeLessThan(d.taken[1]!.opts.capacity);
    const t = setup(() => false, undefined, { capacity: 7, refillPerMinute: 3 });
    await t.run('plain', userRc('u1'));
    expect(t.taken[0]?.opts).toMatchObject({ capacity: 7, refillPerMinute: 3 });
  });

  test('a user perCaller route bucket still follows the api bucket', async () => {
    const t = setup();
    await t.run('perCaller', userRc('u1'));
    expect(t.taken.map((x) => x.key)).toEqual(['user:u1', 'api', 'route:leads:user:u1']);
  });
});
