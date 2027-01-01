import { encodeFilters, type FilterClause, type TableMeta } from '@wb/types';
import type { TenantContext } from '../../src/common/request-context';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, sql } from 'kysely';
import { DbService } from '../../src/db/db.service';
import { compileFilters } from '../../src/modules/rows/query/filter-compiler';
import { parseListRowsParams } from '../../src/modules/rows/query/params';
import { QueryService } from '../../src/modules/rows/query/query.service';
import { TableCatalog } from '../../src/modules/tables/table-catalog';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces } from '../support/factories';
import { as } from '../support/http';
import { makeQueryFixture, seedQueryRows, type QueryFixture } from '../support/query-fixture';
import { SEED } from '../support/tokens';

// track-b-query.md Task 3: the query fixture (apps/server/test/support/query-fixture.ts) and the text-type filter
// compiler (filter-compiler.ts) through a first QueryService.list (filters + fixed order by row_no, no paging yet).

let t: TestApp;
let fx: QueryFixture;

beforeAll(async () => {
  t = await createTestApp();
  fx = await makeQueryFixture();
  await seedQueryRows(fx);
});

afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
});

function ctx(): TenantContext {
  return { workspaceId: fx.ws, actor: { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} }, requestId: 'req-query-filters' };
}

async function itemsMeta(): Promise<TableMeta> {
  return t.app.get(DbService).withTenant(ctx(), (tx) => t.app.get(TableCatalog).load(tx, fx.itemsId));
}

/** `name ?? '∅'`, `''` rendered as `''` (plan Task 3 Step 1), sorted with the plain code-unit `.sort()`. */
const label = (name: unknown): string => (name === null || name === undefined ? '∅' : name === '' ? "''" : String(name));

async function names(filters: FilterClause[], opts: { tz?: string } = {}): Promise<string[]> {
  const meta = await itemsMeta();
  const result = await t.app.get(QueryService).list(ctx(), meta, { filters, tz: opts.tz ?? 'UTC' });
  return result.rows.map((r) => label(r.values.name)).sort();
}

describe('[query] text filters and empty semantics', () => {
  test('contains is case-insensitive', async () => expect(await names([{ column: 'name', op: 'contains', value: 'APP' }])).toEqual(['Apple pie', 'apple']));
  test('not_contains includes empty cells', async () =>
    expect(await names([{ column: 'name', op: 'not_contains', value: 'app' }])).toEqual(["''", 'banana', 'grape']));
  test('eq is case-insensitive exact; neq includes empty', async () => {
    expect(await names([{ column: 'name', op: 'eq', value: 'Apple' }])).toEqual(['apple']);
    expect(await names([{ column: 'name', op: 'neq', value: 'apple' }])).toEqual(["''", 'Apple pie', 'banana', 'grape']);
  });
  test('starts / ends', async () => {
    expect(await names([{ column: 'name', op: 'starts', value: 'ap' }])).toEqual(['Apple pie', 'apple']);
    expect(await names([{ column: 'name', op: 'ends', value: 'pe' }])).toEqual(['grape']);
  });
  test('is_empty covers null and empty string', async () => expect(await names([{ column: 'notes', op: 'is_empty' }])).toEqual(["''", 'grape']));
  test('is_not_empty excludes both', async () => expect(await names([{ column: 'notes', op: 'is_not_empty' }])).toEqual(['Apple pie', 'apple', 'banana']));
  test('text list toggle: in with null matches empty', async () =>
    expect(await names([{ column: 'notes', op: 'in', value: ['yellow', null] }])).toEqual(["''", 'banana', 'grape']));
  test('LIKE metacharacters are literal', async () => expect(await names([{ column: 'name', op: 'contains', value: '%' }])).toEqual([]));
  test('injection attempt in a value is data', async () =>
    expect(await names([{ column: 'name', op: 'eq', value: "x'); drop table items; --" }])).toEqual([]));
});

describe('[query] extra text filter cases', () => {
  test('_ and \\ LIKE metacharacters are literal, not wildcards', async () => {
    // unescaped, '_' (any single char) would match every non-null phone; unescaped '\' would match none of them —
    // either bug would miss this row or over-match, so this pins the escaping rather than a coincidental result.
    expect(await names([{ column: 'phone', op: 'contains', value: '_' }])).toEqual(['Apple pie']);
    expect(await names([{ column: 'phone', op: 'contains', value: '\\' }])).toEqual(["''"]);
  });
  test('starts / ends / contains work on email, url and phone too', async () => {
    expect(await names([{ column: 'email', op: 'starts', value: 'apple' }])).toEqual(['apple']);
    expect(await names([{ column: 'site', op: 'ends', value: '.io' }])).toEqual(['apple']);
    expect(await names([{ column: 'phone', op: 'contains', value: '0100' }])).toEqual(['apple']);
  });
  test('not_contains on a null cell includes it', async () =>
    expect(await names([{ column: 'email', op: 'not_contains', value: 'apple' }])).toEqual(["''", 'Apple pie', 'banana', 'grape']));
  test('not_in includes empty cells unless the list names (Empty)', async () => {
    expect(await names([{ column: 'notes', op: 'not_in', value: ['yellow'] }])).toEqual(["''", 'Apple pie', 'apple', 'grape']);
    expect(await names([{ column: 'notes', op: 'not_in', value: ['yellow', null] }])).toEqual(['Apple pie', 'apple']);
    expect(await names([{ column: 'notes', op: 'not_in', value: [null] }])).toEqual(['Apple pie', 'apple', 'banana']);
  });
});

