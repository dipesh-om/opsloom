import { encodeCompoundCursor, encodeCursor, encodeFilters, FacetQuerySchema, ListRowsQuerySchema, uuidv7 } from '@wb/types';
import { QueryService } from './query.service';
import type { AccessLevel, ColumnDTO, ColumnType, FilterClause, TableMeta } from '@wb/types';
import {
  assertClausesVisible,
  assertLimit,
  assertSortable,
  assertSortList,
  MAX_SEARCH_CHARS,
  MIN_SEARCH_CHARS,
  parseFacetParams,
  parseListRowsParams,
  parseViewAs,
  readStoredSorts,
  sortsOf,
  storedSorts,
  validateClauses,
} from './params';

// Mirrors the `items` table of the query fixture (track-b-query.md): one column per enterable type, the status column
// `approval`, and the five system columns.
const TABLE_ID = uuidv7();
const choices = (...values: string[]) => values.map((value) => ({ value, label: value.toUpperCase() }));
const COLUMNS: [key: string, type: ColumnType, extra?: Partial<ColumnDTO>][] = [
  ['name', 'text'], ['notes', 'long_text'], ['email', 'email'], ['site', 'url'], ['phone', 'phone'],
  ['amount', 'number'], ['price', 'currency'], ['due', 'date'], ['at', 'datetime'], ['done', 'checkbox'],
  ['stage', 'single_select', { options: { choices: choices('a', 'b', 'c') } }],
  ['tags', 'multi_select', { options: { choices: choices('x', 'y', 'z') } }],
  ['owner', 'member'], ['vendor', 'link', { linkTableId: uuidv7(), linkOnDelete: 'set_null' }], ['doc', 'file'],
  ['approval', 'status', { options: { choices: choices('draft', 'review', 'done') } }],
  ['row_no', 'auto_number', { isSystem: true }], ['created_at', 'created_at', { isSystem: true }],
  ['updated_at', 'updated_at', { isSystem: true }], ['created_by', 'created_by', { isSystem: true }],
  ['updated_by', 'updated_by', { isSystem: true }],
];

function makeMeta(): TableMeta {
  const columnsByKey: TableMeta['columnsByKey'] = new Map();
  COLUMNS.forEach(([key, type, extra], position) => {
    const id = uuidv7();
    columnsByKey.set(key, {
      id, tableId: TABLE_ID, key, label: key, type, position, required: false, unique: false, defaultValue: null,
      options: {}, rules: {}, width: null, hidden: false, isSystem: false, linkTableId: null, linkOnDelete: null,
      statusWorkflowId: null, deletedAt: null, indexStatus: 'ready', calc: null, calcStatus: null, calcHiddenOverride: false, physicalName: `c_${id.replace(/-/g, '')}`, ...extra,
    });
  });
  return {
    table: {
      id: TABLE_ID, workspaceId: uuidv7(), moduleId: uuidv7(), key: 'items', name: 'Items', singularName: 'Item',
      icon: null, color: null, position: 0, recordPrefix: 'ITM', titleColumnId: columnsByKey.get('name')!.id, settings: {},
      archivedAt: null, ddlInProgress: false, columns: [...columnsByKey.values()], workflows: [], checks: [],
    },
    schema: 'data_test',
    physicalName: `t_${TABLE_ID.replace(/-/g, '')}`,
    columnsByKey,
    schemaVersion: 1,
    hasRowSubscribers: false,
    rowSequence: `data_test.s_${TABLE_ID.replace(/-/g, '')}`,
  };
}

const meta = makeMeta();
const all: Record<string, AccessLevel> = Object.fromEntries([...meta.columnsByKey.keys()].map((k) => [k, 'edit']));
const d = { tz: 'UTC' };
const code = (c: string) => expect.objectContaining({ code: c });

