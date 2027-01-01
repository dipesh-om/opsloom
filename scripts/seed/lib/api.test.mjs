import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apiAs, fireTransition, isTransientCheckError, formatApiError, parseEnvFile, loadSeedEnv, SEED_USERS, signInToken } from './api.mjs';
describe('[testing] demo seeder API client', () => {

const ENV = { PLATFORM_URL: 'http://127.0.0.1:59998', BUILDER_URL: 'http://127.0.0.1:56301' };
const json = (status, body) => ({ ok: status >= 200 && status < 300, status, headers: { getSetCookie: () => [] }, json: async () => body ?? {}, text: async () => (body === undefined ? '' : JSON.stringify(body)) });

function stub(routes) {
  const calls = [];
  const authCalls = [];
  const f = async (url, init = {}) => {
    if (url.includes('/v1/auth/')) {
      authCalls.push({ url, init });
      return json(200, { token: 'tok-1' });
    }
    calls.push({ url, init });
    return routes(url, init);
  };
  return { f, calls, authCalls };
}

test('seed users are the 14 of 02 §10', () => {
  assert.equal(SEED_USERS.length, 14);
  assert.ok(SEED_USERS.includes('zed') && SEED_USERS.includes('mohan'));
});

test('sign-in goes through Better Auth as <user>@example.com / password123 with the builder Origin, then fetches the token', async () => {
  const { f, authCalls } = stub(() => json(200, {}));
  await apiAs('carol', { fetch: f, env: ENV });
  const [c, t] = authCalls;
  assert.equal(c.url, 'http://127.0.0.1:59998/v1/auth/sign-in/email');
  assert.equal(c.init.headers.origin, ENV.BUILDER_URL);
  assert.deepEqual(JSON.parse(c.init.body), { email: 'carol@example.com', password: 'password123' });
  assert.equal(t.url, 'http://127.0.0.1:59998/v1/auth/token');
});

test('unknown user is refused; the password is never in the message', async () => {
  await assert.rejects(() => apiAs('nobody', { fetch: async () => json(200, {}), env: ENV }), /unknown seed user/);
  const bad = async () => json(400, { message: 'Invalid email or password' });
  await assert.rejects(() => signInToken('alice', { fetch: bad, env: ENV }), (e) => /400/.test(e.message) && !/password123/.test(e.message));
});

test('requests go to PLATFORM_URL with the bearer token and JSON body', async () => {
  const { f, calls } = stub(() => json(201, { id: 'x' }));
  const api = await apiAs('alice', { fetch: f, env: ENV });
  assert.deepEqual(await api.post('/v1/a', { k: 1 }), { id: 'x' });
  const c = calls[0];
  assert.equal(c.url, 'http://127.0.0.1:59998/v1/a');
  assert.equal(c.init.method, 'POST');
  assert.equal(c.init.headers.authorization, 'Bearer tok-1');
  assert.equal(c.init.headers['content-type'], 'application/json');
  assert.equal(c.init.body, '{"k":1}');
  assert.equal(c.init.headers['idempotency-key'], undefined);
});

test('base URL comes from env: PLATFORM_URL, else PORT; neither is an error; ports 3001-3003 are refused', async () => {
  for (const [env, base] of [[{ ...ENV, PLATFORM_URL: undefined, PORT: '56603' }, 'http://127.0.0.1:56603']]) {
    const { f, calls } = stub(() => json(200, []));
    await (await apiAs('alice', { fetch: f, env })).get('/v1/x');
    assert.equal(calls[0].url, `${base}/v1/x`);
  }
});

test('no PLATFORM_URL or PORT is refused, and so are the shared dev ports', async () => {
  const f = async () => json(200, { token: 't' });
  await assert.rejects(() => apiAs('alice', { fetch: f, env: { ...ENV, PLATFORM_URL: undefined } }), /PLATFORM_URL \(or PORT\) is not set/);
  for (const port of ['3001', '3002', '3003']) {
    await assert.rejects(() => apiAs('alice', { fetch: f, env: { ...ENV, PLATFORM_URL: `http://127.0.0.1:${port}` } }), /reserved/);
    await assert.rejects(() => apiAs('alice', { fetch: f, env: { ...ENV, PLATFORM_URL: undefined, PORT: port } }), /reserved/);
  }
});

test('idempotencyKey option sends Idempotency-Key', async () => {
  const { f, calls } = stub(() => json(201, {}));
  const api = await apiAs('alice', { fetch: f, env: ENV });
  await api.post('/v1/t/rows', { a: 1 }, { idempotencyKey: 'seed:rows:vehicles:MH12AB1001' });
  await api.patch('/v1/t/rows', { a: 1 }, { idempotencyKey: 'k2' });
  assert.equal(calls[0].init.headers['idempotency-key'], 'seed:rows:vehicles:MH12AB1001');
  assert.equal(calls[1].init.headers['idempotency-key'], 'k2');
});

test('204 returns null; get/put/patch/del use their methods', async () => {
  const { f, calls } = stub(() => json(204));
  const api = await apiAs('alice', { fetch: f, env: ENV });
  assert.equal(await api.del('/v1/x/1'), null);
  await api.get('/v1/x'); await api.put('/v1/x', {}); await api.patch('/v1/x', {});
  assert.deepEqual(calls.map((c) => c.init.method), ['DELETE', 'GET', 'PUT', 'PATCH']);
});

test('non-2xx throws "<status> <code>: <message>"', async () => {
  const { f } = stub(() => json(409, { code: 'duplicate_key', message: 'A table with key x already exists', details: { key: 'x' } }));
  const api = await apiAs('alice', { fetch: f, env: ENV });
  await assert.rejects(() => api.post('/v1/m/tables', {}), (e) => {
    assert.equal(e.message, '409 duplicate_key: A table with key x already exists');
    assert.equal(e.status, 409);
    assert.equal(e.code, 'duplicate_key');
    return true;
  });
});

test('formatApiError handles envelopes, nested errors, arrays and plain text', () => {
  assert.equal(formatApiError(404, { code: 'not_found', message: 'gone' }), '404 not_found: gone');
  assert.equal(formatApiError(422, { error: { code: 'validation_failed', message: 'bad' } }), '422 validation_failed: bad');
  assert.equal(
    formatApiError(422, { code: 'invalid_values', message: 'Some values are invalid', details: { errors: { code: 'Already used by CTY-0003', year: 'Must be a number' } } }),
    '422 invalid_values: Some values are invalid (code: Already used by CTY-0003; year: Must be a number)',
  );
  assert.equal(formatApiError(400, { message: ['a', 'b'] }), '400 error: a; b');
  assert.equal(formatApiError(502, 'Bad gateway'), '502 error: Bad gateway');
  assert.equal(formatApiError(500, null), '500 error: ');
});

test('env file parsing and loading never override the environment', () => {
  assert.deepEqual(parseEnvFile('# c\nA=1\nexport B="two"\nC=\'3\'\nbad line\n'), { A: '1', B: 'two', C: '3' });
  const env = { A: 'keep' };
  loadSeedEnv('/nonexistent-dir', env);
  assert.deepEqual(env, { A: 'keep' });
});

test('401 refreshes the token and retries once; a second 401 throws', async () => {
  let n = 0; const tokens = [];
  const f = async (url, init = {}) => {
    if (url.endsWith('/v1/auth/token')) return json(200, { token: `tok-${++n}` });
    if (url.includes('/v1/auth/')) return json(200, {});
    tokens.push(init.headers.authorization);
    return tokens.length === 1 ? json(401, { code: 'unauthorized', message: 'expired' }) : json(200, { ok: 1 });
  };
  const api = await apiAs('alice', { fetch: f, env: ENV });
  assert.deepEqual(await api.get('/v1/x'), { ok: 1 });
  assert.deepEqual(tokens, ['Bearer tok-1', 'Bearer tok-2']);
  const always = async (url) => (url.includes('/v1/auth/') ? json(200, { token: 't' }) : json(401, { code: 'unauthorized', message: 'no' }));
  await assert.rejects(async () => (await apiAs('alice', { fetch: always, env: ENV })).get('/v1/x'), /^Error: 401 unauthorized: no$/);
});

test('429 with Retry-After is waited (capped at 65 s) and retried; the retries are bounded', async () => {
  const withRa = (ra) => ({ ...json(429, { code: 'rate_limited', message: 'slow' }), headers: { getSetCookie: () => [], get: (h) => (h === 'retry-after' ? ra : null) } });
  const delays = []; let calls = 0;
  const f = async (url) => (url.includes('/v1/auth/') ? json(200, { token: 't' }) : (calls++, calls === 1 ? withRa('7') : calls === 2 ? withRa('900') : json(200, { ok: 1 })));
  const api = await apiAs('alice', { fetch: f, env: ENV, sleep: async (ms) => delays.push(ms), jitter: () => 250 });
  assert.deepEqual(await api.get('/v1/x'), { ok: 1 });
  assert.deepEqual(delays, [7250, 65_000]);
  let n = 0;
  const forever = async (url) => (url.includes('/v1/auth/') ? json(200, { token: 't' }) : (n++, withRa('1')));
  const d2 = [];
  await assert.rejects(async () => (await apiAs('alice', { fetch: forever, env: ENV, sleep: async (ms) => d2.push(ms), jitter: () => 0 })).get('/v1/x'), /^Error: 429 rate_limited: slow$/);
  assert.equal(n, 13);
  assert.ok(d2.every((ms) => ms === 1000));
});

test('429 and 503 retry with backoff, then succeed or throw; other statuses do not retry', async () => {
  const delays = []; let calls = 0;
  const f = async (url) => {
    if (url.includes('/v1/auth/')) return json(200, { token: 't' });
    calls++;
    return calls < 3 ? json(calls === 1 ? 429 : 503, { code: 'rate_limited', message: 'slow' }) : json(200, { ok: 1 });
  };
  const api = await apiAs('alice', { fetch: f, env: ENV, sleep: async (ms) => delays.push(ms) });
  assert.deepEqual(await api.get('/v1/x'), { ok: 1 });
  assert.deepEqual(delays, [100, 200]);
  const down = async (url) => (url.includes('/v1/auth/') ? json(200, { token: 't' }) : json(503, { code: 'unavailable', message: 'down' }));
  const d2 = [];
  await assert.rejects(async () => (await apiAs('alice', { fetch: down, env: ENV, sleep: async (ms) => d2.push(ms) })).get('/v1/x'), /^Error: 503 unavailable: down$/);
  assert.equal(d2.length, 4);
  let c400 = 0;
  const bad = async (url) => (url.includes('/v1/auth/') ? json(200, { token: 't' }) : (c400++, json(400, { code: 'validation_failed', message: 'x' })));
  await assert.rejects(async () => (await apiAs('alice', { fetch: bad, env: ENV })).get('/v1/x'), /400 validation_failed/);
  assert.equal(c400, 1);
});

test('SEED_ALLOW_SHARED_PORT=1 is the only opt-in for ports 3001-3003, and only for the port: a remote host is still refused', async () => {
  const f = async () => json(200, { token: 't' });
  await assert.rejects(() => apiAs('alice', { fetch: f, env: { ...ENV, PLATFORM_URL: 'http://127.0.0.1:3003', SEED_ALLOW_SHARED_PORT: '0' } }), /reserved/);
  await assert.rejects(() => apiAs('alice', { fetch: f, env: { ...ENV, PLATFORM_URL: 'https://api.example.com:3003', SEED_ALLOW_SHARED_PORT: '1' } }), /not local/);
  const { f: g, calls } = stub(() => json(200, []));
  const pw = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'api-pw-')), 'pw'); fs.writeFileSync(pw, 'private-demo\n', { mode: 0o400 });
  const live = { ...ENV, PLATFORM_URL: 'http://127.0.0.1:3003', SEED_ALLOW_SHARED_PORT: '1' };
  await assert.rejects(() => apiAs('alice', { fetch: g, env: live }), /needs SEED_DEMO_PASSWORD_FILE/); // live never falls back to password123
  assert.equal(calls.length, 0);
  await (await apiAs('alice', { fetch: g, env: { ...live, SEED_DEMO_PASSWORD_FILE: pw } })).get('/v1/x');
  assert.equal(calls.at(-1).url, 'http://127.0.0.1:3003/v1/x');
});

