// SP-CB-03 (#364) end to end: `row.created_by` and `run.startedBy` in access conditions, through the real HTTP start and transition fire
// (the unit-level cases call AccessService directly). Fictional data only.
import type { RunDTO } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { addRole, colReq, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkspace, setGrant, setRoleKeys } from '../support/factories';
import { as } from '../support/http';
import { dataSchemaOf } from '../support/physical';

const st = (key: string, kind: 'initial' | 'normal' | 'final') => ({ key, name: key, kind });
const notNull = (path: string) => ({ '!=': [{ var: path }, null] });
const notActor = (path: string) => ({ '!=': [{ var: path }, { var: 'actor.id' }] });

describe('[workflows] creator and starter in access conditions (SP-CB-03, end to end)', () => {
  let t: TestApp;
  let ws: string;
  let tableId: string;
  let statusCol: string;
  let workflowId: string;
  let approveId: string;

  const addRow = async (user: 'alice' | 'dave' | 'erin', title: string): Promise<string> => {
    const r = await as(user).post(`/v1/tables/${tableId}/rows`).send({ values: { title } });
    expect(r.status).toBe(201);
    return (r.body as { id: string }).id;
  };
  const start = (user: 'alice' | 'dave' | 'erin', rowId: string) => as(user).post(`/v1/tables/${tableId}/rows/${rowId}/runs/${statusCol}`).send({ input: {} });
  const approve = (user: 'alice' | 'dave' | 'erin', runId: string) => as(user).post(`/v1/runs/${runId}/transitions/approve`).send({ input: {} });
  const stateOf = async (runId: string): Promise<string> => (await adminSql<{ key: string }>(`select s.key from workflow_runs r join states s on s.id = r.current_state_id where r.id = $1`, [runId]))[0].key;
  const setStartCondition = (role: string, startCondition: unknown) =>
    as('alice').put(`/v1/workflows/${workflowId}/access/${role}`).send({ canStart: true, startCondition, canViewRuns: true, canDesign: false, canPublish: false });
  /** Replaces the approve transition's access through a new draft and publishes it. */
  const setApproveCondition = async (condition: unknown): Promise<void> => {
    const draft = await as('alice').post(`/v1/workflows/${workflowId}/draft`);
    expect(draft.status).toBe(200);
    const dv = (draft.body as { id: string }).id;
    const graph = (await as('alice').get(`/v1/workflow-versions/${dv}`)).body as { transitions: { id: string; key: string }[] };
    approveId = graph.transitions.find((x) => x.key === 'approve')!.id;
    const put = await as('alice').put(`/v1/transitions/${approveId}/access`).send({ allowedRoles: ['approver'], condition, requireAssignee: false, fourEyes: null, escalateAfterHours: null, escalationRoles: [] });
    expect(put.status).toBe(200);
    expect((await as('alice').post(`/v1/workflow-versions/${dv}/publish`)).status).toBeLessThan(300);
  };

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { dave: 'member', erin: 'member' })).id;
    await addRole(ws, 'clerk', []);
    await addRole(ws, 'approver', []);
    await setRoleKeys(ws, 'dave', ['clerk']);
    await setRoleKeys(ws, 'erin', ['approver', 'clerk']);
    tableId = (await makeTable(ws, 'alice', 'tickets', [colReq('text', { key: 'title' })])).id;
    await setGrant(ws, tableId, 'member', ['view', 'create', 'edit'], {});
    await makeWorkflow(ws, 'alice', {
      key: 'ticket_wf',
      states: [st('open', 'initial'), st('done', 'final')],
      transitions: [{ key: 'approve', name: 'Approve', fromStateKey: 'open', toStateKey: 'done' }],
      binding: { tableId, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    workflowId = (await adminSql<{ id: string }>(`select id from public.workflows where workspace_id = $1 and key = 'ticket_wf'`, [ws]))[0].id;
    statusCol = ((await as('alice').get(`/v1/tables/${tableId}`)).body as { columns: { id: string; key: string }[] }).columns.find((c) => c.key === 'stage')!.id;
  }, 120_000);
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('a start condition on row.created_by: the creator cannot start, another member can', async () => {
    expect((await setStartCondition('clerk', { and: [notNull('row.created_by'), notActor('row.created_by')] })).status).toBe(200);
    const mine = await addRow('dave', 'mine');
    const theirs = await addRow('alice', 'theirs');
    const refused = await start('dave', mine);
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe('cannot_start');
    expect(await adminSql(`select 1 from workflow_runs where row_id = $1`, [mine])).toHaveLength(0);
    const ok = await start('dave', theirs);
    expect(ok.status).toBe(201);
    expect((ok.body as RunDTO).id).toEqual(expect.any(String));
    expect((await setStartCondition('clerk', null)).status).toBe(200);
  });

  test('transition conditions on row.created_by and run.startedBy: the creator and the starter are refused, a third approver passes, nothing moves on a refusal', async () => {
    const cond = { and: [notNull('row.created_by'), notActor('row.created_by'), notNull('run.startedBy'), notActor('run.startedBy')] };
    await setApproveCondition(cond);
    expect((await setStartCondition('clerk', null)).status).toBe(200);
    expect((await setStartCondition('approver', null)).status).toBe(200);

    // erin created the row, dave started the run: erin is refused as the creator
    const byErin = await addRow('erin', 'by erin');
    const r1 = await start('dave', byErin);
    expect(r1.status).toBe(201);
    const run1 = (r1.body as RunDTO).id;
    const refusedCreator = await approve('erin', run1);
    expect(refusedCreator.status).toBeGreaterThanOrEqual(400);
    expect(refusedCreator.status).toBeLessThan(500);
    expect(await stateOf(run1)).toBe('open');

    // alice created the row, erin started the run: erin is refused as the starter
    const byAlice = await addRow('alice', 'by alice');
    const r2 = await start('erin', byAlice);
    expect(r2.status).toBe(201);
    const run2 = (r2.body as RunDTO).id;
    const refusedStarter = await approve('erin', run2);
    expect(refusedStarter.status).toBe(refusedCreator.status);
    expect(refusedStarter.body.code).toBe(refusedCreator.body.code);
    expect(await stateOf(run2)).toBe('open');

    // alice created the row, dave started the run: erin is neither, and passes
    const byAlice2 = await addRow('alice', 'by alice again');
    const r3 = await start('dave', byAlice2);
    const run3 = (r3.body as RunDTO).id;
    const ok = await approve('erin', run3);
    expect(ok.status).toBe(200);
    expect(await stateOf(run3)).toBe('done');
  });

  test('a row with an unknown creator is refused under the explicit null guard', async () => {
    const orphan = await addRow('alice', 'orphan');
    const [phys] = await adminSql<{ physical_name: string }>(`select physical_name from public.data_tables where id = $1`, [tableId]);
    await adminSql(`update ${dataSchemaOf(ws)}."${phys.physical_name}" set created_by = null where id = $1`, [orphan]);
    const r = await start('dave', orphan);
    expect(r.status).toBe(201);
    const refused = await approve('erin', (r.body as RunDTO).id);
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.status).toBeLessThan(500);
  });
});
