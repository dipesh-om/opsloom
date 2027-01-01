import fc from 'fast-check';
import { encodeFilters, type FilterClause, type FilterItem, type RowDTO, type SortSpec } from '@wb/types';
import { quoteIdent } from '../../src/modules/tables/ddl/physical';
import { createTestApp, type TestApp } from '../support/app';
import { parseCsv } from '../support/csv-parse';
import { adminSql } from '../support/db';
import { relOf } from '../support/physical';
import { dropCreatedWorkspaces } from '../support/factories';
import { as } from '../support/http';
import { makeQueryFixture, resetQueryRateBuckets, type QueryFixture } from '../support/query-fixture';
import { SEED } from '../support/tokens';

// Task 10 (track-an-analytics.md), spec §4.3 and §12.2 "Filters" / "Facets with groups": a reviewer-written oracle.
// One random table (fixed seed) over the query fixture's `items`; random FilterItem[] (top-level clauses and OR-groups
// of 2-4 members, every operator per type) go through the HTTP rows endpoint and are compared with a JS evaluator of
// the DOCUMENTED semantics (docs/reference/features/query.md "Empty semantics"; spec §4.3: every member keeps its empty-cell
// semantics, the list is ANDed, a group is ORed). Per case:
//   1. the paged rows (random sort, random page size) are exactly the oracle's rows, once each, and `total` matches;
//   2. the CSV export with the same filters and sort lists the same rows in the same order (its ID column);
//   3. a facet's counts equal a JS count over the rows matching the filters minus every item (clause or whole group)
//      that mentions the facet column.
// Runs: QUERY_PROPERTY_RUNS (default 80, about a minute; the spec's 500 with QUERY_PROPERTY_RUNS=500).

const RUNS = Number(process.env.QUERY_PROPERTY_RUNS ?? 80);
const ROWS = 220;

let t: TestApp;
let fx: QueryFixture;

// ---- data -----------------------------------------------------------------------------------------------------------

const TEXTS = [null, '', 'apple', 'Apple', 'APPLE pie', 'banana', 'a_b', '50%', 'grape'];
const STAGES = [null, 'a', 'b', 'c']; // '' is refused by the option check constraint
const APPROVALS = [null, 'draft', 'review', 'done'];
const AMOUNTS = [null, -1, 0, 1.5, 2, 10, 20];
const PRICES = [null, 9.99, 10, 10.01];
const DUES = [null, '2025-12-31', '2026-01-01', '2026-01-02', '2026-02-01'];
const ATS = [null, '2025-12-31T18:30:00Z', '2026-01-01T00:00:00Z', '2026-01-01T10:00:00Z', '2026-01-02T00:00:00Z'];
const BOOLS = [null, true, false];
const TAGS = [null, [], ['x'], ['x', 'y'], ['y', 'z'], ['z']];
const DOCS = [null, [], [{ path: 'test/a.pdf', name: 'a.pdf', size: 1, mime: 'application/pdf' }]];
const owners = () => [null, SEED.users.alice, SEED.users.carol, SEED.users.dave];
const vendors = () => [null, fx.vendorRows.V1, fx.vendorRows.V2, fx.vendorRows.V3];

interface Cells {
  name: string | null;
  stage: string | null;
  approval: string | null;
  amount: number | null;
  price: number | null;
  due: string | null;
  at: string | null;
  done: boolean | null;
  owner: string | null;
  vendor: string | null;
  tags: string[] | null;
  doc: unknown[] | null;
}
interface Row {
  id: string;
  displayId?: string;
  cells: Cells;
}

let rows: Row[] = [];

const PG_TYPES: Record<keyof Cells, string> = {
  name: 'text', stage: 'text', approval: 'text', amount: 'numeric', price: 'numeric(18,2)', due: 'date', at: 'timestamptz',
  done: 'boolean', owner: 'uuid', vendor: 'uuid', tags: 'text[]', doc: 'jsonb',
};