describe('[query] list params', () => {
  test('defaults: 100 rows, row_no desc, workspace zone', () =>
    expect(parseListRowsParams({}, meta, { tz: 'Asia/Kolkata' })).toEqual({ filters: [], sort: { column: 'row_no', dir: 'desc' }, limit: 100, tz: 'Asia/Kolkata' }));
  test('limit above 500 is validation_failed; 0 too', () => {
    expect(() => parseListRowsParams({ limit: '501' }, meta, d)).toThrow(code('validation_failed'));
    expect(() => parseListRowsParams({ limit: '0' }, meta, d)).toThrow(code('validation_failed'));
    for (const limit of ['1.5', '-1', 'abc', '', ' 5', '1e2'])
      expect(() => parseListRowsParams({ limit }, meta, d)).toThrow(expect.objectContaining({ code: 'validation_failed', details: { issues: [expect.objectContaining({ path: ['limit'] })] } }));
    expect(parseListRowsParams({ limit: '500' }, meta, d).limit).toBe(500);
  });
  test('bad base64 filters → invalid_filter; 51 clauses → invalid_filter', () => {
    expect(() => parseListRowsParams({ filters: '%%%' }, meta, d)).toThrow(code('invalid_filter'));
    expect(() => parseListRowsParams({ filters: encodeFilters(Array(51).fill({ column: 'name', op: 'is_empty' })) }, meta, d)).toThrow(code('invalid_filter'));
  });
  test('cursor from another sort → invalid_cursor', () =>
    expect(() => parseListRowsParams({ sort: 'amount:asc', after: encodeCursor({ value: 1, id: 'x', sort: { column: 'name', dir: 'asc' } }) }, meta, d)).toThrow(code('invalid_cursor')));
  test('unknown IANA zone → validation_failed', () => expect(() => parseListRowsParams({ tz: 'Mars/Base' }, meta, d)).toThrow(code('validation_failed')));
  test('offset zones and blank are refused (PostgreSQL flips the sign of POSIX offsets)', () => {
    for (const tz of ['+05:30', '-03:00', '', ' UTC']) expect(() => parseListRowsParams({ tz }, meta, d)).toThrow(code('validation_failed'));
  });
  test('the zone is returned in its canonical spelling', () => {
    expect(parseListRowsParams({ tz: 'america/new_york' }, meta, d).tz).toBe('America/New_York');
    expect(parseListRowsParams({ tz: 'utc' }, meta, d).tz).toBe('UTC');
    expect(parseFacetParams({ tz: 'EUROPE/LONDON' }, meta, d).tz).toBe('Europe/London');
    expect(parseListRowsParams({ tz: 'Asia/Kolkata' }, meta, d).tz).toBe('Asia/Kolkata'); // not ICU's alias Asia/Calcutta
    expect(parseListRowsParams({ tz: 'asia/kolkata' }, meta, { tz: 'Asia/Kolkata' }).tz).toBe('Asia/Kolkata');
    expect(parseListRowsParams({}, meta, { tz: 'Asia/Kolkata' }).tz).toBe('Asia/Kolkata');
  });
  test('search shorter than 3 or longer than 200 characters → invalid_filter', () => {
    expect(MIN_SEARCH_CHARS).toBe(3);
    expect(MAX_SEARCH_CHARS).toBe(200);
    expect(() => parseListRowsParams({ search: 'ab' }, meta, d)).toThrow(code('invalid_filter'));
    expect(() => parseListRowsParams({ search: 'a'.repeat(201) }, meta, d)).toThrow(code('invalid_filter'));
    expect(parseListRowsParams({ search: 'app' }, meta, d).search).toBe('app');
  });
  test('filters, sort, cursor, view and tz round-trip into the query', () => {
    const filters: FilterClause[] = [{ column: 'stage', op: 'in', value: ['a', null] }, { column: 'row_no', op: 'gt', value: 2 }];
    const sort = { column: 'amount', dir: 'asc' } as const;
    const after = encodeCursor({ value: 10, id: uuidv7(), sort });
    const viewId = uuidv7();
    expect(parseListRowsParams({ filters: encodeFilters(filters), sort: 'amount:asc', after, limit: '20', view: viewId, tz: 'Asia/Kolkata' }, meta, d))
      .toEqual({ filters, sort, after, limit: 20, viewId, tz: 'Asia/Kolkata' });
  });
  test('a cursor whose row id is not a uuid → invalid_cursor', () =>
    expect(() => parseListRowsParams({ after: encodeCursor({ value: 1, id: 'x', sort: { column: 'row_no', dir: 'desc' } }) }, meta, d)).toThrow(code('invalid_cursor')));
  test('view must be a uuid', () =>
    expect(() => parseListRowsParams({ view: 'v1' }, meta, d)).toThrow(code('validation_failed')));
  test('view without sort: the sort is left to the view and its cursor is not checked against row_no desc', () => {
    const view = uuidv7();
    const after = encodeCursor({ value: 'a', id: uuidv7(), sort: { column: 'name', dir: 'asc' } });
    expect(parseListRowsParams({ view, after }, meta, d)).toEqual({ filters: [], after, limit: 100, viewId: view, tz: 'UTC' });
    expect(() => parseListRowsParams({ view, sort: 'amount:asc', after }, meta, d)).toThrow(code('invalid_cursor'));
  });
  test('filters and sort are checked against the table: unknown column, bad op, unsortable type', () => {
    expect(() => parseListRowsParams({ filters: encodeFilters([{ column: 'nope', op: 'is_empty' }]) }, meta, d)).toThrow(code('unknown_column'));
    expect(() => parseListRowsParams({ filters: encodeFilters([{ column: 'amount', op: 'contains', value: '1' }]) }, meta, d)).toThrow(code('invalid_filter'));
    expect(() => parseListRowsParams({ sort: 'nope:asc' }, meta, d)).toThrow(code('unknown_column'));
    expect(() => parseListRowsParams({ sort: 'tags:asc' }, meta, d)).toThrow(code('invalid_filter'));
    expect(() => parseListRowsParams({ sort: 'amount' }, meta, d)).toThrow(code('invalid_filter'));
  });
});

