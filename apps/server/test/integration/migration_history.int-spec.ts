import { uuidv7 } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflowFixture, makeWorkspace, setColumnLevel, setGrant, type WorkflowFixture } from '../support/factories';
import { as, http } from '../support/http';
import { addStatusColumnForTest } from '../support/query-fixture';
import { relOf } from '../support/physical';
import { SEED } from '../support/tokens';

// CE-M3 (docs/architecture/design/ce-m3-history-import.md): history import for adopted runs and imported rows. Tags `[engine]`, `[security]`.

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
async function batch(kind: 'rows' | 'runs' | 'history'): Promise<string> {
  const b = await http().post(`${base()}/batches`).set(bearer()).send({ key: `b-${uuidv7()}`, kind, tableId, source: 'legacy-a' });
  expect(b.status).toBe(201);
  return (b.body as { id: string }).id;
}
async function importRow(createdHoursAgo = 100): Promise<string> {
  const id = uuidv7();
  const rb = await batch('rows');
  const r = await http().post(`${base()}/batches/${rb}/rows`).set(bearer()).send({ rows: [{ id, values: { name: 'r' }, createdAt: hoursAgo(createdHoursAgo) }] });
  expect(r.status).toBe(200);
  return id;
}
/** An adopted run: started 48h ago, in `approved` since 10h ago. */
async function adoptedRun(): Promise<{ rowId: string; runId: string }> {
  const rowId = await importRow();
  const ab = await batch('runs');
  const a = await http().post(`${base()}/batches/${ab}/runs`).set(bearer()).send({ items: [{ workflowId: wf.id, rowId, stateKey: 'approved', startedAt: hoursAgo(48), stateEnteredAt: hoursAgo(10) }] });
  expect(a.status).toBe(200);
  const runId = (await adminSql<{ id: string }>(`select id from public.workflow_runs where workspace_id = $1 and row_id = $2`, [ws, rowId]))[0]!.id;
  return { rowId, runId };
}
/** The same instant for the same offset within a test, so a re-sent body is identical. */
const fixed = new Map<number, string>();
const ago = (h: number): string => fixed.get(h) ?? (fixed.set(h, hoursAgo(h)), fixed.get(h)!);
const path = (more: Record<string, unknown>[] = []) => [
  { key: 'e1', at: ago(40), fromStateKey: 'draft', toStateKey: 'review', transitionKey: 'submit', actorUserId: SEED.users.bob },
  { key: 'e2', at: ago(12), fromStateKey: 'review', toStateKey: 'approved', transitionKey: 'review_ok' },
  ...more,
];
const send = (body: Record<string, unknown>, id = historyBatch) => http().post(`${base()}/batches/${id}/history`).set(bearer()).send(body);
const runBody = (rowId: string, entries: Record<string, unknown>[] = path()) => ({ runs: [{ workflowId: wf.id, rowId, entries }] });
const count = async (q: string, p: unknown[] = [ws]): Promise<number> => (await adminSql<{ n: number }>(q, p))[0]!.n;
const reasons = (b: unknown): string[] => ((b as { details?: { items?: { reason: string }[] } }).details?.items ?? []).map((i) => i.reason);
let historyBatch: string;

