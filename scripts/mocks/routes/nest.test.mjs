// Nest mock routes (CE-I3; SMS / WhatsApp / email). Run by `npm run test:scripts`.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { startMockServer } from '../server.mjs';

describe('[testing] nest mock', () => {
  let server;
  const call = (path, init = {}) => fetch(`${server.url}${path}`, init);
  const send = (body, headers = {}) =>
    call('/nest/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer nest_test_key', ...headers }, body: JSON.stringify(body) });

  before(async () => {
    server = await startMockServer({ port: 0, enabled: true });
  });
  after(async () => {
    await server?.close();
  });
  beforeEach(async () => {
    await call('/nest/_admin/reset', { method: 'POST' });
  });

  test('requires a Bearer key', async () => {
    const res = await call('/nest/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(res.status, 401);
  });

  test('sends sms, whatsapp and email; rejects bad input', async () => {
    for (const [channel, to] of [['sms', '+919000000008'], ['whatsapp', '+919000000008'], ['email', 'a@example.com']]) {
      const res = await send({ channel, to, body: 'hello' });
      assert.equal(res.status, 202);
      const out = await res.json();
      assert.match(out.id, /^NST-\d{5}$/);
      assert.equal(out.status, 'queued');
    }
    assert.equal((await send({ channel: 'fax', to: '+919000000008', body: 'x' })).status, 400);
    assert.equal((await send({ channel: 'sms', to: 'not-a-phone', body: 'x' })).status, 400);
    assert.equal((await send({ channel: 'email', to: 'nope', body: 'x' })).status, 400);
    assert.equal((await send({ channel: 'sms', to: '+919000000008' })).status, 400, 'body or template required');
  });

  test('the same Idempotency-Key returns the same message once', async () => {
    const a = await (await send({ channel: 'sms', to: '+919000000008', body: 'otp' }, { 'idempotency-key': 'k1' })).json();
    const b = await send({ channel: 'sms', to: '+919000000008', body: 'otp' }, { 'idempotency-key': 'k1' });
    assert.equal(b.status, 200);
    assert.deepEqual(await b.json(), { ...a, replayed: true });
    const list = await (await call('/nest/_admin/messages')).json();
    assert.equal(list.items.length, 1);
  });

  test('GET message shows delivery state; failing numbers end failed', async () => {
    const ok = await (await send({ channel: 'sms', to: '+919000000008', body: 'x' })).json();
    const got = await (await call(`/nest/v1/messages/${ok.id}`, { headers: { authorization: 'Bearer k' } })).json();
    assert.equal(got.status, 'delivered');
    const bad = await (await send({ channel: 'sms', to: '+919000000000', body: 'x' })).json();
    const gotBad = await (await call(`/nest/v1/messages/${bad.id}`, { headers: { authorization: 'Bearer k' } })).json();
    assert.equal(gotBad.status, 'failed');
    assert.equal(gotBad.error_code, 'invalid_number');
    assert.equal((await call('/nest/v1/messages/NST-99999', { headers: { authorization: 'Bearer k' } })).status, 404);
  });

  test('the admin list never echoes the Authorization header', async () => {
    await send({ channel: 'sms', to: '+919000000008', body: 'x' });
    const raw = await (await call('/nest/_admin/messages')).text();
    assert.ok(!raw.includes('nest_test_key'));
  });

  test('the key is not in the request log', async () => {
    await send({ channel: 'sms', to: '+919000000008', body: 'x' });
    assert.ok(!JSON.stringify(await (await call('/__mock/requests')).json()).includes('nest_test_key'));
  });
});