beforeAll(async () => {
  // every property iteration makes several requests as one user: RATE_LIMIT_SEED_EXEMPT skips the whole rate-limit guard for every caller of this test app (the query route buckets are still reset per iteration)
  t = await createTestApp({ env: { RATE_LIMIT_SEED_EXEMPT: '1' } });
  fx = await makeQueryFixture();
  const cellsArb = fc.record({
    name: fc.constantFrom(...TEXTS),
    stage: fc.constantFrom(...STAGES),
    approval: fc.constantFrom(...APPROVALS),
    amount: fc.constantFrom(...AMOUNTS),
    price: fc.constantFrom(...PRICES),
    due: fc.constantFrom(...DUES),
    at: fc.constantFrom(...ATS),
    done: fc.constantFrom(...BOOLS),
    owner: fc.constantFrom(...owners()),
    vendor: fc.constantFrom(...vendors()),
    tags: fc.constantFrom(...TAGS),
    doc: fc.constantFrom(...DOCS),
  }) as fc.Arbitrary<Cells>;
  const gen = fc.sample(fc.record({ cells: cellsArb, archived: fc.integer({ min: 0, max: 14 }).map((n) => n === 0) }), { numRuns: ROWS, seed: 20261003 });
  const keys = Object.keys(PG_TYPES) as (keyof Cells)[];
  const phys = (k: string) => quoteIdent(fx.columns[k]!.key);
  const rel = await relOf(adminSql, fx.itemsId);
  const recs = gen.map((g, i) => ({ ...g.cells, marker: `m${i}`, archived: g.archived }));
  const out = await adminSql<{ id: string; marker: string }>(
    `insert into ${rel} (${keys.map(phys).join(', ')}, ${phys('email')}, archived_at)
     select ${keys.map((k) => `x.${k}`).join(', ')}, x.marker, case when x.archived then now() end
       from jsonb_to_recordset($1::jsonb) as x(${keys.map((k) => `${k} ${PG_TYPES[k]}`).join(', ')}, marker text, archived boolean)
     returning id, ${phys('email')} as marker`,
    [JSON.stringify(recs)],
  );
  const byMarker = new Map(out.map((o) => [o.marker, o.id]));
  rows = gen.flatMap((g, i) => (g.archived ? [] : [{ id: byMarker.get(`m${i}`)!, cells: g.cells }]));
  expect(rows.length).toBeGreaterThan(150);
}, 60_000);

afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
});

// ---- the JS evaluator (docs/reference/features/query.md "Semantics" and "Empty semantics") -------------------------------------

type Kind = 'text' | 'option' | 'number' | 'date' | 'datetime' | 'bool' | 'ref' | 'tags' | 'file';
const KIND: Record<keyof Cells, Kind> = {
  name: 'text', stage: 'option', approval: 'option', amount: 'number', price: 'number', due: 'date', at: 'datetime',
  done: 'bool', owner: 'ref', vendor: 'ref', tags: 'tags', doc: 'file',
};

const lower = (s: string) => s.toLowerCase();
/** A zone-less datetime is read as UTC. */
const instant = (s: string) => Date.parse(/[zZ]|[+-]\d\d:\d\d$/.test(s) ? s : `${s}Z`);

function isEmpty(kind: Kind, v: unknown): boolean {
  if (v === null || v === undefined) return true;
  if (kind === 'text' || kind === 'option') return v === '';
  if (kind === 'tags' || kind === 'file') return Array.isArray(v) && v.length === 0;
  return false;
}

function cmp(kind: Kind, a: unknown, b: unknown): number {
  if (kind === 'number') return (a as number) - (b as number);
  if (kind === 'datetime') return instant(a as string) - instant(b as string);
  return (a as string) < (b as string) ? -1 : (a as string) > (b as string) ? 1 : 0; // date: YYYY-MM-DD
}

