// What feeds the engine stays whole (spec 2026-11-20-state-lock-hidden-reads, D3): a member's write that moves a row into the state hiding `secret` returns a row
// without it (the stage is workflow-owned: a member moves a row only by a transition), while the `row.updated` event the "changed from" automation conditions read carries the OLD value in `previous`.
import { randomUUID } from 'node:crypto';
import { type TableMeta, uuidv7 } from '@wb/types';
import { insertAccessRows, makeAccessTable } from '../support/access-tables';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { addRole, dropCreatedWorkspaces, makeRunningRunRaw, makeWorkflowFixture, makeWorkspace, setGrant, setRoleKeys } from '../support/factories';
import { as } from '../support/http';
import { readQueue } from '../support/jobs';
import type { Actor } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { RowWriter } from '../../src/modules/rows/row-writer';
import { SEED } from '../support/tokens';
import { loadTableMeta } from '../../src/modules/access/interim/table-catalog';

const OLD = 'PREVIOUS-HIDDEN-4417';
const NEW = 'CURRENT-HIDDEN-9082';

describe('[security] [access] the engine keeps the whole row a member\'s response drops', () => {
  jest.setTimeout(300_000);
  let t: TestApp;
  let ws: string;
  let orders: TableMeta;
  let flow: Awaited<ReturnType<typeof makeWorkflowFixture>>;

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
    await addRole(ws, 'clerk', []);
    await setRoleKeys(ws, 'carol', ['clerk']);
    const tbl = await makeAccessTable(ws, 'lockprevious', { name: 'text', stage: 'status', secret: 'text' });
    await setGrant(ws, tbl.table.id, 'clerk', ['view', 'edit']);
    flow = await makeWorkflowFixture(ws, { status: 'published', states: ['draft', 'locked'], transitions: [{ key: 'seal', allowedRoles: ['clerk'], from: 'draft', to: 'locked' }], bindTo: { tableId: tbl.table.id, statusColumnKey: 'stage' } });
    orders = await t.app.get(DbService).withWorker(ws, 'reload-lock-previous', (tx) => loadTableMeta(tx, tbl.table.id));
    await adminSql(`insert into public.state_column_locks (workspace_id, workflow_id, state_key, column_id, level) values ($1, $2, 'locked', $3, 'hidden')`, [ws, flow.id, orders.columnsByKey.get('secret')!.id]);
    // row.updated events are only enqueued for a table with a subscriber: a row_updated invoker of the workflow
    await adminSql(`insert into public.invokers (workspace_id, id, workflow_id, kind, table_id, enabled) values ($1, $2, $3, 'row_updated', $4, true)`, [ws, randomUUID(), flow.id, orders.table.id]);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('a member\'s transition into the locked state: the response has no value of the hidden column, and the event is still published (with the old stage in `previous`)', async () => {
    const [id] = await insertAccessRows(orders, [{ values: { name: 'prev', stage: 'draft', secret: OLD } }]);
    const read = await as('carol').get(`/v1/tables/${orders.table.id}/rows/${id}`);
    expect(read.body.row.values.secret).toBe(OLD); // in `draft` the member reads it
    const stageId = orders.columnsByKey.get('stage')!.id;
    const run = await makeRunningRunRaw(ws, flow, { tableId: orders.table.id, rowId: id, statusColumnId: stageId, stateKey: 'draft' });
    const w = await as('carol').post(`/v1/runs/${run.id}/transitions/seal`).send({ input: {} });
    expect(w.status).toBe(200);
    expect(JSON.stringify(w.body)).not.toContain(OLD);
    const updated = (await readQueue('wb_events', id)).filter((m) => m.kind === 'row.updated');
    expect(updated).toHaveLength(1);
    const payload = updated[0]!.payload as { changedColumns: string[]; previous?: Record<string, unknown> };
    expect(payload.changedColumns).toEqual(expect.arrayContaining(['stage']));
    // `previous` holds the old values of the CHANGED columns only (row-writer.ts:542): a transition changes the stage, not the secret
    expect(payload.previous?.stage).toBe('draft');
  });

  test('a member\'s write that changes the hidden column in a state that shows it: the event\'s `previous` carries the old value (the "changed from" condition)', async () => {
    const [id] = await insertAccessRows(orders, [{ values: { name: 'prev2', stage: 'draft', secret: OLD } }]);
    const read = await as('carol').get(`/v1/tables/${orders.table.id}/rows/${id}`);
    const w = await as('carol').patch(`/v1/tables/${orders.table.id}/rows/${id}`).send({ values: { secret: NEW }, expectedVersion: read.body.row.version });
    expect(w.status).toBe(200);
    expect(w.body.values.secret).toBe(NEW); // `draft` does not hide it
    const updated = (await readQueue('wb_events', id)).filter((m) => m.kind === 'row.updated');
    expect(updated).toHaveLength(1);
    const payload = updated[0]!.payload as { changedColumns: string[]; previous?: Record<string, unknown> };
    expect(payload.changedColumns).toEqual(['secret']);
    expect(payload.previous?.secret).toBe(OLD);
  });

  test('ONE step changes the hidden column and moves the row into the hiding state (the engine\'s mapped write, as a member): the response hides it, the event\'s `previous` keeps the old value', async () => {
    const [id] = await insertAccessRows(orders, [{ values: { name: 'prev3', stage: 'draft', secret: OLD } }]);
    const member: Actor = { kind: 'user', userId: SEED.users.carol, roles: ['clerk'], attributes: {} };
    // a status column is writable only with origin 'workflow' and a run id (row-values.ts); the actor stays the member so the writer judges the returned row as a member's.
    // `skipAccess: 'engine_mapped'` is how a transition writes its mapped columns and the status (commit.stage.ts): the lock of the STORED state (draft) is not in the way
    const returned = await t.app
      .get(DbService)
      .withTenant({ workspaceId: ws, actor: member, requestId: 'lock-hidden-previous' }, async (tx) => {
        const meta = await loadTableMeta(tx, orders.table.id);
        return t.app.get(RowWriter).write(tx, meta, id!, { stage: 'locked', secret: NEW } as never, 'workflow', member, { skipAccess: 'engine_mapped', runId: uuidv7() });
      });
    expect(returned.values.stage).toBe('locked');
    expect(JSON.stringify(returned)).not.toContain(NEW);
    expect(JSON.stringify(returned)).not.toContain(OLD);
    const updated = (await readQueue('wb_events', id!)).filter((m) => m.kind === 'row.updated');
    expect(updated).toHaveLength(1);
    const payload = updated[0]!.payload as { changedColumns: string[]; previous?: Record<string, unknown> };
    expect(payload.changedColumns).toEqual(expect.arrayContaining(['secret', 'stage']));
    expect(payload.previous?.secret).toBe(OLD);
    expect((await as('alice').get(`/v1/tables/${orders.table.id}/rows/${id}`)).body.row.values.secret).toBe(NEW);
  });
});
