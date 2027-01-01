import type { ColumnTypeDescriptor } from '../column-types/descriptor.ts';
import { isUuid } from '../ids.ts';
import type { FilterOp } from './filter-ops.ts';
import { RelativeDateEnum } from './filters.ts';

// Which values a filter operator takes, per column type: one rule for the rows API, a report definition when it is saved or
// built, and `wb lint`.

const MAX_LIST_VALUES = 1000;

/** What a filter value is compared as. */
type ValueKind = 'text' | 'number' | 'date' | 'datetime' | 'option' | 'uuid' | 'none';

/**
 * The value kind of a descriptor, from its compare family: text_ci is free text, or an exact option key when the facet
 * label is 'option' (single_select, status); a text[] holds option keys too; the other families map one to one.
 */
const VALUE_KIND: Readonly<Record<ColumnTypeDescriptor['storage']['compare'], (d: ColumnTypeDescriptor) => ValueKind>> = {
  text_ci: (d) => (d.facet.label === 'option' ? 'option' : 'text'),
  text_array: () => 'option',
  numeric: () => 'number',
  date: () => 'date',
  timestamptz: () => 'datetime',
  uuid: () => 'uuid',
  boolean: () => 'none',
  none: () => 'none',
};

/** Value shape per operator: none (value ignored), one scalar, a [lo, hi] range, or a 1–1000 list. */
type OpShape = 'none' | 'scalar' | 'range' | 'list';
const OP_SHAPE: Readonly<Record<FilterOp, OpShape>> = {
  is_empty: 'none', is_not_empty: 'none', is_true: 'none', is_false: 'none',
  eq: 'scalar', neq: 'scalar', gt: 'scalar', gte: 'scalar', lt: 'scalar', lte: 'scalar',
  contains: 'scalar', not_contains: 'scalar', starts: 'scalar', ends: 'scalar',
  between: 'range',
  in: 'list', not_in: 'list', has_any: 'list', has_all: 'list', has_none: 'list',
};

/**
 * The operators that also take {relative: RelativeDate} on a date or datetime. `eq`, `neq` and `between` read it as the whole range;
 * lt = before its first day, gte = from its first day, lte = through its last day, gt = after its last day.
 */
export const RELATIVE_OPS: ReadonlySet<FilterOp> = new Set(['eq', 'neq', 'between', 'lt', 'lte', 'gt', 'gte']);
const RELATIVE_KINDS: ReadonlySet<ValueKind> = new Set(['date', 'datetime']);

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})?$/;

function isCalendarDate(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1) return false;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  return d <= [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1]!;
}

/**
 * Postgres refuses year 0000 (22008) and zone offsets beyond ±15:59 (22009); the shape checks below accept both, so
 * every date/datetime value bound into SQL (filters, cursors) passes this too.
 */
export const pgAccepts = (v: string): boolean => !v.startsWith('0000-') && !/[+-](1[6-9]|2\d):\d{2}$/.test(v);

export const isDate = (v: unknown): v is string => {
  const m = typeof v === 'string' ? DATE_RE.exec(v) : null;
  return !!m && isCalendarDate(Number(m[1]), Number(m[2]), Number(m[3])) && pgAccepts(v as string);
};

/** ISO 8601 date and time, zone optional (no zone means UTC); same rule as the cell validator. */
export const isDateTime = (v: unknown): v is string => {
  const m = typeof v === 'string' ? DATETIME_RE.exec(v) : null;
  if (!m || !isCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]))) return false;
  if (Number(m[4]) > 23 || Number(m[5]) > 59 || Number(m[6] ?? 0) > 59) return false;
  const zone = m[7];
  return (!zone || zone === 'Z' || (Number(zone.slice(1, 3)) <= 23 && Number(zone.slice(4, 6)) <= 59)) && pgAccepts(v as string);
};

/** A scalar operand (eq, gt, contains, one end of between). Text operands must be non-empty. */
const SCALAR_OK: Readonly<Record<ValueKind, (v: unknown) => boolean>> = {
  text: (v) => typeof v === 'string' && v !== '',
  number: (v) => typeof v === 'number' && Number.isFinite(v),
  date: isDate,
  datetime: isDateTime,
  option: (v) => typeof v === 'string' && v !== '',
  uuid: isUuid,
  none: () => false,
};

/** One element of an in-family list; null ("(Empty)") is accepted for every kind. Unknown options match nothing. */
const ELEMENT_OK: Readonly<Record<ValueKind, (v: unknown) => boolean>> = {
  ...SCALAR_OK,
  text: (v) => typeof v === 'string',
  option: (v) => typeof v === 'string',
};

/** Orders two absolute operands of a between (lo ≤ hi). */
const ORDER_KEY: Readonly<Partial<Record<ValueKind, (v: unknown) => number>>> = {
  number: (v) => v as number,
  date: (v) => Date.parse(`${v as string}T00:00:00Z`),
  datetime: (v) => Date.parse(DATETIME_RE.exec(v as string)![7] ? (v as string) : `${v as string}Z`),
};

const isRelative = (v: unknown): boolean =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && Object.keys(v).length === 1 &&
  RelativeDateEnum.safeParse((v as { relative?: unknown }).relative).success;

/** Whether a filter on a column of this type takes `value` for `op`. The operator itself is checked by the caller (the type's `filterOps`). */
export function filterValueOk(d: ColumnTypeDescriptor, op: FilterOp, value: unknown): boolean {
  const kind = VALUE_KIND[d.storage.compare](d);
  const relativeOk = RELATIVE_KINDS.has(kind) && RELATIVE_OPS.has(op);
  const scalar = (v: unknown) => SCALAR_OK[kind](v) || (relativeOk && isRelative(v));
  const shapes: Record<OpShape, () => boolean> = {
    none: () => true,
    scalar: () => scalar(value),
    range: () => {
      if (relativeOk && isRelative(value)) return true;
      if (!Array.isArray(value) || value.length !== 2 || !value.every(scalar)) return false;
      const [lo, hi] = value;
      const key = ORDER_KEY[kind];
      return isRelative(lo) || isRelative(hi) || !key || key(lo) <= key(hi);
    },
    list: () =>
      Array.isArray(value) && value.length >= 1 && value.length <= MAX_LIST_VALUES &&
      value.every((v) => v === null || ELEMENT_OK[kind](v)),
  };
  return shapes[OP_SHAPE[op]]();
}
