import { errorCodeOf, inflowRunLink, runAlertText } from './alerts';

describe('[inflow] run alert text', () => {
  const sync = { name: 'Nightly orders', tableName: 'Orders' };
  test('a failed run carries the error code only, never upstream text', () => {
    const t = runAlertText('failed', sync, { error: 'dead_letter: HTTP 500 {"echo":"secret-body"}', rowsFailed: 0 });
    expect(t.title).toBe('Inflow sync "Nightly orders" failed');
    expect(t.body).toBe('The sync into Orders failed (dead_letter). Open the run for details.');
    expect(t.body).not.toContain('secret-body');
  });
  test('error codes: a leading machine code, else a generic one', () => {
    expect(errorCodeOf('quota_exceeded: over')).toBe('quota_exceeded');
    expect(errorCodeOf('HTTP 500: boom')).toBe('error');
    expect(errorCodeOf(null)).toBe('error');
  });
  test('the run link opens the table Inflow tab on the run', () => {
    expect(inflowRunLink('w1', 't1', 'r1')).toBe('/w/w1/tables/t1?tab=inflow&run=r1');
  });
  test('a failed run without an error still reads', () => {
    expect(runAlertText('failed', sync, { error: null, rowsFailed: 0 }).body).toContain('(error)');
  });
  test('a partial run counts the rows, singular and plural', () => {
    expect(runAlertText('partial', sync, { error: null, rowsFailed: 1 }).body).toMatch(/^1 row could not/);
    expect(runAlertText('partial', sync, { error: null, rowsFailed: 12 }).body).toMatch(/^12 rows could not/);
    expect(runAlertText('partial', sync, { error: null, rowsFailed: 2 }).title).toBe('Inflow sync "Nightly orders" finished with errors');
  });
});
