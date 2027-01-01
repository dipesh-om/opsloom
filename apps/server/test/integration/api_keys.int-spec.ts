import { createHash } from 'node:crypto';
import { Controller, Get, Module } from '@nestjs/common';
import { API_KEY_SCOPES } from '@wb/types';
import request from 'supertest';
import { getRequestContext } from '../../src/common/request-context';
import { ApiKeyScope } from '../../src/modules/api-keys/api-key.decorators';
import { generateApiKey } from '../../src/modules/api-keys/api-key.format';
import { API_KEY_RATE_LIMIT_CONFIG } from '../../src/modules/ratelimit/ratelimit.service';
import { TenantFrom, TenantWorkspace } from '../../src/modules/tenant/tenant.decorators';
import { tenantContext } from '../../src/modules/tenant/tenant.guard';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { dropCreatedWorkspaces, grantPermissionRole, makeWorkspace } from '../support/factories';
import { as } from '../support/http';

/** The first protected routes: test-only, declaring the scopes they need (no production route is retrofitted in this PR). */
@Controller('test-api-keys')
class ApiKeyProbeController {
  @Get('ws/:ws/leads')
  @ApiKeyScope('leads:write')
  @TenantWorkspace()
  leads(): unknown {
    const rc = getRequestContext();
    return { workspaceId: tenantContext().workspaceId, actor: rc.actor, apiKeyId: rc.apiKey?.id };
  }

  @Get('ws/:ws/rows')
  @ApiKeyScope('rows:read')
  @TenantWorkspace()
  rows(): unknown {
    return { workspaceId: tenantContext().workspaceId };
  }

  @Get('ws/:ws/both')
  @ApiKeyScope('rows:read', 'rows:write')
  @TenantWorkspace()
  both(): unknown {
    return { ok: true };
  }

  @Get('ws/:ws/undeclared')
  @TenantWorkspace()
  undeclared(): unknown {
    return { workspaceId: tenantContext().workspaceId };
  }

  @Get('modules/:id')
  @ApiKeyScope('rows:read')
  @TenantFrom('module', 'id')
  module(): unknown {
    return { workspaceId: tenantContext().workspaceId };
  }
}

@Module({ controllers: [ApiKeyProbeController] })
class ApiKeyProbeModule {}

const PER_KEY_CAPACITY = 5;
// every scope that may be combined with others
const ORDINARY_SCOPES = API_KEY_SCOPES.filter((s) => s !== 'migration:write'
);
const GENERIC = { code: 'unauthenticated', message: 'Invalid API key' };

