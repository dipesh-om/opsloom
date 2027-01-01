import type { CellValue, RowCheck, RuleIssue, TableMeta } from '@wb/types';
import type { CalcStepPort } from '../../rows/ports';
import { maskSensitiveValues, previewCalc } from './preview-calc';

const check = (over: Partial<RowCheck>): RowCheck => ({ key: 'c', label: 'C', expression: true, severity: 'warn', message: 'Fare is zero', columns: [], ...over });
const col = (key: string, calc: object | null = null, defaultValue: unknown = null) => [key, { key, calc, deletedAt: null, isSystem: false, defaultValue }] as const;
const table = (checks: RowCheck[], calcKeys: string[] = ['business_day']) =>
  ({ columnsByKey: new Map([col('at'), col('fare'), ...calcKeys.map((k) => col(k, { rule: 'business_day' }))]), table: { checks } }) as unknown as TableMeta;

/** A calc step that computes business_day from `at` and fails the checks whose key is in `failing`. */
const step = (failing: string[] = [], reads: Record<string, string[]> = {}): CalcStepPort & { runs: unknown[]; skips: (ReadonlySet<string> | undefined)[] } => {
  const skips: (ReadonlySet<string> | undefined)[] = [];
  const runs: unknown[] = [];
  return {
    runs,
    skips,
    run: async (_tx, _t, row, _changed, _ctx, opts) => {
      runs.push({ values: row.values, all: opts.all });
      return { cells: { business_day: row.values.at === '2026-09-10T21:00:00.000Z' ? '2026-09-10' : '2026-09-11' }, issues: [] };
    },
    checks: async (_tx, t, row, _ctx, skip) => {
      runs.push({ checkedValues: row.values });
      skips.push(skip);
      const issues = t.table.checks.filter((c) => failing.includes(c.key) && !skip?.has(c.key)).map((c) => ({ kind: 'check', key: c.key, code: 'check_failed', message: c.message, severity: c.severity, columns: c.columns, at: 'x' }) as RuleIssue);
      return { block: [], issues, reads };
    },
  };
};
const run = (s: CalcStepPort | null, t: TableMeta, values: Record<string, CellValue>, hidden: string[] = [], upsertKey = false) =>
  previewCalc(s, {} as never, t, values, { workspaceId: 'w' } as never, new Set(hidden), upsertKey);

describe('[rules] inflow preview calculated values and checks', () => {
  test('[rules] a trip record shows business_day and a failing warn check, computed on the mapped row plus its calculated cells', async () => {
    const s = step(['fare_zero']);
    const out = await run(s, table([check({ key: 'fare_zero' }), check({ key: 'other', message: 'ok one' })]), { at: '2026-09-10T21:00:00.000Z', fare: 0 });
    expect(out.calc).toEqual({ business_day: '2026-09-10' });
    expect(out.checks).toEqual([
      { key: 'fare_zero', ok: false, severity: 'warn', message: 'Fare is zero' },
      { key: 'other', ok: true, severity: 'warn', message: 'ok one' },
    ]);
    expect(s.runs).toEqual([{ values: { at: '2026-09-10T21:00:00.000Z', fare: 0 }, all: true }, { checkedValues: { at: '2026-09-10T21:00:00.000Z', fare: 0, business_day: '2026-09-10' } }]);
  });

  test('[rules] a failing block check shows ok false with its severity (a real run makes the record an error)', async () => {
    const out = await run(step(['b']), table([check({ key: 'b', severity: 'block', message: 'No fare' })]), { at: 'x' });
    expect(out.checks).toEqual([{ key: 'b', ok: false, severity: 'block', message: 'No fare' }]);
  });

  test('[rules] hidden columns leave calc, and a check naming or reading one is left out', async () => {
    const t = table([check({ key: 'named', columns: ['fare'] }), check({ key: 'mapped', inputs: { f: { column: 'fare' } } }), check({ key: 'free', columns: ['at'] })]);
    const out = await run(step(['named'], { named: ['fare'], mapped: ['fare'], free: ['at'] }), t, { at: 'x', fare: 1 }, ['fare', 'business_day']);
    expect(out.calc).toEqual({});
    expect(out.checks.map((c) => c.key)).toEqual(['free']);
  });

  test('[rules] a table with no calculated column or check, or no calc step, shows nothing and runs nothing', async () => {
    const s = step();
    expect(await run(s, table([], []), { at: 'x' })).toEqual({ calc: {}, checks: [], errors: {} });
    expect(s.runs).toEqual([]);
    expect(await run(null, table([check({})]), { at: 'x' })).toEqual({ calc: {}, checks: [], errors: {} });
  });

  test('[rules] a mapping onto a calculated column is not an input of the calc', async () => {
    const s = step();
    await run(s, table([]), { at: 'x', business_day: '1999-01-01' });
    expect((s.runs[0] as { values: object }).values).toEqual({ at: 'x' });
  });

  test('[rules] a check whose rule auto-binds a hidden column by name (no inputs, not in columns) is left out whether it passes or fails', async () => {
    const t = table([check({ key: 'under_cap', rule: 'under_cap', columns: ['grade'] }), check({ key: 'other', columns: ['at'] })], []);
    for (const failing of [[], ['under_cap']]) {
      const out = await run(step(failing, { under_cap: ['salary'], other: ['at'] }), t, { at: 'x', grade: 'a', salary: 5 }, ['salary']);
      expect(out.checks.map((c) => c.key)).toEqual(['other']);
    }
    // visible to someone who sees salary
    expect((await run(step([], { under_cap: ['salary'], other: ['at'] }), t, { at: 'x' })).checks.map((c) => c.key)).toEqual(['under_cap', 'other']);
  });

  test('[rules] a step that reports no reads fails closed: with a hidden column no check is shown', async () => {
    const out = await run(step(), table([check({ key: 'a', columns: ['at'] })], []), { at: 'x' }, ['fare']);
    expect(out.checks).toEqual([]);
  });

  test('[rules] unmapped columns take their default before the calc and the checks, as the writer fills them on insert', async () => {
    const s = step();
    const t = { columnsByKey: new Map([col('at'), col('fare', null, 0), col('business_day', { rule: 'x' })]), table: { checks: [check({})] } } as unknown as TableMeta;
    await run(s, t, { at: 'x' });
    expect(s.runs[1]).toEqual({ checkedValues: { at: 'x', fare: 0, business_day: '2026-09-11' } });
  });

  test('[rules] a mapping of a value onto a calculated column is a record error, as the writer refuses it; an empty one is not', async () => {
    expect((await run(step(), table([]), { at: 'x', business_day: '1999-01-01' })).errors).toEqual({ business_day: "Column 'business_day' is calculated and cannot be written" });
    expect((await run(step(), table([]), { at: 'x', business_day: null })).errors).toEqual({});
    expect((await run(step(), table([]), { at: 'x', business_day: '1999-01-01' }, ['business_day'])).errors).toEqual({});
  });
});

