import { anyUnmanagedOther, sameReadTables, startCheckReadKeys } from './start-check-reads';

describe('[platform] start-check reads', () => {
  it('sameReadTables is true for the same ids in any order and false for a different set', () => {
    expect(sameReadTables([], [])).toBe(true);
    expect(sameReadTables(['a', 'b'], ['b', 'a'])).toBe(true);
    expect(sameReadTables(['a'], ['a', 'b'])).toBe(false);
    expect(sameReadTables(['a', 'b'], ['a'])).toBe(false);
    expect(sameReadTables(['a', 'c'], ['a', 'b'])).toBe(false);
  });
  it('startCheckReadKeys collects lookup, query and schema tables but not row bindings', () => {
    const checks = [
      { key: 'c', label: 'C', message: 'm', severity: 'block', function: { functionId: 'f', versionId: null, bindings: [{ name: 'a', kind: 'query', table: 't1' }, { name: 'b', kind: 'row' }, { name: 'c', kind: 'schema', tables: ['t2', 't1'] }] } },
    ];
    expect(startCheckReadKeys(checks as never).sort()).toEqual(['t1', 't2']);
  });
});

// ACCESS-LOCK-HIDDEN-FUNCTION-CHECK-OTHER-TABLE-MESSAGE: when a function check's own tables are read as the workflow, a caller who manages none of the OTHER tables gets the static message.
describe('[security] [access] anyUnmanagedOther', () => {
  const manage = (managed: string[]) => jest.fn(async (id: string) => managed.includes(id));

  it('is true when the caller lacks manage on any table other than the bound one', async () => {
    expect(await anyUnmanagedOther(['t1', 't2'], 'bound', manage(['t1']))).toBe(true);
  });
  it('is false when the caller manages every other table, or there is none', async () => {
    expect(await anyUnmanagedOther(['t1', 't2'], 'bound', manage(['t1', 't2']))).toBe(false);
    expect(await anyUnmanagedOther([], 'bound', manage([]))).toBe(false);
  });
  it('leaves the bound table out and does not ask about it (recorded residual: its other rows)', async () => {
    const m = manage([]);
    expect(await anyUnmanagedOther(['bound'], 'bound', m)).toBe(false);
    expect(m).not.toHaveBeenCalled();
  });
  it('an unbound check (no bound table) judges every table it reads', async () => {
    expect(await anyUnmanagedOther(['t1'], null, manage([]))).toBe(true);
  });
});

