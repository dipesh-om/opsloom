import { birthdayMonthDays, localDate } from './birthday-rule.service';

describe('[rows] [ledger] birthday rule: which dates of birth are today\'s', () => {
  test('the day is read in the rule timezone', () => {
    expect(localDate(new Date('2026-03-13T20:00:00Z'), 'Asia/Kolkata')).toEqual({ year: 2026, month: 3, day: 14 });
    expect(localDate(new Date('2026-03-13T20:00:00Z'), 'UTC')).toEqual({ year: 2026, month: 3, day: 13 });
  });

  test('a Feb 29 birthday is Feb 28 or Mar 1 in a common year and the 29th in a leap year, 1900 and 2100 being common', () => {
    expect(birthdayMonthDays({ year: 2027, month: 2, day: 28 }, 'feb28')).toEqual(['02-28', '02-29']);
    expect(birthdayMonthDays({ year: 2027, month: 2, day: 28 }, 'mar1')).toEqual(['02-28']);
    expect(birthdayMonthDays({ year: 2027, month: 3, day: 1 }, 'mar1')).toEqual(['03-01', '02-29']);
    expect(birthdayMonthDays({ year: 2028, month: 2, day: 28 }, 'feb28')).toEqual(['02-28']);
    expect(birthdayMonthDays({ year: 2028, month: 2, day: 29 }, 'feb28')).toEqual(['02-29']);
    expect(birthdayMonthDays({ year: 2100, month: 2, day: 28 }, 'feb28')).toEqual(['02-28', '02-29']);
    expect(birthdayMonthDays({ year: 2000, month: 2, day: 28 }, 'feb28')).toEqual(['02-28']);
  });
});
