import type { RelativeDate } from '@wb/types';

/** Half-open range: `fromDate` inclusive, `toDate` exclusive (YYYY-MM-DD in the zone); `fromTs`/`toTs` are the UTC instants of those local midnights. */
export interface RelativeRange {
  fromDate: string;
  toDate: string;
  fromTs: string;
  toTs: string;
}

const DAY_MS = 86_400_000;

/** Plain calendar dates are carried as UTC-midnight epoch ms, so arithmetic never sees a zone. */
const parseDate = (d: string): number => Date.parse(`${d}T00:00:00Z`);
const formatDate = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const addDays = (d: string, n: number): string => formatDate(parseDate(d) + n * DAY_MS);
const firstOfMonth = (d: string, monthDelta = 0): string => {
  const t = new Date(parseDate(d));
  return formatDate(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + monthDelta, 1));
};
const firstOfYear = (d: string, yearDelta = 0): string => formatDate(Date.UTC(new Date(parseDate(d)).getUTCFullYear() + yearDelta, 0, 1));
/** ISO weeks start on Monday. */
const mondayOf = (d: string): string => addDays(d, -((new Date(parseDate(d)).getUTCDay() + 6) % 7));

/** [fromDate, toDate) for each relative range, given the viewer's local "today". */
const RANGES: Readonly<Record<RelativeDate, (today: string) => [string, string]>> = Object.freeze({
  today: (t) => [t, addDays(t, 1)],
  yesterday: (t) => [addDays(t, -1), t],
  last_7_days: (t) => [addDays(t, -6), addDays(t, 1)],
  last_30_days: (t) => [addDays(t, -29), addDays(t, 1)],
  this_week: (t) => [mondayOf(t), addDays(mondayOf(t), 7)],
  this_month: (t) => [firstOfMonth(t), firstOfMonth(t, 1)],
  last_month: (t) => [firstOfMonth(t, -1), firstOfMonth(t)],
  this_year: (t) => [firstOfYear(t), firstOfYear(t, 1)],
});

/**
 * Formatters are keyed by the caller's zone string. Intl accepts any casing ("aSiA/kOlKaTa") and offset zones
 * ("+05:30"), so the key space is unbounded even after upstream validation; cap it (oldest-first eviction).
 */
const FORMATTER_CACHE_MAX = 1000;
const dateFormatters = new Map<string, Intl.DateTimeFormat>();
const wallFormatters = new Map<string, Intl.DateTimeFormat>();

function cached(map: Map<string, Intl.DateTimeFormat>, tz: string, make: () => Intl.DateTimeFormat): Intl.DateTimeFormat {
  let f = map.get(tz);
  if (!f) {
    f = make();
    if (map.size >= FORMATTER_CACHE_MAX) map.delete(map.keys().next().value!);
    map.set(tz, f);
  }
  return f;
}

/** Local calendar date (YYYY-MM-DD) of an instant in `tz`. */
function localDate(tz: string, at: Date): string {
  return cached(dateFormatters, tz, () => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' })).format(at);
}

/** Local wall-clock time of instant `t` in `tz`, expressed as if it were UTC epoch ms. */
function wallMs(tz: string, t: number): number {
  const f = cached(wallFormatters, tz, () =>
    new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }),
  );
  const p: Record<string, number> = {};
  for (const part of f.formatToParts(new Date(t))) if (part.type !== 'literal') p[part.type] = Number(part.value);
  return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!) + (t % 1000 + 1000) % 1000;
}

const offsetAt = (tz: string, t: number): number => wallMs(tz, t) - t;

/**
 * UTC instant of local midnight of `date` in `tz`. Two-pass offset guess; when that local midnight does not
 * exist (a DST gap starting at 00:00), returns the first valid instant after it (the transition instant).
 */
function localMidnightInstant(date: string, tz: string): number {
  const wall = parseDate(date);
  const t1 = wall - offsetAt(tz, wall);
  if (wallMs(tz, t1) === wall) return t1;
  const t2 = wall - offsetAt(tz, t1);
  if (wallMs(tz, t2) === wall) return t2;
  // Gap: the wall time is skipped. Find the smallest instant whose wall time is at or after midnight.
  let lo = Math.min(t1, t2);
  let hi = Math.max(t1, t2);
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (wallMs(tz, mid) >= wall) hi = mid;
    else lo = mid;
  }
  return wallMs(tz, lo) >= wall ? lo : hi;
}

/** Resolves a relative date to the viewer's calendar days in `tz` (IANA zone), relative to `now`. */
export function resolveRelativeRange(r: RelativeDate, tz: string, now: Date): RelativeRange {
  const [fromDate, toDate] = RANGES[r](localDate(tz, now));
  return {
    fromDate,
    toDate,
    fromTs: new Date(localMidnightInstant(fromDate, tz)).toISOString(),
    toTs: new Date(localMidnightInstant(toDate, tz)).toISOString(),
  };
}
