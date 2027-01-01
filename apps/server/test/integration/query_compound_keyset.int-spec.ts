import fc from 'fast-check';
import { sql } from 'kysely';
import type { ListRowsQuery, RowDTO, SortSpec, TableMeta } from '@wb/types';
import { ROW_ACCESS } from '../../src/common/access/row-access.port';
import type { TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { listStatement } from '../../src/modules/rows/query/compile';
import { nextCursorOf } from '../../src/modules/rows/query/keyset';
import { QueryService } from '../../src/modules/rows/query/query.service';
import { quoteIdent } from '../../src/modules/tables/ddl/physical';
import { TableCatalog } from '../../src/modules/tables/table-catalog';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { relOf } from '../support/physical';
import { dropCreatedWorkspaces } from '../support/factories';
import { makeQueryFixture, type QueryFixture } from '../support/query-fixture';
import { SEED } from '../support/tokens';

// Task 10 (track-an-analytics.md), spec §4.2 and §12.2 "Keyset, property test": a reviewer-written oracle suite.
// Random tables of 0-300 rows over every sortable family (text_ci free text and exact option, numeric and currency,
// date, timestamptz, boolean, uuid member and link, and row_no as a last key), values with many ties and ~30% NULLs on
// every key, 1-3 keys with random directions, page sizes 1-7. The walks are compared with a JS sort written from the
// spec alone: lexicographic, every key NULLS LAST in both directions, then `id` in the LAST key's direction. Checked:
// no duplicates, no gaps, the oracle order, full pages until the last.
//
// 1. The list statement QueryService.list executes (`listStatement`: sortedPageSql for one key, compoundPageSql for two
//    or three), each page from the previous page's cursor, against Postgres (fast, so most runs go here).
// 2. The same with `enable_seqscan = off`, so the planner takes index plans (the per-column `(c, id)` btrees). The
//    "with the matching sort index" variant of §12.2 is skipped on purpose: the sort-index task (Task 8, index kind
//    `sort`) is deferred, so no such index can be built yet. Add it here when Task 8 lands.
// 3. End to end through QueryService.list (cursor encode/decode, sort-list checks, `total` = the oracle count) on
//    tables of 0-60 rows, since each service page costs a dozen statements.
//
// Text values are lowercase ASCII letters (and ''), on which the database collation and code-point order agree, so the
// oracle does not depend on the server's locale. Timestamps include microsecond and zone-offset ties.
// Runs: QUERY_PROPERTY_RUNS (default 60 for 1, half for 2, a fifth for 3, about 80 s in all; the spec's 500 with QUERY_PROPERTY_RUNS=500).

const RUNS = Number(process.env.QUERY_PROPERTY_RUNS ?? 60);
const SEQSCAN_RUNS = Math.max(1, Math.round(RUNS / 2));
const SERVICE_RUNS = Math.max(1, Math.round(RUNS / 5));

let t: TestApp;
let fx: QueryFixture;
let meta: TableMeta;
let rel: string;

type Family = 'text' | 'numeric' | 'date' | 'ts' | 'bool' | 'uuid';
interface KeyDef {
  key: string;
  family: Family;
  pgType: string;
  values: () => unknown[];
}

// Timestamps as written (some differ only by a microsecond, two are the same instant in different zones), with their
// instant in microseconds since the epoch for the oracle.
const TS: Record<string, bigint> = {
  '2026-01-01T00:00:00Z': 1767225600000000n,
  '2026-01-01T05:30:00+05:30': 1767225600000000n,
  '2026-01-01T00:00:00.000001Z': 1767225600000001n,
  '2026-01-01T00:00:00.5Z': 1767225600500000n,
  '2025-12-31T23:59:59.999999Z': 1767225599999999n,
  '2026-06-15T12:00:00Z': 1781524800000000n,
};

const KEYS: KeyDef[] = [
  { key: 'name', family: 'text', pgType: 'text', values: () => ['', 'a', 'ab', 'b', 'ba', 'bb', 'zz'] },
  { key: 'stage', family: 'text', pgType: 'text', values: () => ['a', 'b', 'c'] },
  { key: 'approval', family: 'text', pgType: 'text', values: () => ['draft', 'review', 'done'] },
  { key: 'amount', family: 'numeric', pgType: 'numeric', values: () => [-2, 0, 0.5, 1, 1.5, 2, 1000000] },
  { key: 'price', family: 'numeric', pgType: 'numeric(18,2)', values: () => [-1, 0, 9.99, 10, 10.01] },
  { key: 'due', family: 'date', pgType: 'date', values: () => ['2025-12-31', '2026-01-01', '2026-01-02', '2026-03-01'] },
  { key: 'at', family: 'ts', pgType: 'timestamptz', values: () => Object.keys(TS) },
  { key: 'done', family: 'bool', pgType: 'boolean', values: () => [true, false] },
  { key: 'owner', family: 'uuid', pgType: 'uuid', values: () => [SEED.users.alice, SEED.users.carol, SEED.users.dave] },
  { key: 'vendor', family: 'uuid', pgType: 'uuid', values: () => Object.values(fx.vendorRows) },
];

interface GenRow {
  cells: Record<string, unknown>;
  archived: boolean;
}
interface SeededRow {
  id: string;
  rowNo: number;
  cells: Record<string, unknown>;
}

beforeAll(async () => {
  t = await createTestApp();
  fx = await makeQueryFixture();
  rel = await relOf(adminSql, fx.itemsId);
  meta = await t.app.get(DbService).withTenant(ctx(), (tx) => t.app.get(TableCatalog).load(tx, fx.itemsId));
}, 60_000);

afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
});

