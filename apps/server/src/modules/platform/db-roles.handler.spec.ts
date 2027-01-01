import type { QueueMessage } from '@wb/types';
import type { JobContext } from '../jobs/consumer.decorator';
import { enqueueDailyLedgerVerify } from '../ledger/ledger-balance-verify.service';
import { DbRolesCheckHandler } from './db-roles.handler';
import type { DbRolesService } from './db-roles.service';

jest.mock('../ledger/ledger-balance-verify.service', () => ({ enqueueDailyLedgerVerify: jest.fn() }));

const WS = '11111111-1111-4111-8111-111111111111';

describe('[platform] DbRolesCheckHandler: the daily ledger balance check rides the hourly message', () => {
  it('queues today\'s ledger.balances.verify for the workspace after a healthy first check, without an audit row', async () => {
    const enqueue = jest.mocked(enqueueDailyLedgerVerify).mockResolvedValue(true);
    const roles = { checkInTx: jest.fn().mockResolvedValue({ verdict: { status: 'healthy', problems: [] }, previous: null }) } as unknown as DbRolesService;
    const ctx = { tx: {}, requestId: 'r' } as unknown as JobContext;
    const out = await new DbRolesCheckHandler(roles).handle({ kind: 'db_roles.check', workspaceId: WS, payload: {} } as unknown as QueueMessage, ctx);
    expect(out).toEqual({ status: 'healthy', ledgerVerify: true });
    expect(enqueue).toHaveBeenCalledWith(ctx.tx, WS);
  });
});
