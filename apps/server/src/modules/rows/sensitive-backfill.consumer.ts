import { Injectable, Logger } from '@nestjs/common';
import type { QueueMessage } from '@wb/types';
import { z } from 'zod';
import { QueueConsumer, type JobContext, type QueueHandler } from '../jobs/consumer.decorator';
import { type BackfillPayload, SENSITIVE_BACKFILL_KIND, SensitiveBackfillService } from './sensitive-backfill.service';

const CountSchema = z.number().int().min(0);
const PayloadSchema = z.strictObject({
  runId: z.guid(),
  tableId: z.guid(),
  sourceKey: z.string().min(1),
  targetKey: z.string().min(1),
  afterId: z.guid().nullable(),
  requestedBy: z.guid(),
  counts: z.strictObject({ scanned: CountSchema, sealed: CountSchema, skippedEmpty: CountSchema, skippedInvalid: CountSchema, alreadySet: CountSchema, skippedArchived: CountSchema, skippedLocked: CountSchema, skippedFailed: CountSchema }),
});

/**
 * `wb_maintenance` handler for `sensitive.backfill` (SP-CB-01 slice 6), a single-phase handler: one message is one batch in the job's own
 * transaction (see `SensitiveBackfillService`). One message per workspace at a time. A malformed payload is logged (no content) and dropped.
 * When the message dies, `onDead` audits a failed finish with the counts committed so far.
 */
@Injectable()
@QueueConsumer('wb_maintenance', { kinds: [SENSITIVE_BACKFILL_KIND], perWorkspaceConcurrency: 1 })
export class SensitiveBackfillConsumer implements QueueHandler {
  readonly #logger = new Logger(SensitiveBackfillConsumer.name);

  constructor(private readonly backfill: SensitiveBackfillService) {}

  #payload(msg: QueueMessage): BackfillPayload | null {
    const p = PayloadSchema.safeParse(msg.payload);
    if (!p.success) {
      this.#logger.warn(`sensitive.backfill ${msg.idempotencyKey}: malformed payload, dropped`);
      return null;
    }
    return p.data;
  }

  async handle(msg: QueueMessage, ctx: JobContext): Promise<unknown> {
    if (msg.kind !== SENSITIVE_BACKFILL_KIND) return undefined;
    const p = this.#payload(msg);
    if (p === null) return undefined;
    await this.backfill.handleBatch(ctx.tx, msg.workspaceId, p, ctx.requestId);
    return undefined;
  }

  async onDead(msg: QueueMessage, error: string, ctx: JobContext): Promise<void> {
    const p = this.#payload(msg);
    if (p === null) return;
    await this.backfill.handleDead(ctx.tx, msg.workspaceId, p, ctx.requestId, error);
  }
}
