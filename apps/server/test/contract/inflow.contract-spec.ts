import { ConnectionTestResultSchema, ErrorEnvelopeSchema, OAuthStartDTOSchema, InflowRunDetailDTOSchema, PageSchema, InflowConnectionSchema, InflowRunSchema, InflowSyncSchema, type InflowSyncInput, type TableDTO } from '@wb/types';
import { z } from 'zod';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';

describe('[inflow] connection contracts', () => {
  let t: TestApp;
  let ws: string;
  let upstream: Server;
  let base: string;
  beforeAll(async () => {
    t = await createTestApp();
    upstream = createServer((_q, r) => void r.writeHead(200, { 'content-type': 'application/json' }).end('{"pong":true}'));
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    ws = (await makeWorkspace('alice', { bob: 'admin' })).id;
  });
  afterAll(async () => {
    upstream?.close();
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('every connections response parses with InflowConnectionSchema / ConnectionTestResultSchema', async () => {
    const created = await as('bob').post(`/v1/workspaces/${ws}/inflow/connections`).send({ connectorKey: 'rest', name: 'C', config: { baseUrl: base, auth: 'bearer' } }).expect(201);
    expect(() => InflowConnectionSchema.parse(created.body)).not.toThrow();
    const id = created.body.id as string;
    const list = await as('bob').get(`/v1/workspaces/${ws}/inflow/connections`).expect(200);
    expect(() => z.array(InflowConnectionSchema).parse(list.body)).not.toThrow();
    const patched = await as('bob').patch(`/v1/inflow/connections/${id}`).send({ name: 'C2' }).expect(200);
    expect(() => InflowConnectionSchema.parse(patched.body)).not.toThrow();
    await as('bob').put(`/v1/inflow/connections/${id}/secret`).send({ secret: 'tok-abcdef' }).expect(204);
    const tested = await as('bob').post(`/v1/inflow/connections/${id}/test`).expect(201);
    expect(() => ConnectionTestResultSchema.parse(tested.body)).not.toThrow();
    await as('bob').delete(`/v1/inflow/connections/${id}`).expect(204);
  });

  test('the openapi document lists the five connection routes', async () => {
    const doc = (await as('bob').get('/v1/openapi.json').expect(200)).body as { paths: Record<string, Record<string, unknown>> };
    expect(Object.keys(doc.paths['/v1/workspaces/{ws}/inflow/connections'] ?? {}).sort()).toEqual(['get', 'post']);
    expect(Object.keys(doc.paths['/v1/inflow/connections/{id}'] ?? {}).sort()).toEqual(['delete', 'patch']);
    expect(doc.paths['/v1/inflow/connections/{id}/secret']?.put).toBeDefined();
    expect(doc.paths['/v1/inflow/connections/{id}/test']?.post).toBeDefined();
  });
});

describe('[inflow] sync contracts', () => {
  let t: TestApp;
  let ws: string;
  let table: TableDTO;
  let connId: string;
  let restConnId: string; // "Run now" is refused for a webhook connection, so the run contracts use a REST one
  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'admin' })).id;
    table = await makeTable(ws, 'alice', 'contract_syncs', [colReq('text', { key: 'name', label: 'Name' })]);
    restConnId = (await as('bob').post(`/v1/workspaces/${ws}/inflow/connections`).send({ connectorKey: 'rest', name: 'R', config: { baseUrl: 'https://api.example.com', auth: 'none' } }).expect(201)).body.id;
    connId = (await as('bob').post(`/v1/workspaces/${ws}/inflow/connections`).send({ connectorKey: 'webhook', name: 'Hook', config: {} }).expect(201)).body.id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('every syncs response parses with InflowSyncSchema; the webhook secret answer is {secret, url}', async () => {
    const input: InflowSyncInput = {
      connectionId: connId, name: 'Hook sync', stream: 'payload', params: {}, filters: null, trigger: 'webhook', scheduleCron: null,
      mapping: [{ source: '$.name', columnId: table.columns.find((c) => c.key === 'name')!.id }], upsertKeyColumnId: null,
      mode: 'incremental', cursorField: null, onDelete: 'keep', enabled: true,
    };
    const created = await as('bob').post(`/v1/tables/${table.id}/inflow/syncs`).send(input).expect(201);
    expect(() => InflowSyncSchema.parse(created.body)).not.toThrow();
    const id = created.body.id as string;
    const list = await as('bob').get(`/v1/tables/${table.id}/inflow/syncs`).expect(200);
    expect(() => z.array(InflowSyncSchema).parse(list.body)).not.toThrow();
    const patched = await as('bob').patch(`/v1/inflow/syncs/${id}`).send({ name: 'Renamed' }).expect(200);
    expect(() => InflowSyncSchema.parse(patched.body)).not.toThrow();
    const secret = await as('bob').post(`/v1/inflow/syncs/${id}/webhook-secret`).expect(201);
    expect(() => z.object({ secret: z.string(), url: z.string() }).strict().parse(secret.body)).not.toThrow();
    await as('bob').delete(`/v1/inflow/syncs/${id}`).expect(204);
  });

  test('Run now answers with an InflowRun (queued, zero counters)', async () => {
    const input: InflowSyncInput = {
      connectionId: restConnId, name: 'Run sync', stream: 'endpoint', params: {}, filters: null, trigger: 'manual', scheduleCron: null,
      mapping: [{ source: '$.name', columnId: table.columns.find((c) => c.key === 'name')!.id }], upsertKeyColumnId: null,
      mode: 'full', cursorField: null, onDelete: 'keep', enabled: true,
    };
    const sync = (await as('bob').post(`/v1/tables/${table.id}/inflow/syncs`).send(input).expect(201)).body as { id: string };
    const run = await as('bob').post(`/v1/inflow/syncs/${sync.id}/run`).expect(201);
    expect(() => InflowRunSchema.parse(run.body)).not.toThrow();
    expect(run.body).toMatchObject({ syncId: sync.id, trigger: 'manual', status: 'queued', pages: 0, rowsInserted: 0, error: null });
    const again = await as('bob').post(`/v1/inflow/syncs/${sync.id}/run`);
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ code: 'sync_running' });
  });

  test('run history, detail and cancel answer with their DTO shapes', async () => {
    const input: InflowSyncInput = {
      connectionId: restConnId, name: 'History sync', stream: 'endpoint', params: {}, filters: null, trigger: 'manual', scheduleCron: null,
      mapping: [{ source: '$.name', columnId: table.columns.find((c) => c.key === 'name')!.id }], upsertKeyColumnId: null,
      mode: 'full', cursorField: null, onDelete: 'keep', enabled: true,
    };
    const sync = (await as('bob').post(`/v1/tables/${table.id}/inflow/syncs`).send(input).expect(201)).body as { id: string };
    const run = (await as('bob').post(`/v1/inflow/syncs/${sync.id}/run`).expect(201)).body as { id: string };
    const list = await as('bob').get(`/v1/inflow/syncs/${sync.id}/runs`).expect(200);
    expect(() => PageSchema(InflowRunSchema).parse(list.body)).not.toThrow();
    expect(list.body.items).toHaveLength(1);
    const detail = await as('bob').get(`/v1/inflow/runs/${run.id}`).expect(200);
    expect(() => InflowRunDetailDTOSchema.parse(detail.body)).not.toThrow();
    expect(detail.body.errors).toEqual([]);
    const cancelled = await as('bob').post(`/v1/inflow/runs/${run.id}/cancel`).expect(201);
    expect(() => InflowRunSchema.parse(cancelled.body)).not.toThrow();
    expect(cancelled.body.status).toBe('cancelled');
    const again = await as('bob').post(`/v1/inflow/runs/${run.id}/cancel`);
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ code: 'run_not_running' });
  });

  test('the openapi document lists the sync routes', async () => {
    const doc = (await as('bob').get('/v1/openapi.json').expect(200)).body as { paths: Record<string, Record<string, unknown>> };
    expect(Object.keys(doc.paths['/v1/tables/{id}/inflow/syncs'] ?? {}).sort()).toEqual(['get', 'post']);
    expect(Object.keys(doc.paths['/v1/inflow/syncs/{id}'] ?? {}).sort()).toEqual(['delete', 'patch']);
    expect(doc.paths['/v1/inflow/syncs/{id}/webhook-secret']?.post).toBeDefined();
    expect(doc.paths['/v1/inflow/syncs/{id}/run']?.post).toBeDefined();
    expect(doc.paths['/v1/inflow/syncs/{id}/runs']?.get).toBeDefined();
    expect(doc.paths['/v1/inflow/runs/{id}']?.get).toBeDefined();
    expect(doc.paths['/v1/inflow/runs/{id}/cancel']?.post).toBeDefined();
    // Track E Task 12
    expect(doc.paths['/v1/inflow/csv/upload-url']?.post).toBeDefined();
    expect(doc.paths['/v1/inflow/syncs/{id}/csv']?.post).toBeDefined();
  });
});

