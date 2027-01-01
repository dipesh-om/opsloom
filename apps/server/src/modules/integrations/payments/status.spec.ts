import { PAYMENT_STATUSES, type PaymentStatus } from '@wb/types';
import { applyStatus } from './status';

// Track H Task 3: the monotonic payment status machine (Review Focus 4).
describe('[integrations] payments status machine', () => {
  test('[integrations] paid is terminal', () => {
    for (const next of ['expired', 'cancelled', 'created', 'creating', 'error', 'partially_paid'] as PaymentStatus[]) {
      expect(applyStatus('paid', next, 10000, 10000, true)).toEqual({ status: 'paid', changed: false });
    }
    expect(applyStatus('paid', 'paid', 10000, 10000, false)).toEqual({ status: 'paid', changed: false });
  });

  test('[integrations] expired and cancelled apply only from non-paid', () => {
    for (const cur of ['creating', 'created', 'partially_paid', 'error'] as PaymentStatus[]) {
      expect(applyStatus(cur, 'expired', 0, 10000, false)).toEqual({ status: 'expired', changed: true });
      expect(applyStatus(cur, 'cancelled', 0, 10000, false)).toEqual({ status: 'cancelled', changed: true });
    }
    expect(applyStatus('paid', 'expired', 0, 10000, false).changed).toBe(false);
    expect(applyStatus('paid', 'cancelled', 0, 10000, false).changed).toBe(false);
    expect(applyStatus('expired', 'expired', 0, 10000, false).changed).toBe(false);
  });

  test('[integrations] paid needs the full amount', () => {
    expect(applyStatus('created', 'paid', 5000, 10000, true)).toEqual({ status: 'partially_paid', changed: true });
    expect(applyStatus('created', 'paid', 5000, 10000, false)).toEqual({ status: 'created', changed: false, underpaid: true });
    expect(applyStatus('created', 'paid', 10000, 10000, true)).toEqual({ status: 'paid', changed: true });
    expect(applyStatus('created', 'paid', 10000, 10000, false)).toEqual({ status: 'paid', changed: true });
    expect(applyStatus('created', 'paid', 12000, 10000, false)).toEqual({ status: 'paid', changed: true });
    expect(applyStatus('partially_paid', 'paid', 10000, 10000, true)).toEqual({ status: 'paid', changed: true });
  });

  test('[integrations] partial amounts only increase', () => {
    // the current paid amount is not an input: a lower amount than the stored one is the caller's `paidMinor` against
    // `amountMinor`; the machine only moves partially_paid forward to paid, never back to created/creating
    expect(applyStatus('partially_paid', 'partially_paid', 3000, 10000, true).changed).toBe(false);
    expect(applyStatus('partially_paid', 'created', 0, 10000, true).changed).toBe(false);
    expect(applyStatus('partially_paid', 'creating', 0, 10000, true).changed).toBe(false);
    expect(applyStatus('partially_paid', 'paid', 3000, 10000, false)).toEqual({ status: 'partially_paid', changed: false, underpaid: true });
  });

  test('[integrations] a webhook may move creating or error to paid/partially_paid', () => {
    for (const cur of ['creating', 'error'] as PaymentStatus[]) {
      expect(applyStatus(cur, 'paid', 10000, 10000, false)).toEqual({ status: 'paid', changed: true });
      expect(applyStatus(cur, 'partially_paid', 4000, 10000, true)).toEqual({ status: 'partially_paid', changed: true });
    }
    // `created` is only the creating -> created step; an error row is never moved back to it by an event
    expect(applyStatus('error', 'created', 0, 10000, false).changed).toBe(false);
    expect(applyStatus('creating', 'created', 0, 10000, false)).toEqual({ status: 'created', changed: true });
  });

  test('[integrations] never moves to created from a later state', () => {
    for (const cur of PAYMENT_STATUSES) {
      if (cur === 'creating') continue;
      expect(applyStatus(cur, 'created', 0, 10000, true)).toEqual({ status: cur, changed: false });
    }
    expect(applyStatus('creating', 'created', 0, 10000, false)).toEqual({ status: 'created', changed: true });
  });

  test('[integrations] a report with no money never changes the status', () => {
    for (const cur of ['creating', 'created', 'partially_paid', 'error', 'expired', 'cancelled'] as PaymentStatus[]) {
      for (const next of ['paid', 'partially_paid'] as PaymentStatus[]) {
        for (const paid of [0, -5, Number.NaN]) {
          for (const partial of [true, false]) {
            expect(applyStatus(cur, next, paid, 10000, partial)).toEqual({ status: cur, changed: false });
          }
        }
      }
    }
    expect(applyStatus('created', 'paid', 0, 10000, true).status).toBe('created');
  });

  test('[integrations] a full payment after expired or cancelled moves to paid (the money moved), a partial one does not', () => {
    for (const cur of ['expired', 'cancelled'] as PaymentStatus[]) {
      expect(applyStatus(cur, 'paid', 10000, 10000, false)).toEqual({ status: 'paid', changed: true });
      expect(applyStatus(cur, 'paid', 10000, 10000, true)).toEqual({ status: 'paid', changed: true });
      expect(applyStatus(cur, 'partially_paid', 4000, 10000, true)).toEqual({ status: cur, changed: false });
    }
  });
});
