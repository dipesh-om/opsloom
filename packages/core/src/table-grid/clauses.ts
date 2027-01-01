// Filter clause helpers for the header popover, chips and builder: labels, popover kinds, defaults, list edits.
import { FILTER_OPS, isFilterGroup, RELATIVE_OPS } from "@wb/types";
import type { ColumnDTO, ColumnType, FilterClause, FilterGroup, FilterItem, FilterOp, RelativeDate } from "@wb/types";

export type PopoverKind = "list" | "range" | "text" | "multi" | "checkbox" | "file";

const POPOVER_KIND: Readonly<Record<ColumnType, PopoverKind>> = {
  text: "text", long_text: "text", email: "text", url: "text", phone: "text", code_sequence: "text",
  number: "range", currency: "range", date: "range", datetime: "range", auto_number: "range", created_at: "range", updated_at: "range",
  single_select: "list", status: "list", member: "list", link: "list", created_by: "list", updated_by: "list",
  multi_select: "multi",
  checkbox: "checkbox",
  file: "file",
  photo_checklist: "file", // is empty / is not empty only
  location: "file", // is empty / is not empty only
  sensitive: "file", // no content filter: a sensitive value is never compared or searched
};

export function popoverKindFor(type: ColumnType): PopoverKind {
  return POPOVER_KIND[type];
}

const DATE_TYPES: ReadonlySet<ColumnType> = new Set(["date", "datetime", "created_at", "updated_at"]);

const OP_LABELS: Readonly<Record<FilterOp, string>> = {
  contains: "contains",
  not_contains: "does not contain",
  eq: "is",
  neq: "is not",
  starts: "starts with",
  ends: "ends with",
  is_empty: "is empty",
  is_not_empty: "is not empty",
  gt: "is greater than",
  gte: "is at least",
  lt: "is less than",
  lte: "is at most",
  between: "is between",
  in: "is any of",
  not_in: "is none of",
  has_any: "has any of",
  has_all: "has all of",
  has_none: "has none of",
  is_true: "is checked",
  is_false: "is not checked",
};

const DATE_OP_LABELS: Partial<Record<FilterOp, string>> = {
  eq: "is on",
  neq: "is not on",
  gt: "is after",
  gte: "is on or after",
  lt: "is before",
  lte: "is on or before",
};

export function opLabel(type: ColumnType, op: FilterOp): string {
  return (DATE_TYPES.has(type) ? DATE_OP_LABELS[op] : undefined) ?? OP_LABELS[op];
}

/** Phrases replacing "is on"/"is between" for {relative} values: "Due is in the last 7 days". */
const RELATIVE_LABELS: Readonly<Record<RelativeDate, string>> = {
  today: "is today",
  yesterday: "is yesterday",
  last_7_days: "is in the last 7 days",
  last_30_days: "is in the last 30 days",
  this_week: "is this week",
  this_month: "is this month",
  last_month: "is last month",
  this_year: "is this year",
};

function relativeOf(value: unknown): RelativeDate | null {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const r = (value as { relative?: unknown }).relative;
    if (typeof r === "string" && Object.hasOwn(RELATIVE_LABELS, r)) return r as RelativeDate;
  }
  return null;
}

export const NO_VALUE_OPS: ReadonlySet<FilterOp> = new Set(["is_empty", "is_not_empty", "is_true", "is_false"]);
export const ARRAY_OPS: ReadonlySet<FilterOp> = new Set(["in", "not_in", "has_any", "has_all", "has_none"]);

/**
 * "<Label> <op> <value>". Values go through `labels` (option labels, member names, formatted dates…); null → "(Empty)".
 */
export function clauseLabel(col: ColumnDTO, c: FilterClause, labels: (v: unknown) => string): string {
  c = denormalizeClause(col, c); // a whole-day datetime range reads "is on <day>"
  const one = (v: unknown) => (v === null || v === undefined ? "(Empty)" : labels(v));
  if (NO_VALUE_OPS.has(c.op)) return `${col.label} ${opLabel(col.type, c.op)}`;
  const rel = relativeOf(c.value);
  if (rel && (c.op === "eq" || c.op === "between")) return `${col.label} ${RELATIVE_LABELS[rel]}`;
  if (rel && c.op === "neq") return `${col.label} ${RELATIVE_LABELS[rel].replace(/^is /, "is not ")}`;
  if (rel) return `${col.label} ${opLabel(col.type, c.op)} ${RELATIVE_LABELS[rel].replace(/^is (in )?/, "")}`; // "is before today", "is after the last 7 days"
  let text: string;
  if (c.op === "between" && Array.isArray(c.value)) text = `${one(c.value[0])} and ${one(c.value[1])}`;
  else if (ARRAY_OPS.has(c.op) && Array.isArray(c.value)) text = c.value.map(one).join(", ");
  else text = one(c.value);
  return `${col.label} ${opLabel(col.type, c.op)} ${text}`;
}