function ctx(): TenantContext {
  return {
    workspaceId: fx.ws,
    actor: { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} },
    requestId: 'req-compound-keyset-oracle',
  };
}

const phys = (key: string): string => quoteIdent(fx.columns[key]!.key);

/** Replaces the table's rows with `rows` (a marker in `email` maps each returned id back to its generated row). */
async function seed(rows: GenRow[]): Promise<SeededRow[]> {
  await adminSql(`truncate ${rel}`);
  if (rows.length === 0) return [];
  const recs = rows.map((r, i) => ({ ...Object.fromEntries(KEYS.map((k) => [k.key, r.cells[k.key] ?? null])), marker: `m${i}`, archived: r.archived }));
  const defs = [...KEYS.map((k) => `${k.key} ${k.pgType}`), 'marker text', 'archived boolean'].join(', ');
  const out = await adminSql<{ id: string; row_no: string; marker: string }>(
    `insert into ${rel} (${KEYS.map((k) => phys(k.key)).join(', ')}, ${phys('email')}, archived_at)
     select ${KEYS.map((k) => `x.${k.key}`).join(', ')}, x.marker, case when x.archived then now() end
       from jsonb_to_recordset($1::jsonb) as x(${defs})
     returning id, row_no::text as row_no, ${phys('email')} as marker`,
    [JSON.stringify(recs)],
  );
  const byMarker = new Map(out.map((o) => [o.marker, o]));
  return rows.flatMap((r, i) => {
    const o = byMarker.get(`m${i}`)!;
    return r.archived ? [] : [{ id: o.id, rowNo: Number(o.row_no), cells: r.cells }];
  });
}

/** Compares two non-null values of one family, ascending. */
function cmpValue(family: Family | 'rowno', a: unknown, b: unknown): number {
  switch (family) {
    case 'numeric':
    case 'rowno':
      return Number(a) - Number(b);
    case 'ts': {
      const x = TS[a as string]!;
      const y = TS[b as string]!;
      return x < y ? -1 : x > y ? 1 : 0;
    }
    case 'bool':
      return (a ? 1 : 0) - (b ? 1 : 0);
    default: // text (lowercase ASCII), date (YYYY-MM-DD), uuid (lowercase hex = byte order)
      return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
  }
}

