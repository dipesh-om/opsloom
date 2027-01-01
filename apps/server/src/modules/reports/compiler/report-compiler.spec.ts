import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { USER_SCHEDULE_TZ, type FilterClause, type FilterItem, type ReportMeasure, type TableMeta } from '@wb/types';
import { assertAllowedRelations, compile } from './report-compiler';
import { scanSql } from './inline-params';
import { colId, definition, GOLDEN_DEFS, ref, STATE_GOLDEN_DEFS, reportMetas, REPORT_WS, sys, tableId } from './fixtures';
import type { ResolvedDefinition } from '../definition';

// Golden files hold the exact SQL (plus a trailing newline). UPDATE_GOLDEN=1 rewrites them; review the diff by eye before committing.
const GOLDEN_DIR = join(__dirname, 'golden');
const goldenPath = (name: string): string => join(GOLDEN_DIR, `${name}.sql`);
const IDENT_RE = /^[a-z0-9_]{1,63}$/;

function readGolden(name: string): string {
  return readFileSync(goldenPath(name), 'utf8').replace(/\n$/, '');
}

const metas = reportMetas();
const run = (def: ResolvedDefinition, m: Map<string, TableMeta> = metas) => compile(def, m, REPORT_WS);
const GOLDENS = GOLDEN_DEFS.map(([name, def]) => [name, def] as const);

