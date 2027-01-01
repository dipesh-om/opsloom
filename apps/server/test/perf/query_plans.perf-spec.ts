import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { encodeCursor, type AccessLevel, type FacetQuery, type ListRowsQuery, type TableMeta } from '@wb/types';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { Pool } from 'pg';
import { compileFacetSql, compileListSql, type CompiledSql } from '../../src/modules/rows/query/compile';
import { TableCatalog } from '../../src/modules/tables/table-catalog';

// [query] 1M-row plan assertions (track B Task 15). The statements are the ones QueryService.list/facets execute
// (compile.ts), run as `wb_app` with alice's claims under the 1500 ms statement timeout, exactly like
// scripts/perf-explain.mjs. Run: WB_PERF=1 npm -w @wb/server run test:perf (after `node scripts/seed-1m.mjs --out
// .test-results/seed-1m.json`).
//
// FINDING RLS-LEAKPROOF (for A / K): the data tables carry the `tenant_wall` policy (`(select private.is_member(ws))`).
// PostgreSQL only lets a user qual become an index condition, or run before that policy, when its operator is
// LEAKPROOF. `numeric_*` comparisons (number and currency filters, keyset on a number sort), `texticlike` (search,
// contains, starts, ends), `arrayoverlap`/`arraycontains` (multi_select) are not, so under `wb_app` they are plain
// filters over an ordered scan or a Seq Scan (EXPLAIN with row level security disabled shows the expected Bitmap Index
// Scans). date, uuid, bigint, timestamptz, boolean and text `=`/`<` are leakproof and are served by their indexes.
// Cases hit by it carry `blocked: 'RLS-LEAKPROOF'`.
//
// Environment: the whole suite is skipped unless WB_PERF=1 and the seed file exists. WB_PERF_STRICT=1 runs the
// `blocked` cases as ordinary tests (they are red while their finding stands) instead of `test.failing`.
//
// Indexed cases fail on a Seq Scan of the data table. Times are reported and asserted only against 3x the target
// (page 300 ms, facet 500 ms) so other hardware does not flake. Cases that are unindexed by design are LISTED with their
// measured plan and asserted only against the statement timeout (the run itself errors on 57014).

const ROOT = resolve(__dirname, '../../../..');
const SEED_FILE = resolve(ROOT, '.test-results/seed-1m.json');
const enabled = process.env.WB_PERF === '1' && existsSync(SEED_FILE);
const suite = enabled ? describe : describe.skip;

const PAGE_MS = 300;
const FACET_MS = 500;
const CEILING = 3;
const STATEMENT_TIMEOUT_MS = 1500;
const RUNS = 3;

interface Seed {
  tableId: string;
  columns: Record<string, string>;
  sample: { customerId: string; userId: string };
}

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Index Cond'?: string;
  Filter?: string;
  'Parallel Aware'?: boolean;
  Plans?: PlanNode[];
}

interface Measured {
  name: string;
  kind: 'page' | 'facet';
  indexed: boolean;
  nodes: string[];
  indexes: string[];
  seqScans: string[];
  ms: number;
  targetMs: number;
  note: string;
  error?: string;
  sql?: string;
  parameters?: unknown[];
  /** The estimated plan (no ANALYZE), kept when the statement timed out. */
  plan?: unknown;
}
const results: Measured[] = [];

const walk = (n: PlanNode, visit: (n: PlanNode) => void): void => {
  visit(n);
  for (const c of n.Plans ?? []) walk(c, visit);
};

type Case = {
  name: string;
  /** Served by an index by design: no Seq Scan on the data table and inside 3x the target. */
  indexed: boolean;
  note?: string;
  /**
   * A known defect that keeps an indexed case from meeting its assertions (finding id, see the header). The case still
   * runs with its full assertions but is registered with `test.failing`: the suite is green while the defect stands and
   * goes red the day it is fixed, so the marker is removed then. `WB_PERF_STRICT=1` runs it as an ordinary test.
   */
  blocked?: string;
  /**
   * Deterministic plan assertion for a blocked case whose time is hardware-dependent: these column keys must appear in an
   * `Index Cond` of a scan of the data table (not only in a `Filter`). Replaces the time ceiling for the case.
   */
  indexCondOn?: string[];
} & ({ kind: 'page'; q: () => ListRowsQuery; columns?: () => Record<string, AccessLevel> } | { kind: 'facet'; column: string; q: () => FacetQuery });

