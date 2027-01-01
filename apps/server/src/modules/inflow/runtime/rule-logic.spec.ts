import type { JsonLogic, SyncMapping } from '@wb/types';
import { recordAsOf, syncRuleRefs } from './rule-logic';

describe('[rules] inflow evaluation date', () => {
  const res = (v: unknown, tz: string | null = 'Asia/Kolkata') => recordAsOf({ at: v }, '$.at', tz, '2030-01-01');
  const at = (v: unknown, tz: string | null = 'Asia/Kolkata') => {
    const r = res(v, tz);
    return 'date' in r ? r.date : `error:${r.error}`;
  };

  test('[rules] an ISO date stays, a datetime is read in the workspace zone, an offset-less datetime is UTC', () => {
    expect(at('2026-09-10')).toBe('2026-09-10');
    expect(at('2026-08-31T20:00:00.000Z')).toBe('2026-09-01');
    expect(at('2026-08-31T20:00:00+00:00')).toBe('2026-09-01');
    expect(at('2026-09-01T01:30:00+05:30')).toBe('2026-09-01');
    // no offset: UTC, whatever the server zone is
    expect(at('2026-08-31T20:00:00')).toBe('2026-09-01');
    expect(at('2026-08-31T20:00:00', 'UTC')).toBe('2026-08-31');
  });

  test('[rules] a missing, null or empty value is today', () => {
    for (const v of [undefined, null, '']) expect(at(v)).toBe('2030-01-01');
    expect(recordAsOf({}, null, null, '2030-01-01')).toEqual({ date: '2030-01-01' });
    expect(recordAsOf({ at: '2026-09-10' }, 'at', null, '2030-01-01')).toEqual({ date: '2030-01-01' }); // an unreadable path
  });

  test('[rules] a present value that is not a date is a record error, not today', () => {
    for (const v of ['2026-02-30', '2026-13-01', 'Sep 10 2026', '10/09/2026', '2026-09-10 12:00', '2026', 5, true, '2026-02-30T10:00:00Z']) expect(res(v)).toEqual({ error: 'The as-of value at $.at is not a valid date' });
  });
});

describe('[rules] inflow rule references', () => {
  const sync = (mapping: SyncMapping[], filters: JsonLogic | null = null) => ({ filters, mapping, asOf: null });

  test('[rules] a rule transform collects the rule calls inside its input expr sources', () => {
    const { refs, needed } = syncRuleRefs(
      sync([
        {
          source: '$.n',
          columnId: 'c',
          transform: { rule: 'outer', inputs: { a: { expr: { rule: ['inner', { x: { var: 'value' } }, { version: 3 }] } }, b: { const: 1 }, c: { input: 'value' } } },
        },
      ]),
    );
    expect(needed).toBe(true);
    expect(refs).toEqual([{ key: 'outer' }, { key: 'inner', version: 3 }]);
  });
});
