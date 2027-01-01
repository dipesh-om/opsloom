import { COLUMN_TYPES, LIST_OPS, RANGE_OPS, TEXT_OPS, type ColumnTypeDescriptor, type FilterOp } from '@wb/types';
import { sql, type RawBuilder } from 'kysely';
import { PlatformError } from '../../../common/errors';

// (Rev 7 H10, OCP) The one door to per-type facts in rows/query/: filter ops, compare/shape families, sortability,
// searchability, facet support and labels, formatting and CSV encoding all come from the column's registered
// descriptor. Nothing in this directory branches on the column's type name.

export type CompareFamily = ColumnTypeDescriptor['storage']['compare'];

/**
 * The descriptor of a column's type. A type nobody registered (a column whose type was unregistered after the fact, or
 * a corrupt catalogue row) is `unknown_column` instead of the registry's plain Error, which would surface as a 500.
 */
export function behaviourOf(column: { type: string; key?: string }): ColumnTypeDescriptor {
  if (!COLUMN_TYPES.has(column.type)) {
    throw new PlatformError('unknown_column', `Unknown column type: ${column.type}`, { ...(column.key ? { column: column.key } : {}), type: column.type });
  }
  return COLUMN_TYPES.get(column.type);
}

const CASTS: Readonly<Record<CompareFamily, string>> = {
  text_ci: '::text',
  numeric: '::numeric',
  date: '::date',
  timestamptz: '::timestamptz',
  boolean: '::boolean',
  uuid: '::uuid',
  text_array: '::text[]',
  none: '',
};

/** The SQL cast (with its `::`) that binds a value of a compare family; '' for `none` (no comparable value). */
export function castFor(compare: CompareFamily): '::text' | '::numeric' | '::date' | '::timestamptz' | '::boolean' | '::uuid' | '::text[]' | '' {
  return CASTS[compare] as ReturnType<typeof castFor>;
}

/**
 * The ops each compare family's compiler (filter-compiler.ts) implements. A registered type may declare any op in
 * `filterOps` (the registry only checks the op names), so the query code accepts `filterOps ∩ FAMILY_OPS[compare]`:
 * an op the family cannot compile is `invalid_filter` (422), never a compiler Error (500). Every built-in's filterOps
 * lies inside its family's list, so built-in behaviour is unchanged.
 */
const FAMILY_OPS: Readonly<Record<CompareFamily, readonly FilterOp[]>> = {
  text_ci: TEXT_OPS,
  numeric: RANGE_OPS,
  date: RANGE_OPS,
  timestamptz: RANGE_OPS,
  uuid: LIST_OPS,
  boolean: ['is_true', 'is_false'],
  text_array: ['has_any', 'has_all', 'has_none', 'is_empty', 'is_not_empty'],
  none: ['is_empty', 'is_not_empty'], // jsonb list emptiness: shape 'json' only
};

/** The ops a filter on this descriptor may use: its declared filterOps that its compare family can compile. */
export function filterOpsOf(d: ColumnTypeDescriptor): readonly FilterOp[] {
  if (d.storage.compare === 'none' && d.storage.shape !== 'json') return [];
  const family = FAMILY_OPS[d.storage.compare];
  return d.filterOps.filter((op) => family.includes(op));
}

const INTEGER_PG_TYPES: ReadonlySet<string> = new Set(['smallint', 'integer', 'int', 'int2', 'int4', 'int8', 'bigint']);

/**
 * True for a numeric column stored as an integer (auto_number's bigint, a registered smallint/integer type): its
 * filters and cursors bind ::bigint (same btree opfamily) instead of ::numeric, which would cast the column and defeat
 * the index. One definition for filter-compiler.ts and keyset.ts.
 */
export function isIntegerStorage(storage: ColumnTypeDescriptor['storage']): boolean {
  return storage.compare === 'numeric' && INTEGER_PG_TYPES.has(storage.pgType.trim().toLowerCase());
}

/** The bigint range: the bounds a bound integer filter value or cursor may take (filter-compiler.ts, keyset.ts). */
export const BIGINT_MIN = -(2n ** 63n);
export const BIGINT_MAX = 2n ** 63n - 1n;

/** A `date` cell as 'YYYY-MM-DD' text (node-pg would read a Date as local midnight); the SQL that read, sort cursors and facets share. */
export const dateText = (ref: RawBuilder<unknown>): RawBuilder<unknown> => sql`to_char(${ref}, 'YYYY-MM-DD')`;
/** A `timestamptz` cell as an ISO-8601 UTC string with microseconds (what a cursor and a facet value carry). */
export const timestamptzIso = (ref: RawBuilder<unknown>): RawBuilder<unknown> => sql`to_char(${ref} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** Families with a btree order (a text[] or a jsonb list has none). */
const SORTABLE_FAMILIES: ReadonlySet<CompareFamily> = new Set<CompareFamily>(['text_ci', 'numeric', 'date', 'timestamptz', 'boolean', 'uuid']);

/** True when the compare family has a btree order at all (not file's jsonb list nor multi_select's text[]). */
export const hasOrder = (d: ColumnTypeDescriptor): boolean => SORTABLE_FAMILIES.has(d.storage.compare);

/** Sortable = the descriptor says so and its compare family has a btree order (keyset.ts and params.ts's access-aware check agree). */
export function isSortable(d: ColumnTypeDescriptor): boolean {
  return d.storage.sortable && hasOrder(d);
}
