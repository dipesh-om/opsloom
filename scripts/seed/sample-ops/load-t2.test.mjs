import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { generateRows } from './rows.mjs';
import { STATE_ORDER } from './load-import.mjs';
import { loadRowsViaImport } from './load-t2.mjs';

const small = async function* () {
  yield* generateRows({ scale: 't1' });
};

/** A fake platform: modules, workflows, tables, rows with a run in the first state, transitions that always succeed. */
function fake() {
  const calls = [];
  const owner = {
    calls,
    async get(p) {
      if (p.endsWith('/modules')) return [{ tables: ['sites', 'assets', 'technicians', 'work_orders', 'inspections', 'invoices'].map((k) => ({ key: k, id: `t-${k}` })) }];
      if (p.endsWith('/workflows')) return [{ key: 'work_order', id: 'wf-wo', publishedVersionId: 'v' }, { key: 'inspection', id: 'wf-in', publishedVersionId: 'v' }];
      if (/^\/v1\/tables\/[^/]+$/.test(p)) return { columns: [{ type: 'text', id: 'c0' }, { type: 'status', id: 'col-status' }] };
      if (p.includes('/rows/')) return { statuses: [{ workflowId: 'wf-wo', run: { id: 'run-wo' } }, { workflowId: 'wf-in', run: { id: 'run-in' } }] };
      return {};
    },
    async post(p) {
      calls.push(p);
      if (/\/runs\/[^/]+$/.test(p) && p.includes('/rows/')) {
        return { id: 'run-s', state: { key: STATE_ORDER[p.includes('t-inspections') ? 'inspection' : 'work_order'][0] } };
      }
      return {}; // no state in the answer: the walk follows the state order itself (slice rows are walked at the same time)
    },
  };
  return owner;
}

describe('[platform] Sample Ops T2 load orchestration', () => {
  test('imports everything but the live slice, closes the import, then runs the slice and the engine check', async () => {
    const order = [];
    const imp = {
      openImport: async () => (order.push('open'), {}),
      loadLines: async (_c, lines, o) => {
        order.push('load');
        let n = 0;
        for await (const l of lines) if (!o.skip.has(`${l.table}/${l.key}`)) n++;
        assert.ok(o.skip.size >= 1);
        assert.equal(o.actors.get('nobody@x'), o.actors.get('person1@x'), 'a generated technician maps to the one technician person');
        return { rows: n, runs: 0, history: 0 };
      },
      closeImport: async () => order.push('close'),
    };
    const owner = fake();
    const r = await loadRowsViaImport(owner, { ws: 'w', server: 'http://127.0.0.1:1', apiFor: async () => owner, sql: async () => [{ x: 1 }], lines: small, imp });
    assert.deepEqual(order, ['open', 'load', 'close']);
    assert.ok(r.slice >= 1 && r.rows > 0);
    assert.ok(owner.calls.some((c) => c.includes('/rows/') && c.includes('/runs/')), 'the live slice started runs through the API');
    assert.ok(owner.calls.some((c) => c.includes('/transitions/')), 'the engine check fired a transition');
  });

  test('the import is closed even when loading fails', async () => {
    const order = [];
    const imp = { openImport: async () => ({}), loadLines: async () => { throw new Error('boom'); }, closeImport: async () => order.push('close') };
    const owner = fake();
    await assert.rejects(loadRowsViaImport(owner, { ws: 'w', server: 'http://127.0.0.1:1', apiFor: async () => owner, sql: async () => [], lines: small, imp }), /boom/);
    assert.deepEqual(order, ['close']);
  });
});
