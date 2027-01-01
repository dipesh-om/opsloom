import { uuidv7 } from '@wb/types';
import pg from 'pg';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflowFixture, makeWorkspace, type WorkflowFixture } from '../support/factories';
import { as, http } from '../support/http';
import { relOf } from '../support/physical';
import { addStatusColumnForTest } from '../support/query-fixture';
import { SEED } from '../support/tokens';

// CLEAN2-T11b: the semantics of the import write path (rows, runs, history) pinned BEFORE it was made cheaper, plus a bound on the
// number of statements a call may send (the cost of an import is its round trips). Tags `[rows]`, `[engine]`.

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
let key: string;
const base = () => `/v1/workspaces/${ws}/migration`;
const bearer = () => ({ authorization: `Bearer ${key}` });
const hoursAgo = (h: number): string => new Date(Date.now() - h * 3_600_000).toISOString();
const count = async (q: string, p: unknown[] = [ws]): Promise<number> => (await adminSql<{ n: number }>(q, p))[0]!.n;
const details = (b: unknown): { reason?: string; errors?: Record<string, string>; items?: { index: number; reason: string }[] } =>
  ((b as { details?: unknown }).details ?? (b as { error?: { details?: unknown } }).error?.details ?? {}) as { reason?: string; errors?: Record<string, string>; items?: { index: number; reason: string }[] };

async function openImport(): Promise<void> {
  expect((await as('alice').post(`${base()}/window`).send({ hours: 2 })).status).toBe(201);
  const k = await as('alice').post(`/v1/workspaces/${ws}/api-keys`).send({ name: 'import', scopes: ['migration:write'] });
  expect(k.status).toBe(201);
  key = (k.body as { key: string }).key;
}
async function openBatch(kind: 'rows' | 'runs' | 'history', tableId: string): Promise<string> {
  const b = await http().post(`${base()}/batches`).set(bearer()).send({ key: `b-${uuidv7()}`, kind, tableId, source: 'legacy-a' });
  expect(b.status).toBe(201);
  return (b.body as { id: string }).id;
}
const putRows = (batchId: string, rows: Record<string, unknown>[]) => http().post(`${base()}/batches/${batchId}/rows`).set(bearer()).send({ rows });

/** Counts the statements the server sends to Postgres while `fn` runs (every pg client of this process; the test's own admin pool is excluded by running it outside). */
async function statementsDuring(fn: () => Promise<void>): Promise<number> {
  const proto = pg.Client.prototype as unknown as { query: (...a: unknown[]) => unknown };
  const orig = proto.query;
  let n = 0;
  proto.query = function (this: unknown, ...a: unknown[]) {
    n++;
    return orig.apply(this, a);
  };
  try {
    await fn();
  } finally {
    proto.query = orig;
  }
  return n;
}

