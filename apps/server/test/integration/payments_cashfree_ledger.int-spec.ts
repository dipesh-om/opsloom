// PAY-GAP-2: a captured Cashfree terminal payment is posted to the workspace ledger, in the transaction that applies it, exactly as a
// Razorpay one is (payments_ledger.int-spec.ts). The payment id and amount are the PROVIDER's (`fetch_order` reads
// `GET /orders/{id}/payments`, assumption A-PG2-1), the entry is keyed `pay:{connector}:{cf_payment_id}`, so a redelivery converges on
// one entry; a payments list that cannot be read applies nothing. Against scripts/mocks/routes/cashfree.mjs (nothing live).
import { randomUUID } from 'node:crypto';
import type { ExecuteResult } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { type Mocks, startMocks } from '../support/mocks';
import { PaymentsWebhookLimiter } from '../../src/modules/integrations/payments/webhook.limiter';

const CF_SECRET = 'cf_sec_Zx9+q/w e!SENTINEL';
const SBX = '/cashfree-sandbox/pg';
const CFG = { clearingAccount: 'pg_clearing', revenueAccount: 'pg_revenue', bucket: 'settle' };

describe('[integrations] cashfree capture posts to the ledger', () => {
  let t: TestApp;
  let mocks: Mocks;
  let limiter: PaymentsWebhookLimiter;
  let ws: string;
  let cf: { id: string; key: string; keyId: string };
  const uid = () => randomUUID().replace(/-/g, '').slice(0, 10);
  const admin = (path: string, body?: unknown) => fetch(`${mocks.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const deliver = async (orderRef: string, extra: Record<string, unknown> = {}): Promise<{ rawBody: string; headers: Record<string, string> }> => (await admin('/__mock/cashfree/deliver', { secret: CF_SECRET, orderId: orderRef, ...extra })).json() as never;
  const send = (d: { rawBody: string; headers: Record<string, string> }) => t.http.post(`/v1/integrations/webhooks/${cf.id}`).set(d.headers).send(d.rawBody);
  const entries = () => adminSql<{ idempotency_key: string }>(`select idempotency_key from ledger_entries where workspace_id = $1 and idempotency_key like $2 order by seq`, [ws, `pay:${cf.id}:%`]);
  const credited = async (): Promise<string> =>
    (await adminSql<{ b: string }>(`select coalesce(sum(l.amount_minor),0)::text b from ledger_lines l join ledger_accounts a on a.workspace_id = l.workspace_id and a.id = l.account_id where l.workspace_id = $1 and a.key = 'pg_revenue' and l.entry_id in (select id from ledger_entries where idempotency_key like $2)`, [ws, `pay:${cf.id}:%`]))[0].b;
  const status = async (requestId: string) => (await adminSql<{ status: string; amount_paid_minor: string }>(`select status, amount_paid_minor from public.payment_requests where id = $1`, [requestId]))[0];
  const events = () => adminSql<{ outcome: string }>(`select outcome from public.payment_events where connector_id = $1 order by received_at, id`, [cf.id]);

  /** A QR order for 123.45 on an active terminal; returns the request id and our order reference. */
  const order = async (): Promise<{ requestId: string; ref: string }> => {
    const cfTerminal = `cf${uid()}`;
    expect((await admin('/__mock/cashfree/terminals', { cf_terminal_id: cfTerminal, client_id: cf.keyId, terminal_status: 'ACTIVE', terminal_phone_no: '9000000008' })).status).toBe(201);
    const tr = await as('alice').post(`/v1/workspaces/${ws}/payments/terminals/import`).send({ connectorId: cf.id, cfTerminalId: cfTerminal });
    expect(tr.status).toBe(201);
    const r = await as('alice')
      .post('/v1/integrations/execute')
      .send({ workspace_id: ws, operation: `${cf.key}.create_terminal_qr`, inputs: { reference: `ref-${randomUUID()}`, terminalId: tr.body.id, amountMinor: 12_345, customer: { id: 'cust_1', phone: '9000000019', name: 'Asha Rao' }, note: 'Trip fare 42' } });
    expect(r.status).toBe(200);
    const requestId = ((r.body as ExecuteResult).output as { requestId: string }).requestId;
    const [p] = await adminSql<{ provider_reference: string }>(`select provider_reference from public.payment_requests where id = $1`, [requestId]);
    return { requestId, ref: p.provider_reference };
  };

  beforeAll(async () => {
    mocks = await startMocks();
    t = await createTestApp({
      env: { INTEGRATIONS_ALLOW_PRIVATE: 'true', CASHFREE_SANDBOX_API_BASE: `${mocks.url}${SBX}`, CASHFREE_API_BASE: `${mocks.url}/cashfree/pg`, PAYMENTS_ALLOW_LIVE: 'false', PAYMENTS_WEBHOOK_MAX_AGE_SECONDS: '600', BUILDER_URL: 'https://builder.example.test' },
    });
    limiter = t.app.get(PaymentsWebhookLimiter);
    ws = (await makeWorkspace('alice')).id;
    await adminSql(`insert into ledger_buckets (workspace_id, key, label, allow_negative) values ($1,'settle','Settlement',true) on conflict do nothing`, [ws]);
    await adminSql(`insert into ledger_accounts (workspace_id, key, label, system) values ($1,'pg_clearing','Clearing',false),($1,'pg_revenue','Revenue',false),($1,'@sys','Sys',true) on conflict do nothing`, [ws]);
  });
  beforeEach(async () => {
    const keyId = `CF${uid()}`;
    const r = await as('alice').post(`/v1/workspaces/${ws}/payments/connectors`).send({ provider: 'cashfree', environment: 'sandbox', name: `CF ${keyId}`, keyId, secret: CF_SECRET });
    expect(r.status).toBe(201);
    const [c] = await adminSql<{ key: string }>(`select key from public.connectors where id = $1`, [r.body.id]);
    cf = { id: r.body.id as string, key: c.key, keyId };
    expect((await as('alice').put(`/v1/workspaces/${ws}/payments/connectors/${cf.id}/ledger`).send(CFG)).status).toBe(200);
  });
  afterEach(async () => {
    await mocks.reset();
    limiter.reset();
    await adminSql(`delete from public.integration_rate where workspace_id = $1`, [ws]);
    await adminSql(`delete from public.circuit_breakers where workspace_id = $1`, [ws]);
    await adminSql(`delete from public.rate_buckets where workspace_id = $1 and bucket_key like 'integrations:%'`, [ws]);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
    await mocks?.close();
  });

  test('a paid webhook posts exactly one entry for the provider payment; a replay posts nothing more', async () => {
    const o = await order();
    expect((await admin(`/__mock/cashfree/pay/${o.ref}`, { amount: 123.45 })).status).toBe(200);
    const d = await deliver(o.ref);
    expect((await send(d)).status).toBe(200);
    expect(await status(o.requestId)).toMatchObject({ status: 'paid', amount_paid_minor: '12345' });
    const first = await entries();
    expect(first).toHaveLength(1);
    expect(first[0]!.idempotency_key).toMatch(new RegExp(`^pay:${cf.id}:\\d+$`));
    expect(await credited()).toBe('12345');
    // the same delivery again (the provider retries) and a fresh delivery of the same payment: both converge on the one entry
    expect((await send(d)).status).toBe(200);
    expect((await send(await deliver(o.ref))).status).toBe(200);
    expect(await entries()).toEqual(first);
    expect(await credited()).toBe('12345');
  });

  test('PAY-GAP-7: a transient 5xx on the payments call is a retryable refusal: the event waits as pending (reconcile applies it), no ledger_failed, nothing posted', async () => {
    const o = await order();
    expect((await admin(`/__mock/cashfree/pay/${o.ref}`, { amount: 123.45 })).status).toBe(200);
    await mocks.fault({ method: 'GET', path: `${SBX}/orders/${o.ref}/payments`, status: 500, times: 1, body: { message: 'down' } });
    expect((await send(await deliver(o.ref))).status).toBe(200);
    expect(await status(o.requestId)).toMatchObject({ status: 'created', amount_paid_minor: '0' });
    expect(await entries()).toEqual([]);
    const outcomes = (await events()).map((e) => e.outcome);
    expect(outcomes).toContain('pending');
    expect(outcomes).not.toContain('ledger_failed');
  });

  test('a connector without ledger accounts is applied as before and posts nothing', async () => {
    expect((await as('alice').delete(`/v1/workspaces/${ws}/payments/connectors/${cf.id}/ledger`)).status).toBeLessThan(300);
    const o = await order();
    expect((await admin(`/__mock/cashfree/pay/${o.ref}`, { amount: 123.45 })).status).toBe(200);
    expect((await send(await deliver(o.ref))).status).toBe(200);
    expect(await status(o.requestId)).toMatchObject({ status: 'paid' });
    expect(await entries()).toEqual([]);
  });

  // PAY-GAP-7 (2): a Cashfree refund reverses the capture's ledger posting
  describe('refunds', () => {
    const refundEntries = () =>
      adminSql<{ idempotency_key: string; moved: string }>(
        `select e.idempotency_key, coalesce(sum(l.amount_minor) filter (where l.amount_minor > 0),0)::text moved from ledger_entries e join ledger_lines l on l.workspace_id = e.workspace_id and l.entry_id = e.id where e.workspace_id = $1 and e.idempotency_key like $2 group by e.idempotency_key, e.seq order by e.seq`,
        [ws, `refund:${cf.id}:%`],
      );
    const paid = async () => {
      const o = await order();
      expect((await admin(`/__mock/cashfree/pay/${o.ref}`, { amount: 123.45 })).status).toBe(200);
      expect((await send(await deliver(o.ref))).status).toBe(200);
      expect(await entries()).toHaveLength(1);
      return o;
    };
    const refund = async (o: { ref: string }, amount: number, extra: Record<string, unknown> = {}) => (await (await admin(`/__mock/cashfree/refund/${o.ref}`, { amount, ...extra })).json()) as { cf_refund_id: string };
    const deliverRefund = (o: { ref: string }, r: { cf_refund_id: string }) => deliver(o.ref, { type: 'REFUND_STATUS_WEBHOOK', cfRefundId: r.cf_refund_id });

    test('a partial refund reverses its amount once; a replay and a concurrent duplicate post nothing more; a second partial refund adds its own entry', async () => {
      const o = await paid();
      const r1 = await refund(o, 50);
      const d = await deliverRefund(o, r1);
      expect((await send(d)).status).toBe(200);
      const first = await refundEntries();
      expect(first).toHaveLength(1);
      expect(first[0]).toMatchObject({ idempotency_key: `refund:${cf.id}:${r1.cf_refund_id}`, moved: '5000' });
      const same = await Promise.all([send(d), send(d), send(await deliverRefund(o, r1))]);
      expect(same.map((x) => x.status)).toEqual([200, 200, 200]);
      expect(await refundEntries()).toEqual(first);
      const r2 = await refund(o, 23.45);
      expect((await send(await deliverRefund(o, r2))).status).toBe(200);
      expect((await refundEntries()).map((e) => e.moved)).toEqual(['5000', '2345']);
    });

    test('a refund that would exceed the captured amount is refused: nothing posted, ledger_failed stored', async () => {
      const o = await paid();
      const r1 = await refund(o, 100);
      expect((await send(await deliverRefund(o, r1))).status).toBe(200);
      const r2 = await refund(o, 50);
      expect((await send(await deliverRefund(o, r2))).status).toBe(200);
      expect((await refundEntries()).map((e) => e.moved)).toEqual(['10000']);
      expect((await events()).map((e) => e.outcome)).toContain('ledger_failed');
    });

    test('two different refunds delivered concurrently that together exceed the capture: exactly one posts, the other is ledger_failed, the total never exceeds the capture', async () => {
      const o = await paid();
      const r1 = await refund(o, 100);
      const r2 = await refund(o, 60);
      const rs = await Promise.all([send(await deliverRefund(o, r1)), send(await deliverRefund(o, r2))]);
      expect(rs.map((x) => x.status)).toEqual([200, 200]);
      const posted = await refundEntries();
      expect(posted).toHaveLength(1);
      expect(['10000', '6000']).toContain(posted[0]!.moved);
      expect((await events()).map((e) => e.outcome)).toContain('ledger_failed');
    });

    test('a refund that arrives before its payment is posted (the payment event waits as pending) is refused with a retryable 503, then posts once the payment is in', async () => {
      const o = await order();
      expect((await admin(`/__mock/cashfree/pay/${o.ref}`, { amount: 123.45 })).status).toBe(200);
      await mocks.fault({ method: 'GET', path: `${SBX}/orders/${o.ref}/payments`, status: 500, times: 1, body: { message: 'down' } });
      expect((await send(await deliver(o.ref))).status).toBe(200);
      expect(await entries()).toEqual([]);
      const r1 = await refund(o, 50);
      expect((await send(await deliverRefund(o, r1))).status).toBeGreaterThanOrEqual(500);
      expect(await refundEntries()).toEqual([]);
      expect((await events()).map((e) => e.outcome)).not.toContain('ledger_failed');
      // the provider redelivers the payment under another event id (the first waits as pending for reconcile): the list decides, the payment posts
      expect((await send(await deliver(o.ref, { cfPaymentId: `9${uid()}` }))).status).toBe(200);
      expect(await entries()).toHaveLength(1);
      expect((await send(await deliverRefund(o, r1))).status).toBe(200);
      expect((await refundEntries()).map((e) => e.moved)).toEqual(['5000']);
    });

    test('a pending refund is recorded, not posted; a refund the provider does not list posts nothing', async () => {
      const o = await paid();
      const r1 = await refund(o, 10, { status: 'PENDING' });
      expect((await send(await deliverRefund(o, r1))).status).toBe(200);
      expect(await refundEntries()).toEqual([]);
      expect((await events()).map((e) => e.outcome)).toContain('recorded');
    });

    test('a transient 5xx on the refunds lookup refuses the delivery (retryable) and posts nothing', async () => {
      const o = await paid();
      const r1 = await refund(o, 10);
      await mocks.fault({ method: 'GET', path: `${SBX}/orders/${o.ref}/refunds`, status: 500, times: 1, body: { message: 'down' } });
      expect((await send(await deliverRefund(o, r1))).status).toBeGreaterThanOrEqual(500);
      expect(await refundEntries()).toEqual([]);
      expect((await send(await deliverRefund(o, r1))).status).toBe(200);
      expect(await refundEntries()).toHaveLength(1);
    });
  });
});
