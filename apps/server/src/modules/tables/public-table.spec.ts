import type { ColumnDTO, TableDTO } from '@wb/types';
import { toPublicTable } from './tables.service';

const col = (key: string): ColumnDTO & { physicalName: string } => ({ key, physicalName: `c_${key}` }) as ColumnDTO & { physicalName: string };
const table = { id: 't', columns: ['listed', 'unlisted', 'hiddenCol', 'constructor'].map(col) } as unknown as TableDTO;

describe('[tables] toPublicTable', () => {
  test('a column missing from the access map is left out, like a hidden one (fail closed)', () => {
    const out = toPublicTable(table, { listed: 'read', hiddenCol: 'hidden' });
    expect(out.columns.map((c) => c.key)).toEqual(['listed']);
  });

  test('physical names never leave the server', () => {
    const out = toPublicTable(table, Object.fromEntries(['listed', 'unlisted', 'hiddenCol', 'constructor'].map((k) => [k, 'edit' as const])));
    expect(out.columns.every((c) => !('physicalName' in c))).toBe(true);
  });

  test('without an access map (builder paths) every column is returned', () => {
    expect(toPublicTable(table).columns).toHaveLength(4);
  });
});
