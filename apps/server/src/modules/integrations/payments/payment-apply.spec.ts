import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type Transaction } from 'kysely';
import { PlatformError } from '../../../common/errors';
import { afterCommit, closeAfterCommit, openAfterCommit } from '../../../db/after-commit';
import type { DB } from '../../../db/schema.generated';
import { PaymentStatusApplier } from './payment-apply';
import type { PaymentLedger } from './payment-ledger';
import type { PaymentWriteBack } from './writeback';

// A recording driver: every statement answers one row and one affected row, so the applier runs its real code against no database.
class Conn {
  readonly log: string[] = [];
  async executeQuery(q: { sql: string }) {
    this.log.push(q.sql);
    return { rows: [{ id: '1' }], numAffectedRows: 1n };
  }
  // eslint-disable-next-line require-yield
  async *streamQuery(): AsyncGenerator<never> {
    throw new Error('no streams');
  }
}
const conn = new Conn();
const db = new Kysely<DB>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new (class extends DummyDriver { override async acquireConnection() { return conn as never; } })(),
    createIntrospector: (d) => new PostgresIntrospector(d),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
});

describe('[integrations] payment apply: a ledger refusal after the write-back', () => {
  test('rolls the savepoint back AND drops the after-commit callbacks the write-back registered', async () => {
    const ran: string[] = [];
    const writeBack = {
      apply: async (tx: Transaction<DB>) => {
        afterCommit(tx, () => void ran.push('writeback push'));
        return 'applied';
      },
      notify: async (tx: Transaction<DB>) => void afterCommit(tx, () => void ran.push('refusal notice')),
    } as unknown as PaymentWriteBack;
    const ledger = { postCaptures: async () => { throw new PlatformError('invalid_config', 'refused'); } } as unknown as PaymentLedger;
    const applier = new PaymentStatusApplier(writeBack, ledger);
    let result = '';
    let callbacks: (() => void | Promise<void>)[] = [];
    await db.transaction().execute(async (tx) => {
      openAfterCommit(tx, 'r');
      result = await applier.apply(tx, {
        ws: 'w', connectorId: 'c', eventKey: 'e', status: 'paid', paidMinor: 100, payload: {}, chain: { depth: 0, rootRunId: null }, now: new Date(), recordStale: true,
        cur: { id: 'r1', status: 'created', amount_minor: 100, amount_paid_minor: 0, allow_partial: false, terminal_id: null, table_id: 't', row_id: 'row', run_id: null },
        capture: { provider: 'razorpay', cfg: { clearingAccount: 'a', revenueAccount: 'b', bucket: 'c' }, payments: [{ id: 'pay_1', amountMinor: 100 }] },
      });
      callbacks = closeAfterCommit(tx);
    });
    expect(result).toBe('ledger_failed');
    expect(conn.log.some((q) => q.includes('rollback to savepoint wb_payment_ledger'))).toBe(true);
    for (const cb of callbacks) await cb();
    expect(ran).toEqual(['refusal notice']); // the write-back's push is gone, the notice about the refusal stays
  });
});
