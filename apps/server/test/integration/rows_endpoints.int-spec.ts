import { type RowDTO, uuidv7 } from '@wb/types';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { PlatformError } from '../../src/common/errors';
import { DbService } from '../../src/db/db.service';
import { AVAILABLE_TRANSITIONS, type AvailableTransitionsProvider, ROW_CREATE_HOOK, type RowCreateHook, RUN_SUMMARY, type RunSummaryPort } from '../../src/modules/rows/ports';
import { AccessService } from '../../src/modules/access/access.service';
import { RowWriter } from '../../src/modules/rows/row-writer';

import { TableCatalog } from '../../src/modules/tables/table-catalog';
import { TablesService } from '../../src/modules/tables/tables.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { FakeRowAccess } from '../support/fake-access';
import { as } from '../support/http';
import { readQueue } from '../support/jobs';
import { SEED, type SeedUser } from '../support/tokens';
import { relOf as storedRelOf } from '../support/physical';

// Task 13: row endpoints, row detail, table events and realtime. Tags `[rows]`, `[security]`.

jest.setTimeout(60_000);

let t: TestApp;
let db: DbService;
let rowWriter: RowWriter;
let tables: TablesService;
let catalog: TableCatalog;
const fake = new FakeRowAccess();

// ROW_CREATE_HOOK / RUN_SUMMARY / AVAILABLE_TRANSITIONS: bound once at app boot (createTestApp), reassigned per test
// through a mutable holder so each test installs its own behaviour without rebuilding the app.
let hookImpl: RowCreateHook = async () => {};
const hookProvider: RowCreateHook = (...args) => hookImpl(...args);
const nullRunSummary: RunSummaryPort = { latestByRows: async () => ({}), chain: async () => ({ depth: 0, rootRunId: null }), history: async () => ({ items: [], nextCursor: null }) };
let runSummaryImpl: RunSummaryPort = nullRunSummary;
const runSummaryProvider: RunSummaryPort = {
  latestByRows: (...args) => runSummaryImpl.latestByRows(...args),
  chain: (...args) => runSummaryImpl.chain(...args),
  history: (...args) => runSummaryImpl.history(...args),
};
let availableTransitionsImpl: AvailableTransitionsProvider = async () => ({});
const availableTransitionsProvider: AvailableTransitionsProvider = (...args) => availableTransitionsImpl(...args);

beforeAll(async () => {
  t = await createTestApp({
    providers: [
      fake.provider(),
      { provide: ROW_CREATE_HOOK, useValue: hookProvider },
      { provide: RUN_SUMMARY, useValue: runSummaryProvider },
      { provide: AVAILABLE_TRANSITIONS, useValue: availableTransitionsProvider },
    ],
  });
  fake.delegateTo(t.app.get(AccessService));
  db = t.app.get(DbService);
  rowWriter = t.app.get(RowWriter);
  tables = t.app.get(TablesService);
  catalog = t.app.get(TableCatalog);
});
afterEach(() => {
  fake.reset();
  hookImpl = async () => {};
  runSummaryImpl = nullRunSummary;
  availableTransitionsImpl = async () => ({});
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
});

let ws: string;
beforeEach(async () => {
  ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
});

const ctxOf = (user: SeedUser, workspaceId: string): TenantContext => ({
  workspaceId,
  actor: { kind: 'user', userId: SEED.users[user], roles: [], attributes: {} },
  requestId: `req-${user}`,
});

const relOf = (_ws: string, tableId: string): Promise<string> => storedRelOf(adminSql, tableId);

async function rowCount(workspaceId: string, tableId: string): Promise<number> {
  const [row] = await adminSql<{ n: string }>(`select count(*)::int n from ${await relOf(workspaceId, tableId)}`);
  return Number(row!.n);
}

/**
 * `wb_events` messages for `tableId` — `readQueue`'s own `rowId` filter can't be used for a rolled-back/refused
 * write (there is no row id to filter by), and `public.jobs` is never cleared between tests in this file (only
 * `dropCreatedWorkspaces()` in `afterAll` does), so an unfiltered `readQueue('wb_events')` would see every earlier
 * test's messages too.
 */
