import type { RelativeDate } from '@wb/types';
import { relativeRangeSql } from './relative-sql';

const Z = `'Asia/Kolkata'`;
const L = `now() at time zone ${Z}`;
const D = `date_trunc('day', ${L})`;
const ts = (e: string): string => `(${e}) at time zone ${Z}`;

describe('[reports] relativeRangeSql', () => {
  test('last_7_days on timestamptz matches the spec rendering', () => {
    const r = relativeRangeSql('last_7_days', 'Asia/Kolkata', 'timestamptz');
    expect(r.from).toBe(`(date_trunc('day', now() at time zone 'Asia/Kolkata') - interval '6 days') at time zone 'Asia/Kolkata'`);
    expect(r.to).toBe(`(date_trunc('day', now() at time zone 'Asia/Kolkata') + interval '1 day') at time zone 'Asia/Kolkata'`);
  });

  const expected: Record<RelativeDate, [string, string]> = {
    today: [D, `${D} + interval '1 day'`],
    yesterday: [`${D} - interval '1 day'`, D],
    last_7_days: [`${D} - interval '6 days'`, `${D} + interval '1 day'`],
    last_30_days: [`${D} - interval '29 days'`, `${D} + interval '1 day'`],
    this_week: [`date_trunc('week', ${L})`, `date_trunc('week', ${L}) + interval '7 days'`],
    this_month: [`date_trunc('month', ${L})`, `date_trunc('month', ${L}) + interval '1 month'`],
    last_month: [`date_trunc('month', ${L}) - interval '1 month'`, `date_trunc('month', ${L})`],
    this_year: [`date_trunc('year', ${L})`, `date_trunc('year', ${L}) + interval '1 year'`],
  };

  test.each(Object.keys(expected) as RelativeDate[])('%s renders pinned SQL for timestamptz and date', (rel) => {
    const [from, to] = expected[rel];
    expect(relativeRangeSql(rel, 'Asia/Kolkata', 'timestamptz')).toEqual({
      from: ts(from),
      to: ts(to),
    });
    expect(relativeRangeSql(rel, 'Asia/Kolkata', 'date')).toEqual({
      from: `(${from})::date`,
      to: `(${to})::date`,
    });
  });

  test('nowSql pins the clock for tests', () => {
    expect(relativeRangeSql('today', 'UTC', 'date', `timestamptz '2026-10-01T18:30:00Z'`).from).toBe(
      `(date_trunc('day', (timestamptz '2026-10-01T18:30:00Z') at time zone 'UTC'))::date`,
    );
  });

  test('a custom nowSql is parenthesised; the default now() is not', () => {
    expect(relativeRangeSql('today', 'UTC', 'date', `a + b`).from).toContain(`(a + b) at time zone 'UTC'`);
    expect(relativeRangeSql('today', 'UTC', 'date').from).toContain(`now() at time zone 'UTC'`);
  });

  test('refuses a zone that Intl does not know', () => {
    expect(() => relativeRangeSql('today', 'Mars/Olympus', 'date')).toThrow(/time zone/);
  });

  test.each(["x'; drop table t; --", '', 'Asia Kolkata', '1/2'])('refuses unsafe zone %j', (tz) => {
    expect(() => relativeRangeSql('today', tz, 'date')).toThrow(/time zone/);
  });
});
