// wb#1016: `GET /v1/workspaces/:ws/my-tasks/count` counts a task exactly when `my-tasks` lists it. The count uses the list's own scan and
// `accept` path (no second copy of the access rule), so the differential below is the contract: for every reader, `total` and `byTable`
// equal what paging `my-tasks` (limit 200) to the end counts. Then the two caps: the task cap and the candidate budget.
//
// Fixture: two bound tables (`orders`, `claims`), one table whose only transition is optional (never a task), standalone runs, and a pile of
// 205 runs bound to a table only the `approver` role may act on (so erin has more than one page of tasks).
//   alice  owner                     sees everything
//   erin   approver                  edits every row; holds the 205-run workflow
//   bob    `scoped`                  edits only rows named 'ok'
//   carol  `viewer`                  view only: no task
//   dave   a member with no role     no task
import type { Page, TableMeta, TaskCountDTO, TaskDTO } from '@wb/types';
import { countLimits } from '../../src/modules/engine/pipeline/tasks.service';
import { createTestApp, type TestApp } from '../support/app';
import { insertAccessRows, makeAccessTable } from '../support/access-tables';
import { adminClient } from '../support/db';
import { addRole, dropCreatedWorkspaces, makeRunningRunRaw, makeWorkflowFixture, makeWorkspace, setGrant, setRoleKeys, type WorkflowFixture } from '../support/factories';
import { as } from '../support/http';
import { SEED, type SeedUser } from '../support/tokens';

const READERS: SeedUser[] = ['alice', 'erin', 'bob', 'carol', 'dave'];
const BULK = 205;

