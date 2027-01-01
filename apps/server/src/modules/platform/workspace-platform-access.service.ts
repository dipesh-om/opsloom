import { Injectable } from '@nestjs/common';
import {
  type AccessGrantDTO,
  AccessGrantDTOSchema,
  type HiddenColumnsDecisionRequest,
  type Page,
  type RevokeAccessGrantRequest,
} from '@wb/types';
import { sql, type Transaction } from 'kysely';
import { PlatformError } from '../../common/errors';
import type { TenantContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import type { DB } from '../../db/schema.generated';

/**
 * The workspace's side of break-glass (02 §12.4): its members with `view_audit` see who holds or held platform access (holder
 * email included), the owner or a `manage_workspace` member ends a live grant, and the owner alone decides on the hidden columns.
 * The helpers check the caller themselves and write both audit rows (`platform_audit_log` and the workspace's `audit_log`).
 */
@Injectable()
export class WorkspacePlatformAccessService {
  constructor(private readonly db: DbService) {}

  list(ctx: TenantContext, before: string | undefined, limit: number): Promise<Page<AccessGrantDTO>> {
    return this.db.withTenantRead(ctx, async (tx) => {
      const r = await sql<{ cursor: string; dto: unknown }>`
        select cursor, dto from private.workspace_platform_access(${ctx.workspaceId}::uuid, ${before ?? null}, ${limit}::int)`.execute(tx);
      return {
        items: r.rows.map((x) => AccessGrantDTOSchema.parse(x.dto)),
        nextCursor: r.rows.length >= limit ? r.rows[r.rows.length - 1].cursor : null,
      };
    });
  }

  revoke(ctx: TenantContext, grantId: string, body: RevokeAccessGrantRequest): Promise<AccessGrantDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      await sql`select private.platform_revoke_access(${ctx.workspaceId}::uuid, ${grantId}::uuid, ${body.reason ?? null}, ${ctx.requestId})`.execute(tx);
      return this.#one(tx, ctx.workspaceId, grantId);
    });
  }

  decide(ctx: TenantContext, grantId: string, body: HiddenColumnsDecisionRequest): Promise<AccessGrantDTO> {
    return this.db.withTenant(ctx, async (tx) => {
      await sql`select private.platform_decide_hidden(${ctx.workspaceId}::uuid, ${grantId}::uuid, ${body.decision}, ${body.reason ?? null}, ${ctx.requestId})`.execute(tx);
      return this.#one(tx, ctx.workspaceId, grantId);
    });
  }

  async #one(tx: Transaction<DB>, ws: string, grantId: string): Promise<AccessGrantDTO> {
    const r = await sql<{ dto: unknown }>`select dto from private.workspace_platform_access(${ws}::uuid, null, 1, ${grantId}::uuid)`.execute(tx);
    if (!r.rows[0]) throw new PlatformError('not_found', 'Not found');
    return AccessGrantDTOSchema.parse(r.rows[0].dto);
  }
}
