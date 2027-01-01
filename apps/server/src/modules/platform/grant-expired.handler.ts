import { Injectable } from '@nestjs/common';
import type { QueueMessage } from '@wb/types';
import { sql } from 'kysely';
import { QueueConsumer, type JobContext, type QueueHandler } from '../jobs/consumer.decorator';
import { notifyWorkspaceAdmins } from './break-glass-notify';

/**
 * `wb_platform` handler for `platform.grant_expired` (D1 "Expiry", sent by `private.enqueue_platform_ticks` once per grant
 * whose `expires_at` has passed). `private.platform_grant_expiry_process` stamps `expiry_processed_at` and returns the
 * grant's final state, or no row for a tick that is early, unknown or already handled, so a repeated delivery does nothing.
 * A grant that ended by revocation already has its `platform.break_glass.revoked` rows, so only an unrevoked expiry gets a
 * `platform.break_glass.expired` row (platform and workspace side, actor null: the worker branch of `platform_audit`).
 * The workspace's owner and admins are told of a natural expiry here; a revocation notified them when it happened.
 */
@Injectable()
@QueueConsumer('wb_platform', { kinds: ['platform.grant_expired'], perWorkspaceConcurrency: 2 })
export class GrantExpiredHandler implements QueueHandler {
  async handle(msg: QueueMessage, ctx: JobContext): Promise<unknown> {
    const grantId = (msg.payload as { grantId?: unknown } | null)?.grantId;
    if (typeof grantId !== 'string') return { skipped: 'no_grant' };
    const r = await sql<{ user_id: string; revoked: boolean; include_hidden: string }>`
      select user_id, revoked, include_hidden from private.platform_grant_expiry_process(${msg.workspaceId}::uuid, ${grantId}::uuid)`.execute(ctx.tx);
    const row = r.rows[0];
    if (!row) return { skipped: 'not_due' };
    if (!row.revoked) {
      const data = JSON.stringify({ grantId, userId: row.user_id, includeHidden: row.include_hidden });
      await sql`
        select private.platform_audit('platform.break_glass.expired', 'access_grant', ${grantId}, ${msg.workspaceId}::uuid, null,
                                      ${data}::jsonb, ${ctx.requestId}, null, true)`.execute(ctx.tx);
    }
    // a revoked grant was notified at revoke time (private.platform_revoke_access); only a natural expiry is announced here
    if (!row.revoked) {
      await notifyWorkspaceAdmins(ctx.tx, msg.workspaceId, {
        title: 'Platform support access expired',
        body: 'A temporary read-only support access to this workspace has ended.',
        link: `/workspaces/${msg.workspaceId}/settings/platform-access`,
        includeOwnerOnly: false,
      });
    }
    return { grantId, revoked: row.revoked };
  }
}
