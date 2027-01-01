import { isFilterGroup, type ColumnTypeDescriptor, type FilterClause, type FilterItem, type FilterOp, type RelativeDate, type TableMeta } from '@wb/types';
import { sql, type Expression, type RawBuilder, type SqlBool } from 'kysely';
import { behaviourOf, BIGINT_MAX, BIGINT_MIN, castFor, isIntegerStorage } from './column-behaviour';
import { resolveRelativeRange, type RelativeRange } from './relative-dates';

// Compiles FilterClause[] (already validated by params.ts — parseListRowsParams/validateClauses over HTTP and for saved
// views; direct QueryService callers are trusted for op and value shape) into one SqlBool expression, every clause AND-ed. (Rev 7 H10, OCP) no switch/case on column.type:
// dispatch is by the operator (a plain switch is fine — 01 Global Constraints only forbids branching on the column
// type) and by behaviourOf(column).storage.compare (Track M notes "For B" — the cast family), so a new
// registered column type only needs a compiler for its compare family, never a new branch keyed on its type name.
// Every compare family has a compiler: text_ci (text, long_text, email, url, phone, single_select, status), numeric,
// date, timestamptz, uuid, boolean, text_array and none (file: jsonb list emptiness). Within text_ci, option columns
// (single_select, status: isExactOptionColumn) compare the raw column so their (c, id) btree applies.

export interface CompileOpts {
  /** The viewer's IANA zone (relative dates, Task 4). */
  tz: string;
  /** Injected "now" (relative dates, Task 4; tests override via QueryService's clock). */
  now: Date;
  /** Drops every clause on this column (facets' cascading exclusion, Task 9). */
  excludeColumn?: string;
  /** The SQL alias of the table the column belongs to (default `r`); the report compiler uses `j1..j5` for joined tables. */
  alias?: string;
  /**
   * When set, a relative date renders as SQL bounds (evaluated at query/refresh time, never frozen) instead of the constant
   * bounds of `resolveRelativeRange`; the report compiler passes `relativeRangeSql`. Only date and timestamptz columns ask.
   */
  relativeSql?: (rel: RelativeDate, family: 'date' | 'timestamptz') => { from: string; to: string };
}

type CompareFamily = ColumnTypeDescriptor['storage']['compare'];
type Storage = ColumnTypeDescriptor['storage'];
/** `exact`: the column holds only exact option strings (see `isExactOptionColumn`), so text_ci compares the raw column. */
type CompareCompiler = (col: RawBuilder<unknown>, op: FilterOp, value: unknown, opts: CompileOpts, storage: Storage, exact: boolean) => RawBuilder<SqlBool>;

/**
 * single_select and status store exact option keys (single_select: the validator plus A's ck_<id>_opts CHECK; status:
 * engine-written state keys, CHECK once D's syncStatusOptions sets the states), so their filters compare the raw column (`col = any($1::text[])`): A's `(c, id)` btree serves that, but not `lower(col)`.
 * Derived from the descriptor (no switch on the column type): a text_ci column whose facet label is 'option'. Free-text
 * types (text, email, url, phone, long_text: facet 'raw') keep case-insensitive semantics.
 */
function isExactOptionColumn(d: ColumnTypeDescriptor): boolean {
  return d.storage.compare === 'text_ci' && d.facet.label === 'option';
}

/**
 * The list/emptiness ops of an exact-option column: raw equality. Empty stays `null or ''` like every text_ci column
 * (and facets.ts's `nullif(c, '')` "(Empty)" bucket): a status column has no ck_*_opts until D's syncStatusOptions
 * sets its states, so '' is not excluded by the database. Both halves are btree Index Conds (BitmapOr), so the fold
 * costs one extra index probe, not a seq scan.
 */
