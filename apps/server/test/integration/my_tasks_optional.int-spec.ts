// wb#995: an optional transition (e.g. "Reopen to change" on an Active record) is offered everywhere but does not make the
// record a task. A run is a task only when at least one of its available transitions is NOT optional; a task still lists all.
// Fixture: two tables, each bound to a published workflow with an `active` state. `reopen` is optional and held by approvers.
//   solo:  active -reopen[optional]-> draft                                   (only an optional transition)
//   mixed: active -reopen[optional]-> draft, active -retire[ordinary]-> gone   (one of each)
// erin is an approver (edit scope: all rows). `my-tasks` feeds the counts, the per-table badge, "Waiting on me" and the grid's
// waiting lookup, so the list is what is asserted.
import type { AvailableTransitionDTO, Page, TableMeta, TaskDTO } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { insertAccessRows, makeAccessTable } from '../support/access-tables';
import { adminClient } from '../support/db';
import { addRole, dropCreatedWorkspaces, makeRunningRunRaw, makeWorkflowFixture, makeWorkspace, setGrant, setRoleKeys, type WorkflowFixture } from '../support/factories';
import { as } from '../support/http';
import { SEED, type SeedUser } from '../support/tokens';

describe('[engine] optional transitions do not make a task', () => {
  let t: TestApp;
  let ws: string;
  let soloTable: TableMeta;
  let mixedTable: TableMeta;
  let solo: WorkflowFixture;
  let mixed: WorkflowFixture;
  let condTable: TableMeta;
  let cond: WorkflowFixture;
  const runs: Record<string, string> = {};

  const tasks = async (user: SeedUser, query: Record<string, unknown> = {}): Promise<Page<TaskDTO>> => {
    const r = await as(user).get(`/v1/workspaces/${ws}/my-tasks`).query(query);
    expect(r.status).toBe(200);
    return r.body as Page<TaskDTO>;
  };
  const taskRunIds = (p: Page<TaskDTO>): string[] => p.items.map((i) => i.run.id);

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

  const boundRun = async (table: TableMeta, wf: WorkflowFixture, name: string): Promise<string> => {
    const [rowId] = await insertAccessRows(table, [{ createdBy: SEED.users.alice, values: { name, stage: 'active' } }]);
    return (await makeRunningRunRaw(ws, wf, { tableId: table.table.id, rowId, statusColumnId: table.columnsByKey.get('stage')!.id, stateKey: 'active' })).id;
  };

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { erin: 'member', dave: 'member' })).id;
    await addRole(ws, 'approver', []);
    await setRoleKeys(ws, 'erin', ['approver']);

    soloTable = await makeAccessTable(ws, 'solo_items', { stage: 'status', name: 'text' });
    mixedTable = await makeAccessTable(ws, 'mixed_items', { stage: 'status', name: 'text' });
    for (const tb of [soloTable, mixedTable]) await setGrant(ws, tb.table.id, 'approver', ['view', 'edit'], {});

    solo = await makeWorkflowFixture(ws, {
      status: 'published',
      states: ['draft', 'active'],
      transitions: [{ key: 'reopen', allowedRoles: ['approver'], from: 'active', to: 'draft' }],
      bindTo: { tableId: soloTable.table.id, statusColumnKey: 'stage' },
    });
    mixed = await makeWorkflowFixture(ws, {
      status: 'published',
      states: ['draft', 'active', 'gone'],
      transitions: [
        { key: 'reopen', allowedRoles: ['approver'], from: 'active', to: 'draft' },
        { key: 'retire', allowedRoles: ['approver'], from: 'active', to: 'gone' },
      ],
      bindTo: { tableId: mixedTable.table.id, statusColumnKey: 'stage' },
    });
    // an ordinary `retire` that passes the SQL prefilter (right role, right state) but is not available to erin: its condition is false
    condTable = await makeAccessTable(ws, 'cond_items', { stage: 'status', name: 'text' });
    await setGrant(ws, condTable.table.id, 'approver', ['view', 'edit'], {});
    cond = await makeWorkflowFixture(ws, {
      status: 'published',
      states: ['draft', 'active', 'gone'],
      transitions: [
        { key: 'reopen', allowedRoles: ['approver'], from: 'active', to: 'draft' },
        { key: 'retire', allowedRoles: ['approver'], from: 'active', to: 'gone', condition: { '==': [1, 2] } },
      ],
      bindTo: { tableId: condTable.table.id, statusColumnKey: 'stage' },
    });
    await setOptional(solo.versionId, 'reopen');
    await setOptional(mixed.versionId, 'reopen');
    await setOptional(cond.versionId, 'reopen');

    runs.solo = await boundRun(soloTable, solo, 'Solo 1');
    runs.mixed = await boundRun(mixedTable, mixed, 'Mixed 1');
    runs.cond = await boundRun(condTable, cond, 'Cond 1');
  }, 90_000);

  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('a run whose only available transition is optional is not a task', async () => {
    expect(taskRunIds(await tasks('erin'))).not.toContain(runs.solo);
    expect(taskRunIds(await tasks('erin', { table: soloTable.table.id }))).toEqual([]);
    expect(taskRunIds(await tasks('erin', { workflow: solo.id }))).toEqual([]);
  });

  test('a run with one optional and one ordinary transition is a task and lists both', async () => {
    const p = await tasks('erin');
    expect(taskRunIds(p)).toContain(runs.mixed);
    const item = p.items.find((i) => i.run.id === runs.mixed)!;
    expect(item.transitions.map((x) => x.key).sort()).toEqual(['reopen', 'retire']);
    expect(Object.fromEntries(item.transitions.map((x) => [x.key, x.optional]))).toEqual({ reopen: true, retire: false });
    expect(taskRunIds(await tasks('erin', { table: mixedTable.table.id }))).toEqual([runs.mixed]);
  });

  test('an ordinary transition that is not available to the reader does not make the run a task (the post-filter, not the prefilter)', async () => {
    const av = (await as('erin').get(`/v1/runs/${runs.cond}/available-transitions`)).body as AvailableTransitionDTO[];
    expect(av.map((x) => x.key)).toEqual(['reopen']); // retire's condition is false: only the optional one is available
    expect(taskRunIds(await tasks('erin', { table: condTable.table.id }))).toEqual([]);
    expect(taskRunIds(await tasks('erin'))).not.toContain(runs.cond);
  });

  test('Recent runs follows the same rule: runs that are only optional for the reader are not listed, a task is', async () => {
    const r = await as('erin').get(`/v1/workspaces/${ws}/recent-runs`).query({ limit: 50 });
    expect(r.status).toBe(200);
    const got = (r.body as Page<{ id: string }>).items.map((i) => i.id);
    expect(got).toContain(runs.mixed);
    expect(got).not.toContain(runs.solo);
    expect(got).not.toContain(runs.cond);
  });

  test('the optional transition is still offered on the run, whether or not the run is a task', async () => {
    for (const id of [runs.solo, runs.mixed]) {
      const r = await as('erin').get(`/v1/runs/${id}/available-transitions`);
      expect(r.status).toBe(200);
      const keys = (r.body as AvailableTransitionDTO[]).map((x) => x.key);
      expect(keys).toContain('reopen');
      expect((r.body as AvailableTransitionDTO[]).find((x) => x.key === 'reopen')?.optional).toBe(true);
    }
  });

  test('a caller who cannot act on any transition sees neither run, and an ordinary transition elsewhere is unaffected', async () => {
    expect(taskRunIds(await tasks('dave'))).toEqual([]);
    // the same flag off again: the solo run turns back into a task
    const c = await adminClient();
    try {
      await c.query('begin');
      await c.query('set local session_replication_role = replica');
      await c.query(`update public.transitions set optional = false where version_id = $1 and key = 'reopen'`, [solo.versionId]);
      await c.query('commit');
    } finally {
      c.release();
    }
    expect(taskRunIds(await tasks('erin', { table: soloTable.table.id }))).toEqual([runs.solo]);
    await setOptional(solo.versionId, 'reopen');
    expect(taskRunIds(await tasks('erin', { table: soloTable.table.id }))).toEqual([]);
  });
});
