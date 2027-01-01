import { decodeCompoundCursor, decodeCursor, encodeCompoundCursor, encodeCursor, isDate, isDateTime, isUuid, type SortSpec, type TableMeta } from '@wb/types';
import { sql, type Expression, type RawBuilder, type SqlBool } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { PhysicalColumnDTO } from '../../tables/table-catalog';
import { behaviourOf, BIGINT_MAX, BIGINT_MIN, castFor, dateText, isIntegerStorage, isSortable, timestamptzIso, type CompareFamily } from './column-behaviour';

// Keyset pagination on (column, id), nulls last in both directions (spec §2.6, decision "keyset query shape" in
// 03-interface-resolutions.md Track B notes). A's btree on a sortable column is (c, id) ascending, nulls last: it serves
// `c asc nulls last, id asc` forward and `c desc nulls first, id desc` backward, never `c desc nulls last`. So a sorted
// page is compiled as two index-ordered segments combined with `union all`:
//   non-null segment  where c is not null [and (c, id) </> (v, id0)] order by c <dir>, id <dir> limit n
//   null segment      where c is null     [and id </> id0]           order by c <dir>, id <dir> limit n   (only while short; ordering by (c, id) lets the (c, id) btree serve it)
// and an outer order over at most 2n rows. Each segment is a plain index range scan (no sort node). `row_no` is a not
// null unique column: one segment, ordered by row_no alone (its own unique index).
// (Rev 7 H10) no branching on column.type: the cast family and pg type come from COLUMN_TYPES.

type Family = CompareFamily;

interface SortColumn {
  column: PhysicalColumnDTO;
  ref: RawBuilder<unknown>;
  /** The cursor value's cast, with its `::`. */
  cast: string;
  family: Family;
  /** `row_no`: not null and unique, so no null segment and no id tiebreak. */
  unique: boolean;
  /** Cursor value as read back: text for most, ISO for dates, boolean for checkbox. */
  keyExpr: RawBuilder<unknown>;
}

const ID = sql.ref('r.id');

const invalidCursor = () => new PlatformError('invalid_cursor', 'Invalid cursor');

function sortColumnOf(meta: TableMeta, sort: SortSpec): SortColumn {
  const column = meta.columnsByKey.get(sort.column);
  if (!column || column.deletedAt) throw new PlatformError('unknown_column', `Unknown column: ${sort.column}`, { column: sort.column });
  const d = behaviourOf(column);
  const { storage } = d;
  if (!isSortable(d))
    throw new PlatformError('invalid_filter', `Cannot sort by ${sort.column}`, { column: sort.column });
  const ref = sql.ref(`r.${column.physicalName}`);
  const family = storage.compare;
  const integer = isIntegerStorage(storage);
  // the bound cursor value's cast: the family's own, except an integer column (bigint) binds ::bigint so its btree applies
  const cast = family === 'numeric' && integer ? '::bigint' : castFor(family);
  const keyExprs: Partial<Record<Family, RawBuilder<unknown>>> = {
    date: dateText(ref),
    timestamptz: timestamptzIso(ref),
    boolean: ref,
    text_ci: ref,
  };
  return {
    column,
    ref,
    cast,
    family,
    unique: column.physicalName === 'row_no',
    keyExpr: keyExprs[family] ?? sql`${ref}::text`,
  };
}

/**
 * The direction keyword, the one piece of a sort spliced into the SQL text. Callers pass zod-checked specs, but a sort
 * can also come back from storage (a saved view's jsonb) or from a direct `QueryService.list` caller, so it is checked
 * here rather than trusted.
 */
const dir = (s: SortSpec): RawBuilder<unknown> => {
  if (s.dir !== 'asc' && s.dir !== 'desc') throw new PlatformError('invalid_filter', 'Sort direction must be asc or desc', { column: s.column });
  return sql.raw(s.dir);
};

