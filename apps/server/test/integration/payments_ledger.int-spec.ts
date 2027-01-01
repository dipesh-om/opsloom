// CE-L5a: a captured Razorpay payment is posted to the workspace ledger, in the transaction that applies it. The amount is the
// PROVIDER's (a lookup), the entry is keyed on the provider payment id (`pay:{connector}:{payment_id}`), so a webhook, a reconcile
// result and a redelivery converge on one entry; a lookup that fails leaves the event `pending` for reconcile; a refusal by the
// ledger is stored as `ledger_failed` and applies nothing. Against the Razorpay mock of scripts/mocks (nothing live).
import { randomUUID } from 'node:crypto';
import type { ExecuteResult } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, grantPermissionRole, makeWorkspace, setRoleKeys } from '../support/factories';
import { as } from '../support/http';
import type { SeedUser } from '../support/tokens';
import { drainQueue } from '../support/jobs';
import { type Mocks, startMocks } from '../support/mocks';
import { PaymentsWebhookLimiter } from '../../src/modules/integrations/payments/webhook.limiter';

const RZP_API_SECRET = 'rzp_sec_Zx9+q/w e!';
const URL_OF = (id: string) => `/v1/integrations/webhooks/${id}`;
const CFG = { clearingAccount: 'pg_clearing', revenueAccount: 'pg_revenue', bucket: 'settle' };

interface Conn {
  id: string;
  key: string;
  whSecret: string;
}
interface Req {
  requestId: string;
  providerId: string;
}

