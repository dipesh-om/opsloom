import type { TableMeta } from '@wb/types';
import { columnLevels, columnLevelsWithVia, maskedColumnsOf } from './levels';
import { tableMetaFixture } from './scope/fixtures';

/** A column's id within a fixture TableMeta (the plan's tests address columns by key, not id). */
const col = (t: TableMeta, key: string): string => t.columnsByKey.get(key)!.id;

describe('[access] column levels', () => {
  test('defaults inherit actions; explicit overrides per role; highest wins; status capped at read', () => {
    const t = tableMetaFixture({ amount: 'number', salary: 'number', stage: 'status' });
    const lv = columnLevels(
      t,
      [
        { roleKey: 'member', actions: ['view'] },
        { roleKey: 'clerk', actions: ['view', 'edit'] },
      ],
      [
        { tableId: t.table.id, columnId: col(t, 'salary'), roleKey: 'clerk', level: 'hidden' },
        { tableId: t.table.id, columnId: col(t, 'salary'), roleKey: 'member', level: 'hidden' },
      ],
    );
    expect(lv).toMatchObject({ amount: 'edit', salary: 'hidden', stage: 'read', row_no: 'read' });
  });

  test('hiding for clerk while member still reads leaves it readable (no deny)', () => {
    const t = tableMetaFixture({ salary: 'number' });
    expect(
      columnLevels(
        t,
        [
          { roleKey: 'member', actions: ['view'] },
          { roleKey: 'clerk', actions: ['view'] },
        ],
        [{ tableId: t.table.id, columnId: col(t, 'salary'), roleKey: 'clerk', level: 'hidden' }],
      ).salary,
    ).toBe('read');
  });

  test('status and system columns are capped at read even when the role holds edit', () => {
    const t = tableMetaFixture({ stage: 'status' });
    const lv = columnLevels(t, [{ roleKey: 'member', actions: ['view', 'edit'] }], []);
    expect(lv.stage).toBe('read'); // status column
    expect(lv.row_no).toBe('read'); // system column
    expect(lv.created_by).toBe('read'); // system column
  });

  test('a subject without view has every column hidden, whatever column_access says', () => {
    const t = tableMetaFixture({ amount: 'number' });
    const lv = columnLevels(t, [{ roleKey: 'member', actions: [] }], [{ tableId: t.table.id, columnId: col(t, 'amount'), roleKey: 'member', level: 'edit' }]);
    expect(lv.amount).toBe('hidden');
    expect(lv.row_no).toBe('hidden');
  });
});

describe('[security] [access] the masked level (CE-A3)', () => {
  const masked = (t: TableMeta, key: string, roleKey: string) => ({ tableId: t.table.id, columnId: col(t, key), roleKey, level: 'masked' as const });
  const grants = (...roles: string[]) => roles.map((roleKey) => ({ roleKey, actions: ['view' as const] }));

  test('a masked column reads hidden in columns and is listed with its format and role', () => {
    const t = tableMetaFixture({ phone: 'phone', note: 'text' });
    t.columnsByKey.get('phone')!.mask = { kind: 'last', n: 4 };
    const info = columnLevelsWithVia(t, grants('member'), [masked(t, 'phone', 'member')]);
    expect(info.phone).toEqual({ level: 'hidden', via: null, masked: { via: 'member', spec: { kind: 'last', n: 4 } } });
    expect(info.note).toEqual({ level: 'read', via: 'member' });
    expect(columnLevels(t, grants('member'), [masked(t, 'phone', 'member')]).phone).toBe('hidden');
    expect(maskedColumnsOf(info)).toEqual({ phone: { kind: 'last', n: 4 } });
  });

  test('a column without a stored format masks fully', () => {
    const t = tableMetaFixture({ phone: 'phone' });
    expect(maskedColumnsOf(columnLevelsWithVia(t, grants('member'), [masked(t, 'phone', 'member')]))).toEqual({ phone: { kind: 'full' } });
  });

  test('highest level wins: a role that reads (derived) beats a masking role, and a masking role beats a hiding one', () => {
    const t = tableMetaFixture({ phone: 'phone' });
    const both = [...grants('clerk'), { roleKey: 'hr', actions: ['view' as const] }];
    expect(columnLevels(t, both, [masked(t, 'phone', 'clerk')]).phone).toBe('read'); // hr still reads
    const hide = { tableId: t.table.id, columnId: col(t, 'phone'), roleKey: 'hr', level: 'hidden' as const };
    const info = columnLevelsWithVia(t, both, [masked(t, 'phone', 'clerk'), hide]);
    expect(info.phone.masked?.via).toBe('clerk');
  });

  test('masking is never derived from actions', () => {
    const t = tableMetaFixture({ phone: 'phone' });
    expect(maskedColumnsOf(columnLevelsWithVia(t, [{ roleKey: 'member', actions: ['view', 'edit'] }], []))).toEqual({});
  });

  test('a masked row on a column that cannot be masked resolves hidden, not masked (type, status, system, calc)', () => {
    const t = tableMetaFixture({ when: 'date', stage: 'status', total: 'number' });
    t.columnsByKey.get('total')!.calc = { rule: 'r', pin: null, inputs: {}, asOf: null } as never;
    const info = columnLevelsWithVia(t, grants('member'), [masked(t, 'when', 'member'), masked(t, 'stage', 'member'), masked(t, 'total', 'member'), masked(t, 'created_by', 'member')]);
    expect(maskedColumnsOf(info)).toEqual({});
    for (const k of ['when', 'stage', 'total', 'created_by']) expect(info[k].level).toBe('hidden');
  });

  test('an unknown stored level (a future one, a corrupt row) resolves hidden', () => {
    const t = tableMetaFixture({ note: 'text' });
    const future = { tableId: t.table.id, columnId: col(t, 'note'), roleKey: 'member', level: 'redacted' } as never;
    expect(columnLevels(t, grants('member'), [future]).note).toBe('hidden');
  });

  test('a subject without view sees a masked column hidden and not masked', () => {
    const t = tableMetaFixture({ phone: 'phone' });
    const info = columnLevelsWithVia(t, [{ roleKey: 'member', actions: [] }], [masked(t, 'phone', 'member')]);
    expect(info.phone).toEqual({ level: 'hidden', via: null });
  });

  test('a calculated column over a masked input is hidden (the cap needs no new code)', () => {
    const t = tableMetaFixture({ phone: 'phone', shown: 'text' });
    t.columnsByKey.get('shown')!.calc = { rule: 'r', pin: null, inputs: { a: { column: 'phone' } }, asOf: null } as never;
    const info = columnLevelsWithVia(t, grants('member'), [masked(t, 'phone', 'member')]);
    expect(info.shown.level).toBe('hidden');
    expect(info.shown.masked).toBeUndefined();
  });
});
