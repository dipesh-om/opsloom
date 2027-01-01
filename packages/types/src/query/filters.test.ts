import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { FILTER_OPS, FilterItemListSchema, ListRowsQuerySchema, FilterItemSchema, FilterGroupSchema, LIMITS, flattenClauses, SortListSchema } from './filters.ts';
import type { FilterClause } from './filters.ts';
import { decodeFilters, decodeSorts, encodeFilters, encodeSort, encodeSorts } from './serialize.ts';

describe('[query] filter operators per column type', () => {
  test('text ops', () =>
    assert.deepEqual([...FILTER_OPS.text], ['contains', 'not_contains', 'eq', 'neq', 'starts', 'ends', 'is_empty', 'is_not_empty', 'in', 'not_in']));
  test('range ops for number/currency/date/datetime', () => {
    for (const t of ['number', 'currency', 'date', 'datetime'] as const)
      assert.deepEqual([...FILTER_OPS[t]], ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'between', 'is_empty', 'is_not_empty']);
  });
  test('list ops for select/status/member/link', () => {
    for (const t of ['single_select', 'status', 'member', 'link'] as const)
      assert.deepEqual([...FILTER_OPS[t]], ['in', 'not_in', 'is_empty', 'is_not_empty']);
  });
  test('multi_select and checkbox', () => {
    assert.deepEqual([...FILTER_OPS.multi_select], ['has_any', 'has_all', 'has_none', 'is_empty', 'is_not_empty']);
    assert.deepEqual([...FILTER_OPS.checkbox], ['is_true', 'is_false']);
  });
  test('every ColumnType has an entry', () => assert.equal(Object.keys(FILTER_OPS).length, 25));
  test('limits', () => {
    assert.equal(LIMITS.maxFilters, 50);
    assert.equal(LIMITS.pageSizeMax, 500);
    assert.equal(LIMITS.facetDefault, 200);
    assert.equal(LIMITS.facetMax, 1000);
    assert.equal(LIMITS.exactCountMax, 100_000);
  });
});

const c1: FilterClause = { column: 'a', op: 'is_empty' };
const c2: FilterClause = { column: 'b', op: 'is_not_empty' };
const c3: FilterClause = { column: 'c', op: 'is_empty' };

describe('[query] sort lists', () => {
  test('round-trips and keeps the one-key form', () => {
    assert.equal(encodeSorts([{ column: 'hub', dir: 'asc' }]), encodeSort({ column: 'hub', dir: 'asc' }));
    assert.deepEqual(decodeSorts('hub:asc,created_at:desc'), [{ column: 'hub', dir: 'asc' }, { column: 'created_at', dir: 'desc' }]);
  });
  test('refuses duplicates, row_no not last, more than 3', () => {
    assert.throws(() => decodeSorts('a:asc,a:desc'), /invalid_filter/);
    assert.throws(() => decodeSorts('row_no:asc,a:asc'), /invalid_filter/);
    assert.throws(() => decodeSorts('a:asc,b:asc,c:asc,d:asc'), /invalid_filter/);
    assert.throws(() => decodeSorts(''), /invalid_filter/);
    assert.throws(() => decodeSorts('a:asc,'), /invalid_filter/);
  });
  test('row_no last is accepted; schema agrees', () => {
    assert.equal(decodeSorts('a:asc,row_no:desc').length, 2);
    assert.equal(SortListSchema.safeParse([{ column: 'a', dir: 'asc' }, { column: 'a', dir: 'desc' }]).success, false);
    assert.equal(SortListSchema.safeParse([]).success, false);
  });
});

describe('[query] OR-groups', () => {
  test('a group needs 2-20 clauses and cannot nest', () => {
    assert.equal(FilterItemSchema.safeParse({ any: [c1] }).success, false);
    assert.equal(FilterItemSchema.safeParse({ any: [c1, c2] }).success, true);
    assert.equal(FilterItemSchema.safeParse({ any: [c1, { any: [c1, c2] }] }).success, false);
    assert.equal(FilterGroupSchema.safeParse({ any: Array(21).fill(c1) }).success, false);
  });
  test('50 clauses in total, members included; 10 groups at most', () => {
    assert.equal(LIMITS.maxSortKeys, 3);
    assert.equal(LIMITS.maxFilterGroups, 10);
    const g = { any: [c1, c2] };
    assert.equal(decodeFilters(encodeFilters(Array(10).fill(g))).length, 10);
    assert.throws(() => decodeFilters(encodeFilters(Array(11).fill(g))), /invalid_filter/);
    assert.throws(() => decodeFilters(encodeFilters([{ any: Array(20).fill(c1) }, { any: Array(20).fill(c1) }, { any: Array(11).fill(c1) }])), /invalid_filter/);
    assert.equal(decodeFilters(encodeFilters([{ any: Array(20).fill(c1) }, { any: Array(20).fill(c1) }, { any: Array(10).fill(c1) }])).length, 3);
  });
  test('every old payload decodes unchanged', () => {
    assert.deepEqual(decodeFilters(encodeFilters([c1, c2])), [c1, c2]);
  });
  test('decodeFilters applies member checks inside groups', () => {
    assert.throws(() => decodeFilters(encodeFilters([{ any: [{ column: 'a', op: 'in', value: 'x' }, c1] }])), /invalid_filter/);
    assert.throws(() => decodeFilters(encodeFilters([{ any: [{ column: 'a', op: 'between', value: [1] }, c1] }])), /invalid_filter/);
  });
  test('flattenClauses gives member paths', () => {
    assert.deepEqual(flattenClauses([c1, { any: [c2, c3] }]).map((x) => x.path), [[0], [1, 0], [1, 1]]);
  });
});

describe('[query] FilterItemListSchema limits', () => {
  const c = (i: number): FilterClause => ({ column: `c${i}`, op: 'is_empty' });
  const group = (i: number) => ({ any: [c(i), c(i + 1)] });
  test('50 clauses pass, 51 fail', () => {
    assert.equal(FilterItemListSchema.safeParse(Array.from({ length: 50 }, (_, i) => c(i))).success, true);
    assert.equal(FilterItemListSchema.safeParse(Array.from({ length: 51 }, (_, i) => c(i))).success, false);
  });
  test('group members count toward the 50', () => {
    const ok = [...Array.from({ length: 48 }, (_, i) => c(i)), group(0)]; // 48 + 2
    assert.equal(FilterItemListSchema.safeParse(ok).success, true);
    assert.equal(FilterItemListSchema.safeParse([...ok, c(99)]).success, false); // 51
  });
  test('10 groups pass, 11 fail', () => {
    assert.equal(FilterItemListSchema.safeParse(Array.from({ length: 10 }, (_, i) => group(i))).success, true);
    assert.equal(FilterItemListSchema.safeParse(Array.from({ length: 11 }, (_, i) => group(i))).success, false);
  });
});

describe('[query] ListRowsQuerySchema', () => {
  test('sort and sorts together are refused', () => {
    const one = { column: 'amount', dir: 'asc' as const };
    assert.equal(ListRowsQuerySchema.safeParse({ filters: [], sort: one }).success, true);
    assert.equal(ListRowsQuerySchema.safeParse({ filters: [], sorts: [one] }).success, true);
    assert.equal(ListRowsQuerySchema.safeParse({ filters: [], sort: one, sorts: [one] }).success, false);
  });
});
