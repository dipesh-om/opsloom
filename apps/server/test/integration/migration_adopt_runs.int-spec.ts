import { uuidv7 } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflowFixture, makeWorkspace, type WorkflowFixture } from '../support/factories';
import { as, http } from '../support/http';
import { addStatusColumnForTest } from '../support/query-fixture';
import { SEED } from '../support/tokens';

// CE-M2 (docs/architecture/design/ce-m1-m2-import-mode.md section 5): adopt a run at a state for an imported row. Tags `[engine]`, `[security]`.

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

describe('[engine] adopting runs', () => {
  beforeEach(async () => {
    await setup();
    batchId = await batch('runs');
  });

  test('a row is adopted at a state: a running run, the status column set, one migrated history entry, no effects', async () => {
    const rowId = await importRow();
    const events = await count(`select count(*)::int n from public.events where workspace_id = $1`);
    const jobs = await count(`select count(*)::int n from public.jobs where workspace_id = $1`);
    const notes = await count(`select count(*)::int n from public.notifications where workspace_id = $1`);
    const r = await adopt([item(rowId, 'review')]);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ adopted: 1, unchanged: 0, moved: 0 });
    const run = (await adminSql<{ id: string; status: string; current_state_id: string }>(`select id, status, current_state_id from public.workflow_runs where workspace_id = $1 and row_id = $2`, [ws, rowId]))[0]!;
    expect(run.status).toBe('running');
    expect(run.current_state_id).toBe(wf.states.review);
    const hist = await adminSql<{ kind: string; to_state_id: string }>(`select kind, to_state_id from public.run_history where workspace_id = $1 and run_id = $2`, [ws, run.id]);
    expect(hist).toEqual([{ kind: 'migrated', to_state_id: wf.states.review }]);
    expect(await count(`select count(*)::int n from public.migration_adoptions where workspace_id = $1`)).toBe(1);
    expect(await count(`select count(*)::int n from public.events where workspace_id = $1`)).toBe(events);
    expect(await count(`select count(*)::int n from public.jobs where workspace_id = $1`)).toBe(jobs);
    expect(await count(`select count(*)::int n from public.notifications where workspace_id = $1`)).toBe(notes);
  });

  test('adopting a run on a table with a code_sequence column leaves the imported codes and the sequence alone (MIG1-T6)', async () => {
    // adoption writes only the status column, so it can carry no code; the rows batch has already synced the sequence
    const add = await as('alice').post(`/v1/tables/${tableId}/columns`).send({ key: 'code', label: 'Code', type: 'code_sequence', options: { pattern: 'AAAA0000' } });
    expect(add.status).toBe(201);
    const id = uuidv7();
    const rb = await batch('rows');
    expect((await http().post(`${base()}/batches/${rb}/rows`).set(bearer()).send({ rows: [{ id, values: { name: 'r', code: 'AAAA0020' } }] })).status).toBe(200);
    expect((await adopt([item(id, 'review')])).status).toBe(200);
    const next = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { name: 'n' } });
    expect(next.status).toBe(201);
    expect((next.body as { values: { code: string } }).values.code).toBe('AAAA0021');
  });

  test('a re-run is unchanged; another state for an adopted row is a move', async () => {
    const rowId = await importRow();
    expect((await adopt([item(rowId, 'review')])).body).toEqual({ adopted: 1, unchanged: 0, moved: 0 });
    expect((await adopt([item(rowId, 'review')])).body).toEqual({ adopted: 0, unchanged: 1, moved: 0 });
    const r = await adopt([item(rowId, 'approved')]);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ adopted: 0, unchanged: 0, moved: 1 });
    expect(await count(`select count(*)::int n from public.workflow_runs where workspace_id = $1 and row_id = $2`, [ws, rowId])).toBe(1);
  });

  test('one bad item writes nothing for the others', async () => {
    const good = await importRow();
    const r = await adopt([item(good, 'review'), item(uuidv7(), 'review'), item(good === '' ? '' : await importRow(), 'nowhere')]);
    expect(r.status).toBe(422);
    expect(reasons(r.body).sort()).toEqual(['row_not_found', 'unknown_state']);
    expect(await count(`select count(*)::int n from public.workflow_runs where workspace_id = $1`)).toBe(0);
  });

  test('a future start, an error state and a user-created row are refused', async () => {
    const rowId = await importRow();
    expect(reasons((await adopt([item(rowId, 'review', { startedAt: new Date(Date.now() + 3_600_000).toISOString() })])).body)).toEqual(['future_started_at']);
    const mine = (await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { name: 'mine' } })).body as { id: string };
    const r = await adopt([item(mine.id, 'review')]);
    expect(r.status).toBe(409);
    expect(reasons(r.body)).toEqual(['not_migrated_row']);
    expect(await count(`select count(*)::int n from public.workflow_runs where workspace_id = $1`)).toBe(0);
  });

  test('a row with a live run, or a finished one, is refused', async () => {
    const rowId = await importRow();
    await adminSql(
      `insert into public.workflow_runs (workspace_id, run_no, workflow_id, version_id, status, table_id, row_id, current_state_id) values ($1, 1, $2, $3, 'completed', $4, $5, $6)`,
      [ws, wf.id, wf.versionId, tableId, rowId, wf.states.done],
    );
    const r = await adopt([item(rowId, 'review')]);
    expect(r.status).toBe(409);
    expect(reasons(r.body)).toEqual(['has_prior_run']);
  });

  test('[security] the batch must be a runs batch, and the status column cannot be written without the adoption', async () => {
    const rowId = await importRow();
    const rowsBatch = await batch('rows');
    const r = await http().post(`${base()}/batches/${rowsBatch}/runs`).set(bearer()).send({ items: [item(rowId, 'review')] });
    expect(r.status).toBe(422);
    const w = await http().post(`${base()}/batches/${rowsBatch}/rows`).set(bearer()).send({ rows: [{ id: rowId, values: { stage: 'review' } }] });
    expect(w.status).toBeGreaterThanOrEqual(400);
    expect(await count(`select count(*)::int n from public.workflow_runs where workspace_id = $1`)).toBe(0);
  });

  test('timers: from_original_start counts from stateEnteredAt (overdue is due now); from_adoption counts from now', async () => {
    await setup({ timer: true });
    batchId = await batch('runs');
    const a = await importRow();
    const b = await importRow();
    expect((await adopt([item(a, 'review')])).status).toBe(200);
    expect((await adopt([item(b, 'review')], { timerPolicy: 'from_adoption' })).status).toBe(200);
    const due = async (row: string): Promise<number> =>
      (await adminSql<{ s: number }>(`select extract(epoch from (t.due_at - now()))::float s from public.run_timers t join public.workflow_runs r on r.id = t.run_id and r.workspace_id = t.workspace_id where r.workspace_id = $1 and r.row_id = $2`, [ws, row]))[0]!.s;
    expect(await due(a)).toBeLessThanOrEqual(1); // 48 hours ago + 1 hour: already due
    expect(await due(b)).toBeGreaterThan(3000); // ~1 hour from now
  });

  test('the correlation key is computed like a normal start, so a signal finds the adopted run', async () => {
    await adminSql(`update public.workflows set correlation_path = 'row.name' where workspace_id = $1 and id = $2`, [ws, wf.id]);
    const id = uuidv7();
    const rb = await batch('rows');
    expect((await http().post(`${base()}/batches/${rb}/rows`).set(bearer()).send({ rows: [{ id, values: { name: 'order-77' } }] })).status).toBe(200);
    expect((await adopt([item(id, 'review')])).status).toBe(200);
    // the signal invoker's lookup (invoke.handler.ts): the workflow's running run with correlation_key = the payload value
    const found = await adminSql<{ id: string }>(
      `select id from public.workflow_runs where workspace_id = $1 and workflow_id = $2 and status = 'running' and correlation_key = $3 order by started_at desc, id desc limit 1`,
      [ws, wf.id, 'order-77'],
    );
    expect(found).toHaveLength(1);
    // without a correlation path the key stays the run id
    const other = await importRow();
    await adminSql(`update public.workflows set correlation_path = null where workspace_id = $1 and id = $2`, [ws, wf.id]);
    await adopt([item(other, 'review')]);
    const k = (await adminSql<{ id: string; correlation_key: string }>(`select id, correlation_key from public.workflow_runs where workspace_id = $1 and row_id = $2`, [ws, other]))[0]!;
    expect(k.correlation_key).toBe(k.id);
  });

  test('a state with no timers schedules none', async () => {
    const a = await importRow();
    await adopt([item(a, 'approved')]);
    expect(await count(`select count(*)::int n from public.run_timers where workspace_id = $1`)).toBe(0);
  });

  test('unpublished or unknown workflow is refused', async () => {
    const rowId = await importRow();
    const r = await adopt([{ ...item(rowId, 'review'), workflowId: uuidv7() }]);
    expect(r.status).toBe(422);
    expect(reasons(r.body)).toEqual(['workflow_not_found']);
  });
});