function compileExactOptionClause(col: RawBuilder<unknown>, op: FilterOp, value: unknown): RawBuilder<SqlBool> | undefined {
  const empty = sql<SqlBool>`(${col} is null or ${col} = '')`;
  const inList = (values: readonly unknown[]): RawBuilder<SqlBool> => {
    const nonNull = values.filter((v): v is string => v !== null);
    const parts: RawBuilder<SqlBool>[] = [];
    if (nonNull.length > 0) parts.push(sql<SqlBool>`${col} = any(${sql.val(nonNull)}::text[])`);
    if (values.includes(null)) parts.push(empty);
    return parts.length === 0 ? sql<SqlBool>`false` : sql<SqlBool>`(${sql.join(parts, sql` or `)})`;
  };
  switch (op) {
    case 'eq':
      return sql<SqlBool>`${col} = ${sql.val(value as string)}`;
    case 'neq':
      return sql<SqlBool>`(${col} is null or ${col} <> ${sql.val(value as string)})`; // '' <> value already holds
    case 'in':
      return inList(value as unknown[]);
    case 'not_in': {
      const list = value as unknown[];
      // empty cells are included unless the list itself names (Empty)
      return list.includes(null) ? sql<SqlBool>`(not ${empty} and not (${inList(list)}))` : sql<SqlBool>`(${empty} or not (${inList(list)}))`;
    }
    case 'is_empty':
      return empty;
    case 'is_not_empty':
      return sql<SqlBool>`(${col} is not null and ${col} <> '')`;
    default:
      return undefined; // contains/starts/ends: the shared text compilers (ilike)
  }
}

/** `%`, `_` and `\` are LIKE metacharacters; escaping them keeps `contains`/`starts`/`ends` literal (plan Task 3). */
export function escapeLike(v: string): string {
  return v.replace(/[\\%_]/g, (m) => `\\${m}`);
}

/** `col ilike <pattern> escape '\'`, so the trigram index applies and metacharacters in the value are literal. */
function ilike(col: RawBuilder<unknown>, pattern: string): RawBuilder<SqlBool> {
  return sql<SqlBool>`${col} ilike ${pattern} escape '\\'`;
}

/**
 * The empty-inclusive negation of a text comparison (01 Global Constraints: `neq`, `not_contains`, `not_in` include
 * empty cells): `(col is null or col = '' or not (<positive>))`.
 */
function negText(col: RawBuilder<unknown>, positive: RawBuilder<SqlBool>): RawBuilder<SqlBool> {
  return sql<SqlBool>`(${col} is null or ${col} = '' or not (${positive}))`;
}

/** `in`'s positive match: case-insensitive membership in the non-null values, plus the empty branch when `null` ("(Empty)") is listed. */
function textInList(col: RawBuilder<unknown>, values: readonly unknown[]): RawBuilder<SqlBool> {
  const nonNull = values.filter((v): v is string => v !== null).map((v) => v.toLowerCase());
  const parts: RawBuilder<SqlBool>[] = [];
  if (nonNull.length > 0) parts.push(sql<SqlBool>`lower(${col}) = any(${sql.val(nonNull)}::text[])`);
  if (values.includes(null)) parts.push(sql<SqlBool>`(${col} is null or ${col} = '')`);
  return parts.length === 0 ? sql<SqlBool>`false` : sql<SqlBool>`(${sql.join(parts, sql` or `)})`;
}

/**
 * `not_in`: empty cells are included (01 Global Constraints) unless the list itself names "(Empty)" (`null`), in which
 * case empty cells are excluded like any other listed value.
 */
function notInList(col: RawBuilder<unknown>, values: readonly unknown[]): RawBuilder<SqlBool> {
  if (!values.includes(null)) return negText(col, textInList(col, values));
  const nonNull = values.filter((v): v is string => v !== null).map((v) => v.toLowerCase());
  if (nonNull.length === 0) return sql<SqlBool>`(${col} is not null and ${col} <> '')`;
  return sql<SqlBool>`(${col} is not null and ${col} <> '' and not (lower(${col}) = any(${sql.val(nonNull)}::text[])))`;
}

