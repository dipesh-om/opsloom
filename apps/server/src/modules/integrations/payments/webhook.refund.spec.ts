import { createHmac } from 'node:crypto';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely';
import { PlatformError } from '../../../common/errors';
import type { DB } from '../../../db/schema.generated';
import { PaymentWebhookService } from './webhook.service';

// PAY-GAP-7 (2): a Cashfree REFUND_STATUS_WEBHOOK of a connector that posts to the ledger is verified with the provider (`fetch_order`
// with `refunds: true`), and ITS refund (status, amount, payment), never the body, is what the ledger is asked to reverse. The service
// runs for real against a recording driver; the provider lookup, the ledger and the write-back are fakes that record what they were asked.

const SECRET = 'cf_secret_example';
const REF = `wb_${'a1'.repeat(16)}`;
const CFG = { clearingAccount: 'pg_clearing', revenueAccount: 'pg_revenue', bucket: 'settle' };
const REQUEST = { id: 'req1', status: 'paid', amount_minor: '12345', amount_paid_minor: '12345', allow_partial: false, terminal_id: 'tid', table_id: null, row_id: null, run_id: null };

function build(o: { config?: unknown; lookup: () => Promise<unknown>; ledger?: () => Promise<{ replayed: boolean }>; duplicateEvent?: boolean }) {
  const answer = (sql: string): Record<string, unknown>[] => {
    if (sql.includes('"workspaces"') || sql.includes('public.workspaces')) return [{ status: 'active' }];
    if (sql.includes('insert into "payment_events"')) return o.duplicateEvent ? [] : [{ id: '1' }];
    if (sql.includes('payment_connectors')) return [{ config: o.config ?? { ledger: CFG }, key: 'cf_key' }];
    if (sql.includes('payment_requests')) return [REQUEST];
    return [];
  };
  const events: { sql: string; parameters: readonly unknown[] }[] = [];
  const conn = {
    async executeQuery(q: { sql: string; parameters: readonly unknown[] }) {
      if (q.sql.includes('insert into "payment_events"')) events.push(q);
      return { rows: answer(q.sql), numAffectedRows: 1n };
    },
    // eslint-disable-next-line require-yield
    async *streamQuery(): AsyncGenerator<never> {
      throw new Error('no streams');
    },
  };
  const kysely = new Kysely<DB>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new (class extends DummyDriver { override async acquireConnection() { return conn as never; } })(),
      createIntrospector: (d) => new PostgresIntrospector(d),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
  const executed: { operation: string; inputs: unknown }[] = [];
  const refunded: Record<string, unknown>[] = [];
  const notices: string[] = [];
  const db = {
    withQueue: async () => ({ workspace_id: 'ws', provider: 'cashfree', environment: 'sandbox' }),
    withWorker: (_w: string, _r: string, fn: (tx: unknown) => unknown) => kysely.transaction().execute((tx) => fn(tx) as Promise<unknown>),
  };
  const svc = new PaymentWebhookService(
    db as never,
    { clientSecrets: async () => [SECRET] } as never,
    { failed: () => null } as never,
    { notify: async (_tx: unknown, _t: unknown, title: string) => void notices.push(title) } as never,
    { apply: async () => 'applied' } as never,
    {} as never,
    { execute: async (_c: unknown, call: { operation: string; inputs: unknown }) => (executed.push(call), o.lookup()) } as never,
    { PAYMENTS_WEBHOOK_MAX_AGE_SECONDS: 600 } as never,
    { refundCaptured: async (_tx: unknown, _c: unknown, p: Record<string, unknown>) => (refunded.push(p), (o.ledger ?? (async () => ({ replayed: false })))()) } as never,
  );
  return { svc, executed, refunded, notices, events };
}

/** DOCS shape of REFUND_STATUS_WEBHOOK: data.refund { cf_refund_id, cf_payment_id, refund_id, order_id, refund_amount, refund_currency, refund_status }. */
function delivery(over: Record<string, unknown> = {}) {
  const body = { type: 'REFUND_STATUS_WEBHOOK', event_time: '2026-10-22T10:05:00+05:30', data: { refund: { cf_refund_id: 8001, cf_payment_id: 5001, refund_id: 'rf_example_1', order_id: REF, refund_amount: 50, refund_currency: 'INR', refund_status: 'SUCCESS', ...over } } };
  const rawBody = Buffer.from(JSON.stringify(body));
  const ts = String(Date.now());
  const sig = createHmac('sha256', SECRET).update(ts, 'utf8').update(rawBody).digest('base64');
  return { connectorId: '0198f3a2-0000-7000-8000-000000000003', rawBody, headers: { 'x-webhook-signature': sig, 'x-webhook-timestamp': ts }, ip: '203.0.113.7', requestId: 'r1' };
}

const listed = (over: Record<string, unknown> = {}) => ({ ok: true, output: { found: true, status: 'paid', amountPaidMinor: 12_345, providerId: '99', refunds: [{ id: '8001', merchantRefundId: 'rf_example_1', paymentId: '5001', amountMinor: 5000, status: 'processed', ...over }] } });

