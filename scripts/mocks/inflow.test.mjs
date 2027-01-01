// The Inflow mock API (Track E Task 10; scripts/mocks/routes/inflow.mjs). Run by `npm run test:scripts`.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { startMockServer } from './server.mjs';

describe('[inflow] mock API', () => {
  let server;
  const get = (path, init) => fetch(`${server.url}${path}`, init);
  const json = async (path, init) => (await get(path, init)).json();
  const post = (path, body) => get(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });

  before(async () => {
    server = await startMockServer({ port: 0, enabled: true });
  });
  after(() => server?.close());
  beforeEach(async () => {
    await post('/inflow/_admin/reset');
    await get('/__mock/requests', { method: 'DELETE' });
  });

  test('items: page and size over 250 items, total, since keeps only newer items, bad=n breaks one amount', async () => {
    const p1 = await json('/inflow/items?page=1&size=100');
    assert.equal(p1.total, 250);
    assert.equal(p1.data.length, 100);
    assert.deepEqual(p1.data[0], { id: 1, name: 'item 1', amount: 1, updated_at: '2026-09-01T00:00:00Z' });
    assert.equal((await json('/inflow/items?page=3&size=100')).data.length, 50);
    assert.equal((await json('/inflow/items?page=4&size=100')).data.length, 0);
    const since = await json('/inflow/items?since=2026-09-01T04:07:00Z&size=1000');
    assert.deepEqual(since.data.map((r) => r.id), [249, 250]);
    const bad = await json('/inflow/items?size=10&bad=7');
    assert.equal(bad.data[6].amount, 'oops');
    assert.equal(bad.data[5].amount, 6);
  });

  test('offset, cursor and link pagination walk all 250 items', async () => {
    const off = [];
    for (let o = 0; ; o += 100) {
      const r = await json(`/inflow/offset?offset=${o}&limit=100`);
      if (r.data.length === 0) break;
      off.push(...r.data);
    }
    assert.equal(off.length, 250);

    const cur = [];
    let next = null;
    do {
      const r = await json(`/inflow/cursor?size=100${next ? `&cursor=${next}` : ''}`);
      cur.push(...r.data);
      next = r.next;
    } while (next);
    assert.equal(cur.length, 250);

    let url = '/inflow/link?size=100';
    const link = [];
    while (url) {
      const res = await get(url);
      link.push(...(await res.json()).data);
      const m = /<([^>]+)>; rel="next"/.exec(res.headers.get('link') ?? '');
      url = m ? m[1] : null;
    }
    assert.equal(link.length, 250);
  });

  test('single returns everything at once', async () => {
    assert.equal((await json('/inflow/single')).data.length, 250);
  });

  test('flaky: 429 with Retry-After once per key, then the page', async () => {
    const first = await get('/inflow/flaky?key=a&page=1&size=5');
    assert.equal(first.status, 429);
    assert.equal(first.headers.get('retry-after'), '1');
    assert.equal((await json('/inflow/flaky?key=a&page=1&size=5')).data.length, 5);
    assert.equal((await get('/inflow/flaky?key=b')).status, 429);
  });

  test('always500, big (over 5 MB), slow, redirect-private', async () => {
    assert.equal((await get('/inflow/always500')).status, 500);
    const big = await (await get('/inflow/big')).text();
    assert.ok(big.length > 5 * 1024 * 1024);
    const t0 = Date.now();
    await get('/inflow/slow?ms=150');
    assert.ok(Date.now() - t0 >= 140);
    const red = await get('/inflow/redirect-private', { redirect: 'manual' });
    assert.equal(red.status, 302);
    assert.equal(red.headers.get('location'), 'http://169.254.169.254/');
  });

  test('auth accepts api key (header and query), bearer, basic; a failure echoes what it got', async () => {
    const S = 'inflow-secret-1234';
    assert.equal((await get('/inflow/auth', { headers: { 'x-api-key': S } })).status, 200);
    assert.equal((await get(`/inflow/auth?api_key=${S}`)).status, 200);
    assert.equal((await get('/inflow/auth', { headers: { authorization: `Bearer ${S}` } })).status, 200);
    const basic = `Basic ${Buffer.from(`inflow:${S}`).toString('base64')}`;
    assert.equal((await get('/inflow/auth', { headers: { authorization: basic } })).status, 200);
    assert.equal((await get('/inflow/', { headers: { 'x-api-key': S } })).status, 200);
    const bad = await get('/inflow/auth', { headers: { 'x-api-key': 'wrong-key-9876' } });
    assert.equal(bad.status, 401);
    assert.deepEqual(await bad.json(), { error: 'unauthorized', received: 'wrong-key-9876' });
    assert.equal((await get('/inflow/auth')).status, 401);
  });

  test('token issues bearer tokens that /auth accepts; a wrong client secret is a 401 echoing it', async () => {
    const form = (secret) => ({
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: 'inflow-client', client_secret: secret }).toString(),
    });
    const ok = await json('/inflow/token', form('inflow-secret-1234'));
    assert.equal(ok.token_type, 'Bearer');
    assert.equal(ok.expires_in, 3600);
    assert.equal((await get('/inflow/auth', { headers: { authorization: `Bearer ${ok.access_token}` } })).status, 200);
    assert.equal((await get('/inflow/auth', { headers: { authorization: 'Bearer tok-forged' } })).status, 401);
    const bad = await get('/inflow/token', form('nope-secret'));
    assert.equal(bad.status, 401);
    assert.equal((await bad.json()).received, 'nope-secret');
    assert.equal((await json('/inflow/token?expires_in=30', form('inflow-secret-1234'))).expires_in, 30);
  });

  test('search echoes the POSTed JSON body', async () => {
    const r = await (await post('/inflow/search', { q: 'x' })).json();
    assert.deepEqual(r.data, [{ id: 1, name: 'q=x', amount: 1 }]);
    assert.deepEqual(r.echoed, { q: 'x' });
  });

  test('admin: add, remove, reset(count), lastQuery; admin calls are not logged', async () => {
    assert.equal((await (await post('/inflow/_admin/items', { count: 5 })).json()).count, 255);
    assert.equal((await json('/inflow/_admin/items')).items.at(-1).id, 255);
    assert.equal((await (await post('/inflow/_admin/remove', { ids: [1, 2] })).json()).count, 253);
    assert.equal((await (await post('/inflow/_admin/reset?count=10')).json()).count, 10);
    await get('/inflow/items?page=2&size=3');
    await get('/inflow/items?page=3&size=3');
    assert.deepEqual((await json('/inflow/_admin/lastQuery?path=/inflow/items')).query, { page: '3', size: '3' });
    assert.equal((await json('/inflow/_admin/lastQuery?path=/inflow/never')).query, null);
    assert.equal((await get('/inflow/_admin/lastQuery')).status, 400);
    assert.deepEqual((await json('/__mock/requests')).map((r) => r.path), ['/inflow/items', '/inflow/items']);
  });
});
