import { types } from 'pg';
import '../../../db/db.service';
import { dayKey, todayUtc } from './quotas';

describe('[inflow] quota day handling', () => {
  test('dayKey normalizes text and Date to the same YYYY-MM-DD (UTC parts)', () => {
    expect(dayKey('2026-03-05')).toBe('2026-03-05');
    expect(dayKey(new Date('2026-03-05T00:00:00Z'))).toBe('2026-03-05');
    expect(dayKey(new Date('2026-03-05T23:59:59Z'))).toBe('2026-03-05');
  });
  test('todayUtc uses the UTC date, not the local one', () => {
    expect(todayUtc(new Date('2026-03-05T23:30:00Z'))).toBe('2026-03-05');
    expect(todayUtc(new Date('2026-03-06T00:00:01Z'))).toBe('2026-03-06');
  });
  test('tripwire: db.service still parses date columns (OID 1082) as text; quota code relies on it and casts day::text anyway', () => {
    // If this fails, db.service.ts changed its global pg parser: re-check every read of inflow_usage.day (quotas.ts).
    expect(types.getTypeParser(1082)('2026-03-05')).toBe('2026-03-05');
  });
});
