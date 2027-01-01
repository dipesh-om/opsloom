import {
  LIMITS,
  type AccessLevel,
  type ColumnTypeDescriptor,
  type FacetQuery,
  type ListRowsQuery,
  type SqlPredicate,
  type TableMeta,
} from '@wb/types';
import { CompiledQuery, DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, sql, type Expression, type RawBuilder, type SqlBool } from 'kysely';
import { predicateSql } from '../../../common/access/predicate';
import { PlatformError } from '../../../common/errors';
import { tableRef } from '../../tables/ddl/physical';
import { tableHasRuleIssues } from '../row-mapper';
import type { PhysicalColumnDTO } from '../../tables/table-catalog';
import { isHidden, isVisible, scopeWhere, visibleColumns } from './access-scope';
import { behaviourOf, dateText, timestamptzIso, type CompareFamily } from './column-behaviour';
import { compileFilters, escapeLike } from './filter-compiler';
import { compoundPageSql, parseCompoundCursor, parseCursor, sortedPageSql } from './keyset';
import { assertSortList, sortsOf } from './params';
import { countStatement } from './total';
import { memberOf } from './members';
import { readableTitle, selectExprFor, type LinkTarget } from './row-reader';
import { searchWhere } from './search';
import { hiddenColumnError } from './predicate-columns';

// The statement builders (decision C-3): PURE (no Nest, no connection). `QueryService.list`/`facets` execute exactly
// what these return, and scripts/perf-explain.mjs and the 1M-row plan test EXPLAIN the same text. The output is
// positional `$n` SQL plus its parameters: every value (filter values, search terms, the row predicate's params, cursor
// values, the facet limit) is a parameter; only identifiers from table metadata and integer limits are in the text.

export type FacetMode = 'facets' | 'groups';
type FacetKind = ColumnTypeDescriptor['facet']['label'];

export interface CompiledSql {
  sql: string;
  parameters: unknown[];
}

export interface CompileOpts {
  /** Time zone of date filters; default `q.tz`, else UTC. */
  tz?: string;
  /** The "now" of relative dates; default the current time. */
  now?: Date;
  /** The reader's column access; default: every live column is visible (as for the table's owner). */
  columns?: Record<string, AccessLevel>;
  /** The map a search term is matched against (the predicate map, SLH-E1); `columns` when absent. Never used for the select list. */
  searchColumns?: Record<string, AccessLevel>;
  /**
   * Column keys to fetch beyond the visible ones (CE-A3: the masked columns and the status columns their state locks read).
   * Select-only: they never reach a filter, a sort or a facet, which keep using `columns`.
   */
  alsoSelect?: readonly string[];
}

// A Kysely handle that never connects: only its query compiler is used.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const compiler = new Kysely<any>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (k) => new PostgresIntrospector(k),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
});

const compiled = (stmt: RawBuilder<unknown>): CompiledSql => {
  const c = stmt.compile(compiler);
  return { sql: c.sql, parameters: [...c.parameters] };
};

/** The compiled text and parameters as a Kysely query a transaction can run. */
export const toQuery = (c: CompiledSql): CompiledQuery => CompiledQuery.raw(c.sql, c.parameters);

const allVisible = (meta: TableMeta): Record<string, AccessLevel> =>
  Object.fromEntries([...meta.columnsByKey.values()].filter((c) => !c.isSystem && !c.deletedAt).map((c) => [c.key, 'edit' as AccessLevel]));

// ---- list ----

/** One predicate, or several ANDed in order (the export reads under `rowPredicate.export` AND `rowPredicate.view`). */
type Predicates = SqlPredicate | null | readonly (SqlPredicate | null)[];
const predicateList = (p: Predicates): SqlPredicate[] => (Array.isArray(p) ? p : [p]).filter((x): x is SqlPredicate => x !== null);

/**
 * The row filter of a page: `(archived_at is null [and scope…] and filters [and search])` over alias `r`. It carries NO
 * schema-version guard: the statements that run it (`listStatement`, `countSource`) AND their table's guard into the
 * outermost WHERE themselves.
 */
