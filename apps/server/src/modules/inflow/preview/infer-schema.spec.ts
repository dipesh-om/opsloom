import { inferSchema } from './infer-schema';

describe('[inflow] schema inference', () => {
  test('infers types from samples', () => {
    const s = inferSchema([
      { id: 1, at: '2026-09-01T10:00:00Z', mail: 'a@x.io', n: null },
      { id: '2', at: '2026-09-02T10:00:00Z', mail: 'b@x.io', n: 'q' },
    ]);
    expect(s.properties).toMatchObject({ id: { 'x-wb-type': 'number' }, at: { 'x-wb-type': 'datetime' }, mail: { 'x-wb-type': 'email' }, n: { type: ['string', 'null'] } });
  });

  test('dates, absent fields, nesting, lists and select', () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ d: '2026-01-02', st: ['a', 'b', 'c'][i % 3], o: { k: 1 }, tags: ['x', 'y'], ...(i === 0 ? { only: 1 } : {}) }));
    const s = inferSchema(many);
    expect(s.properties).toMatchObject({
      d: { 'x-wb-type': 'date' },
      st: { 'x-wb-type': 'select', 'x-wb-options': ['a', 'b', 'c'] },
      o: { 'x-wb-type': 'object', properties: { k: { 'x-wb-type': 'number' } } },
      tags: { 'x-wb-type': 'list', items: { 'x-wb-type': 'select' } },
      only: { type: ['number', 'null'] },
    });
    expect(s.required).not.toContain('only');
    expect(s.required).toContain('d');
  });

  test('fewer than 50 samples never infer select; leading-zero numerals stay text; hostile keys stay own properties', () => {
    expect(inferSchema([{ c: 'a' }, { c: 'b' }]).properties?.c?.['x-wb-type']).toBe('text');
    expect(inferSchema([{ zip: '00123' }]).properties?.zip?.['x-wb-type']).toBe('text');
    const s = inferSchema([JSON.parse('{"__proto__": 1, "constructor": "x"}')]);
    expect(Object.keys(s.properties ?? {}).sort()).toEqual(['__proto__', 'constructor']);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  test('empty and non-object samples', () => {
    expect(inferSchema([])).toMatchObject({ 'x-wb-type': 'object' });
    expect(inferSchema([1, '2', null])).toMatchObject({ 'x-wb-type': 'number', type: ['number', 'null'] });
  });
});
