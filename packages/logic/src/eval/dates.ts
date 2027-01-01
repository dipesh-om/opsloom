// Date arithmetic for rules. Dates are `YYYY-MM-DD` text, datetimes are ISO instants (with Z or an offset). Everything is
// UTC calendar arithmetic with no clock (`Date.now` is never read) and years are limited to 0001..9999, so a result
// always prints in the same text on Node and Chromium.

export class DateArgError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DateArgError';
  }
}

const DAY_MS = 86_400_000;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const INSTANT_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:\d{2})$/;
const MAX_MS = 8.64e15;

/** Milliseconds of a calendar day in UTC (setUTCFullYear, because Date.UTC maps years 0..99 to 1900..1999). */
function dayMs(y: number, m: number, d: number): number {
  const dt = new Date(0);
  dt.setUTCFullYear(y, m - 1, d);
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) throw new DateArgError('not a real calendar date');
  return dt.getTime();
}

/** A `YYYY-MM-DD` date as the milliseconds of its UTC midnight. */
export function parseDate(text: string): number {
  const m = DATE_RE.exec(text);
  if (!m) throw new DateArgError(`"${clip(text)}" is not a date (YYYY-MM-DD)`);
  const y = Number(m[1]);
  if (y < 1) throw new DateArgError('year out of range');
  return dayMs(y, Number(m[2]), Number(m[3]));
}

/** An ISO instant (a date, a time and Z or an offset) as epoch milliseconds. */
export function parseInstant(text: string): number {
  const m = INSTANT_RE.exec(text);
  if (!m) throw new DateArgError(`"${clip(text)}" is not an ISO datetime with a time zone offset`);
  const y = Number(m[1]);
  const hh = Number(m[4]);
  const mm = Number(m[5]);
  const ss = m[6] === undefined ? 0 : Number(m[6]);
  if (y < 1 || hh > 23 || mm > 59 || ss > 59) throw new DateArgError(`"${clip(text)}" is not a valid datetime`);
  let offset = 0;
  if (m[8] !== 'Z') {
    const oh = Number(m[8].slice(1, 3));
    const om = Number(m[8].slice(4, 6));
    if (oh > 23 || om > 59) throw new DateArgError('invalid offset');
    offset = (oh * 60 + om) * (m[8][0] === '-' ? -1 : 1);
  }
  const ms = m[7] === undefined ? 0 : Number(m[7].slice(0, 3).padEnd(3, '0'));
  return dayMs(y, Number(m[2]), Number(m[3])) + ((hh * 60 + mm - offset) * 60 + ss) * 1000 + ms;
}

const clip = (s: string) => (s.length > 40 ? `${s.slice(0, 40)}...` : s);

function checkRange(ms: number): number {
  if (!Number.isFinite(ms) || Math.abs(ms) > MAX_MS) throw new DateArgError('date out of range');
  const y = new Date(ms).getUTCFullYear();
  if (y < 1 || y > 9999) throw new DateArgError('year out of range (0001..9999)');
  return ms;
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0');
function formatDate(ms: number): string {
  const d = new Date(checkRange(ms));
  return `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

function wholeNumber(n: number, what: string): number {
  if (!Number.isInteger(n)) throw new DateArgError(`${what} must be a whole number`);
  return n;
}

/** b - a in whole days. */
export function daysBetween(a: string, b: string): number {
  return Math.round((parseDate(b) - parseDate(a)) / DAY_MS);
}
export function addDays(date: string, n: number): string {
  return formatDate(parseDate(date) + wholeNumber(n, 'the number of days') * DAY_MS);
}
/** A datetime plus minutes, as a UTC instant (`...Z`, with milliseconds only when not zero). */
export function addMinutes(instant: string, n: number): string {
  const ms = checkRange(parseInstant(instant) + wholeNumber(n, 'the number of minutes') * 60_000);
  return new Date(ms).toISOString().replace(/\.000Z$/, 'Z');
}

const formatters = new Map<string, Intl.DateTimeFormat>();
const OFFSET_RE = /^GMT(?:([+-])(\d{1,2})(?::(\d{2}))?(?::(\d{2}))?)?$/;

/** The zone's UTC offset at an instant, in milliseconds (from the `longOffset` name, e.g. "GMT+05:30"). */
function zoneOffsetMs(ms: number, zone: string): number {
  let f = formatters.get(zone);
  if (f === undefined) {
    try {
      f = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longOffset' });
    } catch {
      throw new DateArgError(`unknown time zone "${clip(zone)}"`);
    }
    if (formatters.size >= 64) formatters.clear();
    formatters.set(zone, f);
  }
  const name = f.formatToParts(new Date(ms)).find((p) => p.type === 'timeZoneName')?.value ?? '';
  const m = OFFSET_RE.exec(name);
  if (!m) throw new DateArgError(`time zone "${clip(zone)}" has no usable offset`);
  if (m[1] === undefined) return 0;
  const secs = Number(m[2]) * 3600 + Number(m[3] ?? 0) * 60 + Number(m[4] ?? 0);
  return (m[1] === '-' ? -secs : secs) * 1000;
}

/**
 * The calendar date of an instant in an IANA zone: the instant shifted by the zone's offset at that instant, then UTC
 * calendar arithmetic, so the local date is held to 0001..9999 like every other date (Intl alone prints year 10000, and
 * 1 BC as "0001" in its era-based years).
 */
export function localDate(instant: string, zone: string): string {
  const ms = checkRange(parseInstant(instant));
  return formatDate(ms + zoneOffsetMs(ms, zone));
}

/** 1 is Monday .. 7 is Sunday. */
export function dayOfWeek(date: string): number {
  const d = new Date(parseDate(date)).getUTCDay();
  return d === 0 ? 7 : d;
}
export function weekStart(date: string): string {
  return formatDate(parseDate(date) - (dayOfWeek(date) - 1) * DAY_MS);
}
export function monthStart(date: string): string {
  parseDate(date);
  return `${date.slice(0, 8)}01`;
}
