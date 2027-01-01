import { uuidv7 } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, grantPermissionRole, makeTable, makeWorkflowFixture, makeWorkspace, type WorkflowFixture } from '../support/factories';
import { as, http } from '../support/http';
import { addStatusColumnForTest } from '../support/query-fixture';
import { SEED } from '../support/tokens';

// MIG1-T4: no-timer adoption, the overdue flag, the overdue list and the timer restart. Tags `[engine]`, `[security]`.

jest.setTimeout(90_000);

let t: TestApp;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
  await closeAdminSql();
});

let ws: string;
let tableId: string;
let wf: WorkflowFixture;
let key: string;
let batchId: string;
const hoursAgo = (h: number): string => new Date(Date.now() - h * 3_600_000).toISOString();
const base = () => `/v1/workspaces/${ws}/migration`;
const bearer = () => ({ authorization: `Bearer ${key}` });

/** States draft -> review -> done; `approve` (review -> done) may not be done by whoever did `submit`... see fourEyes below. */
async function setup(opts: { requireAssignee?: boolean; fourEyes?: boolean; timer?: boolean } = {}): Promise<void> {
  ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member' })).id;
  tableId = (await makeTable(ws, 'alice', `ad_${uuidv7().slice(-8)}`, [colReq('text', { key: 'name' })])).id;
  await addStatusColumnForTest(tableId, 'stage', ['draft', 'review', 'approved', 'done']);
  wf = await makeWorkflowFixture(ws, {
    status: 'draft',
    states: ['draft', 'review', 'approved', 'done'],
    transitions: [
      { key: 'submit', allowedRoles: ['member'], from: 'draft', to: 'review' },
      { key: 'review_ok', allowedRoles: ['member'], from: 'review', to: 'approved', requireAssignee: opts.requireAssignee ?? false, fourEyes: opts.fourEyes ? { notActorOf: 'submit' } : null },
      { key: 'finish', allowedRoles: ['member'], from: 'approved', to: 'done', fourEyes: opts.fourEyes ? { notActorOf: 'review_ok' } : null },
    ],
    bindTo: { tableId, statusColumnKey: 'stage' },
  });
  if (opts.timer) {
    await adminSql(`insert into public.state_timers (workspace_id, version_id, state_id, key, after_minutes, action, transition_key) values ($1, $2, $3, 'nudge', 60, 'fire_transition', 'review_ok')`, [ws, wf.versionId, wf.states.review]);
  }
  await adminSql(`update public.states set kind = 'final' where workspace_id = $1 and id = $2`, [ws, wf.states.done]);
  await adminSql(`update public.workflow_versions set status = 'published', published_at = now() where workspace_id = $1 and id = $2`, [ws, wf.versionId]);
  await adminSql(`update public.workflows set published_version_id = $2 where id = $1`, [wf.id, wf.versionId]);
  expect((await as('alice').post(`${base()}/window`).send({ hours: 2 })).status).toBe(201);
  const k = await as('alice').post(`/v1/workspaces/${ws}/api-keys`).send({ name: 'import', scopes: ['migration:write'] });
  key = (k.body as { key: string }).key;
}
async function batch(kind: 'rows' | 'runs'): Promise<string> {
  const b = await http().post(`${base()}/batches`).set(bearer()).send({ key: `b-${uuidv7()}`, kind, tableId, source: 'legacy-a' });
  expect(b.status).toBe(201);
  return (b.body as { id: string }).id;
}
async function importRow(): Promise<string> {
  const id = uuidv7();
  const rb = await batch('rows');
  const r = await http().post(`${base()}/batches/${rb}/rows`).set(bearer()).send({ rows: [{ id, values: { name: 'r' } }] });
  expect(r.status).toBe(200);
  return id;
}
const adopt = (items: Record<string, unknown>[], extra: Record<string, unknown> = {}) =>
  http().post(`${base()}/batches/${batchId}/runs`).set(bearer()).send({ items, ...extra });
