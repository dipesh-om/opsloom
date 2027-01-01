import { encodeCursor, type SqlPredicate } from '@wb/types';
import { tableMetaFixture } from '../../access/scope/fixtures';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, sql as ksql } from 'kysely';
import { compileFilters, type CompileOpts } from './filter-compiler';
import { compileCountSql, compileFacetSql, compileListSql, listStatement } from './compile';

// [query] The pure statement builders QueryService.list/facets execute and scripts/perf-explain.mjs EXPLAINs.
const meta = tableMetaFixture({ amount: 'number', name: 'text', stage: 'single_select', tags: 'multi_select', due: 'date' });
const phys = (k: string) => meta.columnsByKey.get(k)!.physicalName;
const ID = '0190a3c2-0000-7000-8000-000000000001';
const rel = /from "data_x"\."orders" as r/;

describe('[query] compileListSql / compileFacetSql', () => {
  test('first page: alias r, archived filter, default row_no desc, only bound parameters', () => {
    const c = compileListSql(meta, { filters: [] }, null);
    expect(c.sql).toMatch(rel);
    expect(c.sql).toContain('r.archived_at is null');
    expect(c.sql).toContain('order by "r"."row_no" desc');
    expect(c.sql).toContain('"r"."id"');
    expect(c.sql.replace(/private\.assert_schema_version\(\$\d+::uuid, \$\d+::bigint\)/, '')).not.toMatch(/\$\d/); // only the schema-version guard binds on an unfiltered first page
    expect(c.parameters).toEqual([meta.table.id, meta.schemaVersion]);
  });

  test('values are parameters, never interpolated (filters, search, predicate)', () => {
    const pred: SqlPredicate = { sql: `r.created_by = $1::uuid`, params: [ID] };
    const c = compileListSql(
      meta,
      { filters: [{ column: 'name', op: 'contains', value: 'SECRET-NEEDLE' }, { column: 'amount', op: 'between', value: [111, 222] }], search: 'SEARCH-NEEDLE' },
      pred,
    );
    expect(c.sql).not.toMatch(/SECRET-NEEDLE|SEARCH-NEEDLE|111|222/);
    expect(c.sql).not.toContain(ID);
    expect(c.parameters).toEqual(expect.arrayContaining(['%SECRET-NEEDLE%', '%SEARCH-NEEDLE%', ID]));
    expect(c.sql).toContain('r.created_by = $');
    // every $n has a parameter and every parameter is used
    const used = new Set([...c.sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
    expect([...used].sort((a, b) => a - b)).toEqual(c.parameters.map((_, i) => i + 1));
  });

  test('keyset page on a nullable sort column: two segments, materialized first, null segment guarded', () => {
    const after = encodeCursor({ value: '20', id: ID, sort: { column: 'amount', dir: 'asc' } });
    const c = compileListSql(meta, { filters: [], sort: { column: 'amount', dir: 'asc' }, after }, null);
    expect(c.sql).toContain('with nn as materialized');
    expect(c.sql).toContain('union all');
    expect(c.sql).toContain(`("r"."${phys('amount')}", "r"."id") > (`);
    expect(c.sql).toContain(`"r"."${phys('amount')}" is null`);
    expect(c.sql).toContain('(select count(*) from nn) <');
    // the guard's (table id, version) follows each segment's own where
    expect(c.parameters).toEqual([meta.table.id, meta.schemaVersion, '20', ID, meta.table.id, meta.schemaVersion]);
  });

  test('a null-tail cursor skips the non-null segment', () => {
    const after = encodeCursor({ value: null, id: ID, sort: { column: 'amount', dir: 'desc' } });
    const c = compileListSql(meta, { filters: [], sort: { column: 'amount', dir: 'desc' }, after }, null);
    expect(c.sql).not.toContain('with nn');
    expect(c.sql).toContain(`"r"."${phys('amount')}" is null and "r"."id" < $`);
  });

  test('export batches: listStatement ANDs both predicates, renumbered, and with one predicate is compileListSql', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const k = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(), createIntrospector: (d) => new PostgresIntrospector(d), createQueryCompiler: () => new PostgresQueryCompiler() } });
    const exp: SqlPredicate = { sql: `r.created_by = $1::uuid`, params: [ID] };
    const view: SqlPredicate = { sql: `r.row_no > $1::bigint`, params: [7] };
    const q = { filters: [{ column: 'amount', op: 'gt' as const, value: 5 }], limit: 500 };
    const both = listStatement(meta, q, [exp, view]).compile(k);
    expect(both.sql).toContain('r.archived_at is null and (r.created_by = $1::uuid) and (r.row_no > $2::bigint) and');
    expect([...both.parameters].slice(0, 2)).toEqual([ID, 7]);
    expect(both.sql).toContain('limit 501');
    const one = listStatement(meta, q, [null, exp]).compile(k);
    expect({ sql: one.sql, parameters: [...one.parameters] }).toEqual(compileListSql(meta, q, exp));
  });

  test('rowIds limits the page, the count and the facet to those rows, as a bound uuid[]', () => {
    const ids = [ID, '0190a3c2-0000-7000-8000-000000000002'];
    const list = compileListSql(meta, { filters: [], rowIds: ids }, null);
    expect(list.sql).toContain('r.id = any($');
    expect(list.sql).not.toContain(ID);
    expect(list.parameters).toContainEqual(ids);
    const count = compileCountSql(meta, { filters: [], rowIds: ids }, null, 10);
    expect(count.parameters).toContainEqual(ids);
    for (const mode of ['facets', 'groups'] as const) {
      const facet = compileFacetSql(meta, 'stage', { filters: [], rowIds: ids }, null, { mode });
      expect(facet.sql).toContain('r.id = any($');
      expect(facet.parameters).toContainEqual(ids);
    }
    // an empty list means no rows, never "no restriction"
    expect(compileListSql(meta, { filters: [], rowIds: [] }, null).sql).toContain('r.id = any($');
    // absent: unchanged
    expect(compileListSql(meta, { filters: [] }, null).sql).not.toContain('r.id = any(');
  });

  test('a hidden column is not selected (opts.columns)', () => {
    const columns = Object.fromEntries([...meta.columnsByKey.keys()].map((k) => [k, k === 'name' ? 'hidden' : 'edit'])) as never;
    const c = compileListSql(meta, { filters: [] }, null, { columns });
    expect(c.sql).not.toContain(phys('name'));
    expect(c.sql).toContain(phys('amount'));
  });

  test('facet: groups the column, excludes its own filter, keeps the others, limit is a parameter', () => {
    const c = compileFacetSql(
      meta,
      'stage',
      { filters: [{ column: 'stage', op: 'in', value: ['OWN-VALUE'] }, { column: 'amount', op: 'gt', value: 5 }] },
      null,
    );
    expect(c.sql).toMatch(rel);
    expect(c.sql).toContain('r.archived_at is null');
    expect(c.sql).toContain('group by 1');
    expect(c.sql).toContain(`"r"."${phys('amount')}" >`);
    expect(c.sql).not.toContain(`"r"."${phys('stage')}" = any`);
    expect(c.parameters).not.toContain('OWN-VALUE');
    expect(c.sql).not.toContain('OWN-VALUE');
  });

  test('group mode keeps every filter', () => {
    const c = compileFacetSql(meta, 'stage', { filters: [{ column: 'stage', op: 'in', value: ['S1'] }] }, null, { mode: 'groups' });
    expect(c.parameters).toContainEqual(expect.arrayContaining(['S1']));
  });

  test('multi_select facet unnests', () => {
    const c = compileFacetSql(meta, 'tags', { filters: [] }, null);
    expect(c.sql).toContain('unnest(');
  });

  test('unknown column: plain error', () => {
    expect(() => compileFacetSql(meta, 'nope', { filters: [] }, null)).toThrow(/Unknown column/);
  });

  test('bounded count: the same where as the page, wrapped in a parameterised limit', () => {
    const q = { filters: [{ column: 'amount', op: 'eq' as const, value: 7 }], search: 'needle' };
    const pred: SqlPredicate = { sql: `r.created_by = $1::uuid`, params: [ID] };
    const count = compileCountSql(meta, q as never, pred, 100);
    const page = compileListSql(meta, q, pred);
    expect(count.sql).toMatch(/^select count\(\*\)::text as n from \(select 1 from .* as r where \(.*\) limit \$\d+\) c$/s);
    expect(count.sql).toContain('r.archived_at is null and (r.created_by = $1::uuid)');
    expect(count.parameters.slice(0, -1)).toEqual(expect.arrayContaining([ID, '%needle%']));
    expect(page.parameters).toEqual(expect.arrayContaining(count.parameters.slice(0, -1)));
    expect(count.parameters.at(-1)).toBe(101); // cap + 1: reaching it means "more than the cap"
  });
});

