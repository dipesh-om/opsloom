// Track D Task 18: `GET /v1/workspaces/:ws/my-tasks` and `GET /v1/workspaces/:ws/recent-runs`.
// Fixture: orders (stage status, region, name; `name` is the title column) bound to a published workflow `flow`
// (draft -submit[clerk]-> submitted -approve/reject[approver]-> approved, plus a system_only `escalate` and an automatic
// `auto`, which no user ever sees as a task). erin is an approver whose edit scope is region = south; dave is a clerk.
import type { Page, RecentRunDTO, RunSummaryDTO, TableMeta, TaskDTO } from '@wb/types';
import { Logger } from '@nestjs/common';
import { AvailableBatch } from '../../src/modules/engine/pipeline/available-batch';
import { scanLimits } from '../../src/modules/engine/pipeline/tasks.service';
import { createTestApp, type TestApp } from '../support/app';
import { insertAccessRows, makeAccessTable } from '../support/access-tables';
import { adminClient, adminSql } from '../support/db';
import {
  addRole,
  addRunHistoryEntry,
  dropCreatedWorkspaces,
  grantPermissionRole,
  makeRunningRunRaw,
  makeWorkflowFixture,
  makeWorkspace,
  setColumnLevel,
  setGrant,
  setRoleKeys,
  type WorkflowFixture,
} from '../support/factories';
import { as } from '../support/http';
import { SEED, type SeedUser } from '../support/tokens';