/** Order of the non-null segment (and of the whole page for a unique column): `c <dir>, id <dir>`; never a bare `desc nulls last`. */
export function orderByFor(meta: TableMeta, sort: SortSpec): RawBuilder<unknown>[] {
  const c = sortColumnOf(meta, sort);
  return c.unique ? [sql`${c.ref} ${dir(sort)}`] : [sql`${c.ref} ${dir(sort)}`, sql`${ID} ${dir(sort)}`];
}

/** Per compare family: the decoded cursor value as bound, or invalid_cursor. Families are not column types: a registered type joins one. */
const CURSOR_CHECKS: Readonly<Record<Family, (value: unknown, c: SortColumn) => string | boolean>> = {
  numeric: (value, c) => {
    const s = typeof value === 'number' ? (Number.isFinite(value) ? String(value) : '') : typeof value === 'string' ? value : '';
    if (c.cast === '::bigint') {
      if (!/^-?\d{1,19}$/.test(s)) throw invalidCursor();
      const n = BigInt(s);
      if (n < BIGINT_MIN || n > BIGINT_MAX) throw invalidCursor();
      return n.toString();
    }
    if (s.length > 64 || !/^-?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d{1,4})?$/.test(s)) throw invalidCursor();
    return s;
  },
  date: (value) => {
    if (!isDate(value)) throw invalidCursor();
    return value;
  },
  timestamptz: (value) => {
    if (!isDateTime(value)) throw invalidCursor();
    return value;
  },
  boolean: (value) => {
    if (typeof value !== 'boolean') throw invalidCursor();
    return value;
  },
  uuid: (value) => {
    if (!isUuid(value)) throw invalidCursor();
    return value.toLowerCase();
  },
  // text: any string but NUL (Postgres text cannot hold it). text_array and none are never sortable (isSortable).
  text_ci: (value) => {
    if (typeof value !== 'string' || value.includes('\u0000')) throw invalidCursor();
    return value;
  },
  text_array: () => {
    throw invalidCursor();
  },
  none: () => {
    throw invalidCursor();
  },
};

/**
 * Validates that a decoded cursor value fits the sort column's family, so a forged cursor is `invalid_cursor` and never
 * a Postgres cast error. Returns the value as bound (numbers become strings; null stays null: the null tail).
 */
export function checkCursorValue(meta: TableMeta, sort: SortSpec, value: unknown): string | boolean | null {
  const c = sortColumnOf(meta, sort);
  if (value === null) {
    if (c.unique) throw invalidCursor(); // a never-null column cannot have issued a null cursor
    return null;
  }
  return CURSOR_CHECKS[c.family](value, c);
}

/** Decodes and validates a cursor for `sort` (invalid_cursor for anything that is not a cursor this sort issued). */
export function parseCursor(meta: TableMeta, sort: SortSpec, after: string): { value: string | boolean | null; id: string } {
  let decoded: { value: unknown; id: string };
  try {
    decoded = decodeCursor(after, sort);
  } catch {
    throw invalidCursor();
  }
  if (!isUuid(decoded.id)) throw invalidCursor();
  return { value: checkCursorValue(meta, sort, decoded.value), id: decoded.id.toLowerCase() };
}

export interface KeysetWhere {
  /** Non-null segment predicate, or null when the cursor already sits in the null tail (segment skipped). */
  nonNull: Expression<SqlBool> | null;
  /** Null segment predicate, or null for a column that is never null. */
  nulls: Expression<SqlBool> | null;
}

/**
 * The two segment predicates for `after` (already validated by parseCursor; `null` = first page). Values are always
 * parameters; the cast comes from the column's family.
 */
