import { uuidv7 } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminClient, adminSql, closeAdminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflowFixture, makeWorkspace, type WorkflowFixture } from '../support/factories';
import { as, http } from '../support/http';
import { relOf } from '../support/physical';
import { addStatusColumnForTest } from '../support/query-fixture';
import { SEED } from '../support/tokens';

// MIG1-T3: an adopted run moves to another state on a delta (the single and the bulk route). The run and the row must carry migration
// history only; otherwise the move is refused (`user_modified`), never silently overwritten. A move fires nothing. Synthetic fixtures only.
// Tags `[engine]`, `[migration]`, `[security]`.

jest.setTimeout(120_000);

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
const STATES = ['draft', 'review', 'approved', 'done', 'escalated'];

async function setup(): Promise<void> {
  ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member' })).id;
  tableId = (await makeTable(ws, 'alice', `mv_${uuidv7().slice(-8)}`, [colReq('text', { key: 'name' }), colReq('number', { key: 'qty' })])).id;
  await addStatusColumnForTest(tableId, 'stage', STATES);
  wf = await makeWorkflowFixture(ws, {
    status: 'draft',
    states: STATES,
    transitions: [
      { key: 'submit', allowedRoles: ['member'], from: 'draft', to: 'review' },
      { key: 'review_ok', allowedRoles: ['member'], from: 'review', to: 'approved', fourEyes: { notActorOf: 'submit' } },
      { key: 'finish', allowedRoles: ['member'], from: 'approved', to: 'done' },
      { key: 'escalate', allowedRoles: ['member'], from: 'draft', to: 'escalated' },
      { key: 'resolve', allowedRoles: ['member'], from: 'escalated', to: 'done', requireAssignee: true },
    ],
    bindTo: { tableId, statusColumnKey: 'stage' },
  });
  await adminSql(`insert into public.state_timers (workspace_id, version_id, state_id, key, after_minutes, action, transition_key) values ($1, $2, $3, 'nudge', 60, 'fire_transition', 'review_ok')`, [ws, wf.versionId, wf.states.review]);
  await adminSql(`insert into public.state_timers (workspace_id, version_id, state_id, key, after_minutes, action, transition_key) values ($1, $2, $3, 'chase', 120, 'fire_transition', 'finish')`, [ws, wf.versionId, wf.states.approved]);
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
async function importRow(qty = 1): Promise<string> {
  const id = uuidv7();
  const rb = await batch('rows');
  expect((await http().post(`${base()}/batches/${rb}/rows`).set(bearer()).send({ rows: [{ id, values: { name: 'r', qty } }] })).status).toBe(200);
  return id;
}
const item = (rowId: string, stateKey: string, more: Record<string, unknown> = {}) => ({ workflowId: wf.id, rowId, stateKey, startedAt: hoursAgo(48), ...more });
const count = async (q: string, p: unknown[] = [ws]): Promise<number> => (await adminSql<{ n: number }>(q, p))[0]!.n;
const reasons = (b: unknown): string[] => ((b as { details?: { items?: { reason: string }[] }; error?: { details?: { items?: { reason: string }[] } } }).details?.items ?? (b as { error?: { details?: { items?: { reason: string }[] } } }).error?.details?.items ?? []).map((i) => i.reason);

/** One item through the route under test, as `{ status: 'adopted' | 'moved' | 'unchanged' | 'refused', reason? }`. */
type Outcome = { http: number; status: string; reason?: string };
type Route = 'single' | 'bulk';
async function send(route: Route, items: Record<string, unknown>[], extra: Record<string, unknown> = {}): Promise<Outcome[]> {
  if (route === 'bulk') {
    const r = await http().post(`${base()}/batches/${batchId}/runs/bulk`).set(bearer()).send({ items, ...extra });
    expect(r.status).toBe(200);
    return (r.body as { results: { status: string; reason?: string }[] }).results.map((x) => ({ http: 200, ...x }));
  }
  const r = await http().post(`${base()}/batches/${batchId}/runs`).set(bearer()).send({ items, ...extra });
  if (r.status !== 200) return reasons(r.body).map((reason) => ({ http: r.status, status: 'refused', reason }));
  const b = r.body as { adopted: number; unchanged: number; moved: number };
  return items.map(() => ({ http: 200, status: b.moved > 0 ? 'moved' : b.adopted > 0 ? 'adopted' : 'unchanged' }));
}
async function runOf(rowId: string): Promise<{ id: string; status: string; current_state_id: string; completed_at: Date | null; lock_version: number }> {
  return (await adminSql<{ id: string; status: string; current_state_id: string; completed_at: Date | null; lock_version: number }>(
    `select id, status, current_state_id, completed_at, lock_version from public.workflow_runs where workspace_id = $1 and row_id = $2`,
    [ws, rowId],
  ))[0]!;
}
async function stageOf(rowId: string): Promise<string> {
  const col = (await adminSql<{ phys: string }>(`select physical_name phys from public.data_columns where table_id = $1 and key = 'stage'`, [tableId]))[0]!.phys;
  return (await adminSql<{ v: string }>(`select "${col}" v from ${await relOf(adminSql, tableId)} where id = $1`, [rowId]))[0]!.v;
}
const timersOf = (runId: string) => adminSql<{ timer_id: string; status: string }>(`select timer_id, status from public.run_timers where workspace_id = $1 and run_id = $2 order by created_at, id`, [ws, runId]);
const effects = async () => ({
  events: await count(`select count(*)::int n from public.events where workspace_id = $1`),
  jobs: await count(`select count(*)::int n from public.jobs where workspace_id = $1`),
  notes: await count(`select count(*)::int n from public.notifications where workspace_id = $1`),
  ledger: await count(`select count(*)::int n from public.ledger_entries where workspace_id = $1`).catch(() => 0),
});

describe.each(['single', 'bulk'] as const)('[engine] moving an adopted run (%s route)', (route) => {
  beforeEach(async () => {
    await setup();
    batchId = await batch('runs');
  });

  test('move_adopted_run_to_new_state', async () => {
    const rowId = await importRow();
    expect((await send(route, [item(rowId, 'draft', { assignees: [SEED.users.bob] })]))[0]!.status).toBe('adopted');
    const before = await runOf(rowId);
    const r = await send(route, [item(rowId, 'approved', { assignees: [SEED.users.carol], priorActors: [{ transitionKey: 'submit', userId: SEED.users.bob }] })]);
    expect(r[0]!.status).toBe('moved');
    const run = await runOf(rowId);
    expect(run.id).toBe(before.id);
    expect(run.status).toBe('running');
    expect(run.current_state_id).toBe(wf.states.approved);
    expect(await stageOf(rowId)).toBe('approved');
    expect(await count(`select count(*)::int n from public.workflow_runs where workspace_id = $1 and row_id = $2`, [ws, rowId])).toBe(1);
    expect((await adminSql<{ state_key: string }>(`select state_key from public.migration_adoptions where workspace_id = $1 and run_id = $2`, [ws, run.id]))[0]!.state_key).toBe('approved');
    // one extra `migrated` entry carrying the move; the adoption's own entry is untouched
    const moves = await adminSql<{ from_state_id: string; to_state_id: string; changes: { move: { from: string; to: string } } }>(
      `select from_state_id, to_state_id, changes from public.run_history where workspace_id = $1 and run_id = $2 and kind = 'migrated' and changes ? 'move'`,
      [ws, run.id],
    );
    expect(moves).toHaveLength(1);
    expect(moves[0]!.changes.move).toEqual({ from: 'draft', to: 'approved' });
    expect(moves[0]!.from_state_id).toBe(wf.states.draft);
    expect(moves[0]!.to_state_id).toBe(wf.states.approved);
    expect(await count(`select count(*)::int n from public.run_history where workspace_id = $1 and run_id = $2 and kind = 'migrated' and transition_key is null`, [ws, run.id])).toBe(2);
    // the new state's people replace the old state's assignees, and the earlier actor is on record once
    expect((await adminSql<{ user_id: string }>(`select user_id from public.row_assignees where workspace_id = $1 and row_id = $2`, [ws, rowId])).map((x) => x.user_id)).toEqual([SEED.users.carol]);
    expect(await count(`select count(*)::int n from public.run_history where workspace_id = $1 and run_id = $2 and transition_key = 'submit'`, [ws, run.id])).toBe(1);
    // the status write is migration-origin history, linked to the run
    expect(await count(`select count(*)::int n from public.row_history where workspace_id = $1 and row_id = $2 and origin <> 'migration'`, [ws, rowId])).toBe(0);
    // and to a final state: the run completes; back out of it: it runs again
    expect((await send(route, [item(rowId, 'done')]))[0]!.status).toBe('moved');
    const done = await runOf(rowId);
    expect(done.status).toBe('completed');
    expect(done.completed_at).not.toBeNull();
    expect((await send(route, [item(rowId, 'review', { priorActors: [{ transitionKey: 'submit', userId: SEED.users.bob }] })]))[0]!.status).toBe('moved');
    const again = await runOf(rowId);
    expect(again.status).toBe('running');
    expect(again.completed_at).toBeNull();
    expect(await stageOf(rowId)).toBe('review');
  });

  test('move_fires_nothing', async () => {
    const rowId = await importRow();
    expect((await send(route, [item(rowId, 'review', { priorActors: [{ transitionKey: 'submit', userId: SEED.users.bob }] })]))[0]!.status).toBe('adopted');
    const before = await effects();
    const outbox = await count(`select count(*)::int n from public.run_history where workspace_id = $1 and kind in ('transition', 'step', 'timer', 'signal')`);
    expect((await send(route, [item(rowId, 'approved', { priorActors: [{ transitionKey: 'submit', userId: SEED.users.bob }] })]))[0]!.status).toBe('moved');
    expect(await effects()).toEqual(before);
    expect(await count(`select count(*)::int n from public.run_history where workspace_id = $1 and kind in ('transition', 'step', 'timer', 'signal')`)).toBe(outbox);
  });

  test('move_reschedules_timers', async () => {
    const rowId = await importRow();
    expect((await send(route, [item(rowId, 'review', { priorActors: [{ transitionKey: 'submit', userId: SEED.users.bob }] })]))[0]!.status).toBe('adopted');
    const run = await runOf(rowId);
    const first = await timersOf(run.id);
    expect(first).toHaveLength(1);
    expect(first[0]!.status).toBe('pending');
    // to `approved`: the review timer is cancelled and the approved state's timer is scheduled
    expect((await send(route, [item(rowId, 'approved', { stateEnteredAt: hoursAgo(1), priorActors: [{ transitionKey: 'submit', userId: SEED.users.bob }] })]))[0]!.status).toBe('moved');
    const second = await timersOf(run.id);
    expect(second.map((x) => x.status)).toEqual(['cancelled', 'pending']);
    expect(second[1]!.timer_id).not.toBe(second[0]!.timer_id);
    // to a final state: nothing stays pending
    expect((await send(route, [item(rowId, 'done')]))[0]!.status).toBe('moved');
    expect((await timersOf(run.id)).filter((x) => x.status === 'pending')).toHaveLength(0);
  });

  test('move_refused_after_user_edit', async () => {
    const rowId = await importRow();
    expect((await send(route, [item(rowId, 'draft')]))[0]!.status).toBe('adopted');
    const cur = await as('alice').get(`/v1/tables/${tableId}/rows/${rowId}`);
    expect((await as('alice').patch(`/v1/tables/${tableId}/rows/${rowId}`).send({ values: { name: 'by-user' }, expectedVersion: cur.body.row.version })).status).toBe(200);
    const before = await runOf(rowId);
    const hist = await count(`select count(*)::int n from public.run_history where workspace_id = $1`);
    const r = await send(route, [item(rowId, 'review')]);
    expect(r[0]).toMatchObject({ status: 'refused', reason: 'user_modified' });
    if (route === 'single') expect(r[0]!.http).toBe(409);
    expect(await runOf(rowId)).toEqual(before);
    expect(await stageOf(rowId)).toBe('draft');
    expect(await count(`select count(*)::int n from public.run_history where workspace_id = $1`)).toBe(hist);
    expect(await count(`select count(*)::int n from public.migration_adoptions where workspace_id = $1 and state_key = 'draft'`)).toBe(1);
  });

  test('move_refused_after_user_transition', async () => {
    const rowId = await importRow();
    expect((await send(route, [item(rowId, 'draft')]))[0]!.status).toBe('adopted');
    const run = await runOf(rowId);
    const done = await as('bob').post(`/v1/runs/${run.id}/transitions/submit`).send({ input: {} });
    expect(done.status).toBeLessThan(300);
    const after = await runOf(rowId);
    expect(after.current_state_id).toBe(wf.states.review);
    const r = await send(route, [item(rowId, 'approved', { priorActors: [{ transitionKey: 'submit', userId: SEED.users.bob }] })]);
    expect(r[0]).toMatchObject({ status: 'refused', reason: 'user_modified' });
    expect(await runOf(rowId)).toEqual(after);
    // a re-send of the state the adoption recorded is the idempotent re-run: unchanged, whatever happened since
    expect((await send(route, [item(rowId, 'draft')]))[0]!.status).toBe('unchanged');
  });

  test('move_same_state_is_unchanged', async () => {
    const rowId = await importRow();
    expect((await send(route, [item(rowId, 'review', { priorActors: [{ transitionKey: 'submit', userId: SEED.users.bob }] })]))[0]!.status).toBe('adopted');
    const run = await runOf(rowId);
    const hist = await count(`select count(*)::int n from public.run_history where workspace_id = $1`);
    const timers = await timersOf(run.id);
    expect((await send(route, [item(rowId, 'review', { priorActors: [{ transitionKey: 'submit', userId: SEED.users.bob }] })]))[0]!.status).toBe('unchanged');
    expect(await runOf(rowId)).toEqual(run);
    expect(await count(`select count(*)::int n from public.run_history where workspace_id = $1`)).toBe(hist);
    expect(await timersOf(run.id)).toEqual(timers);
  });

  test('a move that is not valid for the new state is refused and leaves the run alone', async () => {
    const rowId = await importRow();
    expect((await send(route, [item(rowId, 'draft')]))[0]!.status).toBe('adopted');
    const before = await runOf(rowId);
    // `approved` is reached through `submit`, which has a four-eyes follow-up: the actor of `submit` is required
    expect((await send(route, [item(rowId, 'approved')]))[0]).toMatchObject({ status: 'refused', reason: 'prior_actor_required' });
    expect((await send(route, [item(rowId, 'nowhere')]))[0]).toMatchObject({ status: 'refused', reason: 'unknown_state' });
    expect(await runOf(rowId)).toEqual(before);
    expect(await stageOf(rowId)).toBe('draft');
  });
});

describe('[engine] moving runs in a bulk call', () => {
  beforeEach(async () => {
    await setup();
    batchId = await batch('runs');
  });

  test('a refused move does not stop the others', async () => {
    const [a, b, c] = [await importRow(), await importRow(), await importRow()];
    const bob = { priorActors: [{ transitionKey: 'submit', userId: SEED.users.bob }] };
    const adopt = await http().post(`${base()}/batches/${batchId}/runs/bulk`).set(bearer()).send({ items: [item(a, 'draft'), item(b, 'draft'), item(c, 'draft')] });
    expect(adopt.status).toBe(200);
    const cur = await as('alice').get(`/v1/tables/${tableId}/rows/${b}`);
    expect((await as('alice').patch(`/v1/tables/${tableId}/rows/${b}`).send({ values: { name: 'by-user' }, expectedVersion: cur.body.row.version })).status).toBe(200);
    const r = await http().post(`${base()}/batches/${batchId}/runs/bulk`).set(bearer()).send({ items: [item(a, 'review', bob), item(b, 'review', bob), item(c, 'draft'), item(await importRow(), 'review', bob)] });
    expect(r.status).toBe(200);
    expect((r.body as { results: unknown[] }).results).toEqual([
      { rowId: a, status: 'moved' },
      { rowId: b, status: 'refused', reason: 'user_modified' },
      { rowId: c, status: 'unchanged' },
      expect.objectContaining({ status: 'adopted' }),
    ]);
    expect(r.body).toMatchObject({ adopted: 1, moved: 1, unchanged: 1, refused: 1 });
    expect(await stageOf(a)).toBe('review');
    expect(await stageOf(b)).toBe('draft');
  });

  test('a status write the row writer refuses hands the adoption back and leaves that run as it was', async () => {
    const [zero, ok] = [await importRow(0), await importRow(1)];
    const adopted = await http().post(`${base()}/batches/${batchId}/runs/bulk`).set(bearer()).send({ items: [item(zero, 'draft'), item(ok, 'draft')] });
    expect(adopted.status).toBe(200);
    const firstBatch = batchId;
    batchId = await batch('runs'); // the move comes in a later batch: the adoption must go back to the first one
    // from now on a write of a row with qty <= 0 is refused, the status write of a move included
    const c = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key: `positive_${uuidv7().slice(-6)}`, name: 'positive', kind: 'expression' });
    const rule = (c.body as { rule: { id: string; key: string } }).rule;
    const def = { inputs: { val: { type: 'number', required: true } }, params: {}, body: { '>': [{ var: 'val' }, 0] }, output: { type: 'boolean' }, tests: [{ name: 'one', input: { val: 1 }, expect: true }] };
    expect((await as('alice').put(`/v1/workspaces/${ws}/rules/${rule.id}/draft`).send(def)).status).toBe(200);
    expect((await as('alice').post(`/v1/workspaces/${ws}/rules/${rule.id}/publish`).send({ effectiveFrom: '2020-01-01' })).status).toBe(201);
    expect((await as('alice').patch(`/v1/tables/${tableId}`).send({ checks: [{ key: 'qty_pos', label: 'qty positive', rule: rule.key, severity: 'block', message: 'qty must be above 0', columns: ['qty'], inputs: { val: { column: 'qty' } } }] })).status).toBe(200);
    const before = await runOf(zero);
    const hist = await count(`select count(*)::int n from public.run_history where workspace_id = $1 and run_id = $2`, [ws, before.id]);
    const r = await http().post(`${base()}/batches/${batchId}/runs/bulk`).set(bearer()).send({ items: [item(zero, 'review', { priorActors: [{ transitionKey: 'submit', userId: SEED.users.bob }] }), item(ok, 'review', { priorActors: [{ transitionKey: 'submit', userId: SEED.users.bob }] })] });
    expect(r.status).toBe(200);
    const results = (r.body as { results: { status: string; reason?: string }[] }).results;
    expect(results.map((x) => x.status)).toEqual(['refused', 'moved']);
    expect(await runOf(zero)).toEqual(before);
    expect(await stageOf(zero)).toBe('draft');
    expect(await count(`select count(*)::int n from public.run_history where workspace_id = $1 and run_id = $2`, [ws, before.id])).toBe(hist);
    expect((await adminSql<{ state_key: string; batch_id: string }>(`select state_key, batch_id from public.migration_adoptions where workspace_id = $1 and run_id = $2`, [ws, before.id]))[0]).toEqual({ state_key: 'draft', batch_id: firstBatch });
    expect((await adminSql<{ batch_id: string }>(`select batch_id from public.migration_adoptions where workspace_id = $1 and row_id = $2`, [ws, ok]))[0]!.batch_id).toBe(batchId);
    expect(await stageOf(ok)).toBe('review');
  });
});

