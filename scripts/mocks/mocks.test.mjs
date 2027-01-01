// Mock API server (N Task 13; 02-interfaces §11.4). Run by `npm run test:scripts` (glob scripts/**/*.test.{mjs,ts}).
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { startMockServer } from './server.mjs';

describe('[testing] mock API server', () => {
  let server;
  const get = (path, init) => fetch(`${server.url}${path}`, init);
  const json = async (path) => (await get(path)).json();
  const post = async (path, body, headers = {}) =>
    (await get(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })).json();

  before(async () => {
    server = await startMockServer({ port: 0, enabled: true });
  });
  after(async () => {
    await server?.close();
  });

  test('pincode: known, region fallback, 000 → 404, bad → 400', async () => {
    assert.deepEqual(await json('/pincode?pin=560001'), { pin: '560001', city: 'Bengaluru', district: 'Bengaluru Urban', state: 'Karnataka', country: 'India' });
    const missing = await get('/pincode?pin=560000');
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), { error: 'PIN code not found' });
    const bad = await get('/pincode?pin=12');
    assert.equal(bad.status, 400);
    assert.deepEqual(await bad.json(), { error: 'PIN code must be 6 digits' });
    assert.deepEqual(await json('/pincode?pin=612345'), { pin: '612345', city: 'Kochi', district: 'Kochi 12', state: 'Kerala', country: 'India' });
  });

  test('dl-verify: valid, suspended, not found', async () => {
    const ok = await post('/dl-verify', { dl_number: 'ka01 2020-1234567', dob: '1990-01-01' });
    assert.equal(ok.valid, true);
    assert.equal(ok.dl_number, 'KA0120201234567');
    assert.equal(ok.state_code, 'KA');
    assert.equal(ok.dob, '1990-01-01');
    assert.equal(ok.reason, null);
    assert.deepEqual(await post('/dl-verify', { dl_number: 'ka01 2020-1234567' }), { ...ok, dob: null }, 'hash-derived fields are stable');
    assert.equal((await post('/dl-verify', { dl_number: 'KA0100000000000' })).reason, 'Licence is suspended');
    assert.equal((await post('/dl-verify', { dl_number: 'X1' })).reason, 'Licence number not found');
    const notJson = await get('/dl-verify', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{nope' });
    assert.equal(notJson.status, 400);
    assert.deepEqual(await notJson.json(), { valid: false, reason: 'Send JSON' });
  });

  test('pan-verify and vendors', async () => {
    assert.deepEqual(await post('/pan-verify', { pan: 'abcpe1234f' }), { valid: true, pan: 'ABCPE1234F', name: 'E. HOLDER', category: 'Individual', reason: null });
    assert.deepEqual(await post('/pan-verify', { pan: 'ABCDE1234F' }), { valid: false, pan: 'ABCDE1234F', reason: 'Invalid PAN' });
    assert.deepEqual(await json('/vendors?city=pune'), { items: [{ id: 'v-pun-01', name: 'Deccan Drive', city: 'Pune', rating: 4.5 }], total: 1 });
    assert.equal((await json('/vendors')).total, 10);
    assert.deepEqual((await json('/vendors?q=fleet&city=Bengaluru')).items.map((v) => v.id), ['v-blr-01']);
  });

  test('hooks: capture stores headers and body, fail=N answers 503 but still captures, DELETE clears', async () => {
    assert.equal((await get('/hooks/captured/t9', { method: 'DELETE' })).status, 204);
    assert.deepEqual(await json('/hooks/captured/t9'), []);
    const bad = await get('/hooks/capture/t9?fail=1', { method: 'POST', headers: { 'content-type': 'application/json', 'Idempotency-Key': 'k:webhook' }, body: JSON.stringify({ n: 1 }) });
    assert.equal(bad.status, 503);
    assert.deepEqual(await post('/hooks/capture/t9?fail=1', { n: 2 }), { ok: true, n: 2 });
    const hits = await json('/hooks/captured/t9');
    assert.equal(hits.length, 2);
    assert.deepEqual(hits.map((h) => h.body), [{ n: 1 }, { n: 2 }]);
    assert.equal(hits[0].headers['idempotency-key'], 'k:webhook');
    assert.equal((await get('/hooks/captured/t9', { method: 'DELETE' })).status, 204);
    assert.deepEqual(await json('/hooks/captured/t9'), []);
  });

  test('erp: credit limit per vendor (BAD* not ok), vendor required, slow honours ?ms=', async () => {
    assert.deepEqual(await json('/erp/credit?vendor=ACME'), { vendor: 'ACME', limit: 50000, ok: true });
    assert.deepEqual(await json('/erp/credit?vendor=BAD-1'), { vendor: 'BAD-1', limit: 0, ok: false });
    assert.equal((await get('/erp/credit')).status, 400);
    // /erp/slow?ms= sleeps that long (default 15 s, at most 20 s): the default and the clamp are read off the route, the round trip is real at 50 ms
    const slow = (await import('./routes/erp.mjs')).default.find((r) => r.path === '/erp/slow');
    const q = (s) => ({ query: new URLSearchParams(s) });
    assert.equal(slow.handle(q('')).delayMs, 15_000);
    assert.equal(slow.handle(q('ms=999999')).delayMs, 20_000);
    assert.equal(slow.handle(q('ms=abc')).delayMs, 15_000);
    const t0 = Date.now();
    const res = await get('/erp/slow?ms=50');
    assert.deepEqual(await res.json(), { ok: true });
    assert.ok(Date.now() - t0 >= 45);
  });

  test('erp vendors: the same Idempotency-Key returns the same erp_id, calls and created are counted per key, fail=N answers 503 first', async () => {
    const create = (key, qs = '') => get(`/erp/vendors${qs}`, { method: 'POST', headers: { 'content-type': 'application/json', 'Idempotency-Key': key }, body: '{"name":"Acme"}' });
    assert.deepEqual(await (await get('/erp/stats/k-none')).json(), { calls: 0, created: 0 });
    const a = await (await create('k-a')).json();
    assert.match(a.erp_id, /^ERP-/);
    assert.deepEqual(await (await create('k-a')).json(), a);
    assert.deepEqual(await (await get('/erp/stats/k-a')).json(), { calls: 2, created: 1 });
    assert.notEqual((await (await create('k-b')).json()).erp_id, a.erp_id);
    assert.equal((await create('k-f', '?fail=2')).status, 503);
    assert.equal((await create('k-f', '?fail=2')).status, 503);
    assert.match((await (await create('k-f', '?fail=2')).json()).erp_id, /^ERP-/);
    assert.deepEqual(await (await get('/erp/stats/k-f')).json(), { calls: 3, created: 1 });
  });

  test('erp vendors (13b): delayMs delays every call, delayMsOnce only the first of a key, status/retryAfter answer that status, bodies are listed', async () => {
    const create = (key, qs = '') => get(`/erp/vendors${qs}`, { method: 'POST', headers: { 'content-type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify({ name: `N-${key}` }) });
    const t0 = Date.now();
    assert.equal((await create('d-1', '?delayMs=60')).status, 200);
    assert.ok(Date.now() - t0 >= 55, 'delayMs waits');
    const t1 = Date.now();
    assert.equal((await create('d-2', '?delayMsOnce=1500')).status, 200);
    assert.ok(Date.now() - t1 >= 1450, 'the first call of a key waits');
    // the key already waited once, so a second call must not wait again: ask for a 30 s delay and require an answer long before it (a stalled box
    // would need 15 s to fail this; a wrongly repeated delay always does)
    const t2 = Date.now();
    assert.equal((await create('d-2', '?delayMsOnce=30000')).status, 200);
    assert.ok(Date.now() - t2 < 15_000, 'the second call of the key does not wait');
    const limited = await create('d-3', '?status=429&retryAfter=120');
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get('retry-after'), '120');
    assert.equal((await create('d-4', '?status=400')).status, 400);
    assert.deepEqual(await (await get('/erp/stats/d-4')).json(), { calls: 1, created: 0 });
    const listed = await json('/erp/requests');
    assert.ok(listed.some((r) => r.key === 'd-1' && r.body.name === 'N-d-1'));
    assert.equal(listed.filter((r) => r.key === 'd-2').length, 2);
    // the Authorization header is recorded (null when absent) and, on request, echoed by a forced-status answer
    assert.ok(listed.every((r) => r.authorization === null), 'no header sent, none recorded');
    const authed = await get('/erp/vendors?status=400&echoAuth=1', { method: 'POST', headers: { 'content-type': 'application/json', 'Idempotency-Key': 'd-5', Authorization: 'Bearer tok-1' }, body: '{}' });
    assert.equal(authed.status, 400);
    assert.deepEqual(await authed.json(), { error: 'mock erp forced status', status: 400, authorization: 'Bearer tok-1' });
    assert.equal((await json('/erp/requests')).find((r) => r.key === 'd-5').authorization, 'Bearer tok-1');
    const plain = await get('/erp/vendors?status=400', { method: 'POST', headers: { 'content-type': 'application/json', Authorization: 'Bearer tok-2' }, body: '{}' });
    assert.deepEqual(await plain.json(), { error: 'mock erp forced status', status: 400 });
    assert.equal((await get('/erp/requests', { method: 'DELETE' })).status, 204);
    assert.deepEqual(await json('/erp/requests'), []);
  });

  test('erp notes (13b): not idempotent, every call counts and creates, delayMs/status like vendors', async () => {
    assert.equal((await get('/erp/notes', { method: 'DELETE' })).status, 204);
    assert.deepEqual(await json('/erp/notes/stats'), { calls: 0 });
    const note = (qs = '', key = 'same') => get(`/erp/notes${qs}`, { method: 'POST', headers: { 'content-type': 'application/json', 'Idempotency-Key': key }, body: '{"text":"hi"}' });
    const a = await (await note()).json();
    const b = await (await note()).json();
    assert.match(a.note_id, /^NOTE-/);
    assert.notEqual(a.note_id, b.note_id, 'the Idempotency-Key is ignored: it is not deduplicated');
    assert.equal((await note('?status=503')).status, 503);
    const t0 = Date.now();
    await note('?delayMs=60');
    assert.ok(Date.now() - t0 >= 55);
    assert.deepEqual(await json('/erp/notes/stats'), { calls: 4 });
    assert.equal((await get('/erp/notes', { method: 'DELETE' })).status, 204);
    assert.deepEqual(await json('/erp/notes/stats'), { calls: 0 });
  });

  test('health answers ok and unknown routes are 404', async () => {
    const health = await get('/health');
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true });
    const none = await get('/nope');
    assert.equal(none.status, 404);
    assert.equal(await none.text(), 'Not found');
  });

  test('requests are recorded with headers and body', async () => {
    assert.equal((await get('/__mock/requests', { method: 'DELETE' })).status, 204);
    await post('/pan-verify', { pan: 'ABCPE1234F' }, { 'Idempotency-Key': 'k' });
    await json('/vendors?q=x');
    const log = await json('/__mock/requests?path=/pan-verify');
    assert.equal(log.length, 1);
    assert.equal(log[0].method, 'POST');
    assert.equal(log[0].path, '/pan-verify');
    assert.equal(log[0].headers['idempotency-key'], 'k');
    assert.deepEqual(log[0].body, { pan: 'ABCPE1234F' });
    assert.ok(!Number.isNaN(Date.parse(log[0].at)));
    const all = await json('/__mock/requests');
    assert.deepEqual(all.map((r) => r.path), ['/pan-verify', '/vendors']);
    assert.deepEqual(all[1].query, { q: 'x' });
    await get('/__mock/requests', { method: 'DELETE' });
    assert.deepEqual(await json('/__mock/requests'), []);
  });

  test('inflow: /inflow/requests lists the query strings received per /inflow/ path, is not logged itself, refuses other paths', async () => {
    await get('/__mock/requests', { method: 'DELETE' });
    await get('/inflow/nothing?page=1');
    await get('/inflow/nothing?page=2&x=y');
    await get('/vendors?q=a');
    const one = await json('/inflow/requests?path=/inflow/nothing');
    assert.deepEqual(one, { path: '/inflow/nothing', requests: [{ query: { page: '1' } }, { query: { page: '2', x: 'y' } }] });
    assert.deepEqual((await json('/inflow/requests?path=/inflow/never')).requests, []);
    assert.equal((await get('/inflow/requests')).status, 400);
    assert.equal((await get('/inflow/requests?path=/vendors')).status, 400);
    assert.deepEqual((await json('/__mock/requests')).map((r) => r.path), ['/inflow/nothing', '/inflow/nothing', '/vendors']);
    await get('/__mock/requests', { method: 'DELETE' });
  });

  test('faults: the next N calls return the injected status', async () => {
    const res = await get('/__mock/faults', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'GET', path: '/vendors', status: 429, times: 2, body: { error: 'slow down' } }),
    });
    assert.equal(res.status, 204);
    const first = await get('/vendors');
    assert.equal(first.status, 429);
    assert.deepEqual(await first.json(), { error: 'slow down' });
    assert.equal((await get('/vendors')).status, 429);
    assert.equal((await get('/vendors')).status, 200);
    assert.equal((await get('/pincode?pin=560001')).status, 200, 'other routes are unaffected');

    await get('/__mock/faults', { method: 'POST', body: JSON.stringify({ method: 'GET', path: '/vendors', status: 503, times: 5 }) });
    assert.equal((await get('/__mock/faults', { method: 'DELETE' })).status, 204);
    assert.equal((await get('/vendors')).status, 200, 'DELETE /__mock/faults clears pending faults');

    const invalid = await get('/__mock/faults', { method: 'POST', body: JSON.stringify({ method: 'GET', path: '/vendors' }) });
    assert.equal(invalid.status, 400);
  });

  test('a fault with delayMs delays the answer', async () => {
    await get('/__mock/faults', { method: 'POST', body: JSON.stringify({ method: 'GET', path: '/vendors', status: 503, times: 1, delayMs: 150 }) });
    const t0 = Date.now();
    assert.equal((await get('/vendors')).status, 503);
    assert.ok(Date.now() - t0 >= 140);
  });

  test('effects: one effect per distinct Idempotency-Key; repeats replay; GET counts; DELETE resets', async () => {
    assert.equal((await get('/__mock/effects', { method: 'DELETE' })).status, 204);
    await get('/__mock/requests', { method: 'DELETE' });
    const first = await post('/__mock/effects', { n: 1 }, { 'Idempotency-Key': 'k1' });
    assert.equal(first.replayed, false);
    assert.equal(first.effect.key, 'k1');
    assert.deepEqual(first.effect.body, { n: 1 });
    const again = await post('/__mock/effects', { n: 2 }, { 'Idempotency-Key': 'k1' });
    assert.equal(again.replayed, true);
    assert.deepEqual(again.effect, first.effect, 'a repeat returns the stored effect');
    await post('/__mock/effects', { n: 3 }, { 'Idempotency-Key': 'k2' });
    await post('/__mock/effects', { n: 4 }); // no key: always a new effect
    assert.deepEqual(await json('/__mock/effects'), { calls: 4, distinct: 3 });
    const log = await json('/__mock/requests?path=/__mock/effects');
    assert.equal(log.length, 4, 'POST /__mock/effects is recorded like an upstream call');
    assert.equal(log[1].headers['idempotency-key'], 'k1');
    assert.deepEqual(await json('/__mock/requests?path=/__mock/requests'), [], 'GET/DELETE control calls are not recorded');

    // a fault answers without applying the effect
    await get('/__mock/faults', { method: 'POST', body: JSON.stringify({ method: 'POST', path: '/__mock/effects', status: 503, times: 1 }) });
    const faulted = await get('/__mock/effects', { method: 'POST', headers: { 'Idempotency-Key': 'k3' }, body: '{}' });
    assert.equal(faulted.status, 503);
    assert.deepEqual(await json('/__mock/effects'), { calls: 4, distinct: 3 });

    // drop: the effect is applied, then the socket is destroyed without an answer (unknown outcome)
    await get('/__mock/faults', { method: 'POST', body: JSON.stringify({ method: 'POST', path: '/__mock/effects', times: 1, drop: true }) });
    await assert.rejects(post('/__mock/effects', {}, { 'Idempotency-Key': 'k4' }));
    assert.deepEqual(await json('/__mock/effects'), { calls: 5, distinct: 4 });
    assert.equal((await post('/__mock/effects', {}, { 'Idempotency-Key': 'k4' })).replayed, true);

    assert.equal((await get('/__mock/effects', { method: 'DELETE' })).status, 204);
    assert.deepEqual(await json('/__mock/effects'), { calls: 0, distinct: 0 });
    await get('/__mock/requests', { method: 'DELETE' });
  });

  test('disabled server answers 404 everywhere', async () => {
    const off = await startMockServer({ port: 0, enabled: false });
    try {
      for (const path of ['/pincode?pin=560001', '/health', '/__mock/requests']) {
        const res = await fetch(`${off.url}${path}`);
        assert.equal(res.status, 404, path);
        assert.equal(await res.text(), 'Not found');
      }
    } finally {
      await off.close();
    }
  });

  test('route modules load in filename order with :param segments', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wb-mocks-'));
    try {
      await writeFile(join(dir, 'b.mjs'), "export default [{ method: 'GET', path: '/items/:id', handle: (req) => ({ json: { id: req.params.id } }) }]; (globalThis.__order ??= []).push('b');");
      await writeFile(join(dir, 'a.mjs'), "(globalThis.__order ??= []).push('a'); export default [{ method: 'PUT', path: '/raw', handle: (req) => ({ status: 201, headers: { 'x-mock': '1' }, text: req.rawBody }) }];");
      await writeFile(join(dir, 'a.test.mjs'), "throw new Error('test files are not route modules');");
      const s = await startMockServer({ port: 0, enabled: true, routesDir: dir });
      try {
        assert.deepEqual(globalThis.__order, ['a', 'b']);
        assert.deepEqual(await (await fetch(`${s.url}/items/42`)).json(), { id: '42' });
        const raw = await fetch(`${s.url}/raw`, { method: 'PUT', body: 'not json' });
        assert.equal(raw.status, 201);
        assert.equal(raw.headers.get('x-mock'), '1');
        assert.equal(await raw.text(), 'not json');
        assert.equal((await (await fetch(`${s.url}/__mock/requests?path=/raw`)).json())[0].body, null);
      } finally {
        await s.close();
      }
    } finally {
      delete globalThis.__order;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('a duplicate route fails startup', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wb-mocks-'));
    try {
      await writeFile(join(dir, 'one.mjs'), "export default [{ method: 'GET', path: '/x', handle: () => ({ json: 1 }) }];");
      await writeFile(join(dir, 'two.mjs'), "export default [{ method: 'GET', path: '/x', handle: () => ({ json: 2 }) }];");
      await assert.rejects(startMockServer({ port: 0, enabled: true, routesDir: dir }), /duplicate route GET \/x/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
