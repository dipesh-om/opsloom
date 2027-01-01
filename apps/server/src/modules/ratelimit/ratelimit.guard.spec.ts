import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RateLimit } from '../../common/rate-limit';
import { type Actor, runWithRequestContext } from '../../common/request-context';
import { RateLimitGuard } from './ratelimit.guard';
import type { RateLimitOpts, RateLimitResult } from './ratelimit.service';

// Per-caller route buckets (`perCaller: true`): the bucket key is `route:<bucket>:<caller>`, so each caller of one
// workspace has its own bucket; without the option the bucket stays per workspace.

class PerWorkspace {
  @RateLimit('shared', { capacity: 2, refillPerMinute: 2 })
  handler(): void {}
  @RateLimit('mine', { capacity: 2, refillPerMinute: 2, perCaller: true })
  perCaller(): void {}
}

/** A limiter with real bucket arithmetic and no refill: tokens per key, capacity taken from the first call. */
function fakeLimits() {
  const tokens = new Map<string, number>();
  const keys: string[] = [];
  return {
    keys,
    take: async (_ws: string, key: string, opts: RateLimitOpts): Promise<RateLimitResult> => {
      keys.push(key);
      const left = tokens.get(key) ?? opts.capacity;
      if (left < 1) return { allowed: false, retryAfterSeconds: 7 };
      tokens.set(key, left - 1);
      return { allowed: true, retryAfterSeconds: 0 };
    },
  };
}

const user = (id: string): Actor => ({ kind: 'user', userId: id, roles: [], attributes: {} });

async function call(limits: ReturnType<typeof fakeLimits>, method: 'handler' | 'perCaller', actor: Actor | null, internal?: { sub: string; scope: string }) {
  const headers: Record<string, string> = {};
  const guard = new RateLimitGuard(new Reflector(), limits as never, { capacity: 1000, refillPerMinute: 1000 });
  const ctx = {
    getHandler: () => PerWorkspace.prototype[method],
    getClass: () => PerWorkspace,
    getType: () => 'http', switchToHttp: () => ({ getResponse: () => ({ setHeader: (k: string, v: string) => (headers[k] = v) }) }),
  } as unknown as ExecutionContext;
  const outcome = await runWithRequestContext({ requestId: 'r', actor, workspaceId: 'ws-1', internal }, () => guard.canActivate(ctx).then(() => 'ok', (e: { code?: string; details?: unknown }) => e));
  return { outcome, headers };
}

describe('[platform] RateLimitGuard per-caller route buckets', () => {
  test('two users of one workspace each get the full capacity', async () => {
    const limits = fakeLimits();
    for (const u of ['u1', 'u2']) {
      expect((await call(limits, 'perCaller', user(u))).outcome).toBe('ok');
      expect((await call(limits, 'perCaller', user(u))).outcome).toBe('ok');
    }
  });

  test('the call past capacity of one user is rate_limited with Retry-After while the other user still succeeds', async () => {
    const limits = fakeLimits();
    await call(limits, 'perCaller', user('u1'));
    await call(limits, 'perCaller', user('u1'));
    const denied = await call(limits, 'perCaller', user('u1'));
    expect(denied.outcome).toMatchObject({ code: 'rate_limited', details: { retryAfterSeconds: 7 } });
    expect(denied.headers['Retry-After']).toBe('7');
    expect((await call(limits, 'perCaller', user('u2'))).outcome).toBe('ok');
  });

  test('non-user callers get their own buckets, distinct from users and from each other', async () => {
    const limits = fakeLimits();
    const workflow: Actor = { kind: 'workflow', userId: null, workflowId: 'wf-1', roles: [], attributes: {} };
    const inflow: Actor = { kind: 'inflow', userId: null, syncId: 'sync-1', roles: [], attributes: {} };
    const system: Actor = { kind: 'system', userId: null, roles: [], attributes: {} };
    for (const a of [workflow, inflow]) {
      await call(limits, 'perCaller', a);
      await call(limits, 'perCaller', a);
      expect((await call(limits, 'perCaller', a)).outcome).toMatchObject({ code: 'rate_limited' });
    }
    await call(limits, 'perCaller', system, { sub: 'svc-a', scope: 's' });
    await call(limits, 'perCaller', system, { sub: 'svc-a', scope: 's' });
    expect((await call(limits, 'perCaller', system, { sub: 'svc-a', scope: 's' })).outcome).toMatchObject({ code: 'rate_limited' });
    expect((await call(limits, 'perCaller', system, { sub: 'svc-b', scope: 's' })).outcome).toBe('ok');
    expect((await call(limits, 'perCaller', user('u1'))).outcome).toBe('ok');
    const bucketKeys = limits.keys.filter((k) => k.startsWith('route:mine:'));
    expect(new Set(bucketKeys).size).toBe(5);
  });

  test('without perCaller the route bucket stays shared by the whole workspace', async () => {
    const limits = fakeLimits();
    await call(limits, 'handler', user('u1'));
    await call(limits, 'handler', user('u2'));
    expect((await call(limits, 'handler', user('u3'))).outcome).toMatchObject({ code: 'rate_limited' });
    expect(limits.keys.filter((k) => k.startsWith('route:'))).toEqual(['route:shared', 'route:shared', 'route:shared']);
  });
});

describe('[platform] RateLimitGuard seed exemption', () => {
  async function exempt(nodeEnv: string | undefined) {
    const limits = fakeLimits();
    const guard = new RateLimitGuard(new Reflector(), limits as never, { capacity: 1000, refillPerMinute: 1000 }, undefined, undefined, true);
    const ctx = { getHandler: () => PerWorkspace.prototype.handler, getClass: () => PerWorkspace, getType: () => 'http', switchToHttp: () => ({ getResponse: () => ({ setHeader: () => undefined }) }) } as unknown as ExecutionContext;
    const prev = process.env.NODE_ENV;
    if (nodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = nodeEnv;
    try {
      const ok = await runWithRequestContext({ requestId: 'r', actor: user('u1'), workspaceId: 'ws-1' }, () => guard.canActivate(ctx));
      return { ok, keys: limits.keys };
    } finally {
      if (prev === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prev;
    }
  }
  test('exempt guard takes no tokens', async () => {
    const r = await exempt('development');
    expect(r.ok).toBe(true);
    expect(r.keys).toEqual([]);
  });
  test('exempt is ignored when NODE_ENV is unset', async () => {
    expect((await exempt(undefined)).keys.length).toBeGreaterThan(0);
  });
  test('exempt is ignored when NODE_ENV is production', async () => {
    const r = await exempt('production');
    expect(r.keys.length).toBeGreaterThan(0);
  });
});
