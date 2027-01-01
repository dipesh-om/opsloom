import { type SqlPredicate, type TableMeta, uuidv7 } from '@wb/types';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { AccessService } from '../../src/modules/access/access.service';
import { RowWriter } from '../../src/modules/rows/row-writer';

import { TablesService } from '../../src/modules/tables/tables.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace, toTableMeta } from '../support/factories';
import { FakeRowAccess } from '../support/fake-access';
import { as } from '../support/http';
import { SEED, type SeedUser } from '../support/tokens';
import { columnPhysicalOf, relOf as storedRelOf } from '../support/physical';

// Task 12 (02 §3 RowsModule step 4, §3 AccessModule; Review Focus 2): access hook points in RowWriter — table
// action, row scope before/after the write (WITH CHECK semantics), column levels, state column locks. Catalog
// carries one tag per suite (scripts/lib/catalog/scan.mjs TAG_PREFIX); tagged `[rows]` to match rows_write.int-spec.ts
// and rows_endpoints.int-spec.ts.

jest.setTimeout(60_000);

let t: TestApp;
let db: DbService;
let rowWriter: RowWriter;
let tables: TablesService;
const fake = new FakeRowAccess();

beforeAll(async () => {
  t = await createTestApp({ providers: [fake.provider()] });
  fake.delegateTo(t.app.get(AccessService));
  db = t.app.get(DbService);
  rowWriter = t.app.get(RowWriter);
  tables = t.app.get(TablesService);
});
afterEach(() => fake.reset());
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
});

const ctxOf = (user: SeedUser, workspaceId: string): TenantContext => ({
  workspaceId,
  actor: { kind: 'user', userId: SEED.users[user], roles: [], attributes: {} },
  requestId: `req-${user}`,
});
const actorOf = (user: SeedUser): Actor => ({ kind: 'user', userId: SEED.users[user], roles: [], attributes: {} });
const pred = (sql: string, params: unknown[] = []): SqlPredicate => ({ sql, params });
const relOf = (_ws: string, tableId: string): Promise<string> => storedRelOf(adminSql, tableId);

async function countRows(workspaceId: string, tableId: string): Promise<number> {
  const [row] = await adminSql<{ n: string }>(`select count(*)::int n from ${await relOf(workspaceId, tableId)}`);
  return Number(row!.n);
}

let ws: string;

beforeEach(async () => {
  ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
});

