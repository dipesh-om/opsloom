import { capturedPayments } from './razorpay/razorpay.operations';
import { workflowKey } from '../../ledger/ledger-workflow-post';
import { ledgerConfigOf, paymentEntryKey, refundEntryKey } from './payment-ledger';
import { parseLookup } from './reconcile.logic';

describe('[integrations] payment ledger helpers', () => {
  test('ledgerConfigOf reads only a complete config; anything else posts nothing', () => {
    const cfg = { clearingAccount: 'a', revenueAccount: 'b', bucket: 'c' };
    expect(ledgerConfigOf({ keyId: 'k', ledger: { ...cfg, extra: 1 } })).toEqual(cfg);
    for (const bad of [null, undefined, {}, { ledger: null }, { ledger: 'x' }, { ledger: { clearingAccount: 'a', revenueAccount: 'b' } }, { ledger: { ...cfg, bucket: 1 } }]) {
      expect(ledgerConfigOf(bad)).toBeNull();
    }
  });

  test('the entry key is on the connector and the provider payment id', () => {
    expect(paymentEntryKey('c1', 'pay_X')).toBe('pay:c1:pay_X');
  });

  test('capturedPayments keeps captured payments with a sane id and a positive integer amount, one per id', () => {
    const link = {
      currency: 'INR',
      payments: [
        { payment_id: 'pay_1', amount: 100, status: 'captured' },
        { payment_id: 'pay_1', amount: 100, status: 'captured' },
        { payment_id: 'pay_2', amount: 250, status: 'captured' },
        { payment_id: 'pay_6', amount: 99 },
        { payment_id: 'pay_3', amount: 5, status: 'failed' },
        { payment_id: 'pay_4', amount: 1.5, status: 'captured' },
        { payment_id: 'pay_5', amount: 0, status: 'captured' },
        { payment_id: 'bad id!', amount: 10, status: 'captured' },
        { amount: 10, status: 'captured' },
      ],
    };
    expect(capturedPayments(link as never)).toEqual([
      { id: 'pay_1', amountMinor: 100 },
      { id: 'pay_2', amountMinor: 250 },
    ]);
    expect(capturedPayments({ payments: null, currency: 'INR' } as never)).toEqual([]);
    expect(capturedPayments({ ...link, currency: 'USD' } as never)).toEqual([]);
  });

  test('parseLookup carries the valid payments of a found answer and drops the rest', () => {
    const l = parseLookup({ ok: true, output: { status: 'paid', amountPaidMinor: 300, payments: [{ id: 'pay_1', amountMinor: 300 }, { id: 'x y', amountMinor: 5 }, { id: 'pay_2', amountMinor: -1 }] } });
    expect(l).toMatchObject({ kind: 'found', payments: [{ id: 'pay_1', amountMinor: 300 }] });
    expect(parseLookup({ ok: true, output: { status: 'created' } })).toMatchObject({ kind: 'found', payments: [] });
  });

  test('the payments keys (pay:, refund:) and the workflow keys (wf:) cannot meet, whatever the author writes', () => {
    expect(refundEntryKey('c1', 'rfnd_X')).toBe('refund:c1:rfnd_X');
    for (const part of ['pay:c1:pay_X', 'refund:c1:rfnd_X', ':pay:x', '']) {
      const k = workflowKey('run', '7', part);
      expect(k.startsWith('wf:')).toBe(true);
      expect(/^(pay|refund):/.test(k)).toBe(false);
    }
    expect(paymentEntryKey('c', 'p').startsWith('wf:')).toBe(false);
    expect(refundEntryKey('c', 'r').startsWith('wf:')).toBe(false);
  });
});