/** First allowed op of the column's type with an empty value ([] for array ops, '' for text, null otherwise). */
export function defaultClause(col: ColumnDTO): FilterClause {
  return defaultClauseFor(col, FILTER_OPS[col.type][0]);
}

function defaultClauseFor(col: ColumnDTO, op: FilterOp): FilterClause {
  if (NO_VALUE_OPS.has(op)) return { column: col.key, op };
  if (ARRAY_OPS.has(op)) return { column: col.key, op, value: [] };
  if (op === "between") return { column: col.key, op, value: [null, null] };
  return { column: col.key, op, value: popoverKindFor(col.type) === "text" ? "" : null };
}

/**
 * The two starting members of a new OR-group. They begin incomplete (a value-taking op, blank) so the group is not
 * committed until the viewer fills it in; a column with only no-value ops gets two different ops, never a duplicate.
 */
export function groupStarters(col: ColumnDTO): [FilterClause, FilterClause] {
  const ops = FILTER_OPS[col.type];
  const withValue = ops.find((o) => !NO_VALUE_OPS.has(o));
  if (withValue) {
    const c = defaultClauseFor(col, withValue);
    return [c, { ...c }];
  }
  return [{ column: col.key, op: ops[0]! }, { column: col.key, op: ops[1] ?? ops[0]! }];
}

/** Replaces the first top-level clause on `column` (appends if none); null removes it. Groups and other clauses stay. */
export function setColumnClause(filters: FilterItem[], column: string, clause: FilterClause | null): FilterItem[] {
  const i = filters.findIndex((c) => !isFilterGroup(c) && c.column === column);
  if (i < 0) return clause ? [...filters, clause] : [...filters];
  return replaceClauseAt(filters, i, clause);
}

/** Removes the clause at index i (chip ×, builder row delete); a group or an out-of-range index returns an unchanged copy. */
export function removeClause(filters: FilterItem[], i: number): FilterItem[] {
  return replaceClauseAt(filters, i, null);
}

/** Replaces (or, on null, removes) the clause at index i; a group (see `setGroupAt`) or an out-of-range index returns an unchanged copy. */
export function replaceClauseAt(filters: FilterItem[], i: number, clause: FilterClause | null): FilterItem[] {
  if (i < 0 || i >= filters.length || isFilterGroup(filters[i]!)) return [...filters];
  const next = [...filters];
  if (clause) next[i] = clause;
  else next.splice(i, 1);
  return next;
}

/**
 * Sets the OR-group at index i; `i === filters.length` appends. Null removes it. A group is 2-20 members: with one
 * member it is that clause, with none it is gone. An index that is out of range, or holds a plain clause, returns an
 * unchanged copy.
 */
export function setGroupAt(filters: FilterItem[], i: number, group: FilterGroup | null): FilterItem[] {
  if (i < 0 || i > filters.length || (i < filters.length && !isFilterGroup(filters[i]!))) return [...filters];
  const next = [...filters];
  const item: FilterItem | null = !group || group.any.length === 0 ? null : group.any.length === 1 ? group.any[0]! : group;
  if (i === filters.length) {
    if (item) next.push(item);
  } else if (item) next[i] = item;
  else next.splice(i, 1);
  return next;
}

/** Removes the OR-group at index i; a plain clause or an out-of-range index returns an unchanged copy. */
export function removeGroupAt(filters: FilterItem[], i: number): FilterItem[] {
  return i >= 0 && i < filters.length && isFilterGroup(filters[i]!) ? setGroupAt(filters, i, null) : [...filters];
}

/** The items facet requests may carry: a clause on a visible column, a group only when every member is visible. */
export function visibleItems(items: readonly FilterItem[], byKey: ReadonlyMap<string, unknown>): FilterItem[] {
  return items.filter((i) => (isFilterGroup(i) ? i.any.every((m) => byKey.has(m.column)) : byKey.has(i.column)));
}

// ---- datetime "is on" ----------------------------------------------------------------------------------------------
// A datetime cell is an instant, so `eq`/`neq` against a minute-precision input almost never match. "Is on <day>" is
// therefore sent as the whole local day (an inclusive `between`), and "is not on" is not offered for those types.

