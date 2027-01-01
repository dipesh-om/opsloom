import { opsRowLink, opsRunLink } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import type { DB } from '../../../db/schema.generated';
import type { NotificationPort } from '../automation/notification.port';
import type { EngineJobsService } from '../jobs/engine-jobs.service';
import type { PipelineContext, Trigger } from './pipeline-context';

/** `transitions.on_precheck_failure` (02 §5). */
export interface OnPrecheckFailure {
  notify?: string[];
  fireTransition?: string;
}

/**
 * What stops a non-interactive fire (`trigger` is not `user`): the transition's own checks, its pre-calls or a transform
 * function. There is no person to show a 422 to, so the run stays where it is and `on_precheck_failure` decides who hears
 * about it. (`warnings_unconfirmed` cannot happen for a non-interactive trigger.)
 */
export const isNonInteractiveFailure = (err: unknown): err is Error & { code: string } => {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && (code === 'checks_failed' || code === 'precheck_failed' || code.startsWith('function_'));
};

/** Active members holding one of the role keys (a base role or a custom role key), in a stable order. */
export async function membersWithRoles(tx: Transaction<DB>, ws: string, roleKeys: string[]): Promise<string[]> {
  if (roleKeys.length === 0) return [];
  const r = await sql<{ user_id: string }>`
    select m.user_id from public.workspace_members m
    where m.workspace_id = ${ws}::uuid and m.status = 'active' and (m.role = any(${roleKeys}::text[]) or m.role_keys && ${roleKeys}::text[])
    order by m.user_id`.execute(tx);
  return r.rows.map((x) => x.user_id);
}

/**
 * Applies `on_precheck_failure` in ONE transaction (`withWorker`): `notify` writes one `action_failed` notification per
 * recipient (one `create`, so one coalesced push after the commit), `fireTransition` queues a `fire_transition` job keyed
 * `<run_id>:<lock_version>:fallback` (`lock_version` is the run's as the failed fire saw it, so a retry of the same failing
 * fire queues nothing new and notifies nobody again; the payload carries `lockVersion` so a late delivery after the run moved does nothing, and `failedTransition` / `failureCode` so the move and its audit can say what the fallback answered, never the failure's message). A fallback fire that fails itself does not queue another fallback (it only notifies).
 */
export async function applyPrecheckFailure(
  tx: Transaction<DB>,
  deps: { notifications: NotificationPort; jobs: EngineJobsService },
  p: PipelineContext,
  cfg: OnPrecheckFailure,
  err: Error & { code: string },
  trigger: Trigger,
): Promise<void> {
  const ws = p.ctx.workspaceId;
  const run = p.run;
  const notify = cfg.notify ?? [];
  // The fallback goes first: its job row is the marker of "already applied" (same key = same failing fire), and when it
  // exists the notification of that first application exists too, so a repeat neither queues nor notifies again.
  if (cfg.fireTransition && trigger !== 'fallback') {
    const queued = await deps.jobs.queue(tx, {
      workspaceId: ws,
      kind: 'fire_transition',
      idempotencyKey: `${run.id}:${p.seen.lockVersion}:fallback`,
      payload: { runId: run.id, key: cfg.fireTransition, input: {}, trigger: 'fallback', lockVersion: p.seen.lockVersion, failedTransition: p.transition.key, failureCode: err.code },
      runId: run.id,
      rootRunId: run.root_run_id ?? run.id,
      depth: run.depth,
    });
    if (!queued.created) return;
  }
  if (notify.length > 0) {
    const userIds = await membersWithRoles(tx, ws, notify);
    if (userIds.length > 0) {
      await deps.notifications.create(tx, ws, {
        userIds,
        kind: 'action_failed',
        title: `${p.transition.name} could not run`,
        // fixed text: a function's or a check's own message may carry anything (row data, secrets, hostile text), and this
        // reaches people who may not see the run's data; the code says what class of failure, the run page has the details
        body: `"${p.transition.name}" could not run (${err.code}). Open the run for details.`,
        link: run.table_id && run.row_id ? opsRowLink(ws, run.table_id, run.row_id) : opsRunLink(ws, run.id),
        runId: run.id,
        ...(run.table_id && run.row_id ? { tableId: run.table_id, rowId: run.row_id } : {}),
      });
    }
  }
}
