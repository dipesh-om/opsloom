import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compile } from '../../src/modules/reports/compiler/report-compiler';
import { colId, definition, GOLDEN_DEFS, ref, reportMetas, REPORT_WS } from '../../src/modules/reports/compiler/fixtures';
import type { ReportMeasure } from '@wb/types';
import { adminClient, adminSql, closeAdminSql } from '../support/db';

// Every golden's SQL runs on real Postgres: created as a materialized view, refreshed under search_path = pg_catalog, pg_temp
// (as the production refresh does, proving every name is schema-qualified), and, for the main shapes, checked against a JS aggregation.

const GOLDEN_DIR = join(__dirname, '../../src/modules/reports/compiler/golden');
const SCHEMA = `data_rc_${process.pid}_${Date.now().toString(36)}`;
const q = (s: string): string => `"${s}"`;

type Str = string | null;
interface Hub { id: string; name: string; code: string; city: string | null; archived: boolean }
interface Order {
  hub: string | null;
  amount: string | null;
  weight: string | null;
  status: string | null;
  placed: string | null;
  sched: string | null;
  created: string;
  archived: boolean;
}

const U = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const C1 = U(901);
const C2 = U(902); // archived city
const H1 = U(1);
const H2 = U(2);
const H3 = U(3); // archived hub
const CITIES = [
  { id: C1, name: 'Bengaluru', archived: false },
  { id: C2, name: 'Delhi', archived: true },
];
const HUBS: Hub[] = [
  { id: H1, name: 'Blr Hub', code: 'BLR', city: C1, archived: false },
  { id: H2, name: 'Del Hub', code: 'DEL', city: C2, archived: false },
  { id: H3, name: 'Old Hub', code: 'OLD', city: null, archived: true },
];
const ORDERS: Order[] = [
  { hub: H1, amount: '10.50', weight: '7200', status: 'open', placed: '2026-10-05', sched: '2026-03-10T18:29:59Z', created: '2026-09-30T18:29:59Z', archived: false },
  { hub: H1, amount: '20.25', weight: '3600', status: 'held', placed: '2026-10-11', sched: '2026-03-10T18:30:00Z', created: '2026-09-30T18:30:00Z', archived: false },
  { hub: H2, amount: null, weight: null, status: 'open', placed: '2026-11-02', sched: null, created: '2026-11-15T10:00:00Z', archived: false },
  { hub: H2, amount: '5.00', weight: '1800', status: 'closed', placed: '2026-11-30', sched: '2026-04-01T00:00:00Z', created: '2026-11-30T18:30:00Z', archived: false },
  { hub: null, amount: '7.75', weight: '5400', status: 'open', placed: null, sched: '2026-03-10T10:00:00Z', created: '2026-12-01T00:00:00Z', archived: false },
  { hub: H3, amount: '1.00', weight: '100', status: 'open', placed: '2026-10-06', sched: '2026-03-11T00:00:00Z', created: '2026-10-06T00:00:00Z', archived: false },
  { hub: H1, amount: '1000.00', weight: '9999', status: 'open', placed: '2026-10-05', sched: '2026-03-10T18:29:59Z', created: '2026-09-30T18:29:59Z', archived: true },
  { hub: H2, amount: '4.00', weight: null, status: null, placed: '2026-10-05', sched: null, created: '2026-10-05T00:00:00Z', archived: false },
];
const live = ORDERS.filter((o) => !o.archived);

const golden = (name: string): string =>
  readFileSync(join(GOLDEN_DIR, `${name}.sql`), 'utf8').replace(/\n$/, '').replaceAll('"data_acme"', q(SCHEMA));

const SYS = `id uuid primary key default gen_random_uuid(), archived_at timestamptz, row_no bigint generated always as identity, created_at timestamptz not null default now(), updated_at timestamptz not null default now(), created_by uuid, updated_by uuid`;
const lit = (v: Str): string => (v === null ? 'null' : `'${v}'`);

const mvName = (name: string): string => `r_${name}`.slice(0, 63);

