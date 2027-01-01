// CE-A3 A3.1b: a masked column renders as a fixed-width mask on the row list and the row detail, only through
// maskedColumnsAfterLocks (a row whose state hides the column shows no mask), and every other reader is unchanged.
import type { TableMeta } from '@wb/types';
import { DbService } from '../../src/db/db.service';
import { QueryService } from '../../src/modules/rows/query/query.service';
import { AccessService } from '../../src/modules/access/access.service';
import { loadTableMeta } from '../../src/modules/access/interim/table-catalog';
import { createTestApp, type TestApp } from '../support/app';
import { insertAccessRows, makeAccessTable } from '../support/access-tables';
import { adminSql } from '../support/db';
import { addRole, dropCreatedWorkspaces, makeWorkflowFixture, makeWorkspace, setColumnLevel, setGrant, setRoleKeys } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

const RAW = '9000000008';
const MASK = '••••••0008';

describe('[security] [access] masked column rendering (rows)', () => {
  let t: TestApp;
  let ws: string;
  let orders: TableMeta;
  let tableId: string;
  const ids: Record<'draft' | 'submitted' | 'approved' | 'empty', string> = {} as never;
  let phoneColId: string;

  beforeAll(async () => {
    t = await createTestApp();
    const db = t.app.get(DbService);
    const access = t.app.get(AccessService);
    ws = (await makeWorkspace('alice', { carol: 'member', dave: 'member' })).id;
    await addRole(ws, 'reader', []);
    await setRoleKeys(ws, 'dave', ['reader']);
    orders = await makeAccessTable(ws, 'orders', { stage: 'status', phone: 'phone', note: 'text' });
    tableId = orders.table.id;
    await db.withWorker(ws, 'seed', (tx) => access.seedModuleDefaults(tx, { workspaceId: ws, actor: { kind: 'system', userId: null, roles: [], attributes: {} }, requestId: 'seed' }, orders.table.moduleId));
    await setGrant(ws, tableId, 'member', ['view']);
    await setGrant(ws, tableId, 'reader', ['view']);
    await setColumnLevel(ws, tableId, 'phone', 'member', 'masked');
    await setColumnLevel(ws, tableId, 'phone', 'reader', 'read');
    const wf = await makeWorkflowFixture(ws, { status: 'published', states: ['draft', 'submitted', 'approved'], transitions: [{ key: 'submit', allowedRoles: ['member'], from: 'draft', to: 'submitted' }], bindTo: { tableId, statusColumnKey: 'stage' } });
    orders = await db.withWorker(ws, 'reload', (tx) => loadTableMeta(tx, tableId));
    const colId = (k: string) => orders.columnsByKey.get(k)!.id;
    phoneColId = colId('phone');
    // approved hides the phone, submitted only locks it to read (never raises the mask)
    await adminSql(`insert into public.state_column_locks (workspace_id, workflow_id, state_key, column_id, level) values ($1, $2, 'approved', $3, 'hidden'), ($1, $2, 'submitted', $3, 'read')`, [ws, wf.id, phoneColId]);
    await adminSql(`update public.data_columns set mask = '{"kind":"last","n":4}'::jsonb where id = $1`, [phoneColId]);
    const [a, b, c, d] = await insertAccessRows(orders, [
      { values: { stage: 'draft', phone: RAW, note: 'n1' } },
      { values: { stage: 'submitted', phone: RAW, note: 'n2' } },
      { values: { stage: 'approved', phone: RAW, note: 'n3' } },
      { values: { stage: 'draft', phone: null, note: 'n4' } },
    ]);
    Object.assign(ids, { draft: a, submitted: b, approved: c, empty: d });
  }, 40_000);

  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const list = async (user: 'carol' | 'dave') => {
    const r = await as(user).get(`/v1/tables/${tableId}/rows`);
    expect(r.status).toBe(200);
    return { body: r.body, row: (id: string) => (r.body.rows as { id: string; values: Record<string, unknown>; masked?: string[] }[]).find((x) => x.id === id)! };
  };

  test('the list renders the fixed-width mask for a masking role and never the raw value', async () => {
    const { body, row } = await list('carol');
    expect(row(ids.draft).values.phone).toBe(MASK);
    expect(row(ids.draft).masked).toEqual(['phone']);
    expect(row(ids.draft).values.note).toBe('n1');
    expect(JSON.stringify(body)).not.toContain(RAW);
  });

  test('an empty cell stays null and is not listed as masked', async () => {
    const { row } = await list('carol');
    expect(row(ids.empty).values.phone).toBeNull();
    expect(row(ids.empty).masked).toBeUndefined();
  });

  test('[security] a row whose state hides the column shows no masked value; a read lock leaves the mask', async () => {
    const { row } = await list('carol');
    expect(Object.hasOwn(row(ids.approved).values, 'phone')).toBe(false);
    expect(row(ids.approved).masked).toBeUndefined();
    expect(row(ids.submitted).values.phone).toBe(MASK);
  });

  test('[security] the same state lock holds on the row detail', async () => {
    const draft = await as('carol').get(`/v1/tables/${tableId}/rows/${ids.draft}`);
    expect(draft.status).toBe(200);
    expect(draft.body.row.values.phone).toBe(MASK);
    expect(draft.body.row.masked).toEqual(['phone']);
    expect(JSON.stringify(draft.body.row)).not.toContain(RAW);
    const approved = await as('carol').get(`/v1/tables/${tableId}/rows/${ids.approved}`);
    expect(approved.status).toBe(200);
    expect(Object.hasOwn(approved.body.row.values, 'phone')).toBe(false);
    expect(approved.body.row.masked).toBeUndefined();
  });

  test('[security] a hidden status column does not switch the state lock off', async () => {
    await setColumnLevel(ws, tableId, 'stage', 'member', 'hidden');
    try {
      const { row, body } = await list('carol');
      expect(Object.hasOwn(row(ids.approved).values, 'stage')).toBe(false);
      expect(Object.hasOwn(row(ids.approved).values, 'phone')).toBe(false);
      expect(row(ids.draft).values.phone).toBe(MASK);
      expect(JSON.stringify(body)).not.toContain(RAW);
    } finally {
      await adminSql(`delete from public.column_access where table_id = $1 and role_key = 'member' and column_id = $2`, [tableId, orders.columnsByKey.get('stage')!.id]);
    }
  });

  test('highest level wins: a reader of the column gets the value and no mask', async () => {
    const { row } = await list('dave');
    expect(row(ids.draft).values.phone).toBe(RAW);
    expect(row(ids.draft).masked).toBeUndefined();
  });

  test('[security] explain on a row whose state hides a masked column says locked, not masked', async () => {
    const reasonOf = async (rowId: string) => {
      const r = await as('alice').post(`/v1/tables/${tableId}/explain`).send({ rowId, as: { userId: SEED.users.carol } });
      expect(r.status).toBe(200);
      return ((r.body.reasons ?? []) as { subject: string; key: string; allowed: boolean; because: string }[]).find((x) => x.subject === 'column' && x.key === 'phone')!;
    };
    expect((await reasonOf(ids.approved)).because).toBe('locked in state approved');
    expect((await reasonOf(ids.approved)).allowed).toBe(false);
    expect((await reasonOf(ids.draft)).because).toMatch(/^masked via role member/);
    expect((await reasonOf(ids.submitted)).because).toMatch(/^masked via role member/); // a read lock never raises masked
  });

  test('[security] QueryService.list used by function bindings, rules and automation leaves the masked column absent', async () => {
    // binding-resolver 'query' and non-id 'lookup' call this method; a mask string there would look like real data
    const ctx = { workspaceId: ws, requestId: 'binding', actor: { kind: 'user' as const, userId: SEED.users.carol, roles: ['member'], attributes: {} } };
    const res = await t.app.get(QueryService).list(ctx as never, orders, { filters: [], limit: 50 });
    expect(res.rows.length).toBe(4);
    for (const r of res.rows) {
      expect(Object.hasOwn(r.values, 'phone')).toBe(false);
      expect(r.masked).toBeUndefined();
      expect(r.values.note).toBeDefined();
    }
    expect(JSON.stringify(res)).not.toContain(RAW);
    expect(JSON.stringify(res)).not.toContain('•');
  });

  test('the row detail lists the masked column in `columns` flagged masked; a reader of it gets no flag', async () => {
    const carol = await as('carol').get(`/v1/tables/${tableId}/rows/${ids.draft}`);
    expect(carol.body.columns.find((c: { key: string }) => c.key === 'phone')?.masked).toBe(true);
    const locked = await as('carol').get(`/v1/tables/${tableId}/rows/${ids.approved}`);
    expect(locked.body.columns.some((c: { key: string }) => c.key === 'phone')).toBe(false);
    const dave = await as('dave').get(`/v1/tables/${tableId}/rows/${ids.draft}`);
    expect(dave.body.columns.find((c: { key: string }) => c.key === 'phone')?.masked).toBeUndefined();
  });
});
