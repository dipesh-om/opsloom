// H-2026-12-17-EMITTER-UNBOUND-TRIGGER (follow-up of wb#1042): the connector write-back copy of a state-hidden column, for an UNBOUND workflow whose row invoker
// watches a table that hides `secret` in some state. The run keeps the whole trigger row in `run.context.row`, so `{{run.context.row.secret}}` sends it to the provider.
// Rule of wb#934: manage on the TRIGGER table exempts (the payload is table-sourced); a saver without it is refused (422, keys only).
// NOT RUN by its author (no database on the box where it was written): the reviewer runs it.
import { createTestApp, type TestApp } from '../support/app';
import { colReq, dropCreatedWorkspaces, grantPermissionRole, makeConnector, makeOperation, makeTable, makeWorkflow, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { as } from '../support/http';

const st = (key: string, kind: 'initial' | 'normal' | 'final') => ({ key, name: key, kind });

describe('[security] [access] publish refuses a connector write-back that copies a column hidden on a trigger table, for a saver without manage on it', () => {
  jest.setTimeout(300_000);
  let t: TestApp;
  let ws: string;
  let tableId: string;
  let seq = 0;

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'member', dave: 'member' })).id;
    const T = await makeTable(ws, 'alice', 'eu_rows', [colReq('text', { key: 'code' }), colReq('text', { key: 'secret' }), colReq('text', { key: 'ref' })]);
    tableId = T.id;
    const secretId = T.columns.find((c) => c.key === 'secret')!.id;
    await setGrant(ws, tableId, 'member', ['view', 'edit']);
    // dave: a manager of the trigger table who is not the workspace owner
    await grantPermissionRole(ws, 'dave', 'eu_mgr', []);
    await setGrant(ws, tableId, 'eu_mgr', ['view', 'edit', 'manage']);
    // a bound workflow on the table hides `secret` in its `review` state
    await makeWorkflow(ws, 'alice', {
      key: 'eu_bound',
      states: [st('start', 'initial'), st('review', 'normal'), st('done', 'final')],
      transitions: [{ key: 'submit', name: 'Submit', fromStateKey: 'start', toStateKey: 'review' }, { key: 'finish', name: 'Finish', fromStateKey: 'review', toStateKey: 'done' }],
      binding: { tableId, statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'manual' },
    }).then(async (b) => {
      expect((await as('alice').put(`/v1/workflows/${b.workflowId}/state-locks`).send([{ stateKey: 'review', columnId: secretId, level: 'hidden' }])).status).toBe(200);
    });
    for (const k of ['code', 'secret', 'ref', 'stage']) await setColumnLevel(ws, tableId, k, 'member', 'edit');
    const c = await makeConnector(ws, { key: 'erp', baseUrl: 'http://127.0.0.1:9', authType: 'none' });
    await makeOperation(c.id, { key: 'create_vendor', method: 'POST', path: '/erp/vendors', body: { memo: '{{inputs.memo}}' }, inputs: [{ key: 'memo', type: 'string', required: false } as never], idempotent: true });
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  /** An UNBOUND workflow with a `row_updated` invoker on the table and one connector emitter writing the answer to the run context; returns the draft version id. */
  const draft = async (inputs: Record<string, unknown>): Promise<string> => {
    const key = `eu_wf_${++seq}`;
    const r = await as('alice').post(`/v1/workspaces/${ws}/workflows`).send({ key, name: key });
    expect(r.status).toBeLessThan(300);
    const workflow = r.body as { id: string; versions: { id: string; status: string }[] };
    const versionId = (workflow.versions.find((v) => v.status === 'draft') ?? workflow.versions[0]!).id;
    const graph = (await as('alice').get(`/v1/workflow-versions/${versionId}`)).body as { states: { id: string }[] };
    for (const s of graph.states) expect((await as('alice').delete(`/v1/states/${s.id}`)).status).toBeLessThan(300);
    for (const s of [st('start', 'initial'), st('done', 'final')]) expect((await as('alice').post(`/v1/workflow-versions/${versionId}/states`).send(s)).status).toBeLessThan(300);
    expect((await as('alice').post(`/v1/workflow-versions/${versionId}/transitions`).send({ key: 'go', name: 'Go', fromStateKey: 'start', toStateKey: 'done' })).status).toBeLessThan(300);
    expect((await as('alice').put(`/v1/workflows/${workflow.id}/access/member`).send({ canStart: true, startCondition: null, canViewRuns: true, canDesign: true, canPublish: true })).status).toBe(200);
    expect((await as('alice').put(`/v1/workflows/${workflow.id}/access/eu_mgr`).send({ canStart: true, startCondition: null, canViewRuns: true, canDesign: true, canPublish: true })).status).toBe(200);
    expect((await as('alice').post(`/v1/workflows/${workflow.id}/invokers`).send({ kind: 'row_updated', mode: 'start', tableId, config: {} })).status).toBe(201);
    const em = { emitOn: 'transition', transitionKey: 'go', target: 'connector', config: { operation: 'erp.create_vendor', inputs }, payloadMapping: {}, condition: null, retry: null, onFailure: null, writeBack: { 'body.id': { run: 'ref' } }, transform: null, enabled: true };
    expect((await as('alice').post(`/v1/workflow-versions/${versionId}/emitters`).send(em)).status).toBeLessThan(300);
    return versionId;
  };

  test('the trigger row column in the inputs: refused (422, keys only) for a member designer, warned for the owner, published by the trigger-table manager', async () => {
    const versionId = await draft({ memo: '{{run.context.row.secret}}' });
    const refused = await as('bob').post(`/v1/workflow-versions/${versionId}/publish`);
    expect(refused.status).toBe(422);
    const body = JSON.stringify(refused.body);
    expect(body).toMatch(/emitter_config/);
    expect(body).toMatch(/"level":"error"/);
    expect(body).toMatch(/emitters\.[^"]+\.config\.inputs/);
    expect(body).toMatch(/secret/);
    const report = (await as('alice').post(`/v1/workflow-versions/${versionId}/validate`)).body as { problems?: { level: string; code: string; path?: string }[] };
    expect((report.problems ?? []).filter((p) => p.path?.endsWith('config.inputs')).map((p) => `${p.level}:${p.code}`)).toEqual(['warning:state_lock_writeback_copy']);
    // manage on the trigger table exempts (wb#934: the payload is table-sourced)
    expect((await as('dave').post(`/v1/workflow-versions/${versionId}/publish`)).status).toBeLessThan(300);
  });

  test('inputs that send only a readable trigger-row column publish for the member designer', async () => {
    const versionId = await draft({ memo: '{{run.context.row.code}}' });
    expect((await as('bob').post(`/v1/workflow-versions/${versionId}/publish`)).status).toBeLessThan(300);
  });
});
