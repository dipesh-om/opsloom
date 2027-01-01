import { encodeCompoundCursor, encodeCursor, type SortSpec } from '@wb/types';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, sql } from 'kysely';
import { tableMetaFixture } from '../../access/scope/fixtures';
import { checkCursorValue, compoundPageSql, keysetWhere, nextCursorOf, orderByFor, parseCompoundCursor, sortedPageSql } from './keyset';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = new Kysely<any>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (k) => new PostgresIntrospector(k),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
});

const meta = tableMetaFixture({ amount: 'number', name: 'text', due: 'date', at: 'datetime', done: 'checkbox', tags: 'multi_select' });
const amt = meta.columnsByKey.get('amount')!.physicalName;
const ID = '0190a3c2-0000-7000-8000-000000000001';
const compile = (q: ReturnType<typeof sql>) => q.compile(db);
const text = (e: unknown) => compile(sql`select 1 where ${e as never}`).sql.replace('select 1 where ', '');

function page(sort: SortSpec, after: { value: string | boolean | null; id: string } | null) {
  return compile(
    sortedPageSql({
      meta,
      sort,
      after,
      fetch: 8,
      selects: [sql.ref('r.id')],
      from: sql`"data_x"."t_y"`,
      base: sql`(r.archived_at is null and ${sql.val('secret')} = ${sql.val('secret')})`,
    }),
  );
}

describe('[query] keyset predicates', () => {
  test('[security] a sort direction other than asc/desc never reaches the SQL text (a stored or direct-caller sort is not trusted)', () => {
    const forged = { column: 'amount', dir: 'desc nulls first; select pg_sleep(10) --' } as unknown as SortSpec;
    expect(() => orderByFor(meta, forged)).toThrow(expect.objectContaining({ code: 'invalid_filter' }));
    expect(() => page(forged, null)).toThrow(expect.objectContaining({ code: 'invalid_filter' }));
    expect(() => page({ ...forged, column: 'row_no' }, null)).toThrow(expect.objectContaining({ code: 'invalid_filter' }));
  });
  test('asc, non-null cursor: row comparison on the non-null segment; the null segment is separate', () => {
    const w = keysetWhere(meta, { column: 'amount', dir: 'asc' }, { value: '20', id: ID });
    const c = compile(sql`select ${w.nonNull!}, ${w.nulls!}`);
    expect(c.sql).toBe(`select ("r"."${amt}" is not null and ("r"."${amt}", "r"."id") > ($1::numeric, $2::uuid)), "r"."${amt}" is null`);
    expect(c.parameters).toEqual(['20', ID]);
  });
  test('desc, non-null cursor: the same shape with <', () => {
    const w = keysetWhere(meta, { column: 'amount', dir: 'desc' }, { value: '20', id: ID });
    expect(text(w.nonNull)).toContain(`("r"."${amt}", "r"."id") < ($1::numeric, $2::uuid)`);
  });
  test('null cursor: the non-null segment is skipped, the null tail continues by id', () => {
    const w = keysetWhere(meta, { column: 'amount', dir: 'desc' }, { value: null, id: ID });
    expect(w.nonNull).toBeNull();
    expect(compile(sql`select ${w.nulls!}`).sql).toBe(`select ("r"."${amt}" is null and "r"."id" < $1::uuid)`);
  });
  test('first page: both segments without a cursor bound', () => {
    const w = keysetWhere(meta, { column: 'amount', dir: 'asc' }, null);
    expect(text(w.nonNull)).toBe(`"r"."${amt}" is not null`);
    expect(text(w.nulls)).toBe(`"r"."${amt}" is null`);
  });
  test('row_no is never null: one predicate, no id tiebreak', () => {
    const w = keysetWhere(meta, { column: 'row_no', dir: 'desc' }, { value: '9', id: ID });
    expect(text(w.nonNull)).toBe('"r"."row_no" < $1::bigint');
    expect(w.nulls).toBeNull();
  });
  test('order by column then id in the sort direction, never desc nulls last', () => {
    expect(orderByFor(meta, { column: 'amount', dir: 'desc' }).map(text)).toEqual([`"r"."${amt}" desc`, '"r"."id" desc']);
    expect(orderByFor(meta, { column: 'row_no', dir: 'asc' }).map(text)).toEqual(['"r"."row_no" asc']);
  });
  test('family casts: date, timestamptz, boolean, uuid, text', () => {
    const cast = (column: string, value: string | boolean) => text(keysetWhere(meta, { column, dir: 'asc' }, { value, id: ID }).nonNull);
    expect(cast('due', '2026-09-21')).toContain('$1::date');
    expect(cast('at', '2026-09-21T10:00:00Z')).toContain('$1::timestamptz');
    expect(cast('done', true)).toContain('$1::boolean');
    expect(cast('name', 'x')).toContain('$1::text');
    expect(cast('created_by', ID)).toContain('$1::uuid');
  });
});

