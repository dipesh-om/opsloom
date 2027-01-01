import { z } from 'zod';
import type { ColumnType } from '../columns.ts';
import { LinkRefSchema, RowDTOSchema } from '../cells.ts';
import { COLUMN_TYPES } from '../column-types/registry.ts';
import { FILTER_OP_LIST, type FilterOp } from './filter-ops.ts';

export { LIST_OPS, RANGE_OPS, TEXT_OPS } from './filter-ops.ts';
export type { FilterOp } from './filter-ops.ts';
export const FilterOpEnum = z.enum(FILTER_OP_LIST);

const RELATIVE_DATE_LIST = ['today', 'yesterday', 'last_7_days', 'last_30_days', 'this_week', 'this_month', 'last_month', 'this_year'] as const;
export type RelativeDate = (typeof RELATIVE_DATE_LIST)[number];
export const RelativeDateEnum = z.enum(RELATIVE_DATE_LIST);

/**
 * values: between → [lo, hi] inclusive; in/not_in/has_* → array (≤ 1000); date/datetime eq|neq|between|lt|lte|gt|gte
 * also accept {relative: RelativeDate} (filter-values.ts). Empty semantics: neq, not_contains, not_in, has_none INCLUDE empty cells;
 * is_empty = null, '' or '{}'; is_false includes null.
 */
export interface FilterClause {
  column: string; // column key
  op: FilterOp;
  value?: unknown;
}
export const FilterClauseSchema = z.object({ column: z.string().min(1), op: FilterOpEnum, value: z.unknown().optional() });

/** An OR-group: 2-20 clauses, ORed. A group never holds another group (depth 2). */
export interface FilterGroup {
  any: FilterClause[];
}
export const FilterGroupSchema = z.strictObject({ any: z.array(FilterClauseSchema).min(2).max(20) });

/** One entry of a filter list; the list is ANDed. */
export type FilterItem = FilterClause | FilterGroup;
export const FilterItemSchema = z.union([FilterClauseSchema, FilterGroupSchema]);

export function isFilterGroup(item: FilterItem): item is FilterGroup {
  return 'any' in item;
}

/** Every clause of the list, members of groups included, with its path: [i] for a top-level clause, [i, j] for a member. */
export function flattenClauses(items: readonly FilterItem[]): { clause: FilterClause; path: [number] | [number, number] }[] {
  const out: { clause: FilterClause; path: [number] | [number, number] }[] = [];
  items.forEach((item, i) => {
    if (isFilterGroup(item)) item.any.forEach((clause, j) => out.push({ clause, path: [i, j] }));
    else out.push({ clause: item, path: [i] });
  });
  return out;
}

/** True when the list has at most LIMITS.maxFilters clauses (members included) and LIMITS.maxFilterGroups groups. */
export function withinFilterLimits(items: readonly FilterItem[]): boolean {
  return flattenClauses(items).length <= LIMITS.maxFilters && items.filter(isFilterGroup).length <= LIMITS.maxFilterGroups;
}
export const FilterItemListSchema = z.array(FilterItemSchema).refine(withinFilterLimits, { message: 'too many filters or groups' });

/**
 * The operators each built-in column type supports: a view over the built-in descriptors in COLUMN_TYPES, built once
 * at module load (so it equals the frozen 02 §5 table). A type registered later is read through
 * `COLUMN_TYPES.get(type).filterOps`.
 */
export const FILTER_OPS: Readonly<Record<ColumnType, readonly FilterOp[]>> = Object.freeze(
  Object.fromEntries(COLUMN_TYPES.list().map((d) => [d.type, d.filterOps])) as Record<ColumnType, readonly FilterOp[]>,
);

export const LIMITS = Object.freeze({
  maxFilters: 50,
  maxFilterGroups: 10,
  maxSortKeys: 3,
  pageSizeDefault: 100,
  pageSizeMax: 500,
  facetDefault: 200,
  facetMax: 1000,
  exactCountMax: 100_000,
  statementTimeoutMs: 1500,
  payloadBytes: 1_048_576,
  bulkMax: 500,
  typeChangeWarnRows: 100_000,
});

/** One key of a sort list (up to 3); keyset on (keys, id); nulls last; default [{column: 'row_no', dir: 'desc'}]. */
export interface SortSpec {
  column: string;
  dir: 'asc' | 'desc';
}
export const SortSpecSchema = z.object({ column: z.string().min(1), dir: z.enum(['asc', 'desc']) });