describe('[engine] history import for adopted runs', () => {
  beforeEach(async () => {
    fixed.clear();
    await setup();
    historyBatch = await batch('history');
  });

  test('entries land with their dates; the run, its state and the adoption entry keep their place; no effects', async () => {
    const { rowId, runId } = await adoptedRun();
    const before = (await adminSql<{ lock_version: number; current_state_id: string; status: string }>(`select lock_version, current_state_id, status from public.workflow_runs where id = $1`, [runId]))[0]!;
    const events = await count(`select count(*)::int n from public.events where workspace_id = $1`);
    const jobs = await count(`select count(*)::int n from public.jobs where workspace_id = $1`);
    const notes = await count(`select count(*)::int n from public.notifications where workspace_id = $1`);
    const timers = await count(`select count(*)::int n from public.run_timers where workspace_id = $1`);
    const r = await send(runBody(rowId));
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ inserted: 2, unchanged: 0 });
    const hist = await adminSql<{ kind: string; to_state_id: string; transition_key: string | null; actor_kind: string; actor_id: string; created_at: Date }>(
      `select kind, to_state_id, transition_key, actor_kind, actor_id, created_at from public.run_history where workspace_id = $1 and run_id = $2 order by created_at, id`,
      [ws, runId],
    );
    // imported path first (old dates), then M2's own adoption entry dated when the run entered its state
    expect(hist.map((h) => h.to_state_id)).toEqual([wf.states.review, wf.states.approved, wf.states.approved]);
    expect(hist.every((h) => h.kind === 'migrated')).toBe(true);
    expect(hist[0]).toMatchObject({ transition_key: 'submit', actor_kind: 'user', actor_id: SEED.users.bob });
    expect(hist[1]).toMatchObject({ transition_key: 'review_ok', actor_kind: 'system' });
    expect(hist.map((h) => Math.round((Date.now() - new Date(h.created_at).getTime()) / 3_600_000))).toEqual([40, 12, 10]);
    // time in state from the history (what `state_time` reads): review 28h, then approved
    const spans = hist.slice(0, 2).map((h, i) => (new Date((hist[i + 1] ?? h).created_at).getTime() - new Date(h.created_at).getTime()) / 3_600_000);
    expect(Math.round(spans[0]!)).toBe(28);
    const after = (await adminSql<{ lock_version: number; current_state_id: string; status: string }>(`select lock_version, current_state_id, status from public.workflow_runs where id = $1`, [runId]))[0]!;
    expect(after).toEqual(before);
    expect(await count(`select count(*)::int n from public.events where workspace_id = $1`)).toBe(events);
    expect(await count(`select count(*)::int n from public.jobs where workspace_id = $1`)).toBe(jobs);
    expect(await count(`select count(*)::int n from public.notifications where workspace_id = $1`)).toBe(notes);
    expect(await count(`select count(*)::int n from public.run_timers where workspace_id = $1`)).toBe(timers);
  });

  test('a re-run is unchanged; the same key with another body is a conflict and nothing changes', async () => {
    const { rowId, runId } = await adoptedRun();
    expect((await send(runBody(rowId))).body).toEqual({ inserted: 2, unchanged: 0 });
    expect((await send(runBody(rowId))).body).toEqual({ inserted: 0, unchanged: 2 });
    const other = path();
    other[0] = { ...other[0]!, at: hoursAgo(41) };
    const r = await send(runBody(rowId, other));
    expect(r.status).toBe(409);
    expect(reasons(r.body)).toEqual(['history_conflict']);
    expect(await count(`select count(*)::int n from public.run_history where workspace_id = $1 and run_id = $2`, [ws, runId])).toBe(3);
  });

  test.each([
    ['a future date', (p: Record<string, unknown>[]) => [{ ...p[0]!, at: new Date(Date.now() + 3_600_000).toISOString() }, p[1]!], 'bad_at'],
    ['a date before 1970', (p: Record<string, unknown>[]) => [{ ...p[0]!, at: '1969-12-31T00:00:00Z' }, p[1]!], 'bad_at'],
    ['a date before the run started', (p: Record<string, unknown>[]) => [{ ...p[0]!, at: hoursAgo(60) }, p[1]!], 'at_before_start'],
    ['a date after the adoption', (p: Record<string, unknown>[]) => [p[0]!, { ...p[1]!, at: hoursAgo(5) }], 'at_after_adoption'],
    ['entries out of order', (p: Record<string, unknown>[]) => [{ ...p[0]!, at: hoursAgo(20) }, { ...p[1]!, at: hoursAgo(30) }], 'out_of_order'],
    ['an unknown state', (p: Record<string, unknown>[]) => [{ ...p[0]!, toStateKey: 'nowhere' }, p[1]!], 'unknown_state'],
    ['an unknown transition', (p: Record<string, unknown>[]) => [{ ...p[0]!, transitionKey: 'nope' }, p[1]!], 'unknown_transition'],
    ['an actor who is not a member', (p: Record<string, unknown>[]) => [{ ...p[0]!, actorUserId: uuidv7() }, p[1]!], 'actor_not_member'],
    ['a path that ends elsewhere', (p: Record<string, unknown>[]) => [p[0]!], 'path_mismatch'],
    ['a repeated entry key', (p: Record<string, unknown>[]) => [p[0]!, { ...p[1]!, key: 'e1' }], 'duplicate_entry_key'],
  ])('%s is refused and nothing is written', async (_name, make, reason) => {
    const { rowId, runId } = await adoptedRun();
    const r = await send(runBody(rowId, make(path())));
    expect(r.status).toBe(422);
    expect(reasons(r.body)).toContain(reason);
    expect(await count(`select count(*)::int n from public.run_history where workspace_id = $1 and run_id = $2`, [ws, runId])).toBe(1);
  });

  test('the reserved system user cannot be named as a person', async () => {
    const { rowId } = await adoptedRun();
    const sys = (await adminSql<{ system_user_id: string }>(`select system_user_id from public.migration_principals where workspace_id = $1`, [ws]))[0]!.system_user_id;
    const p = path();
    const r = await send(runBody(rowId, [{ ...p[0]!, actorUserId: sys }, p[1]!]));
    expect(r.status).toBe(422);
    expect(reasons(r.body)).toContain('actor_not_member');
  });

  test('a run that was not adopted, another workspace\'s run, and a run a real transition has moved are refused', async () => {
    const plain = await importRow();
    const r = await send(runBody(plain));
    expect(r.status).toBe(422);
    expect(reasons(r.body)).toEqual(['run_not_adopted']);
    const { rowId, runId } = await adoptedRun();
    await adminSql(`insert into public.run_history (workspace_id, run_id, kind, to_state_id, actor_kind) values ($1, $2, 'transition', $3, 'user')`, [ws, runId, wf.states.approved]);
    const moved = await send(runBody(rowId));
    expect(moved.status).toBe(409);
    expect(reasons(moved.body)).toEqual(['run_moved']);
  });

  test('[security] the batch must be a history batch; a session or a closed window cannot import; the cap holds', async () => {
    const { rowId } = await adoptedRun();
    const rowsBatch = await batch('rows');
    expect((await send(runBody(rowId), rowsBatch)).status).toBe(422);
    expect((await as('alice').post(`${base()}/batches/${historyBatch}/history`).send(runBody(rowId))).status).toBe(403);
    expect((await send({ runs: [], rows: [] })).status).toBe(422);
    const many = Array.from({ length: 501 }, (_, i) => ({ key: `k${i}`, at: hoursAgo(40), toStateKey: 'review' }));
    expect((await send(runBody(rowId, many))).status).toBe(422);
    await adminSql(`update public.migration_batches set inserted = 4999 where workspace_id = $1 and id = $2`, [ws, historyBatch]);
    const capped = await send(runBody(rowId));
    expect(capped.status).toBe(409);
    await adminSql(`update public.migration_batches set inserted = 0 where workspace_id = $1 and id = $2`, [ws, historyBatch]);
    expect((await send(runBody(rowId))).status).toBe(200);
    expect((await as('alice').delete(`${base()}/window`)).status).toBe(200);
    expect((await send(runBody(rowId))).status).toBe(403);
  });

  test('the audit entry names counts, not content', async () => {
    const { rowId } = await adoptedRun();
    expect((await send(runBody(rowId))).status).toBe(200);
    const a = (await adminSql<{ data: Record<string, unknown> }>(`select data from public.audit_log where workspace_id = $1 and action = 'migration.batch.history'`, [ws]))[0]!;
    expect(a.data).toMatchObject({ inserted: 2, unchanged: 0 });
    expect(JSON.stringify(a.data)).not.toContain('review_ok');
  });
});