describe('[security] per-client API keys (FF4)', () => {
  let t: TestApp;
  let ws: { id: string };
  let other: { id: string };
  const http = () => request(t.app.getHttpServer());

  beforeAll(async () => {
    t = await createTestApp({
      imports: [ApiKeyProbeModule],
      providers: [{ provide: API_KEY_RATE_LIMIT_CONFIG, useValue: { capacity: PER_KEY_CAPACITY, refillPerMinute: 1 } }],
    });
    ws = await makeWorkspace('alice', { bob: 'member', carol: 'member', dave: 'admin' });
    // a custom role that holds manage_integrations (and more) is still not an owner/admin
    await grantPermissionRole(ws.id, 'carol', 'integrator', ['manage_integrations', 'manage_tables', 'manage_workspace']);
    other = await makeWorkspace('zed');
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
    await closeAdminSql();
  });

  const mint = async (scopes: string[] = ['leads:write'], workspace = ws, as_: 'alice' | 'zed' = 'alice') => {
    const r = await as(as_).post(`/v1/workspaces/${workspace.id}/api-keys`).send({ name: `k-${Math.random().toString(36).slice(2, 8)}`, scopes });
    expect(r.status).toBe(201);
    return r.body as { id: string; key: string; prefix: string };
  };
  const call = (key: string, path: string) => http().get(path).set('authorization', `Bearer ${key}`);
  const leads = (key: string, w = ws) => call(key, `/test-api-keys/ws/${w.id}/leads`);

  test('[security] the workspace second-factor policy (SP1-01c) does not apply to a key: it has no member session', async () => {
    const k = await mint();
    await adminSql(`update public.workspaces set settings = settings || '{"mfaRequiredRoles":["owner","admin","member"]}' where id = $1`, [ws.id]);
    try {
      expect((await leads(k.key)).status).toBe(200);
    } finally {
      await adminSql(`update public.workspaces set settings = settings - 'mfaRequiredRoles' where id = $1`, [ws.id]);
    }
  });

  describe('admin endpoints', () => {
    test('create returns the full key once and a DTO without hash; the key has the documented format', async () => {
      const r = await as('alice').post(`/v1/workspaces/${ws.id}/api-keys`).send({ name: 'crm', scopes: ['leads:write', 'rows:read'] });
      expect(r.status).toBe(201);
      expect(r.body.key).toMatch(/^wb_test_[a-z2-7]{10}_[a-z2-7]{52}$/);
      expect(r.body).toMatchObject({ name: 'crm', scopes: ['leads:write', 'rows:read'], status: 'active', revokedAt: null, lastUsedAt: null, prefix: r.body.key.split('_')[2] });
      expect(r.body).not.toHaveProperty('hash');
      expect(r.body).not.toHaveProperty('keyHash');
      const days = (Date.parse(r.body.expiresAt) - Date.now()) / 86_400_000;
      expect(days).toBeGreaterThan(89);
      expect(days).toBeLessThan(91);
    });

    test('only the sha256 of the secret is stored, never the key or the secret', async () => {
      const k = await mint();
      const secret = k.key.split('_')[3] as string;
      const [row] = await adminSql<{ key_hash: Buffer }>(`select key_hash from public.api_keys where id = $1`, [k.id]);
      expect(row?.key_hash.equals(createHash('sha256').update(secret).digest())).toBe(true);
      const all = await adminSql<{ t: string }>(`select t::text from public.api_keys t where id = $1`, [k.id]);
      expect(all[0]?.t).not.toContain(secret);
    });

    test('validation: unknown scope, no scope, duplicates, bad expiry, extra fields, empty name', async () => {
      const bad: Record<string, unknown>[] = [
        { name: 'x', scopes: ['admin:all'] },
        { name: 'x', scopes: [] },
        { name: 'x', scopes: ['rows:read', 'rows:read'] },
        { name: 'x', scopes: ['rows:read'], expiresInDays: 0 },
        { name: 'x', scopes: ['rows:read'], expiresInDays: 366 },
        { name: 'x', scopes: ['rows:read'], expiresAt: '2099-01-01' },
        { name: '  ', scopes: ['rows:read'] },
        { scopes: ['rows:read'] },
      ];
      for (const body of bad) {
        const r = await as('alice').post(`/v1/workspaces/${ws.id}/api-keys`).send(body);
        expect({ body, status: r.status }).toEqual({ body, status: 422 });
      }
      expect(API_KEY_SCOPES).toEqual(['leads:write', 'rows:read', 'rows:write', 'payments:ops', 'migration:write', 'config:read', 'config:plan', 'config:apply',
        'actor:on_behalf_of',
      ]);
    });

    test('list never carries the secret, the key or the hash', async () => {
      const k = await mint(['rows:read']);
      const secret = k.key.split('_')[3] as string;
      const r = await as('alice').get(`/v1/workspaces/${ws.id}/api-keys`);
      expect(r.status).toBe(200);
      const item = (r.body as { id: string }[]).find((x) => x.id === k.id);
      expect(item).toBeDefined();
      const text = JSON.stringify(r.body);
      expect(text).not.toContain(secret);
      expect(text).not.toContain(k.key);
      expect(text).not.toMatch(/key_?hash|"key"|"secret"/i);
      expect(Object.keys(item as object).sort()).toEqual(['createdAt', 'createdBy', 'expiresAt', 'id', 'lastUsedAt', 'name', 'prefix', 'revokedAt', 'revokedBy', 'revokedReason', 'scopes', 'signing', 'signingRotatedAt', 'status']);
    });

    test('RBAC: only a workspace owner or admin manages keys; a plain member and a custom-role member holding manage_integrations are refused; another workspace is not found', async () => {
      const k0 = await mint();
      for (const who of ['bob', 'carol'] as const) {
        const denied = [
          await as(who).post(`/v1/workspaces/${ws.id}/api-keys`).send({ name: 'x', scopes: ['rows:read', 'rows:write'] }),
          await as(who).get(`/v1/workspaces/${ws.id}/api-keys`),
          await as(who).post(`/v1/workspaces/${ws.id}/api-keys/${k0.id}/revoke`).send({ reason: 'x' }),
        ];
        for (const r of denied) expect(r.status).toBe(403);
      }
      const [minted] = await adminSql<{ n: string }>(`select count(*)::text n from public.api_keys where workspace_id = $1 and name = 'x'`, [ws.id]);
      expect(minted?.n).toBe('0');
      // the key is still live: carol's revoke did nothing
      expect((await as('alice').get(`/v1/workspaces/${ws.id}/api-keys`).then((r) => (r.body as { id: string; status: string }[]).find((x) => x.id === k0.id)))?.status).toBe('active');
      // an admin may manage keys
      const adminKey = await as('dave').post(`/v1/workspaces/${ws.id}/api-keys`).send({ name: 'by-admin', scopes: ['rows:read'] });
      expect(adminKey.status).toBe(201);
      expect((await as('dave').get(`/v1/workspaces/${ws.id}/api-keys`)).status).toBe(200);
      expect((await as('dave').post(`/v1/workspaces/${ws.id}/api-keys/${(adminKey.body as { id: string }).id}/revoke`).send({ reason: 'done' })).status).toBe(200);
      expect((await as('zed').get(`/v1/workspaces/${ws.id}/api-keys`)).status).toBe(404);
      const k = await mint();
      const zedList = await as('zed').get(`/v1/workspaces/${other.id}/api-keys`);
      expect((zedList.body as { id: string }[]).map((x) => x.id)).not.toContain(k.id);
    });

    test('a workspace holds at most 50 active keys: the 51st is 409; revoked and expired keys do not count', async () => {
      const w = await makeWorkspace('erin');
      const insert = (n: number, expiresSql: string) =>
        adminSql(
          `insert into public.api_keys (workspace_id, name, key_prefix, key_hash, scopes, expires_at, created_at)
           select $1, 'bulk', $2 || translate(lpad(g::text, 9, '0'), '0123456789', 'abcdefghij'), decode(repeat('ab', 32), 'hex'), array['rows:read'], ${expiresSql}, now() - interval '2 days' from generate_series(1, ${n}) g`,
          [w.id, expiresSql.includes('-') ? 'e' : 'f'],
        );
      await insert(49, `now() + interval '1 day'`);
      await insert(5, `now() - interval '1 day'`); // expired: not counted
      const send = () => as('erin').post(`/v1/workspaces/${w.id}/api-keys`).send({ name: 'n', scopes: ['rows:read'] });
      const last = await send();
      expect(last.status).toBe(201);
      const over = await send();
      expect(over.status).toBe(409);
      expect(over.body).toMatchObject({ code: 'conflict' });
      const toRevoke = (last.body as { id: string }).id;
      expect((await as('erin').post(`/v1/workspaces/${w.id}/api-keys/${toRevoke}/revoke`).send({ reason: 'free a slot' })).status).toBe(200);
      expect((await send()).status).toBe(201);
    });

    test('an API key can never manage API keys (no declared scope: deny by default)', async () => {
      const k = await mint(ORDINARY_SCOPES);
      const create = await http().post(`/v1/workspaces/${ws.id}/api-keys`).set('authorization', `Bearer ${k.key}`).send({ name: 'x', scopes: ['rows:read'] });
      const list = await call(k.key, `/v1/workspaces/${ws.id}/api-keys`);
      const revoke = await http().post(`/v1/workspaces/${ws.id}/api-keys/${k.id}/revoke`).set('authorization', `Bearer ${k.key}`).send({ reason: 'x' });
      expect([create.status, list.status, revoke.status]).toEqual([403, 403, 403]);
      expect((await call(k.key, '/v1/workspaces')).status).toBe(403);
    });

    test('revoke needs a reason, records who/when/why, and a second revoke is 409', async () => {
      const k = await mint();
      expect((await as('alice').post(`/v1/workspaces/${ws.id}/api-keys/${k.id}/revoke`).send({})).status).toBe(422);
      const r = await as('alice').post(`/v1/workspaces/${ws.id}/api-keys/${k.id}/revoke`).send({ reason: 'leaked in a ticket' });
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ id: k.id, status: 'revoked', revokedReason: 'leaked in a ticket' });
      expect(r.body.revokedAt).toEqual(expect.any(String));
      expect((await as('alice').post(`/v1/workspaces/${ws.id}/api-keys/${k.id}/revoke`).send({ reason: 'again' })).status).toBe(409);
      expect((await as('alice').post(`/v1/workspaces/${ws.id}/api-keys/0198f2a0-0000-7000-8000-000000000001/revoke`).send({ reason: 'x' })).status).toBe(404);
      expect((await as('zed').post(`/v1/workspaces/${other.id}/api-keys/${k.id}/revoke`).send({ reason: 'x' })).status).toBe(404);
    });
  });

  describe('authentication', () => {
    test('a valid key reaches a route that declares its scope, as a non-user actor bound to the key workspace', async () => {
      const k = await mint(['leads:write']);
      const r = await leads(k.key);
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ workspaceId: ws.id, actor: { kind: 'system', userId: null }, apiKeyId: k.id });
    });

    test('CE-I6: X-Frappe-User reaches the actor of a key call as attribution; a bad value is a 400 that echoes nothing; the key keeps its own access', async () => {
      const k = await mint(['leads:write', 'actor:on_behalf_of']);
      const named = await leads(k.key).set('x-frappe-user', 'asha@example.test');
      expect(named.status).toBe(200);
      expect(named.body).toMatchObject({ workspaceId: ws.id, apiKeyId: k.id, actor: { kind: 'system', userId: null, onBehalfOf: 'asha@example.test' } });
      const bad = await leads(k.key).set('x-frappe-user', 'x'.repeat(200));
      expect([bad.status, bad.body.code]).toEqual([400, 'bad_request']);
      expect(JSON.stringify(bad.body)).not.toContain('xxxxxxxx');
      expect((await call(k.key, `/test-api-keys/ws/${ws.id}/rows`).set('x-frappe-user', 'asha@example.test')).status).toBe(403); // scope still decides
    });

    test('SP-REQ-5: a key without the actor:on_behalf_of scope that sends any of the three headers is a 403 that echoes nothing; without a header it works', async () => {
      const k = await mint(['leads:write']);
      expect((await leads(k.key)).status).toBe(200);
      for (const h of ['x-on-behalf-of', 'x-frappe-user', 'x-actor']) {
        const r = await leads(k.key).set(h, 'asha@example.test');
        expect([r.status, r.body.code]).toEqual([403, 'forbidden']);
        expect(JSON.stringify(r.body)).not.toContain('asha');
      }
    });

    test('wrong, unknown, malformed and empty keys: 401 with one generic body', async () => {
      const k = await mint();
      const [, , prefix] = k.key.split('_');
      const wrongSecret = `wb_test_${prefix}_${generateApiKey('test').secret}`;
      const bodies = [];
      for (const bad of [wrongSecret, generateApiKey('test').key, 'wb_', 'wb_test_x_y', `${k.key}x`, k.key.toUpperCase(), 'wb_live_' + k.key.slice(8)]) {
        const r = await leads(bad);
        expect({ bad, status: r.status }).toEqual({ bad, status: 401 });
        bodies.push(r.body);
      }
      for (const b of bodies) expect(b).toMatchObject(GENERIC);
      expect(new Set(bodies.map((b) => JSON.stringify(b))).size).toBe(1);
      expect((await http().get(`/test-api-keys/ws/${ws.id}/leads`).set('authorization', 'Bearer wb_')).status).toBe(401);
      expect((await http().get(`/test-api-keys/ws/${ws.id}/leads`)).status).toBe(401);
    });

    test('revoked key: 401, the same generic body', async () => {
      const k = await mint();
      await as('alice').post(`/v1/workspaces/${ws.id}/api-keys/${k.id}/revoke`).send({ reason: 'test' });
      const r = await leads(k.key);
      expect(r.status).toBe(401);
      expect(r.body).toMatchObject(GENERIC);
    });

    test('expired key: 401, the same generic body', async () => {
      const key = generateApiKey('test');
      await adminSql(
        `insert into public.api_keys (workspace_id, name, key_prefix, key_hash, scopes, created_at, expires_at, created_by)
         values ($1, 'old', $2, $3, array['leads:write'], now() - interval '2 days', now() - interval '1 day', null)`,
        [ws.id, key.prefix, key.hash],
      );
      const r = await leads(key.key);
      expect(r.status).toBe(401);
      expect(r.body).toMatchObject(GENERIC);
    });

    test('revoke is effective at once even though verifications are cached (cache window at most 30 s)', async () => {
      const k = await mint();
      expect((await leads(k.key)).status).toBe(200);
      expect((await leads(k.key)).status).toBe(200); // served from the cache
      const revoked = await as('alice').post(`/v1/workspaces/${ws.id}/api-keys/${k.id}/revoke`).send({ reason: 'cache test' });
      expect(revoked.status).toBe(200);
      expect((await leads(k.key)).status).toBe(401); // the very next call, no waiting
    });

    test('last_used_at is recorded, throttled', async () => {
      const k = await mint();
      await leads(k.key);
      let used: Date | null = null;
      for (let i = 0; i < 20 && !used; i++) {
        [{ last_used_at: used }] = await adminSql<{ last_used_at: Date | null }>(`select last_used_at from public.api_keys where id = $1`, [k.id]) as [{ last_used_at: Date | null }];
        if (!used) await new Promise((r) => setTimeout(r, 100));
      }
      expect(used).not.toBeNull();
      const first = (used as unknown as Date).getTime();
      await leads(k.key);
      await new Promise((r) => setTimeout(r, 300));
      const [{ last_used_at: again }] = (await adminSql<{ last_used_at: Date }>(`select last_used_at from public.api_keys where id = $1`, [k.id])) as [{ last_used_at: Date }];
      expect(again.getTime()).toBe(first);
    });
  });

  describe('authorization', () => {
    test('a missing scope is 403; all declared scopes are required', async () => {
      const k = await mint(['rows:read']);
      expect((await leads(k.key)).status).toBe(403);
      expect((await call(k.key, `/test-api-keys/ws/${ws.id}/rows`)).status).toBe(200);
      expect((await call(k.key, `/test-api-keys/ws/${ws.id}/both`)).status).toBe(403);
      const both = await mint(['rows:read', 'rows:write']);
      expect((await call(both.key, `/test-api-keys/ws/${ws.id}/both`)).status).toBe(200);
    });

    test('a route that declares no scope is 403 for API keys, whatever scopes the key holds', async () => {
      const k = await mint(ORDINARY_SCOPES);
      const r = await call(k.key, `/test-api-keys/ws/${ws.id}/undeclared`);
      expect(r.status).toBe(403);
      expect(r.body).toMatchObject({ code: 'forbidden' });
    });

    test('a route naming another workspace is 403; the key never acts there', async () => {
      const k = await mint(['leads:write']);
      const r = await leads(k.key, other);
      expect(r.status).toBe(403);
      expect(JSON.stringify(r.body)).not.toContain(other.id);
      const kz = await mint(['leads:write'], other, 'zed');
      expect((await leads(kz.key, ws)).status).toBe(403);
      expect((await leads(kz.key, other)).status).toBe(200);
      expect((await call(k.key, `/test-api-keys/ws/acme/leads`)).status).toBe(403);
    });

    test('an entity of another workspace is 404', async () => {
      const [{ id: mine }] = (await adminSql<{ id: string }>(`insert into public.modules (workspace_id, key, name) values ($1, 'm1', 'M') returning id`, [ws.id])) as [{ id: string }];
      const [{ id: theirs }] = (await adminSql<{ id: string }>(`insert into public.modules (workspace_id, key, name) values ($1, 'm1', 'M') returning id`, [other.id])) as [{ id: string }];
      const k = await mint(['rows:read']);
      expect((await call(k.key, `/test-api-keys/modules/${mine}`)).status).toBe(200);
      expect((await call(k.key, `/test-api-keys/modules/${theirs}`)).status).toBe(404);
    });

    test('a key does not work as a user token on platform routes', async () => {
      const k = await mint(ORDINARY_SCOPES);
      expect((await call(k.key, '/v1/platform/me')).status).toBe(403);
    });
  });

  describe('rate limit', () => {
    test('each key has its own bucket (apikey:<id>): one key is throttled with 429 while another is not', async () => {
      const a = await mint();
      const b = await mint();
      const statuses: number[] = [];
      for (let i = 0; i < PER_KEY_CAPACITY + 2; i++) statuses.push((await leads(a.key)).status);
      expect(statuses.slice(0, PER_KEY_CAPACITY).every((s) => s === 200)).toBe(true);
      expect(statuses.slice(PER_KEY_CAPACITY)).toEqual([429, 429]);
      const r = await leads(a.key);
      expect(r.headers['retry-after']).toMatch(/^\d+$/);
      expect(r.body).toMatchObject({ code: 'rate_limited' });
      expect((await leads(b.key)).status).toBe(200);
    });
  });

  describe('audit', () => {
    test('create and revoke are audited in the workspace log, with no secret in the data', async () => {
      const k = await mint(['rows:read']);
      await as('alice').post(`/v1/workspaces/${ws.id}/api-keys/${k.id}/revoke`).send({ reason: 'audit test' });
      const rows = await adminSql<{ action: string; target_id: string; data: unknown }>(
        `select action, target_id, data from public.audit_log where workspace_id = $1 and target_id = $2 order by created_at`,
        [ws.id, k.id],
      );
      expect(rows.map((r) => r.action)).toEqual(['api_key.create', 'api_key.revoke']);
      const dump = JSON.stringify(rows);
      expect(dump).not.toContain(k.key.split('_')[3] as string);
      expect(dump).not.toContain(k.key);
      expect(JSON.stringify(rows[1]?.data)).toContain('audit test');
      expect(JSON.stringify(rows[0]?.data)).toContain('rows:read');
    });

    test('failed authentication is audited, coalesced and rate-limited, never with the secret', async () => {
      const k = await mint();
      const bad = generateApiKey('test');
      const since = new Date(Date.now() - 100).toISOString();
      for (let i = 0; i < 25; i++) await leads(`wb_test_${k.prefix}_${generateApiKey('test').secret}`);
      for (let i = 0; i < 25; i++) await leads(generateApiKey('test').key);
      await leads(bad.key);
      await new Promise((r) => setTimeout(r, 500));
      const rows = await adminSql<{ data: unknown; target_id: string | null }>(
        `select data, target_id from public.platform_audit_log where action = 'denied.platform.apikey_auth' and created_at >= $1`,
        [since],
      );
      expect(rows.length).toBeGreaterThanOrEqual(1);
      expect(rows.length).toBeLessThanOrEqual(4);
      const dump = JSON.stringify(rows);
      expect(dump).not.toContain(bad.secret);
      expect(dump).not.toContain(bad.key);
      expect(dump).not.toContain(bad.prefix);
      expect(rows.some((r) => r.target_id === k.id)).toBe(true);
    });
  });
});
