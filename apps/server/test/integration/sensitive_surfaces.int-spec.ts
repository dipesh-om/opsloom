// SP-CB-01 slice 4: the places that take a column by key refuse a sensitive column (filter, sort, facets, group counts, saved views,
// uniqueness, a type change), even for a reader who sees the whole table.
import { randomInt } from 'node:crypto';
import { encodeFilters, verhoeffCheckDigit } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';

jest.setTimeout(300_000);
const fakeId = (): string => {
  const base = String(randomInt(2, 10)) + Array.from({ length: 10 }, () => randomInt(0, 10)).join('');
  return base + verhoeffCheckDigit(base);
};

describe('[platform] [security] sensitive column surfaces', () => {
  let t: TestApp;
  let ws: string;
  let tableId: string;
  let uidId: string;
  const id = fakeId();
  const leaks = (v: unknown): boolean => JSON.stringify(v).includes(id);

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice')).id;
    const tbl = await makeTable(ws, 'alice', 'surf', [colReq('text', { key: 'name' }), colReq('sensitive', { key: 'uid', options: { validator: 'aadhaar' } })]);
    tableId = tbl.id;
    uidId = tbl.columns.find((c) => c.key === 'uid')!.id;
    await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { name: 'x', uid: id } }).expect(201);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test.each([
    ['filter eq', () => as('alice').get(`/v1/tables/${tableId}/rows`).query({ filters: encodeFilters([{ column: 'uid', op: 'eq', value: id }]) })],
    ['filter is_empty', () => as('alice').get(`/v1/tables/${tableId}/rows`).query({ filters: encodeFilters([{ column: 'uid', op: 'is_empty' }]) })],
    ['sort', () => as('alice').get(`/v1/tables/${tableId}/rows`).query({ sort: 'uid:asc' })],
    ['facets', () => as('alice').get(`/v1/tables/${tableId}/facets/${uidId}`)],
    ['group counts', () => as('alice').get(`/v1/tables/${tableId}/group-counts/${uidId}`)],
  ])('%s on a sensitive column is refused and echoes nothing', async (_n, call) => {
    const r = await call();
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.status).toBeLessThan(500);
    expect(leaks(r.body)).toBe(false);
  });

  test.each([
    ['filter', { filters: [{ column: 'uid', op: 'eq', value: id }], sort: null }],
    ['sort', { filters: [], sort: { column: 'uid', dir: 'asc' } }],
    ['group by', { filters: [], sort: null, groupBy: 'uid' }],
  ])('a saved view with a %s on a sensitive column is refused and nothing is stored', async (_n, extra) => {
    const v = await as('alice').post(`/v1/tables/${tableId}/views`).send({ name: 'by uid', scope: 'shared', search: null, columns: [], ...extra });
    expect(v.status).toBeGreaterThanOrEqual(400);
    expect(v.status).toBeLessThan(500);
    expect(leaks(v.body)).toBe(false);
    // no view of that name exists at all (the sort and group-by cases carry no value to find in `filters`)
    const stored = await adminSql<{ c: string }>(`select count(*)::text c from public.table_views where workspace_id = $1 and table_id = $2 and name = 'by uid'`, [ws, tableId]);
    expect(stored[0]!.c).toBe('0');
  });

  test('a user-state save grouped by a sensitive column is refused, echoes nothing and stores no group-by', async () => {
    const put = await as('alice').put(`/v1/tables/${tableId}/user-state`).send({ filters: [], sort: null, search: null, columns: [], groupBy: 'uid', viewId: null });
    expect(put.status).toBeGreaterThanOrEqual(400);
    expect(put.status).toBeLessThan(500);
    expect(leaks(put.body)).toBe(false);
    const stored = await adminSql<{ c: string }>(`select count(*)::text c from public.table_user_state where workspace_id = $1 and table_id = $2 and group_by is not null`, [ws, tableId]);
    expect(stored[0]!.c).toBe('0');
  });

  test('a sensitive column cannot be made unique, and its type cannot be changed to or from', async () => {
    expect((await as('alice').patch(`/v1/columns/${uidId}`).send({ unique: true })).status).toBeGreaterThanOrEqual(400);
    expect((await as('alice').patch(`/v1/columns/${uidId}`).send({ type: 'text' })).status).toBeGreaterThanOrEqual(400);
    const name = (await as('alice').get(`/v1/tables/${tableId}`)).body.columns.find((c: { key: string }) => c.key === 'name') as { id: string };
    expect((await as('alice').patch(`/v1/columns/${name.id}`).send({ type: 'sensitive' })).status).toBeGreaterThanOrEqual(400);
  });
});
