import { Injectable } from '@nestjs/common';
import {
  type AccessGrantDTO,
  AccessGrantDTOSchema,
  type AccessGrantsQuery,
  type CreateAccessGrantRequest,
  type Page,
  type RevokeAccessGrantRequest,
} from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';
import { notifyWorkspaceAdmins } from './break-glass-notify';
import { PlatformAuditService } from './platform-audit.service';
import type { PlatformContext } from './platform-context';

/**
 * Break-glass grants, platform side (02 §12.4, D1 "Break-glass"). Every statement is a `private.platform_*` helper: the grant
 * table has no `wb_app` write policy. Workspace-targeted work runs in `withPlatformWorker` for that workspace, so the effect,
 * the `platform_audit_log` row and the workspace's `audit_log` row (`audit.writeBoth`) commit together; the helpers that write
 * their own audit pair (`revoke`) are not given a second one. The workspace's owner and admins are notified in the same
 * transaction; a hidden-columns request goes to the owner alone, who alone can approve it.
 */
@Injectable()
export class AccessGrantsService {
  constructor(
    private readonly db: DbService,
    private readonly audit: PlatformAuditService,
  ) {}

  async create(ctx: PlatformContext, ws: string, body: CreateAccessGrantRequest): Promise<AccessGrantDTO> {
    return this.db.withPlatformWorker(ctx, ws, 'platform_admin', async (tx) => {
      const r = await sql<{ id: string }>`
        select private.platform_grant_access(${ws}::uuid, ${body.reason}, ${body.ticket ?? null}, ${body.durationMinutes}::int, ${body.includeHidden}) as id`.execute(tx);
      const grantId = r.rows[0].id;
      await this.audit.writeBoth(tx, ctx, ws, {
        action: 'platform.break_glass.granted',
        targetType: 'access_grant',
        targetId: grantId,
        reason: body.reason,
        data: { grantId, ticket: body.ticket ?? null, durationMinutes: body.durationMinutes, includeHidden: body.includeHidden },
      });
      await notifyWorkspaceAdmins(tx, ws, {
        title: 'Platform support access granted',
        body: 'A platform administrator opened a temporary read-only support access to this workspace.',
        link: `/workspaces/${ws}/settings/platform-access`,
        includeOwnerOnly: false,
      });
      if (body.includeHidden) await this.#hiddenRequested(tx, ctx, ws, grantId, body.reason);
      return this.#one(tx, grantId);
    });
  }

  async list(ctx: PlatformContext, q: AccessGrantsQuery): Promise<Page<AccessGrantDTO>> {
    return this.db.withPlatform(ctx, async (tx) => {
      const limit = q.limit ?? 50;
      const r = await sql<{ cursor: string; dto: unknown }>`
        select cursor, dto from private.platform_access_grants_list(${q.state ?? null}, ${q.workspace ?? null}, ${q.before ?? null}, ${limit}::int)`.execute(tx);
      const items = r.rows.map((x) => AccessGrantDTOSchema.parse(x.dto));
      return { items, nextCursor: r.rows.length >= limit ? r.rows[r.rows.length - 1].cursor : null };
    });
  }

  /** Ends a live grant now (its holder, or a platform admin). Idempotent: an ended grant answers with its current state. */
  async revoke(ctx: PlatformContext, grantId: string, body: RevokeAccessGrantRequest): Promise<AccessGrantDTO> {
    const ws = await this.#workspaceOf(ctx, grantId);
    return this.db.withPlatformWorker(ctx, ws, 'platform_admin', async (tx) => {
      await sql`select private.platform_revoke_access(${ws}::uuid, ${grantId}::uuid, ${body.reason ?? null}, ${ctx.requestId})`.execute(tx);
      // the revoke helper notifies the workspace's owner and admins itself (once, and not for an already ended grant)
      return this.#one(tx, grantId);
    });
  }

  /** The holder asks, on a live grant that did not ask at creation, for the hidden columns too; the workspace's owner decides. */
  async requestHidden(ctx: PlatformContext, grantId: string): Promise<AccessGrantDTO> {
    const ws = await this.#workspaceOf(ctx, grantId);
    return this.db.withPlatformWorker(ctx, ws, 'platform_admin', async (tx) => {
      await sql`select private.platform_request_hidden(${ws}::uuid, ${grantId}::uuid)`.execute(tx);
      await this.#hiddenRequested(tx, ctx, ws, grantId, null);
      return this.#one(tx, grantId);
    });
  }

  async #hiddenRequested(tx: Transaction<DB>, ctx: PlatformContext, ws: string, grantId: string, reason: string | null): Promise<void> {
    await this.audit.writeBoth(tx, ctx, ws, {
      action: 'platform.break_glass.hidden_requested',
      targetType: 'access_grant',
      targetId: grantId,
      reason,
      data: { grantId },
    });
    await notifyWorkspaceAdmins(tx, ws, {
      title: 'Platform support asks to see hidden columns',
      body: 'Only the workspace owner can approve or refuse this request.',
      link: `/workspaces/${ws}/settings/platform-access`,
      includeOwnerOnly: true,
    });
  }

  async #workspaceOf(ctx: PlatformContext, grantId: string): Promise<string> {
    const dto = await this.db.withPlatform(ctx, async (tx) => {
      const r = await sql<{ dto: { workspaceId: string } }>`select dto from private.platform_access_grants_list(null, null, null, 1, ${grantId}::uuid)`.execute(tx);
      return r.rows[0]?.dto;
    });
    if (!dto) throw new PlatformError('not_found', 'Not found');
    return dto.workspaceId;
  }

  async #one(tx: Transaction<DB>, grantId: string): Promise<AccessGrantDTO> {
    const r = await sql<{ dto: unknown }>`select dto from private.platform_access_grants_list(null, null, null, 1, ${grantId}::uuid)`.execute(tx);
    if (!r.rows[0]) throw new PlatformError('not_found', 'Not found');
    return AccessGrantDTOSchema.parse(r.rows[0].dto);
  }
}
