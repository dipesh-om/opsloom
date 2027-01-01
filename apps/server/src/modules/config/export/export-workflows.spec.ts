import { assignSampleKeys, pruneEffects } from './export-workflows';

describe('[platform] assignSampleKeys', () => {
  it('a stored key wins over a name-derived key an earlier sample would take', () => {
    // rows come in the export order (name, id): "Alpha" is first, but "Beta" holds the key `alpha`
    const out = assignSampleKeys([
      { id: 'a', name: 'Alpha', key: undefined },
      { id: 'b', name: 'Beta', key: 'alpha' },
    ]);
    expect(out.get('b')).toBe('alpha');
    expect(out.get('a')).not.toBe('alpha');
    expect(new Set(out.values()).size).toBe(2);
  });

  it('duplicate stored keys fall back: the first keeps it, the other is numbered from its name', () => {
    const out = assignSampleKeys([
      { id: 'a', name: 'First', key: 'shared' },
      { id: 'b', name: 'Second', key: 'shared' },
    ]);
    expect(out.get('a')).toBe('shared');
    expect(out.get('b')).not.toBe('shared');
    expect(new Set(out.values()).size).toBe(2);
  });

  it('samples without a stored key get the name as a key, numbered when two names slug alike', () => {
    const out = assignSampleKeys([
      { id: 'a', name: 'Happy path', key: undefined },
      { id: 'b', name: 'happy path', key: undefined },
    ]);
    expect(out.get('a')).toBe('happy-path');
    expect(out.get('b')).toBe('happy-path-2');
  });
});

describe('[platform] pruneEffects', () => {
  const gone = (id: string): boolean => id === 'archived';
  const each = (table: string) => ({ key: 'each', kind: 'for_each', table: '', over: 'transforms.p.items', effect: { key: 'add', kind: 'create_row', table, values: {} } });

  it('a for_each whose inner effect is on a table that is gone is left out, as a top-level effect on it is', () => {
    const live = { key: 'keep', kind: 'create_row', table: 'live', values: {} };
    expect(pruneEffects([{ key: 'x', kind: 'create_row', table: 'archived', values: {} }, each('archived'), live], gone)).toEqual([live]);
  });

  it('a for_each whose inner effect is on a live table is kept', () => {
    const e = each('live');
    expect(pruneEffects([e], gone)).toEqual([e]);
  });
});