/** TEXT_OPS, shared by every 'text_ci' column (text, long_text, email, url, phone, single_select, status). */
function compileTextClause(col: RawBuilder<unknown>, op: FilterOp, value: unknown): RawBuilder<SqlBool> {
  switch (op) {
    case 'contains':
      return ilike(col, `%${escapeLike(value as string)}%`);
    case 'not_contains':
      return negText(col, ilike(col, `%${escapeLike(value as string)}%`));
    case 'starts':
      return ilike(col, `${escapeLike(value as string)}%`);
    case 'ends':
      return ilike(col, `%${escapeLike(value as string)}`);
    case 'eq':
      return sql<SqlBool>`lower(${col}) = lower(${sql.val(value as string)})`;
    case 'neq':
      return negText(col, sql<SqlBool>`lower(${col}) = lower(${sql.val(value as string)})`);
    case 'is_empty':
      return sql<SqlBool>`(${col} is null or ${col} = '')`;
    case 'is_not_empty':
      return sql<SqlBool>`(${col} is not null and ${col} <> '')`;
    case 'in':
      return textInList(col, value as unknown[]);
    case 'not_in':
      return notInList(col, value as unknown[]);
    default:
      throw new Error(`filter-compiler: text_ci does not support op ${JSON.stringify(op)}`);
  }
}

type RangeFamily = 'numeric' | 'date' | 'timestamptz';

const identity = (v: unknown): unknown => v;
/** A zone-less ISO datetime means UTC (params.ts, same rule as the cell validator), not the session's TimeZone. */
const utcIfZoneless = (v: unknown): unknown => (typeof v === 'string' && !/(Z|[+-]\d{2}:\d{2})$/.test(v) ? `${v}Z` : v);

/** Per range family: value normalisation (the bound-parameter cast is castFor(family)), and which half-open bounds of a RelativeRange apply. */
const RANGE_FAMILIES: Readonly<
  Record<RangeFamily, { norm: (v: unknown) => unknown; from: (r: RelativeRange) => string; to: (r: RelativeRange) => string }>
> = {
  numeric: { norm: identity, from: () => '', to: () => '' }, // numbers never carry a relative value (params.ts rejects it)
  date: { norm: identity, from: (r) => r.fromDate, to: (r) => r.toDate },
  timestamptz: { norm: utcIfZoneless, from: (r) => r.fromTs, to: (r) => r.toTs },
};

const isRelativeValue = (v: unknown): v is { relative: RelativeDate } => typeof v === 'object' && v !== null && !Array.isArray(v) && 'relative' in v;

/**
 * RANGE_OPS (number, currency, date, datetime, auto_number, created_at, updated_at) for one compare family. A relative
 * `eq` is the half-open `col >= from and col < to`; in `between` a relative low end takes `from` (inclusive) and a
 * relative high end takes `to` (exclusive); an absolute `between` is inclusive at both ends (a plain date's upper bound
 * is the whole day, a plain datetime is an instant). `neq` (and a relative `neq`) include empty cells.
 * A relative `lt` is before the range, `gte` from its start, `lte` through its end and `gt` after it.
 */
