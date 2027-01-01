// Perf scenarios for scripts/perf-explain.mjs (R14) and the SQL template fallback used when B's compiler
// (`compileListSql` / `compileFacetSql`, decision C-3) cannot be imported.
//
// Filters use the frozen `@wb/types` FilterClause ops verbatim. Values that are only known at run time are string
// references (`'$carol'`, `'$firstCustomer'`) filled in by `resolveScenario`. `page: 2` scenarios are keyset second
// pages: the caller reads page 1 and passes its last row as `after`.
//
// Template SQL mirrors B's shape: the generated table is aliased `r`, every statement filters `archived_at is null`,
// identifiers come only from table metadata and must be stored physical names (checked by `ident`),
// and every value is a `$n` parameter.

import { FILTER_OPS, LIMITS, encodeFilters, encodeSort } from '@wb/types';
import { ident } from './rows-sql.mjs';

/** @typedef {import('@wb/types').FilterClause} FilterClause */
/** @typedef {import('@wb/types').SortSpec} SortSpec */
/** @typedef {import('@wb/types').ColumnType} ColumnType */
/**
 * @typedef {{id: string; kind: 'list'|'facet'|'search'|'count'; indexed: boolean; filters: FilterClause[]; sort?: SortSpec;
 *   search?: string; facetColumn?: string; page?: 2; tz?: string; note?: string}} Scenario
 * @typedef {{schema: string; table: string; columns: {key: string; physical: string; type: ColumnType}[]}} TemplateMeta
 */

/** Targets on dev hardware (spec §8): ~300 ms per page, ~500 ms per facet list. Over target is `slow`, not a failure. */
export const TARGET_MS = Object.freeze({ list: 300, search: 300, count: 300, facet: 500 });

const ROW_NO_DESC = { column: 'row_no', dir: 'desc' };

/** @type {readonly Scenario[]} */
export const SCENARIOS = Object.freeze([
  // list filters (indexed: a Seq Scan on the data table fails the run)
  { id: 'default_page', kind: 'list', indexed: true, filters: [], sort: ROW_NO_DESC, note: 'default order walks unique(row_no) backwards' },
  { id: 'stage_in', kind: 'list', indexed: true, filters: [{ column: 'stage', op: 'in', value: ['s03'] }] },
  { id: 'amount_between', kind: 'list', indexed: true, filters: [{ column: 'amount', op: 'between', value: [100, 1100] }] },
  { id: 'price_gt', kind: 'list', indexed: true, filters: [{ column: 'price', op: 'gt', value: 49500 }] },
  { id: 'due_between', kind: 'list', indexed: true, filters: [{ column: 'due', op: 'between', value: ['2024-03-01', '2024-03-07'] }] },
  { id: 'due_last_7_days', kind: 'list', indexed: true, filters: [{ column: 'due', op: 'eq', value: { relative: 'last_7_days' } }], tz: 'Asia/Kolkata' },
  { id: 'seen_at_day', kind: 'list', indexed: true, filters: [{ column: 'seen_at', op: 'between', value: ['2024-01-05T00:00:00Z', '2024-01-05T23:59:59Z'] }], note: 'seeded seen_at spans 2024-01-01 + g seconds (~11.6 days for 1M rows)' },
  { id: 'name_eq', kind: 'list', indexed: true, filters: [{ column: 'name', op: 'eq', value: 'w1234 81dc9bdb52d04dc20036dbd8313ed055' }] },
  { id: 'name_contains', kind: 'list', indexed: true, filters: [{ column: 'name', op: 'contains', value: 'w1234' }] },
  { id: 'email_starts', kind: 'list', indexed: true, filters: [{ column: 'email', op: 'starts', value: 'user123' }] },
  { id: 'notes_contains', kind: 'list', indexed: true, filters: [{ column: 'notes', op: 'contains', value: 'fe7ecc4de28b2c83' }], note: 'long_text has a trigram index (spec §2.3); not in the plan list, added so every PERF column is covered' },
  { id: 'tags_has_any', kind: 'list', indexed: true, filters: [{ column: 'tags', op: 'has_any', value: ['t01'] }] },
  { id: 'owner_in', kind: 'list', indexed: true, filters: [{ column: 'owner', op: 'in', value: ['$carol'] }] },
  { id: 'customer_in', kind: 'list', indexed: true, filters: [{ column: 'customer', op: 'in', value: ['$firstCustomer'] }] },
  { id: 'stage_and_amount', kind: 'list', indexed: true, filters: [{ column: 'stage', op: 'in', value: ['s03'] }, { column: 'amount', op: 'between', value: [100, 5100] }] },
  // sorts: first page and a keyset second page
  { id: 'sort_amount_asc', kind: 'list', indexed: true, filters: [], sort: { column: 'amount', dir: 'asc' } },
  { id: 'sort_amount_asc_page2', kind: 'list', indexed: true, filters: [], sort: { column: 'amount', dir: 'asc' }, page: 2 },
  { id: 'sort_due_desc', kind: 'list', indexed: true, filters: [], sort: { column: 'due', dir: 'desc' } },
  { id: 'sort_due_desc_page2', kind: 'list', indexed: true, filters: [], sort: { column: 'due', dir: 'desc' }, page: 2 },
  // search, facets, count
  { id: 'search_w4242', kind: 'search', indexed: true, filters: [], search: 'w4242' },
  { id: 'facet_stage_amount', kind: 'facet', indexed: true, filters: [{ column: 'amount', op: 'between', value: [100, 5100] }], facetColumn: 'stage' },
  { id: 'facet_owner', kind: 'facet', indexed: true, filters: [], facetColumn: 'owner' },
  { id: 'count_total', kind: 'count', indexed: true, filters: [{ column: 'stage', op: 'in', value: ['s03'] }], note: `exact total (capped at LIMITS.exactCountMax + 1); the unfiltered total is the reltuples estimate` },
  // reported only: the planner may legitimately scan
  { id: 'urgent_true', kind: 'list', indexed: false, filters: [{ column: 'urgent', op: 'is_true' }], note: '10% of rows' },
  { id: 'urgent_false', kind: 'list', indexed: false, filters: [{ column: 'urgent', op: 'is_false' }], note: '90% of rows' },
  { id: 'doc_is_empty', kind: 'list', indexed: false, filters: [{ column: 'doc', op: 'is_empty' }], note: 'file has no index; every row is empty' },
  { id: 'facet_name', kind: 'facet', indexed: false, filters: [], facetColumn: 'name', note: '50k distinct values, no filter' },
].map((s) => Object.freeze(s)));