describe('[query] sorts and groups until P1.2/P1.3', () => {
  test('a sort list of one key parses as today', () => {
    expect(parseListRowsParams({ sort: 'amount:asc' }, meta, d).sort).toEqual({ column: 'amount', dir: 'asc' });
  });
  test('[query] params accept a sort list of two or three keys as `sorts`', () => {
    const q = parseListRowsParams({ sort: 'amount:asc,name:desc' }, meta, d);
    expect(q.sorts).toEqual([{ column: 'amount', dir: 'asc' }, { column: 'name', dir: 'desc' }]);
    expect(q.sort).toBeUndefined();
    expect(parseListRowsParams({ sort: 'amount:asc,name:desc,due:asc' }, meta, d).sorts).toHaveLength(3);
  });
  test('a cursor of one key is refused for a two-key sort, and the reverse', () => {
    const one = encodeCursor({ value: '1', id: '0190a3c2-0000-7000-8000-000000000001', sort: { column: 'amount', dir: 'asc' } });
    expect(() => parseListRowsParams({ sort: 'amount:asc,name:desc', after: one }, meta, d)).toThrow(code('invalid_cursor'));
    const two = encodeCompoundCursor({ values: ['1', 'x'], id: '0190a3c2-0000-7000-8000-000000000001', sorts: [{ column: 'amount', dir: 'asc' }, { column: 'name', dir: 'desc' }] });
    expect(parseListRowsParams({ sort: 'amount:asc,name:desc', after: two }, meta, d).after).toBe(two);
    expect(() => parseListRowsParams({ sort: 'amount:asc', after: two }, meta, d)).toThrow(code('invalid_cursor'));
  });
  test('a key that cannot be sorted refuses the whole list', () =>
    expect(() => parseListRowsParams({ sort: 'amount:asc,tags:asc' }, meta, d)).toThrow(code('invalid_filter')));
  test('a malformed or invalid sort list is still invalid_filter', () => {
    expect(() => parseListRowsParams({ sort: 'amount:asc,amount:desc' }, meta, d)).toThrow(code('invalid_filter'));
    expect(() => parseListRowsParams({ sort: 'amount:asc,' }, meta, d)).toThrow(code('invalid_filter'));
  });
  test('[query] params accept groups and validate every member', () => {
    const group = { any: [{ column: 'name', op: 'is_empty' }, { column: 'amount', op: 'is_empty' }] };
    expect(parseListRowsParams({ filters: encodeFilters([group as never]) }, meta, d).filters).toEqual([group]);
  });
  test('[query] group member errors carry details.path', () => {
    const f = (items: unknown[]) => parseListRowsParams({ filters: encodeFilters(items as never) }, meta, d);
    const top = { column: 'name', op: 'is_empty' };
    expect(() => f([top, { any: [top, { column: 'nope', op: 'is_empty' }] }])).toThrow(
      expect.objectContaining({ code: 'unknown_column', details: expect.objectContaining({ path: [1, 1] }) }),
    );
    expect(() => f([top, { any: [{ column: 'name', op: 'gt', value: 1 }, top] }])).toThrow(
      expect.objectContaining({ code: 'invalid_filter', details: expect.objectContaining({ path: [1, 0] }) }),
    );
  });
  test('[query] assertClausesVisible: hidden member gives hidden_column with path [1, 0]', () => {
    const top = { column: 'name', op: 'is_empty' } as const;
    const access = { name: 'edit', amount: 'hidden' } as Record<string, AccessLevel>;
    expect(() => assertClausesVisible(meta, [top, { any: [{ column: 'amount', op: 'is_empty' }, top] }], access)).toThrow(
      expect.objectContaining({ code: 'hidden_column', details: expect.objectContaining({ path: [1, 0] }) }),
    );
  });
});

