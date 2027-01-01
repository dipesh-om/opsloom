import type { RelativeDate } from '@wb/types';
import { resolveRelativeRange } from './relative-dates';

describe('[query] relative dates', () => {
  const now = new Date('2026-09-26T19:30:00Z'); // 01:00 IST on 2026-09-27 (Sunday)
  test('today in IST is the IST day, as dates and instants', () =>
    expect(resolveRelativeRange('today', 'Asia/Kolkata', now)).toEqual({ fromDate: '2026-09-27', toDate: '2026-09-28', fromTs: '2026-09-26T18:30:00.000Z', toTs: '2026-09-27T18:30:00.000Z' }));
  test('today in UTC is still the 26th', () => expect(resolveRelativeRange('today', 'UTC', now).fromDate).toBe('2026-09-26'));
  test('yesterday, last_7_days (today inclusive), last_30_days', () => {
    expect(resolveRelativeRange('yesterday', 'Asia/Kolkata', now)).toMatchObject({ fromDate: '2026-09-26', toDate: '2026-09-27' });
    expect(resolveRelativeRange('last_7_days', 'Asia/Kolkata', now)).toMatchObject({ fromDate: '2026-09-21', toDate: '2026-09-28' });
    expect(resolveRelativeRange('last_30_days', 'Asia/Kolkata', now)).toMatchObject({ fromDate: '2026-08-29', toDate: '2026-09-28' });
  });
  test('this_week starts Monday (ISO)', () => expect(resolveRelativeRange('this_week', 'Asia/Kolkata', now)).toMatchObject({ fromDate: '2026-09-21', toDate: '2026-09-28' }));
  test('this_month, last_month, this_year', () => {
    expect(resolveRelativeRange('this_month', 'Asia/Kolkata', now)).toMatchObject({ fromDate: '2026-09-01', toDate: '2026-10-01' });
    expect(resolveRelativeRange('last_month', 'Asia/Kolkata', now)).toMatchObject({ fromDate: '2026-08-01', toDate: '2026-09-01' });
    expect(resolveRelativeRange('this_year', 'Asia/Kolkata', now)).toMatchObject({ fromDate: '2026-01-01', toDate: '2027-01-01' });
  });
  test('DST zone: local midnight maps to the right instant', () =>
    expect(resolveRelativeRange('today', 'America/New_York', new Date('2026-11-01T12:00:00Z')).toTs).toBe('2026-11-02T05:00:00.000Z'));

  test('every RelativeDate member resolves to a non-empty half-open range', () => {
    const all: RelativeDate[] = ['today', 'yesterday', 'last_7_days', 'last_30_days', 'this_week', 'this_month', 'last_month', 'this_year'];
    for (const r of all) {
      const range = resolveRelativeRange(r, 'Asia/Kolkata', now);
      expect(range.fromDate < range.toDate).toBe(true);
      expect(Date.parse(range.fromTs)).toBeLessThan(Date.parse(range.toTs));
    }
  });
  test('this_week on a Monday starts that Monday', () =>
    expect(resolveRelativeRange('this_week', 'UTC', new Date('2026-09-21T00:00:00Z'))).toMatchObject({ fromDate: '2026-09-21', toDate: '2026-09-28' }));
  test('this_week spanning a year boundary', () =>
    expect(resolveRelativeRange('this_week', 'UTC', new Date('2027-01-01T10:00:00Z'))).toMatchObject({ fromDate: '2026-12-28', toDate: '2027-01-04' }));
  test('last_month in January is December of the previous year', () => {
    const jan = new Date('2026-01-15T12:00:00Z');
    expect(resolveRelativeRange('last_month', 'UTC', jan)).toEqual({ fromDate: '2025-12-01', toDate: '2026-01-01', fromTs: '2025-12-01T00:00:00.000Z', toTs: '2026-01-01T00:00:00.000Z' });
    expect(resolveRelativeRange('this_month', 'UTC', jan)).toMatchObject({ fromDate: '2026-01-01', toDate: '2026-02-01' });
  });
  test('this_month in December ends at next year', () =>
    expect(resolveRelativeRange('this_month', 'UTC', new Date('2026-12-31T23:59:59Z'))).toMatchObject({ fromDate: '2026-12-01', toDate: '2027-01-01' }));
  test('yesterday on Jan 1 and last_7_days crossing the year', () => {
    const jan1 = new Date('2026-01-01T08:00:00Z');
    expect(resolveRelativeRange('yesterday', 'UTC', jan1)).toMatchObject({ fromDate: '2025-12-31', toDate: '2026-01-01' });
    expect(resolveRelativeRange('last_7_days', 'UTC', jan1)).toMatchObject({ fromDate: '2025-12-26', toDate: '2026-01-02' });
  });
  test('last_30_days crossing a (28-day) February', () =>
    expect(resolveRelativeRange('last_30_days', 'UTC', new Date('2026-03-05T12:00:00Z'))).toMatchObject({ fromDate: '2026-02-04', toDate: '2026-03-06' }));
  test('last_30_days crossing a leap February', () =>
    expect(resolveRelativeRange('last_30_days', 'UTC', new Date('2028-03-05T12:00:00Z'))).toMatchObject({ fromDate: '2028-02-05', toDate: '2028-03-06' }));
  test('DST spring-forward day in New York is 23 hours', () =>
    expect(resolveRelativeRange('today', 'America/New_York', new Date('2026-03-08T12:00:00Z'))).toEqual({ fromDate: '2026-03-08', toDate: '2026-03-09', fromTs: '2026-03-08T05:00:00.000Z', toTs: '2026-03-09T04:00:00.000Z' }));
  test('DST fall-back day in New York is 25 hours', () =>
    expect(resolveRelativeRange('today', 'America/New_York', new Date('2026-11-01T12:00:00Z'))).toMatchObject({ fromTs: '2026-11-01T04:00:00.000Z', toTs: '2026-11-02T05:00:00.000Z' }));
  test('non-existent local midnight (Santiago DST gap) uses the first valid instant after it', () =>
    expect(resolveRelativeRange('today', 'America/Santiago', new Date('2026-09-06T12:00:00Z'))).toMatchObject({ fromDate: '2026-09-06', fromTs: '2026-09-06T04:00:00.000Z', toTs: '2026-09-07T03:00:00.000Z' }));
  test('non-hour offset: Asia/Kathmandu (+05:45)', () => {
    expect(resolveRelativeRange('today', 'Asia/Kathmandu', now)).toEqual({ fromDate: '2026-09-27', toDate: '2026-09-28', fromTs: '2026-09-26T18:15:00.000Z', toTs: '2026-09-27T18:15:00.000Z' });
    expect(resolveRelativeRange('today', 'Asia/Kathmandu', new Date('2026-09-26T18:00:00Z')).fromDate).toBe('2026-09-26'); // 23:45 local
  });
  test('negative offset: the evening in Los Angeles is still the UTC-previous day', () =>
    expect(resolveRelativeRange('today', 'America/Los_Angeles', new Date('2026-09-27T05:00:00Z'))).toEqual({ fromDate: '2026-09-26', toDate: '2026-09-27', fromTs: '2026-09-26T07:00:00.000Z', toTs: '2026-09-27T07:00:00.000Z' }));
  test('DST gap at midnight in a positive-offset zone (Beirut) starts at the transition instant', () =>
    expect(resolveRelativeRange('today', 'Asia/Beirut', new Date('2026-03-29T09:00:00Z'))).toMatchObject({ fromDate: '2026-03-29', fromTs: '2026-03-28T22:00:00.000Z', toTs: '2026-03-29T21:00:00.000Z' }));
  test('repeated local midnight (Havana fall-back at 01:00) uses the earlier occurrence', () =>
    expect(resolveRelativeRange('today', 'America/Havana', new Date('2026-11-01T12:00:00Z'))).toMatchObject({ fromDate: '2026-11-01', fromTs: '2026-11-01T04:00:00.000Z', toTs: '2026-11-02T05:00:00.000Z' }));
  test('a skipped calendar day (Apia 2011-12-30) is an empty range at the next midnight', () =>
    expect(resolveRelativeRange('yesterday', 'Pacific/Apia', new Date('2011-12-30T12:00:00Z'))).toMatchObject({ fromDate: '2011-12-30', toDate: '2011-12-31', fromTs: '2011-12-30T10:00:00.000Z', toTs: '2011-12-30T10:00:00.000Z' }));
  test('zone strings Intl accepts in other spellings resolve identically', () => {
    const want = resolveRelativeRange('today', 'Asia/Kolkata', now);
    expect(resolveRelativeRange('today', 'aSiA/kOlKaTa', now)).toEqual(want);
    expect(resolveRelativeRange('today', '+05:30', now)).toEqual(want);
  });
  test('many distinct zone spellings keep resolving correctly (bounded formatter cache)', () => {
    const want = resolveRelativeRange('today', 'Asia/Kolkata', now);
    const spell = (i: number) => [...'asia/kolkata'].map((c, j) => ((i >> j) & 1 ? c.toUpperCase() : c)).join('');
    for (let i = 0; i < 1100; i++) expect(resolveRelativeRange('today', spell(i), now)).toEqual(want);
  });
});
