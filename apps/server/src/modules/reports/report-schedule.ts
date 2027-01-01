import { REPORT_LIMITS, USER_SCHEDULE_TZ } from '@wb/types';
import { PlatformError } from '../../common/errors';
import { nextRunAt } from '../inflow/syncs/schedule';

/**
 * The next 10 firings of `cron` (read in IST) must be at least `scheduleMinIntervalMinutes` apart, else 422 `invalid_config`
 * (a bad cron is the same code, from `nextRunAt`). Returns the first firing.
 */
export function assertScheduleInterval(cron: string, from: Date): Date {
  const first = nextRunAt(cron, from, USER_SCHEDULE_TZ);
  let prev = first;
  for (let k = 1; k < 10; k++) {
    const at = nextRunAt(cron, prev, USER_SCHEDULE_TZ);
    if (at.getTime() - prev.getTime() < REPORT_LIMITS.scheduleMinIntervalMinutes * 60_000) {
      throw new PlatformError('invalid_config', `A report refreshes at most every ${REPORT_LIMITS.scheduleMinIntervalMinutes} minutes.`, { scheduleCron: cron, minIntervalMinutes: REPORT_LIMITS.scheduleMinIntervalMinutes });
    }
    prev = at;
  }
  return first;
}

/** The next fire of a stored schedule, or null when there is none (or the stored cron no longer parses). Reports are scheduled in IST. */
export function nextRefreshAt(cron: string | null, from: Date): Date | null {
  if (!cron) return null;
  try {
    return nextRunAt(cron, from, USER_SCHEDULE_TZ);
  } catch {
    return null;
  }
}

/**
 * `next_refresh_at` after a build finishes and the report is `ready`: the next run the schedule already holds, else one worked out from the cron.
 * A schedule set while the build ran stored null (a report that is not `ready` has no next run), so the finish step must not leave it null.
 */
export function nextRefreshAfterBuild(cron: string | null, held: Date | null, now: Date): Date | null {
  return held ?? nextRefreshAt(cron, now);
}