// ---------------------------------------------------------------------------------------------------------------

/** Deep copy of `s` with `'$name'` references replaced from `refs`; throws on a missing reference. */
export function resolveScenario(s, refs) {
  const fill = (v) => {
    if (typeof v === 'string' && v.startsWith('$')) {
      const k = v.slice(1);
      if (!refs || typeof refs[k] !== 'string') throw new Error(`scenario ${s.id}: unresolved reference ${v}`);
      return refs[k];
    }
    if (Array.isArray(v)) return v.map(fill);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)]));
    return v;
  };
  return fill(s);
}

/** Parameter cast per column type (A's physical types, spec §2.3). */
const CAST = {
  text: 'text', email: 'text', url: 'text', phone: 'text', long_text: 'text', single_select: 'text', status: 'text',
  number: 'numeric', currency: 'numeric', auto_number: 'bigint', date: 'date', datetime: 'timestamptz',
  created_at: 'timestamptz', updated_at: 'timestamptz', checkbox: 'boolean',
  member: 'uuid', link: 'uuid', created_by: 'uuid', updated_by: 'uuid', multi_select: 'text', file: 'jsonb',
};
const TEXT_TYPES = new Set(['text', 'email', 'url', 'phone', 'long_text']);

/** [from, toExclusive) SQL date expressions per relative date (session time zone). */
const RELATIVE = {
  today: ['current_date', 'current_date + 1'],
  yesterday: ['current_date - 1', 'current_date'],
  last_7_days: ['current_date - 6', 'current_date + 1'],
  last_30_days: ['current_date - 29', 'current_date + 1'],
  this_week: ["date_trunc('week', current_date)::date", "date_trunc('week', current_date)::date + 7"],
  this_month: ["date_trunc('month', current_date)::date", "(date_trunc('month', current_date) + interval '1 month')::date"],
  last_month: ["(date_trunc('month', current_date) - interval '1 month')::date", "date_trunc('month', current_date)::date"],
  this_year: ["date_trunc('year', current_date)::date", "(date_trunc('year', current_date) + interval '1 year')::date"],
};
const isRelative = (v) => v && typeof v === 'object' && !Array.isArray(v) && typeof v.relative === 'string';
function relative(v) {
  const r = RELATIVE[v.relative];
  if (!r) throw new Error(`unknown relative date ${JSON.stringify(v.relative)}`);
  return r;
}

const likeEscape = (s) => String(s).replace(/[\\%_]/g, (c) => `\\${c}`);

function builder() {
  const parameters = [];
  const p = (value, cast) => {
    parameters.push(value);
    return `$${parameters.length}${cast ? `::${cast}` : ''}`;
  };
  return { parameters, p };
}

