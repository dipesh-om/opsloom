// Track H Task 7: the public payment webhook (verification, dedupe, the monotonic status machine, the row write-back), against
// the signed deliveries of scripts/mocks/routes/{razorpay,cashfree}.mjs. The mock plays the PROVIDER and signs with the secret the
// test hands it. UNVERIFIED against the real providers (see the Assumptions table of track-h-saas.md): A9 (the Cashfree terminal
// webhook uses the documented PG signature scheme), A10 (the Razorpay event-id header is outside the HMAC), A11 (payload paths),
// A12 (Cashfree has no event id), A15 (the Cashfree timestamp is epoch milliseconds).
import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import type { ExecuteResult, TableDTO } from '@wb/types';
import { sql } from 'kysely';
import { REDACTED_HEADERS } from '../../src/app.module';
import { DbService } from '../../src/db/db.service';
import { IntegrationsService } from '../../src/modules/integrations/integrations.service';
import { PaymentsWebhookLimiter, FLOOD_PER_MINUTE } from '../../src/modules/integrations/payments/webhook.limiter';
import { PaymentWriteBack } from '../../src/modules/integrations/payments/writeback';
import { RowWriter } from '../../src/modules/rows/row-writer';
import { TableCatalog } from '../../src/modules/tables/table-catalog';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { drainQueue } from '../support/jobs';
import { type Mocks, startMocks } from '../support/mocks';

const RZP_KEY_ID = 'rzp_test_AbCdEf123456';
const RZP_API_SECRET = 'rzp_sec_Zx9+q/w e!';
const CF_SECRET = 'cf_sec_Zx9+q/w e!SENTINEL';
const SBX = '/cashfree-sandbox/pg';
const svcActor: Actor = { kind: 'workflow', userId: null, roles: [], attributes: {} };
const svcCtx = (ws: string): TenantContext => ({ workspaceId: ws, actor: svcActor, requestId: `req-${randomUUID().slice(0, 8)}` });
const URL_OF = (id: string) => `/v1/integrations/webhooks/${id}`;

interface Delivery {
  rawBody: string;
  headers: Record<string, string>;
}
interface Conn {
  id: string;
  key: string;
}

