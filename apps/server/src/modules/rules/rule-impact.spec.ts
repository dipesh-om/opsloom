import { IMPACT_LARGEST, IMPACT_MAX_ERRORS, summarizeImpact, type ImpactItem } from './impact-math';

const item = (i: number, before: unknown, after: unknown, error?: string): ImpactItem => ({ rowId: `r${i}`, index: null, before, after, ...(error ? { error } : {}) });
const num = { numeric: true, sampled: false, outputType: 'currency' as const };

describe('[rules] summarizeImpact', () => {
  test('numeric: changed rows, total change as an exact decimal, largest first', () => {
    const r = summarizeImpact([item(1, 100, 175), item(2, 0.1, 0.3), item(3, 5, 5), item(4, 10, -40)], num);
    expect(r).toMatchObject({ rowsEvaluated: 4, rowsChanged: 3, totalChange: 25.2, moves: null, sampled: false });
    expect(r.largest.map((l) => [l.rowId, l.delta])).toEqual([
      ['r4', -50],
      ['r1', 75],
      ['r2', 0.2],
    ].sort((a, b) => Math.abs(b[1] as number) - Math.abs(a[1] as number)));
  });
  test('numeric: 15 -> 20 free km on 3 rows changes 3 rows by 75 in total', () => {
    const r = summarizeImpact([item(1, 1000, 1025), item(2, 500, 525), item(3, 0, 25)], num);
    expect(r.rowsChanged).toBe(3);
    expect(r.totalChange).toBe(75);
  });
  test('a change from or to empty counts as changed, has no delta and sorts last', () => {
    const r = summarizeImpact([item(1, null, 5), item(2, 1, 3)], num);
    expect(r.rowsChanged).toBe(2);
    expect(r.totalChange).toBe(2);
    expect(r.largest.map((l) => l.rowId)).toEqual(['r2', 'r1']);
    expect(r.largest[1].delta).toBeNull();
  });
  test('only the 20 largest are listed', () => {
    const items = Array.from({ length: 30 }, (_, i) => item(i, 0, i + 1));
    const r = summarizeImpact(items, num);
    expect(r.largest).toHaveLength(IMPACT_LARGEST);
    expect(r.largest[0].delta).toBe(30);
    expect(r.rowsChanged).toBe(30);
  });
  test('text outputs: moves between values, counted; no total', () => {
    const r = summarizeImpact([item(1, 'yellow', 'orange'), item(2, 'green', 'green'), item(3, 'yellow', 'orange'), item(4, 'red', 'yellow')], {
      numeric: false,
      sampled: false,
      outputType: 'text',
    });
    expect(r.moves).toEqual([
      { from: 'yellow', to: 'orange', count: 2 },
      { from: 'red', to: 'yellow', count: 1 },
    ]);
    expect(r).toMatchObject({ rowsChanged: 3, totalChange: null, largest: [] });
  });
  test('rows with errors are reported once per message and not compared', () => {
    const r = summarizeImpact([item(1, 1, 2, 'input x reads a column you cannot see'), item(2, 1, 2, 'input x reads a column you cannot see'), item(3, 1, 1)], num);
    expect(r.errors).toEqual([{ rowId: 'r1', index: null, message: 'input x reads a column you cannot see' }]);
    expect(r.rowsChanged).toBe(0);
    expect(r.rowsEvaluated).toBe(3);
  });
  test('errors are capped', () => {
    const r = summarizeImpact(Array.from({ length: 80 }, (_, i) => item(i, 0, 0, `e${i}`)), num);
    expect(r.errors).toHaveLength(IMPACT_MAX_ERRORS);
  });
  test('the sampled flag and output type pass through', () => {
    expect(summarizeImpact([], { ...num, sampled: true })).toMatchObject({ sampled: true, outputType: 'currency', rowsEvaluated: 0, totalChange: 0 });
  });
});
