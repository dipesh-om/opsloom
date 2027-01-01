import { CashfreeOperations } from './cashfree.operations';
import { parseLookup } from '../reconcile.logic';
import { PaymentLedger } from '../payment-ledger';

// PAY-GAP-2: `fetch_order` carries the order's captured payments (from `GET /orders/{id}/payments`, assumption A-PG2-1) so the
// ledger can post a Cashfree capture. Nothing here touches a network: the transport is a function of the path.

const REF = `wb_${'a1'.repeat(16)}`;
const AMOUNT = 12_345;
const res = (status: number, body: unknown) => ({ status, text: JSON.stringify(body) }) as never;
const order = (status: string) => res(200, { order_id: REF, cf_order_id: 99, order_status: status, order_amount: 123.45 });
const success = (id: unknown, amount: unknown, status = 'SUCCESS') => ({ cf_payment_id: id, payment_status: status, payment_amount: amount, payment_currency: 'INR' });

const fetchOrder = new CashfreeOperations({} as never, {} as never, {} as never, {} as never).operations().find((o) => o.key === 'fetch_order')!;

/** Runs the operation's perform + finish against a transport that answers by path; returns the output and the paths asked. */
async function run(answers: { order: unknown; payments?: unknown; refunds?: unknown }, over: { ledger?: boolean; context?: string; refunds?: boolean } = {}) {
  const paths: string[] = [];
  const http = {
    send: async (req: { path: string }) => {
      paths.push(req.path);
      if (req.path.endsWith('/refunds')) {
        if (answers.refunds === undefined) throw new Error('refunds were not expected');
        if (answers.refunds instanceof Error) throw answers.refunds;
        return answers.refunds;
      }
      if (req.path.endsWith('/payments')) {
        if (answers.payments === undefined) throw new Error('payments were not expected');
        if (answers.payments instanceof Error) throw answers.payments;
        return answers.payments;
      }
      return answers.order;
    },
  };
  const st = { providerReference: REF, amountMinor: AMOUNT, customer: {}, ledger: over.ledger ?? true, refunds: over.refunds ?? false };
  const out = await fetchOrder.perform(st, http as never);
  const r = await fetchOrder.finish(null as never, { context: over.context ?? 'pre_call' } as never, st, out);
  return { paths, r: r as { ok: boolean; output: Record<string, unknown>; error?: string; responseClass?: string; status?: number; retryInSeconds?: number } };
}

