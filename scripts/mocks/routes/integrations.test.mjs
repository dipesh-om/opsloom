// Mock APIs for forms and integrations (Track O Task 17, spec §2.14.4). Run by `npm run test:scripts`.
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, test } from 'node:test';
import { startMockServer } from '../server.mjs';

describe('[integrations] mock APIs', () => {
  let server;
  const get = (path, init) => fetch(`${server.url}${path}`, init);
  const post = async (path, body) => {
    const res = await get(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };

  before(async () => {
    server = await startMockServer({ port: 0, enabled: true });
  });
  after(async () => {
    await server?.close();
  });

  test('pincode: 200, and 404 for PINs ending in 000', async () => {
    assert.equal((await get('/pincode?pin=560001')).status, 200);
    assert.equal((await get('/pincode?pin=560000')).status, 404);
  });

  test('dl-verify: valid after removing spaces and dashes, invalid for numbers ending 0000000', async () => {
    assert.equal((await post('/dl-verify', { dl_number: 'KA-01 2020 1234567', dob: '1990-01-01' })).body.valid, true);
    assert.equal((await post('/dl-verify', { dl_number: 'KA0120200000000', dob: '1990-01-01' })).body.valid, false);
  });

  test('pan-verify', async () => {
    assert.equal((await post('/pan-verify', { pan: 'ABCPE1234F' })).body.valid, true);
    assert.equal((await post('/pan-verify', { pan: 'ABC1234' })).body.valid, false);
  });

  test('vendors filters by q and city', async () => {
    const { items, total } = await (await get('/vendors?q=ac&city=Pune')).json();
    assert.equal(total, items.length);
    assert.ok(items.every((v) => v.city === 'Pune'));
    const all = await (await get('/vendors?city=Mumbai')).json();
    assert.ok(all.total > 0 && all.items.every((v) => v.city === 'Mumbai'));
  });

  test('echo reflect returns headers, URL and body', async () => {
    const res = await get('/echo?a=1', { method: 'POST', headers: { 'content-type': 'application/json', 'x-probe': 'yes' }, body: '{"k":"v"}' });
    const echoed = await res.json();
    assert.equal(echoed.headers['x-probe'], 'yes');
    assert.equal(echoed.path, '/echo');
    assert.deepEqual(echoed.query, { a: '1' });
    assert.deepEqual(echoed.body, { k: 'v' });
  });

  test('echo html and empty', async () => {
    const html = await get('/echo/html');
    assert.match(html.headers.get('content-type'), /text\/html/);
    assert.equal((await get('/echo/empty')).status, 200);
    assert.equal(await (await get('/echo/empty')).text(), '');
  });

  test('echo redirect-other-host redirects to localhost on the same port', async () => {
    const location = await new Promise((resolve, reject) => {
      const port = new URL(server.url).port;
      http.get({ host: '127.0.0.1', port, path: '/echo/redirect-other-host?x=1' }, (res) => {
        res.resume();
        resolve([res.statusCode, res.headers.location]);
      }).on('error', reject);
    });
    assert.equal(location[0], 302);
    assert.equal(location[1], `http://localhost:${new URL(server.url).port}/echo?x=1`);
  });
});
