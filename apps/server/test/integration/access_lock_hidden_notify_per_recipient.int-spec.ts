// A notify title/body is rendered at commit over the whole row, then again PER RECIPIENT in the notify handler for anyone who may not read every column:
// a column role that hides a column from the member, or a `hidden` state lock added AFTER the notify was published (publish only checks the designer's view).
// The owner (exempt, as on reads) keeps the full text.
import { createTestApp, type TestApp } from '../support/app';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { as } from '../support/http';
import { drainQueue } from '../support/jobs';

const NOTE = 'PRNOTE-7731';
const CODE = 'PRCODE-5512';
const CODE2 = 'PRCODE-9087'; // the second test's own value: the first test's notification stays in the same inbox
const st = (key: string, kind: 'initial' | 'normal' | 'final') => ({ key, name: key, kind });
const NO_HOOKS = { condition: null, retry: null, onFailure: null, writeBack: null, transform: null, enabled: true };

describe('[security] [access] a notify is rendered per recipient, from what each may read when it is sent', () => {
  jest.setTimeout(300_000);
  let t: TestApp;
  let ws: string;
  let seq = 0;
  type Tbl = { tableId: string; codeId: string };

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  /** Every test gets its OWN table: a state lock on `code` in one test makes the publish check refuse a later `{{row.code}}` on the same table. */
  const newTable = async (): Promise<Tbl> => {
    const T = await makeTable(ws, 'alice', `pr_rows_${++seq}`, [colReq('text', { key: 'code' }), colReq('text', { key: 'note' })]);
    await setGrant(ws, T.id, 'member', ['view']);
    await setColumnLevel(ws, T.id, 'code', 'member', 'read');
    await setColumnLevel(ws, T.id, 'note', 'member', 'hidden');
    return { tableId: T.id, codeId: T.columns.find((c) => c.key === 'code')!.id };
  };

  /** A bound workflow with one notify to the members on entering `review`, published; returns its id. */
  const published = async (tableId: string, title: string, payloadMapping: Record<string, unknown> = {}, body?: string): Promise<string> => {
    const key = `pr_wf_${++seq}`;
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
    const em = { emitOn: 'state_enter', stateKey: 'review', target: 'notify', config: { to: { kind: 'members' }, title, ...(body ? { body } : {}) }, payloadMapping, ...NO_HOOKS };
    expect((await as('alice').post(`/v1/workflow-versions/${versionId}/emitters`).send(em)).status).toBeLessThan(300);
    expect([200, 201]).toContain((await as('alice').post(`/v1/workflow-versions/${versionId}/publish`)).status);
    return workflowId;
  };

  /** Starts a run on a new row and moves it into `review`; returns once the notify job has run. */
  const submit = async (workflowId: string, code: string, finishBeforeDrain = false): Promise<void> => {
    const run = await as('alice').post(`/v1/workflows/${workflowId}/runs`).send({ input: {}, createRow: { code, note: NOTE } });
    expect(run.status).toBe(201);
    expect((await as('alice').post(`/v1/runs/${(run.body as { id: string }).id}/transitions/submit`).send({ input: {} })).status).toBe(200);
    if (finishBeforeDrain) expect((await as('alice').post(`/v1/runs/${(run.body as { id: string }).id}/transitions/finish`).send({ input: {} })).status).toBe(200);
    for (const q of ['wb_events', 'wb_jobs', 'wb_events', 'wb_jobs'] as const) await drainQueue(q, { maxRounds: 100 });
  };
  const inbox = async (user: 'alice' | 'carol'): Promise<string> => JSON.stringify((await as(user).get(`/v1/workspaces/${ws}/notifications`)).body);

  test('a column the member role hides is left out of the member text and kept in the owner text', async () => {
    const { tableId } = await newTable();
    await submit(await published(tableId, 'Review {{row.code}} note {{row.note}}'), CODE);
    const member = await inbox('carol');
    expect(member).toContain(CODE);
    expect(member).not.toContain(NOTE);
    const owner = await inbox('alice');
    expect(owner).toContain(NOTE);
  });

  test('a state lock added AFTER publish is honoured when the notify is sent (the owner still reads the value)', async () => {
    const { tableId, codeId } = await newTable();
    const workflowId = await published(tableId, 'Code {{row.code}} is in review');
    expect((await as('alice').put(`/v1/workflows/${workflowId}/state-locks`).send([{ stateKey: 'review', columnId: codeId, level: 'hidden' }])).status).toBe(200);
    await submit(workflowId, CODE2);
    expect(await inbox('carol')).not.toContain(CODE2);
    expect(await inbox('alice')).toContain(`Code ${CODE2} is in review`);
  });

  test('a payloadMapping that copies a hidden cell (payload.k) does not carry it into the member text', async () => {
    const { tableId } = await newTable();
    const workflowId = await published(tableId, 'Copy', { k: '$.row.note', s: 'x-{{row.note}}-y' }, 'k={{payload.k}} s={{payload.s}} code={{row.code}}');
    await submit(workflowId, 'PRCODE-3301');
    const member = await inbox('carol');
    expect(member).toContain('PRCODE-3301');
    expect(member).not.toContain(NOTE);
    expect(await inbox('alice')).toContain(`k=${NOTE}`);
  });

  test('the union rule: a lock that hid the cell when the text was rendered still hides it after the row left that state', async () => {
    const { tableId, codeId } = await newTable();
    const workflowId = await published(tableId, 'Code {{row.code}} left review');
    expect((await as('alice').put(`/v1/workflows/${workflowId}/state-locks`).send([{ stateKey: 'review', columnId: codeId, level: 'hidden' }])).status).toBe(200);
    await submit(workflowId, 'PRCODE-4402', true);
    expect(await inbox('carol')).not.toContain('PRCODE-4402');
    expect(await inbox('alice')).toContain('PRCODE-4402');
  });
});