const item = (rowId: string, stateKey: string, more: Record<string, unknown> = {}) => ({ workflowId: wf.id, rowId, stateKey, startedAt: hoursAgo(48), ...more });
const count = async (q: string, p: unknown[] = [ws]): Promise<number> => (await adminSql<{ n: number }>(q, p))[0]!.n;
const reasons = (b: unknown): string[] => ((b as { details?: { items?: { reason: string }[] }; error?: { details?: { items?: { reason: string }[] } } }).details?.items ?? (b as { error?: { details?: { items?: { reason: string }[] } } }).error?.details?.items ?? []).map((i) => i.reason);


const bulkAdopt = (items: Record<string, unknown>[], extra: Record<string, unknown> = {}) =>
  http().post(`${base()}/batches/${batchId}/runs/bulk`).set(bearer()).send({ items, ...extra });
const minutesAgo = (m: number): string => new Date(Date.now() - m * 60_000).toISOString();
const timersOf = (rowId: string) =>
  adminSql<{ s: number; status: string }>(
    `select extract(epoch from (t.due_at - now()))::float s, t.status from public.run_timers t join public.workflow_runs r on r.id = t.run_id and r.workspace_id = t.workspace_id where r.workspace_id = $1 and r.row_id = $2 order by t.created_at`,
    [ws, rowId],
  );
const flagOf = async (rowId: string) =>
  (await adminSql<{ migration_overdue: boolean; since_s: number | null }>(
    `select migration_overdue, extract(epoch from (now() - overdue_since))::float since_s from public.migration_adoptions where workspace_id = $1 and row_id = $2`,
    [ws, rowId],
  ))[0]!;
const runIdOf = async (rowId: string): Promise<string> => (await adminSql<{ id: string }>(`select id from public.workflow_runs where workspace_id = $1 and row_id = $2`, [ws, rowId]))[0]!.id;

