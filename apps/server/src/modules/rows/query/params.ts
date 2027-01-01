import {
  decodeCompoundCursor,
  decodeCursor,
  decodeFilters,
  decodeSorts,
  filterValueOk,
  flattenClauses,
  isFilterGroup,
  isUuid,
  isValidSortList,
  LIMITS,
  ROLE_KEY_RE,
} from '@wb/types';
import type {
  AccessLevel,
  FacetParams,
  FacetQuery,
  FilterItem,
  ListRowsParams,
  ListRowsQuery,
  SortSpec,
  TableMeta,
  ViewAsSubject,
} from '@wb/types';
import { PlatformError } from '../../../common/errors';
import { isHidden } from './access-scope';
import { behaviourOf, filterOpsOf, hasOrder, isSortable } from './column-behaviour';
import { hiddenColumnError } from './predicate-columns';

// Parses the HTTP query of the rows and facet endpoints into a ListRowsQuery / FacetQuery and validates filter clauses
// and sorts against the table's columns. Per-type facts (ops, value family, sortability) come from the column's
// descriptor via behaviourOf (Rev 7 H10): nothing here is keyed by the column type's name.
//
// parseListRowsParams / parseFacetParams check everything the table alone decides: codecs, counts, limits, zone,
// search length, cursor-vs-sort, unknown columns, ops per type, values, sortable types. They have no access map, so
// hidden columns are the caller's: once the reader's access is resolved it calls validateClauses / assertSortable with
// `access.columns` (hidden_column).

export const MIN_SEARCH_CHARS = 3;
export const MAX_SEARCH_CHARS = 200;

/** The list sort when neither the request nor its saved view gives one (02 §5). */
export const DEFAULT_SORT: SortSpec = { column: 'row_no', dir: 'desc' };
const MAX_ROW_IDS = 1000;

const invalidFilter = (message: string, details?: unknown) => new PlatformError('invalid_filter', message, details);

/** Rethrows the @wb/types codecs' Error('invalid_filter' | 'invalid_cursor') as a PlatformError with the same code. */
function decoded<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    const code = e instanceof Error ? e.message : '';
    if (code === 'invalid_filter') throw invalidFilter('Invalid filters');
    if (code === 'invalid_cursor') throw new PlatformError('invalid_cursor', 'Invalid cursor');
    throw e;
  }
}

/** The column for `key`, or unknown_column; with an access map, a column not visible to the reader is hidden_column. */
function columnFor(meta: TableMeta, key: string, columns: Record<string, AccessLevel> | null, path: readonly number[] = []) {
  const column = meta.columnsByKey.get(key);
  if (!column || column.deletedAt) throw new PlatformError('unknown_column', `Unknown column: ${key}`, { column: key, ...pathDetails(path) });
  // A key missing from the access map fails closed (K lists every column, system ones included). Own keys only: a
  // column keyed `constructor` must not read Object.prototype.constructor as its level.
  if (columns && isHidden(columns, key)) throw hiddenColumnError(columns, key, pathDetails(path));
  return column;
}

/** `details.path` of an error on a group member ([item, member]); a top-level clause keeps its details as before. */
const pathDetails = (path: readonly number[]): { path?: number[] } => (path.length === 2 ? { path: [...path] } : {});

function checkClauses(meta: TableMeta, items: readonly FilterItem[], columns: Record<string, AccessLevel> | null): void {
  const flat = flattenClauses(items);
  if (flat.length > LIMITS.maxFilters) throw invalidFilter(`At most ${LIMITS.maxFilters} filters`);
  if (items.filter(isFilterGroup).length > LIMITS.maxFilterGroups) throw invalidFilter(`At most ${LIMITS.maxFilterGroups} filter groups`);
  // Column lookup (unknown / hidden) over EVERY member first, so a hidden or unknown column always wins over an op or
  // value error on an earlier member.
  for (const { clause, path } of flat) columnFor(meta, clause.column, columns, path);
  for (const { clause: { column: key, op, value }, path } of flat) {
    const column = columnFor(meta, key, columns, path);
    const d = behaviourOf(column);
    if (!filterOpsOf(d).includes(op)) throw invalidFilter(`Operator ${op} does not apply to ${key}; it takes ${filterOpsOf(d).join(', ') || 'no operators'}`, { column: key, op, ...pathDetails(path) });
    if (!filterValueOk(d, op, value)) throw invalidFilter(`Invalid value for ${key} ${op}`, { column: key, op, ...pathDetails(path) });
  }
}

function checkSortable(meta: TableMeta, sort: SortSpec, columns: Record<string, AccessLevel> | null): void {
  const column = columnFor(meta, sort.column, columns);
  // Without an access map (parse time) only the family is checked, as before: a type the descriptor marks unsortable
  // (long_text) still answers hidden_column first for a reader who cannot see it, and invalid_filter from keyset.ts otherwise.
  const d = behaviourOf(column);
  if (!(columns ? isSortable(d) : hasOrder(d))) throw invalidFilter(`Cannot sort by ${sort.column}`, { column: sort.column });
}

