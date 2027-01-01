import { Inject, Injectable } from '@nestjs/common';
import type { DeleteWorkspaceRequest, RestoreWorkspaceRequest, ResumeWorkspaceRequest, SuspendWorkspaceRequest, UpdateWorkspaceQuotasRequest, WorkspaceQuotasDTO, WorkspaceStatus } from '@wb/types';
import { sql, type Transaction } from 'kysely';
import type { DB } from '../../db/schema.generated';
import { PlatformError } from '../../common/errors';
import { ENV, type Env } from '../../config/env';
import { DbService } from '../../db/db.service';
import { notifyWorkspaceAdmins } from './break-glass-notify';
import { PlatformAuditService } from './platform-audit.service';
import type { PlatformContext } from './platform-context';

export interface LifecycleResult {
  id: string;
  status: WorkspaceStatus;
  statusReason: string | null;
  details?: { heldJobsOverMaxAge: number };
  /** ISO time after which the purge job may delete a `deleting` workspace; null otherwise. */
  purgeAfter?: string | null;
}

/**
 * Workspace lifecycle (D4): suspend, resume and the platform-set quotas. Each runs in ONE `withPlatformWorker(ctx, ws,
 * 'platform_admin')` transaction: the SQL helper (`private.platform_set_workspace_status` enforces the transitions), both audit
 * rows (`writeBoth`) and the `platform_access` notification to the owner and admins commit or roll back together.
 */
@Injectable()
export class LifecycleService {
  constructor(
    private readonly db: DbService,
    private readonly audit: PlatformAuditService,
    @Inject(ENV) private readonly env: Pick<Env, 'MAX_JOB_AGE' | 'WORKSPACE_PURGE_GRACE'>,
  ) {}

