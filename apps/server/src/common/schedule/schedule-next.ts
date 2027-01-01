import { USER_SCHEDULE_TZ } from '@wb/types';
import { CronExpressionParser } from 'cron-parser';

const NAMES = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|sun|mon|tue|wed|thu|fri|sat)\b/gi;

/**
 * The first fire time strictly after `from` of a schedule invoker's five-field cron, evaluated in USER_SCHEDULE_TZ (IST).
 * Postgres cannot parse cron without pg_cron, so `private.schedule_invoker` takes this as `p_next` (spec §7.4) and the
 * `invoker.reschedule` job recomputes it after each fire. Returns null for anything that is not a standard five-field cron
 * (six fields, `@aliases`, cron-parser's H/L/W/#/? extensions) or that never fires.
 */
export function nextInvokerRun(cron: string, from: Date): Date | null {
  const c = cron.trim().split(/\s+/).join(' ');
  if (c.split(' ').length !== 5 || /[^0-9*,/\-\s]/.test(c.replace(NAMES, ''))) return null;
  try {
    return CronExpressionParser.parse(c, { currentDate: from, tz: USER_SCHEDULE_TZ }).next().toDate();
  } catch {
    return null;
  }
}
