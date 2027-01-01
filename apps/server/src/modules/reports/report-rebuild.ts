import { uuidv7 } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import type { JobsPort } from '../../common/jobs/jobs.port';
import type { DB } from '../../db/schema.generated';
import { withRole } from '../tables/ddl/ddl-executor';
import { blankingOf, builtMismatch } from './report-overrides';
import { nextRefreshAt } from './report-schedule';

// A report's blanking is baked into its built view (`__kb` the k, `__km` the overridden measures, design note
// docs/architecture/design/ce-l4-kmin.md §11.1), so a change of an override or of the workspace floor needs a *build* (a refresh only
// refreshes the existing view and never recompiles). Until the swap a k reader gets 422 `hidden_column` (`rebuild_required`).

/** A floor change staggers its builds by this many seconds each (up to the cap): they run one at a time per workspace anyway. */
const STAGGER_SECONDS = 2;
const STAGGER_MAX_SECONDS = 300;
/** A failed rebuild is retried with a backoff of 60 s, 4 min and 16 min: at most this many failed builds in the last two hours. */
const RETRY_FAILED_BUILDS_MAX = 3;
/** Loop guard: no more than this many builds of one report queued by a finish step (not by a user) in ten minutes. */
const REQUEUE_PER_TEN_MINUTES = 3;

/**
 * Queue one `build` refresh for `reportId` (the old view keeps serving until the swap). A build already queued or running is
 * enough (queued: it compiles at the k in force when it runs; running: its finish step re-checks). A queued `refresh_report` is
 * cancelled (`skipped`) so the build can take the report's one active slot; a running one is left, and its finish step queues
 * the build. Returns whether a build was queued.
 */
async function queueBuild(tx: Transaction<DB>, jobs: JobsPort, ws: string, reportId: string, requestedBy: string | null, delaySeconds = 0): Promise<boolean> {
  // lock order is report row, then refresh row, as the build/refresh prepare and the swap take them (the other order deadlocks with them)
  const locked = await sql`select 1 from public.reports where workspace_id = ${ws}::uuid and id = ${reportId}::uuid and deleted_at is null for update`.execute(tx);
  if (locked.rows.length === 0) return false;
  const active = (
    await sql<{ id: string; trigger: string; status: string }>`
      select id, trigger, status from public.report_refreshes
       where workspace_id = ${ws}::uuid and report_id = ${reportId}::uuid and status in ('queued', 'running') for update`.execute(tx)
  ).rows[0];
  if (active) {
    if (active.trigger === 'build' || active.status === 'running') return false;
    await sql`update public.report_refreshes set status = 'skipped', finished_at = now() where workspace_id = ${ws}::uuid and id = ${active.id}::uuid and status = 'queued'`.execute(tx);
    if (active.trigger === 'schedule') {
      // the scan nulled `next_refresh_at` when it queued this refresh and its finish step would have set it again: do that here, or the schedule is lost
      const r = (await sql<{ schedule_cron: string | null; status: string }>`select schedule_cron, status from public.reports where workspace_id = ${ws}::uuid and id = ${reportId}::uuid`.execute(tx)).rows[0];
      if (r && r.status !== 'failed') {
        const next = nextRefreshAt(r.schedule_cron, new Date());
        await sql`update public.reports set next_refresh_at = ${next ? next.toISOString() : null}::timestamptz where workspace_id = ${ws}::uuid and id = ${reportId}::uuid`.execute(tx);
      }
    }
  }
  const refreshId = uuidv7();
  // a scan or a manual refresh may take the report's one active slot between the read above and here: then this change is picked up by that refresh's finish step
  const inserted = await sql`insert into public.report_refreshes (workspace_id, id, report_id, trigger, status, requested_by) values (${ws}::uuid, ${refreshId}::uuid, ${reportId}::uuid, 'build', 'queued', ${requestedBy}::uuid)
    on conflict do nothing returning id`.execute(tx);
  if (inserted.rows.length === 0) return false;
  await jobs.enqueue(
    tx,
    { workspaceId: ws, kind: 'build_report', jobId: uuidv7(), idempotencyKey: `build_report:${refreshId}`, depth: 0, rootRunId: null, payload: { reportId, refreshId } },
    delaySeconds > 0 ? { delaySeconds } : undefined,
  );
  return true;
}