// track-b-query.md Task 4: range filters (number, currency, date, datetime, auto_number, created_at, updated_at) and
// relative dates. `now` is injected through QueryService.withTuning({ clock }): 2026-09-26T19:30Z is 01:00 on the 27th
// in Asia/Kolkata and still the 26th in UTC.
describe('[query] range filters', () => {
  const FIXED_NOW = new Date('2026-09-26T19:30:00Z');
  beforeAll(() => {
    t.app.get(QueryService).withTuning({ clock: () => FIXED_NOW });
  });
  afterAll(() => {
    t.app.get(QueryService).withTuning({ clock: () => new Date() });
  });

  test('number eq/neq (neq includes empty)/gt/gte/lt/lte', async () => {
    expect(await names([{ column: 'amount', op: 'eq', value: 20 }])).toEqual(["''", 'grape']);
    expect(await names([{ column: 'amount', op: 'neq', value: 20 }])).toEqual(['Apple pie', 'apple', 'banana']);
    expect(await names([{ column: 'amount', op: 'gt', value: 10 }])).toEqual(["''", 'Apple pie', 'grape']);
    expect(await names([{ column: 'amount', op: 'lte', value: 10 }])).toEqual(['apple']);
  });
  test('between is inclusive; empty excluded', async () =>
    expect(await names([{ column: 'amount', op: 'between', value: [10, 20] }])).toEqual(["''", 'apple', 'grape']));
  test('currency compares as numeric(18,2)', async () => expect(await names([{ column: 'price', op: 'gte', value: 10 }])).toEqual(["''", 'Apple pie', 'grape']));
  test('date eq and relative today (IST viewer)', async () => {
    expect(await names([{ column: 'due', op: 'eq', value: '2026-09-27' }])).toEqual(['grape']);
    expect(await names([{ column: 'due', op: 'eq', value: { relative: 'today' } }], { tz: 'Asia/Kolkata' })).toEqual(['grape']);
    expect(await names([{ column: 'due', op: 'eq', value: { relative: 'today' } }], { tz: 'UTC' })).toEqual([]);
  });
  test("datetime today uses the viewer's zone", async () => {
    expect(await names([{ column: 'at', op: 'eq', value: { relative: 'today' } }], { tz: 'Asia/Kolkata' })).toEqual(['apple', 'grape']); // 01:30 and 15:30 IST on the 27th
    expect(await names([{ column: 'at', op: 'eq', value: { relative: 'today' } }], { tz: 'UTC' })).toEqual(['apple']);
  });
  test('relative ranges: last_7_days, this_month; between with a relative end', async () => {
    expect(await names([{ column: 'due', op: 'eq', value: { relative: 'last_7_days' } }], { tz: 'Asia/Kolkata' })).toEqual(['apple', 'grape']);
    expect(await names([{ column: 'due', op: 'eq', value: { relative: 'this_month' } }], { tz: 'Asia/Kolkata' })).toEqual(['Apple pie', 'apple', 'grape']);
    expect(await names([{ column: 'due', op: 'between', value: ['2026-09-01', { relative: 'today' }] }], { tz: 'Asia/Kolkata' })).toEqual(['Apple pie', 'apple', 'grape']);
  });
  test('neq relative means outside the range or empty', async () =>
    expect(await names([{ column: 'due', op: 'neq', value: { relative: 'this_month' } }], { tz: 'Asia/Kolkata' })).toEqual(["''", 'banana']));
  test('relative lt / lte / gt / gte: before, through, after and from the range; empty excluded', async () => {
    const due = (op: 'lt' | 'lte' | 'gt' | 'gte', relative: string) => names([{ column: 'due', op, value: { relative } }], { tz: 'Asia/Kolkata' });
    // IST today is 2026-09-27, grape's due date
    expect(await due('lt', 'today')).toEqual(['Apple pie', 'apple']);
    expect(await due('lte', 'today')).toEqual(['Apple pie', 'apple', 'grape']);
    expect(await due('gt', 'today')).toEqual(["''"]);
    expect(await due('gte', 'today')).toEqual(["''", 'grape']);
    // a range of several days: through its last day, after its last day
    expect(await due('lte', 'this_month')).toEqual(['Apple pie', 'apple', 'grape']);
    expect(await due('gt', 'this_month')).toEqual(["''"]);
    expect(await due('lt', 'this_month')).toEqual([]);
    // an instant column uses the same local midnights
    expect(await names([{ column: 'at', op: 'lt', value: { relative: 'today' } }], { tz: 'Asia/Kolkata' })).toEqual(['Apple pie']);
    expect(await names([{ column: 'at', op: 'gt', value: { relative: 'today' } }], { tz: 'Asia/Kolkata' })).toEqual(["''"]);
  });
  test('system columns: row_no gt, created_at gte', async () => expect((await names([{ column: 'row_no', op: 'gt', value: 3 }])).length).toBe(2));

  // extras
  test('date gte / lt / plain between (upper bound inclusive); empty excluded', async () => {
    expect(await names([{ column: 'due', op: 'gte', value: '2026-09-21' }])).toEqual(["''", 'apple', 'grape']);
    expect(await names([{ column: 'due', op: 'lt', value: '2026-09-21' }])).toEqual(['Apple pie']);
    expect(await names([{ column: 'due', op: 'between', value: ['2026-09-21', '2026-09-27'] }])).toEqual(['apple', 'grape']);
  });
  test('datetime gt/lte are instants; plain between is inclusive at both ends', async () => {
    expect(await names([{ column: 'at', op: 'gt', value: '2026-09-26T20:00:00Z' }])).toEqual(["''", 'grape']);
    expect(await names([{ column: 'at', op: 'lte', value: '2026-09-26T20:00:00Z' }])).toEqual(['Apple pie', 'apple']);
    expect(await names([{ column: 'at', op: 'between', value: ['2026-09-26T20:00:00Z', '2026-09-27T10:00:00Z'] }])).toEqual(['apple', 'grape']);
    // an offset-carrying instant: 2026-09-27T01:30:00+05:30 is 2026-09-26T20:00:00Z
    expect(await names([{ column: 'at', op: 'eq', value: '2026-09-27T01:30:00+05:30' }])).toEqual(['apple']);
  });
  test('between with a relative low end takes from; a relative high end is exclusive of to', async () => {
    expect(await names([{ column: 'due', op: 'between', value: [{ relative: 'this_month' }, '2026-10-05'] }], { tz: 'Asia/Kolkata' })).toEqual(["''", 'Apple pie', 'apple', 'grape']);
    expect(await names([{ column: 'at', op: 'between', value: ['2026-09-26T00:00:00Z', { relative: 'today' }] }], { tz: 'Asia/Kolkata' })).toEqual(['apple', 'grape']);
    // toTs for "today" in IST is 2026-09-27T18:30:00Z, exclusive
    expect(await names([{ column: 'at', op: 'between', value: ['2026-09-27T10:00:00Z', { relative: 'today' }] }], { tz: 'Asia/Kolkata' })).toEqual(['grape']);
  });
  test('relative neq on a datetime: outside the range or empty', async () =>
    expect(await names([{ column: 'at', op: 'neq', value: { relative: 'today' } }], { tz: 'Asia/Kolkata' })).toEqual(["''", 'Apple pie', 'banana']));
  test('row_no between is inclusive', async () => expect(await names([{ column: 'row_no', op: 'between', value: [2, 3] }])).toEqual(['banana', 'grape']));
  test('created_at / updated_at: absolute ranges and a relative value', async () => {
    expect((await names([{ column: 'created_at', op: 'gte', value: '2020-01-01T00:00:00Z' }])).length).toBe(5);
    expect(await names([{ column: 'created_at', op: 'lt', value: '2020-01-01T00:00:00Z' }])).toEqual([]);
    expect((await names([{ column: 'updated_at', op: 'between', value: ['2020-01-01T00:00:00Z', '2999-01-01T00:00:00Z'] }])).length).toBe(5);
    // rows were created "now" (real clock); the injected clock is in the past, so today matches none and neq matches all
    expect(await names([{ column: 'created_at', op: 'eq', value: { relative: 'today' } }])).toEqual([]);
    expect((await names([{ column: 'created_at', op: 'neq', value: { relative: 'today' } }])).length).toBe(5);
    t.app.get(QueryService).withTuning({ clock: () => new Date() });
    try {
      expect((await names([{ column: 'created_at', op: 'eq', value: { relative: 'last_7_days' } }])).length).toBe(5);
    } finally {
      t.app.get(QueryService).withTuning({ clock: () => FIXED_NOW });
    }
  });
  // review additions (Task 4)
  test('between with a bare {relative} value (accepted by params) is the whole range', async () => {
    const meta = await itemsMeta();
    const q = parseListRowsParams({ filters: encodeFilters([{ column: 'at', op: 'between', value: { relative: 'today' } }]), tz: 'Asia/Kolkata' }, meta, { tz: 'UTC' });
    expect((q.filters[0] as FilterClause).value).toEqual({ relative: 'today' });
    expect(await names(q.filters as FilterClause[], { tz: 'Asia/Kolkata' })).toEqual(['apple', 'grape']);
    expect(await names([{ column: 'due', op: 'between', value: { relative: 'this_month' } }], { tz: 'Asia/Kolkata' })).toEqual(['Apple pie', 'apple', 'grape']);
  });
  test('a relative high end excludes a row exactly at to (date and datetime)', async () => {
    // IST yesterday = [09-26, 09-27): grape's due 2026-09-27 is exactly toDate.
    expect(await names([{ column: 'due', op: 'between', value: ['2026-09-01', { relative: 'yesterday' }] }], { tz: 'Asia/Kolkata' })).toEqual(['Apple pie', 'apple']);
    // UTC at 2026-10-05T12:00Z: yesterday ends (exclusive) and today starts (inclusive) at 2026-10-05T00:00Z, exactly
    // the '' row's `at`.
    t.app.get(QueryService).withTuning({ clock: () => new Date('2026-10-05T12:00:00Z') });
    try {
      expect(await names([{ column: 'at', op: 'between', value: ['2026-09-01T00:00:00Z', { relative: 'yesterday' }] }])).toEqual(['apple', 'grape']);
      expect(await names([{ column: 'at', op: 'eq', value: { relative: 'yesterday' } }])).toEqual([]);
      expect(await names([{ column: 'at', op: 'eq', value: { relative: 'today' } }])).toEqual(["''"]);
    } finally {
      t.app.get(QueryService).withTuning({ clock: () => FIXED_NOW });
    }
  });
  test('a date-only value on a datetime is rejected by params', async () => {
    const meta = await itemsMeta();
    expect(() => parseListRowsParams({ filters: encodeFilters([{ column: 'at', op: 'eq', value: '2026-09-27' }]) }, meta, { tz: 'UTC' })).toThrow(
      expect.objectContaining({ code: 'invalid_filter' }),
    );
  });
  test('a zone-less datetime value is UTC even when the session TimeZone is not', async () => {
    const meta = await itemsMeta();
    const count = await t.app.get(DbService).withTenant(ctx(), async (tx) => {
      await sql`select set_config('TimeZone', 'Asia/Kolkata', true)`.execute(tx);
      const where = compileFilters(meta, [{ column: 'at', op: 'eq', value: '2026-09-26T20:00:00' }], { tz: 'UTC', now: FIXED_NOW });
      const rel = sql.raw(`"${meta.schema}"."${meta.physicalName}"`);
      return (await sql<{ n: number }>`select count(*)::int as n from ${rel} r where ${where}`.execute(tx)).rows[0]!.n;
    });
    expect(count).toBe(1); // apple at 2026-09-26T20:00Z; read as IST wall time it would match nothing
  });
  test('relative ranges crossing a DST change use each end\'s own offset (Europe/London)', async () => {
    // now = 2026-10-26 (BST ended 2026-10-25). last_month = Sep 1 00:00 BST (2026-08-31T23:00Z, inclusive) to
    // Oct 1 00:00 BST (2026-09-30T23:00Z); this_month = 2026-09-30T23:00Z to Nov 1 00:00 GMT (2026-11-01T00:00Z).
    t.app.get(QueryService).withTuning({ clock: () => new Date('2026-10-26T12:00:00Z') });
    try {
      expect(await names([{ column: 'at', op: 'eq', value: { relative: 'last_month' } }], { tz: 'Europe/London' })).toEqual(['Apple pie', 'apple', 'grape']);
      expect(await names([{ column: 'at', op: 'eq', value: { relative: 'last_month' } }], { tz: 'UTC' })).toEqual(['apple', 'grape']);
      expect(await names([{ column: 'at', op: 'eq', value: { relative: 'this_month' } }], { tz: 'Europe/London' })).toEqual(["''"]);
      expect(await names([{ column: 'at', op: 'neq', value: { relative: 'this_month' } }], { tz: 'Europe/London' })).toEqual(['Apple pie', 'apple', 'banana', 'grape']);
    } finally {
      t.app.get(QueryService).withTuning({ clock: () => FIXED_NOW });
    }
  });
  test('a relative value on a number is rejected by params', async () => {
    const meta = await itemsMeta();
    expect(() => parseListRowsParams({ filters: encodeFilters([{ column: 'amount', op: 'eq', value: { relative: 'today' } }]) }, meta, { tz: 'UTC' })).toThrow(
      expect.objectContaining({ code: 'invalid_filter' }),
    );
  });
});

