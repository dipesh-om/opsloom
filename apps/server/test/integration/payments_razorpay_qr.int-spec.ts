// CE-L5e: Razorpay QR codes ride the payment-request spine: create_qr_code, the QR as a link for fetch / cancel / find, the qr_code.*
// webhooks (verified against the provider, never trusted for money), reconcile, and the ledger + refund paths reused unchanged.
// Against the Razorpay mock of scripts/mocks (nothing live). The wire shape is an assumption (docs/architecture/design/ce-l5-razorpay-qr.md).
import { randomUUID } from 'node:crypto';
import type { ExecuteResult } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { drainQueue } from '../support/jobs';
import { type Mocks, startMocks } from '../support/mocks';
import { newQrReference } from '../../src/modules/integrations/payments/razorpay/razorpay.qr';
import { PaymentsWebhookLimiter } from '../../src/modules/integrations/payments/webhook.limiter';

const RZP_API_SECRET = 'rzp_sec_Zx9+q/w e!';
const URL_OF = (id: string) => `/v1/integrations/webhooks/${id}`;
const CFG = { clearingAccount: 'pg_clearing', revenueAccount: 'pg_revenue', bucket: 'settle' };
const AMOUNT = 25_000;
const QR = '/razorpay/v1/payments/qr_codes';

interface Conn {
  id: string;
  key: string;
  whSecret: string;
}
interface Out {
  requestId: string;
  status: string;
  qrUrl: string | null;
  paymentUrl: string | null;
  expiresAt: string | null;
}

