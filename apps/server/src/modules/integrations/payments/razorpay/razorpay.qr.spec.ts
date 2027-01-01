import { isQrId, isQrReference, newQrReference, mapQrStatus, qrAsLink, qrCreateBody, qrNotesRef } from './razorpay.qr';
import { capturedPayments } from './razorpay.operations';

const qr = (over: Record<string, unknown> = {}) => ({ id: 'qr_abc123', status: 'active', payment_amount: 25000, close_by: 1_800_000_000, close_reason: null, image_url: 'https://rzp.io/qr/abc.png', notes: { wb_ref: 'wbq_1' }, ...over });

describe('[integrations] razorpay qr helpers', () => {
  test('[integrations] tells a QR id from a payment link id', () => {
    expect(isQrId('qr_abc123')).toBe(true);
    for (const v of ['plink_abc', 'qr_', 'qr_a b', '', null, 5, 'xqr_abc']) expect(isQrId(v)).toBe(false);
  });

  test('[integrations] a QR reference is told from a link reference', () => {
    expect(isQrReference(newQrReference())).toBe(true);
    expect(newQrReference()).not.toBe(newQrReference());
    for (const v of ['wb_' + 'a'.repeat(32), 'wbq_' + 'a'.repeat(32), 'wb_' + '0'.repeat(32), 'wb_short', null]) expect(isQrReference(v)).toBe(false);
  });

  test('[integrations] maps QR state to the payment-request statuses', () => {
    expect(mapQrStatus(qr())).toBe('created');
    expect(mapQrStatus(qr({ status: 'closed', close_reason: 'paid' }), 25000)).toBe('paid');
    // the reason alone is not money: closed `paid` with nothing captured is unknown, never paid
    expect(mapQrStatus(qr({ status: 'closed', close_reason: 'paid' }))).toBeNull();
    expect(mapQrStatus(qr({ status: 'closed', close_reason: 'paid', payments_amount_received: 100 }), 100)).toBeNull();
    // an authorization that never captured does not hold the request forever: a day past close_by it is expired, and captured money still wins
    expect(mapQrStatus(qr({ status: 'closed', close_reason: 'paid', close_by: 1_000 }), 0, 1_000 + 86_399)).toBeNull();
    expect(mapQrStatus(qr({ status: 'closed', close_reason: 'paid', close_by: 1_000 }), 0, 1_000 + 86_400)).toBe('expired');
    expect(mapQrStatus(qr({ status: 'closed', close_reason: 'paid', close_by: 1_000 }), 25000, 1_000 + 86_400)).toBe('paid');
    expect(mapQrStatus(qr({ status: 'closed', close_reason: 'on_demand' }))).toBe('cancelled');
    expect(mapQrStatus(qr({ status: 'closed', close_reason: 'on_demand_expired' }))).toBe('expired');
    // money wins over the reason: a closed QR that took its amount is paid
    expect(mapQrStatus(qr({ status: 'closed', close_reason: 'on_demand', payments_amount_received: 25000 }))).toBe('paid');
    expect(mapQrStatus(qr({ status: 'active', payments_amount_received: 100 }))).toBe('partially_paid');
    expect(mapQrStatus(qr({ status: 'closed', close_reason: 'something_new' }))).toBeNull();
    expect(mapQrStatus(qr({ status: 'weird' }))).toBeNull();
  });

  test('[integrations] a close with no documented reason is read by close_by, never as cancelled', () => {
    const now = 1_000;
    // Razorpay documents only on_demand, paid and null; an expiry has no documented reason
    expect(mapQrStatus(qr({ status: 'closed', close_reason: null, close_by: 900 }), 0, now)).toBe('expired');
    expect(mapQrStatus(qr({ status: 'closed', close_reason: undefined, close_by: 900 }), 0, now)).toBe('expired');
    expect(mapQrStatus(qr({ status: 'closed', close_reason: 'something_new', close_by: 900 }), 0, now)).toBe('expired');
    expect(mapQrStatus(qr({ status: 'closed', close_reason: 'something_new', close_by: 1_800 }), 0, now)).toBeNull();
    expect(mapQrStatus(qr({ status: 'closed', close_reason: null, close_by: 0 }), 0, now)).toBeNull();
    // on_demand is a close by us unless it happened at or after close_by
    expect(mapQrStatus(qr({ status: 'closed', close_reason: 'on_demand', close_by: 900, closed_at: 500 }), 0, now)).toBe('cancelled');
    expect(mapQrStatus(qr({ status: 'closed', close_reason: 'on_demand', close_by: 900, closed_at: 900 }), 0, now)).toBe('expired');
  });

  test('[integrations] status and paid come from the same captured payments when the list was read', () => {
    // payments_amount_received counts an authorized payment; the captured list does not: it is not paid
    const l = qrAsLink(qr({ status: 'active', payments_amount_received: 25000 }), [{ id: 'pay_1', amount: 25000, status: 'authorized' }], true);
    expect(l).toMatchObject({ status: 'created', amount_paid: 0 });
    expect(capturedPayments(l)).toEqual([]);
    const p = qrAsLink(qr({ status: 'active' }), [{ id: 'pay_1', amount: 25000, status: 'captured' }], true);
    expect(p).toMatchObject({ status: 'paid', amount_paid: 25000 });
  });

  test('[integrations] a payment or QR in another currency is not an INR payment', () => {
    const l = qrAsLink(qr({ status: 'closed', close_reason: 'paid' }), [{ id: 'pay_1', amount: 25000, status: 'captured', currency: 'USD' }], true);
    expect(capturedPayments(l)).toEqual([]);
    expect(qrAsLink(qr({ currency: 'USD' }), []).currency).toBe('USD');
    expect(capturedPayments(qrAsLink(qr({ currency: 'USD' }), [{ id: 'pay_1', amount: 25000, status: 'captured' }]))).toEqual([]);
  });

  test('[integrations] reads a QR as a link so the shared status code applies', () => {
    const l = qrAsLink(qr({ status: 'closed', close_reason: 'paid', payments_amount_received: 25000 }), [{ id: 'pay_1', amount: 25000, status: 'captured' }]);
    expect(l).toMatchObject({ id: 'qr_abc123', status: 'paid', short_url: null, expire_by: 1_800_000_000, amount: 25000, currency: 'INR' });
    expect(capturedPayments(l)).toEqual([{ id: 'pay_1', amountMinor: 25000 }]);
    // a QR the provider did not give a close_by for has no expiry; an unknown status stays unknown
    expect(qrAsLink(qr({ close_by: 0 }), []).expire_by).toBeNull();
    expect(qrAsLink(qr({ status: 'weird' }), []).status).toBeNull();
  });

  test('[integrations] builds the single-use fixed-amount create body with the reference in notes', () => {
    const body = qrCreateBody({ amountMinor: 25000, description: 'Booking', name: 'Order 1' }, 'wbq_ref1', 1_800_000_000);
    expect(body).toEqual({ type: 'upi_qr', name: 'Order 1', usage: 'single_use', fixed_amount: true, payment_amount: 25000, description: 'Booking', close_by: 1_800_000_000, notes: { wb_ref: 'wbq_ref1' } });
    expect(qrNotesRef(qr())).toBe('wbq_1');
    expect(qrNotesRef(qr({ notes: [] }))).toBeNull();
    expect(qrNotesRef(qr({ notes: { wb_ref: 5 } }))).toBeNull();
  });
});
