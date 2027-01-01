import type { AccessLevel, EffectiveAccess, RowDTO, TableMeta } from '@wb/types';
import { opsRowLink } from '@wb/types';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely';
import { RowContext, rowLabel } from './row-context';

const meta = {
  table: { titleColumnId: 'col-title' },
  columnsByKey: new Map([
    ['title', { id: 'col-title', key: 'title' }],
    ['amount', { id: 'col-amount', key: 'amount' }],
  ]),
} as unknown as TableMeta;
const noTitle = { table: { titleColumnId: null }, columnsByKey: meta.columnsByKey } as unknown as TableMeta;

const row = (over: { displayId: string; values: RowDTO['values'] }): RowDTO => ({ id: 'r1', ...over }) as unknown as RowDTO;
const acc = (columns: Record<string, AccessLevel>): EffectiveAccess => ({ columns }) as unknown as EffectiveAccess;

describe('[collab] row labels and links', () => {
  test('label uses the title column when visible', () =>
    expect(rowLabel(meta, row({ displayId: 'REQ-0004', values: { title: 'Desk lamp' } }), acc({ title: 'read' }))).toBe('REQ-0004 · Desk lamp'));
  test('label drops a hidden title', () =>
    expect(rowLabel(meta, row({ displayId: 'REQ-0004', values: { title: 'Desk lamp' } }), acc({ title: 'hidden' }))).toBe('REQ-0004'));
  test('label drops an empty or whitespace title', () => {
    expect(rowLabel(meta, row({ displayId: 'REQ-0004', values: { title: '   ' } }), acc({ title: 'read' }))).toBe('REQ-0004');
    expect(rowLabel(meta, row({ displayId: 'REQ-0004', values: {} }), acc({ title: 'edit' }))).toBe('REQ-0004');
  });
  test('label without a title column is the display id', () =>
    expect(rowLabel(noTitle, row({ displayId: 'REQ-0004', values: { title: 'x' } }), acc({ title: 'read' }))).toBe('REQ-0004'));
  test('ops link selects the tab', () => expect(opsRowLink('acme', 't1', 'r1', 'notes')).toBe('/acme/t/t1/r/r1#notes'));
});

describe('[collab] row context reads stored physical names', () => {
  test('load selects from the stored schema and table and carries the schema_version guard', async () => {
    const seen: string[] = [];
    const tx = new Kysely<never>({
      dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(), createIntrospector: (d) => new PostgresIntrospector(d), createQueryCompiler: () => new PostgresQueryCompiler() },
      log: (e) => {
        seen.push(e.query.sql);
      },
    });
    const table = { table: { id: '11111111-1111-1111-1111-111111111111' }, schema: 'data_x', physicalName: 'orders', schemaVersion: 3, columnsByKey: new Map() } as unknown as TableMeta;
    const rc = new RowContext({ assertRow: async () => ({ columns: {} }) } as never, { load: async () => table } as never);
    await expect(rc.load(tx as never, { workspaceId: 'w' } as never, table.table.id, '22222222-2222-2222-2222-222222222222', 'read' as never)).rejects.toMatchObject({ code: 'not_found' });
    const q = seen.find((s) => s.includes('"data_x"."orders"'));
    expect(q).toBeDefined();
    expect(q).toContain('private.assert_schema_version');
  });
});
