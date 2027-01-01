// Mock site directory (Sample Ops forms): postcode lookup, supplier list by city, licence check.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { startMockServer } from '../server.mjs';

describe('[testing] directory mock', () => {
  let server;
  const get = (path, init) => fetch(`${server.url}${path}`, init);
  const post = (path, body) => get(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) });

  before(async () => {
    server = await startMockServer({ port: 0, enabled: true });
  });
  after(async () => {
    await server?.close();
  });

  test('postcode: known codes answer their city, a malformed code is 400, a code ending 000 is 404, the rest answer a stable made-up city', async () => {
    const north = await (await get('/directory/postcode?code=100001')).json();
    assert.deepEqual(north, { code: '100001', city: 'Northfield', region: 'north' });
    assert.equal((await (await get('/directory/postcode?code=200001')).json()).city, 'Eastbrook');
    assert.equal((await get('/directory/postcode?code=56')).status, 400);
    assert.equal((await get('/directory/postcode')).status, 400);
    assert.equal((await get('/directory/postcode?code=300000')).status, 404);
    const other = await (await get('/directory/postcode?code=345678')).json();
    assert.equal(other.code, '345678');
    assert.ok(other.city && other.region);
    assert.deepEqual(await (await get('/directory/postcode?code=345678')).json(), other, 'stable');
  });

  test('suppliers: filtered by city (exact, any case) and by search text; the whole {items, total} list is the answer', async () => {
    const all = await (await get('/directory/suppliers')).json();
    assert.equal(all.total, all.items.length);
    assert.ok(all.items.length >= 5);
    const n = await (await get('/directory/suppliers?city=northfield')).json();
    assert.ok(n.items.length > 1, 'the made-up city has more than one supplier');
    assert.ok(n.items.every((s) => s.city === 'Northfield'));
    assert.deepEqual(Object.keys(n.items[0]).sort(), ['city', 'id', 'name']);
    const e = await (await get('/directory/suppliers?city=Eastbrook')).json();
    assert.ok(e.items.length >= 1);
    assert.ok(e.items.every((s) => !n.items.some((x) => x.id === s.id)), 'no supplier is in two cities');
    const q = await (await get(`/directory/suppliers?city=Northfield&q=${encodeURIComponent(n.items[0].name.slice(0, 4).toLowerCase())}`)).json();
    assert.ok(q.items.some((s) => s.id === n.items[0].id));
    assert.equal((await (await get('/directory/suppliers?city=Nowhere')).json()).total, 0);
  });

  test('licence: two letters and eight digits are valid, one ending 0000 is suspended, anything else is not found; a non-JSON body is 400', async () => {
    const ok = await (await post('/directory/licence', { licence_no: 'ab 12345678' })).json();
    assert.equal(ok.valid, true);
    assert.equal(ok.licence_no, 'AB12345678');
    assert.ok(ok.holder && ok.valid_until);
    assert.deepEqual(await (await post('/directory/licence', { licence_no: 'AB12345678' })).json(), { ...ok, licence_no: 'AB12345678' }, 'deterministic');
    const suspended = await (await post('/directory/licence', { licence_no: 'AB12340000' })).json();
    assert.deepEqual([suspended.valid, suspended.reason], [false, 'Licence is suspended']);
    const unknown = await (await post('/directory/licence', { licence_no: 'XX123' })).json();
    assert.deepEqual([unknown.valid, unknown.reason], [false, 'Licence number not found']);
    assert.equal((await post('/directory/licence', 'not json')).status, 400);
  });
});
