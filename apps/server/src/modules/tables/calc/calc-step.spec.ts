import type { CellValue, RowCheck, RuleIssue, TableMeta } from '@wb/types';
import type { Transaction } from 'kysely';
import type { DB } from '../../../db/schema.generated';
import { CalcStep, loopMembers, mergeIssues, orderCalcColumns, sameIssues } from './calc-step';

const issue = (over: Partial<RuleIssue> = {}): RuleIssue => ({ kind: 'calc', key: 'a', code: 'missing_input', message: 'm', at: '2026-01-01T00:00:00.000Z', ...over });

describe('[rows] orderCalcColumns', () => {
  const reads = (m: Record<string, string[]>) => new Map(Object.entries(m).map(([k, v]) => [k, new Set(v)]));
  test('a calculated column comes after the calculated columns it reads', () => {
    expect(orderCalcColumns(['c', 'b', 'a'], reads({ a: ['x'], b: ['a'], c: ['b', 'a'] }))).toEqual(['a', 'b', 'c']);
  });
  test('independent columns keep their given order', () => {
    expect(orderCalcColumns(['b', 'a'], reads({ a: ['x'], b: ['y'] }))).toEqual(['b', 'a']);
  });
  test('a loop (refused at save) cannot hang: every column is still returned once', () => {
    expect(orderCalcColumns(['a', 'b'], reads({ a: ['b'], b: ['a'] })).sort()).toEqual(['a', 'b']);
  });
});

describe('[rows] loopMembers', () => {
  const reads = (m: Record<string, string[]>) => new Map(Object.entries(m).map(([k, v]) => [k, new Set(v)]));
  test('the columns on a loop, and only those', () => {
    const r = reads({ a: ['b'], b: ['a'], c: ['a'], d: ['x'], e: ['e'] });
    expect([...loopMembers(['a', 'b', 'c', 'd', 'e'], r)].sort()).toEqual(['a', 'b', 'e']);
  });
  test('no loop gives none; a longer loop is found', () => {
    expect(loopMembers(['a', 'b'], reads({ a: ['b'], b: ['x'] })).size).toBe(0);
    expect([...loopMembers(['a', 'b', 'c'], reads({ a: ['b'], b: ['c'], c: ['a'] }))].sort()).toEqual(['a', 'b', 'c']);
  });
});

describe('[rows] sameIssues and mergeIssues', () => {
  test('the time an issue was found does not make it a change', () => {
    expect(sameIssues([issue()], [issue({ at: '2030-01-01T00:00:00.000Z' })])).toBe(true);
  });
  test('a different code, message or key is a change', () => {
    expect(sameIssues([issue()], [issue({ code: 'type_mismatch' })])).toBe(false);
    expect(sameIssues([issue()], [issue({ message: 'other' })])).toBe(false);
    expect(sameIssues([issue()], [])).toBe(false);
  });
  test('merge replaces the calc issues of evaluated columns, keeps check issues and the old time of an unchanged issue', () => {
    const old = [issue({ at: '2020-01-01T00:00:00.000Z' }), issue({ kind: 'check', key: 'chk', code: 'check_failed' })];
    const merged = mergeIssues(old, [issue({ at: '2030-01-01T00:00:00.000Z' }), issue({ key: 'b' })], new Set(['a', 'b']), new Set(['a', 'b']));
    expect(merged.map((i) => `${i.kind}:${i.key}`)).toEqual(['calc:a', 'calc:b', 'check:chk']);
    expect(merged[0]!.at).toBe('2020-01-01T00:00:00.000Z');
  });
  test('an evaluated column that now has no issue loses it; a column not evaluated keeps its issue', () => {
    const old = [issue({ key: 'a' }), issue({ key: 'b' })];
    expect(mergeIssues(old, [], new Set(['a']), new Set(['a', 'b'])).map((i) => i.key)).toEqual(['b']);
  });
  test('the issue of a column that is no longer calculated is dropped', () => {
    expect(mergeIssues([issue({ key: 'gone' })], [], new Set(), new Set(['a']))).toEqual([]);
  });
});

describe('[rows] CalcStep.checks: previous values and the skip set', () => {
  const tx = {} as Transaction<DB>;
  const ctx = { workspaceId: 'w' } as never;
  const col = (key: string, type: string) => [key, { key, type, isSystem: false, deletedAt: null, calc: null }] as const;
  const table = (checks: RowCheck[]): TableMeta => ({ table: { checks }, columnsByKey: new Map([col('amount', 'number'), col('remark', 'text')]) }) as unknown as TableMeta;
  const check = (over: Partial<RowCheck> = {}): RowCheck => ({
    key: 'amount_needs_remark',
    label: 'Amount needs a remark',
    expression: { or: [{ '==': [{ var: 'was' }, { var: 'amount' }] }, { '!': { '!': [{ var: 'remark' }] } }] },
    inputs: { was: { previous: 'amount' }, amount: { column: 'amount' }, remark: { column: 'remark' } },
    severity: 'warn',
    message: 'Say why the amount changed',
    columns: [],
    ...over,
  });
  const make = () => {
    const ran: Record<string, unknown>[] = [];
    const runner = { run: async (_tx: unknown, _ws: string, _v: unknown, inputs: Record<string, unknown>) => (ran.push(inputs), { value: true, errors: [] }) };
    const step = new CalcStep({} as never, runner as never, { zone: async () => null } as never);
    return { step, ran };
  };
  const values = (o: Record<string, CellValue>) => ({ values: o, createdAt: '2026-12-01T00:00:00.000Z' });

  test('[rules] a previous input gets the previous value, a column input the new one, and the reads include the previous column', async () => {
    const { step, ran } = make();
    const out = await step.checks(tx, table([check()]), { ...values({ amount: 20, remark: 'x' }), previous: { amount: 10 } }, ctx);
    expect(ran).toEqual([{ was: 10, amount: 20, remark: 'x' }]);
    expect([...out.reads!.amount_needs_remark!].sort()).toEqual(['amount', 'remark']);
  });
  test('[rules] on an insert (no previous) the previous input is absent', async () => {
    const { step, ran } = make();
    await step.checks(tx, table([check()]), values({ amount: 20 }), ctx);
    await step.checks(tx, table([check()]), { ...values({ amount: 20 }), previous: null }, ctx);
    expect(ran).toEqual([{ amount: 20 }, { amount: 20 }]);
  });
  test('[rules] a skipped check is not run, but its reads come back', async () => {
    const { step, ran } = make();
    const out = await step.checks(tx, table([check()]), { ...values({ amount: 20 }), previous: { amount: 10 } }, ctx, new Set(['amount_needs_remark']));
    expect(ran).toEqual([]);
    expect(out.issues).toEqual([]);
    expect([...out.reads!.amount_needs_remark!].sort()).toEqual(['amount', 'remark']);
  });
});
