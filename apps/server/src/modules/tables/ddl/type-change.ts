import { type CellValue, type ColumnDTO, type ColumnOptions, type ColumnType, validateCell } from '@wb/types';
import { quoteLiteral } from './physical';

// Type conversion matrix for changeColumnType (spec §2.5, plan Task 8). Each entry yields two SQL fragments over an
// already-quoted column expression `c` of the old type:
//   convertible(c): boolean, never null for a non-null c (wrapped in coalesce(…, false) unless constant),
//   using(c):       the value in the new type; only evaluated where convertible(c) is true.
// The service applies `case when <convertible> then <using> else null end` (ALTER … USING, or the Task 15b shadow
// trigger over `new.c_<hex>`) and counts failures as `c is not null and not (<convertible>)`.
//
// Decisions:
// - from === to → null (the service rejects no-op changes before asking for a conversion).
// - member, link, file, status, system and unknown types → null in both directions.
// - Text parsing trims (btrim) the source; text → datetime without an explicit zone is read as UTC, with a zone it is
//   honoured; special inputs ('now', 'infinity', …) are refused by requiring an ISO date prefix.
// - Select targets match (trimmed) values against `opts.options`, the target choice values; with no options every
//   non-null value fails (convertible is `false`).
// - Rendering to text is session-independent: dates as YYYY-MM-DD, datetimes as UTC ISO 8601 with milliseconds,
//   checkboxes as 'true'/'false', multi-selects joined by ', '.

export interface Conversion {
  convertible: (c: string) => string;
  using: (c: string) => string;
}

export interface ConversionOptions {
  /** Target select choice values (single_select / multi_select targets). */
  options?: string[];
}

type TextLike = 'text' | 'long_text' | 'email' | 'url' | 'phone';
const TEXT_LIKES: readonly TextLike[] = ['text', 'long_text', 'email', 'url', 'phone'];
const isTextLike = (t: string): t is TextLike => (TEXT_LIKES as readonly string[]).includes(t);

/** Types whose values render to text for a text-like target. */
const TO_TEXT: Readonly<Partial<Record<ColumnType, (c: string) => string>>> = {
  text: (c) => c,
  long_text: (c) => c,
  email: (c) => c,
  url: (c) => c,
  phone: (c) => c,
  single_select: (c) => c,
  number: (c) => `${c}::text`,
  currency: (c) => `${c}::text`,
  date: (c) => `to_char(${c}, 'YYYY-MM-DD')`,
  datetime: (c) => `to_char(${c} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
  // `::text` (not `case when c then 'true' else 'false' end`) so a null checkbox stays null: `case when null then
  // … else … end` falls through to the else branch and would render null as the string 'false'.
  checkbox: (c) => `${c}::text`,
  multi_select: (c) => `array_to_string(${c}, ', ')`,
};

/** Format re-check for a text-like target over a text expression; null = no check. */
const TEXT_FORMAT: Readonly<Record<TextLike, ((t: string) => string) | null>> = {
  text: null,
  long_text: null,
  email: (t) => `${t} ~* '^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$'`,
  url: (t) => `${t} ~* '^https?://'`,
  phone: (t) => `${t} ~ '^\\+?[0-9 ()-]{7,20}$'`,
};

const NUMBER_RE = `'^-?[0-9]+(\\.[0-9]+)?$'`;
const DATE_RE = `'^\\d{4}-\\d{2}-\\d{2}$'`;
const DATETIME_PREFIX_RE = `'^\\d{4}-\\d{2}-\\d{2}'`;
/** A datetime with no zone designator (read as UTC). */
const DATETIME_NAIVE_RE = `'^\\d{4}-\\d{2}-\\d{2}([T ]\\d{2}:\\d{2}(:\\d{2}(\\.\\d+)?)?)?$'`;

const guard = (expr: string) => `coalesce((${expr}), false)`;
const always = () => 'true';

function optionArray(options: string[] | undefined): string | null {
  if (!options || options.length === 0) return null;
  return `array[${options.map(quoteLiteral).join(', ')}]::text[]`;
}

function trimmedArray(c: string): string {
  return `array(select btrim(u.x) from unnest(string_to_array(${c}, ',')) with ordinality as u(x, n) order by u.n)`;
}

