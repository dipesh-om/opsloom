import type { AccessLevel, ResolvedAccess } from '@wb/types';
import { tableMetaFixture } from '../../access/scope/fixtures';
import { assertGroupable } from '../../tables/views/views.service';
import { pruneStale } from '../../tables/views/prune';
import { visibleColumns } from './access-scope';
import { compileListSql, facetColumn } from './compile';
import { assertClausesVisible, assertSortable } from './params';
import { toRowDTO } from '../row-mapper';
import { readableTitle } from './row-reader';

// [query] Every consumer of the reader's column map fails closed on a key it does not list (K lists every column, so a
// missing key is a bug or a stale map, never "unrestricted"). All of them go through access-scope's levelOf.
const meta = tableMetaFixture({ name: 'text', amount: 'number', stage: 'single_select' });
const phys = (k: string) => meta.columnsByKey.get(k)!.physicalName;
const partial: Record<string, AccessLevel> = { name: 'edit' }; // amount and stage are not listed
/** A full record of the generated table's system columns (A's mapper requires them, unlike the old stand-in). */
const rec = (cells: Record<string, unknown>): Record<string, unknown> => ({
  id: 'x', row_no: 1, version: 1, created_at: new Date('2026-01-01T00:00:00Z'), created_by: null, updated_at: new Date('2026-01-01T00:00:00Z'), updated_by: null, archived_at: null, ...cells,
});
const code = (c: string) => expect.objectContaining({ code: c });

describe('[query] a column missing from the access map is hidden everywhere', () => {
  test('params: filters and sort refuse it (hidden_column)', () => {
    expect(() => assertClausesVisible(meta, [{ column: 'amount', op: 'is_empty' }], partial)).toThrow(code('hidden_column'));
    expect(() => assertSortable(meta, { column: 'amount', dir: 'asc' }, partial)).toThrow(code('hidden_column'));
  });
  test('facetColumn refuses it', () => expect(() => facetColumn(meta, 'amount', partial)).toThrow(code('hidden_column')));
  test('assertGroupable (views) refuses it', () => expect(() => assertGroupable(meta, 'amount', partial)).toThrow(code('hidden_column')));
  test('pruneStale (views) drops layout entries, filters, sort and group-by naming it', () => {
    const out = pruneStale(meta, { columns: partial }, {
      filters: [{ column: 'amount', op: 'is_empty' }, { column: 'name', op: 'is_empty' }],
      sorts: [{ column: 'amount', dir: 'asc' }, { column: 'name', dir: 'desc' }],
      columns: [{ key: 'amount', visible: true }, { key: 'name', visible: true }] as never,
      groupBy: null,
    });
    expect(out.filters).toEqual([{ column: 'name', op: 'is_empty' }]);
    expect(out.sorts).toEqual([{ column: 'name', dir: 'desc' }]);
    expect((out.columns as { key: string }[]).map((c) => c.key)).toEqual(['name']);
  });
  test('visibleColumns and the list SELECT omit it', () => {
    expect(visibleColumns(meta, { columns: partial }).map((c) => c.key)).toEqual(['name']);
    const c = compileListSql(meta, { filters: [] }, null, { columns: partial });
    expect(c.sql).toContain(phys('name'));
    expect(c.sql).not.toContain(phys('amount'));
  });
  test('search: no visible searchable column → nothing matches, and search_text (all columns) is not used', () => {
    const none = compileListSql(meta, { filters: [], search: 'needle' }, null, { columns: {} });
    expect(none.sql).not.toContain('search_text');
    const some = compileListSql(meta, { filters: [], search: 'needle' }, null, { columns: partial });
    expect(some.sql).not.toContain('search_text');
    expect(some.sql).toContain(phys('name'));
    expect(some.sql).not.toContain(phys('stage'));
  });
  test('toRowDTO (A\'s mapper) omits the value of a key missing from the access map', () => {
    const access = { columns: partial } as unknown as ResolvedAccess;
    const dto = toRowDTO(meta, rec({ [phys('name')]: 'n', [phys('amount')]: 5 }), access);
    expect(Object.keys(dto.values)).toEqual(['name']);
  });
  test('toRowDTO never reads Object.prototype: a column keyed constructor/toString stays hidden when unlisted', () => {
    const odd = tableMetaFixture(Object.fromEntries(['constructor', 'toString', 'name'].map((k) => [k, 'text'])));
    const p = (k: string) => odd.columnsByKey.get(k)!.physicalName;
    const dto = toRowDTO(odd, rec({ [p('constructor')]: 'x', [p('toString')]: 'y', [p('name')]: 'n' }), { columns: { name: 'read' } } as unknown as ResolvedAccess);
    expect(Object.keys(dto.values)).toEqual(['name']);
  });
  test('readableTitle: a title column missing from the target map is unreadable', () => {
    const access = (columns: Record<string, AccessLevel>) => ({ actions: ['view'], columns }) as unknown as ResolvedAccess;
    const titled = { ...meta, table: { ...meta.table, titleColumnId: meta.columnsByKey.get('name')!.id } };
    expect(readableTitle({ meta: titled, access: access({ name: 'read' }) })?.key).toBe('name');
    expect(readableTitle({ meta: titled, access: access({}) })).toBeNull();
    expect(readableTitle({ meta: titled, access: access({ name: 'hidden' }) })).toBeNull();
  });
});
