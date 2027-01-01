// The oracle rule (SLH-E1 to E3): a column some state of the workflow hides is not usable as a predicate for a member, on every row
// whatever its state: filter, sort, facets, group counts, saved views, user state and search answer without it. A manager is unaffected.
// Fixture: orders (name, stage status, secret, note) with the state `locked` hiding `secret`; a row in `locked` and one in `draft`.
import { encodeFilters } from '@wb/types';
import type { TableMeta } from '@wb/types';
import { insertAccessRows, makeAccessTable } from '../support/access-tables';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeAccessGrant, makePlatformMember, makeWorkflowFixture, makeWorkspace, setGrant } from '../support/factories';
import { as } from '../support/http';
import { DbService } from '../../src/db/db.service';
import { loadTableMeta } from '../../src/modules/access/interim/table-catalog';

const SECRET = 'ORACLE-HIDDEN-7731';

describe('[security] [access] a column some state hides is not a predicate for a member', () => {
  jest.setTimeout(300_000);
  let t: TestApp;
  let ws: string;
  let orders: TableMeta;
  let secretId: string;
  let noteId: string;

  const rows = (user: 'alice' | 'carol', query: Record<string, string>) => as(user).get(`/v1/tables/${orders.table.id}/rows`).query(query);

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
    let tbl = await makeAccessTable(ws, 'lockoracle', { name: 'text', stage: 'status', secret: 'text', note: 'text' });
    await setGrant(ws, tbl.table.id, 'member', ['view', 'export']);
    const wf = await makeWorkflowFixture(ws, { status: 'published', states: ['draft', 'locked'], transitions: [], bindTo: { tableId: tbl.table.id, statusColumnKey: 'stage' } });
    orders = await t.app.get(DbService).withWorker(ws, 'reload-lock-oracle', (tx) => loadTableMeta(tx, tbl.table.id));
    await insertAccessRows(orders, [
      { values: { name: 'locked row', stage: 'locked', secret: SECRET, note: 'n1' } },
      { values: { name: 'open row', stage: 'draft', secret: 'other-value', note: 'n2' } },
    ]);
    // the fixture table has no search trigger: fill search_text as the real one would (every searchable column, joined)
    const phys = (k: string) => `"${orders.columnsByKey.get(k)!.physicalName}"`;
    await adminSql(`update "${orders.schema}"."${orders.physicalName}" set search_text = concat_ws(' ', ${phys('name')}, ${phys('secret')}, ${phys('note')})`);
    secretId = orders.columnsByKey.get('secret')!.id;
    noteId = orders.columnsByKey.get('note')!.id;
    await adminSql(`insert into public.state_column_locks (workspace_id, workflow_id, state_key, column_id, level) values ($1, $2, 'locked', $3, 'hidden')`, [ws, wf.id, secretId]);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test.each([
    ['filter', () => rows('carol', { filters: encodeFilters([{ column: 'secret', op: 'eq', value: 'other-value' }]) })],
    ['sort', () => rows('carol', { sort: 'secret:asc' })],
    ['facets', () => as('carol').get(`/v1/tables/${orders.table.id}/facets/${secretId}`)],
    ['group counts', () => as('carol').get(`/v1/tables/${orders.table.id}/group-counts/${secretId}`)],
  ])('%s on the column is 422 hidden_column with reason state_lock, whatever the row states', async (_n, call) => {
    const r = await call();
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('hidden_column');
    expect(r.body.details).toMatchObject({ column: 'secret', reason: 'state_lock' });
    expect(JSON.stringify(r.body)).not.toContain(SECRET);
  });

  test('a manager still filters, sorts and facets on it', async () => {
    const f = await rows('alice', { filters: encodeFilters([{ column: 'secret', op: 'eq', value: SECRET }]) });
    expect(f.status).toBe(200);
    expect(f.body.rows).toHaveLength(1);
    expect((await rows('alice', { sort: 'secret:asc' })).status).toBe(200);
    expect((await as('alice').get(`/v1/tables/${orders.table.id}/facets/${secretId}`)).status).toBe(200);
  });

  test('an unrelated column is unaffected for a member', async () => {
    expect((await rows('carol', { sort: 'note:asc' })).status).toBe(200);
    expect((await as('carol').get(`/v1/tables/${orders.table.id}/facets/${noteId}`)).status).toBe(200);
  });

  test('search does not match the value, on the locked row or the open one', async () => {
    expect((await rows('carol', { search: SECRET })).body.rows).toEqual([]);
    expect((await rows('carol', { search: 'other-value' })).body.rows).toEqual([]);
    expect((await rows('alice', { search: SECRET })).body.rows).toHaveLength(1);
  });

  test('a saved view with a filter and a sort on it is pruned for a member and intact for a manager; saving one is refused', async () => {
    const v = await as('alice').post(`/v1/tables/${orders.table.id}/views`).send({
      name: 'by secret', scope: 'shared', filters: [{ column: 'secret', op: 'eq', value: SECRET }], sort: { column: 'secret', dir: 'asc' }, search: null, columns: [],
    });
    expect(v.status).toBe(201);
    const member = (await as('carol').get(`/v1/tables/${orders.table.id}/views`)).body as { filters: unknown[]; sorts: unknown[] }[];
    expect(member[0]!.filters).toEqual([]);
    expect(member[0]!.sorts).toEqual([]);
    expect(JSON.stringify(member)).not.toContain(SECRET);
    expect(((await as('alice').get(`/v1/tables/${orders.table.id}/views`)).body as { filters: unknown[] }[])[0]!.filters).toHaveLength(1);
    const save = await as('carol').post(`/v1/tables/${orders.table.id}/views`).send({
      name: 'mine', scope: 'personal', filters: [{ column: 'secret', op: 'eq', value: 'x' }], sort: null, search: null, columns: [],
    });
    expect(save.status).toBe(422);
    expect(save.body.details).toMatchObject({ reason: 'state_lock' });
  });

  test('a read lock hides nothing from predicates', async () => {
    await adminSql(`update public.state_column_locks set level = 'read' where workspace_id = $1`, [ws]);
    expect((await rows('carol', { sort: 'secret:asc' })).status).toBe(200);
    await adminSql(`update public.state_column_locks set level = 'hidden' where workspace_id = $1`, [ws]);
  });

  test('a break-glass reader (a real grant, deleted by id after) gets the per-row drop and the 422 on predicates', async () => {
    await makePlatformMember('quinn', 'platform_admin');
    const grant = await makeAccessGrant('quinn', ws);
    try {
      const list = await as('quinn').get(`/v1/tables/${orders.table.id}/rows`).set('x-wb-break-glass', grant.id);
      expect(list.status).toBe(200);
      const byName = new Map((list.body.rows as { values: Record<string, unknown> }[]).map((r) => [r.values.name, r.values]));
      expect(byName.get('locked row')).not.toHaveProperty('secret');
      expect(byName.get('open row')!.secret).toBe('other-value');
      const sorted = await as('quinn').get(`/v1/tables/${orders.table.id}/rows`).query({ sort: 'secret:asc' }).set('x-wb-break-glass', grant.id);
      expect(sorted.status).toBe(422);
      expect(sorted.body.details).toMatchObject({ column: 'secret', reason: 'state_lock' });
    } finally {
      await adminSql(`delete from public.platform_access_grants where id = $1`, [grant.id]);
    }
  });
});