describe('[integrations] cashfree fetch_order payments (PAY-GAP-2)', () => {
  test('a PAID order carries its SUCCESS payment, with the id and the amount in paise', async () => {
    const { paths, r } = await run({ order: order('PAID'), payments: res(200, [success(5002, 123.45, 'FAILED'), success(5001, 123.45)]) });
    expect(paths).toEqual([`/orders/${REF}`, `/orders/${REF}/payments`]);
    expect(r.output).toMatchObject({ found: true, status: 'paid', amountPaidMinor: AMOUNT, payments: [{ id: '5001', amountMinor: AMOUNT }] });
  });

  test.each([
    ['it lists no SUCCESS payment', res(200, [success(5001, 123.45, 'FAILED')])],
    ['the SUCCESS amounts do not add up to the order amount', res(200, [success(5001, 100)])],
  ])('%s: the order is paid but the payments list is empty, so nothing is postable', async (_n, payments) => {
    const { r } = await run({ order: order('PAID'), payments });
    expect(r.output).toMatchObject({ found: true, status: 'paid', amountPaidMinor: AMOUNT, payments: [] });
  });

  // PAY-GAP-7 (3): a transient refusal of the payments call is a retryable refusal (the repo's integrations retry mechanism), never "no payments"
  test.each([[429], [500], [502], [503], [504]])('HTTP %i on the payments call: the lookup is a retryable refusal carrying the status', async (status) => {
    const { r } = await run({ order: order('PAID'), payments: res(status, { message: 'slow down' }) });
    expect(r).toMatchObject({ ok: false, responseClass: 'retryable', status });
  });

  test('a rejected transport on the payments call is retryable too', async () => {
    const { r } = await run({ order: order('PAID'), payments: new Error('socket hang up') });
    expect(r).toMatchObject({ ok: false, responseClass: 'retryable' });
  });

  test('in a job context the transient refusal asks the job runner to retry', async () => {
    const { r } = await run({ order: order('PAID'), payments: res(503, {}) }, { context: 'post_action' });
    expect(r).toEqual({ retryInSeconds: 1 });
  });

  test.each([[400], [401], [403], [404], [422]])('another 4xx (%i) on the payments call stays a hard (permanent) failure', async (status) => {
    const { r } = await run({ order: order('PAID'), payments: res(status, { message: 'no' }) });
    expect(r).toMatchObject({ ok: false, responseClass: 'permanent', status });
  });

  test('a connector without ledger accounts asks for no payments, so a flaky payments endpoint cannot block its lookup', async () => {
    const { paths, r } = await run({ order: order('PAID') }, { ledger: false });
    expect(paths).toEqual([`/orders/${REF}`]);
    expect(r).toMatchObject({ ok: true, output: { found: true, status: 'paid', amountPaidMinor: AMOUNT } });
  });

  // PAY-GAP-7 (4): INR only, refused before anything can be posted, with a code
  test.each([
    ['a SUCCESS payment in USD', { order: order('PAID'), payments: res(200, [{ ...success(5001, 123.45), payment_currency: 'USD' }]) }],
    ['a SUCCESS payment with no currency', { order: order('PAID'), payments: res(200, [{ cf_payment_id: 5001, payment_status: 'SUCCESS', payment_amount: 123.45 }]) }],
    ['an order in USD', { order: res(200, { order_id: REF, cf_order_id: 99, order_status: 'PAID', order_amount: 123.45, order_currency: 'USD' }), payments: res(200, [success(5001, 123.45)]) }],
  ])('%s: the lookup is refused with unsupported_currency (permanent), no payments to post', async (_n, answers) => {
    const { r } = await run(answers);
    expect(r).toMatchObject({ ok: false, responseClass: 'permanent', error: expect.stringMatching(/^unsupported_currency:/) });
    expect(r.output).toBeNull();
  });

  test('an INR order and INR payment is the supported case', async () => {
    const { r } = await run({ order: res(200, { order_id: REF, cf_order_id: 99, order_status: 'PAID', order_amount: 123.45, order_currency: 'INR' }), payments: res(200, [success(5001, 123.45)]) });
    expect(r).toMatchObject({ ok: true, output: { payments: [{ id: '5001', amountMinor: AMOUNT }] } });
  });

  // PAY-GAP-7 (1): a 2xx answer that is not the documented shape is a refusal with a code, not an empty list
  test.each([
    ['a payment id is not usable', res(200, [success('a b!', 123.45)])],
    ['the answer is not a list', res(200, { message: 'x' })],
    ['an amount is not a rupee amount', res(200, [success(5001, 'abc')])],
  ])('shape drift (%s): the lookup is refused with cashfree_shape_drift, permanent, nothing to post', async (_n, payments) => {
    const { r } = await run({ order: order('PAID'), payments });
    expect(r).toMatchObject({ ok: false, responseClass: 'permanent', error: expect.stringMatching(/^cashfree_shape_drift:/) });
  });

  test('an order that is not paid asks for no payments and lists none', async () => {
    for (const status of ['ACTIVE', 'EXPIRED', 'TERMINATED']) {
      const { paths, r } = await run({ order: order(status) });
      expect(paths).toEqual([`/orders/${REF}`]);
      expect(r.output.payments ?? []).toEqual([]);
    }
  });

  test('the lookup of a PAID order posts exactly one ledger entry through postCaptures; payments that do not add up post none and refuse', async () => {
    const posted: { idempotencyKey: string }[] = [];
    const ledger = new PaymentLedger({ post: async (_tx: unknown, _c: unknown, e: { idempotencyKey: string }) => (posted.push(e), { replayed: false }) } as never);
    const tx = { selectFrom: () => ({ select: () => ({ where: function w(): unknown { return { where: w, executeTakeFirst: async () => undefined }; } }) }) } as never;
    const cfg = { clearingAccount: 'a', revenueAccount: 'b', bucket: 'c' };
    const post = async (answers: Parameters<typeof run>[0]) => {
      const l = parseLookup({ ok: true, output: (await run(answers)).r.output });
      if (l.kind !== 'found') throw new Error('not found');
      return ledger.postCaptures(tx, { ws: 'w', connectorId: 'c1', provider: 'cashfree', requestId: 'r1', cfg, payments: l.payments, paidMinor: l.paidMinor });
    };
    await expect(post({ order: order('PAID'), payments: res(200, [success(5001, 123.45)]) })).resolves.toBe(1);
    expect(posted.map((e) => e.idempotencyKey)).toEqual(['pay:c1:5001']);
    await expect(post({ order: order('PAID'), payments: res(200, [success(5001, 100)]) })).rejects.toThrow(/do not add up/);
    expect(posted).toHaveLength(1);
  });

  // PAY-GAP-7 (2): `refunds: true` asks the order's refunds INSTEAD of its payments
  describe('refunds mode', () => {
    const rf = (over: Record<string, unknown> = {}) => ({ cf_refund_id: 8001, refund_id: 'rf1', cf_payment_id: 5001, refund_amount: 50, refund_currency: 'INR', refund_status: 'SUCCESS', ...over });

    test('lists the order refunds (paise, normalized status) and never asks for payments', async () => {
      const { paths, r } = await run({ order: order('PAID'), refunds: res(200, [rf(), rf({ cf_refund_id: 8002, refund_status: 'PENDING', refund_amount: 10.5 })]) }, { refunds: true });
      expect(paths).toEqual([`/orders/${REF}`, `/orders/${REF}/refunds`]);
      expect(r.output).toMatchObject({ found: true, refunds: [{ id: '8001', paymentId: '5001', amountMinor: 5000, status: 'processed' }, { id: '8002', amountMinor: 1050, status: 'pending' }] });
    });

    test.each([['ACTIVE'], ['EXPIRED'], ['TERMINATED']])('the refunds are listed whatever the order status (%s)', async (orderStatus) => {
      const { paths, r } = await run({ order: order(orderStatus), refunds: res(200, [rf()]) }, { refunds: true });
      expect(paths).toEqual([`/orders/${REF}`, `/orders/${REF}/refunds`]);
      expect(r.output).toMatchObject({ found: true, refunds: [{ id: '8001' }] });
    });

    test.each([[429], [500], [503]])('HTTP %i is a retryable refusal', async (status) => {
      const { r } = await run({ order: order('PAID'), refunds: res(status, {}) }, { refunds: true });
      expect(r).toMatchObject({ ok: false, responseClass: 'retryable', status });
    });

    test('a rejected transport is retryable', async () => {
      const { r } = await run({ order: order('PAID'), refunds: new Error('reset') }, { refunds: true });
      expect(r).toMatchObject({ ok: false, responseClass: 'retryable' });
    });

    test('another 4xx is permanent', async () => {
      const { r } = await run({ order: order('PAID'), refunds: res(404, {}) }, { refunds: true });
      expect(r).toMatchObject({ ok: false, responseClass: 'permanent', status: 404 });
    });

    test.each([
      ['a drifted list', res(200, { refunds: [] }), 'cashfree_shape_drift'],
      ['a USD refund', res(200, [rf({ refund_currency: 'USD' })]), 'unsupported_currency'],
    ])('%s is refused with its code', async (_n, refunds, code) => {
      const { r } = await run({ order: order('PAID'), refunds }, { refunds: true });
      expect(r).toMatchObject({ ok: false, responseClass: 'permanent' });
      expect(r.error).toContain(code);
    });
  });
});
