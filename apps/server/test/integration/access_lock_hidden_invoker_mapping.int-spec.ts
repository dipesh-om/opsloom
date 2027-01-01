// A row invoker's inputMapping becomes the run's input and context, which everyone who may view the run reads. A designer who cannot read a state-hidden
// column anyway (no manage grant on the table) may not copy it there: save is refused (422). A manager may; readable columns and the default shape are fine.
import { colReq, dropCreatedWorkspaces, grantPermissionRole, makeTable, makeWorkflow, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { createTestApp, type TestApp } from '../support/app';
import { as } from '../support/http';

const st = (key: string, kind: 'initial' | 'normal' | 'final') => ({ key, name: key, kind });

describe('[security] [access] a row invoker inputMapping does not copy a state-hidden column for a designer without manage', () => {
  jest.setTimeout(300_000);
  let t: TestApp;
  let ws: string;
  let tableId: string;
  let w1: string;
  let w2: string;
  let codeId: string;

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member', dave: 'member' })).id;
    const T = await makeTable(ws, 'alice', 'im_rows', [colReq('text', { key: 'code' }), colReq('text', { key: 'secret' })]);
    tableId = T.id;
    const w1Made = await makeWorkflow(ws, 'alice', {
      key: 'im_w1',
      states: [st('start', 'initial'), st('review', 'normal'), st('done', 'final')],
      transitions: [{ key: 'submit', name: 'Submit', fromStateKey: 'start', toStateKey: 'review' }, { key: 'finish', name: 'Finish', fromStateKey: 'review', toStateKey: 'done' }],
      binding: { tableId, statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'manual' },
    });
    w1 = w1Made.workflowId;
    w2 = (await makeWorkflow(ws, 'alice', { key: 'im_w2', states: [st('start', 'initial'), st('done', 'final')], transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }] })).workflowId;
    await setGrant(ws, tableId, 'member', ['view', 'edit']);
    for (const k of ['code', 'secret']) await setColumnLevel(ws, tableId, k, 'member', 'edit');
    const secretId = T.columns.find((c) => c.key === 'secret')!.id;
    expect((await as('alice').put(`/v1/workflows/${w1}/state-locks`).send([{ stateKey: 'review', columnId: secretId, level: 'hidden' }])).status).toBe(200);
    codeId = T.columns.find((c) => c.key === 'code')!.id;
    // dave: a manager of the table who is not the workspace owner
    await grantPermissionRole(ws, 'dave', 'im_mgr', []);
    await setGrant(ws, tableId, 'im_mgr', ['view', 'edit', 'manage']);
    // carol designs W2 (no manage on the table)
    expect((await as('alice').put(`/v1/workflows/${w2}/access/member`).send({ canStart: true, startCondition: null, canViewRuns: true, canDesign: true, canPublish: false })).status).toBe(200);
    // both designers also design W1 (bound to the table: create_row_and_start)
    expect((await as('alice').put(`/v1/workflows/${w1}/access/member`).send({ canStart: true, startCondition: null, canViewRuns: true, canDesign: true, canPublish: false })).status).toBe(200);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const create = (user: 'alice' | 'carol', inputMapping: Record<string, unknown> | null) =>
    as(user).post(`/v1/workflows/${w2}/invokers`).send({ kind: 'row_updated', mode: 'start', tableId, config: {}, ...(inputMapping ? { inputMapping } : {}) });

  test.each([
    ['the column under another key', { leakSecret: '$.payload.row.secret' }],
    ['the whole row under another key', { r: '$.payload.row' }],
    ['a nested copy', { o: { x: '$.payload.row.secret' } }],
  ])('carol: %s is refused (422) and says why', async (_n, m) => {
    const r = await create('carol', m);
    expect(r.status).toBe(422);
    expect(JSON.stringify(r.body)).toContain('which a workflow state hides from members');
  });

  test('carol: a readable column and the default shape are saved', async () => {
    expect((await create('carol', { code: '$.payload.row.code' })).status).toBe(201);
    expect((await create('carol', { row: '$.payload.row', rowId: '$.payload.rowId', tableId: '$.payload.tableId' })).status).toBe(201);
    expect((await create('carol', null)).status).toBe(201);
  });

  test('alice (manager, reads it anyway) may copy the column', async () => {
    expect((await create('alice', { leakSecret: '$.payload.row.secret' })).status).toBe(201);
  });

  test('dave (a table manager who is not the owner) may copy the column', async () => {
    expect((await as('alice').put(`/v1/workflows/${w2}/access/im_mgr`).send({ canStart: false, startCondition: null, canViewRuns: true, canDesign: true, canPublish: false })).status).toBe(200);
    expect((await as('dave').post(`/v1/workflows/${w2}/invokers`).send({ kind: 'row_updated', mode: 'start', tableId, config: {}, inputMapping: { leakSecret: '$.payload.row.secret' } })).status).toBe(201);
  });

  test('carol: config.input of a create_row_and_start invoker is checked like the mapping', async () => {
    const post = (input: Record<string, unknown>) => as('carol').post(`/v1/workflows/${w1}/invokers`).send({ kind: 'row_created', mode: 'create_row_and_start', tableId, config: { input } });
    const r = await post({ x: '$.payload.row.secret' });
    expect(r.status).toBe(422);
    expect(JSON.stringify(r.body)).toContain('which a workflow state hides from members');
    expect((await post({ x: '$.payload.row.code' })).status).toBe(201);
  });

  test('carol: disabling a leaking invoker is allowed; enabling it again is refused', async () => {
    const made = await create('alice', { leakSecret: '$.payload.row.secret' });
    expect(made.status).toBe(201);
    const id = (made.body as { id: string }).id;
    expect((await as('carol').patch(`/v1/invokers/${id}`).send({ enabled: false })).status).toBe(200);
    expect((await as('carol').patch(`/v1/invokers/${id}`).send({ enabled: true })).status).toBe(422);
  });

  test('a lock added after the invoker was saved is not re-checked (documented residual): the mapping stays, disabling still works', async () => {
    const made = await create('carol', { c: '$.payload.row.code' });
    expect(made.status).toBe(201);
    const id = (made.body as { id: string }).id;
    expect((await as('alice').put(`/v1/workflows/${w1}/state-locks`).send([{ stateKey: 'review', columnId: codeId, level: 'hidden' }])).status).toBe(200);
    expect((await as('carol').patch(`/v1/invokers/${id}`).send({ enabled: false })).status).toBe(200);
    // a new save of the same mapping is now refused
    expect((await create('carol', { c: '$.payload.row.code' })).status).toBe(422);
  });
});
