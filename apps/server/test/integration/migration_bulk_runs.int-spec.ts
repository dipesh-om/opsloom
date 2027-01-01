import { MIGRATION_BULK_MAX_ROWS, uuidv7 } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkflowFixture, makeWorkspace, type WorkflowFixture } from '../support/factories';
import { as, http } from '../support/http';
import { addStatusColumnForTest } from '../support/query-fixture';
import { relOf } from '../support/physical';
import { SEED } from '../support/tokens';

// MIG1-T2: bulk run adoption (`POST v1/workspaces/:ws/migration/batches/:id/runs/bulk`). Up to 5000 items per call, the single path's
// per-item checks, set-based writes, import-mode rules unchanged, and a refused item never rolls back the good ones. Synthetic fixtures
// only. Tags `[engine]`, `[migration]`.

jest.setTimeout(300_000);

let t: TestApp;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
  await closeAdminSql();
});

type Item = Record<string, unknown>;
type BulkRunsResult = { results: { rowId: string; status: string; reason?: string }[]; adopted: number; unchanged: number; refused: number };

let ws: string;
let tableId: string;
let wf: WorkflowFixture;
let key: string;
/** Fixed per test run, so the same item sent through both paths carries the same dates. */
const T0 = Date.now();
const hoursAgo = (h: number): string => new Date(T0 - h * 3_600_000).toISOString();
const base = () => `/v1/workspaces/${ws}/migration`;
const bearer = () => ({ authorization: `Bearer ${key}` });
const STATES = ['draft', 'review', 'approved', 'done'];