describe('[rows] history import for imported rows', () => {
  beforeEach(async () => {
    fixed.clear();
    await setup();
    historyBatch = await batch('history');
  });
  const rowBody = (rowId: string, entries: Record<string, unknown>[]) => ({ rows: [{ rowId, entries }] });
  const edit = (key: string, h: number, more: Record<string, unknown> = {}) => ({ key, at: ago(h), changes: { name: { from: 'old', to: 'new' } }, ...more });

  test('entries land with their dates and origin migration; the row keeps its version and updated_at', async () => {
    const rowId = await importRow();
    const row = (await adminSql<{ version: number; updated_at: Date }>(`select version, updated_at from ${await relOf(adminSql, tableId)} where id = $1`, [rowId]))[0]!;
    const r = await send(rowBody(rowId, [edit('a', 50, { actorUserId: SEED.users.bob }), edit('b', 20)]));
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ inserted: 2, unchanged: 0 });
    const hist = await adminSql<{ origin: string; actor_id: string; created_at: Date; changes: unknown; migration_batch_id: string | null }>(
      `select origin, actor_id, created_at, changes, migration_batch_id from public.row_history where workspace_id = $1 and row_id = $2 order by created_at, id`,
      [ws, rowId],
    );
    expect(hist.length).toBe(3);
    expect(hist.slice(0, 2).map((h) => Math.round((Date.now() - new Date(h.created_at).getTime()) / 3_600_000))).toEqual([50, 20]);
    expect(hist[0]).toMatchObject({ origin: 'migration', actor_id: SEED.users.bob, changes: [{ column: 'name', old: 'old', new: 'new' }] });
    expect(hist.every((h) => h.migration_batch_id !== null)).toBe(true);
    const after = (await adminSql<{ version: number; updated_at: Date }>(`select version, updated_at from ${await relOf(adminSql, tableId)} where id = $1`, [rowId]))[0]!;
    expect(after).toEqual(row);
    expect((await send(rowBody(rowId, [edit('a', 50, { actorUserId: SEED.users.bob }), edit('b', 20)]))).body).toEqual({ inserted: 0, unchanged: 2 });
    const clash = await send(rowBody(rowId, [edit('a', 51, { actorUserId: SEED.users.bob })]));
    expect(clash.status).toBe(409);
    expect(reasons(clash.body)).toEqual(['history_conflict']);
  });

  test('unknown and system columns, bad values, dates before the row existed and edited rows are refused', async () => {
    const rowId = await importRow(100);
    const bad = async (e: Record<string, unknown>, reason: string, status = 422) => {
      const r = await send(rowBody(rowId, [e]));
      expect(r.status).toBe(status);
      expect(reasons(r.body)).toContain(reason);
    };
    await bad({ key: 'x', at: hoursAgo(5), changes: { nope: { from: 1, to: 2 } } }, 'unknown_column');
    await bad({ key: 'x', at: hoursAgo(5), changes: { _source_id: { to: 'z' } } }, 'unknown_column');
    await bad({ key: 'x', at: hoursAgo(5), changes: { name: { from: 'a', to: { not: 'text' } } } }, 'invalid_value');
    await bad(edit('x', 200), 'at_before_start');
    await bad({ ...edit('x', 5), at: new Date(Date.now() + 3_600_000).toISOString() }, 'bad_at');
    expect(await count(`select count(*)::int n from public.row_history where workspace_id = $1 and row_id = $2`, [ws, rowId])).toBe(1);
    const mine = (await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { name: 'mine' } })).body as { id: string };
    const r = await send(rowBody(mine.id, [edit('y', 1)]));
    expect(r.status).toBe(409);
    expect(reasons(r.body)).toEqual(['not_migrated_row']);
    expect(reasons((await send(rowBody(uuidv7(), [edit('z', 1)]))).body)).toEqual(['row_not_found']);
  });
});

