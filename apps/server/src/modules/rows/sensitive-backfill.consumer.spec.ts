import { Logger } from '@nestjs/common';
import type { QueueMessage } from '@wb/types';
import type { JobContext } from '../jobs/consumer.decorator';
import { SensitiveBackfillConsumer } from './sensitive-backfill.consumer';
import { SENSITIVE_BACKFILL_KIND, type SensitiveBackfillService } from './sensitive-backfill.service';

const WS = '11111111-1111-4111-8111-111111111111';
const good = {
  runId: '22222222-2222-4222-8222-222222222222',
  tableId: '33333333-3333-4333-8333-333333333333',
  sourceKey: 'plain_uid',
  targetKey: 'uid',
  afterId: null,
  requestedBy: '44444444-4444-4444-8444-444444444444',
  counts: { scanned: 0, sealed: 0, skippedEmpty: 0, skippedInvalid: 0, alreadySet: 0, skippedArchived: 0, skippedLocked: 0, skippedFailed: 0 },
};
const msg = (kind: string, payload: unknown): QueueMessage => ({ kind, workspaceId: WS, payload, idempotencyKey: 'k' }) as unknown as QueueMessage;
const ctx = { tx: {}, requestId: 'job:1' } as unknown as JobContext;

describe('[security] [platform] SensitiveBackfillConsumer', () => {
  beforeAll(() => Logger.overrideLogger(false));

  test('runs one batch in the job transaction for the message workspace', async () => {
    const handleBatch = jest.fn().mockResolvedValue(undefined);
    await new SensitiveBackfillConsumer({ handleBatch } as unknown as SensitiveBackfillService).handle(msg(SENSITIVE_BACKFILL_KIND, good), ctx);
    expect(handleBatch).toHaveBeenCalledWith(ctx.tx, WS, good, 'job:1');
  });

  test('ignores other kinds and drops a malformed payload without running anything', async () => {
    const handleBatch = jest.fn();
    const c = new SensitiveBackfillConsumer({ handleBatch } as unknown as SensitiveBackfillService);
    await c.handle(msg('other', good), ctx);
    await c.handle(msg(SENSITIVE_BACKFILL_KIND, { ...good, extra: 'x' }), ctx);
    await c.handle(msg(SENSITIVE_BACKFILL_KIND, { ...good, tableId: 'nope' }), ctx);
    expect(handleBatch).not.toHaveBeenCalled();
  });

  test('onDead audits a failed finish', async () => {
    const handleDead = jest.fn().mockResolvedValue(undefined);
    await new SensitiveBackfillConsumer({ handleDead } as unknown as SensitiveBackfillService).onDead(msg(SENSITIVE_BACKFILL_KIND, good), 'boom', ctx);
    expect(handleDead).toHaveBeenCalledWith(ctx.tx, WS, good, 'job:1', 'boom');
  });
});