const DATETIME_TYPES: ReadonlySet<ColumnType> = new Set(["datetime", "created_at", "updated_at"]);
export const isDatetimeType = (type: ColumnType): boolean => DATETIME_TYPES.has(type);

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** The ops the popover and the builder offer for a column; `keep` (a clause's current op) stays listed so it can be seen. */
export function filterOpsFor(col: Pick<ColumnDTO, "type">, keep?: FilterOp): readonly FilterOp[] {
  const ops = FILTER_OPS[col.type];
  return isDatetimeType(col.type) ? ops.filter((op) => op !== "neq" || keep === "neq") : ops;
}

/** The local-zone bounds of a `YYYY-MM-DD` day as ISO instants (inclusive at both ends), or null for other text. */
function dayBounds(day: string): [string, string] | null {
  const m = DAY_RE.exec(day);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]) - 1, Number(m[3])];
  const lo = new Date(y, mo, d, 0, 0, 0, 0);
  if (Number.isNaN(lo.getTime()) || lo.getMonth() !== mo) return null;
  return [lo.toISOString(), new Date(y, mo, d, 23, 59, 59, 999).toISOString()];
}

/** The day (`YYYY-MM-DD`) a whole-day range covers, so a stored range reopens as "is on"; null for any other range. */
export function dayOfRange(lo: unknown, hi: unknown): string | null {
  if (typeof lo !== "string" || typeof hi !== "string") return null;
  const d = new Date(lo);
  if (Number.isNaN(d.getTime())) return null;
  const pad = (n: number) => String(n).padStart(2, "0");
  const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const bounds = dayBounds(day);
  return bounds && bounds[0] === new Date(lo).toISOString() && bounds[1] === new Date(hi).toISOString() ? day : null;
}

/** What is sent for a clause the user built: a datetime "is on <day>" becomes the day's range; everything else as is. */
export function normalizeClause(col: Pick<ColumnDTO, "type">, clause: FilterClause): FilterClause {
  if (!isDatetimeType(col.type) || clause.op !== "eq" || typeof clause.value !== "string") return clause;
  const bounds = dayBounds(clause.value);
  return bounds ? { column: clause.column, op: "between", value: bounds } : clause;
}

// ---- values --------------------------------------------------------------------------------------------------------

/** True when the value is complete enough to send for this op (a `between` needs both ends, low not after high). */
export function isCompleteValue(col: Pick<ColumnDTO, "type">, op: FilterOp, value: unknown): boolean {
  void col;
  if (NO_VALUE_OPS.has(op)) return true;
  if (ARRAY_OPS.has(op)) return Array.isArray(value) && value.length > 0;
  if (value && typeof value === "object" && !Array.isArray(value) && typeof (value as { relative?: unknown }).relative === "string") return RELATIVE_OPS.has(op);
  const filled = (v: unknown) => v !== null && v !== undefined && v !== "";
  if (op === "between") {
    if (!Array.isArray(value) || !filled(value[0]) || !filled(value[1])) return false;
    return !(value[0] > value[1]);
  }
  return filled(value);
}

/** A React key for a facet value: null, "null", 1 and "1" are four different rows. */
export const facetRowKey = (value: unknown): string => `${value === null ? "null" : typeof value}:${String(value)}`;

/** The inverse of `normalizeClause` for display and editing: a datetime whole-day `between` becomes `eq` that day. */
export function denormalizeClause(col: Pick<ColumnDTO, "type"> | undefined, clause: FilterClause): FilterClause {
  if (!col || !isDatetimeType(col.type) || clause.op !== "between" || !Array.isArray(clause.value)) return clause;
  const day = dayOfRange(clause.value[0], clause.value[1]);
  return day ? { column: clause.column, op: "eq", value: day } : clause;
}

/** The value a clause starts with when its operator changes (a relative date carries over between the operators that take one). */
export function valueForOp(op: FilterOp, prev: unknown, from: FilterOp, col: Pick<ColumnDTO, "type">): unknown {
  if (NO_VALUE_OPS.has(op)) return undefined;
  // a datetime "is on" holds a day, every other datetime op an instant: neither fits the other
  if (isDatetimeType(col.type) && (op === "eq") !== (from === "eq") && typeof prev === "string") return null;
  if (ARRAY_OPS.has(op)) return Array.isArray(prev) ? prev : [];
  if (prev && typeof prev === "object" && !Array.isArray(prev) && "relative" in prev) return RELATIVE_OPS.has(op) ? prev : null;
  if (op === "between") return [null, null];
  return Array.isArray(prev) ? null : prev ?? null;
}