describe('[engine] my tasks and recent runs', () => {
  let t: TestApp;
  let ws: string;
  let orders: TableMeta;
  let vault: TableMeta;
  let stageColumnId: string;
  let flow: WorkflowFixture;
  let review: WorkflowFixture; // standalone, approver, erin may view its runs
  let hidden: WorkflowFixture; // standalone, nobody but the starter and monitors may read its runs
  let other: WorkflowFixture; // bound (raw) to the vault table
  const runs: Record<string, string> = {};
  const rows: Record<string, string> = {};

  const tasks = async (user: SeedUser, query: Record<string, unknown> = {}): Promise<Page<TaskDTO>> => {
    const r = await as(user).get(`/v1/workspaces/${ws}/my-tasks`).query(query);
    expect(r.status).toBe(200);
    for (const i of (r.body as Page<TaskDTO>).items) expect(Object.keys(i.run)).not.toContain('acted'); // internal scan flag never leaks
    return r.body as Page<TaskDTO>;
  };
  const recent = async (user: SeedUser, query: Record<string, unknown> = {}): Promise<Page<RunSummaryDTO>> => {
    const r = await as(user).get(`/v1/workspaces/${ws}/recent-runs`).query(query);
    expect(r.status).toBe(200);
    return r.body as Page<RunSummaryDTO>;
  };
  const ids = (p: Page<{ id: string }>): string[] => p.items.map((i) => i.id);
  const taskRunIds = (p: Page<TaskDTO>): string[] => p.items.map((i) => i.run.id);

  /** Triggers are off for the statement, so `updated_at` is exactly what the test names. */
  const setUpdated = async (runId: string, minutesAgo: number): Promise<void> => {
    const c = await adminClient();
    try {
      await c.query('begin');
      await c.query('set local session_replication_role = replica');
      await c.query(`update public.workflow_runs set updated_at = now() - ($2 || ' minutes')::interval where id = $1`, [runId, String(minutesAgo)]);
      await c.query('commit');
    } catch (err) {
      await c.query('rollback');
      throw err;
    } finally {
      c.release();
    }
  };

  const boundRun = async (key: string, region: string, stateKey: string, minutesAgo: number, startedBy: SeedUser | null = null): Promise<void> => {
    const [rowId] = await insertAccessRows(orders, [{ createdBy: SEED.users.alice, values: { name: `Order ${key}`, region, stage: stateKey } }]);
    rows[key] = rowId;
    const run = await makeRunningRunRaw(ws, flow, { tableId: orders.table.id, rowId, statusColumnId: stageColumnId, stateKey });
    runs[key] = run.id;
    if (startedBy) await adminSql(`update public.workflow_runs set started_by = $2 where id = $1`, [run.id, SEED.users[startedBy]]);
    await setUpdated(run.id, minutesAgo);
  };

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member', dave: 'member', erin: 'member' })).id;
    await addRole(ws, 'clerk', []);
    await addRole(ws, 'approver', []);
    await setRoleKeys(ws, 'dave', ['clerk']);
    await setRoleKeys(ws, 'erin', ['approver']);

    orders = await makeAccessTable(ws, 'orders', { stage: 'status', region: 'text', name: 'text' });
    stageColumnId = orders.columnsByKey.get('stage')!.id;
    await adminSql(`update public.data_tables set title_column_id = $2 where workspace_id = $1 and id = $3`, [ws, orders.columnsByKey.get('name')!.id, orders.table.id]);
    vault = await makeAccessTable(ws, 'vault', { note: 'text' }); // nobody but owner/admin holds a grant here

    await setGrant(ws, orders.table.id, 'member', ['view'], {});
    await setGrant(ws, orders.table.id, 'clerk', ['view', 'edit'], {});
    const south = { '==': [{ var: 'row.region' }, 'south'] };
    await setGrant(ws, orders.table.id, 'approver', ['view', 'edit'], { edit: south });

    flow = await makeWorkflowFixture(ws, {
      status: 'published',
      states: ['draft', 'submitted', 'approved'],
      transitions: [
        { key: 'submit', allowedRoles: ['clerk'], from: 'draft', to: 'submitted' },
        { key: 'approve', allowedRoles: ['approver'], from: 'submitted', to: 'approved' },
        { key: 'reject', allowedRoles: ['approver'], from: 'submitted', to: 'draft' },
        { key: 'escalate', allowedRoles: ['approver'], from: 'submitted', to: 'approved' },
        { key: 'auto', allowedRoles: ['approver'], from: 'submitted', to: 'approved' },
      ],
      bindTo: { tableId: orders.table.id, statusColumnKey: 'stage' },
    });
    review = await makeWorkflowFixture(ws, { status: 'published', states: ['open', 'closed'], transitions: [{ key: 'close', allowedRoles: ['approver'] }] });
    hidden = await makeWorkflowFixture(ws, { status: 'published', states: ['open', 'closed'], transitions: [{ key: 'close', allowedRoles: ['approver'] }] });
    other = await makeWorkflowFixture(ws, { status: 'published', states: ['open', 'closed'], transitions: [{ key: 'close', allowedRoles: ['approver', 'clerk'] }] });

    // escalate / auto are never actionable by a user; flags set after the fact, with the lock trigger off
    const c = await adminClient();
    try {
      await c.query('begin');
      await c.query('set local session_replication_role = replica');
      await c.query(`update public.transitions set system_only = true where version_id = $1 and key = 'escalate'`, [flow.versionId]);
      await c.query(`update public.transitions set is_automatic = true where version_id = $1 and key = 'auto'`, [flow.versionId]);
      await c.query('commit');
    } catch (err) {
      await c.query('rollback');
      throw err;
    } finally {
      c.release();
    }

    expect((await as('alice').put(`/v1/workflows/${review.id}/access/approver`).send({ canStart: false, startCondition: null, canViewRuns: true, canDesign: false, canPublish: false })).status).toBe(200);

    await boundRun('south1', 'south', 'submitted', 10);
    await boundRun('south2', 'south', 'submitted', 20);
    await boundRun('south3', 'south', 'submitted', 30);
    await boundRun('north1', 'north', 'submitted', 5); // erin's edit scope excludes it
    await boundRun('draft1', 'south', 'draft', 40); // dave may submit it, erin may not
    await boundRun('approved1', 'south', 'approved', 1); // no outgoing transition
    await boundRun('started', 'north', 'approved', 50, 'dave'); // dave started it
    await boundRun('acted', 'north', 'approved', 60);
    await addRunHistoryEntry(ws, runs.acted, { actorId: SEED.users.dave, transitionKey: 'submit' });

    const standalone = await makeRunningRunRaw(ws, review, { stateKey: 'open' });
    runs.standalone = standalone.id;
    await setUpdated(standalone.id, 15);
    const secret = await makeRunningRunRaw(ws, hidden, { stateKey: 'open' });
    runs.hiddenStandalone = secret.id;
    await adminSql(`update public.workflow_runs set started_by = $2 where id = $1`, [secret.id, SEED.users.alice]);
    await setUpdated(secret.id, 2);

    // bound to the vault table (dave has no view there), started by dave: dave started it but cannot read it
    const [vaultRow] = await insertAccessRows(vault, [{ createdBy: SEED.users.alice, values: { note: 'secret' } }]);
    const vaultRun = await makeRunningRunRaw(ws, other, { tableId: vault.table.id, rowId: vaultRow, stateKey: 'open' });
    runs.vault = vaultRun.id;
    await adminSql(`update public.workflow_runs set started_by = $2 where id = $1`, [vaultRun.id, SEED.users.dave]);
    await setUpdated(vaultRun.id, 3);
  }, 90_000);

  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('my tasks lists only runs the caller can act on, with their transitions and the row LinkRef', async () => {
    const p = await tasks('erin');
    expect(taskRunIds(p)).toEqual([runs.south1, runs.standalone, runs.south2, runs.south3]); // updated_at desc
    const first = p.items[0];
    expect(first.transitions.map((x) => x.key)).toEqual(['approve', 'reject']); // not escalate (system_only), not auto
    expect(first.transitions[0]).toMatchObject({ key: 'approve', toState: 'approved', hasChecks: false, hasPreCalls: false });
    expect(first.row).toEqual({ id: rows.south1, title: 'Order south1' });
    expect(first.run).toMatchObject({ id: runs.south1, status: 'running', state: { key: 'submitted' } });
    const standalone = p.items[1];
    expect(standalone.row).toBeNull();
    expect(standalone.transitions.map((x) => x.key)).toEqual(['close']);
    expect(taskRunIds(p)).not.toContain(runs.north1); // outside erin's edit scope
    expect(taskRunIds(p)).not.toContain(runs.draft1); // a transition only clerks hold
    expect(taskRunIds(p)).not.toContain(runs.hiddenStandalone); // unreadable standalone run
    expect(taskRunIds(p)).not.toContain(runs.vault);
  });

  test('my tasks for a clerk, a plain member and an owner', async () => {
    const dave = await tasks('dave');
    expect(taskRunIds(dave)).toEqual([runs.draft1]);
    expect(dave.items[0].transitions.map((x) => x.key)).toEqual(['submit']);
    expect(taskRunIds(await tasks('carol'))).toEqual([]);
    // the owner bypasses roles (not the row scope): every readable run with a user transition
    const owner = taskRunIds(await tasks('alice'));
    expect(owner).toEqual([runs.hiddenStandalone, runs.vault, runs.north1, runs.south1, runs.standalone, runs.south2, runs.south3, runs.draft1]); // updated_at desc; no approved1 (no transition)
  });

  test('each task carries exactly what available-transitions answers for its run (one graph read per version, checks in parallel)', async () => {
    for (const user of ['erin', 'dave', 'alice'] as const) {
      const p = await tasks(user);
      expect(p.items.length).toBeGreaterThan(0);
      for (const item of p.items) {
        const r = await as(user).get(`/v1/runs/${item.run.id}/available-transitions`);
        expect(r.status).toBe(200);
        expect(item.transitions).toEqual(r.body);
      }
    }
  });

  test('filters by table, workflow and module', async () => {
    expect(taskRunIds(await tasks('erin', { table: orders.table.id }))).toEqual([runs.south1, runs.south2, runs.south3]);
    expect(taskRunIds(await tasks('erin', { workflow: review.id }))).toEqual([runs.standalone]);
    expect(taskRunIds(await tasks('erin', { workflow: flow.id }))).toEqual([runs.south1, runs.south2, runs.south3]);
    expect(taskRunIds(await tasks('erin', { module: orders.table.moduleId }))).toEqual([runs.south1, runs.south2, runs.south3]);
    expect(taskRunIds(await tasks('erin', { module: vault.table.moduleId }))).toEqual([]);
    expect((await as('erin').get(`/v1/workspaces/${ws}/my-tasks`).query({ table: 'nope' })).status).toBe(400);
    expect((await as('erin').get(`/v1/workspaces/${ws}/my-tasks`).query({ before: 'garbage' })).body.code).toBe('invalid_cursor');
  });

  test('keyset pages are stable: limit 1 walks every task once', async () => {
    const all = taskRunIds(await tasks('erin'));
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 10; i++) {
      const p: Page<TaskDTO> = await tasks('erin', { limit: 1, ...(cursor ? { before: cursor } : {}) });
      expect(p.items.length).toBeLessThanOrEqual(1);
      seen.push(...taskRunIds(p));
      cursor = p.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toEqual(all);
    expect(new Set(seen).size).toBe(seen.length);
    // a run that moves on between pages does not repeat or shift what was already served
    const first = await tasks('erin', { limit: 1 });
    await setUpdated(runs.south3, 0);
    const second = await tasks('erin', { limit: 1, before: first.nextCursor! });
    expect(taskRunIds(second)).toEqual([runs.standalone]);
    await setUpdated(runs.south3, 30);
  });

  test('recent runs include started, acted-on and actionable runs, standalone included', async () => {
    const p = await recent('dave');
    expect(ids(p)).toEqual([runs.draft1, runs.started, runs.acted]); // actionable (draft1 10... ordered by updated_at desc), started, acted-on
    const all = ids(await recent('erin'));
    expect(all).toEqual([runs.south1, runs.standalone, runs.south2, runs.south3]); // all actionable for erin, standalone included
    const alice = ids(await recent('alice'));
    expect(alice).toContain(runs.hiddenStandalone); // started by alice
    expect(alice).toContain(runs.vault); // alice can act on it (owner) and read it
  });

  test('recent runs filter by status, workflow and table, and page by keyset', async () => {
    expect(ids(await recent('erin', { status: 'completed' }))).toEqual([]);
    expect(ids(await recent('erin', { status: 'running', workflow: review.id }))).toEqual([runs.standalone]);
    expect(ids(await recent('erin', { table: orders.table.id }))).toEqual([runs.south1, runs.south2, runs.south3]);
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 10; i++) {
      const p: Page<RunSummaryDTO> = await recent('erin', { limit: 1, ...(cursor ? { before: cursor } : {}) });
      seen.push(...ids(p));
      cursor = p.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toEqual([runs.south1, runs.standalone, runs.south2, runs.south3]);
    expect((await as('erin').get(`/v1/workspaces/${ws}/recent-runs`).query({ before: 'garbage' })).body.code).toBe('invalid_cursor');
  });

  test('a run the caller cannot read never appears', async () => {
    // dave started the vault run but has no view on its table; alice's hidden standalone run is invisible to everyone else
    for (const u of ['dave', 'erin', 'carol'] as const) {
      const r = ids(await recent(u));
      expect(r).not.toContain(runs.vault);
      expect(r).not.toContain(runs.hiddenStandalone);
      expect(taskRunIds(await tasks(u))).not.toContain(runs.vault);
    }
    expect((await as('dave').get(`/v1/runs/${runs.vault}`)).status).toBe(404);
  });

  test('cross-workspace isolation: another workspace is a 404 and never sees these runs', async () => {
    for (const path of ['my-tasks', 'recent-runs']) {
      const r = await as('zed').get(`/v1/workspaces/${ws}/${path}`);
      expect([r.status, r.body.code]).toEqual([404, 'not_found']);
    }
    const own = await as('zed').get(`/v1/workspaces/${SEED.ws.globex}/my-tasks`);
    expect(own.status).toBe(200);
    expect(taskRunIds(own.body as Page<TaskDTO>)).toEqual([]);
    const ownRecent = await as('zed').get(`/v1/workspaces/${SEED.ws.globex}/recent-runs`);
    expect(ownRecent.status).toBe(200);
    expect(ids(ownRecent.body as Page<RunSummaryDTO>).filter((id) => Object.values(runs).includes(id))).toEqual([]);
  });
});

