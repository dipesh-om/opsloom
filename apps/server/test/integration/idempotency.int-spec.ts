import { Body, Controller, Headers, type INestApplication, Param, Post, Req } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import type { Request } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { z } from 'zod';
import { AppModule } from '../../src/app.module';
import { Contract } from '../../src/common/contract';
import { PlatformError } from '../../src/common/errors';
import { ENV, type Env } from '../../src/config/env';
import { DbService, PG_POOL } from '../../src/db/db.service';
import { ReplicaRouter } from '../../src/db/replica-router';
import { Idempotent } from '../../src/modules/idempotency/idempotent.decorator';
import { IdempotencyModule } from '../../src/modules/idempotency/idempotency.module';
import { IdempotencyService } from '../../src/modules/idempotency/idempotency.service';
import { TenantWorkspace } from '../../src/modules/tenant/tenant.decorators';
import { tenantContext } from '../../src/modules/tenant/tenant.guard';
import { configureApp } from '../../src/setup';
import { adminSql, closeAdminSql, warmUpPool } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { as, bindHttp } from '../support/http';
import { SEED } from '../support/tokens';

// Track N Task 13g (Review Focus 7; Rev 7 H6, Rev 7b F4): `@Idempotent(route)` + IdempotencyInterceptor (check/replay only)
// + IdempotencyService.bind(tx, ctx, key) in the effect transaction. The probe routes below are test-only.

/** Test gates, selected per request by the `x-test-gate` header (headers are not part of the request hash). */
const gates = new Map<string, { reached: () => void; wait: Promise<void> }>();
function gate(name: string): { reached: Promise<void>; release: () => void } {
  let reached!: () => void;
  let release!: () => void;
  const reachedP = new Promise<void>((r) => (reached = r));
  const wait = new Promise<void>((r) => (release = r));
  gates.set(name, { reached, wait });
  return { reached: reachedP, release };
}
async function pass(name: string | undefined, at: string | undefined, here: string): Promise<void> {
  const g = name && at === here ? gates.get(name) : undefined;
  if (!g) return;
  g.reached();
  await g.wait;
}

const ProbeResponse = z.object({ id: z.string().nullable(), n: z.number(), runId: z.string(), dryRun: z.boolean().optional() });
type ProbeBody = { n: number; dryRun?: boolean };

