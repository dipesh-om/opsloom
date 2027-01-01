import { Injectable } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { DB } from '../../../db/schema.generated';

/**
 * `YYYY-MM-DD` (UTC) for a `date` value however the driver hands it over.
 *
 * `db.service.ts` installs a global `pg` type parser that returns `date` columns (OID 1082) as raw text, while codegen
 * types `inflow_usage.day` as a timestamp (`Date`). Quota accounting therefore never trusts the codegen type: SQL
 * casts `day::text` and compares `YYYY-MM-DD` strings, and this helper normalizes a stray `Date` (a pool without the
 * parser) to the same string, using UTC parts so the server's time zone cannot shift the day.
 */
export function dayKey(v: string | Date): string {
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return v.slice(0, 10);
}

/** Today's UTC day as `YYYY-MM-DD`, the key `inflow_usage.day` uses (`(now() at time zone 'utc')::date`). */
export function todayUtc(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

@Injectable()
export class InflowQuotas {
  /**
   * Adds `n` rows to today's usage and enforces `workspace_quotas.rows_per_day`. The counter row is created or bumped in
   * one statement (`on conflict (workspace_id, day) do update`), which also serializes concurrent pages of a workspace.
   * Over the limit → `quota_exceeded`; the caller's transaction must abort with it, so neither the page's rows nor this
   * increment commit. A workspace without a quota row has no limit.
   */
  async consumeRows(tx: Transaction<DB>, ws: string, n: number): Promise<void> {
    if (n <= 0) return;
    // `(now() at time zone 'utc')::date` is the day; `day::text` keeps the result independent of the pg date parser.
    const used = (
      await sql<{ day: string; rows: number }>`
        insert into public.inflow_usage (workspace_id, day, rows)
        values (${ws}::uuid, (now() at time zone 'utc')::date, ${n}::int)
        on conflict (workspace_id, day) do update set rows = public.inflow_usage.rows + excluded.rows
        returning day::text as day, rows`.execute(tx)
    ).rows[0]!;
    const q = await tx.selectFrom('workspace_quotas').select('rows_per_day').where('workspace_id', '=', ws).executeTakeFirst();
    if (q && used.rows > q.rows_per_day) {
      throw new PlatformError('quota_exceeded', `This workspace is limited to ${q.rows_per_day} synced rows per day.`, {
        quota: 'rows_per_day',
        limit: q.rows_per_day,
        day: dayKey(used.day),
      });
    }
  }

  /** Rows counted today (UTC day by the database clock, like `consumeRows`); 0 when nothing was written. */
  async rowsToday(tx: Transaction<DB>, ws: string): Promise<number> {
    const r = (
      await sql<{ rows: number }>`
        select rows from public.inflow_usage
        where workspace_id = ${ws}::uuid and day = (now() at time zone 'utc')::date`.execute(tx)
    ).rows[0];
    return r?.rows ?? 0;
  }

  /**
   * Runs started in the last hour (the quota row is locked, so two starters cannot both slip under the limit) ≥
   * `runs_per_hour` → `quota_exceeded`. No quota row → no limit. A run refused at page 0 (`failed`, never started)
   * does not count, so it cannot lock the workspace out. `excludeRunId` is page 0 of a run that already exists: it
   * counts the runs that have started and those created before it (by `created_at`, then `id`), never itself or later
   * ones, so two runs created together at a limit of 1 let exactly one start. `startRun` checks before it inserts.
   */
  async assertRunAllowed(tx: Transaction<DB>, ws: string, opts: { excludeRunId?: string } = {}): Promise<void> {
    const self = opts.excludeRunId ?? null;
    const q = await tx.selectFrom('workspace_quotas').select('runs_per_hour').where('workspace_id', '=', ws).forUpdate().executeTakeFirst();
    if (!q) return;
    const n = (
      await sql<{ n: string }>`
        select count(*) as n from public.inflow_runs r
        where r.workspace_id = ${ws}::uuid and r.created_at >= now() - interval '1 hour'
          and not (r.status = 'failed' and r.started_at is null)
          and (${self}::uuid is null
               or (r.id <> ${self}::uuid
                   and (r.started_at is not null
                        or (r.created_at, r.id) < (select s.created_at, s.id from public.inflow_runs s
                                                    where s.workspace_id = ${ws}::uuid and s.id = ${self}::uuid))))`.execute(tx)
    ).rows[0]!;
    if (Number(n.n) >= q.runs_per_hour) {
      throw new PlatformError('quota_exceeded', `This workspace is limited to ${q.runs_per_hour} Inflow runs per hour.`, {
        quota: 'runs_per_hour',
        limit: q.runs_per_hour,
      });
    }
  }
}
