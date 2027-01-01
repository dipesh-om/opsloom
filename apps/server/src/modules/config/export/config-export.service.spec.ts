import type { Transaction } from 'kysely';
import type { DB } from '../../../db/schema.generated';
import type { TenantContext } from '../../../common/request-context';
import { raiseConfigIdleTimeout } from '../../../db/idle-timeout';
import { ConfigExportService } from './config-export.service';

jest.mock('../../engine/engine.service', () => ({ GraphRepo: class {} }));
jest.mock('../../../db/idle-timeout', () => ({ raiseConfigIdleTimeout: jest.fn() }));

describe('[platform] ConfigExportService.exportWithOmitted idle timeout', () => {
  test('raises the idle-in-transaction limit first, before the gate and the export, in the snapshot transaction', async () => {
    const order: string[] = [];
    const tx = { id: 'tx' } as unknown as Transaction<DB>;
    (raiseConfigIdleTimeout as jest.Mock).mockImplementation(async (t: unknown) => void order.push(t === tx ? 'raise' : 'raise-other-tx'));
    const db = { withTenantRead: jest.fn(async (_ctx: unknown, fn: (t: Transaction<DB>) => Promise<unknown>) => fn(tx)) };
    const svc = new ConfigExportService(db as never, {} as never);
    jest.spyOn(svc, 'exportStateInTx').mockImplementation(async () => (order.push('export'), { model: {}, omitted: [], inflowIds: new Map() }) as never);
    await svc.exportWithOmitted({} as TenantContext, async () => void order.push('gate'));
    expect(order).toEqual(['raise', 'gate', 'export']);
    expect(db.withTenantRead).toHaveBeenCalledWith({}, expect.any(Function), { snapshot: true });
  });
});