suite('[query] 1M-row plans', () => {
  let seed: Seed;
  let meta: TableMeta;
  let pool: Pool;
  let rel: string; // bare physical table name (t_<hex>)
  const cur: Record<string, string> = {}; // keyset cursors read from the table itself
  let sampleName = '';

  const explain = async (c: CompiledSql): Promise<{ plan: { Plan: PlanNode; 'Execution Time': number }; ms: number }> => {
    const client = await pool.connect();
    try {
      let last: { Plan: PlanNode; 'Execution Time': number } | undefined;
      const times: number[] = [];
      for (let i = 0; i < RUNS + 1; i++) {
        await client.query('begin');
        try {
          await client.query('set local role wb_app');
          await client.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: seed.sample.userId, role: 'authenticated' })]);
          await client.query(`set local statement_timeout = '${STATEMENT_TIMEOUT_MS}ms'`);
          const r = await client.query(`explain (analyze, buffers, format json) ${c.sql}`, c.parameters);
          const plan = r.rows[0]['QUERY PLAN'] as [{ Plan: PlanNode; 'Execution Time': number }];
          last = plan[0];
          if (i > 0) times.push(plan[0]['Execution Time']); // the first run warms the cache
        } finally {
          await client.query('rollback');
        }
      }
      times.sort((a, b) => a - b);
      return { plan: last!, ms: times[Math.floor(times.length / 2)]! };
    } finally {
      client.release();
    }
  };

  /** EXPLAIN without ANALYZE: what the planner chose for a statement that did not finish in time. */
  const estimate = async (c: CompiledSql): Promise<PlanNode> => {
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query('set local role wb_app');
      await client.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: seed.sample.userId, role: 'authenticated' })]);
      const r = await client.query(`explain (format json) ${c.sql}`, c.parameters);
      return (r.rows[0]['QUERY PLAN'] as [{ Plan: PlanNode }])[0].Plan;
    } finally {
      await client.query('rollback');
      client.release();
    }
  };

  const one = async (sql: string, params: unknown[] = []): Promise<Record<string, string>> => (await pool.query(sql, params)).rows[0]!;

  beforeAll(async () => {
    seed = JSON.parse(readFileSync(SEED_FILE, 'utf8')) as Seed;
    const url = process.env.DATABASE_URL_ADMIN ?? process.env.DATABASE_URL_DIRECT;
    if (!url) throw new Error('WB_PERF needs DATABASE_URL_ADMIN (or DATABASE_URL_DIRECT)');
    pool = new Pool({ connectionString: url, max: 2 });
    const { workspace_id } = await one('select workspace_id from public.data_tables where id = $1', [seed.tableId]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const kysely = new Kysely<any>({ dialect: new PostgresDialect({ pool }) });
    meta = await kysely.transaction().execute(async (tx) => {
      // the catalog reads as wb_app: alice's claims make the table visible to RLS
      await sql`select set_config('request.jwt.claims', ${JSON.stringify({ sub: seed.sample.userId, role: 'authenticated' })}, true)`.execute(tx);
      return new TableCatalog().load(tx, seed.tableId, { workspaceId: workspace_id! });
    });
    rel = meta.physicalName;
    const t = `"${meta.schema}"."${meta.physicalName}"`;
    const phys = (k: string) => meta.columnsByKey.get(k)!.physicalName;
    const { n } = await one(`select count(*)::text as n from ${t}`);
    if (Number(n) < 900_000) throw new Error(`perf table has ${n} rows; seed 1,000,000`);
    // cursors: row 5000 in each sort direction, and the last non-null row (the boundary page runs the null segment)
    const at = async (col: string, dir: 'asc' | 'desc', offset: number, type: 'num' | 'text') => {
      const r = await one(`select ${type === 'num' ? `"${phys(col)}"::text` : `to_char("${phys(col)}", 'YYYY-MM-DD')`} as v, id from ${t} where archived_at is null order by "${phys(col)}" ${dir}, id ${dir} offset ${offset} limit 1`);
      return encodeCursor({ value: type === 'num' ? Number(r.v) : r.v!, id: r.id!, sort: { column: col, dir } });
    };
    cur.amountAsc5000 = await at('amount', 'asc', 4999, 'num');
    cur.amountDesc5000 = await at('amount', 'desc', 4999, 'num');
    cur.dueDesc5000 = await at('due', 'desc', 4999, 'text');
    cur.amountAscLast = await at('amount', 'asc', Number(n) - 1, 'num');
    const anyId = (await one(`select id from ${t} where archived_at is null limit 1`)).id!;
    cur.amountAscNullTail = encodeCursor({ value: null, id: anyId, sort: { column: 'amount', dir: 'asc' } });
    cur.amountDescNullTail = encodeCursor({ value: null, id: anyId, sort: { column: 'amount', dir: 'desc' } });
    sampleName = (await one(`select "${phys('name')}" as v from ${t} where row_no = 1234`)).v!;
  });

  afterAll(async () => {
    await pool?.end();
    if (!results.length) return;
    mkdirSync(resolve(ROOT, '.test-results'), { recursive: true });
    writeFileSync(resolve(ROOT, '.test-results/query-plans.json'), JSON.stringify(results, null, 2));
    const rows = results.map((r) => `${r.indexed ? 'indexed ' : 'by-design'} | ${r.kind.padEnd(5)} | ${r.ms.toFixed(1).padStart(8)} ms (target ${r.targetMs}) | ${r.name} | ${r.error ? 'TIMEOUT (statement_timeout)' : r.nodes.join(' > ')}${r.note ? ` | ${r.note}` : ''}`);
    process.stdout.write(`\n[query] 1M-row plans\n${rows.join('\n')}\n`);
  });

  const V = () => seed.sample.customerId;
  const U = () => seed.sample.userId;
  const cases: Case[] = [
    // ---- the plan's ten cases ----
    { name: 'default page (row_no desc)', kind: 'page', indexed: true, q: () => ({ filters: [] }) },
    { name: 'select in (raw column)', kind: 'page', indexed: true, q: () => ({ filters: [{ column: 'stage', op: 'in', value: ['s03'] }] }) },
    { name: 'link in', kind: 'page', indexed: true, q: () => ({ filters: [{ column: 'customer', op: 'in', value: [V()] }] }) },
    {
      name: 'member in + number range (stacked)', blocked: 'RLS-LEAKPROOF', indexCondOn: ['amount'],
      kind: 'page',
      indexed: true,
      q: () => ({ filters: [{ column: 'owner', op: 'in', value: [U()] }, { column: 'amount', op: 'between', value: [100, 200] }] }),
    },
    { name: 'date relative last_7_days', kind: 'page', indexed: true, q: () => ({ filters: [{ column: 'due', op: 'eq', value: { relative: 'last_7_days' } }], tz: 'Asia/Kolkata' }) },
    { name: 'text contains (trigram)', blocked: 'RLS-LEAKPROOF', kind: 'page', indexed: true, q: () => ({ filters: [{ column: 'name', op: 'contains', value: 'w4242' }] }) },
    { name: 'multi_select has_any (GIN)', kind: 'page', indexed: true, q: () => ({ filters: [{ column: 'tags', op: 'has_any', value: ['t01'] }] }) },
    { name: 'search (search_text trigram)', blocked: 'RLS-LEAKPROOF', kind: 'page', indexed: true, q: () => ({ filters: [], search: 'w4242' }) },
    { name: 'sort amount asc, page after row 5000', kind: 'page', indexed: true, q: () => ({ filters: [], sort: { column: 'amount', dir: 'asc' }, after: cur.amountAsc5000! }) },
    { name: 'facet stage under an amount filter', blocked: 'RLS-LEAKPROOF', kind: 'facet', indexed: true, column: 'stage', q: () => ({ filters: [{ column: 'amount', op: 'between', value: [100, 5100] }] }) },
    // ---- added ----
    { name: 'select in, several values', kind: 'page', indexed: true, q: () => ({ filters: [{ column: 'stage', op: 'in', value: ['s03', 's04', 's05'] }] }) },
    { name: 'date range, absolute', kind: 'page', indexed: true, q: () => ({ filters: [{ column: 'due', op: 'between', value: ['2024-03-01', '2024-03-07'] }] }) },
    { name: 'number gt (selective)', kind: 'page', indexed: true, q: () => ({ filters: [{ column: 'amount', op: 'gt', value: 99_900 }] }) },
    { name: 'sort amount asc, first page', kind: 'page', indexed: true, q: () => ({ filters: [], sort: { column: 'amount', dir: 'asc' } }) },
    { name: 'sort amount desc, first page', kind: 'page', indexed: true, q: () => ({ filters: [], sort: { column: 'amount', dir: 'desc' } }) },
    { name: 'sort amount desc, page after row 5000', kind: 'page', indexed: true, q: () => ({ filters: [], sort: { column: 'amount', dir: 'desc' }, after: cur.amountDesc5000! }) },
    { name: 'sort due desc, page after row 5000', kind: 'page', indexed: true, q: () => ({ filters: [], sort: { column: 'due', dir: 'desc' }, after: cur.dueDesc5000! }) },
    { name: 'sort amount asc, boundary page (null segment runs)', blocked: 'RLS-LEAKPROOF', kind: 'page', indexed: true, q: () => ({ filters: [], sort: { column: 'amount', dir: 'asc' }, after: cur.amountAscLast! }) },
    { name: 'sort amount asc, null-tail cursor', kind: 'page', indexed: true, q: () => ({ filters: [], sort: { column: 'amount', dir: 'asc' }, after: cur.amountAscNullTail! }) },
    { name: 'sort amount desc, null-tail cursor', kind: 'page', indexed: true, q: () => ({ filters: [], sort: { column: 'amount', dir: 'desc' }, after: cur.amountDescNullTail! }) },
    { name: 'sort amount asc + select filter', kind: 'page', indexed: true, q: () => ({ filters: [{ column: 'stage', op: 'in', value: ['s03'] }], sort: { column: 'amount', dir: 'asc' } }) },
    // the export batch is compile.ts's listStatement with [rowPredicate.export, rowPredicate.view]; both null here, so
    // its text is exactly compileListSql with limit 500 (compile.spec.ts pins that equivalence)
    { name: 'export first batch (500 rows, row_no desc)', kind: 'page', indexed: true, q: () => ({ filters: [], limit: 500 }) },
    { name: 'facet owner under a select filter', kind: 'facet', indexed: true, column: 'owner', q: () => ({ filters: [{ column: 'stage', op: 'in', value: ['s03'] }] }) },
    // ---- unindexed by design: listed with the measured plan, bounded by the statement timeout only ----
    {
      name: 'text eq (lower(col) = ...)',
      kind: 'page',
      indexed: false,
      note: 'lower() on a raw btree/trigram column cannot use the index (documented limit)',
      q: () => ({ filters: [{ column: 'name', op: 'eq', value: sampleName }] }),
    },
    { name: 'text in (lower(col) = any)', kind: 'page', indexed: false, note: 'same lower() limit', q: () => ({ filters: [{ column: 'name', op: 'in', value: [sampleName] }] }) },
    { name: 'select not_in (negation)', kind: 'page', indexed: false, q: () => ({ filters: [{ column: 'stage', op: 'not_in', value: ['s03'] }] }) },
    { name: 'multi_select has_none (negation)', kind: 'page', indexed: false, q: () => ({ filters: [{ column: 'tags', op: 'has_none', value: ['t01'] }] }) },
    {
      name: 'search, select column hidden (OR fallback)',
      kind: 'page',
      indexed: false,
      note: 'a visible select column in the OR forces a seq scan (finding for A)',
      q: () => ({ filters: [], search: 'w4242' }),
      columns: () => Object.fromEntries([...meta.columnsByKey.values()].filter((c) => !c.isSystem).map((c) => [c.key, (c.key === 'stage' ? 'hidden' : 'edit') as AccessLevel])),
    },
    { name: 'facet stage, unfiltered', kind: 'facet', indexed: false, column: 'stage', note: 'heap read (visibility predicates are not in the index)', q: () => ({ filters: [] }) },
    { name: 'facet owner, unfiltered', kind: 'facet', indexed: false, column: 'owner', q: () => ({ filters: [] }) },
    { name: 'facet tags, unfiltered (unnest)', kind: 'facet', indexed: false, column: 'tags', q: () => ({ filters: [] }) },
    { name: 'facet name, unfiltered (50k distinct)', kind: 'facet', indexed: false, column: 'name', q: () => ({ filters: [] }) },
  ];

  const run = async (c: Case): Promise<void> => {
    const compiled =
      c.kind === 'page'
        ? compileListSql(meta, c.q(), null, { ...(c.columns ? { columns: c.columns() } : {}) })
        : compileFacetSql(meta, c.column, c.q(), null);
    const targetMs = c.kind === 'facet' ? FACET_MS : PAGE_MS;
    const base = { name: c.name, kind: c.kind, indexed: c.indexed, targetMs, note: [c.blocked ? `blocked: ${c.blocked}` : '', c.note ?? ''].filter(Boolean).join('; '), sql: compiled.sql, parameters: compiled.parameters };
    let measured: Awaited<ReturnType<typeof explain>>;
    try {
      measured = await explain(compiled);
    } catch (e) {
      const timedOut = (e as { code?: string }).code === '57014';
      results.push({ ...base, nodes: [], indexes: [], seqScans: [], ms: STATEMENT_TIMEOUT_MS, error: (e as Error).message, plan: timedOut ? await estimate(compiled) : undefined });
      // A statement that hits the timeout is a recorded outcome for a case that is unindexed by design (the page
      // answers `statement_timeout`, a facet answers `partial: true`); any other error is a failure.
      if (timedOut && !c.indexed) return;
      throw e;
    }
    const { plan, ms } = measured;
    const nodes: string[] = [];
    const indexes: string[] = [];
    const seqScans: string[] = [];
    const indexConds: string[] = [];
    walk(plan.Plan, (n) => {
      nodes.push(`${n['Parallel Aware'] ? 'Parallel ' : ''}${n['Node Type']}${n['Relation Name'] === rel ? '' : n['Relation Name'] ? `(${n['Relation Name']})` : ''}`);
      if (n['Relation Name'] === rel && n['Index Cond']) indexConds.push(n['Index Cond']);
      if (n['Index Name'] && !indexes.includes(n['Index Name'])) indexes.push(n['Index Name']);
      if (n['Node Type'] === 'Seq Scan' && n['Relation Name'] === rel) seqScans.push(n['Node Type']);
    });
    results.push({ ...base, nodes, indexes, seqScans, ms, plan: plan.Plan });
    if (c.indexed) {
      expect(seqScans).toEqual([]); // no Seq Scan node on the data table
      for (const key of c.indexCondOn ?? []) expect(indexConds.join(' ')).toContain(meta.columnsByKey.get(key)!.physicalName); // an Index Cond, not a Filter
      if (!c.indexCondOn) expect(ms).toBeLessThan(targetMs * CEILING);
    } else {
      expect(ms).toBeLessThan(STATEMENT_TIMEOUT_MS);
    }
  };

  const strict = process.env.WB_PERF_STRICT === '1';
  const isBlocked = (c: Case) => !strict && c.blocked !== undefined;
  test.each(cases.filter((c) => !isBlocked(c)))('$name', run);
  // known defects: expected to fail until the finding is fixed (see the header)
  test.failing.each(cases.filter(isBlocked))('$name (blocked: $blocked)', run);
});