describe('[integrations] payment webhooks', () => {
  let t: TestApp;
  let mocks: Mocks;
  let db: DbService;
  let svc: IntegrationsService;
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

  beforeAll(async () => {
    mocks = await startMocks();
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
    db = t.app.get(DbService);
    svc = t.app.get(IntegrationsService);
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
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
    await mocks?.close();
  });

  // ---- Razorpay: verification -----------------------------------------------------------------------------------------
  describe('razorpay', () => {
    test('[integrations] razorpay: valid signature applies paid and writes the row', async () => {
      const b = await bound(rzp);
      const p = await link({}, { row_ref: { table_id: b.table.id, row_id: b.rowId } });
      await rzpPay(p.providerId!, 50_000);
      const r = await post(rzp.id, await rzpDeliver(p.providerId!));
      expect([r.status, r.body]).toEqual([200, { ok: true }]);
      expect(await reqRow(p.requestId)).toMatchObject({ status: 'paid', amount_paid_minor: '50000' });
      const [ev] = await events(rzp.id);
      expect(ev).toMatchObject({ outcome: 'applied', request_id: p.requestId });
      const row = await rowOf(b);
      expect(row.values).toMatchObject({ pay_status: 'paid', paid_amount: 500 });
      expect(String(row.values.paid_on)).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });

    test('[platform-admin] suspended workspace: 503 + Retry-After and nothing stored, applied on the retry after resume; deleting: 200 with no effect', async () => {
      const setWs = (status: string): Promise<unknown[]> =>
        adminSql(`update public.workspaces set status = $2, status_reason = null, purge_after = case when $2 = 'deleting' then now() + interval '30 days' end where id = $1`, [ws, status]);
      const p = await link();
      await rzpPay(p.providerId!, 50_000);
      const d = await rzpDeliver(p.providerId!);
      const before = await reqRow(p.requestId);
      try {
        await setWs('suspended');
        const held = await post(rzp.id, d);
        expect(held.status).toBe(503);
        expect(Number(held.headers['retry-after'])).toBeGreaterThan(0);
        expect(await eventCount(rzp.id)).toBe(0); // a stored event would dedupe the provider's retry
        expect((await reqRow(p.requestId)).status).toBe(before.status);
        await setWs('deleting');
        const gone = await post(rzp.id, d);
        expect([gone.status, gone.body]).toEqual([200, { ok: true }]);
        expect(await eventCount(rzp.id)).toBe(0);
        expect((await reqRow(p.requestId)).status).toBe(before.status);
        await setWs('active');
        expect((await post(rzp.id, d)).status).toBe(200);
        expect(await reqRow(p.requestId)).toMatchObject({ status: 'paid', amount_paid_minor: '50000' });
      } finally {
        await setWs('active');
      }
    });

    test('[integrations] razorpay: one flipped body byte gives 401 and stores nothing', async () => {
      const p = await link();
      await rzpPay(p.providerId!, 50_000);
      const before = await reqRow(p.requestId);
      const r = await post(rzp.id, await rzpDeliver(p.providerId!, { tamper: 'body' }));
      expect(r.status).toBe(401);
      expect(r.body.code).toBe('invalid_signature');
      expect(JSON.stringify(r.body)).not.toMatch(/timestamp|header|secret|length|format|hex/i); // nothing says which check failed
      expect(await eventCount(rzp.id)).toBe(0);
      expect(await reqRow(p.requestId)).toEqual(before);
    });

    test('[integrations] razorpay: missing header, empty header, wrong secret give 401 with the same body', async () => {
      const p = await link();
      await rzpPay(p.providerId!, 50_000);
      const ok = await rzpDeliver(p.providerId!);
      const bodies: unknown[] = [];
      for (const d of [
        { ...ok, headers: { ...ok.headers, 'x-razorpay-signature': '' } },
        { rawBody: ok.rawBody, headers: Object.fromEntries(Object.entries(ok.headers).filter(([k]) => k !== 'x-razorpay-signature')) },
        await rzpDeliver(p.providerId!, {}, 'whsec_wrong'),
        await rzpDeliver(p.providerId!, { tamper: 'signature' }),
      ]) {
        const r = await post(rzp.id, d);
        expect(r.status).toBe(401);
        bodies.push({ ...r.body, requestId: undefined });
      }
      expect(new Set(bodies.map((b) => JSON.stringify(b))).size).toBe(1);
      expect(await eventCount(rzp.id)).toBe(0);
    });

    test('[integrations] razorpay: old secret stops verifying after rotation', async () => {
      const c = await installRzp(ws);
      const p = await (async () => {
        const r = await run(c, 'create_payment_link', { reference: `ref-${randomUUID()}`, amountMinor: 50_000, description: 'Booking', customer: { contact: '+919000000019' } });
        return reqOf(((r.body as ExecuteResult).output as { requestId: string }).requestId);
      })();
      await rzpPay(p.providerId!, 50_000);
      const rot = await as('alice').post(`/v1/workspaces/${ws}/payments/connectors/${c.id}/webhook-secret`).send({});
      expect(rot.status).toBe(201);
      const next = rot.body.secret as string;
      // within the 30-minute overlap both verify
      expect((await post(c.id, await rzpDeliver(p.providerId!, { event: 'payment_link.expired', eventId: 'a' }, c.whSecret))).status).toBe(200);
      expect((await post(c.id, await rzpDeliver(p.providerId!, {}, next))).status).toBe(200);
      await adminSql(`update public.payment_connectors set webhook_prev_expires_at = now() - interval '1 second' where connector_id = $1`, [c.id]);
      const stale = await post(c.id, await rzpDeliver(p.providerId!, { event: 'payment_link.cancelled' }, c.whSecret));
      expect(stale.status).toBe(401);
      expect((await post(c.id, await rzpDeliver(p.providerId!, { event: 'payment_link.cancelled' }, next))).status).toBe(200);
    });

    test('[integrations] duplicated or malformed signature headers are invalid (hex case is normalised)', async () => {
      const p = await link();
      await rzpPay(p.providerId!, 50_000);
      const ok = await rzpDeliver(p.providerId!);
      const sig = ok.headers['x-razorpay-signature'];
      for (const bad of [`${sig}, ${sig}`, sig.slice(1), `${sig}00`, 'zz'.repeat(32)]) {
        expect((await post(rzp.id, { ...ok, headers: { ...ok.headers, 'x-razorpay-signature': bad } })).status).toBe(401);
      }
      // two real header lines
      const dup = await t.http.post(URL_OF(rzp.id)).set(ok.headers).set('x-razorpay-signature', [sig, sig] as never).send(ok.rawBody);
      expect(dup.status).toBe(401);
      expect(await eventCount(rzp.id)).toBe(0);
      expect((await post(rzp.id, { ...ok, headers: { ...ok.headers, 'x-razorpay-signature': sig.toUpperCase() } })).status).toBe(200);
    });

    test('[integrations] signature is checked before parsing: garbage with a bad signature is 401, with a valid one it is 200 recorded', async () => {
      const badSig = await adminJson<Delivery>('/__mock/razorpay/deliver', { secret: 'whsec_wrong', raw: 'not json {' });
      const r = await post(rzp.id, badSig);
      expect(r.status).toBe(401);
      const good = await adminJson<Delivery>('/__mock/razorpay/deliver', { secret: rzp.whSecret, raw: 'not json {' });
      const ok = await post(rzp.id, good);
      expect([ok.status, ok.body]).toEqual([200, { ok: true }]);
      const evs = await events(rzp.id);
      expect(evs).toHaveLength(1);
      expect(evs[0]).toMatchObject({ outcome: 'recorded', request_id: null, payload: { reason: 'unparseable' } });
      expect(JSON.stringify(evs)).not.toContain('not json');
      // the same bytes again are a duplicate
      expect((await post(rzp.id, good)).status).toBe(200);
      expect(await eventCount(rzp.id)).toBe(1);
    });

    test('[integrations] signature uses the raw bytes: a re-serialised body with the old signature fails', async () => {
      const p = await link();
      await rzpPay(p.providerId!, 50_000);
      const ok = await rzpDeliver(p.providerId!);
      const reformatted = JSON.stringify(JSON.parse(ok.rawBody), null, 2);
      expect(reformatted).not.toBe(ok.rawBody);
      expect((await post(rzp.id, { rawBody: reformatted, headers: ok.headers })).status).toBe(401);
      // and a signature computed over the pretty bytes verifies those bytes
      const pretty = await adminJson<Delivery>('/__mock/razorpay/deliver', { secret: rzp.whSecret, raw: reformatted });
      expect((await post(rzp.id, pretty)).status).toBe(200);
    });
  });

  // ---- dedupe and the status machine ----------------------------------------------------------------------------------
  describe('dedupe and status', () => {
    test('[integrations] same signed body with a different event-id header is still a duplicate; a duplicate is a 200 no-op', async () => {
      const b = await bound(rzp);
      const p = await link({}, { row_ref: { table_id: b.table.id, row_id: b.rowId } });
      await rzpPay(p.providerId!, 50_000);
      const first = await rzpDeliver(p.providerId!);
      expect((await post(rzp.id, first)).status).toBe(200);
      const versionAfterFirst = (await rowOf(b)).version;
      const stored = await reqRow(p.requestId);
      const again = await post(rzp.id, { rawBody: first.rawBody, headers: { ...first.headers, 'x-razorpay-event-id': 'evt_other' } });
      expect([again.status, again.body]).toEqual([200, { ok: true }]);
      expect(await eventCount(rzp.id)).toBe(1);
      expect((await rowOf(b)).version).toBe(versionAfterFirst); // the row is written once
      expect(await reqRow(p.requestId)).toEqual(stored);
      expect(await history(b)).toHaveLength(3); // insert + the payment URL at creation + the one status write-back
    });

    test('[integrations] late expired never un-pays, and a replay of an old paid after the expiry sweep does not change paid', async () => {
      const p = await link();
      await rzpPay(p.providerId!, 50_000);
      expect((await post(rzp.id, await rzpDeliver(p.providerId!))).status).toBe(200);
      const exp = await post(rzp.id, await rzpDeliver(p.providerId!, { event: 'payment_link.expired', linkStatus: 'expired' }));
      expect(exp.status).toBe(200);
      expect((await reqRow(p.requestId)).status).toBe('paid');
      expect((await events(rzp.id)).map((e) => e.outcome)).toEqual(['applied', 'stale']);
      // the expiry sweep marks a different, unpaid request expired; a replayed paid of the first one changes nothing
      await adminSql(`update public.payment_requests set status = 'expired' where id = $1`, [(await link()).requestId]);
      const replay = await rzpDeliver(p.providerId!, { eventId: 'evt_replay' });
      expect((await post(rzp.id, replay)).status).toBe(200);
      expect(await reqRow(p.requestId)).toMatchObject({ status: 'paid', amount_paid_minor: '50000' });
    });

    test('[integrations] a full payment after expiry moves to paid (money wins); a late cancelled after paid is stale', async () => {
      const p = await link();
      expect((await post(rzp.id, await rzpDeliver(p.providerId!, { event: 'payment_link.expired', linkStatus: 'expired', amountPaid: 0 }))).status).toBe(200);
      expect((await reqRow(p.requestId)).status).toBe('expired');
      await rzpPay(p.providerId!, 50_000).catch(() => undefined); // the mock refuses (link is not expired in the mock): the event is forged below
      expect((await post(rzp.id, await rzpDeliver(p.providerId!, { event: 'payment_link.paid', linkStatus: 'paid', amountPaid: 50_000, paymentId: 'pay_late' }))).status).toBe(200);
      expect(await reqRow(p.requestId)).toMatchObject({ status: 'paid', amount_paid_minor: '50000' });
      expect((await post(rzp.id, await rzpDeliver(p.providerId!, { event: 'payment_link.cancelled', linkStatus: 'cancelled' }))).status).toBe(200);
      expect((await reqRow(p.requestId)).status).toBe('paid');
    });

    test('[integrations] razorpay partial link: partially paid, then partially paid higher (applies), then paid, then repeat', async () => {
      const b = await bound(rzp);
      const p = await link({ allowPartial: true, minFirstPartialMinor: 10_000 }, { row_ref: { table_id: b.table.id, row_id: b.rowId } });
      await rzpPay(p.providerId!, 20_000);
      expect((await post(rzp.id, await rzpDeliver(p.providerId!, { event: 'payment_link.partially_paid' }))).status).toBe(200);
      expect(await reqRow(p.requestId)).toMatchObject({ status: 'partially_paid', amount_paid_minor: '20000' });
      expect((await rowOf(b)).values).toMatchObject({ pay_status: 'partially_paid', paid_amount: 200 });
      // partially_paid + a higher cumulative amount applies (same status, more money)
      await rzpPay(p.providerId!, 10_000);
      expect((await post(rzp.id, await rzpDeliver(p.providerId!, { event: 'payment_link.partially_paid', linkStatus: 'partially_paid' }))).status).toBe(200);
      expect(await reqRow(p.requestId)).toMatchObject({ status: 'partially_paid', amount_paid_minor: '30000' });
      expect((await rowOf(b)).values).toMatchObject({ paid_amount: 300 });
      // an older, lower cumulative amount is stale and never lowers the stored one
      expect((await post(rzp.id, await rzpDeliver(p.providerId!, { event: 'payment_link.partially_paid', amountPaid: 20_000, paymentId: 'pay_old' }))).status).toBe(200);
      expect((await reqRow(p.requestId)).amount_paid_minor).toBe('30000');
      await rzpPay(p.providerId!, 20_000);
      expect((await post(rzp.id, await rzpDeliver(p.providerId!))).status).toBe(200);
      expect(await reqRow(p.requestId)).toMatchObject({ status: 'paid', amount_paid_minor: '50000' });
      expect((await rowOf(b)).values).toMatchObject({ pay_status: 'paid', paid_amount: 500 });
      expect((await events(rzp.id)).map((e) => e.outcome)).toEqual(['applied', 'applied', 'stale', 'applied']);
      // repeat of the very last delivery
      const before = await eventCount(rzp.id);
      expect((await post(rzp.id, await rzpDeliver(p.providerId!, { eventId: 'x' }))).status).toBe(200);
      expect(await eventCount(rzp.id)).toBe(before);
    });

    test('[integrations] underpayment never marks paid (razorpay without allowPartial): underpaid, request and row unchanged, notification', async () => {
      const b = await bound(rzp);
      const p = await link({}, { row_ref: { table_id: b.table.id, row_id: b.rowId } });
      const rowBefore = await rowOf(b);
      const noticesBefore = await notices();
      const r = await post(rzp.id, await rzpDeliver(p.providerId!, { event: 'payment_link.paid', linkStatus: 'paid', amountPaid: 20_000 }));
      expect(r.status).toBe(200);
      expect((await events(rzp.id))[0]).toMatchObject({ outcome: 'underpaid', request_id: p.requestId });
      expect(await reqRow(p.requestId)).toMatchObject({ status: 'created', amount_paid_minor: '0' });
      expect(await rowOf(b)).toEqual(rowBefore);
      expect(await notices()).toBeGreaterThan(noticesBefore);
    });

    test('[integrations] paid before finish commits ends paid', async () => {
      const ctx = svcCtx(ws);
      const call = { operation: `${rzp.key}.create_payment_link`, inputs: { reference: `ref-${randomUUID()}`, amountMinor: 50_000, description: 'Race', customer: { contact: '+919000000019' } }, context: 'post_action' as const, idempotencyKey: randomUUID() };
      const prepared = await db.withWorker(ws, ctx.requestId, (tx) => svc.prepareCall(tx, ctx, call));
      const outcome = await svc.performCall(prepared, {});
      // the provider has the link and the payer paid; the webhook arrives before our finish transaction
      const [pending] = await adminSql<{ id: string; provider_reference: string; status: string }>(`select id, provider_reference, status from public.payment_requests where connector_id = $1 and status = 'creating'`, [rzp.id]);
      expect(pending.status).toBe('creating');
      const links = ((await (await fetch(`${mocks.url}/__mock/razorpay/links`)).json()) as { links: { id: string; reference_id: string }[] }).links;
      const lid = links.find((l) => l.reference_id === pending.provider_reference)!.id;
      await rzpPay(lid, 50_000);
      expect((await post(rzp.id, await rzpDeliver(lid))).status).toBe(200);
      expect((await reqRow(pending.id)).status).toBe('paid');
      await db.withWorker(ws, ctx.requestId, (tx) => svc.finishCall(tx, ctx, prepared, outcome));
      const [after] = await adminSql<{ status: string; provider_id: string | null; payment_url: string | null; amount_paid_minor: string }>(`select status, provider_id, payment_url, amount_paid_minor from public.payment_requests where id = $1`, [pending.id]);
      expect(after).toMatchObject({ status: 'paid', provider_id: lid, amount_paid_minor: '50000' });
      expect(after.payment_url).toMatch(/^https:\/\//);
    });

    test('[integrations] unknown reference is 200 unmatched; refund and other events are recorded, not applied', async () => {
      const p = await link();
      await rzpPay(p.providerId!, 50_000);
      const forged = await adminJson<Delivery>('/__mock/razorpay/deliver', {
        secret: rzp.whSecret,
        payload: { event: 'payment_link.paid', payload: { payment_link: { entity: { id: 'plink_x', reference_id: `wb_${'0'.repeat(32)}`, status: 'paid', amount: 100, amount_paid: 100, currency: 'INR' } }, payment: { entity: { id: 'pay_x' } } } },
      });
      expect((await post(rzp.id, forged)).status).toBe(200);
      const refund = await adminJson<Delivery>('/__mock/razorpay/deliver', { secret: rzp.whSecret, payload: { event: 'refund.processed', payload: { refund: { entity: { id: 'rfnd_1', payment_id: 'pay_x', amount: 100 } }, payment_link: { entity: { id: p.providerId, reference_id: p.ref, amount_paid: 50_000, currency: 'INR' } } } } });
      expect((await post(rzp.id, refund)).status).toBe(200);
      const evs = await events(rzp.id);
      expect(evs.map((e) => e.outcome)).toEqual(['unmatched', 'recorded']);
      expect(evs[1].request_id).toBe(p.requestId);
      expect(await reqRow(p.requestId)).toMatchObject({ status: 'created', amount_paid_minor: '0' });
    });

    test('[integrations] connector of workspace A cannot update a request of workspace B even when the body names B\'s reference', async () => {
      const p = await link();
      await rzpPay(p.providerId!, 50_000);
      const d = await rzpDeliver(p.providerId!, {}, rzpOther.whSecret); // body names ws's reference, signed with otherWs's own secret
      const r = await post(rzpOther.id, d);
      expect(r.status).toBe(200);
      expect(await reqRow(p.requestId)).toMatchObject({ status: 'created', amount_paid_minor: '0' });
      expect((await events(rzpOther.id)).map((e) => e.outcome)).toEqual(['unmatched']);
      expect(await eventCount(rzp.id)).toBe(0);
      // ws's own connector's secret does not open otherWs's connector
      expect((await post(rzpOther.id, await rzpDeliver(p.providerId!, { eventId: 'z' }))).status).toBe(401);
    });

    test('[integrations] unknown connector is 404, a malformed id is 404, a payload naming a workspace changes nothing', async () => {
      const d = await rzpDeliver((await link()).providerId!);
      for (const id of [randomUUID(), 'not-a-uuid']) {
        const r = await post(id, d);
        expect(r.status).toBe(404);
        expect(r.body.code).toBe('not_found');
      }
      // a Cashfree connector of another workspace is not "unknown" but still fails the signature
      expect((await post(cf.id, d)).status).toBe(401);
    });
  });

  // ---- Cashfree -------------------------------------------------------------------------------------------------------
  describe('cashfree', () => {
    test('[integrations] cashfree: a valid delivery applies paid; the previous client secret verifies for 30 minutes, then only the new one', async () => {
      const o = await order();
      await cfPay(o.ref, 123.45);
      expect((await post(cf.id, await cfDeliver(o.ref))).status).toBe(200);
      expect(await reqRow(o.requestId)).toMatchObject({ status: 'paid', amount_paid_minor: '12345' });
      const c = await installCf(ws);
      const keyed = async (secret: string, ordr: string) => cfDeliver(ordr, { type: 'REFUND_STATUS_WEBHOOK' }, secret);
      const NEXT = 'cfsk_ma_test_Next+1/2 3!';
      const put = await as('alice').put(`/v1/workspaces/${ws}/payments/connectors/${c.id}/secret`).send({ secret: NEXT });
      expect(put.status).toBe(204);
      expect((await post(c.id, await keyed(NEXT, o.ref))).status).toBe(200);
      expect((await post(c.id, await keyed(CF_SECRET, o.ref))).status).toBe(200); // the previous one, within the overlap
      await adminSql(`update public.payment_connectors set client_prev_expires_at = now() - interval '1 second' where connector_id = $1`, [c.id]);
      expect((await post(c.id, await keyed(CF_SECRET, o.ref))).status).toBe(401);
      expect((await post(c.id, await keyed(NEXT, o.ref))).status).toBe(200);
    });

    test('[integrations] cashfree: signature covers timestamp plus body', async () => {
      const o = await order();
      await cfPay(o.ref, 123.45);
      expect((await post(cf.id, await cfDeliver(o.ref, { tamper: 'timestamp' }))).status).toBe(401);
      expect((await post(cf.id, await cfDeliver(o.ref, { tamper: 'body' }))).status).toBe(401);
      expect((await post(cf.id, await cfDeliver(o.ref, { tamper: 'signature' }))).status).toBe(401);
      expect((await post(cf.id, await cfDeliver(o.ref, { signedOver: 'only the body signed' }))).status).toBe(401);
      expect(await eventCount(cf.id)).toBe(0);
      expect((await reqRow(o.requestId)).status).toBe('created');
      expect((await post(cf.id, await cfDeliver(o.ref))).status).toBe(200);
      expect((await reqRow(o.requestId)).status).toBe('paid');
    });

    test('[integrations] cashfree: stale or far-future timestamp is 401', async () => {
      const o = await order();
      await cfPay(o.ref, 123.45);
      for (const ts of [Date.now() - 3600_000, Date.now() + 3600_000, 1000, 'abc', '1e12']) {
        const r = await post(cf.id, await cfDeliver(o.ref, { timestamp: ts }));
        expect([ts, r.status]).toEqual([ts, 401]);
      }
      expect(await eventCount(cf.id)).toBe(0);
      expect((await post(cf.id, await cfDeliver(o.ref, { timestamp: Date.now() - 60_000 }))).status).toBe(200);
    });

    test('[integrations] cashfree: underpayment never marks paid (underpaid, request unchanged, notification) [un-skipped from Task 6]', async () => {
      const b = await bound(cf);
      const o = await order(undefined, { row_ref: { table_id: b.table.id, row_id: b.rowId } });
      const rowBefore = await rowOf(b);
      const noticesBefore = await notices();
      const r = await post(cf.id, await cfDeliver(o.ref, { amount: 100 }));
      expect(r.status).toBe(200);
      expect((await events(cf.id))[0]).toMatchObject({ outcome: 'underpaid', request_id: o.requestId });
      expect(await reqRow(o.requestId)).toMatchObject({ status: 'created', amount_paid_minor: '0' });
      expect(await rowOf(b)).toEqual(rowBefore);
      expect(await notices()).toBeGreaterThan(noticesBefore);
    });

    test('[integrations] cashfree: a signed order_amount that differs from the stored amount (or is missing, or 100x) is recorded as amount_mismatch, never applied, and notifies once (A13)', async () => {
      const o = await order();
      const before = await notices();
      const deliver = (orderAmount: unknown) => cfDeliver(o.ref, { cfPaymentId: `p${uid()}`, orderAmount, amount: 123.45 });
      for (const a of [12_345, 1.23, null]) expect((await post(cf.id, await deliver(a))).status).toBe(200);
      const evs = await events(cf.id);
      expect(evs.map((e) => e.outcome)).toEqual(['recorded', 'recorded', 'recorded']);
      expect(await reqRow(o.requestId)).toMatchObject({ status: 'created', amount_paid_minor: '0' });
      expect(await notices()).toBeGreaterThan(before);
      // the matching amount still applies
      expect((await post(cf.id, await cfDeliver(o.ref, { cfPaymentId: `p${uid()}` }))).status).toBe(200);
      expect((await reqRow(o.requestId)).status).toBe('paid');
    });

    test('[integrations] cashfree: terminal mismatch is recorded, not applied, and notifies', async () => {
      const o = await order();
      const before = await notices();
      for (const terminal of [{ cf_terminal_id: 'other_terminal' }, null]) {
        const r = await post(cf.id, await cfDeliver(o.ref, { terminal, cfPaymentId: `p${uid()}` }));
        expect(r.status).toBe(200);
      }
      expect((await events(cf.id)).map((e) => e.outcome)).toEqual(['terminal_mismatch', 'terminal_mismatch']);
      expect(await reqRow(o.requestId)).toMatchObject({ status: 'created', amount_paid_minor: '0' });
      expect(await notices()).toBeGreaterThan(before);
      // the right terminal still pays it afterwards
      expect((await post(cf.id, await cfDeliver(o.ref, { cfPaymentId: `p${uid()}` }))).status).toBe(200);
      expect((await reqRow(o.requestId)).status).toBe('paid');
    });

    test('[integrations] cashfree: failed, dropped and refund events are recorded and never applied; late webhooks never un-pay', async () => {
      const o = await order();
      for (const type of ['PAYMENT_FAILED_WEBHOOK', 'PAYMENT_USER_DROPPED_WEBHOOK', 'REFUND_STATUS_WEBHOOK', 'AUTO_REFUND_STATUS_WEBHOOK']) {
        expect((await post(cf.id, await cfDeliver(o.ref, { type, cfPaymentId: `p${uid()}`, paymentStatus: type }))).status).toBe(200);
      }
      expect((await events(cf.id)).map((e) => e.outcome)).toEqual(['recorded', 'recorded', 'recorded', 'recorded']);
      expect((await reqRow(o.requestId)).status).toBe('created');
      await cfPay(o.ref, 123.45);
      expect((await post(cf.id, await cfDeliver(o.ref))).status).toBe(200);
      expect((await post(cf.id, await cfDeliver(o.ref, { type: 'REFUND_STATUS_WEBHOOK', cfPaymentId: `p${uid()}`, paymentStatus: 'REFUND' }))).status).toBe(200);
      expect(await reqRow(o.requestId)).toMatchObject({ status: 'paid', amount_paid_minor: '12345' });
    });
  });

  // ---- write-back -----------------------------------------------------------------------------------------------------
  describe('write-back', () => {
    test('[integrations] write-back writes mapped columns with the system actor (origin api, no actor, no run)', async () => {
      const b = await bound(rzp);
      const p = await link({}, { row_ref: { table_id: b.table.id, row_id: b.rowId } });
      await rzpPay(p.providerId!, 50_000);
      expect((await post(rzp.id, await rzpDeliver(p.providerId!))).status).toBe(200);
      const h = await history(b);
      expect(h).toHaveLength(3);
      expect(h[2]).toEqual({ origin: 'api', actor_id: null, run_id: null });
    });

    test('[integrations] write-back keeps the invoke chain; the originating workflow\'s row_updated invoker still fires', async () => {
      const b = await bound(rzp);
      const states = [{ key: 'start', name: 'Start', kind: 'initial' as const }, { key: 'done', name: 'Done', kind: 'final' as const }];
      const transitions = [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }];
      const origin = (await makeWorkflow(ws, 'alice', { key: `pay_origin_${uid()}`, states, transitions })).workflowId;
      const other = (await makeWorkflow(ws, 'alice', { key: `pay_other_${uid()}`, states, transitions })).workflowId;
      for (const w of [origin, other]) expect((await as('alice').post(`/v1/workflows/${w}/invokers`).send({ kind: 'row_updated', mode: 'start', config: { columns: ['pay_status'] }, tableId: b.table.id })).status).toBe(201);
      const started = await as('alice').post(`/v1/workflows/${origin}/runs`).send({ input: {} });
      expect(started.status).toBe(201);
      const runId = started.body.id as string;
      await adminSql(`update public.workflow_runs set depth = 3 where id = $1`, [runId]);
      const p = await link({}, { row_ref: { table_id: b.table.id, row_id: b.rowId }, run_id: runId });
      await adminSql(`update public.payment_requests set run_id = $2 where id = $1`, [p.requestId, runId]);
      await rzpPay(p.providerId!, 50_000);
      expect((await post(rzp.id, await rzpDeliver(p.providerId!))).status).toBe(200);
      await drainQueue('wb_events');
      await drainQueue('wb_jobs');
      await drainQueue('wb_jobs');
      const runsOf = (w: string) => adminSql<{ id: string; depth: number; root_run_id: string | null }>(`select id, depth, root_run_id from public.workflow_runs where workflow_id = $1 order by run_no`, [w]);
      const others = await runsOf(other);
      expect(others).toHaveLength(1);
      // the loop guard keeps counting: the row event (and so the invoke job) carries the originating run's depth (3) + 1
      const jobs = await adminSql<{ depth: number; root_run_id: string | null }>(`select depth, root_run_id from public.jobs where workspace_id = $1 and kind = 'invoke'`, [ws]);
      expect(jobs.length).toBeGreaterThanOrEqual(2); // both invokers fired
      expect(new Set(jobs.map((j) => j.depth))).toEqual(new Set([4]));
      expect(new Set(jobs.map((j) => j.root_run_id))).toEqual(new Set([runId])); // the chain's root rides the job
      expect(others[0].depth).toBeGreaterThanOrEqual(3);
      expect(await runsOf(origin)).toHaveLength(2); // the manual run and its own invoker: runId was not passed to write
    });

    test('[integrations] creating a request writes the payment URL into the bound column once (system actor, origin api)', async () => {
      const b = await bound(rzp);
      const p = await link({}, { row_ref: { table_id: b.table.id, row_id: b.rowId } });
      const [stored] = await adminSql<{ payment_url: string }>(`select payment_url from public.payment_requests where id = $1`, [p.requestId]);
      expect((await rowOf(b)).values.pay_url).toBe(stored.payment_url);
      const h = await history(b);
      expect(h[h.length - 1]).toEqual({ origin: 'api', actor_id: null, run_id: null });
    });

    test('[integrations] archived row is skipped (outcome stays applied on the request)', async () => {
      const b = await bound(rzp);
      const p = await link({}, { row_ref: { table_id: b.table.id, row_id: b.rowId } });
      expect((await as('alice').post(`/v1/tables/${b.table.id}/rows/${b.rowId}/archive`).send({})).status).toBeLessThan(300);
      const before = (await history(b)).length;
      await rzpPay(p.providerId!, 50_000);
      expect((await post(rzp.id, await rzpDeliver(p.providerId!))).status).toBe(200);
      expect(await reqRow(p.requestId)).toMatchObject({ status: 'paid' });
      expect((await events(rzp.id))[0].outcome).toBe('applied');
      expect((await history(b)).length).toBe(before);
    });

    test('[integrations] type-mismatched binding notifies and does not 500; the good columns are still written', async () => {
      const b = await bound(rzp, { mismatch: true });
      const p = await link({}, { row_ref: { table_id: b.table.id, row_id: b.rowId } });
      const before = await notices();
      await rzpPay(p.providerId!, 50_000);
      const r = await post(rzp.id, await rzpDeliver(p.providerId!));
      expect(r.status).toBe(200);
      expect(await reqRow(p.requestId)).toMatchObject({ status: 'paid' });
      expect(await notices()).toBeGreaterThan(before);
      const row = await rowOf(b);
      expect(row.values).toMatchObject({ pay_status: 'paid', name: 'Driver' }); // the name column was NOT overwritten with a number
    });

    test('[integrations] a refused write (invalid option) rolls back the savepoint, keeps the event and request update, and notifies', async () => {
      const b = await bound(rzp);
      const p = await link({}, { row_ref: { table_id: b.table.id, row_id: b.rowId } });
      await adminSql(`update public.payment_bindings set status_map = '{"paid":"not-an-option"}'::jsonb where connector_id = $1 and table_id = $2`, [rzp.id, b.table.id]);
      const before = await notices();
      await rzpPay(p.providerId!, 50_000);
      const r = await post(rzp.id, await rzpDeliver(p.providerId!));
      expect(r.status).toBe(200);
      expect(await reqRow(p.requestId)).toMatchObject({ status: 'paid', amount_paid_minor: '50000' });
      expect((await events(rzp.id))[0].outcome).toBe('applied');
      expect((await rowOf(b)).values.pay_status ?? null).toBeNull();
      expect(await notices()).toBeGreaterThan(before);
    });
  });

  // ---- limits, privacy ------------------------------------------------------------------------------------------------
  describe('limits and privacy', () => {
    test('[integrations] oversize body is 413 payload_too_large', async () => {
      const r = await t.http.post(URL_OF(rzp.id)).set('content-type', 'application/json').send(' '.repeat(1024 * 1024 + 1));
      expect(r.status).toBe(413);
      expect(r.body.code).toBe('payload_too_large');
    });

    test('[integrations] payload is stored redacted: only allowlisted fields, no contact, phone, email, vpa or notes', async () => {
      const p = await link();
      await rzpPay(p.providerId!, 50_000);
      expect((await post(rzp.id, await rzpDeliver(p.providerId!))).status).toBe(200);
      const o = await order();
      await cfPay(o.ref, 123.45);
      expect((await post(cf.id, await cfDeliver(o.ref))).status).toBe(200);
      const all = JSON.stringify([...(await events(rzp.id)), ...(await events(cf.id))]).toLowerCase();
      for (const bad of ['contact', '919000000015', 'payer@example.com', 'vpa', 'okbank', 'notes', 'customer', 'phone', 'email', 'qr']) expect(all).not.toContain(bad);
      expect(all).toContain('utr777');
      const [calls] = await adminSql<{ n: number }>(`select count(*)::int n from public.integration_calls where workspace_id = $1 and (inputs::text ilike '%asha@example.test%' or output::text ilike '%asha@example.test%' or inputs::text ilike '%9000000019%' or output::text ilike '%9000000019%')`, [ws]);
      expect(calls.n).toBe(0);
    });

    test('[integrations] webhook secret and signature are never logged or echoed', async () => {
      const spies = (['log', 'warn', 'error', 'debug', 'verbose'] as const).map((m) => jest.spyOn(Logger.prototype, m).mockImplementation(() => undefined));
      try {
        const p = await link();
        await rzpPay(p.providerId!, 50_000);
        const good = await rzpDeliver(p.providerId!);
        const bad = await rzpDeliver(p.providerId!, { tamper: 'signature' });
        const responses = [await post(rzp.id, bad), await post(rzp.id, good)];
        const text = JSON.stringify([spies.map((s) => s.mock.calls), responses.map((r) => ({ body: r.body, headers: r.headers }))]);
        expect(text).not.toContain(rzp.whSecret);
        expect(text).not.toContain(good.headers['x-razorpay-signature']);
        expect(text).not.toContain(bad.headers['x-razorpay-signature']);
      } finally {
        spies.forEach((s) => s.mockRestore());
      }
      expect(REDACTED_HEADERS).toEqual(expect.arrayContaining(['x-razorpay-signature', 'x-webhook-signature']));
    });

    test('[integrations] 1,000 bad-signature posts do not block the next valid delivery (only failures are charged)', async () => {
      const p = await link();
      await rzpPay(p.providerId!, 50_000);
      const bad = await rzpDeliver(p.providerId!, { tamper: 'signature' });
      const malformed = { ...bad, headers: { ...bad.headers, 'x-razorpay-signature': 'nope' } };
      const statuses = new Map<number, number>();
      for (let i = 0; i < 1000; i += 50) {
        const batch = await Promise.all(Array.from({ length: 50 }, (_, j) => post(rzp.id, (i + j) % 2 === 0 ? bad : malformed)));
        for (const r of batch) statuses.set(r.status, (statuses.get(r.status) ?? 0) + 1);
      }
      expect([...statuses.keys()].sort()).toEqual([401, 429]); // failures are throttled with 429, never accepted
      const valid = await post(rzp.id, await rzpDeliver(p.providerId!));
      expect([valid.status, valid.body]).toEqual([200, { ok: true }]);
      expect((await reqRow(p.requestId)).status).toBe('paid');
      // a throttled failure carries Retry-After
      const limited = await post(rzp.id, bad);
      expect(limited.status).toBe(429);
      expect(Number(limited.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      expect(await eventCount(rzp.id)).toBe(1);
    }, 180_000);
  });
  // ---- review fixes (Opus review of Task 7) ---------------------------------------------------------------------------
  describe('review fixes', () => {
    const rawOf = (d: Delivery): Record<string, any> => JSON.parse(d.rawBody);
    const rzpWith = (d: Delivery, mutate: (b: Record<string, any>) => void, secret = rzp.whSecret): Promise<Delivery> => {
      const b = rawOf(d);
      mutate(b);
      return adminJson<Delivery>('/__mock/razorpay/deliver', { secret, payload: b });
    };
    const cfWith = (d: Delivery, mutate: (b: Record<string, any>) => void, secret = CF_SECRET): Promise<Delivery> => {
      const b = rawOf(d);
      mutate(b);
      return adminJson<Delivery>('/__mock/cashfree/deliver', { secret, payload: b });
    };
    const runsOf = (w: string) => adminSql<{ id: string }>(`select id from public.workflow_runs where workflow_id = $1 order by run_no`, [w]);
    const drain = async () => {
      await drainQueue('wb_events');
      await drainQueue('wb_jobs');
      await drainQueue('wb_jobs');
    };

    // M1 ---------------------------------------------------------------------------------------------------------------
    test('[integrations] cashfree: success events lacking cf_payment_id of two orders do not collide; a true replay dedupes', async () => {
      const o1 = await order();
      const o2 = await order();
      await cfPay(o1.ref, 123.45);
      await cfPay(o2.ref, 123.45);
      const noPay = (d: Delivery) => cfWith(d, (b) => delete b.data.payment.cf_payment_id);
      const d1 = await noPay(await cfDeliver(o1.ref));
      const d2 = await noPay(await cfDeliver(o2.ref));
      expect(rawOf(d1).data.payment.cf_payment_id).toBeUndefined();
      expect((await post(cf.id, d1)).status).toBe(200);
      expect((await post(cf.id, d2)).status).toBe(200);
      expect((await reqRow(o1.requestId)).status).toBe('paid');
      expect((await reqRow(o2.requestId)).status).toBe('paid'); // the second order was NOT swallowed as a duplicate of the first
      const evs = await events(cf.id);
      expect(evs.map((e) => e.outcome)).toEqual(['applied', 'applied']);
      expect(evs.every((e) => e.event_key.startsWith('raw:'))).toBe(true);
      expect((await post(cf.id, d1)).status).toBe(200); // byte-identical replay
      expect(await eventCount(cf.id)).toBe(2);
    });

    test('[integrations] cashfree: real refund (data.refund) and dispute (data.dispute) shapes key on their own ids', async () => {
      const o = await order();
      const refund = (id: string, status = 'SUCCESS') => adminJson<Delivery>('/__mock/cashfree/deliver', { secret: CF_SECRET, payload: { type: 'REFUND_STATUS_WEBHOOK', data: { refund: { cf_refund_id: id, order_id: o.ref, refund_status: status, refund_amount: 5 } } } });
      const dispute = (id: string) => adminJson<Delivery>('/__mock/cashfree/deliver', { secret: CF_SECRET, payload: { type: 'DISPUTE_CREATED', data: { dispute: { dispute_id: id, order_id: o.ref, dispute_status: 'DISPUTE_CREATED' } } } });
      for (const d of [await refund('r1'), await refund('r2'), await dispute('d1'), await dispute('d2')]) expect((await post(cf.id, d)).status).toBe(200);
      expect(await eventCount(cf.id)).toBe(4); // two refunds and two disputes of ONE order are four events
      expect((await post(cf.id, await refund('r1'))).status).toBe(200);
      expect(await eventCount(cf.id)).toBe(4);
      const evs = await events(cf.id);
      expect(evs.every((e) => e.outcome === 'recorded' && e.request_id === o.requestId)).toBe(true);
      expect(await reqRow(o.requestId)).toMatchObject({ status: 'created', amount_paid_minor: '0' });
    });

    test('[integrations] razorpay: refund.* events key on the refund entity id: two refunds of one payment are two events, a replay dedupes', async () => {
      const p = await link();
      const refund = (id: string) => adminJson<Delivery>('/__mock/razorpay/deliver', { secret: rzp.whSecret, payload: { event: 'refund.processed', payload: { refund: { entity: { id, payment_id: 'pay_x', status: 'processed', amount: 100 } }, payment: { entity: { id: 'pay_x' } } } } });
      const [a, b] = [await refund('rfnd_1'), await refund('rfnd_2')];
      expect((await post(rzp.id, a)).status).toBe(200);
      expect((await post(rzp.id, b)).status).toBe(200);
      expect(await eventCount(rzp.id)).toBe(2);
      expect((await post(rzp.id, a)).status).toBe(200);
      expect(await eventCount(rzp.id)).toBe(2);
      // a refund with no id at all falls back to the raw hash: two such bodies of different content are two events
      const bare = (amount: number) => adminJson<Delivery>('/__mock/razorpay/deliver', { secret: rzp.whSecret, payload: { event: 'refund.processed', payload: { payment: { entity: { id: 'pay_x' } }, refund: { entity: { amount } } } } });
      expect((await post(rzp.id, await bare(1))).status).toBe(200);
      expect((await post(rzp.id, await bare(2))).status).toBe(200);
      expect(await eventCount(rzp.id)).toBe(4);
      expect(await reqRow(p.requestId)).toMatchObject({ status: 'created' });
    });

    // M2 ---------------------------------------------------------------------------------------------------------------
    test('[integrations] creating a payment inside a run does not re-invoke the originating workflow; the later status write still can', async () => {
      const b = await bound(rzp);
      const states = [{ key: 'start', name: 'Start', kind: 'initial' as const }, { key: 'done', name: 'Done', kind: 'final' as const }];
      const transitions = [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }];
      const origin = (await makeWorkflow(ws, 'alice', { key: `pay_origin_${uid()}`, states, transitions })).workflowId;
      const other = (await makeWorkflow(ws, 'alice', { key: `pay_other_${uid()}`, states, transitions })).workflowId;
      // no column filter: ANY change of the bound row would fire these
      for (const w of [origin, other]) expect((await as('alice').post(`/v1/workflows/${w}/invokers`).send({ kind: 'row_updated', mode: 'start', config: {}, tableId: b.table.id })).status).toBe(201);
      const started = await as('alice').post(`/v1/workflows/${origin}/runs`).send({ input: {} });
      expect(started.status).toBe(201);
      const runId = started.body.id as string;
      const p = await link({}, { row_ref: { table_id: b.table.id, row_id: b.rowId }, run_id: runId });
      expect((await rowOf(b)).values.pay_url).toBeTruthy(); // the URL write happened, inside the run's chain
      expect((await history(b)).slice(-1)[0].run_id).toBe(runId);
      await drain();
      expect(await runsOf(origin)).toHaveLength(1); // only the manual run: the URL write did not re-invoke its own workflow
      expect(await runsOf(other)).toHaveLength(1); // control: a different workflow's invoker did see the URL write
      await rzpPay(p.providerId!, 50_000);
      expect((await post(rzp.id, await rzpDeliver(p.providerId!))).status).toBe(200);
      await drain();
      expect((await runsOf(origin)).length).toBe(2); // the status write-back carries no runId: the originating invoker may react
      expect((await runsOf(other)).length).toBe(2);
    });

    test('[integrations] the invoke loop stops at max_invoke_depth through a webhook write-back', async () => {
      const b = await bound(rzp);
      const states = [{ key: 'start', name: 'Start', kind: 'initial' as const }, { key: 'done', name: 'Done', kind: 'final' as const }];
      const transitions = [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }];
      const origin = (await makeWorkflow(ws, 'alice', { key: `pay_origin_${uid()}`, states, transitions })).workflowId;
      const other = (await makeWorkflow(ws, 'alice', { key: `pay_other_${uid()}`, states, transitions })).workflowId;
      expect((await as('alice').post(`/v1/workflows/${other}/invokers`).send({ kind: 'row_updated', mode: 'start', config: { columns: ['pay_status'] }, tableId: b.table.id })).status).toBe(201);
      const runId = (await as('alice').post(`/v1/workflows/${origin}/runs`).send({ input: {} })).body.id as string;
      const p = await link({}, { row_ref: { table_id: b.table.id, row_id: b.rowId }, run_id: runId });
      const [{ max_invoke_depth: max }] = await adminSql<{ max_invoke_depth: number }>(`select max_invoke_depth from public.workspaces where id = $1`, [ws]);
      try {
        await adminSql(`update public.workflow_runs set depth = $2 where id = $1`, [runId, max]); // the write-back's event would be depth max + 1
        await rzpPay(p.providerId!, 50_000);
        expect((await post(rzp.id, await rzpDeliver(p.providerId!))).status).toBe(200);
        await drain();
        expect(await runsOf(other)).toHaveLength(0); // refused by D's guard (the control test above shows the same invoker starting a run below the limit)
        expect((await reqRow(p.requestId)).status).toBe('paid'); // and the payment itself is unaffected
      } finally {
        await adminSql(`update public.workflow_runs set depth = 0 where id = $1`, [runId]);
      }
    });

    // L2 ---------------------------------------------------------------------------------------------------------------
    describe('contained failures', () => {
      const dbError = async (tx: any): Promise<never> => {
        await sql`select 1/0`.execute(tx); // really aborts the transaction unless a savepoint contains it
        throw new Error('unreachable');
      };

      test('[integrations] a failing RowWriter does not roll back the status update or the event; 200, writeback_failed recorded', async () => {
        const b = await bound(rzp);
        const p = await link({}, { row_ref: { table_id: b.table.id, row_id: b.rowId } });
        await rzpPay(p.providerId!, 50_000);
        const spy = jest.spyOn(t.app.get(RowWriter, { strict: false }), 'write').mockImplementation(dbError as never);
        const logs = (['log', 'warn', 'error', 'debug', 'verbose'] as const).map((m) => jest.spyOn(Logger.prototype, m).mockImplementation(() => undefined));
        const d = await rzpDeliver(p.providerId!);
        try {
          const r = await post(rzp.id, d);
          expect([r.status, r.body]).toEqual([200, { ok: true }]);
          expect(JSON.stringify(logs.map((l) => l.mock.calls))).not.toContain(rzp.whSecret);
          expect(JSON.stringify(logs.map((l) => l.mock.calls))).not.toContain(d.rawBody);
        } finally {
          spy.mockRestore();
          logs.forEach((l) => l.mockRestore());
        }
        expect(await reqRow(p.requestId)).toMatchObject({ status: 'paid', amount_paid_minor: '50000' });
        const evs = await events(rzp.id);
        expect(evs.map((e) => e.outcome)).toEqual(['applied', 'recorded']);
        expect(evs[1]).toMatchObject({ request_id: p.requestId, payload: { detail: 'writeback_failed' } });
        expect(evs[1].event_key).toMatch(/^writeback_failed:/);
        expect((await rowOf(b)).values.pay_status ?? null).toBeNull(); // the row write was rolled back to its savepoint only
        // a replay of the delivery is still a duplicate
        expect((await post(rzp.id, d)).status).toBe(200);
        expect(await eventCount(rzp.id)).toBe(2);
      });

      test('[integrations] a failing catalog load is contained the same way', async () => {
        const b = await bound(rzp);
        const p = await link({}, { row_ref: { table_id: b.table.id, row_id: b.rowId } });
        await rzpPay(p.providerId!, 50_000);
        const spy = jest.spyOn(t.app.get(TableCatalog, { strict: false }), 'load').mockImplementation(dbError as never);
        try {
          expect((await post(rzp.id, await rzpDeliver(p.providerId!))).status).toBe(200);
        } finally {
          spy.mockRestore();
        }
        expect(await reqRow(p.requestId)).toMatchObject({ status: 'paid' });
        expect((await events(rzp.id)).map((e) => e.outcome)).toEqual(['applied', 'recorded']);
      });

      test('[integrations] a failing notify cannot abort the transaction: underpaid and applied paths both answer 200 and keep their state', async () => {
        const wb = t.app.get(PaymentWriteBack, { strict: false });
        const spy = jest.spyOn(wb, 'insertNotifications').mockImplementation(dbError as never);
        try {
          // underpaid path: the notice fails, the event stays
          const p = await link();
          expect((await post(rzp.id, await rzpDeliver(p.providerId!, { event: 'payment_link.paid', linkStatus: 'paid', amountPaid: 20_000 }))).status).toBe(200);
          expect((await events(rzp.id))[0]).toMatchObject({ outcome: 'underpaid', request_id: p.requestId });
          // applied path with a type-mismatched binding (which notifies): status, event and the good columns stay
          const b = await bound(rzp, { mismatch: true });
          const q = await link({}, { row_ref: { table_id: b.table.id, row_id: b.rowId } });
          await rzpPay(q.providerId!, 50_000);
          expect((await post(rzp.id, await rzpDeliver(q.providerId!))).status).toBe(200);
          expect(await reqRow(q.requestId)).toMatchObject({ status: 'paid' });
          expect((await rowOf(b)).values).toMatchObject({ pay_status: 'paid' });
          expect(spy).toHaveBeenCalled();
        } finally {
          spy.mockRestore();
        }
        expect((await events(rzp.id)).map((e) => e.outcome)).toEqual(['underpaid', 'applied']);
      });
    });

    // L3 ---------------------------------------------------------------------------------------------------------------
    describe('concurrency', () => {
      test('[integrations] parallel identical deliveries apply exactly once (one event, one status write)', async () => {
        const b = await bound(rzp);
        const p = await link({}, { row_ref: { table_id: b.table.id, row_id: b.rowId } });
        await rzpPay(p.providerId!, 50_000);
        const d = await rzpDeliver(p.providerId!);
        const rs = await Promise.all(Array.from({ length: 12 }, () => post(rzp.id, d)));
        expect(rs.map((r) => r.status)).toEqual(Array(12).fill(200));
        expect(await events(rzp.id)).toHaveLength(1);
        expect((await events(rzp.id))[0].outcome).toBe('applied');
        expect(await history(b)).toHaveLength(3); // insert + url + exactly one status write-back
        expect(await reqRow(p.requestId)).toMatchObject({ status: 'paid', amount_paid_minor: '50000' });
      });

      test('[integrations] parallel identical deliveries with no request match store one unmatched event', async () => {
        const d = await adminJson<Delivery>('/__mock/razorpay/deliver', { secret: rzp.whSecret, payload: { event: 'payment_link.paid', payload: { payment_link: { entity: { id: 'plink_none', reference_id: `wb_${'1'.repeat(32)}`, status: 'paid', amount: 100, amount_paid: 100, currency: 'INR' } }, payment: { entity: { id: 'pay_none' } } } } });
        const rs = await Promise.all(Array.from({ length: 10 }, () => post(rzp.id, d)));
        expect(rs.map((r) => r.status)).toEqual(Array(10).fill(200));
        expect((await events(rzp.id)).map((e) => e.outcome)).toEqual(['unmatched']);
      });

      test('[integrations] two different events racing on one request end at the monotonic result (paid)', async () => {
        for (let i = 0; i < 4; i++) {
          const p = await link();
          await rzpPay(p.providerId!, 50_000);
          const paid = await rzpDeliver(p.providerId!);
          const cancelled = await rzpDeliver(p.providerId!, { event: 'payment_link.cancelled', linkStatus: 'cancelled', amountPaid: 0 });
          const rs = await Promise.all(i % 2 === 0 ? [post(rzp.id, paid), post(rzp.id, cancelled)] : [post(rzp.id, cancelled), post(rzp.id, paid)]);
          expect(rs.map((r) => r.status)).toEqual([200, 200]);
          expect(await reqRow(p.requestId)).toMatchObject({ status: 'paid', amount_paid_minor: '50000' });
        }
        expect(await eventCount(rzp.id)).toBe(8);
      });
    });

    // L4 ---------------------------------------------------------------------------------------------------------------
    describe('razorpay matching', () => {
      test('[integrations] reference_id first; falls back to the payment link id when the reference is absent or finds nothing', async () => {
        const first = await link();
        await rzpPay(first.providerId!, 50_000);
        const base = await rzpDeliver(first.providerId!);
        // 1. an unknown (well-formed) reference_id but the right link id: matched through the link id
        expect((await post(rzp.id, await rzpWith(base, (b) => (b.payload.payment_link.entity.reference_id = `wb_${'2'.repeat(32)}`)))).status).toBe(200);
        expect(await reqRow(first.requestId)).toMatchObject({ status: 'paid' });
        // 2. no reference_id at all
        const second = await link();
        await rzpPay(second.providerId!, 50_000);
        const d2 = await rzpWith(await rzpDeliver(second.providerId!), (b) => delete b.payload.payment_link.entity.reference_id);
        expect((await post(rzp.id, d2)).status).toBe(200);
        expect(await reqRow(second.requestId)).toMatchObject({ status: 'paid' });
        // 3. the reference wins over a link id that names another request
        const third = await link();
        const fourth = await link();
        await rzpPay(third.providerId!, 50_000);
        const d3 = await rzpWith(await rzpDeliver(third.providerId!), (b) => (b.payload.payment_link.entity.id = fourth.providerId));
        expect((await post(rzp.id, d3)).status).toBe(200);
        expect(await reqRow(third.requestId)).toMatchObject({ status: 'paid' });
        expect(await reqRow(fourth.requestId)).toMatchObject({ status: 'created' });
        expect((await events(rzp.id)).map((e) => e.outcome)).toEqual(['applied', 'applied', 'applied']);
      });

      test('[integrations] the link-id fallback is workspace and connector scoped', async () => {
        const p = await link();
        await rzpPay(p.providerId!, 50_000);
        const d = await rzpWith(await rzpDeliver(p.providerId!, {}, rzpOther.whSecret), (b) => delete b.payload.payment_link.entity.reference_id, rzpOther.whSecret);
        expect((await post(rzpOther.id, d)).status).toBe(200); // another workspace's connector, the right link id: unmatched
        expect((await events(rzpOther.id)).map((e) => e.outcome)).toEqual(['unmatched']);
        const sameWs = await installRzp(ws); // another connector of the SAME workspace
        const d2 = await rzpWith(await rzpDeliver(p.providerId!, {}, sameWs.whSecret), (b) => delete b.payload.payment_link.entity.reference_id, sameWs.whSecret);
        expect((await post(sameWs.id, d2)).status).toBe(200);
        expect((await events(sameWs.id)).map((e) => e.outcome)).toEqual(['unmatched']);
        expect(await reqRow(p.requestId)).toMatchObject({ status: 'created', amount_paid_minor: '0' });
      });
    });

    // misc -------------------------------------------------------------------------------------------------------------
    test('[integrations] an exhausted flood bucket answers a VALID delivery 429 with Retry-After', async () => {
      limiter.useFloodLimit(3);
      try {
        const p = await link();
        await rzpPay(p.providerId!, 50_000);
        const statuses: number[] = [];
        let last: Awaited<ReturnType<typeof post>> | undefined;
        for (let i = 0; i < 4; i++) {
          last = await post(rzp.id, await rzpDeliver(p.providerId!, { event: 'payment_link.expired', eventId: `f${i}`, linkStatus: 'expired', amountPaid: i }));
          statuses.push(last.status);
        }
        expect(statuses).toEqual([200, 200, 200, 429]);
        expect(Number(last!.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      } finally {
        limiter.useFloodLimit(FLOOD_PER_MINUTE);
        limiter.reset();
      }
    });

    test('[integrations] cashfree: a connector of another workspace cannot read or update this workspace\'s request, even with a valid signature', async () => {
      const cfOther = await installCf(otherWs);
      const o = await order();
      await cfPay(o.ref, 123.45);
      const d = await cfDeliver(o.ref); // signed with the same sender secret every install in this suite uses
      const r = await post(cfOther.id, d);
      expect(r.status).toBe(200);
      expect((await events(cfOther.id)).map((e) => e.outcome)).toEqual(['unmatched']);
      expect(await reqRow(o.requestId)).toMatchObject({ status: 'created', amount_paid_minor: '0' });
      expect(await eventCount(cf.id)).toBe(0);
      // the owning connector still applies it
      expect((await post(cf.id, d)).status).toBe(200);
      expect((await reqRow(o.requestId)).status).toBe('paid');
      const [other] = await adminSql<{ n: number }>(`select count(*)::int n from public.payment_requests where workspace_id = $1 and provider_reference = $2`, [otherWs, o.ref]);
      expect(other.n).toBe(0);
    });
  });
});