describe('[rows] rows: counts, links, members, atomicity', () => {
  let parentId: string;
  let childId: string;
  let parents: string[];
  beforeEach(async () => {
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    parentId = (await makeTable(ws, 'alice', `par_${uuidv7().slice(-8)}`, [colReq('text', { key: 'name' })])).id;
    childId = (await makeTable(ws, 'alice', `chi_${uuidv7().slice(-8)}`, [colReq('text', { key: 'name', required: true }), colReq('link', { key: 'parent', linkTableId: parentId }), colReq('member', { key: 'owner' }), colReq('number', { key: 'qty', defaultValue: 7 })])).id;
    await openImport();
    const pb = await openBatch('rows', parentId);
    parents = Array.from({ length: 3 }, () => uuidv7());
    expect((await putRows(pb, parents.map((id, i) => ({ id, values: { name: `p${i}` } })))).status).toBe(200);
  });

  test('inserted, updated and unchanged are counted per row in one request; updates keep created_at; versions move only on change', async () => {
    const b = await openBatch('rows', childId);
    const [a, c, d] = [uuidv7(), uuidv7(), uuidv7()];
    const first = await putRows(b, [
      { id: a, values: { name: 'a', parent: parents[0] }, createdAt: hoursAgo(100) },
      { id: c, values: { name: 'c', parent: parents[1] } },
    ]);
    expect(first.body).toEqual({ inserted: 2, updated: 0, unchanged: 0 });
    const rel = await relOf(adminSql, childId);
    const before = await adminSql<{ id: string; version: number; created_at: Date }>(`select id, version, created_at from ${rel}`);
    const second = await putRows(b, [
      { id: a, values: { name: 'a', parent: parents[0] }, createdAt: before.find((r) => r.id === a)!.created_at.toISOString() }, // unchanged (same date repeated)
      { id: c, values: { name: 'c2', parent: parents[1] } }, // updated
      { id: d, values: { name: 'd', parent: parents[2], owner: SEED.users.bob } }, // inserted
    ]);
    expect(second.status).toBe(200);
    expect(second.body).toEqual({ inserted: 1, updated: 1, unchanged: 1 });
    const after = await adminSql<{ id: string; version: number; created_at: Date; qty: number }>(`select id, version, created_at, qty from ${rel}`);
    const get = (id: string) => ({ b: before.find((r) => r.id === id), a: after.find((r) => r.id === id)! });
    expect(get(a).a.version).toBe(get(a).b!.version);
    expect(get(c).a.version).toBe(get(c).b!.version + 1);
    expect(get(c).a.created_at).toEqual(get(c).b!.created_at);
    expect(get(d).a.version).toBe(1);
    expect(Number(get(d).a.qty)).toBe(7); // the column default fills an insert
    const batch = (await adminSql<{ inserted: number; updated: number; unchanged: number }>(`select inserted, updated, unchanged from public.migration_batches where id = $1`, [b]))[0]!;
    expect(batch).toEqual({ inserted: 3, updated: 1, unchanged: 1 });
    const hist = await adminSql<{ origin: string; n: number }>(`select origin, count(*)::int n from public.row_history where table_id = $1 group by origin`, [childId]);
    expect(hist).toEqual([{ origin: 'migration', n: 4 }]);
  });

  test('createdAt moves nothing on an existing row: a different date is refused and nothing of the request lands', async () => {
    const b = await openBatch('rows', childId);
    const [a, c] = [uuidv7(), uuidv7()];
    expect((await putRows(b, [{ id: a, values: { name: 'a' }, createdAt: hoursAgo(50) }])).status).toBe(200);
    const r = await putRows(b, [{ id: c, values: { name: 'c' } }, { id: a, values: { name: 'a' }, createdAt: hoursAgo(10) }]);
    expect(r.status).toBe(409);
    expect(details(r.body).reason).toBe('created_at_immutable');
    expect(await count(`select count(*)::int n from ${await relOf(adminSql, childId)}`, [])).toBe(1);
  });

  test('the same id in two letter cases is one id: refused, nothing lands (fresh and already-imported variants)', async () => {
    const b = await openBatch('rows', childId);
    const rel = await relOf(adminSql, childId);
    const x = uuidv7();
    const fresh = await putRows(b, [{ id: x, values: { name: 'lo' }, createdAt: hoursAgo(50) }, { id: x.toUpperCase(), values: { name: 'up' }, createdAt: hoursAgo(10) }]);
    expect([409, 422]).toContain(fresh.status);
    expect(await count(`select count(*)::int n from ${rel}`, [])).toBe(0);
    expect(await count(`select inserted n from public.migration_batches where id = $1`, [b])).toBe(0);
    const y = uuidv7();
    expect((await putRows(b, [{ id: y, values: { name: 'y' }, createdAt: hoursAgo(50) }])).status).toBe(200);
    const again = await putRows(b, [{ id: y, values: { name: 'y' } }, { id: y.toUpperCase(), values: { name: 'y2' }, createdAt: hoursAgo(10) }]);
    expect([409, 422]).toContain(again.status);
    expect(await count(`select count(*)::int n from ${rel}`, [])).toBe(1);
    expect(await count(`select inserted n from public.migration_batches where id = $1`, [b])).toBe(1);
    // an upper-case id alone still addresses the row (unchanged), and a different date for it is still refused
    expect((await putRows(b, [{ id: y.toUpperCase(), values: { name: 'y' } }])).body).toEqual({ inserted: 0, updated: 0, unchanged: 1 });
    const moved = await putRows(b, [{ id: y.toUpperCase(), values: { name: 'y' }, createdAt: hoursAgo(10) }]);
    expect(moved.status).toBe(409);
    expect(details(moved.body).reason).toBe('created_at_immutable');
  });

  test('a link to a row inserted earlier in the same request resolves (self link)', async () => {
    const selfId = (await makeTable(ws, 'alice', `slf_${uuidv7().slice(-8)}`, [colReq('text', { key: 'name' })])).id;
    const b = await openBatch('rows', selfId);
    const [p, q] = [uuidv7(), uuidv7()];
    // the link column is added afterwards, so the table points at itself
    expect((await as('alice').post(`/v1/tables/${selfId}/columns`).send(colReq('link', { key: 'up', linkTableId: selfId }))).status).toBeLessThan(300);
    expect((await putRows(b, [{ id: p, values: { name: 'p' } }, { id: q, values: { name: 'q', up: p } }])).body).toEqual({ inserted: 2, updated: 0, unchanged: 0 });
    const bad = await putRows(b, [{ id: uuidv7(), values: { name: 'r', up: uuidv7() } }]);
    expect(bad.status).toBe(422);
  });

  test('a link to a missing row, a non-member and a missing required value refuse the whole request, each with its own message', async () => {
    const b = await openBatch('rows', childId);
    const good = uuidv7();
    const r = await putRows(b, [
      { id: good, values: { name: 'ok', parent: parents[0] } },
      { id: uuidv7(), values: { name: 'bad-link', parent: uuidv7() } },
    ]);
    expect(r.status).toBe(422);
    expect(details(r.body).errors).toEqual({ parent: 'Row not found' });
    const m = await putRows(b, [{ id: uuidv7(), values: { name: 'x', owner: uuidv7() } }]);
    expect(m.status).toBe(422);
    expect(details(m.body).errors).toEqual({ owner: 'Not a member of this workspace' });
    const q = await putRows(b, [{ id: uuidv7(), values: { parent: parents[1] } }]);
    expect(q.status).toBe(422);
    expect(details(q.body).errors).toEqual({ name: 'Required' });
    expect(await count(`select count(*)::int n from ${await relOf(adminSql, childId)}`, [])).toBe(0);
    expect(await count(`select inserted + updated + unchanged n from public.migration_batches where id = $1`, [b])).toBe(0);
  });

  test('a link to an archived target still resolves like a live one, and a link to a row of the target table only', async () => {
    const b = await openBatch('rows', childId);
    await adminSql(`update ${await relOf(adminSql, parentId)} set archived_at = now() where id = $1`, [parents[2]]);
    const ok = await putRows(b, [{ id: uuidv7(), values: { name: 'to-archived', parent: parents[2] } }]);
    const archivedOutcome = ok.status;
    // the same id as a row of ANOTHER table is not a target of this link
    const other = uuidv7();
    expect((await putRows(await openBatch('rows', childId), [{ id: other, values: { name: 'self' } }])).status).toBe(200);
    const wrong = await putRows(b, [{ id: uuidv7(), values: { name: 'wrong-table', parent: other } }]);
    expect(wrong.status).toBe(422);
    expect(details(wrong.body).errors).toEqual({ parent: 'Row not found' });
    // the old code resolved it (200); an optimisation must not flip that
    expect(archivedOutcome).toBe(ARCHIVED_TARGET_STATUS);
  });

  test('a bad row in the middle of a long request leaves no row, no history, no legacy claim and no batch count', async () => {
    const b = await openBatch('rows', childId);
    const rows = Array.from({ length: 30 }, (_, i) => ({ id: uuidv7(), values: { name: `n${i}`, parent: parents[i % 3] }, legacy: { source: 's', id: `L${i}` } }));
    rows[20] = { id: rows[20]!.id, values: { name: 'boom', parent: uuidv7() }, legacy: { source: 's', id: 'L20' } };
    const r = await putRows(b, rows);
    expect(r.status).toBe(422);
    expect(await count(`select count(*)::int n from ${await relOf(adminSql, childId)}`, [])).toBe(0);
    expect(await count(`select count(*)::int n from public.row_history where table_id = $1`, [childId])).toBe(0);
    expect(await count(`select count(*)::int n from public.migration_legacy_ids where table_id = $1`, [childId])).toBe(0);
    expect(await count(`select inserted n from public.migration_batches where id = $1`, [b])).toBe(0);
  });

  test('the audit entry of a rows call carries the counts and the new legacy claims', async () => {
    const b = await openBatch('rows', childId);
    const rows = Array.from({ length: 4 }, (_, i) => ({ id: uuidv7(), values: { name: `n${i}`, parent: parents[0] }, legacy: { source: 's', id: `A${i}` } }));
    expect((await putRows(b, rows)).status).toBe(200);
    const au = await adminSql<{ data: Record<string, unknown> }>(`select data from public.audit_log where workspace_id = $1 and action = 'migration.batch.rows' and target_id = $2`, [ws, b]);
    expect(au).toHaveLength(1);
    expect(au[0]!.data).toMatchObject({ inserted: 4, updated: 0, unchanged: 0, legacyIds: 4 });
  });

  test('statement budget: a rows call costs a bounded number of statements per row', async () => {
    const b = await openBatch('rows', childId);
    const rows = Array.from({ length: 60 }, (_, i) => ({ id: uuidv7(), values: { name: `n${i}`, parent: parents[i % 3], owner: SEED.users.bob } }));
    let status = 0;
    const n = await statementsDuring(async () => void (status = (await putRows(b, rows)).status));
    expect(status).toBe(200);
    // per row: the shared table lock, the provenance settings, savepoint, insert, release; the rest is a fixed cost per call
    expect(n).toBeLessThanOrEqual(60 * ROWS_STATEMENTS_PER_ROW + CALL_FIXED_STATEMENTS);
  });
});