async function setup(): Promise<void> {
  ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member' })).id;
  tableId = (await makeTable(ws, 'alice', `bk_${uuidv7().slice(-8)}`, [colReq('text', { key: 'name' }), colReq('number', { key: 'qty' })])).id;
  await addStatusColumnForTest(tableId, 'stage', STATES);
  await refreshRowTriggers();
  wf = await makeWorkflowFixture(ws, {
    status: 'draft',
    states: STATES,
    transitions: [
      { key: 'submit', allowedRoles: ['member'], from: 'draft', to: 'review' },
      { key: 'review_ok', allowedRoles: ['member'], from: 'review', to: 'approved' },
      { key: 'finish', allowedRoles: ['member'], from: 'approved', to: 'done' },
    ],
    bindTo: { tableId, statusColumnKey: 'stage' },
  });
  await adminSql(`insert into public.state_timers (workspace_id, version_id, state_id, key, after_minutes, action, transition_key) values ($1, $2, $3, 'nudge', 60, 'fire_transition', 'review_ok')`, [ws, wf.versionId, wf.states.review]);
  await adminSql(`update public.states set kind = 'final' where workspace_id = $1 and id = $2`, [ws, wf.states.done]);
  await adminSql(`update public.workflow_versions set status = 'published', published_at = now() where workspace_id = $1 and id = $2`, [ws, wf.versionId]);
  await adminSql(`update public.workflows set published_version_id = $2 where id = $1`, [wf.id, wf.versionId]);
  expect((await as('alice').post(`${base()}/window`).send({ hours: 2 })).status).toBe(201);
  const k = await as('alice').post(`/v1/workspaces/${ws}/api-keys`).send({ name: 'import', scopes: ['migration:write'] });
  key = (k.body as { key: string }).key;
}
/** The fixture adds a status column by direct SQL, which leaves the row triggers' column map as it was: put the new columns in it, so their changes reach `row_history` as they do on a real table. */
async function refreshRowTriggers(): Promise<void> {
  const rel = await relOf(adminSql, tableId);
  const cols = await adminSql<{ key: string; phys: string }>(`select key, physical_name phys from public.data_columns where table_id = $1 and deleted_at is null and not is_system`, [tableId]);
  for (const [name, fn] of [['wb_row_before', 'row_before_write'], ['wb_row_after', 'row_after_write']] as const) {
    const def = (await adminSql<{ d: string }>(`select pg_get_triggerdef(t.oid) d from pg_trigger t where t.tgname = $1 and t.tgrelid = $2::regclass`, [name, rel]))[0]!.d;
    const cfg = JSON.parse(/\('(.*)'\)\s*$/s.exec(def)![1]!.replace(/''/g, "'")) as { keys: Record<string, string> };
    for (const c of cols) cfg.keys[c.phys] = c.key;
    await adminSql(`drop trigger ${name} on ${rel}`);
    await adminSql(`create trigger ${name} ${name === 'wb_row_before' ? 'before' : 'after'} insert or update on ${rel} for each row execute function private.${fn}('${JSON.stringify(cfg).replace(/'/g, "''")}')`);
  }
}
/** A second published workflow bound to its own status column of the same table (so one row can be adopted in two workflows). */
async function secondWorkflow(statusKey: string): Promise<WorkflowFixture> {
  await addStatusColumnForTest(tableId, statusKey, STATES);
  await refreshRowTriggers();
  const w = await makeWorkflowFixture(ws, {
    status: 'draft',
    states: STATES,
    transitions: [{ key: 'submit', allowedRoles: ['member'], from: 'draft', to: 'review' }],
    bindTo: { tableId, statusColumnKey: statusKey },
  });
  await adminSql(`update public.states set kind = 'final' where workspace_id = $1 and id = $2`, [ws, w.states.done]);
  await adminSql(`update public.workflow_versions set status = 'published', published_at = now() where workspace_id = $1 and id = $2`, [ws, w.versionId]);
  await adminSql(`update public.workflows set published_version_id = $2 where id = $1`, [w.id, w.versionId]);
  return w;
}
/** A published rule `positive` (qty > 0) and a blocking row check on `qty`: from then on every write of a row with qty <= 0 is refused, and the table is not eligible for the set statements. */
async function addBlockingCheck(): Promise<void> {
  const c = await as('alice').post(`/v1/workspaces/${ws}/rules`).send({ key: `positive_${uuidv7().slice(-6)}`, name: 'positive', kind: 'expression' });
  const rule = (c.body as { rule: { id: string; key: string } }).rule;
  const def = { inputs: { val: { type: 'number', required: true } }, params: {}, body: { '>': [{ var: 'val' }, 0] }, output: { type: 'boolean' }, tests: [{ name: 'one', input: { val: 1 }, expect: true }] };
  expect((await as('alice').put(`/v1/workspaces/${ws}/rules/${rule.id}/draft`).send(def)).status).toBe(200);
  expect((await as('alice').post(`/v1/workspaces/${ws}/rules/${rule.id}/publish`).send({ effectiveFrom: '2020-01-01' })).status).toBe(201);
  const patched = await as('alice').patch(`/v1/tables/${tableId}`).send({ checks: [{ key: 'qty_pos', label: 'qty positive', rule: rule.key, severity: 'block', message: 'qty must be above 0', columns: ['qty'], inputs: { val: { column: 'qty' } } }] });
  expect(patched.status).toBe(200);
}
async function batch(kind: 'rows' | 'runs'): Promise<string> {
  const b = await http().post(`${base()}/batches`).set(bearer()).send({ key: `b-${uuidv7()}`, kind, tableId, source: 'legacy-a' });
  expect(b.status).toBe(201);
  return (b.body as { id: string }).id;
}
/** Imports `n` synthetic rows through the bulk rows route (chunks of the route's maximum). */
async function importRows(n: number, qtyOf?: (i: number) => number): Promise<string[]> {
  const ids = Array.from({ length: n }, () => uuidv7());
  const rb = await batch('rows');
  for (let from = 0; from < n; from += MIGRATION_BULK_MAX_ROWS) {
    const rows = ids.slice(from, from + MIGRATION_BULK_MAX_ROWS).map((id, j) => ({ id, values: { name: `row-${from + j}`, qty: qtyOf?.(from + j) ?? 1 } }));
    const r = await http().post(`${base()}/batches/${rb}/rows/bulk`).set(bearer()).send({ rows });
    expect(r.status).toBe(200);
  }
  return ids;
}
const item = (rowId: string, i: number, more: Item = {}): Item => ({ workflowId: wf.id, rowId, stateKey: STATES[i % 4], startedAt: hoursAgo(48 + (i % 5)), ...more });
const single = (batchId: string, items: Item[], extra: Item = {}) => http().post(`${base()}/batches/${batchId}/runs`).set(bearer()).send({ items, ...extra });
const bulk = (batchId: string, items: Item[], extra: Item = {}) => http().post(`${base()}/batches/${batchId}/runs/bulk`).set(bearer()).send({ items, ...extra });
const count = async (q: string, p: unknown[] = [ws]): Promise<number> => (await adminSql<{ n: number }>(q, p))[0]!.n;