describe('[query] facet params', () => {
  test('rowIds: comma-separated uuids, lowercased and de-duplicated; empty = no rows; bad or too many = validation_failed', () => {
    const A = '0190A3C2-0000-7000-8000-000000000001';
    expect(parseFacetParams({ rowIds: `${A},${A.toLowerCase()}` }, meta, d).rowIds).toEqual([A.toLowerCase()]);
    expect(parseListRowsParams({ rowIds: '' }, meta, d).rowIds).toEqual([]);
    expect(parseListRowsParams({}, meta, d).rowIds).toBeUndefined();
    expect(() => parseListRowsParams({ rowIds: 'nope' }, meta, d)).toThrow(code('validation_failed'));
    const many = Array.from({ length: 1001 }, (_, i) => `0190a3c2-0000-7000-8000-${String(i).padStart(12, '0')}`).join(',');
    expect(() => parseFacetParams({ rowIds: many }, meta, d)).toThrow(code('validation_failed'));
  });

  test('the typed rowIds of the query schemas must be uuids too', () => {
    for (const schema of [ListRowsQuerySchema, FacetQuerySchema]) {
      expect(schema.safeParse({ filters: [], rowIds: ['0190a3c2-0000-7000-8000-000000000001'] }).success).toBe(true);
      const bad = schema.safeParse({ filters: [], rowIds: ['nope'] });
      expect(bad.error?.issues.map((i) => i.path.join('.'))).toEqual(['rowIds.0']);
    }
  });

  test('defaults: 200 values, workspace zone', () =>
    expect(parseFacetParams({}, meta, { tz: 'Asia/Kolkata' })).toEqual({ filters: [], limit: 200, tz: 'Asia/Kolkata' }));
  test('limit 1–1000; bad filters, search and zone are refused', () => {
    expect(parseFacetParams({ limit: '1000' }, meta, d).limit).toBe(1000);
    expect(() => parseFacetParams({ limit: '1001' }, meta, d)).toThrow(code('validation_failed'));
    expect(() => parseFacetParams({ limit: '0' }, meta, d)).toThrow(code('validation_failed'));
    expect(() => parseFacetParams({ filters: '%%%' }, meta, d)).toThrow(code('invalid_filter'));
    expect(() => parseFacetParams({ search: 'ab' }, meta, d)).toThrow(code('invalid_filter'));
    expect(() => parseFacetParams({ tz: 'Mars/Base' }, meta, d)).toThrow(code('validation_failed'));
  });
  test('q (search within values) may be short but not longer than 200 characters', () => {
    expect(parseFacetParams({ q: 'a', search: 'apple' }, meta, d)).toEqual({ filters: [], search: 'apple', q: 'a', limit: 200, tz: 'UTC' });
    expect(() => parseFacetParams({ q: 'a'.repeat(201) }, meta, d)).toThrow(code('invalid_filter'));
  });
});

