import { encodeCompoundCursor, encodeCursor, type FilterClause, type ListRowsQuery, type RowDTO, type SortSpec, type TableMeta } from '@wb/types';
import { ROW_ACCESS } from '../../src/common/access/row-access.port';
import type { TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { QueryService, type QueryTuning } from '../../src/modules/rows/query/query.service';
import { quoteIdent } from '../../src/modules/tables/ddl/physical';
import { TableCatalog } from '../../src/modules/tables/table-catalog';
import { sql, type SqlBool } from 'kysely';
import { computeTotal } from '../../src/modules/rows/query/total';
import { compoundPageSql, nextCursorOf, parseCompoundCursor } from '../../src/modules/rows/query/keyset';
import { adminSql } from '../support/db';
import { relOf } from '../support/physical';
import { createTestApp, type TestApp } from '../support/app';
import { dropCreatedWorkspaces } from '../support/factories';
import { makeQueryFixture, seedQueryRows, type QueryFixture } from '../support/query-fixture';
import { SEED } from '../support/tokens';

// track-b-query.md Task 6: keyset pagination on (column, id), nulls last in both directions (two index-ordered
// segments, see keyset.ts), and the `total` strategy. Task 7 appends the search cases.

let t: TestApp;
let fx: QueryFixture;
let meta: TableMeta;
let rel: string;
const SYSTEM = new Set(['row_no', 'created_at', 'updated_at', 'created_by', 'updated_by']);
const col = (key: string): string => (SYSTEM.has(key) ? key : quoteIdent(meta.columnsByKey.get(key)!.physicalName));
const EXTRA = 250;

beforeAll(async () => {
  t = await createTestApp();
  fx = await makeQueryFixture();
  await seedQueryRows(fx);
  rel = await relOf(adminSql, fx.itemsId);
  meta = await itemsMeta();
  // 250 extra rows: amount 1 / 2 / null round-robin, 17 distinct names (many ties) with some nulls, due / at / done with nulls.
  await adminSql(
    `insert into ${rel} (${col('name')}, ${col('amount')}, ${col('due')}, ${col('at')}, ${col('done')})
     select case when i % 11 = 0 then null else 'n' || (i % 17) end,
            case i % 3 when 0 then 1 when 1 then 2 else null end,
            case when i % 5 = 0 then null else date '2026-01-01' + (i % 20) end,
            case when i % 7 = 0 then null else timestamptz '2026-01-01 00:00:00+00' + ((i % 9) || ' hours')::interval end,
            case i % 4 when 0 then true when 1 then false else null end
       from generate_series(1, ${EXTRA}) i`,
  );
});

afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
});

function ctx(): TenantContext {
  return {
    workspaceId: fx.ws,
    actor: {
      kind: 'user',
      userId: SEED.users.alice,
      roles: ['owner'],  // effectiveAccess (K) resolves the column map from the roles
      attributes: {},
    },
    requestId: 'req-query-paging',
  };
}

async function itemsMeta(): Promise<TableMeta> {
  return t.app.get(DbService).withTenant(ctx(), (tx) => t.app.get(TableCatalog).load(tx, fx.itemsId));
}

/** A fresh QueryService per call so tuning never leaks between tests. */
function service(tuning: Partial<QueryTuning> = {}): QueryService {
  return new QueryService(t.app.get(DbService), t.app.get(ROW_ACCESS)).withTuning(tuning);
}

const list = (q: Partial<ListRowsQuery> = {}, tuning: Partial<QueryTuning> = {}) =>
  service(tuning).list(ctx(), meta, { filters: [], tz: 'UTC', ...q });