// track-b-query.md Task 5: list, multi-select, checkbox and file filters; stacked AND.
describe('[query] list, multi-select, checkbox, file filters', () => {
  test('select in / not_in (not_in includes empty)', async () => {
    expect(await names([{ column: 'stage', op: 'in', value: ['a'] }])).toEqual(['Apple pie', 'apple']);
    expect(await names([{ column: 'stage', op: 'not_in', value: ['a', 'b'] }])).toEqual(["''", 'banana']);
  });
  test('(Empty) round trip: in [null] matches null cells', async () => expect(await names([{ column: 'stage', op: 'in', value: [null] }])).toEqual(['banana']));
  test('status filters by state key; in [null] = not started', async () => {
    expect(await names([{ column: 'approval', op: 'in', value: ['review'] }])).toEqual(["''", 'grape']);
    expect(await names([{ column: 'approval', op: 'in', value: [null] }])).toEqual(['banana']);
  });
  test('member in by user id', async () => expect(await names([{ column: 'owner', op: 'in', value: [SEED.users.carol] }])).toEqual(['Apple pie', 'apple']));
  test('link in by target row id (v2 bug: link treated as text)', async () => {
    expect(await names([{ column: 'vendor', op: 'in', value: [fx.vendorRows.V1] }])).toEqual(['Apple pie', 'apple']);
    expect(await names([{ column: 'vendor', op: 'not_in', value: [fx.vendorRows.V1] }])).toEqual(["''", 'banana', 'grape']);
    expect(await names([{ column: 'vendor', op: 'is_empty' }])).toEqual(['banana']);
  });
  test('multi_select has_any / has_all / has_none (includes empty) / is_empty covers {} and null', async () => {
    expect(await names([{ column: 'tags', op: 'has_any', value: ['z', 'y'] }])).toEqual(['Apple pie', 'apple', 'grape']);
    expect(await names([{ column: 'tags', op: 'has_all', value: ['x', 'y'] }])).toEqual(['apple']);
    expect(await names([{ column: 'tags', op: 'has_none', value: ['x'] }])).toEqual(["''", 'banana', 'grape']);
    expect(await names([{ column: 'tags', op: 'is_empty' }])).toEqual(["''", 'banana']);
  });
  test('checkbox is_true; is_false includes null', async () => {
    expect(await names([{ column: 'done', op: 'is_true' }])).toEqual(['Apple pie', 'apple']);
    expect(await names([{ column: 'done', op: 'is_false' }])).toEqual(["''", 'banana', 'grape']);
  });
  test('file is_empty / is_not_empty (null and [] are empty)', async () => expect(await names([{ column: 'doc', op: 'is_not_empty' }])).toEqual(['apple']));
  test('stacked AND: status = review AND amount = 20 AND owner in dave', async () =>
    expect(await names([{ column: 'approval', op: 'in', value: ['review'] }, { column: 'amount', op: 'eq', value: 20 }, { column: 'owner', op: 'in', value: [SEED.users.dave] }])).toEqual(["''", 'grape']));
  test('two clauses on one column are both applied', async () =>
    expect(await names([{ column: 'amount', op: 'gte', value: 10 }, { column: 'amount', op: 'lt', value: 30 }])).toEqual(["''", 'apple', 'grape']));
  test('the generic builder is the same model: HTTP ?filters= equals the service call', async () => {
    const filters: FilterClause[] = [{ column: 'amount', op: 'gte', value: 10 }, { column: 'tags', op: 'has_any', value: ['y', 'z'] }];
    const viaService = await names(filters);
    const r = await as('alice').get(`/v1/tables/${fx.itemsId}/rows`).query({ filters: encodeFilters(filters) });
    expect(r.status).toBe(200);
    expect((r.body.rows as { values: Record<string, unknown> }[]).map((x) => label(x.values.name)).sort()).toEqual(viaService);
    expect(viaService).toEqual(['Apple pie', 'apple', 'grape']);
  });

  test('[Q3] a relative neq is accepted over HTTP: "not today" is outside today or empty, the exact complement of eq today', async () => {
    const http = async (op: 'eq' | 'neq'): Promise<string[]> => {
      const r = await as('alice')
        .get(`/v1/tables/${fx.itemsId}/rows`)
        .query({ filters: encodeFilters([{ column: 'due', op, value: { relative: 'today' } }]), tz: 'UTC', limit: 100 });
      expect(r.status).toBe(200);
      return (r.body.rows as { values: Record<string, unknown> }[]).map((x) => label(x.values.name)).sort();
    };
    const [today, notToday] = [await http('eq'), await http('neq')];
    expect([...today, ...notToday].sort()).toEqual(await names([]));
    expect(today.filter((n) => notToday.includes(n))).toEqual([]);
    expect(notToday).toEqual(expect.arrayContaining(["''"])); // the row with an empty date is "not today"
  });
  test('over HTTP a relative value is accepted for before / after a date (#1026) and refused on a column that holds no date', async () => {
    const http = async (column: string) => {
      const r = await as('alice')
        .get(`/v1/tables/${fx.itemsId}/rows`)
        .query({ filters: encodeFilters([{ column, op: 'gt', value: { relative: 'today' } }]) });
      return [r.status, r.body.code];
    };
    expect(await http('due')).toEqual([200, undefined]);
    expect(await http('amount')).toEqual([422, 'invalid_filter']);
  });

  // extras
  test('single_select in with several values and null together', async () =>
    expect(await names([{ column: 'stage', op: 'in', value: ['b', 'c', null] }])).toEqual(["''", 'banana', 'grape']));
  test('single_select in is exact (Task 3b: options are exact strings); not_in naming (Empty) excludes empty cells', async () => {
    expect(await names([{ column: 'stage', op: 'in', value: ['A'] }])).toEqual([]);
    expect(await names([{ column: 'stage', op: 'not_in', value: ['a', null] }])).toEqual(["''", 'grape']);
  });
  test('link in with two vendors compares the target uuid', async () =>
    expect(await names([{ column: 'vendor', op: 'in', value: [fx.vendorRows.V1, fx.vendorRows.V3] }])).toEqual(["''", 'Apple pie', 'apple']));
  test('link / member in [null] matches null cells only', async () => {
    expect(await names([{ column: 'vendor', op: 'in', value: [null] }])).toEqual(['banana']);
    expect(await names([{ column: 'owner', op: 'in', value: [null, SEED.users.dave] }])).toEqual(["''", 'banana', 'grape']);
    expect(await names([{ column: 'owner', op: 'not_in', value: [SEED.users.dave, null] }])).toEqual(['Apple pie', 'apple']);
  });
  test('created_by in / not_in / is_empty', async () => {
    expect((await names([{ column: 'created_by', op: 'in', value: [SEED.users.alice] }])).length).toBe(5);
    expect(await names([{ column: 'created_by', op: 'in', value: [SEED.users.carol] }])).toEqual([]);
    expect((await names([{ column: 'created_by', op: 'not_in', value: [SEED.users.carol] }])).length).toBe(5);
    expect(await names([{ column: 'updated_by', op: 'is_empty' }])).toEqual([]);
  });
  test('has_any with a value no row has; has_all on a single value', async () => {
    expect(await names([{ column: 'tags', op: 'has_any', value: ['nope'] }])).toEqual([]);
    expect(await names([{ column: 'tags', op: 'has_all', value: ['z'] }])).toEqual(['Apple pie']);
    expect(await names([{ column: 'tags', op: 'has_all', value: ['y'] }])).toEqual(['apple', 'grape']);
  });
  test('is_not_empty on multi_select and on file', async () => {
    expect(await names([{ column: 'tags', op: 'is_not_empty' }])).toEqual(['Apple pie', 'apple', 'grape']);
    expect(await names([{ column: 'doc', op: 'is_empty' }])).toEqual(["''", 'Apple pie', 'banana', 'grape']);
  });
  test('a stacked AND of more than two clauses', async () =>
    expect(
      await names([
        { column: 'tags', op: 'has_any', value: ['y'] },
        { column: 'done', op: 'is_false' },
        { column: 'stage', op: 'in', value: ['b'] },
        { column: 'vendor', op: 'not_in', value: [fx.vendorRows.V1] },
      ]),
    ).toEqual(['grape']));
  test('multi_select "(Empty)" (null) in has_any / has_all / has_none', async () => {
    expect(await names([{ column: 'tags', op: 'has_any', value: [null] }])).toEqual(["''", 'banana']);
    expect(await names([{ column: 'tags', op: 'has_any', value: ['z', null] }])).toEqual(["''", 'Apple pie', 'banana']);
    expect(await names([{ column: 'tags', op: 'has_all', value: [null] }])).toEqual(["''", 'banana']);
    expect(await names([{ column: 'tags', op: 'has_all', value: ['x', null] }])).toEqual([]);
    expect(await names([{ column: 'tags', op: 'has_none', value: [null] }])).toEqual(['Apple pie', 'apple', 'grape']);
    expect(await names([{ column: 'tags', op: 'has_none', value: ['z', null] }])).toEqual(['apple', 'grape']);
  });
  test('duplicate list values behave like one', async () => {
    expect(await names([{ column: 'tags', op: 'has_all', value: ['y', 'y'] }])).toEqual(['apple', 'grape']);
    expect(await names([{ column: 'owner', op: 'in', value: [SEED.users.carol, SEED.users.carol] }])).toEqual(['Apple pie', 'apple']);
  });
  test('file emptiness: [] is empty and a non-array jsonb cell does not raise', async () => {
    const meta = await itemsMeta();
    const doc = meta.columnsByKey.get('doc')!.physicalName;
    const probe = async (op: 'is_empty' | 'is_not_empty') =>
      t.app.get(DbService).withTenant(ctx(), async (tx) => {
        const where = compileFilters(meta, [{ column: 'doc', op }], { tz: 'UTC', now: new Date() });
        const rel = sql`(values (1, null::jsonb), (2, '[]'::jsonb), (3, '[{"name":"a"}]'::jsonb), (4, '{}'::jsonb)) as r(n, ${sql.ref(doc)})`;
        return (await sql<{ n: number }>`select n from ${rel} where ${where} order by n`.execute(tx)).rows.map((x) => x.n);
      });
    expect(await probe('is_empty')).toEqual([1, 2]);
    expect(await probe('is_not_empty')).toEqual([3, 4]);
  });
  test('excludeColumn drops every clause on that column', async () => {
    const meta = await itemsMeta();
    const count = async (excludeColumn?: string) =>
      t.app.get(DbService).withTenant(ctx(), async (tx) => {
        const where = compileFilters(
          meta,
          [{ column: 'amount', op: 'gte', value: 20 }, { column: 'amount', op: 'lt', value: 30 }, { column: 'done', op: 'is_true' }],
          { tz: 'UTC', now: new Date(), excludeColumn },
        );
        const rel = sql.raw(`"${meta.schema}"."${meta.physicalName}"`);
        return (await sql<{ n: number }>`select count(*)::int as n from ${rel} r where ${where}`.execute(tx)).rows[0]!.n;
      });
    expect(await count()).toBe(0);
    expect(await count('amount')).toBe(2); // done is_true only
    expect(await count('done')).toBe(2); // amount in [20, 30): grape and ''
  });
});