describe('[query] clause validation', () => {
  test('op not allowed for the column type → invalid_filter', () =>
    expect(() => validateClauses(meta, [{ column: 'amount', op: 'contains', value: '1' }], all)).toThrow(code('invalid_filter')));
  // #954: a checkbox takes is_true / is_false only; `eq` stays refused (accepting it needs more than the operator list: the grid's filter menu and new OR groups would change too), but the error names the right operators.
  test('eq on a checkbox is refused with a message that names is_true and is_false', () => {
    expect(() => validateClauses(meta, [{ column: 'done', op: 'eq', value: true }], all)).toThrow(expect.objectContaining({ code: 'invalid_filter', message: expect.stringMatching(/Operator eq does not apply to done.*is_true.*is_false/) }));
  });
  test('unknown column → unknown_column; hidden column → hidden_column', () => {
    expect(() => validateClauses(meta, [{ column: 'nope', op: 'is_empty' }], all)).toThrow(code('unknown_column'));
    expect(() => validateClauses(meta, [{ column: 'notes', op: 'is_empty' }], { ...all, notes: 'hidden' })).toThrow(code('hidden_column'));
  });
  test('hidden/unknown wins over an earlier member with an invalid op', () => {
    const bad = { column: 'amount', op: 'contains', value: '1' } as const;
    expect(() => validateClauses(meta, [{ any: [bad, { column: 'notes', op: 'is_empty' }] }], { ...all, notes: 'hidden' })).toThrow(code('hidden_column'));
    expect(() => validateClauses(meta, [{ any: [bad, { column: 'nope', op: 'is_empty' }] }], all)).toThrow(code('unknown_column'));
  });
  test.each([
    [{ column: 'amount', op: 'between', value: [1] }], [{ column: 'amount', op: 'gt', value: 'x' }],
    [{ column: 'stage', op: 'in', value: 'a' }], [{ column: 'stage', op: 'in', value: Array(1001).fill('a') }],
    [{ column: 'vendor', op: 'in', value: ['not-a-uuid'] }], [{ column: 'owner', op: 'in', value: ['x'] }],
    [{ column: 'due', op: 'eq', value: '2026-02-30' }], [{ column: 'due', op: 'eq', value: { relative: 'next_decade' } }],
    [{ column: 'name', op: 'contains', value: '' }], [{ column: 'tags', op: 'has_any', value: [] }],
    // beyond the plan's list
    [{ column: 'amount', op: 'between', value: [20, 10] }], [{ column: 'amount', op: 'eq', value: Infinity }],
    [{ column: 'at', op: 'gte', value: '2026-09-27 10:00' }], [{ column: 'at', op: 'between', value: ['2026-09-28T00:00Z', '2026-09-27T00:00Z'] }],
    [{ column: 'name', op: 'eq', value: 3 }], [{ column: 'amount', op: 'eq', value: { relative: 'today' } }],
    [{ column: 'created_by', op: 'in', value: ['x'] }],
    // a relative value is only for date-like columns, never a list member
    [{ column: 'amount', op: 'neq', value: { relative: 'today' } }], [{ column: 'amount', op: 'lt', value: { relative: 'today' } }],
    [{ column: 'due', op: 'lt', value: { relative: 'next_decade' } }], [{ column: 'due', op: 'gte', value: [{ relative: 'today' }] }],
    [{ column: 'due', op: 'neq', value: { relative: 'next_decade' } }],
  ])('bad value %j → invalid_filter', (c) => expect(() => validateClauses(meta, [c as FilterClause], all)).toThrow(code('invalid_filter')));
  test.each([
    [{ column: 'amount', op: 'between', value: [10, 20] }], [{ column: 'price', op: 'lte', value: 10.01 }],
    [{ column: 'due', op: 'between', value: ['2026-09-01', { relative: 'today' }] }], [{ column: 'due', op: 'eq', value: { relative: 'this_month' } }],
    [{ column: 'at', op: 'between', value: { relative: 'last_7_days' } }], [{ column: 'at', op: 'gt', value: '2026-09-27T10:00:00+05:30' }],
    [{ column: 'stage', op: 'in', value: ['a', 'unknown-option', null] }], [{ column: 'approval', op: 'not_in', value: ['draft'] }],
    [{ column: 'tags', op: 'has_all', value: ['x', 'y'] }], [{ column: 'done', op: 'is_false' }], [{ column: 'doc', op: 'is_not_empty' }],
    [{ column: 'name', op: 'in', value: ['apple', null] }], [{ column: 'email', op: 'ends', value: '@acme.example.com' }],
    // Q3 (2026-09-29): a relative date value is allowed for the negation too
    [{ column: 'due', op: 'neq', value: { relative: 'today' } }], [{ column: 'at', op: 'neq', value: { relative: 'last_7_days' } }],
    // and for before / after
    [{ column: 'due', op: 'lt', value: { relative: 'today' } }], [{ column: 'due', op: 'lte', value: { relative: 'this_month' } }],
    [{ column: 'at', op: 'gt', value: { relative: 'yesterday' } }], [{ column: 'created_at', op: 'gte', value: { relative: 'this_week' } }],
  ])('good value %j is accepted', (c) => expect(() => validateClauses(meta, [c as FilterClause], all)).not.toThrow());
  test.each([
    [{ column: 'due', op: 'eq', value: '0000-01-01' }], [{ column: 'due', op: 'between', value: ['0000-12-31', '2026-01-01'] }],
    [{ column: 'due', op: 'in', value: ['2026-01-01', '0000-06-06'] }], [{ column: 'at', op: 'gt', value: '0000-01-01T00:00:00Z' }],
    [{ column: 'at', op: 'lt', value: '2026-01-01T00:00:00+16:00' }], [{ column: 'at', op: 'lt', value: '2026-01-01T00:00:00-23:59' }],
    [{ column: 'created_at', op: 'gte', value: '2026-01-01T00:00+20:00' }],
  ])('a value Postgres would reject (year 0000, offset beyond +-15:59) %j → invalid_filter', (c) =>
    expect(() => validateClauses(meta, [c as FilterClause], all)).toThrow(code('invalid_filter')));
  test.each([
    [{ column: 'due', op: 'eq', value: '0001-01-01' }], [{ column: 'at', op: 'lt', value: '2026-01-01T00:00:00+15:59' }],
    [{ column: 'at', op: 'lt', value: '2026-01-01T00:00:00-12:00' }], [{ column: 'at', op: 'gt', value: '2026-01-01T00:00:00Z' }],
  ])('edge value %j that Postgres accepts is accepted', (c) => expect(() => validateClauses(meta, [c as FilterClause], all)).not.toThrow());
  test('the same value is refused at request parse time', () =>
    expect(() => parseListRowsParams({ filters: encodeFilters([{ column: 'due', op: 'eq', value: '0000-01-01' }]) }, meta, d)).toThrow(code('invalid_filter')));
  test('link/member in accepts uuids and null ("(Empty)")', () =>
    expect(() => validateClauses(meta, [{ column: 'vendor', op: 'in', value: [uuidv7(), null] }], all)).not.toThrow());
  test('system columns are filterable', () =>
    expect(() =>
      validateClauses(meta, [
        { column: 'row_no', op: 'between', value: [1, 3] }, { column: 'created_at', op: 'eq', value: { relative: 'today' } },
        { column: 'updated_at', op: 'lt', value: '2026-09-27T00:00:00Z' }, { column: 'created_by', op: 'in', value: [uuidv7()] },
        { column: 'updated_by', op: 'is_not_empty' },
      ], all),
    ).not.toThrow());
  test('a column missing from the access map counts as hidden', () => {
    const { amount: _amount, ...rest } = all;
    expect(() => validateClauses(meta, [{ column: 'amount', op: 'is_empty' }], rest)).toThrow(code('hidden_column'));
  });
  test('a column keyed like an Object.prototype member is still hidden when missing from the map', () => {
    const m = makeMeta();
    const base = m.columnsByKey.get('name')!;
    m.columnsByKey.set('constructor', { ...base, id: uuidv7(), key: 'constructor' });
    expect(() => validateClauses(m, [{ column: 'constructor', op: 'is_empty' }], all)).toThrow(code('hidden_column'));
    expect(() => assertSortable(m, { column: 'constructor', dir: 'asc' }, all)).toThrow(code('hidden_column'));
  });
  test('a deleted column is unknown', () => {
    const m = makeMeta();
    m.columnsByKey.set('due', { ...m.columnsByKey.get('due')!, deletedAt: '2026-09-27T00:00:00Z' });
    expect(() => validateClauses(m, [{ column: 'due', op: 'is_empty' }], all)).toThrow(code('unknown_column'));
    expect(() => parseListRowsParams({ sort: 'due:asc' }, m, d)).toThrow(code('unknown_column'));
  });
  test('sort on a hidden column → hidden_column; on file → invalid_filter', () => {
    expect(() => assertSortable(meta, { column: 'notes', dir: 'asc' }, { ...all, notes: 'hidden' })).toThrow(code('hidden_column'));
    expect(() => assertSortable(meta, { column: 'doc', dir: 'asc' }, all)).toThrow(code('invalid_filter'));
  });
  test('sort on multi_select → invalid_filter; unknown → unknown_column; system and plain columns are sortable', () => {
    expect(() => assertSortable(meta, { column: 'tags', dir: 'desc' }, all)).toThrow(code('invalid_filter'));
    expect(() => assertSortable(meta, { column: 'nope', dir: 'asc' }, all)).toThrow(code('unknown_column'));
    for (const column of ['row_no', 'created_at', 'updated_by', 'name', 'amount', 'due', 'stage', 'vendor', 'approval'])
      expect(() => assertSortable(meta, { column, dir: 'asc' }, all)).not.toThrow();
  });
});

