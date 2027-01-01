// CE-L5d: the catch-up of already-paid requests into the ledger, against the Razorpay mock of scripts/mocks (nothing live).
import { randomUUID } from 'node:crypto';
import type { ExecuteResult } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { type Mocks, startMocks } from '../support/mocks';
import { drainQueue } from '../support/jobs';
import { PaymentReconcileJob } from '../../src/modules/integrations/payments/reconcile.job';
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

describe('[integrations] ledger backfill of paid requests (CE-L5d)', () => {
  let t: TestApp;
  let mocks: Mocks;
  let limiter: PaymentsWebhookLimiter;
  let ws: string;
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
    await adminSql(`insert into ledger_buckets (workspace_id, key, label, allow_negative) values ($1,'settle','Settlement',true) on conflict do nothing`, [w]);
    await adminSql(`insert into ledger_accounts (workspace_id, key, label, system) values ($1,'pg_clearing','Clearing',false),($1,'pg_revenue','Revenue',false) on conflict do nothing`, [w]);
  };
  /** A request paid at the provider and applied through the signed webhook while the connector has NO ledger accounts (so it is not posted). */
  const paidUnposted = async (amount = AMOUNT, w = ws, c = rzp): Promise<{ requestId: string; providerId: string }> => {
    const r = await as('alice')
      .post('/v1/integrations/execute')
      .send({ workspace_id: w, operation: `${c.key}.create_payment_link`, inputs: { reference: `ref-${randomUUID()}`, amountMinor: amount, description: 'Booking 42', customer: { name: 'Asha Rao' } } });
    expect(r.status).toBe(200);
    const requestId = ((r.body as ExecuteResult).output as { requestId: string }).requestId;
    const [p] = await adminSql<{ provider_id: string }>(`select provider_id from public.payment_requests where id = $1`, [requestId]);
    await admin(`/__mock/razorpay/pay/${p.provider_id}`, { amount });
    const d = await adminJson<{ rawBody: string; headers: Record<string, string> }>('/__mock/razorpay/deliver', { secret: c.whSecret, linkId: p.provider_id, event: 'payment_link.paid' });
    expect((await t.http.post(URL_OF(c.id)).set(d.headers).send(d.rawBody)).status).toBe(200);
    const [row] = await adminSql<{ status: string }>(`select status from public.payment_requests where id = $1`, [requestId]);
    expect(row.status).toBe('paid');
    return { requestId, providerId: p.provider_id };
  };
  const setLedger = (cfg: unknown = CFG) => as('alice').put(`/v1/workspaces/${ws}/payments/connectors/${rzp.id}/ledger`).send(cfg as object);
  const drain = () => drainQueue('wb_jobs', { ignoreDelay: true });
  /** only what is due now: a wake-up queued for later stays queued (the chain tests look at it) */
  const drainDue = () => drainQueue('wb_jobs');
  /** runs the queued wake-up now (one round: the wake-up that run queues stays queued) */
  const runWakeNow = () => drainQueue('wb_jobs', { ignoreDelay: true, maxRounds: 1 });
  const payEntries = () => adminSql<{ idempotency_key: string; source: Record<string, any> }>(`select idempotency_key, source from ledger_entries where workspace_id = $1 and idempotency_key like $2 order by seq`, [ws, `pay:${rzp.id}:%`]);
  const markers = () => adminSql<{ event_key: string; outcome: string; payload: Record<string, any> }>(`select event_key, outcome, payload from public.payment_events where connector_id = $1 and event_key like 'ledger_backfill:%' order by event_key`, [rzp.id]);
  const reqState = async (id: string) => (await adminSql<{ reconcile_attempts: number; reconcile_after: string | null }>(`select reconcile_attempts, reconcile_after from public.payment_requests where id = $1`, [id]))[0];
  /** backfill attempts that settled nothing (one event each): the backfill's own count, not the request's reconcile_attempts */
  const tries = async (id: string): Promise<number> => (await adminSql(`select 1 from public.payment_events where connector_id = $1 and event_key like $2`, [rzp.id, `ledger_backfill_try:${id}:%`])).length;
  /** the wake-up jobs the job queued for itself and has not run yet, with when each is due */
  const pendingWakes = () => adminSql<{ run_after: string }>(`select run_after from public.jobs where workspace_id = $1 and status = 'pending' and idempotency_key like $2`, [ws, `payments.reconcile:backfill:${rzp.id}:more:%`]);
  const secondsBetween = async (a: string, b: string): Promise<number> => Math.abs((await adminSql<{ d: string }>(`select extract(epoch from ($1::timestamptz - $2::timestamptz))::text d`, [a, b]))[0].d as unknown as number);
  const due = (id: string) => adminSql(`update public.payment_requests set reconcile_after = null where id = $1`, [id]);
  /** the connector's own postings to an account (the workspace's accounts are shared by the tests of this file) */
  const balance = async (account: string): Promise<string> =>
    (await adminSql<{ b: string }>(`select coalesce(sum(l.amount_minor),0)::text b from ledger_lines l join ledger_accounts a on a.workspace_id = l.workspace_id and a.id = l.account_id join ledger_entries e on e.workspace_id = l.workspace_id and e.id = l.entry_id where l.workspace_id = $1 and a.key = $2 and e.idempotency_key like $3`, [ws, account, `pay:${rzp.id}:%`]))[0].b;
  const wake = async (): Promise<void> => {
    await adminSql(`select private.wb_enqueue_once($1::uuid, 'wb_jobs', 'payments.reconcile', $2, jsonb_build_object('connectorId', $3::text), now())`, [ws, `test:backfill:${randomUUID()}`, rzp.id]);
    await drain();
  };
  const noticeCount = async (): Promise<number> => (await adminSql(`select 1 from public.notifications where workspace_id = $1 and title = 'Payment could not be posted to the ledger'`, [ws])).length;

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
    await seedLedger(ws);
  });
  beforeEach(async () => {
    rzp = await install(ws);
  });
  afterEach(async () => {
    await mocks.reset();
    await admin('/__mock/razorpay/links', undefined, 'DELETE');
    limiter.reset();
    await adminSql(`update ledger_buckets set archived_at = null where workspace_id = $1 and key = 'settle'`, [ws]);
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

  test('requests paid before the ledger accounts were set are posted once the accounts are set, and only once', async () => {
    const a = await paidUnposted();
    const b = await paidUnposted(30_000);
    expect(await payEntries()).toHaveLength(0);
    expect((await setLedger()).status).toBe(200);
    await drain();
    const entries = await payEntries();
    expect(entries).toHaveLength(2);
    expect(entries.map((e) => e.source.requestId).sort()).toEqual([a.requestId, b.requestId].sort());
    expect(await balance('pg_revenue')).toBe('80000');
    expect(await balance('pg_clearing')).toBe('-80000');
    expect((await markers()).map((m) => m.event_key).sort()).toEqual([`ledger_backfill:${a.requestId}`, `ledger_backfill:${b.requestId}`].sort());
    const audit = await adminSql<{ actor_id: string | null; target_id: string }>(`select actor_id, target_id from audit_log where workspace_id = $1 and action = 'payment.ledger_backfill'`, [ws]);
    expect(audit.map((x) => x.target_id).sort()).toEqual([a.requestId, b.requestId].sort());
    expect(audit.every((x) => x.actor_id === null)).toBe(true);
    // a second run (and a re-set of the same accounts) looks at nothing and posts nothing
    const before = await adminSql<{ n: string }>(`select count(*)::text n from public.payment_events where connector_id = $1`, [rzp.id]);
    await wake();
    expect((await setLedger()).status).toBe(200);
    await drain();
    expect(await payEntries()).toHaveLength(2);
    expect(await adminSql<{ n: string }>(`select count(*)::text n from public.payment_events where connector_id = $1`, [rzp.id])).toEqual(before);
    expect(await balance('pg_revenue')).toBe('80000');
  });

  test('a request already posted gets its marker and no second entry', async () => {
    expect((await setLedger()).status).toBe(200);
    const p = await paidUnposted();
    // paid with the accounts set: the webhook posts it
    expect(await payEntries()).toHaveLength(1);
    await wake();
    expect(await payEntries()).toHaveLength(1);
    expect(await balance('pg_revenue')).toBe(String(AMOUNT));
    expect((await markers()).map((m) => m.event_key)).toEqual([`ledger_backfill:${p.requestId}`]);
  });

  test('a connector without ledger accounts posts nothing and decides nothing', async () => {
    await paidUnposted();
    await wake();
    expect(await payEntries()).toHaveLength(0);
    expect(await markers()).toHaveLength(0);
    expect((await as('alice').delete(`/v1/workspaces/${ws}/payments/connectors/${rzp.id}/ledger`)).status).toBe(204);
    await drain();
    expect(await markers()).toHaveLength(0);
  });

  test('a ledger refusal is an attempt with backoff, not a decision; once the accounts are fixed the next run posts it', async () => {
    const p = await paidUnposted();
    await adminSql(`update ledger_buckets set archived_at = now() where workspace_id = $1 and key = 'settle'`, [ws]);
    expect((await setLedger()).status).toBe(422);
    await adminSql(`update ledger_buckets set archived_at = null where workspace_id = $1 and key = 'settle'`, [ws]);
    expect((await setLedger()).status).toBe(200);
    // the accounts are archived between the set and the run
    await adminSql(`update ledger_buckets set archived_at = now() where workspace_id = $1 and key = 'settle'`, [ws]);
    await drain();
    expect(await payEntries()).toHaveLength(0);
    expect(await markers()).toHaveLength(0);
    const s = await reqState(p.requestId);
    expect(await tries(p.requestId)).toBe(1);
    expect(s.reconcile_after).not.toBeNull();
    await adminSql(`update ledger_buckets set archived_at = null where workspace_id = $1 and key = 'settle'`, [ws]);
    await due(p.requestId);
    await wake();
    expect(await payEntries()).toHaveLength(1);
    expect((await markers()).map((m) => m.outcome)).toEqual(['recorded']);
    expect((await reqState(p.requestId)).reconcile_after).toBeNull();
  });

  test('a refusal that keeps happening ends at the attempt cap through the job\'s own wake-ups: recorded once, announced once, no wake left', async () => {
    const n0 = await noticeCount();
    const p = await paidUnposted();
    expect((await setLedger()).status).toBe(200);
    await adminSql(`update ledger_buckets set archived_at = now() where workspace_id = $1 and key = 'settle'`, [ws]);
    await drainDue(); // the run the set woke: attempt 1
    let steps = 0;
    while ((await markers()).length === 0 && steps++ < 12) {
      // the chain is alive: a wake is queued for when the request's backoff ends (not a fixed delay), then it runs
      const wakes = await pendingWakes();
      expect(wakes).toHaveLength(1);
      const s = await reqState(p.requestId);
      expect(await secondsBetween(wakes[0].run_after, s.reconcile_after!)).toBeLessThan(5);
      await due(p.requestId);
      await runWakeNow();
    }
    const m = await markers();
    expect(m).toHaveLength(1);
    expect(m[0]).toMatchObject({ outcome: 'ledger_failed' });
    expect(JSON.stringify(m[0].payload)).not.toMatch(/secret|token/i);
    expect(await tries(p.requestId)).toBe(10);
    expect(await noticeCount()).toBe(n0 + 1);
    expect(await pendingWakes()).toHaveLength(0);
    await wake();
    expect(await noticeCount()).toBe(n0 + 1);
    expect(await payEntries()).toHaveLength(0);
  });

  test('a request that gave up its open-link polls and was paid late still gets the catch-up (the polling attempts are not inherited)', async () => {
    const p = await paidUnposted();
    await adminSql(`update public.payment_requests set reconcile_attempts = 10, reconcile_after = null where id = $1`, [p.requestId]);
    expect((await setLedger()).status).toBe(200);
    await drain();
    expect(await payEntries()).toHaveLength(1);
    expect((await markers()).map((m) => m.outcome)).toEqual(['recorded']);
  });

  test('a throttled lookup leaves the request undecided and the job wakes itself for when it is due (a skip is not forgotten)', async () => {
    const p = await paidUnposted();
    await mocks.fault({ method: 'GET', path: `/razorpay/v1/payment_links/${p.providerId}`, status: 429, times: 1 });
    expect((await setLedger()).status).toBe(200);
    await drainDue();
    expect(await payEntries()).toHaveLength(0);
    expect(await markers()).toHaveLength(0);
    expect(await tries(p.requestId)).toBe(0);
    const wakes = await pendingWakes();
    expect(wakes).toHaveLength(1);
    expect(await secondsBetween(wakes[0].run_after, (await reqState(p.requestId)).reconcile_after!)).toBeLessThan(5);
    await due(p.requestId);
    await runWakeNow();
    expect(await payEntries()).toHaveLength(1);
    expect(await pendingWakes()).toHaveLength(0);
  });

  test('a request the provider no longer shows as paid is recorded once and announced, nothing posted', async () => {
    const n0 = await noticeCount();
    const r = await as('alice').post('/v1/integrations/execute').send({ workspace_id: ws, operation: `${rzp.key}.create_payment_link`, inputs: { reference: `ref-${randomUUID()}`, amountMinor: AMOUNT, description: 'Booking 43', customer: { name: 'Asha Rao' } } });
    const requestId = ((r.body as ExecuteResult).output as { requestId: string }).requestId;
    // paid in the platform's books, still open at the provider
    await adminSql(`update public.payment_requests set status = 'paid', amount_paid_minor = $2 where id = $1`, [requestId, AMOUNT]);
    expect((await setLedger()).status).toBe(200);
    await drain();
    expect(await payEntries()).toHaveLength(0);
    const m = await markers();
    expect(m).toHaveLength(1);
    expect(m[0]).toMatchObject({ outcome: 'recorded', payload: { detail: 'provider_not_paid' } });
    expect(await noticeCount()).toBe(n0 + 1);
  });

  test('a provider that does not confirm the paid amount is recorded once and announced, and nothing is posted', async () => {
    const n0 = await noticeCount();
    const p = await paidUnposted();
    await adminSql(`update public.payment_requests set amount_paid_minor = 40000 where id = $1`, [p.requestId]);
    expect((await setLedger()).status).toBe(200);
    await drain();
    expect(await payEntries()).toHaveLength(0);
    const m = await markers();
    expect(m).toHaveLength(1);
    expect(m[0]).toMatchObject({ outcome: 'recorded', payload: { detail: 'amount_mismatch' } });
    expect(await noticeCount()).toBe(n0 + 1);
    await wake();
    expect(await noticeCount()).toBe(n0 + 1);
  });

  test('a lookup that told nothing is an attempt with backoff and decides nothing', async () => {
    const p = await paidUnposted();
    await mocks.fault({ method: 'GET', path: `/razorpay/v1/payment_links/${p.providerId}`, status: 500, times: 1 });
    expect((await setLedger()).status).toBe(200);
    await drain();
    expect(await payEntries()).toHaveLength(0);
    expect(await markers()).toHaveLength(0);
    expect(await tries(p.requestId)).toBe(1);
    await due(p.requestId);
    await wake();
    expect(await payEntries()).toHaveLength(1);
  });

  test('a full batch asks the job to run again until every paid request is decided', async () => {
    // on the prototype: the handler the engine runs is the instance registered process-wide, not necessarily the one the app hands out
    const spy = jest.spyOn(PaymentReconcileJob.prototype, 'batchSize').mockReturnValue(2);
    try {
      const ps = [await paidUnposted(10_000), await paidUnposted(20_000), await paidUnposted(30_000), await paidUnposted(40_000), await paidUnposted(50_000)];
      expect((await setLedger()).status).toBe(200);
      await drain();
      expect(await payEntries()).toHaveLength(5);
      expect(await markers()).toHaveLength(5);
      expect(await balance('pg_revenue')).toBe('150000');
      expect(ps).toHaveLength(5);
      // 2 + 2 + 1: the two full runs each asked for another
      expect(await adminSql(`select 1 from public.jobs where workspace_id = $1 and idempotency_key like $2`, [ws, `payments.reconcile:backfill:${rzp.id}:more:%`])).toHaveLength(2);
    } finally {
      spy.mockRestore();
    }
  });

  test('the catch-up is workspace-bound: another workspace\'s paid request (its connector has ledger accounts) is not touched by this connector\'s run', async () => {
    const other = (await makeWorkspace('alice')).id;
    await seedLedger(other);
    const oc = await install(other);
    const theirs = await paidUnposted(AMOUNT, other, oc);
    // their accounts are set directly (no wake-up of their own): only this connector's job runs below
    const cfgSet = await adminSql(`update public.payment_connectors set config = coalesce(config, '{}'::jsonb) || jsonb_build_object('ledger', $3::jsonb) where workspace_id = $1 and connector_id = $2 returning 1`, [other, oc.id, JSON.stringify(CFG)]);
    expect(cfgSet).toHaveLength(1);
    const mine = await paidUnposted();
    expect((await setLedger()).status).toBe(200);
    await drain();
    expect(await payEntries()).toHaveLength(1);
    expect((await payEntries())[0].source.requestId).toBe(mine.requestId);
    expect(await adminSql(`select 1 from ledger_entries where workspace_id = $1`, [other])).toHaveLength(0);
    expect(await adminSql(`select 1 from public.payment_events where workspace_id = $1 and event_key like 'ledger_backfill%'`, [other])).toHaveLength(0);
    expect(theirs.requestId).toBeTruthy();
  });
});