function rangeCompiler(family: RangeFamily): CompareCompiler {
  const { norm, from, to } = RANGE_FAMILIES[family];
  const cast = sql.raw(castFor(family));
  const lit = (v: unknown): RawBuilder<unknown> => sql`${sql.val(norm(v))}${cast}`;
  return (col, op, value, opts, storage) => {
    // An integer-typed column (auto_number: bigint) binds ::bigint so its btree stays usable; see integerCompiler.
    if (isIntegerStorage(storage)) return compileIntegerClause(col, op, value);
    const bound = (v: { relative: RelativeDate }, side: 'from' | 'to'): RawBuilder<unknown> => {
      if (opts.relativeSql) return sql.raw(opts.relativeSql(v.relative, family as 'date' | 'timestamptz')[side]);
      const r = resolveRelativeRange(v.relative, opts.tz, opts.now);
      return lit(side === 'from' ? from(r) : to(r));
    };
    const inRange = (v: { relative: RelativeDate }): RawBuilder<SqlBool> => sql<SqlBool>`(${col} >= ${bound(v, 'from')} and ${col} < ${bound(v, 'to')})`;
    switch (op) {
      case 'eq':
        return isRelativeValue(value) ? inRange(value) : sql<SqlBool>`${col} = ${lit(value)}`;
      case 'neq':
        return sql<SqlBool>`(${col} is null or not (${isRelativeValue(value) ? inRange(value) : sql<SqlBool>`${col} = ${lit(value)}`}))`;
      case 'gt':
        return isRelativeValue(value) ? sql<SqlBool>`${col} >= ${bound(value, 'to')}` : sql<SqlBool>`${col} > ${lit(value)}`;
      case 'gte':
        return isRelativeValue(value) ? sql<SqlBool>`${col} >= ${bound(value, 'from')}` : sql<SqlBool>`${col} >= ${lit(value)}`;
      case 'lt':
        return isRelativeValue(value) ? sql<SqlBool>`${col} < ${bound(value, 'from')}` : sql<SqlBool>`${col} < ${lit(value)}`;
      case 'lte':
        return isRelativeValue(value) ? sql<SqlBool>`${col} < ${bound(value, 'to')}` : sql<SqlBool>`${col} <= ${lit(value)}`;
      case 'between': {
        // params.ts accepts a bare {relative} as a between's value (the whole range): same as a relative eq.
        if (isRelativeValue(value)) return inRange(value);
        const [lo, hi] = value as [unknown, unknown];
        const low = isRelativeValue(lo) ? sql<SqlBool>`${col} >= ${bound(lo, 'from')}` : sql<SqlBool>`${col} >= ${lit(lo)}`;
        const high = isRelativeValue(hi) ? sql<SqlBool>`${col} < ${bound(hi, 'to')}` : sql<SqlBool>`${col} <= ${lit(hi)}`;
        return sql<SqlBool>`(${low} and ${high})`;
      }
      case 'is_empty':
        return sql<SqlBool>`${col} is null`;
      case 'is_not_empty':
        return sql<SqlBool>`${col} is not null`;
      default:
        throw new Error(`filter-compiler: ${family} does not support op ${JSON.stringify(op)}`);
    }
  };
}

/**
 * Range ops on an integer (bigint) column. `col > $n::numeric` would cast the COLUMN to numeric and defeat the btree,
 * so the bound is rounded to an integer per operator (gt floor, gte ceil, lt ceil, lte floor; between ceil(lo)..floor(hi))
 * and bound as ::bigint. A bound outside the bigint range never reaches Postgres: it becomes an always/never-true
 * constant instead of a cast error.
 */
function compileIntegerClause(col: RawBuilder<unknown>, op: FilterOp, value: unknown): RawBuilder<SqlBool> {
  const cmp = (sqlOp: '>' | '>=' | '<' | '<=' | '=', bound: bigint): RawBuilder<SqlBool> => {
    const above = bound > BIGINT_MAX;
    if (above || bound < BIGINT_MIN) {
      const greater = sqlOp === '>' || sqlOp === '>=';
      if (sqlOp === '=') return sql<SqlBool>`false`;
      // every bigint is below an above-range bound and above a below-range one
      return greater === above ? sql<SqlBool>`false` : sql<SqlBool>`(${col} is not null)`;
    }
    return sql<SqlBool>`${col} ${sql.raw(sqlOp)} ${sql.val(bound.toString())}::bigint`;
  };
  const floor = (v: unknown): bigint => BigInt(Math.floor(v as number));
  const ceil = (v: unknown): bigint => BigInt(Math.ceil(v as number));
  const isInt = (v: unknown): boolean => Number.isInteger(v);
  switch (op) {
    case 'eq':
      return isInt(value) ? cmp('=', BigInt(value as number)) : sql<SqlBool>`false`;
    case 'neq':
      return isInt(value) ? sql<SqlBool>`(${col} is null or not (${cmp('=', BigInt(value as number))}))` : sql<SqlBool>`true`;
    case 'gt':
      return cmp('>', floor(value));
    case 'gte':
      return cmp('>=', ceil(value));
    case 'lt':
      return cmp('<', ceil(value));
    case 'lte':
      return cmp('<=', floor(value));
    case 'between': {
      const [lo, hi] = value as [unknown, unknown];
      return sql<SqlBool>`(${cmp('>=', ceil(lo))} and ${cmp('<=', floor(hi))})`;
    }
    case 'is_empty':
      return sql<SqlBool>`${col} is null`;
    case 'is_not_empty':
      return sql<SqlBool>`${col} is not null`;
    default:
      throw new Error(`filter-compiler: integer column does not support op ${JSON.stringify(op)}`);
  }
}

