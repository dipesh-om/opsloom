// A hidden state lock and the two readers that do not go through a row read: a REPORT (an aggregate over every row, whatever its state)
// and the member's saved table state (a filter / sort on a column a state hides is an oracle). Both must treat a column some state hides
// as hidden for a member, and not for the manager. Fails when the report-access / user-state change of the lock is reverted.
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, grantPermissionRole, makeWorkflow, setGrant } from '../support/factories';
import { as } from '../support/http';
import { grantReport, reportFixture, type ReportFixture } from '../support/report-fixture';

describe('[security] [access] a hidden state lock reaches reports and the saved table state', () => {
  jest.setTimeout(300_000);
  let t: TestApp;
  let fx: ReportFixture;
  let rep: string;
  let workflowId: string;
  let hubId: string;

  beforeAll(async () => {
    t = await createTestApp();
    fx = await reportFixture('alice', { carol: 'member' });
    await grantPermissionRole(fx.ws, 'carol', 'viewer', []);
    await setGrant(fx.ws, fx.tripsId, 'member', ['view']);
    rep = await fx.makeReport('slh_rep');
    await grantReport(fx.ws, rep, 'viewer', ['view']);
    workflowId = (
      await makeWorkflow(fx.ws, 'alice', {
        key: 'slh_rep_wf',
        states: [{ key: 'start', name: 'Start', kind: 'initial' }, { key: 'review', name: 'Review', kind: 'normal' }, { key: 'done', name: 'Done', kind: 'final' }],
        transitions: [{ key: 'go', name: 'Go', fromStateKey: 'start', toStateKey: 'review' }, { key: 'fin', name: 'Fin', fromStateKey: 'review', toStateKey: 'done' }],
        binding: { tableId: fx.tripsId, statusColumn: { key: 'stage', label: 'Stage' } },
      })
    ).workflowId;
    hubId = fx.trips.columnsByKey.get('hub')!.id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const lock = () => adminSql(`insert into public.state_column_locks (workspace_id, workflow_id, state_key, column_id, level) values ($1, $2, 'review', $3, 'hidden')`, [fx.ws, workflowId, hubId]);

  test('before any lock a member reads the report and saves a filter on the column', async () => {
    expect((await as('carol').get(`/v1/reports/${rep}/rows`)).status).toBe(200);
    const put = await as('carol').put(`/v1/tables/${fx.tripsId}/user-state`).send({ filters: [{ column: 'hub', op: 'contains', value: 'H1' }], sort: null, columns: [], groupBy: null, search: null, viewId: null });
    expect(put.status).toBe(200);
  });

  test('once a state hides the column: the report is refused to a member (422 hidden_column, state_lock) and still read by the manager', async () => {
    await lock();
    const r = await as('carol').get(`/v1/reports/${rep}/rows`);
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('hidden_column');
    expect(r.body.details).toMatchObject({ reason: 'state_lock', columns: expect.arrayContaining([expect.stringMatching(/\.hub$/)]) });
    expect((await as('alice').get(`/v1/reports/${rep}/rows`)).status).toBe(200);
  });

  test('the saved table state: a filter on the column is refused to a member, and the stored one is pruned on read; the manager keeps it', async () => {
    const put = await as('carol').put(`/v1/tables/${fx.tripsId}/user-state`).send({ filters: [{ column: 'hub', op: 'contains', value: 'H2' }], sort: null, columns: [], groupBy: null, search: null, viewId: null });
    expect(put.status).toBe(422);
    expect(put.body.code).toBe('hidden_column');
    const got = await as('carol').get(`/v1/tables/${fx.tripsId}/user-state`);
    expect(got.status).toBe(200);
    expect(JSON.stringify(got.body)).not.toContain('"hub"');
    const sorted = await as('carol').put(`/v1/tables/${fx.tripsId}/user-state`).send({ filters: [], sort: { column: 'hub', dir: 'asc' }, columns: [], groupBy: null, search: null, viewId: null });
    expect(sorted.status).toBe(422);
    expect((await as('alice').put(`/v1/tables/${fx.tripsId}/user-state`).send({ filters: [{ column: 'hub', op: 'contains', value: 'H2' }], sort: null, columns: [], groupBy: null, search: null, viewId: null })).status).toBe(200);
    // the manager's stored filter on the column is kept: the member's pruning must not touch the manager's state
    const kept = await as('alice').get(`/v1/tables/${fx.tripsId}/user-state`);
    expect(kept.status).toBe(200);
    expect(JSON.stringify(kept.body)).toContain('"hub"');
  });
});
