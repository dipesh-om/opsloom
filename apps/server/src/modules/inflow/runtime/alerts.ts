import { Inject, Injectable } from '@nestjs/common';
import { uuidv7 } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import type { DB } from '../../../db/schema.generated';
import { JobsService } from '../../jobs/jobs.service';
import { failRun as markRunFailed } from './errors';
import { InflowRunNotifier } from './run-notify';

export type RunEndStatus = 'succeeded' | 'partial' | 'failed';

/** What one run did, as it rides in the `inflow.run.*` payload (`archived`/`deleted`: full-mode `on_delete` policy). */
export interface RunCounts {
  pages: number;
  inserted: number;
  updated: number;
  unchanged: number;
  failed: number;
  archived: number;
  deleted: number;
}

/** P's `NotificationInput` (02 §3 CollabModule), the part Inflow sends. */
export interface InflowNotificationInput {
  userIds: string[];
  kind: 'inflow';
  title: string;
  body: string | null;
  link: string;
  tableId?: string;
}

/**
 * Where Inflow alerts go. Track P's `NotificationsService.create(tx, ws, input)` has this shape; until it is merged
 * `SqlInflowNotifier` inserts the rows itself (as `InvitationsService` does for `invitation`). Swap the provider, not the caller.
 */
export const INFLOW_NOTIFIER = Symbol('INFLOW_NOTIFIER');
export interface InflowNotifier {
  create(tx: Transaction<DB>, ws: string, input: InflowNotificationInput): Promise<string[]>;
}

@Injectable()
export class SqlInflowNotifier implements InflowNotifier {
  async create(tx: Transaction<DB>, ws: string, input: InflowNotificationInput): Promise<string[]> {
    const ids: string[] = [];
    const users = [...new Set(input.userIds)];
    if (users.length === 0) return ids;
    // only active members of this workspace are notified (the caller passes candidates)
    const rows = await sql<{ id: string }>`
      insert into public.notifications (workspace_id, user_id, kind, title, body, link, table_id)
      select ${ws}::uuid, m.user_id, ${input.kind}, ${input.title}, ${input.body}, ${input.link},
             ${input.tableId ?? null}::uuid
      from public.workspace_members m
      where m.workspace_id = ${ws}::uuid and m.status = 'active' and m.user_id = any(${users}::uuid[])
      returning id::text`.execute(tx);
    for (const r of rows.rows) ids.push(r.id);
    return ids;
  }
}

/**
 * The Inflow tab of the sync's table in the builder, on one run. (Not `opsRunLink`: that is the ops workflow-run page,
 * and an Inflow run is not a workflow run. Open interface question, recorded in 03.) One helper so the shape changes in one place.
 */
export function inflowRunLink(ws: string, tableId: string, runId: string): string {
  return `/w/${ws}/tables/${tableId}?tab=inflow&run=${runId}`;
}

/** The machine code at the front of a run error (`dead_letter: HTTP 500 ...` gives `dead_letter`); never upstream text. */
export function errorCodeOf(error: string | null): string {
  const m = /^([a-z][a-z0-9_]{1,40}):/.exec(error ?? '');
  return m ? m[1]! : 'error';
}

/** The text of a failed or partial run's alert (pure). It carries the error code only: the detail is on the run. */
export function runAlertText(status: 'partial' | 'failed', sync: { name: string; tableName: string }, run: { error: string | null; rowsFailed: number }): { title: string; body: string } {
  if (status === 'failed') {
    return { title: `Inflow sync "${sync.name}" failed`, body: `The sync into ${sync.tableName} failed (${errorCodeOf(run.error)}). Open the run for details.` };
  }
  return { title: `Inflow sync "${sync.name}" finished with errors`, body: `${run.rowsFailed} row${run.rowsFailed === 1 ? '' : 's'} could not be written to ${sync.tableName}. See the run for the reasons.` };
}

interface EndedRun {
  sync_id: string;
  status: string;
  pages: number;
  rows_inserted: number;
  rows_updated: number;
  rows_unchanged: number;
  rows_failed: number;
  error: string | null;
  dry_run: boolean;
  sync_name: string;
  table_id: string;
  table_name: string;
}