describe('[rules] [security] inflow preview never gives a sensitive value to the calc step', () => {
  const PLAIN = 'FICTIONAL-ID-0001';
  const t = (): TableMeta =>
    ({
      columnsByKey: new Map([
        ['uid', { key: 'uid', type: 'sensitive', calc: null, deletedAt: null, isSystem: false, defaultValue: null }],
        ['echo', { key: 'echo', type: 'text', calc: { expression: true }, deletedAt: null, isSystem: false, defaultValue: null }],
      ]),
      table: { checks: [check({ key: 'c1', message: 'checked' })] },
    }) as unknown as TableMeta;

  test('the placeholder reaches the step and the checks, and the plain value is in neither the output nor what the step saw', async () => {
    const seen: unknown[] = [];
    const echoing: CalcStepPort = {
      run: async (_tx, _t, row) => {
        seen.push(row.values);
        return { cells: { echo: `uid=${String(row.values.uid)}` }, issues: [] };
      },
      checks: async (_tx, _t, row) => {
        seen.push(row.values);
        return { block: [], issues: [], reads: { c1: ['uid'] } };
      },
    };
    const meta = t();
    const masked = maskSensitiveValues(meta, { uid: PLAIN }) as Record<string, CellValue>;
    const out = await run(echoing, meta, masked);
    expect(masked.uid).toBe('•');
    expect(out.calc).toEqual({ echo: 'uid=•' });
    expect(JSON.stringify([out, seen])).not.toContain(PLAIN);
  });

  test('an empty sensitive value stays empty and other columns are untouched', () => {
    expect(maskSensitiveValues(t(), { uid: null, echo: 'x' })).toEqual({ uid: null, echo: 'x' });
  });
});

describe('[rules] inflow preview: checks that read the previous value of a column', () => {
  const prev = check({ key: 'amount_needs_remark', inputs: { was: { previous: 'fare' }, fare: { column: 'fare' } } });
  const plain = check({ key: 'plain', columns: ['at'] });

  test('[rules] a sync without an upsert key always inserts: the checks are evaluated (previous empty) and shown', async () => {
    const s = step(['amount_needs_remark'], { amount_needs_remark: ['fare'], plain: ['at'] });
    const out = await run(s, table([prev, plain], []), { at: 'x', fare: 1 }, [], false);
    expect(out.checks.map((c) => [c.key, c.ok])).toEqual([['amount_needs_remark', false], ['plain', true]]);
    expect(s.skips[0]?.size ?? 0).toBe(0);
  });
  test('[rules] a sync with an upsert key may update: a check that reads previous is left out, not guessed', async () => {
    const s = step(['amount_needs_remark'], { amount_needs_remark: ['fare'], plain: ['at'] });
    const out = await run(s, table([prev, plain], []), { at: 'x', fare: 1 }, [], true);
    expect([...(s.skips[0] ?? [])]).toEqual(['amount_needs_remark']);
    expect(out.checks.map((c) => c.key)).toEqual(['plain']);
  });
  test('[security] a check that reads the previous value of a hidden column is left out, even when the step reports no reads for it', async () => {
    const s = step([], { amount_needs_remark: [], plain: ['at'] });
    const out = await run(s, table([check({ key: 'amount_needs_remark', inputs: { was: { previous: 'fare' } } }), plain], []), { at: 'x' }, ['fare'], false);
    expect(out.checks.map((c) => c.key)).toEqual(['plain']);
  });
  test('[security] with an upsert key, a skipped check whose previous column is hidden is left out as well (its reads still count)', async () => {
    const s = step([], { amount_needs_remark: ['fare'], plain: ['at'] });
    const out = await run(s, table([prev, plain], []), { at: 'x' }, ['fare'], true);
    expect(out.checks.map((c) => c.key)).toEqual(['plain']);
  });
});
