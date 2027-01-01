import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { rowId } from './ids.mjs';
import { generateRows } from './rows.mjs';
import { loadRowsViaApi } from './load-api.mjs';

const WS = 'ws-1';
const TABLES = ['sites', 'technicians', 'assets', 'work_orders', 'inspections', 'invoices'];

/** An in-memory /v1: modules, workflows, rows (by id) with statuses, runs and transitions. */
function fakeApi(who = 'owner', world = fakeWorld()) {
  const call = (method, path, body) => {
    world.log.push({ who, method, path, body });
    let m;
    if (path === `/v1/workspaces/${WS}/modules`) return [{ key: 'field_service', tables: TABLES.map((k) => ({ key: k, id: `t:${k}` })) }];
    if (path === `/v1/workspaces/${WS}/workflows`) return [{ key: 'work_order', id: 'wf:work_order', publishedVersionId: 'v1' }, { key: 'inspection', id: 'wf:inspection', publishedVersionId: 'v1' }];
    if ((m = /^\/v1\/tables\/t:(\w+)\/rows\/([^/]+)$/.exec(path)) && method === 'GET') {
      const r = world.rows.get(m[2]);
      if (!r) { const e = new Error('404 not_found'); e.status = 404; throw e; }
      return { row: r, statuses: wfOf(r.table) ? [{ workflowId: `wf:${wfOf(r.table)}`, statusColumnId: `sc:${r.table}`, run: r.run ?? null, state: r.run?.state ?? null }] : [] };
    }
    if ((m = /^\/v1\/tables\/t:(\w+)\/rows$/.exec(path)) && method === 'POST') {
      world.rows.set(body.id, { id: body.id, table: m[1], values: body.values });
      return { id: body.id };
    }
    if ((m = /^\/v1\/tables\/t:(\w+)\/rows\/([^/]+)\/runs\/sc:/.exec(path))) {
      world.rows.get(m[2]).run = { id: `run:${m[2]}`, state: m[1] === 'work_orders' ? 'open' : 'draft' };
      return { id: `run:${m[2]}` };
    }
    if ((m = /^\/v1\/runs\/([^/]+)\/transitions\/(\w+)$/.exec(path))) {
      const row = [...world.rows.values()].find((r) => r.run?.id === m[1]);
      const to = { assign: 'assigned', start: 'in_progress', complete: 'done', invoice: 'invoiced', submit: 'submitted', approve: 'approved' }[m[2]];
      row.run.state = to;
      world.fired.push([who, m[1], m[2], body.input]);
      return {};
    }
    if (path === '/v1/tables/t:inspections' && method === 'GET') return { columns: [{ key: 'checklist', id: 'col:checklist' }] };
    if ((m = /^\/v1\/tables\/t:inspections\/files\/upload-url$/.exec(path)) && method === 'POST') {
      world.issued.push(body);
      return { path: `ws/t/${body.rowId}/${world.issued.length}-${body.name}`, url: 'http://127.0.0.1/u', fields: {} };
    }
    throw new Error(`unexpected ${method} ${path}`);
  };
  const wfOf = (t) => ({ work_orders: 'work_order', inspections: 'inspection' })[t];
  return { get: async (p) => call('GET', p), post: async (p, b) => call('POST', p, b), who };
}
const fakeWorld = () => ({ rows: new Map(), log: [], fired: [], issued: [], uploaded: [] });
async function* take(n) { let i = 0; for await (const l of generateRows({ scale: 't1' })) { if (i++ >= n) return; yield l; } }

