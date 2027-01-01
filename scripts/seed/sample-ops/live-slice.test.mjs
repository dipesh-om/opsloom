import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { generateRows } from './rows.mjs';
import { assertEngineContinues, pickLiveSlice, runLiveSlice, TIMED_STATES } from './live-slice.mjs';

const lines = [];
for await (const l of generateRows({ scale: 't2' })) lines.push(l);
const TERMINAL = { work_order: 'invoiced', inspection: 'approved' };

describe('[platform] sample-ops live slice', () => {
  test('live slice has at least one run per workflow and non-terminal state', () => {
    const slice = pickLiveSlice(lines, { fraction: 0.01, seed: 3 });
    const want = new Set(lines.filter((l) => l.run && l.run.state !== TERMINAL[l.run.workflow]).map((l) => `${l.run.workflow}/${l.run.state}`));
    assert.deepEqual(new Set(slice.map((l) => `${l.run.workflow}/${l.run.state}`)), want);
    assert.ok(slice.every((l) => l.run.state !== TERMINAL[l.run.workflow]));
    const runs = lines.filter((l) => l.run).length;
    assert.ok(slice.length >= want.size && slice.length <= Math.ceil(runs * 0.01) + want.size);
    assert.deepEqual(pickLiveSlice(lines, { fraction: 0.01, seed: 3 }).map((l) => l.key), slice.map((l) => l.key));
  });

  /** Plays the engine: a started run is at the first state; each transition moves it along `order`. */
  const engine = (order, { stuckAt } = {}) => {
    const calls = [];
    const api = {
      calls,
      async post(path, body) {
        calls.push(path);
        if (/\/runs\/[^/]+$/.test(path) && path.includes('/rows/')) return { id: 'run-1', state: { key: order[0] } };
        const m = /\/v1\/runs\/run-1\/transitions\/(.+)$/.exec(path);
        if (m) {
          api.i = (api.i ?? 0) + 1;
          return { state: { key: api.i === stuckAt ? order[0] : order[api.i] } };
        }
        return {};
      },
    };
    return api;
  };
  const one = lines.find((l) => l.run?.workflow === 'work_order' && l.run.state === 'in_progress');
  const opts = { tableIds: { work_orders: 'tbl-wo' }, statusColumnIds: { work_orders: 'col-status' } };

  test('live slice drives the real transitions to the expected state', async () => {
    const api = engine(['open', 'assigned', 'in_progress', 'done', 'invoiced']);
    const r = await runLiveSlice(api, [one], opts);
    assert.equal(r.fired, 2);
    assert.ok(api.calls[0].endsWith('/rows'));
  });

  test('live slice does not start a second run when the row already has one', async () => {
    const api = engine(['open', 'assigned', 'in_progress', 'done', 'invoiced']);
    api.get = async () => ({ statuses: [{ statusColumnId: 'col-status', run: { id: 'run-1', state: { key: 'open' } } }] });
    await runLiveSlice(api, [one], opts);
    assert.ok(!api.calls.some((c) => /\/rows\/[^/]+\/runs\//.test(c)));
  });

  test('live slice fails on an unexpected final state', async () => {
    const api = engine(['open', 'assigned', 'in_progress', 'done', 'invoiced'], { stuckAt: 2 });
    await assert.rejects(runLiveSlice(api, [one], opts), /live slice: work_orders\/wo-\d+ expected in_progress, got open/);
  });

  test('assertEngineContinues fails when an adopted run in a timed state has no timer', async () => {
    const api = { post: async () => ({}) };
    const adopted = [{ runId: 'run-9', workflow: 'work_order', state: TIMED_STATES.work_order[0] }];
    await assert.rejects(assertEngineContinues(api, async () => [], adopted), /run-9 in work_order\/assigned has no pending timer/);
    await assertEngineContinues(api, async () => [{ '?column?': 1 }], adopted);
  });
});
