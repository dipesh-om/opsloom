// Razorpay mock routes (Track H Task 5; 02-interfaces §13.8). Run by `npm run test:scripts`.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import { startMockServer } from '../server.mjs';

const AUTH = `Basic ${Buffer.from('rzp_test_abc:secret').toString('base64')}`;
const LINKS = '/razorpay/v1/payment_links/';

describe('[testing] razorpay mock', () => {
  let server;
  const call = (method, path, body, headers = { authorization: AUTH }) =>
    fetch(`${server.url}${path}`, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const mk = (over = {}) => ({ amount: 50000, currency: 'INR', reference_id: `r_${Math.random().toString(36).slice(2)}`, expire_by: Math.floor(Date.now() / 1000) + 3600, ...over });

  before(async () => {
    server = await startMockServer({ port: 0, enabled: true });
  });
  after(async () => {
    await server?.close();
  });
  beforeEach(async () => {
    await call('DELETE', '/__mock/razorpay/links');
    await call('DELETE', '/__mock/faults');
  });

  test('needs Basic auth', async () => {
    assert.equal((await call('POST', LINKS, mk(), {})).status, 401);
    assert.equal((await call('POST', LINKS, mk(), { authorization: `Basic ${Buffer.from('nope:x').toString('base64')}` })).status, 401);
  });

  test('creates in paise, validates, and refuses a repeated reference_id with the documented 400', async () => {
    const body = mk();
    const ok = await call('POST', LINKS, body);
    assert.equal(ok.status, 200);
    const link = await ok.json();
    assert.match(link.id, /^plink_/);
    assert.equal(link.status, 'created');
    assert.equal(link.payments, null);
    const dup = await call('POST', LINKS, body);
    assert.equal(dup.status, 400);
    assert.equal((await dup.json()).error.field, 'reference_id');
    for (const bad of [{ amount: 99 }, { currency: 'USD' }, { expire_by: Math.floor(Date.now() / 1000) + 60 }, { accept_partial: true }]) {
      assert.equal((await call('POST', LINKS, mk(bad))).status, 400, JSON.stringify(bad));
    }
    const listed = await (await call('GET', `${LINKS}?reference_id=${body.reference_id}`)).json();
    assert.equal(listed.payment_links.length, 1);
    assert.equal((await (await call('GET', `${LINKS}?reference_id=zzz`)).json()).payment_links.length, 0);
  });

  test('validates expire_by before the duplicate check, with no slack on the 15-minute minimum', async () => {
    const body = mk();
    assert.equal((await call('POST', LINKS, body)).status, 200);
    const bad = await call('POST', LINKS, { ...body, expire_by: Math.floor(Date.now() / 1000) + 600 });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error.field, 'expire_by'); // not reference_id: a repeat can fail for another reason first
    assert.equal((await call('POST', LINKS, mk({ expire_by: Math.floor(Date.now() / 1000) + 15 * 60 - 1 }))).status, 400);
    assert.equal((await call('POST', LINKS, mk({ expire_by: Math.floor(Date.now() / 1000) + 15 * 60 + 5 }))).status, 200);
  });

  test('pay, partial pay, expire, cancel and notify follow the status rules', async () => {
    const a = await (await call('POST', LINKS, mk({ accept_partial: true, first_min_partial_amount: 10000 }))).json();
    let l = await (await call('POST', `/__mock/razorpay/pay/${a.id}`, { amount: 20000 })).json();
    assert.equal(l.status, 'partially_paid');
    l = await (await call('POST', `/__mock/razorpay/pay/${a.id}`, { amount: 30000 })).json();
    assert.equal(l.status, 'paid');
    assert.equal((await call('POST', `${LINKS}${a.id}/cancel`)).status, 400);
    assert.equal((await (await call('GET', `${LINKS}${a.id}`)).json()).payments.length, 2);
    const b = await (await call('POST', LINKS, mk())).json();
    assert.equal((await call('POST', `${LINKS}${b.id}/notify_by/sms`)).status, 200);
    assert.equal((await call('POST', `${LINKS}${b.id}/notify_by/fax`)).status, 400);
    assert.equal((await (await call('POST', `${LINKS}${b.id}/cancel`)).json()).status, 'cancelled');
    assert.equal((await call('POST', `${LINKS}${b.id}/notify_by/sms`)).status, 400);
    const c = await (await call('POST', LINKS, mk())).json();
    await call('POST', `/__mock/razorpay/expire/${c.id}`);
    assert.equal((await (await call('GET', `${LINKS}${c.id}`)).json()).status, 'expired');
  });

  test('faults apply to the routes', async () => {
    await call('POST', '/__mock/faults', { method: 'POST', path: LINKS, status: 502, times: 1 });
    assert.equal((await call('POST', LINKS, mk())).status, 502);
    assert.equal((await call('POST', LINKS, mk())).status, 200);
  });

  test('deliver signs the raw body with the given secret; tamper changes exactly one thing', async () => {
    const l = await (await call('POST', LINKS, mk())).json();
    await call('POST', `/__mock/razorpay/pay/${l.id}`, { amount: 50000 });
    const hex = (secret, raw) => createHmac('sha256', secret).update(raw).digest('hex');
    const deliver = async (extra = {}) => (await call('POST', '/__mock/razorpay/deliver', { secret: 'whsec_test', event: 'payment_link.paid', linkId: l.id, ...extra }, {})).json();
    const ok = await deliver();
    assert.equal(ok.headers['x-razorpay-signature'], hex('whsec_test', ok.rawBody));
    assert.ok(ok.headers['x-razorpay-event-id']);
    const body = JSON.parse(ok.rawBody);
    assert.equal(body.event, 'payment_link.paid');
    assert.equal(body.payload.payment_link.entity.reference_id, l.reference_id);
    assert.equal(body.payload.payment_link.entity.amount_paid, 50000);
    const bad = await deliver({ tamper: 'body' });
    assert.notEqual(bad.headers['x-razorpay-signature'], hex('whsec_test', bad.rawBody));
    const sig = await deliver({ tamper: 'signature', raw: ok.rawBody });
    assert.equal(sig.rawBody, ok.rawBody);
    assert.notEqual(sig.headers['x-razorpay-signature'], ok.headers['x-razorpay-signature']);
    assert.match(sig.headers['x-razorpay-signature'], /^[0-9a-f]{64}$/);
    const over = await deliver({ raw: 'not json', headers: { 'x-extra': 'a', 'x-razorpay-event-id': null } });
    assert.equal(over.rawBody, 'not json');
    assert.equal(over.headers['x-razorpay-event-id'], undefined);
    assert.equal(over.headers['x-extra'], 'a');
    assert.equal((await deliver({ signedOver: 'something else' })).headers['x-razorpay-signature'], hex('whsec_test', 'something else'));
    assert.equal((await call('POST', '/__mock/razorpay/deliver', { event: 'x', linkId: l.id }, {})).status, 400);
    assert.equal((await call('POST', '/__mock/razorpay/deliver', { secret: 's', linkId: 'plink_nope' }, {})).status, 404);
  });

  describe('QR codes (CE-L5e)', () => {
    const QR = '/razorpay/v1/payments/qr_codes';
    const qr = (over = {}) => ({ type: 'upi_qr', name: 'Order 1', usage: 'single_use', fixed_amount: true, payment_amount: 25000, close_by: Math.floor(Date.now() / 1000) + 3600, notes: { wb_ref: 'wbq_abc' }, ...over });

    test('creates a single-use fixed-amount QR and validates the shape', async () => {
      const ok = await call('POST', QR, qr());
      assert.equal(ok.status, 200);
      const q = await ok.json();
      assert.match(q.id, /^qr_/);
      assert.deepEqual([q.status, q.payments_count_received, q.payments_amount_received, q.notes.wb_ref], ['active', 0, 0, 'wbq_abc']);
      assert.match(q.image_url, /^https:\/\//);
      for (const bad of [{ usage: 'multiple_use' }, { fixed_amount: false }, { payment_amount: 5 }, { type: 'bharat_qr' }, { close_by: 5 }]) assert.equal((await call('POST', QR, qr(bad))).status, 400);
      assert.equal((await call('POST', QR, qr(), {})).status, 401);
    });

    test('has NO unique reference: the same notes make a second QR, and the list finds both by time window, newest first', async () => {
      const a = await (await call('POST', QR, qr())).json();
      const b = await (await call('POST', QR, qr())).json();
      assert.notEqual(a.id, b.id);
      const list = await (await call('GET', `${QR}?count=10`)).json();
      assert.deepEqual(list.items.map((i) => i.id), [b.id, a.id]);
      assert.equal((await (await call('GET', `${QR}?from=${Math.floor(Date.now() / 1000) + 600}`)).json()).count, 0);
    });

    test('a payment closes a single-use QR with reason paid, shows in its payments, and can be refunded', async () => {
      const q = await (await call('POST', QR, qr())).json();
      assert.equal((await call('POST', `/__mock/razorpay/qr-pay/${q.id}`, { amount: 100 })).status, 400);
      const paid = await (await call('POST', `/__mock/razorpay/qr-pay/${q.id}`, { amount: 25000 })).json();
      assert.deepEqual([paid.status, paid.close_reason, paid.payments_amount_received], ['closed', 'paid', 25000]);
      const pays = await (await call('GET', `${QR}/${q.id}/payments`)).json();
      assert.equal(pays.count, 1);
      assert.equal(pays.items[0].status, 'captured');
      const refund = await call('POST', `/razorpay/v1/payments/${pays.items[0].id}/refund`, { amount: 25000 });
      assert.equal(refund.status, 200);
      assert.equal((await call('POST', `/__mock/razorpay/qr-pay/${q.id}`, { amount: 25000 })).status, 400);
    });

    test('close and expiry: on demand closes once, an expired QR reads closed', async () => {
      const q = await (await call('POST', QR, qr())).json();
      assert.equal((await (await call('POST', `${QR}/${q.id}/close`)).json()).close_reason, 'on_demand');
      assert.equal((await call('POST', `${QR}/${q.id}/close`)).status, 400);
      const e = await (await call('POST', QR, qr())).json();
      assert.equal((await (await call('POST', `/__mock/razorpay/qr-expire/${e.id}`)).json()).close_reason, null);
      assert.equal((await call('GET', `${QR}/qr_nope`)).status, 400);
    });
  });
});
