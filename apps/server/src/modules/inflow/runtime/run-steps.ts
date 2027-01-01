import { Injectable } from '@nestjs/common';
import { type QueueMessage, type SyncMapping, uuidv7 } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import { scrubSecret } from '../../../common/http/scrub';
import type { Actor, TenantContext } from '../../../common/request-context';
import type { DB } from '../../../db/schema.generated';
import { FunctionsService } from '../../functions/functions.service';
import { JobsService } from '../../jobs/jobs.service';
import type { TransformRunner } from '../mapping/mapping';
import { TableCatalog } from '../../tables/table-catalog';
import type { SyncRow } from '../syncs/syncs.service';
import { assertMatchColumnsReady } from '../syncs/match-ready';
import { assertUpsertKeyReady } from '../syncs/upsert-key';
import { InflowAlerts } from './alerts';
import { ensureNextRun } from './errors';
import { InflowQuotas } from './quotas';
import type { RunRow } from './runs.service';
import { InflowRunNotifier } from './run-notify';
import type { UpsertCounts } from './upserter';

/** A run that still takes pages: a capacity or rate-limit pause (`paused`) is live (Rev 7b F6). */
export const isLive = (status: string): boolean => status === 'queued' || status === 'running' || status === 'paused';

/** Each run keeps at most this many `inflow_run_errors` rows; the counters on the run stay exact. */
export const MAX_RUN_ERRORS = 1000;

/**
 * The steps `inflow.page` (Task 8) and `inflow.csv_chunk` (Task 12) share, so both workers start, pause and record errors
 * the same way: page 0 starts the run, a pause is a stamped `paused` status plus a delayed re-send of the same message,
 * and error rows stop at `MAX_RUN_ERRORS`.
 */
@Injectable()
export class InflowRunSteps {
  constructor(
    private readonly quotas: InflowQuotas,
    private readonly catalog: TableCatalog,
    private readonly jobs: JobsService,
    private readonly alerts: InflowAlerts,
    private readonly runNotifier: InflowRunNotifier,
    private readonly functions: FunctionsService,
  ) {}

  /**
   * Page 0 of a `queued` run starts it: `next_run_at`, quota and upsert-key checks (a refusal fails the run, and this
   * returns false), then `running`, `inflow.run.started` and the realtime push. A run that is already `running` or
   * `paused` (a redelivery) is left alone.
   */
  async begin(tx: Transaction<DB>, ws: string, run: RunRow, sync: SyncRow, pageNo: number): Promise<boolean> {
    if (run.status !== 'queued') return true;
    if (pageNo !== 0) throw new PlatformError('internal', `Page ${pageNo} of a queued run`, { runId: run.id });
    await ensureNextRun(tx, ws, sync.id);
    const refusal = await this.#startChecks(tx, ws, run, sync);
    if (refusal !== null) {
      await this.alerts.failRun(tx, run.id, refusal);
      return false;
    }
    await sql`
      update public.inflow_runs
         set status = 'running', started_at = now(), last_progress_at = now(),
             cursor_before = coalesce(cursor_before, ${sync.mode === 'incremental' ? sync.cursor_value : null})
       where workspace_id = ${ws}::uuid and id = ${run.id}::uuid`.execute(tx);
    // a dry run (CE-M6) is a rehearsal: no `inflow.run.*` event for an automation to react to
    if (!run.dry_run) {
      await this.jobs.enqueue(tx, {
        workspaceId: ws,
        kind: 'inflow.run.started',
        jobId: uuidv7(),
        idempotencyKey: `inflow.run.started:${run.id}`,
        depth: 0,
        rootRunId: null,
        payload: { syncId: sync.id, runId: run.id, tableId: sync.table_id },
      });
    }
    this.runNotifier.notifyRun(tx, ws, run.id);
    return true;
  }

