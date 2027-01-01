// SP3-00 R9-4: GET /v1/workspaces/:ws/runs/sla, the read-only SLA view over `run_timers`.
import type { Page, RunDTO, RunSummaryDTO, SlaRunDTO, StateTimerInput } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { insertAccessRows, makeAccessTable } from '../support/access-tables';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, grantPermissionRole, makeRunningRunRaw, makeWorkflow, makeWorkflowFixture, makeWorkspace, setColumnLevel, setGrant, setRoleKeys } from '../support/factories';
import { SEED } from '../support/tokens';
import { as } from '../support/http';

const timer = (over: Partial<StateTimerInput> = {}): StateTimerInput => ({ key: 't1', stateKey: 'review', afterMinutes: 60, businessHours: false, action: 'notify', transitionKey: 'approve', roles: [], ...over });

describe('[engine] [security] SLA view of running runs', () => {
  let t: TestApp;
  let ws: string;
  let n = 0;
  const url = (q = '') => `/v1/workspaces/${ws}/runs/sla${q}`;
  const sla = async (user: 'alice' | 'bob', q = ''): Promise<SlaRunDTO[]> => {
    const r = await as(user).get(url(q));
    expect(r.status).toBe(200);
    return (r.body as Page<SlaRunDTO>).items;
  };
  /** A standalone workflow with one `review` state and the given timers; returns a started run (by alice) and its workflow. */
  const start = async (timers: StateTimerInput[], inWs = ws): Promise<{ run: string; workflowId: string }> => {
    const w = await makeWorkflow(inWs, 'alice', {
      key: `sla_${++n}`,
      states: [
        { key: 'review', name: 'Review', kind: 'initial' as const },
        { key: 'approved', name: 'Approved', kind: 'final' as const },
      ],
      transitions: [{ key: 'approve', name: 'Approve', fromStateKey: 'review', toStateKey: 'approved' }],
      timers,
    });
    const r = await as('alice').post(`/v1/workflows/${w.workflowId}/runs`).send({ input: {} });
    expect(r.status).toBe(201);
    return { run: (r.body as RunDTO).id, workflowId: w.workflowId };
  };
  /** Moves the run's pending timer in time: armed `armedAgoMin` minutes ago, due `dueInMin` minutes from now (negative = late). */
  const shift = (run: string, armedAgoMin: number, dueInMin: number) =>
    adminSql(`update run_timers set created_at = now() - make_interval(mins => $2), due_at = now() + make_interval(mins => $3) where run_id = $1 and status = 'pending'`, [run, armedAgoMin, dueInMin]);

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });
  beforeEach(async () => {
    // each test sees only its own runs
    await adminSql(`update workflow_runs set status = 'cancelled', completed_at = now() where workspace_id = $1 and status = 'running'`, [ws]);
  });

  test('breached, at risk and ok are told apart; soonest due first; remainingMinutes is negative once late', async () => {
    const ok = await start([timer()]);
    const risk = await start([timer()]);
    const late = await start([timer()]);
    await shift(late.run, 60, -5); // due 5 min ago
    await shift(risk.run, 100, 10); // 10 of a 100 min wait left: under 20%
    await shift(ok.run, 10, 50); // 50 of 60 left
    const items = await sla('alice');
    expect(items.map((i) => [i.runId, i.status])).toEqual([
      [late.run, 'breached'],
      [risk.run, 'at_risk'],
      [ok.run, 'ok'],
    ]);
    expect(items[0].remainingMinutes).toBeLessThan(0);
    expect(items[1].remainingMinutes).toBeGreaterThanOrEqual(9);
    expect(items[1].remainingMinutes).toBeLessThanOrEqual(10);
    // exactly the declared fields: nothing from the join leaks (due_at, armed_at, startedBy, ...)
    expect(Object.keys(items[2]).sort()).toEqual(['action', 'dueAt', 'recordTitle', 'remainingMinutes', 'rowId', 'runId', 'runNo', 'state', 'status', 'tableId', 'timerKey', 'workflowId', 'workflowName'].sort());
    expect(Object.keys(items[2].state).sort()).toEqual(['key', 'name']);
    expect(items[2]).toMatchObject({ state: { key: 'review', name: 'Review' }, timerKey: 't1', action: 'notify', tableId: null, rowId: null });
    expect((await sla('alice', '?status=at_risk')).map((i) => i.runId)).toEqual([risk.run]);
    expect((await sla('alice', '?status=breached')).map((i) => i.runId)).toEqual([late.run]);
  });

  test('about 24% left is ok and about 16% is at risk (the 20% share is fixed)', async () => {
    const edge = await start([timer()]);
    const under = await start([timer()]);
    await shift(edge.run, 80, 25); // 25 of 105 = 23.8% left
    await shift(under.run, 80, 15); // 15 of 95 = 15.8% left
    const byRun = Object.fromEntries((await sla('alice')).map((i) => [i.runId, i.status]));
    expect(byRun[edge.run]).toBe('ok');
    expect(byRun[under.run]).toBe('at_risk');
  });

  test('a run with two pending timers is listed once, for the soonest one', async () => {
    const r = await start([timer(), timer({ key: 't2', afterMinutes: 10 })]);
    const items = await sla('alice');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ runId: r.run, timerKey: 't2' });
  });

  test('a fired or cancelled timer, a finished run and a run without timers are not listed', async () => {
    const fired = await start([timer()]);
    await adminSql(`update run_timers set status = 'fired' where run_id = $1`, [fired.run]);
    const moved = await start([timer()]);
    expect((await as('alice').post(`/v1/runs/${moved.run}/transitions/approve`).send({ input: {} })).status).toBe(200);
    const bare = await start([]);
    const live = await start([timer()]);
    expect((await sla('alice')).map((i) => i.runId)).toEqual([live.run]);
    expect(bare.run).not.toBe(live.run);
  });

  test('a timer the minute sweep has queued (enqueued, even stuck) is still listed, as breached; a cancelled one on a running run is not', async () => {
    const queued = await start([timer()]);
    await shift(queued.run, 60, -5);
    await adminSql(`update run_timers set status = 'enqueued' where run_id = $1`, [queued.run]);
    const cancelled = await start([timer()]);
    await adminSql(`update run_timers set status = 'cancelled' where run_id = $1`, [cancelled.run]);
    const items = await sla('alice');
    expect(items.map((i) => [i.runId, i.status])).toEqual([[queued.run, 'breached']]);
    expect((await sla('alice', '?status=breached')).map((i) => i.runId)).toEqual([queued.run]);
  });

  test('a timer armed at or after its due time (no wait) is breached once due', async () => {
    const r = await start([timer()]);
    await adminSql(`update run_timers set created_at = now() - interval '5 minutes', due_at = now() - interval '10 minutes' where run_id = $1`, [r.run]);
    expect((await sla('alice')).map((i) => [i.runId, i.status])).toEqual([[r.run, 'breached']]);
  });

  test('another workspace\'s runs are absent, and its cursor is refused or harmless here', async () => {
    const other = (await makeWorkspace('alice')).id;
    const mine = await start([timer()]);
    const theirs = await start([timer(), timer({ key: 't2', afterMinutes: 90 })], other);
    await shift(mine.run, 1, 30);
    expect((await sla('alice')).map((i) => i.runId)).toEqual([mine.run]);
    const there = await as('alice').get(`/v1/workspaces/${other}/runs/sla`);
    expect((there.body as Page<SlaRunDTO>).items.map((i) => i.runId)).toEqual([theirs.run]);
    const cur = ((await as('alice').get(`/v1/workspaces/${other}/runs/sla?limit=1`)).body as Page<SlaRunDTO>).nextCursor;
    const crossed = await as('alice').get(url(`?before=${encodeURIComponent(cur ?? 'x')}`));
    if (crossed.status === 200) expect((crossed.body as Page<SlaRunDTO>).items.map((i) => i.runId)).not.toContain(theirs.run);
    else expect(crossed.status).toBe(400);
  });

  describe('a reader who did not start the run', () => {
    afterEach(async () => {
      await setRoleKeys(ws, 'bob', []);
      await adminSql(`delete from workflow_access where workspace_id = $1 and role_key = 'sla_vr'`, [ws]);
    });

    test('monitor_runs reads every run', async () => {
      const a = await start([timer()]);
      expect(await sla('bob')).toEqual([]);
      await grantPermissionRole(ws, 'bob', `sla_mon_${++n}`, ['monitor_runs']);
      expect((await sla('bob')).map((i) => i.runId)).toEqual([a.run]);
    });

    test('can_view_runs on one workflow reads that workflow\'s runs only', async () => {
      const a = await start([timer()]);
      await start([timer()]);
      await adminSql(`insert into workspace_roles (workspace_id, key, name, permissions, position) values ($1, 'sla_vr', 'sla_vr', '{}', 900) on conflict do nothing`, [ws]);
      await setRoleKeys(ws, 'bob', ['sla_vr']);
      await adminSql(`insert into workflow_access (workspace_id, workflow_id, role_key, can_view_runs) values ($1, $2, 'sla_vr', true)`, [ws, a.workflowId]);
      expect((await sla('bob')).map((i) => i.runId)).toEqual([a.run]);
    });

    test('a table-bound run is read through the row: view and its row predicate decide', async () => {
      const orders = await makeAccessTable(ws, `sla_orders_${++n}`, { stage: 'status', region: 'text' });
      const stageId = orders.columnsByKey.get('stage')!.id;
      await setGrant(ws, orders.table.id, 'member', ['view'], { view: { '==': [{ var: 'row.region' }, 'south'] } });
      const flow = await makeWorkflowFixture(ws, { status: 'draft', states: ['open', 'closed'], transitions: [{ key: 'close', allowedRoles: ['member'] }], bindTo: { tableId: orders.table.id, statusColumnKey: 'stage' } });
      const [st] = await adminSql<{ id: string }>(`insert into state_timers (workspace_id, version_id, state_id, key, after_minutes, action) values ($1, $2, $3, 't1', 60, 'notify') returning id`, [ws, flow.versionId, flow.states.open]);
      const [south, north] = await insertAccessRows(orders, [
        { createdBy: SEED.users.alice, values: { region: 'south', stage: 'open' } },
        { createdBy: SEED.users.alice, values: { region: 'north', stage: 'open' } },
      ]);
      const runs: Record<string, string> = {};
      for (const [k, rowId] of [['south', south], ['north', north]] as const) {
        runs[k] = (await makeRunningRunRaw(ws, flow, { tableId: orders.table.id, rowId, statusColumnId: stageId, stateKey: 'open' })).id;
        await adminSql(`insert into run_timers (workspace_id, run_id, timer_id, due_at) values ($1, $2, $3, now() + interval '30 minutes')`, [ws, runs[k], st.id]);
      }
      const bound = (await sla('bob')).filter((i) => i.tableId === orders.table.id);
      expect(bound.map((i) => i.runId)).toEqual([runs.south]);
      expect(bound[0]).toMatchObject({ rowId: south, tableId: orders.table.id });
      expect((await sla('alice')).filter((i) => i.tableId === orders.table.id).map((i) => i.runId).sort()).toEqual([runs.north, runs.south].sort());
    });
  });

  test('a member who cannot read a run neither sees it nor is told it exists; the page is the run list\'s readable subset', async () => {
    const a = await start([timer()]);
    expect((await sla('alice')).map((i) => i.runId)).toEqual([a.run]);
    // bob did not start it, did not act on it and has no can_view_runs: same answer as for no runs at all
    expect(await sla('bob')).toEqual([]);
    expect(((await as('bob').get(`/v1/workspaces/${ws}/runs`)).body as Page<RunSummaryDTO>).items.map((r) => r.id)).not.toContain(a.run);
    const listed = ((await as('alice').get(`/v1/workspaces/${ws}/runs`)).body as Page<RunSummaryDTO>).items.map((r) => r.id);
    for (const i of await sla('alice')) expect(listed).toContain(i.runId);
  });

  test('a non-member gets the same refusal as for the run list', async () => {
    const list = await as('zed').get(`/v1/workspaces/${ws}/runs`);
    const view = await as('zed').get(url());
    expect(view.status).toBe(list.status);
    expect(view.status).toBeGreaterThanOrEqual(400);
    expect(view.body).toEqual(list.body);
  });

  test('filters by workflow and state; a bad workflow id or cursor is refused; paging walks every run once', async () => {
    const a = await start([timer()]);
    const b = await start([timer()]);
    const c = await start([timer()]);
    await shift(a.run, 1, 30);
    await shift(b.run, 1, 31);
    await shift(c.run, 1, 32);
    expect((await sla('alice', `?workflow=${b.workflowId}`)).map((i) => i.runId)).toEqual([b.run]);
    expect(await sla('alice', '?state=approved')).toEqual([]);
    expect((await sla('alice', '?state=review')).map((i) => i.runId)).toEqual([a.run, b.run, c.run]);
    expect((await as('alice').get(url('?workflow=nope'))).status).toBe(400);
    expect((await as('alice').get(url('?before=garbage'))).status).toBe(400);
    const seen: string[] = [];
    let before: string | null = null;
    for (let i = 0; i < 5; i++) {
      const r = await as('alice').get(url(`?limit=1${before ? `&before=${encodeURIComponent(before)}` : ''}`));
      const page = r.body as Page<SlaRunDTO>;
      seen.push(...page.items.map((x) => x.runId));
      before = page.nextCursor;
      if (!before) break;
    }
    expect(seen).toEqual([a.run, b.run, c.run]);
  });
});