describe('[query] viewAs', () => {
  test('absent → undefined; role:<key> → {roleKey}; user:<uuid> → {userId}', () => {
    const id = uuidv7();
    expect(parseViewAs(undefined)).toBeUndefined();
    expect(parseViewAs('role:sales_rep')).toEqual({ roleKey: 'sales_rep' });
    expect(parseViewAs(`user:${id}`)).toEqual({ userId: id });
    expect(parseViewAs(`user:${id.toUpperCase()}`)).toEqual({ userId: id });
  });
  test.each(['', 'role:', 'user:', 'user:not-a-uuid', 'role:Bad Key', 'group:x', 'sales_rep'])('malformed %j → validation_failed', (raw) =>
    expect(() => parseViewAs(raw)).toThrow(code('validation_failed')));
});

describe('[query] assertLimit (direct callers of QueryService)', () => {
  test.each([1, 500, 5000, 100_000])('accepts %s', (n) => {
    expect(() => assertLimit(n)).not.toThrow();
  });
  test.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 100_001, '10', null, undefined])('rejects %s as validation_failed on limit', (n) => {
    expect(() => assertLimit(n)).toThrow(expect.objectContaining({ code: 'validation_failed', details: { issues: [expect.objectContaining({ path: ['limit'] })] } }));
  });
});

