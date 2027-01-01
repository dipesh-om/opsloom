import type { Transaction } from 'kysely';
import type { DB } from '../../../../db/schema.generated';
import type { NativeCallContext } from '../../native-operation.port';
import { NativeOperationRegistry } from '../native-operations';
import type { PaymentLedger } from '../payment-ledger';
import { seededReadOnly } from '../seeded-operations';
import { RazorpayRefunds } from './razorpay.refund';

const refunds = () => new RazorpayRefunds(new NativeOperationRegistry(), {} as PaymentLedger);
const ctxOf = (actor: { kind: string; userId: string | null }) => ({ tenant: { workspaceId: 'w', requestId: 'r', actor: { ...actor, roles: [], attributes: {} } }, connector: { id: 'c' } }) as unknown as NativeCallContext;
// a transaction that fails the test when touched: a refusal on the actor happens before any database access
const untouched = new Proxy({}, { get: () => { throw new Error('the transaction was touched'); } }) as unknown as Transaction<DB>;

describe('[integrations] refund_payment', () => {
  test('is registered as a write operation that agrees with its seeded row', () => {
    const registry = new NativeOperationRegistry();
    new RazorpayRefunds(registry, {} as PaymentLedger).onModuleInit();
    expect(registry.get('razorpay', 'refund_payment')?.readOnly).toBe(false);
    expect(seededReadOnly('razorpay', 'refund_payment')).toBe(false);
  });

  test.each([
    ['a workflow / system actor', { kind: 'system', userId: null }],
    ['a service identity', { kind: 'service', userId: null }],
    ['a user without an id', { kind: 'user', userId: null }],
  ])('is refused for %s before anything is read', async (_n, actor) => {
    await expect(refunds().operation().prepare(untouched, ctxOf(actor), { requestId: 'x' })).rejects.toMatchObject({ code: 'missing_permission' });
  });

  test('keeps only non-personal fields for the call ledger', () => {
    const li = refunds().operation().ledgerInputs?.({ requestId: 'r', paymentId: 'pay_1', amountMinor: 5, idempotencyKey: 'k-0000001', reason: 'customer@example.com asked' });
    expect(li).toEqual({ requestId: 'r', paymentId: 'pay_1', amountMinor: 5, idempotencyKey: 'k-0000001' });
  });
});