describe('[integrations] cashfree refund webhook reverses the ledger (PAY-GAP-7)', () => {
  test('a SUCCESS refund asks the provider (fetch_order with refunds) and reverses ITS amount against the captured payment', async () => {
    const t = build({ lookup: async () => listed() });
    await expect(t.svc.receive(delivery())).resolves.toBe('applied');
    expect(t.executed).toEqual([{ operation: 'cf_key.fetch_order', inputs: { requestId: 'req1', refunds: true }, context: 'pre_call', requireReadOnly: true }].map(({ operation, inputs }) => ({ operation, inputs })).map((x) => expect.objectContaining(x)));
    expect(t.refunded).toEqual([{ connectorId: expect.any(String), provider: 'cashfree', requestId: 'req1', paymentId: '5001', refundId: '8001', amountMinor: 5000 }]);
  });

  test('the amount is the provider list\'s, not the body: a body that says 50 rupees but a list that says 20 reverses 2000 paise', async () => {
    const t = build({ lookup: async () => listed({ amountMinor: 2000 }) });
    await t.svc.receive(delivery({ refund_amount: 50 }));
    expect(t.refunded[0]).toMatchObject({ amountMinor: 2000 });
  });

  test.each([['pending', 'PENDING'], ['failed', 'CANCELLED']])('a %s refund is recorded and reverses nothing', async (status) => {
    const t = build({ lookup: async () => listed({ status }) });
    await expect(t.svc.receive(delivery({ refund_status: 'PENDING' }))).resolves.toBe('recorded');
    expect(t.refunded).toEqual([]);
  });

  test('a refund the provider does not list, while the body says PENDING, is recorded; nothing is reversed', async () => {
    const t = build({ lookup: async () => listed({ id: '9999' }) });
    await expect(t.svc.receive(delivery({ refund_status: 'PENDING' }))).resolves.toBe('recorded');
    expect(t.refunded).toEqual([]);
  });

  // review MED 1: the event key carries the body status, so storing a SUCCESS event the list is not ready for would dedupe every redelivery
  test.each([
    ['still PENDING in the provider list', () => listed({ status: 'pending' })],
    ['absent from the provider list', () => listed({ id: '9999' })],
  ])('body SUCCESS but the refund is %s: the delivery is refused (retryable 503), nothing is stored or reversed', async (_n, lookup) => {
    const t = build({ lookup: async () => lookup() });
    await expect(t.svc.receive(delivery())).rejects.toMatchObject({ code: 'queue_backpressure' });
    expect(t.events).toEqual([]);
    expect(t.refunded).toEqual([]);
  });

  // review LOW 1: a permanent refusal does not heal by redelivery
  test.each([['cashfree_shape_drift: x'], ['unsupported_currency: x']])('a permanent lookup refusal (%s) stores ledger_failed and notifies instead of retrying for ever', async (error) => {
    const t = build({ lookup: async () => ({ ok: false, status: 200, output: null, error, responseClass: 'permanent' }) });
    await expect(t.svc.receive(delivery())).resolves.toBe('ledger_failed');
    expect(t.notices).toEqual(['Refund could not be posted to the ledger']);
    expect(t.refunded).toEqual([]);
  });

  test('a lookup that cannot answer refuses the delivery with a retryable 503 and stores nothing', async () => {
    const t = build({ lookup: async () => ({ ok: false, status: 503, output: null, error: 'x', responseClass: 'retryable' }) });
    await expect(t.svc.receive(delivery())).rejects.toMatchObject({ code: 'queue_backpressure' });
    expect(t.events).toEqual([]);
    const thrown = build({ lookup: async () => { throw new Error('down'); } });
    await expect(thrown.svc.receive(delivery())).rejects.toMatchObject({ code: 'queue_backpressure' });
  });

  test('the ledger refusing (over the capture, payment not posted) stores ledger_failed, notifies, and the event can be retried', async () => {
    const t = build({ lookup: async () => listed(), ledger: async () => { throw new PlatformError('invalid_config', 'The refund would exceed the amount the payment captured'); } });
    await expect(t.svc.receive(delivery())).resolves.toBe('ledger_failed');
    expect(t.notices).toEqual(['Refund could not be posted to the ledger']);
    expect(t.events.some((e) => e.parameters.some((x) => typeof x === 'string' && x.startsWith('ledger_failed:')))).toBe(true);
  });

  test('the payment is not in the ledger YET (its own webhook is pending): the delivery is refused with a retryable 503, no ledger_failed, no notice', async () => {
    const t = build({ lookup: async () => listed(), ledger: async () => { throw new PlatformError('queue_backpressure', 'The payment is not in the ledger yet', { retryAfterSeconds: 60 }); } });
    await expect(t.svc.receive(delivery())).rejects.toMatchObject({ code: 'queue_backpressure' });
    expect(t.notices).toEqual([]);
    expect(t.events.some((e) => e.parameters.some((x) => typeof x === 'string' && x.startsWith('ledger_failed:')))).toBe(false);
  });

  test('an order the provider no longer knows is a permanent refusal: ledger_failed + notice', async () => {
    const t = build({ lookup: async () => ({ ok: true, output: { found: false, status: null, amountPaidMinor: 0 } }) });
    await expect(t.svc.receive(delivery())).resolves.toBe('ledger_failed');
    expect(t.notices).toEqual(['Refund could not be posted to the ledger']);
  });

  test('a duplicate delivery (the event key is stored) reverses nothing', async () => {
    const t = build({ lookup: async () => listed(), duplicateEvent: true });
    await expect(t.svc.receive(delivery())).resolves.toBe('duplicate');
    expect(t.refunded).toEqual([]);
  });

  test('a connector without ledger accounts is unchanged: no lookup, the event is recorded', async () => {
    const t = build({ config: { keyId: 'k' }, lookup: async () => listed() });
    await expect(t.svc.receive(delivery())).resolves.toBe('recorded');
    expect(t.executed).toEqual([]);
    expect(t.refunded).toEqual([]);
  });
});
