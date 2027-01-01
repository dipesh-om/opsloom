import { type InflowConnection, type InflowSync, type InflowSyncInput, type TableDTO, type TableMeta } from '@wb/types';
import { DbService } from '../../src/db/db.service';
import { DEFAULT_INFLOW_LIMITS, InflowLimits } from '../../src/modules/inflow/runtime/http';
import { JOBS_CONFIG, type JobsConfig } from '../../src/modules/jobs/jobs.config';
import { TableCatalog } from '../../src/modules/tables/table-catalog';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { getRun, inflowRequests, makeConnection, makeSync, runInflowToCompletion } from '../support/inflow';
import { type Mocks, startMocks } from '../support/mocks';

// Track E Task 10: the real RestConnector (registered by InflowModule, nothing stubbed) pulling the mock Inflow API.
describe('[inflow] REST connector', () => {
  jest.setTimeout(120_000);
  const SECRET = 'inflow-secret-1234'; // what scripts/mocks/routes/inflow.mjs accepts
  let t: TestApp;
  let mocks: Mocks;
  let base: string;
  let ws: string;
  let table: TableDTO;
  let meta: TableMeta;
  let maxAttempts: number;
  const col: Record<string, string> = {};

  const admin = (path: string, body?: unknown): Promise<Response> =>
    fetch(`${mocks.url}/inflow/_admin/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });

  const PAGINATION = {
    page: { kind: 'page', param: 'page', sizeParam: 'size' },
    offset: { kind: 'offset', param: 'offset', sizeParam: 'limit' },
    cursor: { kind: 'cursor', param: 'cursor', sizeParam: 'size', cursorPath: '$.next' },
    link_header: { kind: 'link_header', sizeParam: 'size' },
  } as const;
  const PATH = { page: '/items', offset: '/offset', cursor: '/cursor', link_header: '/link' } as const;

  const connect = (config: Record<string, unknown>, secret?: string): Promise<InflowConnection> =>
    makeConnection(ws, { connectorKey: 'rest', name: `Mock ${Math.random().toString(36).slice(2, 8)}`, config: { baseUrl: `${base}`, ...config } }, { by: 'bob', ...(secret === undefined ? {} : { secret }) });
  let conn: InflowConnection;

  const restSync = (params: Record<string, unknown>, over: Partial<InflowSyncInput> = {}, c: InflowConnection = conn): Promise<InflowSync> =>
    makeSync(
      table.id,
      c.id,
      {
        params: { recordPath: '$.data', ...params },
        mapping: [
          { source: '$.id', columnId: col.ext_id! },
          { source: '$.name', columnId: col.name! },
          { source: '$.amount', columnId: col.amount! },
        ],
        upsertKeyColumnId: col.ext_id!,
        ...over,
      },
      { by: 'bob' },
    );
  // The run limits InflowHttp reads on every request (the same object): 500 ms makes the timeout case below quick, so a case that moves a lot of bytes lifts it for itself.
  const SHORT_TIMEOUT_MS = 500;
  const limits = { ...DEFAULT_INFLOW_LIMITS, timeoutMs: SHORT_TIMEOUT_MS };
  const runOnce = async (s: InflowSync) => {
    const started = await as('bob').post(`/v1/inflow/syncs/${s.id}/run`).expect(201);
    return runInflowToCompletion((started.body as { id: string }).id, { ignoreDelay: true });
  };
  const tableRows = async (): Promise<number> => Number((await adminSql(`select count(*) n from ${meta.schema}.${meta.physicalName}`))[0]!.n);

  beforeAll(async () => {
    mocks = await startMocks();
    base = `${mocks.url}/inflow`;
    t = await createTestApp({ providers: [{ provide: InflowLimits, useValue: limits }] });
    maxAttempts = (t.app.get(JOBS_CONFIG) as JobsConfig).maxAttempts;
    ws = (await makeWorkspace('alice', { bob: 'admin' })).id;
    table = await makeTable(ws, 'alice', 'rest_target', [
      colReq('text', { key: 'ext_id', label: 'Ext id', unique: true }),
      colReq('text', { key: 'name', label: 'Name' }),
      colReq('number', { key: 'amount', label: 'Amount' }),
    ]);
    for (const c of table.columns) col[c.key] = c.id;
    meta = await t.app.get(DbService).withWorker(ws, 'meta', (tx) => t.app.get(TableCatalog).load(tx, table.id, { workspaceId: ws }));
    conn = await connect({ auth: 'none' });
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
    await mocks?.close();
  });
  beforeEach(async () => {
    await mocks.reset();
    await admin('reset?count=45'); // RowWriter costs ~75 ms a row: only the pagination cases below run on the full 250
    await adminSql(`delete from public.queue_outbox where queue = 'inflow_jobs'`);
    await adminSql(`delete from public.dead_letters where queue = 'inflow_dlq'`);
    await adminSql(`delete from public.queue_outbox where queue = 'wb_events'`);
    await adminSql(`delete from public.inflow_syncs where workspace_id = $1`, [ws]);
    await adminSql(`delete from ${meta.schema}.${meta.physicalName}`);
    await adminSql(`delete from inflow_usage where workspace_id = $1`, [ws]);
    await adminSql(`delete from rate_buckets where workspace_id = $1`, [ws]);
    await adminSql(`update workspace_quotas set rows_per_day = 100000, runs_per_hour = 120 where workspace_id = $1`, [ws]);
  });

  // offset pagination ends on an empty page (one more request); the others know the last page from the response
  test.each([['page', 3], ['offset', 4], ['cursor', 3], ['link_header', 3]] as const)('%s pagination pulls all 250 mock items', async (kind, pages) => {
    await admin('reset');
    const run = await runOnce(await restSync({ path: PATH[kind], pagination: PAGINATION[kind] }));
    expect(run).toMatchObject({ status: 'succeeded', rowsInserted: 250, pages });
    expect(await tableRows()).toBe(250);
    expect(await inflowRequests(mocks.url, `/inflow${PATH[kind]}`)).toHaveLength(pages);
  });

  test('cursor pagination: the second request carries the upstream cursor of the first page', async () => {
    await admin('reset');
    await runOnce(await restSync({ path: '/cursor', pagination: PAGINATION.cursor, pageSize: 100 }));
    expect((await inflowRequests(mocks.url, '/inflow/cursor')).map((q) => [q.cursor ?? null, q.size])).toEqual([[null, '100'], ['c100', '100'], ['c200', '100']]);
  });

  test('api_key_query with link_header pagination: the key is never stored in a cursor and the run still completes', async () => {
    await admin('reset?count=45');
    const c = await connect({ auth: 'api_key', queryParam: 'api_key' }, SECRET);
    // the mock builds its Link from the request query, so it echoes the key InflowHttp put there, like a careless upstream
    const run = await runOnce(await restSync({ path: '/link', pagination: PAGINATION.link_header, pageSize: 20 }, {}, c));
    expect(run).toMatchObject({ status: 'succeeded', rowsInserted: 45, pages: 3 });
    const cursors = JSON.stringify(await adminSql(`select cursor from inflow_run_pages where run_id = $1`, [run.id]));
    expect(cursors).toContain('/link?size=20&page=2');
    expect(cursors).not.toContain(SECRET);
    const reqs = (await mocks.requests('/inflow/link')) as { query: Record<string, string> }[];
    expect(reqs.every((r) => r.query.api_key === SECRET)).toBe(true); // InflowHttp re-adds it on every request
  });

  test('none pagination: single call', async () => {
    const run = await runOnce(await restSync({ path: '/single', pagination: { kind: 'none' } }));
    expect(run).toMatchObject({ status: 'succeeded', rowsInserted: 45, pages: 1 });
    expect(await inflowRequests(mocks.url, '/inflow/single')).toHaveLength(1);
  });

  test('the stream default pagination (none) applies when the sync names no pagination: page 0 reads params.pagination ?? stream.pagination', async () => {
    const run = await runOnce(await restSync({ path: '/single' }));
    expect(run).toMatchObject({ status: 'succeeded', pages: 1, rowsInserted: 45 });
  });

  describe('auth reaches /inflow/auth', () => {
    const cases: [string, Record<string, unknown>][] = [
      ['api_key', { auth: 'api_key' }],
      ['api_key_query', { auth: 'api_key', queryParam: 'api_key' }],
      ['bearer', { auth: 'bearer' }],
      ['basic', { auth: 'basic', username: 'inflow' }],
      ['oauth2_client_credentials', { auth: 'oauth2_client_credentials', clientId: 'inflow-client' }],
    ];
    test.each(cases)('%s', async (name, config) => {
      const c = await connect(name === 'oauth2_client_credentials' ? { ...config, tokenUrl: `${mocks.url}/inflow/token` } : config, SECRET);
      const run = await runOnce(await restSync({ path: '/auth', pagination: { kind: 'none' } }, {}, c));
      expect(run).toMatchObject({ status: 'succeeded', rowsInserted: 1 });
      const [req] = (await mocks.requests('/inflow/auth')) as { headers: Record<string, string>; query: Record<string, string> }[];
      if (name === 'api_key') expect(req!.headers['x-api-key']).toBe(SECRET);
      if (name === 'api_key_query') expect(req!.query.api_key).toBe(SECRET);
      if (name === 'bearer') expect(req!.headers.authorization).toBe(`Bearer ${SECRET}`);
      if (name === 'basic') expect(req!.headers.authorization).toBe(`Basic ${Buffer.from(`inflow:${SECRET}`).toString('base64')}`);
      if (name === 'oauth2_client_credentials') {
        expect(req!.headers.authorization).toMatch(/^Bearer tok-1-/); // the token, once (never applied twice, not the secret)
        expect(await inflowRequests(mocks.url, '/inflow/token')).toHaveLength(1);
      }
    });

    test('oauth2_client_credentials: one token exchange serves every page of the run', async () => {
      const c = await connect({ auth: 'oauth2_client_credentials', tokenUrl: `${mocks.url}/inflow/token`, clientId: 'inflow-client' }, SECRET);
      // /auth is not paged: use the paged list, which ignores credentials, only to count the token requests of a 3-page run
      const run = await runOnce(await restSync({ path: '/items', pagination: PAGINATION.page, pageSize: 20 }, {}, c));
      expect(run).toMatchObject({ status: 'succeeded', pages: 3 });
      expect(await inflowRequests(mocks.url, '/inflow/token')).toHaveLength(1);
      const reqs = (await mocks.requests('/inflow/items')) as { headers: Record<string, string> }[];
      expect(new Set(reqs.map((r) => r.headers.authorization)).size).toBe(1);
    });

    test('a wrong client secret fails the run without echoing it', async () => {
      const c = await connect({ auth: 'oauth2_client_credentials', tokenUrl: `${mocks.url}/inflow/token`, clientId: 'inflow-client' }, 'wrong-client-secret-1');
      const run = await runOnce(await restSync({ path: '/auth', pagination: { kind: 'none' } }, {}, c));
      expect(run.status).toBe('failed');
      expect(JSON.stringify(run)).not.toContain('wrong-client-secret-1');
      expect(run.error).toContain('401');
    });
  });

  test('cursor template {{cursor}} is rendered into the query for incremental runs', async () => {
    const s = await restSync({ path: '/items', pagination: PAGINATION.page, pageSize: 20, query: { since: '{{cursor}}' } }, { mode: 'incremental', cursorField: 'updated_at' });
    const first = await runOnce(s);
    expect(first).toMatchObject({ status: 'succeeded', rowsInserted: 45 });
    expect((await inflowRequests(mocks.url, '/inflow/items')).every((q) => q.since === undefined)).toBe(true); // no cursor yet: parameter omitted
    const cursor = '2026-09-01T00:44:00Z'; // item 45
    expect((await adminSql(`select cursor_value from inflow_syncs where id = $1`, [s.id]))[0]).toMatchObject({ cursor_value: cursor });

    await admin('items', { count: 5 });
    await mocks.reset();
    const second = await runOnce(s);
    expect(second).toMatchObject({ status: 'succeeded', rowsInserted: 5 });
    const last = (await (await fetch(`${mocks.url}/inflow/_admin/lastQuery?path=/inflow/items`)).json()) as { query: Record<string, string> };
    expect(last.query).toMatchObject({ since: cursor, page: '1' });
    expect(await tableRows()).toBe(50);
  });

  test('a record that violates its column type fails alone (?bad=n): the run is partial', async () => {
    const run = await runOnce(await restSync({ path: '/items', pagination: PAGINATION.page, query: { bad: '7' } }));
    expect(run).toMatchObject({ status: 'partial', rowsInserted: 44, rowsFailed: 1 });
  });

  test('a 429 with Retry-After is retried, then the run succeeds', async () => {
    const run = await runOnce(await restSync({ path: '/flaky', pagination: PAGINATION.page, pageSize: 20, query: { key: 'rest-1' } }));
    expect(run).toMatchObject({ status: 'succeeded', rowsInserted: 45 });
    expect((await inflowRequests(mocks.url, '/inflow/flaky')).map((q) => q.page)).toEqual(['1', '1', '2', '3']);
  });

  test('upstream error bodies echoing the secret are scrubbed', async () => {
    const c = await connect({ auth: 'api_key' }, 'wrong-key-9876');
    const run = await runOnce(await restSync({ path: '/auth', pagination: { kind: 'none' } }, {}, c));
    expect(run.status).toBe('failed');
    const echoed = ((await mocks.requests('/inflow/auth')) as { headers: Record<string, string> }[])[0]!.headers['x-api-key'];
    expect(echoed).toBe('wrong-key-9876'); // the upstream did receive it and echoes it back in its 401 body
    const txt = JSON.stringify([await getRun(run.id), await adminSql(`select * from inflow_run_errors where run_id = $1`, [run.id]), await adminSql(`select message from public.dead_letters where queue = 'inflow_dlq'`)]);
    expect(txt).not.toContain('wrong-key-9876');
    expect(txt).toContain('•••');
    // the test-connection message is scrubbed the same way
    const tested = await as('bob').post(`/v1/inflow/connections/${c.id}/test`).expect(201);
    expect(tested.body).toMatchObject({ ok: false, status: 401 });
    expect(JSON.stringify(tested.body)).not.toContain('wrong-key-9876');
    expect(tested.body.message).toContain('•••');
  });

  test('the query api key is scrubbed from a failed run too', async () => {
    const c = await connect({ auth: 'api_key', queryParam: 'api_key' }, 'wrong-query-key-55');
    const run = await runOnce(await restSync({ path: '/auth', pagination: { kind: 'none' } }, {}, c));
    expect(run.status).toBe('failed');
    expect(JSON.stringify(await getRun(run.id))).not.toContain('wrong-query-key-55');
  });

  test('test connection calls the base URL root with the credentials: ok with the right key, a scrubbed 401 result otherwise', async () => {
    const good = await connect({ auth: 'api_key' }, SECRET);
    const ok = await as('bob').post(`/v1/inflow/connections/${good.id}/test`).expect(201);
    expect(ok.body).toMatchObject({ ok: true, status: 200 });
    expect(((await mocks.requests('/inflow/')) as { headers: Record<string, string> }[])[0]!.headers['x-api-key']).toBe(SECRET);
    const bad = await connect({ auth: 'api_key' }, 'nope-key-000');
    expect((await as('bob').post(`/v1/inflow/connections/${bad.id}/test`).expect(201)).body).toMatchObject({ ok: false, status: 401 });
  });

  test('response over 5 MB fails the run with response_too_large', async () => {
    // The ~6 MB body has to arrive inside the request deadline for the size limit (not the clock) to be what stops it: with 500 ms a loaded runner timed
    // out first, which is retryable by design, so a second request was made and "not retried" failed. The deadline is lifted for this case only.
    limits.timeoutMs = 30_000; // the transport clamps to 30 s
    try {
      const run = await runOnce(await restSync({ path: '/big', pagination: { kind: 'none' } }));
      expect(run.status).toBe('failed');
      expect(run.error).toContain('response_too_large');
      expect(await inflowRequests(mocks.url, '/inflow/big')).toHaveLength(1); // not retried
    } finally {
      limits.timeoutMs = SHORT_TIMEOUT_MS;
    }
  });

  test('timeout (limits overridden to 500 ms, /slow?ms=2000) is retryable then dead', async () => {
    const run = await runOnce(await restSync({ path: '/slow', query: { ms: '2000' }, pagination: { kind: 'none' } }));
    expect(run.status).toBe('failed');
    expect(run.error).toMatch(/dead_letter/);
    expect(await inflowRequests(mocks.url, '/inflow/slow')).toHaveLength(maxAttempts);
    expect(await adminSql(`select 1 from public.dead_letters where queue = 'inflow_dlq' and message->'message'->'payload'->>'runId' = $1`, [run.id])).toHaveLength(1);
  });

  test('a first-hop 302 to a metadata IP is refused (blocked, not retried, the target is never contacted)', async () => {
    const run = await runOnce(await restSync({ path: '/redirect-private', pagination: { kind: 'none' } }));
    expect(run.status).toBe('failed');
    expect(run.error).toMatch(/blocked/i);
    expect(await inflowRequests(mocks.url, '/inflow/redirect-private')).toHaveLength(1); // not retried
  });

  test('POST method with a JSON body', async () => {
    const run = await runOnce(await restSync({ path: '/search', method: 'POST', body: { q: 'x-{{cursor}}' }, pagination: { kind: 'none' } }));
    expect(run).toMatchObject({ status: 'succeeded', rowsInserted: 1 });
    const [req] = (await mocks.requests('/inflow/search')) as { method: string; body: unknown; headers: Record<string, string> }[];
    expect(req).toMatchObject({ method: 'POST', body: { q: 'x-' }, headers: { 'content-type': 'application/json' } });
    expect(JSON.stringify(await adminSql(`select * from ${meta.schema}.${meta.physicalName}`))).toContain('q=x-');
  });

  test('always500 is retried maxAttempts times and dies', async () => {
    const run = await runOnce(await restSync({ path: '/always500', pagination: { kind: 'none' } }));
    expect(run.status).toBe('failed');
    expect(await inflowRequests(mocks.url, '/inflow/always500')).toHaveLength(maxAttempts);
  });
});
