// Time shifts for engine e2e suites: pull a pending timer into the past and run the system scheduler call that fires it, so a
// "24 hours later" behavior is exercised through the real timer pipeline (never by writing state directly).
import { adminSql } from './db.ts';

export type SqlFn = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;

export type CronJobName = 'wb_due_timers' | 'wb_due_syncs';

/** The SQL each system scheduler runs every minute (`SYSTEM_SCHEDULERS` in modules/jobs/system-schedulers.ts, the BullMQ replacement of the pg_cron jobs). */
const SCHEDULER_CALL: Record<CronJobName, string> = {
  wb_due_timers: 'select private.enqueue_due_timers()',
  wb_due_syncs: 'select private.enqueue_due_syncs()',
};

/** Runs the call a system scheduler makes each minute now, instead of waiting for its next tick. */
export async function runCronJob(name: CronJobName, sql: SqlFn = adminSql): Promise<void> {
  await sql(SCHEDULER_CALL[name]);
}

/**
 * Makes a run's pending timers due (due_at one minute in the past); with `key` only the timer whose state_timers.key
 * matches. Returns the number of timers moved. Follow with `runCronJob('wb_due_timers')`.
 */
export async function expireTimers(runId: string, key?: string, sql: SqlFn = adminSql): Promise<number> {
  const base = `update run_timers set due_at = now() - interval '1 minute' where run_id = $1 and status = 'pending'`;
  const rows =
    key === undefined
      ? await sql(`${base} returning id`, [runId])
      : await sql(`${base} and timer_id in (select id from state_timers where key = $2) returning id`, [runId, key]);
  return rows.length;
}

/**
 * Moves a datetime or date cell of a row `days` into the past (a time shift, like `expireTimers`): the product stamps
 * `approved_at` and similar clock cells itself and never accepts them from a user, so a test that needs "approved N days
 * ago" ages the stored value. Returns the number of rows changed (1).
 */
export async function shiftRowDate(tableId: string, rowId: string, columnKey: string, days: number, sql: SqlFn = adminSql): Promise<number> {
  const meta = await sql<{ s: string; t: string; c: string }>(
    `select 'data_' || w.key s, dt.physical_name t, dc.physical_name c from data_tables dt join workspaces w on w.id = dt.workspace_id join data_columns dc on dc.table_id = dt.id where dt.id = $1 and dc.key = $2`,
    [tableId, columnKey],
  );
  const m = meta[0];
  if (!m) throw new Error(`no column ${columnKey} on table ${tableId}`);
  const rows = await sql(`update ${m.s}.${m.t} set ${m.c} = ${m.c} - make_interval(days => $2) where id = $1 returning id`, [rowId, days]);
  return rows.length;
}