describe('[engine] my-tasks/count equals what paging my-tasks counts', () => {
  let t: TestApp;
  let ws: string;
  let orders: TableMeta;
  let claims: TableMeta;
  let soloTable: TableMeta;
  let wfOrders: WorkflowFixture;
  let wfClaims: WorkflowFixture;
  let wfSolo: WorkflowFixture;

  const count = async (user: SeedUser): Promise<TaskCountDTO> => {
    const r = await as(user).get(`/v1/workspaces/${ws}/my-tasks/count`);
    expect(r.status).toBe(200);
    return r.body as TaskCountDTO;
  };
  /** What the list says: page `my-tasks` to the end at limit 200 and count (the shell's own arithmetic). */
  const paged = async (user: SeedUser): Promise<{ total: number; byTable: Record<string, number>; pages: number }> => {
    const byTable: Record<string, number> = {};
    let total = 0;
    let pages = 0;
    let before: string | null = null;
    do {
      const r = await as(user).get(`/v1/workspaces/${ws}/my-tasks`).query({ limit: 200, ...(before ? { before } : {}) });
      expect(r.status).toBe(200);
      const p = r.body as Page<TaskDTO>;
      for (const i of p.items) {
        total++;
        if (i.run.tableId) byTable[i.run.tableId] = (byTable[i.run.tableId] ?? 0) + 1;
      }
      before = p.nextCursor;
      pages++;
    } while (before && pages < 50);
    return { total, byTable, pages };
  };
  const boundRun = async (table: TableMeta, wf: WorkflowFixture, name: string): Promise<void> => {
    const [rowId] = await insertAccessRows(table, [{ createdBy: SEED.users.alice, values: { name, stage: 'active' } }]);
    await makeRunningRunRaw(ws, wf, { tableId: table.table.id, rowId, statusColumnId: table.columnsByKey.get('stage')!.id, stateKey: 'active' });
  };
  const setOptional = async (versionId: string, key: string): Promise<void> => {
    const c = await adminClient();
    try {
      await c.query('begin');
      await c.query('set local session_replication_role = replica'); // the published graph is locked; the flag is set after the fact
      await c.query(`update public.transitions set optional = true where version_id = $1 and key = $2`, [versionId, key]);
      await c.query('commit');
    } catch (err) {
      await c.query('rollback');
      throw err;
    } finally {
      c.release();
    }
  };

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { erin: 'member', bob: 'member', carol: 'member', dave: 'member' })).id;
    for (const r of ['approver', 'scoped', 'viewer']) await addRole(ws, r, []);
    await setRoleKeys(ws, 'erin', ['approver']);
    await setRoleKeys(ws, 'bob', ['scoped']);
    await setRoleKeys(ws, 'carol', ['viewer']);
    orders = await makeAccessTable(ws, 'orders', { stage: 'status', name: 'text' });
    claims = await makeAccessTable(ws, 'claims', { stage: 'status', name: 'text' });
    soloTable = await makeAccessTable(ws, 'solo', { stage: 'status', name: 'text' });
    for (const tb of [orders, claims, soloTable]) {
      await setGrant(ws, tb.table.id, 'approver', ['view', 'edit'], {});
      await setGrant(ws, tb.table.id, 'scoped', ['view', 'edit'], { edit: { '==': [{ var: 'row.name' }, 'ok'] } });
      await setGrant(ws, tb.table.id, 'viewer', ['view'], {});
    }
    const roles = ['approver', 'scoped', 'viewer'];
    wfOrders = await makeWorkflowFixture(ws, { status: 'published', states: ['draft', 'active', 'done'], transitions: [{ key: 'go', allowedRoles: roles, from: 'active', to: 'done' }], bindTo: { tableId: orders.table.id, statusColumnKey: 'stage' } });
    wfClaims = await makeWorkflowFixture(ws, { status: 'published', states: ['draft', 'active', 'done'], transitions: [{ key: 'go', allowedRoles: roles, from: 'active', to: 'done', condition: { '==': [{ var: 'row.name' }, 'ok'] } }], bindTo: { tableId: claims.table.id, statusColumnKey: 'stage' } });
    wfSolo = await makeWorkflowFixture(ws, { status: 'published', states: ['draft', 'active'], transitions: [{ key: 'reopen', allowedRoles: roles, from: 'active', to: 'draft' }], bindTo: { tableId: soloTable.table.id, statusColumnKey: 'stage' } });
    await setOptional(wfSolo.versionId, 'reopen'); // an optional transition never makes a task (wb#995)
    for (let i = 0; i < 8; i++) await boundRun(orders, wfOrders, i % 2 === 0 ? 'ok' : 'no');
    for (let i = 0; i < 6; i++) await boundRun(claims, wfClaims, i % 3 === 0 ? 'no' : 'ok'); // the condition hides the 'no' ones from non-owners
    for (let i = 0; i < 3; i++) await boundRun(soloTable, wfSolo, 'ok');
    const plain = await makeWorkflowFixture(ws, { status: 'published', states: ['open', 'closed'], transitions: [{ key: 'close', allowedRoles: roles }] });
    for (let i = 0; i < 4; i++) await makeRunningRunRaw(ws, plain, { stateKey: 'open' });
    // 205 runs bound to a table erin can view (a standalone run is readable only with can_view_runs, so it would not be her task): more than one page for her.
    const bulkTable = await makeAccessTable(ws, 'bulk', { stage: 'status', name: 'text' });
    await setGrant(ws, bulkTable.table.id, 'approver', ['view', 'edit'], {});
    const bulk = await makeWorkflowFixture(ws, { status: 'published', states: ['draft', 'active', 'done'], transitions: [{ key: 'go', allowedRoles: ['approver'], from: 'active', to: 'done' }], bindTo: { tableId: bulkTable.table.id, statusColumnKey: 'stage' } });
    const bulkRows = await insertAccessRows(bulkTable, Array.from({ length: BULK }, () => ({ createdBy: SEED.users.alice, values: { name: 'bulk', stage: 'active' } })));
    for (const rowId of bulkRows) await makeRunningRunRaw(ws, bulk, { tableId: bulkTable.table.id, rowId, statusColumnId: bulkTable.columnsByKey.get('stage')!.id, stateKey: 'active' }); // one by one: each run_no is max+1
  }, 240_000);

  afterEach(() => {
    countLimits.maxTasks = 1000;
    countLimits.maxCandidates = 2000;
    countLimits.batch = 250;
    countLimits.maxMs = 8000;
  });

  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test.each(READERS)('%s: total and byTable equal paging my-tasks to the end', async (user) => {
    const [c, p] = await Promise.all([count(user), paged(user)]);
    expect({ total: c.total, byTable: c.byTable, capped: c.capped }).toEqual({ total: p.total, byTable: p.byTable, capped: false });
  });

  test('the fixture exercises the differential: a reader with several pages, a scoped reader, readers with none, an optional-only table', async () => {
    const [erin, bob, carol, dave] = await Promise.all([paged('erin'), paged('bob'), paged('carol'), paged('dave')]);
    expect(erin.pages).toBeGreaterThan(1); // more than 200 tasks
    expect(bob.total).toBeGreaterThan(0);
    expect(bob.total).toBeLessThan(erin.total); // scoped: only the rows he may edit
    expect(carol.total).toBe(0);
    expect(dave.total).toBe(0);
    expect(erin.byTable[soloTable.table.id]).toBeUndefined(); // optional-only: not a task, so not counted
  });

  test('a reader with no tasks gets zeros, not an error', async () => {
    expect(await count('dave')).toEqual({ total: 0, byTable: {}, capped: false });
    expect(await count('carol')).toEqual({ total: 0, byTable: {}, capped: false });
  });

  test('the task cap: more tasks than the cap gives capped true and total equal to the cap, with byTable adding up to it', async () => {
    countLimits.maxTasks = 20;
    const c = await count('erin');
    expect(c.capped).toBe(true);
    expect(c.total).toBe(20);
    expect(Object.values(c.byTable).reduce((a, b) => a + b, 0)).toBe(20); // every task of erin is on a table
  });

  test('one task under the cap is not capped; exactly the cap reads capped ("1,000 or more")', async () => {
    const bob = await paged('bob');
    countLimits.maxTasks = bob.total + 1;
    expect(await count('bob')).toEqual({ total: bob.total, byTable: bob.byTable, capped: false });
    countLimits.maxTasks = bob.total;
    expect(await count('bob')).toEqual({ total: bob.total, byTable: bob.byTable, capped: true });
  });

  test('the time budget: a slow count stops after the batch that used it up and says capped', async () => {
    countLimits.batch = 50;
    countLimits.maxMs = 0;
    const c = await count('erin');
    expect(c.capped).toBe(true);
    expect(c.total).toBeGreaterThan(0); // the first batch is always counted
    expect(c.total).toBeLessThanOrEqual(50);
  });

  test('the candidate budget: a reader with many candidates and few tasks stops at the budget and says capped', async () => {
    const bob = await paged('bob');
    countLimits.maxCandidates = 5; // bob is a candidate for far more runs than 5, and holds only some of them as tasks
    const c = await count('bob');
    expect(c.capped).toBe(true);
    expect(c.total).toBeLessThan(bob.total);
    expect(c.total).toBeLessThan(countLimits.maxTasks);
  });

  test('counts only: the answer holds no titles or values', async () => {
    const r = await as('erin').get(`/v1/workspaces/${ws}/my-tasks/count`);
    expect(Object.keys(r.body as object).sort()).toEqual(['byTable', 'capped', 'total']);
  });
});
