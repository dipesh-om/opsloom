import { Injectable } from '@nestjs/common';
import type { QueueMessage } from '@wb/types';
import { QueueConsumer, type JobContext, type QueueHandler } from '../../jobs/consumer.decorator';
import { ConfigVerifyService, VERIFY_JOB_KIND } from './config-verify.service';

/** `wb_maintenance` handler for `config.verify` (the queue plans use; one message per workspace at a time). The verify opens its own transactions: the job's is not used. */
@Injectable()
@QueueConsumer('wb_maintenance', { kinds: [VERIFY_JOB_KIND], perWorkspaceConcurrency: 1 })
export class ConfigVerifyConsumer implements QueueHandler {
  constructor(private readonly verify: ConfigVerifyService) {}

  async handle(msg: QueueMessage, _ctx: JobContext): Promise<unknown> {
    if (msg.kind !== VERIFY_JOB_KIND) return undefined;
    await this.verify.runInJob(msg.workspaceId, msg.payload);
    return undefined;
  }

  async onDead(msg: QueueMessage, _error: string, _ctx: JobContext): Promise<void> {
    if (msg.kind !== VERIFY_JOB_KIND) return;
    await this.verify.failInJob(msg.workspaceId, msg.payload);
  }
}
