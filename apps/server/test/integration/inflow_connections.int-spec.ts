import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ConnectionTestResultSchema, type InflowConnection, type InflowConnectorManifest, InflowConnectorManifestSchema } from '@wb/types';
import { z } from 'zod';
import type { InflowConnectorImpl } from '../../src/modules/inflow/registry/connector';
import { REST_MANIFEST } from '../../src/modules/inflow/registry/manifests';
import { InflowOAuthService } from '../../src/modules/inflow/oauth/oauth.service';
import { InflowConnectionsService } from '../../src/modules/inflow/connections/connections.service';
import { InflowRegistry } from '../../src/modules/inflow/registry/registry';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { as, http } from '../support/http';
import { SEED } from '../support/tokens';
import { makeConnection } from '../support/inflow';
import { newTablePhysicalName } from '../support/physical';
import { secretCount } from '../support/secrets';

describe('[inflow] connector types', () => {
  let t: TestApp;
  let registry: InflowRegistry;
  beforeAll(async () => {
    t = await createTestApp();
    registry = t.app.get(InflowRegistry);
  });
  afterAll(() => t?.close());

  test('GET /v1/inflow/connector-types lists rest, webhook, csv with manifests equal to code', async () => {
    const res = await as('carol').get('/v1/inflow/connector-types').expect(200);
    const body = res.body as InflowConnectorManifest[];
    expect(body.map((m) => m.key)).toEqual(expect.arrayContaining(['rest', 'webhook', 'csv']));
    expect(body.find((m) => m.key === 'rest')).toEqual(registry.get('rest').manifest);
    // every registered connector is seeded with exactly its code manifest, and nothing else is in the table
    expect(body).toEqual(registry.manifests());
  });

  test('the response matches InflowConnectorManifest[] (contract)', async () => {
    const res = await as('carol').get('/v1/inflow/connector-types').expect(200);
    expect(() => z.array(InflowConnectorManifestSchema).parse(res.body)).not.toThrow();
  });

  // A global catalogue (served from code by the inflow registry, not a table): no workspace in the path, so there is no cross-tenant
  // case in isolation.int-spec.ts. Any signed-in user reads the same list; unauthenticated callers get 401.
  test('is the same global catalogue for a user of another workspace', async () => {
    const carol = await as('carol').get('/v1/inflow/connector-types').expect(200);
    const zed = await as('zed').get('/v1/inflow/connector-types').expect(200);
    expect(zed.body).toEqual(carol.body);
  });

  test('without a token → 401 unauthenticated', async () => {
    const r = await http().get('/v1/inflow/connector-types');
    expect(r.status).toBe(401);
    expect(r.body.code).toBe('unauthenticated');
  });
});

const KEY = 'k-123456';