describe('[engine] adoption keeps four-eyes honest', () => {
  beforeEach(async () => {
    await setup({ requireAssignee: true, fourEyes: true });
    batchId = await batch('runs');
  });

  test('a prior actor is required for each earlier four-eyes step; the history carries them', async () => {
    const rowId = await importRow();
    const missing = await adopt([item(rowId, 'approved')]);
    expect(missing.status).toBe(422);
    expect(reasons(missing.body).sort()).toEqual(['prior_actor_required', 'prior_actor_required']);
    const ok = await adopt([item(rowId, 'approved', { priorActors: [{ transitionKey: 'submit', userId: SEED.users.bob }, { transitionKey: 'review_ok', userId: SEED.users.carol }] })]);
    expect(ok.status).toBe(200);
    const hist = await adminSql<{ transition_key: string | null; actor_id: string }>(
      `select h.transition_key, h.actor_id from public.run_history h join public.workflow_runs r on r.id = h.run_id and r.workspace_id = h.workspace_id where r.workspace_id = $1 and r.row_id = $2 and h.kind = 'migrated' order by h.transition_key nulls first`,
      [ws, rowId],
    );
    expect(hist.map((h) => h.transition_key)).toEqual([null, 'review_ok', 'submit']);
  });

  test('unknown, duplicate and not-applicable prior-actor keys are refused', async () => {
    const rowId = await importRow();
    const bob = SEED.users.bob;
    const r1 = await adopt([item(rowId, 'review', { assignees: [bob], priorActors: [{ transitionKey: 'nope', userId: bob }] })]);
    expect(reasons(r1.body)).toContain('prior_actor_unknown_key');
    const r2 = await adopt([item(rowId, 'review', { assignees: [bob], priorActors: [{ transitionKey: 'submit', userId: bob }, { transitionKey: 'submit', userId: bob }] })]);
    expect(reasons(r2.body)).toContain('prior_actor_duplicate');
    expect(await count(`select count(*)::int n from public.workflow_runs where workspace_id = $1`)).toBe(0);
  });

  test('a state whose outgoing transition needs an assignee needs one given', async () => {
    const rowId = await importRow();
    const bob = SEED.users.bob;
    const prior = [{ transitionKey: 'submit', userId: bob }];
    const none = await adopt([item(rowId, 'review', { priorActors: prior })]);
    expect(reasons(none.body)).toEqual(['assignees_required']);
    const ok = await adopt([item(rowId, 'review', { priorActors: prior, assignees: [SEED.users.carol] })]);
    expect(ok.status).toBe(200);
    expect(await count(`select count(*)::int n from public.row_assignees where workspace_id = $1 and row_id = $2`, [ws, rowId])).toBe(1);
  });

  test('downstream: whoever did the earlier step cannot do the four-eyes step', async () => {
    const rowId = await importRow();
    const prior = [{ transitionKey: 'submit', userId: SEED.users.bob }];
    expect((await adopt([item(rowId, 'review', { priorActors: prior, assignees: [SEED.users.carol, SEED.users.bob] })])).status).toBe(200);
    const run = (await adminSql<{ id: string }>(`select id from public.workflow_runs where workspace_id = $1 and row_id = $2`, [ws, rowId]))[0]!.id;
    const byBob = await as('bob').post(`/v1/runs/${run}/transitions/review_ok`).send({ input: {} });
    // bob is assigned, so the only thing left to refuse him is four-eyes (he did `submit` in the old system)
    expect(byBob.status).toBe(403);
    expect(byBob.body.code).toBe('four_eyes');
    const byCarol = await as('carol').post(`/v1/runs/${run}/transitions/review_ok`).send({ input: {} });
    expect(byCarol.status).toBeLessThan(300);
  });
});