// Task 4 review carry-over: an integer-typed column (row_no bigint) binds its bound as ::bigint (index-usable) with
// the operator adjusted so a fractional or out-of-range bound stays exact.
describe('[query] integer column bounds (row_no)', () => {
  const rowNos = (f: FilterClause[]) => names(f);
  test('fractional bounds keep exact semantics', async () => {
    expect((await rowNos([{ column: 'row_no', op: 'gt', value: 3.5 }])).length).toBe(2); // rows 4, 5
    expect((await rowNos([{ column: 'row_no', op: 'lte', value: 3.5 }])).length).toBe(3); // rows 1..3
    expect((await rowNos([{ column: 'row_no', op: 'gte', value: 3.5 }])).length).toBe(2);
    expect((await rowNos([{ column: 'row_no', op: 'lt', value: 3.5 }])).length).toBe(3);
    expect(await rowNos([{ column: 'row_no', op: 'eq', value: 2.5 }])).toEqual([]);
    expect((await rowNos([{ column: 'row_no', op: 'neq', value: 2.5 }])).length).toBe(5);
    expect((await rowNos([{ column: 'row_no', op: 'neq', value: 2 }])).length).toBe(4);
    expect((await rowNos([{ column: 'row_no', op: 'between', value: [1.2, 3.8] }])).length).toBe(2); // rows 2, 3
  });
  test('out-of-range bounds do not raise a cast error', async () => {
    expect((await rowNos([{ column: 'row_no', op: 'lt', value: 1e30 }])).length).toBe(5);
    expect(await rowNos([{ column: 'row_no', op: 'gt', value: 1e30 }])).toEqual([]);
    expect(await rowNos([{ column: 'row_no', op: 'gte', value: 1e30 }])).toEqual([]);
    expect((await rowNos([{ column: 'row_no', op: 'gt', value: -1e30 }])).length).toBe(5);
    expect(await rowNos([{ column: 'row_no', op: 'eq', value: 1e30 }])).toEqual([]);
    expect((await rowNos([{ column: 'row_no', op: 'neq', value: 1e30 }])).length).toBe(5);
    expect((await rowNos([{ column: 'row_no', op: 'between', value: [-1e30, 1e30] }])).length).toBe(5);
    expect(await rowNos([{ column: 'row_no', op: 'between', value: [1e30, 2e30] }])).toEqual([]);
  });
  test('bounds at the bigint edge stay exact (no float rounding into a cast error)', async () => {
    // 9223372036854775807 as a JS number is 2^63 (out of range): a constant, never a ::bigint cast error
    expect((await rowNos([{ column: 'row_no', op: 'lte', value: 9223372036854775807 }])).length).toBe(5);
    expect(await rowNos([{ column: 'row_no', op: 'gt', value: 9223372036854775807 }])).toEqual([]);
    expect(await rowNos([{ column: 'row_no', op: 'eq', value: 9223372036854775807 }])).toEqual([]);
    // -2^63 is exactly representable and in range: it binds as ::bigint
    expect((await rowNos([{ column: 'row_no', op: 'gte', value: -9223372036854775808 }])).length).toBe(5);
    expect(await rowNos([{ column: 'row_no', op: 'lt', value: -9223372036854775808 }])).toEqual([]);
  });
  test('the compiled SQL binds ::bigint and never casts the column', async () => {
    const meta = await itemsMeta();
    const db = new Kysely<unknown>({
      dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(), createIntrospector: (d) => new PostgresIntrospector(d), createQueryCompiler: () => new PostgresQueryCompiler() },
    });
    const where = compileFilters(meta, [{ column: 'row_no', op: 'gt', value: 3.5 }, { column: 'row_no', op: 'between', value: [1.2, 3.8] }], { tz: 'UTC', now: new Date() });
    const { sql: text, parameters } = sql`select 1 from t r where ${where}`.compile(db);
    expect(text).toContain('::bigint');
    expect(text).not.toContain('::numeric');
    expect(parameters).toEqual(['3', '2', '3']);
  });
});