export function listWhere(meta: TableMeta, q: ListRowsQuery, predicate: Predicates, opts: CompileOpts = {}): Expression<SqlBool> {
  const columns = opts.columns ?? allVisible(meta);
  const filterExpr = compileFilters(meta, q.filters, { tz: opts.tz ?? q.tz ?? 'UTC', now: opts.now ?? new Date() });
  const searchExpr = q.search ? sql<SqlBool>` and ${searchWhere(meta, q.search, opts.searchColumns ?? columns)}` : sql``;
  const scopeExpr = predicateList(predicate).map((p) => sql<SqlBool>` and ${predicateSql(p)}`);
  const idsExpr = q.rowIds ? sql<SqlBool>` and r.id = any(${sql.val(q.rowIds)}::uuid[])` : sql``;
  return sql<SqlBool>`(r.archived_at is null${sql.join(scopeExpr, sql``)} and ${filterExpr}${searchExpr}${idsExpr})`;
}

/**
 * One page: `q.sort` or `q.sorts` (default `row_no desc`), keyset `q.after`, `q.limit` rows (+1 to know whether there is a next page),
 * the visible columns of `opts.columns`. The row scope is embedded only through `predicateSql`.
 */
export function compileListSql(meta: TableMeta, q: ListRowsQuery, predicate: SqlPredicate | null, opts: CompileOpts = {}): CompiledSql {
  return compiled(listStatement(meta, q, predicate, opts));
}

/** The bounded exact-count statement of `total` (total.ts): the page's own `listWhere`, limited to `cap + 1` rows. */
export function compileCountSql(meta: TableMeta, q: ListRowsQuery, predicate: Predicates, cap: number, opts: CompileOpts = {}): CompiledSql {
  const src = countSource(meta, q, predicate, opts);
  return compiled(countStatement(src.rel, src.where, cap));
}

/**
 * What the total strategy (total.ts) runs: the quoted table name (also for `to_regclass`) and the page's own `where`
 * ANDed with the table's schema-version guard, so the count and the planner estimate assert the schema version too.
 */
export function countSource(meta: TableMeta, q: ListRowsQuery, predicate: Predicates, opts: CompileOpts = {}): { rel: string; where: Expression<SqlBool> } {
  const { rel, guard } = tableRef(meta);
  return { rel: rel.compile(compiler).sql, where: sql<SqlBool>`(${listWhere(meta, q, predicate, opts)} and ${guard})` };
}

/** `compileListSql`'s statement as a Kysely builder; the CSV export's batches run it with both of their predicates. */
export function listStatement(meta: TableMeta, q: ListRowsQuery, predicate: Predicates, opts: CompileOpts = {}): RawBuilder<Record<string, unknown>> {
  const columns = opts.columns ?? allVisible(meta);
  const sorts = sortsOf(q);
  assertSortList(sorts);
  const limit = q.limit ?? LIMITS.pageSizeDefault;
  const selects = [
    sql.ref('r.id'),
    sql.ref('r.row_no'),
    sql.ref('r.version'),
    sql.ref('r.created_at'),
    sql.ref('r.created_by'),
    sql.ref('r.updated_at'),
    sql.ref('r.updated_by'),
    sql.ref('r.archived_at'),
    ...(tableHasRuleIssues(meta) ? [sql.ref('r._rule_issues')] : []),
    ...visibleColumns(meta, { columns }).map((c) => selectExprFor(c)),
    ...(opts.alsoSelect ?? [])
      .filter((k) => !isVisible(columns, k))
      .flatMap((k) => {
        const c = meta.columnsByKey.get(k);
        return c && !c.isSystem && !c.deletedAt ? [selectExprFor(c)] : [];
      }),
  ];
  const { rel: from, guard } = tableRef(meta);
  // every segment's where carries the guard: a null-tail page runs only one segment, a two-segment page evaluates it first
  const base = sql<SqlBool>`(${listWhere(meta, q, predicate, opts)} and ${guard})`;
  if (sorts.length > 1) {
    const cursor = q.after === undefined ? null : parseCompoundCursor(meta, sorts, q.after);
    return compoundPageSql({ meta, sorts, cursor, fetch: limit + 1, selects, from, base });
  }
  const sort = sorts[0]!;
  const after = q.after === undefined ? null : parseCursor(meta, sort, q.after);
  return sortedPageSql({ meta, sort, after, fetch: limit + 1, selects, from, base });
}

