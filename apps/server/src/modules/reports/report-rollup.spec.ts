import type { ColumnType, TableMeta } from '@wb/types';
import type { ResolvedDefinition } from './definition';
import { cellPredicate, encodeCell, readPlan, rollupPlan } from './report-reader';
import { isRollupable, rollupExpr, rollupParts } from './report-rollup';

const col = (id: string, key: string, type: ColumnType) => ({ id, key, type, options: {} });
const meta = { columnsByKey: new Map([col('c-hub', 'hub', 'text'), col('c-km', 'km', 'number')].map((c) => [c.key, c])) } as unknown as TableMeta;
const def: ResolvedDefinition = {
  version: 1,
  source: { kind: 'table', tableId: 'T1' },
  joins: [],
  filters: [],
  dimensions: [
    { key: 'hub', label: 'Hub', ref: 'c-hub' },
    { key: 'grade', label: 'Grade', ref: 'c-hub' },
  ],
  measures: [
    { key: 'n', label: 'N', fn: 'count' },
    { key: 'km', label: 'Km', fn: 'sum', ref: 'c-km' },
    { key: 'avg', label: 'Avg', fn: 'avg', ref: 'c-km' },
    { key: 'top', label: 'Top', fn: 'max', ref: 'c-km' },
    { key: 'share', label: 'Share', fn: 'percent', where: [{ column: 'c-hub', op: 'eq', value: 'x' }] },
    { key: 'per', label: 'Per', fn: 'percent', numerator: 'km', denominator: 'n' },
    { key: 'dist', label: 'Dist', fn: 'distinct', ref: 'c-km' },
  ],
};
const plan = readPlan(def, new Map([['T1', meta]]));
const m = (key: string) => def.measures.find((x) => x.key === key)!;

describe('[reports] rollup SQL', () => {
  test('additive measures add, min/max keep, avg and shares are recomputed from the helper columns', () => {
    expect(rollupExpr(def, m('n'))).toBe('coalesce(sum(r."n"), 0)');
    expect(rollupExpr(def, m('km'))).toBe('coalesce(sum(r."km"), 0)');
    expect(rollupExpr(def, m('top'))).toBe('max(r."top")');
    expect(rollupExpr(def, m('avg'))).toBe('sum(r."avg__s") / nullif(sum(r."avg__n"), 0)');
    expect(rollupExpr(def, m('share'))).toBe('100 * sum(r."share__c")::numeric / nullif(sum(r."__n"), 0)');
    expect(rollupExpr(def, m('per'))).toBe('100 * (coalesce(sum(r."km"), 0))::numeric / nullif(coalesce(sum(r."n"), 0), 0)');
  });
  test('distinct is not rollupable and is selected as null', () => {
    expect(isRollupable(m('dist'))).toBe(false);
    expect(rollupExpr(def, m('dist'))).toBeNull();
    const p = rollupParts(def, ['hub']);
    expect(p.select).toContain('null::numeric as "dist"');
    expect(p.group).toBe('r."hub"');
    expect(plan.byKey.get('dist')!.dto.rollupable).toBe(false);
  });
  test('a quote in a key cannot break out of its identifier', () => {
    expect(rollupParts(def, ['a"b']).group).toBe('r."a""b"');
  });
});

describe('[reports] rollup plan and cell', () => {
  test('the plan keeps the grouped dimensions in the order asked, then every measure', () => {
    expect(rollupPlan(plan, 'grade,hub').columns.map((c) => c.dto.key)).toEqual(['grade', 'hub', 'n', 'km', 'avg', 'top', 'share', 'per', 'dist']);
    expect(rollupPlan(plan, 'hub').columns.map((c) => c.dto.key).slice(0, 2)).toEqual(['hub', 'n']);
  });
  test.each(['hub,', 'hub,hub', 'n', 'hub,grade,hub,grade', 'a,b,c,d'])('groupBy %j is refused', (raw) => {
    expect(() => rollupPlan(plan, raw)).toThrow();
  });
  test('groups by as many dimensions as the report limit allows (the seeded vehicle utilisation saves 5), not more', () => {
    const wide = { ...def, dimensions: Array.from({ length: 9 }, (_, i) => ({ key: `d${i}`, label: `D${i}`, ref: 'c-hub' })) };
    const widePlan = readPlan(wide, new Map([['T1', meta]]));
    const keys = (n: number) => Array.from({ length: n }, (_, i) => `d${i}`).join(',');
    expect(rollupPlan(widePlan, keys(5)).columns.filter((c) => c.dto.kind === 'dimension')).toHaveLength(5);
    expect(rollupPlan(widePlan, keys(8)).columns.filter((c) => c.dto.kind === 'dimension')).toHaveLength(8);
    expect(() => rollupPlan(widePlan, keys(9))).toThrow(/at most 8 dimension keys/);
  });
  test('no groupBy keys is the total: no dimensions, no group clause, and an empty cell is every row', () => {
    expect(rollupPlan(plan, '').columns.map((c) => c.dto.kind)).not.toContain('dimension');
    expect(rollupParts(def, []).group).toBe('');
    expect(() => cellPredicate(encodeCell({}), plan)).not.toThrow();
  });
  test('a cell round-trips and only names dimensions with string, boolean or null values', () => {
    expect(() => cellPredicate(encodeCell({ hub: 'H1', grade: null }), plan)).not.toThrow();
    for (const bad of [{ n: 'x' }, { hub: 1 }, { hub: ['a'] }, { nope: 'x' }]) expect(() => cellPredicate(Buffer.from(JSON.stringify(bad)).toString('base64url'), plan)).toThrow();
    expect(() => cellPredicate('%%%', plan)).toThrow();
    expect(() => cellPredicate(Buffer.from('[]').toString('base64url'), plan)).toThrow();
  });
});
