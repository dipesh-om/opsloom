// The OAuth mock (Track H Task 1; scripts/mocks/routes/oauth.mjs). Run by `npm run test:scripts`.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { startMockServer } from './server.mjs';

describe('[inflow] OAuth mock', () => {
  let server;
  const base = () => `${server.url}/oauth/google`;
  const token = (params) => fetch(`${base()}/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params).toString() });
  const admin = (path, method = 'POST') => fetch(`${base()}/_admin/${path}`, { method });
  const stats = async () => (await admin('stats', 'GET')).json();
  const authorize = async (state = 's1') => {
    const r = await fetch(`${base()}/o/oauth2/v2/auth?redirect_uri=${encodeURIComponent('http://app.test/cb')}&state=${state}`, { redirect: 'manual' });
    return new URL(r.headers.get('location'));
  };

  before(async () => {
    server = await startMockServer({ port: 0, enabled: true });
  });
  after(() => server?.close());
  beforeEach(() => admin('reset'));

  test('authorize redirects to redirect_uri with a one-time code and the state; the code buys tokens once', async () => {
    const loc = await authorize('abc');
    assert.equal(loc.origin + loc.pathname, 'http://app.test/cb');
    assert.equal(loc.searchParams.get('state'), 'abc');
    const code = loc.searchParams.get('code');
    const ok = await (await token({ grant_type: 'authorization_code', code })).json();
    assert.match(ok.access_token, /^at-google/);
    assert.match(ok.refresh_token, /^rt-google/);
    assert.equal(ok.expires_in, 3600);
    const replay = await token({ grant_type: 'authorization_code', code });
    assert.equal(replay.status, 400);
    assert.equal((await replay.json()).error, 'invalid_grant');
  });

  test('refresh issues a new access token without a refresh token, counts calls, honours revoke, delay and expires', async () => {
    const first = await (await token({ grant_type: 'authorization_code', code: (await authorize()).searchParams.get('code') })).json();
    await admin('expires?seconds=120');
    const r = await (await token({ grant_type: 'refresh_token', refresh_token: first.refresh_token })).json();
    assert.notEqual(r.access_token, first.access_token);
    assert.equal(r.refresh_token, undefined);
    assert.equal(r.expires_in, 120);
    assert.equal((await stats()).refreshCalls, 1);
    const started = Date.now();
    await admin('delay?ms=150');
    await token({ grant_type: 'refresh_token', refresh_token: first.refresh_token });
    assert.ok(Date.now() - started >= 140);
    await admin('revoke');
    const revoked = await token({ grant_type: 'refresh_token', refresh_token: first.refresh_token });
    assert.equal(revoked.status, 400);
    assert.equal((await revoked.json()).error, 'invalid_grant');
    assert.equal((await stats()).refreshCalls, 3);
  });

  test('admin fail, scope, omit and echo shape the token responses', async () => {
    const first = await (await token({ grant_type: 'authorization_code', code: (await authorize()).searchParams.get('code') })).json();
    await admin('fail?status=503');
    const down = await token({ grant_type: 'refresh_token', refresh_token: first.refresh_token });
    assert.equal(down.status, 503);
    await admin('fail?status=0');
    await admin('scope?value=openid');
    assert.equal((await (await token({ grant_type: 'refresh_token', refresh_token: first.refresh_token })).json()).scope, 'openid');
    await admin('scope?value=');
    await admin('omit?field=access_token');
    assert.equal((await (await token({ grant_type: 'refresh_token', refresh_token: first.refresh_token })).json()).access_token, undefined);
    await admin('omit?field=');
    await admin('echo?on=1');
    const bad = await (await token({ grant_type: 'authorization_code', code: 'zzz', client_secret: 'shh' })).json();
    assert.equal(bad.error, 'invalid_grant');
    assert.match(bad.error_description, /code=zzz/);
    assert.match(bad.error_description, /client_secret=shh/);
  });

  test('resource accepts only tokens this server issued', async () => {
    const first = await (await token({ grant_type: 'authorization_code', code: (await authorize()).searchParams.get('code') })).json();
    assert.equal((await fetch(`${base()}/resource`, { headers: { authorization: `Bearer ${first.access_token}` } })).status, 200);
    assert.equal((await fetch(`${base()}/resource`, { headers: { authorization: 'Bearer nope' } })).status, 401);
    assert.equal((await fetch(`${base()}/resource`)).status, 401);
  });
});
