// A notify title/body is rendered ONCE at commit from the whole row and sent on, so publish refuses a template that would carry a column some state
// hides: a named column (`{{row.secret}}`) and the containers that hold the whole row (`{{row}}`, `{{payload.r}}` with `r: "$.row"`, `{{payload.r.secret}}`).
// A template over an unlocked column still publishes, and a member's inbox then holds no hidden value.
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { as } from '../support/http';
import { drainQueue } from '../support/jobs';

const SECRET = 'NTSECRET-4242';
const st = (key: string, kind: 'initial' | 'normal' | 'final') => ({ key, name: key, kind });
const NO_HOOKS = { condition: null, retry: null, onFailure: null, writeBack: null, transform: null, enabled: true };

describe('[security] [access] publish refuses a notify template that carries a state-locked column', () => {
  jest.setTimeout(300_000);
  let t: TestApp;
  let ws: string;
  let tableId: string;
  let secretId: string;
  let seq = 0;

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
    const T = await makeTable(ws, 'alice', 'nt_rows', [colReq('text', { key: 'code' }), colReq('text', { key: 'secret' })]);
    tableId = T.id;
    secretId = T.columns.find((c) => c.key === 'secret')!.id;
    await setGrant(ws, tableId, 'member', ['view']);
    for (const k of ['code', 'secret']) await setColumnLevel(ws, tableId, k, 'member', 'read');
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  /** A bound workflow whose `review` state hides `secret`, with one notify to the members on entering `review`; returns the publish response. */
  const draft = async (title: string, payloadMapping: Record<string, unknown> = {}): Promise<{ workflowId: string; versionId: string; publish: () => ReturnType<ReturnType<typeof as>['post']> }> => {
    const key = `nt_wf_${++seq}`;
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
    const em = { emitOn: 'state_enter', stateKey: 'review', target: 'notify', config: { to: { kind: 'members' }, title }, payloadMapping, ...NO_HOOKS };
    expect((await as('alice').post(`/v1/workflow-versions/${versionId}/emitters`).send(em)).status).toBeLessThan(300);
    return { workflowId, versionId, publish: () => as('alice').post(`/v1/workflow-versions/${versionId}/publish`) };
  };

  const NAMED = /reads column 'secret', which is hidden by a workflow state/;
  const WHOLE = /which carries the whole row or a column hidden by a workflow state/;
  const CANARY = /would render column 'secret', which is hidden by a workflow state, through a copied, nested or interpolated value/;
  test.each([
    ['the bare row container', '{{row}}', {}, WHOLE],
    ['a payload field copying the row', '{{payload.r}}', { r: '$.row' }, WHOLE],
    ['a column read through a payload field that copies the row', '{{payload.r.secret}}', { r: '$.row' }, WHOLE],
    ['the column named directly', '{{row.secret}}', {}, NAMED],
    ['a row copied into a nested object', '{{payload.r.q}}', { r: { q: '$.row' } }, CANARY],
    ['a row copied into a nested array', '{{payload.a.0}}', { a: ['$.row'] }, CANARY],
    ['a row interpolated into a text field', '{{payload.s}}', { s: 'data {{row}}' }, CANARY],
  ])('%s is refused at publish (422) and says why', async (_name, title, mapping, why) => {
    const d = await draft(`Update ${title}`, mapping);
    const r = await d.publish();
    expect(r.status).toBe(422);
    expect(JSON.stringify(r.body)).toMatch(why);
  });

  // the wb#915 case: a workflow with NO table binding and a row_updated invoker on the table; the trigger row sits in run.context.row. Another workflow's lock hides `secret`.
  describe('an unbound row-triggered workflow', () => {
    const unbound = async (title: string) => {
      const key = `nt_unb_${++seq}`;
      // built by hand (makeWorkflow publishes at once, before the invoker exists, which would leave nothing to publish again)
      const created = await as('alice').post(`/v1/workspaces/${ws}/workflows`).send({ key, name: key });
      expect(created.status).toBeLessThan(300);
      const wf = created.body as { id: string; versions: { id: string; status: string }[] };
      const versionId = (wf.versions.find((v) => v.status === 'draft') ?? wf.versions[0]!).id;
      const graph = (await as('alice').get(`/v1/workflow-versions/${versionId}`)).body as { states: { id: string }[] };
      for (const x of graph.states) expect((await as('alice').delete(`/v1/states/${x.id}`)).status).toBeLessThan(300);
      for (const x of [st('start', 'initial'), st('done', 'final')]) expect((await as('alice').post(`/v1/workflow-versions/${versionId}/states`).send(x)).status).toBeLessThan(300);
      expect((await as('alice').post(`/v1/workflow-versions/${versionId}/transitions`).send({ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' })).status).toBeLessThan(300);
      const em = { emitOn: 'state_enter', stateKey: 'start', target: 'notify', config: { to: { kind: 'members' }, title }, payloadMapping: {}, ...NO_HOOKS };
      expect((await as('alice').post(`/v1/workflow-versions/${versionId}/emitters`).send(em)).status).toBeLessThan(300);
      expect((await as('alice').post(`/v1/workflows/${wf.id}/invokers`).send({ kind: 'row_updated', mode: 'start', tableId, config: {} })).status).toBe(201);
      return () => as('alice').post(`/v1/workflow-versions/${versionId}/publish`);
    };
    beforeAll(async () => {
      await draft('locked {{row.code}}'); // a bound workflow on the table whose `review` state hides `secret`
    });
    test.each([['{{run.context.row}}', WHOLE], ['{{run.context}}', WHOLE], ['{{run.context.row.secret}}', CANARY], ['{{input}}', CANARY], ['{{input.row}}', CANARY], ['{{input.row.secret}}', CANARY], ['{{payload.row.secret}}', CANARY]])('%s is refused at publish (422)', async (title, why) => {
      const r = await (await unbound(`Row ${title}`))();
      expect(r.status).toBe(422);
      expect(JSON.stringify(r.body)).toMatch(why);
    });
    test('{{run.context.row.code}} publishes', async () => {
      expect([200, 201]).toContain((await (await unbound('Row {{run.context.row.code}}'))()).status);
    });
  });

  test('a template over an unlocked column publishes (201 or 200), and the member inbox then holds no hidden value', async () => {
    const d = await draft('Row {{row.code}} is in review');
    const pub = await d.publish();
    expect([200, 201]).toContain(pub.status);
    const run = await as('alice').post(`/v1/workflows/${d.workflowId}/runs`).send({ input: {}, createRow: { code: 'NT-1', secret: SECRET } });
    expect(run.status).toBe(201);
    expect((await as('alice').post(`/v1/runs/${(run.body as { id: string }).id}/transitions/submit`).send({ input: {} })).status).toBe(200);
    for (const q of ['wb_events', 'wb_jobs', 'wb_events', 'wb_jobs'] as const) await drainQueue(q, { maxRounds: 100 });
    const inbox = await as('carol').get(`/v1/workspaces/${ws}/notifications`);
    expect(inbox.status).toBe(200);
    expect(JSON.stringify(inbox.body)).toContain('NT-1');
    expect(JSON.stringify(inbox.body)).not.toContain(SECRET);
    expect(await adminSql(`select 1 from public.notifications where workspace_id = $1 and (title like $2 or body like $2)`, [ws, `%${SECRET}%`])).toHaveLength(0);
  });
});

// a calculated column over a column some state hides carries its value: an unbound row-triggered workflow's template over `c1` is refused through `triggerHidden` (lockOmitSet), like `secret` itself
describe('[security] [access] publish refuses a notify template over a calculated column that reads a state-hidden one (unbound workflow)', () => {
  jest.setTimeout(300_000);
  let t: TestApp;
  let ws: string;
  let tableId: string;

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
    const created = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key: 'same_val', name: 'same_val', kind: 'expression' });
    const ruleId = (created.body as { rule: { id: string } }).rule.id;
    await as('alice').put(`/v1/workspaces/${ws}/rules/${ruleId}/draft`).send({ inputs: { val: { type: 'number', required: true } }, params: {}, body: { var: 'val' }, output: { type: 'number' }, tests: [{ name: 's', input: { val: 3 }, expect: 3 }] }).expect(200);
    await as('alice').post(`/v1/workspaces/${ws}/rules/${ruleId}/publish`).send({ effectiveFrom: '2020-01-01' }).expect(201);
    const T = await makeTable(ws, 'alice', 'nt_calc', [colReq('number', { key: 'secret' }), colReq('number', { key: 'c1' }), colReq('text', { key: 'code' })]);
    tableId = T.id;
    const col = (k: string): string => T.columns.find((c) => c.key === k)!.id;
    await as('alice').patch(`/v1/columns/${col('c1')}`).send({ calc: { rule: 'same_val', pin: null, inputs: { val: { column: 'secret' } }, asOf: null } }).expect(200);
    // another (bound) workflow whose `review` state hides `secret`
    const wf = await makeWorkflow(ws, 'alice', {
      key: 'nt_calc_locker',
      states: [st('start', 'initial'), st('review', 'normal'), st('done', 'final')],
      transitions: [{ key: 'submit', name: 'Submit', fromStateKey: 'start', toStateKey: 'review' }, { key: 'finish', name: 'Finish', fromStateKey: 'review', toStateKey: 'done' }],
      binding: { tableId, statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'manual' },
    });
    expect((await as('alice').put(`/v1/workflows/${wf.workflowId}/state-locks`).send([{ stateKey: 'review', columnId: col('secret'), level: 'hidden' }])).status).toBe(200);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const publishUnbound = async (key: string, title: string) => {
    const created = await as('alice').post(`/v1/workspaces/${ws}/workflows`).send({ key, name: key });
    expect(created.status).toBeLessThan(300);
    const wf = created.body as { id: string; versions: { id: string; status: string }[] };
    const versionId = (wf.versions.find((v) => v.status === 'draft') ?? wf.versions[0]!).id;
    const graph = (await as('alice').get(`/v1/workflow-versions/${versionId}`)).body as { states: { id: string }[] };
    for (const x of graph.states) expect((await as('alice').delete(`/v1/states/${x.id}`)).status).toBeLessThan(300);
    for (const x of [st('start', 'initial'), st('done', 'final')]) expect((await as('alice').post(`/v1/workflow-versions/${versionId}/states`).send(x)).status).toBeLessThan(300);
    expect((await as('alice').post(`/v1/workflow-versions/${versionId}/transitions`).send({ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' })).status).toBeLessThan(300);
    const em = { emitOn: 'state_enter', stateKey: 'start', target: 'notify', config: { to: { kind: 'members' }, title }, payloadMapping: {}, ...NO_HOOKS };
    expect((await as('alice').post(`/v1/workflow-versions/${versionId}/emitters`).send(em)).status).toBeLessThan(300);
    expect((await as('alice').post(`/v1/workflows/${wf.id}/invokers`).send({ kind: 'row_updated', mode: 'start', tableId, config: {} })).status).toBe(201);
    return as('alice').post(`/v1/workflow-versions/${versionId}/publish`);
  };

  test('{{run.context.row.c1}} (a calculated column over the hidden one) is refused; {{run.context.row.code}} publishes', async () => {
    const bad = await publishUnbound('nt_calc_bad', 'Row {{run.context.row.c1}}');
    expect(bad.status).toBe(422);
    expect(JSON.stringify(bad.body)).toMatch(/'c1'.*hidden by a workflow state/);
    expect([200, 201]).toContain((await publishUnbound('nt_calc_ok', 'Row {{run.context.row.code}}')).status);
  });
});
