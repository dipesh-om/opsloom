import { type InflowConnection, type InflowSync, type TableDTO, type TableMeta } from '@wb/types';
import { InflowRegistry } from '../../src/modules/inflow/registry/registry';
import { GOOGLE_SHEETS_MANIFEST } from '../../src/modules/inflow/registry/manifests';
import { DbService } from '../../src/db/db.service';
import { TableCatalog } from '../../src/modules/tables/table-catalog';
import { DEFAULT_INFLOW_LIMITS, InflowLimits } from '../../src/modules/inflow/runtime/http';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { makeConnection, makeSync, runInflowToCompletion } from '../support/inflow';
import { type Mocks, startMocks } from '../support/mocks';
import { deleteSecrets, readSecret, rewriteSecret } from '../support/secrets';

// Track H Task 2: the Google Sheets connector end to end against scripts/mocks/routes/{oauth,google-sheets}.mjs.
describe('[inflow] Google Sheets sync', () => {
  jest.setTimeout(600_000);
  let t: TestApp;
  let mocks: Mocks;
  let ws: string;
  let table: TableDTO;
  let meta: TableMeta;
  let conn: InflowConnection;
  const col: Record<string, string> = {};
  const oauthBase = (): string => `${mocks.url}/oauth/google`;
  const sheetsBase = (): string => `${mocks.url}/google-sheets`;
  const oauthAdmin = (path: string, method = 'POST'): Promise<Response> => fetch(`${oauthBase()}/_admin/${path}`, { method });
  const sheetsAdmin = (path: string, body?: unknown): Promise<Response> =>
    fetch(`${sheetsBase()}/_admin/${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const refreshCalls = async (): Promise<number> => ((await (await oauthAdmin('stats', 'GET')).json()) as { refreshCalls: number }).refreshCalls;
  const pc = (key: string): string => meta.columnsByKey.get(key)!.physicalName;
  const tableRows = async (): Promise<number> => Number((await adminSql(`select count(*) n from ${meta.schema}.${meta.physicalName}`))[0]!.n);

  /** The consent flow as a browser runs it: start, launch (cookie), mock authorize (302), callback. */
  const connect = async (id: string): Promise<void> => {
    const started = await as('bob').get(`/v1/inflow/oauth/google/start?connectionId=${id}`).expect(200);
    const launchUrl = new URL((started.body as { url: string }).url);
    const launch = await t.http.get(`${launchUrl.pathname}${launchUrl.search}`); // the browser's top-level hop: sets the cookie, redirects to the provider
    const cookie = ((launch.headers['set-cookie'] ?? []) as unknown as string[]).find((c) => c.startsWith('wb_oauth_google='))!.split(';')[0]!;
    const hop = await fetch(launch.headers.location as string, { redirect: 'manual' });
    const target = new URL(hop.headers.get('location') as string);
    const cb = await t.http.get(`${target.pathname}${target.search}`).set('Cookie', cookie);
    expect(cb.headers.location).toContain('oauth=connected');
  };
  const expireToken = async (id: string): Promise<void> => {
    const name = `inflow:${ws}:oauth:${id}`;
    const tok = JSON.parse((await readSecret(name))!) as Record<string, string>;
    await rewriteSecret(name, JSON.stringify({ ...tok, expires_at: new Date(Date.now() - 10_000).toISOString() }));
  };
  const newConnection = async (config: Record<string, unknown> = { spreadsheetId: 'vendors-sheet' }): Promise<InflowConnection> =>
    makeConnection(ws, { connectorKey: 'google_sheets', name: `Sheets ${Math.random().toString(36).slice(2, 8)}`, config }, { by: 'bob' });
  const vendorsSync = (c: InflowConnection, params: Record<string, unknown> = { range: 'Vendors!A:E' }): Promise<InflowSync> =>
    makeSync(
      table.id, c.id,
      {
        stream: 'rows', params,
        mapping: [{ source: '$.vendor_id', columnId: col.ext_id! }, { source: '$.name', columnId: col.name! }, { source: '$.city', columnId: col.city! }],
        upsertKeyColumnId: col.ext_id!,
      },
      { by: 'bob' },
    );
  const runOnce = async (s: InflowSync) => {
    await adminSql(`delete from public.inflow_runs where sync_id = $1 and status in ('queued','running','paused')`, [s.id]);
    const started = await as('bob').post(`/v1/inflow/syncs/${s.id}/run`).expect(201);
    return runInflowToCompletion((started.body as { id: string }).id, { ignoreDelay: true });
  };

  beforeAll(async () => {
    mocks = await startMocks();
    t = await createTestApp({
      env: { GOOGLE_OAUTH_BASE: oauthBase(), GOOGLE_API_BASE: sheetsBase(), GOOGLE_CLIENT_ID: 'test-google-client', GOOGLE_CLIENT_SECRET: 'test-google-secret-abcdef' },
      providers: [{ provide: InflowLimits, useValue: { ...DEFAULT_INFLOW_LIMITS, timeoutMs: 10_000 } }],
    });
    ws = (await makeWorkspace('alice', { bob: 'admin' })).id;
    table = await makeTable(ws, 'alice', 'sheets_target', [
      colReq('text', { key: 'ext_id', label: 'Ext id', unique: true }),
      colReq('text', { key: 'name', label: 'Name' }),
      colReq('text', { key: 'city', label: 'City' }),
    ]);
    for (const c of table.columns) col[c.key] = c.id;
    meta = await t.app.get(DbService).withWorker(ws, 'meta', (tx) => t.app.get(TableCatalog).load(tx, table.id, { workspaceId: ws }));
  });
  afterAll(async () => {
    await deleteSecrets(`inflow:${ws}:%`);
    await dropCreatedWorkspaces();
    await t?.close();
    await mocks?.close();
  });
  beforeEach(async () => {
    await oauthAdmin('reset');
    await sheetsAdmin('reset', {});
    await mocks.reset();
    await adminSql(`delete from public.queue_outbox where queue = 'inflow_jobs'`);
    await adminSql(`delete from public.dead_letters where queue = 'inflow_dlq'`);
    await adminSql(`delete from public.queue_outbox where queue = 'wb_events'`);
    await adminSql(`delete from ${meta.schema}.${meta.physicalName}`);
    conn = await newConnection();
    await connect(conn.id);
  });

  test('sheets: OAuth connection + rows stream syncs 2,345 rows into the table, upsert by a unique column', async () => {
    const sync = await vendorsSync(conn);
    const run = await runOnce(sync);
    expect(run).toMatchObject({ status: 'succeeded', pages: 3, rowsInserted: 2345, rowsFailed: 0 });
    expect(await tableRows()).toBe(2345);
    const sample = await adminSql<{ name: string; city: string }>(`select ${pc('name')} as name, ${pc('city')} as city from ${meta.schema}.${meta.physicalName} where ${pc('ext_id')} = 'V0008'`);
    expect(sample).toEqual([{ name: 'Vendor 8', city: 'City 8' }]);
    // the first 300 rows again (a smaller range keeps the test short) update nothing and insert nothing
    const again = await runOnce(await vendorsSync(conn, { range: 'Vendors!A1:E301' }));
    expect(again).toMatchObject({ status: 'succeeded', pages: 1, rowsInserted: 0, rowsUnchanged: 300 });
    expect(await tableRows()).toBe(2345);
    // every Sheets call carried the connection's access token; the header row was read once per run's first page
    const reqs = ((await mocks.requests()) as { path: string; headers: Record<string, string> }[]).filter((r) => r.path.startsWith('/google-sheets/v4/'));
    expect(reqs.length).toBe(5 + 2); // run 1: header, grid row count, 3 blocks; run 2 has an explicit end row, so no row count: header + 1 block
    expect(new Set(reqs.map((r) => r.headers.authorization)).size).toBe(1);
  });

  test('sheets: a changed sheet is picked up; blank and duplicate headers arrive as column_n and name_2', async () => {
    await sheetsAdmin('sheet', { name: 'Vendors', values: [['vendor_id', '', 'vendor_id'], ['a1', 'x'], ['a2', 'y', 'z'], [], ['a3']] });
    const run = await runOnce(await vendorsSync(conn, { range: 'Vendors!A:C' }));
    expect(run).toMatchObject({ status: 'succeeded', rowsInserted: 3, pages: 1 });
    expect((await adminSql<{ ext_id: string }>(`select ${pc('ext_id')} as ext_id from ${meta.schema}.${meta.physicalName} order by 1`)).map((r) => r.ext_id)).toEqual(['a1', 'a2', 'a3']);
  });

  test('sheets: a blank row at the end of the first 1000-row block does not end the sync (the values API trims it)', async () => {
    const values: string[][] = [['vendor_id', 'name', 'city']];
    for (let i = 1; i <= 1500; i++) values.push(i === 1000 ? [] : [`B${i}`, `n${i}`, 'c']); // sheet row 1001 is blank
    await sheetsAdmin('sheet', { name: 'Vendors', values, rowCount: 1501 });
    const run = await runOnce(await vendorsSync(conn, { range: 'Vendors!A:C' }));
    expect(run).toMatchObject({ status: 'succeeded', pages: 2, rowsInserted: 1499, rowsFailed: 0 });
    expect(await tableRows()).toBe(1499);
  });

  test('sheets: expired access token is refreshed transparently mid-run', async () => {
    await sheetsAdmin('sheet', { name: 'Vendors', values: [['vendor_id', 'name', 'city'], ...Array.from({ length: 1001 }, (_, i) => [`R${i}`, `n${i}`, 'c'])] });
    await expireToken(conn.id);
    expect(await refreshCalls()).toBe(0);
    const run = await runOnce(await vendorsSync(conn, { range: 'Vendors!A:C' }));
    expect(run).toMatchObject({ status: 'succeeded', pages: 2, rowsInserted: 1001 });
    expect(await refreshCalls()).toBe(1); // once for the whole run, not once per page
    expect(((await (await sheetsAdmin('stats')).json()) as { unauthorized: number }).unauthorized).toBe(0);
  });

  test('sheets: a sheet name with a space or quote is encoded and found', async () => {
    await sheetsAdmin('sheet', { name: "Tom's Vendors", values: [['vendor_id', 'name'], ['q1', 'Quoted']] });
    const run = await runOnce(await vendorsSync(conn, { range: "Tom's Vendors!A:B" }));
    expect(run).toMatchObject({ status: 'succeeded', rowsInserted: 1 });
  });

  test('sheets: an unknown sheet fails the run without retries and names the status', async () => {
    const run = await runOnce(await vendorsSync(conn, { range: 'Missing!A:B' }));
    expect(run).toMatchObject({ status: 'failed', error: expect.stringContaining('400') });
    expect(run.error).not.toMatch(/at-google|rt-google/);
  });

  test('sheets: test connection returns the sheet title', async () => {
    const res = await as('bob').post(`/v1/inflow/connections/${conn.id}/test`).expect(201);
    expect(res.body).toMatchObject({ ok: true, status: 200, message: expect.stringContaining('Vendor master') });
  });

  test('sheets: test connection on an unconnected connection reports the failure, not a 500', async () => {
    const other = await newConnection();
    const res = await as('bob').post(`/v1/inflow/connections/${other.id}/test`).expect(201);
    expect(res.body).toMatchObject({ ok: false });
  });

  test('sheets: a sheet URL is accepted in the config; forbidden fields and other hosts are invalid_config naming the field', async () => {
    const url = await newConnection({ spreadsheetId: 'https://docs.google.com/spreadsheets/d/vendors-sheet/edit#gid=0' });
    expect(url.config).toEqual({ spreadsheetId: 'https://docs.google.com/spreadsheets/d/vendors-sheet/edit#gid=0' });
    await connect(url.id);
    expect(await runOnce(await vendorsSync(url, { range: 'Vendors!A1:E3' }))).toMatchObject({ status: 'succeeded', rowsInserted: 2 });
    const post = (config: Record<string, unknown>) => as('bob').post(`/v1/workspaces/${ws}/inflow/connections`).send({ connectorKey: 'google_sheets', name: 'bad', config });
    const extra = await post({ spreadsheetId: 'abc123', tokenUrl: 'http://169.254.169.254/' });
    expect(extra.status).toBe(422);
    expect(extra.body).toMatchObject({ code: 'invalid_config', details: { issues: expect.arrayContaining([expect.objectContaining({ path: expect.stringContaining('tokenUrl') })]) } });
    const host = await post({ spreadsheetId: 'https://evil.example/spreadsheets/d/abc123/edit' });
    expect(host.body).toMatchObject({ code: 'invalid_config', details: { issues: expect.arrayContaining([expect.objectContaining({ path: expect.stringContaining('spreadsheetId') })]) } });
  });

  test('sheets: connector-types lists google_sheets with a manifest equal to code', async () => {
    const list = (await as('bob').get('/v1/inflow/connector-types').expect(200)).body as { key: string }[];
    const gs = list.find((m) => m.key === 'google_sheets');
    expect(gs).toEqual(GOOGLE_SHEETS_MANIFEST);
    expect(gs).toEqual(t.app.get(InflowRegistry).get('google_sheets').manifest);
  });
});
