import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createForm, createWorkflow, fire, publish, startRun, type FactoryClient } from './factory.ts';

type Call = [string, string, unknown?];

function fake(answer: (m: string, p: string) => unknown): { api: FactoryClient; calls: Call[] } {
  const calls: Call[] = [];
  const go = (m: string) => async (p: string, b?: unknown) => { calls.push([m, p, b]); return answer(m, p) as never; };
  return { api: { get: go('GET'), post: go('POST'), put: go('PUT'), patch: go('PATCH'), del: go('DELETE') }, calls };
}

describe('[testing] e2e data factory', () => {
  test('createWorkflow builds states, transitions and their access in the draft, admin always allowed', async () => {
    const { api, calls } = fake((m, p) => {
      if (p.endsWith('/workflows') && m === 'POST') return { workflowId: 'w1' };
      if (p === '/v1/workflows/w1') return { versions: [{ id: 'v1', status: 'published' }, { id: 'v2', status: 'draft' }] };
      if (p === '/v1/workflow-versions/v2') return { states: [{ id: 's0' }], transitions: [{ id: 't0' }] };
      if (p.endsWith('/transitions')) return { id: 't1' };
      return {};
    });
    const wf = await createWorkflow(api, { tableId: 'tb', states: ['open', 'review', 'done'], transitions: [{ key: 'submit', from: 'open', to: 'review', roles: ['member'] }] });
    assert.deepEqual([wf.id, wf.versionId], ['w1', 'v2']);
    assert.deepEqual(calls.filter(([m]) => m === 'DELETE').map(([, p]) => p), ['/v1/transitions/t0', '/v1/states/s0']);
    const states = calls.filter(([, p]) => p.endsWith('/states')).map(([, , b]) => (b as { kind: string }).kind);
    assert.deepEqual(states, ['initial', 'normal', 'final']);
    const access = calls.find(([m, p]) => m === 'PUT' && p === '/v1/transitions/t1/access')![2] as { allowedRoles: string[] };
    assert.deepEqual(access.allowedRoles, ['member', 'admin']);
  });

  test('publish refuses a workflow with error problems and publishes a clean one', async () => {
    const bad = fake(() => [{ level: 'error', code: 'no_final', path: 'states', message: 'x' }]);
    await assert.rejects(publish(bad.api, { versionId: 'v' }), /no_final/);
    assert.ok(!bad.calls.some(([, p]) => p.endsWith('/publish')));
    const ok = fake(() => ({ problems: [{ level: 'warn' }] }));
    await publish(ok.api, { versionId: 'v' });
    assert.ok(ok.calls.some(([, p]) => p === '/v1/workflow-versions/v/publish'));
  });

  test('startRun reuses an existing run and starts one otherwise', async () => {
    const has = fake(() => ({ statuses: [{ workflowId: 'w', statusColumnId: 'c', run: { id: 'r1' } }] }));
    assert.deepEqual(await startRun(has.api, { tableId: 't', rowId: 'x', workflowId: 'w' }), { runId: 'r1' });
    assert.ok(!has.calls.some(([m]) => m === 'POST'));
    let started = false;
    const none = fake((m) => (m === 'POST' ? ((started = true), {}) : { statuses: [{ workflowId: 'w', statusColumnId: 'c', run: started ? { id: 'r2' } : null }] }));
    assert.deepEqual(await startRun(none.api, { tableId: 't', rowId: 'x', workflowId: 'w' }), { runId: 'r2' });
    assert.ok(none.calls.some(([m, p]) => m === 'POST' && p === '/v1/tables/t/rows/x/runs/c'));
  });

  test('fire sends the input, and confirmWarnings only when asked', async () => {
    const a = fake(() => ({}));
    await fire(a.api, 'r', 'go', { n: 1 });
    assert.deepEqual(a.calls[0], ['POST', '/v1/runs/r/transitions/go', { input: { n: 1 } }]);
    await fire(a.api, 'r', 'go', {}, { confirmWarnings: true });
    assert.deepEqual(a.calls[1]![2], { input: {}, confirmWarnings: true });
  });

  test('createForm posts no null description and publishes only when the check is ok', async () => {
    const ok = fake((m, p) => (p.endsWith('/forms') ? { id: 'f1' } : p.endsWith('/draft') ? { id: 'fv1' } : p.endsWith('/check') ? { ok: true } : {}));
    assert.deepEqual(await createForm(ok.api, { ws: 'w', tableId: 't', fields: [{ key: 'name', type: 'text' }] }), { id: 'f1', versionId: 'fv1' });
    assert.ok(!('description' in (ok.calls[0]![2] as object)));
    const bad = fake((m, p) => (p.endsWith('/forms') ? { id: 'f1' } : p.endsWith('/draft') ? { id: 'fv1' } : p.endsWith('/check') ? { ok: false, problems: [{ path: 'a', message: 'b' }] } : {}));
    await assert.rejects(createForm(bad.api, { ws: 'w', tableId: 't', fields: [] }), /a: b/);
    assert.ok(!bad.calls.some(([, p]) => p.endsWith('/publish')));
  });
});
