import type { RelativeDate } from '@wb/types';
import { resolveRelativeRange } from '../../src/modules/rows/query/relative-dates';
import { relativeRangeSql } from '../../src/modules/reports/compiler/relative-sql';
import { adminSql, closeAdminSql } from '../support/db';

// track-an-analytics.md Task 21: the SQL rendering of the eight relative dates agrees with resolveRelativeRange.
// The production SQL reads now(); here the same builder is given a pinned clock literal via its `nowSql` argument.

const TZ = 'Asia/Kolkata';
const RELS: RelativeDate[] = ['today', 'yesterday', 'last_7_days', 'last_30_days', 'this_week', 'this_month', 'last_month', 'this_year'];

// 20 fixed clocks: IST midnight edges, month/year/week boundaries, leap day, mid-day and late evening instants.
const CLOCKS = [
  '2026-10-01T18:29:59Z',
  '2026-10-01T18:30:00Z',
  '2026-09-26T19:30:00Z',
  '2026-10-04T00:00:00Z',
  '2026-10-04T12:00:00Z',
  '2026-10-04T23:59:59Z',
  '2026-12-31T18:29:59Z',
  '2026-12-31T18:30:00Z',
  '2027-01-01T00:00:00Z',
  '2026-01-01T00:00:00Z',
  '2026-02-28T18:29:59Z',
  '2026-02-28T18:30:00Z',
  '2028-02-28T18:30:00Z',
  '2028-02-29T10:00:00Z',
  '2026-03-01T00:00:00Z',
  '2026-06-30T18:30:00Z',
  '2026-09-27T05:00:00Z', // Sunday
  '2026-09-27T18:30:00Z', // Monday 00:00 IST
  '2026-09-28T03:00:00Z',
  '2026-05-15T07:45:30Z',
];

afterAll(async () => {
  await closeAdminSql();
});

describe('[reports] relativeRangeSql agrees with resolveRelativeRange at 20 clocks', () => {
  test('clock list has 20 entries', () => expect(CLOCKS).toHaveLength(20));

  test.each(CLOCKS)('clock %s', async (clock) => {
    const now = `timestamptz '${clock}'`;
    const select = RELS.flatMap((rel, i) => {
      const t = relativeRangeSql(rel, TZ, 'timestamptz', now);
      const d = relativeRangeSql(rel, TZ, 'date', now);
      return [`(${t.from}) as tf${i}`, `(${t.to}) as tt${i}`, `(${d.from}) as df${i}`, `(${d.to}) as dt${i}`];
    });
    const [row] = await adminSql<Record<string, Date>>(`select ${select.join(', ')}`);
    const iso = (v: Date): string => v.toISOString();
    // pg parses `date` into a local-midnight JS Date; format from its local parts.
    const ymd = (v: Date): string => `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
    RELS.forEach((rel, i) => {
      const want = resolveRelativeRange(rel, TZ, new Date(clock));
      expect({
        rel,
        fromTs: iso(row![`tf${i}`]!),
        toTs: iso(row![`tt${i}`]!),
      }).toEqual({ rel, fromTs: want.fromTs, toTs: want.toTs });
      expect({
        rel,
        fromDate: ymd(row![`df${i}`]!),
        toDate: ymd(row![`dt${i}`]!),
      }).toEqual({ rel, fromDate: want.fromDate, toDate: want.toDate });
    });
  });
});
