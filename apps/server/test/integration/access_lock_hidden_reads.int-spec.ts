// A `hidden` state lock hides the column on every row READ, not only on writes (spec 2026-11-20-state-lock-hidden-reads, D1 to D5).
// Fixture: orders (name, stage status, secret) bound to a published workflow; the state `locked` hides `secret`.
// A member, a manager, the engine actors and an API key (a break-glass reader needs a real user id and grant: no int case, and no break-glass-specific unit test; it follows the same lockDropFor path as a user without manage, because breakGlassAccess always sets canManage false) read the same row through list, detail and export (related rows, calculated
// columns and the other read paths have no integration test yet; see the PR body).
import { insertAccessRows, makeAccessTable } from '../support/access-tables';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkflowFixture, makeWorkspace, setGrant } from '../support/factories';
import { as } from '../support/http';
import type { Actor } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { loadTableMeta } from '../../src/modules/access/interim/table-catalog';
import { RowsService } from '../../src/modules/rows/rows.service';
import type { TableMeta } from '@wb/types';

const SECRET = 'LOCK-HIDDEN-4417';

describe('[security] [access] a hidden state lock hides the column on row reads', () => {
  jest.setTimeout(300_000);
  let t: TestApp;
  let ws: string;
  let orders: TableMeta;
  let lockedId: string;
  let openId: string;

  const ctx = (actor: Actor) => ({ workspaceId: ws, actor, requestId: 'lock-hidden' });
  const system: Actor = { kind: 'system', userId: null, roles: [], attributes: {} };
  const actors: Record<string, { actor: Actor; sees: boolean }> = {
    'a workflow actor': { actor: { ...system, kind: 'workflow' }, sees: true },
    'an inflow actor': { actor: { ...system, kind: 'inflow' }, sees: true },
    'the system actor': { actor: system, sees: true },
    'an API key': { actor: { ...system, apiKeyId: 'k1' }, sees: false },
  };
  const valuesOf = async (actor: Actor, rowId: string) => (await t.app.get(RowsService).get(ctx(actor), orders, rowId)).values;

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
    let tbl = await makeAccessTable(ws, 'lockreads', { name: 'text', stage: 'status', secret: 'text' });
    await setGrant(ws, tbl.table.id, 'member', ['view', 'export']);
    const wf = await makeWorkflowFixture(ws, { status: 'published', states: ['draft', 'locked'], transitions: [], bindTo: { tableId: tbl.table.id, statusColumnKey: 'stage' } });
    tbl = await t.app.get(DbService).withWorker(ws, 'reload-lock-reads', (tx) => loadTableMeta(tx, tbl.table.id));
    orders = tbl;
    [lockedId, openId] = await insertAccessRows(orders, [
      { values: { name: 'locked row', stage: 'locked', secret: SECRET } },
      { values: { name: 'open row', stage: 'draft', secret: SECRET } },
    ]);
    await adminSql(`insert into public.state_column_locks (workspace_id, workflow_id, state_key, column_id, level) values ($1, $2, 'locked', $3, 'hidden')`, [
      ws,
      wf.id,
      orders.columnsByKey.get('secret')!.id,
    ]);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('list: a member gets no value for the locked row and the value for the open row; a manager sees both', async () => {
    const member = (await as('carol').get(`/v1/tables/${orders.table.id}/rows`)).body.rows as { id: string; values: Record<string, unknown> }[];
    expect(member.find((r) => r.id === lockedId)!.values).not.toHaveProperty('secret');
    expect(member.find((r) => r.id === openId)!.values.secret).toBe(SECRET);
    const manager = (await as('alice').get(`/v1/tables/${orders.table.id}/rows`)).body.rows as { id: string; values: Record<string, unknown> }[];
    expect(manager.find((r) => r.id === lockedId)!.values.secret).toBe(SECRET);
  });

  test('detail: the same, and the body never carries the value', async () => {
    const m = await as('carol').get(`/v1/tables/${orders.table.id}/rows/${lockedId}`);
    expect(m.status).toBe(200);
    expect(JSON.stringify(m.body)).not.toContain(SECRET);
    expect((await as('alice').get(`/v1/tables/${orders.table.id}/rows/${lockedId}`)).body.row.values.secret).toBe(SECRET);
  });

  test('export: a member has an empty cell for the locked row; a manager the value', async () => {
    await adminSql(`delete from public.rate_buckets where workspace_id = $1`, [ws]);
    const csv = (user: 'alice' | 'carol') =>
      as(user)
        .get(`/v1/tables/${orders.table.id}/export`)
        .buffer(true)
        .parse((res, cb) => {
          let data = '';
          res.setEncoding('utf8');
          res.on('data', (c: string) => (data += c));
          res.on('end', () => cb(null, data));
        });
    const member = (await csv('carol')).body as string;
    expect(member.split('\n').filter((l) => l.includes(SECRET))).toHaveLength(1); // the open row only
    expect(member.split('\n').find((l) => l.includes('locked row'))).not.toContain(SECRET);
    await adminSql(`delete from public.rate_buckets where workspace_id = $1`, [ws]);
    expect(((await csv('alice')).body as string).split('\n').filter((l) => l.includes(SECRET))).toHaveLength(2);
  });

  test.each(Object.entries(actors))('detail through the service for %s', async (_name, { actor, sees }) => {
    const locked = await valuesOf(actor, lockedId);
    if (sees) expect(locked.secret).toBe(SECRET);
    else expect(locked).not.toHaveProperty('secret');
    // the row in an unlocked state shows the value to everyone who may read the column
    expect((await valuesOf(actor, openId)).secret).toBe(SECRET);
  });

  test('a read lock changes nothing on reads', async () => {
    await adminSql(`update public.state_column_locks set level = 'read' where workspace_id = $1`, [ws]);
    expect((await as('carol').get(`/v1/tables/${orders.table.id}/rows/${lockedId}`)).body.row.values.secret).toBe(SECRET);
    await adminSql(`update public.state_column_locks set level = 'hidden' where workspace_id = $1`, [ws]);
  });
});