describe('[query] keyset page statement', () => {
  const asc: SortSpec = { column: 'amount', dir: 'asc' };
  test('two index-ordered segments joined by union all, null segment guarded by the first segment being short', () => {
    const q = page(asc, { value: '20', id: ID });
    expect(q.sql).toMatch(/with nn as materialized \(\s*select .* from "data_x"."t_y" as r\s+where .* and \("r"."\w+" is not null and \(/s);
    expect(q.sql).toContain('union all');
    // the null segment keeps the (c, id) index order, so `c is null` is an index range scan (not a pkey walk + filter)
    expect(q.sql).toMatch(/is null and \(select count\(\*\) from nn\) < 8\s+order by "r"."\w+" asc, "r"."id" asc limit 8/);
    expect(q.sql.match(/limit 8/g)).toHaveLength(3); // both segments and the outer page
    expect(q.sql).toMatch(/order by __seg, __v asc, "id" asc limit 8/);
  });
  test('values are parameters only: the cursor value, the id and the base filter values', () => {
    const q = page(asc, { value: '20', id: ID });
    expect(q.parameters).toEqual(expect.arrayContaining(['20', ID, 'secret']));
    expect(q.sql).not.toContain('20');
    expect(q.sql).not.toContain(ID);
    expect(q.sql).not.toContain('secret');
  });
  test.each(['asc', 'desc'] as const)('no bare "desc nulls last" on the column (%s)', (dir) => {
    const q = page({ column: 'amount', dir }, null);
    expect(q.sql).not.toMatch(/nulls last/i);
    expect(q.sql).not.toMatch(/desc nulls/i);
  });
  test('a null cursor runs only the null segment', () => {
    const q = page({ column: 'amount', dir: 'desc' }, { value: null, id: ID });
    expect(q.sql).not.toContain('union all');
    expect(q.sql).toMatch(/is null and "r"."id" < \$\d::uuid/);
    expect(q.sql).toMatch(/order by "r"."\w+" desc, "r"."id" desc limit 8/);
  });
  test('row_no is a single range scan without a union', () => {
    const q = page({ column: 'row_no', dir: 'desc' }, null);
    expect(q.sql).not.toContain('union all');
    expect(q.sql).toMatch(/order by "r"."row_no" desc limit 8/);
  });
  test('an unsortable column (multi_select) is refused', () =>
    expect(() => orderByFor(meta, { column: 'tags', dir: 'asc' })).toThrow(expect.objectContaining({ code: 'invalid_filter' })));
  test('an unknown column is unknown_column', () =>
    expect(() => orderByFor(meta, { column: 'nope', dir: 'asc' })).toThrow(expect.objectContaining({ code: 'unknown_column' })));
});

describe('[query] cursor values and next cursor', () => {
  const bad = (column: string, value: unknown) =>
    expect(() => checkCursorValue(meta, { column, dir: 'asc' }, value)).toThrow(expect.objectContaining({ code: 'invalid_cursor' }));
  test('values must fit the column family', () => {
    bad('amount', 'abc');
    bad('amount', {});
    bad('row_no', 1.5);
    bad('row_no', '9223372036854775808');
    bad('row_no', null);
    bad('due', '2026-13-01');
    bad('at', 'now');
    bad('due', '0000-01-01'); // Postgres has no year 0
    bad('at', '0000-06-01T00:00:00Z');
    bad('at', '2026-01-01T00:00:00+16:00'); // beyond Postgres' ±15:59 zone displacement
    expect(checkCursorValue(meta, { column: 'at', dir: 'asc' }, '2026-01-01T00:00:00-15:59')).toBe('2026-01-01T00:00:00-15:59');
    bad('done', 1);
    bad('created_by', 'nope');
    bad('name', 'a\u0000');
    expect(checkCursorValue(meta, { column: 'amount', dir: 'asc' }, 12.5)).toBe('12.5');
    expect(checkCursorValue(meta, { column: 'amount', dir: 'asc' }, null)).toBeNull();
    expect(checkCursorValue(meta, { column: 'row_no', dir: 'asc' }, '-9223372036854775808')).toBe('-9223372036854775808');
  });
  test('nextCursorOf: null unless more than limit rows came back; built from the last kept row', () => {
    const sort: SortSpec = { column: 'amount', dir: 'asc' };
    const rows = [
      { id: 'a', __k: '1' },
      { id: 'b', __k: '2' },
      { id: 'c', __k: '3' },
    ];
    expect(nextCursorOf(rows.slice(0, 2), sort, 2)).toBeNull();
    const c = nextCursorOf(rows, sort, 2)!;
    expect(JSON.parse(Buffer.from(c, 'base64url').toString())).toMatchObject({ v: '2', id: 'b' });
    expect(
      JSON.parse(
        Buffer.from(
          nextCursorOf(
            [
              { id: 'a', __k: null },
              { id: 'b', __k: null },
            ],
            sort,
            1,
          )!,
          'base64url',
        ).toString(),
      ).v,
    ).toBeNull();
  });
});

describe('[query] compound OR-chain', () => {
  const nm = meta.columnsByKey.get('name')!.physicalName;
  const du = meta.columnsByKey.get('due')!.physicalName;
  const A: SortSpec = { column: 'amount', dir: 'asc' };
  const N = (dir: 'asc' | 'desc'): SortSpec => ({ column: 'name', dir });
  const D = (dir: 'asc' | 'desc'): SortSpec => ({ column: 'due', dir });
  type V = string | boolean | null;
  const cpage = (sorts: SortSpec[], cursor: { values: V[]; id: string } | null) =>
    compile(
      compoundPageSql({ meta, sorts, cursor, fetch: 8, selects: [sql.ref('r.id')], from: sql`"data_x"."t_y"`, base: sql`(r.archived_at is null)` }),
    );
  const c = (n: string) => `"r"."${n}"`;

  test('first page: segment A is c1 is not null, segment B is c1 is null, no chain', () => {
    const q = cpage([A, N('desc')], null);
    expect(q.sql).toContain(`${c(amt)} is not null`);
    expect(q.sql).toContain(`${c(amt)} is null and (select count(*) from nn) < 8`);
    expect(q.sql).not.toContain(' > ');
    expect(q.parameters).toEqual([]);
  });
  test('FALSE terms are removed at compile time when v1 is null', () => {
    const q = cpage([A, N('asc')], { values: [null, 'x'], id: ID });
    expect(q.sql).not.toContain('union all'); // segment A is skipped
    expect(q.sql).not.toContain('with nn');
    expect(q.sql).not.toMatch(/false/i);
    expect(q.sql).not.toContain(`${c(amt)} >`);
    // segment B: c1 is null, then the chain over key 2 and id (EQ_1 is implied)
    expect(q.sql).toContain(
      `${c(amt)} is null and ((${c(nm)} > $1::text or ${c(nm)} is null) or (${c(nm)} = $2::text and ${c('id')} > $3::uuid))`,
    );
    expect(q.parameters).toEqual(['x', 'x', ID]);
  });
  test('v1 not null: segment A bounds c1 and carries the full chain, segment B is just c1 is null', () => {
    const q = cpage([A, N('asc')], { values: ['5', 'x'], id: ID });
    expect(q.sql).toContain(`${c(amt)} is not null and ${c(amt)} >= $1::numeric and (`);
    expect(q.sql).toContain(`(${c(amt)} > $2::numeric or ${c(amt)} is null)`);
    expect(q.sql).toContain(`(${c(amt)} = $3::numeric and (${c(nm)} > $4::text or ${c(nm)} is null))`);
    expect(q.sql).toContain(`(${c(amt)} = $5::numeric and ${c(nm)} = $6::text and ${c('id')} > $7::uuid)`);
    expect(q.sql).toMatch(/where \(r\.archived_at is null\) and "r"\."\w+" is null and \(select count\(\*\) from nn\) < 8/);
  });
  test('a null v2 drops GT_2 and keeps EQ_2 as is null', () => {
    const q = cpage([A, N('asc')], { values: ['5', null], id: ID });
    expect(q.sql).toContain(`(${c(amt)} = $3::numeric and ${c(nm)} is null and ${c('id')} > $4::uuid)`);
    expect(q.sql).not.toContain(`${c(nm)} >`);
    expect(q.parameters).toEqual(['5', '5', '5', ID]);
  });
  test('mixed directions: asc then desc', () => {
    const q = cpage([A, N('desc')], { values: ['5', 'x'], id: ID });
    expect(q.sql).toContain(`${c(amt)} >= $1::numeric`);
    expect(q.sql).toContain(`(${c(nm)} < $4::text or ${c(nm)} is null)`);
    // desc then asc: the bound on c1 flips
    const r = cpage([N('desc'), A], { values: ['x', '5'], id: ID });
    expect(r.sql).toContain(`${c(nm)} <= $1::text`);
    expect(r.sql).toContain(`(${c(nm)} < $2::text or ${c(nm)} is null)`);
    expect(r.sql).toContain(`(${c(amt)} > $4::numeric or ${c(amt)} is null)`);
  });
  test('tiebreak id follows the last key direction', () => {
    expect(cpage([A, N('desc')], { values: ['5', 'x'], id: ID }).sql).toContain(`${c('id')} < $7::uuid`);
    expect(cpage([N('desc'), A], { values: ['x', '5'], id: ID }).sql).toContain(`${c('id')} > $7::uuid`);
    expect(cpage([A, N('desc')], { values: ['5', 'x'], id: ID }).sql).toContain('u order by __seg, "__v1" asc, "__v2" desc nulls last, "id" desc limit 8');
  });
  test('three keys: terms for keys 2 and 3 and id; every key has nulls last', () => {
    const q = cpage([A, N('asc'), D('desc')], { values: ['5', 'x', '2026-01-01'], id: ID });
    expect(q.sql).toContain(`(${c(amt)} = $5::numeric and ${c(nm)} = $6::text and (${c(du)} < $7::date or ${c(du)} is null))`);
    expect(q.sql).toContain(`${c(amt)} = $8::numeric and ${c(nm)} = $9::text and ${c(du)} = $10::date and ${c('id')} < $11::uuid`);
    expect(q.sql).toContain(`order by ${c(amt)} asc nulls last, ${c(nm)} asc nulls last, ${c(du)} desc nulls last, ${c('id')} desc limit 8`);
  });
  test('each value binds with its family cast', () => {
    const q = cpage([A, { column: 'at', dir: 'asc' }, { column: 'done', dir: 'asc' }], { values: ['5', '2026-09-21T10:00:00Z', true], id: ID });
    expect(q.sql).toContain('::numeric');
    expect(q.sql).toContain('::timestamptz');
    expect(q.sql).toContain('::boolean');
    expect(cpage([{ column: 'row_no', dir: 'asc' }, N('asc')], { values: ['9', 'x'], id: ID }).sql).toContain('::bigint');
  });
  test('values are parameters only', () => {
    const q = cpage([A, N('asc')], { values: ['5', 'zzz'], id: ID });
    expect(q.sql).not.toContain('zzz');
    expect(q.sql).not.toContain(ID);
  });
  test('row_no first: never null, so one segment and no null tail', () => {
    const q = cpage([{ column: 'row_no', dir: 'desc' }, N('asc')], { values: ['9', 'x'], id: ID });
    expect(q.sql).not.toContain('union all');
    expect(q.sql).toContain('"r"."row_no" <= $1::bigint');
  });
  test('a direction other than asc/desc never reaches the SQL text', () => {
    const forged = { column: 'name', dir: 'desc; drop' } as unknown as SortSpec;
    expect(() => cpage([A, forged], null)).toThrow(expect.objectContaining({ code: 'invalid_filter' }));
  });
  test('parseCompoundCursor validates each value by its family', () => {
    const sorts = [A, N('asc')];
    const ok = encodeCompoundCursor({ values: ['5', null], id: ID, sorts });
    expect(parseCompoundCursor(meta, sorts, ok)).toEqual({ values: ['5', null], id: ID });
    const bad = encodeCompoundCursor({ values: ['abc', 'x'], id: ID, sorts });
    expect(() => parseCompoundCursor(meta, sorts, bad)).toThrow(expect.objectContaining({ code: 'invalid_cursor' }));
    expect(() => parseCompoundCursor(meta, sorts, encodeCompoundCursor({ values: ['5', 'x'], id: 'nope', sorts }))).toThrow(expect.objectContaining({ code: 'invalid_cursor' }));
  });
  test('a one-key cursor is not accepted for a two-key sort', () => {
    expect(() => parseCompoundCursor(meta, [A, N('asc')], encodeCursor({ value: '5', id: ID, sort: A }))).toThrow(expect.objectContaining({ code: 'invalid_cursor' }));
  });
  test('nextCursorOf over a key list: compound cursor from __k1..__kn of the last kept row', () => {
    const sorts = [A, N('desc')];
    const rows = [
      { id: 'a', __k1: '1', __k2: 'x' },
      { id: 'b', __k1: null, __k2: 'y' },
      { id: 'c', __k1: null, __k2: 'z' },
    ];
    expect(nextCursorOf(rows.slice(0, 2), sorts, 2)).toBeNull();
    const cur = nextCursorOf(rows, sorts, 2)!;
    expect(JSON.parse(Buffer.from(cur, 'base64url').toString())).toMatchObject({ v: [null, 'y'], id: 'b', s: 'amount:asc,name:desc' });
    // one key in a list: the unchanged one-key form
    const one = nextCursorOf([{ id: 'a', __k: '1' }, { id: 'b', __k: '2' }], [A], 1)!;
    expect(JSON.parse(Buffer.from(one, 'base64url').toString())).toMatchObject({ v: '1', id: 'a', s: 'amount:asc' });
  });
});