/** Throws unknown_column, hidden_column (per `columns`, the reader's access) or invalid_filter (op or value). */
export function validateClauses(meta: TableMeta, clauses: readonly FilterItem[], columns: Record<string, AccessLevel>): void {
  checkClauses(meta, clauses, columns);
}

/**
 * Throws unknown_column or hidden_column only (no op/value check): the guard for callers that trust the clauses'
 * shape but not the reader's column access (`QueryService.list`, whose direct callers may use relative `neq`, which
 * `checkClauses` refuses over HTTP).
 */
export function assertClausesVisible(meta: TableMeta, items: readonly FilterItem[], columns: Record<string, AccessLevel>): void {
  for (const { clause, path } of flattenClauses(items)) columnFor(meta, clause.column, columns, path);
}

/** Throws unknown_column, hidden_column, or invalid_filter for a type with no btree ordering (file, multi_select, long_text, ...). */
export function assertSortable(meta: TableMeta, sort: SortSpec, columns: Record<string, AccessLevel>): void {
  checkSortable(meta, sort, columns);
}

function parseLimit(raw: string | undefined, fallback: number, max: number): number {
  if (raw === undefined) return fallback;
  const n = /^[0-9]{1,9}$/.test(raw) ? Number(raw) : NaN;
  if (!(n >= 1 && n <= max)) throw new PlatformError('validation_failed', `limit must be 1–${max}`, { issues: [{ path: ['limit'], message: `1–${max}` }] });
  return n;
}

/** Upper bound of a `limit` that reaches SQL text (sql.lit) from a direct caller; L passes up to 5000, HTTP is capped lower. */
const MAX_DIRECT_LIMIT = 100_000;

/** A direct caller's `limit`: an integer in 1..MAX_DIRECT_LIMIT, else `validation_failed` (it is spliced into the SQL text). */
export function assertLimit(limit: unknown): asserts limit is number {
  if (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > MAX_DIRECT_LIMIT)
    throw new PlatformError('validation_failed', `limit must be an integer 1–${MAX_DIRECT_LIMIT}`, { issues: [{ path: ['limit'], message: `integer 1–${MAX_DIRECT_LIMIT}` }] });
}

/**
 * An IANA zone name, returned in its canonical spelling ('asia/kolkata' → 'Asia/Kolkata'). Offset zones ('+05:30'),
 * which Intl accepts but PostgreSQL reads with the POSIX sign flipped, are refused. When ICU resolves the name to a
 * different alias (Node's ICU, 22 and 24 alike, maps Asia/Kolkata → Asia/Calcutta, Europe/Kyiv → Europe/Kiev) the name is kept as
 * given, spelled like the workspace zone when it is that zone in another case; ICU has no casing for aliases.
 */
export function parseTz(raw: string | undefined, fallback: string): string {
  const tz = raw ?? fallback;
  let resolved: string | undefined;
  try {
    resolved = new Intl.DateTimeFormat('en-US', { timeZone: tz }).resolvedOptions().timeZone;
  } catch {
    resolved = undefined;
  }
  if (!resolved || !/^[A-Za-z]/.test(tz) || !/^[A-Za-z]/.test(resolved))
    throw new PlatformError('validation_failed', `Unknown time zone: ${tz}`, { issues: [{ path: ['tz'], message: 'IANA time zone' }] });
  const lower = tz.toLowerCase();
  return [resolved, fallback].find((name) => name.toLowerCase() === lower) ?? tz;
}

/** Trimmed text of MIN..MAX characters; blank means no search. */
export function parseSearch(raw: string | undefined, min: number): string | undefined {
  const s = raw?.trim();
  if (!s) return undefined;
  const n = [...s].length;
  if (n < min || n > MAX_SEARCH_CHARS) throw invalidFilter(`Search must be ${min}–${MAX_SEARCH_CHARS} characters`);
  return s;
}

/** The sort list of a request: `sorts`, else `[sort]`, else the default. */
export function sortsOf(q: { sort?: SortSpec | undefined; sorts?: SortSpec[] | undefined }): SortSpec[] {
  return q.sorts?.length ? q.sorts : q.sort ? [q.sort] : [DEFAULT_SORT];
}

/** invalid_filter unless the list has 1..maxSortKeys keys, no duplicate column, and row_no (if present) last. */
export function assertSortList(sorts: readonly SortSpec[]): void {
  if (sorts.length < 1 || sorts.length > LIMITS.maxSortKeys || !isValidSortList(sorts))
    throw invalidFilter(`A sort list takes 1–${LIMITS.maxSortKeys} distinct columns, row_no last`);
}

/** A resolved sort list in the request's shape: `sort` for one key (as before), `sorts` for more. */
export function withSorts<T extends { sort?: SortSpec | undefined; sorts?: SortSpec[] | undefined }>(q: T, sorts: SortSpec[]): T {
  const { sort: _s, sorts: _l, ...rest } = q;
  return (sorts.length === 1 ? { ...rest, sort: sorts[0]! } : { ...rest, sorts }) as T;
}