function matchClause(c: FilterClause, cells: Cells): boolean {
  const key = c.column as keyof Cells;
  const kind = KIND[key];
  const v = cells[key] as unknown;
  const empty = isEmpty(kind, v);
  const list = (Array.isArray(c.value) ? c.value : []) as unknown[];
  const namesNull = Array.isArray(c.value) && list.includes(null);
  const nonNull = list.filter((x) => x !== null);
  switch (c.op) {
    case 'is_empty':
      return empty;
    case 'is_not_empty':
      return !empty;
    case 'is_true':
      return v === true;
    case 'is_false':
      return v !== true; // null (never ticked) is false
  }
  if (kind === 'text') {
    const s = empty ? '' : lower(v as string);
    const x = typeof c.value === 'string' ? lower(c.value) : '';
    const inList = !empty && nonNull.some((y) => lower(y as string) === s);
    switch (c.op) {
      case 'contains': return !empty && s.includes(x);
      case 'not_contains': return empty || !s.includes(x);
      case 'starts': return !empty && s.startsWith(x);
      case 'ends': return !empty && s.endsWith(x);
      case 'eq': return !empty && s === x;
      case 'neq': return empty || s !== x;
      case 'in': return (namesNull && empty) || inList;
      case 'not_in': return namesNull ? !empty && !inList : empty || !inList;
    }
  }
  if (kind === 'option' || kind === 'ref') {
    const inList = !empty && nonNull.includes(v as string); // options: case-sensitive
    if (c.op === 'in') return (namesNull && empty) || inList;
    if (c.op === 'not_in') return namesNull ? !empty && !inList : empty || !inList;
  }
  if (kind === 'number' || kind === 'date' || kind === 'datetime') {
    if (c.op === 'neq') return empty || cmp(kind, v, c.value) !== 0;
    if (empty) return false;
    switch (c.op) {
      case 'eq': return cmp(kind, v, c.value) === 0;
      case 'gt': return cmp(kind, v, c.value) > 0;
      case 'gte': return cmp(kind, v, c.value) >= 0;
      case 'lt': return cmp(kind, v, c.value) < 0;
      case 'lte': return cmp(kind, v, c.value) <= 0;
      case 'between': {
        const [lo, hi] = c.value as [unknown, unknown];
        return cmp(kind, v, lo) >= 0 && cmp(kind, v, hi) <= 0;
      }
    }
  }
  if (kind === 'tags') {
    const tags = empty ? [] : (v as string[]);
    const hit = tags.some((x) => nonNull.includes(x));
    switch (c.op) {
      case 'has_any': return (namesNull && empty) || hit;
      case 'has_all': return nonNull.length === 0 ? empty : !empty && nonNull.every((x) => tags.includes(x as string));
      case 'has_none': return namesNull ? !empty && !hit : empty || !hit;
    }
  }
  throw new Error(`oracle: no semantics for ${c.column} ${c.op}`);
}

const isGroup = (i: FilterItem): i is { any: FilterClause[] } => 'any' in i;
const matchItems = (items: FilterItem[], cells: Cells) => items.every((i) => (isGroup(i) ? i.any.some((c) => matchClause(c, cells)) : matchClause(i, cells)));
const mentions = (i: FilterItem, key: string) => (isGroup(i) ? i.any.some((c) => c.column === key) : i.column === key);

// ---- arbitraries ----------------------------------------------------------------------------------------------------

const withNull = <T>(xs: T[]) => fc.uniqueArray(fc.constantFrom<T | null>(...xs, null), { minLength: 1, maxLength: 4 });
const pair = <T>(arb: fc.Arbitrary<T>, kind: Kind) => fc.tuple(arb, arb).map(([a, b]) => (cmp(kind, a, b) <= 0 ? [a, b] : [b, a]));
const clause = (column: string, op: string, value?: fc.Arbitrary<unknown>): fc.Arbitrary<FilterClause> =>
  value ? value.map((v) => ({ column, op, value: v }) as FilterClause) : fc.constant({ column, op } as FilterClause);

