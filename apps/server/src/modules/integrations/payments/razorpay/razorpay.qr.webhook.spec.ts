import { newQrReference } from './razorpay.qr';
import { razorpayEventKey, razorpayMapEvent } from './razorpay.webhook';

const REF = newQrReference();
const body = (event: string, qr: Record<string, unknown>, pay?: Record<string, unknown>) => ({ event, payload: { qr_code: { entity: { id: 'qr_x1', notes: { wb_ref: REF }, payment_amount: 25000, ...qr } }, ...(pay ? { payment: { entity: pay } } : {}) } });
const raw = (b: unknown) => ({ rawBody: Buffer.from(JSON.stringify(b)), headers: {} });

describe('[integrations] razorpay qr webhook', () => {
  test('[integrations] credited names the QR by our reference and id, and asks for paid when the amount is in', () => {
    const m = razorpayMapEvent(body('qr_code.credited', { status: 'closed', close_reason: 'paid', payments_amount_received: 25000 }, { id: 'pay_1', status: 'captured' }));
    expect(m).toMatchObject({ providerReference: REF, providerId: 'qr_x1', status: 'paid', paidMinor: 25000 });
    expect(m.payload).toMatchObject({ qrId: 'qr_x1', paymentId: 'pay_1' });
  });

  test('[integrations] credited with less than the amount is partially paid; with nothing to show it is only recorded', () => {
    expect(razorpayMapEvent(body('qr_code.credited', { status: 'active', payments_amount_received: 100 }, { id: 'pay_1' }))).toMatchObject({ status: 'partially_paid', paidMinor: 100 });
    expect(razorpayMapEvent(body('qr_code.credited', { status: 'active' }))).toMatchObject({ status: null });
  });

  test('[integrations] closed moves the request only for a close we can name', () => {
    expect(razorpayMapEvent(body('qr_code.closed', { status: 'closed', close_reason: 'on_demand_expired' })).status).toBe('expired');
    expect(razorpayMapEvent(body('qr_code.closed', { status: 'closed', close_reason: 'on_demand' })).status).toBe('cancelled');
    expect(razorpayMapEvent(body('qr_code.closed', { status: 'closed', close_reason: 'something_new' })).status).toBeNull();
  });

  test('[integrations] created, unknown events and a foreign reference are recorded, never applied', () => {
    expect(razorpayMapEvent(body('qr_code.created', { status: 'active' }))).toMatchObject({ status: null, providerReference: REF });
    expect(razorpayMapEvent(body('qr_code.mystery', {}))).toMatchObject({ status: null });
    expect(razorpayMapEvent(body('qr_code.credited', { notes: { wb_ref: 'wb_' + 'a'.repeat(32) }, payments_amount_received: 100 }, { id: 'pay_1' })).providerReference).toBeNull();
    expect(razorpayMapEvent({ event: 'qr_code.credited', payload: {} })).toMatchObject({ status: null });
  });

  test('[integrations] the event key is the QR plus the payment, so two payments are two events and a redelivery is one', () => {
    const k = (b: unknown) => razorpayEventKey(raw(b), b);
    const a = body('qr_code.credited', { status: 'closed', payments_amount_received: 25000 }, { id: 'pay_1' });
    expect(k(a)).toBe(k(JSON.parse(JSON.stringify(a))));
    expect(k(a)).not.toBe(k(body('qr_code.credited', { status: 'closed', payments_amount_received: 25000 }, { id: 'pay_2' })));
    expect(k(a)).not.toBe(k(body('qr_code.closed', { status: 'closed', payments_amount_received: 25000 }, { id: 'pay_1' })));
  });
});
