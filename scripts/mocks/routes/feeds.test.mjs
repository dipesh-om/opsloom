// Feed mock routes: GPS, IDfy, Cashfree, e-sign and the Razorpay / repayment deliverers (Track I Task 10a).
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, beforeEach, describe, test } from 'node:test';
import { startMockServer } from '../server.mjs';

describe('[testing] feeds mock', () => {
  let server;
  const get = (path, init) => fetch(`${server.url}${path}`, init);
  const json = async (path) => (await get(path)).json();
  const post = (path, body) => get(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  const istDay = (ms) => new Date(ms + 5.5 * 3600e3).toISOString().slice(0, 10);

  before(async () => {
    server = await startMockServer({ port: 0, enabled: true });
  });
  after(async () => {
    await server?.close();
  });
  beforeEach(async () => {
    await post('/feeds/_admin/reset');
  });

  test('dead-km returns one item per seeded gps_device_id for the day; challans page with since and bad', async () => {
    const day = '2026-09-20';
    const res = await json(`/gps/dead-km?day=${day}&page=1&size=100`);
    assert.equal(res.total, 60);
    assert.equal(res.items.length, 60);
    assert.deepEqual(Object.keys(res.items[0]).sort(), ['day', 'dead_km', 'gps_device_id', 'log_id', 'vendor']);
    assert.equal(new Set(res.items.map((i) => i.gps_device_id)).size, 60);
    assert.equal(new Set(res.items.map((i) => i.log_id)).size, 60);
    assert.ok(res.items.every((i) => i.day === day && /^GPS-\d{4}$/.test(i.gps_device_id)));
    assert.deepEqual(new Set(res.items.map((i) => i.vendor)), new Set(['etrans', 'fleetogenic', 'tvs', 'intellicar']));
    assert.deepEqual(await json(`/gps/dead-km?day=${day}&page=1&size=100`), res, 'deterministic');
    const other = await json('/gps/dead-km?day=2026-09-21&size=100');
    assert.notEqual(other.items[0].log_id, res.items[0].log_id, 'log ids differ per day');
    assert.equal((await json(`/gps/dead-km?day=${day}&page=2&size=50`)).items.length, 10);
    const before = istDay(Date.now() - 24 * 3600e3);
    const dflt = await json('/gps/dead-km?size=1');
    assert.ok([before, istDay(Date.now() - 24 * 3600e3)].includes(dflt.items[0].day), 'day defaults to yesterday IST');
    assert.equal((await get('/gps/dead-km?day=tomorrow')).status, 400);

    const ch = await json('/idfy/challans?size=100');
    const cursor = ch.items.map((c) => Date.parse(c.updated_at));
    assert.deepEqual(cursor, [...cursor].sort((a, b) => a - b), 'ordered by the cursor field');
    for (const c of ch.items) assert.ok(Date.parse(c.updated_at) >= Date.parse(c.offence_at), 'updated after the offence');
    assert.equal(ch.total, 20);
    assert.equal(ch.items[0].challan_no, 'CH-FEED-01');
    assert.deepEqual(Object.keys(ch.items[0]).sort(), ['amount', 'challan_no', 'location', 'offence_at', 'registration', 'updated_at']);
    assert.ok(ch.items.every((c) => typeof c.amount === 'number'));
    assert.equal((await json('/idfy/challans?page=2&size=15')).items.length, 5);
    const newest = Math.max(...ch.items.map((c) => Date.parse(c.updated_at)));
    assert.equal((await json(`/idfy/challans?since=${encodeURIComponent(new Date(newest).toISOString())}`)).total, 0);
    const mid = ch.items[9].updated_at;
    const after = await json(`/idfy/challans?since=${encodeURIComponent(mid)}&size=100`);
    assert.equal(after.total, ch.items.filter((c) => Date.parse(c.updated_at) > Date.parse(mid)).length);
    const bad = await json('/idfy/challans?size=100&bad=4');
    assert.equal(typeof bad.items[3].amount, 'string');
    assert.equal(bad.items.filter((c) => typeof c.amount !== 'number').length, 1);
    assert.equal((await get('/idfy/challans?page=0&bad=1')).status, 400, 'bad paging with bad=<n> is still a 400');
  });

  test("cashfree terminals and transactions; relink changes a terminal's agent_mobile", async () => {
    const t = await json('/cashfree/terminals');
    assert.equal(t.items.length, 20);
    assert.deepEqual(Object.keys(t.items[0]).sort(), ['agent_mobile', 'terminal_id', 'updated_at']);
    assert.equal(t.items[0].terminal_id, 'CFT-0001');
    assert.equal(new Set(t.items.map((i) => i.agent_mobile)).size, 20);

    const tx = await json('/cashfree/transactions');
    assert.ok(tx.items.length >= 30);
    assert.deepEqual(Object.keys(tx.items[0]).sort(), ['amount', 'at', 'terminal_id', 'txn_id', 'upi_tn']);
    assert.ok(tx.items.every((x) => /^tn=[A-Z]{2}\d{2}[A-Z]{1,2}\d{4}$/.test(x.upi_tn)));
    assert.ok(tx.items.some((x) => !t.items.some((m) => m.terminal_id === x.terminal_id)), 'some transactions sit on an unmapped terminal');
    const ats = tx.items.map((x) => Date.parse(x.at));
    assert.deepEqual(ats, [...ats].sort((a, b) => a - b), 'ordered by the cursor field');
    const latest = Math.max(...ats);
    assert.equal((await json(`/cashfree/transactions?since=${encodeURIComponent(new Date(latest).toISOString())}`)).items.length, 0);

    const res = await post('/cashfree/_admin/relink', { terminal_id: 'CFT-0003', agent_mobile: '+919000000028' });
    assert.equal(res.status, 200);
    const after = await json('/cashfree/terminals');
    assert.equal(after.items[2].agent_mobile, '+919000000028');
    assert.ok(Date.parse(after.items[2].updated_at) > Date.parse(t.items[2].updated_at));
    assert.equal(after.items[1].agent_mobile, t.items[1].agent_mobile);
    assert.equal((await post('/cashfree/_admin/relink', { terminal_id: 'CFT-9999', agent_mobile: '+919000000028' })).status, 404);
    await post('/feeds/_admin/reset');
    assert.deepEqual(await json('/cashfree/terminals'), t);
  });

  test('esign is false only for codes ending 0000', async () => {
    assert.deepEqual(await (await post('/esign/status', { dp_code: 'DEMO0001' })).json(), { signed: true });
    assert.deepEqual(await (await post('/esign/status', { dp_code: 'DEMO0000' })).json(), { signed: false });
    assert.equal((await post('/esign/status', {})).status, 400);
  });

  test('razorpay and repayments deliverers POST to the given url with x-wb-secret and return what they sent', async () => {
    const captured = [];
    const target = createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        captured.push({ url: req.url, headers: req.headers, body: JSON.parse(raw) });
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
      });
    });
    await new Promise((r) => target.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${target.address().port}/hook`;
    try {
      const payments = [
        { dp_code: 'DEMO0001', amount: 2500, method: 'upi' },
        { contact: '+919000000029', amount: 1200, method: 'netbanking' },
      ];
      const out = await (await post('/razorpay/_admin/deliver', { url, secret: 's3cret', payments })).json();
      assert.equal(out.delivered, 2);
      assert.equal(out.failed, 0);
      assert.equal(out.ids.length, 2);
      assert.equal(new Set(out.ids).size, 2);
      assert.equal(captured.length, 2);
      for (const c of captured) {
        assert.equal(c.url, '/hook');
        assert.equal(c.headers['x-wb-secret'], 's3cret');
        assert.match(c.headers['idempotency-key'], /^[0-9a-f-]{36}$/);
        assert.equal(c.body.event, 'payment.captured');
      }
      assert.notEqual(captured[0].headers['idempotency-key'], captured[1].headers['idempotency-key']);
      const p0 = captured[0].body.payload.payment.entity;
      assert.equal(p0.id, out.ids[0]);
      assert.equal(p0.amount, 2500);
      assert.equal(p0.method, 'upi');
      assert.equal(p0.notes.dp_code, 'DEMO0001');
      assert.equal(captured[1].body.payload.payment.entity.contact, '+919000000029');
      assert.equal(out.sent[1].method, 'netbanking');
      const again = await (await post('/razorpay/_admin/deliver', { url, secret: 's3cret', payments })).json();
      assert.deepEqual(again.ids, out.ids, 'redelivering a batch reuses the payment ids');
      captured.length = 0;

      captured.length = 0;
      const rows = [
        { hub_code: 'NORTH', dp_code: 'DEMO0001', day: '2026-09-20', received: 500, received_online: 300, received_cash: 200, labour: 0, parts: 0, utr: 'U1', remarks: '' },
        { hub_code: 'NORTH', dp_code: 'DEMO0002', day: '2026-09-20', received: 400, received_online: 400, received_cash: 0, labour: 0, parts: 0, utr: 'U2', remarks: 'late' },
      ];
      const rep = await (await post('/repayments/_admin/deliver', { url, secret: 's3cret', rows, idempotencyKey: 'rep-1' })).json();
      assert.equal(rep.delivered, 2);
      assert.deepEqual(rep.sent, rows);
      assert.deepEqual(captured.map((c) => c.body), rows);
      assert.deepEqual(captured.map((c) => c.headers['idempotency-key']), ['rep-1:0', 'rep-1:1']);
      assert.ok(captured.every((c) => c.headers['x-wb-secret'] === 's3cret'));
      await post('/repayments/_admin/deliver', { url, secret: 's3cret', rows, idempotencyKey: 'rep-1' });
      assert.deepEqual(captured.slice(2).map((c) => c.headers['idempotency-key']), ['rep-1:0', 'rep-1:1'], 'a replay reuses the keys');

      assert.equal((await post('/razorpay/_admin/deliver', { url: 'not a url', secret: 'x', payments })).status, 400);
      assert.equal((await post('/repayments/_admin/deliver', { url, rows })).status, 400);
      assert.equal((await post('/razorpay/_admin/deliver', { url, secret: 'x', payments: [null] })).status, 400);
      assert.equal((await post('/razorpay/_admin/deliver', { url, secret: 'x', payments: [{ amount: 5 }] })).status, 400);
      const down = await (await post('/razorpay/_admin/deliver', { url: 'http://127.0.0.1:1/nope', secret: 'x', payments: payments.slice(0, 1) })).json();
      assert.equal(down.failed, 1);
    } finally {
      target.closeAllConnections();
      await new Promise((r) => target.close(r));
    }
  });
});
