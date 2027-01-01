import { randomUUID } from 'node:crypto';
import { ReportPool } from '../../src/modules/reports/report-pool';
import { adminSql, closeAdminSql } from '../support/db';

const url = (): string => (process.env.DATABASE_URL_DDL ?? process.env.DATABASE_URL_DIRECT) as string;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe('[reports] ReportPool', () => {
  let pool: ReportPool;
  beforeAll(() => {
    pool = new ReportPool({ DATABASE_URL_DDL: url() });
  });
  afterAll(async () => {
    await pool.end();
    await closeAdminSql();
  });

  test('[reports] the session sets wb.report_ws transaction-locally (a second transaction on the same connection sees it unset)', async () => {
    const one = new ReportPool({ DATABASE_URL_DDL: url() }, { max: 1 }); // one connection: both sessions reuse it
    try {
      const ws = randomUUID();
      const inside = await one.withSession(ws, async (s) => (await s.query<{ ws: string; r: string; lt: string; st: string }>(
        `select current_setting('wb.report_ws') ws, current_user r, current_setting('lock_timeout') lt, current_setting('statement_timeout') st`))[0]);
      expect(inside).toEqual({ ws, r: 'wb_ddl', lt: '3s', st: '10min' });
      const after = await one.withSession(randomUUID(), async (s) => (await s.query<{ ws: string }>(`select current_setting('wb.report_ws') ws`))[0].ws);
      expect(after).not.toBe(ws);
      // outside any session the connection holds no report workspace and no wb_ddl role
      const pid = await one.withSession(randomUUID(), async (s) => (await s.query<{ p: number }>('select pg_backend_pid() p'))[0].p);
      const again = await one.tryWorkspaceLock(randomUUID(), (run) => run(async (s) => (await s.query<{ p: number; ws: string }>(`select pg_backend_pid() p, current_setting('wb.report_ws', true) ws`))[0]));
      expect(again.acquired && again.value.p).toBe(pid);
      expect(again.acquired && again.value.ws).not.toBe(ws);
    } finally {
      await one.end();
    }
  });

  test('[reports] 2 connections max; a third waits', async () => {
    const appName = `wb-server-report`;
    const started: number[] = [];
    const t0 = Date.now();
    const peaks: number[] = [];
    const run = () =>
      pool.withSession(randomUUID(), async (s) => {
        started.push(Date.now() - t0);
        await s.query('select pg_sleep(0.6)');
        peaks.push(Number((await adminSql<{ n: string }>(`select count(*) n from pg_stat_activity where application_name = $1 and state <> 'idle'`, [appName]))[0].n));
      });
    await Promise.all([run(), run(), run()]);
    started.sort((a, b) => a - b);
    expect(started[1] - started[0]).toBeLessThan(400); // the first two start together
    expect(started[2] - started[0]).toBeGreaterThanOrEqual(500); // the third waited for a connection
    expect(Math.max(...peaks)).toBeLessThanOrEqual(2);
    const total = Number((await adminSql<{ n: string }>(`select count(*) n from pg_stat_activity where application_name = $1`, [appName]))[0].n);
    expect(total).toBeLessThanOrEqual(2);
  });

  test('[security] wb.report_ws is a uuid literal: anything else is refused before any query', async () => {
    for (const bad of [`x'; select pg_sleep(30); --`, '', 'not-a-uuid', `${randomUUID()}'`]) {
      await expect(pool.withSession(bad, async () => 1)).rejects.toMatchObject({ code: 'internal' });
      await expect(pool.tryWorkspaceLock(bad, async () => 1)).rejects.toMatchObject({ code: 'internal' });
    }
    // uppercase is normalised, not refused
    const ws = randomUUID();
    expect(await pool.withSession(ws.toUpperCase(), async (s) => (await s.query<{ w: string }>(`select current_setting('wb.report_ws') w`))[0].w)).toBe(ws);
  });

  test('the workspace lock is exclusive per workspace, independent across workspaces, and released afterwards', async () => {
    const ws = randomUUID();
    let inner: unknown;
    let other: unknown;
    const outer = await pool.tryWorkspaceLock(ws, async () => {
      inner = await pool.tryWorkspaceLock(ws, async () => 'second');
      other = await pool.tryWorkspaceLock(randomUUID(), async () => 'other');
      return 'first';
    });
    expect(outer).toEqual({ acquired: true, value: 'first' });
    expect(inner).toEqual({ acquired: false });
    expect(other).toEqual({ acquired: true, value: 'other' });
    expect(await pool.tryWorkspaceLock(ws, async () => 'again')).toEqual({ acquired: true, value: 'again' });
    // released even when the body throws
    await expect(pool.tryWorkspaceLock(ws, async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(await pool.tryWorkspaceLock(ws, async () => 'after')).toEqual({ acquired: true, value: 'after' });
    await sleep(0);
  });
});
