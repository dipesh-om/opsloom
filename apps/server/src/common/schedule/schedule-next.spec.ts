import { nextInvokerRun } from './schedule-next';

describe('[platform] schedule invoker next run', () => {
  const from = new Date('2026-09-27T10:07:00Z');
  test('interval patterns are zone-independent', () => {
    expect(nextInvokerRun('*/5 * * * *', from)?.toISOString()).toBe('2026-09-27T10:10:00.000Z');
  });
  test('a user cron is read in IST: 0 9 * * * is 03:30 UTC', () => {
    expect(nextInvokerRun('0 9 * * *', from)?.toISOString()).toBe('2026-09-28T03:30:00.000Z');
  });
  test('strictly after `from`', () => {
    expect(nextInvokerRun('*/5 * * * *', new Date('2026-09-27T10:10:00Z'))?.toISOString()).toBe('2026-09-27T10:15:00.000Z');
  });
  test('whitespace is normalised', () => {
    expect(nextInvokerRun('  */5   * * * * ', from)?.toISOString()).toBe('2026-09-27T10:10:00.000Z');
  });
  test('invalid, six-field, alias and extension crons are null', () => {
    for (const c of ['not a cron', '', '* * * * * *', '@daily', '61 * * * *', 'H * * * *', '0 0 L * *']) expect(nextInvokerRun(c, from)).toBeNull();
  });
});