describe('[rows] imported row history reads back through activity and field history', () => {
  let rowId: string;
  const relatedOf = (user: 'alice' | 'carol', q: string) => as(user).get(`/v1/tables/${tableId}/rows/${rowId}/related?${q}`);
  beforeEach(async () => {
    fixed.clear();
    await setup();
    tableId = (await makeTable(ws, 'alice', `ih_${uuidv7().slice(-8)}`, [colReq('text', { key: 'name' }), colReq('text', { key: 'salary' }), colReq('text', { key: 'phone' })])).id;
    await setGrant(ws, tableId, 'member', ['view']);
    await setColumnLevel(ws, tableId, 'name', 'member', 'read');
    await setColumnLevel(ws, tableId, 'salary', 'member', 'hidden');
    await setColumnLevel(ws, tableId, 'phone', 'member', 'masked');
    historyBatch = await batch('history');
    rowId = await importRow();
    const e = (key: string, h: number, column: string, from: string, to: string) => ({ key, at: ago(h), changes: { [column]: { from, to } } });
    const r = await send({ rows: [{ rowId, entries: [e('n', 50, 'name', 'OLD-NAME', 'NEW-NAME'), e('s', 49, 'salary', 'SAL-OLD', 'SAL-NEW'), e('p', 48, 'phone', 'PHONE-OLD', 'PHONE-NEW')] }] });
    expect(r.status).toBe(200);
  });

  test('a reader of the column sees the imported edits, dated in the old system, in activity and in field history', async () => {
    const feed = await as('alice').get(`/v1/tables/${tableId}/rows/${rowId}/activity`);
    expect(feed.status).toBe(200);
    const text = JSON.stringify(feed.body);
    expect(text).toContain('NEW-NAME');
    expect(text).toContain('SAL-NEW');
    const items = (feed.body as { items: { at: string; data: { origin?: string } }[] }).items.filter((i) => i.data.origin === 'migration');
    expect(items.some((i) => Math.abs(Date.now() - Date.parse(i.at) - 50 * 3_600_000) < 3_600_000)).toBe(true);
    const nameCol = (await as('alice').get(`/v1/tables/${tableId}`)).body.columns.find((c: { key: string }) => c.key === 'name').id as string;
    const h = await relatedOf('alice', `kind=field_history&key=${nameCol}&history=all`);
    expect(h.status).toBe(200);
    expect(JSON.stringify(h.body)).toContain('NEW-NAME');
    expect(JSON.stringify(h.body)).toContain('OLD-NAME');
  });

  test('[security] a hidden column\'s imported values reach nobody who cannot read it, and a masked one is not shown in clear', async () => {
    const feed = JSON.stringify((await as('carol').get(`/v1/tables/${tableId}/rows/${rowId}/activity`)).body);
    expect(feed).toContain('NEW-NAME');
    expect(feed).not.toContain('SAL-');
    expect(feed).not.toContain('PHONE-');
    const cols = (await as('alice').get(`/v1/tables/${tableId}`)).body.columns as { key: string; id: string }[];
    const field = JSON.stringify([
      (await relatedOf('carol', 'kind=field_history')).body,
      ...(await Promise.all(cols.map(async (c) => (await relatedOf('carol', `kind=field_history&key=${c.id}&history=all`)).body))),
    ]);
    expect(field).toContain('NEW-NAME');
    expect(field).not.toContain('SAL-');
    expect(field).not.toContain('PHONE-');
  });

  test('a column deleted and recreated under the same key after the import does not take over the imported edits', async () => {
    const col = (await as('alice').get(`/v1/tables/${tableId}`)).body.columns.find((c: { key: string }) => c.key === 'name').id as string;
    expect((await as('alice').delete(`/v1/columns/${col}`)).status).toBe(204);
    expect((await as('alice').post(`/v1/tables/${tableId}/columns`).send(colReq('text', { key: 'name' }))).status).toBe(201);
    const feed = JSON.stringify((await as('alice').get(`/v1/tables/${tableId}/rows/${rowId}/activity`)).body);
    expect(feed).not.toContain('NEW-NAME');
    const newCol = (await as('alice').get(`/v1/tables/${tableId}`)).body.columns.find((c: { key: string }) => c.key === 'name').id as string;
    expect(JSON.stringify((await relatedOf('alice', `kind=field_history&key=${newCol}&history=all`)).body)).not.toContain('NEW-NAME');
  });
});

