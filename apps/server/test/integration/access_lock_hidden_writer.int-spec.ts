// A `hidden` state lock also hides the column in what the writer and the pipeline RETURN (spec 2026-11-20-state-lock-hidden-reads, D1 to D4, D9):
// the response of a write, the current row of a conflict, an archive, and the row a transition returns. What feeds the engine stays whole.
import { insertAccessRows, makeAccessTable } from '../support/access-tables';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { addRole, dropCreatedWorkspaces, makeRunningRunRaw, makeWorkflowFixture, makeWorkspace, setGrant, setRoleKeys } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';
import type { Actor } from '../../src/common/request-context';
import { RowWriter } from '../../src/modules/rows/row-writer';
import { DbService } from '../../src/db/db.service';
import { loadTableMeta } from '../../src/modules/access/interim/table-catalog';
import type { TableMeta } from '@wb/types';

const SECRET = 'LOCK-HIDDEN-8820';

describe('[security] [access] a hidden state lock hides the column in write and transition responses', () => {
  jest.setTimeout(300_000);
  let t: TestApp;
  let ws: string;
  let orders: TableMeta;
  let flowId: string;
  let flowFixture: Awaited<ReturnType<typeof makeWorkflowFixture>>;
  let stageId: string;

  const fresh = async (name: string, stage: string): Promise<string> => (await insertAccessRows(orders, [{ values: { name, stage, secret: SECRET } }]))[0]!;
  const ver = async (id: string): Promise<number> => (await as('alice').get(`/v1/tables/${orders.table.id}/rows/${id}`)).body.row.version;
  const lock = (state: string) =>
    adminSql(`insert into public.state_column_locks (workspace_id, workflow_id, state_key, column_id, level) values ($1, $2, $3, $4, 'hidden') on conflict do nothing`, [
      ws,
      flowId,
      state,
      orders.columnsByKey.get('secret')!.id,
    ]);

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
    await addRole(ws, 'clerk', []);
    await setRoleKeys(ws, 'carol', ['clerk']);
    let tbl = await makeAccessTable(ws, 'lockwrites', { name: 'text', stage: 'status', secret: 'text' });
    await setGrant(ws, tbl.table.id, 'clerk', ['view', 'edit', 'delete']);
    flowFixture = await makeWorkflowFixture(ws, {
      status: 'published',
      states: ['draft', 'locked'],
      transitions: [
        { key: 'seal', allowedRoles: ['clerk'], from: 'draft', to: 'locked' },
        { key: 'reopen', allowedRoles: ['clerk'], from: 'locked', to: 'draft' },
      ],
      bindTo: { tableId: tbl.table.id, statusColumnKey: 'stage' },
    });
    flowId = flowFixture.id;
    orders = await t.app.get(DbService).withWorker(ws, 'reload-lock-writes', (tx) => loadTableMeta(tx, tbl.table.id));
    stageId = orders.columnsByKey.get('stage')!.id;
    await lock('locked');
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('the response of a write on a locked row carries no value for a member, and a manager still gets it', async () => {
    const id = await fresh('w1', 'locked');
    const m = await as('carol').patch(`/v1/tables/${orders.table.id}/rows/${id}`).send({ values: { name: 'renamed' }, expectedVersion: await ver(id) });
    expect(m.status).toBe(200);
    expect(JSON.stringify(m.body)).not.toContain(SECRET);
    const a = await as('alice').patch(`/v1/tables/${orders.table.id}/rows/${id}`).send({ values: { name: 'renamed again' }, expectedVersion: await ver(id) });
    expect(a.body.values.secret).toBe(SECRET);
  });

  test('the current row of a conflict carries no value for a member', async () => {
    const id = await fresh('w2', 'locked');
    const r = await as('carol').patch(`/v1/tables/${orders.table.id}/rows/${id}`).send({ values: { name: 'x' }, expectedVersion: 0 });
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).not.toContain(SECRET);
  });

  test('an archive response carries no value for a member on a locked row, and keeps it on an open row', async () => {
    const lockedId = await fresh('w3', 'locked');
    const r = await as('carol').post(`/v1/tables/${orders.table.id}/rows/${lockedId}/archive`).send({});
    expect(r.status).toBe(200);
    expect(r.body.archivedAt).not.toBeNull();
    expect(JSON.stringify(r.body)).not.toContain(SECRET);
    const openId = await fresh('w3b', 'draft');
    const o = await as('carol').post(`/v1/tables/${orders.table.id}/rows/${openId}/archive`).send({});
    expect(o.status).toBe(200);
    expect(o.body.values.secret).toBe(SECRET);
    const m = await as('alice').post(`/v1/tables/${orders.table.id}/rows/${lockedId}/restore`).send({});
    expect(m.status).toBe(200);
    expect(m.body.values.secret).toBe(SECRET);
  });

  test('the batched archive judges each row on its OWN status (the HTTP bulk route reports ids only, so the writer is called with a member actor)', async () => {
    const [a, b, c] = [await fresh('b1', 'locked'), await fresh('b2', 'draft'), await fresh('b3', 'locked')];
    const member: Actor = { kind: 'user', userId: SEED.users.carol, roles: ['clerk'], attributes: {} };
    const db = t.app.get(DbService);
    const run = (actor: Actor) =>
      db.withTenant({ workspaceId: ws, actor, requestId: 'lock-hidden-bulk' }, async (tx) => {
        const meta = await loadTableMeta(tx, orders.table.id);
        return t.app.get(RowWriter).setArchived(tx, meta, [a, b, c], true, 'api', actor);
      });
    const rows = await run(member);
    expect(rows.map((r) => r.id)).toEqual([a, b, c]);
    expect(rows[0]!.values.secret).toBeUndefined();
    expect(rows[1]!.values.secret).toBe(SECRET);
    expect(rows[2]!.values.secret).toBeUndefined();
    const manager: Actor = { kind: 'user', userId: SEED.users.alice, roles: ['owner'], attributes: {} };
    for (const r of await run(manager)) expect(r.values.secret).toBe(SECRET);
  });

  test('the row a transition returns drops the value when the transition moves the row into the locked state; the row itself keeps it', async () => {
    const id = await fresh('w4', 'draft');
    const run = await makeRunningRunRaw(ws, flowFixture, { tableId: orders.table.id, rowId: id, statusColumnId: stageId, stateKey: 'draft' });
    const r = await as('carol').post(`/v1/runs/${run.id}/transitions/seal`).send({ input: {} });
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body)).not.toContain(SECRET);
    expect((await as('alice').get(`/v1/tables/${orders.table.id}/rows/${id}`)).body.row.values.secret).toBe(SECRET);
  });

  test('a dry run answers with the row as it is now: no value for a member when the row is already in the locked state, the value for a manager and for an open row; nothing commits', async () => {
    const lockedId = await fresh('w6', 'locked');
    const lockedRun = await makeRunningRunRaw(ws, flowFixture, { tableId: orders.table.id, rowId: lockedId, statusColumnId: stageId, stateKey: 'locked' });
    const m = await as('carol').post(`/v1/runs/${lockedRun.id}/transitions/reopen`).send({ input: {}, dryRun: true });
    expect(m.status).toBe(200);
    expect(m.body.committed).toBe(false);
    expect(JSON.stringify(m.body)).not.toContain(SECRET);
    const a = await as('alice').post(`/v1/runs/${lockedRun.id}/transitions/reopen`).send({ input: {}, dryRun: true });
    expect(a.status).toBe(200);
    expect(a.body.row.values.secret).toBe(SECRET);
    const openId = await fresh('w6b', 'draft');
    const openRun = await makeRunningRunRaw(ws, flowFixture, { tableId: orders.table.id, rowId: openId, statusColumnId: stageId, stateKey: 'draft' });
    const o = await as('carol').post(`/v1/runs/${openRun.id}/transitions/seal`).send({ input: {}, dryRun: true });
    expect(o.status).toBe(200);
    expect(o.body.row.values.secret).toBe(SECRET);
    expect((await as('alice').get(`/v1/tables/${orders.table.id}/rows/${openId}`)).body.row.values.stage).toBe('draft');
  });

  test('an idempotent replay of a transition returns the same row without the value, both times', async () => {
    const id = await fresh('w7', 'draft');
    const run = await makeRunningRunRaw(ws, flowFixture, { tableId: orders.table.id, rowId: id, statusColumnId: stageId, stateKey: 'draft' });
    const key = `lock-hidden-replay-${id}`;
    const first = await as('carol').post(`/v1/runs/${run.id}/transitions/seal`).set('Idempotency-Key', key).send({ input: {} });
    const again = await as('carol').post(`/v1/runs/${run.id}/transitions/seal`).set('Idempotency-Key', key).send({ input: {} });
    expect(first.status).toBe(200);
    expect(again.status).toBe(200);
    expect(JSON.stringify(first.body)).not.toContain(SECRET);
    expect(JSON.stringify(again.body)).not.toContain(SECRET);
    expect(again.body.row.id).toBe(id);
  });

  test('a bulk transition into the locked state answers with ids and codes only: no value in the result, whichever rows fired or failed', async () => {
    const ids = [await fresh('bt1', 'draft'), await fresh('bt2', 'draft')];
    for (const id of ids) await makeRunningRunRaw(ws, flowFixture, { tableId: orders.table.id, rowId: id, statusColumnId: stageId, stateKey: 'draft' });
    const r = await as('carol')
      .post(`/v1/tables/${orders.table.id}/transitions/seal/bulk`)
      .set('Idempotency-Key', `lock-hidden-bulk-${ids[0]}`)
      .send({ workflowId: flowId, rowIds: ids });
    expect(r.status).toBe(200);
    expect(r.body.fired.map((f: { rowId: string }) => f.rowId).sort()).toEqual([...ids].sort());
    expect(JSON.stringify(r.body)).not.toContain(SECRET);
    for (const id of ids) expect((await as('alice').get(`/v1/tables/${orders.table.id}/rows/${id}`)).body.row.values.secret).toBe(SECRET);
  });

  test('an unlocked state shows the value in the response', async () => {
    const id = await fresh('w5', 'draft');
    const r = await as('carol').patch(`/v1/tables/${orders.table.id}/rows/${id}`).send({ values: { name: 'still open' }, expectedVersion: await ver(id) });
    expect(r.body.values.secret).toBe(SECRET);
  });
});