// ---- uuid (member, link, created_by, updated_by): compare the uuid; link reads return LinkRef but filters use the id ----

function uuidInList(col: RawBuilder<unknown>, values: readonly unknown[]): RawBuilder<SqlBool> {
  const ids = values.filter((v): v is string => v !== null);
  const parts: RawBuilder<SqlBool>[] = [];
  if (ids.length > 0) parts.push(sql<SqlBool>`${col} = any(${sql.val(ids)}::uuid[])`);
  if (values.includes(null)) parts.push(sql<SqlBool>`${col} is null`); // "(Empty)": a uuid cell has no '' state
  return parts.length === 0 ? sql<SqlBool>`false` : sql<SqlBool>`(${sql.join(parts, sql` or `)})`;
}

function compileUuidClause(col: RawBuilder<unknown>, op: FilterOp, value: unknown): RawBuilder<SqlBool> {
  switch (op) {
    case 'in':
      return uuidInList(col, value as unknown[]);
    case 'not_in': {
      const list = value as unknown[];
      // empty cells are included unless the list itself names (Empty)
      if (!list.includes(null)) return sql<SqlBool>`(${col} is null or not (${uuidInList(col, list)}))`;
      return sql<SqlBool>`(${col} is not null and not (${uuidInList(col, list)}))`;
    }
    case 'is_empty':
      return sql<SqlBool>`${col} is null`;
    case 'is_not_empty':
      return sql<SqlBool>`${col} is not null`;
    default:
      throw new Error(`filter-compiler: uuid does not support op ${JSON.stringify(op)}`);
  }
}

// ---- boolean (checkbox) ----

function compileBooleanClause(col: RawBuilder<unknown>, op: FilterOp): RawBuilder<SqlBool> {
  switch (op) {
    case 'is_true':
      return sql<SqlBool>`${col} is true`;
    case 'is_false':
      return sql<SqlBool>`${col} is not true`; // null (never ticked) counts as unchecked
    default:
      throw new Error(`filter-compiler: boolean does not support op ${JSON.stringify(op)}`);
  }
}

// ---- text_array (multi_select): array operators so the GIN index applies ----

/**
 * A `null` element is "(Empty)" (the multi_select facet's null bucket, Review Focus 3): `has_any [.., null]` also matches
 * empty cells, `has_none [.., null]` excludes them, and `has_all` with null matches only empty cells when nothing else
 * is listed (a cell cannot hold a tag and be empty). Without this, `{x,NULL}` would silently match nothing for the null.
 */
function compileTextArrayClause(col: RawBuilder<unknown>, op: FilterOp, value: unknown): RawBuilder<SqlBool> {
  const list = (value ?? []) as readonly unknown[];
  const tags = list.filter((v): v is string => v !== null);
  const withNull = list.includes(null);
  const arr = (): RawBuilder<unknown> => sql`${sql.val(tags)}::text[]`;
  const empty = sql<SqlBool>`(${col} is null or ${col} = '{}')`;
  const notEmpty = sql<SqlBool>`(${col} is not null and ${col} <> '{}')`;
  switch (op) {
    case 'has_any':
      if (tags.length === 0) return empty;
      return withNull ? sql<SqlBool>`(${col} && ${arr()} or ${empty})` : sql<SqlBool>`${col} && ${arr()}`;
    case 'has_all':
      if (withNull) return tags.length === 0 ? empty : sql<SqlBool>`false`;
      return sql<SqlBool>`${col} @> ${arr()}`;
    case 'has_none':
      if (tags.length === 0) return notEmpty;
      return withNull ? sql<SqlBool>`(${notEmpty} and not (${col} && ${arr()}))` : sql<SqlBool>`(${empty} or not (${col} && ${arr()}))`;
    case 'is_empty':
      return empty;
    case 'is_not_empty':
      return notEmpty;
    default:
      throw new Error(`filter-compiler: text_array does not support op ${JSON.stringify(op)}`);
  }
}