describe('[engine] my tasks and recent runs: access edge cases and the scan cap', () => {
  let t: TestApp;
  let ws: string;
  const runs: Record<string, string> = {};
  let titleRowId: string;

  const tasks = async (user: SeedUser, query: Record<string, unknown> = {}): Promise<Page<TaskDTO>> => {
    const r = await as(user).get(`/v1/workspaces/${ws}/my-tasks`).query(query);
    expect(r.status).toBe(200);
    return r.body as Page<TaskDTO>;
  };
  const recent = async (user: SeedUser, query: Record<string, unknown> = {}): Promise<Page<RunSummaryDTO>> => {
    const r = await as(user).get(`/v1/workspaces/${ws}/recent-runs`).query(query);
    expect(r.status).toBe(200);
    return r.body as Page<RunSummaryDTO>;
  };
  const setUpdated = async (runId: string, minutesAgo: number): Promise<void> => {
    const c = await adminClient();
    try {
      await c.query('begin');
      await c.query('set local session_replication_role = replica');
      await c.query(`update public.workflow_runs set updated_at = now() - ($2 || ' minutes')::interval where id = $1`, [runId, String(minutesAgo)]);
      await c.query('commit');
    } catch (err) {
      await c.query('rollback');
      throw err;
    } finally {
      c.release();
    }
  };
  const viewable = async (wf: WorkflowFixture): Promise<void> => {
    expect((await as('alice').put(`/v1/workflows/${wf.id}/access/approver`).send({ canStart: false, startCondition: null, canViewRuns: true, canDesign: false, canPublish: false })).status).toBe(200);
  };
  const standaloneRun = async (key: string, wf: WorkflowFixture, minutesAgo: number): Promise<void> => {
    runs[key] = (await makeRunningRunRaw(ws, wf, { stateKey: 'open' })).id;
    await setUpdated(runs[key], minutesAgo);
  };
  /** Walks the pages of `fetch` with `limit` 1 to the end; returns the items and how many pages were empty but had a cursor. */
  async function walk<T extends { id: string }>(fetch: (q: Record<string, unknown>) => Promise<Page<T>>, pick: (i: T) => string): Promise<{ seen: string[]; emptyWithCursor: number }> {
    const seen: string[] = [];
    let emptyWithCursor = 0;
    let cursor: string | null = null;
    for (let i = 0; i < 40; i++) {
      const p: Page<T> = await fetch({ limit: 1, ...(cursor ? { before: cursor } : {}) });
      seen.push(...p.items.map(pick));
      if (p.items.length === 0 && p.nextCursor) emptyWithCursor++;
      cursor = p.nextCursor;
      if (!cursor) break;
    }
    expect(cursor).toBeNull();
    return { seen, emptyWithCursor };
  }

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { erin: 'member', dave: 'member' })).id;
    await addRole(ws, 'approver', []);
    await setRoleKeys(ws, 'erin', ['approver']);
    const orders = await makeAccessTable(ws, 'orders', { stage: 'status', name: 'text' });
    await adminSql(`update public.data_tables set title_column_id = $2 where workspace_id = $1 and id = $3`, [ws, orders.columnsByKey.get('name')!.id, orders.table.id]);
    await setGrant(ws, orders.table.id, 'member', ['view'], {});
    await setGrant(ws, orders.table.id, 'approver', ['view', 'edit'], {});
    await setColumnLevel(ws, orders.table.id, 'name', 'approver', 'hidden');
    await setColumnLevel(ws, orders.table.id, 'name', 'member', 'hidden'); // levels are the max over roles, so the base role must hide it too

    const bound = await makeWorkflowFixture(ws, {
      status: 'published',
      states: ['submitted', 'approved'],
      transitions: [{ key: 'approve', allowedRoles: ['approver'], from: 'submitted', to: 'approved' }],
      bindTo: { tableId: orders.table.id, statusColumnKey: 'stage' },
    });
    const plain = await makeWorkflowFixture(ws, { status: 'published', states: ['open', 'closed'], transitions: [{ key: 'close', allowedRoles: ['approver'] }] });
    const assignee = await makeWorkflowFixture(ws, {
      status: 'published',
      states: ['open', 'closed'],
      transitions: [{ key: 'close', allowedRoles: ['approver'], requireAssignee: true }],
    });
    const fourEyes = await makeWorkflowFixture(ws, {
      status: 'published',
      states: ['open', 'closed'],
      transitions: [{ key: 'second', allowedRoles: ['approver'], fourEyes: { notActorOf: 'first' } }],
    });
    for (const wf of [plain, assignee, fourEyes]) await viewable(wf);

    [titleRowId] = await insertAccessRows(orders, [{ createdBy: SEED.users.alice, values: { name: 'Secret name', stage: 'submitted' } }]);
    runs.t1 = (await makeRunningRunRaw(ws, bound, { tableId: orders.table.id, rowId: titleRowId, statusColumnId: orders.columnsByKey.get('stage')!.id, stateKey: 'submitted' })).id;
    await setUpdated(runs.t1, 10);
    await standaloneRun('fe1', fourEyes, 12);
    await addRunHistoryEntry(ws, runs.fe1, { actorId: SEED.users.erin, transitionKey: 'first' }); // erin did the first step herself
    await standaloneRun('ok1', plain, 20);
    await standaloneRun('na1', assignee, 25);
    await standaloneRun('na2', assignee, 30);
    await standaloneRun('na3', assignee, 35);
    await standaloneRun('na4', assignee, 40);
    await standaloneRun('na5', assignee, 45);
    await standaloneRun('ok2', plain, 50);
    await standaloneRun('na6', assignee, 55);
  }, 90_000);

  afterEach(() => {
    scanLimits.maxCandidates = 300;
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('a hidden title column yields a null title, not the raw value or the display id', async () => {
    const p = await tasks('erin');
    const item = p.items.find((i) => i.run.id === runs.t1);
    expect(item?.row).toEqual({ id: titleRowId, title: null });
  });

  test('Recent runs give no recordTitle for a hidden title column either', async () => {
    const item = (await recent('erin')).items.find((i) => i.id === runs.t1) as RecentRunDTO | undefined;
    expect(item).toBeDefined();
    expect(item?.recordTitle).toBeNull();
    expect(JSON.stringify(item)).not.toContain('Secret name');
  });

  test('a require_assignee or four_eyes transition the caller fails hides the run from My tasks; four_eyes stays in Recent runs only via acted', async () => {
    expect((await tasks('erin')).items.map((i) => i.run.id)).toEqual([runs.t1, runs.ok1, runs.ok2]);
    const r = (await recent('erin')).items.map((i) => i.id);
    expect(r).toEqual([runs.t1, runs.fe1, runs.ok1, runs.ok2]); // fe1 only because erin acted on it; no na*
  });

  test('the candidate cap returns an early cursor: paging still reaches every item once, in order', async () => {
    scanLimits.maxCandidates = 3;
    const mine = await walk((q) => tasks('erin', q).then((p) => ({ ...p, items: p.items.map((i) => ({ id: i.run.id })) })), (i) => i.id);
    expect(mine.seen).toEqual([runs.t1, runs.ok1, runs.ok2]);
    expect(mine.emptyWithCursor).toBeGreaterThan(0); // a page of only non-actionable candidates still advances
    const rec = await walk((q) => recent('erin', q), (i) => i.id);
    expect(rec.seen).toEqual([runs.t1, runs.fe1, runs.ok1, runs.ok2]);
    expect(rec.emptyWithCursor).toBeGreaterThan(0);
  });

  test('a run whose available-transitions check fails unexpectedly (a malformed stored condition) is skipped, not a 500, and logged', async () => {
    const broken = await makeWorkflowFixture(ws, { status: 'published', states: ['open', 'closed'], transitions: [{ key: 'close', allowedRoles: ['approver'], condition: { '==': [{ rule: ['limit', {}] }, true] } as never }] });
    await viewable(broken);
    await standaloneRun('bad', broken, 21);
    const warn = jest.spyOn(Logger.prototype, 'warn');
    expect((await tasks('erin')).items.map((i) => i.run.id)).toEqual([runs.t1, runs.ok1, runs.ok2]);
    expect((await recent('erin')).items.map((i) => i.id)).toEqual([runs.t1, runs.fe1, runs.ok1, runs.ok2]);
    expect(warn.mock.calls.some((c) => String(c[0]).includes(`skipping run ${runs.bad}`))).toBe(true);
  });

  test('a failing batch falls back to the per-run path: the same page, never an empty one, and the fallback is logged as an error', async () => {
    const error = jest.spyOn(Logger.prototype, 'error');
    jest.spyOn(AvailableBatch.prototype, 'many').mockRejectedValue(new Error('simulated batch query failure'));
    expect((await tasks('erin')).items.map((i) => i.run.id)).toEqual([runs.t1, runs.ok1, runs.ok2]);
    expect((await recent('erin')).items.map((i) => i.id)).toEqual([runs.t1, runs.fe1, runs.ok1, runs.ok2]);
    expect(error.mock.calls.some((c) => String(c[0]).includes('checking them one by one'))).toBe(true);
  });
});