/**
 * The first lock of every path that touches both a report and its refresh row: the report row, then the refresh row (the order of the
 * build/refresh prepare, the swap and `queueBuild`), so none can deadlock with another. A deleted report has no row to lock.
 */
export async function lockReportRow(tx: Transaction<DB>, ws: string, reportId: string): Promise<boolean> {
  return (await sql`select 1 from public.reports where workspace_id = ${ws}::uuid and id = ${reportId}::uuid for update`.execute(tx)).rows.length > 0;
}

/** Reports queued per page of a floor change; each page is its own transaction and queue message. */
export const REBUILD_PAGE = 50;

/**
 * Queue a build for the live report `only` that has at least one override (an override change). Runs in the caller's
 * transaction, so the build exists exactly when the change commits. Returns whether one was queued.
 */
export async function queueOverrideRebuilds(tx: Transaction<DB>, jobs: JobsPort, workspaceId: string, requestedBy: string | null, only: string): Promise<boolean> {
  const hit = await sql`
    select 1 from public.reports r
     where r.workspace_id = ${workspaceId}::uuid and r.id = ${only}::uuid and r.deleted_at is null and r.live_definition is not null
       and exists (select 1 from public.report_measure_overrides o where o.workspace_id = r.workspace_id and o.report_id = r.id)`.execute(tx);
  return hit.rows.length > 0 && queueBuild(tx, jobs, workspaceId, only, requestedBy);
}

/** A floor change: one message, O(1) in the PATCH transaction; `requeueOverriddenPage` pages through the reports. */
export async function startFloorRebuild(tx: Transaction<DB>, jobs: JobsPort, workspaceId: string, by: string | null): Promise<void> {
  const token = uuidv7();
  await jobs.enqueue(tx, { workspaceId, kind: 'requeue_blanked_reports', jobId: uuidv7(), idempotencyKey: `requeue_blanked_reports:${token}:start`, depth: 0, rootRunId: null, payload: { token, after: null, offset: 0, by } });
}

/**
 * One page (keyset on the report id) of the live reports with an override: queue a build for each, staggered by their position
 * in the whole run, attributed to the actor who changed the floor (`p.by`: the loop guard counts only unattributed builds), and the next page's message when this one was full. Idempotent: a redelivered page finds the builds queued.
 */
export async function requeueOverriddenPage(tx: Transaction<DB>, jobs: JobsPort, ws: string, p: { token: string; after: string | null; offset: number; by: string | null }, size = REBUILD_PAGE): Promise<number> {
  const targets = (
    await sql<{ id: string }>`
      select r.id from public.reports r
       where r.workspace_id = ${ws}::uuid and r.deleted_at is null and r.live_definition is not null
         ${p.after === null ? sql`` : sql`and r.id > ${p.after}::uuid`}
         and exists (select 1 from public.report_measure_overrides o where o.workspace_id = r.workspace_id and o.report_id = r.id)
       order by r.id limit ${size}`.execute(tx)
  ).rows;
  let queued = 0;
  for (const [i, t] of targets.entries()) {
    if (await queueBuild(tx, jobs, ws, t.id, p.by, Math.min((p.offset + i) * STAGGER_SECONDS, STAGGER_MAX_SECONDS))) queued++;
  }
  if (targets.length === size) {
    const last = targets[targets.length - 1]!.id;
    await jobs.enqueue(tx, { workspaceId: ws, kind: 'requeue_blanked_reports', jobId: uuidv7(), idempotencyKey: `requeue_blanked_reports:${p.token}:${last}`, depth: 0, rootRunId: null, payload: { token: p.token, after: last, offset: p.offset + size, by: p.by } });
  }
  return queued;
}

