// Uber OAuth mock (CE-I3; oauth2_client_credentials). Run by `npm run test:scripts`.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { startMockServer } from '../server.mjs';

describe('[testing] uber client-credentials mock', () => {
  let server;
  const call = (path, init = {}) => fetch(`${server.url}${path}`, init);
  const token = (params, headers = {}) =>
    call('/uber/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(params).toString() });

  before(async () => {
    server = await startMockServer({ port: 0, enabled: true });
  });
  after(async () => {
    await server?.close();
  });
  beforeEach(async () => {
    await call('/uber/_admin/oauth-reset', { method: 'POST' });
  });

  test('issues a bearer token for client_credentials; the token opens /uber/v1/me', async () => {
    const res = await token({ grant_type: 'client_credentials', client_id: 'cid', client_secret: 'sec', scope: 'fleet.read' });
    assert.equal(res.status, 200);
    const t = await res.json();
    assert.equal(t.token_type, 'Bearer');
    assert.equal(t.expires_in, 3600);
    assert.equal(t.scope, 'fleet.read');
    assert.equal(t.refresh_token, undefined, 'no refresh token in this grant');
    assert.equal((await call('/uber/v1/me', { headers: { authorization: `Bearer ${t.access_token}` } })).status, 200);
    assert.equal((await call('/uber/v1/me', { headers: { authorization: 'Bearer nope' } })).status, 401);
    assert.equal((await call('/uber/v1/me')).status, 401);
  });

  test('accepts Basic client auth; rejects other grants and a missing client', async () => {
    const basic = `Basic ${Buffer.from('cid:sec').toString('base64')}`;
    assert.equal((await token({ grant_type: 'client_credentials' }, { authorization: basic })).status, 200);
    assert.equal((await token({ grant_type: 'password', client_id: 'a', client_secret: 'b' })).status, 400);
    const bad = await token({ grant_type: 'client_credentials' });
    assert.equal(bad.status, 401);
    assert.equal((await bad.json()).error, 'invalid_client');
  });

  test('an expired token is refused (_admin/oauth-expire)', async () => {
    const t = await (await token({ grant_type: 'client_credentials', client_id: 'cid', client_secret: 'sec' })).json();
    await call('/uber/_admin/oauth-expire', { method: 'POST' });
    assert.equal((await call('/uber/v1/me', { headers: { authorization: `Bearer ${t.access_token}` } })).status, 401);
  });

  test('the request log carries no client secret, Basic credential or issued token', async () => {
    const t = await (await token({ grant_type: 'client_credentials', client_id: 'cid', client_secret: 'LEAK-SECRET' })).json();
    await token({ grant_type: 'client_credentials' }, { authorization: `Basic ${Buffer.from('cid:LEAK-BASIC').toString('base64')}` });
    await call('/uber/v1/me', { headers: { authorization: `Bearer ${t.access_token}` } });
    const log = JSON.stringify(await (await call('/__mock/requests')).json());
    for (const leak of ['LEAK-SECRET', Buffer.from('cid:LEAK-BASIC').toString('base64'), t.access_token]) assert.ok(!log.includes(leak), leak);
  });
});
