// CE-A3 A3.2a: the canary sweep. A reader whose level on `ssn` is masked hits every route that can carry a cell value and the
// stored value must appear in none of the responses. Filters, sort, facets and group counts on the column are refused.
import { encodeFilters } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { as } from '../support/http';

const SECRET = 'S3CR3T-9137';
const SECRET_2 = 'ROTATED-5521';

describe('[security] [access] masked column canary sweep', () => {
  jest.setTimeout(300_000);
  let t: TestApp;
  let ws: string;
  let tableId: string;
  let rowId: string;
  let ssnId: string;

  const csv = (path: string) =>
    as('carol')
      .get(path)
      .buffer(true)
      .parse((res, cb) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => (data += c));
        res.on('end', () => cb(null, data));
      });
  const leaks = (body: unknown): boolean => [SECRET, SECRET_2, 'S3CR3T', 'ROTATED'].some((s) => (typeof body === 'string' ? body : JSON.stringify(body)).includes(s));

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
    const tbl = await makeTable(ws, 'alice', 'sweep', [colReq('text', { key: 'name' }), colReq('text', { key: 'ssn' })]);
    tableId = tbl.id;
    ssnId = tbl.columns.find((c) => c.key === 'ssn')!.id;
    await setGrant(ws, tableId, 'member', ['view', 'export']);
    const created = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { name: 'visible', ssn: SECRET } });
    expect(created.status).toBe(201);
    rowId = created.body.id;
    // an edit while the reader can see it, so history holds the old and the new value
    expect((await as('alice').patch(`/v1/tables/${tableId}/rows/${rowId}`).send({ values: { ssn: SECRET_2 }, expectedVersion: created.body.version })).status).toBe(200);
    await setColumnLevel(ws, tableId, 'ssn', 'member', 'masked');
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('the premise: carol reads the list and the column is masked, not absent-by-accident', async () => {
    const r = await as('carol').get(`/v1/tables/${tableId}/rows`);
    expect(r.status).toBe(200);
    expect(r.body.rows[0].values.name).toBe('visible');
    expect(r.body.rows[0].masked).toEqual(['ssn']);
  });

  test('the premise for history: an unmasked reader of the same row does see the value in its activity', async () => {
    const r = await as('alice').get(`/v1/tables/${tableId}/rows/${rowId}/activity`);
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body)).toContain(SECRET_2);
  });

  test.each([
    ['row list', () => as('carol').get(`/v1/tables/${tableId}/rows`)],
    ['row detail', () => as('carol').get(`/v1/tables/${tableId}/rows/${rowId}`)],
    ['search param', () => as('carol').get(`/v1/tables/${tableId}/rows`).query({ search: 'S3CR3T' })],
    ['search param, current value', () => as('carol').get(`/v1/tables/${tableId}/rows`).query({ search: 'ROTATED' })],
    ['global search', () => as('carol').get(`/v1/workspaces/${ws}/search`).query({ q: 'ROTATED' })],
    ['activity', () => as('carol').get(`/v1/tables/${tableId}/rows/${rowId}/activity`)],
    ['table', () => as('carol').get(`/v1/tables/${tableId}`)],
    ['export', () => csv(`/v1/tables/${tableId}/export`)],
  ])('%s never carries the value', async (_n, call) => {
    const r = await call();
    expect(r.status).toBe(200);
    expect(leaks(r.body ?? r.text)).toBe(false);
  });

  test('search does not match on a masked column: no hit by its value', async () => {
    const r = await as('carol').get(`/v1/tables/${tableId}/rows`).query({ search: 'ROTATED-5521' });
    expect(r.body.rows).toEqual([]);
  });

  test.each([
    ['filter', () => as('carol').get(`/v1/tables/${tableId}/rows`).query({ filters: encodeFilters([{ column: 'ssn', op: 'eq', value: SECRET_2 }]) })],
    ['sort', () => as('carol').get(`/v1/tables/${tableId}/rows`).query({ sort: 'ssn:asc' })],
    ['facets', () => as('carol').get(`/v1/tables/${tableId}/facets/${ssnId}`)],
    ['group counts', () => as('carol').get(`/v1/tables/${tableId}/group-counts/${ssnId}`)],
  ])('%s on the masked column is refused', async (_n, call) => {
    const r = await call();
    expect(r.status).toBe(422);
    expect(['hidden_column', 'masked_column']).toContain(r.body.code);
    expect(leaks(r.body)).toBe(false);
  });

  test('a shared view whose filter holds the value is not served with the clause to a masked reader', async () => {
    const v = await as('alice').post(`/v1/tables/${tableId}/views`).send({
      name: 'by ssn',
      scope: 'shared',
      filters: [{ column: 'ssn', op: 'eq', value: SECRET_2 }],
      sort: null,
      search: null,
      columns: [],
    });
    expect({ s: v.status, b: v.status < 300 ? null : v.body }).toEqual({ s: 201, b: null });
    const r = await as('carol').get(`/v1/tables/${tableId}/views`);
    expect(r.status).toBe(200);
    expect(leaks(r.body)).toBe(false);
  });

  test('the workspace audit trail served to a non-admin never holds the value', async () => {
    // audit rows are served to admins only; this pins that the stored row-change entries carry no cell value at all
    const rows = await adminSql<{ n: number }>(
      `select count(*)::int as n from public.audit_log where workspace_id = $1 and data::text like '%S3CR3T%'`, [ws]);
    expect(rows[0].n).toBe(0);
  });
});
