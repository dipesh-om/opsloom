import { Controller, Get, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Pool } from 'pg';
import request from 'supertest';
import { PlatformLimitsDTOSchema, WorkspaceLimitsDTOSchema } from '@wb/types';
import { AppModule } from '../../src/app.module';
import { RateLimit } from '../../src/common/rate-limit';
import { RateLimitService } from '../../src/modules/ratelimit/ratelimit.service';
import { PG_POOL } from '../../src/db/db.service';
import { TenantWorkspace } from '../../src/modules/tenant/tenant.decorators';
import { configureApp } from '../../src/setup';
import { closeAdminSql, warmUpPool } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { as, bindHttp } from '../support/http';
import { tokenFor } from '../support/tokens';

// SP1-04: the read-only limits viewer. A forced 429 shows in the recent list; the workspace's buckets show their fill.

@Controller('test-limits')
class ProbeController {
  @Get(':ws/probe')
  @TenantWorkspace()
  @RateLimit('sp104probe', { capacity: 1, refillPerMinute: 1 })
  probe(): { ok: true } {
    return { ok: true };
  }
}

describe('[platform-admin] limits viewer', () => {
  let app: INestApplication;

  beforeAll(async () => {
    process.env.LOG_LEVEL ??= 'silent';
    const moduleRef = await Test.createTestingModule({ imports: [AppModule], controllers: [ProbeController] }).compile();
    await warmUpPool(moduleRef.get<Pool>(PG_POOL));
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    bindHttp(request(app.getHttpServer()));
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    bindHttp(null);
    await app?.close();
    await closeAdminSql();
  });

  test('the overview shows the effective settings and a forced 429 within the same minute', async () => {
    const ws = await makeWorkspace('alice');
    const auth = `Bearer ${await tokenFor('alice')}`;
    const probe = () => request(app.getHttpServer()).get(`/test-limits/${ws.id}/probe`).set('authorization', auth);
    expect((await probe()).status).toBe(200);
    expect((await probe()).status).toBe(429);

    const res = await as('vera').get('/v1/platform/limits');
    expect(res.status).toBe(200);
    const body = PlatformLimitsDTOSchema.parse(res.body);
    expect(body.rateLimits).toEqual([
      { scope: 'workspace', bucket: 'api', capacity: 600, refillPerMinute: 600 },
      { scope: 'user', bucket: 'user', capacity: 300, refillPerMinute: 300 },
      { scope: 'api_key', bucket: 'apikey', capacity: 300, refillPerMinute: 300 },
    ]);
    expect(body.jobs).toMatchObject({ perWorkspaceConcurrency: 2, maxInFlight: 10, queueDepthPause: 100_000, maxJobAgeSeconds: 86_400 });
    const hit = body.recentRateLimited.items.find((i) => i.workspaceId === ws.id);
    expect(hit).toMatchObject({ kind: 'route', label: 'sp104probe' });
    expect(hit!.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(res.body)).not.toMatch(/user:|apikey:/);
  });

  test('a 429 from a direct take (webhook, integrations, host verification) is listed with a kind and a label', async () => {
    const ws = await makeWorkspace('alice');
    const limits = app.get(RateLimitService);
    const opts = { capacity: 1, refillPerMinute: 1 };
    for (const key of ['route:webhook', 'integrations:11111111-2222-3333-4444-555555abcdef', 'host-verify']) {
      expect((await limits.take(ws.id, key, opts)).allowed).toBe(true);
      expect((await limits.take(ws.id, key, opts)).allowed).toBe(false);
    }
    const body = PlatformLimitsDTOSchema.parse((await as('vera').get('/v1/platform/limits')).body);
    const mine = body.recentRateLimited.items.filter((i) => i.workspaceId === ws.id).map((i) => [i.kind, i.label]);
    expect(mine).toEqual(expect.arrayContaining([['route', 'webhook'], ['integration', 'operation …abcdef'], ['host_verify', 'host verification']]));
    const buckets = WorkspaceLimitsDTOSchema.parse((await as('vera').get(`/v1/platform/limits/workspaces/${ws.id}`)).body);
    expect(buckets.buckets.map((b) => b.label)).toEqual(expect.arrayContaining(['webhook', 'operation …abcdef', 'host verification']));
  });

  test("a workspace's buckets show the drained route bucket and the api bucket's fill", async () => {
    const ws = await makeWorkspace('alice');
    const auth = `Bearer ${await tokenFor('alice')}`;
    await request(app.getHttpServer()).get(`/test-limits/${ws.id}/probe`).set('authorization', auth);

    const res = await as('vera').get(`/v1/platform/limits/workspaces/${ws.id}`);
    expect(res.status).toBe(200);
    const body = WorkspaceLimitsDTOSchema.parse(res.body);
    expect(body.workspaceId).toBe(ws.id);
    const api = body.buckets.find((b) => b.kind === 'workspace');
    expect(api).toMatchObject({ capacity: 600, refillPerMinute: 600 });
    expect(api!.fillPercent).toBeGreaterThan(90);
    expect(body.buckets.find((b) => b.kind === 'route')).toMatchObject({ label: 'sp104probe', capacity: null, fillPercent: null });
    const user = body.buckets.find((b) => b.kind === 'user');
    expect(user!.label).toMatch(/^user …[0-9a-f]{6}$/);
  });

  test('an unknown workspace is not_found; a bad id is refused; someone without a platform role is refused', async () => {
    expect((await as('vera').get('/v1/platform/limits/workspaces/00000000-0000-4000-8000-00000000dead')).status).toBe(404);
    expect((await as('vera').get('/v1/platform/limits/workspaces/not-a-uuid')).status).toBe(422);
    expect((await as('alice').get('/v1/platform/limits')).status).toBe(403);
  });
});