/** Walks every page; also returns the page sizes. */
async function walk(q: Partial<ListRowsQuery>): Promise<{ rows: RowDTO[]; pages: number[] }> {
  const rows: RowDTO[] = [];
  const pages: number[] = [];
  let after: string | undefined;
  for (let guard = 0; guard < 1000; guard++) {
    const p = await list({ ...q, ...(after ? { after } : {}) });
    rows.push(...p.rows);
    pages.push(p.rows.length);
    if (p.nextCursor === null) return { rows, pages };
    after = p.nextCursor;
  }
  throw new Error('walk: no last page');
}
const pageAll = async (q: Partial<ListRowsQuery>) => (await walk(q)).rows;

/** The expected id order from SQL itself (nulls last in both directions, ties by id in the sort direction). */
async function oracle(sort: SortSpec, where = 'true'): Promise<string[]> {
  const c = sort.column === 'row_no' ? 'row_no' : col(sort.column);
  const d = sort.dir;
  const rows = await adminSql<{ id: string }>(`select id from ${rel} where archived_at is null and ${where} order by ${c} ${d} nulls last, id ${d}`);
  return rows.map((r) => r.id);
}

describe('[query] sort, paging, total', () => {
  const SORT_COLUMNS = ['row_no', 'amount', 'name', 'due'] as const;
  const DIRS = ['asc', 'desc'] as const;

  describe('keyset paging', () => {
    test('ties are stable: paging amount asc by 7 returns every row exactly once, in order', async () => {
      const sort: SortSpec = { column: 'amount', dir: 'asc' };
      const all = await pageAll({ sort, limit: 7 });
      const total = EXTRA + 5;
      expect(all.length).toBe(total);
      expect(new Set(all.map((r) => r.id)).size).toBe(total);
      expect(all.map((r) => r.id)).toEqual(await oracle(sort));
      // nulls last: once a null shows up, only nulls follow
      const firstNull = all.findIndex((r) => r.values.amount === null);
      expect(all.slice(firstNull).every((r) => r.values.amount === null)).toBe(true);
    });

    test('desc with nulls last across page boundaries', async () => {
      const sort: SortSpec = { column: 'amount', dir: 'desc' };
      const all = await pageAll({ sort, limit: 9 });
      expect(all.map((r) => r.id)).toEqual(await oracle(sort));
      const firstNull = all.findIndex((r) => r.values.amount === null);
      expect(firstNull).toBeGreaterThan(0);
      expect(all.slice(firstNull).every((r) => r.values.amount === null)).toBe(true);
    });

    test.each(SORT_COLUMNS.flatMap((c) => DIRS.map((d) => [c, d] as const)))(
      'walking every page yields every row exactly once, sorted by %s %s (no filter, limit 37)',
      async (column, dir) => {
        const sort: SortSpec = { column, dir };
        const all = await pageAll({ sort, limit: 37 });
        expect(all.map((r) => r.id)).toEqual(await oracle(sort));
      },
    );

    const filters: FilterClause[] = [
      { column: 'name', op: 'contains', value: 'n1' },
      { column: 'due', op: 'gte', value: '2026-01-10' },
    ];
    const filterSql = () => `${col('name')} ilike '%n1%' and (${col('due')} >= date '2026-01-10')`;
    test.each(SORT_COLUMNS.flatMap((c) => DIRS.map((d) => [c, d] as const)))(
      'with filters and limit 2, %s %s yields every matching row exactly once',
      async (column, dir) => {
        const sort: SortSpec = { column, dir };
        const all = await pageAll({ sort, filters, limit: 2 });
        const expected = await oracle(sort, filterSql());
        expect(expected.length).toBeGreaterThan(10);
        expect(all.map((r) => r.id)).toEqual(expected);
      },
    );

    test.each(DIRS)('a page boundary exactly between the non-null and null segments (amount %s)', async (dir) => {
      const sort: SortSpec = { column: 'amount', dir };
      const [{ n }] = await adminSql<{ n: string }>(`select count(*) n from ${rel} where ${col('amount')} is not null and archived_at is null`);
      const nonNull = Number(n);
      const { rows, pages } = await walk({ sort, limit: nonNull });
      expect(pages[0]).toBe(nonNull);
      expect(rows[nonNull - 1]!.values.amount).not.toBeNull();
      expect(rows[nonNull]!.values.amount).toBeNull(); // second page starts in the null tail
      expect(rows.map((r) => r.id)).toEqual(await oracle(sort));
      // and one short of / one past the boundary
      for (const limit of [nonNull - 1, nonNull + 1]) expect((await pageAll({ sort, limit })).map((r) => r.id)).toEqual(await oracle(sort));
    });

    test('a filtered walk whose page size divides the non-null count ends its non-null part on a boundary', async () => {
      const sort: SortSpec = { column: 'amount', dir: 'asc' };
      const fl: FilterClause[] = [{ column: 'name', op: 'starts', value: 'n1' }];
      const where = `${col('name')} ilike 'n1%'`;
      const [{ n }] = await adminSql<{ n: string }>(
        `select count(*) n from ${rel} where ${where} and ${col('amount')} is not null and archived_at is null`,
      );
      const all = await pageAll({ sort, filters: fl, limit: Number(n) });
      expect(all.map((r) => r.id)).toEqual(await oracle(sort, where));
    });

    test('a row inserted before the cursor mid-paging is not repeated or skipped for rows after it', async () => {
      const sort: SortSpec = { column: 'amount', dir: 'asc' };
      const first = await list({ sort, limit: 7 });
      const [inserted] = await adminSql<{ id: string }>(`insert into ${rel} (${col('name')}, ${col('amount')}) values ('late', 0) returning id`);
      try {
        const rest = await pageAll({
          sort,
          limit: 7,
          after: first.nextCursor!,
        });
        const ids = [...first.rows, ...rest].map((r) => r.id);
        expect(new Set(ids).size).toBe(ids.length);
        const expected = (await oracle(sort)).filter((id) => id !== inserted!.id);
        expect(ids).toEqual(expected);
      } finally {
        await adminSql(`delete from ${rel} where id = $1`, [inserted!.id]);
      }
    });

    test('default sort is row_no desc; last page has nextCursor null', async () => {
      const p = await list({ limit: 500 });
      expect(p.rows[0]!.rowNo).toBeGreaterThan(p.rows[1]!.rowNo);
      expect(p.nextCursor).toBeNull();
      expect(p.rows.length).toBe(EXTRA + 5);
    });

    test('a page shorter than the limit has no cursor; a page exactly full but last has none either', async () => {
      const one = await list({
        filters: [{ column: 'name', op: 'eq', value: 'apple' }],
        limit: 1,
      });
      expect(one.rows.length).toBe(1);
      expect(one.nextCursor).toBeNull();
      const two = await list({
        filters: [{ column: 'name', op: 'in', value: ['apple', 'grape'] }],
        limit: 2,
      });
      expect(two.rows.length).toBe(2);
      expect(two.nextCursor).toBeNull();
    });

    test('sort by text, date, checkbox, select, member, link (by id), datetime and price works; multi_select and file refused', async () => {
      for (const column of ['name', 'due', 'done', 'stage', 'owner', 'vendor', 'at', 'price', 'approval', 'created_at']) {
        for (const dir of DIRS) {
          const sort: SortSpec = { column, dir };
          const all = await pageAll({ sort, limit: 50 });
          expect(all.map((r) => r.id)).toEqual(await oracle(sort));
        }
      }
      await expect(list({ sort: { column: 'tags', dir: 'asc' } })).rejects.toMatchObject({ code: 'invalid_filter' });
      await expect(list({ sort: { column: 'doc', dir: 'asc' } })).rejects.toMatchObject({ code: 'invalid_filter' });
    });

    test('unknown sort column is unknown_column', async () =>
      await expect(list({ sort: { column: 'nope', dir: 'asc' } })).rejects.toMatchObject({ code: 'unknown_column' }));

    test('timestamptz cursors keep microseconds', async () => {
      const [r] = await adminSql<{ id: string }>(
        `insert into ${rel} (${col('name')}, ${col('at')}) values ('us1', '2031-01-01T00:00:00.000001Z'), ('us2', '2031-01-01T00:00:00.000002Z') returning id`,
      );
      try {
        // Only the two rows 1 µs apart are walked (page size 1, so the cursor sits between them): a whole-table walk at
        // page size 1 was ~260 list calls (~27 s, near the suite timeout under load).
        const sort: SortSpec = { column: 'at', dir: 'desc' };
        const filters: FilterClause[] = [{ column: 'at', op: 'gte', value: '2030-12-31T00:00:00Z' }];
        const all = await pageAll({ sort, filters, limit: 1 });
        expect(all.map((x) => x.id)).toEqual(await oracle(sort, `${col('at')} >= '2030-12-31T00:00:00Z'`));
        expect(all).toHaveLength(2);
      } finally {
        await adminSql(`delete from ${rel} where ${col('name')} in ('us1','us2')`);
      }
      expect(r).toBeDefined();
    });

    test.each(DIRS)('numeric cursors keep full precision (values equal as floats, amount %s)', async (dir) => {
      const big = '10000000000000000000000';
      await adminSql(
        `insert into ${rel} (${col('name')}, ${col('amount')})
         values ('p1', ${big}.000000000000000001), ('p2', ${big}.000000000000000002), ('p3', ${big}.000000000000000001), ('p4', ${big}.000000000000000003)`,
      );
      try {
        const sort: SortSpec = { column: 'amount', dir };
        const filters: FilterClause[] = [{ column: 'amount', op: 'gte', value: 1e22 }];
        const all = await pageAll({ sort, filters, limit: 1 });
        expect(all.map((x) => x.id)).toEqual(await oracle(sort, `${col('amount')} >= 1e22`));
        expect(all).toHaveLength(4);
      } finally {
        await adminSql(`delete from ${rel} where ${col('name')} in ('p1','p2','p3','p4')`);
      }
    });

    test('rows inserted after the cursor (non-null and null) mid-walk: every original row exactly once', async () => {
      const sort: SortSpec = { column: 'amount', dir: 'desc' };
      const before = await oracle(sort);
      const first = await list({ sort, limit: 11 });
      // after the cursor in desc order: a small amount, a null (joins the null tail), and a tie with the cursor value
      const inserted = await adminSql<{ id: string }>(
        `insert into ${rel} (${col('name')}, ${col('amount')}) values ('late1', -5), ('late2', null), ('late3', 1) returning id`,
      );
      try {
        const rest = await pageAll({ sort, limit: 11, after: first.nextCursor! });
        const ids = [...first.rows, ...rest].map((r) => r.id);
        expect(new Set(ids).size).toBe(ids.length);
        const newIds = new Set(inserted.map((r) => r.id));
        expect(ids.filter((id) => !newIds.has(id))).toEqual(before);
      } finally {
        await adminSql(`delete from ${rel} where id = any($1::uuid[])`, [inserted.map((r) => r.id)]);
      }
    });
  });

  describe('forged cursors', () => {
    const ID = '00000000-0000-4000-8000-000000000001';
    const forged = (sort: SortSpec, value: unknown, id = ID) => list({ sort, after: encodeCursor({ value, id, sort }), limit: 5 });

    test.each([
      [{ column: 'amount', dir: 'asc' }, 'abc'],
      [{ column: 'amount', dir: 'asc' }, {}],
      [{ column: 'amount', dir: 'asc' }, true],
      [{ column: 'amount', dir: 'asc' }, '1; drop table x'],
      [{ column: 'row_no', dir: 'desc' }, 1.5],
      [{ column: 'row_no', dir: 'desc' }, '99999999999999999999999'],
      [{ column: 'row_no', dir: 'desc' }, 'x'],
      [{ column: 'due', dir: 'asc' }, 'not a date'],
      [{ column: 'due', dir: 'asc' }, '2026-02-30'],
      [{ column: 'due', dir: 'asc' }, 5],
      [{ column: 'at', dir: 'asc' }, 'yesterday'],
      [{ column: 'due', dir: 'asc' }, '0000-01-01'],
      [{ column: 'at', dir: 'asc' }, '0000-01-01T00:00:00Z'],
      [{ column: 'at', dir: 'desc' }, '2026-01-01T00:00:00+23:00'],
      [{ column: 'amount', dir: 'asc' }, '1e99999'],
      [{ column: 'name', dir: 'asc' }, 5],
      [{ column: 'name', dir: 'asc' }, 'a\u0000b'],
      [{ column: 'done', dir: 'asc' }, 'true'],
      [{ column: 'owner', dir: 'asc' }, 'not-a-uuid'],
    ] as [SortSpec, unknown][])(
      '%j with value %j is invalid_cursor, not a cast error',
      async (sort, value) =>
        await expect(forged(sort, value)).rejects.toMatchObject({
          code: 'invalid_cursor',
        }),
    );

    test('a cursor for another sort, a non-uuid id and garbage are invalid_cursor', async () => {
      const other: SortSpec = { column: 'name', dir: 'asc' };
      await expect(
        list({
          sort: { column: 'amount', dir: 'asc' },
          after: encodeCursor({ value: 'x', id: ID, sort: other }),
        }),
      ).rejects.toMatchObject({ code: 'invalid_cursor' });
      await expect(forged({ column: 'amount', dir: 'asc' }, 1, 'nope')).rejects.toMatchObject({ code: 'invalid_cursor' });
      await expect(list({ after: '%%%' })).rejects.toMatchObject({
        code: 'invalid_cursor',
      });
    });

    test('well-formed values of every family are accepted', async () => {
      await expect(forged({ column: 'amount', dir: 'asc' }, 20)).resolves.toBeDefined();
      await expect(forged({ column: 'amount', dir: 'asc' }, '20.5')).resolves.toBeDefined();
      await expect(forged({ column: 'amount', dir: 'asc' }, null)).resolves.toBeDefined();
      await expect(forged({ column: 'due', dir: 'asc' }, '2026-09-21')).resolves.toBeDefined();
      await expect(forged({ column: 'at', dir: 'asc' }, '2026-09-21T10:00:00.123456Z')).resolves.toBeDefined();
      await expect(forged({ column: 'done', dir: 'asc' }, false)).resolves.toBeDefined();
      await expect(forged({ column: 'owner', dir: 'asc' }, SEED.users.alice)).resolves.toBeDefined();
      await expect(forged({ column: 'row_no', dir: 'desc' }, '3')).resolves.toBeDefined();
    });
  });

  describe('total', () => {
    test('exact count when the estimate is small', async () =>
      expect(await list({ filters: [{ column: 'amount', op: 'eq', value: 1 }] })).toMatchObject({ total: 83, totalIsEstimate: false }));

    test('estimate above exactCountMax is flagged', async () => {
      await adminSql(`analyze ${rel}`);
      const r = await list({}, { exactCountMax: 10 });
      expect(r.totalIsEstimate).toBe(true);
      expect(r.total).toBeGreaterThan(0);
      const filtered = await list({ filters: [{ column: 'amount', op: 'eq', value: 1 }] }, { exactCountMax: 10 });
      expect(filtered.totalIsEstimate).toBe(true);
      expect(filtered.total).toBeGreaterThan(0);
    });

    // The exact count is bounded: `count(*)` over at most exactCountMax + 1 rows. Reaching the bound means "more than exactCountMax":
    // the answer is then an estimate, never below exactCountMax + 1 (an exact-looking under-estimate is impossible).
    test('bounded count: a filter matching at most exactCountMax rows is exact', async () => {
      await adminSql(`analyze ${rel}`);
      const none = await list({ filters: [{ column: 'name', op: 'eq', value: 'no-such-name' }] }, { exactCountMax: 3 });
      expect(none).toMatchObject({ total: 0, totalIsEstimate: false });
    });

    test('bounded count: a filter matching more than exactCountMax rows reports an estimate of at least exactCountMax + 1', async () => {
      await adminSql(`analyze ${rel}`);
      // 250+ rows match; the planner is not asked to guess well, whatever it says the total must not look exact or fall under the bound
      const filters = [
        { column: 'amount', op: 'gte', value: 1 },
        { column: 'name', op: 'contains', value: 'n' },
      ] as ListRowsQuery['filters'];
      const r = await list({ filters }, { exactCountMax: 3 });
      expect(r.totalIsEstimate).toBe(true);
      expect(r.total).toBeGreaterThanOrEqual(4);
    });

    test('bounded count: an under-estimating planner is lifted to exactCountMax + 1 and flagged', async () => {
      // `(row_no % 1) = 0` is opaque to the planner (default 0.5% selectivity -> estimate 1) but true for every row
      const where = sql<SqlBool>`(r.archived_at is null and (r.row_no % 1) = 0)`;
      const r = await t.app.get(DbService).withTenant(ctx(), (tx) =>
        computeTotal(tx, { rel, where, hasFilters: true }, { exactCountMax: 3, countTimeoutMs: 1500 }),
      );
      expect(r).toEqual({ total: 4, totalIsEstimate: true });
    });

    test('unfiltered small table is counted exactly', async () => {
      await adminSql(`analyze ${rel}`);
      expect(await list({})).toMatchObject({
        total: EXTRA + 5,
        totalIsEstimate: false,
      });
    });

    test('count timeout falls back to the estimate without failing the page', async () => {
      const r = await list({ filters: [{ column: 'name', op: 'contains', value: 'a' }] }, { countTimeoutMs: 1, forceSlowCount: true });
      expect(r.rows.length).toBeGreaterThan(0);
      expect(r.totalIsEstimate).toBe(true);
    });

    test('list statement timeout -> statement_timeout', async () =>
      await expect(list({}, { statementTimeoutMs: 1, forceSlowList: true })).rejects.toMatchObject({ code: 'statement_timeout' }));

    test('the test-only slow flags are refused outside NODE_ENV=test', () => {
      const env = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      try {
        expect(() => service({ forceSlowCount: true })).toThrow();
      } finally {
        process.env.NODE_ENV = env;
      }
    });
  });

  describe('search', () => {
    const names = async (filters: FilterClause[], q: Partial<ListRowsQuery> = {}) =>
      (await list({ filters, ...q })).rows.map((r) => String(r.values.name));

    test('trigram search over search_text, case-insensitive', async () => expect(await names([], { search: 'YELLOW' })).toEqual(['banana']));
    test('search AND filters', async () => expect(await names([{ column: 'amount', op: 'eq', value: 30 }], { search: 'apple' })).toEqual(['Apple pie']));
    test('search matches any searchable column (email, url, phone, long_text, select) and multi_select elements', async () => {
      expect(await names([], { search: 'grape@' })).toEqual(['grape']);
      expect(await names([], { search: 'apple.example.io' })).toEqual(['apple']);
      expect(await names([], { search: '555-0200' })).toEqual(['grape']);
      expect(await names([], { search: 'dessert' })).toEqual(['Apple pie']);
      expect(await names([], { search: 'x z' })).toEqual(['Apple pie']); // the multi_select elements, joined by a space
    });
    test('search escapes % and _ and \\', async () => {
      expect(await names([], { search: '%%%' })).toEqual([]);
      expect(await names([], { search: '___' })).toEqual([]);
      expect(await names([], { search: 'ext_100' })).toEqual(['Apple pie']); // literal underscore
      expect(await names([], { search: 'ext%100' })).toEqual([]); // % is not a wildcard
      expect(await names([], { search: 'x_y' })).toEqual([]); // _ does not match the backslash of 'x\y'
      expect(await names([], { search: 'x\\y' })).toEqual(['']); // the backslash itself is literal
    });
    test('a three-character term works', async () => expect(await names([], { search: 'red' })).toEqual(['apple']));
    test('total reflects the search, with and without other filters', async () => {
      expect(await list({ search: 'apple' })).toMatchObject({ total: 2, totalIsEstimate: false });
      expect(await list({ search: 'apple', filters: [{ column: 'amount', op: 'eq', value: 30 }] })).toMatchObject({ total: 1, totalIsEstimate: false });
      expect(await list({ search: 'nothing-like-this' })).toMatchObject({ total: 0, rows: [] });
    });
    test('search + sort + paging (limit 1) walks every matching row exactly once', async () => {
      for (const sort of [{ column: 'row_no', dir: 'desc' }, { column: 'amount', dir: 'asc' }, { column: 'name', dir: 'desc' }] as SortSpec[]) {
        const all = await pageAll({ search: 'example', sort, limit: 1 });
        expect(all.map((r) => r.id)).toEqual(await oracle(sort, `search_text ilike '%example%'`));
        expect(all.map((r) => String(r.values.name)).sort()).toEqual(['apple', 'grape']);
      }
      const withFilter = await pageAll({ search: 'apple', filters: [{ column: 'done', op: 'is_true' }], limit: 1 });
      expect(withFilter.map((r) => r.values.name)).toEqual(['Apple pie', 'apple']);
    });
  });
});

