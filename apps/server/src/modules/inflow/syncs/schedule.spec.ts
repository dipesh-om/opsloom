import { INFLOW_SCHEDULE_PRESETS, USER_SCHEDULE_TZ } from '@wb/types';
import { PlatformError } from '../../../common/errors';
import { nextRunAt, normalizeCron, validateCron } from './schedule';

const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    return e instanceof PlatformError ? e.code : 'other';
  }
  return undefined;
};

describe('[inflow] schedules', () => {
  test('"every X" presets are valid crons', () => {
    for (const c of Object.values(INFLOW_SCHEDULE_PRESETS)) expect(() => validateCron(c)).not.toThrow();
  });
  test('nextRunAt for */15 from 10:07 is 10:15 UTC (interval patterns are zone-independent)', () => {
    expect(nextRunAt('*/15 * * * *', new Date('2026-09-27T10:07:00Z')).toISOString()).toBe('2026-09-27T10:15:00.000Z');
  });
  test('nextRunAt is strictly after `from` (on the boundary it moves to the next slot)', () => {
    expect(nextRunAt('*/15 * * * *', new Date('2026-09-27T10:15:00Z')).toISOString()).toBe('2026-09-27T10:30:00.000Z');
  });
  test('USER_SCHEDULE_TZ is Asia/Kolkata and is the default zone', () => {
    expect(USER_SCHEDULE_TZ).toBe('Asia/Kolkata');
    const from = new Date('2026-09-27T10:07:00Z');
    expect(nextRunAt('0 9 * * *', from).toISOString()).toBe(nextRunAt('0 9 * * *', from, USER_SCHEDULE_TZ).toISOString());
  });
  test('[reports] nextRunAt in an explicit zone: 06:00 IST is the next 00:30Z, and the same cron in UTC stays at 06:00Z', () => {
    const from = new Date('2026-09-27T10:07:00Z');
    expect(nextRunAt('0 6 * * *', from, 'Asia/Kolkata').toISOString()).toBe('2026-09-28T00:30:00.000Z');
    expect(nextRunAt('0 6 * * *', from, 'UTC').toISOString()).toBe('2026-09-28T06:00:00.000Z');
    expect(nextRunAt('0 6 * * *', new Date('2026-09-27T00:00:00Z'), 'Asia/Kolkata').toISOString()).toBe('2026-09-27T00:30:00.000Z');
  });
  test('daily and weekly presets fire at IST midnight (18:30 UTC the evening before)', () => {
    expect(nextRunAt(INFLOW_SCHEDULE_PRESETS.daily, new Date('2026-09-27T10:07:00Z')).toISOString()).toBe('2026-09-27T18:30:00.000Z');
    expect(nextRunAt(INFLOW_SCHEDULE_PRESETS.weekly, new Date('2026-09-27T10:07:00Z')).toISOString()).toBe('2026-09-27T18:30:00.000Z'); // Monday 28th 00:00 IST
  });
  test('a user cron shifts: 0 9 * * * is 03:30 UTC, and an explicit tz still wins', () => {
    const from = new Date('2026-09-27T10:07:00Z');
    expect(nextRunAt('0 9 * * *', from).toISOString()).toBe('2026-09-28T03:30:00.000Z');
    expect(nextRunAt('0 9 * * *', from, 'UTC').toISOString()).toBe('2026-09-28T09:00:00.000Z');
  });
  test('six-field, alias or garbage cron → invalid_config', () => {
    expect(codeOf(() => validateCron('* * * * * *'))).toBe('invalid_config');
    expect(codeOf(() => validateCron('@daily'))).toBe('invalid_config');
    expect(codeOf(() => validateCron('often'))).toBe('invalid_config');
    expect(codeOf(() => validateCron('61 * * * *'))).toBe('invalid_config');
    expect(codeOf(() => validateCron(''))).toBe('invalid_config');
  });
  test("cron-parser's non-standard syntax (H, L, W, #, ?) is refused; names and steps are fine", () => {
    for (const c of ['H * * * *', '0 0 L * *', '0 0 15W * *', '0 0 * * 1#2', '0 0 ? * *', '0 0 * * 5L']) expect(codeOf(() => validateCron(c))).toBe('invalid_config');
    for (const c of ['0 0 * jan mon-fri', '*/5 1-3 * * *', '0 8,20 * * sun', '0 0 1 JUL WED']) expect(() => validateCron(c)).not.toThrow();
  });
  test('normalizeCron trims and collapses whitespace', () => {
    expect(normalizeCron('  */5   *\t* *  * ')).toBe('*/5 * * * *');
    expect(() => validateCron('  */5   * *  * *  ')).not.toThrow();
  });
});
