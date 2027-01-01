// Part C of the hidden state-lock reads: the record title shown by My tasks and by the run list (recent-runs) follows the row's OWN state.
// Before the lock the approver reads the title; once the lock hides the title column in `submitted` the approver gets none (and no display id)
// for a row in that state, a row in another state keeps its title, and the owner (a manager) always reads it.
import type { Page, RecentRunDTO, TableMeta, TaskDTO } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { insertAccessRows, makeAccessTable } from '../support/access-tables';
import { adminSql } from '../support/db';
import { addRole, dropCreatedWorkspaces, makeRunningRunRaw, makeWorkflowFixture, makeWorkspace, setGrant, setRoleKeys, type WorkflowFixture } from '../support/factories';
import { as } from '../support/http';
import { columnPhysicalOf, relOf } from '../support/physical';
import { SEED, type SeedUser } from '../support/tokens';

const LOCKED = 'LOCKTITLE-9931';
const OTHER = 'OTHERTITLE-9932';

describe('[access] state lock hides the record title in My tasks and the run list', () => {
  let t: TestApp;
  let ws: string;
  let orders: TableMeta;
  let flow: WorkflowFixture;
  const runs: Record<string, string> = {};

  const taskTitle = async (user: SeedUser, runId: string): Promise<string | null | undefined> => {
    const r = await as(user).get(`/v1/workspaces/${ws}/my-tasks`);
    expect(r.status).toBe(200);
    return (r.body as Page<TaskDTO>).items.find((i) => i.run.id === runId)?.row?.title;
  };
  const recentTitle = async (user: SeedUser, runId: string): Promise<string | null | undefined> => {
    const r = await as(user).get(`/v1/workspaces/${ws}/recent-runs`);
    expect(r.status).toBe(200);
    return (r.body as Page<RecentRunDTO>).items.find((i) => i.id === runId)?.recordTitle;
  };

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member', erin: 'member' })).id;
    await addRole(ws, 'approver', []);
    await setRoleKeys(ws, 'erin', ['approver']);
    orders = await makeAccessTable(ws, 'orders', { stage: 'status', name: 'text' });
    await adminSql(`update public.data_tables set title_column_id = $2 where workspace_id = $1 and id = $3`, [ws, orders.columnsByKey.get('name')!.id, orders.table.id]);
    await setGrant(ws, orders.table.id, 'member', ['view']);
    await setGrant(ws, orders.table.id, 'approver', ['view', 'edit']);
    flow = await makeWorkflowFixture(ws, {
      status: 'published',
      states: ['draft', 'submitted', 'approved'],
      transitions: [{ key: 'approve', allowedRoles: ['approver'], from: 'submitted', to: 'approved' }],
      bindTo: { tableId: orders.table.id, statusColumnKey: 'stage' },
    });
    for (const [key, title] of [['locked', LOCKED], ['other', OTHER]] as const) {
      const [rowId] = await insertAccessRows(orders, [{ createdBy: SEED.users.alice, values: { name: title, stage: 'submitted' } }]);
      runs[key] = (await makeRunningRunRaw(ws, flow, { tableId: orders.table.id, rowId, statusColumnId: orders.columnsByKey.get('stage')!.id, stateKey: 'submitted' })).id;
    }
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('before the lock the approver reads both titles', async () => {
    expect(await taskTitle('erin', runs.locked!)).toBe(LOCKED);
    expect(await recentTitle('erin', runs.locked!)).toBe(LOCKED);
  });

  test('after the lock hides the title in `submitted` the approver gets none in either list, the owner still does', async () => {
    const titleId = orders.columnsByKey.get('name')!.id;
    // only the first row is in a hiding state: the second moves to `approved`, where the title is not locked
    const otherRow = (await adminSql<{ row_id: string }>(`select row_id from public.workflow_runs where id = $1`, [runs.other]))[0]!.row_id;
    await adminSql(`update ${await relOf(adminSql, orders.table.id)} set "${await columnPhysicalOf(adminSql, orders.columnsByKey.get('stage')!.id)}" = 'approved' where id = $1`, [otherRow]);
    expect((await as('alice').put(`/v1/workflows/${flow.id}/state-locks`).send([{ stateKey: 'submitted', columnId: titleId, level: 'hidden' }])).status).toBe(200);
    expect(await taskTitle('erin', runs.locked!)).toBeNull();
    expect(await recentTitle('erin', runs.locked!)).toBeNull();
    expect(await recentTitle('erin', runs.other!)).toBe(OTHER);
    expect(await recentTitle('alice', runs.locked!)).toBe(LOCKED);
  });
});