describe('[reports] compiler', () => {
  beforeAll(() => {
    if (process.env.UPDATE_GOLDEN !== '1') return;
    mkdirSync(GOLDEN_DIR, { recursive: true });
    for (const [name, def] of GOLDEN_DEFS) writeFileSync(goldenPath(name), `${run(def).selectSql}\n`);
  });

  test('at least 10 table-source goldens, each with a file and no orphan files', () => {
    expect(GOLDEN_DEFS.length).toBeGreaterThanOrEqual(10);
    expect(readdirSync(GOLDEN_DIR).sort()).toEqual([...GOLDEN_DEFS, ...STATE_GOLDEN_DEFS].map(([n]) => `${n}.sql`).sort());
  });

  test.each(GOLDENS)('%s matches its golden SQL exactly', (name, def) => {
    expect(run(def).selectSql).toBe(readGolden(name));
  });

  test('result columns: dimensions, measures, helpers, relations', () => {
    const avg = run(GOLDEN_DEFS.find(([n]) => n === 'table_avg_helpers')![1]);
    expect(avg.dimensionColumns).toEqual(['status']);
    expect(avg.measureColumns).toEqual(['avg_amount']);
    expect(avg.helperColumns).toEqual(['avg_amount__s', 'avg_amount__n', '__n']);
    expect(avg.relations).toEqual(['"data_acme"."orders"']);
    const none = run(definition({}));
    expect(none.helperColumns).toEqual(['__k', '__n']);
    expect(none.selectSql).toContain('1::smallint as "__k"');
    expect(none.selectSql).not.toContain('group by');
    const two = run(GOLDEN_DEFS.find(([n]) => n === 'table_two_hop_join')![1]);
    expect(two.relations).toEqual(['"data_acme"."orders"', '"data_acme"."hubs"', '"data_acme"."cities"']);
  });

  test('allow-list: relations outside ws.schema and the three public tables are refused', () => {
    expect(() => assertAllowedRelations(['"public"."users"'], 'data_acme')).toThrow(/not allowed/);
    expect(() => assertAllowedRelations(['"data_other"."orders"'], 'data_acme')).toThrow(/not allowed/);
    expect(() => assertAllowedRelations(['data_acme.orders'], 'data_acme')).toThrow(/not allowed/);
    expect(() =>
      assertAllowedRelations(['"data_acme"."orders"', '"public"."run_history"', '"public"."workflow_runs"', '"public"."states"'], 'data_acme'),
    ).not.toThrow();
  });

  test('tenancy: every meta used must belong to ws.id and live in ws.schema (source and join targets)', () => {
    const twoHop = GOLDEN_DEFS.find(([n]) => n === 'table_two_hop_join')![1];
    const tamper = (key: 'orders' | 'hubs' | 'cities', patch: (m: TableMeta) => TableMeta): Map<string, TableMeta> => {
      const out = new Map(metas);
      out.set(tableId(key), patch(out.get(tableId(key))!));
      return out;
    };
    const otherWs = (m: TableMeta): TableMeta => ({ ...m, table: { ...m.table, workspaceId: '0190a000-0000-7000-8000-0000000000ff' } });
    const otherSchema = (m: TableMeta): TableMeta => ({ ...m, schema: 'data_other' });
    for (const key of ['orders', 'hubs', 'cities'] as const) {
      expect(() => run(twoHop, tamper(key, otherWs))).toThrow(/another workspace/);
      expect(() => run(twoHop, tamper(key, otherSchema))).toThrow(/not data_acme/);
    }
    expect(() => compile(twoHop, metas, { ...REPORT_WS, schema: 'data_other' })).toThrow(/not data_other/);
    expect(() => compile(twoHop, metas, { ...REPORT_WS, schema: 'Data"x' })).toThrow(/schema/);
  });

  test('every used meta and column physical name must be a valid identifier', () => {
    const bad = new Map(metas);
    const orders = bad.get(tableId('orders'))!;
    bad.set(orders.table.id, {
      ...orders,
      columnsByKey: new Map([...orders.columnsByKey].map(([k, c]) => [k, k === 'note' ? { ...c, physicalName: 'no"te' } : c])),
    });
    expect(() => run(definition({}), bad)).toThrow(/invalid identifier/);
    bad.set(orders.table.id, { ...orders, physicalName: 'Orders' });
    expect(() => run(definition({}), bad)).toThrow(/invalid identifier/);
  });

  test.each(GOLDENS)('%s: every identifier matches IDENT_RE and is quoted', (_name, def) => {
    const quoted = scanSql(run(def).selectSql)
      .filter((s) => !s.code && s.text.startsWith('"'))
      .map((s) => s.text.slice(1, -1));
    expect(quoted.length).toBeGreaterThan(0);
    for (const id of quoted) expect(id).toMatch(IDENT_RE);
    // outside literals and quoted identifiers, only fixed keywords, functions and unquoted `::type` casts remain: no stray names
    const bare = scanSql(run(def).selectSql)
      .filter((s) => s.code)
      .map((s) => s.text)
      .join(' ');
    expect(bare).not.toMatch(/\b(c_[0-9a-f]{32}|t_[0-9a-f]{32}|data_[a-z0-9_]+)\b/);
    expect(bare).not.toMatch(/\b[a-z]\w*\.\w/); // an unquoted alias.column
  });

  test.each(GOLDENS)('%s: no unqualified relation names', (_name, def) => {
    const text = scanSql(run(def).selectSql)
      .map((s) => s.text)
      .join('');
    const targets = [...text.matchAll(/\b(?:from|join)\s+(\S+)/g)].map((m) => m[1]!);
    expect(targets.length).toBeGreaterThan(0);
    for (const t of targets) expect(t).toMatch(/^"[a-z0-9_]+"\."[a-z0-9_]+"$/);
  });

  test('date bucket uses ::timestamp, datetime uses AT TIME ZONE', () => {
    const date = run(definition({ dimensions: [{ key: 'w', label: 'w', ref: ref('orders', 'placed_on'), bucket: 'week' }] })).selectSql;
    expect(date).toContain(`date_trunc('week', "r"."placed_on"::timestamp)::date`);
    expect(date).not.toContain('at time zone');
    const dt = run(definition({ dimensions: [{ key: 'm', label: 'm', ref: ref('orders', 'scheduled_at'), bucket: 'month' }] })).selectSql;
    expect(dt).toContain(`date_trunc('month', "r"."scheduled_at" at time zone 'Asia/Kolkata')::date`);
    expect(dt).not.toContain('::timestamp');
    const day = run(definition({ dimensions: [{ key: 'd', label: 'd', ref: ref('orders', 'placed_on'), bucket: 'day' }] })).selectSql;
    expect(day).toContain('select "r"."placed_on" as "d"');
  });

  test('the zone literal is pinned to Asia/Kolkata and used', () => {
    expect(USER_SCHEDULE_TZ).toBe('Asia/Kolkata');
    const def = definition({ dimensions: [{ key: 'd', label: 'd', ref: ref('orders', 'scheduled_at'), bucket: 'day' }] });
    expect(run(def).selectSql).toContain(`at time zone 'Asia/Kolkata'`);
  });

  test('text and option dimensions group NULL and empty string together', () => {
    const { selectSql } = run(
      definition({
        dimensions: [
          { key: 's', label: 's', ref: ref('orders', 'status') },
          { key: 'n', label: 'n', ref: ref('orders', 'note') },
          { key: 'h', label: 'h', ref: ref('orders', 'hub') },
        ],
      }),
    );
    expect(selectSql).toContain(`nullif("r"."status", '') as "s"`);
    expect(selectSql).toContain(`nullif("r"."note", '') as "n"`);
    expect(selectSql).toContain(`"r"."hub" as "h"`); // uuid: no empty string
    expect(selectSql).toContain(`group by nullif("r"."status", ''), nullif("r"."note", ''), "r"."hub"`);
  });

  test('a share percent also yields the matching-count helper <key>__c', () => {
    const c = run(GOLDEN_DEFS.find(([n]) => n === 'table_percent_share')![1]);
    expect(c.helperColumns).toEqual(['open_share__c', '__n']);
    expect(c.selectSql).toMatch(/count\(\*\) filter \(where .*\) as "open_share__c"/);
  });

  test('an unregistered column type fails closed', () => {
    const odd = new Map(metas);
    const orders = odd.get(tableId('orders'))!;
    odd.set(orders.table.id, {
      ...orders,
      columnsByKey: new Map([...orders.columnsByKey].map(([k, c]) => [k, k === 'note' ? { ...c, type: 'mystery' as never } : c])),
    });
    expect(() => run(definition({ dimensions: [{ key: 'n', label: 'n', ref: ref('orders', 'note') }] }), odd)).toThrow(/mystery/);
  });

  test('relative dates render as SQL from now(), never as frozen constants', () => {
    const sql = readGolden('table_filters_relative_in');
    expect(sql).toContain(`now() at time zone 'Asia/Kolkata'`);
    expect(sql).not.toMatch(/\d{4}-\d{2}-\d{2}'::date/);
  });

  test('injection: a hostile filter value is inlined as a quoted literal, never raw', () => {
    const hostile = `x'); drop table a; --`;
    const def = definition({ filters: [{ column: colId('orders', 'note'), op: 'eq', value: hostile }] });
    const { selectSql } = run(def);
    expect(selectSql).toContain(`lower('x''); drop table a; --')`);
    const code = scanSql(selectSql)
      .filter((s) => s.code)
      .map((s) => s.text)
      .join('');
    expect(code).not.toMatch(/drop table|--|;/);
    const backslash = run(definition({ filters: [{ column: colId('orders', 'note'), op: 'contains', value: `a\\'$1` }] })).selectSql;
    // escapeLike doubles the backslash for LIKE, then quoteLiteral doubles each again (E-syntax)
    expect(backslash).toContain(String.raw`E'%a\\\\''$1%'`);
    expect(() => run(definition({ filters: [{ column: colId('orders', 'note'), op: 'eq', value: 'a\u0000b' }] }))).toThrow();
  });

  test('injection: a hostile join alias or ref is refused, and no alias text reaches the SQL', () => {
    const hub = { from: 'source', linkColumnId: colId('orders', 'hub'), tableId: tableId('hubs') } as const;
    const hostile = ['a"b', 'a.b', '__proto__', 'constructor', "x'; drop table a; --", 'r', 'source', ''];
    for (const as of hostile) {
      // refused outright, or accepted as an opaque name that is replaced by j1 and never reaches the SQL
      let sql: string | undefined;
      try {
        sql = run(definition({ joins: [{ ...hub, as }], dimensions: [{ key: 'h', label: 'h', ref: `${as}.${colId('hubs', 'name')}` }] })).selectSql;
      } catch {
        continue;
      }
      expect(sql).toContain('"j1"');
      if (as.length > 1) expect(sql).not.toContain(as);
    }
    // a ref to an alias the definition never declared, or to a column of another table, is refused too
    for (const r of ['__proto__.' + colId('hubs', 'name'), 'a"b.' + colId('hubs', 'name'), `hub.${colId('orders', 'note')}`, `hub.__proto__`]) {
      expect(() => run(definition({ joins: [{ ...hub, as: 'hub' }], dimensions: [{ key: 'h', label: 'h', ref: r }] }))).toThrow();
    }
    // a legitimate alias is replaced by j1 in the SQL, whatever the definition called it
    const ok = run(definition({ joins: [{ ...hub, as: 'hub' }], dimensions: [{ key: 'h', label: 'h', ref: ref('hubs', 'name', 'hub') }] })).selectSql;
    expect(ok).toContain('"j1"');
  });

  test('a filter is validated against its column (op/value) and the column id must exist', () => {
    const bad = (item: FilterItem) => () => run(definition({ filters: [item] }));
    expect(bad({ column: colId('orders', 'amount'), op: 'contains', value: 'x' })).toThrow();
    expect(bad({ column: colId('orders', 'amount'), op: 'gt', value: 'abc' })).toThrow();
    expect(bad({ column: '00000000-0000-7000-8000-000000000000', op: 'is_empty' })).toThrow(/unknown column/);
  });

  describe('definition validation', () => {
    const m = (extra: Record<string, unknown>): ReportMeasure => ({ key: 'm', label: 'm', fn: 'count', ...extra }) as ReportMeasure;
    const withMeasures =
      (...measures: ReportMeasure[]) =>
      () =>
        run(definition({ measures }));
    const withDims =
      (...dimensions: ResolvedDefinition['dimensions']) =>
      () =>
        run(definition({ dimensions }));

    test('fn/type compatibility', () => {
      expect(withMeasures(m({ fn: 'sum', ref: ref('orders', 'note') }))).toThrow(/sum does not apply/);
      expect(withMeasures(m({ fn: 'avg', ref: sys('row_no') }))).toThrow(/avg does not apply/);
      expect(withMeasures(m({ fn: 'min', ref: ref('orders', 'note') }))).toThrow(/min does not apply/);
      expect(withMeasures(m({ fn: 'distinct', ref: ref('orders', 'amount') }))).not.toThrow();
      expect(withMeasures(m({ fn: 'distinct', ref: ref('orders', 'tags') }))).toThrow(/distinct does not apply/);
      expect(withMeasures(m({ fn: 'sum', ref: sys('row_no') }))).not.toThrow();
      expect(withMeasures(m({ fn: 'max', ref: sys('updated_at') }))).not.toThrow();
      expect(withMeasures(m({ fn: 'count', ref: ref('orders', 'body') }))).not.toThrow();
    });

    test('divideBy is a positive integer up to 86400 on numeric columns only', () => {
      const sum = (divideBy: number) => withMeasures(m({ fn: 'sum', ref: ref('orders', 'amount'), divideBy }));
      expect(sum(0)).toThrow(/divideBy/);
      expect(sum(86_401)).toThrow(/divideBy/);
      expect(sum(1.5)).toThrow(/divideBy/);
      expect(sum(86_400)).not.toThrow();
      expect(withMeasures(m({ fn: 'max', ref: ref('orders', 'placed_on'), divideBy: 2 }))).toThrow(/numeric/);
    });

    test('divideBy is refused outside sum, avg, min and max; a ratio percent takes no where', () => {
      expect(withMeasures(m({ fn: 'count', divideBy: 2 }))).toThrow(/divideBy/);
      expect(withMeasures(m({ fn: 'distinct', ref: ref('orders', 'status'), divideBy: 2 }))).toThrow(/divideBy/);
      expect(withMeasures(m({ key: 'a' }), m({ key: 'b' }), m({ key: 'p', fn: 'percent', numerator: 'a', denominator: 'b', divideBy: 2 }))).toThrow(/divideBy/);
      expect(withMeasures(m({ key: 'a' }), m({ key: 'b' }), m({ key: 'p', fn: 'percent', numerator: 'a', denominator: 'b', where: [] }))).toThrow(
        /takes no where/,
      );
    });

    test('an empty filter group is refused', () => {
      expect(() => run(definition({ filters: [{ any: [] }] }))).toThrow(/at least one clause/);
    });

    test('percent: ratio parts must be earlier count or sum measures; share needs a where', () => {
      const cnt = m({ key: 'a' });
      const avg = m({ key: 'b', fn: 'avg', ref: ref('orders', 'amount') });
      expect(withMeasures(cnt, m({ key: 'p', fn: 'percent', numerator: 'a', denominator: 'zzz' }))).toThrow(/earlier measure/);
      expect(withMeasures(m({ key: 'p', fn: 'percent', numerator: 'a', denominator: 'a' }), cnt)).toThrow(/earlier measure/);
      expect(withMeasures(cnt, avg, m({ key: 'p', fn: 'percent', numerator: 'a', denominator: 'b' }))).toThrow(/count or sum/);
      expect(withMeasures(m({ key: 'p', fn: 'percent', where: [] }))).toThrow(/non-empty where/);
    });

    test('dimensions: groupable types, buckets on date-like columns, no scope with bucket', () => {
      const d = (r: ResolvedDefinition['dimensions'][number]['ref'], extra = {}) => ({ key: 'd', label: 'd', ref: r, ...extra });
      expect(withDims(d(ref('orders', 'tags')))).toThrow(/cannot be grouped/);
      expect(withDims(d(ref('orders', 'body')))).toThrow(/cannot be grouped/);
      expect(withDims(d(ref('orders', 'note'), { bucket: 'day' }))).toThrow(/only date and datetime/);
      expect(withDims(d(ref('orders', 'placed_on'), { bucket: 'day', scope: true }))).toThrow(/scope/);
      expect(withDims(d(ref('orders', 'placed_on'), { scope: true }))).not.toThrow();
      expect(withDims(d(ref('orders', 'placed_on'), { bucket: 'decade' }))).toThrow();
    });

    test('keys: pattern, no double underscore, unique across dimensions and measures, counts', () => {
      const d = (key: string) => ({ key, label: key, ref: ref('orders', 'status') });
      expect(withDims(d('a__b'))).toThrow(/__/);
      expect(withDims(d('__n'))).toThrow();
      expect(withDims(d('Upper'))).toThrow(/invalid key/);
      expect(withDims(d('x'.repeat(41)))).toThrow(/invalid key/);
      expect(withMeasures(m({ key: 'orders' }), m({ key: 'orders' }))).toThrow(/duplicate/);
      expect(() => run(definition({ dimensions: [d('orders')] }))).toThrow(/duplicate/); // clashes with the default measure
      expect(() => run(definition({ measures: [] }))).toThrow(/measures/);
      expect(() => run(definition({ dimensions: Array.from({ length: 9 }, (_, i) => d(`d${i}`)) }))).toThrow(/dimensions/);
    });

    test("joins: ≤5, ≤3 hops, unique aliases, link columns only, known tables, the target is the link's table", () => {
      const hubs = tableId('hubs');
      const j = (as: string, from: string, col: string, target = hubs) => ({ as, from, linkColumnId: col, tableId: target }) as never;
      const hub = colId('orders', 'hub');
      const city = colId('hubs', 'city');
      expect(() => run(definition({ joins: [j('a1', 'source', hub), j('a1', 'source', hub)] }))).toThrow(/used twice/);
      expect(() => run(definition({ joins: [j('source', 'source', hub)] }))).toThrow(/reserved/);
      expect(() => run(definition({ joins: [j('a1', 'a2', hub)] }))).toThrow(/unknown alias/);
      expect(() => run(definition({ joins: [j('a1', 'source', colId('orders', 'amount'))] }))).toThrow(/not a link/);
      expect(() => run(definition({ joins: [j('a1', 'source', hub, tableId('cities'))] }))).toThrow(/does not link to table/);
      const chain = [j('a1', 'source', hub), j('a2', 'a1', city, tableId('cities')), j('a3', 'a2', colId('cities', 'name'))];
      expect(() => run(definition({ joins: chain }))).toThrow(/not a link/);
      const six = Array.from({ length: 6 }, (_, i) => j(`a${i + 1}`, 'source', hub));
      expect(() => run(definition({ joins: six }))).toThrow(/at most 5 joins/);
      const unknown = new Map(metas);
      unknown.delete(tableId('hubs'));
      expect(() => run(definition({ joins: [j('a1', 'source', hub)] }), unknown)).toThrow(/no metadata/);
      // five joins fan out from the source (depth 1 each)
      expect(() => run(definition({ joins: Array.from({ length: 5 }, (_, i) => j(`a${i + 1}`, 'source', hub)) }))).not.toThrow();
    });

    test('filters: a group reads one table, state and table columns do not mix, an unknown alias fails', () => {
      const hubCode = `hub.${colId('hubs', 'code')}`;
      const joins = [{ as: 'hub', from: 'source', linkColumnId: colId('orders', 'hub'), tableId: tableId('hubs') }];
      const f = (any: FilterClause[]) => () => run(definition({ joins, filters: [{ any }] }));
      expect(
        f([
          { column: hubCode, op: 'eq', value: 'a' },
          { column: hubCode, op: 'eq', value: 'b' },
        ]),
      ).not.toThrow();
      expect(
        f([
          { column: hubCode, op: 'eq', value: 'a' },
          { column: colId('orders', 'note'), op: 'eq', value: 'b' },
        ]),
      ).toThrow(/same table/);
      expect(
        f([
          { column: 'state.key', op: 'eq', value: 'a' },
          { column: colId('orders', 'note'), op: 'eq', value: 'b' },
        ]),
      ).toThrow(/mix/);
      expect(f([{ column: `nope.${colId('hubs', 'code')}`, op: 'eq', value: 'a' }])).toThrow(/unknown alias/);
      expect(() => run(definition({ atTimeOf: colId('orders', 'hub') }))).toThrow(/at-time/);
    });

    test('state refs and filters need a state_time source', () => {
      expect(() => run(definition({ dimensions: [{ key: 's', label: 's', ref: 'state.key' }] }))).toThrow(/state_time/);
      expect(() => run(definition({ filters: [{ column: 'state.key', op: 'eq', value: 'x' }] }))).toThrow(/state_time/);
    });
  });

  describe('k_min subjects (blankBelow)', () => {
    const table = GOLDEN_DEFS[0]![1];
    const state = STATE_GOLDEN_DEFS[0]![1];
    test.each([['table source', table], ['time-in-state source', state]] as const)('%s: __ns counts distinct source rows and __blank compares it with k', (_n, def) => {
      const c = compile(def, metas, REPORT_WS, { blankBelow: 5 });
      expect(c.selectSql).toContain('count(distinct "r"."id") as "__ns"');
      expect(c.selectSql).toContain('(count(distinct "r"."id") < 5) as "__blank"');
      expect(c.helperColumns).toEqual(expect.arrayContaining(['__n', '__ns', '__blank']));
    });
    test('without the option the SQL is unchanged (the goldens still hold)', () => {
      expect(compile(table, metas, REPORT_WS).selectSql).toBe(readGolden(GOLDEN_DEFS[0]![0]));
    });
    test('an overridden measure counts its own contributors; an override on a missing measure is skipped, not an error', () => {
      const base = GOLDEN_DEFS.find(([n]) => n === 'table_avg_helpers')![1];
      const sql = compile(base, metas, REPORT_WS, { blankBelow: 5, overridden: ['avg_amount'] }).selectSql;
      expect(sql).toMatch(/count\(distinct "r"\."id"\) filter \(where .+ is not null\) < 5/);
      const gone = compile(base, metas, REPORT_WS, { blankBelow: 5, overridden: ['deleted_measure'] }).selectSql;
      // the same SQL but for the stored tag, which names the override set as saved (the read path compares the same raw set)
      expect(gone.replace("'deleted_measure'::text", "''::text")).toBe(compile(base, metas, REPORT_WS, { blankBelow: 5 }).selectSql);
      expect(gone).toContain(`'deleted_measure'::text as "__km"`);
    });
    test('a share percent counts the group and the matching records; a ratio percent counts its inputs', () => {
      const share = GOLDEN_DEFS.find(([n]) => n === 'table_percent_share')![1];
      const key = share.measures.find((m) => m.fn === 'percent')!.key;
      expect(compile(share, metas, REPORT_WS, { blankBelow: 3, overridden: [key] }).selectSql).toMatch(/filter \(where .+\) < 3/);
      const ratio = GOLDEN_DEFS.find(([n]) => n === 'table_percent_ratio')![1];
      const rk = ratio.measures.find((m) => m.fn === 'percent')!.key;
      expect(() => compile(ratio, metas, REPORT_WS, { blankBelow: 3, overridden: [rk] })).not.toThrow();
    });
    test.each([1, 101, 2.5, Number.NaN])('k = %s is refused', (k) => {
      expect(() => compile(table, metas, REPORT_WS, { blankBelow: k })).toThrow(/blankBelow/);
    });
  });
});
