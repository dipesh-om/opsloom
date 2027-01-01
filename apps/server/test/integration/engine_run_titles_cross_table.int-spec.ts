// A row id repeated across two tables must not carry one table's title onto the other table's run (recent-runs, runs/sla, My tasks).
import type { Page, RecentRunDTO, SlaRunDTO, TaskDTO, TableMeta } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { insertAccessRows, makeAccessTable } from '../support/access-tables';
import { adminClient, adminSql } from '../support/db';
import { addRole, addRunHistoryEntry, dropCreatedWorkspaces, grantPermissionRole, makeRunningRunRaw, makeWorkflowFixture, makeWorkspace, setGrant, setRoleKeys, type WorkflowFixture } from '../support/factories';
import { as } from '../support/http';
import { SEED, type SeedUser } from '../support/tokens';

describe('[engine] [security] run titles: a row id repeated across two tables keeps each table\'s own title', () => {
  let t: TestApp;
  let ws: string;
  let A: TableMeta;
  let B: TableMeta;
  let U: string;
  let created: { status: number; body: unknown };
  const runs: Record<string, string> = {};

  const setUpdated = async (runId: string, minutesAgo: number) => {
    const c = await adminClient();
    try {
      await c.query('begin');
      await c.query('set local session_replication_role = replica');
      await c.query(`update public.workflow_runs set updated_at = now() - ($2 || ' minutes')::interval where id = $1`, [runId, String(minutesAgo)]);
      await c.query('commit');
    } finally {
      c.release();
    }
  };
  const sla = async (u: SeedUser) => {
    const r = await as(u).get(`/v1/workspaces/${ws}/runs/sla`);
    expect(r.status).toBe(200);
    return (r.body as Page<SlaRunDTO>).items;
  };
  const recent = async (u: SeedUser) => {
    const r = await as(u).get(`/v1/workspaces/${ws}/recent-runs`);
    expect(r.status).toBe(200);
    return (r.body as Page<RecentRunDTO>).items as (RecentRunDTO & { recordTitle?: string | null })[];
  };
  const tasks = async (u: SeedUser) => {
    const r = await as(u).get(`/v1/workspaces/${ws}/my-tasks`);
    expect(r.status).toBe(200);
    return (r.body as Page<TaskDTO>).items;
  };
  const slaTitle = (items: SlaRunDTO[], id: string) => (items.find((i) => i.runId === id) as (SlaRunDTO & { recordTitle?: string | null }) | undefined)?.recordTitle;
  const recTitle = (items: (RecentRunDTO & { recordTitle?: string | null })[], id: string) => items.find((i) => i.id === id)?.recordTitle;

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member', dave: 'member', erin: 'member' })).id;
    A = await makeAccessTable(ws, 'xt_a', { stage: 'status', name: 'text' });
    B = await makeAccessTable(ws, 'xt_b', { stage: 'status', name: 'text' });
    for (const tb of [A, B]) await adminSql(`update public.data_tables set title_column_id = $2 where workspace_id = $1 and id = $3`, [ws, tb.columnsByKey.get('name')!.id, tb.table.id]);
    await addRole(ws, 'aonly', []);
    await addRole(ws, 'both', []);
    await addRole(ws, 'clerk', []);
    await setRoleKeys(ws, 'carol', ['aonly']);
    await setRoleKeys(ws, 'bob', ['both']);
    await setRoleKeys(ws, 'erin', ['both', 'clerk']);
    await setRoleKeys(ws, 'dave', ['aonly']);
    await grantPermissionRole(ws, 'dave', 'mon', ['monitor_runs']);
    await setGrant(ws, A.table.id, 'aonly', ['view', 'create', 'edit'], {});
    await setGrant(ws, A.table.id, 'both', ['view', 'edit'], {});
    await setGrant(ws, B.table.id, 'both', ['view', 'edit'], {});

    const mkFlow = (tb: TableMeta): Promise<WorkflowFixture> =>
      makeWorkflowFixture(ws, { status: 'draft', states: ['draft', 'submitted'], transitions: [{ key: 'submit', allowedRoles: ['clerk'], from: 'draft', to: 'submitted' }], bindTo: { tableId: tb.table.id, statusColumnKey: 'stage' } });
    const flowA = await mkFlow(A);
    const flowB = await mkFlow(B);
    const solo = await makeWorkflowFixture(ws, { status: 'draft', states: ['draft', 'submitted'], transitions: [{ key: 'submit', allowedRoles: ['clerk'], from: 'draft', to: 'submitted' }] });

    [U] = await insertAccessRows(B, [{ createdBy: SEED.users.alice, values: { name: 'B real title', stage: 'draft' } }]);
    // the attacker (view/create on A only) creates a row in A with B's row uuid, through the real API
    const r = await as('carol').post(`/v1/tables/${A.table.id}/rows`).send({ id: U, values: { name: 'carol text' } });
    created = { status: r.status, body: r.body };

    const timerOf = new Map<string, string>();
    for (const wf of [flowA, flowB, solo]) {
      const [st] = await adminSql<{ id: string }>(`insert into state_timers (workspace_id, version_id, state_id, key, after_minutes, action) values ($1, $2, $3, 't1', 60, 'notify') returning id`, [ws, wf.versionId, wf.states.draft]);
      timerOf.set(wf.versionId, st.id);
      const c = await adminClient();
      try {
        await c.query('begin');
        await c.query('set local session_replication_role = replica');
        await c.query(`update public.workflow_versions set status = 'published', published_at = now() where id = $1`, [wf.versionId]);
        await c.query('commit');
      } finally {
        c.release();
      }
      await adminSql(`update public.workflows set published_version_id = $2 where id = $1`, [wf.id, wf.versionId]);
    }
    const timer = async (wf: WorkflowFixture, runId: string, dueMin: number) => {
      await adminSql(`insert into run_timers (workspace_id, run_id, timer_id, due_at) values ($1, $2, $3, now() + make_interval(mins => $4))`, [ws, runId, timerOf.get(wf.versionId), dueMin]);
    };
    // B's run first in every list (due sooner, updated more recently), so on row-id keying A's title would overwrite it
    runs.b = (await makeRunningRunRaw(ws, flowB, { tableId: B.table.id, rowId: U, statusColumnId: B.columnsByKey.get('stage')!.id, stateKey: 'draft' })).id;
    runs.a = (await makeRunningRunRaw(ws, flowA, { tableId: A.table.id, rowId: U, statusColumnId: A.columnsByKey.get('stage')!.id, stateKey: 'draft' })).id;
    runs.solo = (await makeRunningRunRaw(ws, solo, { stateKey: 'draft' })).id;
    await timer(flowB, runs.b, 10);
    await timer(flowA, runs.a, 20);
    await timer(solo, runs.solo, 30);
    await setUpdated(runs.b, 1);
    await setUpdated(runs.a, 2);
    await setUpdated(runs.solo, 3);
    for (const u of ['bob', 'dave'] as const) for (const id of Object.values(runs)) await addRunHistoryEntry(ws, id, { actorId: SEED.users[u], transitionKey: 'submit' });
  }, 90_000);

  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('the member with view/create on A only can create a row in A with the uuid of a row in B (API 201)', () => {
    expect(created.status).toBe(201);
    expect((created.body as { id: string }).id).toBe(U);
  });

  test('runs/sla: a viewer of both tables sees each table its own title; a standalone run has null', async () => {
    const items = await sla('bob');
    expect(slaTitle(items, runs.b)).toBe('B real title');
    expect(slaTitle(items, runs.a)).toBe('carol text');
  });
  test('runs/sla: a standalone run (alice, owner) is null', async () => {
    const items = await sla('alice');
    expect(items.find((i) => i.runId === runs.solo)).toHaveProperty('recordTitle', null);
    expect(slaTitle(items, runs.b)).toBe('B real title');
  });
  test('runs/sla: a monitor_runs holder without view on B sees B run with null, never the A text', async () => {
    const items = await sla('dave');
    expect(items.map((i) => i.runId)).toContain(runs.b);
    expect(slaTitle(items, runs.b)).toBeNull();
    expect(slaTitle(items, runs.a)).toBe('carol text');
  });
  test('recent-runs: viewer of both', async () => {
    const items = await recent('bob');
    expect(recTitle(items, runs.b)).toBe('B real title');
    expect(recTitle(items, runs.a)).toBe('carol text');
    expect(recTitle(items, runs.solo)).toBeNull();
  });
  test('recent-runs: monitor without view on B', async () => {
    const items = await recent('dave');
    expect(items.map((i) => i.id)).toContain(runs.b);
    expect(recTitle(items, runs.b)).toBeNull();
    expect(recTitle(items, runs.a)).toBe('carol text');
  });
  test('my-tasks: an editor of both tables sees each row its own title', async () => {
    const items = await tasks('erin');
    const byRun = new Map(items.map((i) => [i.run.id, i.row]));
    expect(byRun.get(runs.b)).toEqual({ id: U, title: 'B real title' });
    expect(byRun.get(runs.a)).toEqual({ id: U, title: 'carol text' });
  });
  test('my-tasks: carol (A only, not clerk) gets no task and B never shows', async () => {
    const items = await tasks('carol');
    expect(items.map((i) => i.run.id)).not.toContain(runs.b);
  });
});