describe('[engine] recent runs: recordTitle', () => {
  let t: TestApp;
  let ws: string;
  const runs: Record<string, string> = {};

  const recent = async (user: SeedUser): Promise<RecentRunDTO[]> => {
    const r = await as(user).get(`/v1/workspaces/${ws}/recent-runs`);
    expect(r.status).toBe(200);
    return (r.body as Page<RecentRunDTO>).items;
  };
  const titleOf = (items: RecentRunDTO[], runId: string): string | null | undefined => items.find((i) => i.id === runId)?.recordTitle;
  const startedBy = (runId: string, user: SeedUser) => adminSql(`update public.workflow_runs set started_by = $2 where id = $1`, [runId, SEED.users[user]]);

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member', dave: 'member' })).id;
    await addRole(ws, 'approver', []);
    const orders = await makeAccessTable(ws, 'orders', { stage: 'status', name: 'text' });
    const vault = await makeAccessTable(ws, 'vault', { label: 'text' });
    await adminSql(`update public.data_tables set title_column_id = $2 where workspace_id = $1 and id = $3`, [ws, orders.columnsByKey.get('name')!.id, orders.table.id]);
    await adminSql(`update public.data_tables set title_column_id = $2 where workspace_id = $1 and id = $3`, [ws, vault.columnsByKey.get('label')!.id, vault.table.id]);
    await setGrant(ws, orders.table.id, 'member', ['view'], {}); // vault: no grant for members
    await grantPermissionRole(ws, 'carol', 'monitor', ['monitor_runs']); // reads every run, but only views rows the table access allows

    const bound = await makeWorkflowFixture(ws, { status: 'published', states: ['submitted', 'approved'], transitions: [{ key: 'approve', allowedRoles: ['approver'], from: 'submitted', to: 'approved' }], bindTo: { tableId: orders.table.id, statusColumnKey: 'stage' } });
    const onVault = await makeWorkflowFixture(ws, { status: 'published', states: ['open', 'closed'], transitions: [{ key: 'close', allowedRoles: ['approver'] }] });
    const plain = await makeWorkflowFixture(ws, { status: 'published', states: ['open', 'closed'], transitions: [{ key: 'close', allowedRoles: ['approver'] }] });

    const [o1, o2] = await insertAccessRows(orders, [
      { createdBy: SEED.users.alice, values: { name: 'Inspection 40', stage: 'approved' } },
      { createdBy: SEED.users.alice, values: { name: '  ', stage: 'approved' } }, // blank title: the record's display id, as My tasks gives
    ]);
    const [v1] = await insertAccessRows(vault, [{ createdBy: SEED.users.alice, values: { label: 'Vault record' } }]);
    const bare = await makeAccessTable(ws, 'bare', { note: 'text' }); // no title column, no grant for members
    const [b1] = await insertAccessRows(bare, [{ createdBy: SEED.users.alice, values: { note: 'x' } }]);
    const scoped = await makeAccessTable(ws, 'scoped', { name: 'text', region: 'text' });
    await adminSql(`update public.data_tables set title_column_id = $2 where workspace_id = $1 and id = $3`, [ws, scoped.columnsByKey.get('name')!.id, scoped.table.id]);
    await setGrant(ws, scoped.table.id, 'member', ['view'], { view: { '==': [{ var: 'row.region' }, 'south'] } });
    const [sIn, sOut] = await insertAccessRows(scoped, [
      { createdBy: SEED.users.alice, values: { name: 'Scoped in', region: 'south' } },
      { createdBy: SEED.users.alice, values: { name: 'Scoped out', region: 'north' } },
    ]);
    const bind = { tableId: orders.table.id, statusColumnId: orders.columnsByKey.get('stage')!.id, stateKey: 'approved' };
    runs.done = (await makeRunningRunRaw(ws, bound, { ...bind, rowId: o1 })).id; // no longer waiting after Approve
    await adminSql(`update public.workflow_runs set status = 'completed' where id = $1`, [runs.done]);
    runs.blank = (await makeRunningRunRaw(ws, bound, { ...bind, rowId: o2 })).id;
    runs.standalone = (await makeRunningRunRaw(ws, plain, { stateKey: 'open' })).id;
    runs.vaultCarol = (await makeRunningRunRaw(ws, onVault, { tableId: vault.table.id, rowId: v1, stateKey: 'open' })).id;
    runs.vaultAlice = (await makeRunningRunRaw(ws, onVault, { tableId: vault.table.id, rowId: v1, stateKey: 'open' })).id;
    runs.bare = (await makeRunningRunRaw(ws, onVault, { tableId: bare.table.id, rowId: b1, stateKey: 'open' })).id;
    runs.scopedIn = (await makeRunningRunRaw(ws, onVault, { tableId: scoped.table.id, rowId: sIn, stateKey: 'open' })).id;
    runs.scopedOut = (await makeRunningRunRaw(ws, onVault, { tableId: scoped.table.id, rowId: sOut, stateKey: 'open' })).id;
    for (const k of ['bare', 'scopedIn', 'scopedOut']) await startedBy(runs[k], 'carol');
    await startedBy(runs.done, 'dave');
    await startedBy(runs.blank, 'dave');
    await startedBy(runs.standalone, 'dave');
    await startedBy(runs.vaultCarol, 'carol');
    await startedBy(runs.vaultAlice, 'alice');
  }, 90_000);

  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('a run that is no longer waiting still carries its record title', async () => {
    const items = await recent('dave');
    expect(titleOf(items, runs.done)).toBe('Inspection 40');
    expect(items.find((i) => i.id === runs.done)?.status).toBe('completed');
  });

  test('a blank title falls back to the display id; a standalone run has a null recordTitle (the key is always there)', async () => {
    const items = await recent('dave');
    expect(titleOf(items, runs.blank)).toMatch(/\d+$/);
    expect(titleOf(items, runs.blank)?.trim()).not.toBe('');
    const standalone = items.find((i) => i.id === runs.standalone);
    expect(standalone).toBeDefined();
    expect(standalone).toHaveProperty('recordTitle', null);
  });

  test('a caller who can read the run but not view its record gets no recordTitle', async () => {
    const carol = await recent('carol');
    expect(carol.map((i) => i.id)).toContain(runs.vaultCarol); // monitor_runs reads it
    expect(titleOf(carol, runs.vaultCarol)).toBeNull(); // no t:view on vault: the title is not hers to see
    expect(JSON.stringify(carol)).not.toContain('Vault record');
    // the owner may view the row: same run shape, title present
    expect(titleOf(await recent('alice'), runs.vaultAlice)).toBe('Vault record');
  });

  test('no title column and no view on the table: a monitor_runs caller gets null, not the display id (pins the view-action check)', async () => {
    const carol = await recent('carol');
    expect(carol.map((i) => i.id)).toContain(runs.bare);
    expect(titleOf(carol, runs.bare)).toBeNull();
  });

  test('a view scope that excludes the row gives a monitor_runs caller null; a row inside the scope gets its title (pins the row-predicate leg)', async () => {
    const carol = await recent('carol');
    expect(carol.map((i) => i.id)).toEqual(expect.arrayContaining([runs.scopedIn, runs.scopedOut]));
    expect(titleOf(carol, runs.scopedIn)).toBe('Scoped in');
    expect(titleOf(carol, runs.scopedOut)).toBeNull();
    expect(JSON.stringify(carol)).not.toContain('Scoped out');
  });
});