describe('[engine] no-timer adoption and the overdue flag', () => {
  beforeEach(async () => {
    await setup({ timer: true });
    batchId = await batch('runs');
  });

  test('policy_none_creates_no_timers', async () => {
    const a = await importRow();
    const b = await importRow();
    expect((await adopt([item(a, 'review')], { timerPolicy: 'none' })).status).toBe(200);
    expect((await bulkAdopt([item(b, 'review')], { timerPolicy: 'none' })).status).toBe(200);
    expect(await count(`select count(*)::int n from public.run_timers where workspace_id = $1`)).toBe(0);
    expect((await flagOf(a)).migration_overdue).toBe(false);
    expect((await flagOf(b)).migration_overdue).toBe(false);
  });

  test('policy none wins over overduePolicy hold: no timers and no flag', async () => {
    const a = await importRow();
    expect((await adopt([item(a, 'review', { overduePolicy: 'hold' })], { timerPolicy: 'none' })).status).toBe(200);
    expect(await count(`select count(*)::int n from public.run_timers where workspace_id = $1`)).toBe(0);
    expect((await flagOf(a)).migration_overdue).toBe(false);
  });

  test('hold_overdue_sets_flag_and_no_timers (single and bulk path)', async () => {
    const a = await importRow();
    const b = await importRow();
    // entered 3 hours ago, the timer is 60 minutes: due 2 hours ago
    expect((await adopt([item(a, 'review', { stateEnteredAt: minutesAgo(180), overduePolicy: 'hold' })])).status).toBe(200);
    expect((await bulkAdopt([item(b, 'review', { stateEnteredAt: minutesAgo(180), overduePolicy: 'hold' })])).status).toBe(200);
    for (const row of [a, b]) {
      expect(await timersOf(row)).toHaveLength(0);
      const f = await flagOf(row);
      expect(f.migration_overdue).toBe(true);
      // overdue_since is the earliest due time: entered + 60 minutes = 120 minutes ago
      expect(f.since_s).toBeGreaterThan(119 * 60);
      expect(f.since_s).toBeLessThan(121 * 60);
    }
  });

  test('hold_not_overdue_keeps_original_clock', async () => {
    const a = await importRow();
    const b = await importRow();
    // entered 10 minutes ago: due in 50 minutes
    expect((await adopt([item(a, 'review', { stateEnteredAt: minutesAgo(10), overduePolicy: 'hold' })])).status).toBe(200);
    expect((await bulkAdopt([item(b, 'review', { stateEnteredAt: minutesAgo(10), overduePolicy: 'hold' })])).status).toBe(200);
    for (const row of [a, b]) {
      const t = await timersOf(row);
      expect(t).toHaveLength(1);
      expect(t[0]!.s).toBeGreaterThan(48 * 60);
      expect(t[0]!.s).toBeLessThan(51 * 60);
      expect((await flagOf(row)).migration_overdue).toBe(false);
    }
  });

  test('hold with a timer exactly due now is overdue; one due a minute ahead is not (boundary)', async () => {
    const a = await importRow();
    const b = await importRow();
    expect((await adopt([item(a, 'review', { stateEnteredAt: minutesAgo(61), overduePolicy: 'hold' })])).status).toBe(200);
    expect((await adopt([item(b, 'review', { stateEnteredAt: minutesAgo(59), overduePolicy: 'hold' })])).status).toBe(200);
    expect((await flagOf(a)).migration_overdue).toBe(true);
    expect((await flagOf(b)).migration_overdue).toBe(false);
  });

  test('fire_default_unchanged: an overdue timer is due now and the run is not flagged', async () => {
    const a = await importRow();
    const b = await importRow();
    expect((await adopt([item(a, 'review')])).status).toBe(200);
    expect((await bulkAdopt([item(b, 'review', { overduePolicy: 'fire' })])).status).toBe(200);
    for (const row of [a, b]) {
      const t = await timersOf(row);
      expect(t).toHaveLength(1);
      expect(t[0]!.s).toBeLessThanOrEqual(1);
      expect((await flagOf(row)).migration_overdue).toBe(false);
    }
  });

  test('hold with from_adoption never counts as overdue: timers run from now', async () => {
    const a = await importRow();
    expect((await adopt([item(a, 'review', { overduePolicy: 'hold' })], { timerPolicy: 'from_adoption' })).status).toBe(200);
    const t = await timersOf(a);
    expect(t).toHaveLength(1);
    expect(t[0]!.s).toBeGreaterThan(3000);
    expect((await flagOf(a)).migration_overdue).toBe(false);
  });

  test('a final state or a state with no timers is never flagged', async () => {
    const a = await importRow();
    const b = await importRow();
    expect((await adopt([item(a, 'done', { overduePolicy: 'hold' })])).status).toBe(200);
    expect((await adopt([item(b, 'approved', { overduePolicy: 'hold' })])).status).toBe(200);
    expect((await flagOf(a)).migration_overdue).toBe(false);
    expect((await flagOf(b)).migration_overdue).toBe(false);
  });

  test('an unknown overduePolicy or timer policy is refused', async () => {
    const a = await importRow();
    expect((await adopt([item(a, 'review', { overduePolicy: 'later' })])).status).toBe(422);
    expect((await adopt([item(a, 'review')], { timerPolicy: 'never' })).status).toBe(422);
    expect(await count(`select count(*)::int n from public.workflow_runs where workspace_id = $1`)).toBe(0);
  });
});

