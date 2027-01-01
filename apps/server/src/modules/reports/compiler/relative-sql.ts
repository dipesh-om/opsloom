import type { RelativeDate } from '@wb/types';
import { quoteLiteral } from '../../tables/ddl/physical';

/** Half-open bound expressions: `col >= from and col < to`. */
export interface RelativeBounds {
  from: string;
  to: string;
}

/** IANA-style zone names only (letters, digits, `_`, `+`, `-`, `/`); the report compiler passes the constant 'Asia/Kolkata'. */
const TZ = /^[A-Za-z][A-Za-z0-9_+\-/]*$/;

/** Regex first (safe to emit), then Intl must know the zone. */
function assertZone(tz: string): void {
  let ok = TZ.test(tz);
  if (ok) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
    } catch {
      ok = false;
    }
  }
  if (!ok) throw new Error(`relativeRangeSql: invalid time zone ${JSON.stringify(tz)}`);
}

/**
 * SQL for the bounds of a relative date, built from the clock at query/refresh time (never frozen), the SQL twin of
 * `resolveRelativeRange`. `timestamptz` bounds are the UTC instants of local midnights; `date` bounds are local dates.
 * `nowSql` exists for tests that pin the clock; production callers leave it as `now()`.
 */
export function relativeRangeSql(rel: RelativeDate, tz: string, colSqlType: 'timestamptz' | 'date', nowSql = 'now()'): RelativeBounds {
  assertZone(tz);
  const zone = quoteLiteral(tz);
  const clock = nowSql === 'now()' ? nowSql : `(${nowSql})`;
  const local = `${clock} at time zone ${zone}`;
  const day = `date_trunc('day', ${local})`;
  const ranges: Record<RelativeDate, [string, string]> = {
    today: [day, `${day} + interval '1 day'`],
    yesterday: [`${day} - interval '1 day'`, day],
    last_7_days: [`${day} - interval '6 days'`, `${day} + interval '1 day'`],
    last_30_days: [`${day} - interval '29 days'`, `${day} + interval '1 day'`],
    // date_trunc('week') starts on Monday (ISO), matching resolveRelativeRange.
    this_week: [`date_trunc('week', ${local})`, `date_trunc('week', ${local}) + interval '7 days'`],
    this_month: [`date_trunc('month', ${local})`, `date_trunc('month', ${local}) + interval '1 month'`],
    last_month: [`date_trunc('month', ${local}) - interval '1 month'`, `date_trunc('month', ${local})`],
    this_year: [`date_trunc('year', ${local})`, `date_trunc('year', ${local}) + interval '1 year'`],
  };
  const [from, to] = ranges[rel];
  const bound = (e: string): string => (colSqlType === 'date' ? `(${e})::date` : `(${e}) at time zone ${zone}`);
  return { from: bound(from), to: bound(to) };
}
