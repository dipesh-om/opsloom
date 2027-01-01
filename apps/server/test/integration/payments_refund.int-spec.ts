// CE-L5b: refund a captured Razorpay payment (`refund_payment`) and reverse it in the ledger. A person with manage_integrations AND
// ledger_post, a payment the platform posted, at most its amount over all (partial) refunds, the provider asked before money moves,
// one refund per idempotency key, two simultaneous refunds cannot both pass the cap, the ledger entry is keyed on the provider refund
// id. Against the Razorpay mock of scripts/mocks (nothing live).
import { randomUUID } from 'node:crypto';
import type { ConnectorDTO, ExecuteResult } from '@wb/types';
import type { Transaction } from 'kysely';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, grantPermissionRole, makeWorkspace, setRoleKeys } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';
import type { SeedUser } from '../support/tokens';
import { type Mocks, startMocks } from '../support/mocks';
import { DbService } from '../../src/db/db.service';
import type { DB } from '../../src/db/schema.generated';
import type { NativeCallContext } from '../../src/modules/integrations/native-operation.port';
import { RazorpayRefunds } from '../../src/modules/integrations/payments/razorpay/razorpay.refund';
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

describe('[integrations] refund a captured payment', () => {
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
    const [e] = await adminSql<{ payment_id: string }>(`select source ->> 'paymentId' as payment_id from ledger_entries where workspace_id = $1 and idempotency_key like $2`, [ws, `pay:${rzp.id}:%`]);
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

  beforeAll(async () => {
    mocks = await startMocks();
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
  });

  test('partial refunds are verified with the provider, recorded, audited with the actor and reversed in the ledger', async () => {
    const p = await paid();
    const first = await refund(p, 20_000, undefined, 'alice', { reason: 'customer changed plans' });
    expect(first.status).toBe(200);
    expect(out(first)).toMatchObject({ amountMinor: 20_000, status: 'processed', ledgerState: 'posted', replayed: false });
    const second = await refund(p, 30_000);
    expect(second.status).toBe(200);
    expect(await providerRefunds()).toEqual([expect.objectContaining({ amount: 20_000, payment_id: p.paymentId }), expect.objectContaining({ amount: 30_000, payment_id: p.paymentId })]);
    const rs = await rows();
    expect(rs.map((r) => [r.status, r.ledger_state, r.amount_minor])).toEqual([['processed', 'posted', '20000'], ['processed', 'posted', '30000']]);
    // one entry per PROVIDER refund id, of kind refund, moving the money back from revenue to clearing
    const es = await refundEntries();
    expect(es.map((e) => e.idempotency_key).sort()).toEqual(rs.map((r) => `refund:${rzp.id}:${r.provider_refund_id}`).sort());
    expect(es.map((e) => e.kind)).toEqual(['refund', 'refund']);
    expect(es[0].source.kind).toBeUndefined();
    expect(es[0].source).toMatchObject({ provider: 'razorpay', connectorId: rzp.id, requestId: p.requestId, paymentId: p.paymentId });
    expect(await balance('pg_clearing')).toBe('0');
    expect(await balance('pg_revenue')).toBe('0');
    // the actor is on the refund, the audit entry and the ledger entry's audit
    const audit = await adminSql<{ actor_id: string; data: Record<string, unknown> }>(`select actor_id, data from audit_log where workspace_id = $1 and action = 'payment.refund' order by created_at`, [ws]);
    expect(audit).toHaveLength(2);
    expect(audit[0].actor_id).toBeTruthy();
    expect(audit[0].actor_id).toBe(rs[0].actor_id);
    expect(audit[0].data).toMatchObject({ paymentId: p.paymentId, amountMinor: 20_000, providerRefundId: rs[0].provider_refund_id });
    const ledgerAudit = await adminSql<{ actor_id: string }>(`select actor_id from audit_log where workspace_id = $1 and action = 'ledger.post' and target_id in (select id::text from ledger_entries where workspace_id = $1 and idempotency_key like $2)`, [ws, `refund:${rzp.id}:%`]);
    expect(ledgerAudit.map((a) => a.actor_id)).toEqual([audit[0].actor_id, audit[0].actor_id]);
  });

  test('a refund above what is left of the payment is refused before the provider is asked', async () => {
    const p = await paid();
    expect((await refund(p, 30_000)).status).toBe(200);
    const over = await refund(p, 20_001);
    expect([over.status, over.body.code, over.body.details?.reason]).toEqual([409, 'conflict', 'refund_exceeds_payment']);
    expect(over.body.details).toMatchObject({ paymentMinor: AMOUNT, refundedMinor: 30_000, requestedMinor: 20_001 });
    expect(await providerRefunds()).toHaveLength(1);
    expect((await rows()).length).toBe(1);
    expect((await refund(p, 20_000)).status).toBe(200); // exactly what is left is fine
    expect(await balance('pg_revenue')).toBe('0');
  });

  test('two simultaneous refunds cannot both pass the cap', async () => {
    const p = await paid();
    const [a, b] = await Promise.all([refund(p, 30_000), refund(p, 30_000)]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect([a, b].find((r) => r.status === 409)?.body.details?.reason).toBe('refund_exceeds_payment');
    expect(await providerRefunds()).toHaveLength(1);
    expect((await refundEntries()).length).toBe(1);
    expect(await balance('pg_revenue')).toBe('20000');
    // the same key twice at once is one refund
    const key = `same-${randomUUID()}`;
    const [c, d] = await Promise.all([refund(p, 10_000, key), refund(p, 10_000, key)]);
    // one is the refund; the other either waited and replays it (200) or finds it still being sent (409 refund_in_progress)
    expect([c, d].filter((r) => r.status === 200 && r.body.ok !== false).length).toBeGreaterThanOrEqual(1);
    for (const r of [c, d]) if (r.status !== 200) expect(r.body.details?.reason).toBe('refund_in_progress');
    expect((await providerRefunds()).length).toBe(2);
    expect((await rows()).length).toBe(2);
  });

  test('the same key at once on the FULL amount ends processed and posted, never failed over the other call', async () => {
    const p = await paid();
    const key = `full-${randomUUID()}`;
    const [c, d] = await Promise.all([refund(p, AMOUNT, key), refund(p, AMOUNT, key)]);
    expect([c, d].filter((r) => r.status === 200 && r.body.ok !== false).length).toBeGreaterThanOrEqual(1);
    for (const r of [c, d]) if (r.status !== 200) expect(r.body.details?.reason).toBe('refund_in_progress');
    expect(await providerRefunds()).toHaveLength(1);
    expect((await rows()).map((x) => [x.status, x.ledger_state])).toEqual([['processed', 'posted']]);
    expect(await refundEntries()).toHaveLength(1);
  });

  test.each([40_000, AMOUNT])('a refund the provider applied but whose answer was lost (%i of 50000) is completed by the retry under the same key', async (amount) => {
    const p = await paid();
    const key = `lost-${randomUUID()}`;
    await admin('/__mock/razorpay/lose-refund-answers', { times: 1 });
    const first = await refund(p, amount, key);
    expect(refused(first)).toBe(true);
    expect((await rows()).map((x) => x.status)).toEqual(['unknown']);
    expect(await providerRefunds()).toHaveLength(1); // the money did leave
    // the row is old enough to be resumed (it is not a call still in flight)
    await adminSql(`update payment_refunds set updated_at = now() - interval '10 minutes' where workspace_id = $1`, [ws]);
    const again = await refund(p, amount, key);
    expect(again.status).toBe(200);
    expect(again.body.ok).not.toBe(false);
    expect(await providerRefunds()).toHaveLength(1);
    expect((await rows()).map((x) => [x.status, x.ledger_state])).toEqual([['processed', 'posted']]);
    expect(await refundEntries()).toHaveLength(1);
  });

  test('the request row lock itself holds the second refund back until the first transaction ends (without the executor)', async () => {
    const p = await paid();
    const db = t.app.get(DbService);
    const op = t.app.get(RazorpayRefunds).operation();
    const tenant = { workspaceId: ws, requestId: 'lock-test', actor: { kind: 'user' as const, userId: SEED.users.alice, roles: [], attributes: {} } };
    const prepare = (tx: Transaction<DB>, amountMinor: number, idempotencyKey: string) =>
      op.prepare(tx, { tenant, connector: { id: rzp.id } as ConnectorDTO } as unknown as NativeCallContext, { requestId: p.requestId, paymentId: p.paymentId, amountMinor, idempotencyKey });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let firstIn!: () => void;
    const first = new Promise<void>((r) => (firstIn = r));
    const a = db.withTenant(tenant, async (tx) => {
      await prepare(tx, 30_000, 'lock-test-a-0001');
      firstIn();
      await gate; // the transaction stays open, holding the request row
    });
    await first;
    let settled = false;
    const b = db.withTenant(tenant, (tx) => prepare(tx, 30_000, 'lock-test-b-0001')).then(
      () => ((settled = true), null as unknown),
      (e: unknown) => ((settled = true), e),
    );
    await new Promise((r) => setTimeout(r, 600));
    expect(settled).toBe(false); // B waits on the request row
    release();
    await a;
    const err = (await b) as { details?: { reason?: string } } | null;
    expect(err?.details?.reason).toBe('refund_exceeds_payment'); // and sees A's row once A has committed
  });

  test('the same idempotency key answers the same refund; another payment or amount under it is a conflict', async () => {
    const p = await paid();
    const key = `idem-${randomUUID()}`;
    const one = await refund(p, 10_000, key);
    const two = await refund(p, 10_000, key);
    expect([one.status, two.status]).toEqual([200, 200]);
    expect(out(two)).toMatchObject({ replayed: true, refundId: out(one).refundId, providerRefundId: out(one).providerRefundId });
    expect(await providerRefunds()).toHaveLength(1);
    const clash = await refund(p, 10_001, key);
    expect([clash.status, clash.body.details?.reason]).toEqual([409, 'idempotency_mismatch']);
    expect((await refundEntries()).length).toBe(1);
  });

  test('needs manage_integrations AND ledger_post, and nothing reaches the provider without both', async () => {
    const p = await paid();
    const denied = async (): Promise<unknown[]> => {
      const r = await refund(p, 10_000, undefined, 'bob');
      return [r.status, r.body.details?.permission];
    };
    expect((await denied())[0]).toBe(403); // a plain member
    await grantPermissionRole(ws, 'bob', 'poster', ['ledger_post']);
    expect(await denied()).toEqual([403, 'manage_integrations']);
    await setRoleKeys(ws, 'bob', []);
    await grantPermissionRole(ws, 'bob', 'integrator', ['manage_integrations']);
    expect(await denied()).toEqual([403, 'ledger_post']);
    expect(await providerRefunds()).toHaveLength(0);
    expect(await rows()).toHaveLength(0);
    await setRoleKeys(ws, 'bob', []);
    await grantPermissionRole(ws, 'bob', 'both', ['manage_integrations', 'ledger_post']);
    expect((await refund(p, 10_000, undefined, 'bob')).status).toBe(200);
  });

  test('only a payment of that request which the ledger holds can be refunded; another workspace sees nothing', async () => {
    const p = await paid();
    const q = await paid();
    const wrong = await refund({ ...q, paymentId: p.paymentId }, 1_000); // request q, payment of p
    expect([wrong.status, wrong.body.details?.reason]).toEqual([409, 'payment_not_posted']);
    const unknown = await refund({ ...p, paymentId: 'pay_doesnotexist' }, 1_000);
    expect([unknown.status, unknown.body.details?.reason]).toEqual([409, 'payment_not_posted']);
    const foreign = await as('alice').post('/v1/integrations/execute').send({ workspace_id: other, operation: `${rzp.key}.refund_payment`, inputs: { requestId: p.requestId, paymentId: p.paymentId, amountMinor: 100, idempotencyKey: `x-${randomUUID()}` } });
    expect(foreign.status).toBeGreaterThanOrEqual(400);
    expect(await providerRefunds()).toHaveLength(0);
  });

  test('input is validated: unknown fields, amounts, keys, ids', async () => {
    const p = await paid();
    const good = { requestId: p.requestId, paymentId: p.paymentId, amountMinor: 1_000, idempotencyKey: 'valid-key-001' };
    for (const bad of [{ amountMinor: 0 }, { amountMinor: 10.5 }, { amountMinor: -5 }, { amountMinor: '100' }, { idempotencyKey: 'short' }, { idempotencyKey: 'has space in it' }, { paymentId: 'pay id' }, { requestId: 'nope' }, { extra: 1 }]) {
      const r = await as('alice').post('/v1/integrations/execute').send({ workspace_id: ws, operation: `${rzp.key}.refund_payment`, inputs: { ...good, ...bad } });
      expect([JSON.stringify(bad), r.status]).toEqual([JSON.stringify(bad), 422]);
    }
    expect(await providerRefunds()).toHaveLength(0);
    expect(await rows()).toHaveLength(0);
  });

  test('the provider is asked before money moves: a payment that is not what the ledger holds is refused and releases its amount', async () => {
    const p = await paid();
    const key = `lie-${randomUUID()}`;
    const path = `/razorpay/v1/payments/${p.paymentId}`;
    await mocks.fault({ method: 'GET', path, status: 200, times: 1, body: { id: p.paymentId, amount: AMOUNT + 1, currency: 'INR', status: 'captured', amount_refunded: 0 } });
    const r = await refund(p, 10_000, key);
    expect(refused(r)).toBe(true);
    expect(await providerRefunds()).toHaveLength(0);
    expect((await rows()).map((x) => x.status)).toEqual(['failed']);
    await mocks.fault({ method: 'GET', path, status: 200, times: 1, body: { id: p.paymentId, amount: AMOUNT, currency: 'INR', status: 'captured', amount_refunded: 45_000 } });
    expect(refused(await refund(p, 10_000))).toBe(true); // the provider has only 5000 left
    // the same key can be tried again once the provider agrees
    expect((await refund(p, 10_000, key)).status).toBe(200);
    expect((await rows()).filter((x) => x.status === 'processed')).toHaveLength(1);
  });

  test('a refund the provider rejects frees its amount; one whose outcome is unknown keeps holding it and resumes under the same key', async () => {
    const p = await paid();
    const refundPath = `/razorpay/v1/payments/${p.paymentId}/refund`;
    await mocks.fault({ method: 'POST', path: refundPath, status: 400, times: 1, body: { error: { code: 'BAD_REQUEST_ERROR', description: 'The refund amount is invalid' } } });
    const bad = await refund(p, 40_000);
    expect(refused(bad)).toBe(true);
    expect((await rows()).map((x) => x.status)).toEqual(['failed']);
    expect(await refundEntries()).toHaveLength(0);
    // the unknown one: the provider answers 500 (it may have refunded). It holds 40000 of the 50000 until it is resolved.
    const key = `unk-${randomUUID()}`;
    await mocks.fault({ method: 'POST', path: refundPath, status: 500, times: 1 });
    const unk = await refund(p, 40_000, key);
    expect(refused(unk)).toBe(true);
    expect((await rows()).map((x) => x.status)).toEqual(['failed', 'unknown']);
    const blocked = await refund(p, 20_000);
    expect(blocked.body.details?.reason).toBe('refund_exceeds_payment');
    expect(blocked.body.details?.refundedMinor).toBe(40_000);
    // the retry under the same key resumes the same row; the provider deduplicates on the row id
    const again = await refund(p, 40_000, key);
    expect(again.status).toBe(200);
    expect(await providerRefunds()).toHaveLength(1);
    expect((await rows()).map((x) => x.status)).toEqual(['failed', 'processed']);
    expect((await refundEntries()).length).toBe(1);
  });

  test('when the ledger refuses after the provider refunded, the refund is recorded and the ledger state says so', async () => {
    const p = await paid();
    await adminSql(`update ledger_buckets set archived_at = now() where workspace_id = $1 and key = 'settle'`, [ws]);
    const r = await refund(p, 10_000);
    expect(r.status).toBe(200);
    expect(out(r)).toMatchObject({ status: 'processed', ledgerState: 'failed' });
    expect(await providerRefunds()).toHaveLength(1);
    expect((await rows()).map((x) => [x.status, x.ledger_state])).toEqual([['processed', 'failed']]);
    expect(await refundEntries()).toHaveLength(0);
    // the money it holds still counts against the payment
    const more = await refund(p, 45_000);
    expect(more.body.details?.reason).toBe('refund_exceeds_payment');
  });

  test('a refund the provider reports with another amount than asked is held as unknown and not posted', async () => {
    const p = await paid();
    await mocks.fault({ method: 'POST', path: `/razorpay/v1/payments/${p.paymentId}/refund`, status: 200, times: 1, body: { id: 'rfnd_odd1', entity: 'refund', payment_id: p.paymentId, amount: 9_999, currency: 'INR', status: 'processed' } });
    const r = await refund(p, 10_000);
    expect(refused(r)).toBe(true);
    expect((await rows()).map((x) => [x.status, x.ledger_state, x.provider_refund_id])).toEqual([['unknown', 'none', null]]);
    expect(await refundEntries()).toHaveLength(0);
  });
});
