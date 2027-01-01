import { Lru, calleesOf, pickInForce } from './rule-resolver';

const v = (versionNo: number, effectiveFrom: string, status = 'published') => ({ versionNo, effectiveFrom, status });

describe('[rules] pickInForce', () => {
  const rows = [v(1, '2026-01-01'), v(2, '2026-10-02'), v(3, '2026-10-02'), v(4, '2026-11-01', 'retired'), v(5, '2027-01-01', 'draft')];
  test('latest effective date on or before D; ties go to the higher version', () => {
    expect(pickInForce(rows, '2026-09-30')?.versionNo).toBe(1);
    expect(pickInForce(rows, '2026-10-02')?.versionNo).toBe(3);
    expect(pickInForce(rows, '2026-12-01')?.versionNo).toBe(3);
    expect(pickInForce(rows, '2025-12-31')).toBeNull();
  });
  test('retired and draft versions are never in force', () => {
    expect(pickInForce([v(1, '2026-01-01', 'retired')], '2026-06-01')).toBeNull();
    expect(pickInForce([v(1, '2026-01-01', 'draft')], '2026-06-01')).toBeNull();
  });
});

describe('[rules] calleesOf', () => {
  test('finds rule calls anywhere in a body, with pins, nested and in table cells', () => {
    const body = {
      if: [{ '>': [{ var: 'x' }, 1] }, { rule: ['a_rule', { x: { rule: ['inner', {}] } }] }, { rule: ['pinned', { y: 1 }, { version: 3 }] }, 0],
    };
    expect(calleesOf(body)).toEqual(
      expect.arrayContaining([{ key: 'a_rule' }, { key: 'inner' }, { key: 'pinned', version: 3 }]),
    );
    expect(calleesOf(body)).toHaveLength(3);
    expect(calleesOf({ rows: [{ when: [{ '==': [1] }], then: [{ rule: ['in_cell', {}] }] }] })).toEqual([{ key: 'in_cell' }]);
    expect(calleesOf({ var: ['rule'] })).toEqual([]);
    expect(calleesOf(null)).toEqual([]);
  });
});

describe('[rules] Lru', () => {
  test('evicts the least recently used entry past its capacity', () => {
    const c = new Lru<string, number>(2);
    c.set('a', 1);
    c.set('b', 2);
    expect(c.get('a')).toBe(1); // a is now the most recent
    c.set('c', 3);
    expect(c.get('b')).toBeUndefined();
    expect(c.get('a')).toBe(1);
    expect(c.get('c')).toBe(3);
  });
});
