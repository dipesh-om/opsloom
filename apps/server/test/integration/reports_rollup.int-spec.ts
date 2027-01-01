import { encodeFilters, ErrorEnvelopeSchema, ReportDiffResultSchema, ReportRowsResultSchema, type ReportRowsResult } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, grantPermissionRole, setColumnLevel, setGrant } from '../support/factories';
import { as } from '../support/http';
import { QUERY_RATE_LIMITS } from '../../src/modules/rows/query/rate-limits';
import { parseCsv } from '../support/csv-parse';
import { grantReport, reportFixture, type ReportFixture } from '../support/report-fixture';

// Rollups, drill-down, export and the diff report (CE-L4) on a built matview with decimal measures. The oracle is plain SQL
// over the same fact rows, so a total is compared as the database computes it (numeric text), not as a JS float.

const FACTS = `(values ('H1','A',0.10),('H1','A',0.20),('H1','B',0.30),('H2','A',10.05),('H2','A',10.05),('H2','B',0.10),(null,'A',1.25),(null,'B',2.50),('H3','A',null))`;
const BUILD = (facts: string) => `select hub::text as hub, grade::text as grade, count(*)::bigint as n, coalesce(sum(km), 0)::numeric as km_sum,
  avg(km)::numeric as km_avg, sum(km)::numeric as km_avg__s, count(km)::bigint as km_avg__n,
  (100 * (count(*) filter (where km > 0.15))::numeric / nullif(count(*), 0)) as share, (count(*) filter (where km > 0.15))::bigint as share__c,
  (100 * (coalesce(sum(km), 0))::numeric / nullif(count(*), 0)) as ratio, max(km)::numeric as km_max, count(distinct km)::bigint as km_dist,
  count(*)::bigint as __n from ${facts} group by hub, grade`;
const ORACLE = (facts: string, by: string, where = 'true') => `select ${by}, count(*)::text as n, coalesce(sum(km), 0)::text as km_sum, avg(km) as km_avg,
  (100 * (count(*) filter (where km > 0.15))::numeric / nullif(count(*), 0)) as share, (100 * (coalesce(sum(km), 0))::numeric / nullif(count(*), 0)) as ratio,
  max(km)::text as km_max from ${facts} where ${where} group by ${by}`;

const six = (v: unknown): string | null => (v === null || v === undefined ? null : Number(v).toFixed(6));

