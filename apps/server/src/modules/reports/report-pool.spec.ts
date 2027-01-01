import { assertReportWorkspace, ReportPool, REPORT_LOCK_CLASS, type ReportClientLike, type ReportPoolLike } from './report-pool';

const WS = '0192F0AA-0000-7000-8000-00000000ABCD';

function fakePool(lockResult = true) {
  const log: string[] = [];
  const released: unknown[] = [];
  const client: ReportClientLike = {
    async query(text, params) {
      log.push(params ? `${text.replace(/\s+/g, ' ').trim()} ${JSON.stringify(params)}` : text);
      if (/pg_try_advisory_lock/.test(text)) return { rows: [{ ok: lockResult }] };
      return { rows: [] };
    },
    release(d) {
      released.push(d ?? false);
    },
  };
  const pool: ReportPoolLike = { connect: async () => client, end: async () => undefined };
  return { pool, log, released };
}

describe('[reports] ReportPool', () => {
  test('a session is role, begin, transaction-local settings (bound), the work, commit, then a reset', async () => {
    const { pool, log, released } = fakePool();
    const p = new ReportPool({}, { pool });
    const out = await p.withSession(WS, async (s) => (await s.query('select 1'), 'done'));
    expect(out).toBe('done');
    expect(log[0]).toBe('set role wb_ddl');
    expect(log[1]).toBe('begin');
    expect(log[2]).toContain(`set_config('wb.report_ws', $4, true)`);
    expect(log[2]).toContain(JSON.stringify(['3s', '600s', '120s', WS.toLowerCase()]));
    expect(log.slice(3)).toEqual(['select 1', 'commit', 'rollback', 'reset all', 'reset role']);
    expect(released).toEqual([false]);
  });

  test('a throw rolls back and still resets the connection', async () => {
    const { pool, log } = fakePool();
    const p = new ReportPool({}, { pool });
    await expect(p.withSession(WS, async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(log).toContain('rollback');
    expect(log).not.toContain('commit');
    expect(log.slice(-2)).toEqual(['reset all', 'reset role']);
  });

  test('[security] wb.report_ws is a uuid: anything else never reaches the database', async () => {
    const { pool, log } = fakePool();
    const p = new ReportPool({}, { pool });
    for (const bad of ["x'; drop table t; --", '', 'not-a-uuid', `${WS}'`, '0192f0aa-0000-7000-8000-00000000abcd; select 1']) {
      await expect(p.withSession(bad, async () => 1)).rejects.toMatchObject({ code: 'internal' });
      await expect(p.tryWorkspaceLock(bad, async () => 1)).rejects.toMatchObject({ code: 'internal' });
      expect(() => assertReportWorkspace(bad)).toThrow();
    }
    expect(log).toEqual([]);
    expect(assertReportWorkspace(WS)).toBe(WS.toLowerCase());
  });

  test('the workspace lock runs work on the same connection and is released in finally; a held lock gives acquired: false', async () => {
    const a = fakePool();
    const got = await new ReportPool({}, { pool: a.pool }).tryWorkspaceLock(WS, (run) => run(async (s) => (await s.query('refresh x'), 7)));
    expect(got).toEqual({ acquired: true, value: 7 });
    expect(a.log.some((l) => l.startsWith('select pg_try_advisory_lock') && l.includes(String(REPORT_LOCK_CLASS)))).toBe(true);
    expect(a.log.filter((l) => l.startsWith('select pg_advisory_unlock'))).toHaveLength(1);
    const b = fakePool(false);
    expect(await new ReportPool({}, { pool: b.pool }).tryWorkspaceLock(WS, async () => 1)).toEqual({ acquired: false });
    expect(b.log.some((l) => l.startsWith('select pg_advisory_unlock'))).toBe(false);
    // a throwing body still unlocks
    const c = fakePool();
    await expect(new ReportPool({}, { pool: c.pool }).tryWorkspaceLock(WS, async () => Promise.reject(new Error('x')))).rejects.toThrow('x');
    expect(c.log.filter((l) => l.startsWith('select pg_advisory_unlock'))).toHaveLength(1);
  });
});