test('non-local hosts are refused unless SEED_ALLOW_REMOTE=1', async () => {
  const f = async () => json(200, { token: 't' });
  await assert.rejects(() => apiAs('alice', { fetch: f, env: { ...ENV, PLATFORM_URL: 'https://api.example.com' } }), /PLATFORM_URL host/);
  await apiAs('alice', { fetch: f, env: { ...ENV, PLATFORM_URL: 'http://[::1]:59998' } });
  await apiAs('alice', { fetch: f, env: { ...ENV, PLATFORM_URL: 'http://localhost:59998' } });
  await apiAs('alice', { fetch: f, env: { ...ENV, PLATFORM_URL: 'https://api.example.com', SEED_ALLOW_REMOTE: '1' } });
});


test('fireTransition retries a transient binding-limit check failure (1 s, 3 s, … up to five retries) and nothing else', async () => {
  const slow = Object.assign(new Error('422 checks_failed: Check "DP ready" could not run: Binding resolution took longer than 2 s'), { status: 422 });
  const waits = [];
  const sleep = async (ms) => void waits.push(ms);
  const seen = [];
  const api = { post: async (url, body, opts) => { seen.push({ url, body, opts }); if (seen.length < 3) throw slow; return { ok: 1 }; } };
  assert.deepEqual(await fireTransition(api, 'r1', 'request', { input: { a: 1 }, idempotencyKey: 'k-1', sleep }), { ok: 1 });
  assert.deepEqual(waits, [1000, 3000]);
  assert.equal(seen.length, 3);
  assert.deepEqual(seen[2], { url: '/v1/runs/r1/transitions/request', body: { input: { a: 1 } }, opts: { idempotencyKey: 'k-1' } });
  // gives up after the last retry
  await assert.rejects(fireTransition({ post: async () => { throw slow; } }, 'r1', 'x', { sleep }), /Binding resolution/);
  // other errors are not retried
  let n = 0;
  const other = Object.assign(new Error('409 conflict: nope'), { status: 409 });
  await assert.rejects(fireTransition({ post: async () => { n++; throw other; } }, 'r1', 'x', { sleep }), /nope/);
  assert.equal(n, 1);
  const check = Object.assign(new Error('422 checks_failed: Check "Vehicle in pool" failed: Vehicle is not in the pool'), { status: 422 });
  n = 0;
  await assert.rejects(fireTransition({ post: async () => { n++; throw check; } }, 'r1', 'x', { sleep }), /not in the pool/);
  assert.equal(n, 1);
});

});

