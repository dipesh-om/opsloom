import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { MIGRATION_BATCH_MAX_ROWS, MIGRATION_HISTORY_BATCH_MAX_ENTRIES, MIGRATION_RUNS_MAX_ITEMS } from '../../../packages/types/src/migration.ts';
import { generateRows } from './rows.mjs';
import { loadLines, openImport, closeImport, resolveValues, runParts } from './load-import.mjs';

const TABLES = Object.fromEntries(['sites', 'technicians', 'assets', 'work_orders', 'inspections', 'invoices'].map((t) => [t, `tbl-${t}`]));
const WORKFLOWS = { work_order: 'wf-wo', inspection: 'wf-insp' };
const ACTORS = new Map();
const actors = (lines) => {
  for (const l of lines) for (const h of l.run?.history ?? []) if (!ACTORS.has(h.actor)) ACTORS.set(h.actor, `00000000-0000-4000-8000-${String(ACTORS.size + 1).padStart(12, '0')}`);
  return ACTORS;
};
const collect = async (opts) => {
  const out = [];
  for await (const l of generateRows(opts)) out.push(l);
  return out;
};
async function* of(list) {
  yield* list;
}

/** A client that records every send. */
const fake = () => {
  const calls = [];
  return { calls, send: async (kind, tableId, path, body) => void calls.push({ kind, tableId, path, body }) };
};

const t1 = await collect({ scale: 't1' });
const t2 = await collect({ scale: 't2' });