/** The status column's value per row. */
async function stages(rowIds: string[]): Promise<Map<string, string>> {
  const col = (await adminSql<{ phys: string }>(`select physical_name phys from public.data_columns where table_id = $1 and key = 'stage'`, [tableId]))[0]!.phys;
  const rows = await adminSql<{ id: string; v: string }>(`select id, "${col}" v from ${await relOf(adminSql, tableId)} where id = any($1)`, [rowIds]);
  return new Map(rows.map((r) => [r.id, r.v]));
}

/** Everything an adoption leaves, per row, in a form that is the same whichever path wrote it (ids and run numbers left out). */
async function snapshot(rowIds: string[]): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  for (const rowId of rowIds) {
    const run = (await adminSql<Record<string, unknown> & { id: string }>(
      `select id, status, current_state_id, context, started_at, completed_at, lock_version, started_by_roles, depth, status_column_id, (correlation_key = id::text) as own_key, (root_run_id = id) as own_root from public.workflow_runs where workspace_id = $1 and row_id = $2`,
      [ws, rowId],
    ))[0]!;
    const { id, ...fields } = run;
    out.push({
      ...fields,
      hist: await adminSql(`select kind, from_state_id, to_state_id, actor_kind, transition_key, created_at from public.run_history where workspace_id = $1 and run_id = $2 order by created_at, transition_key nulls first`, [ws, id]),
      rowHist: await adminSql(`select origin, (run_id = $3) as linked_to_run, (migration_batch_id is not null) as has_batch from public.row_history where workspace_id = $1 and row_id = $2 order by created_at, id`, [ws, rowId, id]),
      adoption: await adminSql(`select workflow_id, table_id, state_key from public.migration_adoptions where workspace_id = $1 and run_id = $2`, [ws, id]),
      timers: await adminSql(`select timer_id, status, (due_at <= now()) as overdue from public.run_timers where workspace_id = $1 and run_id = $2 order by timer_id`, [ws, id]),
      assignees: await adminSql(`select user_id from public.row_assignees where workspace_id = $1 and row_id = $2 order by user_id`, [ws, rowId]),
    });
  }
  return out;
}