// Track H Task 1: the OAuth routes. `google_sheets` rows are inserted directly: `start` only checks the connector key
// against the provider, so these contracts do not depend on the connector itself (Task 2).
describe('[inflow] OAuth contracts', () => {
  let t: TestApp;
  let ws: string;
  let connId: string;
  beforeAll(async () => {
    t = await createTestApp({ env: { GOOGLE_CLIENT_ID: 'contract-client', GOOGLE_CLIENT_SECRET: 'contract-secret-abcdef' } });
    ws = (await makeWorkspace('alice', { bob: 'admin' })).id;
    connId = (await adminSql<{ id: string }>(`insert into public.inflow_connections (workspace_id, connector_key, name, config) values ($1, 'google_sheets', 'Contract', '{}') returning id`, [ws]))[0]!.id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('GET /v1/inflow/oauth/:provider/start answers OAuthStartDTO; a missing or foreign connection and an unknown provider answer ErrorEnvelope 404', async () => {
    const ok = await as('bob').get(`/v1/inflow/oauth/google/start?connectionId=${connId}`).expect(200);
    expect(() => OAuthStartDTOSchema.parse(ok.body)).not.toThrow();
    expect(new URL(ok.body.url).pathname).toBe('/v1/inflow/oauth/google/launch');
    const launch = await t.http.get(`${new URL(ok.body.url).pathname}${new URL(ok.body.url).search}`);
    expect(launch.status).toBe(302);
    expect(String(launch.headers.location)).toContain('response_type=code');
    for (const path of ['/v1/inflow/oauth/google/start', `/v1/inflow/oauth/nope/start?connectionId=${connId}`, '/v1/inflow/oauth/google/start?connectionId=not-a-uuid']) {
      const r = await as('bob').get(path);
      expect(r.status).toBe(404);
      expect(() => ErrorEnvelopeSchema.parse(r.body)).not.toThrow();
    }
    const unauth = await t.http.get(`/v1/inflow/oauth/google/start?connectionId=${connId}`);
    expect(unauth.status).toBe(401);
    expect(() => ErrorEnvelopeSchema.parse(unauth.body)).not.toThrow();
  });

  test('GET /v1/inflow/oauth/:provider/callback is public and never answers JSON: every failure is a 302 to the builder', async () => {
    for (const q of ['', '?code=x', '?state=garbage', '?code=x&state=garbage', '?error=access_denied']) {
      const r = await t.http.get(`/v1/inflow/oauth/google/callback${q}`);
      expect([r.status, String(r.headers.location)]).toEqual([302, expect.stringContaining('oauth=error&reason=invalid_state')]);
    }
    const unknown = await t.http.get('/v1/inflow/oauth/nope/callback?code=x&state=y');
    expect(unknown.status).toBe(302);
    expect(String(unknown.headers.location)).toContain('oauth=error');
  });

  test('the openapi document lists the two OAuth routes', async () => {
    const doc = (await as('bob').get('/v1/openapi.json').expect(200)).body as { paths: Record<string, Record<string, unknown>> };
    expect(doc.paths['/v1/inflow/oauth/{provider}/start']?.get).toBeDefined();
    expect(doc.paths['/v1/inflow/oauth/{provider}/callback']?.get).toBeDefined();
    expect(doc.paths['/v1/inflow/oauth/{provider}/launch']?.get).toBeDefined();
  });
});