describe('[integrations] payment capture posts to the ledger', () => {
  let t: TestApp;
  let mocks: Mocks;
  let limiter: PaymentsWebhookLimiter;
  let prevBase: string | undefined;
  let ws: string;
  let other: string;
  let rzp: Conn;
  const uid = () => randomUUID().replace(/-/g, '').slice(0, 10);
  const admin = (path: string, body?: unknown, method = 'POST') => fetch(`${mocks.url}${path}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const adminJson = async <T = unknown>(path: string, body?: unknown): Promise<T> => (await admin(path, body)).json() as Promise<T>;

  const install = async (w: string): Promise<Conn> => {
    const r = await as('alice').post(`/v1/workspaces/${w}/payments/connectors`).send({ provider: 'razorpay', environment: 'sandbox', name: 'Razorpay', keyId: `rzp_test_AbCdEf${uid()}`.slice(0, 40), secret: RZP_API_SECRET });
    expect(r.status).toBe(201);
    const [c] = await adminSql<{ key: string }>(`select key from public.connectors where id = $1`, [r.body.id]);
    return { id: r.body.id as string, key: c.key, whSecret: r.body.webhook.secret as string };
  };
  const seedLedger = async (w: string): Promise<void> => {
    await adminSql(`insert into ledger_buckets (workspace_id, key, label, allow_negative) values ($1,'settle','Settlement',true),($1,'strict','Strict',false) on conflict do nothing`, [w]);
    await adminSql(`insert into ledger_accounts (workspace_id, key, label, system) values ($1,'pg_clearing','Clearing',false),($1,'pg_revenue','Revenue',false),($1,'@sys','Sys',true) on conflict do nothing`, [w]);
  };
  const configure = (c: Conn, body: unknown = CFG, user: SeedUser = 'alice', w = ws) => as(user).put(`/v1/workspaces/${w}/payments/connectors/${c.id}/ledger`).send(body as object);
  const link = async (over: Record<string, unknown> = {}): Promise<Req> => {
    const r = await as('alice')
      .post('/v1/integrations/execute')
      .send({ workspace_id: ws, operation: `${rzp.key}.create_payment_link`, inputs: { reference: `ref-${randomUUID()}`, amountMinor: 50_000, description: 'Booking 42', customer: { name: 'Asha Rao' }, ...over } });
    expect(r.status).toBe(200);
    const requestId = ((r.body as ExecuteResult).output as { requestId: string }).requestId;
    const [p] = await adminSql<{ provider_id: string }>(`select provider_id from public.payment_requests where id = $1`, [requestId]);
    return { requestId, providerId: p.provider_id };
  };
  const pay = (linkId: string, amount: number) => admin(`/__mock/razorpay/pay/${linkId}`, { amount });
  const deliver = (linkId: string, extra: Record<string, unknown> = {}) => adminJson<{ rawBody: string; headers: Record<string, string> }>('/__mock/razorpay/deliver', { secret: rzp.whSecret, linkId, event: 'payment_link.paid', ...extra });
  const send = (d: { rawBody: string; headers: Record<string, string> }) => t.http.post(URL_OF(rzp.id)).set(d.headers).send(d.rawBody);
  const reconcile = async (): Promise<string> => {
    const key = `test:reconcile:${randomUUID()}`;
    await adminSql(`select private.wb_enqueue_once($1::uuid, 'wb_jobs', 'payments.reconcile', $2, jsonb_build_object('connectorId', $3::text), now())`, [ws, key, rzp.id]);
    await drainQueue('wb_jobs', { ignoreDelay: true });
    return (await adminSql<{ status: string }>(`select status from public.jobs where workspace_id = $1 and idempotency_key = $2`, [ws, key]))[0].status;
  };
  const notices = async () => (await adminSql<{ n: number }>(`select count(*)::int n from public.notifications where workspace_id = $1 and kind = 'notify' and title = 'Payment could not be posted to the ledger'`, [ws]))[0].n;
  /** The provider's next answer for the link, as it is now but with these fields replaced (once). */
  const lieLink = async (providerId: string, over: Record<string, unknown>): Promise<void> => {
    const now = (await (await fetch(`${mocks.url}/razorpay/v1/payment_links/${providerId}`, { headers: { authorization: `Basic ${Buffer.from('rzp_test_x:y').toString('base64')}` } })).json()) as Record<string, unknown>;
    await mocks.fault({ method: 'GET', path: `/razorpay/v1/payment_links/${providerId}`, status: 200, times: 1, body: { ...now, ...over } });
  };
  const due = (id: string) => adminSql(`update public.payment_requests set created_at = now() - interval '10 minutes', reconcile_after = null, reconcile_attempts = 0 where id = $1`, [id]);

  const reqRow = async (id: string) => (await adminSql<{ status: string; amount_paid_minor: string }>(`select status, amount_paid_minor from public.payment_requests where id = $1`, [id]))[0];
  const events = () => adminSql<{ event_key: string; outcome: string }>(`select event_key, outcome from public.payment_events where connector_id = $1 order by received_at, id`, [rzp.id]);
  const entries = () => adminSql<{ idempotency_key: string; source: Record<string, any>; reason: string | null; run_id: string | null; approved_by: string | null }>(`select idempotency_key, source, reason, run_id, approved_by from ledger_entries where workspace_id = $1 and idempotency_key like $2 order by seq`, [ws, `pay:${rzp.id}:%`]);
  const balance = async (account: string): Promise<string> =>
    (await adminSql<{ b: string }>(`select coalesce(sum(l.amount_minor),0)::text b from ledger_lines l join ledger_accounts a on a.workspace_id = l.workspace_id and a.id = l.account_id where l.workspace_id = $1 and a.key = $2 and l.entry_id in (select id from ledger_entries where idempotency_key like $3)`, [ws, account, `pay:${rzp.id}:%`]))[0].b;

  beforeAll(async () => {
    mocks = await startMocks();
    // the reconcile job re-reads process.env when it runs (createTestApp applies `env` only while compiling): pin the provider to the mock, or its lookups would go to the real API
    prevBase = process.env.RAZORPAY_API_BASE;
    process.env.RAZORPAY_API_BASE = `${mocks.url}/razorpay/v1`;
    t = await createTestApp({
      env: { INTEGRATIONS_ALLOW_PRIVATE: 'true', RAZORPAY_API_BASE: `${mocks.url}/razorpay/v1`, PAYMENTS_ALLOW_LIVE: 'false', PAYMENTS_WEBHOOK_MAX_AGE_SECONDS: '600', BUILDER_URL: 'https://builder.example.test' },
    });
    limiter = t.app.get(PaymentsWebhookLimiter);
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    other = (await makeWorkspace('alice')).id;
    await seedLedger(ws);
    await adminSql(`insert into ledger_accounts (workspace_id, key, label, system) values ($1,'only_other','Other',false)`, [other]);
  });
  beforeEach(async () => {
    rzp = await install(ws);
  });
  afterEach(async () => {
    await mocks.reset();
    limiter.reset();
    await adminSql(`delete from public.notifications where workspace_id = $1 and title = 'Payment could not be posted to the ledger'`, [ws]);
    await adminSql(`update ledger_buckets set archived_at = null where workspace_id = $1 and key = 'settle'`, [ws]);
    await adminSql(`delete from public.integration_rate where workspace_id = any($1::uuid[])`, [[ws, other]]);
    await adminSql(`delete from public.circuit_breakers where workspace_id = any($1::uuid[])`, [[ws, other]]);
    await adminSql(`delete from public.rate_buckets where workspace_id = any($1::uuid[]) and bucket_key like 'integrations:%'`, [[ws, other]]);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
    await mocks?.close();
    if (prevBase === undefined) delete process.env.RAZORPAY_API_BASE;
    else process.env.RAZORPAY_API_BASE = prevBase;
  });

  describe('the connector configuration', () => {
    test('is set, read, audited and cleared; the accounts and bucket must suit a capture', async () => {
      expect((await configure(rzp)).status).toBe(200);
      expect((await as('alice').get(`/v1/workspaces/${ws}/payments/connectors/${rzp.id}/ledger`)).body).toEqual({ ledger: CFG });
      const audit = await adminSql<{ data: Record<string, unknown> }>(`select data from audit_log where workspace_id = $1 and action = 'payment_connector.ledger_set' and target_id = $2`, [ws, rzp.id]);
      expect(audit.map((a) => a.data)).toEqual([CFG]);
      for (const bad of [
        { ...CFG, clearingAccount: '@sys' },
        { ...CFG, revenueAccount: 'pg_clearing' },
        { ...CFG, revenueAccount: 'nobody' },
        { ...CFG, revenueAccount: 'only_other' }, // another workspace's account is invisible
        { ...CFG, bucket: 'strict' }, // cannot go negative
        { ...CFG, bucket: 'nope' },
      ]) {
        const r = await configure(rzp, bad);
        expect([r.status, r.body.code]).toEqual([422, 'invalid_config']);
      }
      expect((await as('alice').get(`/v1/workspaces/${ws}/payments/connectors/${rzp.id}/ledger`)).body).toEqual({ ledger: CFG });
      expect((await as('alice').delete(`/v1/workspaces/${ws}/payments/connectors/${rzp.id}/ledger`)).status).toBe(204);
      expect((await as('alice').get(`/v1/workspaces/${ws}/payments/connectors/${rzp.id}/ledger`)).body).toEqual({ ledger: null });
    });

    test('a live connector can be configured by the workspace owner only', async () => {
      await adminSql(`update public.payment_connectors set environment = 'live' where connector_id = $1`, [rzp.id]);
      await grantPermissionRole(ws, 'bob', 'poster2', ['manage_integrations', 'ledger_post']);
      expect((await configure(rzp, CFG, 'bob')).status).toBe(403);
      expect((await configure(rzp, CFG, 'alice')).status).toBe(200);
      await setRoleKeys(ws, 'bob', []);
    });

    test('needs manage_integrations AND ledger_post', async () => {
      expect((await configure(rzp, CFG, 'bob')).status).toBe(403);
      await grantPermissionRole(ws, 'bob', 'integrator', ['manage_integrations']);
      const r = await configure(rzp, CFG, 'bob');
      expect([r.status, r.body.details?.permission]).toEqual([403, 'ledger_post']);
      await grantPermissionRole(ws, 'bob', 'poster', ['ledger_post']);
      expect((await configure(rzp, CFG, 'bob')).status).toBe(200);
    });
  });

  describe('a captured payment', () => {
    test('a webhook is verified against the provider: the entry holds the PROVIDER amount, not the body\'s', async () => {
      expect((await configure(rzp)).status).toBe(200);
      const p = await link();
      await pay(p.providerId, 50_000);
      const r = await send(await deliver(p.providerId, { amountPaid: 9_999_999 })); // a signed body that overstates the amount
      expect(r.status).toBe(200);
      expect(await reqRow(p.requestId)).toMatchObject({ status: 'paid', amount_paid_minor: '50000' });
      const [e, ...rest] = await entries();
      expect(rest).toHaveLength(0);
      expect(e.idempotency_key).toMatch(new RegExp(`^pay:${rzp.id}:pay_[0-9a-f]+$`));
      expect(e.source).toMatchObject({ kind: 'payment', provider: 'razorpay', connectorId: rzp.id, requestId: p.requestId });
      expect(e.approved_by).toBeNull();
      expect(await balance('pg_clearing')).toBe('-50000');
      expect(await balance('pg_revenue')).toBe('50000');
    });

    test('a reconcile result, then the webhook and its redelivery, make ONE entry', async () => {
      expect((await configure(rzp)).status).toBe(200);
      const p = await link();
      await pay(p.providerId, 50_000);
      await due(p.requestId);
      await reconcile(); // reconcile applies first (the webhook was missed)
      expect(await entries()).toHaveLength(1);
      const d = await deliver(p.providerId);
      expect((await send(d)).status).toBe(200);
      expect((await send(d)).status).toBe(200);
      expect(await entries()).toHaveLength(1);
      expect(await balance('pg_revenue')).toBe('50000');
    });

    test('a webhook and a reconcile racing for one payment make one entry', async () => {
      expect((await configure(rzp)).status).toBe(200);
      const p = await link();
      await pay(p.providerId, 50_000);
      await due(p.requestId);
      const d = await deliver(p.providerId);
      const [w] = await Promise.all([send(d), reconcile()]);
      expect(w.status).toBe(200);
      expect(await entries()).toHaveLength(1);
      expect(await balance('pg_revenue')).toBe('50000');
      expect((await reqRow(p.requestId)).status).toBe('paid');
    });

    test('partial payments post one entry each, under their own payment ids', async () => {
      expect((await configure(rzp)).status).toBe(200);
      const p = await link({ allowPartial: true, minFirstPartialMinor: 10_000 });
      await pay(p.providerId, 20_000);
      expect((await send(await deliver(p.providerId, { event: 'payment_link.partially_paid' }))).status).toBe(200);
      await pay(p.providerId, 30_000);
      expect((await send(await deliver(p.providerId))).status).toBe(200);
      const es = await entries();
      expect(es).toHaveLength(2);
      expect(new Set(es.map((e) => e.idempotency_key)).size).toBe(2);
      expect(await balance('pg_revenue')).toBe('50000');
      expect((await reqRow(p.requestId)).status).toBe('paid');
    });

    test('a payment already posted is left alone when the accounts were changed since: the later one posts under the new accounts', async () => {
      expect((await configure(rzp)).status).toBe(200);
      const p = await link({ allowPartial: true, minFirstPartialMinor: 10_000 });
      await pay(p.providerId, 20_000);
      expect((await send(await deliver(p.providerId, { event: 'payment_link.partially_paid' }))).status).toBe(200);
      await adminSql(`insert into ledger_accounts (workspace_id, key, label, system) values ($1,'pg_revenue_b','Revenue B',false) on conflict do nothing`, [ws]);
      expect((await configure(rzp, { ...CFG, revenueAccount: 'pg_revenue_b' })).status).toBe(200);
      await pay(p.providerId, 30_000);
      expect((await send(await deliver(p.providerId))).status).toBe(200);
      expect((await events()).map((e) => e.outcome)).not.toContain('ledger_failed');
      expect(await entries()).toHaveLength(2);
      expect(await balance('pg_revenue')).toBe('20000');
      expect(await balance('pg_revenue_b')).toBe('30000');
      expect((await reqRow(p.requestId)).status).toBe('paid');
    });

    describe('money is never applied unposted', () => {
      const cases: [string, (id: string) => Record<string, unknown>][] = [
        ['the provider says paid but lists no payments', () => ({ payments: null, status: 'paid', amount_paid: 50_000 })],
        ['the link is not in INR', () => ({ currency: 'USD' })],
      ];
      test.each(cases)('%s: the webhook is refused as ledger_failed, announced, applies nothing; reconcile applies it once the provider is whole', async (_n, over) => {
        expect((await configure(rzp)).status).toBe(200);
        const p = await link();
        await pay(p.providerId, 50_000);
        await lieLink(p.providerId, over(p.providerId));
        expect((await send(await deliver(p.providerId))).status).toBe(200);
        expect((await events()).map((e) => e.outcome)).toContain('ledger_failed');
        expect(await reqRow(p.requestId)).toMatchObject({ status: 'created', amount_paid_minor: '0' });
        expect(await entries()).toHaveLength(0);
        expect(await notices()).toBeGreaterThan(0);
        await due(p.requestId);
        await reconcile(); // the mock answers truthfully now
        expect(await reqRow(p.requestId)).toMatchObject({ status: 'paid', amount_paid_minor: '50000' });
        expect(await entries()).toHaveLength(1);
      });

      test('payments listed but none captured prove no money: nothing is applied or posted', async () => {
        expect((await configure(rzp)).status).toBe(200);
        const p = await link();
        await pay(p.providerId, 50_000);
        await lieLink(p.providerId, { payments: [{ payment_id: 'pay_abc123', amount: 50_000, status: 'authorized' }] });
        expect((await send(await deliver(p.providerId))).status).toBe(200);
        expect(await reqRow(p.requestId)).toMatchObject({ status: 'created', amount_paid_minor: '0' });
        expect(await entries()).toHaveLength(0);
      });

      test('captured payments summing to less than the amount of a whole-payment request are posted as received, the request stays unpaid', async () => {
        expect((await configure(rzp)).status).toBe(200);
        const p = await link();
        await pay(p.providerId, 50_000);
        await lieLink(p.providerId, { payments: [{ payment_id: 'pay_abc123', amount: 30_000, status: 'captured' }], amount_paid: 30_000 });
        expect((await send(await deliver(p.providerId))).status).toBe(200);
        expect((await events()).map((e) => e.outcome)).toContain('underpaid');
        expect(await reqRow(p.requestId)).toMatchObject({ status: 'created', amount_paid_minor: '0' });
        expect(await balance('pg_revenue')).toBe('30000');
      });

      test('a payment id already posted and reported with another amount is refused, not replayed', async () => {
        expect((await configure(rzp)).status).toBe(200);
        const p = await link({ allowPartial: true, minFirstPartialMinor: 10_000 });
        await pay(p.providerId, 20_000);
        expect((await send(await deliver(p.providerId, { event: 'payment_link.partially_paid' }))).status).toBe(200);
        const [first] = await entries();
        const id = first.idempotency_key.split(':')[2];
        await lieLink(p.providerId, { status: 'partially_paid', amount_paid: 30_000, payments: [{ payment_id: id, amount: 30_000, status: 'captured' }] });
        expect((await send(await deliver(p.providerId, { event: 'payment_link.partially_paid', amountPaid: 30_000 }))).status).toBe(200);
        expect((await events()).map((e) => e.outcome)).toContain('ledger_failed');
        expect(await reqRow(p.requestId)).toMatchObject({ amount_paid_minor: '20000' });
        expect(await balance('pg_revenue')).toBe('20000');
      });
    });

    test('a refusal on the reconcile path alone is ledger_failed too, and the next reconcile recovers', async () => {
      expect((await configure(rzp)).status).toBe(200);
      const p = await link();
      await pay(p.providerId, 50_000);
      await adminSql(`update ledger_buckets set archived_at = now() where workspace_id = $1 and key = 'settle'`, [ws]);
      await due(p.requestId);
      await reconcile();
      expect((await events()).map((e) => e.outcome)).toContain('ledger_failed');
      expect(await reqRow(p.requestId)).toMatchObject({ status: 'created', amount_paid_minor: '0' });
      expect(await notices()).toBeGreaterThan(0);
      await adminSql(`update ledger_buckets set archived_at = null where workspace_id = $1 and key = 'settle'`, [ws]);
      await due(p.requestId);
      await reconcile();
      expect(await reqRow(p.requestId)).toMatchObject({ status: 'paid', amount_paid_minor: '50000' });
      expect(await entries()).toHaveLength(1);
    });

    test('a connector without ledger accounts posts nothing and behaves as before', async () => {
      const p = await link();
      await pay(p.providerId, 50_000);
      expect((await send(await deliver(p.providerId))).status).toBe(200);
      expect((await reqRow(p.requestId)).status).toBe('paid');
      expect(await entries()).toHaveLength(0);
    });

    test('a lookup that fails leaves the event pending: nothing is applied or posted until reconcile applies it', async () => {
      expect((await configure(rzp)).status).toBe(200);
      const p = await link();
      await pay(p.providerId, 50_000);
      await mocks.fault({ method: 'GET', path: `/razorpay/v1/payment_links/${p.providerId}`, status: 500, times: 4 });
      const r = await send(await deliver(p.providerId));
      expect(r.status).toBe(200);
      expect((await events()).map((e) => e.outcome)).toContain('pending');
      expect(await reqRow(p.requestId)).toMatchObject({ status: 'created', amount_paid_minor: '0' });
      expect(await entries()).toHaveLength(0);
      await admin('/__mock/faults', undefined, 'DELETE'); // the provider answers again
      await due(p.requestId);
      await reconcile();
      expect(await reqRow(p.requestId)).toMatchObject({ status: 'paid', amount_paid_minor: '50000' });
      expect(await entries()).toHaveLength(1);
    });

    test('a refusal by the ledger is stored as ledger_failed and applies nothing; reconcile applies it once the ledger accepts', async () => {
      expect((await configure(rzp)).status).toBe(200);
      const p = await link();
      await pay(p.providerId, 50_000);
      // the settlement bucket is archived after the connector was configured: the capture is refused
      await adminSql(`update ledger_buckets set archived_at = now() where workspace_id = $1 and key = 'settle'`, [ws]);
      const r = await send(await deliver(p.providerId));
      expect(r.status).toBe(200);
      expect((await events()).map((e) => e.outcome)).toContain('ledger_failed');
      expect(await reqRow(p.requestId)).toMatchObject({ status: 'created', amount_paid_minor: '0' });
      expect(await entries()).toHaveLength(0);
      await adminSql(`update ledger_buckets set archived_at = null where workspace_id = $1 and key = 'settle'`, [ws]);
      await due(p.requestId);
      await reconcile();
      expect(await reqRow(p.requestId)).toMatchObject({ status: 'paid', amount_paid_minor: '50000' });
      expect(await entries()).toHaveLength(1);
    });

    test('another workspace\'s connector cannot be configured through this one', async () => {
      const r = await configure(rzp, CFG, 'alice', other);
      expect(r.status).toBe(404);
    });
  });
});