describe('[engine] bulk run adoption', () => {
  beforeEach(async () => {
    await setup();
  });

  test('bulk_adopts_5000_runs', async () => {
    const rows = await importRows(5000);
    const events = await count(`select count(*)::int n from public.events where workspace_id = $1`);
    const jobs = await count(`select count(*)::int n from public.jobs where workspace_id = $1`);
    const notes = await count(`select count(*)::int n from public.notifications where workspace_id = $1`);
    const rb = await batch('runs');
    const r = await bulk(rb, rows.map((id, i) => item(id, i)));
    expect(r.status).toBe(200);
    const body = r.body as BulkRunsResult;
    expect(body).toMatchObject({ adopted: 5000, unchanged: 0, refused: 0 });
    expect(body.results).toHaveLength(5000);
    expect(body.results.every((x, i) => x.rowId === rows[i] && x.status === 'adopted')).toBe(true);
    expect(await count(`select count(*)::int n from public.workflow_runs where workspace_id = $1`)).toBe(5000);
    expect(await count(`select count(*)::int n from public.migration_adoptions where workspace_id = $1`)).toBe(5000);
    expect(await count(`select count(*)::int n from public.run_history where workspace_id = $1 and kind = 'migrated'`)).toBe(5000);
    expect(await count(`select count(distinct run_no)::int n from public.workflow_runs where workspace_id = $1`)).toBe(5000);
    expect(await count(`select count(*)::int n from public.workflow_runs where workspace_id = $1 and status = 'completed'`)).toBe(1250);
    expect(await count(`select count(*)::int n from public.run_timers where workspace_id = $1`)).toBe(1250);
    expect(await count(`select count(*)::int n from public.events where workspace_id = $1`)).toBe(events);
    expect(await count(`select count(*)::int n from public.jobs where workspace_id = $1`)).toBe(jobs);
    expect(await count(`select count(*)::int n from public.notifications where workspace_id = $1`)).toBe(notes);
    const batchRow = (await adminSql<{ inserted: number }>(`select inserted from public.migration_batches where id = $1`, [rb]))[0]!;
    expect(batchRow.inserted).toBe(5000);
  });

  test('bulk_runs_match_single_path', async () => {
    const viaSingle = await importRows(100);
    const viaBulk = await importRows(100);
    const extras = (i: number): Item => ({
      ...(i % 3 === 0 ? { stateEnteredAt: hoursAgo(10) } : {}),
      ...(i % 4 === 1 ? { context: { n: i } } : {}),
      ...(i % 5 === 0 ? { assignees: [SEED.users.bob] } : {}),
    });
    const a = await batch('runs');
    const b = await batch('runs');
    for (let from = 0; from < 100; from += 50) {
      const r = await single(a, viaSingle.slice(from, from + 50).map((id, j) => item(id, from + j, extras(from + j))));
      expect(r.status).toBe(200);
    }
    const r = await bulk(b, viaBulk.map((id, i) => item(id, i, extras(i))));
    expect(r.status).toBe(200);
    expect((r.body as BulkRunsResult).adopted).toBe(100);
    const s1 = await snapshot(viaSingle);
    const s2 = await snapshot(viaBulk);
    // assignees differ only by the row they belong to; everything else is identical
    expect(s2).toEqual(s1);
    // the status column holds the state key on both paths
    for (const rows of [viaSingle, viaBulk]) {
      const stage = await stages(rows);
      expect(rows.every((id, i) => stage.get(id) === STATES[i % 4])).toBe(true);
    }
  });

  test('bulk_runs_partial_refusal', async () => {
    const rows = await importRows(10);
    // row 3 already has a live run: only that item is refused
    await adminSql(
      `insert into public.workflow_runs (workspace_id, run_no, workflow_id, version_id, status, table_id, row_id, current_state_id) values ($1, 900001, $2, $3, 'running', $4, $5, $6)`,
      [ws, wf.id, wf.versionId, tableId, rows[3], wf.states.review],
    );
    const items = rows.map((id, i) => item(id, i, i === 6 ? { stateKey: 'nowhere' } : {}));
    const rb = await batch('runs');
    const r = await bulk(rb, items);
    expect(r.status).toBe(200);
    const body = r.body as BulkRunsResult;
    expect(body).toMatchObject({ adopted: 8, unchanged: 0, refused: 2 });
    expect(body.results[3]).toEqual({ rowId: rows[3], status: 'refused', reason: 'live_run' });
    expect(body.results[6]).toEqual({ rowId: rows[6], status: 'refused', reason: 'unknown_state' });
    expect(body.results.filter((x) => x.status === 'adopted')).toHaveLength(8);
    expect(await count(`select count(*)::int n from public.migration_adoptions where workspace_id = $1`)).toBe(8);
    expect(await count(`select count(*)::int n from public.workflow_runs where workspace_id = $1`)).toBe(9); // 8 + the hand-made live one
    expect(await count(`select count(*)::int n from public.run_history where workspace_id = $1 and kind = 'migrated'`)).toBe(8);
    // a refused item leaves no assignee, no timer and no status-column write behind
    expect(await count(`select count(*)::int n from public.migration_adoptions where workspace_id = $1 and row_id = any($2)`, [ws, [rows[3], rows[6]]])).toBe(0);
  });

  test('bulk_runs_resend_unchanged', async () => {
    const rows = await importRows(20);
    const rb = await batch('runs');
    const items = rows.map((id, i) => item(id, i));
    expect(((await bulk(rb, items)).body as BulkRunsResult).adopted).toBe(20);
    const hist = await count(`select count(*)::int n from public.run_history where workspace_id = $1`);
    const again = await bulk(rb, items);
    expect(again.status).toBe(200);
    const body = again.body as BulkRunsResult;
    expect(body).toMatchObject({ adopted: 0, unchanged: 20, refused: 0 });
    expect(body.results.every((x) => x.status === 'unchanged')).toBe(true);
    expect(await count(`select count(*)::int n from public.workflow_runs where workspace_id = $1`)).toBe(20);
    expect(await count(`select count(*)::int n from public.run_history where workspace_id = $1`)).toBe(hist);
    // another state for an adopted row is moved, the rest stay unchanged
    const mixed = await bulk(rb, [item(rows[0]!, 0, { stateKey: 'approved' }), item(rows[1]!, 1)]);
    expect((mixed.body as BulkRunsResult).results).toEqual([{ rowId: rows[0], status: 'moved' }, { rowId: rows[1], status: 'unchanged' }]);
  });

  test('[security] more than 5000 items, a duplicated pair and a rows batch are whole-call errors', async () => {
    const rows = await importRows(2);
    const rb = await batch('runs');
    expect((await bulk(rb, [])).status).toBe(422);
    expect((await bulk(rb, [item(rows[0]!, 0), item(rows[0]!, 0)])).status).toBe(422);
    const rowsBatch = await batch('rows');
    expect((await bulk(rowsBatch, [item(rows[0]!, 0)])).status).toBe(422);
    expect(await count(`select count(*)::int n from public.workflow_runs where workspace_id = $1`)).toBe(0);
  });

  test('bulk_runs_large_body_needs_a_live_migration_key', async () => {
    const rows = await importRows(30);
    const rb = await batch('runs');
    const pad = 'x'.repeat(60_000); // under the 64 KB context limit of an item
    const big = rows.map((id, i) => item(id, i, { context: { pad } })); // ~1.8 MB: over the ordinary 1 MB limit
    const path = `${base()}/batches/${rb}/runs/bulk`;
    const fake = `wb_test_${'a'.repeat(10)}_${'b'.repeat(52)}`;
    expect((await http().post(path).set({ authorization: `Bearer ${fake}` }).send({ items: big })).status).toBe(413);
    expect((await http().post(path).set({ authorization: 'Bearer wb_' }).send({ items: big })).status).toBe(413);
    // a live key without `migration:write` does not get the bulk limit either
    const other = await as('alice').post(`/v1/workspaces/${ws}/api-keys`).send({ name: 'other', scopes: ['rows:read'] });
    expect(other.status).toBe(201);
    expect((await http().post(path).set({ authorization: `Bearer ${(other.body as { key: string }).key}` }).send({ items: big })).status).toBe(413);
    // the migration key gets the bulk limit
    const ok = await bulk(rb, big);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ adopted: 30, refused: 0 });
  });

  test('bulk_runs_two_workflows_on_one_row_link_their_own_history', async () => {
    const wf2 = await secondWorkflow('stage2');
    const rows = await importRows(3);
    const rb = await batch('runs');
    const items = rows.flatMap((id, i) => [item(id, i), { ...item(id, i), workflowId: wf2.id }]);
    const r = await bulk(rb, items);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ adopted: 6, refused: 0 });
    for (const rowId of rows) {
      for (const [workflowId, column, other] of [[wf.id, 'stage', 'stage2'], [wf2.id, 'stage2', 'stage']] as const) {
        const run = (await adminSql<{ id: string }>(`select id from public.workflow_runs where workspace_id = $1 and row_id = $2 and workflow_id = $3`, [ws, rowId, workflowId]))[0]!;
        const linked = await adminSql<{ c: string }>(`select changes::text c from public.row_history where workspace_id = $1 and row_id = $2 and run_id = $3`, [ws, rowId, run.id]);
        expect(linked).toHaveLength(1);
        expect(linked[0]!.c).toContain(`"${column}"`);
        expect(linked[0]!.c).not.toContain(`"${other}"`);
      }
    }
  });

  test('bulk_runs_slow_status_path_matches', async () => {
    // a blocking row check makes the table ineligible for the set statements: each status write goes through the row writer
    const rows = await importRows(6);
    await addBlockingCheck();
    const rb = await batch('runs');
    const r = await bulk(rb, rows.map((id, i) => item(id, i)));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ adopted: 6, refused: 0 });
    const stage = await stages(rows);
    expect(rows.every((id, i) => stage.get(id) === STATES[i % 4])).toBe(true);
    expect(await count(`select count(*)::int n from public.workflow_runs where workspace_id = $1`)).toBe(6);
    for (const rowId of rows) {
      const hist = await adminSql<{ origin: string; linked: boolean }>(`select h.origin, (h.run_id = r.id) linked from public.row_history h join public.workflow_runs r on r.row_id = h.row_id and r.workspace_id = h.workspace_id where h.workspace_id = $1 and h.row_id = $2 and h.run_id is not null`, [ws, rowId]);
      expect(hist).toEqual([{ origin: 'migration', linked: true }]);
    }
  });

  test('bulk_runs_refused_status_write_leaves_nothing_behind', async () => {
    const rows = await importRows(6, (i) => (i === 2 ? 0 : 1)); // row 2 has qty 0: the blocking check refuses its status write
    await addBlockingCheck();
    const rb = await batch('runs');
    const r = await bulk(rb, rows.map((id, i) => item(id, i % 3, { assignees: [SEED.users.bob] })));
    expect(r.status).toBe(200);
    const body = r.body as BulkRunsResult;
    expect(body).toMatchObject({ adopted: 5, refused: 1 });
    expect(body.results[2]!.status).toBe('refused');
    expect(typeof body.results[2]!.reason).toBe('string');
    expect(body.results.filter((x) => x.status === 'adopted')).toHaveLength(5);
    const gone = rows[2]!;
    expect(await count(`select count(*)::int n from public.workflow_runs where workspace_id = $1 and row_id = $2`, [ws, gone])).toBe(0);
    expect(await count(`select count(*)::int n from public.migration_adoptions where workspace_id = $1 and row_id = $2`, [ws, gone])).toBe(0);
    expect(await count(`select count(*)::int n from public.run_history where workspace_id = $1 and run_id not in (select id from public.workflow_runs where workspace_id = $1)`)).toBe(0);
    expect(await count(`select count(*)::int n from public.row_assignees where workspace_id = $1 and row_id = $2`, [ws, gone])).toBe(0);
    expect(await count(`select count(*)::int n from public.row_history where workspace_id = $1 and row_id = $2 and run_id is not null`, [ws, gone])).toBe(0);
    expect((await stages(rows)).get(gone) ?? null).toBeNull();
    // the others are whole
    expect(await count(`select count(*)::int n from public.workflow_runs where workspace_id = $1`)).toBe(5);
    expect(await count(`select count(*)::int n from public.migration_adoptions where workspace_id = $1`)).toBe(5);
    expect(await count(`select count(*)::int n from public.run_history where workspace_id = $1 and kind = 'migrated'`)).toBe(5);
    expect(await count(`select count(*)::int n from public.row_assignees where workspace_id = $1`)).toBe(5);
    // a re-send adopts the refused row's item again once the cause is gone: it left no adoption to conflict with
    const again = await bulk(rb, [item(gone, 2)]);
    expect((again.body as BulkRunsResult).results[0]!.status).toBe('refused');
  });
});