describe('[rows] access hook points', () => {
  test('no edit action → 403 forbidden; row outside view scope → 404 not_found', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders', [colReq('text', { key: 'name' })]);
    const meta = await toTableMeta(tbl);
    const row = await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, meta, null, { name: 'A' }, 'api', actorOf('bob')));

    fake.grant('carol', tbl.id, { actions: ['view'] }); // no edit
    const noEdit = await as('carol').patch(`/v1/tables/${tbl.id}/rows/${row.id}`).send({ values: { name: 'B' }, expectedVersion: row.version });
    expect(noEdit.status).toBe(403);
    expect(noEdit.body.code).toBe('forbidden');

    fake.grant('carol', tbl.id, { actions: ['view', 'edit'], rowPredicate: { view: pred('false'), edit: null } });
    const outOfView = await as('carol').patch(`/v1/tables/${tbl.id}/rows/${row.id}`).send({ values: { name: 'C' }, expectedVersion: row.version });
    expect(outOfView.status).toBe(404);
    expect(outOfView.body.code).toBe('not_found');
  });

  test('edit scope is checked before and after the write (WITH CHECK semantics)', async () => {
    const tbl = await makeTable(ws, 'bob', 'territories', [
      colReq('single_select', { key: 'region', options: { choices: [{ value: 'north', label: 'North' }, { value: 'south', label: 'South' }] } }),
      colReq('text', { key: 'name' }),
    ]);
    const meta = await toTableMeta(tbl);
    const regionPhysical = await columnPhysicalOf(adminSql, tbl.columns.find((c) => c.key === 'region')!.id);
    const north = await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, meta, null, { region: 'north', name: 'N' }, 'api', actorOf('bob')));
    const south = await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, meta, null, { region: 'south', name: 'S' }, 'api', actorOf('bob')));

    fake.grant('carol', tbl.id, {
      actions: ['view', 'edit'],
      rowPredicate: { view: null, edit: pred(`"r"."${regionPhysical}" = $1`, ['south']) },
    });

    // BEFORE check: `north` never satisfied the edit scope in the first place, even for an unrelated column.
    const r1 = await as('carol').patch(`/v1/tables/${tbl.id}/rows/${north.id}`).send({ values: { name: 'x' }, expectedVersion: north.version });
    expect(r1.status).toBe(403);
    expect(r1.body.code).toBe('row_scope');

    // AFTER check: `south` satisfied the edit scope before the write, but the write itself moves it out of scope.
    const r2 = await as('carol').patch(`/v1/tables/${tbl.id}/rows/${south.id}`).send({ values: { region: 'north' }, expectedVersion: south.version });
    expect(r2.status).toBe(403);
    expect(r2.body.code).toBe('row_scope');

    const [stillSouth] = await adminSql<{ v: string }>(`select "${regionPhysical}" v from ${await relOf(ws, tbl.id)} where id = $1`, [south.id]);
    expect(stillSouth!.v).toBe('south'); // rolled back, not "north"
  });

  test('create outside the create scope → 403 row_scope; nothing visible is added (the row number is still consumed, Rev 7 H4)', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders2', [colReq('text', { key: 'name' })]);
    fake.grant('carol', tbl.id, { actions: ['view', 'create'], rowPredicate: { view: null, create: pred('false') } });

    const before = await countRows(ws, tbl.id);
    const r = await as('carol').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'X' } });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('row_scope');
    expect(await countRows(ws, tbl.id)).toBe(before);
  });

  test('read column → 403 column_read_only; hidden column → 403 column_hidden; hidden columns are absent from the response', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders3', [colReq('number', { key: 'amount' }), colReq('text', { key: 'secret' }), colReq('text', { key: 'name' })]);
    const meta = await toTableMeta(tbl);
    const row = await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, meta, null, { amount: 1, secret: 'shh', name: 'A' }, 'api', actorOf('bob')));

    fake.grant('carol', tbl.id, { actions: ['view', 'edit'], columns: { amount: 'read', secret: 'hidden', name: 'edit' } });

    const readOnly = await as('carol').patch(`/v1/tables/${tbl.id}/rows/${row.id}`).send({ values: { amount: 5 }, expectedVersion: row.version });
    expect(readOnly.status).toBe(403);
    expect(readOnly.body.code).toBe('column_read_only');

    const hidden = await as('carol').patch(`/v1/tables/${tbl.id}/rows/${row.id}`).send({ values: { secret: 'x' }, expectedVersion: row.version });
    expect(hidden.status).toBe(403);
    expect(hidden.body.code).toBe('column_hidden');

    const ok = await as('carol').patch(`/v1/tables/${tbl.id}/rows/${row.id}`).send({ values: { name: 'B' }, expectedVersion: row.version });
    expect(ok.status).toBe(200);
    expect(ok.body.values).not.toHaveProperty('secret'); // hidden columns absent from the response
    expect(ok.body.values.amount).toBe(1); // read is still visible, just not writable
  });

  test('state column lock makes a column read-only while the status is in that state; a manage holder and an engine_mapped write pass', async () => {
    const tbl = await makeTable(ws, 'bob', 'orders4', [colReq('number', { key: 'amount' })]);
    const amountColId = tbl.columns.find((c) => c.key === 'amount')!.id;

    const workflowId = uuidv7();
    await adminSql(`insert into public.workflows (workspace_id, id, key, name) values ($1, $2, $3, 'Approval')`, [ws, workflowId, `wf_${workflowId.slice(-8)}`]);
    const ctx = ctxOf('bob', ws);
    const statusCol = await db.withDdl(ctx, tbl.id, (tx) => tables.addStatusColumn(tx, ctx, tbl.id, { key: 'state', label: 'State' }, workflowId));
    await adminSql(`insert into public.table_workflows (workspace_id, id, table_id, workflow_id, status_column_id) values ($1, $2, $3, $4, $5)`, [
      ws,
      uuidv7(),
      tbl.id,
      workflowId,
      statusCol.id,
    ]);
    await adminSql(`insert into public.state_column_locks (workspace_id, workflow_id, state_key, column_id, level) values ($1, $2, 'submitted', $3, 'read')`, [
      ws,
      workflowId,
      amountColId,
    ]);

    const meta = await toTableMeta(tbl); // after the status-column DDL: it bumped schema_version
    const row = await db.withTenant(ctx, (tx) => rowWriter.write(tx, meta, null, { amount: 1 }, 'api', actorOf('bob')));
    const wfActor: Actor = { kind: 'workflow', userId: null, workflowId, roles: [], attributes: {} };
    const submitted = await db.withTenant(ctx, (tx) =>
      rowWriter.write(tx, meta, row.id, { state: 'submitted' }, 'workflow', wfActor, { runId: uuidv7() }),
    );
    expect(submitted.values.state).toBe('submitted');

    // carol: a plain member (no manage_tables) — locked out of `amount` while the row is 'submitted'.
    const asCarol = await as('carol').patch(`/v1/tables/${tbl.id}/rows/${row.id}`).send({ values: { amount: 5 }, expectedVersion: submitted.version });
    expect(asCarol.status).toBe(403);
    expect(asCarol.body.code).toBe('state_locked');

    // bob: admin, holds manage_tables → `access.actions` includes 'manage' → the lock check is skipped entirely.
    const asBob = await as('bob').patch(`/v1/tables/${tbl.id}/rows/${row.id}`).send({ values: { amount: 7 }, expectedVersion: submitted.version });
    expect(asBob.status).toBe(200);
    expect(asBob.body.values.amount).toBe(7);

    // An actor without 'manage' but with opts.skipAccess: 'engine_mapped' bypasses the lock too (the engine's own
    // mapped write-back), isolated from bob's 'manage' shortcut above by using carol's (non-manage) grant directly.
    fake.grant('carol', tbl.id, { actions: ['view', 'edit'] });
    const skipWrite = await db.withTenant(ctxOf('carol', ws), (tx) =>
      rowWriter.write(tx, meta, row.id, { amount: 9 }, 'api', actorOf('carol'), { skipAccess: 'engine_mapped' }),
    );
    expect(skipWrite.values.amount).toBe(9);
  });

  test('a workflow-actor write without skipAccess to a locked column is blocked too; skipAccess: engine_mapped bypasses it', async () => {
    // Global Constraints (track-a-tables-rows.md): "state column locks apply to every origin except the engine's own
    // mapped writes". K's `AccessService` gives every non-user actor `actions` including 'manage' (02
    // §3 "Non-user actors", purely so column levels resolve to 'edit'), but that must NOT let an ordinary workflow-
    // origin write skip a state lock — only `opts.skipAccess: 'engine_mapped'` may.
    const tbl = await makeTable(ws, 'bob', 'orders4b', [colReq('number', { key: 'amount' })]);
    const amountColId = tbl.columns.find((c) => c.key === 'amount')!.id;

    const workflowId = uuidv7();
    await adminSql(`insert into public.workflows (workspace_id, id, key, name) values ($1, $2, $3, 'Approval')`, [ws, workflowId, `wf_${workflowId.slice(-8)}`]);
    const ctx = ctxOf('bob', ws);
    const statusCol = await db.withDdl(ctx, tbl.id, (tx) => tables.addStatusColumn(tx, ctx, tbl.id, { key: 'state', label: 'State' }, workflowId));
    await adminSql(`insert into public.table_workflows (workspace_id, id, table_id, workflow_id, status_column_id) values ($1, $2, $3, $4, $5)`, [
      ws,
      uuidv7(),
      tbl.id,
      workflowId,
      statusCol.id,
    ]);
    await adminSql(`insert into public.state_column_locks (workspace_id, workflow_id, state_key, column_id, level) values ($1, $2, 'submitted', $3, 'read')`, [
      ws,
      workflowId,
      amountColId,
    ]);

    const meta = await toTableMeta(tbl); // after the status-column DDL: it bumped schema_version
    const row = await db.withTenant(ctx, (tx) => rowWriter.write(tx, meta, null, { amount: 1 }, 'api', actorOf('bob')));
    const wfActor: Actor = { kind: 'workflow', userId: null, workflowId, roles: [], attributes: {} };
    const submitted = await db.withTenant(ctx, (tx) => rowWriter.write(tx, meta, row.id, { state: 'submitted' }, 'workflow', wfActor, { runId: uuidv7() }));
    expect(submitted.values.state).toBe('submitted');

    await expect(
      db.withTenant(ctx, (tx) => rowWriter.write(tx, meta, row.id, { amount: 5 }, 'workflow', wfActor, { runId: uuidv7() })),
    ).rejects.toMatchObject({ code: 'state_locked' });

    const bypassed = await db.withTenant(ctx, (tx) =>
      rowWriter.write(tx, meta, row.id, { amount: 9 }, 'workflow', wfActor, { runId: uuidv7(), skipAccess: 'engine_mapped' }),
    );
    expect(bypassed.values.amount).toBe(9);
  });

  test('a link to a target row the writer cannot view → invalid_values "Row not found"', async () => {
    const target = await makeTable(ws, 'bob', 'vendors2', [colReq('text', { key: 'name' })]);
    const targetMeta = await toTableMeta(target);
    const vendorRow = await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, targetMeta, null, { name: 'Acme' }, 'api', actorOf('bob')));
    const tbl = await makeTable(ws, 'bob', 'orders5', [colReq('link', { key: 'vendor', linkTableId: target.id })]);

    fake.grant('carol', target.id, { actions: ['view'], rowPredicate: { view: pred('false') } }); // carol sees no vendor row at all
    fake.grant('carol', tbl.id, { actions: ['view', 'create'] });

    const r = await as('carol').post(`/v1/tables/${tbl.id}/rows`).send({ values: { vendor: vendorRow.id } });
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: 'invalid_values', details: { errors: { vendor: 'Row not found' } } });
  });

  describe('RowWriter.setArchived access checks (Task 12 review fix)', () => {
    test('no delete action → 403 forbidden', async () => {
      const tbl = await makeTable(ws, 'bob', 'orders6', [colReq('text', { key: 'name' })]);
      const meta = await toTableMeta(tbl);
      const row = await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, meta, null, { name: 'A' }, 'api', actorOf('bob')));

      fake.grant('carol', tbl.id, { actions: ['view', 'edit'] }); // no delete
      await expect(
        db.withTenant(ctxOf('carol', ws), (tx) => rowWriter.setArchived(tx, meta, [row.id], true, 'api', actorOf('carol'))),
      ).rejects.toMatchObject({ code: 'forbidden' });
    });

    test('row outside view scope → 404 not_found (checked before delete scope)', async () => {
      const tbl = await makeTable(ws, 'bob', 'orders6b', [colReq('text', { key: 'name' })]);
      const meta = await toTableMeta(tbl);
      const row = await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, meta, null, { name: 'A' }, 'api', actorOf('bob')));

      fake.grant('carol', tbl.id, { actions: ['view', 'delete'], rowPredicate: { view: pred('false'), delete: null } });
      await expect(
        db.withTenant(ctxOf('carol', ws), (tx) => rowWriter.setArchived(tx, meta, [row.id], true, 'api', actorOf('carol'))),
      ).rejects.toMatchObject({ code: 'not_found' });
    });

    test('visible but outside the delete scope → 403 row_scope (dedicated delete predicate)', async () => {
      const tbl = await makeTable(ws, 'bob', 'orders6c', [colReq('text', { key: 'name' })]);
      const meta = await toTableMeta(tbl);
      const row = await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, meta, null, { name: 'A' }, 'api', actorOf('bob')));

      fake.grant('carol', tbl.id, { actions: ['view', 'delete'], rowPredicate: { view: null, delete: pred('false') } });
      await expect(
        db.withTenant(ctxOf('carol', ws), (tx) => rowWriter.setArchived(tx, meta, [row.id], true, 'api', actorOf('carol'))),
      ).rejects.toMatchObject({ code: 'row_scope' });
    });

    test('no dedicated delete predicate (key absent) falls back to the edit predicate → 403 row_scope', async () => {
      const tbl = await makeTable(ws, 'bob', 'orders6d', [colReq('text', { key: 'name' })]);
      const meta = await toTableMeta(tbl);
      const row = await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, meta, null, { name: 'A' }, 'api', actorOf('bob')));

      // `rowPredicate` has no 'delete' key at all (only 'view'/'edit'), so setArchived must fall back to 'edit'.
      fake.grant('carol', tbl.id, { actions: ['view', 'delete'], rowPredicate: { view: null, edit: pred('false') } });
      await expect(
        db.withTenant(ctxOf('carol', ws), (tx) => rowWriter.setArchived(tx, meta, [row.id], true, 'api', actorOf('carol'))),
      ).rejects.toMatchObject({ code: 'row_scope' });
    });

    test('view + delete scope satisfied → archives; non-user actors bypass the checks entirely', async () => {
      const tbl = await makeTable(ws, 'bob', 'orders6e', [colReq('text', { key: 'name' })]);
      const meta = await toTableMeta(tbl);
      const row = await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.write(tx, meta, null, { name: 'A' }, 'api', actorOf('bob')));

      fake.grant('carol', tbl.id, { actions: ['view', 'delete'], rowPredicate: { view: null, delete: null } });
      const archived = await db.withTenant(ctxOf('carol', ws), (tx) => rowWriter.setArchived(tx, meta, [row.id], true, 'api', actorOf('carol')));
      expect(archived[0]!.archivedAt).not.toBeNull();

      // A non-user actor (workflow/inflow/system) skips the access checks entirely (02 §3 "Non-user actors": full
      // access) — restore the same row as a workflow actor with no grant of its own.
      const wfActor: Actor = { kind: 'workflow', userId: null, workflowId: uuidv7(), roles: [], attributes: {} };
      const restored = await db.withTenant(ctxOf('bob', ws), (tx) => rowWriter.setArchived(tx, meta, [row.id], false, 'workflow', wfActor));
      expect(restored[0]!.archivedAt).toBeNull();
    });
  });
});
