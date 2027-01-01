// Uber mock routes (Track I Task 10a; 02-interfaces §11.4). Run by `npm run test:scripts`.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { qualityBreach } from '../lib/feed-data.mjs';
import { startMockServer } from '../server.mjs';

const istDay = (ms) => new Date(ms + 5.5 * 3600e3).toISOString().slice(0, 10);

describe('[testing] uber mock', () => {
  let server;
  const get = (path, init) => fetch(`${server.url}${path}`, init);
  const json = async (path) => (await get(path)).json();
  const post = (path, body, headers = {}) =>
    get(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body ?? {}) });
  const pageAll = async (path) => {
    const items = [];
    for (let page = 1; ; page++) {
      const res = await json(`${path}${path.includes('?') ? '&' : '?'}page=${page}&size=100`);
      items.push(...res.items);
      if (items.length >= res.total || res.items.length === 0) return items;
    }
  };

  before(async () => {
    server = await startMockServer({ port: 0, enabled: true });
  });
  after(async () => {
    await server?.close();
  });
  beforeEach(async () => {
    await post('/uber/_admin/reset');
  });

  test('pages 200 trips with a stable order; since filters; _admin/add appends; bad=<n> corrupts only item n', async () => {
    const yesterdays = [istDay(Date.now() - 24 * 3600e3)];
    const first = await json('/uber/trips?page=1&size=50');
    assert.equal(first.total, 200);
    assert.equal(first.page, 1);
    assert.equal(first.size, 50);
    assert.equal(first.items.length, 50);
    assert.equal(first.items[0].trip_id, 'UT-FEED-00001');
    assert.deepEqual(Object.keys(first.items[0]).sort(), [
      'cash_collected', 'city', 'distance_km', 'driver_earnings', 'driver_id', 'ended_at', 'fare', 'payment_mode',
      'qr_received', 'started_at', 'tip', 'trip_id', 'uber_fee', 'updated_at', 'vehicle_id',
    ]);
    assert.deepEqual(await json('/uber/trips?page=1&size=50'), first, 'deterministic');

    const all = await pageAll('/uber/trips');
    assert.equal(all.length, 200);
    assert.equal(new Set(all.map((t) => t.trip_id)).size, 200);
    assert.equal(all[199].trip_id, 'UT-FEED-00200');
    // every trip is on the IST day before the request
    yesterdays.push(istDay(Date.now() - 24 * 3600e3));
    for (const t of all) assert.ok(yesterdays.includes(t.started_at.slice(0, 10)));
    const stamps = all.map((t) => Date.parse(t.updated_at));
    assert.deepEqual(stamps, [...stamps].sort((a, b) => a - b), 'ordered by the cursor field');
    for (const t of all) {
      assert.match(t.driver_id, /^UBD-\d{4}$/);
      assert.match(t.vehicle_id, /^UBV-\d{4}$/);
      assert.ok(Math.abs(t.fare - (t.driver_earnings + t.uber_fee)) < 0.011);
    }

    const last = all.map((t) => Date.parse(t.updated_at)).reduce((a, b) => Math.max(a, b));
    assert.equal((await json(`/uber/trips?since=${encodeURIComponent(new Date(last).toISOString())}`)).total, 0);
    const added = await post('/uber/_admin/add?n=5&stream=trips');
    assert.equal(added.status, 200);
    const fresh = await json(`/uber/trips?since=${encodeURIComponent(new Date(last).toISOString())}&size=100`);
    assert.equal(fresh.total, 5);
    assert.deepEqual(fresh.items.map((t) => t.trip_id), ['UT-FEED-00201', 'UT-FEED-00202', 'UT-FEED-00203', 'UT-FEED-00204', 'UT-FEED-00205']);
    assert.equal((await json('/uber/trips')).total, 205);
    assert.equal((await get('/uber/trips?since=nope')).status, 400);
    assert.equal((await get('/uber/trips?size=0&bad=1')).status, 400, 'bad paging with bad=<n> is still a 400');

    const bad = await json('/uber/trips?size=100&bad=3');
    assert.equal(typeof bad.items[2].fare, 'string');
    assert.equal(bad.items.filter((t) => typeof t.fare !== 'number').length, 1);
    await post('/uber/_admin/reset');
    assert.equal((await json('/uber/trips')).total, 200);
  });

  test('quality pages 40 weekly events', async () => {
    const res = await json('/uber/quality?page=1&size=25');
    assert.equal(res.total, 40);
    assert.equal(res.items.length, 25);
    assert.equal(res.items[0].event_id, 'UQ-FEED-0001');
    assert.deepEqual(Object.keys(res.items[0]).sort(), ['driver_id', 'event_id', 'metric', 'penalty', 'updated_at', 'value', 'week']);
    const all = await pageAll('/uber/quality');
    assert.equal(all.length, 40);
    assert.equal(new Set(all.map((e) => e.event_id)).size, 40);
    for (const e of all) assert.equal(e.penalty > 0, qualityBreach(e.metric, e.value), `${e.metric} ${e.value}`);
    assert.ok(all.some((e) => e.penalty > 0) && all.some((e) => e.penalty === 0));
    // the week is a Monday (IST) before the current one
    const week = new Date(`${all[0].week}T00:00:00Z`);
    assert.equal(week.getUTCDay(), 1);
    assert.ok(Date.parse(`${all[0].week}T00:00:00+05:30`) < Date.now() - 24 * 3600e3);
    await post('/uber/_admin/add?n=3&stream=quality');
    assert.equal((await json('/uber/quality')).total, 43);
    assert.equal((await json('/uber/trips')).total, 200, 'streams are independent');
    assert.equal((await post('/uber/_admin/add?n=1&stream=nope')).status, 400);
  });

  test('fleet assign/unassign is idempotent per key and counted in stats', async () => {
    assert.deepEqual(await json('/uber/fleet/stats/UBV-0001'), { assigns: 0, unassigns: 0 });
    const body = { vehicle_id: 'UBV-0001', driver_id: 'UBD-0001' };
    const a1 = await (await post('/uber/fleet/assign', body, { 'Idempotency-Key': 'k1' })).json();
    const a2 = await (await post('/uber/fleet/assign', body, { 'Idempotency-Key': 'k1' })).json();
    const a3 = await (await post('/uber/fleet/assign', body, { 'Idempotency-Key': 'k2' })).json();
    assert.equal(a1.ok, true);
    assert.equal(typeof a1.ref, 'string');
    assert.equal(a2.ref, a1.ref);
    assert.notEqual(a3.ref, a1.ref);
    const u1 = await (await post('/uber/fleet/unassign', body, { 'Idempotency-Key': 'k1' })).json();
    assert.notEqual(u1.ref, a1.ref, 'keys are scoped per operation');
    assert.deepEqual(await json('/uber/fleet/stats/UBV-0001'), { assigns: 2, unassigns: 1 });
    assert.deepEqual(await json('/uber/fleet/stats/UBV-0002'), { assigns: 0, unassigns: 0 });
    assert.equal((await post('/uber/fleet/assign', { vehicle_id: 'UBV-0001' })).status, 400);
    await post('/uber/_admin/reset');
    assert.deepEqual(await json('/uber/fleet/stats/UBV-0001'), { assigns: 0, unassigns: 0 });
  });

  describe('fleet search (CE-I3)', () => {
    const token = async (secret = 's') => {
      const r = await post('/uber/oauth/token', { grant_type: 'client_credentials', client_id: 'c1', client_secret: secret });
      return (await r.json()).access_token;
    };
    const search = (qs, tok) => get(`/uber/fleet/search${qs}`, { headers: tok ? { authorization: `Bearer ${tok}` } : {} });

    test('requires a Bearer token issued by the mock: none, unknown and expired are 401', async () => {
      assert.equal((await search('?q=MH12')).status, 401);
      assert.equal((await search('?q=MH12', 'ubt_nope')).status, 401);
      const tok = await token();
      assert.equal((await search('?q=MH12', tok)).status, 200);
      await post('/uber/_admin/oauth-expire');
      assert.equal((await search('?q=MH12', tok)).status, 401);
      await post('/uber/_admin/oauth-reset');
    });

    test('finds vehicles by registration fragment or city, pages them, and shows the assigned driver', async () => {
      const tok = await token();
      const pune = await (await search('?city=Pune&page=1&size=10', tok)).json();
      assert.equal(pune.total, 26);
      assert.equal(pune.items.length, 10);
      assert.deepEqual(Object.keys(pune.items[0]).sort(), ['assigned_driver_id', 'city', 'registration', 'vehicle_id']);
      assert.equal(pune.items[0].assigned_driver_id, null);
      const one = await (await search('?q=mh12ab1001', tok)).json();
      assert.deepEqual(one.items.map((v) => v.vehicle_id), ['UBV-0001'], 'case-insensitive fragment');
      await post('/uber/fleet/assign', { vehicle_id: 'UBV-0001', driver_id: 'UBD-0007' });
      assert.equal((await (await search('?q=MH12AB1001', tok)).json()).items[0].assigned_driver_id, 'UBD-0007');
      await post('/uber/fleet/unassign', { vehicle_id: 'UBV-0001', driver_id: 'UBD-0007' });
      assert.equal((await (await search('?q=MH12AB1001', tok)).json()).items[0].assigned_driver_id, null);
      assert.equal((await search('?q=zzzz', tok)).status, 200);
      assert.equal((await (await search('?q=zzzz', tok)).json()).total, 0);
      assert.equal((await search('?size=0', tok)).status, 400);
    });

    test('assign and unassign refuse a bad Bearer when one is sent, and still accept no header', async () => {
      const body = { vehicle_id: 'UBV-0002', driver_id: 'UBD-0002' };
      assert.equal((await post('/uber/fleet/assign', body, { authorization: 'Bearer ubt_nope' })).status, 401);
      assert.equal((await post('/uber/fleet/assign', body)).status, 200);
      const tok = await token();
      assert.equal((await post('/uber/fleet/unassign', body, { authorization: `Bearer ${tok}` })).status, 200);
    });
  });
});