async function eventsForTable(tableId: string): Promise<unknown[]> {
  return adminSql(`select 1 from public.jobs where queue = 'wb_events' and payload ->> 'tableId' = $1`, [tableId]);
}

/** (Rev 7 H8) row.updated/archived events are only enqueued for tables with a subscriber: binds an enabled row_updated invoker. */
async function bindRowSubscriber(tableId: string): Promise<void> {
  const wf = uuidv7();
  await adminSql(`insert into public.workflows (workspace_id, id, key, name) values ($1, $2, $3, 'Sub')`, [ws, wf, `wf_${wf.slice(-8)}`]);
  await adminSql(`insert into public.invokers (workspace_id, id, workflow_id, kind, table_id, enabled) values ($1, $2, $3, 'row_updated', $4, true)`, [ws, uuidv7(), wf, tableId]);
}

async function lastHistoryOrigin(rowId: string): Promise<string> {
  const [row] = await adminSql<{ origin: string }>(
    `select origin from public.row_history where row_id = $1 order by created_at desc, id desc limit 1`,
    [rowId],
  );
  return row!.origin;
}

/** Adds a status column bound to a fresh workflow, returns {workflowId, statusColumnId}. */
async function addBoundStatusColumn(tableId: string): Promise<{ workflowId: string; statusColumnId: string }> {
  const workflowId = uuidv7();
  await adminSql(`insert into public.workflows (workspace_id, id, key, name) values ($1, $2, $3, 'Approval')`, [ws, workflowId, `wf_${workflowId.slice(-8)}`]);
  const ctx = ctxOf('bob', ws);
  const statusCol = await db.withDdl(ctx, tableId, (tx) => tables.addStatusColumn(tx, ctx, tableId, { key: 'state', label: 'State' }, workflowId));
  await adminSql(`insert into public.table_workflows (workspace_id, id, table_id, workflow_id, status_column_id) values ($1, $2, $3, $4, $5)`, [
    ws,
    uuidv7(),
    tableId,
    workflowId,
    statusCol.id,
  ]);
  return { workflowId, statusColumnId: statusCol.id };
}

