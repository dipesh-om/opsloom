import { assertScheduleInterval, nextRefreshAfterBuild } from './report-schedule';

const FROM = new Date('2026-09-27T10:07:00Z');
const code = (cron: string): string | undefined => {
  try {
    assertScheduleInterval(cron, FROM);
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return undefined;
};

describe('[reports] schedule interval rule (at least 15 minutes between the next 10 firings)', () => {
  test('[reports] every 2, 5 and 10 minutes are invalid_config', () => {
    for (const c of ['*/2 * * * *', '*/5 * * * *', '*/10 * * * *', '* * * * *']) expect([c, code(c)]).toEqual([c, 'invalid_config']);
  });
  test('[reports] every 15 minutes, hourly and daily are accepted, and the first firing is returned', () => {
    for (const c of ['*/15 * * * *', '0 * * * *', '0 6 * * *']) expect([c, code(c)]).toEqual([c, undefined]);
    expect(assertScheduleInterval('0 6 * * *', FROM).toISOString()).toBe('2026-09-28T00:30:00.000Z'); // 06:00 IST
  });
  test('[reports] uneven gaps count: 0 and 10 past the hour has a 10-minute gap', () => {
    expect(code('0,10 * * * *')).toBe('invalid_config');
    expect(code('0,15,45 * * * *')).toBeUndefined();
  });
  test('[reports] a cron that does not parse, or has six fields, is invalid_config', () => {
    for (const c of ['nonsense', '0 0 6 * * *', '@hourly']) expect([c, code(c)]).toEqual([c, 'invalid_config']);
  });
});

describe('[reports] next refresh when a build finishes', () => {
  test('[reports] a schedule set while the build ran (no next run held) gets one from its cron', () => {
    expect(nextRefreshAfterBuild('0 7 * * *', null, FROM)?.toISOString()).toBe('2026-09-28T01:30:00.000Z'); // 07:00 IST
  });
  test('[reports] a next run already held is kept, and no schedule leaves it null', () => {
    const held = new Date('2026-09-27T20:00:00Z');
    expect(nextRefreshAfterBuild('0 7 * * *', held, FROM)).toBe(held);
    expect(nextRefreshAfterBuild(null, null, FROM)).toBeNull();
  });
});
