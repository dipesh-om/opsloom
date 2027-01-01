import { cashfreeMapEvent } from './cashfree.webhook';
import { parseOrderPayments, parseOrderRefunds } from './cashfree.shapes';

// PAY-GAP-7 (1): a response-shape smoke test. The fixtures are written from Cashfree's published Payment Gateway reference
// (Get Payments for an Order, Get All Refunds for an Order, the PAYMENT_SUCCESS_WEBHOOK / REFUND_STATUS_WEBHOOK payloads). All data is
// fictional. Each fixture marks, in the comment above it, which fields the docs list ("DOCS") and which are only this platform's reading
// ("OURS", unverified against a sandbox: the smoke run with real credentials stays a human step). A drift of any DOCS field must make
// the parser refuse with a clear code; it must never produce a different amount.

/** DOCS: GET /orders/{order_id}/payments -> array of payment objects. Fields used: cf_payment_id, payment_status, payment_amount (number, rupees), payment_currency, is_captured. The rest is carried by the docs and ignored here. */
const payment = (over: Record<string, unknown> = {}) => ({
  cf_payment_id: 5001,
  order_id: 'wb_example',
  entity: 'payment',
  payment_currency: 'INR',
  payment_amount: 123.45,
  payment_status: 'SUCCESS',
  payment_group: 'upi',
  payment_message: 'Transaction successful',
  payment_time: '2026-10-22T10:00:00+05:30',
  is_captured: true,
  bank_reference: '1234567890',
  ...over,
});
/** DOCS: GET /orders/{order_id}/refunds -> array. Fields used: cf_refund_id, refund_id, cf_payment_id, refund_amount (rupees), refund_currency, refund_status (SUCCESS | PENDING | CANCELLED | ONHOLD). */
const refund = (over: Record<string, unknown> = {}) => ({
  cf_refund_id: 8001,
  refund_id: 'rf_example_1',
  cf_payment_id: 5001,
  order_id: 'wb_example',
  entity: 'refund',
  refund_amount: 50,
  refund_currency: 'INR',
  refund_status: 'SUCCESS',
  refund_type: 'MERCHANT_INITIATED',
  refund_note: 'fictional refund',
  ...over,
});
const res = (body: unknown, status = 200) => ({ status, headers: {}, text: JSON.stringify(body), url: '' }) as never;
const refused = (r: { kind: string }) => (r as { kind: 'refused'; code: string }).code;

