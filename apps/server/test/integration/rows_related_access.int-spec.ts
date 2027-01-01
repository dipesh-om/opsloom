import { type RowDTO } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, defineAttr, dropCreatedWorkspaces, makeTable, makeWorkflow, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

// CE-O6 on the REAL access service (no fake): a recreated column, really masked columns, a state lock on a masked column and a
// hub-scoped reader. `carol` is a plain member; `bob` is an admin.

jest.setTimeout(90_000);

let t: TestApp;
let ws: string;
beforeAll(async () => {
  t = await createTestApp();
  ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
  await defineAttr(ws, 'hub', 'text');
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
});

const related = (tableId: string, rowId: string, q: string) => as('carol').get(`/v1/tables/${tableId}/rows/${rowId}/related?${q}`);
const readAll = async (tableId: string, cols: string[]): Promise<void> => {
  for (const c of cols) await setColumnLevel(ws, tableId, c, 'member', 'read');
};

describe('[rows] related rows: field history follows the column, not its key', () => {
  test('a hidden column deleted and recreated readable under the same key shows none of the old values', async () => {
    const tbl = await makeTable(ws, 'bob', 'rel_recreate', [colReq('text', { key: 'name' }), colReq('text', { key: 'salary' })]);
    await setGrant(ws, tbl.id, 'member', ['view']);
    await setColumnLevel(ws, tbl.id, 'name', 'member', 'read');
    await setColumnLevel(ws, tbl.id, 'salary', 'member', 'hidden');
    const row = (await as('bob').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'N', salary: 'OLD-SECRET-1' } })).body as RowDTO;
    const v2 = (await as('bob').patch(`/v1/tables/${tbl.id}/rows/${row.id}`).send({ values: { salary: 'OLD-SECRET-2' }, expectedVersion: row.version })).body as RowDTO;
    const oldCol = tbl.columns.find((c) => c.key === 'salary')!.id;
    expect((await as('bob').delete(`/v1/columns/${oldCol}`)).status).toBe(204);
    const made = await as('bob').post(`/v1/tables/${tbl.id}/columns`).send(colReq('text', { key: 'salary' }));
    expect(made.status).toBe(201);
    const newCol = (made.body as { id: string }).id;
    await setColumnLevel(ws, tbl.id, 'salary', 'member', 'read');
    expect((await as('bob').patch(`/v1/tables/${tbl.id}/rows/${row.id}`).send({ values: { salary: 'NEW-1' }, expectedVersion: v2.version })).status).toBe(200);

    const one = await related(tbl.id, row.id, `kind=field_history&key=${newCol}&history=all`);
    expect(one.status).toBe(200);
    expect(JSON.stringify(one.body)).not.toContain('OLD-SECRET');
    expect(one.body.groups[0].latest).toMatchObject({ to: 'NEW-1' });
    const list = await related(tbl.id, row.id, 'kind=field_history');
    expect(JSON.stringify(list.body)).not.toContain('OLD-SECRET');
  });
});

