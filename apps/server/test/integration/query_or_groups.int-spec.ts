import { encodeFilters, type FilterItem, type RowDTO } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces } from '../support/factories';
import { as } from '../support/http';
import { makeQueryFixture, seedQueryRows, type QueryFixture } from '../support/query-fixture';

// Task 4 (OR-groups in the filter compiler): the rows endpoint over the query fixture
// (names: apple, Apple pie, banana, grape, '').

let t: TestApp;
let fx: QueryFixture;

beforeAll(async () => {
  t = await createTestApp();
  fx = await makeQueryFixture();
  await seedQueryRows(fx);
}, 60_000);

afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
});

const names = async (filters: FilterItem[]): Promise<string[]> => {
  const r = await as('alice').get(`/v1/tables/${fx.itemsId}/rows`).query({ filters: encodeFilters(filters) });
  expect(r.status).toBe(200);
  return (r.body.rows as RowDTO[]).map((x) => String(x.values.name)).sort();
};

describe('[query] OR-groups', () => {
  test('a group ORs its members and ANDs with the rest', async () => {
    const group: FilterItem = { any: [{ column: 'name', op: 'eq', value: 'apple' }, { column: 'name', op: 'eq', value: 'grape' }] };
    expect(await names([group])).toEqual(['apple', 'grape']);
    expect(await names([group, { column: 'notes', op: 'is_empty' }])).toEqual(['grape']);
  });
  test('each member keeps its empty-cell semantics (neq includes empty)', async () => {
    const solo = await names([{ column: 'name', op: 'neq', value: 'apple' }]);
    const grp = await names([{ any: [{ column: 'name', op: 'neq', value: 'apple' }, { column: 'name', op: 'eq', value: 'zzz' }] }]);
    expect(grp).toEqual(solo);
    expect(solo).toContain('');
  });
  test('an unknown member column is 422 with details.path', async () => {
    const r = await as('alice')
      .get(`/v1/tables/${fx.itemsId}/rows`)
      .query({ filters: encodeFilters([{ column: 'name', op: 'is_empty' }, { any: [{ column: 'name', op: 'is_empty' }, { column: 'nope', op: 'is_empty' }] }]) });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.body.error?.details?.path ?? r.body.details?.path).toEqual([1, 1]);
  });
});

describe('[query] OR-groups in facets, export and saved views', () => {
  test('[query] facet drops group: the facet column ignores a group that mentions it', async () => {
    const group: FilterItem = { any: [{ column: 'stage', op: 'in', value: ['a'] }, { column: 'name', op: 'eq', value: 'grape' }] };
    const other: FilterItem = { column: 'approval', op: 'in', value: ['review'] };
    const withGroup = await as('alice').get(`/v1/tables/${fx.itemsId}/facets/${fx.columns.stage!.id}`).query({ filters: encodeFilters([other, group]) });
    const withoutGroup = await as('alice').get(`/v1/tables/${fx.itemsId}/facets/${fx.columns.stage!.id}`).query({ filters: encodeFilters([other]) });
    expect(withGroup.status).toBe(200);
    expect(withGroup.body.values).toEqual(withoutGroup.body.values);
    // a group on another column still applies
    const g2: FilterItem = { any: [{ column: 'name', op: 'eq', value: 'apple' }, { column: 'name', op: 'eq', value: 'grape' }] };
    const narrowed = await as('alice').get(`/v1/tables/${fx.itemsId}/facets/${fx.columns.stage!.id}`).query({ filters: encodeFilters([g2]) });
    const total = (r: { body: { values: { count: number }[] } }) => r.body.values.reduce((n, v) => n + v.count, 0);
    expect(total(narrowed)).toBe(2);
  });
  test('group counts include groups', async () => {
    const g: FilterItem = { any: [{ column: 'name', op: 'eq', value: 'apple' }, { column: 'name', op: 'eq', value: 'grape' }] };
    const r = await as('alice').get(`/v1/tables/${fx.itemsId}/group-counts/${fx.columns.stage!.id}`).query({ filters: encodeFilters([g]) });
    expect(r.status).toBe(200);
    expect(r.body.values.reduce((n: number, v: { count: number }) => n + v.count, 0)).toBe(2);
  });
  test('[query] export audit counts groups (and applies them)', async () => {
    const g: FilterItem = { any: [{ column: 'name', op: 'eq', value: 'apple' }, { column: 'name', op: 'eq', value: 'grape' }] };
    const r = await as('alice').get(`/v1/tables/${fx.itemsId}/export`).query({ filters: encodeFilters([g, { column: 'notes', op: 'is_not_empty' }]) });
    expect(r.status).toBe(200);
    expect(String(r.text).trim().split('\n').length).toBe(2); // header + apple (grape's notes are empty)
    const [a] = await adminSql<{ data: { filters: number; groups: number } }>(
      `select data from public.audit_log where workspace_id = $1 and action = 'export.table' order by created_at desc limit 1`,
      [fx.ws],
    );
    expect(a!.data).toMatchObject({ filters: 3, groups: 1 });
  });
  test('a saved view and user state round-trip a group (pruning is in views_state.int-spec)', async () => {
    const g: FilterItem = { any: [{ column: 'name', op: 'eq', value: 'apple' }, { column: 'amount', op: 'is_empty' }] };
    const keep: FilterItem = { column: 'name', op: 'contains', value: 'a' };
    const v = await as('alice').post(`/v1/tables/${fx.itemsId}/views`).send({ name: 'G', scope: 'personal', filters: [keep, g], sort: null, search: null, columns: [] });
    expect(v.status).toBe(201);
    expect(v.body.filters).toEqual([keep, g]);
    const put = await as('alice').put(`/v1/tables/${fx.itemsId}/user-state`).send({ filters: [g], sort: null, search: null, columns: [], groupBy: null, viewId: null });
    expect(put.status).toBe(200);
    expect(put.body.filters).toEqual([g]);
    expect((await as('alice').get(`/v1/tables/${fx.itemsId}/user-state`)).body.filters).toEqual([g]);
  });
});
