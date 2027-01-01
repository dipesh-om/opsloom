import { COLUMN_TYPES, encodeFilters, type ColumnTypeDescriptor, type FacetResult, type FilterClause, type RowDTO } from '@wb/types';
import { RATING } from '@wb/types/column-types/test-fixtures';
import type { TenantContext } from '../../src/common/request-context';
import { AccessService } from '../../src/modules/access/access.service';
import { createTestApp, type TestApp } from '../support/app';
import { dropCreatedWorkspaces } from '../support/factories';
import { FakeRowAccess } from '../support/fake-access';
import { as } from '../support/http';
import { addColumnForTest, makeQueryFixture, seedQueryRows, setCells, type QueryFixture } from '../support/query-fixture';
import { SEED } from '../support/tokens';

// track-b-query.md Task 15b (Revision 7 H10, OCP): a column type registered in this suite only (the `rating` fixture
// from @wb/types) is filterable, sortable with keyset paging, facetable, group-countable and exportable with no query
// code change. The type is registered here and nowhere else; the physical column is added by direct SQL (A's DDL
// builder does not know it) from the descriptor's own storage facts.
//
// A registered type's ColumnDTO does not parse through the closed ColumnDTOSchema enum (Track M notes), so this suite
// never reads the table through GET /v1/tables/:id; the rows, facets and export endpoints read the catalogue directly.

const fake = new FakeRowAccess();
let t: TestApp;
let fx: QueryFixture;
let off: () => void;

beforeAll(async () => {
  t = await createTestApp({ providers: [fake.provider()] });
  fake.delegateTo(t.app.get(AccessService));
  fx = await makeQueryFixture();
  await seedQueryRows(fx);
  off = COLUMN_TYPES.register(RATING); // the only per-type code in this suite
  await addColumnForTest(fx.itemsId, 'stars', 'rating');
  await setCells(fx.itemsId, 'stars', { apple: 5, grape: 3, banana: null, 'Apple pie': 4, '': 3 });
}, 60_000);

afterAll(async () => {
  off?.();
  await dropCreatedWorkspaces();
  await t?.close();
});

beforeEach(() => fake.reset());

const rowsUrl = () => `/v1/tables/${fx.itemsId}/rows`;
const label = (name: unknown): string => (name === '' ? "''" : String(name));

/** Names of the rows matching `filters`, sorted with the plain code-unit `.sort()` (`''` rendered as `''`). */
async function names(filters: FilterClause[]): Promise<string[]> {
  const r = await as('alice').get(rowsUrl()).query({ filters: encodeFilters(filters) });
  if (r.status !== 200) throw new Error(`rows: ${r.status} ${JSON.stringify(r.body)}`);
  return (r.body.rows as RowDTO[]).map((x) => label(x.values.name)).sort();
}

/** Walks every page (limit 2) of a sorted list, in page order. */
async function pagedNames(q: { sort: string; limit: number }): Promise<string[]> {
  const out: string[] = [];
  let after: string | undefined;
  for (let guard = 0; guard < 20; guard++) {
    const r = await as('alice').get(rowsUrl()).query({ sort: q.sort, limit: String(q.limit), ...(after ? { after } : {}) });
    if (r.status !== 200) throw new Error(`rows: ${r.status} ${JSON.stringify(r.body)}`);
    out.push(...(r.body.rows as RowDTO[]).map((x) => label(x.values.name)));
    if (r.body.nextCursor === null) return out;
    after = r.body.nextCursor;
  }
  throw new Error('pagedNames: no last page');
}