describe('[integrations] cashfree response shapes (PAY-GAP-7 smoke)', () => {
  test('DOCS payment list: SUCCESS payment becomes one id + paise; other statuses are ignored', () => {
    const r = parseOrderPayments(res([payment({ cf_payment_id: 5002, payment_status: 'FAILED' }), payment()]), 12_345);
    expect(r).toEqual({ kind: 'ok', value: [{ id: '5001', amountMinor: 12_345 }] });
  });

  test('the id may be a number or a string; a string amount in rupees is read exactly', () => {
    expect(parseOrderPayments(res([payment({ cf_payment_id: '5001', payment_amount: '123.45' })]), 12_345)).toEqual({ kind: 'ok', value: [{ id: '5001', amountMinor: 12_345 }] });
  });

  test('an uncaptured SUCCESS payment (is_captured false) does not count', () => {
    expect(parseOrderPayments(res([payment({ is_captured: false })]), 12_345)).toEqual({ kind: 'ok', value: [] });
  });

  test('a list that does not add up to the order, or has no SUCCESS item, is not postable (empty), not an error', () => {
    expect(parseOrderPayments(res([payment({ payment_amount: 100 })]), 12_345)).toEqual({ kind: 'ok', value: [] });
    expect(parseOrderPayments(res([payment({ payment_status: 'USER_DROPPED' })]), 12_345)).toEqual({ kind: 'ok', value: [] });
    expect(parseOrderPayments(res([payment(), payment({ cf_payment_id: 5003 })]), 12_345)).toEqual({ kind: 'ok', value: [] }); // a second SUCCESS: sum exceeds the order
  });

  test.each([
    ['an object instead of a list (wrapped answer)', { data: [payment()] }],
    ['null', null],
    ['an item that is not an object', [123]],
    ['a SUCCESS item without an id', [payment({ cf_payment_id: undefined })]],
    ['an unusable id', [payment({ cf_payment_id: 'a b!' })]],
    ['an amount in a non-rupee form', [payment({ payment_amount: 'abc' })]],
    ['an amount with float noise', [payment({ payment_amount: 0.1 + 0.2 })]],
    ['an item without a status', [payment({ payment_status: undefined })]],
    ['one id listed twice with two amounts', [payment(), payment({ payment_amount: 1 })]],
  ])('drift: %s fails closed with cashfree_shape_drift', (_n, body) => {
    expect(refused(parseOrderPayments(res(body), 12_345))).toBe('cashfree_shape_drift');
  });

  test('drift: unreadable text is a drift too', () => {
    expect(refused(parseOrderPayments({ status: 200, headers: {}, text: '<html>', url: '' } as never, 12_345))).toBe('cashfree_shape_drift');
  });

  test('DOCS refund list: SUCCESS / PENDING / ONHOLD / CANCELLED map to processed / pending / pending / failed, amounts in paise', () => {
    const r = parseOrderRefunds(res([refund(), refund({ cf_refund_id: 8002, refund_id: 'rf_2', refund_status: 'PENDING', refund_amount: 10.5 }), refund({ cf_refund_id: 8003, refund_id: 'rf_3', refund_status: 'ONHOLD' }), refund({ cf_refund_id: 8004, refund_id: 'rf_4', refund_status: 'CANCELLED' })]));
    expect(r).toEqual({
      kind: 'ok',
      value: [
        { id: '8001', merchantRefundId: 'rf_example_1', paymentId: '5001', amountMinor: 5000, status: 'processed' },
        { id: '8002', merchantRefundId: 'rf_2', paymentId: '5001', amountMinor: 1050, status: 'pending' },
        { id: '8003', merchantRefundId: 'rf_3', paymentId: '5001', amountMinor: 5000, status: 'pending' },
        { id: '8004', merchantRefundId: 'rf_4', paymentId: '5001', amountMinor: 5000, status: 'failed' },
      ],
    });
  });

  test.each([
    ['not a list', { refunds: [] }],
    ['no refund id', [refund({ cf_refund_id: undefined })]],
    ['no payment id', [refund({ cf_payment_id: undefined })]],
    ['a bad amount', [refund({ refund_amount: -5 })]],
    ['an unknown status', [refund({ refund_status: 'WEIRD' })]],
  ])('refund drift: %s fails closed', (_n, body) => {
    expect(refused(parseOrderRefunds(res(body)))).toBe('cashfree_shape_drift');
  });

  test('DOCS webhooks: the payment event maps to the ids and amounts this platform keys on', () => {
    // DOCS: { type: 'PAYMENT_SUCCESS_WEBHOOK', data: { order: {order_id, order_amount, order_currency}, payment: {cf_payment_id, payment_status, payment_amount, payment_currency} } }
    // OURS (unverified, A11): data.terminal_details.cf_terminal_id
    const paid = cashfreeMapEvent({ type: 'PAYMENT_SUCCESS_WEBHOOK', data: { order: { order_id: `wb_${'a1'.repeat(16)}`, order_amount: 123.45, order_currency: 'INR' }, payment: payment(), terminal_details: { cf_terminal_id: 'cft1' } } });
    expect(paid).toMatchObject({ status: 'paid', paidMinor: 12_345, orderMinor: 12_345 });
    // PAY-GAP-7 (4): the same event in another currency is recorded, never applied
    const usd = cashfreeMapEvent({ type: 'PAYMENT_SUCCESS_WEBHOOK', data: { order: { order_id: `wb_${'a1'.repeat(16)}`, order_amount: 123.45, order_currency: 'USD' }, payment: payment({ payment_currency: 'USD' }), terminal_details: { cf_terminal_id: 'cft1' } } });
    expect(usd).toMatchObject({ status: null, outcome: 'recorded' });
  });

  test('DOCS refund webhook: REFUND_STATUS_WEBHOOK names the refund and the payment, and never sets a request status', () => {
    // DOCS: { type: 'REFUND_STATUS_WEBHOOK', data: { refund: { cf_refund_id, refund_id, cf_payment_id, order_id, refund_amount, refund_currency, refund_status } } }
    const m = cashfreeMapEvent({ type: 'REFUND_STATUS_WEBHOOK', data: { refund: refund({ order_id: `wb_${'a1'.repeat(16)}` }) } });
    expect(m).toMatchObject({ status: null, refund: { providerRefundId: '8001', paymentId: '5001' } });
  });
});
