import { RAZORPAY_OPERATION_KEYS } from '../providers';
import { SEEDED_OPERATIONS } from '../seeded-operations';
import { createBody, isDuplicateReference, mapLinkStatus, paidMinorOf, parseCreateInput, parseQrCreateInput, redactProviderText } from './razorpay.operations';

const env = { BUILDER_URL: 'https://builder.example.test' };
const input = (over: Record<string, unknown> = {}) => ({ reference: 'r1', amountMinor: 500, description: 'Booking', customer: { email: 'a@example.test' }, ...over });
const res = (status: number, body: unknown) => ({ status, text: JSON.stringify(body) }) as never;

describe('[integrations] razorpay operations', () => {
  test('[integrations] registered keys equal the seeded rows', () => {
    expect([...RAZORPAY_OPERATION_KEYS].sort()).toEqual(SEEDED_OPERATIONS.razorpay.map((o) => o.key).sort());
  });

  test('[integrations] maps provider statuses and sums paid paise', () => {
    for (const s of ['created', 'partially_paid', 'paid', 'expired', 'cancelled']) expect(mapLinkStatus(s)).toBe(s);
    expect(mapLinkStatus('weird')).toBeNull();
    expect(mapLinkStatus(undefined)).toBeNull();
    expect(paidMinorOf({ payments: [{ amount: 100, status: 'captured' }, { amount: 50, status: 'failed' }, { amount: 25 }] })).toBe(100);
    expect(paidMinorOf({ amount_paid: 300 })).toBe(300);
    expect(paidMinorOf({ amount_paid: -1 })).toBe(0);
    expect(paidMinorOf({ payments: null, amount_paid: 70 })).toBe(70);
  });

  test('[integrations] detects a duplicate reference by field, then by text', () => {
    expect(isDuplicateReference(res(400, { error: { field: 'reference_id', description: 'x' } }))).toBe(true);
    expect(isDuplicateReference(res(400, { error: { field: 'amount', description: 'already attempted' } }))).toBe(false);
    expect(isDuplicateReference(res(400, { error: { description: 'Payment link already attempted with this reference_id' } }))).toBe(true);
    expect(isDuplicateReference(res(500, { error: { field: 'reference_id' } }))).toBe(false);
    expect(isDuplicateReference({ status: 400, text: 'not json' } as never)).toBe(false);
  });

  test('[integrations] parses and bounds the create input', () => {
    const ok = parseCreateInput(input(), env, []);
    expect(ok.amountMinor).toBe(500);
    for (const over of [{ amountMinor: 99 }, { amountMinor: 1.5 }, { extra: 1 }, { expiresInMinutes: 14 }, { allowPartial: true }, { currency: 'USD' }]) {
      expect(() => parseCreateInput(input(over), env, [])).toThrow();
    }
  });

  test('[integrations] builds the provider body in paise with notify and partial flags', () => {
    const i = parseCreateInput(input({ allowPartial: true, minFirstPartialMinor: 100 }), env, []);
    const body = createBody(i, 'wb_' + 'a'.repeat(32), 1_800_000_000);
    expect(body).toMatchObject({ amount: 500, currency: 'INR', reference_id: 'wb_' + 'a'.repeat(32), expire_by: 1_800_000_000, accept_partial: true, first_min_partial_amount: 100, notify: { sms: false, email: true } });
  });

  test('[integrations] bounds the QR create input: no partial pay, notify or callback', () => {
    const ok = parseQrCreateInput(input(), env);
    expect(ok.input.amountMinor).toBe(500);
    expect(ok.name).toBe('Payment');
    expect(parseQrCreateInput(input({ name: 'Order 7' }), env).name).toBe('Order 7');
    for (const over of [{ allowPartial: true }, { notify: { sms: false, email: true } }, { callbackUrl: 'https://builder.example.test/x' }, { amountMinor: 99 }, { currency: 'USD' }, { description: 'x'.repeat(256) }, { name: 'x'.repeat(81) }]) {
      expect(() => parseQrCreateInput(input(over), env)).toThrow();
    }
  });

  test('[integrations] redacts customer data from provider text', () => {
    const out = redactProviderText('bad Zed Qwerty at zed@example.test or +91 90000 00014', { name: 'Zed Qwerty' });
    expect(out).not.toMatch(/Zed|zed@|90000/);
  });
});