/**
 * A page of the floor rebuild was dead-lettered (retries exhausted): the chain would stop there and every later report keep a build cut at
 * the old floor. Hand the chain on: the next page is enqueued under the same key the page itself would have used (a page that did enqueue it
 * before dying makes this a no-op). The reports of the dead page itself are not retried here (they stay fail-closed and show
 * `rebuildRequired`, an owner rebuilds them); how many there were is returned for the audit entry. A page that was not full ends the chain.
 */
export async function resumeAfterDeadPage(tx: Transaction<DB>, jobs: JobsPort, ws: string, p: { token: string; after: string | null; offset: number; by: string | null }, size = REBUILD_PAGE): Promise<{ skipped: number; resumed: boolean }> {
  const targets = (
    await sql<{ id: string }>`
      select r.id from public.reports r
       where r.workspace_id = ${ws}::uuid and r.deleted_at is null and r.live_definition is not null
         ${p.after === null ? sql`` : sql`and r.id > ${p.after}::uuid`}
         and exists (select 1 from public.report_measure_overrides o where o.workspace_id = r.workspace_id and o.report_id = r.id)
       order by r.id limit ${size}`.execute(tx)
  ).rows;
  if (targets.length < size) return { skipped: targets.length, resumed: false };
  const last = targets[targets.length - 1]!.id;
  await jobs.enqueue(tx, { workspaceId: ws, kind: 'requeue_blanked_reports', jobId: uuidv7(), idempotencyKey: `requeue_blanked_reports:${p.token}:${last}`, depth: 0, rootRunId: null, payload: { token: p.token, after: last, offset: p.offset + size, by: p.by } });
  return { skipped: targets.length, resumed: true };
}

/**
 * The finish step of a build or refresh: when the view now in place was not made with the blanking in force (an override or the
 * floor changed while it ran, or a refresh finished while a rebuild could not be queued behind it), queue the build. After a failed
 * build (`afterFailure`) it retries with a backoff up to `RETRY_FAILURES_MAX` failures in a row. Guarded against a loop.
 */
export async function requeueIfStale(tx: Transaction<DB>, jobs: JobsPort, ws: string, reportId: string, afterFailure = false): Promise<boolean> {
  return withRole(tx, 'wb_app', async () => {
    const plan = await blankingOf(tx, ws, reportId);
    if (plan === undefined) return false;
    const rep = (
      await sql<{ key: string }>`
        select key from public.reports where workspace_id = ${ws}::uuid and id = ${reportId}::uuid and deleted_at is null and live_definition is not null`.execute(tx)
    ).rows[0];
    if (!rep) return false;
    const failedBuilds = Number((await sql<{ n: string }>`select count(*) as n from public.report_refreshes where workspace_id = ${ws}::uuid and report_id = ${reportId}::uuid and trigger = 'build' and status = 'failed' and created_at > now() - interval '2 hours'`.execute(tx)).rows[0]?.n ?? 0);
    if (afterFailure && failedBuilds > RETRY_FAILED_BUILDS_MAX) return false; // `failures_in_row` also counts refresh failures: the build's own count decides
    if (!(await builtMismatch(tx, ws, reportId, plan.blankBelow, plan.overridden))) return false;
    const recent = Number(
      (await sql<{ n: string }>`select count(*) as n from public.report_refreshes where workspace_id = ${ws}::uuid and report_id = ${reportId}::uuid and trigger = 'build' and requested_by is null and created_at > now() - interval '10 minutes'`.execute(tx)).rows[0]?.n ?? 0,
    );
    if (recent >= REQUEUE_PER_TEN_MINUTES) return false;
    return queueBuild(tx, jobs, ws, reportId, null, afterFailure ? 60 * 4 ** Math.max(0, failedBuilds - 1) : 0);
  });
}