// ---- 'none' compare family (file): only emptiness of the jsonb array is filterable ----

function compileJsonListClause(col: RawBuilder<unknown>, op: FilterOp, _value: unknown, _opts: CompileOpts, storage: Storage): RawBuilder<SqlBool> {
  if (storage.shape !== 'json') throw new Error(`filter-compiler: no compiler for a 'none' column of shape ${storage.shape}`);
  switch (op) {
    case 'is_empty':
      // equality, not jsonb_array_length: a non-array jsonb cell would make that raise and fail the whole list
      return sql<SqlBool>`(${col} is null or ${col} = '[]'::jsonb)`;
    case 'is_not_empty':
      return sql<SqlBool>`(${col} is not null and ${col} <> '[]'::jsonb)`;
    default:
      throw new Error(`filter-compiler: json list does not support op ${JSON.stringify(op)}`);
  }
}

const COMPARE_COMPILERS: Partial<Record<CompareFamily, CompareCompiler>> = {
  text_ci: (col, op, value, _opts, _storage, exact) => (exact ? compileExactOptionClause(col, op, value) : undefined) ?? compileTextClause(col, op, value),
  numeric: rangeCompiler('numeric'),
  date: rangeCompiler('date'),
  timestamptz: rangeCompiler('timestamptz'),
  uuid: (col, op, value) => compileUuidClause(col, op, value),
  boolean: (col, op) => compileBooleanClause(col, op),
  text_array: (col, op, value) => compileTextArrayClause(col, op, value),
  none: compileJsonListClause,
};

/** Compiles one clause against `meta`'s column; the column and op are assumed already validated (params.ts). */
export function compileClause(meta: TableMeta, clause: FilterClause, opts: CompileOpts): RawBuilder<SqlBool> {
  const column = meta.columnsByKey.get(clause.column);
  if (!column) throw new Error(`filter-compiler: unknown column ${JSON.stringify(clause.column)}`);
  const descriptor = behaviourOf(column);
  const { storage } = descriptor;
  const compare = storage.compare;
  const compiler = COMPARE_COMPILERS[compare];
  if (!compiler) throw new Error(`filter-compiler: no compiler yet for compare family ${compare} (column ${clause.column})`);
  const col = sql.ref(`${opts.alias ?? 'r'}.${column.physicalName}`);
  return compiler(col, clause.op, clause.value, opts, storage, isExactOptionColumn(descriptor));
}

/**
 * Every item AND-ed; a group compiles to `(m1 OR … OR mk)` of `compileClause` (members keep today's SQL and empty-cell
 * semantics). `excludeColumn` (facets' cascading exclusion) drops a top-level clause on that column and every group
 * with a member on it: dropping one member of an OR would narrow the result. `true` when nothing applies.
 */
export function compileFilters(meta: TableMeta, items: readonly FilterItem[], opts: CompileOpts): Expression<SqlBool> {
  const applicable = items.filter((i) => (isFilterGroup(i) ? !i.any.some((c) => c.column === opts.excludeColumn) : i.column !== opts.excludeColumn));
  if (applicable.length === 0) return sql<SqlBool>`true`;
  const one = (i: FilterItem): RawBuilder<SqlBool> =>
    isFilterGroup(i) ? sql<SqlBool>`(${sql.join(i.any.map((c) => compileClause(meta, c, opts)), sql` or `)})` : compileClause(meta, i, opts);
  return sql<SqlBool>`(${sql.join(applicable.map(one), sql` and `)})`;
}