  suspend(ctx: PlatformContext, ws: string, body: SuspendWorkspaceRequest): Promise<LifecycleResult> {
    return this.#transition(ctx, ws, 'suspended', body.reason, {
      action: 'platform.workspace.suspended',
      title: 'Workspace suspended by the platform administrator',
      body: 'Members cannot use this workspace until it is resumed. Jobs are held, not lost.',
    });
  }

  async resume(ctx: PlatformContext, ws: string, body: ResumeWorkspaceRequest): Promise<LifecycleResult> {
    return this.#transition(ctx, ws, 'active', body.reason, {
      action: 'platform.workspace.resumed',
      title: 'Workspace resumed by the platform administrator',
      body: 'The workspace is active again and its held jobs are running.',
    });
  }

  /**
   * Delete (D4): the workspace must be suspended and the caller types its slug (checked here first, so a wrong slug never
   * reaches the helper). Status becomes `deleting` with `purge_after = now() + WORKSPACE_PURGE_GRACE`; the purge job
   * does the rest once that time has passed. `delete_workspaces` (platform_owner) is the route's permission and the
   * status helper asserts the same rank again.
   */
  async delete(ctx: PlatformContext, ws: string, body: DeleteWorkspaceRequest): Promise<LifecycleResult> {
    return this.db.withPlatformWorker(ctx, ws, 'platform_owner', async (tx) => {
      const before = (await sql<{ status: WorkspaceStatus; slug: string }>`select status, slug from public.workspaces where id = ${ws}::uuid for update`.execute(tx)).rows[0];
      if (!before) throw new PlatformError('not_found', 'Not found');
      if (body.confirmSlug !== before.slug) throw new PlatformError('confirmation_mismatch', 'The slug does not match this workspace');
      if (before.status !== 'suspended') throw new PlatformError('workspace_not_suspended', 'Suspend the workspace before deleting it');
      await sql`select private.platform_set_workspace_status(${ws}::uuid, 'deleting', ${body.reason}, now() + make_interval(secs => ${this.env.WORKSPACE_PURGE_GRACE}::int))`.execute(tx);
      return this.#finish(tx, ctx, ws, 'platform.workspace.deleted', body.reason, before.status, 'deleting', {
        title: 'Workspace scheduled for deletion by the platform administrator',
        body: 'The workspace is no longer available and will be permanently deleted after the grace period.',
      });
    });
  }

  /** Restore (platform_owner): `deleting` back to `suspended` while `purge_after` is still ahead; the helper raises `purge_started` after. */
  async restore(ctx: PlatformContext, ws: string, body: RestoreWorkspaceRequest): Promise<LifecycleResult> {
    return this.db.withPlatformWorker(ctx, ws, 'platform_owner', async (tx) => {
      const before = (await sql<{ status: WorkspaceStatus }>`select status from public.workspaces where id = ${ws}::uuid for update`.execute(tx)).rows[0];
      if (!before) throw new PlatformError('not_found', 'Not found');
      if (before.status !== 'deleting') throw new PlatformError('invalid_workspace_transition', 'Only a workspace scheduled for deletion can be restored');
      await sql`select private.platform_set_workspace_status(${ws}::uuid, 'suspended', ${body.reason}, null)`.execute(tx);
      return this.#finish(tx, ctx, ws, 'platform.workspace.restored', body.reason, before.status, 'suspended', {
        title: 'Workspace restored by the platform administrator',
        body: 'The deletion was cancelled. The workspace stays suspended until it is resumed.',
      });
    });
  }

  async #finish(
    tx: Transaction<DB>,
    ctx: PlatformContext,
    ws: string,
    action: string,
    reason: string,
    from: WorkspaceStatus,
    to: WorkspaceStatus,
    n: { title: string; body: string },
  ): Promise<LifecycleResult> {
    await this.audit.writeBoth(tx, ctx, ws, { action, targetType: 'workspace', targetId: ws, reason, data: { reason, from, to } });
    // a deleting workspace is hidden from members' lists, but the owner and admins still get the notice on restore
    await notifyWorkspaceAdmins(tx, ws, { title: n.title, body: n.body, link: `/workspaces/${ws}`, includeOwnerOnly: false });
    const row = (
      await sql<{ status: WorkspaceStatus; reason: string | null; purge_after: string | null }>`
        select status, status_reason as reason, to_char(purge_after at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as purge_after from public.workspaces where id = ${ws}::uuid`.execute(tx)
    ).rows[0];
    return { id: ws, status: row.status, statusReason: row.reason, purgeAfter: row.purge_after };
  }

  async #transition(
    ctx: PlatformContext,
    ws: string,
    to: 'active' | 'suspended',
    reason: string,
    n: { action: string; title: string; body: string },
  ): Promise<LifecycleResult> {
    return this.db.withPlatformWorker(ctx, ws, 'platform_admin', async (tx) => {
      const before = (await sql<{ status: WorkspaceStatus }>`select status from public.workspaces where id = ${ws}::uuid for update`.execute(tx)).rows[0];
      if (!before) throw new PlatformError('not_found', 'Not found');
      await sql`select private.platform_set_workspace_status(${ws}::uuid, ${to}, ${reason}, null)`.execute(tx);
      await this.audit.writeBoth(tx, ctx, ws, {
        action: n.action,
        targetType: 'workspace',
        targetId: ws,
        reason,
        data: { reason, from: before.status, to },
      });
      await notifyWorkspaceAdmins(tx, ws, { title: n.title, body: n.body, link: `/workspaces/${ws}`, includeOwnerOnly: false });
      const row = (await sql<{ status: WorkspaceStatus; reason: string | null }>`select status, status_reason as reason from public.workspaces where id = ${ws}::uuid`.execute(tx)).rows[0];
      const out: LifecycleResult = { id: ws, status: row.status, statusReason: row.reason };
      if (to === 'active') {
        // held jobs that a later retry would kill with `max_age`: the operator retries them in bulk (jobs.retry)
        const held = await sql<{ n: number }>`
          select count(*)::int as n from public.jobs
          where workspace_id = ${ws}::uuid and status = 'pending'
            and created_at < now() - make_interval(secs => ${this.env.MAX_JOB_AGE}::int)`.execute(tx);
        out.details = { heldJobsOverMaxAge: held.rows[0].n };
      }
      return out;
    });
  }

  /** Upserts the quota row with the given fields only, and audits `{before, after}`. */
  async setQuotas(ctx: PlatformContext, ws: string, body: UpdateWorkspaceQuotasRequest): Promise<WorkspaceQuotasDTO> {
    const { reason, ...fields } = body;
    if (fields.rowsPerDay === undefined && fields.maxSyncs === undefined && fields.runsPerHour === undefined) {
      throw new PlatformError('validation_failed', 'Give at least one quota to change');
    }
    return this.db.withPlatformWorker(ctx, ws, 'platform_admin', async (tx) => {
      if (!(await sql`select 1 from public.workspaces where id = ${ws}::uuid for update`.execute(tx)).rows[0]) throw new PlatformError('not_found', 'Not found');
      const read = async (): Promise<WorkspaceQuotasDTO> =>
        (
          await sql<WorkspaceQuotasDTO>`
            select rows_per_day as "rowsPerDay", max_syncs as "maxSyncs", runs_per_hour as "runsPerHour"
            from public.workspace_quotas where workspace_id = ${ws}::uuid`.execute(tx)
        ).rows[0];
      // a workspace created before quotas existed has no row: the column defaults apply
      await sql`insert into public.workspace_quotas (workspace_id) values (${ws}::uuid) on conflict (workspace_id) do nothing`.execute(tx);
      const before = await read();
      await sql`
        update public.workspace_quotas
        set rows_per_day = coalesce(${fields.rowsPerDay ?? null}::int, rows_per_day),
            max_syncs = coalesce(${fields.maxSyncs ?? null}::int, max_syncs),
            runs_per_hour = coalesce(${fields.runsPerHour ?? null}::int, runs_per_hour)
        where workspace_id = ${ws}::uuid`.execute(tx);
      const after = await read();
      await this.audit.writeBoth(tx, ctx, ws, { action: 'platform.workspace.quotas', targetType: 'workspace', targetId: ws, reason, data: { before, after } });
      return after;
    });
  }
}
