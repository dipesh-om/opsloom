// The Google Sheets mock (Track H Task 2; scripts/mocks/routes/google-sheets.mjs). Run by `npm run test:scripts`.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { startMockServer } from './server.mjs';

describe('[inflow] Google Sheets mock', () => {
  let server;
  const base = () => `${server.url}/google-sheets`;
  const auth = { authorization: 'Bearer at-google-1' };
  const values = (range, headers = auth) => fetch(`${base()}/v4/spreadsheets/s1/values/${encodeURIComponent(range.split('!')[0])}!${range.split('!')[1]}`, { headers });
  const admin = (path, body) => fetch(`${base()}/_admin/${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });

  before(async () => {
    server = await startMockServer({ port: 0, enabled: true });
  });
  after(() => server?.close());
  beforeEach(() => admin('reset', {}));

  test('no bearer token or a foreign one is 401', async () => {
    assert.equal((await values('Vendors!A1:E1', {})).status, 401);
    assert.equal((await values('Vendors!A1:E1', { authorization: 'Bearer nope' })).status, 401);
    assert.equal((await fetch(`${base()}/v4/spreadsheets/s1`)).status, 401);
  });

  test('default Vendors sheet: blank/duplicate headers, 2,345 ragged data rows, blocks of a range', async () => {
    const head = await (await values('Vendors!A1:E1')).json();
    assert.deepEqual(head.values, [['vendor_id', 'name', '', 'name', 'city']]);
    const page1 = await (await values('Vendors!A2:E1001')).json();
    assert.equal(page1.values.length, 1000);
    const last = await (await values('Vendors!A2002:E3001')).json();
    assert.equal(last.values.length, 345);
    assert.deepEqual(last.values[0].slice(0, 2), ['V2001', 'Vendor 2001']);
    assert.ok(page1.values.some((r) => r.length < 5), 'ragged rows');
    assert.equal((await (await values('Vendors!A2347:E3346')).json()).values, undefined);
  });

  test('metadata gives the title and the sheet names; an unknown sheet is 400', async () => {
    const meta = await (await fetch(`${base()}/v4/spreadsheets/s1?fields=x`, { headers: auth })).json();
    assert.deepEqual(meta, { properties: { title: 'Vendor master' }, sheets: [{ properties: { title: 'Vendors', gridProperties: { rowCount: 2346, columnCount: 26 } } }] });
    assert.equal((await values('Nope!A1:E1')).status, 400);
  });

  test('_admin/sheet replaces the data, quoted sheet names work, trailing empties are dropped', async () => {
    await admin('sheet', { name: 'My Sheet', values: [['a', 'b'], ['1', ''], [], ['2', 'x']] });
    const r = await (await fetch(`${base()}/v4/spreadsheets/s1/values/${encodeURIComponent("'My Sheet'")}!A1:B10`, { headers: auth })).json();
    assert.deepEqual(r.values, [['a', 'b'], ['1'], [], ['2', 'x']]);
    const stats = await (await admin('stats')).json();
    assert.equal(stats.valueCalls, 1);
  });

  test('trailing blank rows are trimmed from a block, rowCount is the grid size, a blank row inside the data stays', async () => {
    const rows = [['id']];
    for (let i = 1; i <= 1100; i++) rows.push(i === 1000 ? [] : [`r${i}`]); // sheet row 1001 is blank
    await admin('sheet', { values: rows, rowCount: 5000 });
    const block = await (await values('Vendors!A2:A1001')).json();
    assert.equal(block.values.length, 999, 'the blank last row of the block is left out');
    const meta = await (await fetch(`${base()}/v4/spreadsheets/s1`, { headers: auth })).json();
    assert.equal(meta.sheets[0].properties.gridProperties.rowCount, 5000);
    assert.equal((await (await values('Vendors!A1002:A2001')).json()).values.length, 100);
  });
});
