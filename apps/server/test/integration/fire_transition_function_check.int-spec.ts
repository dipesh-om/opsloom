// A transition FIRED by a commit effect runs its function check through functions.invoke on its OWN connection; the audit row it writes
// (`function_results.run_id` → `workflow_runs`) takes FOR KEY SHARE on the fired run, which the parent commit had locked FOR UPDATE: the commit
// waited for the function and the function's insert waited for the commit (500 'Internal error' after the lock timeout, ~43 s, for every actor).
// The runs are now locked FOR NO KEY UPDATE. On main this case hits the timeout, so it sets its own (and fails the 20 s budget).
import type { CommitEffect, NamedCheck, RunDTO, TypeSchema } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkspace } from '../support/factories';
import { as } from '../support/http';

const st = (key: string, kind: 'initial' | 'normal' | 'final') => ({ key, name: key, kind });
const eff = (e: CommitEffect): CommitEffect => e;
const obj: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: {} };
const checkOut: TypeSchema = { type: 'object', 'x-wb-type': 'object', properties: { ok: { type: 'boolean', 'x-wb-type': 'boolean' } }, required: ['ok'] };

describe('[engine] a fired transition with a function check does not deadlock with its own commit', () => {
  jest.setTimeout(120_000);
  let t: TestApp;
  let ws: string;
  let pads: string;
  let tasks: string;
  let taskStatusCol: string;
  let padStatusCol: string;

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', {})).id;
    const f = (await as('alice').post(`/v1/workspaces/${ws}/functions`).send({ key: 'ft_guard', name: 'guard' })).body as { id: string };
    const d = (await as('alice').post(`/v1/functions/${f.id}/draft`)).body as { id: string };
    expect((await as('alice').put(`/v1/function-versions/${d.id}`).send({ inputSchema: obj, outputSchema: checkOut, code: '(i) => ({ ok: true })', tests: [{ name: 't', input: {}, expect: { ok: true } }] })).status).toBe(200);
    expect((await as('alice').post(`/v1/function-versions/${d.id}/publish`)).status).toBe(200);
    const guard = { key: 'guard', label: 'Guard', function: { functionId: f.id, versionId: null, bindings: [] }, message: 'guard refused', severity: 'block' } as NamedCheck;
    pads = (await makeTable(ws, 'alice', 'ft_pads', [colReq('text', { key: 'code', unique: true })])).id;
    tasks = (await makeTable(ws, 'alice', 'ft_tasks', [colReq('text', { key: 'code', unique: true }), colReq('text', { key: 'pad' })])).id;
    await makeWorkflow(ws, 'alice', {
      key: 'ft_pad_wf',
      states: [st('free', 'initial'), st('taken', 'final')],
      transitions: [{ key: 'touch', name: 'Touch', fromStateKey: 'free', toStateKey: 'taken', systemOnly: true, checks: [guard] }],
      binding: { tableId: pads, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    await makeWorkflow(ws, 'alice', {
      key: 'ft_task_wf',
      states: [st('start', 'initial'), st('ready', 'final')],
      transitions: [
        {
          key: 'go',
          name: 'Go',
          fromStateKey: 'start',
          toStateKey: 'ready',
          commitEffects: [eff({ key: 'f', kind: 'fire_transition', table: pads, target: { lookup: { column: 'code', value: '{{row.pad}}' } }, transitionKey: 'touch' })],
        },
      ],
      binding: { tableId: tasks, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    padStatusCol = ((await as('alice').get(`/v1/tables/${pads}`)).body as { columns: { id: string; key: string }[] }).columns.find((c) => c.key === 'stage')!.id;
    taskStatusCol = ((await as('alice').get(`/v1/tables/${tasks}`)).body as { columns: { id: string; key: string }[] }).columns.find((c) => c.key === 'stage')!.id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('the parent transition commits in seconds and the fired child moved', async () => {
    const pad = (await as('alice').post(`/v1/tables/${pads}/rows`).send({ values: { code: 'p1' } })).body as { id: string };
    expect((await as('alice').post(`/v1/tables/${pads}/rows/${pad.id}/runs/${padStatusCol}`).send({ input: {} })).status).toBe(201);
    const task = (await as('alice').post(`/v1/tables/${tasks}/rows`).send({ values: { code: 't1', pad: 'p1' } })).body as { id: string };
    const run = await as('alice').post(`/v1/tables/${tasks}/rows/${task.id}/runs/${taskStatusCol}`).send({ input: {} });
    expect(run.status).toBe(201);
    const t0 = Date.now();
    const go = await as('alice').post(`/v1/runs/${(run.body as RunDTO).id}/transitions/go`).send({ input: {} });
    expect({ status: go.status, body: go.status < 300 ? null : go.body }).toMatchObject({ status: 200 });
    expect(Date.now() - t0).toBeLessThan(20_000);
    const padRow = (await as('alice').get(`/v1/tables/${pads}/rows/${pad.id}`)).body as { row: { values: Record<string, unknown> } };
    expect(JSON.stringify(padRow.row.values)).toContain('taken');
  });
});