/** Conversions from a text-like source to a non-text target. */
function fromText(to: ColumnType, opts: ConversionOptions): Conversion | null {
  const t = (c: string) => `btrim(${c})`;
  switch (to) {
    case 'number':
      return { convertible: (c) => guard(`${t(c)} ~ ${NUMBER_RE}`), using: (c) => `${t(c)}::numeric` };
    case 'currency':
      return {
        convertible: (c) => guard(`${t(c)} ~ ${NUMBER_RE} and pg_input_is_valid(${t(c)}, 'numeric(18,2)')`),
        using: (c) => `${t(c)}::numeric(18,2)`,
      };
    case 'date':
      return {
        convertible: (c) => guard(`${t(c)} ~ ${DATE_RE} and pg_input_is_valid(${t(c)}, 'date')`),
        using: (c) => `${t(c)}::date`,
      };
    case 'datetime':
      return {
        convertible: (c) => guard(`${t(c)} ~ ${DATETIME_PREFIX_RE} and pg_input_is_valid(${t(c)}, 'timestamptz')`),
        using: (c) =>
          `(case when ${t(c)} ~ ${DATETIME_NAIVE_RE} then (${t(c)}::timestamp at time zone 'UTC') else ${t(c)}::timestamptz end)`,
      };
    case 'checkbox':
      return {
        convertible: (c) => guard(`lower(${t(c)}) in ('true', 'false')`),
        using: (c) => `(lower(${t(c)}) = 'true')`,
      };
    case 'single_select': {
      const arr = optionArray(opts.options);
      return {
        convertible: (c) => (arr ? guard(`${t(c)} = any(${arr})`) : 'false'),
        using: (c) => t(c),
      };
    }
    case 'multi_select': {
      const arr = optionArray(opts.options);
      return {
        convertible: (c) => (arr ? guard(`${trimmedArray(c)} <@ ${arr}`) : 'false'),
        using: (c) => trimmedArray(c),
      };
    }
    default:
      return null;
  }
}

export function conversion(from: ColumnType, to: ColumnType, opts: ConversionOptions = {}): Conversion | null {
  if (from === to) return null;

  // Anything → text-like (text-likes, single_select, number, currency, date, datetime, checkbox, multi_select).
  if (isTextLike(to)) {
    const render = Object.prototype.hasOwnProperty.call(TO_TEXT, from) ? TO_TEXT[from] : undefined;
    if (!render) return null;
    const check = TEXT_FORMAT[to];
    return {
      convertible: check ? (c) => guard(check(render(c))) : always,
      using: render,
    };
  }

  if (isTextLike(from)) return fromText(to, opts);

  switch (`${from}->${to}`) {
    case 'number->currency':
      return {
        convertible: (c) => guard(`${c} <> 'NaN'::numeric and pg_input_is_valid(${c}::text, 'numeric(18,2)')`),
        using: (c) => `${c}::numeric(18,2)`,
      };
    case 'currency->number':
      return { convertible: always, using: (c) => `${c}::numeric` };
    case 'date->datetime':
      return { convertible: always, using: (c) => `(${c}::timestamp at time zone 'UTC')` };
    case 'datetime->date':
      return { convertible: always, using: (c) => `((${c} at time zone 'UTC')::date)` };
    case 'single_select->multi_select': {
      const arr = optionArray(opts.options);
      return {
        convertible: (c) => (arr ? guard(`${c} = any(${arr})`) : 'false'),
        using: (c) => `array[${c}]::text[]`,
      };
    }
    default:
      return null;
  }
}

const ALL_TYPES: readonly ColumnType[] = [
  'text', 'long_text', 'email', 'url', 'phone', 'number', 'currency', 'date', 'datetime', 'checkbox',
  'single_select', 'multi_select', 'member', 'link', 'file', 'photo_checklist', 'location', 'status', 'code_sequence',
  'auto_number', 'created_at', 'updated_at', 'created_by', 'updated_by',
];

/** Every (from, to) pair with a conversion. */
export const CONVERSION_PAIRS: ReadonlyArray<readonly [ColumnType, ColumnType]> = ALL_TYPES.flatMap((a) =>
  ALL_TYPES.filter((b) => conversion(a, b, { options: ['x'] }) !== null).map((b) => [a, b] as const),
);

/** Types that take no `defaultValue`: a member, a linked row or a file is chosen per row. */
export const NO_DEFAULT_TYPES: ReadonlySet<ColumnType> = new Set<ColumnType>(['member', 'link', 'file', 'photo_checklist', 'location', 'status', 'code_sequence']);

/**
 * A column's `defaultValue` after a type change (in-place and shadow-column swap alike): re-validated against the new
 * type/options (`validateCell`, as `addColumn` does for a fresh one); one that no longer fits (a select value dropped
 * from the new choices, a value out of range, a type that takes no default at all) is cleared to `null` rather than
 * carried forward stale, and `cleared` says so (there is no endpoint to edit the default alone).
 */
export function defaultAfterTypeChange(column: ColumnDTO, toType: ColumnType, options: ColumnOptions): { value: CellValue | null; cleared: boolean } {
  if (column.defaultValue === null) return { value: null, cleared: false };
  if (NO_DEFAULT_TYPES.has(toType)) return { value: null, cleared: true };
  const r = validateCell({ ...column, type: toType, options, defaultValue: null }, column.defaultValue);
  return r.ok ? { value: r.value, cleared: false } : { value: null, cleared: true };
}