// Task 3b (Task 9/10 perf finding): option values are exact strings (the ck_*_opts CHECK), so single_select/status
// filters compare the raw column and A's (c, id) btree can serve them; text-like columns keep lower().
describe('[query] select filters compare the raw column', () => {
  async function compiled(filters: FilterClause[]): Promise<{ text: string; parameters: readonly unknown[] }> {
    const meta = await itemsMeta();
    const db = new Kysely<unknown>({
      dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(), createIntrospector: (d) => new PostgresIntrospector(d), createQueryCompiler: () => new PostgresQueryCompiler() },
    });
    const where = compileFilters(meta, filters, { tz: 'UTC', now: new Date() });
    const { sql: text, parameters } = sql`select 1 from t r where ${where}`.compile(db);
    return { text, parameters };
  }
  const physical = async (key: string): Promise<string> => (await itemsMeta()).columnsByKey.get(key)!.physicalName;

  test('select and status in/not_in/eq/neq/is_empty never wrap the column in lower()', async () => {
    for (const column of ['stage', 'approval']) {
      const c = await physical(column);
      const inSql = await compiled([{ column, op: 'in', value: ['a', 'b'] }]);
      expect(inSql.text).toContain(`"r"."${c}" = any($1::text[])`);
      expect(inSql.text).not.toContain('lower(');
      expect(inSql.parameters).toEqual([['a', 'b']]);
      for (const f of [
        { column, op: 'in', value: ['a', null] },
        { column, op: 'not_in', value: ['a'] },
        { column, op: 'not_in', value: ['a', null] },
        { column, op: 'not_in', value: [null] },
        { column, op: 'is_empty' },
        { column, op: 'is_not_empty' },
      ] as FilterClause[]) expect((await compiled([f])).text).not.toContain('lower(');
    }
  });
  test('text columns keep case-insensitive lower()', async () => {
    const c = await physical('name');
    expect((await compiled([{ column: 'name', op: 'eq', value: 'X' }])).text).toContain(`lower("r"."${c}")`);
    expect((await compiled([{ column: 'notes', op: 'in', value: ['x'] }])).text).toContain('lower(');
  });
  test('select values match exactly and case-sensitively', async () => {
    expect(await names([{ column: 'stage', op: 'in', value: ['a'] }])).toEqual(['Apple pie', 'apple']);
    expect(await names([{ column: 'stage', op: 'in', value: ['A'] }])).toEqual([]);
    expect(await names([{ column: 'stage', op: 'not_in', value: ['A'] }])).toHaveLength(5);
    expect(await names([{ column: 'approval', op: 'in', value: ['REVIEW'] }])).toEqual([]);
  });
  test('(Empty) and empty-inclusive negations', async () => {
    expect(await names([{ column: 'stage', op: 'in', value: ['c', null] }])).toEqual(["''", 'banana']);
    expect(await names([{ column: 'stage', op: 'in', value: [null] }])).toEqual(['banana']);
    expect(await names([{ column: 'stage', op: 'not_in', value: ['a', 'b'] }])).toEqual(["''", 'banana']);
    expect(await names([{ column: 'stage', op: 'not_in', value: ['a', 'b', null] }])).toEqual(["''"]);
    expect(await names([{ column: 'stage', op: 'not_in', value: [null] }])).toEqual(['Apple pie', "''", 'apple', 'grape'].sort());
    expect(await names([{ column: 'stage', op: 'is_empty' }])).toEqual(['banana']);
    expect(await names([{ column: 'stage', op: 'is_not_empty' }])).toHaveLength(4);
  });
  test("a stored '' in an option column without ck_*_opts (status before syncStatusOptions) is (Empty), as in facets", async () => {
    const meta = await itemsMeta();
    const rel = `"${meta.schema}"."${meta.physicalName}"`;
    const [approval, name] = [await physical('approval'), await physical('name')];
    await adminSql(`update ${rel} set "${approval}" = '' where "${name}" = 'Apple pie'`); // was 'done'
    try {
      expect(await names([{ column: 'approval', op: 'in', value: [null] }])).toEqual(['Apple pie', 'banana']);
      expect(await names([{ column: 'approval', op: 'is_empty' }])).toEqual(['Apple pie', 'banana']);
      expect(await names([{ column: 'approval', op: 'is_not_empty' }])).toEqual(["''", 'apple', 'grape']);
      expect(await names([{ column: 'approval', op: 'not_in', value: ['draft', null] }])).toEqual(["''", 'grape']);
      expect(await names([{ column: 'approval', op: 'not_in', value: ['draft'] }])).toEqual(["''", 'Apple pie', 'banana', 'grape']);
    } finally {
      await adminSql(`update ${rel} set "${approval}" = 'done' where "${name}" = 'Apple pie'`);
    }
  });
});