export function keysetWhere(meta: TableMeta, sort: SortSpec, after: { value: string | boolean | null; id: string } | null): KeysetWhere {
  const c = sortColumnOf(meta, sort);
  const op = sql.raw(sort.dir === 'asc' ? '>' : '<');
  const cast = sql.raw(c.cast); // `::type`
  const notNull = sql<SqlBool>`${c.ref} is not null`;
  const isNull = sql<SqlBool>`${c.ref} is null`;
  if (c.unique) {
    return { nonNull: after ? sql<SqlBool>`${c.ref} ${op} ${sql.val(after.value)}${cast}` : sql<SqlBool>`true`, nulls: null };
  }
  if (!after) return { nonNull: notNull, nulls: isNull };
  if (after.value === null) return { nonNull: null, nulls: sql<SqlBool>`(${isNull} and ${ID} ${op} ${sql.val(after.id)}::uuid)` };
  return {
    nonNull: sql<SqlBool>`(${notNull} and (${c.ref}, ${ID}) ${op} (${sql.val(after.value)}${cast}, ${sql.val(after.id)}::uuid))`,
    nulls: isNull,
  };
}

/**
 * The next-page cursor: null unless the fetch returned more than `limit` rows; else built from the last kept row.
 * One sort (or a list of one) reads `__k` and issues the one-key cursor, unchanged; two or more read `__k1 … __kn`
 * (compoundPageSql) and issue the compound cursor.
 */
export function nextCursorOf(rows: { id: string; __k?: unknown; __k1?: unknown }[], sort: SortSpec | SortSpec[], limit: number): string | null {
  if (rows.length <= limit) return null;
  const last = rows[limit - 1]!;
  const sorts = Array.isArray(sort) ? sort : [sort];
  if (sorts.length === 1) return encodeCursor({ value: last.__k ?? null, id: last.id, sort: sorts[0]! });
  const rec = last as Record<string, unknown>;
  return encodeCompoundCursor({ values: sorts.map((_, i) => rec[`__k${i + 1}`] ?? null), id: last.id, sorts });
}

export interface SortedPage {
  meta: TableMeta;
  sort: SortSpec;
  after: { value: string | boolean | null; id: string } | null;
  /** Rows to fetch (page size + 1). */
  fetch: number;
  /** `select` list for the row; the sort value columns `__v`, `__k` and `__seg` are added here. */
  selects: RawBuilder<unknown>[];
  from: RawBuilder<unknown>;
  /** Row filter applied in every segment (archived, filters, scope). */
  base: Expression<SqlBool>;
}

/**
 * The page statement. Result rows carry `__k` (cursor value). A unique column is one range scan; otherwise the null
 * segment runs only while the non-null segment came back short (a one-time filter on the materialized first segment).
 */
export function sortedPageSql(p: SortedPage): RawBuilder<Record<string, unknown>> {
  const c = sortColumnOf(p.meta, p.sort);
  const w = keysetWhere(p.meta, p.sort, p.after);
  const cols = sql.join([...p.selects, sql`${c.ref} as __v`, sql`${c.keyExpr} as __k`]);
  const segment = (where: Expression<SqlBool>, seg: number, order: RawBuilder<unknown>[]): RawBuilder<Record<string, unknown>> => sql`
    select ${cols}, ${sql.lit(seg)} as __seg from ${p.from} as r
    where ${p.base} and ${where}
    order by ${sql.join(order)} limit ${sql.lit(p.fetch)}`;
  const order = orderByFor(p.meta, p.sort);
  if (c.unique) return segment(w.nonNull!, 0, order);
  // The null segment is ordered by `c <dir>, id <dir>` too (c is constant there): that is the (c, id) btree's own order,
  // so `c is null [and id </> id0]` is one index range scan. Ordering by id alone lets the planner walk the pkey and
  // filter `c is null`, which reads the whole non-null part of the table when the nulls are clustered by age.
  const nullOrder = order;
  const outer = sql`order by __seg, __v ${dir(p.sort)}, ${sql.ref('id')} ${dir(p.sort)} limit ${sql.lit(p.fetch)}`;
  if (!w.nonNull) return segment(w.nulls!, 1, nullOrder);
  return sql`
    with nn as materialized (${segment(w.nonNull, 0, order)})
    select * from (
      (select * from nn)
      union all
      (select ${cols}, 1 as __seg from ${p.from} as r
        where ${p.base} and ${w.nulls!} and (select count(*) from nn) < ${sql.lit(p.fetch)}
        order by ${sql.join(nullOrder)} limit ${sql.lit(p.fetch)})
    ) u ${outer}`;
}

