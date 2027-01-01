// A run started by a `row_updated` invoker (of a workflow with NO table binding) carries the whole trigger row in its context. The row's own state
// hides `secret` from a member, so a member who may read the run must not read it there; the manager does. (Reviewer B2's probe, as a spec.)
import { randomUUID } from 'node:crypto';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, grantPermissionRole, makeTable, makeWorkflow, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { as } from '../support/http';
import { drainQueue } from '../support/jobs';

const OLD = 'RTOLD-1111';
const NEW = 'RTNEW-2222';
const st = (key: string, kind: 'initial' | 'normal' | 'final') => ({ key, name: key, kind });

describe('[security] [access] a row-triggered run does not carry a state-hidden cell to a member', () => {
  jest.setTimeout(300_000);
  let t: TestApp;
  let ws: string;
  let w2: string;
  let w1Id: string;
  let tId: string;

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member', bob: 'member' })).id;
    const T = await makeTable(ws, 'alice', 'rt_rows', [colReq('text', { key: 'code' }), colReq('text', { key: 'secret' })]);
    await adminSql(`update public.data_tables set title_column_id = (select id from public.data_columns where table_id = $1 and key = 'secret') where id = $1`, [T.id]);
    const w1 = await makeWorkflow(ws, 'alice', {
      key: 'rt_w1',
      states: [st('start', 'initial'), st('review', 'normal'), st('done', 'final')],
      transitions: [{ key: 'submit', name: 'Submit', fromStateKey: 'start', toStateKey: 'review' }, { key: 'finish', name: 'Finish', fromStateKey: 'review', toStateKey: 'done' }],
      binding: { tableId: T.id, statusColumn: { key: 'stage', label: 'Stage' }, startPolicy: 'manual' },
    });
    w1Id = w1.workflowId;
    tId = T.id;
    await adminSql(`insert into public.event_types (workspace_id, key, name) values ($1, 'rt_evt', 'Row trigger event') on conflict do nothing`, [ws]);
    // an emitter with the default (empty) payload mapping on the UNBOUND workflow: its event payload is the run context, i.e. the whole trigger row
    w2 = (
      await makeWorkflow(ws, 'alice', {
        key: 'rt_w2',
        states: [st('start', 'initial'), st('done', 'final')],
        transitions: [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }],
        emitters: [{ emitOn: 'state_enter', stateKey: 'start', target: 'event', config: { eventType: 'rt_evt' }, condition: null, payloadMapping: {}, retry: null, onFailure: null, writeBack: null, transform: null, enabled: true }],
      })
    ).workflowId;
    await setGrant(ws, T.id, 'member', ['view', 'create', 'edit']);
    for (const k of ['code', 'secret', 'stage']) await setColumnLevel(ws, T.id, k, 'member', 'edit');
    const secretId = T.columns.find((c) => c.key === 'secret')!.id;
    expect((await as('alice').put(`/v1/workflows/${w1.workflowId}/state-locks`).send([{ stateKey: 'review', columnId: secretId, level: 'hidden' }])).status).toBe(200);
    expect((await as('alice').put(`/v1/workflows/${w2}/access/member`).send({ canStart: true, startCondition: null, canViewRuns: true, canDesign: false, canPublish: false })).status).toBe(200);
    expect((await as('alice').post(`/v1/workflows/${w2}/invokers`).send({ kind: 'row_updated', mode: 'start', tableId: T.id, config: {} })).status).toBe(201);
    const run1 = (await as('alice').post(`/v1/workflows/${w1.workflowId}/runs`).send({ input: {}, createRow: { code: 'r1', secret: OLD } })).body as { id: string };
    const rowId = (await adminSql<{ row_id: string }>(`select row_id from public.workflow_runs where id = $1`, [run1.id]))[0]!.row_id;
    expect((await as('alice').post(`/v1/runs/${run1.id}/transitions/submit`).send({ input: {} })).status).toBe(200);
    const cur = (await as('alice').get(`/v1/tables/${T.id}/rows/${rowId}`)).body.row as { version: number };
    expect((await as('alice').patch(`/v1/tables/${T.id}/rows/${rowId}`).send({ values: { secret: NEW }, expectedVersion: cur.version })).status).toBe(200);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('the member reads no hidden value anywhere in the runs the invoker started; the manager reads it in the context', async () => {
    for (const q of ['wb_events', 'wb_jobs', 'wb_events', 'wb_jobs'] as const) await drainQueue(q, { maxRounds: 100 });
    let runs: { id: string }[] = [];
    for (let i = 0; i < 8 && runs.length === 0; i++) {
      runs = await adminSql<{ id: string }>(`select id from public.workflow_runs where workflow_id = $1`, [w2]);
      if (runs.length === 0) await new Promise((r) => setTimeout(r, 1500));
    }
    expect(runs.length).toBeGreaterThan(0);
    let managerSees = false;
    let managerSeesEvent = false;
    for (const r of runs) {
      const member = await as('carol').get(`/v1/runs/${r.id}`);
      expect(member.status).toBe(200);
      expect(JSON.stringify(member.body)).not.toContain(NEW);
      expect(JSON.stringify(member.body)).not.toContain(OLD);
      const manager = (await as('alice').get(`/v1/runs/${r.id}`)).body as { events: unknown[] };
      managerSees = managerSees || JSON.stringify(manager).includes(NEW);
      managerSeesEvent = managerSeesEvent || JSON.stringify(manager.events).includes(NEW);
    }
    expect(managerSees).toBe(true);
    expect(managerSeesEvent).toBe(true); // the event of the unbound run holds the trigger row: the manager reads it, the member does not (checked above on the whole body)
  });

  // a member can start W2 with any input: a snapshot naming no row (or a table that does not exist) cannot be attributed
  const planted = async (extra: Record<string, unknown>): Promise<string> => {
    const r = await as('carol').post(`/v1/workflows/${w2}/runs`).send({ input: { row: { code: 'PLANTCODE', secret: 'PLANTSECRET-7' }, ...extra } });
    expect(r.status).toBe(201);
    return (r.body as { id: string }).id;
  };

  test('a snapshot naming a table that does not exist: the run stays readable (200) for the manager and the member; the member gets no row, the manager keeps it', async () => {
    const id = await planted({ tableId: randomUUID(), rowId: randomUUID() });
    const member = await as('carol').get(`/v1/runs/${id}`);
    const manager = await as('alice').get(`/v1/runs/${id}`);
    expect([member.status, manager.status]).toEqual([200, 200]);
    expect(JSON.stringify(member.body)).not.toContain('PLANTSECRET-7');
    expect(JSON.stringify(manager.body)).toContain('PLANTSECRET-7');
  });

  test('a row object with no ids: the manager keeps it, the member does not get it, and the cancel response follows the same rule', async () => {
    const id = await planted({});
    expect(JSON.stringify((await as('alice').get(`/v1/runs/${id}`)).body)).toContain('PLANTSECRET-7');
    expect(JSON.stringify((await as('carol').get(`/v1/runs/${id}`)).body)).not.toContain('PLANTSECRET-7');
    const cancelled = await as('carol').post(`/v1/runs/${id}/cancel`).send({});
    expect(cancelled.status).toBe(200);
    expect(JSON.stringify(cancelled.body)).not.toContain('PLANTSECRET-7');
  });
  test('a row object with no ids on a run of a table-bound workflow: a holder of the table manage grant keeps it like an admin, a plain member does not', async () => {
    await grantPermissionRole(ws, 'bob', 'rt_mgr', []);
    await setGrant(ws, tId, 'rt_mgr', ['view', 'manage']);
    expect((await as('alice').put(`/v1/workflows/${w1Id}/access/member`).send({ canStart: true, startCondition: null, canViewRuns: true, canDesign: false, canPublish: false })).status).toBe(200);
    const r = await as('alice').post(`/v1/workflows/${w1Id}/runs`).send({ input: { row: { code: 'PLANTCODE', secret: 'PLANTSECRET-9' } }, createRow: { code: 'p9' } });
    expect(r.status).toBe(201);
    const id = (r.body as { id: string }).id;
    const bob = await as('bob').get(`/v1/runs/${id}`);
    const carol = await as('carol').get(`/v1/runs/${id}`);
    expect([bob.status, carol.status]).toEqual([200, 200]); // a 404 would pass the not-toContain below vacuously
    expect(JSON.stringify(bob.body)).toContain('PLANTSECRET-9');
    expect(JSON.stringify(carol.body)).not.toContain('PLANTSECRET-9');
  });
  test('a row object with no ids on a workflow that also watches ANOTHER table: a manager of only the bound table no longer keeps it (the row could be the other table\'s); a manager of both does', async () => {
    const T2 = await makeTable(ws, 'alice', 'rt_rows2', [colReq('text', { key: 'code' })]);
    expect((await as('alice').post(`/v1/workflows/${w1Id}/invokers`).send({ kind: 'row_created', mode: 'start', tableId: T2.id, config: {} })).status).toBe(201);
    const r = await as('alice').post(`/v1/workflows/${w1Id}/runs`).send({ input: { row: { code: 'PLANTCODE', secret: 'PLANTSECRET-11' } }, createRow: { code: 'p11' } });
    expect(r.status).toBe(201);
    const id = (r.body as { id: string }).id;
    const bob = await as('bob').get(`/v1/runs/${id}`);
    expect(bob.status).toBe(200);
    expect(JSON.stringify(bob.body)).not.toContain('PLANTSECRET-11');
    await setGrant(ws, T2.id, 'rt_mgr', ['view', 'manage']);
    expect(JSON.stringify((await as('bob').get(`/v1/runs/${id}`)).body)).toContain('PLANTSECRET-11');
    expect(JSON.stringify((await as('alice').get(`/v1/runs/${id}`)).body)).toContain('PLANTSECRET-11');
  });
});