function columnOf(meta, key) {
  const c = meta.columns.find((x) => x.key === key);
  if (!c) throw new Error(`unknown column ${JSON.stringify(key)}`);
  return { ...c, ref: `r.${ident(c.physical)}` };
}

function emptySql(c) {
  if (TEXT_TYPES.has(c.type)) return `(${c.ref} is null or ${c.ref} = '')`;
  if (c.type === 'multi_select') return `(${c.ref} is null or ${c.ref} = '{}')`;
  if (c.type === 'file') return `(${c.ref} is null or jsonb_array_length(${c.ref}) = 0)`;
  return `${c.ref} is null`;
}

function clauseSql(meta, f, p) {
  const c = columnOf(meta, f.column);
  const allowed = FILTER_OPS[c.type];
  if (!allowed || !allowed.includes(f.op)) throw new Error(`op ${f.op} is not allowed for ${c.type} column ${f.column}`);
  const cast = CAST[c.type];
  const orEmpty = (sql) => `(${emptySql(c)} or not (${sql}))`;
  const like = (pattern) => `${c.ref} ilike ${p(pattern)} escape '\\'`;
  const v = f.value;
  switch (f.op) {
    case 'contains': return like(`%${likeEscape(v)}%`);
    case 'not_contains': return orEmpty(like(`%${likeEscape(v)}%`));
    case 'starts': return like(`${likeEscape(v)}%`);
    case 'ends': return like(`%${likeEscape(v)}`);
    case 'is_empty': return emptySql(c);
    case 'is_not_empty': return `not ${emptySql(c)}`;
    case 'is_true': return `${c.ref} is true`;
    case 'is_false': return `${c.ref} is not true`;
    case 'in': return `${c.ref} = any(${p(v, `${cast}[]`)})`;
    case 'not_in': return orEmpty(`${c.ref} = any(${p(v, `${cast}[]`)})`);
    case 'has_any': return `${c.ref} && ${p(v, 'text[]')}`;
    case 'has_all': return `${c.ref} @> ${p(v, 'text[]')}`;
    case 'has_none': return orEmpty(`${c.ref} && ${p(v, 'text[]')}`);
    case 'gt': return `${c.ref} > ${p(v, cast)}`;
    case 'gte': return `${c.ref} >= ${p(v, cast)}`;
    case 'lt': return `${c.ref} < ${p(v, cast)}`;
    case 'lte': return `${c.ref} <= ${p(v, cast)}`;
    case 'eq':
    case 'neq': {
      let sql;
      if (TEXT_TYPES.has(c.type)) sql = like(likeEscape(v)); // B: text eq is an escaped ilike so the trigram index serves it
      else if (isRelative(v)) { const [lo, hi] = relative(v); sql = `${c.ref} >= ${lo} and ${c.ref} < ${hi}`; }
      else sql = `${c.ref} = ${p(v, cast)}`;
      return f.op === 'eq' ? sql : orEmpty(sql);
    }
    case 'between': {
      if (isRelative(v)) { const [lo, hi] = relative(v); return `${c.ref} >= ${lo} and ${c.ref} < ${hi}`; }
      if (!Array.isArray(v) || v.length !== 2) throw new Error(`between on ${f.column} needs [lo, hi]`);
      const [lo, hi] = v;
      if (!isRelative(lo) && !isRelative(hi)) return `${c.ref} between ${p(lo, cast)} and ${p(hi, cast)}`;
      const loSql = isRelative(lo) ? `${c.ref} >= ${relative(lo)[0]}` : `${c.ref} >= ${p(lo, cast)}`;
      const hiSql = isRelative(hi) ? `${c.ref} < ${relative(hi)[1]}` : `${c.ref} <= ${p(hi, cast)}`;
      return `${loSql} and ${hiSql}`;
    }
    default: throw new Error(`op ${f.op} is not allowed for ${c.type} column ${f.column}`);
  }
}

/**
 * Parameterised SQL for a resolved scenario against a generated table (fallback when B's compiler is not importable).
 * list/search: `select r.id, r.row_no, <columns> from <t> r where r.archived_at is null and <preds> order by <sort>, r.id limit 100`;
 * facet: `… group by 1 order by count(*) desc, 1 asc nulls last limit 200` (filters on the facet column itself are
 * skipped, as B's facets do); count: exact count capped at `LIMITS.exactCountMax + 1`.
 * @param {TemplateMeta} meta @param {Scenario} s @param {{after?: {value: unknown; id: string}}} [opts]
 * @returns {{sql: string; parameters: unknown[]}}
 */