describe('[inflow] connections', () => {
  let t: TestApp;
  let ws: string;
  let upstream: Server;
  let base: string;
  let hits: string[];
  let release: () => void = () => undefined;
  let gate: Promise<void> = Promise.resolve();

  const create = async (name = 'ERP', config: Record<string, unknown> = { baseUrl: base, auth: 'api_key', header: 'X-API-Key' }): Promise<InflowConnection> => {
    const res = await as('bob').post(`/v1/workspaces/${ws}/inflow/connections`).send({ connectorKey: 'rest', name, config }).expect(201);
    return res.body as InflowConnection;
  };
  const getConn = async (id: string): Promise<InflowConnection> => {
    const list = await as('bob').get(`/v1/workspaces/${ws}/inflow/connections`).expect(200);
    return (list.body as InflowConnection[]).find((c) => c.id === id) as InflowConnection;
  };

  beforeAll(async () => {
    t = await createTestApp();
    upstream = createServer(async (req, res) => {
      hits.push(`${req.method} ${req.url} ${String(req.headers['x-api-key'])}`);
      if (req.url?.startsWith('/slow')) await gate; // held until the test releases it
      if (req.headers['x-api-key'] === KEY) {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ pong: true }));
      } else {
        res.writeHead(401, { 'content-type': 'text/plain' }).end(`invalid key ${String(req.headers['x-api-key'])}`);
      }
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/inflow`;
    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
  });
  beforeEach(() => {
    hits = [];
  });
  afterAll(async () => {
    upstream?.close();
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('bob creates a rest connection; config validated against configSchema', async () => {
    const c = await create();
    expect(c).toMatchObject({ connectorKey: 'rest', name: 'ERP', hasSecret: false, status: 'untested', oauth: null, lastTestedAt: null, workspaceId: ws });
    expect(await getConn(c.id)).toEqual(c);
  });

  test('invalid config → 422 invalid_config with issues', async () => {
    const res = await as('bob').post(`/v1/workspaces/${ws}/inflow/connections`).send({ connectorKey: 'rest', name: 'Bad', config: {} }).expect(422);
    expect(res.body.code).toBe('invalid_config');
    expect(res.body.details.issues.length).toBeGreaterThan(0);
  });

  test('an unknown connector key → 422 invalid_config', async () => {
    const res = await as('bob').post(`/v1/workspaces/${ws}/inflow/connections`).send({ connectorKey: 'nope', name: 'X', config: {} }).expect(422);
    expect(res.body.code).toBe('invalid_config');
  });

  test('carol (no manage_inflow) cannot create → 403 missing_permission', async () => {
    const res = await as('carol').post(`/v1/workspaces/${ws}/inflow/connections`).send({ connectorKey: 'rest', name: 'C', config: { baseUrl: base, auth: 'none' } }).expect(403);
    expect(res.body).toMatchObject({ code: 'missing_permission', details: { permission: 'manage_inflow' } });
  });

  test('carol cannot list, patch, delete, set the secret or test either', async () => {
    const c = await create('carol-target');
    await as('carol').get(`/v1/workspaces/${ws}/inflow/connections`).expect(403);
    await as('carol').patch(`/v1/inflow/connections/${c.id}`).send({ name: 'x' }).expect(403);
    await as('carol').put(`/v1/inflow/connections/${c.id}/secret`).send({ secret: KEY }).expect(403);
    await as('carol').post(`/v1/inflow/connections/${c.id}/test`).expect(403);
    await as('carol').delete(`/v1/inflow/connections/${c.id}`).expect(403);
  });

  test('secret is write-only: PUT secret → 204; GET shows hasSecret true and never the value or secret id', async () => {
    const c = await create('secret-conn');
    await as('bob').put(`/v1/inflow/connections/${c.id}/secret`).send({ secret: KEY }).expect(204);
    const list = await as('bob').get(`/v1/workspaces/${ws}/inflow/connections`).expect(200);
    expect(JSON.stringify(list.body)).not.toMatch(new RegExp(`${KEY}|secret_id|secretId`));
    expect((list.body as InflowConnection[]).find((x) => x.id === c.id)?.hasSecret).toBe(true);
    // rotating replaces the value: the test call sends the new key
    await as('bob').put(`/v1/inflow/connections/${c.id}/secret`).send({ secret: 'k-rotated-1' }).expect(204);
    const r = await as('bob').post(`/v1/inflow/connections/${c.id}/test`).expect(201);
    expect(r.body.ok).toBe(false);
    expect(hits).toEqual([expect.stringMatching(/k-rotated-1$/)]);
  });

  test('a body with unknown fields or an empty secret → 422 validation_failed', async () => {
    const c = await create('strict-conn');
    await as('bob').put(`/v1/inflow/connections/${c.id}/secret`).send({ secret: '' }).expect(422);
    await as('bob').put(`/v1/inflow/connections/${c.id}/secret`).send({ secret: KEY, extra: 1 }).expect(422);
  });

  test('changing baseUrl origin clears the secret (audited inflow_secret.cleared reason base_url_changed); a path-only change keeps it', async () => {
    const c = await create('origin-conn');
    await as('bob').put(`/v1/inflow/connections/${c.id}/secret`).send({ secret: KEY }).expect(204);
    const same = await as('bob').patch(`/v1/inflow/connections/${c.id}`).send({ config: { baseUrl: `${base}/v2`, auth: 'api_key', header: 'X-API-Key' } }).expect(200);
    expect(same.body.hasSecret).toBe(true);
    const other = await as('bob').patch(`/v1/inflow/connections/${c.id}`).send({ config: { baseUrl: 'https://other.example.com', auth: 'api_key' } }).expect(200);
    expect(other.body).toMatchObject({ hasSecret: false, status: 'untested' });
    const audit = await adminSql<{ data: { reason?: string } }>(
      `select data from audit_log where workspace_id = $1 and target_id = $2 and action = 'inflow_secret.cleared'`,
      [ws, c.id],
    );
    expect(audit.map((a) => a.data.reason)).toEqual(['base_url_changed']);
    expect(await secretCount(`inflow:${ws}:conn:${c.id}`)).toBe(0);
  });

  test('the token URL of oauth2_client_credentials is a credential destination: another host clears the secret, a path-only change keeps it, switching into oauth2 with a foreign tokenUrl clears it', async () => {
    const oauth = (tokenUrl: string) => ({ baseUrl: base, auth: 'oauth2_client_credentials', tokenUrl, clientId: 'cid' });
    const c = await create('oauth-origin', oauth('https://auth.example.com/token'));
    await as('bob').put(`/v1/inflow/connections/${c.id}/secret`).send({ secret: KEY }).expect(204);
    const path = await as('bob').patch(`/v1/inflow/connections/${c.id}`).send({ config: oauth('https://auth.example.com/oauth/token') }).expect(200);
    expect(path.body.hasSecret).toBe(true);
    const moved = await as('bob').patch(`/v1/inflow/connections/${c.id}`).send({ config: oauth('https://evil.example.net/token') }).expect(200);
    expect(moved.body.hasSecret).toBe(false);
    // Test connection now has nothing to send: it fails for the missing secret, and nothing reaches any upstream
    hits = [];
    const t1 = await as('bob').post(`/v1/inflow/connections/${c.id}/test`).expect(201);
    expect(t1.body).toMatchObject({ ok: false, status: null });
    expect(hits).toEqual([]);

    const d = await create('into-oauth', { baseUrl: base, auth: 'api_key' });
    await as('bob').put(`/v1/inflow/connections/${d.id}/secret`).send({ secret: KEY }).expect(204);
    const into = await as('bob').patch(`/v1/inflow/connections/${d.id}`).send({ config: oauth('https://evil.example.net/token') }).expect(200);
    expect(into.body.hasSecret).toBe(false);
    const audit = await adminSql<{ data: { reason?: string } }>(`select data from audit_log where workspace_id = $1 and target_id = $2 and action = 'inflow_secret.cleared'`, [ws, d.id]);
    expect(audit).toHaveLength(1);

    // switching into oauth2 with a tokenUrl on the base origin keeps it
    const e = await create('into-oauth-same', { baseUrl: base, auth: 'api_key' });
    await as('bob').put(`/v1/inflow/connections/${e.id}/secret`).send({ secret: KEY }).expect(204);
    const same = await as('bob').patch(`/v1/inflow/connections/${e.id}`).send({ config: oauth(`${base}/token`) }).expect(200);
    expect(same.body.hasSecret).toBe(true);
  });

  test('PATCH validates the new config, renames, and keeps connectorKey fixed', async () => {
    const c = await create('patch-conn');
    const renamed = await as('bob').patch(`/v1/inflow/connections/${c.id}`).send({ name: 'Renamed' }).expect(200);
    expect(renamed.body).toMatchObject({ name: 'Renamed', connectorKey: 'rest' });
    await as('bob').patch(`/v1/inflow/connections/${c.id}`).send({ config: { auth: 'none' } }).expect(422);
    await as('bob').patch(`/v1/inflow/connections/${c.id}`).send({ connectorKey: 'csv' }).expect(422);
  });

  test("test connection (the real RestConnector) goes through InflowHttp: guarded transport, the connection's credentials, JSON parsed", async () => {
    const c = await create('test-http', { baseUrl: `${base}/via_http`, auth: 'api_key', header: 'X-API-Key' });
    await as('bob').put(`/v1/inflow/connections/${c.id}/secret`).send({ secret: KEY }).expect(204);
    const r = await as('bob').post(`/v1/inflow/connections/${c.id}/test`).expect(201);
    expect(r.body).toMatchObject({ ok: true, status: 200, message: 'Connected (HTTP 200)' });
    expect(hits).toEqual([`GET /inflow/via_http/ ${KEY}`]);
    // a wrong key comes back as a scrubbed failure, not a thrown 500
    await as('bob').put(`/v1/inflow/connections/${c.id}/secret`).send({ secret: 'k-wrong-key-77' }).expect(204);
    const bad = await as('bob').post(`/v1/inflow/connections/${c.id}/test`).expect(201);
    expect(bad.body).toMatchObject({ ok: false });
    expect(bad.body.message).not.toContain('k-wrong-key-77');
  });

  test('test connection hits the upstream with the key and stores status ok + lastTestedAt', async () => {
    const c = await create('test-ok');
    await as('bob').put(`/v1/inflow/connections/${c.id}/secret`).send({ secret: KEY }).expect(204);
    const r = await as('bob').post(`/v1/inflow/connections/${c.id}/test`).expect(201);
    expect(r.body).toMatchObject({ ok: true, status: 200 });
    expect(hits).toEqual([`GET /inflow/ ${KEY}`]);
    const after = await getConn(c.id);
    expect(after.status).toBe('ok');
    expect(after.lastTestedAt).not.toBeNull();
  });

  test('test connection with a wrong key → ok false, status error, message has no secret', async () => {
    const c = await create('test-bad');
    await as('bob').put(`/v1/inflow/connections/${c.id}/secret`).send({ secret: 'wrong-key-9' }).expect(204);
    const r = await as('bob').post(`/v1/inflow/connections/${c.id}/test`).expect(201);
    expect(r.body).toMatchObject({ ok: false, status: 401 });
    expect(JSON.stringify(r.body)).not.toContain('wrong-key-9'); // the upstream echoed it
    expect((await getConn(c.id)).status).toBe('error');
  });

  test('an unreachable upstream → ok false with a scrubbed message, status error', async () => {
    const c = await create('test-dead', { baseUrl: 'http://127.0.0.1:1/inflow', auth: 'api_key' });
    await as('bob').put(`/v1/inflow/connections/${c.id}/secret`).send({ secret: KEY }).expect(204);
    const r = await as('bob').post(`/v1/inflow/connections/${c.id}/test`).expect(201);
    expect(r.body).toMatchObject({ ok: false, status: null, sampleCount: null });
    expect(typeof r.body.message).toBe('string');
    expect((await getConn(c.id)).status).toBe('error');
  });

  test('a secret failing the manifest secretPattern → 422 invalid_config', async () => {
    t.app.get(InflowRegistry).register({
      manifest: {
        key: 'webhook', name: 'Key-checking double', version: 1, auth: ['bearer'], secretPattern: '^(sk|rk)_(test|live)_',
        configSchema: { type: 'object', 'x-wb-type': 'object', properties: {}, additionalProperties: false },
        streams: [{ key: 'charges', name: 'Charges', path: '/v1/charges', method: 'GET', recordPath: '$.data', pagination: { kind: 'none' } }],
      },
      fetchPage: async () => ({ records: [], next: null }),
      test: async () => ({ ok: true, status: 200, message: 'ok', sampleCount: null, durationMs: 0 }),
    });
    const c = (await as('bob').post(`/v1/workspaces/${ws}/inflow/connections`).send({ connectorKey: 'webhook', name: 'S', config: {} }).expect(201)).body as InflowConnection;
    const bad = await as('bob').put(`/v1/inflow/connections/${c.id}/secret`).send({ secret: 'nope-secret' }).expect(422);
    expect(bad.body.code).toBe('invalid_config');
    expect(JSON.stringify(bad.body)).not.toContain('nope-secret');
    await as('bob').put(`/v1/inflow/connections/${c.id}/secret`).send({ secret: 'sk_test_abc123' }).expect(204);
  });

  test('delete refused while a sync uses it → 409 connection_in_use; free connections delete with their secret', async () => {
    const used = await create('used');
    const [mod] = await adminSql<{ id: string }>(`insert into public.modules (workspace_id, key, name) values ($1, 'inflow_conn_mod', 'M') returning id`, [ws]);
    const tid = crypto.randomUUID();
    await adminSql(
      `insert into public.data_tables (workspace_id, id, module_id, key, name, physical_name) values ($1, $2, $3, 'inflow_conn_t', 'T', $4)`,
      [ws, tid, mod.id, newTablePhysicalName('inflow_conn_t')],
    );
    await adminSql(
      `insert into public.inflow_syncs (workspace_id, table_id, connection_id, name, stream, trigger) values ($1, $2, $3, 'S', 'endpoint', 'manual')`,
      [ws, tid, used.id],
    );
    const res = await as('bob').delete(`/v1/inflow/connections/${used.id}`).expect(409);
    expect(res.body.code).toBe('connection_in_use');

    const free = await create('free');
    await as('bob').put(`/v1/inflow/connections/${free.id}/secret`).send({ secret: KEY }).expect(204);
    await as('bob').delete(`/v1/inflow/connections/${free.id}`).expect(204);
    expect(await getConn(free.id)).toBeUndefined();
    expect(await secretCount(`inflow:${ws}:conn:${free.id}`)).toBe(0);
    await as('bob').delete(`/v1/inflow/connections/${free.id}`).expect(404);
  });

  test('audit rows written without secret values', async () => {
    const c = await makeConnection(ws, { connectorKey: 'rest', name: 'Audited', config: { baseUrl: base, auth: 'api_key' } }, { secret: 'k-audit-777', by: 'bob' });
    await as('bob').patch(`/v1/inflow/connections/${c.id}`).send({ name: 'Audited 2' }).expect(200);
    await as('bob').delete(`/v1/inflow/connections/${c.id}`).expect(204);
    const rows = await adminSql<{ action: string; data: string }>(`select action, data::text from audit_log where action like 'inflow_%' and workspace_id = $1`, [ws]);
    const actions = new Set(rows.map((r) => r.action));
    for (const a of ['inflow_connection.created', 'inflow_connection.updated', 'inflow_connection.deleted', 'inflow_secret.set']) expect(actions).toContain(a);
    expect(rows.map((r) => r.data).join()).not.toMatch(/k-audit-777|k-123456|k-rotated-1|wrong-key-9/);
  });

  test('responses match the contract schemas', async () => {
    const c = await create('contract');
    await as('bob').put(`/v1/inflow/connections/${c.id}/secret`).send({ secret: KEY }).expect(204);
    const t1 = await as('bob').post(`/v1/inflow/connections/${c.id}/test`).expect(201);
    expect(() => ConnectionTestResultSchema.parse(t1.body)).not.toThrow();
  });

  test('a secret shorter than 4 characters → 422 invalid_config, not echoed', async () => {
    const c = await create('short-secret');
    const res = await as('bob').put(`/v1/inflow/connections/${c.id}/secret`).send({ secret: 'abc' }).expect(422);
    expect(res.body.code).toBe('invalid_config');
    expect(JSON.stringify(res.body)).not.toContain('"abc"');
    expect((await getConn(c.id)).hasSecret).toBe(false);
  });

  test('a PATCH landing during the upstream call keeps the stale outcome out of status', async () => {
    const c = await create('racy', { baseUrl: base.replace('/inflow', '/slow'), auth: 'api_key' });
    await as('bob').put(`/v1/inflow/connections/${c.id}/secret`).send({ secret: KEY }).expect(204);
    gate = new Promise<void>((r) => (release = r));
    const pending = as('bob').post(`/v1/inflow/connections/${c.id}/test`).then((r) => r);
    for (let i = 0; i < 100 && hits.length === 0; i++) await new Promise((r) => setTimeout(r, 50));
    expect(hits).toHaveLength(1);
    await as('bob').patch(`/v1/inflow/connections/${c.id}`).send({ config: { baseUrl: base.replace('/inflow', '/slow') + '/v2', auth: 'api_key' } }).expect(200);
    release();
    const r = await pending;
    expect(r.status).toBe(201);
    const after = await getConn(c.id);
    expect(after.status).toBe('untested');
    expect(after.lastTestedAt).toBeNull();
  });

  test('access tokens the connector obtained are scrubbed from the message, also on the error path; one provider only', async () => {
    const svc = t.app.get(InflowConnectionsService);
    // the module already registered H's provider (it delegates to InflowOAuthService): stub that
    const oauthSpy = jest.spyOn(t.app.get(InflowOAuthService), 'getAccessToken').mockResolvedValue('tok-oauth-987654');
    expect(() => svc.useAccessTokenProvider(async () => 'other')).toThrow(expect.objectContaining({ code: 'conflict' }));
    const c = await create('tokens');
    const reg = t.app.get(InflowRegistry);
    // the registry has no replace API: shadow `get` on the instance for the call, then restore it
    const leaky = (mode: 'return' | 'throw'): InflowConnectorImpl => ({
      manifest: REST_MANIFEST,
      fetchPage: async () => ({ records: [], next: null }),
      test: async ({ connection }) => {
        const tok = await connection.getAccessToken();
        if (mode === 'throw') throw new Error(`upstream said bad token ${tok}`);
        return { ok: false, status: 401, message: `bad token ${tok}`, sampleCount: null, durationMs: 1 };
      },
    });
    for (const mode of ['return', 'throw'] as const) {
      const original = reg.get.bind(reg);
      reg.get = (key: string) => (key === 'rest' ? leaky(mode) : original(key));
      const r = await as('bob').post(`/v1/inflow/connections/${c.id}/test`).expect(201);
      reg.get = original;
      expect(JSON.stringify(r.body)).not.toContain('tok-oauth-987654');
      expect(r.body.message).toContain('bad token');
    }
    oauthSpy.mockRestore();
  });

  test('view_inflow_runs without manage_inflow lists connections but cannot write', async () => {
    await as('bob')
      .put(`/v1/workspaces/${ws}/roles/inflow_viewer`)
      .send({ name: 'Inflow viewer', permissions: ['view_inflow_runs'] })
      .expect(200);
    await as('bob').patch(`/v1/workspaces/${ws}/members/${SEED.users.carol}`).send({ roleKeys: ['inflow_viewer'] }).expect(200);
    const c = await create('viewer-target');
    const list = await as('carol').get(`/v1/workspaces/${ws}/inflow/connections`).expect(200);
    expect((list.body as InflowConnection[]).some((x) => x.id === c.id)).toBe(true);
    await as('carol').post(`/v1/workspaces/${ws}/inflow/connections`).send({ connectorKey: 'rest', name: 'N', config: { baseUrl: base, auth: 'none' } }).expect(403);
    await as('carol').put(`/v1/inflow/connections/${c.id}/secret`).send({ secret: KEY }).expect(403);
    await as('bob').patch(`/v1/workspaces/${ws}/members/${SEED.users.carol}`).send({ roleKeys: [] }).expect(200);
  });

  test('without a token → 401 unauthenticated', async () => {
    await http().get(`/v1/workspaces/${ws}/inflow/connections`).expect(401);
  });
});
