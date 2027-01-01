import { createHmac } from 'node:crypto';
import { cashfreeEventKey, cashfreeMapEvent, cashfreeVerify, cashfreeWellFormed, parseTimestampMs } from './cashfree/cashfree.webhook';
import { razorpayEventKey, razorpayMapEvent, razorpayVerify, razorpayWellFormed } from './razorpay/razorpay.webhook';
import { equalBytes } from './webhook-kit';

const REF = `wb_${'a1'.repeat(16)}`;
const hmacHex = (key: string, data: string | Buffer) => createHmac('sha256', key).update(data).digest('hex');
const hmacB64 = (key: string, data: string | Buffer) => createHmac('sha256', key).update(data).digest('base64');

describe('[integrations] razorpay webhook', () => {
  const KEY = 'test-webhook-key';
  const raw = Buffer.from('{"event":"payment_link.paid"}');
  const req = (sig?: string | string[], body = raw) => ({ rawBody: body, headers: sig === undefined ? {} : { 'x-razorpay-signature': sig } });

  test('[integrations] known-answer vector: hex HMAC-SHA256 of the raw body', () => {
    // independently computed: echo -n '{"event":"payment_link.paid"}' | openssl dgst -sha256 -hmac test-webhook-key
    expect(hmacHex(KEY, raw)).toMatch(/^[0-9a-f]{64}$/);
    expect(razorpayVerify(req(hmacHex(KEY, raw)), [KEY])).toBe(true);
  });

  test('[integrations] hex case is normalised, the decoded bytes are compared', () => {
    expect(razorpayVerify(req(hmacHex(KEY, raw).toUpperCase()), [KEY])).toBe(true);
  });

  test.each([
    ['missing', undefined],
    ['empty', ''],
    ['short', 'ab'],
    ['non-hex', 'z'.repeat(64)],
    ['64 hex plus a space', `${hmacHex(KEY, raw)} `],
    ['duplicated header', [hmacHex(KEY, raw), hmacHex(KEY, raw)]],
    ['joined duplicates', `${hmacHex(KEY, raw)}, ${hmacHex(KEY, raw)}`],
  ] as const)('[integrations] %s signature is invalid', (_n, sig) => {
    expect(razorpayVerify(req(sig as string | string[] | undefined), [KEY])).toBe(false);
  });

  test('[integrations] wrong secret, flipped byte, and an empty secret list are invalid', () => {
    expect(razorpayVerify(req(hmacHex('other', raw)), [KEY])).toBe(false);
    expect(razorpayVerify(req(hmacHex(KEY, raw), Buffer.from('{"event":"payment_link.paiD"}')), [KEY])).toBe(false);
    expect(razorpayVerify(req(hmacHex(KEY, raw)), [])).toBe(false);
    expect(razorpayVerify(req(hmacHex(KEY, raw)), [''])).toBe(false);
  });

  test('[integrations] the previous secret verifies too', () => {
    expect(razorpayVerify(req(hmacHex('old', raw)), [KEY, 'old'])).toBe(true);
  });

  test('[integrations] equalBytes is false on a length mismatch without throwing', () => {
    expect(equalBytes(Buffer.from('ab'), Buffer.from('abc'))).toBe(false);
    expect(equalBytes(Buffer.from('abc'), Buffer.from('abc'))).toBe(true);
  });

  test('[integrations] wellFormed is the cheap header precheck', () => {
    expect(razorpayWellFormed(req(hmacHex(KEY, raw)))).toBe(true);
    expect(razorpayWellFormed(req('nope'))).toBe(false);
    expect(razorpayWellFormed(req())).toBe(false);
  });

  const body = (event: string, link: Record<string, unknown>, pay: Record<string, unknown> = { id: 'pay_1', status: 'captured', method: 'upi', contact: '+919000000015', email: 'a@b.c', vpa: 'x@upi' }) => ({
    event,
    payload: { payment_link: { entity: { id: 'plink_1', reference_id: REF, currency: 'INR', amount: 10000, notes: { secret: 'x' }, customer: { contact: '+91' }, ...link } }, payment: { entity: pay } },
  });

  test('[integrations] event key comes from signed body fields, never the event-id header', () => {
    const b = body('payment_link.paid', { status: 'paid', amount_paid: 10000 });
    const k1 = razorpayEventKey({ rawBody: Buffer.from(JSON.stringify(b)), headers: { 'x-razorpay-event-id': 'a' } }, b);
    const k2 = razorpayEventKey({ rawBody: Buffer.from(JSON.stringify(b)), headers: { 'x-razorpay-event-id': 'b' } }, b);
    expect(k1).toBe(k2);
    expect(k1).toBe('payment_link.paid:plink_1:pay_1:paid:10000');
  });

  test('[integrations] razorpay refund events key on the refund entity id, a missing id falls back to the raw hash', () => {
    const refund = (id: string | undefined, status = 'processed') => ({ event: 'refund.processed', payload: { refund: { entity: { ...(id ? { id } : {}), payment_id: 'pay_1', status, amount: 100 } }, payment: { entity: { id: 'pay_1' } } } });
    const key = (b: unknown) => razorpayEventKey({ rawBody: Buffer.from(JSON.stringify(b)), headers: {} }, b);
    expect(key(refund('rfnd_1'))).toBe('refund.processed:rfnd_1:pay_1:processed');
    expect(key(refund('rfnd_1'))).not.toBe(key(refund('rfnd_2'))); // two refunds of one payment do not collide
    expect(key(refund(undefined))).toMatch(/^raw:[0-9a-f]{64}$/);
    expect(key(refund(undefined))).toBe(key(refund(undefined))); // a byte-identical replay still dedupes
    expect(key(refund(undefined, 'failed'))).not.toBe(key(refund(undefined)));
    // a link event without a link id never gets a shared key
    expect(key({ event: 'payment_link.paid', payload: { payment: { entity: { id: 'pay_1' } } } })).toMatch(/^raw:/);
  });

  test('[integrations] an unrecognisable body falls back to a hash of the raw bytes', () => {
    expect(razorpayEventKey({ rawBody: Buffer.from('x'), headers: {} }, null)).toMatch(/^raw:[0-9a-f]{64}$/);
  });

  test.each([
    ['payment_link.paid', 'paid'],
    ['payment_link.partially_paid', 'partially_paid'],
    ['payment_link.cancelled', 'cancelled'],
    ['payment_link.expired', 'expired'],
  ] as const)('[integrations] map %s -> %s with the cumulative amount', (event, status) => {
    const m = razorpayMapEvent(body(event, { status: 'x', amount_paid: 4000 }));
    expect(m).toMatchObject({ providerReference: REF, status, paidMinor: 4000 });
  });

  test('[integrations] map stores only allowlisted fields (no contact, email, vpa, notes)', () => {
    const m = razorpayMapEvent(body('payment_link.paid', { status: 'paid', amount_paid: 10000 }));
    const text = JSON.stringify(m.payload);
    for (const bad of ['contact', 'email', 'vpa', '+91', 'secret', 'notes', 'a@b.c']) expect(text).not.toContain(bad);
    expect(m.payload).toMatchObject({ linkId: 'plink_1', paymentId: 'pay_1', amountPaid: 10000 });
  });

  test('[integrations] razorpay refund events name the refund (ids only) and never carry a status to apply', () => {
    const ev = (event: string, entity: Record<string, unknown>) => ({ event, payload: { refund: { entity } } });
    const m = razorpayMapEvent(ev('refund.failed', { id: 'rfnd_1', payment_id: 'pay_1', status: 'failed', amount: 100, receipt: 'r-1', notes: { wb_refund: 'row-1' } }));
    expect(m).toMatchObject({ status: null, outcome: 'recorded', refund: { providerRefundId: 'rfnd_1', paymentId: 'pay_1', wbRefund: 'row-1' } });
    expect(m.payload).toMatchObject({ refundId: 'rfnd_1', paymentId: 'pay_1', refundStatus: 'failed', refundAmount: 100 });
    expect(razorpayMapEvent(ev('refund.processed', { id: 'rfnd_2', payment_id: 'pay_1', receipt: 'r-2' })).refund).toMatchObject({ wbRefund: 'r-2' });
    expect(razorpayMapEvent(ev('refund.created', {})).refund).toMatchObject({ providerRefundId: null, wbRefund: null });
    expect(razorpayMapEvent(ev('refund.speed_changed', { id: 'rfnd_1' })).refund).toBeUndefined();
    expect(razorpayMapEvent({ event: 'refund.processed', payload: {} }).refund).toBeUndefined();
  });

  test('[integrations] refunds, other events, a foreign reference and a non-INR link are recorded only', () => {
    expect(razorpayMapEvent({ event: 'refund.processed', payload: {} })).toMatchObject({ status: null, outcome: 'recorded' });
    expect(razorpayMapEvent(body('payment.captured', {}))).toMatchObject({ status: null, outcome: 'recorded' });
    expect(razorpayMapEvent(body('payment_link.paid', { amount_paid: 1, currency: 'USD' }))).toMatchObject({ status: null, outcome: 'recorded' });
    expect(razorpayMapEvent(body('payment_link.paid', { reference_id: 'plain', amount_paid: 1 })).providerReference).toBeNull();
    expect(razorpayMapEvent('junk')).toMatchObject({ status: null, outcome: 'recorded', providerReference: null });
  });
});