/**
 * Track E Task 9: everything that follows a run's end, in the caller's transaction: the `inflow.run.succeeded|partial|failed`
 * event on `wb_events` (payload `{syncId, runId, tableId, counts}`, key `inflow.run.<status>:<runId>`), the alert to every
 * active member holding `manage_inflow` for a failed or partial run, and the realtime nudge. A message delivered twice
 * finds the run already over and does none of it again.
 */
@Injectable()
export class InflowAlerts {
  constructor(
    private readonly jobs: JobsService,
    @Inject(INFLOW_NOTIFIER) private readonly notifier: InflowNotifier,
    private readonly runNotifier: InflowRunNotifier,
  ) {}

  /** Marks a live run `failed` (`errors.failRun`), then event, alert and realtime. False when the run was not live. */
  async failRun(tx: Transaction<DB>, runId: string, error: string): Promise<boolean> {
    const ws = await markRunFailed(tx, runId, error);
    if (ws === null) return false;
    await this.runEnded(tx, ws, runId, 'failed', {});
    return true;
  }

  /** `status` is what the run just became; `extra` adds the delete policy's counts. */
  async runEnded(tx: Transaction<DB>, ws: string, runId: string, status: RunEndStatus, extra: Partial<Pick<RunCounts, 'archived' | 'deleted'>>): Promise<void> {
    const run = (
      await sql<EndedRun>`
        select r.sync_id::text as sync_id, r.status, r.pages, r.rows_inserted, r.rows_updated, r.rows_unchanged, r.rows_failed, r.error, r.dry_run,
               s.name as sync_name, s.table_id::text as table_id, t.name as table_name
        from public.inflow_runs r
        join public.inflow_syncs s on s.workspace_id = r.workspace_id and s.id = r.sync_id
        join public.data_tables t on t.workspace_id = s.workspace_id and t.id = s.table_id
        where r.workspace_id = ${ws}::uuid and r.id = ${runId}::uuid`.execute(tx)
    ).rows[0];
    if (!run) return;
    if (run.dry_run) {
      // (CE-M6) a rehearsal raises no `inflow.run.*` event and alerts nobody; the run page shows how it ended
      this.runNotifier.notifyRun(tx, ws, runId);
      return;
    }
    const counts: RunCounts = {
      pages: run.pages,
      inserted: run.rows_inserted,
      updated: run.rows_updated,
      unchanged: run.rows_unchanged,
      failed: run.rows_failed,
      archived: extra.archived ?? 0,
      deleted: extra.deleted ?? 0,
    };
    await this.jobs.enqueue(tx, {
      workspaceId: ws,
      kind: `inflow.run.${status}`,
      jobId: uuidv7(),
      idempotencyKey: `inflow.run.${status}:${runId}`,
      depth: 0,
      rootRunId: null,
      payload: { syncId: run.sync_id, runId, tableId: run.table_id, counts },
    });
    if (status !== 'succeeded') {
      const link = inflowRunLink(ws, run.table_id, runId);
      const users = await this.#alertRecipients(tx, ws, link);
      const text = runAlertText(status, { name: run.sync_name, tableName: run.table_name }, { error: run.error, rowsFailed: run.rows_failed });
      await this.notifier.create(tx, ws, { userIds: users, kind: 'inflow', ...text, link, tableId: run.table_id });
    }
    this.runNotifier.notifyRun(tx, ws, runId);
  }

  /** Active members who hold `manage_inflow`: owner and admin hold every permission, others through their roles (`private.has_permission`), minus those already alerted for this run. */
  async #alertRecipients(tx: Transaction<DB>, ws: string, link: string): Promise<string[]> {
    const rows = await sql<{ user_id: string }>`
      select m.user_id::text as user_id from public.workspace_members m
      where m.workspace_id = ${ws}::uuid and m.status = 'active'
        and (m.role in ('owner', 'admin')
             or exists (select 1 from public.workspace_roles r
                        where r.workspace_id = m.workspace_id and r.key = any (array[m.role] || m.role_keys) and 'manage_inflow' = any (r.permissions)))
        -- idempotent: a holder who already has this run's alert is not alerted again
        and not exists (select 1 from public.notifications n
                        where n.workspace_id = m.workspace_id and n.user_id = m.user_id and n.kind = 'inflow' and n.link = ${link})
      order by m.user_id`.execute(tx);
    return rows.rows.map((r) => r.user_id);
  }
}