/** Creates the view, then refreshes it with the production search_path; returns rows as text keyed by column. */
async function build(name: string): Promise<Record<string, Str>[]> {
  const mv = `${q(SCHEMA)}.${q(mvName(name))}`;
  await adminSql(`create materialized view ${mv} as ${golden(name)} with no data`);
  const c = await adminClient();
  try {
    await c.query('begin');
    await c.query('set local search_path = pg_catalog, pg_temp');
    await c.query(`refresh materialized view ${mv}`);
    await c.query('commit');
  } catch (e) {
    await c.query('rollback').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
  const cols = await adminSql<{ attname: string }>(
    `select attname from pg_attribute where attrelid = $1::regclass and attnum > 0 and not attisdropped order by attnum`,
    [mv],
  );
  return adminSql<Record<string, Str>>(`select ${cols.map((x) => `${q(x.attname)}::text as ${q(x.attname)}`).join(', ')} from ${mv}`);
}

const sortRows = <T extends Record<string, Str>>(rows: T[], key: string): T[] =>
  [...rows].sort((a, b) => String(a[key] ?? '￿').localeCompare(String(b[key] ?? '￿')));
const nrm = (v: Str, d = 6): Str => (v === null ? null : Number(v).toFixed(d));

function groupBy<T>(rows: T[], key: (r: T) => Str): Map<Str, T[]> {
  const m = new Map<Str, T[]>();
  for (const r of rows) m.set(key(r), [...(m.get(key(r)) ?? []), r]);
  return m;
}
const sum = (xs: (string | null)[]): number | null => {
  const v = xs.filter((x): x is string => x !== null);
  return v.length ? v.reduce((a, x) => a + Number(x), 0) : null;
};
const istDay = (iso: string): string => new Date(new Date(iso).getTime() + 5.5 * 3600_000).toISOString().slice(0, 10);
const weekStart = (d: string): string => {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() - ((t.getUTCDay() + 6) % 7));
  return t.toISOString().slice(0, 10);
};
const monthStart = (d: string): string => `${d.slice(0, 7)}-01`;

beforeAll(async () => {
  await adminSql(`create schema ${q(SCHEMA)}`);
  await adminSql(`create table ${q(SCHEMA)}.cities (${SYS}, name text)`);
  await adminSql(`create table ${q(SCHEMA)}.hubs (${SYS}, name text, code text, city uuid)`);
  await adminSql(
    `create table ${q(SCHEMA)}.orders (${SYS}, hub uuid, amount numeric(14,2), weight_secs numeric(14,2), status text, placed_on date, scheduled_at timestamptz, note text, tags text[], body text)`,
  );
  for (const c of CITIES)
    await adminSql(`insert into ${q(SCHEMA)}.cities (id, name, archived_at) values ('${c.id}', '${c.name}', ${c.archived ? 'now()' : 'null'})`);
  for (const h of HUBS)
    await adminSql(
      `insert into ${q(SCHEMA)}.hubs (id, name, code, city, archived_at) values ('${h.id}', '${h.name}', '${h.code}', ${lit(h.city)}, ${h.archived ? 'now()' : 'null'})`,
    );
  for (const o of ORDERS)
    await adminSql(
      `insert into ${q(SCHEMA)}.orders (hub, amount, weight_secs, status, placed_on, scheduled_at, created_at, created_by, note, archived_at) values (${lit(o.hub)}, ${lit(o.amount)}, ${lit(o.weight)}, ${lit(o.status)}, ${lit(o.placed)}, ${lit(o.sched)}, '${o.created}', ${o.status === 'held' ? 'null' : `'${U(77)}'`}, ${o.status === 'open' ? `'n'` : 'null'}, ${o.archived ? 'now()' : 'null'})`,
    );
});

afterAll(async () => {
  try {
    await adminSql(`drop schema if exists ${q(SCHEMA)} cascade`);
  } finally {
    await closeAdminSql();
  }
});