describe('[engine] [security] my tasks: a record archived while its run waits keeps its title, marked', () => {
  let t: TestApp;
  let ws: string;
  const runs: Record<string, string> = {};
  let rowIds: string[];

  const tasks = async (user: SeedUser): Promise<Page<TaskDTO>> => {
    const r = await as(user).get(`/v1/workspaces/${ws}/my-tasks`);
    expect(r.status).toBe(200);
    return r.body as Page<TaskDTO>;
  };

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { erin: 'member', dave: 'member' })).id;
    await addRole(ws, 'approver', []);
    await setRoleKeys(ws, 'erin', ['approver']);
    await setRoleKeys(ws, 'dave', ['approver']);
    const orders = await makeAccessTable(ws, 'orders', { stage: 'status', name: 'text' });
    await adminSql(`update public.data_tables set title_column_id = $2 where workspace_id = $1 and id = $3`, [ws, orders.columnsByKey.get('name')!.id, orders.table.id]);
    await setGrant(ws, orders.table.id, 'approver', ['view', 'edit'], {});
    const flow = await makeWorkflowFixture(ws, {
      status: 'published',
      states: ['submitted', 'approved'],
      transitions: [{ key: 'approve', allowedRoles: ['approver'], from: 'submitted', to: 'approved' }],
      bindTo: { tableId: orders.table.id, statusColumnKey: 'stage' },
    });
    rowIds = await insertAccessRows(orders, [
      { createdBy: SEED.users.alice, values: { name: 'Old inspection', stage: 'submitted' } },
      { createdBy: SEED.users.alice, values: { name: 'Live inspection', stage: 'submitted' } },
    ]);
    await adminSql(`update "${orders.schema}"."${orders.physicalName}" set archived_at = now() where id = $1`, [rowIds[0]]);
    runs.old = (await makeRunningRunRaw(ws, flow, { tableId: orders.table.id, rowId: rowIds[0], statusColumnId: orders.columnsByKey.get('stage')!.id, stateKey: 'submitted' })).id;
    runs.live = (await makeRunningRunRaw(ws, flow, { tableId: orders.table.id, rowId: rowIds[1], statusColumnId: orders.columnsByKey.get('stage')!.id, stateKey: 'submitted' })).id;
  }, 90_000);

  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('the Waiting list marks the archived record (archived) and leaves the live one alone', async () => {
    const byRun = new Map((await tasks('erin')).items.map((i) => [i.run.id, i.row]));
    expect(byRun.get(runs.old)).toEqual({ id: rowIds[0], title: '(archived) Old inspection' });
    expect(byRun.get(runs.live)).toEqual({ id: rowIds[1], title: 'Live inspection' });
  });
});

