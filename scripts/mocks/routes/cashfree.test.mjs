// Cashfree mock routes (Track H Task 6; 02-interfaces §13.8). Run by `npm run test:scripts`.
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import { startMockServer } from '../server.mjs';

const H = { 'x-api-version': '2026-01-01', 'x-client-id': 'CF_client_a', 'x-client-secret': 'cfsk_secret' };
const BASES = ['/cashfree/pg', '/cashfree-sandbox/pg'];

describe('[testing] cashfree mock', () => {
  let server;
  const call = (method, path, body, headers = H) =>
    fetch(`${server.url}${path}`, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const idem = () => ({ ...H, 'x-idempotency-key': randomUUID() });
  const seed = (over = {}) => call('POST', '/__mock/cashfree/terminals', { cf_terminal_id: '1001', ...over }, {});
  const order = (over = {}) => ({
    order_id: `wb_${randomUUID().replaceAll('-', '')}`,
    order_amount: 123.45,
    order_currency: 'INR',
    customer_details: { customer_id: 'c1', customer_phone: '9000000019' },
    order_expiry_time: new Date(Date.now() + 30 * 60_000).toISOString(),
    order_note: 'Payment x',
    terminal: { terminal_type: 'AGENT', terminal_id: 'T_1001', cf_terminal_id: '1001' },
    ...over,
  });

  before(async () => {
    server = await startMockServer({ port: 0, enabled: true });
  });
  after(async () => {
    await server?.close();
  });
  beforeEach(async () => {
    await call('DELETE', '/__mock/cashfree/state', undefined, {});
    await call('DELETE', '/__mock/faults', undefined, {});
    await call('DELETE', '/__mock/requests', undefined, {});
  });

  for (const base of BASES) {
    test(`${base}: needs the version and client headers`, async () => {
      await seed();
      assert.equal((await call('GET', `${base}/terminal/1001`, undefined, {})).status, 401);
      assert.equal((await call('GET', `${base}/terminal/1001`, undefined, { ...H, 'x-api-version': 'nope' })).status, 400);
      assert.equal((await call('GET', `${base}/terminal/1001`)).status, 200);
    });
  }

  test('terminals are scoped to the client id; the qrcodes fallback lists the same terminal', async () => {
    await seed({ client_id: 'CF_client_a' });
    const t = await (await call('GET', `${BASES[0]}/terminal/1001`)).json();
    assert.equal(t.terminal_type, 'AGENT');
    assert.equal(t.client_id, undefined);
    assert.equal((await call('GET', `${BASES[0]}/terminal/1001`, undefined, { ...H, 'x-client-id': 'CF_other' })).status, 404);
    const list = await (await call('GET', `${BASES[1]}/terminal/qrcodes?cf_terminal_id=1001`)).json();
    assert.equal(list.length, 1);
    assert.equal((await (await call('GET', `${BASES[1]}/terminal/qrcodes?cf_terminal_id=nope`)).json()).length, 0);
    await call('POST', '/__mock/cashfree/lookup-mode', { mode: 'qrcodes-only' }, {});
    assert.equal((await call('GET', `${BASES[0]}/terminal/1001`)).status, 404);
    assert.equal((await (await call('GET', `${BASES[0]}/terminal/qrcodes?cf_terminal_id=1001`)).json()).length, 1);
  });

  test('an order needs an active terminal, a UUID idempotency key and a valid body; a repeated order_id is 409', async () => {
    await seed();
    assert.equal((await call('POST', `${BASES[0]}/orders`, order())).status, 400); // no idempotency key
    assert.equal((await call('POST', `${BASES[0]}/orders`, order(), idem())).status, 400); // terminal PENDING
    await call('POST', '/__mock/cashfree/activate/T_1001', undefined, {});
    for (const bad of [{ order_amount: 0.5 }, { order_amount: 1.234 }, { order_currency: 'USD' }, { order_expiry_time: new Date(Date.now() + 60_000).toISOString() }, { order_expiry_time: new Date(Date.now() + 14.9 * 60_000).toISOString() }, { order_note: 'ab' }]) {
      assert.equal((await call('POST', `${BASES[0]}/orders`, order(bad), idem())).status, 400, JSON.stringify(bad));
    }
    const body = order({ order_amount: '123.45' });
    const ok = await call('POST', `${BASES[0]}/orders`, body, idem());
    assert.equal(ok.status, 200);
    const o = await ok.json();
    assert.equal(o.order_status, 'ACTIVE');
    assert.equal(o.order_amount, 123.45);
    assert.match(o.cf_order_id, /^\d+$/);
    const dup = await call('POST', `${BASES[1]}/orders`, body, idem());
    assert.equal(dup.status, 409);
    assert.equal((await dup.json()).code, 'order_already_exists');
  });

  test('the same idempotency key replays; a different body with it is 422; forgetting the keys exposes the duplicate', async () => {
    await seed({ terminal_status: 'ACTIVE' });
    const h = idem();
    const body = order();
    const a = await (await call('POST', `${BASES[0]}/orders`, body, h)).json();
    const b = await (await call('POST', `${BASES[0]}/orders`, body, h)).json();
    assert.equal(b.cf_order_id, a.cf_order_id);
    assert.equal((await call('POST', `${BASES[0]}/orders`, { ...body, order_amount: 5 }, h)).status, 422);
    await call('POST', '/__mock/cashfree/forget-idempotency', undefined, {});
    assert.equal((await call('POST', `${BASES[0]}/orders`, body, h)).status, 409);
  });

  test('a QR for an active order has a upi:// url and an image; pay settles only the full amount; terminate and expiry follow the rules', async () => {
    await seed({ terminal_status: 'ACTIVE' });
    const body = order();
    const o = await (await call('POST', `${BASES[0]}/orders`, body, idem())).json();
    const qrReq = { cf_order_id: o.cf_order_id, cf_terminal_id: '1001', payment_method: 'QR_CODE' };
    assert.equal((await call('POST', `${BASES[0]}/terminal/transactions`, { ...qrReq, cf_terminal_id: '999' }, idem())).status, 400);
    const qr = await (await call('POST', `${BASES[0]}/terminal/transactions`, qrReq, idem())).json();
    assert.match(qr.payment_url, /^upi:\/\//);
    assert.ok(qr.qrcode.length > 20);
    const under = await (await call('POST', '/__mock/cashfree/pay/' + body.order_id, { amount: 100 }, {})).json();
    assert.equal(under.order_status, 'ACTIVE');
    assert.equal(under.underpaid, true);
    const paid = await (await call('POST', '/__mock/cashfree/pay/' + body.order_id, { amount: 123.45, utr: 'U1' }, {})).json();
    assert.equal(paid.order_status, 'PAID');
    assert.equal((await (await call('GET', `${BASES[0]}/orders/${body.order_id}`)).json()).order_status, 'PAID');
    assert.equal((await call('PATCH', `${BASES[0]}/orders/${body.order_id}`, { order_status: 'TERMINATED' })).status, 400);
    const o2 = order();
    await call('POST', `${BASES[1]}/orders`, o2, idem());
    assert.equal((await (await call('PATCH', `${BASES[1]}/orders/${o2.order_id}`, { order_status: 'TERMINATED' })).json()).order_status, 'TERMINATED');
    assert.equal((await call('PATCH', `${BASES[1]}/orders/${o2.order_id}`, { order_status: 'TERMINATED' })).status, 400);
    assert.equal((await call('GET', `${BASES[1]}/orders/nope`)).status, 404);
  });

  test('rate-limit answers 429 with x-ratelimit-retry, then recovers; faults apply to the routes', async () => {
    await seed({ terminal_status: 'ACTIVE' });
    await call('POST', '/__mock/cashfree/rate-limit', { pathIncludes: '/orders', times: 1, retry: 7 }, {});
    const limited = await call('POST', `${BASES[0]}/orders`, order(), idem());
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get('x-ratelimit-retry'), '7');
    assert.equal((await call('POST', `${BASES[0]}/orders`, order(), idem())).status, 200);
    await call('POST', '/__mock/faults', { method: 'POST', path: `${BASES[0]}/orders`, status: 502, times: 1 }, {});
    assert.equal((await call('POST', `${BASES[0]}/orders`, order(), idem())).status, 502);
  });

  test('deliver signs timestamp + raw body; tamper changes exactly one thing', async () => {
    await seed({ terminal_status: 'ACTIVE' });
    const o = order();
    await call('POST', `${BASES[0]}/orders`, o, idem());
    await call('POST', `/__mock/cashfree/pay/${o.order_id}`, { amount: 123.45, utr: 'U9' }, {});
    const b64 = (secret, data) => createHmac('sha256', secret).update(data).digest('base64');
    const deliver = async (extra = {}) => (await call('POST', '/__mock/cashfree/deliver', { secret: 'cfsk_test', orderId: o.order_id, ...extra }, {})).json();
    const ok = await deliver();
    const ts = ok.headers['x-webhook-timestamp'];
    assert.match(ts, /^\d{13}$/); // epoch milliseconds (A15)
    assert.equal(ok.headers['x-webhook-signature'], b64('cfsk_test', ts + ok.rawBody));
    const body = JSON.parse(ok.rawBody);
    assert.equal(body.type, 'PAYMENT_SUCCESS_WEBHOOK');
    assert.equal(body.data.order.order_id, o.order_id);
    assert.equal(body.data.payment.payment_amount, 123.45);
    assert.equal(body.data.terminal_details.cf_terminal_id, '1001');
    const t = await deliver({ tamper: 'timestamp' });
    assert.equal(Number(t.headers['x-webhook-timestamp']) - Number(ts) >= 0, true);
    assert.notEqual(t.headers['x-webhook-signature'], b64('cfsk_test', t.headers['x-webhook-timestamp'] + t.rawBody));
    const old = await deliver({ timestamp: 1000 });
    assert.equal(old.headers['x-webhook-timestamp'], '1000');
    assert.equal(old.headers['x-webhook-signature'], b64('cfsk_test', '1000' + old.rawBody));
    const bad = await deliver({ tamper: 'body' });
    assert.notEqual(bad.headers['x-webhook-signature'], b64('cfsk_test', bad.headers['x-webhook-timestamp'] + bad.rawBody));
    assert.notEqual(bad.rawBody, ok.rawBody);
    const other = await deliver({ terminal: { cf_terminal_id: '9999' } });
    assert.equal(JSON.parse(other.rawBody).data.terminal_details.cf_terminal_id, '9999');
    assert.equal(JSON.parse((await deliver({ terminal: null })).rawBody).data.terminal_details, undefined);
    assert.equal(JSON.parse((await deliver({ type: 'REFUND_STATUS_WEBHOOK' })).rawBody).type, 'REFUND_STATUS_WEBHOOK');
    assert.equal((await call('POST', '/__mock/cashfree/deliver', { orderId: o.order_id }, {})).status, 400);
    assert.equal((await call('POST', '/__mock/cashfree/deliver', { secret: 's', orderId: 'nope' }, {})).status, 404);
  });
});