describe('[reports] goldens on Postgres: values', () => {
  test('table_count_by_hub', async () => {
    const got = sortRows(await build('table_count_by_hub'), 'hub');
    const want = [...groupBy(live, (o) => o.hub)].map(([hub, rs]) => ({ hub, orders: String(rs.length), __n: String(rs.length) }));
    expect(got).toEqual(sortRows(want, 'hub'));
  });

  test('table_sum_where_divide_by: filtered sum, / 3600, NULL sums coalesce to 0', async () => {
    const got = sortRows(await build('table_sum_where_divide_by'), 'status');
    const want = [...groupBy(live, (o) => o.status)].map(([status, rs]) => {
      const pick = rs.filter((o) => o.status !== null && ['open', 'held'].includes(o.status));
      return { status, hours: ((sum(pick.map((o) => o.weight)) ?? 0) / 3600).toFixed(6), __n: String(rs.length) };
    });
    expect(got.map((r) => ({ ...r, hours: nrm(r.hours) }))).toEqual(sortRows(want, 'status'));
  });

  test('table_avg_helpers: avg, sum and non-null count helpers', async () => {
    const got = sortRows(await build('table_avg_helpers'), 'status');
    const want = [...groupBy(live, (o) => o.status)].map(([status, rs]) => {
      const vals = rs.map((o) => o.amount).filter((x): x is string => x !== null);
      const s = sum(vals);
      return {
        status,
        avg_amount: s === null ? null : (s / vals.length).toFixed(6),
        avg_amount__s: s === null ? null : s.toFixed(2),
        avg_amount__n: String(vals.length),
        __n: String(rs.length),
      };
    });
    expect(got.map((r) => ({ ...r, avg_amount: nrm(r.avg_amount) }))).toEqual(sortRows(want, 'status'));
  });

  test('table_bucket_day_datetime: 18:29:59Z and 18:30:00Z fall on different IST days', async () => {
    const got = sortRows(await build('table_bucket_day_datetime'), 'day');
    const want = [...groupBy(live, (o) => (o.sched ? istDay(o.sched) : null))].map(([day, rs]) => ({
      day,
      orders: String(rs.length),
      __n: String(rs.length),
    }));
    expect(got).toEqual(sortRows(want, 'day'));
    expect(got.find((r) => r.day === '2026-03-10')?.orders).toBe('2'); // 18:29:59Z and 10:00Z
    expect(got.find((r) => r.day === '2026-03-11')?.orders).toBe('2'); // 18:30:00Z and 2026-03-11T00:00Z
  });

  test('table_bucket_week_date', async () => {
    const got = sortRows(await build('table_bucket_week_date'), 'week');
    const want = [...groupBy(live, (o) => (o.placed ? weekStart(o.placed) : null))].map(([week, rs]) => ({
      week,
      orders: String(rs.length),
      __n: String(rs.length),
    }));
    expect(got).toEqual(sortRows(want, 'week'));
  });

  test('table_bucket_month_date', async () => {
    const got = sortRows(await build('table_bucket_month_date'), 'month');
    const want = [...groupBy(live, (o) => (o.placed ? monthStart(o.placed) : null))].map(([month, rs]) => ({
      month,
      orders: String(rs.length),
      __n: String(rs.length),
    }));
    expect(got).toEqual(sortRows(want, 'month'));
  });

  test('table_bucket_month_created_at: IST month edge at 18:30Z', async () => {
    const got = sortRows(await build('table_bucket_month_created_at'), 'month');
    const want = [...groupBy(live, (o) => monthStart(istDay(o.created)))].map(([month, rs]) => ({
      month,
      orders: String(rs.length),
      __n: String(rs.length),
    }));
    expect(got).toEqual(sortRows(want, 'month'));
    expect(got.find((r) => r.month === '2026-09-01')?.orders).toBe('1');
    expect(got.find((r) => r.month === '2026-10-01')?.orders).toBe('3');
  });

  test('table_bucket_quarter_date and table_bucket_year_created_at: the first day of the IST quarter and year', async () => {
    const quarterStart = (d: string): string => `${d.slice(0, 5)}${String(Math.floor((Number(d.slice(5, 7)) - 1) / 3) * 3 + 1).padStart(2, '0')}-01`;
    const grouped = (key: string, of: (o: (typeof live)[number]) => string | null) =>
      sortRows([...groupBy(live, of)].map(([k, rs]) => ({ [key]: k, orders: String(rs.length), __n: String(rs.length) })), key);
    const quarters = sortRows(await build('table_bucket_quarter_date'), 'quarter');
    expect(quarters).toEqual(grouped('quarter', (o) => (o.placed ? quarterStart(o.placed) : null)));
    const years = sortRows(await build('table_bucket_year_created_at'), 'year');
    expect(years).toEqual(grouped('year', (o) => `${istDay(o.created).slice(0, 4)}-01-01`));
  });

  test('table_join_dimension: an archived target groups with NULL, orders still counted', async () => {
    const got = sortRows(await build('table_join_dimension'), 'hub_name');
    const name = (o: Order): Str => HUBS.find((h) => h.id === o.hub && !h.archived)?.name ?? null;
    const want = [...groupBy(live, name)].map(([hub_name, rs]) => ({
      hub_name,
      orders: String(rs.length),
      total: (sum(rs.map((o) => o.amount)) ?? 0).toFixed(2),
      __n: String(rs.length),
    }));
    expect(got).toEqual(sortRows(want, 'hub_name'));
    expect(got.find((r) => r.hub_name === null)?.orders).toBe('2'); // the null-hub order and the order linked to an archived hub
  });

  test('table_percent_ratio and table_percent_share', async () => {
    const pct = (rs: Order[]): string => ((100 * rs.filter((o) => o.status === 'open').length) / rs.length).toFixed(4);
    const ratio = sortRows(await build('table_percent_ratio'), 'hub');
    expect(
      ratio.map((r) => ({ ...r, open_pct: nrm(r.open_pct, 4) })),
    ).toEqual(
      sortRows(
        [...groupBy(live, (o) => o.hub)].map(([hub, rs]) => ({
          hub,
          all_orders: String(rs.length),
          open_orders: String(rs.filter((o) => o.status === 'open').length),
          open_pct: pct(rs),
          __n: String(rs.length),
        })),
        'hub',
      ),
    );
    const share = sortRows(await build('table_percent_share'), 'hub');
    expect(share.map((r) => ({ ...r, open_share: nrm(r.open_share, 4) }))).toEqual(
      sortRows(
        [...groupBy(live, (o) => o.hub)].map(([hub, rs]) => ({ hub, open_share: pct(rs), open_share__c: String(rs.filter((o) => o.status === 'open').length), __n: String(rs.length) })),
        'hub',
      ),
    );
  });

  test('table_count_no_dimensions: single row, constant key', async () => {
    const got = await build('table_count_no_dimensions');
    expect(got).toEqual([{ __k: '1', orders: String(live.length), __n: String(live.length) }]);
  });

  test('table_filter_on_join_column and table_two_hop_join', async () => {
    const f = await build('table_filter_on_join_column');
    expect(f).toEqual([{ hub_name: 'Blr Hub', orders: '2', __n: '2' }]);
    const two = await build('table_two_hop_join');
    const key = (r: Record<string, Str>): string => `${r.hub_name}|${r.city_name}`;
    expect(two.map((r) => `${key(r)}=${r.orders}`).sort()).toEqual(
      ['Blr Hub|Bengaluru=2', 'Del Hub|null=3', 'null|null=2'].sort(), // Del Hub's city is archived; null hub and archived hub merge
    );
  });

  test('table_min_max_date and table_distinct_hubs', async () => {
    const mm = sortRows(await build('table_min_max_date'), 'status');
    const want = [...groupBy(live, (o) => o.status)].map(([status, rs]) => {
      const d = rs.map((o) => o.placed).filter((x): x is string => x !== null).sort();
      return { status, first_placed: d[0] ?? null, last_placed: d.at(-1) ?? null, __n: String(rs.length) };
    });
    expect(mm).toEqual(sortRows(want, 'status'));
    const dh = sortRows(await build('table_distinct_hubs'), 'status');
    expect(dh).toEqual(
      sortRows(
        [...groupBy(live, (o) => o.status)].map(([status, rs]) => ({
          status,
          hubs: String(new Set(rs.map((o) => o.hub).filter(Boolean)).size),
          __n: String(rs.length),
        })),
        'status',
      ),
    );
  });
});