export function templateSql(meta, s, opts = {}) {
  const from = `${ident(meta.schema)}.${ident(meta.table)} r`;
  const { parameters, p } = builder();
  const preds = ['r.archived_at is null'];
  for (const f of s.filters) if (!(s.kind === 'facet' && f.column === s.facetColumn)) preds.push(clauseSql(meta, f, p));
  if (s.search) preds.push(`r.search_text ilike ${p(`%${likeEscape(s.search)}%`)} escape '\\'`);

  if (s.kind === 'facet') {
    const c = columnOf(meta, s.facetColumn);
    const where = preds.join(' and ');
    if (c.type === 'multi_select') {
      return { sql: `select u.v, count(*) as n from ${from} cross join lateral unnest(coalesce(nullif(${c.ref}, '{}'), '{NULL}'::text[])) u(v) where ${where} group by 1 order by count(*) desc, 1 asc nulls last limit ${LIMITS.facetDefault}`, parameters };
    }
    return { sql: `select ${c.ref} as v, count(*) as n from ${from} where ${where} group by 1 order by count(*) desc, 1 asc nulls last limit ${LIMITS.facetDefault}`, parameters };
  }
  if (s.kind === 'count') {
    return { sql: `select count(*) as n from (select 1 from ${from} where ${preds.join(' and ')} limit ${LIMITS.exactCountMax + 1}) x`, parameters };
  }

  const sort = s.sort ?? ROW_NO_DESC;
  const dir = sort.dir === 'asc' ? 'asc' : 'desc';
  let key, keyCast, nulls;
  if (sort.column === 'row_no') { key = 'r.row_no'; keyCast = 'bigint'; nulls = ''; }
  else { const c = columnOf(meta, sort.column); key = c.ref; keyCast = CAST[c.type]; nulls = ' nulls last'; }
  if (s.page === 2) {
    if (!opts.after || opts.after.id == null) throw new Error(`scenario ${s.id}: page 2 needs opts.after (the last row of page 1)`);
    preds.push(`(${key}, r.id) ${dir === 'asc' ? '>' : '<'} (${p(opts.after.value, keyCast)}, ${p(opts.after.id, 'uuid')})`);
  }
  const cols = ['r.id', 'r.row_no', ...meta.columns.map((c) => `r.${ident(c.physical)}`)].join(', ');
  return { sql: `select ${cols} from ${from} where ${preds.join(' and ')} order by ${key} ${dir}${nulls}, r.id ${dir} limit ${LIMITS.pageSizeDefault}`, parameters };
}

/**
 * The sort key of a page-1 row as B's cursor value: numbers as numbers, everything else as the text Postgres returned
 * (read dates/timestamps as text, not JS Dates). `type` is the column type, or 'auto_number' for row_no.
 */
export function cursorValue(type, raw) {
  if (raw == null) return null;
  if (['number', 'currency', 'auto_number'].includes(type)) return Number(raw);
  return String(raw);
}

/** `ListRowsQuery` / `FacetQuery` for B's compiler. */
export function compilerQuery(s, opts = {}) {
  const q = { filters: s.filters };
  if (s.search) q.search = s.search;
  if (s.tz) q.tz = s.tz;
  if (s.kind === 'facet') return { ...q, limit: LIMITS.facetDefault };
  if (s.sort) q.sort = s.sort;
  if (opts.after) q.after = opts.after;
  return { ...q, limit: LIMITS.pageSizeDefault };
}

/**
 * The `/v1` request for a scenario: `GET /v1/tables/:id/rows` (list, search, count) or `/facets/:columnId`.
 * @param {string} tableId @param {Record<string, string>} columnIds key → column id @param {Scenario} s
 * @param {{after?: string}} [opts] after = the API's own nextCursor
 * @returns {{path: string; params: URLSearchParams; url: string}}
 */
export function apiRequest(tableId, columnIds, s, opts = {}) {
  const params = new URLSearchParams();
  params.set('filters', encodeFilters(s.filters));
  if (s.search) params.set('search', s.search);
  if (s.tz) params.set('tz', s.tz);
  let path;
  if (s.kind === 'facet') {
    const col = columnIds[s.facetColumn];
    if (!col) throw new Error(`scenario ${s.id}: no column id for ${s.facetColumn}`);
    path = `/v1/tables/${encodeURIComponent(tableId)}/facets/${encodeURIComponent(col)}`;
    params.set('limit', String(LIMITS.facetDefault));
  } else {
    path = `/v1/tables/${encodeURIComponent(tableId)}/rows`;
    if (s.sort) params.set('sort', encodeSort(s.sort));
    if (opts.after) params.set('after', opts.after);
    params.set('limit', String(s.kind === 'count' ? 1 : LIMITS.pageSizeDefault));
  }
  return { path, params, url: `${path}?${params}` };
}