function clauseArb(): fc.Arbitrary<FilterClause> {
  const textVal = fc.constantFrom('app', 'APP', 'a_', '%', 'pie', 'an', 'x', 'e');
  const textEq = fc.constantFrom('apple', 'APPLE', 'banana', 'grape', 'a_b', '50%', 'zzz');
  const num = fc.constantFrom(-1, 0, 1, 1.5, 2, 9.99, 10, 15, 20);
  const date = fc.constantFrom('2025-12-31', '2026-01-01', '2026-01-02', '2026-01-15');
  // zone-less (read as UTC), Z and an offset that equals 10:00Z
  const dt = fc.constantFrom('2026-01-01T00:00:00Z', '2026-01-01T10:00:00', '2026-01-01T15:30:00+05:30', '2026-01-01T05:00:00Z', '2025-12-31T18:30:00Z');
  const ordered = (column: string, kind: Kind, v: fc.Arbitrary<unknown>) =>
    fc.oneof(
      ...(['eq', 'neq', 'gt', 'gte', 'lt', 'lte'] as const).map((op) => clause(column, op, v)),
      clause(column, 'between', pair(v, kind)),
      clause(column, 'is_empty'),
      clause(column, 'is_not_empty'),
    );
  return fc.oneof(
    fc.oneof(
      ...(['contains', 'not_contains', 'starts', 'ends'] as const).map((op) => clause('name', op, textVal)),
      clause('name', 'eq', textEq),
      clause('name', 'neq', textEq),
      clause('name', 'in', withNull(['apple', 'BANANA', 'grape', 'zzz'])),
      clause('name', 'not_in', withNull(['apple', 'BANANA', 'grape', 'zzz'])),
      clause('name', 'is_empty'),
      clause('name', 'is_not_empty'),
    ),
    fc.oneof(
      clause('stage', 'in', withNull(['a', 'b', 'A', 'zzz'])),
      clause('stage', 'not_in', withNull(['a', 'b', 'A', 'zzz'])),
      clause('stage', 'is_empty'),
      clause('approval', 'in', withNull(['draft', 'review', 'done'])),
      clause('approval', 'not_in', withNull(['draft', 'review', 'done'])),
      clause('approval', 'is_not_empty'),
    ),
    ordered('amount', 'number', num),
    ordered('price', 'number', num),
    ordered('due', 'date', date),
    ordered('at', 'datetime', dt),
    fc.oneof(clause('done', 'is_true'), clause('done', 'is_false')),
    fc.oneof(
      clause('owner', 'in', withNull([SEED.users.alice, SEED.users.carol, SEED.users.bob])),
      clause('owner', 'not_in', withNull([SEED.users.alice, SEED.users.carol, SEED.users.bob])),
      clause('owner', 'is_empty'),
      clause('vendor', 'in', withNull(Object.values(fx.vendorRows))),
      clause('vendor', 'not_in', withNull(Object.values(fx.vendorRows))),
      clause('vendor', 'is_not_empty'),
    ),
    fc.oneof(
      clause('tags', 'has_any', withNull(['x', 'y', 'z', 'w'])),
      clause('tags', 'has_none', withNull(['x', 'y', 'z', 'w'])),
      clause('tags', 'has_all', fc.uniqueArray(fc.constantFrom('x', 'y', 'z'), { minLength: 1, maxLength: 2 })),
      clause('tags', 'has_all', fc.constant([null])), // has_all [null]: only empty cells
      clause('tags', 'is_empty'),
      clause('tags', 'is_not_empty'),
    ),
    fc.oneof(clause('doc', 'is_empty'), clause('doc', 'is_not_empty')),
  );
}

const itemArb = (): fc.Arbitrary<FilterItem> =>
  fc.oneof(
    { weight: 6, arbitrary: clauseArb() },
    { weight: 4, arbitrary: fc.array(clauseArb(), { minLength: 2, maxLength: 4 }).map((any) => ({ any })) },
  );

const SORTABLE = ['name', 'amount', 'due', 'at', 'stage', 'owner', 'done'];
const sortsArb: fc.Arbitrary<SortSpec[] | null> = fc.option(
  fc
    .tuple(fc.uniqueArray(fc.constantFrom(...SORTABLE), { minLength: 1, maxLength: 3 }), fc.array(fc.constantFrom<'asc' | 'desc'>('asc', 'desc'), { minLength: 3, maxLength: 3 }))
    .map(([cols, dirs]) => cols.map((column, i) => ({ column, dir: dirs[i]! }))),
  { freq: 4 },
);
const FACETS = ['name', 'stage', 'approval', 'done', 'owner', 'vendor', 'tags'] as const;

// ---- HTTP helpers ---------------------------------------------------------------------------------------------------

function params(items: FilterItem[], sorts: SortSpec[] | null): Record<string, string> {
  return { filters: encodeFilters(items), ...(sorts ? { sort: sorts.map((s) => `${s.column}:${s.dir}`).join(',') } : {}) };
}