// CLEAN2-T11b: the checks read once per request (adopted runs, moved count, version graphs, row dates and history) still answer per item
describe('[engine] history import: many items in one request keep their per-item answers and their order', () => {
  const problemsOf = (b: unknown): [string, number, string][] =>
    ((b as { details?: { items?: { section: string; index: number; reason: string }[] } }).details?.items ?? []).map((i) => [i.section, i.index, i.reason]);
  /** A second workflow on the same table with its own status column and its own state keys. */
  async function secondWorkflow(): Promise<WorkflowFixture> {
    await addStatusColumnForTest(tableId, 'stage2', ['new', 'shipped']);
    const w = await makeWorkflowFixture(ws, {
      status: 'draft',
      states: ['new', 'shipped'],
      transitions: [{ key: 'ship', allowedRoles: ['member'], from: 'new', to: 'shipped' }],
      bindTo: { tableId, statusColumnKey: 'stage2' },
    });
    await adminSql(`update public.workflow_versions set status = 'published', published_at = now() where workspace_id = $1 and id = $2`, [ws, w.versionId]);
    await adminSql(`update public.workflows set published_version_id = $2 where id = $1`, [w.id, w.versionId]);
    return w;
  }
  async function adoptAt(workflowId: string, stateKey: string): Promise<{ rowId: string; runId: string }> {
    const rowId = await importRow();
    const a = await http().post(`${base()}/batches/${await batch('runs')}/runs`).set(bearer()).send({ items: [{ workflowId, rowId, stateKey, startedAt: hoursAgo(48), stateEnteredAt: hoursAgo(10) }] });
    expect(a.status).toBe(200);
    return { rowId, runId: (await adminSql<{ id: string }>(`select id from public.workflow_runs where workspace_id = $1 and row_id = $2 and workflow_id = $3`, [ws, rowId, workflowId]))[0]!.id };
  }
  beforeEach(async () => {
    fixed.clear();
    await setup();
    historyBatch = await batch('history');
  });

  test('runs of two workflows (two versions) are each checked against their own states; a moved run, an unadopted row and a repeat are told apart', async () => {
    const w2 = await secondWorkflow();
    const a = await adoptedRun();
    const moved = await adoptedRun();
    const c = await adoptAt(w2.id, 'shipped');
    await adminSql(`insert into public.run_history (workspace_id, run_id, kind, to_state_id, actor_kind, actor_id) values ($1, $2, 'transition', $3, 'user', $4)`, [ws, moved.runId, wf.states.approved, SEED.users.bob]);
    const never = await importRow();
    const ship = [{ key: 's1', at: ago(30), fromStateKey: 'new', toStateKey: 'shipped', transitionKey: 'ship' }];
    const wf2Run = (rowId: string, entries: Record<string, unknown>[]) => ({ workflowId: w2.id, rowId, entries });
    const r = await send({
      runs: [
        { workflowId: wf.id, rowId: a.rowId, entries: path() }, // fine
        { workflowId: wf.id, rowId: moved.rowId, entries: path() }, // run_moved
        wf2Run(c.rowId, ship), // fine, and 'shipped' exists only in the second version
        wf2Run(a.rowId, ship), // a's row is adopted in the FIRST workflow only
        { workflowId: wf.id, rowId: c.rowId, entries: ship }, // c is adopted in the second workflow only
        { workflowId: wf.id, rowId: never, entries: path() }, // never adopted
        { workflowId: wf.id, rowId: a.rowId, entries: path() }, // the same target twice
      ],
    });
    expect(r.status).toBe(422);
    expect(problemsOf(r.body)).toEqual([
      ['runs', 1, 'run_moved'],
      ['runs', 3, 'run_not_adopted'],
      ['runs', 4, 'run_not_adopted'],
      ['runs', 5, 'run_not_adopted'],
      ['runs', 6, 'duplicate_target'],
    ]);
    for (const [x, n] of [[a, 1], [moved, 2], [c, 1]] as const) expect(await count(`select count(*)::int n from public.run_history where workspace_id = $1 and run_id = $2`, [ws, x.runId])).toBe(n);
    // each path is checked against its own version's states
    const bad = await send({ runs: [{ workflowId: wf.id, rowId: a.rowId, entries: ship }, wf2Run(c.rowId, path())] });
    expect(bad.status).toBe(422);
    expect(problemsOf(bad.body)).toEqual(
      expect.arrayContaining([
        ['runs', 0, 'unknown_state'],
        ['runs', 1, 'unknown_state'],
      ]),
    );
    // the good ones together, then again: inserted then unchanged, per entry
    const good = { runs: [{ workflowId: wf.id, rowId: a.rowId, entries: path() }, wf2Run(c.rowId, ship)] };
    expect((await send(good)).body).toEqual({ inserted: 3, unchanged: 0 });
    expect((await send(good)).body).toEqual({ inserted: 0, unchanged: 3 });
    expect(await count(`select count(*)::int n from public.run_history where workspace_id = $1 and run_id = $2`, [ws, c.runId])).toBe(2);
  });

  test('rows: a missing row, an edited row and an old date are reported in request order with the runs section first', async () => {
    const a = await adoptedRun();
    const ok = await importRow(100);
    const edited = (await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { name: 'mine' } })).body as { id: string };
    const edit = (key: string, h: number) => ({ key, at: ago(h), changes: { name: { from: 'old', to: 'new' } } });
    const r = await send({
      runs: [{ workflowId: wf.id, rowId: a.rowId, entries: [{ ...path()[0]!, toStateKey: 'nowhere' }, path()[1]!] }],
      rows: [
        { rowId: uuidv7(), entries: [edit('a', 5)] }, // row_not_found
        { rowId: edited.id, entries: [edit('b', 1)] }, // not_migrated_row
        { rowId: ok, entries: [edit('c', 500)] }, // at_before_start
        { rowId: ok.toUpperCase(), entries: [edit('d', 5)] }, // the same row in another letter case
      ],
    });
    expect(r.status).toBe(422);
    expect(problemsOf(r.body)).toEqual(expect.arrayContaining([['runs', 0, 'unknown_state'], ['rows', 0, 'row_not_found'], ['rows', 1, 'not_migrated_row'], ['rows', 2, 'at_before_start']]));
    const order = problemsOf(r.body).map((p) => p[0] + p[1]);
    expect(order).toEqual([...order].sort((x, y) => (x[0] === y[0] ? Number(x.slice(4)) - Number(y.slice(4)) : x < y ? 1 : -1)));
    expect(await count(`select count(*)::int n from public.row_history where workspace_id = $1 and row_id = $2`, [ws, ok])).toBe(1);
    // an upper-case row id addresses the same imported row
    const up = await send({ rows: [{ rowId: ok.toUpperCase(), entries: [edit('e', 5)] }] });
    expect(up.status).toBe(200);
    expect(up.body).toEqual({ inserted: 1, unchanged: 0 });
  });
});
