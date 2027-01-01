import { Inject, Injectable } from '@nestjs/common';
import { isUuid, opsRowLink, opsRunLink } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import type { DB } from '../../../../db/schema.generated';
import type { JobRow } from '../../jobs/engine-jobs.service';
import { EngineJobsService } from '../../jobs/engine-jobs.service';
import { membersWithRoles } from '../../pipeline/precheck-failure';
import { NOTIFICATIONS, type NotificationPort } from '../notification.port';
import { isObject } from '../../../../common/is-object';

// Track D Task 13: a post-action's `on_failure` (02 §5 `PostAction.onFailure`), shared by the handlers that carry one
// (`connector` now; `webhook`). It runs once per dead job: in N's dead-letter transaction (`onDead`), or, for a reconciled job
// (the runner forces `runOnFailure: false`), in the kind's own `finish`. Both are atomic with the job going dead.
//
// - `notify`: role keys; one `action_failed` notification per active member holding one of them. The text is FIXED (the
//   operation's key): an upstream error message can carry row data or worse, and this reaches people who
//   may not see the run's data.
// - `fireTransition`: a `fire_transition` job, non-interactive, trigger `fallback`. The key is the grant: `PipelineService.fire`
//   re-derives it from the emitters of the run's version (some enabled emitter must name it in `on_failure`), so a forged
//   payload fires nothing. `lockVersion` is the run's as this failure saw it: if the run moves before the job runs (a user
//   acted in between), the fallback does nothing (409 `conflict`, a finished fallback).
//
// Idempotent on the job: the fallback job is keyed `<job idempotency key>:on_failure`; when that row already exists the
// application already happened and nothing is notified again.

export interface OnFailureConfig {
  notify: string[];
  fireTransition: string | null;
}

/** The emitter's stored `on_failure`, read defensively (the column is jsonb). */
export function parseOnFailure(raw: unknown): OnFailureConfig | null {
  if (!isObject(raw)) return null;
  const notify = Array.isArray(raw.notify) ? raw.notify.filter((r): r is string => typeof r === 'string' && r !== '') : [];
  const fire = typeof raw.fireTransition === 'string' && raw.fireTransition !== '' ? raw.fireTransition : null;
  return notify.length === 0 && fire === null ? null : { notify, fireTransition: fire };
}

@Injectable()
export class ActionFailure {
  constructor(
    private readonly jobs: EngineJobsService,
    @Inject(NOTIFICATIONS) private readonly notifications: NotificationPort,
  ) {}

  /** Applies the `on_failure` of the emitter `job.payload.actionId` names; nothing when it has none (or the job has no run). */
  async apply(tx: Transaction<DB>, job: JobRow, label: string): Promise<void> {
    const ws = job.workspaceId;
    const actionId = job.payload.actionId;
    if (typeof actionId !== 'string' || !isUuid(actionId) || job.runId === null) return;
    const emitter = await tx.selectFrom('emitters').select(['on_failure', 'enabled']).where('workspace_id', '=', ws).where('id', '=', actionId).executeTakeFirst();
    const cfg = parseOnFailure(emitter?.on_failure);
    if (cfg === null) return;
    const run = (
      await sql<{ lock_version: number; root_run_id: string | null; depth: number; table_id: string | null; row_id: string | null }>`
        select lock_version, root_run_id, depth, table_id, row_id from public.workflow_runs
        where workspace_id = ${ws}::uuid and id = ${job.runId}::uuid`.execute(tx)
    ).rows[0];
    if (!run) return;

    // the pipeline's grant needs an ENABLED emitter: a fallback for a disabled one would only be refused, so none is queued
    // (the notification still goes out)
    if (cfg.fireTransition !== null && emitter?.enabled === true) {
      const queued = await this.jobs.queue(tx, {
        workspaceId: ws,
        kind: 'fire_transition',
        idempotencyKey: `${job.idempotencyKey}:on_failure`,
        payload: { runId: job.runId, key: cfg.fireTransition, input: {}, trigger: 'fallback', lockVersion: run.lock_version },
        runId: job.runId,
        rootRunId: run.root_run_id ?? job.runId,
        depth: run.depth,
      });
      if (!queued.created) return;
    }
    if (cfg.notify.length > 0) {
      const userIds = await membersWithRoles(tx, ws, cfg.notify);
      if (userIds.length > 0) {
        await this.notifications.create(tx, ws, {
          userIds,
          kind: 'action_failed',
          title: `${label} failed`,
          body: `"${label}" could not be completed. Open the run for details.`,
          link: run.table_id && run.row_id ? opsRowLink(ws, run.table_id, run.row_id) : opsRunLink(ws, job.runId),
          runId: job.runId,
          ...(run.table_id && run.row_id ? { tableId: run.table_id, rowId: run.row_id } : {}),
        });
      }
    }
  }
}