describe('[platform] sample-ops import loader', () => {
  test('rows go in link order and no chunk exceeds MIGRATION_BATCH_MAX_ROWS', async () => {
    const c = fake();
    const totals = await loadLines(c, of(t2), { tableIds: TABLES, workflowIds: WORKFLOWS, actors: actors(t2) });
    const rowCalls = c.calls.filter((x) => x.kind === 'rows');
    assert.ok(rowCalls.every((x) => x.body.rows.length <= MIGRATION_BATCH_MAX_ROWS));
    const order = [];
    for (const x of rowCalls) if (order.at(-1) !== x.tableId) order.push(x.tableId);
    // the first pass walks the tables in link order; every call's links point at rows sent earlier
    assert.deepEqual(order.slice(0, 6), ['sites', 'technicians', 'assets', 'work_orders', 'inspections', 'invoices'].map((t) => `tbl-${t}`));
    const allIds = new Set(t2.map((l) => l.id));
    const sent = new Set();
    for (const x of rowCalls) {
      for (const r of x.body.rows) {
        for (const v of Object.values(r.values)) if (allIds.has(v)) assert.ok(sent.has(v), `${r.id} links ${v} before it is sent`);
        sent.add(r.id);
      }
    }
    assert.equal(totals.rows, t2.length);
    assert.equal(new Set(rowCalls.flatMap((x) => x.body.rows.map((r) => r.id))).size, t2.length);
  });

  test('a link is sent as the target row id, and the status column is left to the adopted run', async () => {
    const c = fake();
    await loadLines(c, of(t1), { tableIds: TABLES, workflowIds: WORKFLOWS, actors: actors(t1) });
    const wo = c.calls.find((x) => x.kind === 'rows' && x.tableId === TABLES.work_orders).body.rows[0];
    assert.match(wo.values.site, /^[0-9a-f-]{36}$/);
    assert.equal('status' in wo.values, false);
    assert.deepEqual(resolveValues({ a: { ref: 'sites/site-00001' }, b: 1 }).b, 1);
  });

  test('runs and history respect their limits', async () => {
    const c = fake();
    const totals = await loadLines(c, of(t2), { tableIds: TABLES, workflowIds: WORKFLOWS, actors: actors(t2) });
    const runCalls = c.calls.filter((x) => x.kind === 'runs');
    assert.ok(runCalls.length > 0);
    assert.ok(runCalls.every((x) => x.body.items.length <= MIGRATION_RUNS_MAX_ITEMS));
    const histCalls = c.calls.filter((x) => x.kind === 'history');
    assert.ok(histCalls.every((x) => x.body.runs.reduce((n, r) => n + r.entries.length, 0) <= 500));
    assert.equal(totals.runs, t2.filter((l) => l.run).length);
    assert.equal(totals.history, t2.filter((l) => l.run).reduce((n, l) => n + l.run.history.length, 0));
    // a run item follows the rows it adopts
    const firstRun = c.calls.findIndex((x) => x.kind === 'runs');
    const firstWo = c.calls.findIndex((x) => x.kind === 'rows' && x.tableId === TABLES.work_orders);
    assert.ok(firstWo < firstRun);
    // four-eyes: an invoiced work order names who completed it
    const invoiced = runCalls.flatMap((x) => x.body.items).find((i) => i.stateKey === 'invoiced');
    assert.deepEqual(invoiced.priorActors.map((p) => p.transitionKey), ['complete']);
  });

  test('a 429 is waited out and the same call sent again', async () => {
    let n = 0;
    const waits = [];
    const fetchImpl = async (url) => {
      if (++n === 1) return { ok: false, status: 429, headers: { get: () => '3' }, text: async () => JSON.stringify({ code: 'rate_limited' }) };
      return { ok: true, status: 200, text: async () => JSON.stringify(url.endsWith('/batches') ? { id: 'b1' } : {}) };
    };
    const owner = { post: async (p) => (p.includes('api-keys') ? { id: 'k', key: 'wbk_x' } : {}), del: async () => ({}) };
    const client = await openImport(owner, 'ws1', { baseUrl: 'http://127.0.0.1:1', fetchImpl, sleep: async (ms) => void waits.push(ms) });
    assert.equal(await client.batch('rows', 'tbl'), 'b1');
    assert.deepEqual(waits, [3000]);
    assert.equal(n, 2);
  });

  test('a history batch rotates before 5000 entries', async () => {
    const batches = [];
    const posts = [];
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body);
      posts.push({ url, body });
      return { ok: true, text: async () => JSON.stringify(url.endsWith('/batches') ? { id: `b${batches.push(body.key)}` } : {}) };
    };
    const owner = { post: async (p) => (p.includes('api-keys') ? { id: 'k', key: 'wbk_x' } : {}), del: async () => ({}) };
    const client = await openImport(owner, 'ws1', { baseUrl: 'http://127.0.0.1:1', fetchImpl });
    const entry = (n) => ({ workflowId: 'w', rowId: `r${n}`, entries: Array.from({ length: 500 }, (_, i) => ({ key: `${n}-${i}`, at: '2026-01-01T00:00:00Z', toStateKey: 's' })) });
    for (let i = 0; i < 11; i++) await client.send('history', 'tbl', 'history', { runs: [entry(i)] });
    assert.equal(MIGRATION_HISTORY_BATCH_MAX_ENTRIES, 5000);
    assert.equal(batches.length, 2);
    assert.match(batches[1], /history-tbl-1$/);
    await closeImport(client, owner, 'ws1');
    assert.equal(posts.filter((p) => p.url.endsWith('/close')).length, 2);
  });

  test('a re-run sends the same ids and batch keys (upsert, nothing new)', async () => {
    const run = async () => {
      const c = fake();
      await loadLines(c, of(t1), { tableIds: TABLES, workflowIds: WORKFLOWS, actors: actors(t1) });
      return c.calls;
    };
    assert.deepEqual(await run(), await run());
  });

  test('live-slice keys are not imported', async () => {
    const skip = new Set(t1.filter((l) => l.run).slice(0, 5).map((l) => `${l.table}/${l.key}`));
    const c = fake();
    const totals = await loadLines(c, of(t1), { skip, tableIds: TABLES, workflowIds: WORKFLOWS, actors: actors(t1) });
    const ids = new Set(c.calls.filter((x) => x.kind === 'rows').flatMap((x) => x.body.rows.map((r) => r.id)));
    for (const l of t1) assert.equal(ids.has(l.id), !skip.has(`${l.table}/${l.key}`));
    assert.equal(totals.rows, t1.length - 5);
  });

  test('the adopted state is entered strictly after the last history entry', async () => {
    const lines = (await collect({ scale: 't1' })).filter((l) => l.run?.history.length);
    assert.ok(lines.length);
    for (const l of lines) {
      const { item } = runParts(l, { tableOf: () => 't', workflowIds: WORKFLOWS, actors: actors([l]) });
      assert.ok(Date.parse(item.stateEnteredAt) > Date.parse(l.run.history.at(-1).at), `${l.table}/${l.key}`);
    }
  });

  test('runs are adopted with timers from the adoption, so no SLA timer fires before the history is imported', async () => {
    const c = fake();
    await loadLines(c, of(t1), { tableIds: TABLES, workflowIds: WORKFLOWS, actors: actors(t1) });
    const runCalls = c.calls.filter((x) => x.kind === 'runs');
    assert.ok(runCalls.length);
    assert.ok(runCalls.every((x) => x.body.timerPolicy === 'from_adoption'));
  });

  test('chunks of one table go out concurrently (up to the limit), and a table starts only after the one before has finished', async () => {
    let inFlight = 0;
    let peak = 0;
    const tablesInFlight = [];
    const lanesInFlight = [];
    const c = {
      calls: [],
      async send(kind, tableId, path, body, lane) {
        // calls of one batch queue on the server: no two calls in flight may share a lane
        assert.ok(!lanesInFlight.includes(lane), `lane ${lane} used twice at once`);
        lanesInFlight.push(lane);
        c.calls.push({ kind, tableId, path, body });
        for (const t of tablesInFlight) assert.equal(t, tableId, 'a call of another table is still in flight');
        tablesInFlight.push(tableId);
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        tablesInFlight.splice(tablesInFlight.indexOf(tableId), 1);
        lanesInFlight.splice(lanesInFlight.indexOf(lane), 1);
        inFlight--;
      },
    };
    const totals = await loadLines(c, of(t2), { tableIds: TABLES, workflowIds: WORKFLOWS, actors: actors(t2), concurrency: 4 });
    assert.ok(peak > 1 && peak <= 4, `peak ${peak}`);
    assert.equal(totals.rows, t2.length);
  });
});