describe('[reports] goldens on Postgres: create + refresh under search_path pg_catalog, pg_temp', () => {
  const VALUE_TESTED = new Set([
    'table_count_by_hub',
    'table_sum_where_divide_by',
    'table_avg_helpers',
    'table_bucket_day_datetime',
    'table_bucket_week_date',
    'table_bucket_month_date',
    'table_bucket_month_created_at',
    'table_bucket_quarter_date',
    'table_bucket_year_created_at',
    'table_join_dimension',
    'table_percent_ratio',
    'table_percent_share',
    'table_count_no_dimensions',
    'table_filter_on_join_column',
    'table_two_hop_join',
    'table_min_max_date',
    'table_distinct_hubs',
  ]);
  const rest = GOLDEN_DEFS.map(([n]) => n).filter((n) => !VALUE_TESTED.has(n));

  test('the remaining goldens are the ones not value-checked above', () => {
    expect(rest.length).toBeGreaterThan(0);
  });

  test.each(rest)('%s', async (name) => {
    const rows = await build(name);
    expect(Array.isArray(rows)).toBe(true);
    if (name === 'table_system_dimensions') expect(rows).toHaveLength(live.length); // grouping by id: one row per live order
  });

  test('every golden in the list has a file that creates and refreshes (value-tested ones did so above)', () => {
    for (const n of VALUE_TESTED) expect(GOLDEN_DEFS.map(([g]) => g)).toContain(n);
  });
});