@Controller('v1/test/idem')
class IdemProbeController {
  constructor(
    private readonly db: DbService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Post(':ws/unbound/:runId')
  @TenantWorkspace()
  @Idempotent('test.unbound')
  @Contract({ response: ProbeResponse, status: 201 })
  async unbound(@Param('runId') runId: string, @Body() body: ProbeBody): Promise<z.infer<typeof ProbeResponse>> {
    const ctx = tenantContext();
    // forgets IdempotencyService.bind
    const id = await this.db.withTenant(ctx, async (tx) => effect(tx, ctx.workspaceId, ctx.actor.userId, runId, body.n));
    return { id, n: body.n, runId };
  }

  @Post(':ws/:runId')
  @TenantWorkspace()
  @Idempotent('test.idem')
  @Contract({ response: ProbeResponse, status: 201 })
  async idem(
    @Param('runId') runId: string,
    @Body() body: ProbeBody,
    @Headers('idempotency-key') key: string | undefined,
    @Headers() h: Record<string, string | undefined>,
    @Req() req: Request,
  ): Promise<z.infer<typeof ProbeResponse>> {
    const ctx = tenantContext();
    const [g, at] = [h['x-test-gate'], h['x-test-at']];
    if (body.dryRun) {
      await this.db.withTenant(ctx, (tx) => this.idempotency.bind(tx, ctx, key ?? null));
      return { id: null, n: body.n, runId, dryRun: true };
    }
    await pass(g, at, 'before-bind');
    const out = await this.db.withTenant(ctx, async (tx) => {
      await this.idempotency.bind(tx, ctx, key ?? null);
      await pass(g, at, 'after-bind');
      const id = await effect(tx, ctx.workspaceId, ctx.actor.userId, runId, body.n);
      if (h['x-test-fail']) throw new PlatformError('invalid_values', 'forced failure after bind');
      return { id, n: body.n, runId };
    });
    // the effect and the stored response committed; the client never sees the answer
    if (h['x-test-abort']) req.socket.destroy();
    return out;
  }
}

type Tx = Parameters<Parameters<DbService['withTenant']>[1]>[0];
async function effect(tx: Tx, ws: string, actorId: string | null, runId: string, n: number): Promise<string> {
  const row = await tx
    .insertInto('audit_log')
    .values({ workspace_id: ws, actor_id: actorId, action: 'test.idem', target_type: 'run', target_id: runId, data: JSON.stringify({ n }) })
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}

async function effects(ws: string): Promise<number> {
  const [r] = await adminSql<{ n: number }>(`select count(*)::int as n from public.audit_log where workspace_id = $1 and action = 'test.idem'`, [ws]);
  return r.n;
}
async function idemRows(ws: string, key: string): Promise<number> {
  const [r] = await adminSql<{ n: number }>(`select count(*)::int as n from public.request_idempotency where workspace_id = $1 and key = $2`, [ws, key]);
  return r.n;
}

describe('[platform] Idempotency-Key', () => {
  let app: INestApplication;
  let ws: string;
  let P: string;
  let K: string;

  beforeAll(async () => {
    process.env.LOG_LEVEL ??= 'silent';
    const moduleRef = await Test.createTestingModule({ imports: [AppModule, IdempotencyModule], controllers: [IdemProbeController] }).compile();
    await warmUpPool(moduleRef.get<Pool>(PG_POOL));
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    bindHttp(request(app.getHttpServer()));
  });
  beforeEach(async () => {
    ws = (await makeWorkspace('carol', { bob: 'member' })).id;
    P = `/v1/test/idem/${ws}/${randomUUID()}`;
    K = randomUUID();
  });
  afterAll(async () => {
    bindHttp(null);
    await dropCreatedWorkspaces();
    await app?.close();
    await closeAdminSql();
  });

  test('a repeat replays the stored response and applies the effect once', async () => {
    const a = await as('carol').post(P).set('Idempotency-Key', K).send({ n: 1 });
    const b = await as('carol').post(P).set('Idempotency-Key', K).send({ n: 1 });
    expect(a.status).toBe(201);
    expect(a.headers['idempotent-replayed']).toBeUndefined();
    expect(b.status).toBe(a.status);
    expect(b.body).toEqual(a.body);
    expect(b.headers['idempotent-replayed']).toBe('true');
    expect(await effects(ws)).toBe(1);
    const [row] = await adminSql<{ actor_id: string; status: string; response_status: number; response: unknown }>(
      `select actor_id, status, response_status, response from public.request_idempotency where workspace_id = $1 and key = $2`,
      [ws, K],
    );
    expect(row).toEqual({ actor_id: SEED.users.carol, status: 'done', response_status: 201, response: a.body });
  });

  test('a replay carries x-wb-lsn (the primary LSN, so the next read is read-your-writes) and x-wb-workspace; ReplicaRouter is injectable', async () => {
    expect(app.get(ReplicaRouter)).toBeInstanceOf(ReplicaRouter);
    // DbModule builds the main pool from mainPoolConfig(env): sized by DB_POOL_MAX, not pg's default of 10
    expect((app.get<Pool>(PG_POOL) as unknown as { options: { max: number } }).options.max).toBe(app.get<Env>(ENV).DB_POOL_MAX);
    const lsn = /^[0-9A-F]+\/[0-9A-F]+$/i;
    const a = await as('carol').post(P).set('Idempotency-Key', K).send({ n: 1 });
    expect(a.headers['x-wb-lsn']).toMatch(lsn);
    const b = await as('carol').post(P).set('Idempotency-Key', K).send({ n: 1 });
    expect(b.headers['idempotent-replayed']).toBe('true');
    expect(b.headers['x-wb-lsn']).toMatch(lsn);
    // the replay's LSN is at or after the first attempt's commit
    const [{ ok }] = await adminSql<{ ok: boolean }>(`select $1::pg_lsn >= $2::pg_lsn as ok`, [b.headers['x-wb-lsn'], a.headers['x-wb-lsn']]);
    expect(ok).toBe(true);
    expect(a.headers['x-wb-workspace']).toBe(ws);
    expect(b.headers['x-wb-workspace']).toBe(ws);
    expect(await effects(ws)).toBe(1);
  });

  test('same key, different body → 422 idempotency_mismatch', async () => {
    await as('carol').post(P).set('Idempotency-Key', K).send({ n: 1 }).expect(201);
    const r = await as('carol').post(P).set('Idempotency-Key', K).send({ n: 2 });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('idempotency_mismatch');
    expect(await effects(ws)).toBe(1);
  });

  test('(Rev 7b F4) the same key on another run (another concrete path) → 422 idempotency_mismatch, no effect', async () => {
    const [run1, run2] = [randomUUID(), randomUUID()];
    await as('carol').post(`/v1/test/idem/${ws}/${run1}`).set('Idempotency-Key', K).send({ n: 1 }).expect(201);
    const r = await as('carol').post(`/v1/test/idem/${ws}/${run2}`).set('Idempotency-Key', K).send({ n: 1 });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('idempotency_mismatch');
    expect(await effects(ws)).toBe(1);
  });

  test('(Rev 7b F4) another actor with the same key gets no replay: an independent effect', async () => {
    const a = await as('carol').post(P).set('Idempotency-Key', K).send({ n: 1 });
    const b = await as('bob').post(P).set('Idempotency-Key', K).send({ n: 1 });
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(b.headers['idempotent-replayed']).toBeUndefined();
    expect(b.body.id).not.toBe(a.body.id);
    expect(await effects(ws)).toBe(2);
  });

  test('(Rev 7b F4) the row is written by bind in the handler transaction; the interceptor alone writes nothing', async () => {
    const r = await as('carol').post(`/v1/test/idem/${ws}/unbound/${randomUUID()}`).set('Idempotency-Key', K).send({ n: 1 });
    expect(r.status).toBe(500);
    expect(r.body.code).toBe('internal');
    expect(await idemRows(ws, K)).toBe(0);
    // without a key the unbound route is an ordinary route
    await as('carol').post(`/v1/test/idem/${ws}/unbound/${randomUUID()}`).send({ n: 1 }).expect(201);
  });

  test('a concurrent repeat → 409 idempotency_in_progress', async () => {
    const g = gate(`c-${K}`);
    const first = as('carol').post(P).set('Idempotency-Key', K).set('x-test-gate', `c-${K}`).set('x-test-at', 'after-bind').send({ n: 1 }).then((r) => r);
    await g.reached; // the first request holds the key inside its transaction
    const second = await as('carol').post(P).set('Idempotency-Key', K).send({ n: 1 });
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('idempotency_in_progress');
    g.release();
    expect((await first).status).toBe(201);
    expect(await effects(ws)).toBe(1);
  });

  test('a repeat arriving after the first committed but before its own bind replays', async () => {
    const g = gate(`r-${K}`);
    const late = as('carol').post(P).set('Idempotency-Key', K).set('x-test-gate', `r-${K}`).set('x-test-at', 'before-bind').send({ n: 1 }).then((r) => r);
    await g.reached; // passed the interceptor's check (no row yet)
    const a = await as('carol').post(P).set('Idempotency-Key', K).send({ n: 1 });
    expect(a.status).toBe(201);
    g.release();
    const b = await late;
    expect(b.status).toBe(201);
    expect(b.body).toEqual(a.body);
    expect(b.headers['idempotent-replayed']).toBe('true');
    expect(await effects(ws)).toBe(1);
  });

  test('a failed request frees the key for a retry', async () => {
    const f = await as('carol').post(P).set('Idempotency-Key', K).set('x-test-fail', '1').send({ n: 1 });
    expect(f.status).toBe(422);
    expect(f.body.code).toBe('invalid_values');
    expect(await idemRows(ws, K)).toBe(0);
    const r = await as('carol').post(P).set('Idempotency-Key', K).send({ n: 1 });
    expect(r.status).toBe(201);
    expect(r.headers['idempotent-replayed']).toBeUndefined();
    expect(await effects(ws)).toBe(1);
  });

  test('the stored response commits with the effect (kill between effect and response → replay, not re-apply)', async () => {
    await expect(as('carol').post(P).set('Idempotency-Key', K).set('x-test-abort', '1').send({ n: 1 })).rejects.toThrow();
    expect(await effects(ws)).toBe(1);
    const r = await as('carol').post(P).set('Idempotency-Key', K).send({ n: 1 });
    expect(r.status).toBe(201);
    expect(r.headers['idempotent-replayed']).toBe('true');
    expect(await effects(ws)).toBe(1);
  });

  test('keys are per workspace', async () => {
    const other = (await makeWorkspace('carol')).id;
    const run = randomUUID();
    const a = await as('carol').post(`/v1/test/idem/${ws}/${run}`).set('Idempotency-Key', K).send({ n: 1 });
    const b = await as('carol').post(`/v1/test/idem/${other}/${run}`).set('Idempotency-Key', K).send({ n: 1 });
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(b.headers['idempotent-replayed']).toBeUndefined();
    expect([await effects(ws), await effects(other)]).toEqual([1, 1]);
  });

  test('rows older than 24 h are removed by housekeeping', async () => {
    await as('carol').post(P).set('Idempotency-Key', K).send({ n: 1 }).expect(201);
    await adminSql(`update public.request_idempotency set created_at = now() - interval '25 hours' where workspace_id = $1 and key = $2`, [ws, K]);
    await adminSql(`select private.wb_housekeeping()`);
    expect(await idemRows(ws, K)).toBe(0);
    const r = await as('carol').post(P).set('Idempotency-Key', K).send({ n: 1 });
    expect(r.status).toBe(201);
    expect(r.headers['idempotent-replayed']).toBeUndefined();
    expect(await effects(ws)).toBe(2);
  });

  test('an invalid key is 400 bad_request; no key → no idempotency', async () => {
    for (const bad of ['short', 'has spaces in it', 'x'.repeat(129)]) {
      const r = await as('carol').post(P).set('Idempotency-Key', bad).send({ n: 1 });
      expect(r.status).toBe(400);
      expect(r.body.code).toBe('bad_request');
    }
    expect(await effects(ws)).toBe(0);
    const a = await as('carol').post(P).send({ n: 1 });
    const b = await as('carol').post(P).send({ n: 1 });
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(b.headers['idempotent-replayed']).toBeUndefined();
    expect(await effects(ws)).toBe(2);
  });

  test('a dryRun: true body ignores the key: nothing stored, a later real request with the same key applies', async () => {
    const d = await as('carol').post(P).set('Idempotency-Key', K).send({ n: 1, dryRun: true });
    expect(d.status).toBe(201);
    expect(d.body.dryRun).toBe(true);
    expect(await idemRows(ws, K)).toBe(0);
    const r = await as('carol').post(P).set('Idempotency-Key', K).send({ n: 1 });
    expect(r.status).toBe(201);
    expect(r.headers['idempotent-replayed']).toBeUndefined();
    expect(await effects(ws)).toBe(1);
  });

  test('CORS lets the apps send Idempotency-Key and read idempotent-replayed', async () => {
    const origin = app.get<Env>(ENV).BUILDER_URL;
    const pre = await request(app.getHttpServer())
      .options(P)
      .set('Origin', origin)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'authorization,content-type,idempotency-key');
    expect(pre.status).toBe(204);
    expect(pre.headers['access-control-allow-headers']?.toLowerCase()).toContain('idempotency-key');
    const r = await as('carol').post(P).set('Origin', origin).set('Idempotency-Key', K).send({ n: 1 });
    expect(r.status).toBe(201);
    const exposed = r.headers['access-control-expose-headers']?.toLowerCase().split(',').map((h) => h.trim());
    expect(exposed).toEqual(expect.arrayContaining(['idempotent-replayed', 'x-wb-lsn', 'x-wb-workspace', 'content-disposition']));
    expect(r.headers['x-wb-workspace']).toBe(ws); // a tenant-routed response names its workspace
  });

  test('@Idempotent routes document the Idempotency-Key header in /v1/openapi.json', async () => {
    const doc = (await request(app.getHttpServer()).get('/v1/openapi.json').expect(200)).body;
    const op = doc.paths['/v1/test/idem/{ws}/{runId}'].post;
    expect(op.parameters).toContainEqual(expect.objectContaining({ name: 'Idempotency-Key', in: 'header', required: false }));
    expect(op['x-wb-idempotent']).toBe('test.idem');
    const plain = doc.paths['/v1/workspaces/{ws}/me'].get;
    expect((plain.parameters ?? []).some((p: { in: string }) => p.in === 'header')).toBe(false);
  });
});
