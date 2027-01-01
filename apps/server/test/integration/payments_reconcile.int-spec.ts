// Track H Task 8: the payment reconcile job (`payments.reconcile`), against the mocks of scripts/mocks/routes/{razorpay,cashfree}.mjs
// and their fault injection. It resolves `creating` and `duplicate_unresolved` requests and polls open ones by LOOKUP only (never a
// create), through the executor's guarded transport and circuit breaker, and applies through the webhook's own apply path.
// UNVERIFIED against the real providers: the lookup answers (A3 list by reference_id, A5 GET /orders/{order_id}).
import { randomUUID } from 'node:crypto';
import type { ExecuteResult, TableDTO } from '@wb/types';
import { PaymentStatusApplier } from '../../src/modules/integrations/payments/payment-apply';
import { PaymentReconcileJob } from '../../src/modules/integrations/payments/reconcile.job';
import { PaymentsWebhookLimiter } from '../../src/modules/integrations/payments/webhook.limiter';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { drainQueue } from '../support/jobs';
import { type Mocks, startMocks } from '../support/mocks';

const RZP_KEY_ID = 'rzp_test_AbCdEf123456';
const RZP_API_SECRET = 'rzp_sec_Zx9+q/w e!';
const CF_SECRET = 'cf_sec_Zx9+q/w e!SENTINEL';
const SBX = '/cashfree-sandbox/pg';
const URL_OF = (id: string) => `/v1/integrations/webhooks/${id}`;

interface Delivery {
  rawBody: string;
  headers: Record<string, string>;
}
interface Conn {
  id: string;
  key: string;
}