/** The spec's order: each key NULLS LAST in both directions, then id in the last key's direction. */
function oracle(rows: SeededRow[], sorts: SortSpec[]): string[] {
  const fam = (k: string): Family | 'rowno' => (k === 'row_no' ? 'rowno' : KEYS.find((d) => d.key === k)!.family);
  const val = (r: SeededRow, k: string): unknown => (k === 'row_no' ? r.rowNo : (r.cells[k] ?? null));
  const sign = (d: 'asc' | 'desc') => (d === 'asc' ? 1 : -1);
  return [...rows]
    .sort((a, b) => {
      for (const s of sorts) {
        const x = val(a, s.column);
        const y = val(b, s.column);
        if (x === null && y === null) continue;
        if (x === null) return 1; // nulls last, whatever the direction
        if (y === null) return -1;
        const c = cmpValue(fam(s.column), x, y);
        if (c !== 0) return sign(s.dir) * c;
      }
      const last = sorts[sorts.length - 1]!.dir;
      return sign(last) * (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    })
    .map((r) => r.id);
}

const service = () => new QueryService(t.app.get(DbService), t.app.get(ROW_ACCESS));

interface Walk {
  ids: string[];
  total: number | null;
  pageSizes: number[];
}

/**
 * Walks every page with the list statement QueryService.list executes (`listStatement`: sortedPageSql for one key,
 * compoundPageSql for two or three), each next page from the cursor the previous one issued, all in one tenant
 * transaction; with `seqscanOff`, under `set local enable_seqscan = off`.
 */
async function walkStatement(sorts: SortSpec[], limit: number, seqscanOff: boolean): Promise<Walk> {
  return t.app.get(DbService).withTenant(ctx(), async (tx) => {
    if (seqscanOff) {
      await sql`set local enable_seqscan = off`.execute(tx);
      expect((await sql<{ s: string }>`select current_setting('enable_seqscan') as s`.execute(tx)).rows[0]!.s).toBe('off');
    }
    const ids: string[] = [];
    const pageSizes: number[] = [];
    let after: string | undefined;
    for (let guard = 0; guard < 400; guard++) {
      const q = { filters: [], tz: 'UTC', sorts, limit, ...(after ? { after } : {}) } as ListRowsQuery;
      const fetched = (await listStatement(meta, q, null).execute(tx)).rows as { id: string }[];
      const page = fetched.slice(0, limit);
      ids.push(...page.map((r) => r.id));
      pageSizes.push(page.length);
      const next = nextCursorOf(fetched, sorts, limit);
      if (next === null) return { ids, total: null, pageSizes };
      after = next;
    }
    throw new Error('walk: no last page after 400 pages');
  });
}

/** The same walk end to end through QueryService.list (cursor encode/decode, resolveView, total). */
async function walkService(sorts: SortSpec[], limit: number): Promise<Walk> {
  const ids: string[] = [];
  const pageSizes: number[] = [];
  let after: string | undefined;
  let total: number | null = null;
  for (let guard = 0; guard < 400; guard++) {
    const q: ListRowsQuery = { filters: [], tz: 'UTC', sorts, limit, ...(after ? { after } : {}) } as ListRowsQuery;
    const page = await service().list(ctx(), meta, q);
    if (total === null) total = page.total;
    ids.push(...page.rows.map((r: RowDTO) => r.id));
    pageSizes.push(page.rows.length);
    if (page.nextCursor === null) return { ids, total, pageSizes };
    after = page.nextCursor;
  }
  throw new Error('walk: no last page after 400 pages');
}

// Arbitraries -------------------------------------------------------------------------------------------------------

/** ~30% NULL, else one of a few values (many ties). */
const cellArb = (k: KeyDef) =>
  fc.oneof({ weight: 3, arbitrary: fc.constant(null) }, { weight: 7, arbitrary: fc.constantFrom(...k.values()) });

// KEYS reads fx lazily (vendor ids), so the arbitraries are built after beforeAll.
const rowArb = (): fc.Arbitrary<GenRow> =>
  fc.record({
    cells: fc.record(Object.fromEntries(KEYS.map((k) => [k.key, cellArb(k)])) as Record<string, fc.Arbitrary<unknown>>),
    archived: fc.integer({ min: 0, max: 19 }).map((n) => n === 0), // ~5% archived: never listed
  });

const tableArb = (max: number) => fc.integer({ min: 0, max }).chain((n) => fc.array(rowArb(), { minLength: n, maxLength: n }));

const sortsArb: fc.Arbitrary<SortSpec[]> = fc
  .tuple(
    fc.uniqueArray(fc.constantFrom(...KEYS.map((k) => k.key)), { minLength: 1, maxLength: 3 }),
    fc.array(fc.constantFrom<'asc' | 'desc'>('asc', 'desc'), { minLength: 3, maxLength: 3 }),
    fc.integer({ min: 0, max: 9 }), // 1 in 10: row_no as the last key
  )
  .map(([keys, dirs, r]) => {
    const cols = r === 0 ? [...keys.slice(0, 2), 'row_no'] : keys;
    return cols.map((column, i) => ({ column, dir: dirs[i]! }));
  });

const caseArb = (maxRows = 300) => fc.record({ rows: tableArb(maxRows), sorts: sortsArb, limit: fc.integer({ min: 1, max: 7 }) });

type Mode = 'statement' | 'seqscan-off' | 'service';
const checkCase =
  (mode: Mode) =>
  async ({ rows, sorts, limit }: { rows: GenRow[]; sorts: SortSpec[]; limit: number }): Promise<void> => {
    const seeded = await seed(rows);
    const want = oracle(seeded, sorts);
    const got = mode === 'service' ? await walkService(sorts, limit) : await walkStatement(sorts, limit, mode === 'seqscan-off');
    expect(new Set(got.ids).size).toBe(got.ids.length); // no duplicates
    expect(got.ids).toEqual(want); // no gaps, oracle order
    for (const size of got.pageSizes.slice(0, -1)) expect(size).toBe(limit); // full pages until the last
    if (mode === 'service') expect(got.total).toBe(want.length);
  };

describe('[query] compound keyset property (spec §12.2)', () => {
  test(
    'random tables of 0-300 rows, 1-3 keys, mixed directions, 30% nulls, page size 1-7: every row once, in oracle order',
    async () => {
      await fc.assert(fc.asyncProperty(caseArb(), checkCase('statement')), { numRuns: RUNS, endOnFailure: true });
    },
    600_000,
  );

  test(
    'the same walks with enable_seqscan = off (index plans)',
    async () => {
      await fc.assert(fc.asyncProperty(caseArb(), checkCase('seqscan-off')), { numRuns: SEQSCAN_RUNS, endOnFailure: true });
    },
    600_000,
  );

  test(
    'end to end through QueryService.list (cursor codec, total), tables of 0-60 rows',
    async () => {
      await fc.assert(fc.asyncProperty(caseArb(60), checkCase('service')), { numRuns: SERVICE_RUNS, endOnFailure: true });
    },
    600_000,
  );
});