/** True for a sort list with no column twice and `row_no` (unique, never null), if present, last. */
export function isValidSortList(sorts: readonly SortSpec[]): boolean {
  if (new Set(sorts.map((s) => s.column)).size !== sorts.length) return false;
  const i = sorts.findIndex((s) => s.column === 'row_no');
  return i === -1 || i === sorts.length - 1;
}
export const SortListSchema = z.array(SortSpecSchema).min(1).max(LIMITS.maxSortKeys).refine(isValidSortList, { message: 'duplicate column or row_no not last' });

/** base64url JSON {v, id, s} (s = sort key). */
export type KeysetCursor = string;

/** Shared list shape (§3): `Page<T> {items, nextCursor}`; list endpoints take `before?`, `limit?` (default 50, max 200). */
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}
export function PageSchema<T extends z.ZodType>(item: T) {
  return z.object({ items: z.array(item), nextCursor: z.string().nullable() });
}

export const ListRowsQuerySchema = z.object({
  filters: FilterItemListSchema,
  sort: SortSpecSchema.optional(),
  sorts: SortListSchema.optional(),
  search: z.string().optional(),
  after: z.string().optional(),
  limit: z.number().int().min(1).max(LIMITS.pageSizeMax).optional(),
  viewId: z.string().optional(),
  tz: z.string().optional(),
  /** Only these rows (ANDed with every other part). An empty list matches no row. */
  rowIds: z.array(z.string().uuid()).max(1000).optional(),
}).refine((q) => q.sort === undefined || q.sorts === undefined, { message: 'Send sort or sorts, not both', path: ['sorts'] });
export type ListRowsQuery = z.infer<typeof ListRowsQuerySchema>;

export const ListRowsResultSchema = z.object({
  rows: z.array(RowDTOSchema),
  nextCursor: z.string().nullable(),
  total: z.number(),
  totalIsEstimate: z.boolean(),
});
export type ListRowsResult = z.infer<typeof ListRowsResultSchema>;

export const FacetQuerySchema = z.object({
  filters: FilterItemListSchema,
  search: z.string().optional(),
  q: z.string().optional(), // search within values
  limit: z.number().int().min(1).max(LIMITS.facetMax).optional(),
  tz: z.string().optional(),
  rowIds: z.array(z.string().uuid()).max(1000).optional(),
});
export type FacetQuery = z.infer<typeof FacetQuerySchema>;

export const FacetValueSchema = z.object({
  value: z.union([z.string(), z.number(), z.boolean(), z.null()]), // null = "(Empty)"
  label: z.string(),
  count: z.number(),
});
export type FacetValue = z.infer<typeof FacetValueSchema>;

export const FacetResultSchema = z.object({ values: z.array(FacetValueSchema), partial: z.boolean() });
export type FacetResult = z.infer<typeof FacetResultSchema>;

/** HTTP query of GET /v1/tables/:id/rows (strings as sent). viewAs = 'role:<key>' | 'user:<uuid>'. */
export const ListRowsParamsSchema = z.strictObject({
  filters: z.string().optional(),
  sort: z.string().optional(),
  search: z.string().optional(),
  after: z.string().optional(),
  limit: z.string().optional(),
  view: z.string().optional(),
  tz: z.string().optional(),
  viewAs: z.string().optional(),
  /** Comma-separated row ids (at most 1000): only these rows. */
  rowIds: z.string().optional(),
});
export type ListRowsParams = z.infer<typeof ListRowsParamsSchema>;

export const FacetParamsSchema = z.strictObject({
  filters: z.string().optional(),
  search: z.string().optional(),
  q: z.string().optional(),
  limit: z.string().optional(),
  tz: z.string().optional(),
  viewAs: z.string().optional(),
  rowIds: z.string().optional(),
});
export type FacetParams = z.infer<typeof FacetParamsSchema>;

export const GlobalSearchParamsSchema = z.strictObject({
  q: z.string(),
  table: z.string().optional(),
  limit: z.string().optional(),
});
export type GlobalSearchParams = z.infer<typeof GlobalSearchParamsSchema>;

export const SearchHitDTOSchema = z.object({
  tableId: z.string(),
  tableName: z.string(),
  row: LinkRefSchema,
  displayId: z.string(),
  snippet: z.string(),
});
export type SearchHitDTO = z.infer<typeof SearchHitDTOSchema>;