describe.each(['single', 'bulk'] as const)('[engine] moving an adopted run: deltas and guards (%s route)', (route) => {
  beforeEach(async () => {
    await setup();
    batchId = await batch('runs');
  });
  const bob = { priorActors: [{ transitionKey: 'submit', userId: SEED.users.bob }] };
  const adoptionOf = async (runId: string) => (await adminSql<{ batch_id: string; state_key: string }>(`select batch_id, state_key from public.migration_adoptions where workspace_id = $1 and run_id = $2`, [ws, runId]))[0]!;

  test('a run adopted in one batch moves in a later one, which takes the adoption', async () => {
    const rowId = await importRow();
    const first = batchId;
    expect((await send(route, [item(rowId, 'draft')]))[0]!.status).toBe('adopted');
    batchId = await batch('runs');
    expect((await send(route, [item(rowId, 'review', bob)]))[0]!.status).toBe('moved');
    const run = await runOf(rowId);
    expect(await adoptionOf(run.id)).toEqual({ batch_id: batchId, state_key: 'review' });
    expect(batchId).not.toBe(first);
    expect(await stageOf(rowId)).toBe('review');
  });

  test('a run only the workflow touched (a timer entry, no row edit) is not moved', async () => {
    const rowId = await importRow();
    expect((await send(route, [item(rowId, 'draft')]))[0]!.status).toBe('adopted');
    const before = await runOf(rowId);
    await adminSql(`insert into public.run_history (workspace_id, run_id, kind) values ($1, $2, 'timer')`, [ws, before.id]);
    expect(await count(`select count(*)::int n from public.row_history where workspace_id = $1 and row_id = $2 and origin <> 'migration'`, [ws, rowId])).toBe(0);
    const r = await send(route, [item(rowId, 'review', bob)]);
    expect(r[0]).toMatchObject({ status: 'refused', reason: 'user_modified' });
    expect(await runOf(rowId)).toEqual(before);
    expect(await stageOf(rowId)).toBe('draft');
  });

  test.each(['cancelled', 'failed'])('a %s run is not moved', async (status) => {
    const rowId = await importRow();
    expect((await send(route, [item(rowId, 'draft')]))[0]!.status).toBe('adopted');
    await adminSql(`update public.workflow_runs set status = $3 where workspace_id = $1 and row_id = $2`, [ws, rowId, status]);
    const before = await runOf(rowId);
    expect((await send(route, [item(rowId, 'review', bob)]))[0]).toMatchObject({ status: 'refused', reason: 'user_modified' });
    expect(await runOf(rowId)).toEqual(before);
    expect(await stageOf(rowId)).toBe('draft');
  });

  test('assignees the row already has are kept when the item names none; with none on record the state still needs them', async () => {
    const [kept, bare] = [await importRow(), await importRow()];
    expect((await send(route, [item(kept, 'draft'), item(bare, 'draft')])).map((x) => x.status)).toEqual(['adopted', 'adopted']);
    const col = (await adminSql<{ id: string }>(`select id from public.data_columns where table_id = $1 and key = 'stage'`, [tableId]))[0]!.id;
    await adminSql(`insert into public.row_assignees (workspace_id, table_id, row_id, status_column_id, user_id, assigned_by) values ($1, $2, $3, $4, $5, $6)`, [ws, tableId, kept, col, SEED.users.bob, SEED.users.alice]);
    // `escalated` has a transition that requires an assignee
    expect((await send(route, [item(bare, 'escalated')]))[0]).toMatchObject({ status: 'refused', reason: 'assignees_required' });
    expect((await send(route, [item(kept, 'escalated')]))[0]!.status).toBe('moved');
    expect(await stageOf(kept)).toBe('escalated');
    expect((await adminSql<{ user_id: string }>(`select user_id from public.row_assignees where workspace_id = $1 and row_id = $2`, [ws, kept])).map((x) => x.user_id)).toEqual([SEED.users.bob]);
  });

  test('a move to a final state with a later startedAt keeps completed_at from falling before started_at', async () => {
    const rowId = await importRow();
    expect((await send(route, [item(rowId, 'draft', { startedAt: hoursAgo(100) })]))[0]!.status).toBe('adopted');
    const later = hoursAgo(10);
    expect((await send(route, [item(rowId, 'done', { startedAt: later, stateEnteredAt: hoursAgo(5), ...bob })]))[0]!.status).toBe('moved');
    const run = (await adminSql<{ started_at: Date; completed_at: Date; updated_at: Date }>(`select started_at, completed_at, updated_at from public.workflow_runs where workspace_id = $1 and row_id = $2`, [ws, rowId]))[0]!;
    expect(run.started_at.toISOString()).toBe(later);
    expect(run.completed_at.getTime()).toBeGreaterThanOrEqual(run.started_at.getTime());
    expect(run.updated_at.getTime()).toBeGreaterThan(Date.now() - 60_000);
  });
});