/** A stored `sort` (legacy object, or the array that new writers store) as a list: `[object]` for the legacy form. */
export function readStoredSorts(raw: SortSpec | SortSpec[] | null | undefined): SortSpec[] {
  return raw == null ? [] : Array.isArray(raw) ? raw : [raw];
}

/** The stored form of a sort list: null for none, the legacy object for one key, an array only for more than one. */
export function storedSorts(sorts: readonly SortSpec[]): SortSpec | SortSpec[] | null {
  return sorts.length === 0 ? null : sorts.length === 1 ? sorts[0]! : [...sorts];
}

function parseFilters(raw: string | undefined, meta: TableMeta): FilterItem[] {
  const filters = decoded(() => decodeFilters(raw ?? ''));
  checkClauses(meta, filters, null);
  return filters;
}

/** invalid_cursor unless `after` was issued for `sort` and names a row id (a uuid; anything else would reach the keyset). */
export function checkCursor(after: string, sort: SortSpec | readonly SortSpec[]): void {
  const sorts = Array.isArray(sort) ? (sort as SortSpec[]) : [sort as SortSpec];
  const { id } = decoded(() => (sorts.length === 1 ? decodeCursor(after, sorts[0]!) : decodeCompoundCursor(after, sorts)));
  if (!isUuid(id)) throw new PlatformError('invalid_cursor', 'Invalid cursor');
}

/**
 * With `view` and no `sort`, the sort is the saved view's (Task 13): `sort` is left unset and the cursor, which was
 * issued for that sort, is checked by the caller once the view is merged (checkCursor there, then assertSortable).
 */
/** `rowIds`: comma-separated uuids, at most 1000 (the empty string is an empty list: no rows); anything else is `validation_failed`. */
export function parseRowIds(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const ids = raw === '' ? [] : raw.split(',').map((s) => s.trim().toLowerCase());
  if (ids.length > MAX_ROW_IDS || !ids.every(isUuid)) throw new PlatformError('validation_failed', `rowIds must be up to ${MAX_ROW_IDS} row ids`, { issues: [{ path: ['rowIds'], message: 'uuid list' }] });
  return [...new Set(ids)];
}

export function parseListRowsParams(p: ListRowsParams, meta: TableMeta, defaults: { tz: string }): ListRowsQuery {
  const filters = parseFilters(p.filters, meta);
  if (p.view !== undefined && !isUuid(p.view))
    throw new PlatformError('validation_failed', 'view must be a view id', { issues: [{ path: ['view'], message: 'uuid' }] });
  const sortFromView = p.view !== undefined && p.sort === undefined;
  const sorts = sortFromView ? undefined : p.sort === undefined ? [DEFAULT_SORT] : decoded(() => decodeSorts(p.sort!));
  if (sorts) {
    for (const s of sorts) checkSortable(meta, s, null);
    if (p.after !== undefined) checkCursor(p.after, sorts);
  }
  const search = parseSearch(p.search, MIN_SEARCH_CHARS);
  const q: ListRowsQuery = { filters, limit: parseLimit(p.limit, LIMITS.pageSizeDefault, LIMITS.pageSizeMax), tz: parseTz(p.tz, defaults.tz) };
  if (search !== undefined) q.search = search;
  if (p.after !== undefined) q.after = p.after;
  if (p.view !== undefined) q.viewId = p.view.toLowerCase();
  const rowIds = parseRowIds(p.rowIds);
  if (rowIds !== undefined) q.rowIds = rowIds;
  return sorts ? withSorts(q, sorts) : q;
}

export function parseFacetParams(p: FacetParams, meta: TableMeta, defaults: { tz: string }): FacetQuery {
  const filters = parseFilters(p.filters, meta);
  const search = parseSearch(p.search, MIN_SEARCH_CHARS);
  const within = parseSearch(p.q, 1); // search within the facet's values: any length up to MAX_SEARCH_CHARS
  const q: FacetQuery = { filters, limit: parseLimit(p.limit, LIMITS.facetDefault, LIMITS.facetMax), tz: parseTz(p.tz, defaults.tz) };
  if (search !== undefined) q.search = search;
  if (within !== undefined) q.q = within;
  const rowIds = parseRowIds(p.rowIds);
  if (rowIds !== undefined) q.rowIds = rowIds;
  return q;
}

/**
 * 'role:<key>' → {roleKey}; 'user:<uuid>' → {userId} (lowercased); malformed → validation_failed. Whether the caller
 * may view as someone (manage_access) and whether the role exists (unknown_role) are checked where it is resolved.
 */
export function parseViewAs(raw: string | undefined): ViewAsSubject | undefined {
  if (raw === undefined) return undefined;
  const i = raw.indexOf(':');
  const kind = raw.slice(0, i);
  const rest = raw.slice(i + 1);
  if (i > 0 && kind === 'role' && ROLE_KEY_RE.test(rest)) return { roleKey: rest };
  if (i > 0 && kind === 'user' && isUuid(rest)) return { userId: rest.toLowerCase() };
  throw new PlatformError('validation_failed', "viewAs must be 'role:<key>' or 'user:<uuid>'", { issues: [{ path: ['viewAs'], message: 'role:<key> | user:<uuid>' }] });
}