describe('[integrations] razorpay qr codes', () => {
  let t: TestApp;
  let mocks: Mocks;
  let limiter: PaymentsWebhookLimiter;
  let prevBase: string | undefined;
  let ws: string;
  let rzp: Conn;
  const admin = (path: string, body?: unknown, method = 'POST') => fetch(`${mocks.url}${path}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const adminJson = async <T = unknown>(path: string, body?: unknown): Promise<T> => (await admin(path, body)).json() as Promise<T>;
  const run = (op: string, inputs: Record<string, unknown>) => as('alice').post('/v1/integrations/execute').send({ workspace_id: ws, operation: `${rzp.key}.${op}`, inputs });
  const out = (r: { body: unknown }) => (r.body as ExecuteResult).output as Out;
  const qrs = async () => ((await (await fetch(`${mocks.url}/__mock/razorpay/qr-codes`)).json()) as { qrCodes: { id: string; status: string; notes: { wb_ref: string } }[] }).qrCodes;
  const posts = async () => ((await mocks.requests(QR)) as { method: string; body: Record<string, unknown> | null }[]).filter((r) => r.method === 'POST');
  const create = async (over: Record<string, unknown> = {}) => {
    const r = await run('create_qr_code', { reference: `ref-${randomUUID()}`, amountMinor: AMOUNT, description: 'Booking 42', customer: { name: 'Asha Rao' }, ...over });
    expect(r.status).toBe(200);
    return r;
  };
  const row = async (id: string) =>
    (await adminSql<{ status: string; provider_id: string | null; provider_reference: string; qr_url: string | null; payment_url: string | null; allow_partial: boolean; amount_paid_minor: string }>(
      `select status, provider_id, provider_reference, qr_url, payment_url, allow_partial, amount_paid_minor::text from public.payment_requests where id = $1`,
      [id],
    ))[0];
  const deliver = (qrId: string, extra: Record<string, unknown> = {}) => adminJson<{ rawBody: string; headers: Record<string, string> }>('/__mock/razorpay/qr-deliver', { secret: rzp.whSecret, qrId, ...extra });
  const send = (d: { rawBody: string; headers: Record<string, string> }) => t.http.post(URL_OF(rzp.id)).set(d.headers).send(d.rawBody);
  const entries = () => adminSql<{ idempotency_key: string }>(`select idempotency_key from ledger_entries where workspace_id = $1 and idempotency_key like $2`, [ws, `pay:${rzp.id}:%`]);
  const events = () => adminSql<{ event_key: string; outcome: string }>(`select event_key, outcome from public.payment_events where connector_id = $1 order by received_at, id`, [rzp.id]);
  const reconcile = async () => {
    const key = `test:reconcile:${randomUUID()}`;
    await adminSql(`select private.wb_enqueue_once($1::uuid, 'wb_jobs', 'payments.reconcile', $2, jsonb_build_object('connectorId', $3::text), now())`, [ws, key, rzp.id]);
    await drainQueue('wb_jobs', { ignoreDelay: true });
  };

  beforeAll(async () => {
    mocks = await startMocks();
    prevBase = process.env.RAZORPAY_API_BASE;
    process.env.RAZORPAY_API_BASE = `${mocks.url}/razorpay/v1`;
    t = await createTestApp({
      env: { INTEGRATIONS_ALLOW_PRIVATE: 'true', RAZORPAY_API_BASE: `${mocks.url}/razorpay/v1`, PAYMENTS_ALLOW_LIVE: 'false', PAYMENTS_WEBHOOK_MAX_AGE_SECONDS: '600', BUILDER_URL: 'https://builder.example.test' },
    });
    limiter = t.app.get(PaymentsWebhookLimiter);
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    await adminSql(`insert into ledger_buckets (workspace_id, key, label, allow_negative) values ($1,'settle','Settlement',true) on conflict do nothing`, [ws]);
    await adminSql(`insert into ledger_accounts (workspace_id, key, label, system) values ($1,'pg_clearing','Clearing',false),($1,'pg_revenue','Revenue',false),($1,'@sys','Sys',true) on conflict do nothing`, [ws]);
  });
  beforeEach(async () => {
    const r = await as('alice').post(`/v1/workspaces/${ws}/payments/connectors`).send({ provider: 'razorpay', environment: 'sandbox', name: 'Razorpay', keyId: `rzp_test_AbCdEf${randomUUID().replace(/-/g, '').slice(0, 10)}`, secret: RZP_API_SECRET });
    expect(r.status).toBe(201);
    const [c] = await adminSql<{ key: string }>(`select key from public.connectors where id = $1`, [r.body.id]);
    rzp = { id: r.body.id as string, key: c.key, whSecret: r.body.webhook.secret as string };
    expect((await as('alice').put(`/v1/workspaces/${ws}/payments/connectors/${rzp.id}/ledger`).send(CFG)).status).toBe(200);
  });
  afterEach(async () => {
    await mocks.reset();
    await admin('/__mock/razorpay/links', undefined, 'DELETE');
    limiter.reset();
    await adminSql(`delete from public.integration_rate where workspace_id = $1`, [ws]);
    await adminSql(`delete from public.circuit_breakers where workspace_id = $1`, [ws]);
    await adminSql(`delete from public.rate_buckets where workspace_id = $1 and bucket_key like 'integrations:%'`, [ws]);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
    await mocks?.close();
    if (prevBase === undefined) delete process.env.RAZORPAY_API_BASE;
    else process.env.RAZORPAY_API_BASE = prevBase;
  });

  test('[integrations] create sends a single-use fixed-amount QR with our reference in the notes, and stores the image URL', async () => {
    const r = await create({ expiresInMinutes: 60, name: 'Order 7' });
    const o = out(r);
    expect(o).toMatchObject({ status: 'created', paymentUrl: null });
    expect(o.qrUrl).toMatch(/^https:\/\//);
    const [req] = await posts();
    expect(req.body).toMatchObject({ type: 'upi_qr', name: 'Order 7', usage: 'single_use', fixed_amount: true, payment_amount: AMOUNT, description: 'Booking 42' });
    expect(req.body?.notes).toEqual({ wb_ref: expect.stringMatching(/^wb_[0-9a-f]{32}$/) });
    expect(JSON.stringify(req.body)).not.toMatch(/Asha/); // no customer data goes to the provider
    const stored = await row(o.requestId);
    expect(stored).toMatchObject({ status: 'created', allow_partial: false, payment_url: null, qr_url: o.qrUrl });
    expect(stored.provider_id).toMatch(/^qr_/);
    expect(stored.provider_reference).toBe((req.body?.notes as { wb_ref: string }).wb_ref);
  });

  test('[integrations] the same reference answers the same request and makes ONE QR; a different payment under it is a conflict', async () => {
    const reference = `ref-${randomUUID()}`;
    const a = await create({ reference });
    const b = await create({ reference });
    expect(out(b).requestId).toBe(out(a).requestId);
    expect(await qrs()).toHaveLength(1);
    const clash = await run('create_qr_code', { reference, amountMinor: AMOUNT + 100, description: 'Booking 42', customer: { name: 'Asha Rao' } });
    expect(clash.body.code).toBe('payment_reference_conflict');
    // a link cannot be created under the QR's reference either
    const link = await run('create_payment_link', { reference, amountMinor: AMOUNT, description: 'Booking 42', customer: { name: 'Asha Rao' } });
    expect(link.body.code).toBe('payment_reference_conflict');
    expect(await qrs()).toHaveLength(1);
  });

  test('[integrations] a create whose answer was lost is adopted by notes on the repeat: never a second QR', async () => {
    await mocks.fault({ method: 'POST', path: QR, drop: true, times: 1 });
    const input = { reference: `ref-${randomUUID()}`, amountMinor: AMOUNT, description: 'Booking 42', customer: { name: 'Asha Rao' } };
    await run('create_qr_code', input); // the QR exists at the provider, the answer never arrived
    expect(await qrs()).toHaveLength(1);
    const again = await run('create_qr_code', input);
    expect(again.status).toBe(200);
    expect(out(again).status).toBe('created');
    expect(await qrs()).toHaveLength(1);
    expect(await posts()).toHaveLength(1);
  });

  test('[integrations] a repeat whose lookup fails creates nothing: the outcome is unknown and the request stays pending', async () => {
    await mocks.fault({ method: 'POST', path: QR, drop: true, times: 1 });
    const input = { reference: `ref-${randomUUID()}`, amountMinor: AMOUNT, description: 'Booking 42', customer: { name: 'Asha Rao' } };
    await run('create_qr_code', input);
    await mocks.fault({ method: 'GET', path: QR, status: 500, times: 1 });
    const again = await run('create_qr_code', input);
    expect((again.body as ExecuteResult).ok).toBe(false);
    expect(await qrs()).toHaveLength(1);
    expect(await posts()).toHaveLength(1);
  });

  test('[integrations] input a QR cannot honour is refused before anything is stored or sent', async () => {
    const before = await adminSql<{ n: number }>(`select count(*)::int n from public.payment_requests where connector_id = $1`, [rzp.id]);
    for (const bad of [{ allowPartial: true, minFirstPartialMinor: 100 }, { notify: { sms: false, email: true } }, { amountMinor: 50 }, { currency: 'USD' }]) {
      const r = await run('create_qr_code', { reference: `ref-${randomUUID()}`, amountMinor: AMOUNT, description: 'Booking 42', ...bad });
      expect(r.status).toBeGreaterThanOrEqual(400);
    }
    expect(await adminSql<{ n: number }>(`select count(*)::int n from public.payment_requests where connector_id = $1`, [rzp.id])).toEqual(before);
    expect(await posts()).toHaveLength(0);
  });

  test('[integrations] fetch reads the QR like a link (status, paid paise, payment ids) and find_by_reference finds it by notes', async () => {
    const reference = `ref-${randomUUID()}`;
    const o = out(await create({ reference }));
    const fresh = out(await run('fetch_payment_link', { requestId: o.requestId }));
    expect(fresh).toMatchObject({ status: 'created', amountPaidMinor: 0, payments: [] });
    const [{ id: qrId }] = await qrs();
    await admin(`/__mock/razorpay/qr-pay/${qrId}`, { amount: AMOUNT });
    const paid = out(await run('fetch_payment_link', { requestId: o.requestId })) as unknown as { status: string; amountPaidMinor: number; payments: { id: string; amountMinor: number }[]; providerId: string };
    expect(paid).toMatchObject({ status: 'paid', amountPaidMinor: AMOUNT, providerId: qrId });
    expect(paid.payments).toEqual([{ id: expect.stringMatching(/^pay_/), amountMinor: AMOUNT }]);
    const found = out(await run('find_by_reference', { reference })) as unknown as { found: boolean; status: string; providerId: string };
    expect(found).toMatchObject({ found: true, status: 'paid', providerId: qrId });
    expect(out(await run('find_by_reference', { reference: 'never-used' }))).toMatchObject({ found: false });
  });

  test('[integrations] cancel closes an unpaid QR at the provider, once; a paid one is refused', async () => {
    const o = out(await create());
    expect(out(await run('cancel_payment_link', { requestId: o.requestId }))).toMatchObject({ status: 'cancelled' });
    expect((await qrs())[0].status).toBe('closed');
    expect(out(await run('cancel_payment_link', { requestId: o.requestId }))).toMatchObject({ status: 'cancelled' });
    const p = out(await create());
    const qr = (await qrs()).find((q) => q.status === 'active')!;
    await admin(`/__mock/razorpay/qr-pay/${qr.id}`, { amount: AMOUNT });
    await send(await deliver(qr.id));
    const refused = await run('cancel_payment_link', { requestId: p.requestId });
    expect([refused.status, refused.body.code]).toEqual([409, 'conflict']);
  });

  test('[integrations] a credited webhook is verified with the provider: paid, ONE ledger entry under the payment id, redelivery is a duplicate', async () => {
    const o = out(await create());
    const [{ id: qrId }] = await qrs();
    await admin(`/__mock/razorpay/qr-pay/${qrId}`, { amount: AMOUNT });
    const d = await deliver(qrId, { qrOver: { payments_amount_received: 9_999_999 } }); // a signed body that overstates the amount
    expect((await send(d)).status).toBe(200);
    expect(await row(o.requestId)).toMatchObject({ status: 'paid', amount_paid_minor: String(AMOUNT) });
    const e = await entries();
    expect(e).toHaveLength(1);
    expect(e[0].idempotency_key).toMatch(new RegExp(`^pay:${rzp.id}:pay_[0-9a-f]+$`));
    expect((await send(d)).status).toBe(200);
    expect(await entries()).toHaveLength(1);
    expect((await events()).map((x) => x.outcome)).toEqual(['applied']);
  });

  test('[integrations] a QR paid with no webhook is applied by reconcile, once', async () => {
    const o = out(await create());
    const [{ id: qrId }] = await qrs();
    await admin(`/__mock/razorpay/qr-pay/${qrId}`, { amount: AMOUNT });
    await adminSql(`update public.payment_requests set created_at = now() - interval '10 minutes', reconcile_after = null, reconcile_attempts = 0 where id = $1`, [o.requestId]);
    await reconcile();
    expect(await row(o.requestId)).toMatchObject({ status: 'paid', amount_paid_minor: String(AMOUNT) });
    expect(await entries()).toHaveLength(1);
    await reconcile();
    expect(await entries()).toHaveLength(1);
  });

  test('[integrations] closed webhooks: an expired QR expires the request; a webhook for a QR we never made is unmatched', async () => {
    const o = out(await create());
    const [{ id: qrId }] = await qrs();
    await admin(`/__mock/razorpay/qr-expire/${qrId}`);
    expect((await send(await deliver(qrId, { event: 'qr_code.closed' }))).status).toBe(200);
    expect((await row(o.requestId)).status).toBe('expired');
    // a QR at the provider that this platform has no request for
    const auth = `Basic ${Buffer.from('rzp_test_x:y').toString('base64')}`;
    const foreign = (await (await fetch(`${mocks.url}${QR}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: auth }, body: JSON.stringify({ type: 'upi_qr', name: 'x', usage: 'single_use', fixed_amount: true, payment_amount: AMOUNT, notes: { wb_ref: newQrReference() } }) })).json()) as { id: string };
    await admin(`/__mock/razorpay/qr-pay/${foreign.id}`, { amount: AMOUNT });
    expect((await send(await deliver(foreign.id))).status).toBe(200);
    expect((await events()).map((x) => x.outcome)).toContain('unmatched');
    expect(await entries()).toHaveLength(0);
  });

  test('[integrations] a payment to a second QR carrying our reference is recorded unmatched, never applied', async () => {
    const o = out(await create());
    const [{ id: boundId, notes }] = await qrs();
    const auth = `Basic ${Buffer.from('rzp_test_x:y').toString('base64')}`;
    const twin = (await (await fetch(`${mocks.url}${QR}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: auth }, body: JSON.stringify({ type: 'upi_qr', name: 'x', usage: 'single_use', fixed_amount: true, payment_amount: AMOUNT, notes }) })).json()) as { id: string };
    expect(twin.id).not.toBe(boundId);
    await admin(`/__mock/razorpay/qr-pay/${twin.id}`, { amount: AMOUNT });
    expect((await send(await deliver(twin.id))).status).toBe(200);
    expect(await row(o.requestId)).toMatchObject({ status: 'created', amount_paid_minor: '0' });
    expect(await entries()).toHaveLength(0);
    expect((await events()).map((x) => x.outcome)).toContain('unmatched');
  });

  test('[integrations] a QR payment is refunded through the same refund path and reverses in the ledger', async () => {
    const o = out(await create());
    const [{ id: qrId }] = await qrs();
    await admin(`/__mock/razorpay/qr-pay/${qrId}`, { amount: AMOUNT });
    await send(await deliver(qrId));
    const [e] = await adminSql<{ payment_id: string }>(`select source ->> 'paymentId' as payment_id from ledger_entries where workspace_id = $1 and idempotency_key like $2`, [ws, `pay:${rzp.id}:%`]);
    const r = await run('refund_payment', { requestId: o.requestId, paymentId: e.payment_id, amountMinor: 10_000, idempotencyKey: `rf-${randomUUID()}` });
    expect(r.status).toBe(200);
    expect((r.body as ExecuteResult).ok).toBe(true);
    const [rf] = await adminSql<{ status: string; ledger_state: string }>(`select status, ledger_state from public.payment_refunds where connector_id = $1`, [rzp.id]);
    expect(rf).toMatchObject({ status: 'processed', ledger_state: 'posted' });
  });

  const foreignQr = async (notes: Record<string, string>) => {
    const auth = `Basic ${Buffer.from('rzp_test_x:y').toString('base64')}`;
    return (await (await fetch(`${mocks.url}${QR}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: auth }, body: JSON.stringify({ type: 'upi_qr', name: 'x', usage: 'single_use', fixed_amount: true, payment_amount: AMOUNT, notes }) })).json()) as { id: string };
  };

  test('[integrations] a payment that lands while a close is in progress: the close is refused and the request ends paid', async () => {
    const o = out(await create());
    const [{ id: qrId }] = await qrs();
    await admin(`/__mock/razorpay/qr-pay/${qrId}`, { amount: AMOUNT }); // the payer was first; no webhook has arrived yet
    const c = await run('cancel_payment_link', { requestId: o.requestId });
    expect((c.body as ExecuteResult).ok === true && out(c).status === 'cancelled').toBe(false);
    expect((await row(o.requestId)).status).not.toBe('cancelled');
    await send(await deliver(qrId));
    expect(await row(o.requestId)).toMatchObject({ status: 'paid', amount_paid_minor: String(AMOUNT) });
    expect(await entries()).toHaveLength(1);
  });

  test('[integrations] out-of-order and stale events never regress a paid request or post twice', async () => {
    const o = out(await create());
    const [{ id: qrId }] = await qrs();
    await admin(`/__mock/razorpay/qr-pay/${qrId}`, { amount: AMOUNT });
    expect((await send(await deliver(qrId, { event: 'qr_code.closed', eventId: 'evt_closed_first' }))).status).toBe(200);
    expect((await send(await deliver(qrId, { event: 'qr_code.credited', eventId: 'evt_credited_second' }))).status).toBe(200);
    // a stale signed close that says "cancelled" arrives after the money: the provider's own answer (paid) wins
    expect((await send(await deliver(qrId, { event: 'qr_code.closed', eventId: 'evt_stale', qrOver: { close_reason: 'on_demand', payments_amount_received: 0 } }))).status).toBe(200);
    expect(await row(o.requestId)).toMatchObject({ status: 'paid', amount_paid_minor: String(AMOUNT) });
    expect(await entries()).toHaveLength(1);
  });

  test('[integrations] a signed body with another amount or status is ignored: the provider is asked', async () => {
    const o = out(await create());
    const [{ id: qrId }] = await qrs();
    expect((await send(await deliver(qrId, { qrOver: { status: 'closed', close_reason: 'paid', payments_amount_received: AMOUNT } }))).status).toBe(200);
    expect(await row(o.requestId)).toMatchObject({ status: 'created', amount_paid_minor: '0' });
    expect(await entries()).toHaveLength(0);
  });

  test('[integrations] a connector without ledger accounts still records a QR payment and posts nothing', async () => {
    expect((await as('alice').delete(`/v1/workspaces/${ws}/payments/connectors/${rzp.id}/ledger`)).status).toBe(204);
    const o = out(await create());
    const [{ id: qrId }] = await qrs();
    await admin(`/__mock/razorpay/qr-pay/${qrId}`, { amount: AMOUNT });
    expect((await send(await deliver(qrId))).status).toBe(200);
    expect(await row(o.requestId)).toMatchObject({ status: 'paid', amount_paid_minor: String(AMOUNT) });
    expect(await entries()).toHaveLength(0);
  });

  test('[integrations] a QR webhook with a flipped body byte or signature is 401 and stores nothing', async () => {
    const o = out(await create());
    const [{ id: qrId }] = await qrs();
    await admin(`/__mock/razorpay/qr-pay/${qrId}`, { amount: AMOUNT });
    for (const tamper of ['body', 'signature']) expect((await send(await deliver(qrId, { tamper }))).status).toBe(401);
    expect(await events()).toHaveLength(0);
    expect(await row(o.requestId)).toMatchObject({ status: 'created', amount_paid_minor: '0' });
    expect(await entries()).toHaveLength(0);
  });

  test('[integrations] a QR closed for a reason nobody documented is a soft answer: the request is not moved and reconcile can retry', async () => {
    const o = out(await create({ expiresInMinutes: 60 }));
    const [{ id: qrId }] = await qrs();
    await admin(`/__mock/razorpay/qr-expire/${qrId}`, { reason: 'something_new', keepCloseBy: true });
    const r = await run('fetch_payment_link', { requestId: o.requestId });
    expect((r.body as ExecuteResult).ok).toBe(false);
    expect((r.body as ExecuteResult).responseClass).toBe('retryable');
    expect((await row(o.requestId)).status).toBe('created');
    // the closed webhook names no status either: recorded, not applied
    expect((await send(await deliver(qrId, { event: 'qr_code.closed' }))).status).toBe(200);
    expect((await row(o.requestId)).status).toBe('created');
  });

  test('[integrations] a create whose answer was lost is still adopted when the QR is past the first page of 100', async () => {
    await mocks.fault({ method: 'POST', path: QR, drop: true, times: 1 });
    const input = { reference: `ref-${randomUUID()}`, amountMinor: AMOUNT, description: 'Booking 42', customer: { name: 'Asha Rao' } };
    await run('create_qr_code', input);
    for (let i = 0; i < 120; i++) await foreignQr({ wb_ref: newQrReference() });
    expect(await qrs()).toHaveLength(121);
    const before = (await posts()).length;
    const again = await run('create_qr_code', input);
    expect(again.status).toBe(200);
    expect(out(again).status).toBe('created');
    expect(await qrs()).toHaveLength(121);
    expect((await posts()).length).toBe(before);
  });

  test('[integrations] the lookup after a lost create finds our QR among thousands made later, and creates nothing', async () => {
    await mocks.fault({ method: 'POST', path: QR, drop: true, times: 1 });
    const input = { reference: `ref-${randomUUID()}`, amountMinor: AMOUNT, description: 'Booking 42', customer: { name: 'Asha Rao' } };
    await run('create_qr_code', input);
    // 2500 newer QR codes (more than the page limit of the whole list could reach) dated after the request's first hour
    await adminJson('/__mock/razorpay/qr-seed', { count: 2500, createdAt: Math.floor(Date.now() / 1000) + 2 * 3600 });
    const before = (await posts()).length;
    const again = await run('create_qr_code', input);
    expect(again.status).toBe(200);
    expect(out(again).status).toBe('created');
    expect((await posts()).length).toBe(before);
    expect((await qrs()).filter((q) => q.notes?.wb_ref).length).toBe(1);
  });

  test('[integrations] a QR closed `paid` whose payment was only authorized is not paid: fetch is soft, a delivered webhook moves nothing, no ledger entry', async () => {
    const o = out(await create());
    const [{ id: qrId }] = await qrs();
    await admin(`/__mock/razorpay/qr-pay/${qrId}`, { amount: AMOUNT, authorizeOnly: true });
    const r = await run('fetch_payment_link', { requestId: o.requestId });
    expect((r.body as ExecuteResult).ok).toBe(false);
    expect((r.body as ExecuteResult).responseClass).toBe('retryable');
    await send(await deliver(qrId));
    expect(await row(o.requestId)).toMatchObject({ status: 'created', amount_paid_minor: '0' });
    expect(await entries()).toHaveLength(0);
  });

  test('[integrations] an adopted QR that is already paid (or only authorized) is bound as created: money is read by verify, never from the lookup answer', async () => {
    await mocks.fault({ method: 'POST', path: QR, drop: true, times: 1 });
    const input = { reference: `ref-${randomUUID()}`, amountMinor: AMOUNT, description: 'Booking 42', customer: { name: 'Asha Rao' } };
    await run('create_qr_code', input);
    const [{ id: qrId }] = await qrs();
    await admin(`/__mock/razorpay/qr-pay/${qrId}`, { amount: AMOUNT, authorizeOnly: true });
    const again = await run('create_qr_code', input);
    expect(out(again).status).toBe('created');
    expect(await row(out(again).requestId)).toMatchObject({ status: 'created', amount_paid_minor: '0' });
    expect(await entries()).toHaveLength(0);
  });

  test('[integrations] a fresh create answer without payment_amount is accepted; an adopted one is covered by its own test below', async () => {
    await adminJson('/__mock/razorpay/qr-omit-amount', { on: true });
    try {
      const o = out(await create());
      expect(o.status).toBe('created');
      // a lost answer, then the lookup (which the mock also answers without payment_amount on create only): lists carry it, so adoption binds
      await mocks.fault({ method: 'POST', path: QR, drop: true, times: 1 });
      const input = { reference: `ref-${randomUUID()}`, amountMinor: AMOUNT, description: 'Booking 42', customer: { name: 'Asha Rao' } };
      await run('create_qr_code', input);
      expect(out(await run('create_qr_code', input)).status).toBe('created');
    } finally {
      await adminJson('/__mock/razorpay/qr-omit-amount', { on: false });
    }
  });

  test('[integrations] a closed twin adopted after a lost answer is bound as it is (cancelled), not shown as a live QR', async () => {
    await mocks.fault({ method: 'POST', path: QR, drop: true, times: 1 });
    const input = { reference: `ref-${randomUUID()}`, amountMinor: AMOUNT, description: 'Booking 42', customer: { name: 'Asha Rao' } };
    await run('create_qr_code', input);
    const [{ id: qrId }] = await qrs();
    const closed = await fetch(`${mocks.url}${QR}/${qrId}/close`, { method: 'POST', headers: { authorization: `Basic ${Buffer.from('rzp_test_x:y').toString('base64')}` } });
    expect(closed.status).toBe(200);
    const again = await run('create_qr_code', input);
    expect(await row(out(again).requestId)).toMatchObject({ status: 'cancelled' });
  });

  test('[integrations] the lookup falls through to everything since when the row is older than the near window', async () => {
    await mocks.fault({ method: 'POST', path: QR, drop: true, times: 1 });
    const input = { reference: `ref-${randomUUID()}`, amountMinor: AMOUNT, description: 'Booking 42', customer: { name: 'Asha Rao' } };
    await run('create_qr_code', input);
    await adminSql(`update public.payment_requests set created_at = now() - interval '3 hours' where connector_id = $1`, [rzp.id]);
    const before = (await posts()).length;
    expect(out(await run('create_qr_code', input)).status).toBe('created');
    expect((await posts()).length).toBe(before);
  });

  test('[integrations] a QR found by the lookup that does not state the amount is not bound, and nothing is created', async () => {
    await mocks.fault({ method: 'POST', path: QR, drop: true, times: 1 });
    const input = { reference: `ref-${randomUUID()}`, amountMinor: AMOUNT, description: 'Booking 42', customer: { name: 'Asha Rao' } };
    await run('create_qr_code', input);
    await adminJson('/__mock/razorpay/qr-omit-amount', { on: true, lists: true });
    try {
      const before = (await posts()).length;
      const again = await run('create_qr_code', input);
      expect((again.body as ExecuteResult).ok).toBe(false);
      expect((await posts()).length).toBe(before);
      expect(await adminSql(`select 1 from public.payment_requests where connector_id = $1 and status = 'created'`, [rzp.id])).toHaveLength(0);
    } finally {
      await adminJson('/__mock/razorpay/qr-omit-amount', { on: false });
    }
  });

  test('[integrations] an adopted QR that took money is never bound expired, even when the list omits the close reason', async () => {
    await mocks.fault({ method: 'POST', path: QR, drop: true, times: 1 });
    const input = { reference: `ref-${randomUUID()}`, amountMinor: AMOUNT, description: 'Booking 42', customer: { name: 'Asha Rao' } };
    await run('create_qr_code', input);
    const [{ id: qrId }] = await qrs();
    await admin(`/__mock/razorpay/qr-pay/${qrId}`, { amount: AMOUNT, closeReason: null, closeBy: Math.floor(Date.now() / 1000) - 5 });
    const again = await run('create_qr_code', input);
    expect(await row(out(again).requestId)).toMatchObject({ status: 'created', amount_paid_minor: '0' });
    // verify then reads the captured payment and the request is paid
    const fetched = out(await run('fetch_payment_link', { requestId: out(again).requestId })) as unknown as { status: string; amountPaidMinor: number };
    expect(fetched).toMatchObject({ status: 'paid', amountPaidMinor: AMOUNT });
  });

  test('[integrations] grace rule end to end: closed `paid` with only an authorization is unknown, and expired a day past close_by', async () => {
    const o = out(await create());
    const [{ id: qrId }] = await qrs();
    const now = Math.floor(Date.now() / 1000);
    await admin(`/__mock/razorpay/qr-pay/${qrId}`, { amount: AMOUNT, authorizeOnly: true, closeBy: now - 3600 });
    const soon = await run('fetch_payment_link', { requestId: o.requestId });
    expect((soon.body as ExecuteResult).responseClass).toBe('retryable');
    await adminJson('/__mock/razorpay/qr-set', { id: qrId, close_by: now - 2 * 86_400 });
    expect(out(await run('fetch_payment_link', { requestId: o.requestId }))).toMatchObject({ status: 'expired', amountPaidMinor: 0 });
    expect(await entries()).toHaveLength(0);
  });

  const lost = async () => {
    await mocks.fault({ method: 'POST', path: QR, drop: true, times: 1 });
    const input = { reference: `ref-${randomUUID()}`, amountMinor: AMOUNT, description: 'Booking 42', customer: { name: 'Asha Rao' } };
    await run('create_qr_code', input);
    return input;
  };
  const listCalls = async () => ((await mocks.requests(QR)) as { method: string }[]).filter((r) => r.method === 'GET').length;

  test('[integrations] a window of more than 5000 QR codes with no match is unknown: nothing is created, the request stays pending (limit: 50 pages per read)', async () => {
    const input = await lost();
    await admin('/__mock/razorpay/qr-seed', { count: 5100, createdAt: Math.floor(Date.now() / 1000) + 60 });
    const posted = (await posts()).length;
    const before = await listCalls();
    const again = await run('create_qr_code', input);
    expect((again.body as ExecuteResult).ok).toBe(false);
    expect((await posts()).length).toBe(posted);
    expect(await listCalls() - before).toBe(50);
    expect(await adminSql(`select 1 from public.payment_requests where connector_id = $1 and status = 'creating'`, [rzp.id])).toHaveLength(1);
  });

  test('[integrations] a lookup makes at most 100 list calls: two full reads (near window, then everything since), then unknown', async () => {
    // the first create was refused by the provider (500), so no QR exists: the lookup has nothing to find and reads as far as it may
    await mocks.fault({ method: 'POST', path: QR, status: 500, times: 1 });
    const input = { reference: `ref-${randomUUID()}`, amountMinor: AMOUNT, description: 'Booking 42', customer: { name: 'Asha Rao' } };
    await run('create_qr_code', input);
    await adminSql(`update public.payment_requests set created_at = now() - interval '3 hours' where connector_id = $1`, [rzp.id]);
    // 5100 QR codes inside the near window (the hour after the row) so both reads are full
    await admin('/__mock/razorpay/qr-seed', { count: 5100, createdAt: Math.floor(Date.now() / 1000) - 2.5 * 3600 });
    const posted = (await posts()).length;
    const before = await listCalls();
    const again = await run('create_qr_code', input);
    expect((again.body as ExecuteResult).ok).toBe(false);
    expect(await listCalls() - before).toBe(100);
    expect((await posts()).length).toBe(posted);
  });

  test('[integrations] a found QR whose payment_amount is null is not bound (unknown), and nothing is created', async () => {
    const input = await lost();
    await adminJson('/__mock/razorpay/qr-omit-amount', { on: true, lists: 'null' });
    try {
      const posted = (await posts()).length;
      expect(((await run('create_qr_code', input)).body as ExecuteResult).ok).toBe(false);
      expect((await posts()).length).toBe(posted);
      expect(await adminSql(`select 1 from public.payment_requests where connector_id = $1 and status = 'creating'`, [rzp.id])).toHaveLength(1);
    } finally {
      await adminJson('/__mock/razorpay/qr-omit-amount', { on: false });
    }
  });
});
