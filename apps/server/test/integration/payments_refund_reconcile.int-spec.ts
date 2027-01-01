// CE-L5c: the refund half of the payment reconcile job, against the Razorpay mock of scripts/mocks (nothing live).
import { randomUUID } from 'node:crypto';
import type { ExecuteResult } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, grantPermissionRole, makeWorkspace, setRoleKeys } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';
import type { SeedUser } from '../support/tokens';
import { type Mocks, startMocks } from '../support/mocks';
import { drainQueue } from '../support/jobs';
import { DbService } from '../../src/db/db.service';
import { IntegrationsRepo } from '../../src/modules/integrations/integrations.repo';
import { ensureSeededOperations } from '../../src/modules/integrations/payments/operation-backfill';
import { RefundSettler } from '../../src/modules/integrations/payments/refund-settle';
import { PaymentsWebhookLimiter } from '../../src/modules/integrations/payments/webhook.limiter';

const RZP_API_SECRET = 'rzp_sec_Zx9+q/w e!';
const URL_OF = (id: string) => `/v1/integrations/webhooks/${id}`;
const CFG = { clearingAccount: 'pg_clearing', revenueAccount: 'pg_revenue', bucket: 'settle' };
const AMOUNT = 50_000;

interface Conn {
  id: string;
  key: string;
  whSecret: string;
}
interface Paid {
  requestId: string;
  providerId: string;
  paymentId: string;
}

