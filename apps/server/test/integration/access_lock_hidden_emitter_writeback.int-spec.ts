// H-2026-12-16-EMITTER-REFUSE (same rule as wb#934 for invokers): a connector emitter with a write-back whose `config.inputs` send a column some state
// hides goes to a provider that can echo it into the run context or a column, where run viewers read it. Publish refuses it (422) for a saver without
// `manage` on the table; a manager (here the workspace owner) still publishes it, and sees the warning. Inputs that send only readable columns publish.
// NOT RUN by its author (no database on the box where it was written): the reviewer runs it.
import { createTestApp, type TestApp } from '../support/app';
import { colReq, dropCreatedWorkspaces, grantPermissionRole, makeConnector, makeOperation, makeTable, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { as } from '../support/http';

const st = (key: string, kind: 'initial' | 'normal' | 'final') => ({ key, name: key, kind });

describe('[security] [access] publish refuses a connector write-back that copies a state-locked column, for a saver without manage', () => {
  jest.setTimeout(300_000);
  let t: TestApp;
  let ws: string;
  let tableId: string;
  let secretId: string;
  let seq = 0;

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'member', dave: 'member' })).id;
    const T = await makeTable(ws, 'alice', 'ew_rows', [colReq('text', { key: 'code' }), colReq('text', { key: 'secret' }), colReq('text', { key: 'ref' })]);
    tableId = T.id;
    secretId = T.columns.find((c) => c.key === 'secret')!.id;
    await setGrant(ws, tableId, 'member', ['view', 'edit']);
    for (const k of ['code', 'secret', 'ref']) await setColumnLevel(ws, tableId, k, 'member', 'edit');
    // dave: a manager of the table who is not the workspace owner
    await grantPermissionRole(ws, 'dave', 'ew_mgr', []);
    await setGrant(ws, tableId, 'ew_mgr', ['view', 'edit', 'manage']);
    const c = await makeConnector(ws, { key: 'erp', baseUrl: 'http://127.0.0.1:9', authType: 'none' });
    await makeOperation(c.id, { key: 'create_vendor', method: 'POST', path: '/erp/vendors', body: { memo: '{{inputs.memo}}' }, inputs: [{ key: 'memo', type: 'string', required: false } as never], idempotent: true });
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  /** A bound workflow whose `review` state hides `secret`, with one connector emitter on `submit` writing the answer to `ref`; returns the version id. */
  const draft = async (inputs: Record<string, unknown>, payloadMapping: Record<string, unknown> = {}): Promise<string> => {
    const key = `ew_wf_${++seq}`;
    const bound = await as('alice').post(`/v1/tables/${tableId}/workflows`).send({ workflowKey: key, workflowName: key, statusColumn: { key: `stage_${seq}`, label: `Stage ${seq}` }, startPolicy: 'manual', restartPolicy: 'never' });
    expect(bound.status).toBe(201);
    const workflowId = (bound.body as { workflowId: string }).workflowId;
    const wf = (await as('alice').get(`/v1/workflows/${workflowId}`)).body as { versions: { id: string; status: string }[] };
    const versionId = (wf.versions.find((v) => v.status === 'draft') ?? wf.versions[0]!).id;
    const graph = (await as('alice').get(`/v1/workflow-versions/${versionId}`)).body as { states: { id: string }[] };
    for (const s of graph.states) expect((await as('alice').delete(`/v1/states/${s.id}`)).status).toBeLessThan(300);
    for (const s of [st('start', 'initial'), st('review', 'normal'), st('done', 'final')]) expect((await as('alice').post(`/v1/workflow-versions/${versionId}/states`).send(s)).status).toBeLessThan(300);
    for (const x of [{ key: 'submit', name: 'Submit', fromStateKey: 'start', toStateKey: 'review' }, { key: 'finish', name: 'Finish', fromStateKey: 'review', toStateKey: 'done' }])
      expect((await as('alice').post(`/v1/workflow-versions/${versionId}/transitions`).send(x)).status).toBeLessThan(300);
    expect((await as('alice').put(`/v1/workflows/${workflowId}/state-locks`).send([{ stateKey: 'review', columnId: secretId, level: 'hidden' }])).status).toBe(200);
    expect((await as('alice').put(`/v1/workflows/${workflowId}/access/member`).send({ canStart: true, startCondition: null, canViewRuns: true, canDesign: true, canPublish: true })).status).toBe(200);
    expect((await as('alice').put(`/v1/workflows/${workflowId}/access/ew_mgr`).send({ canStart: true, startCondition: null, canViewRuns: true, canDesign: true, canPublish: true })).status).toBe(200);
    const em = { emitOn: 'transition', transitionKey: 'submit', target: 'connector', config: { operation: 'erp.create_vendor', inputs }, payloadMapping, condition: null, retry: null, onFailure: null, writeBack: { 'body.id': { column: 'ref' } }, transform: null, enabled: true };
    expect((await as('alice').post(`/v1/workflow-versions/${versionId}/emitters`).send(em)).status).toBeLessThan(300);
    return versionId;
  };

  test.each([
    ['the column named in the inputs', { memo: '{{row.secret}}' }, {}],
    ['an empty payloadMapping (the payload is the whole row) read by the inputs', { memo: '$.payload' }, {}],
    ['a payload field copying the row, read by the inputs', { memo: '$.payload.r' }, { r: '$.row' }],
  ])('%s: refused (422, keys only) for a member designer, warned for the owner and published by a non-owner table manager', async (_name, inputs, mapping) => {
    const versionId = await draft(inputs, mapping);
    const refused = await as('bob').post(`/v1/workflow-versions/${versionId}/publish`);
    expect(refused.status).toBe(422);
    const body = JSON.stringify(refused.body);
    expect(body).toMatch(/emitter_config/);
    expect(body).toMatch(/"level":"error"/);
    expect(body).toMatch(/emitters\.[^"]+\.config\.inputs/);
    expect(body).toMatch(/secret/);
    const report = (await as('alice').post(`/v1/workflow-versions/${versionId}/validate`)).body as { problems?: { level: string; code: string; path?: string }[] };
    expect((report.problems ?? []).filter((p) => p.path?.endsWith('config.inputs')).map((p) => `${p.level}:${p.code}`)).toEqual(['warning:state_lock_writeback_copy']);
    // a table manager who is not the owner is exempt too (like dave in the invoker spec): this publish succeeds
    expect((await as('dave').post(`/v1/workflow-versions/${versionId}/publish`)).status).toBeLessThan(300);
  });

  test('inputs that send only a readable column publish for the member designer', async () => {
    const versionId = await draft({ memo: '{{row.code}}' });
    expect((await as('bob').post(`/v1/workflow-versions/${versionId}/publish`)).status).toBeLessThan(300);
  });
});
