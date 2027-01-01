// Track D Task 9: the row-facing emitter targets: `notify` (recipients who may read the row) and `create_row` /
// `update_row` (written through RowWriter as the workflow's service identity, origin 'workflow', with the run's id).
// The run moves through applyMove-driven starts: an emitter on the initial state fires when the run starts.
import { randomUUID } from 'node:crypto';
import { type EmitterInput, type RunDTO, type TableDTO, uuidv7 } from '@wb/types';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { afterCommit } from '../../src/db/after-commit';
import { DbService } from '../../src/db/db.service';
import { EventBus } from '../../src/modules/jobs/event-bus';
import { RowEvents } from '../../src/modules/rows/row-events';
import { RowWriter } from '../../src/modules/rows/row-writer';
import { TableCatalog } from '../../src/modules/tables/table-catalog';
import { EngineJobsService } from '../../src/modules/engine/jobs/engine-jobs.service';
import { colReq, addRole, defineAttr, dropCreatedWorkspaces, makeModule, makeTable, makeWorkflow, makeWorkspace, setGrant, setRoleKeys, suspend } from '../support/factories';
import { createTestApp, type TestApp } from '../support/app';
import { adminClient, adminSql } from '../support/db';
import { as } from '../support/http';
import { JOBS_CONFIG, type JobsConfig } from '../../src/modules/jobs/jobs.config';
import { drainQueue, readQueue } from '../support/jobs';
import { pauseWorkspace } from '../support/outbox';
import { SEED } from '../support/tokens';

const REGIONS = { choices: [{ value: 'south', label: 'South' }, { value: 'north', label: 'North' }] };
/**
 * Publish now refuses these configurations (`emitter_config` and friends), but the handlers keep the same checks as a
 * backstop, and those are what these tests exercise. An emitter whose config carries `__force` is published with the rest
 * of its config (which must validate) and then has `__force` written over it, in one transaction with the published-graph
 * lock trigger switched off for that session (`session_replication_role = replica`).
 */
async function forceConfigs(versionId: string): Promise<void> {
  const c = await adminClient();
  try {
    await c.query('begin');
    await c.query(`set local session_replication_role = replica`);
    await c.query(`update public.emitters set config = config -> '__force' where version_id = $1 and config ? '__force'`, [versionId]);
    await c.query('commit');
  } catch (err) {
    await c.query('rollback');
    throw err;
  } finally {
    c.release();
  }
}

const NO_HOOKS = { condition: null, payloadMapping: {}, retry: null, onFailure: null, writeBack: null, transform: null, enabled: true };

