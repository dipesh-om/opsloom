import type { ResolvedDefinition } from './definition';
import { columnsReadByTable, hiddenColumnsRead, isHiddenLevel } from './report-owner-access';

const def = {
  version: 1,
  source: { kind: 'state_time', tableId: 'T1', statusColumnId: 'cs', windowDays: 7 },
  joins: [{ as: 'j1', from: 'source', linkColumnId: 'cl', tableId: 'T2' }],
  filters: [
    {
      any: [
        { column: 'cf', op: 'eq', value: 1 },
        { column: 'j1.cg', op: 'eq', value: 2 },
      ],
    },
  ],
  dimensions: [
    { key: 'day', label: 'Day', ref: 'state.day' },
    { key: 'hub', label: 'Hub', ref: 'j1.cn' },
    { key: 'v', label: 'V', ref: 'id' },
  ],
  measures: [
    { key: 'n', label: 'N', fn: 'sum', ref: 'state.seconds', where: [{ column: 'cw', op: 'eq', value: 1 }] },
    { key: 'c', label: 'C', fn: 'count', ref: 'cc' },
    { key: 'p', label: 'P', fn: 'percent', numerator: 'n', denominator: 'c' },
  ],
} as unknown as ResolvedDefinition;

describe('[reports] owner access re-check', () => {
  test('columnsReadByTable finds every reference (source, joins, filters, groups, where, status column), none for id/state refs', () => {
    const m = columnsReadByTable(def);
    expect([...(m.get('T1') ?? [])].sort()).toEqual(['cc', 'cf', 'cl', 'cs', 'cw']);
    expect([...(m.get('T2') ?? [])].sort()).toEqual(['cg', 'cn']);
  });

  const keys: Record<string, string> = { cs: 'status', cl: 'hub', cf: 'f', cw: 'w', cc: 'c', cg: 'g', cn: 'name' };
  const keyOf = (_t: string, c: string) => keys[c];
  const all = (hidden: Record<string, string[]> = {}): Map<string, Record<string, string>> =>
    new Map(
      [['T1', ['status', 'hub', 'f', 'w', 'c']] as const, ['T2', ['g', 'name']] as const].map(([t, ks]) => [t, Object.fromEntries(ks.map((k) => [k, (hidden[t] ?? []).includes(k) ? 'hidden' : 'edit']))]),
    );

  test('hiddenColumnsRead reports a read column the viewer cannot see, in any table', () => {
    expect(hiddenColumnsRead(def, all(), keyOf)).toEqual([]);
    expect(hiddenColumnsRead(def, all({ T2: ['name'] }), keyOf)).toEqual([{ tableId: 'T2', column: 'name' }]);
    expect(hiddenColumnsRead(def, all({ T1: ['f', 'zzz'], T2: ['g'] }), keyOf)).toEqual([
      { tableId: 'T1', column: 'f' },
      { tableId: 'T2', column: 'g' },
    ]);
  });

  test('a hidden column that the report does not read is fine', () => {
    expect(hiddenColumnsRead(def, all({ T1: ['other'] }), keyOf)).toEqual([]);
  });

  test('fails closed: an unresolvable column id, a key with no level, and a table with no level map are all hidden', () => {
    expect(hiddenColumnsRead(def, all(), (t, c) => (c === 'cn' ? undefined : keys[c]))).toEqual([{ tableId: 'T2', column: 'cn' }]);
    const gap = all();
    delete gap.get('T1')!['hub'];
    expect(hiddenColumnsRead(def, gap, keyOf)).toEqual([{ tableId: 'T1', column: 'hub' }]);
    const noTable = all();
    noTable.delete('T2');
    expect(hiddenColumnsRead(def, noTable, keyOf).map((h) => h.tableId)).toEqual(['T2', 'T2']);
  });
});

describe('[reports] isHiddenLevel (fail closed)', () => {
  it('hides a missing or hidden level and shows the rest', () => {
    expect(isHiddenLevel(undefined)).toBe(true);
    expect(isHiddenLevel('hidden')).toBe(true);
    expect(isHiddenLevel('read')).toBe(false);
    expect(isHiddenLevel('edit')).toBe(false);
  });
});