// Regression guard for the scan (memo, parallel checks, prefilter): 40 runs over two workflow versions, interleaved in time,
// walked in small pages so a page spans several scan batches. The expected ids and order come from the fixture, not from the code.
describe('[engine] my tasks and recent runs: a frozen list across several batches and two versions', () => {
  let t: TestApp;
  let ws: string;
  const expectedErin: string[] = [];
  const all: { id: string; minutesAgo: number }[] = [];

  const walk = async (user: SeedUser, path: 'my-tasks' | 'recent-runs', limit: number): Promise<string[]> => {
    const seen: string[] = [];
    let before: string | undefined;
    for (let i = 0; i < 50; i++) {
      const r = await as(user).get(`/v1/workspaces/${ws}/${path}`).query({ limit, ...(before ? { before } : {}) });
      expect(r.status).toBe(200);
      const p = r.body as Page<TaskDTO | RecentRunDTO>;
      seen.push(...p.items.map((x) => ('run' in x ? x.run.id : x.id)));
      if (!p.nextCursor) return seen;
      before = p.nextCursor;
    }
    throw new Error('paging did not end');
  };
  /** Triggers are off for the statement, so `updated_at` is exactly what the test names. */
  const setUpdated = async (runId: string, minutesAgo: number): Promise<void> => {
    const c = await adminClient();
    try {
      await c.query('begin');
      await c.query('set local session_replication_role = replica');
      await c.query(`update public.workflow_runs set updated_at = now() - ($2 || ' minutes')::interval where id = $1`, [runId, String(minutesAgo)]);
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
    ws = (await makeWorkspace('alice', { erin: 'member' })).id;
    await addRole(ws, 'approver', []);
    await setRoleKeys(ws, 'erin', ['approver']);
    const orders = await makeAccessTable(ws, 'orders', { stage: 'status', region: 'text' });
    await setGrant(ws, orders.table.id, 'approver', ['view', 'edit'], { edit: { '==': [{ var: 'row.region' }, 'south'] } });
    const flow = await makeWorkflowFixture(ws, {
      status: 'published',
      states: ['draft', 'submitted', 'approved'],
      transitions: [
        { key: 'submit', allowedRoles: ['clerk'], from: 'draft', to: 'submitted' },
        { key: 'approve', allowedRoles: ['approver'], from: 'submitted', to: 'approved' },
      ],
      bindTo: { tableId: orders.table.id, statusColumnKey: 'stage' },
    });
    const review = await makeWorkflowFixture(ws, { status: 'published', states: ['open', 'closed'], transitions: [{ key: 'close', allowedRoles: ['approver'] }] });
    expect((await as('alice').put(`/v1/workflows/${review.id}/access/approver`).send({ canStart: false, startCondition: null, canViewRuns: true, canDesign: false, canPublish: false })).status).toBe(200);
    const stage = orders.columnsByKey.get('stage')!.id;
    const erin: { id: string; minutesAgo: number }[] = [];
    for (let i = 0; i < 30; i++) {
      const region = i % 3 === 0 ? 'north' : 'south'; // north: outside erin's edit scope
      const stateKey = i % 4 === 0 ? 'draft' : 'submitted'; // draft: only a clerk may act
      const [rowId] = await insertAccessRows(orders, [{ createdBy: SEED.users.alice, values: { region, stage: stateKey } }]);
      const run = await makeRunningRunRaw(ws, flow, { tableId: orders.table.id, rowId, statusColumnId: stage, stateKey });
      const minutesAgo = 2 * i + 1;
      await setUpdated(run.id, minutesAgo);
      all.push({ id: run.id, minutesAgo });
      if (region === 'south' && stateKey === 'submitted') erin.push({ id: run.id, minutesAgo });
    }
    for (let j = 0; j < 10; j++) {
      const run = await makeRunningRunRaw(ws, review, { stateKey: 'open' });
      const minutesAgo = 6 * j + 2;
      await setUpdated(run.id, minutesAgo);
      all.push({ id: run.id, minutesAgo });
      erin.push({ id: run.id, minutesAgo });
    }
    expectedErin.push(...erin.sort((a, b) => a.minutesAgo - b.minutesAgo).map((r) => r.id));
    all.sort((a, b) => a.minutesAgo - b.minutesAgo);
  }, 120_000);

  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('erin: My tasks and Recent runs list exactly the fixture rows she can act on, newest activity first, across pages', async () => {
    expect(expectedErin).toHaveLength(25); // 15 bound (south, submitted) + 10 standalone
    expect(await walk('erin', 'my-tasks', 4)).toEqual(expectedErin);
    expect(await walk('erin', 'my-tasks', 200)).toEqual(expectedErin);
    expect(await walk('erin', 'recent-runs', 3)).toEqual(expectedErin);
  });

  test('owner: every run with a user transition, newest activity first, across pages', async () => {
    const ids = all.map((r) => r.id);
    expect(await walk('alice', 'my-tasks', 7)).toEqual(ids);
    expect(await walk('alice', 'recent-runs', 50)).toEqual(ids);
  });
});