async function pageAll(items: FilterItem[], sorts: SortSpec[] | null, limit: number): Promise<{ rows: RowDTO[]; total: number }> {
  const out: RowDTO[] = [];
  let after: string | null = null;
  let total = -1;
  for (let guard = 0; guard < 300; guard++) {
    const r = await as('alice').get(`/v1/tables/${fx.itemsId}/rows`).query({ ...params(items, sorts), limit: String(limit), ...(after ? { after } : {}) });
    if (r.status !== 200) throw new Error(`rows ${r.status} ${JSON.stringify(r.body)} for ${JSON.stringify(items)}`);
    if (total < 0) total = r.body.total;
    out.push(...(r.body.rows as RowDTO[]));
    after = r.body.nextCursor;
    if (after === null) return { rows: out, total };
  }
  throw new Error('pageAll: no last page');
}

/** Facet buckets keyed by JSON value; '' and null (both "empty") are summed under 'EMPTY'. */
function bucketCounts(values: { value: unknown; count: number }[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const v of values) {
    const k = v.value === null || v.value === '' ? 'EMPTY' : JSON.stringify(v.value);
    m.set(k, (m.get(k) ?? 0) + v.count);
  }
  return m;
}

function oracleBuckets(key: (typeof FACETS)[number], matching: Row[]): Map<string, number> {
  const m = new Map<string, number>();
  const add = (k: string) => m.set(k, (m.get(k) ?? 0) + 1);
  for (const r of matching) {
    const v = r.cells[key] as unknown;
    if (isEmpty(KIND[key], v)) add('EMPTY');
    else if (key === 'tags') for (const tag of v as string[]) add(JSON.stringify(tag));
    else add(JSON.stringify(v));
  }
  return m;
}

// ---- the property ---------------------------------------------------------------------------------------------------

/** WB_ORACLE_SEED replays a failing run; anything but an integer is a mistake worth failing on. */
function oracleSeed(): number | undefined {
  const raw = process.env.WB_ORACLE_SEED;
  if (raw === undefined || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n)) throw new Error(`WB_ORACLE_SEED must be an integer, got "${raw}"`);
  return n;
}

describe('[query] OR-group oracle (spec §12.2)', () => {
  test(
    'random FilterItem[]: rows, total, CSV export and facets agree with the JS evaluator',
    async () => {
      const caseArb = fc.record({
        items: fc.array(itemArb(), { minLength: 0, maxLength: 4 }),
        sorts: sortsArb,
        limit: fc.integer({ min: 15, max: 120 }),
        facet: fc.constantFrom(...FACETS),
      });
      await fc.assert(
        fc.asyncProperty(caseArb, async ({ items, sorts, limit, facet }) => {
          await resetQueryRateBuckets();
          const want = rows.filter((r) => matchItems(items, r.cells)).map((r) => r.id).sort();

          // 1. paged rows and total
          const paged = await pageAll(items, sorts, limit);
          const got = paged.rows.map((r) => r.id);
          expect(new Set(got).size).toBe(got.length);
          expect([...got].sort()).toEqual(want);
          expect(paged.total).toBe(want.length);

          // 2. the export lists the same rows in the same order
          const ex = await as('alice').get(`/v1/tables/${fx.itemsId}/export`).query(params(items, sorts));
          expect(ex.status).toBe(200);
          const csv = parseCsv(String(ex.text)).filter((line) => line.length > 1 || line[0] !== '');
          expect(csv[0]![0]).toBe('ID');
          expect(csv.slice(1).map((line) => line[0])).toEqual(paged.rows.map((r) => r.displayId));

          // 3. the facet ignores every item that mentions its column (whole groups), and applies the rest
          const reduced = items.filter((i) => !mentions(i, facet));
          const fr = await as('alice').get(`/v1/tables/${fx.itemsId}/facets/${fx.columns[facet]!.id}`).query({ filters: encodeFilters(items) });
          expect(fr.status).toBe(200);
          expect(fr.body.partial).toBe(false);
          const matching = rows.filter((r) => matchItems(reduced, r.cells));
          expect(Object.fromEntries(bucketCounts(fr.body.values))).toEqual(Object.fromEntries(oracleBuckets(facet, matching)));
        }),
        // a failure prints fast-check's `seed` and `path`; rerun with WB_ORACLE_SEED=<seed> to reproduce it
        { numRuns: RUNS, endOnFailure: true, ...(oracleSeed() === undefined ? {} : { seed: oracleSeed() }) },
      );
    },
    600_000,
  );
});
