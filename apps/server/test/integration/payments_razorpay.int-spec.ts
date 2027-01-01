// Track H Task 5: the Razorpay payment-link operations, against scripts/mocks/routes/razorpay.mjs.
import { randomUUID } from 'node:crypto';
import type { ExecuteResult } from '@wb/types';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { IntegrationsService } from '../../src/modules/integrations/integrations.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeTable, makeWorkspace, colReq } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';
import { type Mocks, startMocks } from '../support/mocks';

const SECRET = 'rzp_sec_Zx9+q/w e!';
const KEY_ID = 'rzp_test_AbCdEf123456';
const B64 = Buffer.from(`${KEY_ID}:${SECRET}`).toString('base64');
const POST_LINKS = '/razorpay/v1/payment_links/';
const svcActor: Actor = { kind: 'workflow', userId: null, roles: [], attributes: {} };
const svcCtx = (ws: string): TenantContext => ({ workspaceId: ws, actor: svcActor, requestId: `req-${randomUUID().slice(0, 8)}` });

interface Recorded {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
}

describe('[integrations] razorpay payment-link operations', () => {
  let t: TestApp;
  let mocks: Mocks;
  let ws: string;
  let otherWs: string;
  let key: string;
  let connectorId: string;
  let svc: IntegrationsService;
  let db: DbService;
  const E = '/v1/integrations/execute';
  const newRef = () => `ref-${randomUUID()}`;
  const base = (over: Record<string, unknown> = {}) => ({ reference: newRef(), amountMinor: 50_000, description: 'Booking 42', customer: { name: 'Asha Rao', email: 'asha@example.test', contact: '+919000000019' }, ...over });
  const run = (op: string, inputs: Record<string, unknown>, over: Record<string, unknown> = {}, user: 'alice' | 'bob' = 'alice', k = key, w = ws) =>
    as(user).post(E).send({ workspace_id: w, operation: `${k}.${op}`, inputs, ...over });
  const create = async (over: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): Promise<{ result: ExecuteResult; input: ReturnType<typeof base> }> => {
    const input = base(over);
    const r = await run('create_payment_link', input, extra);
    expect(r.status).toBe(200);
    return { result: r.body as ExecuteResult, input };
  };
  const outOf = (r: ExecuteResult) => r.output as { requestId: string; status: string; paymentUrl: string | null; expiresAt: string | null };
  const posts = async () => ((await mocks.requests(POST_LINKS)) as Recorded[]).filter((r) => r.method === 'POST');
  const links = async () => ((await (await fetch(`${mocks.url}/__mock/razorpay/links`)).json()) as { links: { id: string; reference_id: string; status: string; short_url: string }[] }).links;
  const admin = (path: string, body: unknown) => fetch(`${mocks.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const requestRow = async (id: string) =>
    (await adminSql<{ status: string; payment_url: string | null; provider_id: string | null; provider_reference: string; allow_partial: boolean; expires_at: Date | null; table_id: string | null; row_id: string | null; amount_minor: string }>(
      `select status, payment_url, provider_id, provider_reference, allow_partial, expires_at, table_id, row_id, amount_minor from public.payment_requests where id = $1`,
      [id],
    ))[0];
  const requestCount = async () => (await adminSql<{ n: number }>(`select count(*)::int n from public.payment_requests where connector_id = $1`, [connectorId]))[0].n;
  const installIn = async (w: string, keyId: string) => {
    const r = await as('alice').post(`/v1/workspaces/${w}/payments/connectors`).send({ provider: 'razorpay', environment: 'sandbox', name: 'Razorpay', keyId, secret: SECRET });
    expect(r.status).toBe(201);
    const [c] = await adminSql<{ key: string }>(`select key from public.connectors where id = $1`, [r.body.id]);
    return { id: r.body.id as string, key: c.key };
  };
  // the three phases a post_action driver runs
  const postAction = async (op: string, inputs: Record<string, unknown>, idem = randomUUID()) => {
    const ctx = svcCtx(ws);
    const call = { operation: `${key}.${op}`, inputs, context: 'post_action' as const, idempotencyKey: idem };
    const prepared = await db.withWorker(ws, ctx.requestId, (tx) => svc.prepareCall(tx, ctx, call));
    const outcome = await svc.performCall(prepared, {});
    return db.withWorker(ws, ctx.requestId, (tx) => svc.finishCall(tx, ctx, prepared, outcome));
  };

  beforeAll(async () => {
    mocks = await startMocks();
    t = await createTestApp({
      env: {
        INTEGRATIONS_ALLOW_PRIVATE: 'true',
        RAZORPAY_API_BASE: `${mocks.url}/razorpay/v1`,
        CASHFREE_SANDBOX_API_BASE: `${mocks.url}/cashfree-sandbox/pg`,
        PAYMENTS_ALLOW_LIVE: 'false',
        BUILDER_URL: 'https://builder.example.test',
      },
    });
    svc = t.app.get(IntegrationsService);
    db = t.app.get(DbService);
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    otherWs = (await makeWorkspace('alice')).id;
    const c = await installIn(ws, KEY_ID);
    key = c.key;
    connectorId = c.id;
  });
  afterEach(async () => {
    await mocks.reset();
    // the limiter is 60 calls a minute per user and operation: each test starts with a fresh window
    await adminSql(`delete from public.integration_rate where workspace_id = any($1::uuid[])`, [[ws, otherWs]]);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
    await mocks?.close();
  });

  test('[integrations] create sends paise, INR, reference_id and Basic auth', async () => {
    const { result, input } = await create({ expiresInMinutes: 60 });
    expect(result).toMatchObject({ ok: true, status: 200 });
    const [req] = await posts();
    expect(req.headers.authorization).toBe(`Basic ${B64}`);
    expect(req.body).toMatchObject({ amount: 50_000, currency: 'INR', description: 'Booking 42', reminder_enable: true, customer: input.customer });
    expect(req.body?.reference_id).toMatch(/^wb_[0-9a-f]{32}$/);
    expect(req.body).not.toHaveProperty('accept_partial');
    expect(req.body).not.toHaveProperty('callback_url');
    const out = outOf(result);
    const row = await requestRow(out.requestId);
    expect(row).toMatchObject({ status: 'created', provider_id: expect.stringMatching(/^plink_/), payment_url: expect.stringMatching(/^https:\/\/rzp\.io\//), provider_reference: req.body?.reference_id, amount_minor: '50000' });
    expect(out).toMatchObject({ status: 'created', paymentUrl: row.payment_url });
    expect(Math.abs(new Date(out.expiresAt as string).getTime() - (Date.now() + 61 * 60_000))).toBeLessThan(30_000); // asked 60 minutes, plus the 60 s margin
    expect(Number(req.body?.expire_by)).toBe(Math.floor(new Date(out.expiresAt as string).getTime() / 1000));
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  test('[integrations] same caller reference twice makes one link', async () => {
    const input = base();
    const a = await run('create_payment_link', input);
    const b = await run('create_payment_link', input);
    expect(a.body.ok).toBe(true);
    expect(b.body.ok).toBe(true);
    expect(outOf(b.body).requestId).toBe(outOf(a.body).requestId);
    expect(outOf(b.body).paymentUrl).toBe(outOf(a.body).paymentUrl);
    expect(await posts()).toHaveLength(1);
    expect(await links()).toHaveLength(1);
    // the replay is a call of its own in the ledger, with no HTTP behind it
    const rows = await adminSql<{ n: number }>(`select count(*)::int n from public.integration_calls where id = any($1::uuid[])`, [[a.body.call_id, b.body.call_id]]);
    expect(rows[0].n).toBe(2);
  });

  test('[integrations] retry after timeout adopts, never duplicates', async () => {
    await mocks.fault({ method: 'POST', path: POST_LINKS, drop: true, times: 1 });
    const input = base();
    const first = await run('create_payment_link', input);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ ok: false, responseClass: 'unknown' });
    expect(await links()).toHaveLength(1); // created server-side, the answer was lost
    const [pending] = await adminSql<{ id: string; status: string }>(`select id, status from public.payment_requests where connector_id = $1 and reference = $2`, [connectorId, input.reference]);
    expect(pending.status).toBe('creating');
    const second = await run('create_payment_link', input);
    expect(second.body.ok).toBe(true);
    expect(outOf(second.body)).toMatchObject({ requestId: pending.id, status: 'created' });
    const all = await links();
    expect(all).toHaveLength(1);
    const row = await requestRow(pending.id);
    expect(row).toMatchObject({ status: 'created', payment_url: all[0].short_url, provider_id: all[0].id });
    expect(await posts()).toHaveLength(1); // the retry looked the link up first: no second POST at all
    const lookup = ((await mocks.requests(POST_LINKS)) as Recorded[]).filter((r) => r.method === 'GET');
    expect(lookup.map((r) => r.query.reference_id)).toEqual([row.provider_reference]);
  });

  const statusOf = async (reference: string) => (await adminSql<{ id: string; status: string; provider_id: string | null }>(`select id, status, provider_id from public.payment_requests where connector_id = $1 and reference = $2`, [connectorId, reference]))[0];
  const duplicateEvents = async (requestId: string) => (await adminSql<{ payload: { reason: string } }>(`select payload from public.payment_events where request_id = $1 and outcome = 'recorded'`, [requestId])).map((e) => e.payload.reason);
  // an earlier attempt whose answer was lost: the link exists at the provider and the row is `creating`
  const lostCreate = async () => {
    await mocks.fault({ method: 'POST', path: POST_LINKS, drop: true, times: 1 });
    const input = base();
    await run('create_payment_link', input);
    expect((await statusOf(input.reference)).status).toBe('creating');
    return input;
  };

  test('[integrations] a duplicate whose lookup FAILS leaves the request creating (unknown, 429 retryable) and a later retry adopts it', async () => {
    const input = await lostCreate();
    await mocks.fault({ method: 'GET', path: POST_LINKS, status: 500, times: 2 }); // the lookup before the POST, then the one after the duplicate 400
    const r = await run('create_payment_link', input);
    expect(r.body).toMatchObject({ ok: false, responseClass: 'unknown' });
    const row = await statusOf(input.reference);
    expect(row.status).toBe('creating'); // never `error`: the link exists
    expect(await duplicateEvents(row.id)).toEqual(['duplicate_unresolved']);
    await mocks.fault({ method: 'GET', path: POST_LINKS, status: 429, times: 2 });
    expect((await run('create_payment_link', input)).body).toMatchObject({ ok: false, responseClass: 'retryable' });
    expect((await statusOf(input.reference)).status).toBe('creating');
    const done = await run('create_payment_link', input);
    expect(done.body.ok).toBe(true);
    expect(await statusOf(input.reference)).toMatchObject({ status: 'created', provider_id: (await links())[0].id });
    expect(await links()).toHaveLength(1);
  });

  test('[integrations] a duplicate whose lookup answers 200 with no link marks the request error for a person', async () => {
    const input = await lostCreate();
    await mocks.fault({ method: 'GET', path: POST_LINKS, status: 200, times: 2, body: { payment_links: [] } });
    const r = await run('create_payment_link', input);
    expect(r.body).toMatchObject({ ok: false, responseClass: 'permanent' });
    const row = await statusOf(input.reference);
    expect(row.status).toBe('error');
    expect(await duplicateEvents(row.id)).toEqual(['duplicate_unresolved']);
    // an error request is final: the same reference answers it again without a call
    const before = (await mocks.requests()).length;
    expect((await run('create_payment_link', input)).body.ok).toBe(false);
    expect((await mocks.requests()).length).toBe(before);
  });

  test('[integrations] a retry looks the link up before it POSTs, so a non-duplicate 400 (expire_by checked first) cannot mark error', async () => {
    const input = await lostCreate();
    // the stored expiry is now in the past: a POST of it is an expire_by 400 BEFORE the provider reaches the duplicate check
    await adminSql(`update public.payment_requests set expires_at = now() - interval '1 minute' where connector_id = $1 and reference = $2`, [connectorId, input.reference]);
    const r = await run('create_payment_link', input);
    expect(r.body.ok).toBe(true);
    expect(await posts()).toHaveLength(1); // adopted by the lookup alone
    expect((await statusOf(input.reference)).status).toBe('created');
    // the lookup before the POST fails: the POST gets the expire_by 400, and the lookup after any 400 on a repeat adopts
    const second = await lostCreate();
    await adminSql(`update public.payment_requests set expires_at = now() - interval '1 minute' where connector_id = $1 and reference = $2`, [connectorId, second.reference]);
    await mocks.fault({ method: 'GET', path: POST_LINKS, status: 500, times: 1 });
    const r2 = await run('create_payment_link', second);
    expect(r2.body.ok).toBe(true);
    expect((await statusOf(second.reference)).status).toBe('created');
    expect(await links()).toHaveLength(2);
    // both lookups fail: nothing is known, the request stays creating
    const third = await lostCreate();
    await adminSql(`update public.payment_requests set expires_at = now() - interval '1 minute' where connector_id = $1 and reference = $2`, [connectorId, third.reference]);
    await mocks.fault({ method: 'GET', path: POST_LINKS, status: 500, times: 2 });
    expect((await run('create_payment_link', third)).body).toMatchObject({ ok: false, responseClass: 'unknown' });
    expect((await statusOf(third.reference)).status).toBe('creating');
  });

  test('[integrations] a twin that marked the request error does not stop the winner finishing it as created', async () => {
    const input = base();
    const ctx = svcCtx(ws);
    const call = { operation: `${key}.create_payment_link`, inputs: input, context: 'post_action' as const, idempotencyKey: randomUUID() };
    const prepared = await db.withWorker(ws, ctx.requestId, (tx) => svc.prepareCall(tx, ctx, call));
    // the loser (a concurrent call whose POST was refused) marks the row error while the winner's POST is in flight
    await adminSql(`update public.payment_requests set status = 'error' where connector_id = $1 and reference = $2`, [connectorId, input.reference]);
    const outcome = await svc.performCall(prepared, {});
    const res = await db.withWorker(ws, ctx.requestId, (tx) => svc.finishCall(tx, ctx, prepared, outcome));
    expect(res).toMatchObject({ ok: true });
    const all = await links();
    expect(all).toHaveLength(1);
    expect(await statusOf(input.reference)).toMatchObject({ status: 'created', provider_id: all[0].id });
  });

  test('[integrations] a fresh create sends expire_by with a margin over the 15-minute minimum', async () => {
    await create({ expiresInMinutes: 15 });
    const [req] = await posts();
    const sent = Number(req.body?.expire_by);
    expect(sent).toBeGreaterThanOrEqual(Math.floor(Date.now() / 1000) - 5 + 15 * 60 + 55);
    expect(sent).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 15 * 60 + 61);
    // the maximum is capped, not exceeded by the margin
    await create({ expiresInMinutes: 183 * 24 * 60 });
    const [, max] = await posts();
    expect(Number(max.body?.expire_by)).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 183 * 24 * 3600);
  });

  test('[integrations] amount below 100 paise is rejected before any call', async () => {
    for (const amountMinor of [99, 0, -5, 100.5, '500']) {
      const r = await run('create_payment_link', base({ amountMinor }));
      expect([amountMinor, r.status, r.body.code]).toEqual([amountMinor, 422, 'type_mismatch']);
    }
    expect(await mocks.requests()).toHaveLength(0);
    expect((await run('create_payment_link', base({ amountMinor: 100 }))).body.ok).toBe(true);
  });

  test('[integrations] non-INR is rejected', async () => {
    const before = await requestCount();
    const r = await run('create_payment_link', base({ currency: 'USD' }));
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('unsupported_currency');
    expect((await run('create_payment_link', base({ currency: 'INR' }))).body.ok).toBe(true);
    expect(await requestCount()).toBe(before + 1);
    expect(await posts()).toHaveLength(1);
  });

  test('[integrations] pre-call errors are permanent for a post_action', async () => {
    await expect(postAction('create_payment_link', base({ amountMinor: 10 }))).rejects.toMatchObject({ code: 'type_mismatch' });
    await expect(postAction('create_payment_link', base({ currency: 'USD' }))).rejects.toMatchObject({ code: 'unsupported_currency' });
    expect(await mocks.requests()).toHaveLength(0);
  });

  test('[integrations] same caller reference with a different amount, customer or partial flag is 409 payment_reference_conflict', async () => {
    const input = base();
    expect((await run('create_payment_link', input)).body.ok).toBe(true);
    const seen = (await mocks.requests()).length;
    const variants: Record<string, unknown>[] = [
      { ...input, amountMinor: 60_000 },
      { ...input, customer: { ...input.customer, email: 'other@example.test' } },
      { ...input, customer: { name: 'Asha Rao' } },
      { ...input, allowPartial: true, minFirstPartialMinor: 10_000 },
    ];
    for (const v of variants) {
      const r = await run('create_payment_link', v);
      expect([r.status, r.body.code]).toEqual([409, 'payment_reference_conflict']);
    }
    expect((await mocks.requests()).length).toBe(seen);
    // a different description, notify or expiry is not a conflict: the stored request wins
    const same = await run('create_payment_link', { ...input, description: 'Changed', expiresInMinutes: 30 });
    expect(same.body.ok).toBe(true);
  });

  test('[integrations] concurrent same-reference calls make one request', async () => {
    const input = base();
    const rs = await Promise.all([1, 2, 3, 4].map(() => run('create_payment_link', input)));
    for (const r of rs) expect([r.status, r.body.ok]).toEqual([200, true]);
    expect(new Set(rs.map((r) => outOf(r.body).requestId)).size).toBe(1);
    expect(await links()).toHaveLength(1);
    const [n] = await adminSql<{ n: number }>(`select count(*)::int n from public.payment_requests where connector_id = $1 and reference = $2`, [connectorId, input.reference]);
    expect(n.n).toBe(1);
    expect(outOf(rs[0].body).status).toBe('created');
  });

  test('[integrations] a reference whose request is expired or cancelled returns that record', async () => {
    const a = await create();
    const cancel = await run('cancel_payment_link', { requestId: outOf(a.result).requestId });
    expect(cancel.body).toMatchObject({ ok: true, output: { status: 'cancelled' } });
    const again = await run('create_payment_link', a.input);
    expect(outOf(again.body)).toMatchObject({ requestId: outOf(a.result).requestId, status: 'cancelled' });
    const b = await create();
    await adminSql(`update public.payment_requests set status = 'expired' where id = $1`, [outOf(b.result).requestId]);
    expect(outOf((await run('create_payment_link', b.input)).body)).toMatchObject({ requestId: outOf(b.result).requestId, status: 'expired' });
    expect(await posts()).toHaveLength(2); // never a new link under an old reference
  });

  test('[integrations] expiry window is enforced', async () => {
    for (const expiresInMinutes of [5, 14, 183 * 24 * 60 + 1, 1.5, '60']) {
      const r = await run('create_payment_link', base({ expiresInMinutes }));
      expect([expiresInMinutes, r.status, r.body.code]).toEqual([expiresInMinutes, 422, 'type_mismatch']);
    }
    expect(await mocks.requests()).toHaveLength(0);
    expect((await run('create_payment_link', base({ expiresInMinutes: 15 }))).body.ok).toBe(true);
    await create();
    const [, def] = await posts();
    expect(Math.abs(Number(def.body?.expire_by) - (Date.now() / 1000 + 1440 * 60 + 60))).toBeLessThan(30);
  });

  test('[integrations] notify defaults to on for each contact given', async () => {
    await create(); // email and contact, no notify
    await create({ customer: { name: 'No Contact' } });
    await create({ customer: { email: 'only@example.test' } });
    await create({ notify: {} });
    await create({ notify: { email: true } });
    const sent = (await posts()).map((p) => p.body?.notify);
    expect(sent).toEqual([{ sms: true, email: true }, { sms: false, email: false }, { sms: false, email: true }, { sms: false, email: false }, { sms: false, email: true }]);
    const noContact = await run('create_payment_link', base({ customer: { email: 'a@example.test' }, notify: { sms: true } }));
    expect([noContact.status, noContact.body.code]).toEqual([422, 'type_mismatch']);
    const noEmail = await run('create_payment_link', base({ customer: { contact: '+919000000019' }, notify: { email: true } }));
    expect([noEmail.status, noEmail.body.code]).toEqual([422, 'type_mismatch']);
  });

  test('[integrations] partial payments', async () => {
    const noMin = await run('create_payment_link', base({ allowPartial: true }));
    expect([noMin.status, noMin.body.code]).toEqual([422, 'type_mismatch']);
    for (const min of [99, 50_000, 60_000]) expect((await run('create_payment_link', base({ allowPartial: true, minFirstPartialMinor: min }))).status).toBe(422);
    expect((await run('create_payment_link', base({ minFirstPartialMinor: 10_000 }))).status).toBe(422); // a minimum without allowPartial
    expect(await mocks.requests()).toHaveLength(0);
    const { result } = await create({ allowPartial: true, minFirstPartialMinor: 10_000 });
    const [req] = await posts();
    expect(req.body).toMatchObject({ accept_partial: true, first_min_partial_amount: 10_000 });
    expect((await requestRow(outOf(result).requestId)).allow_partial).toBe(true);
    await create();
    const [, plain] = await posts();
    expect(plain.body).not.toHaveProperty('accept_partial');
    expect(plain.body).not.toHaveProperty('first_min_partial_amount');
  });

  test('[integrations] callbackUrl must be on the builder origin', async () => {
    for (const callbackUrl of ['https://evil.example.test/pay', 'javascript:alert(1)', 'not a url', 'https://builder.example.test.evil.test/x']) {
      const r = await run('create_payment_link', base({ callbackUrl }));
      expect([callbackUrl, r.status, r.body.code]).toEqual([callbackUrl, 422, 'invalid_url']);
    }
    expect(await mocks.requests()).toHaveLength(0);
    await create({ callbackUrl: 'https://builder.example.test/thanks' });
    const [req] = await posts();
    expect(req.body).toMatchObject({ callback_url: 'https://builder.example.test/thanks', callback_method: 'get' });
  });

  test('[integrations] 429 is retryable, a 502 on create is unknown and never retried, 401 and 403 are permanent and scrubbed', async () => {
    // 429: nothing was accepted, so a post_action is asked to retry; the request stays creating and the next try is the same one
    await mocks.fault({ method: 'POST', path: POST_LINKS, status: 429, times: 1, body: { error: { description: 'slow down' } } });
    const idem = randomUUID();
    const input = base();
    const retry = await postAction('create_payment_link', input, idem);
    expect(retry).toMatchObject({ retryInSeconds: expect.any(Number) });
    const done = await postAction('create_payment_link', input, idem);
    expect(done).toMatchObject({ ok: true });
    expect(await links()).toHaveLength(1);
    // 502/504 on create: the outcome is unknown, no auto-retry (a person or the reconcile job decides)
    for (const status of [502, 504]) {
      await mocks.fault({ method: 'POST', path: POST_LINKS, status, times: 1 });
      const r = await postAction('create_payment_link', base());
      expect(r).toMatchObject({ ok: false, responseClass: 'unknown' });
      expect(r).not.toHaveProperty('retryInSeconds');
    }
    // while a 502 on a read is retried
    const link = await create();
    await mocks.fault({ method: 'GET', path: `/razorpay/v1/payment_links/${(await requestRow(outOf(link.result).requestId)).provider_id}`, status: 502, times: 1 });
    expect(await postAction('fetch_payment_link', { requestId: outOf(link.result).requestId })).toMatchObject({ retryInSeconds: expect.any(Number) });
    // 401 and a 403 whose text echoes the credentials
    await mocks.fault({ method: 'POST', path: POST_LINKS, status: 401, times: 1, body: { error: { description: `bad ${KEY_ID}:${SECRET}` } } });
    const u = await run('create_payment_link', base());
    expect(u.body).toMatchObject({ ok: false, status: 401, responseClass: 'permanent' });
    await mocks.fault({ method: 'POST', path: POST_LINKS, status: 403, times: 1, body: { error: { description: `denied ${SECRET} ${B64} ${KEY_ID}` } } });
    const f = await run('create_payment_link', base());
    expect(f.body).toMatchObject({ ok: false, status: 403, responseClass: 'permanent' });
    for (const r of [u, f]) {
      const text = JSON.stringify(r.body);
      for (const s of [SECRET, B64, encodeURIComponent(SECRET)]) expect(text).not.toContain(s);
    }
    const ledger = JSON.stringify(await adminSql(`select inputs, output, error from public.integration_calls where id = any($1::uuid[])`, [[u.body.call_id, f.body.call_id]]));
    for (const s of [SECRET, B64]) expect(ledger).not.toContain(s);
    expect(f.body.error).toContain('•••');
  });

  test('[integrations] fetch maps provider statuses', async () => {
    const { result } = await create({ allowPartial: true, minFirstPartialMinor: 10_000 });
    const { requestId } = outOf(result);
    const id = (await requestRow(requestId)).provider_id as string;
    const fetchIt = async () => (await run('fetch_payment_link', { requestId })).body as ExecuteResult;
    expect(await fetchIt()).toMatchObject({ ok: true, output: { status: 'created', amountPaidMinor: 0 } });
    await admin(`/__mock/razorpay/pay/${id}`, { amount: 12_000 });
    expect(await fetchIt()).toMatchObject({ ok: true, output: { status: 'partially_paid', amountPaidMinor: 12_000 } });
    await admin(`/__mock/razorpay/pay/${id}`, { amount: 38_000 });
    expect(await fetchIt()).toMatchObject({ ok: true, output: { status: 'paid', amountPaidMinor: 50_000 } });
    const e = await create();
    await admin(`/__mock/razorpay/expire/${(await requestRow(outOf(e.result).requestId)).provider_id}`, {});
    expect(await (async () => (await run('fetch_payment_link', { requestId: outOf(e.result).requestId })).body)()).toMatchObject({ output: { status: 'expired', amountPaidMinor: 0 } });
    const c = await create();
    await run('cancel_payment_link', { requestId: outOf(c.result).requestId });
    expect((await run('fetch_payment_link', { requestId: outOf(c.result).requestId })).body).toMatchObject({ output: { status: 'cancelled' } });
    // fetch is a read: it never writes the request row
    expect((await requestRow(requestId)).status).toBe('created');
    // a member may read
    expect((await run('fetch_payment_link', { requestId }, {}, 'bob')).body.ok).toBe(true);
    // bad ids
    expect((await run('fetch_payment_link', { requestId: 'nope' })).status).toBe(422);
    expect((await run('fetch_payment_link', { requestId: randomUUID() })).status).toBe(404);
  });

  test('[integrations] cancel is idempotent', async () => {
    const { result } = await create();
    const { requestId } = outOf(result);
    const first = await run('cancel_payment_link', { requestId });
    expect(first.body).toMatchObject({ ok: true, output: { status: 'cancelled' } });
    expect((await requestRow(requestId)).status).toBe('cancelled');
    const cancels = async () => ((await mocks.requests()) as Recorded[]).filter((r) => r.path.endsWith('/cancel')).length;
    expect(await cancels()).toBe(1);
    const second = await run('cancel_payment_link', { requestId });
    expect(second.body).toMatchObject({ ok: true, output: { status: 'cancelled' } });
    expect(await cancels()).toBe(1); // no second call
    // partially paid: money moved, so it is not cancelled either (409, nothing sent)
    const part = await create({ allowPartial: true, minFirstPartialMinor: 10_000 });
    await adminSql(`update public.payment_requests set status = 'partially_paid', amount_paid_minor = 12000 where id = $1`, [outOf(part.result).requestId]);
    const partRes = await run('cancel_payment_link', { requestId: outOf(part.result).requestId });
    expect([partRes.status, partRes.body.code]).toEqual([409, 'conflict']);
    expect(await cancels()).toBe(1);
    // paid: 409 conflict, nothing sent
    const paid = await create();
    await admin(`/__mock/razorpay/pay/${(await requestRow(outOf(paid.result).requestId)).provider_id}`, { amount: 50_000 });
    await run('fetch_payment_link', { requestId: outOf(paid.result).requestId });
    await adminSql(`update public.payment_requests set status = 'paid', amount_paid_minor = 50000 where id = $1`, [outOf(paid.result).requestId]);
    const refused = await run('cancel_payment_link', { requestId: outOf(paid.result).requestId });
    expect([refused.status, refused.body.code]).toEqual([409, 'conflict']);
    expect(await cancels()).toBe(1);
    // a cancel whose answer was lost: the provider refuses the repeat, the platform confirms and settles
    const lost = await create();
    await mocks.fault({ method: 'POST', path: `/razorpay/v1/payment_links/${(await requestRow(outOf(lost.result).requestId)).provider_id}/cancel`, drop: true, times: 1 });
    expect((await run('cancel_payment_link', { requestId: outOf(lost.result).requestId })).body.ok).toBe(false);
    const healed = await run('cancel_payment_link', { requestId: outOf(lost.result).requestId });
    expect(healed.body).toMatchObject({ ok: true, output: { status: 'cancelled' } });
  });

  test('[integrations] resend notification and find by reference', async () => {
    const { result, input } = await create();
    const { requestId } = outOf(result);
    expect((await run('resend_notification', { requestId, medium: 'sms' })).body).toMatchObject({ ok: true, output: { ok: true } });
    expect(((await mocks.requests()) as Recorded[]).some((r) => r.path.endsWith('/notify_by/sms'))).toBe(true);
    expect((await run('resend_notification', { requestId, medium: 'fax' })).status).toBe(422);
    const noEmail = await create({ customer: { contact: '+919000000019' } });
    expect((await run('resend_notification', { requestId: outOf(noEmail.result).requestId, medium: 'email' })).status).toBe(422);
    await run('cancel_payment_link', { requestId });
    const cancelled = await run('resend_notification', { requestId, medium: 'sms' });
    expect([cancelled.status, cancelled.body.code]).toEqual([409, 'conflict']);
    expect((await run('find_by_reference', { reference: input.reference })).body).toMatchObject({ ok: true, output: { found: true, status: 'cancelled' } });
    expect((await run('find_by_reference', { reference: newRef() })).body).toMatchObject({ ok: true, output: { found: false, status: null } });
    // a 504 on resend is unknown, not retried
    const fresh = await create();
    await mocks.fault({ method: 'POST', path: `/razorpay/v1/payment_links/${(await requestRow(outOf(fresh.result).requestId)).provider_id}/notify_by/email`, status: 504, times: 1 });
    expect(await postAction('resend_notification', { requestId: outOf(fresh.result).requestId, medium: 'email' })).toMatchObject({ ok: false, responseClass: 'unknown' });
  });

  test('[integrations] the ledger holds no customer data', async () => {
    const input = base({ customer: { name: 'Zed Qwerty', email: 'zed.qwerty@example.test', contact: '+919000000014' } });
    const ok = await run('create_payment_link', input);
    await mocks.fault({ method: 'POST', path: POST_LINKS, status: 400, times: 1, body: { error: { description: 'contact +919000000025 and zed.other@example.test and Zed Qwerty are invalid', field: 'customer' } } });
    const bad = await run('create_payment_link', base({ customer: { name: 'Zed Qwerty', email: 'zed.qwerty@example.test', contact: '+919000000014' } }));
    expect(bad.body.ok).toBe(false);
    const rows = JSON.stringify(await adminSql(`select inputs, output, error from public.integration_calls where id = any($1::uuid[])`, [[ok.body.call_id, bad.body.call_id]]));
    for (const pii of ['Zed Qwerty', 'zed.qwerty', '9000000014', '9000000025', 'zed.other']) expect(rows).not.toContain(pii);
    expect(rows).not.toContain(input.reference); // a reference may be a phone number: the ledger keeps a fingerprint
    expect(rows).toMatch(/sha256:[0-9a-f]{16}/);
    expect(JSON.stringify(bad.body)).not.toContain('9000000025');
    // the customer lives on the request row only, under RLS
    const [stored] = await adminSql<{ customer: { email: string } }>(`select customer from public.payment_requests where id = $1`, [outOf(ok.body).requestId]);
    expect(stored.customer.email).toBe('zed.qwerty@example.test');
  });

  test('[integrations] a row reference needs a payment binding', async () => {
    const table = await makeTable(ws, 'alice', `pay_rows_${randomUUID().slice(0, 6)}`, [colReq('text', { key: 'name', label: 'name' })]);
    const rowRes = await (as('alice').post(`/v1/tables/${table.id}/rows`).send({ values: { name: 'A' } }));
    expect(rowRes.status).toBeLessThan(300);
    const rowId = rowRes.body.id as string;
    const ctx: TenantContext = { workspaceId: ws, actor: { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} }, requestId: 'req-rowref' };
    const call = (input: Record<string, unknown>) => svc.execute(ctx, { operation: `${key}.create_payment_link`, inputs: input, context: 'pre_call', rowRef: { tableId: table.id, rowId } });
    await expect(call(base())).rejects.toMatchObject({ code: 'invalid_config' });
    expect(await mocks.requests()).toHaveLength(0);
    await adminSql(`insert into public.payment_bindings (workspace_id, connector_id, table_id) values ($1, $2, $3)`, [ws, connectorId, table.id]);
    // no request holds two connections: the access check runs inside the prepare transaction, never in a nested one
    let open = 0;
    let deepest = 0;
    const wrap = <K extends 'withTenant' | 'withWorker'>(name: K) => {
      const orig = db[name].bind(db) as (...a: unknown[]) => Promise<unknown>;
      return jest.spyOn(db, name).mockImplementation(((...a: unknown[]) => {
        open += 1;
        deepest = Math.max(deepest, open);
        return orig(...a).finally(() => (open -= 1));
      }) as never);
    };
    const spies = [wrap('withTenant'), wrap('withWorker')];
    const input = base();
    let linked: ExecuteResult;
    try {
      linked = (await call(input)) as ExecuteResult;
    } finally {
      for (const sp of spies) sp.mockRestore();
    }
    expect(deepest).toBe(1);
    expect(linked.ok).toBe(true);
    expect(await requestRow(outOf(linked).requestId)).toMatchObject({ table_id: table.id, row_id: rowId });
    // the same reference from another row, another table, or none is a different payment: 409
    const row2 = (await as('alice').post(`/v1/tables/${table.id}/rows`).send({ values: { name: 'B' } })).body.id as string;
    const other = await makeTable(ws, 'alice', `pay_rows2_${randomUUID().slice(0, 6)}`, [colReq('text', { key: 'name', label: 'name' })]);
    await adminSql(`insert into public.payment_bindings (workspace_id, connector_id, table_id) values ($1, $2, $3)`, [ws, connectorId, other.id]);
    const seen = (await mocks.requests()).length;
    for (const rowRef of [{ tableId: table.id, rowId: row2 }, { tableId: other.id, rowId }, undefined]) {
      const r = svc.execute(ctx, { operation: `${key}.create_payment_link`, inputs: input, context: 'pre_call', ...(rowRef ? { rowRef } : {}) });
      await expect(r).rejects.toMatchObject({ code: expect.stringMatching(/payment_reference_conflict|not_found/) });
    }
    expect((await mocks.requests()).length).toBe(seen);
    const same = (await call(input)) as ExecuteResult;
    expect(outOf(same).requestId).toBe(outOf(linked).requestId);
    // an archived row, a row that does not exist: not found, nothing sent
    const gone = (await as('alice').post(`/v1/tables/${table.id}/rows`).send({ values: { name: 'C' } })).body.id as string;
    expect((await as('alice').post(`/v1/tables/${table.id}/rows/${gone}/archive`).send({})).status).toBeLessThan(300);
    const seen2 = (await mocks.requests()).length;
    for (const id of [gone, randomUUID()]) {
      const r = svc.execute(ctx, { operation: `${key}.create_payment_link`, inputs: base(), context: 'pre_call', rowRef: { tableId: table.id, rowId: id } });
      await expect(r).rejects.toMatchObject({ code: 'not_found' });
    }
    expect((await mocks.requests()).length).toBe(seen2);
  });

  test('[integrations] write operations need manage_integrations; reads do not', async () => {
    const before = await requestCount();
    const w = await run('create_payment_link', base(), {}, 'bob');
    expect([w.status, w.body.code]).toEqual([403, 'missing_permission']);
    expect(await requestCount()).toBe(before);
    const { result } = await create();
    expect((await run('cancel_payment_link', { requestId: outOf(result).requestId }, {}, 'bob')).status).toBe(403);
    expect((await run('fetch_payment_link', { requestId: outOf(result).requestId }, {}, 'bob')).body.ok).toBe(true);
  });

  test('[integrations] breaker and rate limit apply', async () => {
    const { result } = await create();
    const { requestId } = outOf(result);
    const id = (await requestRow(requestId)).provider_id;
    await mocks.fault({ method: 'GET', path: `/razorpay/v1/payment_links/${id}`, status: 503, times: 10 });
    const pre = () => svc.execute(svcCtx(ws), { operation: `${key}.fetch_payment_link`, inputs: { requestId }, context: 'pre_call' });
    for (let i = 0; i < 5; i++) expect((await pre()).ok).toBe(false);
    await expect(pre()).rejects.toMatchObject({ code: 'circuit_open' });
    expect(((await mocks.requests()) as Recorded[]).filter((r) => r.path.endsWith(`/${id}`))).toHaveLength(5);
  });

  test('[integrations] cross-tenant requestId is 404', async () => {
    const { result } = await create();
    const { requestId } = outOf(result);
    const other = await installIn(otherWs, 'rzp_test_OtherWs000001');
    const before = (await mocks.requests()).length;
    for (const op of ['fetch_payment_link', 'cancel_payment_link']) {
      const r = await run(op, { requestId }, {}, 'alice', other.key, otherWs);
      expect([op, r.status, r.body.code]).toEqual([op, 404, 'not_found']);
    }
    expect((await run('resend_notification', { requestId, medium: 'sms' }, {}, 'alice', other.key, otherWs)).status).toBe(404);
    expect((await mocks.requests()).length).toBe(before);
    // and a second connector of the same workspace cannot reach it either
    const sibling = await installIn(ws, 'rzp_test_Sibling000001');
    expect((await run('fetch_payment_link', { requestId }, {}, 'alice', sibling.key)).status).toBe(404);
    // the same caller reference under another connector is its own request
    const input = base();
    const a = await run('create_payment_link', input);
    const b = await run('create_payment_link', input, {}, 'alice', sibling.key);
    expect(outOf(b.body).requestId).not.toBe(outOf(a.body).requestId);
    expect(await links()).toHaveLength(3);
  });
});