describe('[integrations] payment reconcile', () => {
  let t: TestApp;
  let mocks: Mocks;
  let limiter: PaymentsWebhookLimiter;
  let ws: string;
  let otherWs: string;
  let rzp: Conn & { whSecret: string };
  let rzpOther: Conn & { whSecret: string };
  let cf: Conn & { keyId: string };
  const uid = () => randomUUID().replace(/-/g, '').slice(0, 10);
  const admin = async (path: string, body?: unknown, method = 'POST') => fetch(`${mocks.url}${path}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const adminJson = async <T = unknown>(path: string, body?: unknown): Promise<T> => (await admin(path, body)).json() as Promise<T>;

  // ---- installs -------------------------------------------------------------------------------------------------------
  const installRzp = async (w: string): Promise<Conn & { whSecret: string }> => {
    const r = await as('alice').post(`/v1/workspaces/${w}/payments/connectors`).send({ provider: 'razorpay', environment: 'sandbox', name: 'Razorpay', keyId: `${RZP_KEY_ID}${uid()}`.slice(0, 40), secret: RZP_API_SECRET });
    expect(r.status).toBe(201);
    const [c] = await adminSql<{ key: string }>(`select key from public.connectors where id = $1`, [r.body.id]);
    return { id: r.body.id as string, key: c.key, whSecret: r.body.webhook.secret as string };
  };
  const installCf = async (w: string): Promise<Conn & { keyId: string }> => {
    const keyId = `CF${uid()}`;
    const r = await as('alice').post(`/v1/workspaces/${w}/payments/connectors`).send({ provider: 'cashfree', environment: 'sandbox', name: `CF ${keyId}`, keyId, secret: CF_SECRET });
    expect(r.status).toBe(201);
    const [c] = await adminSql<{ key: string }>(`select key from public.connectors where id = $1`, [r.body.id]);
    return { id: r.body.id as string, key: c.key, keyId };
  };

  // ---- deliveries -----------------------------------------------------------------------------------------------------
  const post = (connectorId: string, d: { rawBody: string; headers: Record<string, string> }) => t.http.post(URL_OF(connectorId)).set(d.headers).send(d.rawBody);
  const rzpDeliver = (linkId: string, extra: Record<string, unknown> = {}, secret = rzp.whSecret): Promise<Delivery> =>
    adminJson<Delivery>('/__mock/razorpay/deliver', { secret, linkId, event: 'payment_link.paid', ...extra });
  const cfDeliver = (orderId: string, extra: Record<string, unknown> = {}, secret = CF_SECRET): Promise<Delivery> => adminJson<Delivery>('/__mock/cashfree/deliver', { secret, orderId, ...extra });

  // ---- payment requests -----------------------------------------------------------------------------------------------
  const E = '/v1/integrations/execute';
  const run = (c: Conn, op: string, inputs: Record<string, unknown>, over: Record<string, unknown> = {}) => as('alice').post(E).send({ workspace_id: ws, operation: `${c.key}.${op}`, inputs, ...over });
  interface Req {
    requestId: string;
    ref: string;
    providerId: string | null;
  }
  const reqOf = async (requestId: string): Promise<Req> => {
    const [r] = await adminSql<{ provider_reference: string; provider_id: string | null }>(`select provider_reference, provider_id from public.payment_requests where id = $1`, [requestId]);
    return { requestId, ref: r.provider_reference, providerId: r.provider_id };
  };
  const link = async (over: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): Promise<Req> => {
    const r = await run(rzp, 'create_payment_link', { reference: `ref-${randomUUID()}`, amountMinor: 50_000, description: 'Booking 42', customer: { name: 'Asha Rao', email: 'asha@example.test', contact: '+919000000019' }, ...over }, extra);
    expect(r.status).toBe(200);
    expect((r.body as ExecuteResult).ok).toBe(true);
    return reqOf(((r.body as ExecuteResult).output as { requestId: string }).requestId);
  };
  const rzpPay = (linkId: string, amount: number) => admin(`/__mock/razorpay/pay/${linkId}`, { amount });
  const terminal = async (): Promise<string> => {
    const cfId = `cf${uid()}`;
    expect((await admin('/__mock/cashfree/terminals', { cf_terminal_id: cfId, client_id: cf.keyId, terminal_status: 'ACTIVE', terminal_phone_no: '9000000008' })).status).toBe(201);
    const r = await as('alice').post(`/v1/workspaces/${ws}/payments/terminals/import`).send({ connectorId: cf.id, cfTerminalId: cfId });
    expect(r.status).toBe(201);
    return r.body.id as string;
  };
  const order = async (terminalId?: string, extra: Record<string, unknown> = {}): Promise<Req> => {
    const tid = terminalId ?? (await terminal());
    const r = await run(cf, 'create_terminal_qr', { reference: `ref-${randomUUID()}`, terminalId: tid, amountMinor: 12_345, customer: { id: 'cust_1', phone: '9000000019', name: 'Asha Rao', email: 'asha@example.test' }, note: 'Trip fare 42' }, extra);
    expect(r.status).toBe(200);
    expect((r.body as ExecuteResult).ok).toBe(true);
    return reqOf(((r.body as ExecuteResult).output as { requestId: string }).requestId);
  };
  const cfPay = (orderId: string, amount: number) => admin(`/__mock/cashfree/pay/${orderId}`, { amount, utr: 'UTR777' });

  interface Row {
    status: string;
    amount_paid_minor: string;
    row_id: string | null;
    updated_at: Date;
  }
  const reqRow = async (id: string): Promise<Row> => (await adminSql<Row>(`select status, amount_paid_minor, row_id, updated_at from public.payment_requests where id = $1`, [id]))[0];
  const events = (connectorId: string) =>
    adminSql<{ event_key: string; outcome: string; request_id: string | null; payload: Record<string, unknown> }>(`select event_key, outcome, request_id, payload from public.payment_events where connector_id = $1 order by received_at, id`, [connectorId]);
  const eventCount = async (connectorId: string) => (await events(connectorId)).length;
  const notices = async (w = ws) => (await adminSql<{ n: number }>(`select count(*)::int n from public.notifications where workspace_id = $1 and kind = 'notify'`, [w]))[0].n;

  // ---- a bound table --------------------------------------------------------------------------------------------------
  interface Bound {
    table: TableDTO;
    rowId: string;
    col: Record<'status' | 'amount' | 'paidAt' | 'url' | 'name', string>;
  }
  const bound = async (c: Conn, opts: { mismatch?: boolean } = {}): Promise<Bound> => {
    const choices = ['created', 'partially_paid', 'paid', 'expired', 'cancelled'].map((v) => ({ value: v, label: v }));
    const table = await makeTable(ws, 'alice', `pay_${uid()}`, [
      colReq('text', { key: 'name', label: 'name' }),
      colReq('single_select', { key: 'pay_status', label: 'status', options: { choices } }),
      colReq('number', { key: 'paid_amount', label: 'paid' }),
      colReq('datetime', { key: 'paid_on', label: 'paid on' }),
      colReq('url', { key: 'pay_url', label: 'url' }),
    ]);
    const id = (key: string) => (table.columns as { id: string; key: string }[]).find((x) => x.key === key)!.id;
    const col = { status: id('pay_status'), amount: id('paid_amount'), paidAt: id('paid_on'), url: id('pay_url'), name: id('name') };
    const r = await as('alice').post(`/v1/tables/${table.id}/rows`).send({ values: { name: 'Driver' } });
    expect(r.status).toBeLessThan(300);
    // a type-mismatched binding points the amount at the name (text) column
    const map = { status: col.status, amountPaid: opts.mismatch ? col.name : col.amount, paidAt: col.paidAt, paymentUrl: col.url };
    await adminSql(`insert into public.payment_bindings (workspace_id, connector_id, table_id, column_map, status_map) values ($1, $2, $3, $4::jsonb, '{}'::jsonb)`, [ws, c.id, table.id, JSON.stringify(map)]);
    return { table, rowId: r.body.id as string, col };
  };
  const rowOf = async (b: Bound) => ((await as('alice').get(`/v1/tables/${b.table.id}/rows/${b.rowId}`)).body.row as { values: Record<string, unknown>; version: number });
  const history = (b: Bound) => adminSql<{ origin: string; actor_id: string | null; run_id: string | null }>(`select origin, actor_id, run_id from public.row_history where table_id = $1 and row_id = $2 order by created_at, id`, [b.table.id, b.rowId]);

  // ---- reconcile helpers ----------------------------------------------------------------------------------------------
  const POST_LINKS = '/razorpay/v1/payment_links/';
  /** Runs one reconcile job for the connector (a key of its own, so the tick's 5-minute bucket never swallows it) and drains it. */
  const reconcile = async (c: Conn, w = ws): Promise<{ status: string; result: Record<string, number | string> | null }> => {
    const key = `test:reconcile:${randomUUID()}`;
    await adminSql(`select private.wb_enqueue_once($1::uuid, 'wb_jobs', 'payments.reconcile', $2, jsonb_build_object('connectorId', $3::text), now())`, [w, key, c.id]);
    await drainQueue('wb_jobs', { ignoreDelay: true });
    const [j] = await adminSql<{ status: string; result: Record<string, number | string> | null }>(`select status, result from public.jobs where workspace_id = $1 and idempotency_key = $2`, [w, key]);
    return j;
  };
  /** Makes a request old enough and due (the job leaves anything younger than two minutes, and leases what it looked at). */
  const due = (id: string, ageSeconds = 600) => adminSql(`update public.payment_requests set created_at = now() - make_interval(secs => $2), reconcile_after = null, reconcile_attempts = 0 where id = $1`, [id, ageSeconds]);
  const recon = async (id: string) => (await adminSql<{ reconcile_attempts: number; reconcile_after: Date | null; status: string; provider_id: string | null; payment_url: string | null }>(`select reconcile_attempts, reconcile_after, status, provider_id, payment_url from public.payment_requests where id = $1`, [id]))[0];
  const gets = async (path: string) => ((await mocks.requests(path)) as { method: string }[]).filter((r) => r.method === 'GET');
  const posts = async (path: string) => ((await mocks.requests(path)) as { method: string }[]).filter((r) => r.method === 'POST');
  const links = async () => ((await (await admin('/__mock/razorpay/links', undefined, 'GET')).json()) as { links: { id: string }[] }).links;
  const reconcileEvents = async (c: Conn) => (await events(c.id)).filter((e) => e.event_key.startsWith('reconcile:'));
  const writes = async (b: Bound) => (await history(b)).filter((h) => h.origin === 'api').length;

  const PINNED = ['RAZORPAY_API_BASE', 'CASHFREE_SANDBOX_API_BASE', 'CASHFREE_API_BASE'] as const;
  const prevEnv: Partial<Record<(typeof PINNED)[number], string | undefined>> = {};
  beforeAll(async () => {
    mocks = await startMocks();
    // the job's native Razorpay transport reads the provider base lazily from process.env: pin it to the mock (never the real API)
    for (const k of PINNED) prevEnv[k] = process.env[k];
    process.env.RAZORPAY_API_BASE = `${mocks.url}/razorpay/v1`;
    process.env.CASHFREE_SANDBOX_API_BASE = `${mocks.url}${SBX}`;
    process.env.CASHFREE_API_BASE = `${mocks.url}/cashfree/pg`;
    t = await createTestApp({
      env: {
        INTEGRATIONS_ALLOW_PRIVATE: 'true',
        RAZORPAY_API_BASE: `${mocks.url}/razorpay/v1`,
        CASHFREE_SANDBOX_API_BASE: `${mocks.url}${SBX}`,
        CASHFREE_API_BASE: `${mocks.url}/cashfree/pg`,
        PAYMENTS_ALLOW_LIVE: 'false',
        PAYMENTS_WEBHOOK_MAX_AGE_SECONDS: '600',
        BUILDER_URL: 'https://builder.example.test',
      },
    });
    limiter = t.app.get(PaymentsWebhookLimiter);
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    otherWs = (await makeWorkspace('alice')).id;
  });
  beforeEach(async () => {
    // fresh connectors per test: payment_events is append-only, so counts must start from zero
    rzp = await installRzp(ws);
    rzpOther = await installRzp(otherWs);
    cf = await installCf(ws);
  });
  afterEach(async () => {
    await mocks.reset();
    limiter.reset();
    await adminSql(`delete from public.integration_rate where workspace_id = any($1::uuid[])`, [[ws, otherWs]]);
    await adminSql(`delete from public.circuit_breakers where workspace_id = any($1::uuid[])`, [[ws, otherWs]]);
    await adminSql(`delete from public.rate_buckets where workspace_id = any($1::uuid[]) and bucket_key like 'integrations:%'`, [[ws, otherWs]]);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
    await mocks?.close();
    for (const k of PINNED) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
  });

  describe('razorpay', () => {
    test('[integrations] a missed webhook: reconcile applies paid once, writes the row once, and a later webhook is stale', async () => {
      const b = await bound(rzp);
      const p = await link({}, { row_ref: { table_id: b.table.id, row_id: b.rowId } });
      await rzpPay(p.providerId!, 50_000); // the provider is paid; no webhook ever arrived
      const before = await writes(b);
      await due(p.requestId);
      const j = await reconcile(rzp);
      expect(j.status).toBe('done');
      expect(await reqRow(p.requestId)).toMatchObject({ status: 'paid', amount_paid_minor: '50000' });
      const ev = await reconcileEvents(rzp);
      expect(ev).toHaveLength(1);
      expect(ev[0]).toMatchObject({ event_key: `reconcile:${p.requestId}:paid:50000`, outcome: 'applied', request_id: p.requestId, payload: { source: 'reconcile', status: 'paid', paidMinor: 50_000 } });
      expect((await rowOf(b)).values).toMatchObject({ pay_status: 'paid', paid_amount: 500 });
      expect(await writes(b)).toBe(before + 1);
      // a second job finds the request terminal and does nothing; a late webhook changes nothing either
      await reconcile(rzp);
      const wh = await post(rzp.id, await rzpDeliver(p.providerId!));
      expect(wh.status).toBe(200);
      expect((await events(rzp.id)).filter((e) => e.outcome === 'applied')).toHaveLength(1);
      expect(await writes(b)).toBe(before + 1);
      expect(await reqRow(p.requestId)).toMatchObject({ status: 'paid', amount_paid_minor: '50000' });
    });

    test('[integrations] a webhook first, then reconcile: no second apply, no lookup of a terminal request', async () => {
      const p = await link();
      await rzpPay(p.providerId!, 50_000);
      expect((await post(rzp.id, await rzpDeliver(p.providerId!))).status).toBe(200);
      await due(p.requestId);
      const before = (await gets(POST_LINKS + p.providerId)).length;
      await reconcile(rzp);
      expect(await reconcileEvents(rzp)).toHaveLength(0);
      expect((await events(rzp.id)).filter((e) => e.outcome === 'applied')).toHaveLength(1);
      expect((await gets(POST_LINKS + p.providerId)).length).toBe(before);
    });

    test('[integrations] a webhook and a reconcile racing for the same state write the row once', async () => {
      const b = await bound(rzp);
      const p = await link({}, { row_ref: { table_id: b.table.id, row_id: b.rowId } });
      await rzpPay(p.providerId!, 50_000);
      await due(p.requestId);
      const before = await writes(b);
      const d = await rzpDeliver(p.providerId!);
      const [wh] = await Promise.all([post(rzp.id, d), reconcile(rzp)]);
      expect(wh.status).toBe(200);
      expect((await events(rzp.id)).filter((e) => e.outcome === 'applied')).toHaveLength(1);
      expect(await writes(b)).toBe(before + 1);
      expect(await reqRow(p.requestId)).toMatchObject({ status: 'paid', amount_paid_minor: '50000' });
    });

    test('[integrations] a creating request whose create answer was lost is adopted by lookup, never re-created', async () => {
      const b = await bound(rzp);
      await mocks.fault({ method: 'POST', path: POST_LINKS, drop: true, times: 1 });
      const reference = `ref-${randomUUID()}`;
      const r = await run(rzp, 'create_payment_link', { reference, amountMinor: 50_000, description: 'Booking', customer: { contact: '+919000000019' } }, { row_ref: { table_id: b.table.id, row_id: b.rowId } });
      expect(r.body).toMatchObject({ ok: false, responseClass: 'unknown' });
      const [pending] = await adminSql<{ id: string }>(`select id from public.payment_requests where connector_id = $1 and reference = $2`, [rzp.id, reference]);
      expect((await recon(pending.id)).status).toBe('creating');
      await due(pending.id);
      await reconcile(rzp);
      const [l] = await links();
      expect(await recon(pending.id)).toMatchObject({ status: 'created', provider_id: l.id });
      expect((await recon(pending.id)).payment_url).toBeTruthy();
      expect(await posts(POST_LINKS)).toHaveLength(1); // the lost create; reconcile only read
      expect(await links()).toHaveLength(1);
      expect((await events(rzp.id)).map((e) => e.event_key)).toContain(`reconcile:adopt:${pending.id}`);
      expect((await rowOf(b)).values.pay_url).toBe((await recon(pending.id)).payment_url);
      // the caller's own retry of the create now answers the adopted link and posts nothing
      const again = await run(rzp, 'create_payment_link', { reference, amountMinor: 50_000, description: 'Booking', customer: { contact: '+919000000019' } }, { row_ref: { table_id: b.table.id, row_id: b.rowId } });
      expect(again.body.ok).toBe(true);
      expect(await posts(POST_LINKS)).toHaveLength(1);
    });

    test('[integrations] a creating request with no link at the provider (definitive none) becomes error and nothing is created', async () => {
      await mocks.fault({ method: 'POST', path: POST_LINKS, status: 504, times: 1 }); // the provider never applied it
      const reference = `ref-${randomUUID()}`;
      const r = await run(rzp, 'create_payment_link', { reference, amountMinor: 50_000, description: 'Booking', customer: { contact: '+919000000019' } });
      expect(r.body).toMatchObject({ ok: false, responseClass: 'unknown' }); // a 502/504 on a create is unknown, never auto-retried
      const [pending] = await adminSql<{ id: string }>(`select id from public.payment_requests where connector_id = $1 and reference = $2`, [rzp.id, reference]);
      await due(pending.id);
      const j = await reconcile(rzp);
      expect(j.status).toBe('done');
      expect((await recon(pending.id)).status).toBe('error');
      expect(await posts(POST_LINKS)).toHaveLength(1);
      expect(await links()).toHaveLength(0);
      expect((await events(rzp.id)).map((e) => e.event_key)).toContain(`reconcile:none:${pending.id}`);
      expect(await notices()).toBeGreaterThan(0);
    });

    test('[integrations] an error request with a duplicate_unresolved event is resolved by lookup: found adopts, none stays error', async () => {
      const lost = async () => {
        await mocks.fault({ method: 'POST', path: POST_LINKS, drop: true, times: 1 });
        const input = { reference: `ref-${randomUUID()}`, amountMinor: 50_000, description: 'Booking', customer: { contact: '+919000000019' } };
        await run(rzp, 'create_payment_link', input);
        await mocks.fault({ method: 'GET', path: POST_LINKS, status: 200, times: 2, body: { payment_links: [] } }); // the lookups lie
        const r = await run(rzp, 'create_payment_link', input);
        expect(r.body).toMatchObject({ ok: false, responseClass: 'permanent' });
        const [row] = await adminSql<{ id: string; status: string }>(`select id, status from public.payment_requests where connector_id = $1 and reference = $2`, [rzp.id, input.reference]);
        expect(row.status).toBe('error');
        return row.id;
      };
      const id = await lost();
      await due(id);
      await reconcile(rzp);
      const [l] = await links();
      expect(await recon(id)).toMatchObject({ status: 'created', provider_id: l.id });
      expect(await posts(POST_LINKS)).toHaveLength(2); // the lost create and the caller's retry (a 400 duplicate); reconcile posted nothing
      // none: the link is gone from the provider; the request stays error, attempts count, nothing is created
      await mocks.reset();
      const id2 = await lost();
      await admin('/__mock/razorpay/links', undefined, 'DELETE');
      await due(id2);
      const before = (await posts(POST_LINKS)).length;
      await reconcile(rzp);
      expect(await recon(id2)).toMatchObject({ status: 'error', reconcile_attempts: 1 });
      expect((await posts(POST_LINKS)).length).toBe(before);
    });

    test('[integrations] a failing lookup (502) backs the request off with an attempt count, a 429 backs it off without one; a later lookup resolves it', async () => {
      const p = await link();
      await rzpPay(p.providerId!, 50_000);
      await due(p.requestId);
      await mocks.fault({ method: 'GET', path: `${POST_LINKS}${p.providerId}`, status: 502, times: 1 });
      await reconcile(rzp);
      const first = await recon(p.requestId);
      expect(first).toMatchObject({ status: 'created', reconcile_attempts: 1 });
      expect(first.reconcile_after!.getTime()).toBeGreaterThan(Date.now() + 60_000); // backed off
      // not due again until the backoff passes: a job right away leaves it alone
      const reads = (await gets(`${POST_LINKS}${p.providerId}`)).length;
      await reconcile(rzp);
      expect((await gets(`${POST_LINKS}${p.providerId}`)).length).toBe(reads);
      await adminSql(`update public.payment_requests set reconcile_after = now() - interval '1 second' where id = $1`, [p.requestId]);
      await mocks.fault({ method: 'GET', path: `${POST_LINKS}${p.providerId}`, status: 429, times: 1 });
      await reconcile(rzp);
      // a provider 429 is a throttle, not a failed lookup: no attempt is counted and the request waits a few minutes
      const throttled = await recon(p.requestId);
      expect(throttled.reconcile_attempts).toBe(1);
      expect(throttled.reconcile_after!.getTime()).toBeGreaterThan(Date.now() + 240_000);
      expect(throttled.reconcile_after!.getTime()).toBeLessThan(Date.now() + 360_000);
      await adminSql(`update public.payment_requests set reconcile_after = now() - interval '1 second' where id = $1`, [p.requestId]);
      await reconcile(rzp);
      expect(await recon(p.requestId)).toMatchObject({ status: 'paid', reconcile_attempts: 0 });
    });

    test('[integrations] the attempt cap and the staleness horizon leave a request alone', async () => {
      const capped = await link();
      const old = await link();
      const young = await link();
      for (const p of [capped, old, young]) await rzpPay(p.providerId!, 50_000);
      await due(capped.requestId);
      await adminSql(`update public.payment_requests set reconcile_attempts = 10 where id = $1`, [capped.requestId]);
      await due(old.requestId, 200 * 86400);
      await due(young.requestId, 30);
      const j = await reconcile(rzp);
      expect(j.status).toBe('done');
      for (const p of [capped, old, young]) expect((await recon(p.requestId)).status).toBe('created');
      expect(await gets(POST_LINKS + capped.providerId)).toHaveLength(0);
      expect(await gets(POST_LINKS + old.providerId)).toHaveLength(0);
      expect(await gets(POST_LINKS + young.providerId)).toHaveLength(0);
    });

    test('[integrations] an unpaid link past its expiry that the provider still shows open is expired by the sweep; paid never goes back', async () => {
      const p = await link();
      await due(p.requestId);
      await adminSql(`update public.payment_requests set expires_at = now() - interval '10 minutes' where id = $1`, [p.requestId]);
      await reconcile(rzp);
      expect(await reqRow(p.requestId)).toMatchObject({ status: 'expired', amount_paid_minor: '0' });
      expect((await reconcileEvents(rzp)).map((e) => e.event_key)).toEqual([`reconcile:${p.requestId}:expired:0`]);
      // a paid request is never downgraded: even a provider that now says expired changes nothing
      const q = await link();
      await rzpPay(q.providerId!, 50_000);
      expect((await post(rzp.id, await rzpDeliver(q.providerId!))).status).toBe(200);
      await admin(`/__mock/razorpay/expire/${q.providerId}`);
      await due(q.requestId);
      await reconcile(rzp);
      expect(await reqRow(q.requestId)).toMatchObject({ status: 'paid', amount_paid_minor: '50000' });
    });

    test('[integrations] an open circuit skips the lookups with no attempt counted; a closed one resumes', async () => {
      const p = await link();
      await rzpPay(p.providerId!, 50_000);
      await due(p.requestId);
      await adminSql(`insert into public.circuit_breakers (workspace_id, operation_key, state, consecutive_failures, opened_at) values ($1, $2, 'open', 5, now())`, [ws, `${rzp.key}.fetch_payment_link`]);
      const j = await reconcile(rzp);
      expect(j.status).toBe('done');
      expect(await recon(p.requestId)).toMatchObject({ status: 'created', reconcile_attempts: 0 });
      expect(await gets(POST_LINKS + p.providerId)).toHaveLength(0);
      await adminSql(`update public.circuit_breakers set opened_at = now() - interval '5 minutes' where workspace_id = $1`, [ws]);
      await adminSql(`update public.payment_requests set reconcile_after = null where id = $1`, [p.requestId]);
      await reconcile(rzp);
      expect((await recon(p.requestId)).status).toBe('paid');
    });

    test('[integrations] the rate limit skips the rest of the batch for that operation, with no attempt counted', async () => {
      const p = await link();
      const q = await link();
      for (const x of [p, q]) {
        await rzpPay(x.providerId!, 50_000);
        await due(x.requestId);
      }
      const [op] = await adminSql<{ id: string }>(`select o.id from public.connector_operations o where o.connector_id = $1 and o.key = 'fetch_payment_link'`, [rzp.id]);
      await adminSql(`insert into public.rate_buckets (workspace_id, bucket_key, tokens, updated_at) values ($1, $2, 0, now() + interval '1 hour') on conflict (workspace_id, bucket_key) do update set tokens = 0, updated_at = now() + interval '1 hour'`, [ws, `integrations:${op.id}`]);
      const j = await reconcile(rzp);
      expect(j.status).toBe('done');
      for (const x of [p, q]) expect(await recon(x.requestId)).toMatchObject({ status: 'created', reconcile_attempts: 0 });
      expect(await gets(POST_LINKS + p.providerId)).toHaveLength(0);
    });

    test('[integrations] one bad row never aborts the batch, and every row is scoped to its connector and workspace', async () => {
      const good = await link();
      const bad = await link();
      const other = await (async () => {
        const r = await as('alice').post(E).send({ workspace_id: otherWs, operation: `${rzpOther.key}.create_payment_link`, inputs: { reference: `ref-${randomUUID()}`, amountMinor: 50_000, description: 'Booking', customer: { contact: '+919000000019' } } });
        expect((r.body as ExecuteResult).ok).toBe(true);
        return reqOf(((r.body as ExecuteResult).output as { requestId: string }).requestId);
      })();
      await rzpPay(good.providerId!, 50_000);
      await rzpPay(other.providerId!, 50_000);
      await adminSql(`update public.payment_requests set provider_id = 'plink_gone' where id = $1`, [bad.requestId]); // the provider has no such link: its lookup fails
      for (const x of [good, bad, other]) await due(x.requestId);
      // the job of workspace one runs first; another workspace's request must not be touched by it
      await reconcile(rzp);
      expect(await recon(good.requestId)).toMatchObject({ status: 'paid' });
      expect(await recon(bad.requestId)).toMatchObject({ status: 'created', reconcile_attempts: 1 });
      expect((await recon(other.requestId)).status).toBe('created');
      await reconcile(rzpOther, otherWs);
      expect((await recon(other.requestId)).status).toBe('paid');
      expect((await events(rzpOther.id)).every((e) => e.request_id === other.requestId)).toBe(true);
    });

    test('[integrations] a deleted connector is skipped without error', async () => {
      const key = `test:reconcile:${randomUUID()}`;
      const gone = await installRzp(ws);
      await adminSql(`select private.wb_enqueue_once($1::uuid, 'wb_jobs', 'payments.reconcile', $2, jsonb_build_object('connectorId', $3::text), now())`, [ws, key, gone.id]);
      await adminSql(`delete from public.connectors where id = $1`, [gone.id]);
      await drainQueue('wb_jobs', { ignoreDelay: true });
      const [j] = await adminSql<{ status: string; result: { skipped?: string } | null }>(`select status, result from public.jobs where workspace_id = $1 and idempotency_key = $2`, [ws, key]);
      expect(j.status).toBe('done');
      expect(j.result).toMatchObject({ skipped: 'no_connector' });
    });

    test('[integrations] reconcile events carry only the allowlisted fields: no contact data, no secret', async () => {
      const p = await link();
      await rzpPay(p.providerId!, 50_000);
      await due(p.requestId);
      await reconcile(rzp);
      const dump = JSON.stringify(await events(rzp.id));
      expect(dump).not.toMatch(/asha|9000000019|@example|rzp_sec|secret|short_url/i);
      const calls = JSON.stringify(await adminSql(`select * from public.integration_calls where workspace_id = $1 and operation_key like '%fetch_payment_link'`, [ws]));
      expect(calls).not.toMatch(/rzp_sec|9000000019|asha@/i);
    });

    test('[integrations] the cron tick enqueues one job per connector with work, once per 5-minute bucket, and a drain applies it', async () => {
      const p = await link();
      await rzpPay(p.providerId!, 50_000);
      await due(p.requestId);
      // the second tick must fall in the first one's 5-minute bucket: retry the pair when a boundary fell between them
      const bucket = async () => (await adminSql<{ b: string }>(`select floor(extract(epoch from now()) / 300)::text b`))[0].b;
      let n1 = 0;
      let n2 = 0;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const b0 = await bucket();
        n1 = (await adminSql<{ n: number }>(`select private.enqueue_payment_reconcile() n`))[0].n;
        n2 = (await adminSql<{ n: number }>(`select private.enqueue_payment_reconcile() n`))[0].n;
        if ((await bucket()) === b0) break;
        await adminSql(`delete from public.jobs where workspace_id = $1 and kind = 'payments.reconcile' and idempotency_key like $2`, [ws, `payments.reconcile:${rzp.id}:%`]);
      }
      expect(n1).toBeGreaterThanOrEqual(1);
      expect(n2).toBe(0);
      const jobs = await adminSql<{ n: number }>(`select count(*)::int n from public.jobs where workspace_id = $1 and kind = 'payments.reconcile' and idempotency_key like $2`, [ws, `payments.reconcile:${rzp.id}:%`]);
      expect(jobs[0].n).toBe(1);
      await drainQueue('wb_jobs', { ignoreDelay: true });
      expect((await recon(p.requestId)).status).toBe('paid');
    });

    // ---- review fixes (Task 8, Opus) ---------------------------------------------------------------------------------
    const lostRzp = async (): Promise<{ id: string; ref: string; input: Record<string, unknown> }> => {
      await mocks.fault({ method: 'POST', path: POST_LINKS, drop: true, times: 1 });
      const input = { reference: `ref-${randomUUID()}`, amountMinor: 50_000, description: 'Booking', customer: { contact: '+919000000019' } };
      await run(rzp, 'create_payment_link', input);
      const [r] = await adminSql<{ id: string; provider_reference: string }>(`select id, provider_reference from public.payment_requests where connector_id = $1 and reference = $2`, [rzp.id, input.reference]);
      return { id: r.id, ref: r.provider_reference, input };
    };
    const enqueue = (c: Conn) => adminSql(`select private.wb_enqueue_once($1::uuid, 'wb_jobs', 'payments.reconcile', $2, jsonb_build_object('connectorId', $3::text), now())`, [ws, `test:reconcile:${randomUUID()}`, c.id]);

    test('[integrations] a provider 429 is not an attempt: the row backs off for minutes and the rest of the batch for that operation is not looked at', async () => {
      const p = await link();
      const q = await link();
      for (const x of [p, q]) {
        await rzpPay(x.providerId!, 50_000);
        await due(x.requestId);
        await mocks.fault({ method: 'GET', path: `${POST_LINKS}${x.providerId}`, status: 429, times: 1 });
      }
      const j = await reconcile(rzp);
      expect(j.status).toBe('done');
      const rows = [await recon(p.requestId), await recon(q.requestId)];
      for (const r of rows) expect(r).toMatchObject({ status: 'created', reconcile_attempts: 0 });
      expect((await gets(`${POST_LINKS}${p.providerId}`)).length + (await gets(`${POST_LINKS}${q.providerId}`)).length).toBe(1);
      expect(rows.some((r) => r.reconcile_after!.getTime() > Date.now() + 240_000 && r.reconcile_after!.getTime() < Date.now() + 360_000)).toBe(true);
    });

    test('[integrations] the 10th failed lookup sends exactly one notice; later jobs and ticks send none', async () => {
      const p = await link();
      await due(p.requestId);
      await adminSql(`update public.payment_requests set reconcile_attempts = 9 where id = $1`, [p.requestId]);
      const before = await notices();
      await mocks.fault({ method: 'GET', path: `${POST_LINKS}${p.providerId}`, status: 502, times: 5 });
      await reconcile(rzp);
      expect((await recon(p.requestId)).reconcile_attempts).toBe(10);
      expect(await notices()).toBe(before + 1);
      expect((await reconcileEvents(rzp)).filter((e) => e.event_key === `reconcile:giveup:${p.requestId}`)).toHaveLength(1);
      await adminSql(`update public.payment_requests set reconcile_after = null where id = $1`, [p.requestId]);
      await adminSql(`select private.enqueue_payment_reconcile()`);
      await reconcile(rzp);
      await drainQueue('wb_jobs', { ignoreDelay: true });
      expect(await notices()).toBe(before + 1);
      expect((await recon(p.requestId)).reconcile_attempts).toBe(10);
    });

    test('[integrations] a leased batch is skipped by an overlapping job and re-claimed once the lease has expired; two jobs never process a row twice', async () => {
      const p = await link();
      await rzpPay(p.providerId!, 50_000);
      await due(p.requestId);
      await adminSql(`update public.payment_requests set reconcile_after = now() + interval '10 minutes' where id = $1`, [p.requestId]); // leased by a running job
      await reconcile(rzp);
      expect(await gets(`${POST_LINKS}${p.providerId}`)).toHaveLength(0);
      expect((await recon(p.requestId)).status).toBe('created');
      await adminSql(`update public.payment_requests set reconcile_after = now() - interval '1 second' where id = $1`, [p.requestId]); // the lease expired
      await enqueue(rzp);
      await enqueue(rzp);
      await drainQueue('wb_jobs', { ignoreDelay: true });
      expect((await recon(p.requestId)).status).toBe('paid');
      expect(await gets(`${POST_LINKS}${p.providerId}`)).toHaveLength(1);
      expect((await reconcileEvents(rzp)).filter((e) => e.event_key.startsWith(`reconcile:${p.requestId}:`))).toHaveLength(1);
    });

    test('[integrations] a partially paid request is polled: the cumulative amount rises, then it ends paid', async () => {
      const b = await bound(rzp);
      const p = await link({ allowPartial: true, minFirstPartialMinor: 10_000 }, { row_ref: { table_id: b.table.id, row_id: b.rowId } });
      await rzpPay(p.providerId!, 20_000);
      await due(p.requestId);
      await reconcile(rzp);
      expect(await reqRow(p.requestId)).toMatchObject({ status: 'partially_paid', amount_paid_minor: '20000' });
      expect((await rowOf(b)).values).toMatchObject({ pay_status: 'partially_paid', paid_amount: 200 });
      await rzpPay(p.providerId!, 10_000);
      await adminSql(`update public.payment_requests set reconcile_after = null where id = $1`, [p.requestId]);
      await reconcile(rzp);
      expect(await reqRow(p.requestId)).toMatchObject({ status: 'partially_paid', amount_paid_minor: '30000' });
      await rzpPay(p.providerId!, 20_000);
      await adminSql(`update public.payment_requests set reconcile_after = null where id = $1`, [p.requestId]);
      await reconcile(rzp);
      expect(await reqRow(p.requestId)).toMatchObject({ status: 'paid', amount_paid_minor: '50000' });
      expect((await rowOf(b)).values).toMatchObject({ pay_status: 'paid', paid_amount: 500 });
    });

    test('[integrations] an underpaid answer found by reconcile changes nothing and notifies once, however often it is polled', async () => {
      const p = await link();
      await due(p.requestId);
      const [l] = await links();
      const under = { ...l, id: p.providerId, status: 'paid', amount: 50_000, amount_paid: 20_000, reference_id: p.ref };
      const before = await notices();
      for (let i = 0; i < 2; i += 1) {
        await mocks.fault({ method: 'GET', path: `${POST_LINKS}${p.providerId}`, status: 200, times: 1, body: under });
        await reconcile(rzp);
        await adminSql(`update public.payment_requests set reconcile_after = null where id = $1`, [p.requestId]);
      }
      expect(await reqRow(p.requestId)).toMatchObject({ status: 'created', amount_paid_minor: '0' });
      expect((await reconcileEvents(rzp)).map((e) => e.outcome)).toEqual(['underpaid']);
      expect(await notices()).toBe(before + 1);
    });

    test('[integrations] a failure inside one row rolls back only that row; the rest of the batch completes', async () => {
      const lost = await lostRzp();
      const good = await link();
      await rzpPay(good.providerId!, 50_000);
      for (const id of [lost.id, good.requestId]) await due(id);
      // on the prototype: the instance the job runs with is not necessarily the one `app.get` hands out
      const real = PaymentStatusApplier.prototype.apply;
      const spy = jest.spyOn(PaymentStatusApplier.prototype, 'apply').mockImplementation(function (this: PaymentStatusApplier, tx, input) {
        if (input.cur.id === lost.id) throw new Error('injected');
        return real.call(this, tx, input);
      });
      try {
        const j = await reconcile(rzp);
        expect(j.status).toBe('done');
        expect(j.result).toMatchObject({ failed: 1, applied: 1 });
      } finally {
        spy.mockRestore();
      }
      // the adopt writes of the failed row went with its savepoint
      expect(await recon(lost.id)).toMatchObject({ status: 'creating', provider_id: null });
      expect((await reconcileEvents(rzp)).map((e) => e.event_key)).toEqual([`reconcile:${good.requestId}:paid:50000`]);
      expect((await recon(good.requestId)).status).toBe('paid');
    });

    test('[integrations] the expiry sweep and a late paid webhook: the request ends paid', async () => {
      const p = await link();
      await due(p.requestId);
      await adminSql(`update public.payment_requests set expires_at = now() - interval '10 minutes' where id = $1`, [p.requestId]);
      await reconcile(rzp);
      expect((await reqRow(p.requestId)).status).toBe('expired');
      await rzpPay(p.providerId!, 50_000); // the payer paid after the sweep
      expect((await post(rzp.id, await rzpDeliver(p.providerId!))).status).toBe(200);
      expect(await reqRow(p.requestId)).toMatchObject({ status: 'paid', amount_paid_minor: '50000' });
      await due(p.requestId);
      await reconcile(rzp);
      expect(await reqRow(p.requestId)).toMatchObject({ status: 'paid', amount_paid_minor: '50000' });
    });

    test('[integrations] claims favour requests never looked at over a backlog of old ones, then rotate by the oldest due', async () => {
      const old1 = await link();
      const old2 = await link();
      const young = await link();
      for (const x of [old1, old2, young]) await rzpPay(x.providerId!, 50_000);
      await due(old1.requestId, 10 * 86_400);
      await due(old2.requestId, 10 * 86_400);
      await due(young.requestId, 600);
      await adminSql(`update public.payment_requests set reconcile_after = now() - interval '2 hours' where id = $1`, [old1.requestId]);
      await adminSql(`update public.payment_requests set reconcile_after = now() - interval '1 hour' where id = $1`, [old2.requestId]);
      const spy = jest.spyOn(PaymentReconcileJob.prototype, 'batchSize').mockReturnValue(1);
      try {
        await reconcile(rzp);
        expect(await recon(young.requestId)).toMatchObject({ status: 'paid' });
        expect((await recon(old1.requestId)).status).toBe('created');
        await reconcile(rzp);
        expect((await recon(old1.requestId)).status).toBe('paid'); // the oldest due goes next
        expect((await recon(old2.requestId)).status).toBe('created');
      } finally {
        spy.mockRestore();
      }
    });

    test('[integrations] a Razorpay reference lookup whose matching link has no id is a failed lookup, never "none" and never adopted', async () => {
      const lost = await lostRzp();
      await due(lost.id);
      await mocks.fault({ method: 'GET', path: POST_LINKS, status: 200, times: 1, body: { payment_links: [{ reference_id: lost.ref, status: 'created' }] } });
      await reconcile(rzp);
      expect(await recon(lost.id)).toMatchObject({ status: 'creating', provider_id: null, reconcile_attempts: 1 });
    });

  });

  describe('cashfree', () => {
    test('[integrations] a missed Cashfree webhook: reconcile applies paid from the order', async () => {
      const o = await order();
      await cfPay(o.ref, 123.45);
      await due(o.requestId);
      await reconcile(cf);
      expect(await reqRow(o.requestId)).toMatchObject({ status: 'paid', amount_paid_minor: '12345' });
      expect((await reconcileEvents(cf)).map((e) => e.event_key)).toEqual([`reconcile:${o.requestId}:paid:12345`]);
    });

    test('[integrations] a lost order answer: reconcile records the order, the caller retry resumes the QR step; no second order', async () => {
      const tid = await terminal();
      const input = { reference: `ref-${randomUUID()}`, terminalId: tid, amountMinor: 12_345, customer: { id: 'cust_1', phone: '9000000019', name: 'Asha Rao', email: 'asha@example.test' }, note: 'Trip fare 42' };
      await mocks.fault({ method: 'POST', path: `${SBX}/orders`, drop: true, times: 1 });
      const first = await run(cf, 'create_terminal_qr', input);
      expect(first.body).toMatchObject({ ok: false, responseClass: 'unknown' });
      const [pending] = await adminSql<{ id: string }>(`select id from public.payment_requests where connector_id = $1 and reference = $2`, [cf.id, input.reference]);
      await due(pending.id);
      await reconcile(cf);
      const mid = await recon(pending.id);
      expect(mid.status).toBe('creating'); // the QR step is the create's to finish
      expect(mid.provider_id).toBeTruthy();
      expect(await posts(`${SBX}/orders`)).toHaveLength(1);
      const done = await run(cf, 'create_terminal_qr', input);
      expect(done.body.ok).toBe(true);
      expect(await posts(`${SBX}/orders`)).toHaveLength(1);
      expect((await recon(pending.id)).status).toBe('created');
    });

    test('[integrations] a Cashfree order that does not exist (404 order_not_found) is a definitive none: the request becomes error', async () => {
      const tid = await terminal();
      const input = { reference: `ref-${randomUUID()}`, terminalId: tid, amountMinor: 12_345, customer: { id: 'cust_1', phone: '9000000019' }, note: 'Trip fare 42' };
      await mocks.fault({ method: 'POST', path: `${SBX}/orders`, status: 504, times: 1 });
      expect((await run(cf, 'create_terminal_qr', input)).body.ok).toBe(false);
      const [pending] = await adminSql<{ id: string }>(`select id from public.payment_requests where connector_id = $1 and reference = $2`, [cf.id, input.reference]);
      await due(pending.id);
      await reconcile(cf);
      expect((await recon(pending.id)).status).toBe('error');
      expect(await posts(`${SBX}/orders`)).toHaveLength(1);
    });

    test('[integrations] a 502 on the Cashfree lookup counts one attempt and the next job resolves the request', async () => {
      const o = await order();
      await cfPay(o.ref, 123.45);
      await due(o.requestId);
      await mocks.fault({ method: 'GET', path: `${SBX}/orders/${o.ref}`, status: 502, times: 1 });
      await reconcile(cf);
      expect(await recon(o.requestId)).toMatchObject({ status: 'created', reconcile_attempts: 1 });
      await adminSql(`update public.payment_requests set reconcile_after = null where id = $1`, [o.requestId]);
      await reconcile(cf);
      expect((await recon(o.requestId)).status).toBe('paid');
    });

    test('[integrations] a Cashfree order whose answer names another order id is a failed lookup, not an applied status', async () => {
      const o = await order();
      await due(o.requestId);
      await mocks.fault({ method: 'GET', path: `${SBX}/orders/${o.ref}`, status: 200, times: 1, body: { order_id: 'someone_else', cf_order_id: 77, order_status: 'PAID', order_amount: 123.45 } });
      await reconcile(cf);
      expect(await recon(o.requestId)).toMatchObject({ status: 'created', reconcile_attempts: 1 });
    });

    test('[integrations] a Cashfree PAID answer whose order_amount differs from the stored amount is a failed lookup, not a full payment (A13)', async () => {
      const o = await order();
      await due(o.requestId);
      await mocks.fault({ method: 'GET', path: `${SBX}/orders/${o.ref}`, status: 200, times: 1, body: { order_id: o.ref, cf_order_id: 77, order_status: 'PAID', order_amount: 0.01 } });
      await reconcile(cf);
      expect(await recon(o.requestId)).toMatchObject({ status: 'created', reconcile_attempts: 1 });
    });

    test('[integrations] a creating request whose order id we stored stays creating on a 404, with the attempt counted (never parked as error)', async () => {
      const o = await order();
      await adminSql(`update public.payment_requests set status = 'creating', qr_url = null where id = $1`, [o.requestId]);
      await due(o.requestId);
      await mocks.fault({ method: 'GET', path: `${SBX}/orders/${o.ref}`, status: 404, times: 1, body: { code: 'order_not_found', message: 'Order does not exist', type: 'invalid_request_error' } });
      await reconcile(cf);
      expect(await recon(o.requestId)).toMatchObject({ status: 'creating', reconcile_attempts: 1 });
    });

    test('[integrations] an error request with a duplicate_unresolved event whose order later appears is not marked created without a QR; the create retry resumes the QR step', async () => {
      const NOT_FOUND = { code: 'order_not_found', message: 'Order does not exist', type: 'invalid_request_error' };
      const tid = await terminal();
      const input = { reference: `ref-${randomUUID()}`, terminalId: tid, amountMinor: 12_345, customer: { id: 'cust_1', phone: '9000000019' }, note: 'Trip fare 42' };
      await mocks.fault({ method: 'POST', path: `${SBX}/orders`, drop: true, times: 1 });
      await run(cf, 'create_terminal_qr', input);
      const [pending] = await adminSql<{ id: string; provider_reference: string }>(`select id, provider_reference from public.payment_requests where connector_id = $1 and reference = $2`, [cf.id, input.reference]);
      await admin('/__mock/cashfree/forget-idempotency'); // the repeat POST meets the 409 duplicate
      await mocks.fault({ method: 'GET', path: `${SBX}/orders/${pending.provider_reference}`, status: 404, body: NOT_FOUND, times: 2 }); // yet the lookups say there is no order
      expect((await run(cf, 'create_terminal_qr', input)).body).toMatchObject({ ok: false, responseClass: 'permanent' });
      expect((await recon(pending.id)).status).toBe('error');
      // the order is visible now
      const before = await notices();
      await due(pending.id);
      for (let i = 0; i < 3; i += 1) {
        await adminSql(`update public.payment_requests set reconcile_after = null where id = $1`, [pending.id]);
        await reconcile(cf);
        const mid = await recon(pending.id);
        expect(mid).toMatchObject({ status: 'creating', reconcile_attempts: 0 }); // never `created` without a QR; a successful lookup is no attempt
        expect(mid.provider_id).toBeTruthy();
        expect(mid.payment_url).toBeNull();
        expect(mid.reconcile_after!.getTime()).toBeGreaterThan(Date.now() + 120_000); // a cheap re-poll, not the failure ladder
      }
      expect((await adminSql<{ qr_url: string | null }>(`select qr_url from public.payment_requests where id = $1`, [pending.id]))[0].qr_url).toBeNull();
      expect(await notices()).toBe(before); // no 'could not be confirmed' notice
      // the caller's create retry resumes step 2 and returns the QR
      const done = await run(cf, 'create_terminal_qr', input);
      expect(done.body.ok).toBe(true);
      expect(((done.body as ExecuteResult).output as { qrUrl?: string | null }).qrUrl ?? null).not.toBeNull();
      expect(await posts(`${SBX}/orders`)).toHaveLength(2); // the lost create and the 409 retry; nothing after
      expect((await recon(pending.id)).status).toBe('created');
    });
  });
});
