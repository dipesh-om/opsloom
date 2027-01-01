import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { addDays, addMinutes, dayOfWeek, daysBetween, localDate, monthStart, parseDate, parseInstant, weekStart, DateArgError } from './dates.ts';

describe('[rules] date helpers', () => {
  test('parseDate accepts real YYYY-MM-DD dates only', () => {
    assert.equal(typeof parseDate('2026-02-28'), 'number');
    assert.equal(parseDate('2024-02-29') !== null, true);
    for (const bad of ['2026-02-29', '2026-13-01', '2026-00-10', '2026-1-1', '26-01-01', ' 2026-01-01', '2026-01-01T00:00:00Z', '']) {
      assert.throws(() => parseDate(bad), DateArgError, bad);
    }
  });
  test('parseInstant needs an offset and rejects loose forms', () => {
    assert.equal(parseInstant('2026-09-10T21:00:00Z'), Date.UTC(2026, 8, 10, 21));
    assert.equal(parseInstant('2026-09-10T21:00Z'), Date.UTC(2026, 8, 10, 21));
    assert.equal(parseInstant('2026-09-10T21:00:00.250+05:30'), Date.UTC(2026, 8, 10, 15, 30, 0, 250));
    for (const bad of ['2026-09-10', '2026-09-10T21:00:00', '2026-09-10 21:00:00Z', '2026-09-10T25:00:00Z', 'x']) {
      assert.throws(() => parseInstant(bad), DateArgError, bad);
    }
  });
  test('arithmetic is calendar-exact in UTC', () => {
    assert.equal(daysBetween('2026-03-28', '2026-03-30'), 2);
    assert.equal(addDays('2026-12-31', 1), '2027-01-01');
    assert.equal(addDays('2024-02-28', 1), '2024-02-29');
    assert.equal(addMinutes('2026-03-29T00:30:00Z', 60), '2026-03-29T01:30:00Z');
    assert.equal(localDate('2026-03-29T00:30:00Z', 'Europe/London'), '2026-03-29');
    assert.equal(localDate('2026-12-31T20:00:00Z', 'Asia/Kolkata'), '2027-01-01');
    assert.equal(dayOfWeek('2026-10-05'), 1);
    assert.equal(weekStart('2026-10-05'), '2026-10-05');
    assert.equal(monthStart('2026-02-17'), '2026-02-01');
  });
  test('years before 1000 and after 9999 are refused or formatted safely', () => {
    assert.throws(() => addDays('0001-01-01', -1), DateArgError);
    assert.throws(() => addDays('9999-12-31', 1), DateArgError);
  });
});