describe('[engine] two moves of the same run at once', () => {
  beforeEach(async () => {
    await setup();
    batchId = await batch('runs');
  });

  test('the second finds the first one\'s move: unchanged, one history row, one reschedule, the right from', async () => {
    const rowId = await importRow();
    const bob = { priorActors: [{ transitionKey: 'submit', userId: SEED.users.bob }] };
    expect((await send('single', [item(rowId, 'draft')]))[0]!.status).toBe('adopted');
    const run = await runOf(rowId);
    const [b1, b2] = [await batch('runs'), await batch('runs')];
    // hold the row's lock so that both requests are waiting at it before either goes on
    const phys = await relOf(adminSql, tableId);
    const holder = await adminClient();
    let results: Awaited<ReturnType<typeof http>>[] = [];
    try {
      await holder.query('begin');
      await holder.query(`select 1 from ${phys} where id = $1 for update`, [rowId]);
      const pending = [b1, b2].map((b) => http().post(`${base()}/batches/${b}/runs`).set(bearer()).send({ items: [item(rowId, 'review', bob)] }).then((r) => r));
      for (let i = 0; i < 100; i++) {
        const waiting = await adminSql<{ n: number }>(`select count(*)::int n from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()`);
        if (waiting[0]!.n >= 2) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      await holder.query('commit');
      results = (await Promise.all(pending)) as never;
    } finally {
      holder.release();
    }
    const bodies = (results as unknown as { status: number; body: { adopted: number; unchanged: number; moved: number } }[]).map((r) => [r.status, r.body.moved, r.body.unchanged]);
    expect(bodies.sort()).toEqual([[200, 0, 1], [200, 1, 0]]);
    const moves = await adminSql<{ changes: { move: { from: string; to: string } } }>(`select changes from public.run_history where workspace_id = $1 and run_id = $2 and changes ? 'move'`, [ws, run.id]);
    expect(moves.map((m) => m.changes.move)).toEqual([{ from: 'draft', to: 'review' }]);
    expect((await timersOf(run.id)).filter((x) => x.status === 'pending').length).toBe(1);
    expect(await timersOf(run.id)).toHaveLength(1);
    expect((await runOf(rowId)).lock_version).toBe(run.lock_version + 1);
  });
});