// Task 6: compoundPageSql straight against the database, with the order taken from SQL itself.
describe('[query] compound OR-chain', () => {
  const dirs = ['asc', 'desc'] as const;
  const combos: SortSpec[][] = [];
  for (const d1 of dirs) for (const d2 of dirs) combos.push([{ column: 'amount', dir: d1 }, { column: 'name', dir: d2 }]);
  for (const d1 of dirs) for (const d2 of dirs) combos.push([{ column: 'due', dir: d1 }, { column: 'amount', dir: d2 }]);
  for (const [d1, d2, d3] of [['asc', 'desc', 'asc'], ['desc', 'asc', 'desc'], ['desc', 'desc', 'desc']] as const)
    combos.push([{ column: 'amount', dir: d1 }, { column: 'due', dir: d2 }, { column: 'name', dir: d3 }]);
  combos.push([{ column: 'due', dir: 'desc' }, { column: 'row_no', dir: 'asc' }]);
  // non-null key 1 with nulls in keys 2 and 3, and boolean / timestamptz / text keys
  combos.push([{ column: 'amount', dir: 'asc' }, { column: 'name', dir: 'desc' }, { column: 'at', dir: 'asc' }]);
  combos.push([{ column: 'done', dir: 'desc' }, { column: 'at', dir: 'desc' }, { column: 'name', dir: 'asc' }]);
  combos.push([{ column: 'at', dir: 'asc' }, { column: 'done', dir: 'asc' }, { column: 'name', dir: 'desc' }]);
  combos.push([{ column: 'name', dir: 'desc' }, { column: 'at', dir: 'asc' }, { column: 'done', dir: 'desc' }]);

  async function walkCompound(sorts: SortSpec[], limit: number): Promise<string[]> {
    const ids: string[] = [];
    let cursor: { values: (string | boolean | null)[]; id: string } | null = null;
    for (let guard = 0; guard < 1000; guard++) {
      const stmt = compoundPageSql({
        meta, sorts, cursor, fetch: limit + 1, selects: [sql.ref('r.id')], from: sql.raw(rel), base: sql<SqlBool>`r.archived_at is null`,
      });
      const fetched = await t.app.get(DbService).withTenant(ctx(), async (tx) => (await stmt.execute(tx)).rows as { id: string; __k1?: unknown }[]);
      ids.push(...fetched.slice(0, limit).map((r) => r.id));
      const next = nextCursorOf(fetched, sorts, limit);
      if (next === null) return ids;
      cursor = parseCompoundCursor(meta, sorts, next);
    }
    throw new Error('walkCompound: no last page');
  }

  async function compoundOracle(sorts: SortSpec[], where = 'true'): Promise<string[]> {
    const by = sorts.map((s) => `${s.column === 'row_no' ? 'row_no' : col(s.column)} ${s.dir} nulls last`);
    const last = sorts[sorts.length - 1]!.dir;
    const rows = await adminSql<{ id: string }>(`select id from ${rel} where archived_at is null and ${where} order by ${by.join(', ')}, id ${last}`);
    return rows.map((r) => r.id);
  }

  test.each(combos.map((c) => [c.map((s) => `${s.column} ${s.dir}`).join(', '), c] as const))(
    'pages every row once, in oracle order, with mixed directions and nulls: %s',
    async (_name, sorts) => {
      const want = await compoundOracle(sorts);
      for (const limit of [1, 7, 40]) {
        const got = await walkCompound(sorts, limit);
        expect(new Set(got).size).toBe(got.length);
        expect(got).toEqual(want);
      }
    },
  );

  describe('list with sorts', () => {
    const sorts: SortSpec[] = [{ column: 'amount', dir: 'desc' }, { column: 'name', dir: 'asc' }];
    test('[query] a two-key list pages to the end with no duplicates, in oracle order', async () => {
      const all = await pageAll({ sorts, limit: 11 });
      expect(new Set(all.map((r) => r.id)).size).toBe(all.length);
      expect(all.map((r) => r.id)).toEqual(await compoundOracle([...sorts]));
    });
    test('[query] sort and sorts together are refused', async () => {
      await expect(list({ sort: sorts[0]!, sorts })).rejects.toMatchObject({ code: 'invalid_filter' });
    });
    test('[query] compound cursor s mismatch: a one-key cursor is not accepted for a two-key sort, nor the reverse', async () => {
      const ID = '00000000-0000-4000-8000-000000000001';
      await expect(list({ sorts, after: encodeCursor({ value: '1', id: ID, sort: sorts[0]! }), limit: 5 })).rejects.toMatchObject({ code: 'invalid_cursor' });
      await expect(list({ sort: sorts[0]!, after: encodeCompoundCursor({ values: ['1', 'x'], id: ID, sorts }), limit: 5 })).rejects.toMatchObject({ code: 'invalid_cursor' });
      await expect(list({ sorts, after: encodeCompoundCursor({ values: ['abc', 'x'], id: ID, sorts }), limit: 5 })).rejects.toMatchObject({ code: 'invalid_cursor' });
    });
    test('an empty, over-long, duplicate or misordered sorts list is invalid_filter', async () => {
      const k = (column: string): SortSpec => ({ column, dir: 'asc' });
      for (const bad of [[], [k('amount'), k('name'), k('due'), k('at')], [k('amount'), k('amount')], [k('row_no'), k('name')]]) {
        await expect(list({ sorts: bad })).rejects.toMatchObject({ code: 'invalid_filter' });
      }
    });
    test('a hidden or unsortable key refuses the list', async () => {
      await expect(list({ sorts: [sorts[0]!, { column: 'tags', dir: 'asc' }] })).rejects.toMatchObject({ code: 'invalid_filter' });
    });
    test('filters apply with a two-key walk', async () => {
      const f: FilterClause[] = [{ column: 'name', op: 'contains', value: 'n1' }];
      const all = await pageAll({ sorts, filters: f, limit: 4 });
      const want = await compoundOracle([...sorts], `${col('name')} ilike '%n1%'`);
      expect(all.length).toBeGreaterThan(0);
      expect(all.map((r) => r.id)).toEqual(want);
    });
    test('search applies with a two-key walk', async () => {
      const all = await pageAll({ sorts, search: 'n1', limit: 4 });
      const want = await compoundOracle([...sorts], `${col('name')} ilike '%n1%'`);
      expect(all.length).toBeGreaterThan(0);
      expect(all.map((r) => r.id)).toEqual(want);
    });
  });
});
