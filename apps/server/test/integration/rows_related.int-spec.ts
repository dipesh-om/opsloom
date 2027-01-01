import { type RowDTO } from '@wb/types';
import { AccessService } from '../../src/modules/access/access.service';
import { createTestApp, type TestApp } from '../support/app';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { relOf } from '../support/physical';
import { FakeRowAccess } from '../support/fake-access';
import { adminSql } from '../support/db';
import { as } from '../support/http';

// CE-O6: GET /v1/tables/:id/rows/:rowId/related (groups of related records, access-aware, paged, no counts).

jest.setTimeout(60_000);

let t: TestApp;
const fake = new FakeRowAccess();
beforeAll(async () => {
  t = await createTestApp({ providers: [fake.provider()] });
  fake.delegateTo(t.app.get(AccessService));
});
afterEach(() => fake.reset());
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
});

let ws: string;
beforeEach(async () => {
  ws = (await makeWorkspace('alice', { bob: 'admin', carol: 'member' })).id;
});

interface Fx {
  vendors: { id: string; columns: { id: string; key: string }[] };
  orders: { id: string; columns: { id: string; key: string }[] };
  vendor: RowDTO;
  orderRows: RowDTO[];
}
/** One vendor, three orders pointing at it (created in order: o1 oldest). */
async function fixture(): Promise<Fx> {
  const vendors = await makeTable(ws, 'bob', 'vendors_rel', [colReq('text', { key: 'name' }), colReq('text', { key: 'secret' })]);
  const orders = await makeTable(ws, 'bob', 'orders_rel', [colReq('text', { key: 'ref' }), colReq('text', { key: 'note' }), colReq('link', { key: 'vendor', linkTableId: vendors.id })]);
  const vendor = (await as('bob').post(`/v1/tables/${vendors.id}/rows`).send({ values: { name: 'Acme', secret: 's1' } })).body as RowDTO;
  const orderRows: RowDTO[] = [];
  for (const ref of ['o1', 'o2', 'o3']) {
    orderRows.push((await as('bob').post(`/v1/tables/${orders.id}/rows`).send({ values: { ref, note: `n-${ref}`, vendor: vendor.id } })).body as RowDTO);
  }
  return { vendors, orders, vendor, orderRows };
}
const related = (user: 'bob' | 'carol', tableId: string, rowId: string, q: string) => as(user).get(`/v1/tables/${tableId}/rows/${rowId}/related?${q}`);

