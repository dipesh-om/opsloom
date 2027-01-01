import { type InflowConnection, type InflowSync, type SignedUploadDTO, type SyncPreviewDTO, type TableDTO } from '@wb/types';
import { DbService } from '../../src/db/db.service';
import { TableCatalog } from '../../src/modules/tables/table-catalog';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace, setColumnLevel } from '../support/factories';
import { as } from '../support/http';
import { inflowRequests, makeConnection, makeSync } from '../support/inflow';
import { type Mocks, startMocks } from '../support/mocks';
import { InflowRegistry } from '../../src/modules/inflow/registry/registry';
import { uploadWithToken } from '../support/storage';

// Track E Task 14: dry-run preview and schema inference against the real RestConnector (mock Inflow API) and CSV reader.
describe('[inflow] preview', () => {
  jest.setTimeout(120_000);
  let t: TestApp;
  let mocks: Mocks;
  let ws: string;
  let table: TableDTO;
  let rest: InflowConnection;
  let csvConn: InflowConnection;
  const col: Record<string, string> = {};
  const REST = { path: '/items', recordPath: '$.data', pagination: { kind: 'page', param: 'page', sizeParam: 'size' }, pageSize: 100 };
  const MAPPING = () => [
    { source: '$.id', columnId: col.ext_id! },
    { source: '$.name', columnId: col.name! },
  ];
  const restSync = (over: Partial<InflowSync> = {}): Promise<InflowSync> =>
    makeSync(table.id, rest.id, { params: REST, mapping: MAPPING(), upsertKeyColumnId: col.ext_id!, ...over }, { by: 'bob' });
  const preview = (id: string, body: object = {}, user: 'bob' | 'carol' = 'bob') => as(user).post(`/v1/inflow/syncs/${id}/preview`).send(body);

  /** Everything a run or a write would touch; a preview leaves all of it alone. */
  const footprint = async (syncId: string): Promise<unknown> => ({
    runs: (await adminSql(`select count(*)::int n from inflow_runs where workspace_id = $1`, [ws]))[0],
    pages: (await adminSql(`select count(*)::int n from inflow_run_pages where workspace_id = $1`, [ws]))[0],
    usage: await adminSql(`select * from inflow_usage where workspace_id = $1`, [ws]),
    rows: (await adminSql(`select count(*)::int n from ${(await tableName())}`))[0],
    sync: (await adminSql(`select cursor_value, next_run_at from inflow_syncs where id = $1`, [syncId]))[0],
    jobs: (await adminSql(`select count(*)::int n from public.queue_outbox where queue = 'inflow_jobs'`))[0],
    events: (await adminSql(`select count(*)::int n from public.queue_outbox where queue = 'wb_events'`))[0],
    function_results: (await adminSql(`select count(*)::int n from function_results where workspace_id = $1`, [ws]))[0],
    notifications: (await adminSql(`select count(*)::int n from notifications where workspace_id = $1`, [ws]))[0],
  });
  const tableName = async (): Promise<string> => {
    const meta = await t.app.get(DbService).withWorker(ws, 'meta', (tx) => t.app.get(TableCatalog).load(tx, table.id, { workspaceId: ws }));
    return `${meta.schema}.${meta.physicalName}`;
  };

  beforeAll(async () => {
    mocks = await startMocks();
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
    table = await makeTable(ws, 'alice', 'preview_target', [
      colReq('text', { key: 'ext_id', label: 'Ext id', unique: true }),
      colReq('text', { key: 'name', label: 'Name' }),
      colReq('number', { key: 'amount', label: 'Amount' }),
      colReq('text', { key: 'note', label: 'Note' }),
    ]);
    for (const c of table.columns) col[c.key] = c.id;
    rest = await makeConnection(ws, { connectorKey: 'rest', name: 'Mock', config: { baseUrl: `${mocks.url}/inflow`, auth: 'api_key' } }, { by: 'bob', secret: 'inflow-secret-1234' });
    csvConn = await makeConnection(ws, { connectorKey: 'csv', name: 'CSV', config: {} }, { by: 'bob' });
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
    await mocks?.close();
  });
  beforeEach(async () => {
    await mocks.reset();
    await fetch(`${mocks.url}/inflow/_admin/reset?count=45`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    await adminSql(`delete from rate_buckets where workspace_id = $1`, [ws]);
  });

  test('REST preview returns 20 mapped rows, fetches one page and writes nothing', async () => {
    const s = await restSync();
    const before = await footprint(s.id);
    const r = await preview(s.id).expect(201);
    const body = r.body as SyncPreviewDTO;
    expect(body.rows).toHaveLength(20);
    expect(body.rows[0]).toMatchObject({ values: { ext_id: '1', name: 'item 1' }, errors: {}, skipped: false });
    expect(body.recordSchema?.properties).toMatchObject({ id: { 'x-wb-type': 'number' }, name: { 'x-wb-type': 'text' } });
    expect(await footprint(s.id)).toEqual(before);
    expect(await inflowRequests(mocks.url, '/inflow/items')).toHaveLength(1);
  });

  test('overrides.mapping previews an unsaved mapping; the saved sync is untouched', async () => {
    const s = await restSync();
    const r = await preview(s.id, { overrides: { mapping: [...MAPPING(), { source: '$.amount', columnId: col.amount! }] } }).expect(201);
    expect((r.body as SyncPreviewDTO).rows[2]!.values).toMatchObject({ ext_id: '3', amount: 3 });
    const saved = (await as('bob').get(`/v1/tables/${table.id}/inflow/syncs`).expect(200)).body as InflowSync[];
    expect(saved.find((x) => x.id === s.id)!.mapping).toHaveLength(2);
    // a filter override skips records without counting them as errors
    const f = await preview(s.id, { overrides: { filters: { '>': [{ var: 'id' }, 18] } } }).expect(201);
    const rows = (f.body as SyncPreviewDTO).rows;
    expect(rows.filter((x) => x.skipped)).toHaveLength(18);
  });

  test('a sample previews without any upstream request', async () => {
    const s = await restSync();
    const r = await preview(s.id, { sample: [{ id: 'k1', name: 'Zed' }, { id: 'k2' }] }).expect(201);
    expect((r.body as SyncPreviewDTO).rows.map((x) => x.values.ext_id)).toEqual(['k1', 'k2']);
    expect(await inflowRequests(mocks.url, '/inflow/items')).toHaveLength(0);
  });

  test('CSV preview from csvPath shows per-cell errors and reads only 20 rows', async () => {
    const s = await makeSync(table.id, csvConn.id, { stream: 'file', mapping: [{ source: '$["id"]', columnId: col.ext_id! }, { source: '$["amount"]', columnId: col.amount! }], upsertKeyColumnId: col.ext_id! }, { by: 'bob' });
    const lines = ['id,amount', ...Array.from({ length: 30 }, (_, i) => `r${i + 1},${i === 2 ? 'oops' : i + 1}`)];
    const content = lines.join('\n') + '\n';
    const signed = (await as('bob').post('/v1/inflow/csv/upload-url').send({ syncId: s.id, name: 'p.csv', size: Buffer.byteLength(content) }).expect(201)).body as SignedUploadDTO;
    await uploadWithToken(signed, content, 'text/csv');
    const before = await footprint(s.id);
    const r = await preview(s.id, { csvPath: signed.path }).expect(201);
    const rows = (r.body as SyncPreviewDTO).rows;
    expect(rows).toHaveLength(20);
    expect(rows[2]!.errors.amount).toBeTruthy();
    expect(rows[2]!.values.ext_id).toBe('r3');
    expect(rows[0]!.errors).toEqual({});
    expect(await footprint(s.id)).toEqual(before);
    // another sync's or workspace's path never reaches Storage
    const other = await preview(s.id, { csvPath: signed.path.replace(`/${s.id}/`, '/00000000-0000-4000-8000-000000000000/') });
    expect([other.status, other.body.code]).toEqual([422, 'bad_path']);
    // a CSV sync with neither a csvPath nor a sample has nothing to fetch
    expect((await preview(s.id)).status).toBe(422);
  });

  const makeFn = async (key: string): Promise<{ id: string; versionId: string }> => {
    const f = (await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key, name: key }).expect(201)).body as { id: string };
    const d = (await as('alice').post(`/v1/functions/${f.id}/draft`).expect(200)).body as { id: string };
    const obj = { type: 'object', 'x-wb-type': 'object', properties: {} };
    const out = { type: 'string', 'x-wb-type': 'text' };
    const sv = await as('alice').put(`/v1/function-versions/${d.id}`).send({ inputSchema: obj, outputSchema: out, code: '(i) => String(i.value).toUpperCase()', tests: [] });
    if (sv.status !== 200) throw new Error(JSON.stringify(sv.body));
    await adminSql(`update function_versions set status = 'published', published_at = now() where id = $1`, [d.id]);
    await adminSql(`update functions set published_version_id = $2 where id = $1`, [f.id, d.id]);
    return { id: f.id, versionId: d.id };
  };

  test('a Function transform previews through the sandbox and leaves no function_results row', async () => {
    const fn = await makeFn('dry_upper');
    const s = await restSync({ mapping: [{ source: '$.id', columnId: col.ext_id! }, { source: '$.name', columnId: col.name!, transform: { functionId: fn.id, versionId: fn.versionId, bindings: [] } }] });
    const before = await footprint(s.id);
    const r = await preview(s.id).expect(201);
    expect((r.body as SyncPreviewDTO).rows[0]!.values.name).toBe('ITEM 1');
    // an unsaved mapping with an unpinned transform runs too, and is checked like a save: a missing function is invalid_definition
    const o = await preview(s.id, { overrides: { mapping: [{ source: '$.name', columnId: col.name!, transform: { functionId: fn.id, versionId: null, bindings: [] } }] } }).expect(201);
    expect((o.body as SyncPreviewDTO).rows[1]!.values.name).toBe('ITEM 2');
    const missing = await preview(s.id, { overrides: { mapping: [{ source: '$.name', columnId: col.name!, transform: { functionId: '00000000-0000-4000-8000-000000000000', versionId: '00000000-0000-4000-8000-000000000001', bindings: [] } }] } });
    expect(missing.status).toBeGreaterThanOrEqual(400);
    expect(await footprint(s.id)).toEqual(before);
  });

  test('an override transform with bindings the saved mapping lacks is refused (no reading other tables through a preview)', async () => {
    const fn = await makeFn('dry_bound');
    const s = await restSync();
    const binding = { name: 'all', kind: 'query', table: 'preview_target', limit: 10 };
    const r = await preview(s.id, { overrides: { mapping: [{ source: '$.name', columnId: col.name!, transform: { functionId: fn.id, versionId: fn.versionId, bindings: [binding] } }] } });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('invalid_definition');
    expect(r.body.message).toMatch(/bindings are not allowed|binding|input/i);
  });

  test('an override transform must pin a published version of that very function', async () => {
    const fn = await makeFn('dry_ver');
    const other = await makeFn('dry_ver_other');
    const draft = (await as('alice').post(`/v1/functions/${fn.id}/draft`).expect(200)).body as { id: string };
    const s = await restSync();
    const over = (functionId: string, versionId: string) => preview(s.id, { overrides: { mapping: [{ source: '$.name', columnId: col.name!, transform: { functionId, versionId, bindings: [] } }] } });
    for (const r of [await over(fn.id, draft.id), await over(fn.id, other.versionId)]) {
      expect([r.status, r.body.code]).toEqual([422, 'invalid_definition']);
    }
    expect((await over(fn.id, fn.versionId)).status).toBe(201);
  });

  test('an oversize sample is cut to the response cap and flagged', async () => {
    const s = await restSync();
    const sample = Array.from({ length: 15 }, (_, i) => ({ id: `big${i}`, name: 'n'.repeat(60_000) }));
    const r = await preview(s.id, { sample }).expect(201);
    const body = r.body as SyncPreviewDTO;
    expect(body.truncated).toBe(true);
    expect(JSON.stringify(body).length).toBeLessThan(1024 * 1024);
    expect((body.rows[0]!.values.name as string).length).toBeLessThanOrEqual(4097);
  });

  test('the connection bucket is taken too: over its manifest rate limit a preview answers 429', async () => {
    const s = await restSync();
    const registry = t.app.get(InflowRegistry);
    const real = registry.get('rest');
    const spy = jest.spyOn(registry, 'get').mockImplementation((k: string) => (k === 'rest' ? { manifest: { ...real.manifest, rateLimit: { requestsPerMinute: 1 } }, fetchPage: real.fetchPage.bind(real), test: real.test.bind(real) } : real));
    try {
      await preview(s.id).expect(201);
      const r = await preview(s.id);
      expect([r.status, r.body.code]).toEqual([429, 'rate_limited']);
    } finally {
      spy.mockRestore();
    }
  });

  test('cross-workspace ids are 404 or bad_path: overrides.connectionId, and infer-schema csvPath of another workspace or connection', async () => {
    const otherWs = (await makeWorkspace('zed')).id;
    const foreign = await makeConnection(otherWs, { connectorKey: 'csv', name: 'Z', config: {} }, { by: 'zed' });
    const s = await restSync();
    const r = await preview(s.id, { sample: [{ id: 1 }], overrides: { connectionId: foreign.id } });
    expect([r.status, r.body.code]).toEqual([404, 'not_found']);
    const syncOfRest = await restSync();
    for (const csvPath of [`${otherWs}/${syncOfRest.id}/x.csv`, `${ws}/${syncOfRest.id}/x.csv`, `${ws}/00000000-0000-4000-8000-000000000000/x.csv`]) {
      const i = await as('bob').post('/v1/inflow/infer-schema').send({ connectionId: csvConn.id, csvPath });
      expect([i.status, i.body.code]).toEqual([422, 'bad_path']);
    }
    expect((await as('bob').post('/v1/inflow/infer-schema').send({ connectionId: foreign.id, sample: [] })).status).toBe(404);
  });

  test('hidden columns for the caller are stripped from preview rows, errors, source and schema', async () => {
    const s = await restSync({ mapping: [...MAPPING(), { source: '$.secret_note', columnId: col.note! }, { source: '$.amount', columnId: col.amount! }] });
    await setColumnLevel(ws, table.id, 'note', 'admin', 'hidden');
    const r = await preview(s.id, { sample: [{ id: 'k1', name: 'N', amount: 'bad', secret_note: 'classified' }] }).expect(201);
    expect(JSON.stringify(r.body)).not.toContain('classified');
    const row = (r.body as SyncPreviewDTO).rows[0]!;
    expect(Object.keys(row.values)).not.toContain('note');
    expect(Object.keys(row.errors)).toEqual(['amount']);
    expect((r.body as SyncPreviewDTO).recordSchema?.properties).not.toHaveProperty('secret_note');
    // a caller with hidden columns may not override the mapping: [] must not switch the redaction off, nor a remap unredact
    for (const mapping of [[], [{ source: '$.secret_note', columnId: col.name! }]]) {
      const refused = await preview(s.id, { sample: [{ id: 'k1', secret_note: 'classified' }], overrides: { mapping } });
      expect([refused.status, refused.body.code]).toEqual([403, 'forbidden']);
      expect(JSON.stringify(refused.body)).not.toContain('classified');
    }
    // filters are an oracle too (a row's `skipped` would depend on a hidden value); stream/params/mode stay allowed
    const f = await preview(s.id, { sample: [{ id: 'k1', secret_note: 'classified' }], overrides: { filters: { '==': [{ var: 'secret_note' }, 'classified'] } } });
    expect([f.status, f.body.code]).toEqual([403, 'forbidden']);
    await preview(s.id, { sample: [{ id: 'k1' }], overrides: { mode: 'full', params: REST } }).expect(201);
    // the owner still sees it
    const owner = await as('alice').post(`/v1/inflow/syncs/${s.id}/preview`).send({ sample: [{ id: 'k1', secret_note: 'classified' }] }).expect(201);
    expect((owner.body as SyncPreviewDTO).rows[0]!.values.note).toBe('classified');
  });

  test('a caller without manage_inflow is 403; previews are metered per workspace (429 rate_limited)', async () => {
    const s = await restSync();
    expect((await preview(s.id, {}, 'carol')).status).toBe(403);
    let last = 201;
    for (let i = 0; i < 45 && last === 201; i++) last = (await preview(s.id)).status;
    expect(last).toBe(429);
  });

  test('an upstream failure never echoes the secret', async () => {
    const c = await makeConnection(ws, { connectorKey: 'rest', name: 'Bad', config: { baseUrl: `${mocks.url}/inflow`, auth: 'api_key', queryParam: 'api_key' } }, { by: 'bob', secret: 'wrong-secret-xyz-9' });
    const s = await restSync({ connectionId: c.id, params: { path: '/auth', recordPath: '$', pagination: { kind: 'none' } } });
    const r = await preview(s.id);
    expect(r.status).toBe(422);
    expect(JSON.stringify(r.body)).not.toContain('wrong-secret-xyz-9');
    expect(r.body.message).toBe('The source answered HTTP 401.'); // the status class only, never a body snippet
  });

  test('a non-fetch error from the connector is generic and not echoed', async () => {
    const s = await restSync();
    const registry = t.app.get(InflowRegistry);
    const real = registry.get('rest');
    const spy = jest.spyOn(registry, 'get').mockReturnValue({ manifest: real.manifest, test: real.test.bind(real), fetchPage: async () => { throw new Error('ECONNRESET to 10.0.0.7 with token leak-me-123'); } } as never);
    try {
      const r = await preview(s.id);
      expect(JSON.stringify(r.body)).not.toMatch(/10\.0\.0\.7|leak-me-123/);
      expect([r.body.code, r.body.message]).toEqual(['not_ready', 'The source request failed.']);
    } finally {
      spy.mockRestore();
    }
  });

  test('POST /infer-schema reads the first page of a stream, or a sample', async () => {
    const r = await as('bob').post('/v1/inflow/infer-schema').send({ connectionId: rest.id, stream: 'endpoint', params: REST }).expect(201);
    expect(r.body.properties).toMatchObject({ id: { 'x-wb-type': 'number' }, updated_at: { 'x-wb-type': 'datetime' } });
    expect(await inflowRequests(mocks.url, '/inflow/items')).toHaveLength(1);
    const s = await as('bob').post('/v1/inflow/infer-schema').send({ connectionId: csvConn.id, sample: [{ a: '1' }, { a: 2 }] }).expect(201);
    expect(s.body.properties.a['x-wb-type']).toBe('number');
    expect((await as('carol').post('/v1/inflow/infer-schema').send({ connectionId: rest.id, sample: [] })).status).toBe(403);
    expect((await as('bob').post('/v1/inflow/infer-schema').send({ connectionId: rest.id })).status).toBe(422);
  });
});
