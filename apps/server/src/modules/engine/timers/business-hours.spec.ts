import { addBusinessMinutes, DEFAULT_BUSINESS_CALENDAR, type BusinessCalendar } from './business-hours';

const IST = 'Asia/Kolkata';
const add = (iso: string, minutes: number, tz = IST, cal: BusinessCalendar = DEFAULT_BUSINESS_CALENDAR): string => addBusinessMinutes(new Date(iso), minutes, cal, tz).toISOString();

describe('[engine] business hours', () => {
  test('Friday 17:30 IST + 60 business minutes → Monday 09:30 IST', () => expect(add('2026-10-02T12:00:00Z', 60)).toBe('2026-10-05T04:00:00.000Z'));
  test('a start before opening begins counting at opening', () => expect(add('2026-09-28T02:00:00Z', 30)).toBe('2026-09-28T04:00:00.000Z'));
  test('a start inside the hours that fits before closing stays the same day', () => expect(add('2026-09-28T05:00:00Z', 90)).toBe('2026-09-28T06:30:00.000Z'));
  test('a start on a weekend begins counting on Monday at opening', () => expect(add('2026-10-03T06:00:00Z', 15)).toBe('2026-10-05T03:45:00.000Z'));
  test('a start after closing begins counting the next business day', () => expect(add('2026-09-28T14:00:00Z', 30)).toBe('2026-09-29T04:00:00.000Z'));
  test('a span longer than a day crosses several days (9 h day: 1200 min = 2 days + 120 min)', () => expect(add('2026-09-28T03:30:00Z', 1200)).toBe('2026-09-30T05:30:00.000Z'));
  test('exactly the time left before closing ends at closing, not the next day', () => expect(add('2026-09-28T12:00:00Z', 30)).toBe('2026-09-28T12:30:00.000Z'));
  test('zero minutes on a business day inside the hours is the start itself', () => expect(add('2026-09-28T05:00:00Z', 0)).toBe('2026-09-28T05:00:00.000Z'));
  test('seconds of the start are kept', () => expect(add('2026-09-28T05:00:30Z', 10)).toBe('2026-09-28T05:10:30.000Z'));
  test('a custom calendar (Sat-Sun, 10:00-12:00)', () => {
    const cal: BusinessCalendar = { days: [6, 7], start: '10:00', end: '12:00' };
    // Wed 2026-09-30 counts from Saturday 2026-10-03 10:00 UTC: 150 min: 120 on Saturday, 30 on Sunday
    expect(add('2026-09-30T09:00:00Z', 150, 'UTC', cal)).toBe('2026-10-04T10:30:00.000Z');
  });
  test('daylight saving: New York across the spring-forward night keeps local opening hours', () => {
    // Fri 2026-03-06 17:30 EST (UTC-5) + 60: 30 before closing, 30 after Monday's opening at 09:00 EDT (UTC-4, the clocks moved on Sunday)
    expect(add('2026-03-06T22:30:00Z', 60, 'America/New_York')).toBe('2026-03-09T13:30:00.000Z');
  });
  test('a calendar with no days or an end before its start falls back to the default calendar', () => {
    expect(add('2026-10-02T12:00:00Z', 60, IST, { days: [], start: '09:00', end: '18:00' })).toBe('2026-10-05T04:00:00.000Z');
    expect(add('2026-10-02T12:00:00Z', 60, IST, { days: [1, 2, 3, 4, 5], start: '18:00', end: '09:00' })).toBe('2026-10-05T04:00:00.000Z');
  });
  test('a negative or non-finite duration is treated as zero', () => expect(add('2026-09-28T05:00:00Z', -5)).toBe('2026-09-28T05:00:00.000Z'));
});
