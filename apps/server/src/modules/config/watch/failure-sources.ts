import { sql, type Transaction } from 'kysely';
import type { DB } from '../../../db/schema.generated';
import { type ObjectCount, uuidFloor } from './watch-logic';

/** Ids are made at insert time (uuid v7), so a row of the window has an id from just before it on (one minute of clock slack): the primary key bounds each scan. */
const floor = (from: Date): string => uuidFloor(new Date(from.getTime() - 60_000));

/** One place failures come from. `count` returns the failures that happened in `[from, to)` per config object id; nothing about their content. */
export interface FailureSource {
  name: string;
  count(tx: Transaction<DB>, ws: string, from: Date, to: Date): Promise<ObjectCount[]>;
}

const rows = async (q: ReturnType<typeof sql<{ objectId: string; count: number }>>, tx: Transaction<DB>): Promise<ObjectCount[]> =>
  (await q.execute(tx)).rows.map((r) => ({ objectId: r.objectId, count: Number(r.count) }));

/** Failed workflow runs, per `workflow:<key>`. */
const failedRuns: FailureSource = {
  name: 'workflow_runs',
  count: (tx, ws, from, to) =>
    rows(
      sql<{ objectId: string; count: number }>`
        select 'workflow:' || w.key as "objectId", count(*)::int as count
        from public.workflow_runs r join public.workflows w on w.workspace_id = r.workspace_id and w.id = r.workflow_id
        where r.workspace_id = ${ws}::uuid and r.status = 'failed' and r.updated_at >= ${from} and coalesce(r.completed_at, r.updated_at) >= ${from} and coalesce(r.completed_at, r.updated_at) < ${to}
        group by w.key`,
      tx,
    ),
};

/** Failed steps of transitions, per `transition:<workflow>.<transition>` (one per history entry with a failed step). */
const failedSteps: FailureSource = {
  name: 'run_history_steps',
  count: (tx, ws, from, to) =>
    rows(
      sql<{ objectId: string; count: number }>`
        select 'transition:' || w.key || '.' || h.transition_key as "objectId", count(*)::int as count
        from public.run_history h
          join public.workflow_runs r on r.workspace_id = h.workspace_id and r.id = h.run_id
          join public.workflows w on w.workspace_id = r.workspace_id and w.id = r.workflow_id
        where h.workspace_id = ${ws}::uuid and h.id >= ${floor(from)}::uuid and h.transition_key is not null and h.created_at >= ${from} and h.created_at < ${to}
          and jsonb_typeof(h.steps) = 'array' and exists (select 1 from jsonb_array_elements(h.steps) s where s ->> 'status' = 'failed')
        group by w.key, h.transition_key`,
      tx,
    ),
};

/** Connector calls that failed (the integrations call log), per `operation:<connector>.<operation>`. */
const connectorErrors: FailureSource = {
  name: 'integration_calls',
  count: (tx, ws, from, to) =>
    rows(
      sql<{ objectId: string; count: number }>`
        select 'operation:' || c.connector_key || '.' || c.operation_key as "objectId", count(*)::int as count
        from public.integration_calls c
        where c.workspace_id = ${ws}::uuid and c.id >= ${floor(from)}::uuid and not c.ok and c.connector_key is not null and c.operation_key is not null and c.created_at >= ${from} and c.created_at < ${to}
        group by c.connector_key, c.operation_key`,
      tx,
    ),
};

/**
 * Failed inflow runs and the rows they rejected, per `inflow-sync:<sync id>`. A run that failed counts once; each rejected row counts once. The service renames the
 * id to `inflow:<key>` with the key the export derives (a sync made before keys existed has none stored).
 */
const inflowFailures: FailureSource = {
  name: 'inflow',
  count: (tx, ws, from, to) =>
    rows(
      sql<{ objectId: string; count: number }>`
        select 'inflow-sync:' || f.sync_id::text as "objectId", sum(n)::int as count from (
          select r.sync_id, 1 as n from public.inflow_runs r
            where r.workspace_id = ${ws}::uuid and r.created_at < ${to} and r.status = 'failed' and coalesce(r.finished_at, r.created_at) >= ${from} and coalesce(r.finished_at, r.created_at) < ${to}
          union all
          select r.sync_id, 1 as n from public.inflow_run_errors e join public.inflow_runs r on r.workspace_id = e.workspace_id and r.id = e.run_id
            where e.workspace_id = ${ws}::uuid and e.id >= ${floor(from)}::uuid and e.created_at >= ${from} and e.created_at < ${to}
        ) f
        group by f.sync_id`,
      tx,
    ),
};

/**
 * Failed scheduled work of the workspace. `scheduler_runs` is one row per platform job with no workspace, so it cannot be told apart per workspace and
 * is not read; the scheduled work of a workspace that fails is a scheduled sync (counted with the inflow source, tied to the sync), so nothing is added here.
 */

/** Background jobs that ended in the dead-letter queue, per `queue:<source queue>` (a job carries no config object). */
const deadLetters: FailureSource = {
  name: 'dead_letters',
  count: (tx, ws, from, to) =>
    rows(
      sql<{ objectId: string; count: number }>`
        select 'queue:' || d.source_queue as "objectId", count(*)::int as count
        from public.dead_letters d
        where d.workspace_id = ${ws}::uuid and d.id >= ${floor(from)}::uuid and d.created_at >= ${from} and d.created_at < ${to}
        group by d.source_queue`,
      tx,
    ),
};

/** Reports that are `broken` and turned so inside the window (their last update), per `report:<key>`. A report has no other failed state, so `broken` is the whole of it. */
const brokenReports: FailureSource = {
  name: 'reports',
  count: (tx, ws, from, to) =>
    rows(
      sql<{ objectId: string; count: number }>`
        select 'report:' || r.key as "objectId", 1 as count
        from public.reports r
        where r.workspace_id = ${ws}::uuid and r.status = 'broken' and r.deleted_at is null and r.updated_at >= ${from} and r.updated_at < ${to}`,
      tx,
    ),
};

export const FAILURE_SOURCES: readonly FailureSource[] = [failedRuns, failedSteps, connectorErrors, inflowFailures, deadLetters, brokenReports];
