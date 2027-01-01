import type { Change } from '@wb/config-format';
import { parkedRenames } from './column';

const rename = (key: string, fromKey: string): Change => ({ op: 'rename', id: `column:${key}`, kind: 'column', key, fromKey });

describe('[platform] column renames that must move first', () => {
  test('two columns that trade keys: both are held by the other', () => {
    const a = rename('t.a', 't.b');
    const b = rename('t.b', 't.a');
    expect(parkedRenames([a, b]).map((c) => c.key).sort()).toEqual(['t.a', 't.b']);
  });

  test('a chain run backwards parks only the column whose key is taken', () => {
    // x: a -> b is blocked while y: b -> c still holds b
    expect(parkedRenames([rename('t.b', 't.a'), rename('t.c', 't.b')]).map((c) => c.key)).toEqual(['t.c']);
  });

  test('independent renames, renames in two tables and a bare fromKey park nothing wrongly', () => {
    expect(parkedRenames([rename('t.x', 't.a'), rename('t.y', 't.b')])).toEqual([]);
    expect(parkedRenames([rename('u.b', 'u.a'), rename('t.c', 't.b')])).toEqual([]);
    expect(parkedRenames([rename('t.b', 'a'), rename('t.c', 'b')]).map((c) => c.key)).toEqual(['t.c']);
  });
});
