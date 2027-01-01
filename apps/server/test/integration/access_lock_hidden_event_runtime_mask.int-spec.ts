// ACCESS-LOCK-HIDDEN-EVENT-RUNTIME-MASK: an event invoker (plain, no fan-out) saved by a designer WITHOUT manage while a column was readable keeps copying the emitting row's cell
// (`payload.row.<col>`, or the whole payload for an empty mapping) into the runs it starts after a state lock hides that column. The save-time check (event-row-leaks) cannot see a
// lock added LATER, so the run time must drop what is hidden now. An invoker saved by a manager keeps copying (design decision of wb#934).
//
// Tables: `em_rows` (code, secret, ref). `em_w1` is bound to it, with an event emitter on entering `review` (event type `em.done`, EMPTY payloadMapping: the payload holds the whole row).
// `em_w2` is the workflow the invokers start; carol (plain member, design right on em_w2) saves two invokers (one maps cells, one maps the whole ROW; an EMPTY mapping is already refused at save), alice (manager) one. The lock is added AFTER all three are saved.
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { createTestApp, type TestApp } from '../support/app';
import { as } from '../support/http';
import { adminSql } from '../support/db';
import { drainQueue } from '../support/jobs';

const st = (key: string, kind: 'initial' | 'normal' | 'final') => ({ key, name: key, kind });
const CODEV = 'EMCODE-7101';
const SECRETV = 'EMSECRET-7102';
const REFV = 'EMREF-7103';

describe('[security] [access] an event invoker saved without manage drops a column a state hides NOW, even if it was readable when saved', () => {
  jest.setTimeout(300_000);
  let t: TestApp;
  let ws: string;
  let tableId: string;
  let w1: string;
  let w2: string;
  let idOf: (k: string) => string;

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
    const T = await makeTable(ws, 'alice', 'em_rows', [colReq('text', { key: 'code' }), colReq('text', { key: 'secret' }), colReq('text', { key: 'ref' })]);
    tableId = T.id;
    idOf = (k: string) => T.columns.find((c) => c.key === k)!.id;
    expect((await as('alice').post(`/v1/workspaces/${ws}/event-types`).send({ key: 'em.done', name: 'em done', payloadSchema: null })).status).toBe(201);
    w1 = (
      await makeWorkflow(ws, 'alice', {
        key: 'em_w1',
        states: [st('start', 'initial'), st('review', 'normal'), st('done', 'final')],
        transitions: [{ key: 'submit', name: 'Submit', fromStateKey: 'start', toStateKey: 'review' }, { key: 'finish', name: 'Finish', fromStateKey: 'review', toStateKey: 'done' }],
        binding: { tableId, statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'manual' },
        emitters: [{ emitOn: 'state_enter', stateKey: 'review', target: 'event', config: { eventType: 'em.done' }, condition: null, payloadMapping: {}, retry: null, onFailure: null, writeBack: null, transform: null, enabled: true }] as never,
      })
    ).workflowId;
    w2 = (await makeWorkflow(ws, 'alice', { key: 'em_w2', states: [st('start', 'initial'), st('done', 'final')], transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }] })).workflowId;
    await setGrant(ws, tableId, 'member', ['view', 'edit']);
    for (const k of ['code', 'secret', 'ref']) await setColumnLevel(ws, tableId, k, 'member', 'edit');
    expect((await as('alice').put(`/v1/workflows/${w2}/access/member`).send({ canStart: true, startCondition: null, canViewRuns: true, canDesign: true, canPublish: false })).status).toBe(200);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const eventInvoker = (user: 'alice' | 'carol', inputMapping: Record<string, unknown>) =>
    as(user).post(`/v1/workflows/${w2}/invokers`).send({ kind: 'event', mode: 'start', config: { eventType: 'em.done' }, inputMapping });
  const runsWith = async (needle: string) => Number((await adminSql<{ n: string }>(`select count(*) n from public.workflow_runs where workflow_id = $1 and context::text like $2`, [w2, `%${needle}%`]))[0]!.n);
  const runs = async () => Number((await adminSql<{ n: string }>(`select count(*) n from public.workflow_runs where workflow_id = $1`, [w2]))[0]!.n);

  test('order case: saved while readable, locked later: carol\'s mapped and whole-row invokers no longer copy the hidden cells; alice\'s (manager) still does; readable cells still flow', async () => {
    // saved while NOTHING is hidden: all three saves are accepted
    expect((await eventInvoker('carol', { c: '$.payload.row.code', r: '$.payload.row.ref' })).status).toBe(201);
    expect((await eventInvoker('carol', { x: '$.payload.row' })).status).toBe(201); // the whole ROW
    expect((await eventInvoker('carol', {})).status).toBe(422); // an empty mapping (the whole payload) is refused at save already
    expect((await eventInvoker('alice', { s: '$.payload.row.secret' })).status).toBe(201);

    // the lock comes AFTER the saves: `code` and `secret` are hidden from members in `review`
    expect((await as('alice').put(`/v1/workflows/${w1}/state-locks`).send([{ stateKey: 'review', columnId: idOf('code'), level: 'hidden' }, { stateKey: 'review', columnId: idOf('secret'), level: 'hidden' }])).status).toBe(200);

    const run = await as('alice').post(`/v1/workflows/${w1}/runs`).send({ input: {}, createRow: { code: CODEV, secret: SECRETV, ref: REFV } });
    expect(run.status).toBe(201);
    expect((await as('alice').post(`/v1/runs/${(run.body as { id: string }).id}/transitions/submit`).send({ input: {} })).status).toBe(200);
    await drainQueue('wb_jobs', { maxRounds: 100 });

    // POSITIVE CONTROLS: the event reached the invokers (three runs of em_w2) and the readable cell travelled in carol's two (so a missing value below is the mask, not a dead pipeline)
    expect(await runs()).toBe(3);
    expect(await runsWith(REFV)).toBe(2);
    // alice's invoker (manager, server-owned mark) still copies the hidden `secret`: exactly one run holds it
    expect(await runsWith(SECRETV)).toBe(1);
    // carol's invokers: the cell of `code` they mapped / carried is gone (RED before the fix: it is in both)
    expect(await runsWith(CODEV)).toBe(0);
  });
});