describe('[query] stored sorts', () => {
  const a = { column: 'amount', dir: 'asc' as const };
  const b = { column: 'name', dir: 'desc' as const };
  test('readStoredSorts reads null, the legacy object, an array and []', () => {
    expect(readStoredSorts(null)).toEqual([]);
    expect(readStoredSorts(undefined)).toEqual([]);
    expect(readStoredSorts(a)).toEqual([a]);
    expect(readStoredSorts([a, b])).toEqual([a, b]);
    expect(readStoredSorts([])).toEqual([]);
  });
  test('storedSorts writes null, the legacy object for one key, an array for more', () => {
    expect(storedSorts([])).toBeNull();
    expect(storedSorts([a])).toEqual(a);
    expect(storedSorts([a, b])).toEqual([a, b]);
  });
  test('resolveView rejects sort together with sorts', async () => {
    const qs = new QueryService(null as never, null as never);
    await expect(qs.resolveView({} as never, {} as never, { filters: [], sort: a, sorts: [a] })).rejects.toMatchObject({ code: 'invalid_filter' });
  });
  test('sortsOf treats an empty list as the default sort', () => {
    expect(sortsOf({ sorts: [] })).toEqual([{ column: 'row_no', dir: 'desc' }]);
    expect(sortsOf({ sorts: [], sort: a })).toEqual([a]);
    expect(sortsOf({ sorts: [a, b] })).toEqual([a, b]);
  });
  test('assertSortList refuses empty, over-long, duplicate and row_no-not-last lists', () => {
    const c = { column: 'due', dir: 'asc' as const };
    const d = { column: 'at', dir: 'asc' as const };
    const rn = { column: 'row_no', dir: 'asc' as const };
    for (const bad of [[], [a, b, c, d], [a, a], [rn, a]]) expect(() => assertSortList(bad)).toThrow(expect.objectContaining({ code: 'invalid_filter' }));
    for (const ok of [[a], [a, b, c], [a, rn]]) expect(() => assertSortList(ok)).not.toThrow();
  });
  test('resolveView refuses an empty or invalid sorts list from a direct caller', async () => {
    const qs = new QueryService(null as never, null as never);
    for (const sorts of [[], [a, a]]) await expect(qs.resolveView({} as never, {} as never, { filters: [], sorts })).rejects.toMatchObject({ code: 'invalid_filter' });
  });
});