describe('[rows] related rows: masked columns', () => {
  test('a really masked column of this row has no field history; a masked column of a related row is rendered masked', async () => {
    const vendors = await makeTable(ws, 'bob', 'rel_mask_v', [colReq('text', { key: 'name' }), colReq('text', { key: 'phone' })]);
    const orders = await makeTable(ws, 'bob', 'rel_mask_o', [colReq('text', { key: 'ref' }), colReq('text', { key: 'phone' }), colReq('link', { key: 'vendor', linkTableId: vendors.id })]);
    for (const tb of [vendors, orders]) await setGrant(ws, tb.id, 'member', ['view']);
    await readAll(vendors.id, ['name']);
    await readAll(orders.id, ['ref', 'vendor']);
    await setColumnLevel(ws, vendors.id, 'phone', 'member', 'masked');
    await setColumnLevel(ws, orders.id, 'phone', 'member', 'masked');
    await adminSql(`update public.data_columns set mask = '{"kind":"full"}'::jsonb where table_id = any($1::uuid[]) and key = 'phone'`, [[vendors.id, orders.id]]);
    const vendor = (await as('bob').post(`/v1/tables/${vendors.id}/rows`).send({ values: { name: 'V', phone: '9000000008' } })).body as RowDTO;
    const order = (await as('bob').post(`/v1/tables/${orders.id}/rows`).send({ values: { ref: 'o1', phone: '1234567890', vendor: vendor.id } })).body as RowDTO;
    await as('bob').patch(`/v1/tables/${vendors.id}/rows/${vendor.id}`).send({ values: { phone: '9000000000' }, expectedVersion: vendor.version });

    const phoneCol = vendors.columns.find((c) => c.key === 'phone')!.id;
    const h = await related(vendors.id, vendor.id, `kind=field_history&key=${phoneCol}&history=all`);
    expect(h.body).toEqual({ groups: [] });
    const all = await related(vendors.id, vendor.id, 'kind=field_history');
    expect(JSON.stringify(all.body)).not.toMatch(/9000000008|9000000000/);

    const r = await related(vendors.id, vendor.id, 'kind=link');
    const row = r.body.groups[0].latest.row as RowDTO;
    expect(row.id).toBe(order.id);
    expect(row.masked).toEqual(['phone']);
    expect(row.values.phone).not.toContain('1234567890');
    expect(JSON.stringify(r.body)).not.toContain('1234567890');
  });

  test('a state lock that hides a masked column on a row\'s state removes the mask for that row', async () => {
    const vendors = await makeTable(ws, 'bob', 'rel_lock_v', [colReq('text', { key: 'name' })]);
    const orders = await makeTable(ws, 'bob', 'rel_lock_o', [colReq('text', { key: 'ref' }), colReq('text', { key: 'phone' }), colReq('link', { key: 'vendor', linkTableId: vendors.id })]);
    const wf = await makeWorkflow(ws, 'bob', {
      key: 'rel_lock_wf',
      states: [
        { key: 'start', name: 'Start', kind: 'initial' },
        { key: 'review', name: 'Review', kind: 'normal' },
        { key: 'done', name: 'Done', kind: 'final' },
      ],
      transitions: [
        { key: 'submit', name: 'Submit', fromStateKey: 'start', toStateKey: 'review' },
        { key: 'finish', name: 'Finish', fromStateKey: 'review', toStateKey: 'done' },
      ],
      binding: { tableId: orders.id, statusColumn: { key: 'stage', label: 'Stage' } },
    });
    for (const tb of [vendors, orders]) await setGrant(ws, tb.id, 'member', ['view']);
    await readAll(vendors.id, ['name']);
    await readAll(orders.id, ['ref', 'vendor', 'stage']);
    await setColumnLevel(ws, orders.id, 'phone', 'member', 'masked');
    await adminSql(`update public.data_columns set mask = '{"kind":"full"}'::jsonb where table_id = $1 and key = 'phone'`, [orders.id]);
    const [phone] = await adminSql<{ id: string }>(`select id from public.data_columns where table_id = $1 and key = 'phone'`, [orders.id]);
    await adminSql(`insert into public.state_column_locks (workspace_id, workflow_id, state_key, column_id, level) values ($1, $2, 'review', $3, 'hidden')`, [ws, wf.workflowId, phone!.id]);
    const vendor = (await as('bob').post(`/v1/tables/${vendors.id}/rows`).send({ values: { name: 'V' } })).body as RowDTO;
    const open = (await as('bob').post(`/v1/tables/${orders.id}/rows`).send({ values: { ref: 'open', phone: '7771110001', vendor: vendor.id } })).body as RowDTO;
    const locked = (await as('bob').post(`/v1/tables/${orders.id}/rows`).send({ values: { ref: 'locked', phone: '7772220002', vendor: vendor.id } })).body as RowDTO;
    const [stage] = await adminSql<{ physical_name: string }>(`select physical_name from public.data_columns where table_id = $1 and key = 'stage'`, [orders.id]);
    const rel = (await adminSql<{ r: string }>(`select format('%I.%I', s.nspname, c.relname) r from public.data_tables d join pg_class c on c.relname = d.physical_name join pg_namespace s on s.oid = c.relnamespace where d.id = $1`, [orders.id]))[0]!.r;
    await adminSql(`update ${rel} set ${stage!.physical_name} = 'review' where id = $1`, [locked.id]);

    const r = await related(vendors.id, vendor.id, `kind=link&key=${orders.columns.find((c) => c.key === 'vendor')!.id}&history=all`);
    expect(r.status).toBe(200);
    const g = r.body.groups[0] as { latest: { row: RowDTO }; history: { row: RowDTO }[] };
    const byRef = Object.fromEntries([g.latest, ...g.history].map((i) => [i.row.values.ref as string, i.row]));
    expect(byRef.locked!.masked ?? []).toEqual([]); // its state hides the column: no mask, no value
    expect(byRef.locked!.values).not.toHaveProperty('phone');
    expect(byRef.open!.masked).toEqual(['phone']);
    expect(JSON.stringify(r.body)).not.toMatch(/7771110001|7772220002/);
  });
});

describe('[rows] related rows: a hub-scoped reader', () => {
  test('the row scope of the related table (hub = the reader\'s hub) filters the group and the latest is the newest inside the scope', async () => {
    const vendors = await makeTable(ws, 'bob', 'rel_hub_v', [colReq('text', { key: 'name' })]);
    const orders = await makeTable(ws, 'bob', 'rel_hub_o', [colReq('text', { key: 'ref' }), colReq('text', { key: 'hub' }), colReq('link', { key: 'vendor', linkTableId: vendors.id })]);
    await setGrant(ws, vendors.id, 'member', ['view']);
    await setGrant(ws, orders.id, 'member', ['view'], { view: { '==': [{ var: 'row.hub' }, { var: 'actor.attributes.hub' }] } });
    await readAll(vendors.id, ['name']);
    await readAll(orders.id, ['ref', 'hub', 'vendor']);
    await adminSql(`update public.workspace_members set attributes = $3::jsonb where workspace_id = $1 and user_id = $2`, [ws, SEED.users.carol, JSON.stringify({ hub: 'north' })]);
    const vendor = (await as('bob').post(`/v1/tables/${vendors.id}/rows`).send({ values: { name: 'V' } })).body as RowDTO;
    const ids: Record<string, string> = {};
    for (const [ref, hub] of [['n1', 'north'], ['s1', 'south'], ['n2', 'north'], ['s2', 'south']]) {
      ids[ref!] = ((await as('bob').post(`/v1/tables/${orders.id}/rows`).send({ values: { ref, hub, vendor: vendor.id } })).body as RowDTO).id;
    }
    const col = orders.columns.find((c) => c.key === 'vendor')!.id;
    const r = await related(vendors.id, vendor.id, `kind=link&key=${col}&history=all`);
    expect(r.status).toBe(200);
    const g = r.body.groups[0] as { latest: { row: RowDTO }; history: { row: RowDTO }[]; nextCursor: string | null };
    expect([g.latest.row.id, ...g.history.map((h) => h.row.id)]).toEqual([ids.n2, ids.n1]);
    expect(JSON.stringify(r.body)).not.toMatch(new RegExp(`${ids.s1}|${ids.s2}`));
    expect(g.nextCursor).toBeNull();
  });
});
