// Odometer OCR mock routes (CE-I4). Run by `npm run test:scripts`.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { startMockServer } from '../server.mjs';

describe('[testing] odometer ocr mock', () => {
  let server;
  const call = (path, init = {}) => fetch(`${server.url}${path}`, init);
  const KEY = 'inv_test_0123456789abcdef';
  // The mock "reads" a marker written into the image bytes: `ODO=<km>` and optionally `CONF=<0..1>`.
  const image = (marker, type = 'image/jpeg') => new Blob([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x80, 0x90]), marker], { type });
  const extract = (img, lastKnownKm, headers = { authorization: `Bearer ${KEY}` }) => {
    const form = new FormData();
    if (img) form.set('image', img, 'odo.jpg');
    if (lastKnownKm !== undefined) form.set('lastKnownKm', String(lastKnownKm));
    return call('/api/odometer/extract', { method: 'POST', headers, body: form });
  };

  before(async () => {
    server = await startMockServer({ port: 0, enabled: true });
  });
  after(async () => {
    await server?.close();
  });
  beforeEach(async () => {
    await call('/api/odometer/_admin/reset', { method: 'POST' });
  });

  test('requires an inv_ Bearer key', async () => {
    assert.equal((await extract(image('ODO=1000'), 900, {})).status, 401);
    assert.equal((await extract(image('ODO=1000'), 900, { authorization: 'Bearer sk_other_0123456789' })).status, 401);
    assert.equal((await extract(image('ODO=1000'), 900, { authorization: 'Basic abc' })).status, 401);
  });

  test('reads the marker: a plausible, confident reading needs no review', async () => {
    const res = await extract(image('ODO=45210 CONF=0.97'), 45000);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { odometer_km: 45210, confidence: 0.97, needsReview: false });
  });

  test('needsReview: low confidence, a reading below the last known, or an implausible jump', async () => {
    assert.equal((await (await extract(image('ODO=45210 CONF=0.5'), 45000)).json()).needsReview, true);
    assert.equal((await (await extract(image('ODO=44000 CONF=0.99'), 45000)).json()).needsReview, true, 'below lastKnownKm');
    assert.equal((await (await extract(image('ODO=99000 CONF=0.99'), 45000)).json()).needsReview, true, 'jump over 5000 km');
    assert.equal((await (await extract(image('ODO=45010'), undefined)).json()).needsReview, false, 'no lastKnownKm: only confidence counts');
  });

  test('the review thresholds are exact: 0.8 and +5000 km pass, anything past them does not', async () => {
    assert.equal((await (await extract(image('ODO=50000 CONF=0.8'), 45000)).json()).needsReview, false);
    assert.equal((await (await extract(image('ODO=50001 CONF=0.8'), 45000)).json()).needsReview, true);
    assert.equal((await (await extract(image('ODO=45000 CONF=0.79'), 45000)).json()).needsReview, true);
    assert.equal((await (await extract(image('ODO=45000'), 45000)).json()).needsReview, false, 'equal to lastKnownKm is fine');
    assert.equal((await extract(image('ODO=45000 CONF=2'), 45000)).status, 400, 'a malformed CONF is refused, not defaulted');
  });

  test('auth is checked before the body is read', async () => {
    const res = await call('/api/odometer/extract', { method: 'POST', body: 'not multipart at all' });
    assert.equal(res.status, 401);
  });

  test('an unreadable image answers null with low confidence and needsReview', async () => {
    const res = await extract(image('no marker here'), 45000);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { odometer_km: null, confidence: 0.1, needsReview: true });
  });

  test('rejects malformed requests', async () => {
    assert.equal((await extract(null, 100)).status, 400, 'image part required');
    assert.equal((await extract(image('ODO=1', 'text/plain'), 100)).status, 415, 'image type only');
    assert.equal((await extract(image('ODO=1'), 'abc')).status, 400, 'lastKnownKm is a non-negative integer');
    assert.equal((await extract(image('ODO=1'), -5)).status, 400);
    const json = await call('/api/odometer/extract', { method: 'POST', headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' }, body: '{"image":"http://x/y.jpg"}' });
    assert.equal(json.status, 415, 'bytes only: no JSON, no URL');
  });

  test('the admin log keeps sizes and lastKnownKm, never the bytes or the key', async () => {
    await extract(image('ODO=45210 CONF=0.97'), 45000);
    const log = await (await call('/api/odometer/_admin/calls')).json();
    assert.equal(log.items.length, 1);
    assert.deepEqual(Object.keys(log.items[0]).sort(), ['bytes', 'contentType', 'lastKnownKm']);
    assert.equal(log.items[0].lastKnownKm, 45000);
    assert.ok(!JSON.stringify(log).includes(KEY));
    const requests = JSON.stringify(await (await call('/__mock/requests')).json());
    assert.ok(requests.includes('/api/odometer/extract'), 'the call is logged');
    assert.ok(!requests.includes(KEY), 'the key is not in the request log');
    assert.ok(!requests.includes('ODO=45210'), 'the image is not in the request log');
  });
});