/** Decodes and validates a compound cursor for `sorts` (invalid_cursor for anything this sort list did not issue). */
export function parseCompoundCursor(meta: TableMeta, sorts: SortSpec[], after: string): CompoundCursor {
  let decoded: { values: unknown[]; id: string };
  try {
    decoded = decodeCompoundCursor(after, sorts);
  } catch {
    throw invalidCursor();
  }
  if (!isUuid(decoded.id)) throw invalidCursor();
  return { values: decoded.values.map((v, i) => checkCursorValue(meta, sorts[i]!, v)), id: decoded.id.toLowerCase() };
}

/** Validates `after` for a sort list of any length (one key: the one-key cursor; more: the compound cursor): invalid_cursor, never a Postgres error. */
export function assertCursorFor(meta: TableMeta, sorts: SortSpec[], after: string): void {
  if (sorts.length === 1) parseCursor(meta, sorts[0]!, after);
  else parseCompoundCursor(meta, sorts, after);
}

export interface CompoundCursor {
  /** One validated value per sort key, as bound; null is the null tail of that key. */
  values: (string | boolean | null)[];
  id: string;
}

export interface CompoundPage {
  meta: TableMeta;
  /** 2 or 3 keys (spec §4.2); one key is `sortedPageSql`. */
  sorts: SortSpec[];
  cursor: CompoundCursor | null;
  /** Rows to fetch (page size + 1). */
  fetch: number;
  /** `select` list for the row; `__v1…`, `__k1…` and `__seg` are added here. */
  selects: RawBuilder<unknown>[];
  from: RawBuilder<unknown>;
  base: Expression<SqlBool>;
}

const joinAnd = (parts: Expression<SqlBool>[]): Expression<SqlBool> => (parts.length === 1 ? parts[0]! : sql<SqlBool>`(${sql.join(parts, sql` and `)})`);
const joinOr = (parts: Expression<SqlBool>[]): Expression<SqlBool> => sql<SqlBool>`(${sql.join(parts, sql` or `)})`;

/**
 * The compound keyset page (spec §4.2) over `sorts` = (c1,d1) … (cn,dn), every key nulls last, tiebreak `id` in dn.
 * The "after the cursor" predicate is the lexicographic OR-chain
 *   GT_1 or (EQ_1 and GT_2) or … or (EQ_1 … EQ_n and GT_id)
 * with each EQ/GT specialised on whether the cursor value is null (a GT on null is FALSE and its term is dropped), so a
 * row-value comparison, which cannot mix directions or see NULLs, is never used. Segments, so a sort index can bound the
 * scan: A (`c1 is not null`, `c1 >=/<= v1`, and the chain) only while v1 is not null; B (`c1 is null`, plus the chain over
 * keys 2…n and id when v1 is null) only while A came back short. Values are parameters; casts come from the family.
 */