describe('[engine] the overdue queue and the timer restart', () => {
  const rows: string[] = [];
  const overdueUrl = (q = '') => `/v1/workspaces/${ws}/migration/overdue${q}`;
  beforeEach(async () => {
    await setup({ timer: true });
    batchId = await batch('runs');
    rows.length = 0;
    // three overdue runs, entered 5, 4 and 3 hours ago (oldest first), and one not overdue
    for (const h of [5, 4, 3]) {
      const r = await importRow();
      rows.push(r);
      expect((await adopt([item(r, 'review', { stateEnteredAt: minutesAgo(h * 60), overduePolicy: 'hold' })])).status).toBe(200);
    }
    const ok = await importRow();
    rows.push(ok);
    expect((await adopt([item(ok, 'review', { stateEnteredAt: minutesAgo(5), overduePolicy: 'hold' })])).status).toBe(200);
  });

  test('overdue_list_filters_and_paginates', async () => {
    const all = await as('alice').get(overdueUrl());
    expect(all.status).toBe(200);
    const body = all.body as { items: { runId: string; rowId: string; workflowId: string; tableId: string; stateKey: string; overdueSince: string }[]; cursor: string | null };
    expect(body.items.map((i) => i.rowId)).toEqual([rows[0], rows[1], rows[2]]); // oldest overdue first; the not-overdue run is absent
    expect(body.items[0]).toMatchObject({ workflowId: wf.id, tableId, stateKey: 'review' });
    expect(body.cursor).toBeNull();
    // pagination
    const p1 = await as('alice').get(overdueUrl('?limit=2'));
    const b1 = p1.body as { items: { rowId: string }[]; cursor: string | null };
    expect(b1.items.map((i) => i.rowId)).toEqual([rows[0], rows[1]]);
    expect(b1.cursor).not.toBeNull();
    const p2 = await as('alice').get(overdueUrl(`?limit=2&cursor=${encodeURIComponent(b1.cursor!)}`));
    const b2 = p2.body as { items: { rowId: string }[]; cursor: string | null };
    expect(b2.items.map((i) => i.rowId)).toEqual([rows[2]]);
    expect(b2.cursor).toBeNull();
    // filters: minAgeHours counts from overdue_since (due 4, 3 and 2 hours ago)
    const aged = await as('alice').get(overdueUrl('?minAgeHours=3'));
    expect((aged.body as { items: { rowId: string }[] }).items.map((i) => i.rowId)).toEqual([rows[0], rows[1]]);
    const none = await as('alice').get(overdueUrl('?minAgeHours=48'));
    expect((none.body as { items: unknown[] }).items).toEqual([]);
    const wrongWf = await as('alice').get(overdueUrl(`?workflowId=${uuidv7()}`));
    expect((wrongWf.body as { items: unknown[] }).items).toEqual([]);
    const wrongTable = await as('alice').get(overdueUrl(`?tableId=${uuidv7()}`));
    expect((wrongTable.body as { items: unknown[] }).items).toEqual([]);
    const right = await as('alice').get(overdueUrl(`?workflowId=${wf.id}&tableId=${tableId}`));
    expect((right.body as { items: unknown[] }).items).toHaveLength(3);
  });

  test('the list refuses a bad cursor, a bad limit and a caller without the permission', async () => {
    expect((await as('alice').get(overdueUrl('?cursor=not-a-cursor'))).status).toBe(422);
    expect((await as('alice').get(overdueUrl('?limit=0'))).status).toBe(422);
    expect((await as('alice').get(overdueUrl('?limit=1000'))).status).toBe(422);
    expect((await as('alice').get(overdueUrl('?minAgeHours=-1'))).status).toBe(422);
    expect((await as('bob').get(overdueUrl())).status).toBe(403);
    expect((await http().get(overdueUrl())).status).toBe(401);
    expect((await http().get(overdueUrl()).set(bearer())).status).toBeGreaterThanOrEqual(401); // the migration key is not a user
  });

  test('restart_timers_requires_permission (403 without it, nothing changes)', async () => {
    const runId = await runIdOf(rows[0]!);
    const r = await as('bob').post(`/v1/runs/${runId}/migration/restart-timers`).send({});
    expect(r.status).toBe(403);
    expect(await timersOf(rows[0]!)).toHaveLength(0);
    expect((await flagOf(rows[0]!)).migration_overdue).toBe(true);
  });

  test('restart_timers_schedules_from_now_and_clears_flag', async () => {
    const runId = await runIdOf(rows[0]!);
    const r = await as('alice').post(`/v1/runs/${runId}/migration/restart-timers`).send({});
    expect(r.status).toBe(200);
    const t = await timersOf(rows[0]!);
    expect(t).toHaveLength(1);
    expect(t[0]!.s).toBeGreaterThan(58 * 60); // 60 minutes from now, not from the original start
    expect(t[0]!.s).toBeLessThan(61 * 60);
    expect((await flagOf(rows[0]!)).migration_overdue).toBe(false);
    const after = await as('alice').get(overdueUrl());
    expect((after.body as { items: { rowId: string }[] }).items.map((i) => i.rowId)).toEqual([rows[1], rows[2]]);
  });

  test('restart_logs_history_with_actor', async () => {
    const runId = await runIdOf(rows[0]!);
    expect((await as('alice').post(`/v1/runs/${runId}/migration/restart-timers`).send({})).status).toBe(200);
    const h = await adminSql<{ kind: string; actor_kind: string; actor_id: string }>(
      `select kind, actor_kind, actor_id from public.run_history where workspace_id = $1 and run_id = $2 and kind = 'timers_restarted'`,
      [ws, runId],
    );
    expect(h).toEqual([{ kind: 'timers_restarted', actor_kind: 'user', actor_id: SEED.users.alice }]);
  });

  test('restart on a run that is not flagged is a conflict, and a second restart too', async () => {
    const notFlagged = await runIdOf(rows[3]!);
    expect((await as('alice').post(`/v1/runs/${notFlagged}/migration/restart-timers`).send({})).status).toBe(409);
    const runId = await runIdOf(rows[0]!);
    expect((await as('alice').post(`/v1/runs/${runId}/migration/restart-timers`).send({})).status).toBe(200);
    expect((await as('alice').post(`/v1/runs/${runId}/migration/restart-timers`).send({})).status).toBe(409);
    expect(await timersOf(rows[0]!)).toHaveLength(1); // not scheduled twice
  });

  test('restart on an unknown run is a 404 and never leaks another workspace', async () => {
    expect((await as('alice').post(`/v1/runs/${uuidv7()}/migration/restart-timers`).send({})).status).toBe(404);
  });

  test('a restart fires nothing: no events, jobs or notifications', async () => {
    const runId = await runIdOf(rows[0]!);
    const q = (t: string) => count(`select count(*)::int n from public.${t} where workspace_id = $1`);
    const before = [await q('events'), await q('jobs'), await q('notifications')];
    expect((await as('alice').post(`/v1/runs/${runId}/migration/restart-timers`).send({})).status).toBe(200);
    expect([await q('events'), await q('jobs'), await q('notifications')]).toEqual(before);
  });

  const listed = async (): Promise<string[]> => ((await as('alice').get(overdueUrl())).body as { items: { rowId: string }[] }).items.map((i) => i.rowId);

  test('a transition clears the flag: not listed, restart is a 409 and schedules nothing twice', async () => {
    const runId = await runIdOf(rows[0]!);
    expect((await as('alice').post(`/v1/runs/${runId}/transitions/review_ok`).send({ input: {} })).status).toBe(200);
    expect((await flagOf(rows[0]!)).migration_overdue).toBe(false);
    expect(await listed()).toEqual([rows[1], rows[2]]);
    const before = await timersOf(rows[0]!);
    expect((await as('alice').post(`/v1/runs/${runId}/migration/restart-timers`).send({})).status).toBe(409);
    expect(await timersOf(rows[0]!)).toEqual(before);
  });

  test('a cancelled run is cleared and refused', async () => {
    const runId = await runIdOf(rows[0]!);
    expect((await as('alice').post(`/v1/runs/${runId}/cancel`).send({})).status).toBe(200);
    expect((await flagOf(rows[0]!)).migration_overdue).toBe(false);
    expect(await listed()).toEqual([rows[1], rows[2]]);
    expect((await as('alice').post(`/v1/runs/${runId}/migration/restart-timers`).send({})).status).toBe(409);
    expect(await timersOf(rows[0]!)).toHaveLength(0);
  });

  test('a flagged run that is no longer running is refused and not listed (flag forced, as a belt check)', async () => {
    const runId = await runIdOf(rows[1]!);
    await adminSql(`update public.workflow_runs set status = 'completed', completed_at = now() where workspace_id = $1 and id = $2`, [ws, runId]);
    expect((await flagOf(rows[1]!)).migration_overdue).toBe(true);
    expect(await listed()).toEqual([rows[0], rows[2]]);
    expect((await as('alice').post(`/v1/runs/${runId}/migration/restart-timers`).send({})).status).toBe(409);
  });

  test('a flagged run whose state differs from the adoption state is refused (belt check)', async () => {
    const runId = await runIdOf(rows[1]!);
    await adminSql(`update public.workflow_runs set current_state_id = $3 where workspace_id = $1 and id = $2`, [ws, runId, wf.states.approved]);
    expect((await as('alice').post(`/v1/runs/${runId}/migration/restart-timers`).send({})).status).toBe(409);
    expect(await timersOf(rows[1]!)).toHaveLength(0);
  });

  test('a run of another workspace is a 404 for a caller who is not a member, and the migration key is refused', async () => {
    const runId = await runIdOf(rows[0]!);
    const other = (await makeWorkspace('dave')).id;
    expect(other).not.toBe(ws);
    expect((await as('dave').post(`/v1/runs/${runId}/migration/restart-timers`).send({})).status).toBe(404);
    expect((await as('dave').get(`/v1/workspaces/${ws}/migration/overdue`)).status).toBe(404);
    expect((await flagOf(rows[0]!)).migration_overdue).toBe(true);
    const viaKey = await http().post(`/v1/runs/${runId}/migration/restart-timers`).set(bearer()).send({});
    expect([401, 403]).toContain(viaKey.status);
    expect((await flagOf(rows[0]!)).migration_overdue).toBe(true);
  });

  test('a member granted migration_overdue_manage can list and restart', async () => {
    await grantPermissionRole(ws, 'bob', 'overdue_mgr', ['migration_overdue_manage']);
    expect((await as('bob').get(overdueUrl())).status).toBe(200);
    const runId = await runIdOf(rows[0]!);
    expect((await as('bob').post(`/v1/runs/${runId}/migration/restart-timers`).send({})).status).toBe(200);
    expect((await flagOf(rows[0]!)).migration_overdue).toBe(false);
    expect(await timersOf(rows[0]!)).toHaveLength(1);
  });

  test('a held run moved by a delta is no longer overdue: not listed, restart is 409 not_overdue, no timer scheduled twice (MIG1-T3)', async () => {
    const runId = await runIdOf(rows[0]!);
    expect((await flagOf(rows[0]!)).migration_overdue).toBe(true);
    const moved = await adopt([item(rows[0]!, 'approved', { stateEnteredAt: minutesAgo(30) })]);
    expect(moved.status).toBe(200);
    expect((moved.body as { moved: number }).moved).toBe(1);
    const f = await flagOf(rows[0]!);
    expect(f.migration_overdue).toBe(false);
    expect(f.since_s).toBeNull();
    const list = await as('alice').get(overdueUrl());
    expect((list.body as { items: { rowId: string }[] }).items.map((x) => x.rowId)).toEqual([rows[1], rows[2]]);
    const r = await as('alice').post(`/v1/runs/${runId}/migration/restart-timers`).send({});
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).toContain('not_overdue');
    expect(await timersOf(rows[0]!)).toHaveLength(0);
  });

  test('a delta move into a state whose timer is already due holds it again (bulk path)', async () => {
    const runId = await runIdOf(rows[1]!);
    expect((await bulkAdopt([item(rows[1]!, 'approved', { stateEnteredAt: minutesAgo(30) })])).status).toBe(200);
    expect((await flagOf(rows[1]!)).migration_overdue).toBe(false);
    const back = await bulkAdopt([item(rows[1]!, 'review', { stateEnteredAt: minutesAgo(180), overduePolicy: 'hold' })]);
    expect(back.status).toBe(200);
    const f = await flagOf(rows[1]!);
    expect(f.migration_overdue).toBe(true);
    expect(f.since_s).toBeGreaterThan(119 * 60);
    expect(await timersOf(rows[1]!)).toHaveLength(0);
    expect((await as('alice').post(`/v1/runs/${runId}/migration/restart-timers`).send({})).status).toBe(200);
    expect(await timersOf(rows[1]!)).toHaveLength(1);
  });
});
