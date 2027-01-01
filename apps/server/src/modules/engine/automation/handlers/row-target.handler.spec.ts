import type { TableMeta } from '@wb/types';
import { engineColumnsIn, rowIdOf } from './row-target.handler';

// Track D Task 9: a row-target mapping must never name a status column (RowWriter's engine gate opens for origin
// 'workflow' + runId, which these jobs pass).

const table = (cols: Record<string, string>): TableMeta => ({ columnsByKey: new Map(Object.entries(cols).map(([k, type]) => [k, { key: k, type }])) }) as unknown as TableMeta;

describe('[engine] engineColumnsIn', () => {
  test('finds the status columns a mapping names, and only those', () => {
    const t = table({ name: 'text', stage: 'status', approval: 'status', qty: 'number' });
    expect(engineColumnsIn(t, { name: 'x', stage: 'done', qty: 1 })).toEqual(['stage']);
    expect(engineColumnsIn(t, { approval: 'a', stage: 'b' }).sort()).toEqual(['approval', 'stage']);
  });
  test('unknown keys are not its business (RowWriter refuses them); an empty mapping names nothing', () => {
    const t = table({ name: 'text', stage: 'status' });
    expect(engineColumnsIn(t, { nope: 1 })).toEqual([]);
    expect(engineColumnsIn(t, {})).toEqual([]);
  });
});

describe('[engine] rowIdOf', () => {
  const id = '3f2b1c9e-7a4d-4e1a-9c5b-0d1e2f3a4b5c';
  test('a uuid, a link cell and a one-element link list resolve; more, none or junk do not', () => {
    expect(rowIdOf(id)).toBe(id);
    expect(rowIdOf({ id })).toBe(id);
    expect(rowIdOf([{ id }])).toBe(id);
    expect(rowIdOf([id])).toBe(id);
    expect(rowIdOf([{ id }, { id }])).toBeNull();
    expect(rowIdOf([])).toBeNull();
    expect(rowIdOf('nope')).toBeNull();
  });
});