// Filled in from the pinned behaviour of the unchanged code (see the test above) and the budget this task sets.
const ARCHIVED_TARGET_STATUS = 200;
const ROWS_STATEMENTS_PER_ROW = 8;
const RUNS_STATEMENTS_PER_ITEM = 14;
const CALL_FIXED_STATEMENTS = 60;

describe('[engine] runs: adoption keeps its gates and its counts', () => {
  let tableId: string;
  let wf: WorkflowFixture;
  let rowsBatch: string;
  let runsBatch: string;
  beforeEach(async () => {
    ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member' })).id;
    tableId = (await makeTable(ws, 'alice', `ad_${uuidv7().slice(-8)}`, [colReq('text', { key: 'name' })])).id;
    await addStatusColumnForTest(tableId, 'stage', ['draft', 'review', 'approved', 'done']);
    wf = await makeWorkflowFixture(ws, {
      status: 'draft',
      states: ['draft', 'review', 'approved', 'done'],
      transitions: [
        { key: 'submit', allowedRoles: ['member'], from: 'draft', to: 'review' },
        { key: 'review_ok', allowedRoles: ['member'], from: 'review', to: 'approved', fourEyes: { notActorOf: 'submit' } },
        { key: 'finish', allowedRoles: ['member'], from: 'approved', to: 'done' },
      ],
      bindTo: { tableId, statusColumnKey: 'stage' },
    });
    await adminSql(`insert into public.state_timers (workspace_id, version_id, state_id, key, after_minutes, action, transition_key) values ($1, $2, $3, 'nudge', 60, 'fire_transition', 'finish')`, [ws, wf.versionId, wf.states.approved]);
    await adminSql(`update public.states set kind = 'final' where workspace_id = $1 and id = $2`, [ws, wf.states.done]);
    await adminSql(`update public.workflow_versions set status = 'published', published_at = now() where workspace_id = $1 and id = $2`, [ws, wf.versionId]);
    await adminSql(`update public.workflows set published_version_id = $2 where id = $1`, [wf.id, wf.versionId]);
    await openImport();
    rowsBatch = await openBatch('rows', tableId);
    runsBatch = await openBatch('runs', tableId);
  });
  const importRows = async (n: number): Promise<string[]> => {
    const ids = Array.from({ length: n }, () => uuidv7());
    expect((await putRows(rowsBatch, ids.map((id, i) => ({ id, values: { name: `r${i}` } })))).status).toBe(200);
    return ids;
  };
  const adopt = (items: Record<string, unknown>[], extra: Record<string, unknown> = {}) => http().post(`${base()}/batches/${runsBatch}/runs`).set(bearer()).send({ items, ...extra });
  const item = (rowId: string, stateKey: string, more: Record<string, unknown> = {}) => ({ workflowId: wf.id, rowId, stateKey, startedAt: hoursAgo(48), ...more });

  test('adopted and unchanged are counted per item in one request; every adopted run is complete', async () => {
    const [a, b, c] = await importRows(3);
    expect((await adopt([item(a!, 'review', { priorActors: [{ transitionKey: 'submit', userId: SEED.users.bob }] })])).body).toEqual({ adopted: 1, unchanged: 0, moved: 0 });
    const r = await adopt([
      item(a!, 'review'),
      item(b!, 'approved', { priorActors: [{ transitionKey: 'submit', userId: SEED.users.bob }] }),
      item(c!, 'done', { startedAt: hoursAgo(72), stateEnteredAt: hoursAgo(5), priorActors: [{ transitionKey: 'submit', userId: SEED.users.bob }] }),
    ]);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ adopted: 2, unchanged: 1, moved: 0 });
    const runs = await adminSql<{ id: string; run_no: number; status: string; root_run_id: string; correlation_key: string; row_id: string; started_by: string; state_key: string; completed_at: Date | null; started_at: Date }>(
      `select r.id, r.run_no, r.status, r.root_run_id, r.correlation_key, r.row_id, r.started_by, s.key state_key, r.completed_at, r.started_at
         from public.workflow_runs r join public.states s on s.id = r.current_state_id where r.workspace_id = $1 order by r.run_no`,
      [ws],
    );
    expect(runs.map((x) => x.state_key)).toEqual(['review', 'approved', 'done']);
    expect(runs.map((x) => Number(x.run_no))).toEqual([1, 2, 3]);
    for (const run of runs) {
      expect(run.root_run_id).toBe(run.id);
      expect(run.correlation_key).toBe(run.id);
      expect(run.status).toBe(run.state_key === 'done' ? 'completed' : 'running');
      expect(run.started_by).not.toBe(SEED.users.alice);
      expect(run.completed_at === null).toBe(run.state_key !== 'done');
    }
    expect(await count(`select count(*)::int n from public.migration_adoptions where workspace_id = $1`)).toBe(3);
    // the status column of each row says where its run is; the write is a migration-origin history entry
    const rel = await relOf(adminSql, tableId);
    const stage = await adminSql<{ id: string; stage: string }>(`select id, stage from ${rel}`);
    for (const run of runs) expect(stage.find((s) => s.id === run.row_id)!.stage).toBe(run.state_key);
    expect(await count(`select count(*)::int n from public.row_history where table_id = $1 and origin <> 'migration'`, [tableId])).toBe(0);
    // history: one migrated entry per run plus one per prior actor
    const hist = await adminSql<{ run_id: string; n: number }>(`select run_id, count(*)::int n from public.run_history where workspace_id = $1 and kind = 'migrated' group by run_id`, [ws]);
    expect(hist.map((h) => h.n).sort()).toEqual([2, 2, 2]);
    // only the approved state has a timer
    const timers = await adminSql<{ run_id: string }>(`select run_id from public.run_timers where workspace_id = $1`, [ws]);
    expect(timers.map((x) => x.run_id)).toEqual([runs.find((x) => x.state_key === 'approved')!.id]);
    const batch = (await adminSql<{ inserted: number; unchanged: number }>(`select inserted, unchanged from public.migration_batches where id = $1`, [runsBatch]))[0]!;
    expect(batch).toEqual({ inserted: 3, unchanged: 1 });
  });

  test('every problem of a request is reported with its index, in one answer, and nothing is written', async () => {
    const [a, b, c, d, e] = await importRows(5);
    expect((await adopt([item(a!, 'review', { priorActors: [{ transitionKey: 'submit', userId: SEED.users.bob }] })])).status).toBe(200);
    const mine = ((await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { name: 'mine' } })).body as { id: string }).id;
    await adminSql(`insert into public.workflow_runs (workspace_id, run_no, workflow_id, version_id, status, table_id, row_id, current_state_id) values ($1, 99, $2, $3, 'running', $4, $5, $6)`, [ws, wf.id, wf.versionId, tableId, d, wf.states.draft]);
    const r = await adopt([
      item(b!, 'review', { priorActors: [{ transitionKey: 'submit', userId: SEED.users.bob }] }), // 0 fine
      item(b!, 'review', { priorActors: [{ transitionKey: 'submit', userId: SEED.users.bob }] }), // 1 same row twice
      item(a!, 'approved', { priorActors: [{ transitionKey: 'submit', userId: SEED.users.bob }] }), // 2 adopted at another state
      item(uuidv7(), 'review'), // 3 no such row
      item(c!, 'nowhere'), // 4 unknown state
      item(mine, 'review'), // 5 created by a user
      item(d!, 'review', { priorActors: [{ transitionKey: 'submit', userId: SEED.users.bob }] }), // 6 live run
      { ...item(c!, 'review'), workflowId: uuidv7() }, // 7 no such workflow
      item(e!, 'review'), // 8 prior actor required
    ]);
    expect(r.status).toBe(422);
    const items = details(r.body).items!;
    expect(items.map((i) => [i.index, i.reason])).toEqual([
      [1, 'adoption_conflict'],
      [3, 'row_not_found'],
      [4, 'unknown_state'],
      [5, 'not_migrated_row'],
      [6, 'live_run'],
      [7, 'workflow_not_found'],
      [8, 'prior_actor_required'],
    ]);
    expect(await count(`select count(*)::int n from public.workflow_runs where workspace_id = $1`)).toBe(2); // the first adoption and the seeded live run
  });

  test('an adoption naming a row a person has edited is refused in the check phase and leaves nothing of the request', async () => {
    const [a, b] = await importRows(2);
    // b is edited by a person: it is no longer an imported row, so the whole request is refused
    const cur = await as('alice').get(`/v1/tables/${tableId}/rows/${b}`);
    expect((await as('alice').patch(`/v1/tables/${tableId}/rows/${b}`).send({ values: { name: 'edited' }, expectedVersion: cur.body.row.version })).status).toBe(200);
    const r = await adopt([item(a!, 'review', { priorActors: [{ transitionKey: 'submit', userId: SEED.users.bob }] }), item(b!, 'review', { priorActors: [{ transitionKey: 'submit', userId: SEED.users.bob }] })]);
    expect(r.status).toBe(409);
    expect(details(r.body).items!.map((i) => [i.index, i.reason])).toEqual([[1, 'not_migrated_row']]);
    expect(await count(`select count(*)::int n from public.workflow_runs where workspace_id = $1`)).toBe(0);
    expect(await count(`select count(*)::int n from public.migration_adoptions where workspace_id = $1`)).toBe(0);
  });

  test('a status write that fails mid-request aborts the whole request: no run, no history, no timer, no status change for any item', async () => {
    const [a, b, c] = await importRows(3);
    const rel = await relOf(adminSql, tableId);
    const fn = `fail_${uuidv7().slice(-8)}`;
    // the third row refuses its status write, after the first two were written
    await adminSql(`create function public.${fn}() returns trigger language plpgsql as $f$ begin if new.id = '${c}'::uuid and new.stage is distinct from old.stage then raise exception 'status write refused'; end if; return new; end $f$`, []);
    await adminSql(`create trigger ${fn} before update on ${rel} for each row execute function public.${fn}()`, []);
    try {
      const done = { priorActors: [{ transitionKey: 'submit', userId: SEED.users.bob }] };
      const r = await adopt([item(a!, 'review', done), item(b!, 'approved', done), item(c!, 'review', done)]);
      expect(r.status).toBeGreaterThanOrEqual(400);
      for (const q of ['workflow_runs', 'migration_adoptions', 'run_timers', 'run_history']) expect(await count(`select count(*)::int n from public.${q} where workspace_id = $1`)).toBe(0);
      expect(await count(`select count(*)::int n from ${rel} where stage is not null and stage <> 'draft'`, [])).toBe(0);
      expect(await count(`select count(*)::int n from public.row_history where table_id = $1 and row_id = any($2::uuid[]) and changes::text like '%stage%'`, [tableId, [a, b, c]])).toBe(0);
      expect(await count(`select inserted + unchanged n from public.migration_batches where id = $1`, [runsBatch])).toBe(0);
    } finally {
      await adminSql(`drop trigger ${fn} on ${rel}`, []);
      await adminSql(`drop function public.${fn}()`, []);
    }
    // with the trigger gone the same request goes through
    expect((await adopt([item(a!, 'review', { priorActors: [{ transitionKey: 'submit', userId: SEED.users.bob }] })])).status).toBe(200);
  });

  /** A second workflow on the same table, with its own status column and its own timer. */
  async function secondWorkflow(businessHours: boolean, col = 'stage2', minutes = 90): Promise<WorkflowFixture> {
    await addStatusColumnForTest(tableId, col, ['new', 'waiting', 'closed']);
    const w = await makeWorkflowFixture(ws, {
      status: 'draft',
      states: ['new', 'waiting', 'closed'],
      transitions: [{ key: 'close', allowedRoles: ['member'], from: 'waiting', to: 'closed' }],
      bindTo: { tableId, statusColumnKey: col },
    });
    await adminSql(`insert into public.state_timers (workspace_id, version_id, state_id, key, after_minutes, action, transition_key, business_hours) values ($1, $2, $3, 'wait', $5, 'fire_transition', 'close', $4)`, [ws, w.versionId, w.states.waiting, businessHours, minutes]);
    await adminSql(`update public.workflow_versions set status = 'published', published_at = now() where workspace_id = $1 and id = $2`, [ws, w.versionId]);
    await adminSql(`update public.workflows set published_version_id = $2 where id = $1`, [w.id, w.versionId]);
    return w;
  }
  const dueOf = async (rowId: string): Promise<number[]> =>
    (await adminSql<{ due: Date }>(`select t.due_at due from public.run_timers t join public.workflow_runs r on r.id = t.run_id where r.workspace_id = $1 and r.row_id = $2 order by t.due_at`, [ws, rowId])).map((x) => x.due.getTime());

  /** The semantic content of a row's histories and timers: ids and timestamps replaced or dropped, entries sorted. */
  async function semantics(rowId: string, w: string): Promise<{ rowHistory: string[]; runHistory: string[]; timers: string[] }> {
    const runs = await adminSql<{ id: string }>(`select id from public.workflow_runs where workspace_id = $1 and row_id = $2`, [w, rowId]);
    const runNames = new Map(runs.map((r, i) => [r.id, `RUN`]));
    const iso = /^\d{4}-\d\d-\d\dT/;
    const norm = (v: unknown): unknown => {
      if (typeof v === 'string') return v === rowId ? 'ROW' : runNames.get(v) ?? (iso.test(v) ? 'TS' : v);
      if (Array.isArray(v)) return v.map(norm);
      if (v && typeof v === 'object')
        return Object.fromEntries(
          Object.entries(v as Record<string, unknown>)
            .filter(([k]) => k !== 'id' && k !== 'seq' && k !== 'trace_id' && !/(^|_)at$/.test(k))
            .map(([k, x]) => [k, norm(x)])
            .sort(([x], [y]) => String(x).localeCompare(String(y))),
        );
      return v;
    };
    const rows = async (q: string, p: unknown[]): Promise<string[]> =>
      (await adminSql<{ j: unknown }>(q, p)).map((r) => JSON.stringify(norm(r.j))).sort();
    return {
      rowHistory: await rows(`select to_jsonb(h) j from public.row_history h where table_id = $1 and row_id = $2`, [tableId, rowId]),
      runHistory: await rows(`select to_jsonb(h) j from public.run_history h join public.workflow_runs r on r.id = h.run_id where r.workspace_id = $1 and r.row_id = $2`, [w, rowId]),
      timers: await rows(`select to_jsonb(t) j from public.run_timers t join public.workflow_runs r on r.id = t.run_id where r.workspace_id = $1 and r.row_id = $2`, [w, rowId]),
    };
  }

  test('one row adopted into two workflows in one request: both runs, both status writes, the second reads the row live', async () => {
    const w2 = await secondWorkflow(false);
    const [a] = await importRows(1);
    const submitted = { priorActors: [{ transitionKey: 'submit', userId: SEED.users.bob }] };
    const r = await adopt([item(a!, 'review', submitted), { workflowId: w2.id, rowId: a!, stateKey: 'waiting', startedAt: hoursAgo(48) }]);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ adopted: 2, unchanged: 0, moved: 0 });
    const row = (await adminSql<{ stage: string; stage2: string }>(`select stage, stage2 from ${await relOf(adminSql, tableId)} where id = $1`, [a]))[0]!;
    expect(row).toEqual({ stage: 'review', stage2: 'waiting' });
    // the same row adopted one workflow per request (the old path) leaves the same row_history, run_history and run_timers as both in one request
    const [b] = await importRows(1);
    expect((await adopt([item(b!, 'review', submitted)])).status).toBe(200);
    expect((await adopt([{ workflowId: w2.id, rowId: b!, stateKey: 'waiting', startedAt: hoursAgo(48) }])).status).toBe(200);
    expect(await semantics(a!, ws)).toEqual(await semantics(b!, ws));
    expect((await semantics(a!, ws)).rowHistory.length).toBeGreaterThanOrEqual(1);
    expect((await semantics(a!, ws)).runHistory.length).toBe(3);
    expect((await semantics(a!, ws)).timers.length).toBe(1);
    expect((await adopt([item(a!, 'review', submitted), { workflowId: w2.id, rowId: a!, stateKey: 'waiting', startedAt: hoursAgo(48) }])).body).toEqual({ adopted: 0, unchanged: 2, moved: 0 });
  });

  test('run numbers are per workflow and stay in order when two workflows interleave in one request', async () => {
    const w2 = await secondWorkflow(false);
    const [a, b, c, d] = await importRows(4);
    const second = (rowId: string) => ({ workflowId: w2.id, rowId, stateKey: 'new', startedAt: hoursAgo(48) });
    expect((await adopt([item(a!, 'draft'), second(a!), second(b!), item(b!, 'draft'), item(c!, 'draft'), second(d!)])).status).toBe(200);
    const runs = await adminSql<{ wf: string; no: number; row_id: string }>(`select workflow_id wf, run_no::int no, row_id from public.workflow_runs where workspace_id = $1 order by workflow_id, run_no`, [ws]);
    const of = (w: string) => runs.filter((x) => x.wf === w);
    expect(of(wf.id).map((x) => [x.no, x.row_id])).toEqual([[1, a], [2, b], [3, c]]);
    expect(of(w2.id).map((x) => [x.no, x.row_id])).toEqual([[1, a], [2, b], [3, d]]);
    // a later request carries on after the highest number of each workflow
    const [e] = await importRows(1);
    expect((await adopt([item(e!, 'draft'), second(e!)])).status).toBe(200);
    const next = await adminSql<{ wf: string; no: number }>(`select workflow_id wf, run_no::int no from public.workflow_runs where workspace_id = $1 and row_id = $2`, [ws, e]);
    expect(next.map((x) => [x.wf, x.no]).sort()).toEqual([[wf.id, 4], [w2.id, 4]].sort());
  });

  test('timers with business hours are due the same in one request of two workflows as in separate requests', async () => {
    const w2 = await secondWorkflow(true, 'stage2', 90);
    const w3 = await secondWorkflow(true, 'stage3', 400);
    const [a, b, c, d] = await importRows(4);
    const at = (w: WorkflowFixture) => (rowId: string) => ({ workflowId: w.id, rowId, stateKey: 'waiting', startedAt: hoursAgo(48), stateEnteredAt: hoursAgo(1) });
    const [one, two] = [at(w2), at(w3)];
    expect((await adopt([one(a!), two(a!), two(b!), one(b!)])).status).toBe(200);
    expect((await adopt([one(c!)])).status).toBe(200);
    expect((await adopt([two(d!)])).status).toBe(200);
    const [da, db, dc, dd] = [await dueOf(a!), await dueOf(b!), await dueOf(c!), await dueOf(d!)];
    expect([da.length, db.length, dc.length, dd.length]).toEqual([2, 2, 1, 1]);
    // the cache must not hand one workflow's timers to the other: each due date agrees with the one-at-a-time one (bounded by the seconds between requests)
    const close = (x: number, y: number) => Math.abs(x - y) < 120_000;
    for (const d2 of [da, db]) {
      expect(d2.some((x) => close(x, dc[0]!))).toBe(true);
      expect(d2.some((x) => close(x, dd[0]!))).toBe(true);
    }
    expect(close(dc[0]!, dd[0]!)).toBe(false);
  });

  test('statement budget: an adoption costs a bounded number of statements per item', async () => {
    const ids = await importRows(40);
    let status = 0;
    const n = await statementsDuring(async () => void (status = (await adopt(ids.map((id) => item(id, 'review', { priorActors: [{ transitionKey: 'submit', userId: SEED.users.bob }] })))).status));
    expect(status).toBe(200);
    expect(n).toBeLessThanOrEqual(40 * RUNS_STATEMENTS_PER_ITEM + CALL_FIXED_STATEMENTS);
  });
});