export function compoundPageSql(p: CompoundPage): RawBuilder<Record<string, unknown>> {
  const { sorts, cursor } = p;
  const n = sorts.length;
  if (n < 2 || n > 3) throw new PlatformError('invalid_filter', 'A compound sort has two or three keys', { count: n });
  if (cursor && cursor.values.length !== n) throw invalidCursor();
  const cols = sorts.map((s) => sortColumnOf(p.meta, s));
  const dirs = sorts.map(dir); // refuses anything but asc/desc
  const ops = sorts.map((s) => sql.raw(s.dir === 'asc' ? '>' : '<'));
  const idOp = ops[n - 1]!;
  const bind = (i: number) => sql`${sql.val(cursor!.values[i])}${sql.raw(cols[i]!.cast)}`;

  const eq = (i: number): Expression<SqlBool> =>
    cursor!.values[i] === null ? sql<SqlBool>`${cols[i]!.ref} is null` : sql<SqlBool>`${cols[i]!.ref} = ${bind(i)}`;
  /** null when the cursor value is null: nothing sorts after NULL. */
  const gt = (i: number): Expression<SqlBool> | null =>
    cursor!.values[i] === null ? null : sql<SqlBool>`(${cols[i]!.ref} ${ops[i]!} ${bind(i)} or ${cols[i]!.ref} is null)`;
  const gtId = sql<SqlBool>`${ID} ${idOp} ${sql.val(cursor?.id)}::uuid`;
  /** The chain over keys `from … n` and id; EQ of keys before `from` is implied by the segment. */
  const chain = (from: number): Expression<SqlBool> => {
    const terms: Expression<SqlBool>[] = [];
    const prefix: Expression<SqlBool>[] = [];
    for (let i = from; i < n; i++) {
      const g = gt(i);
      if (g) terms.push(joinAnd([...prefix, g]));
      prefix.push(eq(i));
    }
    terms.push(joinAnd([...prefix, gtId]));
    return terms.length === 1 ? terms[0]! : joinOr(terms);
  };

  const unique = cols[0]!.unique;
  const v1 = cursor ? cursor.values[0] : undefined; // undefined: first page
  // Segment predicates. A: null when the cursor already sits in c1's null tail.
  let a: Expression<SqlBool> | null;
  let b: Expression<SqlBool> | null;
  if (!cursor) {
    a = sql<SqlBool>`${cols[0]!.ref} is not null`;
    b = sql<SqlBool>`${cols[0]!.ref} is null`;
  } else if (v1 === null) {
    a = null;
    b = sql<SqlBool>`(${cols[0]!.ref} is null and ${chain(1)})`;
  } else {
    const bound = sql.raw(sorts[0]!.dir === 'asc' ? '>=' : '<=');
    a = sql<SqlBool>`(${cols[0]!.ref} is not null and ${cols[0]!.ref} ${bound} ${bind(0)} and ${chain(0)})`;
    b = sql<SqlBool>`${cols[0]!.ref} is null`;
  }
  if (unique) b = null; // row_no is never null

  const selects = sql.join([
    ...p.selects,
    ...cols.flatMap((c, i) => [sql`${c.ref} as ${sql.id(`__v${i + 1}`)}`, sql`${c.keyExpr} as ${sql.id(`__k${i + 1}`)}`]),
  ]);
  // Every key but the id carries `nulls last` so the planned sort index (c1 d1 NULLS LAST, ..., id dn) serves a desc-first
  // sort too. Key 1 is not null in A and constant in B, so the clause changes no result inside a segment.
  const innerOrder = sql.join([
    sql`${cols[0]!.ref} ${dirs[0]!} nulls last`,
    ...cols.slice(1).map((c, i) => sql`${c.ref} ${dirs[i + 1]!} nulls last`),
    sql`${ID} ${dirs[n - 1]!}`,
  ]);
  const outerOrder = sql.join([
    sql`__seg`,
    sql`${sql.id('__v1')} ${dirs[0]!}`,
    ...cols.slice(1).map((_, i) => sql`${sql.id(`__v${i + 2}`)} ${dirs[i + 1]!} nulls last`),
    sql`${sql.ref('id')} ${dirs[n - 1]!}`,
  ]);
  const fetch = sql.lit(p.fetch);
  const segment = (where: Expression<SqlBool>, seg: number, extra?: RawBuilder<unknown>): RawBuilder<Record<string, unknown>> => sql`
    select ${selects}, ${sql.lit(seg)} as __seg from ${p.from} as r
    where ${p.base} and ${where}${extra ? sql` and ${extra}` : sql``}
    order by ${innerOrder} limit ${fetch}`;

  if (!a) return segment(b!, 1);
  if (!b) return segment(a, 0);
  return sql`
    with nn as materialized (${segment(a, 0)})
    select * from (
      (select * from nn)
      union all
      (${segment(b, 1, sql`(select count(*) from nn) < ${fetch}`)})
    ) u order by ${outerOrder} limit ${fetch}`;
}
