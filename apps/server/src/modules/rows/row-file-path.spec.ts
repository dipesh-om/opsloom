import { isRowFilePath } from './row-file-path';

describe('[rows] isRowFilePath', () => {
  const [w, t, r] = ['W1', 't1', 'R1'];
  test('accepts the row own folder, any id casing', () => {
    expect(isRowFilePath('w1/t1/r1/a.txt', w, t, r)).toBe(true);
  });
  test('refuses another row, table, workspace, traversal and a bare prefix', () => {
    expect(isRowFilePath('w1/t1/r2/a.txt', w, t, r)).toBe(false);
    expect(isRowFilePath('w1/t2/r1/a.txt', w, t, r)).toBe(false);
    expect(isRowFilePath('w2/t1/r1/a.txt', w, t, r)).toBe(false);
    expect(isRowFilePath('w1/t1/r1/../r2/a.txt', w, t, r)).toBe(false);
    expect(isRowFilePath('w1/t1/r1x/a.txt', w, t, r)).toBe(false);
    expect(isRowFilePath('legacy/a.txt', w, t, r)).toBe(false);
  });
});
