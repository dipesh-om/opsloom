import { validate, type StreamManifest } from '@wb/types';
import type { ConnectionRuntime, FetchContext, InflowHttpClient } from '../registry/connector';
import { GOOGLE_SHEETS_MANIFEST } from '../registry/manifests';
import { InflowFetchError } from '../runtime/errors';
import { GoogleSheetsConnector, parseRange, parseSpreadsheetId } from './google-sheets.connector';

type Req = Parameters<InflowHttpClient['request']>[1];

describe('[inflow] Google Sheets connector', () => {
  const stream = GOOGLE_SHEETS_MANIFEST.streams[0] as StreamManifest;
  const BASE = 'http://sheets.test';
  let calls: Req[];
  let answer: (req: Req) => unknown;
  const http: InflowHttpClient = {
    async request(_c, req) {
      calls.push(req);
      const a = answer(req);
      if (a instanceof Error) throw a;
      return { status: 200, headers: {}, json: a, url: req.url };
    },
  };
  const conn = (config: Record<string, unknown> = { spreadsheetId: 'sheet-1' }, token: string | null = 'tok-abcdef123456'): ConnectionRuntime => ({
    id: 'c1', workspaceId: 'w', connectorKey: 'google_sheets', config, getSecret: async () => null, getAccessToken: async () => token,
  });
  const ctx = (over: Partial<FetchContext> & { params?: Record<string, unknown>; connection?: ConnectionRuntime } = {}): FetchContext => ({
    connection: conn(), stream, params: { range: 'Sheet1!A:Z' }, mode: 'full', cursorValue: null, page: { pageNo: 0, token: 1 }, http, ...over,
  });
  /** A sheet as the mock serves it: the requested rows of `rows` (1-based), trailing empty rows dropped. */
  const sheet = (rows: unknown[][], rowCount = rows.length) => (req: Req) => {
    if (!req.url.includes('/values/')) return { sheets: [{ properties: { title: 'Sheet1', gridProperties: { rowCount } } }] };
    const m = /!([A-Z]+)(\d+):([A-Z]+)(\d+)$/.exec(decodeURIComponent(req.url));
    const values = rows.slice(Number(m![2]) - 1, Number(m![4]));
    while (values.length > 0 && values[values.length - 1]!.every((c) => c === '' || c === null)) values.pop();
    return values.length === 0 ? { range: 'x' } : { range: 'x', values };
  };
  const gs = new GoogleSheetsConnector({ apiBase: BASE });
  beforeEach(() => {
    calls = [];
    answer = () => ({});
  });

  test('ragged rows, blank and duplicate headers map without shifting', async () => {
    answer = sheet([['Name', '', 'Name', 'City'], ['Acme', 1], ['Beta', 2, 'b', 'Pune'], []]);
    const page = await gs.fetchPage(ctx());
    expect(page.records).toEqual([{ Name: 'Acme', column_2: 1, Name_2: null, City: null }, { Name: 'Beta', column_2: 2, Name_2: 'b', City: 'Pune' }]);
    expect(page.next).toBeNull();
  });

  test('requests: header row then the first block, Bearer token, no connection auth, unformatted values', async () => {
    answer = sheet([['a'], ['1']]);
    await gs.fetchPage(ctx({ connection: conn({ spreadsheetId: 'sheet-1' }) }));
    expect(calls.map((c) => c.url)).toEqual([`${BASE}/v4/spreadsheets/sheet-1/values/Sheet1!A1:Z1`, `${BASE}/v4/spreadsheets/sheet-1`, `${BASE}/v4/spreadsheets/sheet-1/values/Sheet1!A2:Z1001`]);
    expect(calls[1]!.query).toEqual({ fields: 'sheets.properties(title,gridProperties.rowCount)' });
    expect(calls[2]).toMatchObject({
      method: 'GET', auth: 'none', headers: { Authorization: 'Bearer tok-abcdef123456' },
      query: { majorDimension: 'ROWS', valueRenderOption: 'UNFORMATTED_VALUE', dateTimeRenderOption: 'FORMATTED_STRING' },
    });
  });

  test('sheet names are quoted and URL-encoded; headerRow moves the data start', async () => {
    answer = sheet([[], [], ['h'], ['v']]);
    const page = await gs.fetchPage(ctx({ params: { range: "My Sheet's 1!B:C", headerRow: 3 } }));
    expect(calls[0]!.url).toBe(`${BASE}/v4/spreadsheets/sheet-1/values/${encodeURIComponent("'My Sheet''s 1'")}!B3:C3`);
    expect(calls[2]!.url).toContain('!B4:C1003');
    expect(page.records).toEqual([{ h: 'v' }]);
  });

  test('spreadsheet URL in config is reduced to the id; other hosts and odd ids are invalid_config', async () => {
    expect(parseSpreadsheetId('https://docs.google.com/spreadsheets/d/1AbC_d-9/edit#gid=0')).toBe('1AbC_d-9');
    expect(parseSpreadsheetId('1AbC_d-9')).toBe('1AbC_d-9');
    for (const bad of ['https://evil.example/spreadsheets/d/abc/edit', 'http://docs.google.com/spreadsheets/d/abc', 'abc/../x', 'a b', '', 123, null]) {
      expect(() => parseSpreadsheetId(bad)).toThrow(expect.objectContaining({ code: 'invalid_config' }));
    }
    answer = sheet([['a'], ['1']]);
    await gs.fetchPage(ctx({ connection: conn({ spreadsheetId: 'https://docs.google.com/spreadsheets/d/xyz123/edit' }) }));
    expect(calls[0]!.url).toContain('/v4/spreadsheets/xyz123/values/');
  });

  test('the config schema is strict: other hosts and forbidden fields fail naming the field', () => {
    const v = (c: unknown) => validate(GOOGLE_SHEETS_MANIFEST.configSchema, c);
    expect(v({ spreadsheetId: 'abc123' }).ok).toBe(true);
    expect(v({ spreadsheetId: 'https://docs.google.com/spreadsheets/d/abc123/edit#gid=0' }).ok).toBe(true);
    expect(v({ spreadsheetId: 'https://evil.example/spreadsheets/d/abc123' }).ok).toBe(false);
    const extra = v({ spreadsheetId: 'abc123', tokenUrl: 'http://169.254.169.254/' });
    expect(extra.ok).toBe(false);
    expect(JSON.stringify(extra)).toContain('tokenUrl');
    expect(v({ spreadsheetId: 'abc123', baseUrl: 'http://x' }).ok).toBe(false);
    expect(v({}).ok).toBe(false);
  });

  test('range and headerRow are checked: anything else is invalid_config before a request', async () => {
    expect(parseRange('Vendors!A2:F500')).toEqual({ sheet: 'Vendors', c1: 'A', c2: 'F', r1: 2, r2: 500 });
    for (const bad of ['Vendors', 'A:Z', 'Vendors!A:', 'Vendors!Z:A', 'Vendors!A9:B3', 'Vendors!a:b', 5, undefined]) {
      await expect(gs.fetchPage(ctx({ params: { range: bad } }))).rejects.toMatchObject({ code: 'invalid_config' });
    }
    await expect(gs.fetchPage(ctx({ params: { range: 'S!A:B', headerRow: 0 } }))).rejects.toMatchObject({ code: 'invalid_config' });
    expect(calls).toHaveLength(0);
  });

  test('blocks of 1000 rows: 2,345 data rows → 3 pages, last page ends the stream; headers are read once', async () => {
    const rows: unknown[][] = [['id', 'n']];
    for (let i = 1; i <= 2345; i++) rows.push([`r${i}`, i]);
    answer = sheet(rows);
    let page = { pageNo: 0, token: 1 as string | number | null, extra: undefined as Record<string, unknown> | undefined };
    const sizes: number[] = [];
    for (;;) {
      const r = await gs.fetchPage(ctx({ page: page as FetchContext['page'] }));
      sizes.push(r.records.length);
      if (r.next === null) break;
      page = { pageNo: r.next.pageNo, token: r.next.token, extra: r.next.extra };
    }
    expect(sizes).toEqual([1000, 1000, 345]);
    expect(calls.filter((c) => c.url.endsWith('!A1:Z1'))).toHaveLength(1);
    expect(calls.filter((c) => c.url.includes('/values/')).map((c) => /!A(\d+):/.exec(c.url)![1])).toEqual(['1', '2', '1002', '2002']);
  });

  test('a blank row at 1001 of a 1,500-row sheet does not end the stream: the grid row count says how far to page', async () => {
    const rows: unknown[][] = [['id']];
    for (let i = 1; i <= 1500; i++) rows.push(i === 1000 ? [] : [`r${i}`]); // sheet row 1001 (header is row 1)
    // block 1 = sheet rows 2..1001: its last row is blank, the API trims it, so only 999 rows come back
    answer = sheet(rows, 1501);
    const r1 = await gs.fetchPage(ctx());
    expect(r1.records).toHaveLength(999);
    expect(r1.next).not.toBeNull();
    const r2 = await gs.fetchPage(ctx({ page: { pageNo: 1, token: r1.next!.token, extra: r1.next!.extra } as FetchContext['page'] }));
    expect(r2.records).toHaveLength(500);
    expect(r2.next).toBeNull();
    expect(calls.filter((c) => !c.url.includes('/values/'))).toHaveLength(1); // the metadata is read once, then carried in the page state
  });

  test('600 blank rows between data are crossed; with no row count known, only a fully empty block ends the stream', async () => {
    const rows: unknown[][] = [['id']];
    for (let i = 1; i <= 2500; i++) rows.push(i > 1000 && i <= 1600 ? [] : [`r${i}`]);
    answer = (req) => (req.url.includes('/values/') ? sheet(rows)(req) : {}); // metadata without grid properties
    let page: FetchContext['page'] = { pageNo: 0, token: 1 };
    let total = 0;
    for (let n = 0; n < 10; n++) {
      const r = await gs.fetchPage(ctx({ page }));
      total += r.records.length;
      if (r.next === null) break;
      page = { pageNo: r.next.pageNo, token: r.next.token, extra: r.next.extra };
    }
    expect(total).toBe(1900);
  });

  test('columns beyond the (trimmed) header width are column_<n>, from the widest row of the block', async () => {
    answer = sheet([['a', 'b'], ['1', '2', 'x', 'y'], ['3']]);
    const page = await gs.fetchPage(ctx());
    expect(page.records).toEqual([{ a: '1', b: '2', column_3: 'x', column_4: 'y' }, { a: '3', b: null, column_3: null, column_4: null }]);
  });

  test('an explicit end row caps the last block and ends the stream', async () => {
    const rows: unknown[][] = [['id']];
    for (let i = 1; i <= 50; i++) rows.push([i]);
    answer = sheet(rows);
    const r = await gs.fetchPage(ctx({ params: { range: 'S!A2:A11' } }));
    expect(r.records).toHaveLength(10);
    expect(r.next).toBeNull();
  });

  test('an empty header row fails without retry; no token is oauth_not_connected; a token in an error is scrubbed', async () => {
    answer = () => ({});
    await expect(gs.fetchPage(ctx())).rejects.toMatchObject({ code: 'empty_header', retryable: false });
    await expect(gs.fetchPage(ctx({ connection: conn(undefined, null) }))).rejects.toMatchObject({ code: 'oauth_not_connected' });
    answer = () => new InflowFetchError('HTTP 403: token tok-abcdef123456 denied', { status: 403 });
    const e = (await gs.fetchPage(ctx()).catch((x: unknown) => x)) as InflowFetchError;
    expect(e.message).not.toContain('tok-abcdef123456');
    expect(e.status).toBe(403);
  });

  test('test() asks for the title and sheet names and returns the title in the message; failures are a result, not a throw', async () => {
    answer = () => ({ properties: { title: 'Vendor master' }, sheets: [{ properties: { title: 'Vendors' } }] });
    const ok = await gs.test({ connection: conn(), http });
    expect(ok).toMatchObject({ ok: true, status: 200, message: expect.stringContaining('Vendor master') });
    expect(calls[0]).toMatchObject({ url: `${BASE}/v4/spreadsheets/sheet-1`, query: { fields: 'properties.title,sheets.properties.title' } });
    answer = () => new InflowFetchError('HTTP 404: not found', { status: 404 });
    expect(await gs.test({ connection: conn(), http })).toMatchObject({ ok: false, status: 404 });
  });

  test('manifest: oauth2_authorization_code, one rows stream with page pagination, 60 requests a minute', () => {
    expect(gs.manifest).toMatchObject({ key: 'google_sheets', auth: ['oauth2_authorization_code'], rateLimit: { requestsPerMinute: 60 } });
    expect(gs.manifest.streams.map((s) => s.key)).toEqual(['rows']);
    expect(gs.manifest.streams[0]!.pagination.kind).toBe('page');
  });
});
