import type { QueueMessage } from '@wb/types';
import { consumerMetadataOf, type JobContext } from '../jobs/consumer.decorator';
import { queueForKind } from '../jobs/queues';
import { LedgerBalanceVerifyConsumer } from './ledger-balance-verify.consumer';
import { LEDGER_VERIFY_KIND, ledgerVerifyKey, type LedgerBalanceVerifyService } from './ledger-balance-verify.service';

const WS = '11111111-1111-4111-8111-111111111111';
const msg = (kind: string): QueueMessage => ({ kind, workspaceId: WS, payload: {} }) as unknown as QueueMessage;
const ctx = { tx: {}, msgId: '7', requestId: 'job:wb_maintenance:7' } as unknown as JobContext;
const svc = (o: Record<string, unknown>) => ({ isActive: jest.fn().mockResolvedValue(true), ...o }) as unknown as LedgerBalanceVerifyService;

describe('[integrations] LedgerBalanceVerifyConsumer', () => {
  it('is registered for ledger.balances.verify on the heavy queue, one at a time per workspace', () => {
    const c = new LedgerBalanceVerifyConsumer({} as LedgerBalanceVerifyService);
    expect(consumerMetadataOf(c)).toEqual({ queue: 'wb_maintenance', opts: { kinds: ['ledger.balances.verify'], perWorkspaceConcurrency: 1 } });
    expect(LEDGER_VERIFY_KIND).toBe('ledger.balances.verify');
    expect(queueForKind(LEDGER_VERIFY_KIND)).toBe('wb_maintenance');
  });

  it('the idempotency key is per workspace and UTC day', () => {
    expect(ledgerVerifyKey(WS, new Date('2026-10-21T23:59:59Z'))).toBe(ledgerVerifyKey(WS, new Date('2026-10-21T00:00:00Z')));
    expect(ledgerVerifyKey(WS, new Date('2026-10-22T00:00:00Z'))).not.toBe(ledgerVerifyKey(WS, new Date('2026-10-21T00:00:00Z')));
  });

  it('rebuilds an active workspace and audits only a drift', async () => {
    const rebuild = jest.fn().mockResolvedValueOnce(2).mockResolvedValueOnce(0);
    const audit = jest.fn().mockResolvedValue(undefined);
    const c = new LedgerBalanceVerifyConsumer(svc({ rebuild, audit }));
    await expect(c.handle(msg(LEDGER_VERIFY_KIND), ctx)).resolves.toEqual({ drifted: 2 });
    expect(rebuild).toHaveBeenCalledWith(WS, 'ledger-verify-job-7');
    expect(audit).toHaveBeenCalledWith(ctx.tx, expect.objectContaining({ workspaceId: WS }), 2, 'job');
    await expect(c.handle(msg(LEDGER_VERIFY_KIND), ctx)).resolves.toEqual({ drifted: 0 });
    expect(audit).toHaveBeenCalledTimes(1);
  });

  it('skips a workspace that is not active or is gone, and other kinds', async () => {
    const rebuild = jest.fn();
    const c = new LedgerBalanceVerifyConsumer(svc({ rebuild, isActive: jest.fn().mockResolvedValue(false) }));
    await expect(c.handle(msg(LEDGER_VERIFY_KIND), ctx)).resolves.toEqual({ skipped: 'workspace_not_active' });
    const live = new LedgerBalanceVerifyConsumer(svc({ rebuild }));
    await expect(live.handle(msg('other'), ctx)).resolves.toBeUndefined();
    expect(rebuild).not.toHaveBeenCalled();
  });
});
