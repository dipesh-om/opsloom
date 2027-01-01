/**
 * Incremental cursor order (track E decision "Cursor"): values compare numerically if both are numbers, as dates if
 * both parse as dates, and as strings (UTF-16 code units, locale-free) otherwise. The cursor is stored as text.
 *
 * - "Number" means a finite JSON-style decimal (`-12`, `1.5`, `1e3`); integers compare exactly via BigInt, so ids
 *   beyond 2^53 order correctly.
 * - "Date" means ISO 8601 (`YYYY-MM-DD`, optionally `T`/space + `hh:mm[:ss[.fff…]]` + `Z`/`±hh[:]mm`) that is a real
 *   calendar value. V8's lenient `Date.parse` is not used on anything else, so `"9"` or `"abc 1"` are never dates.
 *   A date-time without an offset is read as UTC, so the order does not depend on the server's time zone.
 * - Ties keep the current cursor. `null`, `undefined`, `''`, `NaN`, `±Infinity`, invalid `Date`s, booleans and
 *   objects never move or erase the cursor.
 */

const NUMERIC = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?$/;
const INTEGER = /^-?(0|[1-9][0-9]*)$/;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:?\d{2})?)?$/i;

/** A candidate cursor as text, or null when it cannot be a cursor. */
function asText(v: unknown): string | null {
  if (typeof v === 'string') return v === '' ? null : v;
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : null;
  if (typeof v === 'bigint') return v.toString();
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  return null;
}

function isNumeric(s: string): boolean {
  return NUMERIC.test(s) && Number.isFinite(Number(s));
}

function compareNumeric(a: string, b: string): number {
  if (INTEGER.test(a) && INTEGER.test(b)) {
    const x = BigInt(a);
    const y = BigInt(b);
    return x === y ? 0 : x < y ? -1 : 1;
  }
  return Math.sign(Number(a) - Number(b));
}

/**
 * An ISO 8601 date as `[epoch ms, sub-millisecond digits]`, or null. `Date` truncates fractions to milliseconds, so the
 * extra digits (padded to a fixed width) break ties between microsecond timestamps. Rejects shapes that `Date` would
 * roll over (`2026-02-30`).
 */
function parseDate(s: string): [number, string] | null {
  const m = ISO_DATE.exec(s);
  if (!m) return null;
  const [, y, mo, d, hh, mm, ss, frac, tz] = m;
  const month = Number(mo);
  const day = Number(d);
  if (month < 1 || month > 12 || day < 1) return null;
  const daysInMonth = new Date(Date.UTC(Number(y), month, 0)).getUTCDate();
  if (day > daysInMonth) return null;
  if (hh !== undefined && (Number(hh) > 23 || Number(mm) > 59 || (ss !== undefined && Number(ss) > 59))) return null;
  // `YYYY-MM-DD` alone is UTC per ECMAScript; a date-time without an offset is local there, so pin it to UTC.
  const normalized = hh !== undefined && tz === undefined ? `${s.replace(' ', 'T')}Z` : s.replace(' ', 'T');
  const ms = Date.parse(normalized);
  return Number.isNaN(ms) ? null : [ms, (frac ?? '').slice(3).padEnd(12, '0').slice(0, 12)];
}

/** Negative when a < b, 0 when equal, positive when a > b, by the cursor order above. */
function compareCursor(a: string, b: string): number {
  if (isNumeric(a) && isNumeric(b)) return compareNumeric(a, b);
  const da = parseDate(a);
  const db = parseDate(b);
  if (da !== null && db !== null) return Math.sign(da[0] - db[0]) || (da[1] === db[1] ? 0 : da[1] < db[1] ? -1 : 1);
  return a === b ? 0 : a < b ? -1 : 1;
}

/** The greater of the current cursor `a` and a record's cursor value `b`, as text. Ties keep `a`. */
export function maxCursor(a: string | null, b: unknown): string | null {
  const bt = asText(b);
  if (bt === null) return a;
  if (a === null) return bt;
  return compareCursor(a, bt) >= 0 ? a : bt;
}

const BARE_FIELD = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/**
 * The record path of a sync's `cursorField`: a bare field name (`updated_at`, the usual form) or a `$` path as is; any
 * other text is one top-level key, quoted.
 */
export function cursorReadPath(cursorField: string): string {
  if (cursorField.startsWith('$')) return cursorField;
  return BARE_FIELD.test(cursorField) ? `$.${cursorField}` : `$[${JSON.stringify(cursorField)}]`;
}
