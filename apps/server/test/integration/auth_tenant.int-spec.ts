import { randomUUID } from 'node:crypto';
import { Controller, Get, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PERMISSION_KEYS } from '@wb/types';
import type { Pool } from 'pg';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { runWithRequestContext } from '../../src/common/request-context';
import { PG_POOL } from '../../src/db/db.service';
import { configureApp } from '../../src/setup';
import { TenantFrom } from '../../src/modules/tenant/tenant.decorators';
import { tenantContext } from '../../src/modules/tenant/tenant.guard';
import { TENANT_ENTITIES, TenantService } from '../../src/modules/tenant/tenant.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql, warmUpPool } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { as, bindHttp } from '../support/http';
import { authServerUrl } from '../support/auth-server';
import { forgedEs256Token, SEED, tokenFor } from '../support/tokens';

describe('[platform] authentication and tenant resolution', () => {
  let t: TestApp;
  let http: TestApp['http'];
  beforeAll(async () => {
    // the signing key is made when the test auth server first starts; the forged-token test below looks the key set up
    // before any tokenFor call, so on a fresh database it saw no key, 503'd and the verifier's failure backoff then 503'd every later test
    await authServerUrl();
    t = await createTestApp();
    http = t.http;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('no token → 401 unauthenticated', async () => {
    const r = await http.get('/v1/workspaces');
    expect(r.status).toBe(401);
    expect(r.body.code).toBe('unauthenticated');
  });

  test('a malformed bearer token → 401', async () => {
    const r = await http.get('/v1/workspaces').auth('not-a-jwt', { type: 'bearer' });
    expect(r.status).toBe(401);
    expect(r.body.code).toBe('unauthenticated');
  });

  test('a token signed with another key → 401', async () => {
    const r = await http.get('/v1/workspaces').auth(forgedEs256Token(), { type: 'bearer' });
    expect(r.status).toBe(401);
    expect(r.body.code).toBe('unauthenticated');
  });

  test('alice lists Acme only', async () => {
    const r = await as('alice').get('/v1/workspaces');
    expect(r.status).toBe(200);
    expect(r.body).toEqual([{ id: SEED.ws.acme, name: 'Acme Field Services', slug: 'acme', role: 'owner', status: 'active' }]);
  });

  test('slug and id resolve the same /me', async () => {
    const a = await as('carol').get(`/v1/workspaces/${SEED.ws.acme}/me`);
    const b = await as('carol').get('/v1/workspaces/acme/me');
    expect(a.status).toBe(200);
    expect(a.body).toEqual(b.body);
    expect(a.body).toMatchObject({ workspaceId: SEED.ws.acme, userId: SEED.users.carol, role: 'member', permissions: ['invite_members', 'view_inflow_runs', 'monitor_runs', 'export_data'] });
    expect(a.body.roles).toEqual(['member', 'city_manager']);
  });

  test('erin /me has her custom role', async () => {
    const r = await as('erin').get('/v1/workspaces/acme/me');
    expect(r.body).toMatchObject({ roles: ['member', 'verification_manager'] }); // fleet roles, spec §7.1 / 02 §10
  });

  test('member permissions come from the roles held (member + custom roles)', async () => {
    await adminSql(`update workspace_roles set permissions = '{view_audit,export_data}' where workspace_id = $1 and key = 'verification_manager'`, [SEED.ws.acme]);
    try {
      const r = await as('erin').get('/v1/workspaces/acme/me');
      expect(r.body.permissions).toEqual(['view_audit', 'export_data']);
    } finally {
      await adminSql(`update workspace_roles set permissions = '{}' where workspace_id = $1 and key = 'verification_manager'`, [SEED.ws.acme]);
    }
  });

  test('bob (admin) has every permission except unmask_data, which only a role can give (SP-CB-09)', async () => {
    const r = await as('bob').get('/v1/workspaces/acme/me');
    const expected = PERMISSION_KEYS.filter((k) => k !== 'unmask_data');
    expect(r.body.permissions).toHaveLength(PERMISSION_KEYS.length - 1);
    expect(r.body.permissions).toEqual(expected);
  });

  test('foreign or unknown workspace → 404 not_found, never 403', async () => {
    for (const seg of [SEED.ws.globex, 'globex-test', 'nope', '00000000-0000-7000-8000-000000000000']) {
      const r = await as('carol').get(`/v1/workspaces/${seg}/me`);
      expect(r.status).toBe(404);
      expect(r.body.code).toBe('not_found');
    }
  });

  test('suspended member with a valid token → 403 suspended', async () => {
    const ws = await makeWorkspace('alice', { carol: 'member' });
    await adminSql(`update workspace_members set status='suspended' where workspace_id=$1 and user_id=$2`, [ws.id, SEED.users.carol]);
    const r = await as('carol').get(`/v1/workspaces/${ws.id}/me`);
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('suspended');
    // and the suspended workspace is not listed
    const list = await as('carol').get('/v1/workspaces');
    expect(list.body.map((w: { id: string }) => w.id)).toEqual([SEED.ws.acme]);
  });

  test('resolveFrom works on every entity table: an unknown id is not_found, never an SQL error', async () => {
    const svc = t.app.get(TenantService);
    const ctx = { requestId: 'r', actor: { kind: 'user' as const, userId: SEED.users.alice, roles: [], attributes: {} } };
    await runWithRequestContext(ctx, async () => {
      for (const kind of TENANT_ENTITIES) {
        await expect(svc.resolveFrom(kind, randomUUID())).rejects.toMatchObject({ code: 'not_found' });
      }
      expect(await svc.resolveFrom('workspace', 'acme')).toBe(SEED.ws.acme);
    });
  });

  test('resolveFrom finds an entity of the caller\'s workspace and hides one of another', async () => {
    const svc = t.app.get(TenantService);
    const [{ id }] = await adminSql<{ id: string }>(
      `insert into public.modules (workspace_id, key, name) values ($1, 'tenant_probe_' || floor(random() * 1e9)::text, 'Probe') returning id`,
      [SEED.ws.acme],
    );
    try {
      const actor = (userId: string) => ({ requestId: 'r', actor: { kind: 'user' as const, userId, roles: [], attributes: {} } });
      expect(await runWithRequestContext(actor(SEED.users.carol), () => svc.resolveFrom('module', id))).toBe(SEED.ws.acme);
      await expect(runWithRequestContext(actor(SEED.users.zed), () => svc.resolveFrom('module', id))).rejects.toMatchObject({ code: 'not_found' });
    } finally {
      await adminSql(`delete from public.modules where id = $1`, [id]);
    }
  });
});

/** Test-only entity route (Wave 0 has none): the workspace TenantGuard resolved from a module id. */
@Controller('test-probe')
class ProbeController {
  @Get('modules/:id')
  @TenantFrom('module', 'id')
  module(): { workspaceId: string; roles: string[] } {
    const ctx = tenantContext();
    return { workspaceId: ctx.workspaceId, roles: ctx.actor.roles };
  }
}

describe('[platform] TenantGuard on @TenantFrom entity routes', () => {
  let app: INestApplication;
  let ws: { id: string };
  let moduleId: string;
  const get = async (user: 'alice' | 'carol' | 'zed', id: string) =>
    request(app.getHttpServer()).get(`/test-probe/modules/${id}`).auth(await tokenFor(user), { type: 'bearer' });

  beforeAll(async () => {
    process.env.LOG_LEVEL ??= 'silent';
    const moduleRef = await Test.createTestingModule({ imports: [AppModule], controllers: [ProbeController] }).compile();
    await warmUpPool(moduleRef.get<Pool>(PG_POOL));
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    bindHttp(request(app.getHttpServer())); // makeWorkspace creates through the API of the current app
    ws = await makeWorkspace('alice', { carol: 'member' });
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

  test('an active member resolves the entity\'s workspace and roles', async () => {
    const r = await get('carol', moduleId);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ workspaceId: ws.id, roles: ['member'] });
  });

  test('a foreign entity, an unknown id or a non-uuid id → 404 not_found', async () => {
    for (const [user, id] of [['zed', moduleId], ['carol', randomUUID()], ['carol', 'not-a-uuid']] as const) {
      const r = await get(user, id);
      expect(r.status).toBe(404);
      expect(r.body.code).toBe('not_found');
    }
  });

  test('a suspended member with a valid token → 403 suspended (not 404)', async () => {
    await adminSql(`update workspace_members set status = 'suspended' where workspace_id = $1 and user_id = $2`, [ws.id, SEED.users.carol]);
    try {
      const r = await get('carol', moduleId);
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('suspended');
    } finally {
      await adminSql(`update workspace_members set status = 'active' where workspace_id = $1 and user_id = $2`, [ws.id, SEED.users.carol]);
    }
  });
});