describe('[engine] [security] SLA view: recordTitle', () => {
  let t: TestApp;
  let ws: string;
  const runs: Record<string, string> = {};
  const sla = async (user: 'alice' | 'bob'): Promise<SlaRunDTO[]> => {
    const r = await as(user).get(`/v1/workspaces/${ws}/runs/sla`);
    expect(r.status).toBe(200);
    return (r.body as Page<SlaRunDTO>).items;
  };
  const titleOf = (items: SlaRunDTO[], runId: string): string | null | undefined => (items.find((i) => i.runId === runId) as (SlaRunDTO & { recordTitle?: string | null }) | undefined)?.recordTitle;
  const setTitle = (table: { table: { id: string }; columnsByKey: Map<string, { id: string }> }, key: string) =>
    adminSql(`update public.data_tables set title_column_id = $2 where workspace_id = $1 and id = $3`, [ws, table.columnsByKey.get(key)!.id, table.table.id]);

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    const orders = await makeAccessTable(ws, 'sla_t_orders', { name: 'text' });
    const vault = await makeAccessTable(ws, 'sla_t_vault', { label: 'text' });
    const bare = await makeAccessTable(ws, 'sla_t_bare', { note: 'text' }); // no title column, no grant for members
    const scoped = await makeAccessTable(ws, 'sla_t_scoped', { name: 'text', region: 'text' });
    await setTitle(orders, 'name');
    await setTitle(vault, 'label');
    await setTitle(scoped, 'name');
    const hid = await makeAccessTable(ws, 'sla_t_hid', { name: 'text' });
    await setTitle(hid, 'name');
    await setGrant(ws, hid.table.id, 'member', ['view'], {});
    await setColumnLevel(ws, hid.table.id, 'name', 'member', 'hidden'); // the title column is hidden from members
    await setGrant(ws, orders.table.id, 'member', ['view'], {});
    await setGrant(ws, scoped.table.id, 'member', ['view'], { view: { '==': [{ var: 'row.region' }, 'south'] } });
    await grantPermissionRole(ws, 'bob', 'sla_t_mon', ['monitor_runs']); // reads every run, but only views rows the table access allows

    const flow = await makeWorkflowFixture(ws, { status: 'draft', states: ['open', 'closed'], transitions: [{ key: 'close', allowedRoles: ['member'] }] });
    const [st] = await adminSql<{ id: string }>(`insert into state_timers (workspace_id, version_id, state_id, key, after_minutes, action) values ($1, $2, $3, 't1', 60, 'notify') returning id`, [ws, flow.versionId, flow.states.open]);
    const [o1] = await insertAccessRows(orders, [{ createdBy: SEED.users.alice, values: { name: 'Inspection 40' } }]);
    const [o2] = await insertAccessRows(orders, [{ createdBy: SEED.users.alice, values: { name: '  ' } }]); // blank: the display id
    const [v1] = await insertAccessRows(vault, [{ createdBy: SEED.users.alice, values: { label: 'Vault record' } }]);
    const [b1] = await insertAccessRows(bare, [{ createdBy: SEED.users.alice, values: { note: 'x' } }]);
    const [sIn, sOut] = await insertAccessRows(scoped, [
      { createdBy: SEED.users.alice, values: { name: 'Scoped in', region: 'south' } },
      { createdBy: SEED.users.alice, values: { name: 'Scoped out', region: 'north' } },
    ]);
    const [h1] = await insertAccessRows(hid, [{ createdBy: SEED.users.alice, values: { name: 'Secret name' } }]);
    const [arch] = await insertAccessRows(orders, [{ createdBy: SEED.users.alice, values: { name: 'Old inspection' } }]);
    await adminSql(`update "${orders.schema}"."${orders.physicalName}" set archived_at = now() where id = $1`, [arch]);
    const mk = async (key: string, table: { table: { id: string } } | null, rowId: string | null) => {
      const r = await makeRunningRunRaw(ws, flow, table && rowId ? { tableId: table.table.id, rowId, stateKey: 'open' } : { stateKey: 'open' });
      await adminSql(`insert into run_timers (workspace_id, run_id, timer_id, due_at) values ($1, $2, $3, now() + interval '30 minutes')`, [ws, r.id, st.id]);
      await adminSql(`update public.workflow_runs set started_by = $2 where id = $1`, [r.id, SEED.users.alice]);
      runs[key] = r.id;
    };
    await mk('titled', orders, o1);
    await mk('blank', orders, o2);
    await mk('standalone', null, null);
    await mk('vault', vault, v1);
    await mk('bare', bare, b1);
    await mk('scopedIn', scoped, sIn);
    await mk('scopedOut', scoped, sOut);
    await mk('hiddenTitle', hid, h1);
    await mk('archived', orders, arch);
    // access cases for the archived marker: a row the caller cannot view gets no title and no marker; the same id in two tables keeps its own
    const live1 = '0199a0b2-0000-7000-8000-00000000a001';
    const dup2 = '0199a0b2-0000-7000-8000-00000000a002';
    await insertAccessRows(orders, [{ id: live1, createdBy: SEED.users.alice, values: { name: 'Orders live same id' } }]);
    await insertAccessRows(vault, [{ id: live1, createdBy: SEED.users.alice, values: { label: 'Vault archived same id' } }]);
    await adminSql(`update "${vault.schema}"."${vault.physicalName}" set archived_at = now() where id = $1`, [live1]);
    await insertAccessRows(orders, [{ id: dup2, createdBy: SEED.users.alice, values: { name: 'Orders archived same id' } }]);
    await adminSql(`update "${orders.schema}"."${orders.physicalName}" set archived_at = now() where id = $1`, [dup2]);
    await insertAccessRows(vault, [{ id: dup2, createdBy: SEED.users.alice, values: { label: 'Vault live same id' } }]);
    const [sOutA] = await insertAccessRows(scoped, [{ createdBy: SEED.users.alice, values: { name: 'Scoped out arch', region: 'north' } }]);
    await adminSql(`update "${scoped.schema}"."${scoped.physicalName}" set archived_at = now() where id = $1`, [sOutA]);
    const [hA] = await insertAccessRows(hid, [{ createdBy: SEED.users.alice, values: { name: 'Secret arch' } }]);
    await adminSql(`update "${hid.schema}"."${hid.physicalName}" set archived_at = now() where id = $1`, [hA]);
    const [bA] = await insertAccessRows(bare, [{ createdBy: SEED.users.alice, values: { note: 'bare arch' } }]);
    await adminSql(`update "${bare.schema}"."${bare.physicalName}" set archived_at = now() where id = $1`, [bA]);
    await mk('xOrdersLive', orders, live1);
    await mk('xVaultArch', vault, live1);
    await mk('xOrdersArch', orders, dup2);
    await mk('xVaultLive', vault, dup2);
    await mk('scopedOutArch', scoped, sOutA);
    await mk('hidArch', hid, hA);
    await mk('bareArch', bare, bA);
  }, 90_000);

  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('a due run of a viewable row carries the record title; a blank title falls back to the display id; a standalone run has a null recordTitle (the key is always there)', async () => {
    const items = await sla('alice');
    expect(titleOf(items, runs.titled)).toBe('Inspection 40');
    expect(titleOf(items, runs.blank)).toMatch(/\d+$/);
    expect(titleOf(items, runs.blank)?.trim()).not.toBe('');
    const standalone = items.find((i) => i.runId === runs.standalone);
    expect(standalone).toBeDefined();
    expect(standalone).toHaveProperty('recordTitle', null);
  });

  test('a monitor_runs caller who cannot view the record gets no recordTitle (the run itself is still listed)', async () => {
    const bob = await sla('bob');
    expect(bob.map((i) => i.runId)).toContain(runs.vault);
    expect(titleOf(bob, runs.vault)).toBeNull();
    expect(JSON.stringify(bob)).not.toContain('Vault record');
    expect(titleOf(await sla('alice'), runs.vault)).toBe('Vault record');
    expect(titleOf(bob, runs.titled)).toBe('Inspection 40'); // bob may view orders
  });

  test('no title column and no view on the table: a monitor_runs caller gets null, not the display id (pins the view-action check)', async () => {
    const bob = await sla('bob');
    expect(bob.map((i) => i.runId)).toContain(runs.bare);
    expect(titleOf(bob, runs.bare)).toBeNull();
  });

  test('a view scope that excludes the row gives a monitor_runs caller null; a row inside the scope gets its title (pins the row-predicate leg)', async () => {
    const bob = await sla('bob');
    expect(bob.map((i) => i.runId)).toEqual(expect.arrayContaining([runs.scopedIn, runs.scopedOut]));
    expect(titleOf(bob, runs.scopedIn)).toBe('Scoped in');
    expect(titleOf(bob, runs.scopedOut)).toBeNull();
    expect(JSON.stringify(bob)).not.toContain('Scoped out');
  });

  test('a hidden title column gives null, not the raw value or the display id (pins the hidden-column leg)', async () => {
    const bob = await sla('bob');
    expect(bob.map((i) => i.runId)).toContain(runs.hiddenTitle);
    expect(titleOf(bob, runs.hiddenTitle)).toBeNull();
    expect(JSON.stringify(bob)).not.toContain('Secret name');
  });

  test('an archived record keeps its title in the list, marked "(archived) " (a run is history); a hidden title stays null', async () => {
    expect(titleOf(await sla('alice'), runs.archived)).toBe('(archived) Old inspection');
    expect(titleOf(await sla('alice'), runs.titled)).toBe('Inspection 40');
  });

  test('no title and no marker for an archived row the caller cannot view; same id across tables keeps its own marker', async () => {
    const bob = await sla('bob');
    const ids = bob.map((i) => i.runId);
    for (const k of ['xOrdersLive', 'xVaultArch', 'xOrdersArch', 'xVaultLive', 'scopedOutArch', 'hidArch', 'bareArch', 'archived']) expect(ids).toContain(runs[k]);
    expect(titleOf(bob, runs.archived)).toBe('(archived) Old inspection');
    expect(titleOf(bob, runs.xOrdersLive)).toBe('Orders live same id');
    expect(titleOf(bob, runs.xVaultArch)).toBeNull();
    expect(titleOf(bob, runs.xOrdersArch)).toBe('(archived) Orders archived same id');
    expect(titleOf(bob, runs.xVaultLive)).toBeNull();
    expect(titleOf(bob, runs.scopedOutArch)).toBeNull();
    expect(titleOf(bob, runs.hidArch)).toBeNull();
    expect(titleOf(bob, runs.bareArch)).toBeNull();
    const js = JSON.stringify(bob);
    for (const s of ['Vault archived same id', 'Vault live same id', 'Scoped out arch', 'Secret arch']) expect(js).not.toContain(s);
    expect(js.match(/\(archived\)/g)?.length).toBe(2);
    const alice = await sla('alice');
    expect(titleOf(alice, runs.xVaultArch)).toBe('(archived) Vault archived same id');
    expect(titleOf(alice, runs.xVaultLive)).toBe('Vault live same id');
    expect(titleOf(alice, runs.xOrdersLive)).toBe('Orders live same id');
  });
});
