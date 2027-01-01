import { createHmac, randomUUID } from 'node:crypto';
import { Controller, Get, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Pool } from 'pg';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { Internal } from '../../src/common/decorators';
import { getRequestContext } from '../../src/common/request-context';
import { PG_POOL } from '../../src/db/db.service';
import { InternalTokenService } from '../../src/modules/auth/internal-token.service';
import { TenantFrom, TenantWorkspace } from '../../src/modules/tenant/tenant.decorators';
import { tenantContext } from '../../src/modules/tenant/tenant.guard';
import { configureApp } from '../../src/setup';
import { adminSql, closeAdminSql, warmUpPool } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { bindHttp } from '../support/http';
import { SEED, tokenFor } from '../support/tokens';

/** Test-only internal routes (N registers no production `@Internal()` route yet). The class declares no scope; each route names its own (FF4: an unscoped route is unreachable). */
@Controller('test-internal')
@Internal()
class InternalProbeController {
  @Get('ping')
  @Internal('jobs')
  ping(): unknown {
    const rc = getRequestContext();
    return { actor: rc.actor, internal: rc.internal };
  }

  @Get('unscoped')
  unscoped(): unknown {
    return { reached: true };
  }

  @Get('write')
  @Internal('jobs', 'rows.write')
  write(): unknown {
    return { reached: true };
  }

  @Get('ws/:ws')
  @Internal('jobs')
  @TenantWorkspace()
  workspace(): unknown {
    const ctx = tenantContext();
    return { workspaceId: ctx.workspaceId, actor: ctx.actor };
  }

  @Get('modules/:id')
  @Internal('jobs')
  @TenantFrom('module', 'id')
  module(): unknown {
    return { workspaceId: tenantContext().workspaceId };
  }
}

/** HS256 with the right claims but a wrong secret (Track Z T7 "forged x-wb-internal → 401"). */
function forgedHs256(secret: string): string {
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const input = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ iss: 'wb-internal', aud: 'wb-server', sub: 'worker', scope: 'jobs', iat: now, exp: now + 60 })}`;
  return `${input}.${createHmac('sha256', secret).update(input).digest('base64url')}`;
}

describe('[security] internal service token', () => {
  let app: INestApplication;
  let its: InternalTokenService;
  let ws: { id: string };
  let moduleId: string;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    process.env.LOG_LEVEL ??= 'silent';
    const moduleRef = await Test.createTestingModule({ imports: [AppModule], controllers: [InternalProbeController] }).compile();
    await warmUpPool(moduleRef.get<Pool>(PG_POOL));
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    bindHttp(request(app.getHttpServer())); // makeWorkspace creates through the API of the current app
    its = app.get(InternalTokenService);
    ws = await makeWorkspace('alice');
    [{ id: moduleId }] = await adminSql<{ id: string }>(
      `insert into public.modules (workspace_id, key, name) values ($1, 'probe', 'Probe') returning id`,
      [ws.id],
    );
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    bindHttp(null);
    await app?.close();
    await closeAdminSql();
  });

  test('an @Internal() route accepts x-wb-internal and refuses a user JWT with 403 forbidden', async () => {
    const ok = await http().get('/test-internal/ping').set('x-wb-internal', await its.sign({ sub: 'worker', scope: 'jobs' }));
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({
      actor: { kind: 'system', userId: null, roles: [], attributes: {} },
      internal: { sub: 'worker', scope: 'jobs' },
    });

    const user = await http().get('/test-internal/ping').auth(await tokenFor('alice'), { type: 'bearer' });
    expect(user.status).toBe(403);
    expect(user.body.code).toBe('forbidden');
  });

  test('[FF4] an internal token without the route scope → 403; with it → 200', async () => {
    const without = await http().get('/test-internal/ping').set('x-wb-internal', await its.sign({ sub: 'worker', scope: 'maintenance' }));
    expect(without.status).toBe(403);
    expect(without.body.code).toBe('forbidden');
    const partial = await http().get('/test-internal/write').set('x-wb-internal', await its.sign({ sub: 'worker', scope: 'jobs' }));
    expect(partial.status).toBe(403);
    const ok = await http().get('/test-internal/write').set('x-wb-internal', await its.sign({ sub: 'worker', scope: 'rows.write jobs' }));
    expect(ok.status).toBe(200);
  });

  test('[FF4] an @Internal() route that declares no scope is 403 for every token, whatever its scope claim', async () => {
    for (const scope of ['jobs', 'rows.write', 'jobs rows.write maintenance']) {
      const r = await http().get('/test-internal/unscoped').set('x-wb-internal', await its.sign({ sub: 'worker', scope }));
      expect({ scope, status: r.status, code: r.body.code }).toEqual({ scope, status: 403, code: 'forbidden' });
    }
    const anon = await http().get('/test-internal/unscoped');
    expect(anon.status).toBe(401);
  });

  test('an @Internal() route without a token, or with a forged or malformed one → 401 unauthenticated', async () => {
    for (const token of [undefined, forgedHs256('wrong-secret-wrong-secret-wrong-secret'), 'garbage', '']) {
      const req = http().get('/test-internal/ping');
      if (token !== undefined) req.set('x-wb-internal', token);
      const r = await req;
      expect(r.status).toBe(401);
      expect(r.body.code).toBe('unauthenticated');
    }
  });

  test('an internal token on a user route is 401 unauthenticated', async () => {
    const r = await http().get('/v1/workspaces').set('x-wb-internal', await its.sign({ sub: 'worker', scope: 'jobs' }));
    expect(r.status).toBe(401);
    expect(r.body.code).toBe('unauthenticated');
  });

  test('on a tenant route the system actor is scoped to the token\'s workspace', async () => {
    const token = await its.sign({ sub: 'worker', scope: 'jobs', workspaceId: ws.id });
    const r = await http().get(`/test-internal/ws/${ws.id}`).set('x-wb-internal', token);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ workspaceId: ws.id, actor: { kind: 'system', userId: null, roles: [], attributes: {} } });

    const m = await http().get(`/test-internal/modules/${moduleId}`).set('x-wb-internal', token);
    expect(m.status).toBe(200);
    expect(m.body).toEqual({ workspaceId: ws.id });
  });

  test('another workspace, an unknown workspace, a slug or a token without workspaceId → 404 not_found', async () => {
    const unknown = randomUUID();
    const cases: [string, string | undefined][] = [
      [`/test-internal/ws/${SEED.ws.acme}`, ws.id], // the token names another workspace
      [`/test-internal/ws/${unknown}`, unknown], // the named workspace does not exist
      ['/test-internal/ws/acme', SEED.ws.acme], // slugs are not resolved for system actors
      [`/test-internal/ws/${ws.id}`, undefined], // no workspace in the token
      [`/test-internal/modules/${moduleId}`, SEED.ws.acme], // entity of another workspace
      [`/test-internal/modules/${randomUUID()}`, ws.id], // unknown entity
      ['/test-internal/modules/not-a-uuid', ws.id],
    ];
    for (const [path, workspaceId] of cases) {
      const r = await http()
        .get(path)
        .set('x-wb-internal', await its.sign({ sub: 'worker', scope: 'jobs', ...(workspaceId ? { workspaceId } : {}) }));
      expect({ path, status: r.status, code: r.body.code }).toEqual({ path, status: 404, code: 'not_found' });
    }
  });
});