describe('[rows] row endpoints', () => {
  test('create → 201 RowDTO; get → RowDetailDTO with linksOut and linksIn', async () => {
    const vendors = await makeTable(ws, 'bob', 'vendors_ep', [colReq('text', { key: 'name' })]);
    const vendorRow = (await as('bob').post(`/v1/tables/${vendors.id}/rows`).send({ values: { name: 'Acme' } })).body as RowDTO;

    const orders = await makeTable(ws, 'bob', 'orders_ep', [colReq('link', { key: 'vendor', linkTableId: vendors.id })]);
    const created = await as('bob').post(`/v1/tables/${orders.id}/rows`).send({ values: { vendor: vendorRow.id } });
    expect(created.status).toBe(201);
    const orderRow = created.body as RowDTO;
    expect(orderRow.values.vendor).toMatchObject({ id: vendorRow.id });

    const orderDetail = await as('bob').get(`/v1/tables/${orders.id}/rows/${orderRow.id}`);
    expect(orderDetail.status).toBe(200);
    expect(orderDetail.body.linksOut).toEqual([{ columnKey: 'vendor', row: { id: vendorRow.id, title: expect.any(String) } }]);

    const vendorDetail = await as('bob').get(`/v1/tables/${vendors.id}/rows/${vendorRow.id}`);
    expect(vendorDetail.status).toBe(200);
    expect(vendorDetail.body.linksIn).toEqual([
      { tableId: orders.id, columnKey: 'vendor', rows: [{ id: orderRow.id, title: expect.any(String) }], total: 1 },
    ]);
  });

  test('linksIn includes a self-referencing link column (e.g. a parent task), not just links from other tables', async () => {
    const tasks = await makeTable(ws, 'bob', 'tasks_selflink', [colReq('text', { key: 'name' })]);
    await as('bob')
      .post(`/v1/tables/${tasks.id}/columns`)
      .send(colReq('link', { key: 'parent', linkTableId: tasks.id }));

    const parent = (await as('bob').post(`/v1/tables/${tasks.id}/rows`).send({ values: { name: 'Parent' } })).body as RowDTO;
    const child = (await as('bob').post(`/v1/tables/${tasks.id}/rows`).send({ values: { name: 'Child', parent: parent.id } })).body as RowDTO;

    const detail = await as('bob').get(`/v1/tables/${tasks.id}/rows/${parent.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.linksIn).toEqual([{ tableId: tasks.id, columnKey: 'parent', rows: [{ id: child.id, title: expect.any(String) }], total: 1 }]);
    // linksOut still shows the parent row's own (empty) 'parent' value from the opposite direction.
    expect(detail.body.linksOut).toEqual([]);
  });

  test('bulk update of 3 rows where one is outside scope → updated 2, failed [{rowId, code:"row_scope"}]', async () => {
    const tbl = await makeTable(ws, 'bob', 'bulk_scope', [colReq('text', { key: 'name' })]);
    const a = (await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'A' } })).body as RowDTO;
    const b = (await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'B' } })).body as RowDTO;
    const c = (await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'C' } })).body as RowDTO;

    fake.grant('carol', tbl.id, { actions: ['view', 'edit'], rowPredicate: { view: null, edit: { sql: '"r"."id" <> $1', params: [c.id] } } });

    const r = await as('carol').patch(`/v1/tables/${tbl.id}/rows`).send({ rowIds: [a.id, b.id, c.id], values: { name: 'Z' } });
    expect(r.status).toBe(200);
    expect([...r.body.updated].sort()).toEqual([a.id, b.id].sort());
    expect(r.body.failed).toEqual([{ rowId: c.id, code: 'row_scope', message: expect.any(String) }]);
  });

  test('bulk of 501 ids → 422 validation_failed', async () => {
    const tbl = await makeTable(ws, 'bob', 'bulk_501', [colReq('text', { key: 'name' })]);
    const rowIds = Array.from({ length: 501 }, () => uuidv7());
    const r = await as('bob').patch(`/v1/tables/${tbl.id}/rows`).send({ rowIds, values: { name: 'Z' } });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('validation_failed');
  });

  test('archive then restore round-trips archivedAt and bumps version; bulk archive returns BulkResult', async () => {
    const tbl = await makeTable(ws, 'bob', 'archive_ep', [colReq('text', { key: 'name' })]);
    const row = (await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'A' } })).body as RowDTO;

    const archived = await as('bob').post(`/v1/tables/${tbl.id}/rows/${row.id}/archive`);
    expect(archived.status).toBe(200);
    expect(archived.body.archivedAt).not.toBeNull();
    expect(archived.body.version).toBe(2);

    const restored = await as('bob').post(`/v1/tables/${tbl.id}/rows/${row.id}/restore`);
    expect(restored.status).toBe(200);
    expect(restored.body.archivedAt).toBeNull();
    expect(restored.body.version).toBe(3);

    const row2 = (await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'B' } })).body as RowDTO;
    const bulk = await as('bob').post(`/v1/tables/${tbl.id}/rows/archive`).send({ rowIds: [row.id, row2.id] });
    expect(bulk.status).toBe(200);
    expect(bulk.body).toMatchObject({ updated: expect.arrayContaining([row.id, row2.id]), failed: [] });
  });

  test('get of an archived row still works; an unknown row id → 404 not_found', async () => {
    const tbl = await makeTable(ws, 'bob', 'get_archived', [colReq('text', { key: 'name' })]);
    const row = (await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'A' } })).body as RowDTO;
    await as('bob').post(`/v1/tables/${tbl.id}/rows/${row.id}/archive`);

    const got = await as('bob').get(`/v1/tables/${tbl.id}/rows/${row.id}`);
    expect(got.status).toBe(200);
    expect(got.body.row.archivedAt).not.toBeNull();

    const missing = await as('bob').get(`/v1/tables/${tbl.id}/rows/${uuidv7()}`);
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('not_found');
  });

  test('a malformed :rowId on GET, PATCH, archive and restore → 404 not_found (never a 500)', async () => {
    const tbl = await makeTable(ws, 'bob', 'bad_row_ids', [colReq('text', { key: 'name' })]);
    const responses = [
      await as('bob').get(`/v1/tables/${tbl.id}/rows/not-a-uuid`),
      await as('bob').patch(`/v1/tables/${tbl.id}/rows/not-a-uuid`).send({ values: { name: 'x' }, expectedVersion: 1 }),
      await as('bob').post(`/v1/tables/${tbl.id}/rows/not-a-uuid/archive`),
      await as('bob').post(`/v1/tables/${tbl.id}/rows/not-a-uuid/restore`),
    ];
    expect(responses.map((r) => [r.status, r.body.code])).toEqual([
      [404, 'not_found'],
      [404, 'not_found'],
      [404, 'not_found'],
      [404, 'not_found'],
    ]);
  });

  test('link titles follow the reader\'s access to the target table: no view, row out of view scope or hidden title column → title null', async () => {
    const vendors = await makeTable(ws, 'bob', 'vendors_titles', [colReq('text', { key: 'name' })]);
    const nameCol = vendors.columns.find((c) => c.key === 'name')!.id;
    expect((await as('bob').patch(`/v1/tables/${vendors.id}`).send({ titleColumnId: nameCol })).status).toBe(200);
    const acme = (await as('bob').post(`/v1/tables/${vendors.id}/rows`).send({ values: { name: 'Acme Secret' } })).body as RowDTO;
    const orders = await makeTable(ws, 'bob', 'orders_titles', [colReq('link', { key: 'vendor', linkTableId: vendors.id })]);
    const order = (await as('bob').post(`/v1/tables/${orders.id}/rows`).send({ values: { vendor: acme.id } })).body as RowDTO;
    expect(order.values.vendor).toEqual({ id: acme.id, title: 'Acme Secret' }); // bob sees everything

    const vendorOf = async (): Promise<unknown> => (await as('carol').get(`/v1/tables/${orders.id}/rows/${order.id}`)).body.row.values.vendor;
    fake.grant('carol', orders.id, { actions: ['view', 'edit'] });

    fake.grant('carol', vendors.id, { actions: [] });
    expect(await vendorOf()).toEqual({ id: acme.id, title: null });

    fake.grant('carol', vendors.id, { actions: ['view'], rowPredicate: { view: { sql: '"r"."id" <> $1', params: [acme.id] } } });
    expect(await vendorOf()).toEqual({ id: acme.id, title: null });

    fake.grant('carol', vendors.id, { actions: ['view'], rowPredicate: { view: null }, columns: { name: 'hidden' } });
    expect(await vendorOf()).toEqual({ id: acme.id, title: null });

    // write responses use the same rule (RowWriter hydrates through the writer's own access)
    fake.grant('carol', vendors.id, { actions: [] });
    const patched = await as('carol').patch(`/v1/tables/${orders.id}/rows/${order.id}`).send({ values: { vendor: null }, expectedVersion: order.version });
    expect(patched.status).toBe(200);
    const restored = await as('bob').patch(`/v1/tables/${orders.id}/rows/${order.id}`).send({ values: { vendor: acme.id }, expectedVersion: patched.body.version });
    expect(restored.body.values.vendor).toEqual({ id: acme.id, title: 'Acme Secret' });

    // linksIn on the vendor row: a hidden title column on the ORDERS side (orders has no title column → display id)
    fake.grant('carol', vendors.id, { actions: ['view'], rowPredicate: { view: null } });
    const detail = await as('carol').get(`/v1/tables/${vendors.id}/rows/${acme.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.linksIn).toEqual([{ tableId: orders.id, columnKey: 'vendor', rows: [{ id: order.id, title: expect.stringMatching(/^ORD-\d{4,}$/) }], total: 1 }]);
  });

  test('linksIn hides a source table\'s title column, or the whole link column, when hidden for the viewer', async () => {
    const vendors = await makeTable(ws, 'bob', 'vendors_li', [colReq('text', { key: 'name' })]);
    const acme = (await as('bob').post(`/v1/tables/${vendors.id}/rows`).send({ values: { name: 'Acme' } })).body as RowDTO;
    const orders = await makeTable(ws, 'bob', 'orders_li', [colReq('text', { key: 'label' }), colReq('link', { key: 'vendor', linkTableId: vendors.id })]);
    const labelCol = orders.columns.find((c) => c.key === 'label')!.id;
    expect((await as('bob').patch(`/v1/tables/${orders.id}`).send({ titleColumnId: labelCol })).status).toBe(200);
    const order = (await as('bob').post(`/v1/tables/${orders.id}/rows`).send({ values: { label: 'Confidential PO', vendor: acme.id } })).body as RowDTO;

    const linksIn = async (): Promise<unknown> => (await as('carol').get(`/v1/tables/${vendors.id}/rows/${acme.id}`)).body.linksIn;
    fake.grant('carol', orders.id, { actions: ['view'], rowPredicate: { view: null } });
    expect(await linksIn()).toEqual([{ tableId: orders.id, columnKey: 'vendor', rows: [{ id: order.id, title: 'Confidential PO' }], total: 1 }]);
    fake.grant('carol', orders.id, { actions: ['view'], rowPredicate: { view: null }, columns: { label: 'hidden', vendor: 'read' } });
    expect(await linksIn()).toEqual([{ tableId: orders.id, columnKey: 'vendor', rows: [{ id: order.id, title: null }], total: 1 }]);
    // the link column itself hidden → that source column contributes no linksIn at all
    fake.grant('carol', orders.id, { actions: ['view'], rowPredicate: { view: null }, columns: { label: 'read', vendor: 'hidden' } });
    expect(await linksIn()).toEqual([]);
  });

  test('writes enqueue table events with changedColumns and origin', async () => {
    const tbl = await makeTable(ws, 'bob', 'events_ep', [colReq('text', { key: 'name' }), colReq('number', { key: 'amount' })]);
    await bindRowSubscriber(tbl.id);
    const r = (await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'A', amount: 1 } })).body as RowDTO;
    await as('bob').patch(`/v1/tables/${tbl.id}/rows/${r.id}`).send({ values: { amount: 2 }, expectedVersion: r.version });

    const msgs = await readQueue('wb_events', r.id);
    expect(msgs.map((m) => [m.kind, (m.payload as { changedColumns: string[] }).changedColumns, (m.payload as { origin: string }).origin])).toEqual([
      ['row.created', ['name', 'amount'], 'api'],
      ['row.updated', ['amount'], 'api'],
    ]);
  });

  test('changedColumns lists only columns whose value actually changed; a fully no-op PATCH bumps nothing and publishes nothing', async () => {
    const tbl = await makeTable(ws, 'bob', 'events_noop', [colReq('text', { key: 'name' }), colReq('number', { key: 'amount' })]);
    await bindRowSubscriber(tbl.id);
    const created = (await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'A', amount: 1 } })).body as RowDTO;

    // Re-sends 'name' unchanged alongside a real 'amount' change: changedColumns must report only 'amount'.
    const patched = await as('bob')
      .patch(`/v1/tables/${tbl.id}/rows/${created.id}`)
      .send({ values: { name: 'A', amount: 2 }, expectedVersion: created.version });
    expect(patched.status).toBe(200);
    expect(patched.body.version).toBe(2);

    // Every value resent unchanged: a true no-op — version does not bump, nothing is published.
    const noop = await as('bob')
      .patch(`/v1/tables/${tbl.id}/rows/${created.id}`)
      .send({ values: { name: 'A', amount: 2 }, expectedVersion: patched.body.version });
    expect(noop.status).toBe(200);
    expect(noop.body.version).toBe(2);

    const msgs = await readQueue('wb_events', created.id);
    expect(msgs.map((m) => [m.kind, (m.payload as { changedColumns: string[] }).changedColumns])).toEqual([
      ['row.created', ['name', 'amount']],
      ['row.updated', ['amount']],
    ]);
  });

  test('a rolled-back write enqueues nothing', async () => {
    const tbl = await makeTable(ws, 'bob', 'events_rollback', [colReq('number', { key: 'amount', required: true })]);
    const r = await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: { amount: 'abc' } });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('invalid_values');
    expect(await eventsForTable(tbl.id)).toHaveLength(0);
  });

  test('x-wb-client: ops marks origin ui in row_history', async () => {
    const tbl = await makeTable(ws, 'bob', 'origin_ep', [colReq('text', { key: 'name' })]);
    const r = await as('bob').post(`/v1/tables/${tbl.id}/rows`).set('x-wb-client', 'ops').send({ values: { name: 'A' } });
    expect(r.status).toBe(201);
    expect(await lastHistoryOrigin(r.body.id)).toBe('ui');

    const [msg] = await readQueue('wb_events', r.body.id);
    expect((msg!.payload as { origin: string }).origin).toBe('ui');
  });

  test('an unknown formVersionId create → 400 bad_request (Track O Task 11 replaced the not-available stub)', async () => {
    const tbl = await makeTable(ws, 'bob', 'form_ep', [colReq('text', { key: 'name' })]);
    const r = await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'A' }, formVersionId: uuidv7() });
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ code: 'bad_request' });
  });

  test('an unknown formVersionId update (PATCH) → 400 bad_request', async () => {
    const tbl = await makeTable(ws, 'bob', 'form_ep_patch', [colReq('text', { key: 'name' })]);
    const row = (await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'A' } }).expect(201)).body;
    const r = await as('bob').patch(`/v1/tables/${tbl.id}/rows/${row.id}`).send({ values: { name: 'B' }, expectedVersion: row.version, formVersionId: uuidv7() });
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ code: 'bad_request' });
  });

  test('ROW_CREATE_HOOK runs inside the insert transaction; a throwing hook refuses the create', async () => {
    const tbl = await makeTable(ws, 'bob', 'hook_block', [colReq('text', { key: 'name' })]);
    hookImpl = async (_tx, _ctx, _table, row) => {
      if (row.values.name === 'Blocked') throw new PlatformError('checks_failed', 'blocked by a start check');
    };

    const r = await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'Blocked' } });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('checks_failed');
    expect(await rowCount(ws, tbl.id)).toBe(0);
    expect(await eventsForTable(tbl.id)).toHaveLength(0);
  });

  test('a hook that writes the status column (origin workflow, runId) → 201 RowDTO with the status value and version 2', async () => {
    const tbl = await makeTable(ws, 'bob', 'hook_status', [colReq('text', { key: 'name' })]);
    const { workflowId } = await addBoundStatusColumn(tbl.id);

    hookImpl = async (tx, _hookCtx, table, row) => {
      const wfActor: Actor = { kind: 'workflow', userId: null, workflowId, roles: [], attributes: {} };
      await rowWriter.write(tx, table, row.id, { state: 'submitted' }, 'workflow', wfActor, { runId: uuidv7() });
    };

    const r = await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'A' } });
    expect(r.status).toBe(201);
    expect(r.body.values.state).toBe('submitted');
    expect(r.body.version).toBe(2);
  });

  test('run data comes from the RUN_SUMMARY port (Rev 7 H10): statuses and event depth use the bound port', async () => {
    const tbl = await makeTable(ws, 'bob', 'run_summary_ep', [colReq('text', { key: 'name' })]);
    const { workflowId, statusColumnId } = await addBoundStatusColumn(tbl.id);
    await bindRowSubscriber(tbl.id);
    const row = (await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'A' } })).body as RowDTO;

    const RUN = uuidv7();
    const ROOT = uuidv7();
    runSummaryImpl = {
      latestByRows: async () => ({
        [row.id]: {
          [statusColumnId]: [
            {
              id: RUN,
              runNo: 1,
              workflowId,
              workflowName: 'Approval',
              status: 'running',
              state: null,
              tableId: tbl.id,
              rowId: row.id,
              statusColumnId,
              startedBy: null,
              startedAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            },
          ],
        },
      }),
      chain: async () => ({ depth: 2, rootRunId: ROOT }),
      history: async () => ({ items: [], nextCursor: null }),
    };

    const detail = await as('bob').get(`/v1/tables/${tbl.id}/rows/${row.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.statuses[0].runs).toEqual([expect.objectContaining({ id: RUN })]);

    // Direct RowWriter call (an engine-shaped write, origin 'workflow' + opts.runId — no HTTP route accepts that
    // origin): exercises RUN_SUMMARY.chain's depth/rootRunId ending up on the enqueued row.updated event.
    const wfActor: Actor = { kind: 'workflow', userId: null, workflowId, roles: [], attributes: {} };
    await db.withTenant(ctxOf('bob', ws), async (tx) => {
      const meta = await catalog.load(tx, tbl.id, { workspaceId: ws });
      await rowWriter.write(tx, meta, row.id, { name: 'x' }, 'workflow', wfActor, { runId: RUN });
    });
    const msgs = await readQueue('wb_events', row.id);
    expect(msgs.at(-1)).toMatchObject({ depth: 2, rootRunId: ROOT });
  });

  test('a binding whose status column is hidden from the reader, or deleted, is left out of statuses whole (no run, no transitions)', async () => {
    const tbl = await makeTable(ws, 'bob', 'statuses_hidden', [colReq('text', { key: 'name' })]);
    const { workflowId, statusColumnId } = await addBoundStatusColumn(tbl.id);
    const row = (await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'A' } })).body as RowDTO;
    const RUN = uuidv7();
    const at = new Date().toISOString();
    runSummaryImpl = {
      latestByRows: async () => ({ [row.id]: { [statusColumnId]: [{ id: RUN, runNo: 1, workflowId, workflowName: 'Approval', status: 'running', state: null, tableId: tbl.id, rowId: row.id, statusColumnId, startedBy: 'someone', startedAt: at, updatedAt: at }] } }),
      chain: async () => ({ depth: 0, rootRunId: null }),
      history: async () => ({ items: [], nextCursor: null }),
    };
    const statusKey = (await as('bob').get(`/v1/tables/${tbl.id}`)).body.columns.find((c: { id: string }) => c.id === statusColumnId).key as string;

    fake.grant('carol', tbl.id, { actions: ['view'] });
    expect((await as('carol').get(`/v1/tables/${tbl.id}/rows/${row.id}`)).body.statuses).toEqual([expect.objectContaining({ statusColumnId, run: expect.objectContaining({ id: RUN }) })]);

    fake.grant('carol', tbl.id, { actions: ['view'], columns: { [statusKey]: 'hidden' } });
    const hidden = await as('carol').get(`/v1/tables/${tbl.id}/rows/${row.id}`);
    expect(hidden.status).toBe(200);
    expect(hidden.body.statuses).toEqual([]);
    expect(JSON.stringify(hidden.body)).not.toContain(RUN);
    expect((await as('bob').get(`/v1/tables/${tbl.id}/rows/${row.id}`)).body.statuses).toHaveLength(1); // a reader who sees it still does

    await adminSql(`update public.data_columns set deleted_at = now(), hidden = true, physical_name = 'd_' || replace(id::text, '-', '') where id = $1`, [statusColumnId]);
    expect((await as('bob').get(`/v1/tables/${tbl.id}/rows/${row.id}`)).body.statuses).toEqual([]);
  });
});
