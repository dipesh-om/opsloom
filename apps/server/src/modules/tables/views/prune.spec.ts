import type { AccessLevel, FilterItem } from '@wb/types';
import { tableMetaFixture } from '../../access/scope/fixtures';
import { pruneStale } from './prune';

const meta = tableMetaFixture({ amount: 'number', name: 'text', due: 'date' });
const access = (hidden: string[] = []): { columns: Record<string, AccessLevel> } => ({
  columns: Object.fromEntries([...meta.columnsByKey.keys()].map((k) => [k, hidden.includes(k) ? 'hidden' : 'edit'])) as Record<string, AccessLevel>,
});
const parts = (filters: FilterItem[]) => ({ filters, sorts: [], columns: [], groupBy: null });
const name: FilterItem = { column: 'name', op: 'is_empty' };
const amt: FilterItem = { column: 'amount', op: 'is_empty' };
const due: FilterItem = { column: 'due', op: 'is_empty' };

describe('[query] prune OR-groups', () => {
  test('[query] prune drops whole group when any member is hidden', () => {
    const g: FilterItem = { any: [name, amt] };
    expect(pruneStale(meta, access(['amount']), parts([due, g])).filters).toEqual([due]);
  });
  test('a group whose members are all visible is kept as authored', () => {
    const g: FilterItem = { any: [amt, name] };
    expect(pruneStale(meta, access(), parts([g, due])).filters).toEqual([g, due]);
  });
  test('a group with a member on a deleted column is dropped whole', () => {
    const m = tableMetaFixture({ amount: 'number', name: 'text' });
    const a = { columns: Object.fromEntries([...m.columnsByKey.keys()].map((k) => [k, 'edit'])) as Record<string, AccessLevel> };
    expect(pruneStale(m, a, parts([{ any: [name, due] }, amt])).filters).toEqual([amt]);
  });
  test('an invalid-op member followed by a hidden member still drops the group (no hidden-column leak)', () => {
    const bad: FilterItem = { column: 'name', op: 'gt' as never, value: 1 };
    const g: FilterItem = { any: [bad, amt] };
    expect(pruneStale(meta, access(['amount']), parts([due, g])).filters).toEqual([due]);
  });
  test('removed counts dropped clauses (group members each) plus each dropped sort key', () => {
    const g: FilterItem = { any: [name, amt] };
    expect(pruneStale(meta, access(['amount']), parts([g])).removed).toBe(2);
    const out = pruneStale(meta, access(['amount']), { filters: [g, due], sorts: [{ column: 'amount', dir: 'asc' }, { column: 'name', dir: 'asc' }], columns: [], groupBy: null });
    expect(out.removed).toBe(3);
    const two = pruneStale(meta, access(['amount', 'name']), { filters: [], sorts: [{ column: 'name', dir: 'asc' }, { column: 'due', dir: 'asc' }, { column: 'amount', dir: 'asc' }], columns: [], groupBy: null });
    expect(two.sorts).toEqual([{ column: 'due', dir: 'asc' }]);
    expect(two.removed).toBe(2);
  });
});

describe('[query] [security] prune keeps no group-by on a sensitive column', () => {
  test('a stored sensitive groupBy reads back as null; a plain visible one stays', () => {
    const m = tableMetaFixture({ name: 'text', uid: 'sensitive' });
    const a = { columns: Object.fromEntries([...m.columnsByKey.keys()].map((k) => [k, 'edit'])) as Record<string, AccessLevel> };
    expect(pruneStale(m, a, { filters: [], sorts: [], columns: [], groupBy: 'uid' }).groupBy).toBeNull();
    expect(pruneStale(m, a, { filters: [], sorts: [], columns: [], groupBy: 'name' }).groupBy).toBe('name');
  });
});

describe('[query] prune follows the predicate map (SLH-E2)', () => {
  const wide = (stateHidden: string[]) => ({ ...access(), predicateColumns: access(stateHidden).columns });
  test('a filter, a sort and the group-by on a state-hidden column go; the layout keeps the column', () => {
    const out = pruneStale(meta, wide(['amount']), { filters: [amt, due], sorts: [{ column: 'amount', dir: 'asc' }], columns: [{ key: 'amount' } as never], groupBy: 'amount' });
    expect(out.filters).toEqual([due]);
    expect(out.sorts).toEqual([]);
    expect(out.groupBy).toBeNull();
    expect(out.columns).toHaveLength(1);
  });
  test('without a predicate map nothing changes (managers, engine actors)', () => {
    expect(pruneStale(meta, access(), parts([amt, due])).filters).toEqual([amt, due]);
  });
});
