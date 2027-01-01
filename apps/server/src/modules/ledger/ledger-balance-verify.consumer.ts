import { Injectable } from '@nestjs/common';
import type { QueueMessage } from '@wb/types';
import { systemContext } from '../../common/request-context';
import { QueueConsumer, type JobContext, type QueueHandler } from '../jobs/consumer.decorator';
import { LEDGER_VERIFY_KIND, LedgerBalanceVerifyService } from './ledger-balance-verify.service';

/**
 * `wb_maintenance` handler for `ledger.balances.verify` (PAY-GAP-4; queued once a day per workspace that has posted). The rebuild
 * opens its own `withQueue` transaction (the SQL function refuses the job's worker claims); the job's transaction only reads the
 * workspace status and writes the audit row, and only when the cache had drifted. A workspace that is not active is skipped.
 */
@Injectable()
@QueueConsumer('wb_maintenance', { kinds: [LEDGER_VERIFY_KIND], perWorkspaceConcurrency: 1 })
export class LedgerBalanceVerifyConsumer implements QueueHandler {
  constructor(private readonly verify: LedgerBalanceVerifyService) {}

  async handle(msg: QueueMessage, ctx: JobContext): Promise<unknown> {
    if (msg.kind !== LEDGER_VERIFY_KIND) return undefined;
    if (!(await this.verify.isActive(ctx.tx, msg.workspaceId))) return { skipped: 'workspace_not_active' };
    const drifted = await this.verify.rebuild(msg.workspaceId, `ledger-verify-job-${ctx.msgId}`);
    if (drifted > 0) await this.verify.audit(ctx.tx, systemContext(msg.workspaceId, ctx.requestId), drifted, 'job');
    return { drifted };
  }
}
