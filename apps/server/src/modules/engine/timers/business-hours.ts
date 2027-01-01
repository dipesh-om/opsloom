/** Working days (1 = Mon … 7 = Sun) and daily opening hours ('HH:MM', local time) of a workspace (`settings.businessHours`). */
export interface BusinessCalendar {
  days: number[];
  start: string;
  end: string;
}

export const DEFAULT_BUSINESS_CALENDAR: BusinessCalendar = { days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' };

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
/** More than a year of consecutive closed days cannot happen with a valid calendar; the scan stops instead of looping. */
const MAX_DAYS = 400;

const HH_MM = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** Minutes after local midnight of an 'HH:MM' string, or null when it is not one. */
function minutesOf(hhmm: string): number | null {
  const m = HH_MM.exec(hhmm);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/** A usable calendar (a working day, opening before closing), else the default: a bad setting never blocks a timer. */
function usable(cal: BusinessCalendar): { days: Set<number>; open: number; close: number } {
  const open = minutesOf(cal.start);
  const close = minutesOf(cal.end);
  const days = cal.days.filter((d) => Number.isInteger(d) && d >= 1 && d <= 7);
  if (open === null || close === null || open >= close || days.length === 0) return usable(DEFAULT_BUSINESS_CALENDAR);
  return { days: new Set(days), open, close };
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    formatters.set(tz, f);
  }
  return f;
}

/** The local wall clock of `t` in `tz`, as the UTC ms of the same digits ("naive" ms). Millisecond digits are `t`'s own. */
function naiveMs(t: number, tz: string): number {
  const p: Record<string, number> = {};
  for (const part of formatter(tz).formatToParts(new Date(t))) if (part.type !== 'literal') p[part.type] = Number(part.value);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, ((t % 1000) + 1000) % 1000);
}

/** The instant whose wall clock in `tz` reads `naive` (a gap hour resolves forward, an overlap to the first occurrence). */
function fromNaive(naive: number, tz: string): number {
  const first = naive - (naiveMs(naive, tz) - naive);
  return naive - (naiveMs(first, tz) - first);
}

/**
 * `start` plus `minutes` of business time in `tz`: only minutes inside the calendar's opening hours on its working days
 * count. A start outside the hours begins counting at the next opening; a span that ends exactly at closing ends there.
 * Zero minutes returns the start when it is inside the hours, else the next opening. An invalid calendar is the default
 * one and a negative or non-finite duration is zero. Time-zone arithmetic is `Intl.DateTimeFormat` parts (no dependency).
 */
export function addBusinessMinutes(start: Date, minutes: number, cal: BusinessCalendar, tz: string): Date {
  const { days, open, close } = usable(cal);
  let remaining = (Number.isFinite(minutes) && minutes > 0 ? minutes : 0) * MINUTE_MS;
  const openMs = open * MINUTE_MS;
  const closeMs = close * MINUTE_MS;

  const local = naiveMs(start.getTime(), tz);
  let dayStart = Math.floor(local / DAY_MS) * DAY_MS; // the local calendar day, as naive ms at its midnight
  let cursor = local - dayStart;
  for (let i = 0; i < MAX_DAYS; i++, dayStart += DAY_MS, cursor = 0) {
    const dow = new Date(dayStart).getUTCDay() || 7;
    if (!days.has(dow)) continue;
    const from = Math.max(cursor, openMs);
    if (from >= closeMs) continue;
    if (remaining <= closeMs - from) return new Date(fromNaive(dayStart + from + remaining, tz));
    remaining -= closeMs - from;
  }
  throw new Error('addBusinessMinutes: no business time within the scan window');
}
