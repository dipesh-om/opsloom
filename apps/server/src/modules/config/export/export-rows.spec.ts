import { isNeverInRows, rowColumns } from './export-rows';

describe('[security] [config] sensitive columns stay out of config rows', () => {
  test('[security] isNeverInRows covers the sensitive type, so an export leaves its cells out', () => {
    expect(isNeverInRows({ type: 'sensitive', mask: null, restricted: false })).toBe(true);
    const cols = [{ type: 'text', mask: null, restricted: false, isSystem: false, calc: null }, { type: 'sensitive', mask: null, restricted: false, isSystem: false, calc: null }];
    expect(rowColumns({ columns: cols } as never).map((c) => c.type)).toEqual(['text']);
  });
});
