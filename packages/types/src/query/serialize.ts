import { decodeJson, encodeJson } from './base64url.ts';
import { FilterClauseSchema, FilterGroupSchema, isValidSortList, LIMITS, RelativeDateEnum, withinFilterLimits } from './filters.ts';
import type { FilterClause, FilterItem, SortSpec } from './filters.ts';

// One encoding for URL ?f= and API ?filters=: base64url JSON of FilterClause[].

const ARRAY_OPS = new Set(['in', 'not_in', 'has_any', 'has_all', 'has_none']);
const MAX_ARRAY_VALUES = 1000;

export function encodeFilters(f: FilterItem[]): string {
  return encodeJson(f);
}

function checkClause(item: unknown): FilterClause {
  const parsed = FilterClauseSchema.safeParse(item);
  if (!parsed.success) throw new Error('invalid_filter');
  const clause: FilterClause = parsed.data;
  const { op, value } = clause;
  if (ARRAY_OPS.has(op) && (!Array.isArray(value) || value.length > MAX_ARRAY_VALUES)) throw new Error('invalid_filter');
  if (op === 'between' && !(Array.isArray(value) && value.length === 2) && !isRelative(value)) throw new Error('invalid_filter');
  return clause;
}

/**
 * Structural decode: base64url JSON array of clauses and OR-groups ({any: [...]}, 2-20 clauses, no nesting) with
 * ≤ 50 clauses in total (members included) and ≤ 10 groups, known ops and well-formed values. Type-specific checks
 * (op allowed for the column's type, value types) are the server's. Throws Error('invalid_filter').
 */
export function decodeFilters(s: string): FilterItem[] {
  if (s === '') return [];
  let raw: unknown;
  try {
    raw = decodeJson(s);
  } catch {
    throw new Error('invalid_filter');
  }
  if (!Array.isArray(raw) || raw.length > LIMITS.maxFilters) throw new Error('invalid_filter');
  const items = raw.map((item): FilterItem => {
    const g = FilterGroupSchema.safeParse(item);
    if (g.success) return { any: g.data.any.map(checkClause) };
    return checkClause(item);
  });
  if (!withinFilterLimits(items)) throw new Error('invalid_filter');
  return items;
}

function isRelative(value: unknown): boolean {
  return (
    typeof value === 'object' && value !== null && !Array.isArray(value) &&
    Object.keys(value).length === 1 && RelativeDateEnum.safeParse((value as { relative?: unknown }).relative).success
  );
}

export function encodeSort(s: SortSpec): string {
  return `${s.column}:${s.dir}`;
}

/** "key:asc" | "key:desc". Throws Error('invalid_filter') on any other shape (B maps every bad sort to invalid_filter). */
export function decodeSort(s: string): SortSpec {
  const i = s.lastIndexOf(':');
  const column = i > 0 ? s.slice(0, i) : '';
  const dir = s.slice(i + 1);
  if (!column || (dir !== 'asc' && dir !== 'desc')) throw new Error('invalid_filter');
  return { column, dir };
}

/** A comma list of "key:dir" (1-3 keys); one key is the same string as `encodeSort`. */
export function encodeSorts(s: SortSpec[]): string {
  return s.map(encodeSort).join(',');
}

/** Throws Error('invalid_filter') like `decodeSort`, and for an empty list, > 3 keys, a repeated column or `row_no` not last. */
export function decodeSorts(s: string): SortSpec[] {
  const sorts = s.split(',').map(decodeSort);
  if (sorts.length > LIMITS.maxSortKeys || !isValidSortList(sorts)) throw new Error('invalid_filter');
  return sorts;
}