describe('[workflows] row emitter targets (Task 9)', () => {
  let t: TestApp;
  let ws: string;
  let orders: TableDTO;
  let vendors: TableDTO;
  let lineItems: TableDTO;
  let statusColumnId = '';
  let seq = 0;

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member', dave: 'member', erin: 'member', frank: 'member' })).id;
    await defineAttr(ws, 'region', 'text');
    const setRegion = (user: keyof typeof SEED.users, region: string) =>
      adminSql(`update public.workspace_members set attributes = $1::jsonb where workspace_id = $2 and user_id = $3`, [JSON.stringify({ region }), ws, SEED.users[user]]);
    await setRegion('bob', 'south');
    await setRegion('erin', 'south');
    await setRegion('carol', 'south');
    await setRegion('dave', 'north');
    await addRole(ws, 'buyer', []);
    for (const u of ['bob', 'carol', 'dave', 'erin'] as const) await setRoleKeys(ws, u, ['buyer']);
    await suspend(ws, 'carol');

    const moduleId = (await makeModule(ws, 'alice', 'row_targets')).id;
    vendors = await makeTable(ws, 'alice', 'vendors', [colReq('text', { key: 'name' }), colReq('text', { key: 'last_po' })], { moduleId });
    lineItems = await makeTable(ws, 'alice', 'line_items', [colReq('text', { key: 'sku' }), colReq('number', { key: 'qty' }), colReq('text', { key: 'note' })], { moduleId });
    orders = await makeTable(
      ws,
      'alice',
      'orders',
      [
        colReq('text', { key: 'name' }),
        colReq('number', { key: 'amount' }),
        colReq('single_select', { key: 'region', options: REGIONS }),
        colReq('link', { key: 'vendor', linkTableId: vendors.id }),
        colReq('member', { key: 'buyer_user' }),
      ],
      { moduleId, memberActions: null },
    );
    await setGrant(ws, orders.id, 'member', []); // no module default for a plain member: only the buyer role reads orders
    // a buyer reads the orders of her own region only; frank holds no role: he can read nothing
    await setGrant(ws, orders.id, 'buyer', ['view'], { view: { '==': [{ var: 'row.region' }, { var: 'actor.attributes.region' }] } });
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const postRow = async (tableId: string, values: Record<string, unknown>): Promise<string> => {
    const r = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values });
    expect(r.status).toBe(201);
    return r.body.id as string;
  };
  const emit = (target: EmitterInput['target'], config: Record<string, unknown>, extra: Partial<EmitterInput> = {}): EmitterInput => ({
    emitOn: 'state_enter',
    stateKey: 'ordered',
    target,
    config,
    ...NO_HOOKS,
    ...extra,
  });

  /** A workflow bound to `orders.stage` with `emitters` on its initial state, a run started on a fresh order row. */
  const runWith = async (emitters: EmitterInput[], row: Record<string, unknown> = {}): Promise<{ run: RunDTO; rowId: string; workflowId: string }> => {
    const key = `t9_rows_${++seq}`;
    const wf = await makeWorkflow(ws, 'alice', {
      key,
      states: [{ key: 'ordered', name: 'Ordered', kind: 'initial' }, { key: 'notified', name: 'Notified', kind: 'final' }],
      transitions: [{ key: 'notify', name: 'Notify', fromStateKey: 'ordered', toStateKey: 'notified' }],
      emitters,
      binding: { tableId: orders.id, statusColumn: { key: `stage_${seq}`, label: `Stage ${seq}` } },
    });
    await forceConfigs(wf.versionId);
    [{ id: statusColumnId }] = await adminSql<{ id: string }>(`select status_column_id id from public.table_workflows where workflow_id = $1`, [wf.workflowId]);
    const rowId = await postRow(orders.id, { name: 'PO-1', amount: 5, region: 'south', ...row });
    const r = await as('alice').post(`/v1/tables/${orders.id}/rows/${rowId}/runs/${statusColumnId}`).send({ input: {} });
    expect(r.status).toBe(201);
    return { run: r.body as RunDTO, rowId, workflowId: wf.workflowId };
  };
  const jobOf = async (runId: string, kind: string) =>
    (
      await adminSql<{ status: string; attempts: number; dead_reason: string | null; last_error: string | null; result: Record<string, unknown> | null }>(
        `select status, attempts, dead_reason, last_error, result from public.jobs where run_id = $1 and kind = $2 order by created_at desc limit 1`,
        [runId, kind],
      )
    )[0];

  describe('notify', () => {
    test('a role reaches only active members who can read the row (suspended and out-of-scope readers are excluded)', async () => {
      const { run, rowId } = await runWith([emit('notify', { to: { kind: 'role', value: 'buyer' }, title: 'Order {{row.name}} needs you', body: 'Amount {{row.amount}}' })]);
      await drainQueue('wb_jobs');
      const rows = await adminSql<{ user_id: string; kind: string; title: string; body: string; link: string; table_id: string; row_id: string; run_id: string }>(
        `select user_id, kind, title, body, link, table_id, row_id, run_id from public.notifications where workspace_id = $1 and run_id = $2`,
        [ws, run.id],
      );
      // bob and erin: buyers in the south (the row's region); carol is suspended, dave reads the north only, frank has no role
      expect(rows.map((r) => r.user_id).sort()).toEqual([SEED.users.bob, SEED.users.erin].sort());
      for (const r of rows) {
        expect(r).toMatchObject({ kind: 'notify', title: 'Order PO-1 needs you', body: 'Amount 5', table_id: orders.id, row_id: rowId, run_id: run.id, link: `/${ws}/t/${orders.id}/r/${rowId}` });
      }
      expect(await jobOf(run.id, 'notify')).toMatchObject({ status: 'done' });
    });

    test('admins and a member column reach their (readable) members', async () => {
      const { run } = await runWith(
        [
          emit('notify', { to: { kind: 'admins' }, title: 'admins' }),
          emit('notify', { to: { kind: 'column', value: 'buyer_user' }, title: 'column' }),
        ],
        { buyer_user: SEED.users.bob },
      );
      await drainQueue('wb_jobs');
      const rows = await adminSql<{ user_id: string; title: string }>(`select user_id, title from public.notifications where workspace_id = $1 and run_id = $2 order by title`, [ws, run.id]);
      // alice (owner) reads every row; bob (south) reads this one
      expect(rows.filter((r) => r.title === 'admins').map((r) => r.user_id)).toEqual([SEED.users.alice]);
      expect(rows.filter((r) => r.title === 'column').map((r) => r.user_id)).toEqual([SEED.users.bob]);
    });

    test('a notify without a recipient kind is dead (invalid_config)', async () => {
      const { run } = await runWith([emit('notify', { to: { kind: 'admins' }, title: 't', __force: { to: { kind: 'nobody' }, title: 't' } })]);
      await drainQueue('wb_jobs', { ignoreDelay: true });
      expect(await jobOf(run.id, 'notify')).toMatchObject({ status: 'dead', attempts: 1 });
      expect((await jobOf(run.id, 'notify')).last_error).toMatch(/invalid_config/);
    });
  });

  describe('create_row and update_row', () => {
    test('create_row inserts a row with origin workflow and the run in row_history', async () => {
      const { run } = await runWith([emit('create_row', { table: 'line_items', mapping: { sku: '$.payload.row.name', qty: '$.payload.row.amount', note: 'from {{run.workflowKey}}' } })]);
      await drainQueue('wb_jobs');
      const [h] = await adminSql<{ origin: string; run_id: string | null; actor_id: string | null; changes: Record<string, unknown> }>(
        `select origin, run_id, actor_id, changes from row_history where workspace_id = $1 and table_id = $2 order by created_at desc limit 1`,
        [ws, lineItems.id],
      );
      expect(h).toMatchObject({ origin: 'workflow', run_id: run.id, actor_id: null });
      const job = await jobOf(run.id, 'create_row');
      expect(job.status).toBe('done');
      expect(typeof job.result?.rowId).toBe('string');
      const listed = await as('alice').get(`/v1/tables/${lineItems.id}/rows/${job.result?.rowId as string}`);
      expect(listed.body.row.values).toMatchObject({ sku: 'PO-1', qty: 5 });
    });

    test('update_row resolves the row by its reference template and maps values', async () => {
      const vendorId = await postRow(vendors.id, { name: 'Acme', last_po: 'none' });
      const { run } = await runWith([emit('update_row', { table: 'vendors', rowRef: '$.payload.row.vendor', mapping: { last_po: '$.payload.row.name' } })], { vendor: vendorId });
      await drainQueue('wb_jobs');
      expect(await jobOf(run.id, 'update_row')).toMatchObject({ status: 'done', result: { rowId: vendorId } });
      const v = await as('alice').get(`/v1/tables/${vendors.id}/rows/${vendorId}`);
      expect(v.body.row.values).toMatchObject({ name: 'Acme', last_po: 'PO-1' });
      const [h] = await adminSql<{ origin: string; run_id: string }>(`select origin, run_id from row_history where workspace_id = $1 and row_id = $2 order by created_at desc limit 1`, [ws, vendorId]);
      expect(h).toEqual({ origin: 'workflow', run_id: run.id });
    });

    test('update_row: a reference that names no row is dead, and nothing is created', async () => {
      const before = (await adminSql<{ n: number }>(`select count(*)::int n from row_history where workspace_id = $1 and table_id = $2`, [ws, vendors.id]))[0].n;
      const { run } = await runWith([
        emit('update_row', { table: 'vendors', rowRef: '$.payload.row.vendor', mapping: { last_po: 'x' } }),
        emit('update_row', { table: 'vendors', rowRef: randomUUID(), mapping: { last_po: 'x' } }, { position: 1 }),
      ]);
      await drainQueue('wb_jobs', { ignoreDelay: true });
      // jobs of one transaction share created_at: order by the emitter's position, not by time
      const jobs = await adminSql<{ status: string; attempts: number; last_error: string }>(
        `select j.status, j.attempts, j.last_error from public.jobs j where j.run_id = $1 and j.kind = 'update_row'
         order by (select e.position from public.emitters e where e.id = (j.payload->>'actionId')::uuid), j.id`,
        [run.id],
      );
      expect(jobs).toHaveLength(2);
      for (const j of jobs) expect(j).toMatchObject({ status: 'dead', attempts: 1 });
      expect(jobs[0].last_error).toMatch(/^invalid_values: rowRef did not resolve/);
      expect(jobs[1].last_error).toMatch(/^not_found/);
      expect((await adminSql<{ n: number }>(`select count(*)::int n from row_history where workspace_id = $1 and table_id = $2`, [ws, vendors.id]))[0].n).toBe(before);
    });

    test('an invalid mapped value dead-letters the job with invalid_values, once', async () => {
      const itemsBefore = (await adminSql(`select 1 from row_history where table_id = $1`, [lineItems.id])).length;
      const { run } = await runWith([emit('create_row', { table: 'line_items', mapping: { sku: 'x', qty: 'not a number' } })]);
      await drainQueue('wb_jobs', { ignoreDelay: true });
      const job = await jobOf(run.id, 'create_row');
      expect(job).toMatchObject({ status: 'dead', attempts: 1 });
      expect(job.last_error).toMatch(/invalid_values/);
      expect((await adminSql(`select 1 from row_history where table_id = $1`, [lineItems.id]).then((r) => r.length))).toBe(itemsBefore);
    });

    test('the mapping cannot write the status column (the run id must not open the engine gate)', async () => {
      const statusKey = `stage_${seq + 1}`; // the status column the run's own binding creates
      const { run } = await runWith([emit('create_row', { table: 'orders', mapping: { name: 'sneaky' }, __force: { table: 'orders', mapping: { name: 'sneaky', [statusKey]: 'notified' } } })]);
      await drainQueue('wb_jobs', { ignoreDelay: true });
      const job = await jobOf(run.id, 'create_row');
      expect(job).toMatchObject({ status: 'dead', attempts: 1 });
      expect(job.last_error).toMatch(/invalid_values.*(status|workflow)/i);
      // nothing was written by the job: no history row of origin workflow carries the mapped name
      expect((await adminSql(`select 1 from row_history where workspace_id = $1 and table_id = $2 and changes::text like '%sneaky%'`, [ws, orders.id])).length).toBe(0);
    });

    test('an unknown table key is dead (not_found), a column the table lacks is invalid_values', async () => {
      const { run } = await runWith([
        emit('create_row', { table: 'orders', mapping: {}, __force: { table: 'no_such_table', mapping: { a: 1 } } }),
        emit('create_row', { table: 'line_items', mapping: {}, __force: { table: 'line_items', mapping: { no_such_column: 1 } } }, { position: 1 }),
      ]);
      await drainQueue('wb_jobs', { ignoreDelay: true });
      const jobs = await adminSql<{ status: string; attempts: number; last_error: string }>(
        `select j.status, j.attempts, j.last_error from public.jobs j where j.run_id = $1 and j.kind = 'create_row'
         order by (select e.position from public.emitters e where e.id = (j.payload->>'actionId')::uuid), j.id`,
        [run.id],
      );
      expect(jobs.map((j) => j.status)).toEqual(['dead', 'dead']);
      expect(jobs[0].last_error).toMatch(/^not_found: /);
      expect(jobs[1].last_error).toMatch(/^(invalid_values|unknown_column)/);
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Track D Task 15 / 15b: row_created, row_updated and inflow_event initiators (`engine.initiators` on row.created,
// row.updated and rows.upserted), and the `on_condition` start policy.
// ---------------------------------------------------------------------------------------------------------------------

const STATES_15 = [{ key: 'start', name: 'Start', kind: 'initial' as const }, { key: 'done', name: 'Done', kind: 'final' as const }];
const FINISH_15 = [{ key: 'finish', name: 'Finish', fromStateKey: 'start', toStateKey: 'done' }];
const AMOUNT_OVER_100 = { '>': [{ var: 'row.amount' }, 100] };

describe('[workflows] row triggers (Task 15)', () => {
  let t: TestApp;
  let db: DbService;
  let ws: string;
  let seq = 0;

  beforeAll(async () => {
    t = await createTestApp();
    db = t.app.get(DbService);
    ws = (await makeWorkspace('alice', {})).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const freshTable = async (): Promise<TableDTO> =>
    makeTable(ws, 'alice', `t15_${++seq}`, [colReq('text', { key: 'name' }), colReq('number', { key: 'amount' }), colReq('text', { key: 'notes' })]);
  const workflow = async (label: string): Promise<string> =>
    (await makeWorkflow(ws, 'alice', { key: `t15_${label}_${++seq}`, states: STATES_15, transitions: FINISH_15 })).workflowId;
  const addInvoker = async (workflowId: string, tableId: string, kind: 'row_created' | 'row_updated' | 'inflow_event', config: Record<string, unknown> = {}): Promise<string> => {
    const r = await as('alice').post(`/v1/workflows/${workflowId}/invokers`).send({ kind, mode: 'start', config, tableId });
    expect(r.status).toBe(201);
    return r.body.id as string;
  };
  const runsOf = (workflowId: string) =>
    adminSql<{ id: string; context: Record<string, unknown>; depth: number; root_run_id: string | null }>(
      `select id, context, depth, root_run_id from public.workflow_runs where workspace_id = $1 and workflow_id = $2 order by run_no`,
      [ws, workflowId],
    );
  const drain = async (): Promise<void> => {
    await drainQueue('wb_events');
    await drainQueue('wb_jobs');
    await drainQueue('wb_jobs'); // a start's automatic follow-ups
  };
  const postRow = async (tableId: string, values: Record<string, unknown>): Promise<{ id: string; version: number }> => {
    const r = await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values });
    expect(r.status).toBe(201);
    return r.body as { id: string; version: number };
  };
  const patchRow = async (tableId: string, row: { id: string; version: number }, values: Record<string, unknown>): Promise<{ id: string; version: number }> => {
    const r = await as('alice').patch(`/v1/tables/${tableId}/rows/${row.id}`).send({ values, expectedVersion: row.version });
    expect(r.status).toBe(200);
    return r.body as { id: string; version: number };
  };

  test('row_created invoker starts a run with the row in the payload', async () => {
    const vendors = await freshTable();
    const w = await workflow('created');
    await addInvoker(w, vendors.id, 'row_created');
    const row = await postRow(vendors.id, { name: 'Acme', amount: 5 });
    expect(await runsOf(w)).toHaveLength(0); // nothing before the event is dispatched
    await drain();
    const runs = await runsOf(w);
    expect(runs).toHaveLength(1);
    expect(runs[0].context).toMatchObject({ rowId: row.id, tableId: vendors.id, origin: 'api', row: { name: 'Acme', amount: 5 } });
    // the events row and the invoke job are keyed by the event
    const ev = await adminSql<{ id: string; source: string; type: string; table_id: string; row_id: string }>(
      `select id, source, type, table_id, row_id from public.events where workspace_id = $1 and row_id = $2 and source = 'row'`,
      [ws, row.id],
    );
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ type: 'row_created', table_id: vendors.id });
    const jobs = await adminSql<{ idempotency_key: string; depth: number }>(`select idempotency_key, depth from public.jobs where workspace_id = $1 and event_id = $2`, [ws, ev[0].id]);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].idempotency_key).toMatch(new RegExp(`^${ev[0].id}:[0-9a-f-]{36}$`));
    expect(jobs[0].depth).toBe(1); // payload.depth (0) + 1
  });

  test('row_updated fires only when a listed column changes', async () => {
    const vendors = await freshTable();
    const w = await workflow('cols');
    await addInvoker(w, vendors.id, 'row_updated', { columns: ['amount'] });
    let row = await postRow(vendors.id, { name: 'A', amount: 1, notes: 'x' });
    await drain();
    row = await patchRow(vendors.id, row, { notes: 'y' });
    await drain();
    expect(await runsOf(w)).toHaveLength(0);
    row = await patchRow(vendors.id, row, { amount: 2 });
    await drain();
    const runs = await runsOf(w);
    expect(runs).toHaveLength(1);
    expect(runs[0].context).toMatchObject({ rowId: row.id, changedColumns: ['amount'], row: { amount: 2, notes: 'y' } });
  });

  test('row_updated condition fires on becoming true, not while staying true', async () => {
    const vendors = await freshTable();
    const w = await workflow('cond');
    await addInvoker(w, vendors.id, 'row_updated', { condition: AMOUNT_OVER_100 });
    let row = await postRow(vendors.id, { name: 'A', amount: 50 });
    await drain();
    row = await patchRow(vendors.id, row, { amount: 150 }); // false -> true
    await drain();
    expect(await runsOf(w)).toHaveLength(1);
    row = await patchRow(vendors.id, row, { amount: 200 }); // true -> true
    await drain();
    expect(await runsOf(w)).toHaveLength(1);
    row = await patchRow(vendors.id, row, { amount: 20 }); // true -> false
    await drain();
    row = await patchRow(vendors.id, row, { amount: 120 }); // false -> true again
    await drain();
    expect(await runsOf(w)).toHaveLength(2);
  });

  test("a run's own write does not re-trigger its workflow but triggers another", async () => {
    const vendors = await freshTable();
    const w = await workflow('own');
    const other = await workflow('other');
    await addInvoker(w, vendors.id, 'row_updated', { columns: ['amount'] });
    await addInvoker(other, vendors.id, 'row_updated', { columns: ['amount'] });
    const started = await as('alice').post(`/v1/workflows/${w}/runs`).send({ input: {} });
    expect(started.status).toBe(201);
    const runId = started.body.id as string;
    const row = await postRow(vendors.id, { name: 'A', amount: 5 });
    await drain();
    // the run writes the row (a row.updated carrying its run id), as an `update_row` effect of the workflow would
    const meta = t.app.get(TableCatalog);
    await db.withWorker(ws, 'own-write', async (tx) => {
      const table = await meta.load(tx, vendors.id, { workspaceId: ws });
      const rec = await t.app.get(RowWriter).write(tx, table, row.id, { amount: 9 }, 'workflow', { kind: 'workflow', userId: null, workflowId: w, roles: [], attributes: {} }, { runId, depth: 1, rootRunId: runId, events: 'row' });
      expect(rec.values.amount).toBe(9);
    });
    await drain();
    expect(await runsOf(w)).toHaveLength(1); // only the manual run
    const others = await runsOf(other);
    expect(others).toHaveLength(1);
    expect(others[0].depth).toBe(2); // the event's depth (1) + 1
    expect(others[0].root_run_id).toBe(runId);
  });

  test('inflow_event fires for rows upserted by a sync', async () => {
    const vendors = await freshTable();
    const w = await workflow('inflow');
    const ui = await workflow('inflow_ui');
    await addInvoker(w, vendors.id, 'inflow_event', { ops: ['inserted'] });
    await addInvoker(ui, vendors.id, 'row_created');
    const syncRunId = uuidv7();
    await db.withWorker(ws, 'inflow-1', async (tx) => {
      const table = await t.app.get(TableCatalog).load(tx, vendors.id, { workspaceId: ws });
      await t.app.get(RowWriter).write(tx, table, null, { name: 'S1', amount: 3 }, 'inflow', { kind: 'system', userId: null, roles: [], attributes: {} } as never, { syncRunId });
    });
    await drain();
    const runs = await runsOf(w);
    expect(runs).toHaveLength(1);
    expect(runs[0].context).toMatchObject({ origin: 'inflow', row: { name: 'S1' } });
    expect(await runsOf(ui)).toHaveLength(1); // a row_created invoker also sees the inflow insert
    // a ui insert is not an inflow event
    await postRow(vendors.id, { name: 'U1', amount: 1 });
    await drain();
    expect(await runsOf(w)).toHaveLength(1);
  });

  test('start policy on_condition starts when the condition becomes true; on_create is not started again from row.created', async () => {
    const table = await freshTable();
    const onCreate = (await makeWorkflow(ws, 'alice', { key: `t15_oncreate_${++seq}`, states: STATES_15, transitions: FINISH_15, binding: { tableId: table.id, statusColumn: { key: 'stage_a', label: 'A' }, startPolicy: 'on_create' } })).workflowId;
    const onCond = (await makeWorkflow(ws, 'alice', { key: `t15_oncond_${++seq}`, states: STATES_15, transitions: FINISH_15, binding: { tableId: table.id, statusColumn: { key: 'stage_b', label: 'B' }, startPolicy: 'on_condition' } })).workflowId;
    await adminSql(`update public.table_workflows set start_condition = $2::jsonb where workspace_id = $1 and workflow_id = $3`, [ws, JSON.stringify(AMOUNT_OVER_100), onCond]);
    let row = await postRow(table.id, { name: 'A', amount: 50 });
    expect(await runsOf(onCreate)).toHaveLength(1); // the insert's own transaction (Task 12b)
    await drain();
    expect(await runsOf(onCreate)).toHaveLength(1); // the drain adds none
    expect(await runsOf(onCond)).toHaveLength(0);
    row = await patchRow(table.id, row, { amount: 150 });
    await drain();
    const runs = await runsOf(onCond);
    expect(runs).toHaveLength(1);
    expect(await runsOf(onCreate)).toHaveLength(1);
    expect((await adminSql<{ row_id: string }>(`select row_id from public.workflow_runs where id = $1`, [runs[0].id]))[0].row_id).toBe(row.id);
    const cur = await as('alice').get(`/v1/tables/${table.id}/rows/${row.id}`);
    await patchRow(table.id, { id: row.id, version: cur.body.row.version as number }, { amount: 200 }); // still true: no second start (and the run is still running)
    await drain();
    expect(await runsOf(onCond)).toHaveLength(1);
  });

  test('on_condition with a refusing start check writes start_refused and no run', async () => {
    const table = await freshTable();
    const check = { key: 'small', label: 'small', rule: { '<': [{ var: 'row.amount' }, 10] }, message: 'too big', severity: 'block' };
    const onCond = (await makeWorkflow(ws, 'alice', { key: `t15_refuse_${++seq}`, states: STATES_15, transitions: FINISH_15, binding: { tableId: table.id, statusColumn: { key: 'stage_r', label: 'R' }, startPolicy: 'on_condition', startChecks: [check as never] } })).workflowId;
    await adminSql(`update public.table_workflows set start_condition = $2::jsonb where workspace_id = $1 and workflow_id = $3`, [ws, JSON.stringify(AMOUNT_OVER_100), onCond]);
    const row = await postRow(table.id, { name: 'A', amount: 500 }); // created true: the check refuses
    await drain();
    expect(await runsOf(onCond)).toHaveLength(0);
    const ev = await adminSql<{ source: string; row_id: string }>(`select source, row_id from public.events where workspace_id = $1 and type = 'start_refused' and payload ->> 'workflowId' = $2`, [ws, onCond]);
    expect(ev).toEqual([{ source: 'row', row_id: row.id }]);
  });

  test('invoke depth over max_invoke_depth from row events is refused', async () => {
    const vendors = await freshTable();
    const w = await workflow('depth');
    await addInvoker(w, vendors.id, 'row_created');
    const limit = (await adminSql<{ max_invoke_depth: number }>(`select max_invoke_depth from public.workspaces where id = $1`, [ws]))[0].max_invoke_depth;
    await db.withWorker(ws, 'deep-1', async (tx) => {
      const table = await t.app.get(TableCatalog).load(tx, vendors.id, { workspaceId: ws });
      await t.app.get(RowWriter).write(tx, table, null, { name: 'deep', amount: 1 }, 'workflow', { kind: 'workflow', userId: null, workflowId: w, roles: [], attributes: {} }, { depth: limit, rootRunId: null });
    });
    await drain();
    expect(await runsOf(w)).toHaveLength(0);
    expect(await adminSql(`select 1 from public.events where workspace_id = $1 and source = 'row' and table_id = $2`, [ws, vendors.id])).toHaveLength(0);
    expect(await adminSql(`select 1 from public.jobs where workspace_id = $1 and kind = 'invoke' and payload ->> 'invokerId' in (select id::text from public.invokers where workflow_id = $2)`, [ws, w])).toHaveLength(0);
  });
});

describe('[workflows] row triggers on rows.upserted (Task 15b)', () => {
  jest.setTimeout(120_000); // a page starts dozens of runs and the suite shares the box with other tracks
  let t: TestApp;
  let db: DbService;
  let ws: string;
  let seq = 0;
  const alice = (): TenantContext => ({ workspaceId: ws, actor: { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} }, requestId: `t15b-${++seq}` });

  beforeAll(async () => {
    t = await createTestApp();
    db = t.app.get(DbService);
    ws = (await makeWorkspace('alice', {})).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const freshTable = (): Promise<TableDTO> => makeTable(ws, 'alice', `t15b_${++seq}`, [colReq('text', { key: 'name' }), colReq('number', { key: 'amount' })]);
  const workflow = async (label: string): Promise<string> =>
    (await makeWorkflow(ws, 'alice', { key: `t15b_${label}_${++seq}`, states: STATES_15, transitions: FINISH_15 })).workflowId;
  const addInvoker = async (workflowId: string, tableId: string, kind: 'row_created' | 'row_updated' | 'inflow_event', config: Record<string, unknown> = {}): Promise<string> => {
    const r = await as('alice').post(`/v1/workflows/${workflowId}/invokers`).send({ kind, mode: 'start', config, tableId });
    expect(r.status).toBe(201);
    return r.body.id as string;
  };
  const runsOf = async (workflowId: string): Promise<number> =>
    Number((await adminSql<{ n: string }>(`select count(*)::text n from public.workflow_runs where workspace_id = $1 and workflow_id = $2`, [ws, workflowId]))[0].n);
  const drain = async (): Promise<void> => {
    await drainQueue('wb_events');
    await drainQueue('wb_jobs', { maxRounds: 200 });
    await drainQueue('wb_jobs', { maxRounds: 200 });
  };
  const eventsOfTable = async (tableId: string) => (await readQueue('wb_events')).filter((m) => (m.payload as { tableId?: string }).tableId === tableId);

  /** One Inflow-style page: RowWriter with events 'page' then one publishPage. `rows` with an `id` update that row. */
  const page = async (
    tableId: string,
    rows: { id?: string; values: Record<string, unknown> }[],
    o: { origin: 'inflow' | 'ui' | 'import'; syncRunId?: string } = { origin: 'inflow' },
  ): Promise<string[]> => {
    const ids: string[] = [];
    await db.withTenant(alice(), async (tx) => {
      const table = await t.app.get(TableCatalog).load(tx, tableId, { workspaceId: ws });
      const actor: Actor = { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} };
      for (const r of rows) {
        const w = await t.app.get(RowWriter).write(tx, table, r.id ?? null, r.values, o.origin, actor, { events: 'page', ...(o.syncRunId ? { syncRunId: o.syncRunId } : {}) });
        ids.push(w.id);
      }
      await t.app.get(RowEvents).publishPage(tx, table, ids, { origin: o.origin, actorId: SEED.users.alice, ...(o.syncRunId ? { syncRunId: o.syncRunId } : {}) });
    });
    return ids;
  };
  const patchRowHttp = async (tableId: string, row: { id: string; version: number }, values: Record<string, unknown>): Promise<void> => {
    const r = await as('alice').patch(`/v1/tables/${tableId}/rows/${row.id}`).send({ values, expectedVersion: row.version });
    expect(r.status).toBe(200);
  };
  const bare = (n: number, prefix = 'r'): { values: Record<string, unknown> }[] => Array.from({ length: n }, (_, i) => ({ values: { name: `${prefix}${i}`, amount: 50 } }));

  test('one Inflow page of 50 new rows is one message and starts 50 runs', async () => {
    const vendors = await freshTable();
    const w = await workflow('page');
    await addInvoker(w, vendors.id, 'row_created');
    await page(vendors.id, bare(50));
    expect((await eventsOfTable(vendors.id)).map((m) => m.kind)).toEqual(['rows.upserted']);
    await drain();
    expect(await runsOf(w)).toBe(50);
    // one events row for the message (not one per row), payload {tableId, count}
    const ev = await adminSql<{ type: string; source: string; payload: unknown }>(`select type, source, payload from public.events where workspace_id = $1 and type = 'rows.upserted' and table_id = $2`, [ws, vendors.id]);
    expect(ev).toEqual([{ type: 'rows.upserted', source: 'row', payload: { tableId: vendors.id, count: 50 } }]);
  });

  test('redelivering the page message queues no new jobs', async () => {
    const vendors = await freshTable();
    const w = await workflow('redeliver');
    const inv = await addInvoker(w, vendors.id, 'row_created');
    await page(vendors.id, bare(50));
    const [msg] = await eventsOfTable(vendors.id);
    await drain();
    const jobCount = async () => Number((await adminSql<{ n: string }>(`select count(*)::text n from public.jobs where workspace_id = $1 and kind = 'invoke' and payload ->> 'invokerId' = $2`, [ws, inv]))[0].n);
    expect(await jobCount()).toBe(50);
    // forget that the listener ran and deliver the very same message again: the listener itself must be idempotent
    await adminSql(`delete from public.event_deliveries where workspace_id = $1 and idempotency_key = $2`, [ws, msg.idempotencyKey]);
    const bus = t.app.get(EventBus);
    await db.withWorker(ws, 'redeliver', async (tx) => {
      await bus.dispatch(msg, { tx, msgId: '0', attempt: 2, queue: 'wb_events', requestId: 'redeliver', keepMessage: () => undefined, afterCommit: (fn) => void afterCommit(tx, fn) });
    });
    expect(await jobCount()).toBe(50);
    expect(await adminSql(`select 1 from public.events where workspace_id = $1 and type = 'rows.upserted' and table_id = $2`, [ws, vendors.id])).toHaveLength(1);
    await drain();
    expect(await runsOf(w)).toBe(50);
  });

  test('row_updated with a condition fires only for rows whose condition became true in that page', async () => {
    const vendors = await freshTable();
    const w = await workflow('pagecond');
    const ids = await page(vendors.id, bare(10), { origin: 'ui' });
    await addInvoker(w, vendors.id, 'row_updated', { condition: AMOUNT_OVER_100 });
    await drain();
    // 4 of the 10 cross 100; the others move but stay below
    await page(vendors.id, ids.map((id, i) => ({ id, values: { amount: i < 4 ? 150 : 60 } })), { origin: 'ui' });
    expect((await eventsOfTable(vendors.id)).map((m) => m.kind)).toEqual(['rows.upserted']);
    await drain();
    expect(await runsOf(w)).toBe(4);
    // a second page that keeps them above 100 fires nothing
    await page(vendors.id, ids.slice(0, 4).map((id) => ({ id, values: { amount: 300 } })), { origin: 'ui' });
    await drain();
    expect(await runsOf(w)).toBe(4);
  });

  test('inflow_event matches ops per row (inserted vs updated) and syncId', async () => {
    const vendors = await freshTable();
    const existing = await page(vendors.id, bare(5, 'old'), { origin: 'ui' });
    const [conn] = await adminSql<{ id: string }>(`insert into public.inflow_connections (workspace_id, connector_key, name) values ($1, 'test', 'c') returning id`, [ws]);
    const sync = async (name: string): Promise<{ syncId: string; runId: string }> => {
      const [s] = await adminSql<{ id: string }>(`insert into public.inflow_syncs (workspace_id, table_id, connection_id, name, stream) values ($1, $2, $3, $4, 's') returning id`, [ws, vendors.id, conn.id, name]);
      const [r] = await adminSql<{ id: string }>(`insert into public.inflow_runs (workspace_id, sync_id, trigger) values ($1, $2, 'manual') returning id`, [ws, s.id]);
      return { syncId: s.id, runId: r.id };
    };
    const s1 = await sync('s1');
    const s2 = await sync('s2');
    const wUpdated = await workflow('ops_updated');
    const wInserted = await workflow('ops_inserted_s1');
    const wOtherSync = await workflow('ops_other_sync');
    const wAny = await workflow('ops_any');
    await addInvoker(wUpdated, vendors.id, 'inflow_event', { ops: ['updated'] });
    await addInvoker(wInserted, vendors.id, 'inflow_event', { ops: ['inserted'], syncId: s1.syncId });
    await addInvoker(wOtherSync, vendors.id, 'inflow_event', { syncId: s2.syncId });
    await addInvoker(wAny, vendors.id, 'inflow_event');
    await drain();
    // the sync run updates 2 existing rows and inserts 3
    await page(vendors.id, [...existing.slice(0, 2).map((id) => ({ id, values: { amount: 77 } })), ...bare(3, 'new')], { origin: 'inflow', syncRunId: s1.runId });
    await drain();
    expect(await runsOf(wUpdated)).toBe(2);
    expect(await runsOf(wInserted)).toBe(3);
    expect(await runsOf(wOtherSync)).toBe(0);
    expect(await runsOf(wAny)).toBe(5);
  });

  test('a bulk PATCH publishes one rows.upserted with origin api and fires row_updated per changed row', async () => {
    const vendors = await freshTable();
    const w = await workflow('bulk');
    const seeded = await Promise.all(Array.from({ length: 10 }, (_, i) => as('alice').post(`/v1/tables/${vendors.id}/rows`).send({ values: { name: `b${i}`, amount: i < 3 ? 1 : 2 } })));
    const ids = seeded.map((r) => r.body.id as string);
    await addInvoker(w, vendors.id, 'row_updated', { columns: ['amount'] });
    await drain();
    // the same values to all ten: only the three rows whose amount is not 2 yet change
    const r = await as('alice').patch(`/v1/tables/${vendors.id}/rows`).send({ rowIds: ids, values: { amount: 2 } });
    expect(r.status).toBe(200);
    expect((await eventsOfTable(vendors.id)).filter((m) => m.kind === 'rows.upserted')).toHaveLength(1);
    expect(((await eventsOfTable(vendors.id)).find((m) => m.kind === 'rows.upserted')!.payload as { origin: string }).origin).toBe('api');
    await drain();
    expect(await runsOf(w)).toBe(3);
  });

  test('depth over max_invoke_depth on a rows.upserted message is refused as a whole', async () => {
    const vendors = await freshTable();
    const w = await workflow('pagedepth');
    await addInvoker(w, vendors.id, 'row_created');
    const limit = (await adminSql<{ max_invoke_depth: number }>(`select max_invoke_depth from public.workspaces where id = $1`, [ws]))[0].max_invoke_depth;
    await db.withTenant(alice(), async (tx) => {
      const table = await t.app.get(TableCatalog).load(tx, vendors.id, { workspaceId: ws });
      const actor: Actor = { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} };
      const ids: string[] = [];
      for (const r of bare(5)) ids.push((await t.app.get(RowWriter).write(tx, table, null, r.values, 'inflow', actor, { events: 'page' })).id);
      await t.app.get(RowEvents).publishPage(tx, table, ids, { origin: 'inflow', actorId: SEED.users.alice, depth: limit, rootRunId: null });
    });
    await drain();
    expect(await runsOf(w)).toBe(0);
    expect(await adminSql(`select 1 from public.events where workspace_id = $1 and table_id = $2 and source = 'row'`, [ws, vendors.id])).toHaveLength(0);
  });

  test('above QUEUE_DEPTH_PAUSE the fan-out backs off and completes once the depth drops', async () => {
    const vendors = await freshTable();
    const w = await workflow('pause');
    await addInvoker(w, vendors.id, 'row_created');
    await page(vendors.id, bare(50));
    await pauseWorkspace(t.app, ws, true);
    try {
      await drainQueue('wb_events', { maxRounds: 1 });
      // paused: no jobs, no events row, the delivery is still pending with no attempt used
      expect(await adminSql(`select 1 from public.jobs where workspace_id = $1 and kind = 'invoke' and payload ->> 'invokerId' in (select id::text from public.invokers where workflow_id = $2)`, [ws, w])).toHaveLength(0);
      expect(await adminSql(`select 1 from public.events where workspace_id = $1 and table_id = $2 and source = 'row'`, [ws, vendors.id])).toHaveLength(0);
      expect(await adminSql<{ status: string; attempts: number }>(`select status, attempts from public.event_deliveries where workspace_id = $1 and subscriber = 'engine.initiators' and idempotency_key like $2`, [ws, `rows.upserted:${vendors.id}:%`])).toEqual([{ status: 'pending', attempts: 0 }]);
    } finally {
      await pauseWorkspace(t.app, ws, false);
    }
    // the message stays queued for the retry delay; the test does not wait
    await drainQueue('wb_events', { ignoreDelay: true });
    await drain();
    expect(await runsOf(w)).toBe(50);
  });

  const onCondition = async (tableId: string, label: string, checks: unknown[] = []): Promise<string> => {
    const wf = (await makeWorkflow(ws, 'alice', { key: `t15b_${label}_${++seq}`, states: STATES_15, transitions: FINISH_15, binding: { tableId, statusColumn: { key: `st_${seq}`, label: 'S' }, startPolicy: 'on_condition', startChecks: checks as never[] } })).workflowId;
    await adminSql(`update public.table_workflows set start_condition = $2::jsonb where workspace_id = $1 and workflow_id = $3`, [ws, JSON.stringify(AMOUNT_OVER_100), wf]);
    return wf;
  };
  const lastPageMessage = async (tableId: string) => (await eventsOfTable(tableId)).filter((m) => m.kind === 'rows.upserted').at(-1)!;

  test('a no-op bulk PATCH of an unchanged version-1 row fires no row_created invoker and no on_condition start', async () => {
    const vendors = await freshTable();
    const [id] = await page(vendors.id, [{ values: { name: 'same', amount: 500 } }], { origin: 'ui' });
    const wCreated = await workflow('noop_created');
    const wCond = await onCondition(vendors.id, 'noop_cond');
    await addInvoker(wCreated, vendors.id, 'row_created');
    await drain();
    const r = await as('alice').patch(`/v1/tables/${vendors.id}/rows`).send({ rowIds: [id], values: { name: 'same', amount: 500 } });
    expect(r.status).toBe(200);
    expect(r.body.updated).toEqual([id]); // the page lists it, although nothing changed
    await drain();
    expect(await runsOf(wCreated)).toBe(0);
    expect(await runsOf(wCond)).toBe(0);
  });

  test('an unchanged re-upsert from Inflow fires no inflow_event', async () => {
    const vendors = await freshTable();
    const [id] = await page(vendors.id, [{ values: { name: 'same', amount: 5 } }], { origin: 'ui' });
    const w = await workflow('noop_inflow');
    await addInvoker(w, vendors.id, 'inflow_event');
    await drain();
    await page(vendors.id, [{ id, values: { name: 'same', amount: 5 } }], { origin: 'inflow' });
    await drain();
    expect(await runsOf(w)).toBe(0);
  });

  test('a row edited minutes ago and untouched by the page fires no row_updated', async () => {
    const vendors = await freshTable();
    const [changed, untouched] = await page(vendors.id, [{ values: { name: 'a', amount: 1 } }, { values: { name: 'b', amount: 1 } }], { origin: 'ui' });
    await page(vendors.id, [{ id: untouched, values: { amount: 2 } }], { origin: 'ui' }); // an earlier, unrelated edit
    const w = await workflow('stale_history');
    await addInvoker(w, vendors.id, 'row_updated');
    await drain();
    // the page changes one row and re-sends the other with its current value
    await page(vendors.id, [{ id: changed, values: { amount: 9 } }, { id: untouched, values: { amount: 2 } }], { origin: 'ui' });
    await drain();
    expect(await runsOf(w)).toBe(1);
    const [run] = await adminSql<{ context: { rowId: string; changedColumns: string[] } }>(`select context from public.workflow_runs where workspace_id = $1 and workflow_id = $2`, [ws, w]);
    expect(run.context).toMatchObject({ rowId: changed });
  });

  test('a row created by the page and edited by a later transaction before dispatch still fires row_created once', async () => {
    const vendors = await freshTable();
    const w = await workflow('created_then_edited');
    await addInvoker(w, vendors.id, 'row_created');
    const [id] = await page(vendors.id, [{ values: { name: 'new', amount: 1 } }], { origin: 'inflow' });
    await patchRowHttp(vendors.id, { id, version: 1 }, { amount: 2 }); // a later transaction: version 2
    await drain();
    expect(await runsOf(w)).toBe(1);
  });

  test('redelivering a page message does not start an on_condition workflow twice or repeat start_refused', async () => {
    const vendors = await freshTable();
    const check = { key: 'small', label: 'small', rule: { '<': [{ var: 'row.amount' }, 10] }, message: 'too big', severity: 'block' };
    const wStart = await onCondition(vendors.id, 'redeliver_start');
    const wRefused = await onCondition(vendors.id, 'redeliver_refused', [check]);
    await page(vendors.id, [{ values: { name: 'x', amount: 500 } }], { origin: 'ui' });
    const msg = await lastPageMessage(vendors.id);
    await drain();
    expect(await runsOf(wStart)).toBe(1);
    const refusals = () => adminSql(`select 1 from public.events where workspace_id = $1 and type = 'start_refused' and payload ->> 'workflowId' = $2`, [ws, wRefused]);
    expect(await refusals()).toHaveLength(1);
    await adminSql(`delete from public.event_deliveries where workspace_id = $1 and idempotency_key = $2`, [ws, msg.idempotencyKey]);
    await db.withWorker(ws, 'redeliver-cond', async (tx) => {
      await t.app.get(EventBus).dispatch(msg, { tx, msgId: '0', attempt: 2, queue: 'wb_events', requestId: 'redeliver-cond', keepMessage: () => undefined, afterCommit: (fn) => void afterCommit(tx, fn) });
    });
    await drain();
    expect(await runsOf(wStart)).toBe(1);
    expect(await refusals()).toHaveLength(1);
  });

  test('queueMany refuses specs for a workspace the worker is not a member of', async () => {
    const other = (await makeWorkspace('bob', {})).id;
    const jobs = t.app.get(EngineJobsService);
    const spec = { workspaceId: ws, kind: 'notify' as const, idempotencyKey: `qm-x-${seq}`, payload: {}, rootRunId: null, depth: 0 };
    await expect(db.withWorker(other, 'qm-x', (tx) => jobs.queueMany(tx, [spec]))).rejects.toMatchObject({ code: 'forbidden' });
    expect(await adminSql(`select 1 from public.jobs where workspace_id = $1 and idempotency_key = $2`, [ws, spec.idempotencyKey])).toHaveLength(0);
  });

  test('queueMany inserts a batch once: one ledger row per key, one message per created row', async () => {
    const jobs = t.app.get(EngineJobsService);
    const specs = Array.from({ length: 5 }, (_, i) => ({ workspaceId: ws, kind: 'notify' as const, idempotencyKey: `qm-${seq}-${i}`, payload: { i }, rootRunId: null, depth: 0 }));
    const first = await db.withWorker(ws, 'qm-1', (tx) => jobs.queueMany(tx, specs));
    expect(first).toEqual({ created: 5 });
    const again = await db.withWorker(ws, 'qm-2', (tx) => jobs.queueMany(tx, [...specs, { ...specs[0], idempotencyKey: `qm-${seq}-new` }]));
    expect(again).toEqual({ created: 1 });
    expect(await db.withWorker(ws, 'qm-3', (tx) => jobs.queueMany(tx, []))).toEqual({ created: 0 });
    const rows = await adminSql<{ n: string; m: string }>(
      `select count(*)::text n, count(*) filter (where exists (select 1 from public.queue_outbox o where o.workspace_id = j.workspace_id and o.job_id = j.id))::text m from public.jobs j where j.workspace_id = $1 and j.idempotency_key like $2`,
      [ws, `qm-${seq}-%`],
    );
    expect(rows[0]).toEqual({ n: '6', m: '6' });
  });
});