describe('[reports] rollups: group-by, drill-down, export, diff', () => {
  let t: TestApp;
  let fx: ReportFixture;
  let rep: string;
  let repB: string;
  const factsA = `(select * from ${FACTS} f(hub, grade, km)) q`;
  const factsB = `(select * from (values ('H1','A',0.10),('H1','A',0.25),('H2','A',10.05),('H2','A',10.05),('H2','B',0.10),('H4','A',3.00),(null,'A',1.25),(null,'B',2.50),('H3','A',null)) f(hub, grade, km)) q`;
  const rows = (q: Record<string, string>, user: 'alice' | 'carol' = 'alice', id = rep) => as(user).get(`/v1/reports/${id}/rows`).query(q);
  const rollup = async (q: Record<string, string>): Promise<ReportRowsResult> => {
    const r = await rows(q);
    expect(r.status).toBe(200);
    return ReportRowsResultSchema.parse(r.body);
  };
  const definition = (col: (k: string) => string, tableId: string) => ({
    version: 1,
    source: { kind: 'table', tableId },
    joins: [],
    filters: [],
    dimensions: [
      { key: 'hub', label: 'Hub', ref: col('hub') },
      { key: 'grade', label: 'Grade', ref: col('grade') },
    ],
    measures: [
      { key: 'n', label: 'N', fn: 'count' },
      { key: 'km_sum', label: 'Km', fn: 'sum', ref: col('km') },
      { key: 'km_avg', label: 'Avg', fn: 'avg', ref: col('km') },
      { key: 'share', label: 'Share', fn: 'percent', where: [{ column: col('km'), op: 'gt', value: 0.15 }] },
      { key: 'ratio', label: 'Ratio', fn: 'percent', numerator: 'km_sum', denominator: 'n' },
      { key: 'km_max', label: 'Max', fn: 'max', ref: col('km') },
      { key: 'km_dist', label: 'Distinct', fn: 'distinct', ref: col('km') },
    ],
  });

  beforeAll(async () => {
    t = await createTestApp();
    fx = await reportFixture('alice', { carol: 'member' });
    await grantPermissionRole(fx.ws, 'carol', 'viewer', []);
    rep = await fx.makeReport('rollup_a', { select: BUILD(factsA), definition });
    repB = await fx.makeReport('rollup_b', { select: BUILD(factsB), definition });
    await grantReport(fx.ws, rep, 'viewer', ['view', 'export']);
    await grantReport(fx.ws, repB, 'viewer', ['view']);
  });
  beforeEach(async () => {
    await adminSql(`delete from public.rate_buckets where bucket_key like 'route:report-diff:%' or bucket_key like 'route:query-export:%'`); // the 429 itself is covered below
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('a rollup by one dimension equals the SQL over the fact rows, with exact decimals and a NULL group', async () => {
    const p = await rollup({ groupBy: 'hub', sort: 'hub:asc' });
    expect(p.rollup).toEqual({ groupBy: ['hub'] });
    expect(p.columns.filter((c) => c.kind === 'dimension').map((c) => c.key)).toEqual(['hub']);
    const oracle = await adminSql<Record<string, string | null>>(`${ORACLE(factsA, 'hub')} order by hub nulls last`);
    expect(p.rows.map((r) => r.hub)).toEqual(['H1', 'H2', 'H3', null]);
    expect(p.total).toBe(4);
    oracle.forEach((o, i) => {
      const r = p.rows[i]!;
      expect(r.n).toBe(o.n);
      expect(r.km_sum).toBe(o.km_sum); // exact: 0.60 not 0.6000000000000001
      expect(r.km_max).toBe(o.km_max);
      expect(six(r.km_avg)).toBe(six(o.km_avg));
      expect(six(r.share)).toBe(six(o.share));
      expect(six(r.ratio)).toBe(six(o.ratio));
    });
    expect(p.rows[0]!.km_sum).toBe('0.60');
    expect(p.rows[0]!.km_dist).toBeNull(); // distinct is not additive
    expect(p.columns.find((c) => c.key === 'km_dist')!.rollupable).toBe(false);
    expect(p.columns.find((c) => c.key === 'km_sum')!.rollupable).toBe(true);
  });

  test('grouping by every dimension is the built report; the grand picture adds up', async () => {
    const full = await rollup({ groupBy: 'hub,grade', sort: 'hub:asc,grade:asc' });
    const plain = ReportRowsResultSchema.parse((await rows({ sort: 'hub:asc,grade:asc' })).body);
    expect(full.rows.map((r) => [r.hub, r.grade, r.n])).toEqual(plain.rows.map((r) => [r.hub, r.grade, String(r.n)]));
    expect(full.rows.map((r) => Number(r.km_sum))).toEqual(plain.rows.map((r) => Number(r.km_sum)));
    const [tot] = await adminSql<{ s: string }>(`select sum(km)::text as s from ${factsA}`);
    const sum = (await rollup({ groupBy: 'grade' })).rows.reduce((a, r) => a + Number(r.km_sum), 0);
    expect(sum.toFixed(2)).toBe(Number(tot!.s).toFixed(2));
  });

  test('drill-down rows sum to the cell, for every group, including the NULL group', async () => {
    const p = await rollup({ groupBy: 'hub' });
    expect(p.drills).toHaveLength(p.rows.length);
    for (let i = 0; i < p.rows.length; i++) {
      const d = ReportRowsResultSchema.parse((await rows({ cell: p.drills![i]! })).body);
      expect(d.rollup ?? null).toBeNull();
      expect(d.rows.every((r) => r.hub === p.rows[i]!.hub)).toBe(true);
      const cents = d.rows.reduce((a, r) => a + Math.round(Number(r.km_sum) * 100), 0);
      expect(cents).toBe(Math.round(Number(p.rows[i]!.km_sum) * 100));
      expect(d.rows.reduce((a, r) => a + Number(r.n), 0)).toBe(Number(p.rows[i]!.n));
    }
    const nullCell = ReportRowsResultSchema.parse((await rows({ cell: p.drills![p.rows.findIndex((r) => r.hub === null)]! })).body);
    expect(nullCell.rows.map((r) => r.hub)).toEqual([null, null]);
  });

  test('filters apply before the grouping; sort by a measure and by a grouped dimension; paging is exact', async () => {
    const f = encodeFilters([{ column: 'grade', op: 'eq', value: 'A' }]);
    const p = await rollup({ groupBy: 'hub', filters: f, sort: 'hub:asc' });
    const oracle = await adminSql<Record<string, string | null>>(`${ORACLE(factsA, 'hub', `grade = 'A'`)} order by hub nulls last`);
    expect(p.rows.map((r) => [r.hub, r.km_sum])).toEqual(oracle.map((o) => [o.hub, o.km_sum]));
    const seen: unknown[] = [];
    let after: string | undefined;
    for (let i = 0; i < 6; i++) {
      const pg = await rollup({ groupBy: 'hub,grade', sort: 'km_sum:desc', limit: '2', ...(after ? { after } : {}) });
      seen.push(...pg.rows.map((r) => `${r.hub}/${r.grade}`));
      after = pg.nextCursor ?? undefined;
      if (!after) break;
    }
    expect(seen).toHaveLength(7);
    expect(new Set(seen).size).toBe(7);
    expect(ErrorEnvelopeSchema.parse((await rows({ groupBy: 'hub', sort: 'grade:asc' })).body).code).toBe('unknown_column'); // grade is not grouped
  });

  test('an empty groupBy is the total of the report, and its drill-down is every row', async () => {
    const p = await rollup({ groupBy: '' });
    const [o] = await adminSql<Record<string, string>>(`select count(*)::text as n, coalesce(sum(km), 0)::text as km_sum, max(km)::text as km_max from ${factsA}`);
    expect(p.rows).toHaveLength(1);
    expect([p.rows[0]!.n, p.rows[0]!.km_sum, p.rows[0]!.km_max]).toEqual([o!.n, o!.km_sum, o!.km_max]);
    expect(p.rollup).toEqual({ groupBy: [] });
    const d = ReportRowsResultSchema.parse((await rows({ cell: p.drills![0]! })).body);
    expect(d.total).toBe(7); // seven built rows: (H1,A) (H1,B) (H2,A) (H2,B) (H3,A) (null,A) (null,B)
  });

  test('a state_time report rolls up hours by state through the same path', async () => {
    const st = await fx.makeReport('rollup_state', {
      select: `select s::text as state, d::date as day, h::numeric as hours, count(*)::bigint as __n
        from (values ('Idle','2026-10-01'::date,1.5),('Idle','2026-10-02'::date,0.25),('Running','2026-10-01'::date,2.0)) v(s, d, h) group by s, d, h`,
      unique: 'state, day',
      definition: (col, tableId) => ({
        version: 1,
        source: { kind: 'state_time', tableId, statusColumnId: col('hub'), windowDays: 30 },
        joins: [],
        filters: [],
        dimensions: [
          { key: 'state', label: 'State', ref: 'state.key' },
          { key: 'day', label: 'Day', ref: 'state.day' },
        ],
        measures: [{ key: 'hours', label: 'Hours', fn: 'sum', ref: 'state.seconds', divideBy: 3600 }],
      }),
    });
    const r = ReportRowsResultSchema.parse((await rows({ groupBy: 'state', sort: 'state:asc' }, 'alice', st)).body);
    expect(r.rows.map((x) => [x.state, x.hours])).toEqual([['Idle', '1.75'], ['Running', '2.0']]);
    expect(r.columns.find((c) => c.key === 'hours')!.unit).toBe('hours');
  });

  test('bad groupBy, bad cell and cell with groupBy are refused', async () => {
    const code = async (q: Record<string, string>) => ErrorEnvelopeSchema.parse((await rows(q)).body).code;
    expect(await code({ groupBy: 'km_sum' })).toBe('invalid_filter');
    expect(await code({ groupBy: 'nope' })).toBe('unknown_column');
    expect(await code({ groupBy: 'hub,hub' })).toBe('invalid_filter');
    expect(await code({ groupBy: 'hub,grade,hub,grade' })).toBe('invalid_filter');
    expect(await code({ cell: '!!' })).toBe('invalid_filter');
    expect(await code({ cell: Buffer.from(JSON.stringify({ km_sum: '1' })).toString('base64url') })).toBe('invalid_filter');
    expect(await code({ groupBy: 'hub', cell: Buffer.from(JSON.stringify({ hub: 'H1' })).toString('base64url') })).toBe('invalid_filter');
  });

  test('CSV of a rollup writes exact decimals in the page order and is audited with counts', async () => {
    const p = await rollup({ groupBy: 'hub', sort: 'hub:asc' });
    const r = await as('alice')
      .get(`/v1/reports/${rep}/export`)
      .query({ groupBy: 'hub', sort: 'hub:asc' })
      .buffer(true)
      .parse((res, cb) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => (data += c));
        res.on('end', () => cb(null, data));
      });
    expect(r.status).toBe(200);
    const csv = parseCsv(r.text ?? (r.body as string));
    expect(csv[0]).toEqual(['Hub', 'N', 'Km', 'Avg', 'Share', 'Ratio', 'Max', 'Distinct']);
    expect(csv.slice(1).map((x) => [x[0], x[2]])).toEqual(p.rows.map((x) => [(x.hub as string | null) ?? '', x.km_sum as string]));
    expect(csv[1]![2]).toBe('0.60');
    const a = await adminSql<{ data: Record<string, unknown> }>(`select data from public.audit_log where workspace_id = $1 and action = 'export.report' and target_id = $2 order by created_at desc limit 1`, [fx.ws, rep]);
    expect(a[0]!.data).toMatchObject({ rows: 4, groupBy: 1 });
    expect(JSON.stringify(a[0]!.data)).not.toContain('H1');
  });

  test('access holds in every aggregate: hidden column, row scope, no grant, export grant', async () => {
    await adminSql(`delete from public.report_access where report_id = $1 and role_key = 'viewer'`, [rep]);
    expect((await rows({ groupBy: 'hub' }, 'carol')).status).toBe(404); // no grant
    await grantReport(fx.ws, rep, 'viewer', ['view']);
    expect((await rows({ groupBy: 'hub' }, 'carol')).status).toBe(200);
    const denied = await as('carol').get(`/v1/reports/${rep}/export`).query({ groupBy: 'hub' }); // view only, no export_data
    expect(denied.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(denied.body).code).toBe('forbidden');
    await setColumnLevel(fx.ws, fx.tripsId, 'hub', 'member', 'hidden');
    try {
      expect(ErrorEnvelopeSchema.parse((await rows({ groupBy: 'grade' }, 'carol')).body).code).toBe('hidden_column'); // even a rollup that drops the column
      expect(ErrorEnvelopeSchema.parse((await rows({ cell: Buffer.from(JSON.stringify({ grade: 'A' })).toString('base64url') }, 'carol')).body).code).toBe('hidden_column');
    } finally {
      await setColumnLevel(fx.ws, fx.tripsId, 'hub', 'member', 'edit');
    }
    await setGrant(fx.ws, fx.tripsId, 'member', ['view'], { view: { '==': [{ var: 'row.hub' }, 'H1'] } });
    try {
      expect(ErrorEnvelopeSchema.parse((await rows({ groupBy: 'hub' }, 'carol')).body).code).toBe('report_scope_unsupported');
    } finally {
      await setGrant(fx.ws, fx.tripsId, 'member', ['view', 'create', 'edit', 'delete']);
    }
    await grantReport(fx.ws, rep, 'viewer', ['view', 'export']);
  });

  test('diff: only-in-A, only-in-B, changed with exact deltas, counts and paging', async () => {
    const raw = await as('alice').get(`/v1/reports/${rep}/diff`).query({ against: repB, keys: 'hub', measures: 'n,km_sum' });
    if (raw.status !== 200) throw new Error(JSON.stringify(raw.body));
    const d = ReportDiffResultSchema.parse((await as('alice').get(`/v1/reports/${rep}/diff`).query({ against: repB, keys: 'hub', measures: 'n,km_sum' })).body);
    expect(d.keys).toEqual(['hub']);
    expect(d.counts).toEqual({ onlyA: 0, onlyB: 1, changed: 1, same: 3 });
    const byHub = Object.fromEntries(d.rows.map((r) => [r.keys.hub, r]));
    expect(Object.keys(byHub).sort()).toEqual(['H1', 'H4']);
    expect(byHub.H1).toMatchObject({ status: 'changed', measures: { km_sum: { a: '0.60', b: '0.35', delta: '-0.25' }, n: { a: '3', b: '2', delta: '-1' } } });
    expect(byHub.H4).toMatchObject({ status: 'only_b', measures: { km_sum: { a: null, b: '3.00', delta: null } } });
    const all = ReportDiffResultSchema.parse((await as('alice').get(`/v1/reports/${rep}/diff`).query({ against: repB, keys: 'hub', show: 'all', limit: '2' })).body);
    expect(all.rows).toHaveLength(2);
    expect(all.nextCursor).not.toBeNull();
    const rest = ReportDiffResultSchema.parse((await as('alice').get(`/v1/reports/${rep}/diff`).query({ against: repB, keys: 'hub', show: 'all', limit: '2', after: all.nextCursor! })).body);
    expect(rest.rows.map((r) => r.keys.hub)).not.toContain(all.rows[0]!.keys.hub);
    const swapped = ReportDiffResultSchema.parse((await as('alice').get(`/v1/reports/${repB}/diff`).query({ against: rep, keys: 'hub', show: 'only_a' })).body);
    expect(swapped.rows.map((r) => r.keys.hub)).toEqual(['H4']);
  });

  test('diff is refused for: itself, a non-shared key, a distinct measure, a reader without both reports, a hidden column', async () => {
    const code = async (id: string, q: Record<string, string>, user: 'alice' | 'carol' = 'alice') => ErrorEnvelopeSchema.parse((await as(user).get(`/v1/reports/${id}/diff`).query(q)).body).code;
    expect(await code(rep, { against: rep, keys: 'hub' })).toBe('invalid_filter');
    expect(await code(rep, { against: repB, keys: 'km_sum' })).toBe('invalid_filter');
    expect(await code(rep, { against: repB, keys: 'hub', measures: 'km_dist' })).toBe('invalid_filter');
    expect(await code(rep, { against: repB, keys: 'hub', measures: 'nope' })).toBe('invalid_filter');
    expect(await code(rep, { against: repB, keys: 'hub', after: '!!' })).toBe('invalid_cursor');
    expect(await code(rep, { against: repB, keys: 'hub', after: Buffer.from('{"o":1,"s":"x"}').toString('base64url') })).toBe('invalid_cursor');
    expect((await as('carol').get(`/v1/reports/${rep}/diff`).query({ against: repB, keys: 'hub' })).status).toBe(200); // viewer on both
    await adminSql(`delete from public.report_access where report_id = $1 and role_key = 'viewer'`, [repB]);
    try {
      expect((await as('carol').get(`/v1/reports/${rep}/diff`).query({ against: repB, keys: 'hub' })).status).toBe(404);
    } finally {
      await grantReport(fx.ws, repB, 'viewer', ['view']);
    }
    await setColumnLevel(fx.ws, fx.tripsId, 'hub', 'member', 'hidden');
    try {
      expect(await code(rep, { against: repB, keys: 'grade' }, 'carol')).toBe('hidden_column');
    } finally {
      await setColumnLevel(fx.ws, fx.tripsId, 'hub', 'member', 'edit');
    }
  });

  test('diff: a cursor is bound to against and measures; a report of another workspace is 404', async () => {
    const q = { against: repB, keys: 'hub', show: 'all', limit: '2', measures: 'n' };
    const first = ReportDiffResultSchema.parse((await as('alice').get(`/v1/reports/${rep}/diff`).query(q)).body);
    expect(first.nextCursor).not.toBeNull();
    const reuse = (extra: Record<string, string>) => as('alice').get(`/v1/reports/${rep}/diff`).query({ ...q, ...extra, after: first.nextCursor! });
    expect((await reuse({})).status).toBe(200);
    expect(ErrorEnvelopeSchema.parse((await reuse({ measures: 'km_sum' })).body).code).toBe('invalid_cursor');
    const other = await reportFixture('alice', {});
    const foreign = await other.makeReport('rollup_foreign', { select: BUILD(factsA), definition });
    expect((await as('alice').get(`/v1/reports/${rep}/diff`).query({ against: foreign, keys: 'hub' })).status).toBe(404);
  });

  test('a drill-down cell of the wrong type for its dimension is 422 invalid_filter', async () => {
    const r = await rows({ cell: Buffer.from(JSON.stringify({ hub: true })).toString('base64url') });
    expect(r.status).toBe(422);
    expect(ErrorEnvelopeSchema.parse(r.body).code).toBe('invalid_filter');
  });

  test('diff is rate limited per caller like the export', async () => {
    const burst = 14;
    expect(QUERY_RATE_LIMITS.export.capacity).toBeLessThan(burst);
    const hits = await Promise.all(Array.from({ length: burst }, () => as('alice').get(`/v1/reports/${rep}/diff`).query({ against: repB, keys: 'hub' })));
    const limited = hits.filter((h) => h.status === 429);
    expect(limited.length).toBeGreaterThan(0);
    expect(ErrorEnvelopeSchema.parse(limited[0]!.body).code).toBe('rate_limited');
    const [{ n }] = await adminSql<{ n: string }>(`select count(*)::text as n from public.rate_buckets where bucket_key like 'route:report-diff:%'`);
    expect(Number(n)).toBeGreaterThan(0); // the key format the cleanup below (and the beforeEach) relies on
    await adminSql(`delete from public.rate_buckets where bucket_key like 'route:report-diff:%'`);
  });

  test('a rollup of more groups than the cap is refused in the same statement as the page (rows and export), an empty page included', async () => {
    const many = await fx.makeReport('rollup_many', {
      select: `select g::text as hub, 'A'::text as grade, 1::bigint as n, 1::numeric as km_sum, 1::numeric as km_avg, 1::numeric as km_avg__s, 1::bigint as km_avg__n,
        1::numeric as share, 1::bigint as share__c, 1::numeric as ratio, 1::numeric as km_max, 1::bigint as km_dist, 1::bigint as __n from generate_series(1, 10001) g`,
      definition,
    });
    const body = async (res: Promise<{ body: unknown }> | { body: unknown }) => ErrorEnvelopeSchema.parse((await res).body);
    const e = await body(as('alice').get(`/v1/reports/${many}/rows`).query({ groupBy: 'hub' }));
    expect([e.code, (e.details as { reason: string }).reason]).toEqual(['invalid_filter', 'rollup_too_many_groups']);
    const exp = await body(as('alice').get(`/v1/reports/${many}/export`).query({ groupBy: 'hub' }));
    expect((exp.details as { reason: string }).reason).toBe('rollup_too_many_groups');
    const none = await as('alice').get(`/v1/reports/${many}/rows`).query({ groupBy: 'hub', filters: encodeFilters([{ column: 'hub', op: 'eq', value: 'none' }]) });
    expect(none.status).toBe(200); // filters apply before grouping: no group at all is an empty page, not an error
    expect(ReportRowsResultSchema.parse(none.body)).toMatchObject({ rows: [], total: 0 });
  });

  describe('a rollup aggregates the view once per request', () => {
    // every row the report's view hands out calls a counting function (reads are read-only, so no sequence: the server's own
    // per-function call statistics do the counting), so the delta is the number of built rows scanned
    const calls = async (): Promise<number> => {
      await new Promise((r) => setTimeout(r, 1500)); // other backends flush their statistics about once a second
      return Number((await adminSql<{ n: string }>(`select coalesce(sum(calls), 0)::text as n from pg_stat_user_functions where funcname = 'zz_scan_tick'`))[0]!.n);
    };
    const ticks = async (run: () => Promise<unknown>): Promise<number> => {
      const before = await calls();
      await run();
      return (await calls()) - before;
    };
    let counted: string;
    let builtRows: number;
    beforeAll(async () => {
      await adminSql(`alter system set track_functions = 'all'`);
      await adminSql(`select pg_reload_conf()`);
      await adminSql(`create or replace function public.zz_scan_tick() returns boolean language plpgsql volatile as $$ begin return true; end $$`);
      await adminSql(`grant execute on function public.zz_scan_tick() to wb_app`);
      counted = await fx.makeReport('rollup_counted', { select: BUILD(factsA), definition });
      const s = `"${fx.schema}"`;
      await adminSql(`create or replace view ${s}."r_rollup_counted__v" as select * from ${s}."r_rollup_counted" where (select private.is_member('${fx.ws}'::uuid)) and public.zz_scan_tick()`);
      builtRows = Number((await adminSql<{ n: string }>(`select count(*)::text as n from ${s}."r_rollup_counted"`))[0]!.n);
      await as('alice').get(`/v1/reports/${counted}/rows`).query({ groupBy: 'hub' }); // warm the connections so the setting applies to them
    });
    afterAll(async () => {
      await adminSql(`drop function if exists public.zz_scan_tick()`).catch(() => undefined);
      await adminSql(`alter system reset track_functions`).catch(() => undefined);
      await adminSql(`select pg_reload_conf()`).catch(() => undefined);
    });

    test('rows: one scan of the built rows for the page and its group count together', async () => {
      expect(builtRows).toBeGreaterThan(0);
      expect(await ticks(async () => expect((await as('alice').get(`/v1/reports/${counted}/rows`).query({ groupBy: 'hub' })).status).toBe(200))).toBe(builtRows);
    });
    test('export: one scan for a rollup that fits one batch', async () => {
      expect(await ticks(async () => expect((await as('alice').get(`/v1/reports/${counted}/export`).query({ groupBy: 'hub' })).status).toBe(200))).toBe(builtRows);
    });
  });

  test('an export of a rollup across the batch boundary: every group once, in order, a cursor resumes it, and the total adds up', async () => {
    const GROUPS = 1200; // more than two export batches of 500
    const big = await fx.makeReport('rollup_big', {
      select: `select ('G' || lpad(g::text, 5, '0'))::text as hub, 'A'::text as grade, 2::bigint as n, g::numeric as km_sum, g::numeric as km_avg, g::numeric as km_avg__s, 1::bigint as km_avg__n,
        1::numeric as share, 1::bigint as share__c, 1::numeric as ratio, g::numeric as km_max, 1::bigint as km_dist, 2::bigint as __n from generate_series(1, ${GROUPS}) g`,
      definition,
    });
    const get = (q: Record<string, string>, path = 'rows') => as('alice').get(`/v1/reports/${big}/${path}`).query(q);
    const csv = await get({ groupBy: 'hub' }, 'export')
      .buffer(true)
      .parse((res, cb) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => (data += c));
        res.on('end', () => cb(null, data));
      });
    expect(csv.status).toBe(200);
    const lines = parseCsv(csv.text ?? (csv.body as string)).slice(1);
    const expected = Array.from({ length: GROUPS }, (_v, i) => `G${String(i + 1).padStart(5, '0')}`);
    expect(lines.map((l) => l[0])).toEqual(expected); // none missing, none twice, stable order across batches
    // paging by cursor resumes where the page ended
    const seen: string[] = [];
    let after: string | undefined;
    do {
      const page = ReportRowsResultSchema.parse((await get({ groupBy: 'hub', limit: '500', ...(after ? { after } : {}) })).body);
      seen.push(...page.rows.map((r) => r.hub as string));
      after = page.nextCursor ?? undefined;
    } while (after);
    expect(seen).toEqual(expected);
    // the total of the report is one row that adds every group
    const total = ReportRowsResultSchema.parse((await get({ groupBy: '' })).body);
    expect(total.rows).toHaveLength(1);
    expect(total.rows[0]).toMatchObject({ n: String(GROUPS * 2), km_sum: String((GROUPS * (GROUPS + 1)) / 2) });
    // a sort by a measure orders by the number, not by its text (the outer ORDER BY of a guarded page)
    const byKm = ReportRowsResultSchema.parse((await get({ groupBy: 'hub', sort: 'km_sum:desc', limit: '3' })).body);
    expect(byKm.rows.map((r) => r.hub)).toEqual(['G01200', 'G01199', 'G01198']);
  });
});
