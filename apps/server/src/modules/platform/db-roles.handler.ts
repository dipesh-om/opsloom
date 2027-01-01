import { Injectable } from '@nestjs/common';
import type { QueueMessage } from '@wb/types';
import { sql } from 'kysely';
import { PlatformError } from '../../common/errors';
import { QueueConsumer, type JobContext, type QueueHandler } from '../jobs/consumer.decorator';
import { enqueueDailyLedgerVerify } from '../ledger/ledger-balance-verify.service';
import { DbRolesService } from './db-roles.service';

/**
 * `wb_platform` handler for `db_roles.check` (sent hourly per live workspace by `private.enqueue_db_role_checks`): reads the
 * workspace's role facts, stores the verdict in `workspace_db_role_health`, and writes `platform.db_roles.checked` (worker
 * audit, actor null) only when the status changed, so a healthy fleet adds no audit rows. A workspace that is gone or being
 * deleted is skipped.
 */
@Injectable()
@QueueConsumer('wb_platform', { kinds: ['db_roles.check'], perWorkspaceConcurrency: 1 })
export class DbRolesCheckHandler implements QueueHandler {
  constructor(private readonly roles: DbRolesService) {}

  async handle(msg: QueueMessage, ctx: JobContext): Promise<unknown> {
    try {
      const { verdict, previous } = await this.roles.checkInTx(ctx.tx, msg.workspaceId, { repaired: false });
      if (previous !== verdict.status && !(previous === null && verdict.status === 'healthy')) {
        const data = JSON.stringify({ status: verdict.status, previous, problems: verdict.problems.length });
        await sql`
          select private.platform_audit('platform.db_roles.checked', 'workspace', ${msg.workspaceId}, ${msg.workspaceId}::uuid, null,
                                        ${data}::jsonb, ${ctx.requestId}, null, true)`.execute(ctx.tx);
      }
      // PAY-GAP-4: the hourly per-workspace message is also the daily trigger of the ledger balance check (once per workspace per UTC day, idempotent)
      const ledgerVerify = await enqueueDailyLedgerVerify(ctx.tx, msg.workspaceId);
      return { status: verdict.status, ledgerVerify };
    } catch (err) {
      if (err instanceof PlatformError && err.code === 'not_found') return { skipped: 'no_workspace' };
      throw err;
    }
  }
}
