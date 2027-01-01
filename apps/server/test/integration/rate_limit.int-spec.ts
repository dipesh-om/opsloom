import { Controller, Get, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Pool } from 'pg';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { RateLimit } from '../../src/common/rate-limit';
import { PG_POOL } from '../../src/db/db.service';
import { RATE_LIMIT_CONFIG, RateLimitService, USER_RATE_LIMIT_CONFIG } from '../../src/modules/ratelimit/ratelimit.service';
import { TenantWorkspace } from '../../src/modules/tenant/tenant.decorators';
import { configureApp } from '../../src/setup';
import { adminSql, closeAdminSql, warmUpPool } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { bindHttp } from '../support/http';
import { tokenFor } from '../support/tokens';

// Track N Task 9 (Review Focus 4): atomic per-workspace token buckets, the global `api` bucket and `@RateLimit`.

/** Test-only route with its own bucket on top of the api bucket. */
@Controller('test-ratelimit')
class RateLimitProbeController {
  @Get(':ws/probe')
  @TenantWorkspace()
  @RateLimit('probe', { capacity: 1, refillPerMinute: 1 })
  probe(): { ok: true } {
    return { ok: true };
  }
}

async function boot(api: { capacity: number; refillPerMinute: number }, user?: { capacity: number; refillPerMinute: number }): Promise<INestApplication> {
  process.env.LOG_LEVEL ??= 'silent';
  const builder = Test.createTestingModule({ imports: [AppModule], controllers: [RateLimitProbeController] })
    .overrideProvider(RATE_LIMIT_CONFIG)
    .useValue(api);
  if (user) builder.overrideProvider(USER_RATE_LIMIT_CONFIG).useValue(user);
  const moduleRef = await builder.compile();
  await warmUpPool(moduleRef.get<Pool>(PG_POOL));
  const app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
  configureApp(app);
  await app.init();
  bindHttp(request(app.getHttpServer())); // makeWorkspace creates through the API of the current app
  return app;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('[platform] per-workspace rate limits', () => {
  let app: INestApplication;
  let rl: RateLimitService;

  beforeAll(async () => {
    app = await boot({ capacity: 600, refillPerMinute: 600 });
    rl = app.get(RateLimitService);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    bindHttp(null);
    await app?.close();
    await closeAdminSql();
  });

  test('50 parallel takes against capacity 10 allow exactly 10', async () => {
    const ws = await makeWorkspace('alice');
    const r = await Promise.all(Array.from({ length: 50 }, () => rl.take(ws.id, 'burst', { capacity: 10, refillPerMinute: 1 })));
    expect(r.filter((x) => x.allowed)).toHaveLength(10);
    for (const d of r.filter((x) => !x.allowed)) expect(d.retryAfterSeconds).toBeGreaterThanOrEqual(1);
  });

  test('tokens refill over time', async () => {
    const ws = await makeWorkspace('alice');
    const opts = { capacity: 1, refillPerMinute: 600 };
    expect((await rl.take(ws.id, 'refill', opts)).allowed).toBe(true);
    expect(await rl.take(ws.id, 'refill', opts)).toEqual({ allowed: false, retryAfterSeconds: 1 });
    await sleep(150);
    expect((await rl.take(ws.id, 'refill', opts)).allowed).toBe(true);
  });

  test('cost takes several tokens at once', async () => {
    const ws = await makeWorkspace('alice');
    const opts = { capacity: 5, refillPerMinute: 1, cost: 3 };
    expect((await rl.take(ws.id, 'cost', opts)).allowed).toBe(true);
    const denied = await rl.take(ws.id, 'cost', opts);
    expect(denied.allowed).toBe(false);
    // 2 tokens left, 1 missing at 1/min
    expect(denied.retryAfterSeconds).toBeGreaterThanOrEqual(59);
    expect(denied.retryAfterSeconds).toBeLessThanOrEqual(60);
    expect((await rl.take(ws.id, 'cost', { ...opts, cost: 2 })).allowed).toBe(true);
  });

  test('buckets are per workspace', async () => {
    const a = await makeWorkspace('alice');
    const b = await makeWorkspace('alice');
    const opts = { capacity: 2, refillPerMinute: 1 };
    await rl.take(a.id, 'shared', opts);
    await rl.take(a.id, 'shared', opts);
    expect((await rl.take(a.id, 'shared', opts)).allowed).toBe(false);
    expect((await rl.take(b.id, 'shared', opts)).allowed).toBe(true);
  });

  describe('refund', () => {
    // `refund` only touches `tokens`; takes in these tests are a few ms apart, so refill is negligible (compared to 2 decimals)
    const tokens = async (ws: string, key: string): Promise<number | null> => {
      const [r] = await adminSql<{ tokens: string }>(`select tokens::text from public.rate_buckets where workspace_id = $1 and bucket_key = $2`, [ws, key]);
      return r ? Number(r.tokens) : null;
    };
    const opts = { capacity: 5, refillPerMinute: 1 };

    test('a refund after a take restores the token', async () => {
      const ws = await makeWorkspace('alice');
      await rl.take(ws.id, 'rf', opts);
      expect(await tokens(ws.id, 'rf')).toBeCloseTo(4, 2);
      await rl.refund(ws.id, 'rf', opts);
      expect(await tokens(ws.id, 'rf')).toBeCloseTo(5, 2);
    });

    test('a refund is capped at capacity', async () => {
      const ws = await makeWorkspace('alice');
      await rl.take(ws.id, 'rf', opts);
      await rl.refund(ws.id, 'rf', { ...opts, cost: 3 });
      expect(await tokens(ws.id, 'rf')).toBeCloseTo(5, 2);
    });

    test('a missing bucket is left alone: no row is created', async () => {
      const ws = await makeWorkspace('alice');
      await rl.refund(ws.id, 'never-taken', opts);
      expect(await tokens(ws.id, 'never-taken')).toBeNull();
    });

    test("tenant isolation: refunding workspace A's bucket key never changes workspace B's bucket with the same key", async () => {
      const a = await makeWorkspace('alice');
      const b = await makeWorkspace('alice');
      for (const w of [a, b]) {
        await rl.take(w.id, 'rf', opts);
        await rl.take(w.id, 'rf', opts);
      }
      await rl.refund(a.id, 'rf', opts);
      // the two takes were a few ms apart, so the stored value carries a sliver of refill: compare to 2 decimals
      expect(await tokens(a.id, 'rf')).toBeCloseTo(4, 2);
      expect(await tokens(b.id, 'rf')).toBeCloseTo(3, 2);
    });
  });

  test('@RateLimit adds a route bucket on top of the api bucket', async () => {
    const ws = await makeWorkspace('alice');
    const auth = `Bearer ${await tokenFor('alice')}`;
    const first = await request(app.getHttpServer()).get(`/test-ratelimit/${ws.id}/probe`).set('authorization', auth);
    expect(first.status).toBe(200);
    const second = await request(app.getHttpServer()).get(`/test-ratelimit/${ws.id}/probe`).set('authorization', auth);
    expect(second.status).toBe(429);
    expect(second.body).toMatchObject({ code: 'rate_limited', details: { retryAfterSeconds: 60 } });
    expect(second.headers['retry-after']).toBe('60');
  });
});

describe('[platform] the global api bucket', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await boot({ capacity: 3, refillPerMinute: 1 });
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    bindHttp(null);
    await app?.close();
    await closeAdminSql();
  });

  test('the global api bucket returns 429 rate_limited with Retry-After', async () => {
    const ws = await makeWorkspace('alice');
    const auth = `Bearer ${await tokenFor('alice')}`;
    for (let i = 0; i < 3; i++) {
      await request(app.getHttpServer()).get(`/v1/workspaces/${ws.id}/me`).set('authorization', auth).expect(200);
    }
    const res = await request(app.getHttpServer()).get(`/v1/workspaces/${ws.id}/me`).set('authorization', auth);
    expect(res.status).toBe(429);
    expect(res.body.code).toBe('rate_limited');
    expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(res.body.details.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(res.headers['retry-after']).toBe(String(res.body.details.retryAfterSeconds));
  });

  test('another workspace of the same user has its own api bucket', async () => {
    const a = await makeWorkspace('alice');
    const b = await makeWorkspace('alice');
    const auth = `Bearer ${await tokenFor('alice')}`;
    for (let i = 0; i < 3; i++) await request(app.getHttpServer()).get(`/v1/workspaces/${a.id}/me`).set('authorization', auth).expect(200);
    await request(app.getHttpServer()).get(`/v1/workspaces/${a.id}/me`).set('authorization', auth).expect(429);
    await request(app.getHttpServer()).get(`/v1/workspaces/${b.id}/me`).set('authorization', auth).expect(200);
  });

  test('routes without a workspace are not limited by the api bucket', async () => {
    const auth = `Bearer ${await tokenFor('alice')}`;
    for (let i = 0; i < 10; i++) {
      await request(app.getHttpServer()).get('/v1/workspaces').set('authorization', auth).expect(200);
    }
  });

  test('a foreign workspace is 404, not rate limited (TenantGuard runs first)', async () => {
    const ws = await makeWorkspace('carol');
    const auth = `Bearer ${await tokenFor('alice')}`;
    for (let i = 0; i < 5; i++) {
      await request(app.getHttpServer()).get(`/v1/workspaces/${ws.id}/me`).set('authorization', auth).expect(404);
    }
  });
});

describe('[security] the per-user api bucket (PROD1)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await boot({ capacity: 600, refillPerMinute: 1 }, { capacity: 3, refillPerMinute: 1 });
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    bindHttp(null);
    await app?.close();
    await closeAdminSql();
  });

  test("one member exhausting their own bucket gets 429 while another member of the same workspace is served", async () => {
    const ws = await makeWorkspace('alice', { bob: 'admin' });
    const alice = `Bearer ${await tokenFor('alice')}`;
    const bob = `Bearer ${await tokenFor('bob')}`;
    for (let i = 0; i < 3; i++) await request(app.getHttpServer()).get(`/v1/workspaces/${ws.id}/me`).set('authorization', alice).expect(200);
    const res = await request(app.getHttpServer()).get(`/v1/workspaces/${ws.id}/me`).set('authorization', alice);
    expect(res.status).toBe(429);
    expect(res.body.code).toBe('rate_limited');
    await request(app.getHttpServer()).get(`/v1/workspaces/${ws.id}/me`).set('authorization', bob).expect(200);
  });
});
