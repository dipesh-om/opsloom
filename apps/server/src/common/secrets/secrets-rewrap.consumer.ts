import { Injectable } from '@nestjs/common';
import type { QueueMessage } from '@wb/types';
import { QueueConsumer, type JobContext, type QueueHandler } from '../../modules/jobs/consumer.decorator';
import { SecretsAdminService } from './secrets-admin.service';

export const SECRETS_REWRAP_KIND = 'secrets.rewrap';

/**
 * `wb_platform` handler for `secrets.rewrap` (spec 12.3): after a KEK rotation, re-wraps the message workspace's DEKs
 * under the KEK's primary version. Idempotent (a DEK already under the primary is left alone), one message per workspace
 * at a time. Registered in `SecretsModule`; the daily `wb_secrets_rewrap` system scheduler (`private.enqueue_secrets_rewraps`)
 * sends one message per workspace that holds a DEK, so a rotated KEK reaches every stored DEK without an operator step.
 */
@Injectable()
@QueueConsumer('wb_platform', { kinds: [SECRETS_REWRAP_KIND], perWorkspaceConcurrency: 1 })
export class SecretsRewrapConsumer implements QueueHandler {
  constructor(private readonly admin: SecretsAdminService) {}

  async handle(msg: QueueMessage, ctx: JobContext): Promise<unknown> {
    if (msg.kind !== SECRETS_REWRAP_KIND) return undefined;
    const rewrapped = await this.admin.rewrap(ctx.tx, msg.workspaceId);
    return { rewrapped };
  }
}