const kindUrl = (kind: 'facets' | 'group-counts', key: string) => `/v1/tables/${fx.itemsId}/${kind}/${key === 'stars' ? starsId : fx.columns[key]!.id}`;
let starsId = '';
async function facetOf(kind: 'facets' | 'group-counts', key: string): Promise<FacetResult> {
  starsId ||= await columnId('stars');
  const r = await as('alice').get(kindUrl(kind, key));
  if (r.status !== 200) throw new Error(`${kind} ${key}: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as FacetResult;
}
const facet = (key: string) => facetOf('facets', key);
const groups = (key: string) => facetOf('group-counts', key);
async function columnId(key: string): Promise<string> {
  const { adminSql } = await import('../support/db');
  return (await adminSql<{ id: string }>(`select id from public.data_columns where table_id = $1 and key = $2`, [fx.itemsId, key]))[0]!.id;
}

const ctx = (user: 'carol'): TenantContext => ({
  workspaceId: fx.ws,
  actor: { kind: 'user', userId: SEED.users[user], roles: ['member'], attributes: {} },
  requestId: 'req-query-column-types',
});

describe('[query] a registered column type needs no query code (OCP)', () => {
  test('filterable with its registered ops; ops it did not register are invalid_filter', async () => {
    expect(await names([{ column: 'stars', op: 'gte', value: 4 }])).toEqual(['Apple pie', 'apple']);
    expect(await names([{ column: 'stars', op: 'between', value: [3, 4] }])).toEqual(["''", 'Apple pie', 'grape']);
    expect(await names([{ column: 'stars', op: 'neq', value: 3 }])).toEqual(['Apple pie', 'apple', 'banana']); // neq includes empty
    expect(await names([{ column: 'stars', op: 'is_empty' }])).toEqual(['banana']);
    const bad = await as('alice').get(rowsUrl()).query({ filters: encodeFilters([{ column: 'stars', op: 'contains', value: '3' }]) });
    expect([bad.status, bad.body.code]).toEqual([422, 'invalid_filter']);
    const badValue = await as('alice').get(rowsUrl()).query({ filters: encodeFilters([{ column: 'stars', op: 'gte', value: 'four' }]) });
    expect([badValue.status, badValue.body.code]).toEqual([422, 'invalid_filter']);
  });

  test('sortable with keyset paging; a forged cursor is invalid_cursor', async () => {
    expect(await pagedNames({ sort: 'stars:desc', limit: 2 })).toEqual(['apple', 'Apple pie', "''", 'grape', 'banana']);
    expect(await pagedNames({ sort: 'stars:asc', limit: 2 })).toEqual(['grape', "''", 'Apple pie', 'apple', 'banana']);
    const first = await as('alice').get(rowsUrl()).query({ sort: 'stars:asc', limit: '1' });
    const other = await as('alice').get(rowsUrl()).query({ sort: 'name:asc', limit: '1' });
    const wrongSort = await as('alice').get(rowsUrl()).query({ sort: 'stars:asc', limit: '1', after: other.body.nextCursor });
    expect([first.status, wrongSort.status, wrongSort.body.code]).toEqual([200, 400, 'invalid_cursor']);
  });

  test("facetable: counts and labels from the descriptor's formatter; group counts too", async () => {
    expect((await facet('stars')).values).toEqual([
      { value: 3, label: '★★★', count: 2 },
      { value: 4, label: '★★★★', count: 1 },
      { value: 5, label: '★★★★★', count: 1 },
      { value: null, label: '(Empty)', count: 1 },
    ]);
    const g = await groups('stars');
    expect(g.values.map((v) => v.count).reduce((a, b) => a + b, 0)).toBe(5);
    expect(g.values.map((v) => v.value)).toEqual([3, 4, 5, null]);
  });

  test("exportable: the CSV cell is the descriptor's encoding, not prefixed", async () => {
    const r = await as('alice')
      .get(`/v1/tables/${fx.itemsId}/export`)
      .query({ filters: encodeFilters([{ column: 'stars', op: 'eq', value: 5 }]) })
      .buffer(true)
      .parse((res, cb) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => (data += c));
        res.on('end', () => cb(null, data));
      });
    expect(r.status).toBe(200);
    const lines = String(r.body).split('\r\n');
    expect(lines[0]).toContain('stars');
    expect(lines[1]).toContain(',★★★★★');
    expect(lines[1]).not.toContain("'★");
  });

  test('the cell reads back as a number in the row list', async () => {
    const r = await as('alice').get(rowsUrl()).query({ filters: encodeFilters([{ column: 'stars', op: 'eq', value: 5 }]) });
    expect((r.body.rows as RowDTO[]).map((x) => x.values.stars)).toEqual([5]);
  });

  test('search and global search are unaffected (a non-searchable type feeds nothing)', async () => {
    const list = await as('alice').get(rowsUrl()).query({ search: 'apple' });
    expect((list.body.rows as RowDTO[]).map((x) => label(x.values.name)).sort()).toEqual(['Apple pie', 'apple']);
    const stars = await as('alice').get(rowsUrl()).query({ search: '★★★' });
    expect(stars.body.rows).toEqual([]);
    const global = await as('alice').get(`/v1/workspaces/${fx.ws}/search`).query({ q: 'apple' });
    expect(global.status).toBe(200);
    expect(JSON.stringify(global.body)).toContain('apple');
  });

  test('[access] a hidden registered column is still hidden_column in filters, sort, facets and export', async () => {
    const base = await fake.effectiveAccess(ctx('carol'), fx.itemsId);
    fake.grant('carol', fx.itemsId, { actions: ['view', 'export'], columns: { ...base.columns, stars: 'hidden' } });
    const filt = await as('carol').get(rowsUrl()).query({ filters: encodeFilters([{ column: 'stars', op: 'gte', value: 4 }]) });
    expect([filt.status, filt.body.code]).toEqual([422, 'hidden_column']);
    const sort = await as('carol').get(rowsUrl()).query({ sort: 'stars:asc' });
    expect([sort.status, sort.body.code]).toEqual([422, 'hidden_column']);
    starsId ||= await columnId('stars');
    const fac = await as('carol').get(kindUrl('facets', 'stars'));
    expect([fac.status, fac.body.code]).toEqual([422, 'hidden_column']);
    const list = await as('carol').get(rowsUrl());
    expect((list.body.rows as RowDTO[]).every((x) => !('stars' in x.values))).toBe(true);
    const exp = await as('carol')
      .get(`/v1/tables/${fx.itemsId}/export`)
      .buffer(true)
      .parse((res, cb) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => (data += c));
        res.on('end', () => cb(null, data));
      });
    expect(exp.status).toBe(200);
    expect(String(exp.body)).not.toContain('stars');
    expect(String(exp.body)).not.toContain('★');
  });
});

// Reviewer additions (Task 15b): the facet → filter round trip per compare family, and a registered op that the
// family's compiler does not implement. Throwaway registrations, built from RATING so they stay pure data.
const DAY: ColumnTypeDescriptor = {
  ...RATING,
  type: 'test_day',
  storage: { ...RATING.storage, pgType: 'date', compare: 'date' },
  format: (_c, v) => (typeof v === 'string' ? `day ${v}` : ''),
  csv: { ...RATING.csv, encode: (_c, v) => (typeof v === 'string' ? v : '') },
};
const FLAG: ColumnTypeDescriptor = {
  ...RATING,
  type: 'test_flag',
  storage: { ...RATING.storage, pgType: 'boolean', compare: 'boolean', unique: null },
  filterOps: ['is_true', 'is_false'],
  format: (_c, v) => (v === true ? 'on' : v === false ? 'off' : typeof v), // a string 'true' would show 'string'
};
const SCORE: ColumnTypeDescriptor = { ...RATING, type: 'test_score', filterOps: [...RATING.filterOps, 'in', 'contains'] };

describe('[query] registered types: facet → filter round trip, and ops the compare family cannot compile', () => {
  const offs: (() => void)[] = [];
  const colIds: Record<string, string> = {};
  beforeAll(async () => {
    for (const d of [DAY, FLAG, SCORE]) offs.push(COLUMN_TYPES.register(d));
    colIds.day = await addColumnForTest(fx.itemsId, 'day', 'test_day');
    colIds.flag = await addColumnForTest(fx.itemsId, 'flag', 'test_flag');
    colIds.score = await addColumnForTest(fx.itemsId, 'score', 'test_score');
    await setCells(fx.itemsId, 'day', { apple: '2026-01-02', grape: '2026-01-02', banana: '2026-03-04' });
    await setCells(fx.itemsId, 'flag', { apple: true, grape: false });
    await setCells(fx.itemsId, 'score', { apple: 2, grape: 2 });
  }, 60_000);
  afterAll(() => offs.forEach((o) => o()));

  async function values(id: string) {
    const r = await as('alice').get(`/v1/tables/${fx.itemsId}/facets/${id}`);
    expect(r.status).toBe(200);
    return (r.body as FacetResult).values;
  }
  async function count(filters: FilterClause[]) {
    const r = await as('alice').get(rowsUrl()).query({ filters: encodeFilters(filters) });
    expect(r.status).toBe(200);
    return (r.body.rows as RowDTO[]).length;
  }

  test('numeric (rating): every facet value filters back to exactly its count', async () => {
    for (const v of await values(starsId || (starsId = await columnId('stars')))) {
      const n = await count([v.value === null ? { column: 'stars', op: 'is_empty' } : { column: 'stars', op: 'eq', value: v.value as number }]);
      expect([v.value, n]).toEqual([v.value, v.count]);
    }
  });

  test("date: facet values are 'YYYY-MM-DD', labelled by format, and filter back exactly", async () => {
    const vs = await values(colIds.day!);
    expect(vs.filter((v) => v.value !== null)).toEqual([
      { value: '2026-01-02', label: 'day 2026-01-02', count: 2 },
      { value: '2026-03-04', label: 'day 2026-03-04', count: 1 },
    ]);
    for (const v of vs) {
      const n = await count([v.value === null ? { column: 'day', op: 'is_empty' } : { column: 'day', op: 'eq', value: v.value as string }]);
      expect([v.value, n]).toEqual([v.value, v.count]);
    }
  });

  test('boolean with a raw label: values are booleans, format receives a boolean, is_true filters back', async () => {
    const vs = await values(colIds.flag!);
    expect(vs.filter((v) => v.value !== null)).toEqual([
      { value: false, label: 'off', count: 1 },
      { value: true, label: 'on', count: 1 },
    ]);
    expect(await count([{ column: 'flag', op: 'is_true' }])).toBe(1);
  });

  test('an op the type registered but its compare family cannot compile is invalid_filter, not a 500', async () => {
    for (const clause of [{ column: 'score', op: 'in', value: [2] }, { column: 'score', op: 'contains', value: '2' }] as FilterClause[]) {
      const r = await as('alice').get(rowsUrl()).query({ filters: encodeFilters([clause]) });
      expect([clause.op, r.status, r.body.code]).toEqual([clause.op, 422, 'invalid_filter']);
    }
    expect(await count([{ column: 'score', op: 'eq', value: 2 }])).toBe(2);
  });
});
