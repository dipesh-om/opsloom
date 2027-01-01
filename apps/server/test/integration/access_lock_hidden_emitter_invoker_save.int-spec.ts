// ACCESS-LOCK-HIDDEN-EMITTER-INVOKER-SAVE-RECHECK (follow-up of wb#1043): publish judges a connector write-back that sends a trigger-table hidden column from the row
// invokers that exist THEN. A saver without `manage` on the table could publish first and add (POST) or enable (PATCH) the row invoker afterwards. The invoker save now
// judges the workflow's connector emitters, draft AND published. Manage on the trigger table exempts (wb#934); disabling stays possible.
// NOT RUN by its author (no database on the box where it was written): the reviewer runs it.
import { createTestApp, type TestApp } from '../support/app';
import { colReq, dropCreatedWorkspaces, grantPermissionRole, makeConnector, makeOperation, makeTable, makeWorkflow, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';
import type { TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { InvokersService } from '../../src/modules/engine/automation/invokers.service';

const st = (key: string, kind: 'initial' | 'normal' | 'final') => ({ key, name: key, kind });

describe('[security] [access] a row invoker saved after the publish is refused when a write-back of the workflow sends a trigger-table hidden column, for a saver without manage', () => {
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

  /** An UNBOUND workflow with a connector emitter writing the answer to the run context and NO invoker; returns its id and draft version id. */
  const workflow = async (inputs: Record<string, unknown>): Promise<{ id: string; versionId: string }> => {
    const key = `ei_wf_${++seq}`;
    const r = await as('alice').post(`/v1/workspaces/${ws}/workflows`).send({ key, name: key });
    expect(r.status).toBeLessThan(300);
    const wf = r.body as { id: string; versions: { id: string; status: string }[] };
    const versionId = (wf.versions.find((v) => v.status === 'draft') ?? wf.versions[0]!).id;
    const graph = (await as('alice').get(`/v1/workflow-versions/${versionId}`)).body as { states: { id: string }[] };
    for (const s of graph.states) expect((await as('alice').delete(`/v1/states/${s.id}`)).status).toBeLessThan(300);
    for (const s of [st('start', 'initial'), st('done', 'final')]) expect((await as('alice').post(`/v1/workflow-versions/${versionId}/states`).send(s)).status).toBeLessThan(300);
    expect((await as('alice').post(`/v1/workflow-versions/${versionId}/transitions`).send({ key: 'go', name: 'Go', fromStateKey: 'start', toStateKey: 'done' })).status).toBeLessThan(300);
    for (const role of ['member', 'eu_mgr']) expect((await as('alice').put(`/v1/workflows/${wf.id}/access/${role}`).send({ canStart: true, startCondition: null, canViewRuns: true, canDesign: true, canPublish: true })).status).toBe(200);
    const em = { emitOn: 'transition', transitionKey: 'go', target: 'connector', config: { operation: 'erp.create_vendor', inputs }, payloadMapping: {}, condition: null, retry: null, onFailure: null, writeBack: { 'body.id': { run: 'ref' } }, transform: null, enabled: true };
    expect((await as('alice').post(`/v1/workflow-versions/${versionId}/emitters`).send(em)).status).toBeLessThan(300);
    return { id: wf.id, versionId };
  };
  const invoker = (who: 'alice' | 'bob' | 'dave', wfId: string, enabled = true) => as(who).post(`/v1/workflows/${wfId}/invokers`).send({ kind: 'row_updated', mode: 'start', tableId, config: {}, enabled });

  test('POST, published first: a member designer publishes (no invoker yet) and is then refused the row invoker, keys only; the owner and a trigger-table manager may save it', async () => {
    const { id, versionId } = await workflow({ memo: '{{run.context.row.secret}}' });
    expect((await as('bob').post(`/v1/workflow-versions/${versionId}/publish`)).status).toBeLessThan(300);
    const refused = await invoker('bob', id);
    expect(refused.status).toBe(422);
    const body = JSON.stringify(refused.body);
    expect(body).toMatch(/secret/);
    expect(body).toMatch(/emitters/);
    expect((await invoker('dave', id)).status).toBe(201);
    expect((await invoker('alice', id)).status).toBe(201);
  });

  test('a DRAFT emitter counts too: the same refusal before anything is published', async () => {
    const { id } = await workflow({ memo: '{{run.context.row.secret}}' });
    expect((await invoker('bob', id)).status).toBe(422);
  });

  test('PATCH enable: refused for the member designer, and disabling an enabled invoker stays possible', async () => {
    const { id, versionId } = await workflow({ memo: '{{run.context.row.secret}}' });
    expect((await as('bob').post(`/v1/workflow-versions/${versionId}/publish`)).status).toBeLessThan(300);
    const off = (await invoker('alice', id, false)).body as { id: string };
    expect((await as('bob').patch(`/v1/invokers/${off.id}`).send({ enabled: true })).status).toBe(422);
    const on = (await invoker('alice', id)).body as { id: string };
    expect((await as('bob').patch(`/v1/invokers/${on.id}`).send({ enabled: false })).status).toBe(200);
  });

  test('inputs that send only a readable trigger-row column: the member designer may save the invoker', async () => {
    const { id, versionId } = await workflow({ memo: '{{run.context.row.code}}' });
    expect((await as('bob').post(`/v1/workflow-versions/${versionId}/publish`)).status).toBeLessThan(300);
    expect((await invoker('bob', id)).status).toBe(201);
  });

  test('config apply (createInTx) judges it too: a member context is refused the row invoker, and the 422 names the emitter and its version', async () => {
    const { id } = await workflow({ memo: '{{run.context.row.secret}}' });
    const bob: TenantContext = { workspaceId: ws, actor: { kind: 'user', userId: SEED.users.bob, roles: ['member'], attributes: {} }, requestId: 'req-eis-cfg-bob' };
    const db = t.app.get(DbService);
    const invokers = t.app.get(InvokersService);
    const err = await db.withTenant(bob, (tx) => invokers.createInTx(tx, bob, id, { kind: 'row_updated', mode: 'start', tableId, config: {} } as never, 'row_hook')).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'validation_failed', details: { field: 'emitters', columns: ['secret'] } });
    expect(JSON.stringify((err as { details: unknown }).details)).toMatch(/draft/);
  });
});