// ---- facets ----

/**
 * The column a facet is asked for: unknown/deleted → `unknown_column`; not visible to the reader (a key missing from
 * the access map fails closed) → `hidden_column`; a type whose descriptor says `facet.supported = false` →
 * `invalid_filter`.
 */
export function facetColumn(meta: TableMeta, key: string, columns: Record<string, AccessLevel>): PhysicalColumnDTO {
  const column = meta.columnsByKey.get(key);
  if (!column || column.deletedAt) throw new PlatformError('unknown_column', `Unknown column: ${key}`, { column: key });
  if (isHidden(columns, key)) throw hiddenColumnError(columns, key);
  if (!behaviourOf(column).facet.supported) throw new PlatformError('invalid_filter', `Column ${key} cannot be faceted`, { column: key });
  return column;
}

/**
 * The grouped value of a cell, by the descriptor's compare family: the cell itself for numeric, uuid and boolean cells
 * (their own type is the value), an ISO string for date and timestamptz, the text with '' folded into null otherwise
 * (text, options, and the elements of an unnested array).
 */
const VALUE_EXPR: Readonly<Partial<Record<CompareFamily, (ref: RawBuilder<unknown>) => RawBuilder<unknown>>>> = {
  numeric: (ref) => ref,
  uuid: (ref) => ref,
  boolean: (ref) => ref,
  date: dateText,
  timestamptz: timestamptzIso,
};
const valueExpr = (d: ColumnTypeDescriptor, ref: RawBuilder<unknown>): RawBuilder<unknown> =>
  (d.facet.unnest ? undefined : VALUE_EXPR[d.storage.compare])?.(ref) ?? sql`nullif(${ref}::text, '')`;

export const choicesOf = (column: PhysicalColumnDTO): { value: string; label: string }[] =>
  ((column.options as { choices?: { value: string; label: string }[] } | null)?.choices ?? []).map((c) => ({ value: c.value, label: c.label }));

const includesCi = (hay: string, needle: string): boolean => hay.toLowerCase().includes(needle.toLowerCase());

/** The value-search (`q`) condition on the cell reference, one strategy per label kind. */
interface ValueSearchCtx {
  meta: TableMeta;
  column: PhysicalColumnDTO;
  target: LinkTarget | undefined;
  /** The target's relation when the value search names it (`facetStatement` also ANDs its guard). */
  targetRel: RawBuilder<unknown> | undefined;
}
type ValueSearch = (c: ValueSearchCtx, ref: RawBuilder<unknown>, v: RawBuilder<unknown>, term: string) => Expression<SqlBool>;
const like = (term: string): string => `%${escapeLike(term)}%`;
const VALUE_SEARCH: Record<FacetKind, ValueSearch> = {
  raw: (_c, _ref, v, term) => sql<SqlBool>`${v}::text ilike ${like(term)} escape '\\'`,
  // an option matches on its label or its stored value
  option: (c, _ref, v, term) => {
    const hits = choicesOf(c.column).filter((o) => includesCi(o.label, term) || includesCi(o.value, term)).map((o) => o.value);
    return sql<SqlBool>`${v} = any(${hits}::text[])`;
  },
  boolean: (_c, ref, _v, term) => {
    const hits = [...(includesCi('Yes', term) ? [true] : []), ...(includesCi('No', term) ? [false] : [])];
    return sql<SqlBool>`${ref} = any(${hits}::boolean[])`;
  },
  // profile name/email of THIS workspace's members only (profiles RLS alone would show anyone sharing any workspace
  // with the reader), then by ids
  member: (c, ref, _v, term) =>
    sql<SqlBool>`${ref} in (select p.id from public.profiles p where ${memberOf(c.meta.table.workspaceId)}
      and (p.full_name ilike ${like(term)} escape '\\' or p.email ilike ${like(term)} escape '\\'))`,
  // the target's titles, in the reader's target scope and only if they may see the title column; else nothing matches
  link: (c, ref, _v, term) => {
    const title = readableTitle(c.target);
    if (!c.target || !title) return sql<SqlBool>`false`;
    const scope = scopeWhere(c.target.access, 'view');
    // the target's guard is ANDed into the facet statement's outermost WHERE (`facetStatement`), not into this subquery
    const rel = c.targetRel!;
    return sql<SqlBool>`${ref} in (select r.id from ${rel} as r where ${sql.ref(`r.${title.physicalName}`)}::text ilike ${like(term)} escape '\\'${scope ? sql` and ${scope}` : sql``})`;
  },
};