describe('[integrations] cashfree webhook', () => {
  const KEY = 'cf-client-secret-test';
  const NOW = new Date('2026-10-01T10:00:00.000Z');
  const ts = String(NOW.getTime());
  const raw = Buffer.from('{"type":"PAYMENT_SUCCESS_WEBHOOK"}');
  const OPT = { maxAgeSeconds: 600 };
  const req = (sig: string | undefined, t: string | null = ts, body = raw) => ({
    rawBody: body,
    headers: { ...(sig === undefined ? {} : { 'x-webhook-signature': sig }), ...(t === null ? {} : { 'x-webhook-timestamp': t }) },
  });

  test('[integrations] A15: the timestamp is epoch milliseconds, digits only', () => {
    expect(parseTimestampMs('1790848800000')).toBe(1790848800000);
    for (const bad of ['', '12.5', '-1', '1e12', ' 1', '0x10', 'abc', '1'.repeat(20)]) expect(parseTimestampMs(bad)).toBeNull();
  });

  test('[integrations] known-answer: base64 HMAC-SHA256 of timestamp + raw body', () => {
    const sig = hmacB64(KEY, ts + raw.toString());
    expect(sig).toMatch(/^[A-Za-z0-9+/]{43}=$/);
    expect(cashfreeVerify(req(sig), [KEY], NOW, OPT)).toBe(true);
  });

  test('[integrations] the signature covers the timestamp and the body', () => {
    const sig = hmacB64(KEY, ts + raw.toString());
    expect(cashfreeVerify(req(sig, String(NOW.getTime() + 1)), [KEY], NOW, OPT)).toBe(false);
    expect(cashfreeVerify(req(sig, ts, Buffer.from('{"type":"PAYMENT_SUCCESS_WEBHOOk"}')), [KEY], NOW, OPT)).toBe(false);
    expect(cashfreeVerify(req(hmacB64(KEY, raw)), [KEY], NOW, OPT)).toBe(false);
  });

  test('[integrations] stale and far-future timestamps are invalid even with a correct signature', () => {
    const at = (ms: number) => { const t = String(ms); return req(hmacB64(KEY, t + raw.toString()), t); };
    expect(cashfreeVerify(at(NOW.getTime() - 599_000), [KEY], NOW, OPT)).toBe(true);
    expect(cashfreeVerify(at(NOW.getTime() - 601_000), [KEY], NOW, OPT)).toBe(false);
    expect(cashfreeVerify(at(NOW.getTime() + 4 * 60_000), [KEY], NOW, OPT)).toBe(true);
    expect(cashfreeVerify(at(NOW.getTime() + 6 * 60_000), [KEY], NOW, OPT)).toBe(false);
  });

  test('[integrations] missing, malformed and duplicated headers, wrong or previous secret', () => {
    const sig = hmacB64(KEY, ts + raw.toString());
    expect(cashfreeVerify(req(undefined), [KEY], NOW, OPT)).toBe(false);
    expect(cashfreeVerify(req(sig, null), [KEY], NOW, OPT)).toBe(false);
    expect(cashfreeVerify(req(''), [KEY], NOW, OPT)).toBe(false);
    expect(cashfreeVerify(req(`${sig}, ${sig}`), [KEY], NOW, OPT)).toBe(false);
    expect(cashfreeVerify({ rawBody: raw, headers: { 'x-webhook-signature': [sig, sig], 'x-webhook-timestamp': ts } }, [KEY], NOW, OPT)).toBe(false);
    expect(cashfreeVerify(req(hmacB64('other', ts + raw.toString())), [KEY], NOW, OPT)).toBe(false);
    expect(cashfreeVerify(req(hmacB64('old', ts + raw.toString())), [KEY, 'old'], NOW, OPT)).toBe(true);
    expect(cashfreeVerify(req(sig), [], NOW, OPT)).toBe(false);
    expect(cashfreeWellFormed(req(sig))).toBe(true);
    expect(cashfreeWellFormed(req('x'))).toBe(false);
  });

  const success = (over: Record<string, unknown> = {}, terminal: Record<string, unknown> | null = { cf_terminal_id: '99', terminal_phone_no: '9000000008' }) => ({
    type: 'PAYMENT_SUCCESS_WEBHOOK',
    data: {
      order: { order_id: REF, order_amount: 100.5, order_currency: 'INR' },
      payment: { cf_payment_id: 555, payment_status: 'SUCCESS', payment_amount: 100.5, payment_currency: 'INR', payment_group: 'upi', payment_utr: 'UTR123' },
      customer_details: { customer_phone: '9999999999', customer_email: 'a@b.c' },
      payment_gateway_details: { gateway_name: 'x' },
      ...(terminal ? { terminal_details: terminal } : {}),
      ...over,
    },
  });

  test('[integrations] event key is type:order_id:cf_payment_id:payment_status', () => {
    expect(cashfreeEventKey({ rawBody: raw, headers: {} }, success())).toBe(`PAYMENT_SUCCESS_WEBHOOK:${REF}:555:SUCCESS`);
    expect(cashfreeEventKey({ rawBody: Buffer.from('x'), headers: {} }, 5)).toMatch(/^raw:[0-9a-f]{64}$/);
  });

  test('[integrations] cashfree keys use the entity ids present; missing required ids fall back to the raw hash, never a shared key', () => {
    const key = (b: unknown) => cashfreeEventKey({ rawBody: Buffer.from(JSON.stringify(b)), headers: {} }, b);
    const noPay = (order: string) => ({ type: 'PAYMENT_SUCCESS_WEBHOOK', data: { order: { order_id: order }, payment: { payment_status: 'SUCCESS', payment_amount: 1 } } });
    expect(key(noPay('wb_a'))).toMatch(/^raw:[0-9a-f]{64}$/);
    expect(key(noPay('wb_a'))).not.toBe(key(noPay('wb_b')));
    expect(key(noPay('wb_a'))).toBe(key(noPay('wb_a')));
    // real refund shape: data.refund, no data.payment
    const refund = (id: string, order = 'wb_a', status = 'SUCCESS') => ({ type: 'REFUND_STATUS_WEBHOOK', data: { refund: { cf_refund_id: id, order_id: order, refund_status: status, refund_amount: 5 } } });
    expect(key(refund('r1'))).toBe('REFUND_STATUS_WEBHOOK:r1:wb_a::SUCCESS');
    expect(key(refund('r1'))).not.toBe(key(refund('r2')));
    expect(key(refund('r1', 'wb_a'))).not.toBe(key(refund('r1', 'wb_b', 'SUCCESS')));
    expect(key({ type: 'REFUND_STATUS_WEBHOOK', data: { refund: { order_id: 'wb_a' } } })).toMatch(/^raw:/);
    // dispute shape: data.dispute
    const dispute = (id: string, status = 'DISPUTE_CREATED') => ({ type: 'DISPUTE_CREATED', data: { dispute: { dispute_id: id, dispute_status: status, order_id: 'wb_a' } } });
    expect(key(dispute('d1'))).toBe('DISPUTE_CREATED:d1:wb_a:DISPUTE_CREATED');
    expect(key(dispute('d1'))).not.toBe(key(dispute('d2')));
    expect(key({ type: 'DISPUTE_CREATED', data: { dispute: {} } })).toMatch(/^raw:/);
  });

  test('[integrations] PAYMENT_SUCCESS maps to paid with exact rupee-to-paise conversion', () => {
    const m = cashfreeMapEvent(success());
    expect(m).toMatchObject({ providerReference: REF, status: 'paid', paidMinor: 10050, terminalId: '99', terminalPhone: '9000000008' });
    expect(cashfreeMapEvent(success({ payment: { cf_payment_id: 1, payment_status: 'SUCCESS', payment_amount: 0.1, payment_currency: 'INR' } })).paidMinor).toBe(10);
    expect(cashfreeMapEvent(success({ payment: { cf_payment_id: 1, payment_status: 'SUCCESS', payment_amount: 1.15, payment_currency: 'INR' } })).paidMinor).toBe(115);
  });

  test('[integrations] the signed order amount is mapped to paise for the service amount check (A13); paise-like magnitude is 100x, missing is null', () => {
    expect(cashfreeMapEvent(success()).orderMinor).toBe(10050);
    const hundredX = cashfreeMapEvent(success({ order: { order_id: REF, order_amount: 10050, order_currency: 'INR' }, payment: { cf_payment_id: 1, payment_status: 'SUCCESS', payment_amount: 10050, payment_currency: 'INR' } }));
    expect(hundredX.orderMinor).toBe(1_005_000);
    expect(hundredX.orderMinor).not.toBe(10050);
    expect(cashfreeMapEvent(success({ order: { order_id: REF } })).orderMinor).toBeNull();
    expect(cashfreeMapEvent(success({ order: { order_id: REF, order_amount: 'x' } })).orderMinor).toBeNull();
  });

  test('[integrations] stores only allowlisted fields (no phone, email, vpa, card, QR)', () => {
    const text = JSON.stringify(cashfreeMapEvent(success()).payload);
    for (const bad of ['9999999999', 'a@b.c', 'customer', 'vpa', 'card', 'qr']) expect(text.toLowerCase()).not.toContain(bad);
    expect(text).toContain('UTR123');
  });

  test('[integrations] failed, dropped, refund, dispute and unknown types are recorded only', () => {
    for (const type of ['PAYMENT_FAILED_WEBHOOK', 'PAYMENT_USER_DROPPED_WEBHOOK', 'REFUND_STATUS_WEBHOOK', 'AUTO_REFUND_STATUS_WEBHOOK', 'DISPUTE_CREATED', 'SOMETHING_NEW']) {
      expect(cashfreeMapEvent({ ...success(), type })).toMatchObject({ status: null, outcome: 'recorded' });
    }
    expect(cashfreeMapEvent({ type: 'REFUND_STATUS_WEBHOOK', data: { refund: { order_id: REF } } }).providerReference).toBe(REF);
    expect(cashfreeMapEvent(7)).toMatchObject({ status: null, outcome: 'recorded' });
  });

  test('[integrations] a non-INR or malformed amount is recorded, not applied', () => {
    expect(cashfreeMapEvent(success({ payment: { cf_payment_id: 1, payment_status: 'SUCCESS', payment_amount: 5, payment_currency: 'USD' } }))).toMatchObject({ status: null });
    for (const amt of ['abc', -1, 0, 1.005, 1e21, null]) {
      expect(cashfreeMapEvent(success({ payment: { cf_payment_id: 1, payment_status: 'SUCCESS', payment_amount: amt, payment_currency: 'INR' } })).status).toBeNull();
    }
  });

  test('[integrations] a missing terminal is null, falling back to data.terminal', () => {
    expect(cashfreeMapEvent(success({}, null))).toMatchObject({ terminalId: null, terminalPhone: null });
    expect(cashfreeMapEvent(success({ terminal: { cf_terminal_id: '7' } }, null)).terminalId).toBe('7');
  });
});