describe('[platform] Sample Ops row loader', () => {
  test('rows are created in link order with the ref swapped for the row id', async () => {
    const world = fakeWorld();
    const res = await loadRowsViaApi(fakeApi('owner', world), generateRows({ scale: 't1' }), { ws: WS, liveRuns: false, apiFor: async (r) => fakeApi(r, world) });
    assert.equal(res.rows, 202);
    const posts = world.log.filter((l) => l.method === 'POST' && /\/rows$/.test(l.path));
    assert.deepEqual([...new Set(posts.map((p) => p.path.split('/')[3]))], TABLES.map((t) => `t:${t}`));
    const asset = posts.find((p) => p.path === '/v1/tables/t:assets/rows');
    assert.equal(asset.body.id, rowId('assets', 'asset-00001'));
    assert.equal(asset.body.values.site, rowId('sites', 'site-00001'));
    assert.ok(!('status' in posts.find((p) => p.path.includes('work_orders')).body.values));
  });

  test('technician rows name the technician person as their member, other rows are untouched', async () => {
    const world = fakeWorld();
    await loadRowsViaApi(fakeApi('owner', world), generateRows({ scale: 't1' }), { ws: WS, liveRuns: false, technicianMember: 'user-tech', apiFor: async (r) => fakeApi(r, world) });
    const posts = world.log.filter((l) => l.method === 'POST' && /\/rows$/.test(l.path));
    assert.ok(posts.filter((p) => p.path.includes('t:technicians')).every((p) => p.body.values.member === 'user-tech'));
    assert.ok(posts.filter((p) => !p.path.includes('t:technicians')).every((p) => !('member' in p.body.values)));
  });

  test('each run fires its history transitions in order, as the role that owns the step', async () => {
    const world = fakeWorld();
    const lines = [];
    for await (const l of generateRows({ scale: 't1' })) lines.push(l);
    const wo = lines.find((l) => l.table === 'work_orders' && l.run.state === 'invoiced');
    const res = await loadRowsViaApi(fakeApi('owner', world), (async function* () { yield* lines.filter((l) => l.table === 'sites' || l.table === 'technicians' || (l.table === 'assets' )); yield wo; })(), { ws: WS, liveRuns: true, apiFor: async (r) => fakeApi(r, world) });
    assert.equal(res.runs, 1);
    assert.deepEqual(world.fired.map((f) => [f[0], f[2]]), [['dispatcher', 'assign'], ['technician', 'start'], ['technician', 'complete'], ['finance', 'invoice']]);
    assert.deepEqual(world.fired[2][3], wo.run.history[2].input);
  });

  test('a second run sends no write', async () => {
    const world = fakeWorld();
    const mk = () => take(60);
    await loadRowsViaApi(fakeApi('owner', world), mk(), { ws: WS, liveRuns: true, apiFor: async (r) => fakeApi(r, world) });
    world.log.length = 0;
    const firedBefore = world.fired.length;
    const again = await loadRowsViaApi(fakeApi('owner', world), mk(), { ws: WS, liveRuns: true, apiFor: async (r) => fakeApi(r, world) });
    assert.equal(world.log.filter((l) => l.method === 'POST').length, 0);
    assert.equal(world.fired.length, firedBefore);
    assert.equal(again.rows, 0);
  });

  test('the checklist of an inspection submit holds photos that were uploaded for that row first', async () => {
    const world = fakeWorld();
    const upload = async (signed, buf, mime, name) => world.uploaded.push(signed.path);
    await loadRowsViaApi(fakeApi('owner', world), take(200), { ws: WS, apiFor: async (r) => fakeApi(r, world), upload });
    const submits = world.fired.filter((f) => f[2] === 'submit' && f[3].checklist);
    assert.ok(submits.length > 0);
    const paths = submits.flatMap((f) => Object.values(f[3].checklist.shots).flatMap((s) => s.photos.map((p) => p.path)));
    assert.ok(paths.length >= submits.length * 2);
    assert.deepEqual([...paths].sort(), [...world.uploaded].sort()); // every photo ref is an upload, none is made up
    assert.equal(new Set(paths).size, paths.length);
    assert.ok(world.issued.every((b) => b.columnId === 'col:checklist' && b.mime === 'image/jpeg'));
  });
});