describe('[reports] k_min __ns / __blank on Postgres', () => {
  let n = 0;
  /** Builds the compiled SQL (against this test schema) as a matview and returns `key` -> {__ns, __blank} per group. */
  async function blankRows(def: ReturnType<typeof definition>, opts: { blankBelow: number; overridden?: string[] }, key: string): Promise<Record<string, { ns: string; blank: string }>> {
    const c = compile(def, reportMetas(), REPORT_WS, opts);
    const mv = `${q(SCHEMA)}.${q(`kmin_${++n}`)}`;
    await adminSql(`create materialized view ${mv} as ${c.selectSql.replaceAll('"data_acme"', q(SCHEMA))}`);
    const rows = await adminSql<{ k: string | null; ns: string; blank: string }>(`select ${q(key)}::text as k, "__ns"::text as ns, "__blank"::text as blank from ${mv}`);
    return Object.fromEntries(rows.map((r) => [String(r.k), { ns: r.ns, blank: r.blank }]));
  }
  const byStatus = definition({ dimensions: [{ key: 'status', label: 'status', ref: ref('orders', 'status') }] });
  const statusOpen = { column: colId('orders', 'status'), op: 'in', value: ['open'] } as never;

  test('__ns counts distinct live records per group; blank flips between k-1 and k', async () => {
    const lowK = await blankRows(byStatus, { blankBelow: 4 }, 'status');
    const highK = await blankRows(byStatus, { blankBelow: 5 }, 'status');
    expect(lowK.open).toEqual({ ns: '4', blank: 'false' });
    expect(highK.open).toEqual({ ns: '4', blank: 'true' });
    expect(lowK.held).toEqual({ ns: '1', blank: 'true' });
  });

  test('a measure where counts only the records it aggregates: a big group whose cell is one person blanks', async () => {
    const m: ReportMeasure = { key: 'avg_open', label: 'avg', fn: 'avg', ref: ref('orders', 'amount'), where: [statusOpen] } as never;
    const def = definition({ dimensions: [{ key: 'hub', label: 'hub', ref: ref('orders', 'hub') }], measures: [m] });
    const plain = await blankRows(def, { blankBelow: 2 }, 'hub');
    const guarded = await blankRows(def, { blankBelow: 2, overridden: ['avg_open'] }, 'hub');
    expect(plain[H1]!.blank).toBe('false'); // 2 orders, but only 1 is open
    expect(guarded[H1]).toEqual({ ns: '2', blank: 'true' });
  });

  test('NULL contributors do not count: 3 records, 2 amounts', async () => {
    const m: ReportMeasure = { key: 'avg_amount', label: 'avg', fn: 'avg', ref: ref('orders', 'amount') } as never;
    const def = definition({ dimensions: [{ key: 'hub', label: 'hub', ref: ref('orders', 'hub') }], measures: [m] });
    expect((await blankRows(def, { blankBelow: 3 }, 'hub'))[H2]).toEqual({ ns: '3', blank: 'false' });
    expect((await blankRows(def, { blankBelow: 3, overridden: ['avg_amount'] }, 'hub'))[H2]).toEqual({ ns: '3', blank: 'true' });
    expect((await blankRows(def, { blankBelow: 2, overridden: ['avg_amount'] }, 'hub'))[H2]!.blank).toBe('false');
  });
});