// [query] Task 7c: the statement names the stored schema/physical name and guards the schema version once per table.
describe('[query] stored names and schema-version guard', () => {
  const stored = { ...tableMetaFixture({ amount: 'number' }), schema: 'data_x', physicalName: 'orders', schemaVersion: 3 };

  test('list names the stored table and emits one assert_schema_version for it', () => {
    const c = compileListSql(stored as typeof meta, { filters: [] }, null);
    expect(c.sql).toContain('from "data_x"."orders" as r');
    expect(c.sql.match(/private\.assert_schema_version/g)).toHaveLength(1);
    expect(c.parameters).toEqual(expect.arrayContaining([stored.table.id, 3]));
  });
});

describe('[query] OR-groups compile', () => {
  const qb = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(), createIntrospector: (k) => new PostgresIntrospector(k), createQueryCompiler: () => new PostgresQueryCompiler() } });
  const opts = { tz: 'UTC', now: new Date('2026-10-03T00:00:00Z') };
  const cityName = { column: 'name', op: 'eq', value: 'a' } as const;
  const amt = { column: 'amount', op: 'gt', value: 5 } as const;
  const due = { column: 'due', op: 'is_empty' } as const;
  const text = (items: Parameters<typeof compileFilters>[1], o: CompileOpts = opts) => ksql`${compileFilters(meta, items, o)}`.compile(qb);

  test('a group is one parenthesised OR, ANDed with the rest', () => {
    const { sql } = text([cityName, { any: [amt, due] }]);
    expect(sql).toMatch(/ and \(.+ or .+\)\)$/);
    const n = `"r"."${phys('name')}"`, a = `"r"."${phys('amount')}"`, d = `"r"."${phys('due')}"`;
    expect(sql).toBe(`(lower(${n}) = lower($1) and (${a} > $2::numeric or ${d} is null))`);
    expect(text([{ any: [amt, due] }, cityName]).sql).toBe(`((${a} > $1::numeric or ${d} is null) and lower(${n}) = lower($2))`);
  });
  test('members compile to exactly their standalone SQL', () => {
    const solo = [text([amt]), text([due])];
    const g = text([{ any: [amt, due] }]);
    const strip = (s: string) => s.replace(/^\(/, '').replace(/\)$/, '');
    const inner = strip(strip(g.sql)); // ((m1 or m2)) -> m1 or m2
    const parts = solo.map((c) => strip(c.sql));
    expect(inner.replace(/\$\d+/g, '$').split(' or ').length).toBeGreaterThanOrEqual(2);
    expect(inner.replace(/\$\d+/g, '$')).toBe(parts.map((p) => p.replace(/\$\d+/g, '$')).join(' or '));
    expect(g.parameters).toEqual([...solo[0]!.parameters, ...solo[1]!.parameters]);
  });
  test('[query] facet drops group: a group with a member on the facet column is dropped whole', () => {
    expect(text([cityName, { any: [amt, due] }], { ...opts, excludeColumn: 'due' }).sql).not.toMatch(/ or /);
    expect(text([{ any: [amt, due] }], { ...opts, excludeColumn: 'due' }).sql).toBe(text([], opts).sql);
    // a group away from the facet column stays
    expect(text([{ any: [amt, due] }], { ...opts, excludeColumn: 'name' }).sql).toMatch(/ or /);
  });
  test('listWhere passes groups through', () => {
    const c = compileListSql(meta, { filters: [{ any: [amt, due] }] }, null);
    expect(c.sql).toMatch(/ or /);
  });
});