  /** The run waits (`paused`, stamped as progress so the reaper leaves it alone) and `message` comes back after `delaySeconds`. */
  async pause(tx: Transaction<DB>, ws: string, runId: string, message: QueueMessage, delaySeconds: number): Promise<void> {
    // the progress stamp is unconditional; the notification only when the status actually changed
    // (the caller holds the run's row lock, so the two statements see one status)
    const changed = await sql`
      update public.inflow_runs set status = 'paused', last_progress_at = now()
       where workspace_id = ${ws}::uuid and id = ${runId}::uuid and status in ('queued', 'running', 'paused')
      returning (select r.status from public.inflow_runs r where r.workspace_id = ${ws}::uuid and r.id = ${runId}::uuid) as before`.execute(tx);
    await this.jobs.enqueue(tx, message, { delaySeconds });
    if (changed.rows.length > 0 && (changed.rows[0] as { before: string }).before !== 'paused') this.runNotifier.notifyRun(tx, ws, runId);
  }

  /** A `paused` run that gets its turn again is `running`; the push only when the status changed. */
  async resume(tx: Transaction<DB>, ws: string, run: RunRow): Promise<void> {
    if (run.status !== 'paused') return;
    await sql`update public.inflow_runs set status = 'running' where workspace_id = ${ws}::uuid and id = ${run.id}::uuid and status = 'paused'`.execute(tx);
    this.runNotifier.notifyRun(tx, ws, run.id);
  }

  /** Error rows of one page or chunk, up to `MAX_RUN_ERRORS` per run; `row_ref` is scrubbed of the connection's secrets here; `reason` and `sample` arrive already scrubbed and capped (upserter). */
  async writeErrors(tx: Transaction<DB>, ws: string, runId: string, counts: UpsertCounts, needles: string[]): Promise<void> {
    if (counts.errors.length === 0) return;
    const have = Number(
      (await sql<{ n: string }>`select count(*) n from public.inflow_run_errors where workspace_id = ${ws}::uuid and run_id = ${runId}::uuid`.execute(tx)).rows[0]!.n,
    );
    const room = Math.max(0, MAX_RUN_ERRORS - have);
    for (const e of counts.errors.slice(0, room)) {
      await sql`
        insert into public.inflow_run_errors (workspace_id, run_id, row_ref, reason, sample)
        values (${ws}::uuid, ${runId}::uuid, ${JSON.stringify(scrubSecret(e.rowRef ?? null, needles))}::jsonb, ${e.reason},
                ${JSON.stringify(e.sample ?? null)}::jsonb)`.execute(tx);
    }
  }

  /** Syncs write as `Actor {kind:'inflow', userId: null, syncId, roles: [], attributes: {}}`. */
  actor(syncId: string): Actor {
    return { kind: 'inflow', userId: null, syncId, roles: [], attributes: {} };
  }

  /** `FunctionsService.invoke` for mapping transforms (C16, E-5): context `inflow`, no bindings env. Failures come back as `ok: false`. `audit: false` (dry runs) writes no `function_results` row. */
  transformRunner(ctx: TenantContext, opts: { audit?: boolean } = {}): TransformRunner {
    return async (ref, input) => {
      try {
        const r = await this.functions.invoke(ctx, ref, { context: 'inflow', input, env: {}, audit: opts.audit ?? true });
        return r.ok ? { ok: true, output: r.output } : { ok: false, message: r.error?.message ?? 'The transform failed.' };
      } catch (e) {
        return { ok: false, message: e instanceof Error ? e.message : String(e) };
      }
    };
  }

  /** Quota, upsert-key and match-column readiness at run start. A refusal text fails the run without a fetch. */
  async #startChecks(tx: Transaction<DB>, ws: string, run: RunRow, sync: SyncRow): Promise<string | null> {
    try {
      await this.quotas.assertRunAllowed(tx, ws, { excludeRunId: run.id });
      if (sync.upsert_key_column_id !== null) {
        const table = await this.catalog.load(tx, sync.table_id, { workspaceId: ws });
        const key = table.table.columns.find((c) => c.id === sync.upsert_key_column_id);
        if (!key) return 'invalid_config: The upsert key column does not exist on this table.';
        await assertUpsertKeyReady(tx, table, key.key);
      }
      await assertMatchColumnsReady(tx, ws, (sync.mapping ?? []) as SyncMapping[]);
      return null;
    } catch (e) {
      if (e instanceof PlatformError && (e.code === 'quota_exceeded' || e.code === 'upsert_key_not_ready' || e.code === 'match_column_not_ready')) return `${e.code}: ${e.message}`;
      throw e;
    }
  }
}
