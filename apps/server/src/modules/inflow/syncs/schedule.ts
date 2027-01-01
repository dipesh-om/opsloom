import { USER_SCHEDULE_TZ } from '@wb/types';
import { CronExpressionParser } from 'cron-parser';
import { PlatformError } from '../../../common/errors';

const bad = (cron: string, why: string): PlatformError => new PlatformError('invalid_config', `Invalid schedule "${cron}": ${why}`, { scheduleCron: cron });

const NAMES = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|sun|mon|tue|wed|thu|fri|sat)\b/gi;

/** Trimmed, single-spaced: the form that is stored and compared. */
export const normalizeCron = (cron: string): string => cron.trim().split(/\s+/).join(' ');

/**
 * Sync schedules are standard five-field crons in USER_SCHEDULE_TZ (IST; minute hour day-of-month month day-of-week). Six fields (seconds),
 * `@aliases` and anything cron-parser rejects are `invalid_config`, so the minimum interval is one minute.
 */
export function validateCron(cron: string): void {
  nextRunAt(cron, new Date());
}

/** The first fire time strictly after `from`, evaluated in `tz` (default IST). Invalid or never-firing expressions throw `invalid_config`. */
export function nextRunAt(cron: string, from: Date, tz: string = USER_SCHEDULE_TZ): Date {
  const c = normalizeCron(cron);
  if (c.split(' ').length !== 5) throw bad(cron, 'expected five fields');
  // cron-parser also takes H, L, W, # and ?; only the standard syntax (numbers, names, * , - /) is a sync schedule.
  if (/[^0-9*,/\-\s]/.test(c.replace(NAMES, ''))) throw bad(cron, 'only standard five-field cron syntax is supported');
  try {
    return CronExpressionParser.parse(c, { currentDate: from, tz }).next().toDate();
  } catch {
    throw bad(cron, 'not a valid cron expression');
  }
}