describe('[testing] demo seeder API client: transient checks', () => {
  test('isTransientCheckError: the engine\'s "not ready yet" 422 is retried too, a plain check failure is not', () => {
    const e = (status, message) => Object.assign(new Error(message), { status });
    assert.equal(isTransientCheckError(e(422, '422 checks_failed: The request is not ready yet, try again in a moment')), true);
    assert.equal(isTransientCheckError(e(422, '422 checks_failed: Vehicle is not in the pool')), false);
    assert.equal(isTransientCheckError(e(409, 'The request is not ready yet, try again in a moment')), false);
  });

  test('the 2 s binding limit on any call is retried after 1, 2, 4, 8, 8 s with a log line each, then thrown; other 422s are not retried', async () => {
    const ENV = { PLATFORM_URL: 'http://127.0.0.1:59998', BUILDER_URL: 'http://127.0.0.1:56301' };
    const json = (status, body) => ({ ok: status >= 200 && status < 300, status, headers: { getSetCookie: () => [] }, json: async () => body ?? {}, text: async () => (body === undefined ? '' : JSON.stringify(body)) });
    const msg = { code: 'binding_limit', message: 'Binding resolution took longer than 2 s' };
    const mk = (failures) => {
      let calls = 0;
      const f = async (url) => (url.includes('/v1/auth/') ? json(200, { token: 't' }) : ++calls <= failures ? json(422, msg) : json(200, { ok: 1 }));
      return { f, calls: () => calls };
    };
    const delays = []; const logs = [];
    const a = mk(3);
    const api = await apiAs('alice', { fetch: a.f, env: ENV, sleep: async (ms) => delays.push(ms), log: (l) => logs.push(l) });
    assert.deepEqual(await api.post('/v1/tables/t/rows', { values: {} }, { idempotencyKey: 'seed:rows:t:1' }), { ok: 1 });
    assert.deepEqual(delays, [1000, 2000, 4000]);
    assert.equal(logs.length, 3);
    assert.match(logs[0], /retry 1\/5 in 1 s: POST \/v1\/tables\/t\/rows hit the 2 s binding limit/);
    const nokey = mk(1);
    const api3 = await apiAs('alice', { fetch: nokey.f, env: ENV, sleep: async () => {}, log: () => {} });
    await assert.rejects(api3.post('/v1/x', {}), /binding_limit/);
    assert.equal(nokey.calls(), 1);
    assert.deepEqual(await (await apiAs('alice', { fetch: mk(1).f, env: ENV, sleep: async () => {}, log: () => {} })).post('/v1/x', {}, { idempotencyKey: 'seed:abc12345' }), { ok: 1 });
    const never = mk(99); const d2 = [];
    const api2 = await apiAs('alice', { fetch: never.f, env: ENV, sleep: async (ms) => d2.push(ms), log: () => {} });
    await assert.rejects(api2.post('/v1/x', {}, { idempotencyKey: 'seed:abc12345' }), /422 binding_limit: Binding resolution took longer than 2 s/);
    assert.deepEqual(d2, [1000, 2000, 4000, 8000, 8000]);
    assert.equal(never.calls(), 6);
    const other = (async () => { let c = 0; const f = async (url) => (url.includes('/v1/auth/') ? json(200, { token: 't' }) : (c++, json(422, { code: 'binding_limit', message: 'Query bindings can return at most 5000 rows in total' }))); const x = await apiAs('alice', { fetch: f, env: ENV, sleep: async () => {}, log: () => {} }); await assert.rejects(x.get('/v1/x'), /5000 rows/); return c; })();
    assert.equal(await other, 1);
  });
});