describe('[rows] related rows: link groups', () => {
  test('latest per group, then the older records behind history=all in pages; no counts anywhere', async () => {
    const f = await fixture();
    const col = f.orders.columns.find((c) => c.key === 'vendor')!.id;
    const latest = await related('bob', f.vendors.id, f.vendor.id, 'kind=link');
    expect(latest.status).toBe(200);
    expect(latest.body.groups).toHaveLength(1);
    expect(latest.body.groups[0]).toMatchObject({ group: { kind: 'link', key: col }, latest: { type: 'row', tableId: f.orders.id, row: { id: f.orderRows[2]!.id } } });
    expect(latest.body.groups[0].history).toBeUndefined();
    expect(JSON.stringify(latest.body)).not.toMatch(/total|count/i);

    const p1 = await related('bob', f.vendors.id, f.vendor.id, `kind=link&key=${col}&history=all&limit=1`);
    expect(p1.body.groups[0].latest.row.id).toBe(f.orderRows[2]!.id);
    expect(p1.body.groups[0].history.map((h: { row: RowDTO }) => h.row.id)).toEqual([f.orderRows[1]!.id]);
    const cursor = p1.body.groups[0].nextCursor as string;
    expect(cursor).toBeTruthy();
    const p2 = await related('bob', f.vendors.id, f.vendor.id, `kind=link&key=${col}&history=all&limit=1&cursor=${cursor}`);
    expect(p2.body.groups[0].latest).toBeNull();
    expect(p2.body.groups[0].history.map((h: { row: RowDTO }) => h.row.id)).toEqual([f.orderRows[0]!.id]);
    expect(p2.body.groups[0].nextCursor).toBeNull();
  });

  test('access is resolved once per table for a request, however many groups point at it', async () => {
    const vendors = await makeTable(ws, 'bob', 'vendors_batch', [colReq('text', { key: 'name' })]);
    const orders = await makeTable(ws, 'bob', 'orders_batch', [colReq('text', { key: 'ref' }), colReq('link', { key: 'buyer', linkTableId: vendors.id }), colReq('link', { key: 'seller', linkTableId: vendors.id })]);
    const vendor = (await as('bob').post(`/v1/tables/${vendors.id}/rows`).send({ values: { name: 'Acme' } })).body as RowDTO;
    await as('bob').post(`/v1/tables/${orders.id}/rows`).send({ values: { ref: 'o1', buyer: vendor.id, seller: vendor.id } });
    const spy = jest.spyOn(fake, 'effectiveAccess');
    try {
      const r = await related('bob', vendors.id, vendor.id, 'kind=link');
      expect(r.body.groups).toHaveLength(2);
      const forOrders = spy.mock.calls.filter(([, tableId]) => tableId === orders.id).length;
      expect(forOrders).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  test('the outgoing side is a group of its own (key <column id>:out) with the one linked record', async () => {
    const f = await fixture();
    const col = f.orders.columns.find((c) => c.key === 'vendor')!.id;
    const r = await related('bob', f.orders.id, f.orderRows[0]!.id, 'kind=link');
    expect(r.body.groups).toEqual([expect.objectContaining({ group: expect.objectContaining({ key: `${col}:out` }), latest: expect.objectContaining({ row: expect.objectContaining({ id: f.vendor.id }) }) })]);
  });

  test('access: no view on the related table omits the group; row scope and hidden columns apply; a hidden link column omits it', async () => {
    const f = await fixture();
    const q = 'kind=link';
    fake.grant('carol', f.vendors.id, { actions: ['view'] });
    fake.grant('carol', f.orders.id, { actions: [] });
    expect((await related('carol', f.vendors.id, f.vendor.id, q)).body).toEqual({ groups: [] });

    // the newest order is out of scope: the latest is the one before it; a hidden column is absent from the row
    fake.grant('carol', f.orders.id, { actions: ['view'], rowPredicate: { view: { sql: '"r"."id" <> $1', params: [f.orderRows[2]!.id] } }, columns: { ref: 'read', note: 'hidden', vendor: 'read' } });
    const scoped = await related('carol', f.vendors.id, f.vendor.id, q);
    expect(scoped.body.groups[0].latest.row.id).toBe(f.orderRows[1]!.id);
    expect(scoped.body.groups[0].latest.row.values).toMatchObject({ ref: 'o2' });
    expect(scoped.body.groups[0].latest.row.values).not.toHaveProperty('note');
    const all = await related('carol', f.vendors.id, f.vendor.id, `kind=link&key=${f.orders.columns.find((c) => c.key === 'vendor')!.id}&history=all`);
    expect(JSON.stringify(all.body)).not.toContain(f.orderRows[2]!.id);

    fake.grant('carol', f.orders.id, { actions: ['view'], columns: { ref: 'read', note: 'read', vendor: 'hidden' } });
    expect((await related('carol', f.vendors.id, f.vendor.id, q)).body).toEqual({ groups: [] });
  });

  test('a masked column of the related table is rendered masked, exactly as that table\'s own read does, and a masked column of this row has no field history', async () => {
    const f = await fixture();
    fake.grant('carol', f.vendors.id, { actions: ['view'], columns: { name: 'read', secret: 'hidden' }, maskedColumns: { secret: { kind: 'full' } } });
    fake.grant('carol', f.orders.id, { actions: ['view'], columns: { ref: 'read', note: 'hidden', vendor: 'read' }, maskedColumns: { note: { kind: 'full' } } });
    const r = await related('carol', f.vendors.id, f.vendor.id, 'kind=link');
    const row = r.body.groups[0].latest.row as RowDTO;
    expect(row.values.note).toBe('..........'.replaceAll('.', '\u2022'));
    expect(row.masked).toEqual(['note']);
    expect(JSON.stringify(r.body)).not.toContain('n-o3');
    const h = await related('carol', f.vendors.id, f.vendor.id, 'kind=field_history');
    expect(JSON.stringify(h.body)).not.toContain('s1');
  });

  test('the row itself must be viewable: out of scope or no view is 404', async () => {
    const f = await fixture();
    fake.grant('carol', f.vendors.id, { actions: ['view'], rowPredicate: { view: { sql: '"r"."id" <> $1', params: [f.vendor.id] } } });
    expect((await related('carol', f.vendors.id, f.vendor.id, 'kind=link')).status).toBe(404);
    fake.grant('carol', f.vendors.id, { actions: [] });
    expect((await related('carol', f.vendors.id, f.vendor.id, 'kind=link')).status).toBe(404);
  });
});

describe('[rows] related rows: field history', () => {
  test('latest change per column, older ones behind history=all in pages, a hidden column has no group', async () => {
    const f = await fixture();
    let v = f.vendor.version;
    for (const name of ['Acme 2', 'Acme 3']) v = (await as('bob').patch(`/v1/tables/${f.vendors.id}/rows/${f.vendor.id}`).send({ values: { name }, expectedVersion: v })).body.version as number;
    const nameCol = f.vendors.columns.find((c) => c.key === 'name')!.id;

    const all = await related('bob', f.vendors.id, f.vendor.id, 'kind=field_history');
    expect(all.status).toBe(200);
    const g = (all.body.groups as { group: { key: string }; latest: { to: unknown } }[]).find((x) => x.group.key === nameCol)!;
    expect(g.latest).toMatchObject({ type: 'change', from: 'Acme 2', to: 'Acme 3' });

    const p1 = await related('bob', f.vendors.id, f.vendor.id, `kind=field_history&key=${nameCol}&history=all&limit=1`);
    expect(p1.body.groups[0].latest).toMatchObject({ to: 'Acme 3' });
    expect(p1.body.groups[0].history).toHaveLength(1);
    expect(p1.body.groups[0].history[0]).toMatchObject({ from: 'Acme', to: 'Acme 2' });
    const p2 = await related('bob', f.vendors.id, f.vendor.id, `kind=field_history&key=${nameCol}&history=all&limit=1&cursor=${p1.body.groups[0].nextCursor as string}`);
    expect(p2.body.groups[0].latest).toBeNull();
    expect(p2.body.groups[0].history[0]).toMatchObject({ to: 'Acme' }); // the creation (from null)
    expect(p2.body.groups[0].nextCursor).toBeNull();

    fake.grant('carol', f.vendors.id, { actions: ['view'], columns: { name: 'hidden', secret: 'read' } });
    const hidden = await related('carol', f.vendors.id, f.vendor.id, 'kind=field_history');
    expect((hidden.body.groups as { group: { key: string } }[]).map((x) => x.group.key)).not.toContain(nameCol);
    expect(JSON.stringify(hidden.body)).not.toContain('Acme 3');
    expect((await related('carol', f.vendors.id, f.vendor.id, `kind=field_history&key=${nameCol}`)).body).toEqual({ groups: [] });
  });
});

describe('[rows] related rows: link column history titles', () => {
  test('a link column change carries the titles of both targets by the reader\'s access; a target the reader cannot see has null', async () => {
    const f = await fixture();
    await adminSql(`update public.data_tables set title_column_id = $2 where id = $1`, [f.vendors.id, f.vendors.columns.find((c) => c.key === 'name')!.id]);
    const other = (await as('bob').post(`/v1/tables/${f.vendors.id}/rows`).send({ values: { name: 'Zed', secret: 's2' } })).body as RowDTO;
    const order = f.orderRows[0]!;
    await as('bob').patch(`/v1/tables/${f.orders.id}/rows/${order.id}`).send({ values: { vendor: other.id }, expectedVersion: order.version });
    const col = f.orders.columns.find((c) => c.key === 'vendor')!.id;
    const q = `kind=field_history&key=${col}`;

    const bob = await related('bob', f.orders.id, order.id, q);
    expect(bob.body.groups[0].latest).toMatchObject({ type: 'change', from: f.vendor.id, to: other.id, fromTitle: 'Acme', toTitle: 'Zed' });
    const listed = await related('bob', f.orders.id, order.id, 'kind=field_history');
    expect(listed.body.groups.find((g: { group: { key: string } }) => g.group.key === col).latest).toMatchObject({ fromTitle: 'Acme', toTitle: 'Zed' });
    const all = await related('bob', f.orders.id, order.id, `${q}&history=all`);
    expect(all.body.groups[0].history[0]).toMatchObject({ from: null, to: f.vendor.id, fromTitle: null, toTitle: 'Acme' });

    // out of the reader's scope on the target: that title is null, the other still shows
    fake.grant('carol', f.orders.id, { actions: ['view'] });
    fake.grant('carol', f.vendors.id, { actions: ['view'], rowPredicate: { view: { sql: '"r"."id" <> $1', params: [other.id] } } });
    const scoped = await related('carol', f.orders.id, order.id, q);
    expect(scoped.body.groups[0].latest).toMatchObject({ fromTitle: 'Acme', toTitle: null });
    expect(JSON.stringify(scoped.body)).not.toContain('Zed');

    // no view on the target table, or its title column hidden: no title at all
    fake.grant('carol', f.vendors.id, { actions: [] });
    expect((await related('carol', f.orders.id, order.id, q)).body.groups[0].latest).toMatchObject({ fromTitle: null, toTitle: null });
    fake.grant('carol', f.vendors.id, { actions: ['view'], columns: { name: 'hidden', secret: 'read' } });
    const hiddenTitle = await related('carol', f.orders.id, order.id, q);
    expect(hiddenTitle.body.groups[0].latest).toMatchObject({ fromTitle: null, toTitle: null });
    expect(JSON.stringify(hiddenTitle.body)).not.toMatch(/Acme|Zed/);
  });

  test('a text column\'s change has no title fields', async () => {
    const f = await fixture();
    const nameCol = f.vendors.columns.find((c) => c.key === 'name')!.id;
    await as('bob').patch(`/v1/tables/${f.vendors.id}/rows/${f.vendor.id}`).send({ values: { name: 'Acme 2' }, expectedVersion: f.vendor.version });
    const r = await related('bob', f.vendors.id, f.vendor.id, `kind=field_history&key=${nameCol}`);
    expect(r.body.groups[0].latest).not.toHaveProperty('fromTitle');
  });
});

interface DocFx {
  vehicles: { id: string };
  docs: { id: string; columns: { id: string; key: string }[] };
  vehicle: RowDTO;
  /** In creation order: d1 insurance, d2 puc, d3 insurance, d4 insurance, d5 puc, d6 no type. */
  d: RowDTO[];
  typeCol: string;
  linkCol: string;
}
async function docsFixture(): Promise<DocFx> {
  const vehicles = await makeTable(ws, 'bob', 'vehicles_doc', [colReq('text', { key: 'plate' })]);
  const docs = await makeTable(ws, 'bob', 'docs_doc', [colReq('text', { key: 'doc_type' }), colReq('text', { key: 'number' }), colReq('text', { key: 'company' }), colReq('link', { key: 'vehicle', linkTableId: vehicles.id })]);
  const vehicle = (await as('bob').post(`/v1/tables/${vehicles.id}/rows`).send({ values: { plate: 'KA01' } })).body as RowDTO;
  const d: RowDTO[] = [];
  for (const [type, number] of [['insurance', 'i1'], ['puc', 'p1'], ['insurance', 'i2'], ['insurance', 'i3'], ['puc', 'p2'], [null, 'x1']] as const) {
    d.push((await as('bob').post(`/v1/tables/${docs.id}/rows`).send({ values: { doc_type: type, number, company: `co-${number}`, vehicle: vehicle.id } })).body as RowDTO);
  }
  return { vehicles, docs, vehicle, d, typeCol: docs.columns.find((c) => c.key === 'doc_type')!.id, linkCol: docs.columns.find((c) => c.key === 'vehicle')!.id };
}
const numbersOf = (items: { row: RowDTO }[]) => items.map((i) => i.row.values.number);

describe('[rows] related rows: groupBy, order and columns (documents view)', () => {
  test('groupBy: one group per value, the latest of each, groups by value, no-value group last-named empty', async () => {
    const f = await docsFixture();
    const r = await related('bob', f.vehicles.id, f.vehicle.id, `kind=link&key=${f.linkCol}&groupBy=${f.typeCol}`);
    expect(r.status).toBe(200);
    expect(r.body.groups.map((g: { group: { value: string } }) => g.group.value)).toEqual(['', 'insurance', 'puc']);
    expect(r.body.groups.map((g: { latest: { row: RowDTO } }) => g.latest.row.values.number)).toEqual(['x1', 'i3', 'p2']);
    expect(r.body.groups[1].group).toMatchObject({ kind: 'link', key: f.linkCol, value: 'insurance' });
    expect(r.body.groups[1].history).toBeUndefined();
    expect(JSON.stringify(r.body)).not.toMatch(/total|count/i);
  });

  test('groupBy + history=all + groupValue pages one group, newest first; the cursor is bound to its group', async () => {
    const f = await docsFixture();
    const q = `kind=link&key=${f.linkCol}&groupBy=${f.typeCol}&history=all&limit=1`;
    const p1 = await related('bob', f.vehicles.id, f.vehicle.id, `${q}&groupValue=insurance`);
    expect(p1.body.groups).toHaveLength(1);
    expect(p1.body.groups[0].latest.row.values.number).toBe('i3');
    expect(numbersOf(p1.body.groups[0].history)).toEqual(['i2']);
    const p2 = await related('bob', f.vehicles.id, f.vehicle.id, `${q}&groupValue=insurance&cursor=${p1.body.groups[0].nextCursor}`);
    expect(p2.body.groups[0].latest).toBeNull();
    expect(numbersOf(p2.body.groups[0].history)).toEqual(['i1']);
    expect(p2.body.groups[0].nextCursor).toBeNull();
    const other = await related('bob', f.vehicles.id, f.vehicle.id, `${q}&groupValue=puc&cursor=${p1.body.groups[0].nextCursor}`);
    expect(other.body.code).toBe('invalid_cursor');
    const none = await related('bob', f.vehicles.id, f.vehicle.id, `${q}&groupValue=`);
    expect(none.body.groups[0].latest.row.values.number).toBe('x1');
    const nothing = await related('bob', f.vehicles.id, f.vehicle.id, `${q}&groupValue=tax`);
    expect(nothing.body).toEqual({ groups: [] });
  });

  test('order=created_at (then id) decides the newest, not row_no; the default stays row_no', async () => {
    const f = await docsFixture();
    // d1 is the oldest row by row_no but the newest by created_at (a migrated row that kept its date)
    await adminSql(`update ${await relOf(adminSql, f.docs.id)} set created_at = now() + interval '1 day' where id = $1`, [f.d[0]!.id]);
    const key = `kind=link&key=${f.linkCol}&groupBy=${f.typeCol}`;
    const byRowNo = await related('bob', f.vehicles.id, f.vehicle.id, key);
    expect(byRowNo.body.groups[1].latest.row.values.number).toBe('i3');
    const byCreated = await related('bob', f.vehicles.id, f.vehicle.id, `${key}&order=created_at`);
    expect(byCreated.body.groups[1].latest.row.values.number).toBe('i1');
    const hist = await related('bob', f.vehicles.id, f.vehicle.id, `${key}&order=created_at&groupValue=insurance&history=all&limit=1`);
    expect(hist.body.groups[0].latest.row.values.number).toBe('i1');
    expect(numbersOf(hist.body.groups[0].history)).toEqual(['i3']);
    const next = await related('bob', f.vehicles.id, f.vehicle.id, `${key}&order=created_at&groupValue=insurance&history=all&limit=1&cursor=${hist.body.groups[0].nextCursor}`);
    expect(numbersOf(next.body.groups[0].history)).toEqual(['i2']);
    // order also works without groupBy
    const plain = await related('bob', f.vehicles.id, f.vehicle.id, `kind=link&key=${f.linkCol}&order=created_at`);
    expect(plain.body.groups[0].latest.row.values.number).toBe('i1');
  });

  test('columns= keeps only the named columns of each row; a hidden column named is still absent', async () => {
    const f = await docsFixture();
    const number = f.docs.columns.find((c) => c.key === 'number')!.id;
    const company = f.docs.columns.find((c) => c.key === 'company')!.id;
    const r = await related('bob', f.vehicles.id, f.vehicle.id, `kind=link&key=${f.linkCol}&groupBy=${f.typeCol}&columns=${number},${f.typeCol}`);
    expect(Object.keys(r.body.groups[1].latest.row.values).sort()).toEqual(['doc_type', 'number']);
    fake.grant('carol', f.vehicles.id, { actions: ['view'] });
    fake.grant('carol', f.docs.id, { actions: ['view'], columns: { doc_type: 'read', number: 'read', company: 'hidden', vehicle: 'read' } });
    const c = await related('carol', f.vehicles.id, f.vehicle.id, `kind=link&key=${f.linkCol}&columns=${number},${company}`);
    expect(Object.keys(c.body.groups[0].latest.row.values)).toEqual(['number']);
    // an id that is not a column of the related table is ignored, not an error
    const u = await related('bob', f.vehicles.id, f.vehicle.id, `kind=link&key=${f.linkCol}&columns=${number},00000000-0000-4000-8000-000000000000`);
    expect(Object.keys(u.body.groups[0].latest.row.values)).toEqual(['number']);
  });

  test('access: a hidden or masked groupBy column gives no groups; row scope applies inside each group', async () => {
    const f = await docsFixture();
    fake.grant('carol', f.vehicles.id, { actions: ['view'] });
    const q = `kind=link&key=${f.linkCol}&groupBy=${f.typeCol}`;
    fake.grant('carol', f.docs.id, { actions: ['view'], columns: { doc_type: 'hidden', number: 'read', vehicle: 'read' } });
    expect((await related('carol', f.vehicles.id, f.vehicle.id, q)).body).toEqual({ groups: [] });
    fake.grant('carol', f.docs.id, { actions: ['view'], columns: { doc_type: 'read', number: 'read', vehicle: 'read' }, maskedColumns: { doc_type: { kind: 'full' } } });
    expect((await related('carol', f.vehicles.id, f.vehicle.id, q)).body).toEqual({ groups: [] });
    // the newest insurance is out of scope: the latest of the group is the one before it, and the group with nothing visible is absent
    fake.grant('carol', f.docs.id, { actions: ['view'], rowPredicate: { view: { sql: '"r"."id" not in ($1, $2)', params: [f.d[3]!.id, f.d[4]!.id] } }, columns: { doc_type: 'read', number: 'read', vehicle: 'read' } });
    const r = await related('carol', f.vehicles.id, f.vehicle.id, q);
    expect(r.body.groups.map((g: { latest: { row: RowDTO } }) => g.latest.row.values.number)).toEqual(['x1', 'i2', 'p1']);
    fake.grant('carol', f.docs.id, { actions: [] });
    expect((await related('carol', f.vehicles.id, f.vehicle.id, q)).body).toEqual({ groups: [] });
  });

  test('validation: groupBy needs kind=link and a key; a column that cannot group is refused; groupValue/history combos; bad order/columns', async () => {
    const f = await docsFixture();
    const base = `kind=link&key=${f.linkCol}`;
    const file = (await as('bob').post(`/v1/tables/${f.docs.id}/columns`).send(colReq('file', { key: 'scan' }))).body as { id?: string };
    const bad = [
      `kind=link&groupBy=${f.typeCol}`,
      `kind=field_history&key=${f.typeCol}&groupBy=${f.typeCol}`,
      `${base}&groupBy=not-a-column`,
      `${base}&groupBy=00000000-0000-4000-8000-000000000000`,
      `${base}&groupBy=${f.typeCol}&history=all`,
      `${base}&groupValue=insurance`,
      `${base}&groupBy=${f.typeCol}&groupValue=insurance`,
      `${base}&order=name`,
      `kind=step&order=created_at`,
      `${base}&columns=${'a,'.repeat(150)}a`,
      ...(file.id ? [`${base}&groupBy=${file.id}`] : []),
    ];
    for (const q of bad) {
      const r = await related('bob', f.vehicles.id, f.vehicle.id, q);
      expect([q.slice(0, 80), r.status]).toEqual([q.slice(0, 80), 422]);
    }
  });
});

/** A parent with children carrying `n` (number), `at` (datetime), `note` (text) and a file column; children are created in the order given. */
let typedSeq = 0;
async function typedFixture(children: { n?: number | null; at?: string | null; note?: string }[]) {
  const n = ++typedSeq;
  const parents = await makeTable(ws, 'bob', `parents_typed${n}`, [colReq('text', { key: 'name' })]);
  const kids = await makeTable(ws, 'bob', `kids_typed${n}`, [colReq('number', { key: 'n' }), colReq('datetime', { key: 'at' }), colReq('text', { key: 'note' }), colReq('file', { key: 'scan' }), colReq('link', { key: 'parent', linkTableId: parents.id })]);
  const parent = (await as('bob').post(`/v1/tables/${parents.id}/rows`).send({ values: { name: 'P' } })).body as RowDTO;
  const rows: RowDTO[] = [];
  for (const c of children) rows.push((await as('bob').post(`/v1/tables/${kids.id}/rows`).send({ values: { ...c, parent: parent.id } })).body as RowDTO);
  const col = (k: string) => kids.columns.find((x) => x.key === k)!.id;
  return { parents, kids, parent, rows, col, link: col('parent') };
}

describe('[rows] related rows: groupBy follow-ups (typed groups, caps, ties, projection)', () => {
  test('groups sort by the column\'s type (numbers numerically, no-value first) and a datetime group is an ISO UTC value', async () => {
    const f = await typedFixture([{ n: 10 }, { n: 9 }, { n: 100 }, { n: null }, { n: 9 }]);
    const r = await related('bob', f.parents.id, f.parent.id, `kind=link&key=${f.link}&groupBy=${f.col('n')}`);
    expect(r.body.groups.map((g: { group: { value: string } }) => g.group.value)).toEqual(['', '9', '10', '100']);
    const d = await typedFixture([{ at: '2026-03-04T05:06:07.000Z' }]);
    const g = await related('bob', d.parents.id, d.parent.id, `kind=link&key=${d.link}&groupBy=${d.col('at')}`);
    expect(g.body.groups[0].group.value).toBe('2026-03-04T05:06:07.000000Z');
    const page = await related('bob', d.parents.id, d.parent.id, `kind=link&key=${d.link}&groupBy=${d.col('at')}&history=all&groupValue=${encodeURIComponent(g.body.groups[0].group.value)}`);
    expect(page.body.groups[0].latest.row.id).toBe(d.rows[0]!.id);
  });

  test('more than 50 values: 50 groups and truncated=true; a value longer than the paging cap is not listed and also sets truncated', async () => {
    const many = await typedFixture(Array.from({ length: 51 }, (_, i) => ({ n: i })));
    const r = await related('bob', many.parents.id, many.parent.id, `kind=link&key=${many.link}&groupBy=${many.col('n')}`);
    expect(r.body.groups).toHaveLength(50);
    expect(r.body.truncated).toBe(true);
    const few = await typedFixture([{ note: 'a' }, { note: 'b' }]);
    const ok = await related('bob', few.parents.id, few.parent.id, `kind=link&key=${few.link}&groupBy=${few.col('note')}`);
    expect(ok.body.groups).toHaveLength(2);
    expect(ok.body.truncated).toBeUndefined();
    const long = await typedFixture([{ note: 'a' }, { note: 'x'.repeat(1001) }]);
    const l = await related('bob', long.parents.id, long.parent.id, `kind=link&key=${long.link}&groupBy=${long.col('note')}`);
    expect(l.body.groups.map((g: { group: { value: string } }) => g.group.value)).toEqual(['a']);
    expect(l.body.truncated).toBe(true);
  });

  test('records with an equal created_at: id breaks the tie, in both orders, across a page boundary', async () => {
    const f = await typedFixture([{ note: 't' }, { note: 't' }, { note: 't' }]);
    await adminSql(`update ${await relOf(adminSql, f.kids.id)} set created_at = '2026-01-01T00:00:00.123456Z'`);
    const want = [...f.rows].map((r) => r.id).sort().reverse();
    const q = `kind=link&key=${f.link}&order=created_at&history=all&limit=1`;
    const p1 = await related('bob', f.parents.id, f.parent.id, q);
    expect([p1.body.groups[0].latest.row.id, p1.body.groups[0].history[0].row.id]).toEqual([want[0], want[1]]);
    const p2 = await related('bob', f.parents.id, f.parent.id, `${q}&cursor=${p1.body.groups[0].nextCursor}`);
    expect(p2.body.groups[0].history.map((h: { row: RowDTO }) => h.row.id)).toEqual([want[2]]);
    expect(p2.body.groups[0].nextCursor).toBeNull();
  });

  test('a hidden column that cannot group gives [] (same as a hidden groupable one); a masked column named in columns= stays masked; an unseen link column gives no groups', async () => {
    const f = await typedFixture([{ n: 1, note: 'secret' }]);
    fake.grant('carol', f.parents.id, { actions: ['view'] });
    fake.grant('carol', f.kids.id, { actions: ['view'], columns: { n: 'read', at: 'read', note: 'hidden', scan: 'hidden', parent: 'read' }, maskedColumns: { note: { kind: 'full' } } });
    const q = `kind=link&key=${f.link}`;
    expect((await related('carol', f.parents.id, f.parent.id, `${q}&groupBy=${f.col('scan')}`)).body).toEqual({ groups: [] });
    expect((await related('carol', f.parents.id, f.parent.id, `${q}&groupBy=${f.col('note')}`)).body).toEqual({ groups: [] });
    const c = await related('carol', f.parents.id, f.parent.id, `${q}&columns=${f.col('n')},${f.col('note')}`);
    expect(c.body.groups[0].latest.row.masked).toEqual(['note']);
    expect(c.body.groups[0].latest.row.values.note).not.toBe('secret');
    expect(Object.keys(c.body.groups[0].latest.row.values).sort()).toEqual(['n', 'note']);
    fake.grant('carol', f.kids.id, { actions: ['view'], columns: { n: 'read', parent: 'hidden' } });
    expect((await related('carol', f.parents.id, f.parent.id, `${q}&groupBy=${f.col('n')}`)).body).toEqual({ groups: [] });
  });
});

describe('[rows] related rows: request validation', () => {
  test('history=all needs a key, a cursor is bound to its row and group, step has no history, bad limit', async () => {
    const f = await fixture();
    const col = f.orders.columns.find((c) => c.key === 'vendor')!.id;
    for (const q of ['kind=link&history=all', 'kind=link&cursor=x', 'kind=step&history=all', 'kind=link&limit=0', 'kind=link&limit=101', 'kind=nope']) {
      const r = await related('bob', f.vendors.id, f.vendor.id, q);
      expect([q, r.status]).toEqual([q, 422]);
    }
    const p1 = await related('bob', f.vendors.id, f.vendor.id, `kind=link&key=${col}&history=all&limit=1`);
    const cursor = p1.body.groups[0].nextCursor as string;
    const other = await related('bob', f.vendors.id, f.vendor.id, `kind=field_history&key=${f.vendors.columns.find((c) => c.key === 'name')!.id}&history=all&cursor=${cursor}`);
    expect([other.status, other.body.code]).toEqual([400, 'invalid_cursor']);
    expect((await related('bob', f.vendors.id, f.vendor.id, `kind=link&key=${col}&history=all&cursor=garbage`)).body.code).toBe('invalid_cursor');
    expect((await related('bob', f.vendors.id, 'not-a-uuid', 'kind=link')).status).toBe(404);
  });
});