export interface FacetCompileOpts extends CompileOpts {
  mode?: FacetMode;
  /** The facet column's link target (label 'link' only). */
  target?: LinkTarget | undefined;
}

/** The single facet statement: `select v, n` over the grouped cells, ordered and limited (`opts.mode`: 'facets' excludes the column's own filter and orders by count; 'groups' keeps every filter and orders by value). */
export function facetStatement(meta: TableMeta, column: PhysicalColumnDTO, q: FacetQuery, predicate: SqlPredicate | null, opts: FacetCompileOpts = {}): RawBuilder<{ v: unknown; n: number }> {
  const mode = opts.mode ?? 'facets';
  const columns = opts.columns ?? allVisible(meta);
  const d = behaviourOf(column);
  const desc = d.facet;
  const { rel, guard } = tableRef(meta);
  const cell = sql.ref(`r.${column.physicalName}`);
  // multi_select: one row per element; an empty array counts as one null ("(Empty)")
  const from = desc.unnest
    ? sql`${rel} as r cross join lateral unnest(coalesce(nullif(${cell}, '{}'::text[]), array[null]::text[])) as u(v)`
    : sql`${rel} as r`;
  const cellExpr = desc.unnest ? sql.ref('u.v') : cell;
  const v = valueExpr(d, cellExpr);

  const filters = compileFilters(meta, q.filters, { tz: opts.tz ?? q.tz ?? 'UTC', now: opts.now ?? new Date(), ...(mode === 'facets' ? { excludeColumn: column.key } : {}) });
  const term = q.q;
  // one guard per table named: the root, plus the link target when the value search names it (and it is another table)
  const namesTarget = !!term && desc.label === 'link' && !!opts.target && !!readableTitle(opts.target);
  const { rel: targetRel, guard: targetGuard } = tableRef(opts.target?.meta ?? meta);
  const ctx: ValueSearchCtx = { meta, column, target: opts.target, targetRel: namesTarget ? targetRel : undefined };
  const where = [
    sql<SqlBool>`r.archived_at is null`,
    ...(predicate ? [predicateSql(predicate)] : []),
    filters,
    ...(q.search ? [searchWhere(meta, q.search, opts.searchColumns ?? columns)] : []),
    ...(q.rowIds ? [sql<SqlBool>`r.id = any(${sql.val(q.rowIds)}::uuid[])`] : []),
    ...(term ? [VALUE_SEARCH[desc.label](ctx, cellExpr, v, term)] : []),
    guard,
    ...(namesTarget && opts.target!.meta.table.id !== meta.table.id ? [targetGuard] : []),
  ];
  const limit = q.limit ?? LIMITS.facetDefault;
  // groups: option position (values not in the list after it), then value; (Empty) last either way
  const positions = desc.label === 'option' ? choicesOf(column).map((o) => o.value) : [];
  const order =
    mode === 'facets'
      ? sql`g.n desc, g.v asc nulls last`
      : positions.length > 0
        ? sql`(g.v is null), array_position(${positions}::text[], g.v) asc nulls last, g.v asc`
        : sql`g.v asc nulls last`;
  return sql<{ v: unknown; n: number }>`
    select g.v, g.n from (
      select ${v} as v, count(*)::int as n from ${from}
      where ${sql.join(where, sql` and `)}
      group by 1
    ) g order by ${order} limit ${limit}`;
}

/**
 * The facet of `columnKey`: every other filter applies (the column's own is excluded in `facets` mode; `groups` mode keeps
 * all of them). Throws unknown_column / hidden_column / invalid_filter like `facetColumn`.
 */
export function compileFacetSql(meta: TableMeta, columnKey: string, q: FacetQuery, predicate: SqlPredicate | null, opts: FacetCompileOpts = {}): CompiledSql {
  const column = facetColumn(meta, columnKey, opts.columns ?? allVisible(meta));
  return compiled(facetStatement(meta, column, q, predicate, opts));
}
