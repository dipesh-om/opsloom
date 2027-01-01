import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FilterItem, TableMeta } from '@wb/types';
import { compile } from './report-compiler';
import { colId, definition, ref, reportMetas, REPORT_WS, stateSource, STATE_GOLDEN_DEFS, tableId } from './fixtures';
import { compileStateClause, MAX_WINDOW_DAYS, refreshOnChangeAllowed, stateTimeCtes } from './state-time';
import type { ResolvedDefinition } from '../definition';

// Goldens are shared with report-compiler.spec.ts's directory; UPDATE_GOLDEN=1 rewrites the state_* ones (review the diff by eye).
const goldenPath = (name: string): string => join(__dirname, 'golden', `${name}.sql`);
const metas = reportMetas();
const run = (def: ResolvedDefinition, m: Map<string, TableMeta> = metas) => compile(def, m, REPORT_WS);
const GOLDENS = STATE_GOLDEN_DEFS.map(([n, d]) => [n, d] as const);
const SRC = { wsId: REPORT_WS.id, tableId: tableId('vehicles'), statusColumnId: colId('vehicles', 'lifecycle'), windowDays: 35 };

describe('[reports] state-time source', () => {
  beforeAll(() => {
    if (process.env.UPDATE_GOLDEN !== '1') return;
    for (const [name, def] of STATE_GOLDEN_DEFS) writeFileSync(goldenPath(name), `${run(def).selectSql}\n`);
  });

  test('five state goldens including state_vehicle_utilisation', () => {
    expect(STATE_GOLDEN_DEFS).toHaveLength(5);
    expect(STATE_GOLDEN_DEFS.map(([n]) => n)).toContain('state_vehicle_utilisation');
  });

  test.each(GOLDENS)('%s matches its golden SQL exactly', (name, def) => {
    expect(run(def).selectSql).toBe(readFileSync(goldenPath(name), 'utf8').replace(/\n$/, ''));
  });

  test('the CTEs follow §6.4: w, h, iv, d, with inlined uuid literals and windowDays - 1', () => {
    const ctes = stateTimeCtes(SRC);
    expect(ctes.map((c) => c.split(' ')[0])).toEqual(['w', 'h', 'iv', 'd']);
    expect(ctes[0]).toContain(`interval '34 days'`);
    expect(ctes[1]).toContain(`rh.workspace_id = '${REPORT_WS.id}'::uuid`);
    expect(ctes[1]).toContain(`wr.table_id = '${SRC.tableId}'::uuid`);
    expect(ctes[1]).toContain(`wr.status_column_id = '${SRC.statusColumnId}'::uuid`);
    expect(ctes[3]).toContain(`interval '1 microsecond'`);
    expect(stateTimeCtes({ ...SRC, windowDays: 1 })[0]).toContain(`interval '0 days'`);
    expect(stateTimeCtes({ ...SRC, windowDays: MAX_WINDOW_DAYS })[0]).toContain(`interval '399 days'`);
  });

  test('the statement is one `with` select over d joined to its source row; relations include the three public tables', () => {
    const c = run(STATE_GOLDEN_DEFS[0]![1]);
    expect(c.selectSql.startsWith('with w as (')).toBe(true);
    expect(c.selectSql).toContain(`  from d\n  join "data_acme"."vehicles" as "r" on "r"."id" = "d"."row_id" and "r"."archived_at" is null`);
    expect(c.selectSql).toContain(`left join "data_acme"."hubs" as "j1"`);
    expect(c.relations).toEqual(['"public"."run_history"', '"public"."workflow_runs"', '"public"."states"', '"data_acme"."vehicles"', '"data_acme"."hubs"']);
    expect(c.helperColumns).toEqual(['__n']);
    expect(c.selectSql).not.toContain(' where "r"."archived_at"'); // the archived test lives in the join
  });

  test('windowDays must be an integer from 1 to 400', () => {
    for (const windowDays of [0, -1, 401, 1.5, NaN]) expect(() => stateTimeCtes({ ...SRC, windowDays })).toThrow(/windowDays/);
    expect(() => run(definition({ source: stateSource(401) }))).toThrow(/windowDays/);
    expect(() => run(definition({ source: stateSource(400) }))).not.toThrow();
  });

  test('the ids are uuids; the status column must be a status column of the table', () => {
    expect(() => stateTimeCtes({ ...SRC, tableId: `x'::uuid; drop table a; --` })).toThrow(/not a uuid/);
    expect(() => stateTimeCtes({ ...SRC, wsId: 'nope' })).toThrow(/not a uuid/);
    const notStatus = { ...stateSource(5), statusColumnId: colId('vehicles', 'registration') } as unknown as ResolvedDefinition['source'];
    expect(() => run(definition({ source: notStatus }))).toThrow(/not a status column/);
    expect(() =>
      run(definition({ source: { ...stateSource(5), statusColumnId: '00000000-0000-7000-8000-000000000000' } as unknown as ResolvedDefinition['source'] })),
    ).toThrow(/unknown column/);
  });

  test('state refs: key and day group, seconds sums and averages but does not group', () => {
    const base = { source: stateSource(7) };
    const dims = (state: 'key' | 'day' | 'seconds') => () => run(definition({ ...base, dimensions: [{ key: 'd1', label: 'd1', ref: `state.${state}` }] }));
    expect(dims('key')).not.toThrow();
    expect(dims('day')).not.toThrow();
    expect(dims('seconds')).toThrow(/cannot be grouped/);
    const meas = (fn: 'sum' | 'avg' | 'count' | 'min', r: 'key' | 'seconds') => () =>
      run(definition({ ...base, measures: [{ key: 'm', label: 'm', fn, ref: `state.${r}` } as never] }));
    expect(meas('sum', 'seconds')).not.toThrow();
    expect(meas('avg', 'seconds')).not.toThrow();
    expect(meas('sum', 'key')).toThrow(/sum does not apply/);
    expect(meas('count', 'key')).not.toThrow();
    // joins and source columns still work
    expect(() => run(definition({ ...base, dimensions: [{ key: 'r1', label: 'r', ref: ref('vehicles', 'registration') }] }))).not.toThrow();
  });

  describe('state.key / state.day clauses', () => {
    const one = (column: string, op: string, value?: unknown): string =>
      compileStateClause({ column, op, ...(value === undefined ? {} : { value }) } as FilterItem);
    test('state.key: in, not_in, eq, neq, values quoted', () => {
      expect(one('state.key', 'in', ['a', 'b'])).toBe(`"d"."state_key" = any(ARRAY['a', 'b']::text[])`);
      expect(one('state.key', 'not_in', ['a'])).toBe(`"d"."state_key" <> all(ARRAY['a']::text[])`);
      expect(one('state.key', 'eq', 'on_road')).toBe(`"d"."state_key" = 'on_road'`);
      expect(one('state.key', 'neq', "o'k")).toBe(`"d"."state_key" <> 'o''k'`);
      expect(() => one('state.key', 'contains', 'x')).toThrow(/does not support/);
      expect(() => one('state.key', 'in', [])).toThrow();
      expect(() => one('state.key', 'in', ['a', ''])).toThrow();
      expect(() => one('state.key', 'eq', 5)).toThrow();
    });
    test('state.day: eq, neq, gt, gte, lt, lte, between, relative', () => {
      expect(one('state.day', 'eq', '2026-10-01')).toBe(`"d"."day" = '2026-10-01'::date`);
      expect(one('state.day', 'neq', '2026-10-01')).toBe(`"d"."day" <> '2026-10-01'::date`);
      expect(one('state.day', 'gt', '2026-10-01')).toBe(`"d"."day" > '2026-10-01'::date`);
      expect(one('state.day', 'gte', '2026-10-01')).toBe(`"d"."day" >= '2026-10-01'::date`);
      expect(one('state.day', 'lt', '2026-10-01')).toBe(`"d"."day" < '2026-10-01'::date`);
      expect(one('state.day', 'lte', '2026-10-01')).toBe(`"d"."day" <= '2026-10-01'::date`);
      expect(one('state.day', 'between', ['2026-10-01', '2026-10-31'])).toBe(`("d"."day" >= '2026-10-01'::date and "d"."day" <= '2026-10-31'::date)`);
      const rel = one('state.day', 'eq', { relative: 'today' });
      expect(rel).toContain(`now() at time zone 'Asia/Kolkata'`);
      expect(rel).toMatch(/^\("d"\."day" >= .*::date and "d"\."day" < .*::date\)$/);
      expect(one('state.day', 'neq', { relative: 'today' })).toMatch(/^not \(/);
      expect(one('state.day', 'between', [{ relative: 'last_7_days' }, '2026-12-31'])).toContain(`"d"."day" <= '2026-12-31'::date`);
      expect(() => one('state.day', 'between', ['2026-10-31', '2026-10-01'])).toThrow(/out of order/);
      expect(() => one('state.day', 'eq', 'x')).toThrow();
      const today = `date_trunc('day', now() at time zone 'Asia/Kolkata')`;
      expect(one('state.day', 'lt', { relative: 'today' })).toBe(`"d"."day" < (${today})::date`);
      expect(one('state.day', 'gte', { relative: 'today' })).toBe(`"d"."day" >= (${today})::date`);
      expect(one('state.day', 'lte', { relative: 'today' })).toBe(`"d"."day" < (${today} + interval '1 day')::date`);
      expect(one('state.day', 'gt', { relative: 'today' })).toBe(`"d"."day" >= (${today} + interval '1 day')::date`);
      expect(() => one('state.day', 'lt', { relative: 'next_decade' })).toThrow();
      expect(() => one('state.day', 'in', ['2026-10-01'])).toThrow(/does not support/);
    });
    test('groups render as (a or b); unknown state columns and empty groups throw', () => {
      expect(
        compileStateClause({
          any: [
            { column: 'state.key', op: 'eq', value: 'a' },
            { column: 'state.key', op: 'eq', value: 'b' },
          ],
        }),
      ).toBe(`("d"."state_key" = 'a' or "d"."state_key" = 'b')`);
      expect(() => compileStateClause({ any: [] })).toThrow(/at least one/);
      expect(() => one('state.seconds', 'eq', 1)).toThrow(/unknown state column/);
    });
  });

  test('refresh on change is refused for a state_time source only', () => {
    expect(refreshOnChangeAllowed(definition({ source: stateSource(7) }))).toBe(false);
    expect(refreshOnChangeAllowed(definition({}))).toBe(true);
  });

  test('tenancy: the workspace id is the one given, the source meta must belong to it', () => {
    const other = new Map(metas);
    const v = other.get(tableId('vehicles'))!;
    other.set(v.table.id, { ...v, table: { ...v.table, workspaceId: '0190a000-0000-7000-8000-0000000000ff' } });
    expect(() => run(STATE_GOLDEN_DEFS[1]![1], other)).toThrow(/another workspace/);
  });
});