describe('[integrations] refund reconcile (CE-L5c)', () => {
  let t: TestApp;
  let mocks: Mocks;
  let limiter: PaymentsWebhookLimiter;
  let ws: string;
  let other: string;
  let rzp: Conn;
  const uid = () => randomUUID().replace(/-/g, '').slice(0, 10);
  const admin = (path: string, body?: unknown, method = 'POST') => fetch(`${mocks.url}${path}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const adminJson = async <T = unknown>(path: string, body?: unknown): Promise<T> => (await admin(path, body)).json() as Promise<T>;
  const providerRefunds = async () => ((await (await admin('/__mock/razorpay/refunds', undefined, 'GET')).json()) as { refunds: { id: string; amount: number; payment_id: string }[] }).refunds;

  const install = async (w: string): Promise<Conn> => {
    const r = await as('alice').post(`/v1/workspaces/${w}/payments/connectors`).send({ provider: 'razorpay', environment: 'sandbox', name: 'Razorpay', keyId: `rzp_test_AbCdEf${uid()}`.slice(0, 40), secret: RZP_API_SECRET });
    expect(r.status).toBe(201);
    const [c] = await adminSql<{ key: string }>(`select key from public.connectors where id = $1`, [r.body.id]);
    return { id: r.body.id as string, key: c.key, whSecret: r.body.webhook.secret as string };
  };
  const seedLedger = async (w: string): Promise<void> => {
    await adminSql(`insert into ledger_buckets (workspace_id, key, label, allow_negative) values ($1,'settle','Settlement',true) on conflict do nothing`, [w]);
    await adminSql(`insert into ledger_accounts (workspace_id, key, label, system) values ($1,'pg_clearing','Clearing',false),($1,'pg_revenue','Revenue',false) on conflict do nothing`, [w]);
  };
  const createLink = async (): Promise<{ requestId: string; providerId: string }> => {
    const r = await as('alice')
      .post('/v1/integrations/execute')
      .send({ workspace_id: ws, operation: `${rzp.key}.create_payment_link`, inputs: { reference: `ref-${randomUUID()}`, amountMinor: AMOUNT, description: 'Booking 42', customer: { name: 'Asha Rao' } } });
    expect(r.status).toBe(200);
    const requestId = ((r.body as ExecuteResult).output as { requestId: string }).requestId;
    const [p] = await adminSql<{ provider_id: string }>(`select provider_id from public.payment_requests where id = $1`, [requestId]);
    return { requestId, providerId: p.provider_id };
  };
  /** A request paid at the provider and applied through the signed webhook (so the ledger holds the payment). */
  const paid = async (): Promise<Paid> => {
    const p = await createLink();
    await admin(`/__mock/razorpay/pay/${p.providerId}`, { amount: AMOUNT });
    const d = await adminJson<{ rawBody: string; headers: Record<string, string> }>('/__mock/razorpay/deliver', { secret: rzp.whSecret, linkId: p.providerId, event: 'payment_link.paid' });
    expect((await t.http.post(URL_OF(rzp.id)).set(d.headers).send(d.rawBody)).status).toBe(200);
    const [e] = await adminSql<{ payment_id: string }>(`select source ->> 'paymentId' as payment_id from ledger_entries where workspace_id = $1 and idempotency_key like $2 order by seq desc limit 1`, [ws, `pay:${rzp.id}:%`]);
    expect(e?.payment_id).toBeTruthy();
    return { ...p, paymentId: e.payment_id };
  };
  const refund = (p: Paid, amountMinor: number, idempotencyKey = `rf-${randomUUID()}`, user: SeedUser = 'alice', extra: Record<string, unknown> = {}) =>
    as(user).post('/v1/integrations/execute').send({ workspace_id: ws, operation: `${rzp.key}.refund_payment`, inputs: { requestId: p.requestId, paymentId: p.paymentId, amountMinor, idempotencyKey, ...extra } });
  const out = (r: { body: unknown }) => (r.body as ExecuteResult).output as { refundId: string; providerRefundId: string | null; amountMinor: number; status: string; ledgerState: string; replayed: boolean };
  /** The call ran and the operation answered that it did not succeed (the executor answers 200 with ok = false). */
  const refused = (r: { status: number; body: unknown }): boolean => r.status === 200 && (r.body as ExecuteResult).ok === false;
  const rows = () => adminSql<{ id: string; status: string; ledger_state: string; amount_minor: string; actor_id: string | null; provider_refund_id: string | null }>(`select id, status, ledger_state, amount_minor::text, actor_id, provider_refund_id from public.payment_refunds where connector_id = $1 order by created_at, id`, [rzp.id]);
  const refundEntries = () => adminSql<{ idempotency_key: string; kind: string; source: Record<string, any> }>(`select idempotency_key, kind, source from ledger_entries where workspace_id = $1 and idempotency_key like $2 order by seq`, [ws, `refund:${rzp.id}:%`]);
  const balance = async (account: string): Promise<string> =>
    (await adminSql<{ b: string }>(`select coalesce(sum(l.amount_minor),0)::text b from ledger_lines l join ledger_accounts a on a.workspace_id = l.workspace_id and a.id = l.account_id where l.workspace_id = $1 and a.key = $2`, [ws, account]))[0].b;

  let prevBase: string | undefined;
  beforeAll(async () => {
    mocks = await startMocks();
    // the job's native transport reads the provider base lazily from process.env: pin it to the mock for the whole file (never the real API)
    prevBase = process.env.RAZORPAY_API_BASE;
    process.env.RAZORPAY_API_BASE = `${mocks.url}/razorpay/v1`;
    t = await createTestApp({
      env: { INTEGRATIONS_ALLOW_PRIVATE: 'true', RAZORPAY_API_BASE: `${mocks.url}/razorpay/v1`, PAYMENTS_ALLOW_LIVE: 'false', PAYMENTS_WEBHOOK_MAX_AGE_SECONDS: '600', BUILDER_URL: 'https://builder.example.test' },
    });
    limiter = t.app.get(PaymentsWebhookLimiter);
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    other = (await makeWorkspace('alice')).id;
    await seedLedger(ws);
  });
  beforeEach(async () => {
    rzp = await install(ws);
    expect((await as('alice').put(`/v1/workspaces/${ws}/payments/connectors/${rzp.id}/ledger`).send(CFG)).status).toBe(200);
    // setting the ledger wakes the backfill (a payments.reconcile job that also claims refunds): let it run now, so it cannot take a refund a test is about to reconcile itself
    await drainQueue('wb_jobs', { ignoreDelay: true });
  });
  afterEach(async () => {
    await mocks.reset();
    await admin('/__mock/razorpay/links', undefined, 'DELETE');
    limiter.reset();
    await setRoleKeys(ws, 'bob', []);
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


  // ---- reconcile helpers ----------------------------------------------------------------------------------------------
  /** Runs one reconcile job for the connector (a key of its own, so the tick's 5-minute bucket never swallows it) and drains it. */
  const reconcile = async (): Promise<{ status: string; result: { refunds?: Record<string, number> } | null }> => {
    const key = `test:reconcile:${randomUUID()}`;
    await adminSql(`select private.wb_enqueue_once($1::uuid, 'wb_jobs', 'payments.reconcile', $2, jsonb_build_object('connectorId', $3::text), now())`, [ws, key, rzp.id]);
    await drainQueue('wb_jobs', { ignoreDelay: true });
    const [j] = await adminSql<{ status: string; result: { refunds?: Record<string, number> } | null }>(`select status, result from public.jobs where workspace_id = $1 and idempotency_key = $2`, [ws, key]);
    return j;
  };
  /** Makes a refund row old enough and due (the job leaves anything idle for under two minutes, and leases what it looked at). */
  const age = (id: string, seconds = 600) => adminSql(`update public.payment_refunds set created_at = now() - make_interval(secs => $2), updated_at = now() - make_interval(secs => $2), reconcile_after = null, reconcile_attempts = 0 where id = $1`, [id, seconds]);
  const state = async (id: string) => (await adminSql<{ status: string; ledger_state: string; provider_refund_id: string | null; reconcile_attempts: number }>(`select status, ledger_state, provider_refund_id, reconcile_attempts from public.payment_refunds where id = $1`, [id]))[0];
  const lines = () => adminSql<{ idempotency_key: string; kind: string }>(`select idempotency_key, kind from ledger_entries where workspace_id = $1 and (idempotency_key like $2 or idempotency_key like $3) order by seq`, [ws, `refund:${rzp.id}:%`, `refundfail:${rzp.id}:%`]);
  const pEvents = (like: string) => adminSql<{ event_key: string; outcome: string }>(`select event_key, outcome from public.payment_events where connector_id = $1 and event_key like $2`, [rzp.id, like]);
  /** A refund whose answer is lost: the provider applied it, the platform holds it as `unknown`. */
  const lost = async (p: Paid, amount: number): Promise<string> => {
    await admin('/__mock/razorpay/lose-refund-answers', { times: 1 });
    expect(refused(await refund(p, amount))).toBe(true);
    const row = (await rows()).filter((r) => r.status === 'unknown').at(-1) as { id: string };
    expect(row).toBeTruthy();
    return row.id;
  };

  /** A refund whose POST never reached the provider (a 500 before it was applied): the row is `unknown`, nothing is at the provider. */
  const unsent = async (p: Paid, amount: number): Promise<string> => {
    await mocks.fault({ method: 'POST', path: `/razorpay/v1/payments/${p.paymentId}/refund`, status: 500, times: 1 });
    expect(refused(await refund(p, amount, 'rf-unsent-1'))).toBe(true);
    return (await rows()).filter((r) => r.status === 'unknown').at(-1)!.id;
  };
  const listFault = (p: Paid, items: unknown[]) => mocks.fault({ method: 'GET', path: `/razorpay/v1/payments/${p.paymentId}/refunds`, status: 200, times: 1, body: { entity: 'collection', count: items.length, items } });

  test('a resumed refund starts its idle time again: a reconcile that runs while its POST is in flight cannot release it', async () => {
    const p = await paid();
    const id = await unsent(p, 40_000);
    await age(id, 3 * 3600);
    // the same key resumes the row; its POST is slow (and, here, fails again), and a reconcile runs meanwhile
    await mocks.fault({ method: 'POST', path: `/razorpay/v1/payments/${p.paymentId}/refund`, status: 500, times: 1, delayMs: 2500 });
    const resumed = refund(p, 40_000, 'rf-unsent-1').then((r) => r);
    await new Promise((r) => setTimeout(r, 800));
    expect(await state(id)).toMatchObject({ status: 'unknown' });
    await adminSql(`update public.payment_refunds set reconcile_after = null where id = $1`, [id]);
    const job = await reconcile();
    expect(job.result?.refunds ?? {}).not.toMatchObject({ released: 1 });
    expect(refused(await resumed)).toBe(true);
    expect((await state(id)).status).toBe('unknown');
    await age(id, 2 * 3600);
    expect((await reconcile()).result?.refunds).toMatchObject({ released: 1 });
  });

  test('the settler re-checks the idle time under the row lock before it releases a refund', async () => {
    const p = await paid();
    const id = await unsent(p, 40_000);
    const settler = t.app.get(RefundSettler);
    const db = t.app.get(DbService);
    const none = () => db.withWorker(ws, 'test:settle', (tx) => settler.settle(tx, ws, rzp.id, 'razorpay', id, { kind: 'none' }));
    expect(await none()).toBe('noop'); // the row was touched a moment ago
    expect((await state(id)).status).toBe('unknown');
    await age(id, 2 * 3600);
    expect(await none()).toBe('released');
  });

  test('a refund list with an item this platform cannot read never releases the refund', async () => {
    const p = await paid();
    const id = await unsent(p, 40_000);
    await age(id, 3 * 3600);
    await listFault(p, [{ id: 'rfnd_ok', payment_id: p.paymentId, amount: 'oops', status: 'processed' }]);
    const job = await reconcile();
    expect(job.result?.refunds ?? {}).not.toMatchObject({ released: 1 });
    expect(await state(id)).toMatchObject({ status: 'unknown', reconcile_attempts: 1 });
    await age(id, 3 * 3600);
    expect((await reconcile()).result?.refunds).toMatchObject({ released: 1 });
  });

  test('a full page of refunds that does not list ours never releases the refund', async () => {
    const p = await paid();
    const id = await unsent(p, 40_000);
    await age(id, 3 * 3600);
    await listFault(p, Array.from({ length: 100 }, (_, i) => ({ id: `rfnd_other${i}`, payment_id: p.paymentId, amount: 100, status: 'processed', receipt: `other-${i}` })));
    const job = await reconcile();
    expect(job.result?.refunds ?? {}).not.toMatchObject({ released: 1 });
    expect(await state(id)).toMatchObject({ status: 'unknown', reconcile_attempts: 1 });
    await age(id, 3 * 3600);
    expect((await reconcile()).result?.refunds).toMatchObject({ released: 1 });
  });

  test('a refund the provider applied but answered 500 is found by its receipt and completed: processed, posted to the ledger once', async () => {
    const p = await paid();
    const b0 = Number(await balance('pg_revenue'));
    const id = await lost(p, 40_000);
    await age(id);
    const job = await reconcile();
    expect(job.status).toBe('done');
    expect(job.result?.refunds).toMatchObject({ settled: 1 });
    const s = await state(id);
    expect(s).toMatchObject({ status: 'processed', ledger_state: 'posted' });
    expect(s.provider_refund_id).toBe((await providerRefunds())[0].id);
    expect(await providerRefunds()).toHaveLength(1);
    expect((await lines()).map((x) => x.kind)).toEqual(['refund']);
    expect(await balance('pg_revenue')).toBe(String(b0 - 40_000));
    expect((await adminSql(`select 1 from audit_log where workspace_id = $1 and action = 'payment.refund_settled'`, [ws])).length).toBe(1);
    // a second run has nothing left to do
    const again = await reconcile();
    expect(again.result?.refunds ?? {}).not.toMatchObject({ settled: 1 });
    expect((await lines()).length).toBe(1);
  });

  test('a refund that never reached the provider holds its amount until the grace is over, then releases it', async () => {
    const p = await paid();
    const b0 = Number(await balance('pg_revenue'));
    await mocks.fault({ method: 'POST', path: `/razorpay/v1/payments/${p.paymentId}/refund`, status: 500, times: 1 });
    expect(refused(await refund(p, 40_000))).toBe(true);
    const row = (await rows()).filter((r) => r.status === 'unknown').at(-1) as { id: string };
    expect(row).toBeTruthy();
    await age(row.id, 600); // old enough to look at, too young to be sure
    await reconcile();
    expect(await state(row.id)).toMatchObject({ status: 'unknown', reconcile_attempts: 1 });
    // still holding: the rest of the payment is all that can be refunded
    expect((await refund(p, 20_000)).body.details?.reason).toBe('refund_exceeds_payment');
    await age(row.id, 2 * 3600);
    const job = await reconcile();
    expect(job.result?.refunds).toMatchObject({ released: 1 });
    expect((await state(row.id)).status).toBe('failed');
    expect((await lines()).length).toBe(0);
    expect((await refund(p, 50_000)).status).toBe(200);
  });

  test('a pending refund is polled until processed', async () => {
    const p = await paid();
    const b0 = Number(await balance('pg_revenue'));
    await admin('/__mock/razorpay/new-refund-status', { status: 'pending' });
    const r = await refund(p, 20_000);
    expect(out(r)).toMatchObject({ status: 'pending', ledgerState: 'posted' });
    const [row] = await rows();
    await age(row.id);
    await reconcile();
    expect((await state(row.id)).status).toBe('pending');
    await admin(`/__mock/razorpay/refunds/${row.provider_refund_id}/status`, { status: 'processed' });
    await age(row.id);
    await reconcile();
    expect(await state(row.id)).toMatchObject({ status: 'processed', ledger_state: 'posted' });
    expect((await lines()).length).toBe(1); // no second entry
  });

  test('a pending refund the provider then fails frees its amount and its ledger entry is reversed, once', async () => {
    const p = await paid();
    const b0 = Number(await balance('pg_revenue'));
    await admin('/__mock/razorpay/new-refund-status', { status: 'pending' });
    await refund(p, 20_000);
    const [row] = await rows();
    expect(await balance('pg_revenue')).toBe(String(b0 - 20_000));
    await admin(`/__mock/razorpay/refunds/${row.provider_refund_id}/status`, { status: 'failed' });
    await age(row.id);
    await reconcile();
    expect(await state(row.id)).toMatchObject({ status: 'failed', ledger_state: 'reversed' });
    expect((await lines()).map((x) => [x.idempotency_key.split(':')[0], x.kind])).toEqual([['refund', 'refund'], ['refundfail', 'reversal']]);
    expect(await balance('pg_revenue')).toBe(String(b0));
    await age(row.id);
    await reconcile();
    expect((await lines()).length).toBe(2);
    // the amount is free again
    await admin('/__mock/razorpay/new-refund-status', { status: 'processed' });
    expect((await refund(p, 50_000)).status).toBe(200);
  });

  test('a refund the ledger refused is posted by a later run once the ledger accepts it', async () => {
    const p = await paid();
    const b0 = Number(await balance('pg_revenue'));
    await adminSql(`update ledger_buckets set archived_at = now() where workspace_id = $1 and key = 'settle'`, [ws]);
    expect(out(await refund(p, 20_000))).toMatchObject({ status: 'processed', ledgerState: 'failed' });
    const [row] = await rows();
    await age(row.id);
    await reconcile(); // still refused: an attempt, backed off
    expect(await state(row.id)).toMatchObject({ ledger_state: 'failed', reconcile_attempts: 1 });
    await adminSql(`update ledger_buckets set archived_at = null where workspace_id = $1 and key = 'settle'`, [ws]);
    await age(row.id);
    await reconcile();
    expect(await state(row.id)).toMatchObject({ status: 'processed', ledger_state: 'posted' });
    expect((await lines()).map((x) => x.kind)).toEqual(['refund']);
    expect(await balance('pg_revenue')).toBe(String(b0 - 20_000));
  });

  test('a refund the provider reports for another amount is recorded as a mismatch and left holding', async () => {
    const p = await paid();
    const b0 = Number(await balance('pg_revenue'));
    const id = await lost(p, 40_000);
    const [pr] = await providerRefunds();
    await adminSql(`update public.payment_refunds set amount_minor = 39000 where id = $1`, [id]);
    await age(id);
    await reconcile();
    expect(await state(id)).toMatchObject({ status: 'unknown' });
    expect((await pEvents('refund:mismatch:%')).length).toBe(1);
    expect(pr.amount).toBe(40_000);
    expect((await lines()).length).toBe(0);
  });

  test('a refund past the horizon, or out of attempts, is escalated once and then left alone', async () => {
    const p = await paid();
    const b0 = Number(await balance('pg_revenue'));
    const id = await lost(p, 40_000);
    await age(id, 191 * 86_400);
    // the last look before giving up tells nothing (the provider's list fails): only then is the row escalated
    await mocks.fault({ method: 'GET', path: `/razorpay/v1/payments/${p.paymentId}/refunds`, status: 500, times: 1 });
    const job = await reconcile();
    expect(job.result?.refunds).toMatchObject({ escalated: 1 });
    expect((await pEvents('refund:escalate:%')).length).toBe(1);
    expect((await state(id)).status).toBe('unknown'); // still holding: a person decides
    await age(id, 191 * 86_400);
    const due = await adminSql<{ n: number }>(`select private.enqueue_payment_reconcile() as n`);
    expect(due[0].n).toBeGreaterThanOrEqual(0);
    await reconcile();
    expect((await pEvents('refund:escalate:%')).length).toBe(1);
    // out of attempts
    const q = await paid();
    const id2 = await lost(q, 10_000);
    await age(id2, 600);
    await adminSql(`update public.payment_refunds set reconcile_attempts = 10 where id = $1`, [id2]);
    await reconcile();
    expect((await pEvents(`refund:escalate:${id2}`)).length).toBe(1);
  });

  test('a pending refund past the horizon gets one last look: the provider has since failed it, so its ledger entry is reversed and nobody is bothered', async () => {
    const p = await paid();
    const b0 = Number(await balance('pg_revenue'));
    await admin('/__mock/razorpay/new-refund-status', { status: 'pending' });
    await refund(p, 20_000);
    const [row] = await rows();
    await admin(`/__mock/razorpay/refunds/${row.provider_refund_id}/status`, { status: 'failed' });
    await age(row.id, 191 * 86_400);
    const job = await reconcile();
    expect(await state(row.id)).toMatchObject({ status: 'failed', ledger_state: 'reversed' });
    expect(await balance('pg_revenue')).toBe(String(b0));
    expect(job.result?.refunds).toMatchObject({ settled: 1, escalated: 0 });
    expect((await pEvents('refund:escalate:%')).length).toBe(0);
  });

  test('a pending refund past the horizon that the provider still shows pending is escalated after its last look', async () => {
    const p = await paid();
    await admin('/__mock/razorpay/new-refund-status', { status: 'pending' });
    await refund(p, 20_000);
    const [row] = await rows();
    await age(row.id, 191 * 86_400);
    const job = await reconcile();
    expect(job.result?.refunds).toMatchObject({ escalated: 1 });
    expect((await state(row.id)).status).toBe('pending');
    expect((await pEvents(`refund:escalate:${row.id}`)).length).toBe(1);
  });

  test('a connector installed before the refund lookup existed gets the missing operation rows from the reconcile job, and the tick wakes it', async () => {
    await adminSql(`delete from public.connector_operations where connector_id = $1 and key in ('refund_payment', 'fetch_payment_refunds')`, [rzp.id]);
    const keys = () => adminSql<{ key: string }>(`select key from public.connector_operations where connector_id = $1 and key in ('refund_payment', 'fetch_payment_refunds') order by key`, [rzp.id]);
    expect(await keys()).toHaveLength(0);
    await adminSql(`delete from public.jobs where workspace_id = $1 and kind = 'payments.reconcile'`, [ws]);
    await adminSql(`select private.enqueue_payment_reconcile()`);
    const queued = await adminSql<{ n: number }>(`select count(*)::int n from public.jobs where workspace_id = $1 and kind = 'payments.reconcile' and payload ->> 'connectorId' = $2`, [ws, rzp.id]);
    expect(queued[0].n).toBe(1);
    await drainQueue('wb_jobs', { ignoreDelay: true });
    expect((await keys()).map((k) => k.key)).toEqual(['fetch_payment_refunds', 'refund_payment']);
    // the addition is audited (system actor)
    const seeded = await adminSql<{ actor_id: string | null; data: { added: string[] } }>(`select actor_id, data from audit_log where workspace_id = $1 and action = 'payment_connector.operations_seeded' and target_id = $2`, [ws, rzp.id]);
    expect(seeded).toHaveLength(1);
    expect(seeded[0].actor_id).toBeNull();
    expect([...seeded[0].data.added].sort()).toEqual(['fetch_payment_refunds', 'refund_payment']);
    // and the refund works again on that connector
    const p = await paid();
    const b0 = Number(await balance('pg_revenue'));
    expect((await refund(p, 10_000)).status).toBe(200);
  });

  test('two jobs adding the missing operation rows of one connector at once both succeed, and the rows are added once', async () => {
    await adminSql(`delete from public.connector_operations where connector_id = $1 and key in ('refund_payment', 'fetch_payment_refunds')`, [rzp.id]);
    const db = t.app.get(DbService);
    const repo = t.app.get(IntegrationsRepo);
    const gate = new Promise<void>((r) => setTimeout(r, 400));
    const run = (name: string) =>
      db.withWorker(ws, `test:seed:${name}`, async (tx) => {
        const added = await ensureSeededOperations(repo, tx, ws, rzp.id, 'razorpay');
        await gate; // both transactions are open together when the first adds its rows
        return added;
      });
    const [a, b] = await Promise.all([run('a'), run('b')]);
    expect([...a, ...b].sort()).toEqual(['fetch_payment_refunds', 'refund_payment']);
    const keys = await adminSql<{ key: string }>(`select key from public.connector_operations where connector_id = $1 and key in ('refund_payment', 'fetch_payment_refunds')`, [rzp.id]);
    expect(keys).toHaveLength(2);
    expect(await adminSql(`select 1 from audit_log where workspace_id = $1 and action = 'payment_connector.operations_seeded' and target_id = $2`, [ws, rzp.id])).toHaveLength(1);
  });

  test('the tick wakes a connector for a due refund, and not for a settled one', async () => {
    const p = await paid();
    const b0 = Number(await balance('pg_revenue'));
    const done = await refund(p, 10_000);
    expect(done.status).toBe(200);
    await adminSql(`delete from public.connector_operations where connector_id = $1 and key = 'x_none'`, [rzp.id]);
    const wake = async (): Promise<number> => {
      await adminSql(`delete from public.jobs where workspace_id = $1 and kind = 'payments.reconcile'`, [ws]);
      await adminSql(`select private.enqueue_payment_reconcile()`);
      return (await adminSql<{ n: number }>(`select count(*)::int n from public.jobs where workspace_id = $1 and kind = 'payments.reconcile' and payload ->> 'connectorId' = $2`, [ws, rzp.id]))[0].n;
    };
    expect(await wake()).toBe(0);
    await admin('/__mock/razorpay/lose-refund-answers', { times: 1 });
    expect(refused(await refund(p, 10_000))).toBe(true);
    const unk = (await rows()).find((r) => r.status === 'unknown')!;
    expect(await wake()).toBe(0); // too young: its call may still be running
    await age(unk.id);
    expect(await wake()).toBe(1);
  });
});
