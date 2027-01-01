// Track H Task 9: the payment read endpoints (requests, events), the payment bindings, and their access rules. Requests are seeded
// straight into the table (the creation paths are covered by payments_razorpay / payments_cashfree).
import { randomUUID } from 'node:crypto';
import { decodeCursor, ErrorEnvelopeSchema, PageSchema, PaymentBindingDtoSchema, PaymentEventDtoSchema, PaymentRequestSchema } from '@wb/types';
import { z } from 'zod';
import { AccessService } from '../../src/modules/access/access.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

const PII = { name: 'Asha Rao', email: 'asha.pii@example.test', contact: '+919000000014' };
const OWN = { '==': [{ var: 'row.created_by' }, { var: 'actor.id' }] };
const FORBIDDEN_KEYS = ['customer', 'secret', 'keySecret', 'webhookSecret', 'secret_id', 'email', 'contact', 'phone', 'vpa', 'notes', 'qrImage', 'qr_image', 'rawPayload', 'raw', 'previous_references', 'previousReferences'];

/** every key and string of a response body, so a leak anywhere in the tree is found */
function walk(v: unknown, out: { keys: string[]; strings: string[] } = { keys: [], strings: [] }): { keys: string[]; strings: string[] } {
  if (typeof v === 'string') out.strings.push(v);
  else if (Array.isArray(v)) for (const x of v) walk(x, out);
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) (out.keys.push(k), walk(x, out));
  return out;
}

describe('[integrations] payment read endpoints and bindings', () => {
  let t: TestApp;
  let ws: string;
  let wsB: string;
  let connectorId: string;
  let otherConnectorId: string;
  let tables: { open: string; scoped: string; hidden: string; bound: string };
  let colIds: Record<string, string>;
  const base = () => `/v1/workspaces/${ws}/payments`;
  const hex32 = () => randomUUID().replace(/-/g, '');

  const install = async (w: string, name: string): Promise<string> => {
    const r = await as(w === wsB ? 'zed' : 'alice').post(`/v1/workspaces/${w}/payments/connectors`).send({ provider: 'razorpay', environment: 'sandbox', name, keyId: `rzp_test_${hex32().slice(0, 14)}`, secret: 'rzp-api-secret-zzz' });
    expect(r.status).toBe(201);
    return r.body.id as string;
  };
  const seedRequest = async (over: { connector?: string; status?: string; tableId?: string | null; rowId?: string | null; w?: string; amount?: number; createdAt?: string } = {}): Promise<string> => {
    const [r] = await adminSql<{ id: string }>(
      `insert into public.payment_requests (workspace_id, connector_id, reference, provider_reference, status, amount_minor, amount_paid_minor, table_id, row_id, customer, qr_url, payment_url, created_at)
       values ($1, $2, $3, $4, $5, $6, 0, $7, $8, $9::jsonb, 'upi://pay?pa=x@y', 'https://rzp.test/i/abc', coalesce($10::timestamptz, now())) returning id`,
      [over.w ?? ws, over.connector ?? connectorId, `ref-${randomUUID()}`, `wb_${hex32()}`, over.status ?? 'created', over.amount ?? 50_000, over.tableId ?? null, over.rowId ?? null, JSON.stringify(PII), over.createdAt ?? null],
    );
    return r.id;
  };
  const seedEvent = async (requestId: string, payload: Record<string, unknown>, outcome = 'applied', w = ws, connector = connectorId): Promise<string> => {
    const [r] = await adminSql<{ id: string }>(
      `insert into public.payment_events (workspace_id, connector_id, event_key, request_id, outcome, payload) values ($1, $2, $3, $4, $5, $6::jsonb) returning id`,
      [w, connector, `evt-${randomUUID()}`, requestId, outcome, JSON.stringify(payload)],
    );
    return r.id;
  };
  const makeRow = async (tableId: string, user: 'alice' | 'bob'): Promise<string> => {
    const r = await as(user).post(`/v1/tables/${tableId}/rows`).send({ values: user === 'bob' ? {} : { name: 'Driver' } });
    expect(r.status).toBeLessThan(300);
    return r.body.id as string;
  };
  const decodeOrNull = async (cursor: string | null): Promise<string | null> => (cursor ? decodeCursor(cursor, { column: 'created_at', dir: 'desc' }).id : null);
  const ids = (b: { items: { id: string }[] }): string[] => b.items.map((i) => i.id);
  const code = (r: { status: number; body: unknown }): [number, string] => [r.status, ErrorEnvelopeSchema.parse(r.body).code];

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member' })).id;
    wsB = (await makeWorkspace('zed')).id;
    connectorId = await install(ws, 'Razorpay A');
    otherConnectorId = await install(ws, 'Razorpay A2');
    const cols = [
      colReq('text', { key: 'name', label: 'name' }),
      colReq('single_select', { key: 'pay_status', label: 'status', options: { choices: ['created', 'paid', 'partially_paid', 'expired', 'cancelled'].map((v) => ({ value: v, label: v })) } }),
      colReq('number', { key: 'paid_amount', label: 'paid' }),
      colReq('datetime', { key: 'paid_on', label: 'paid on' }),
      colReq('url', { key: 'pay_url', label: 'url' }),
    ];
    const open = await makeTable(ws, 'alice', 'pay_open', cols);
    const scoped = await makeTable(ws, 'alice', 'pay_scoped', cols, { memberActions: ['view'] });
    await setGrant(ws, scoped.id, 'member', ['view'], { view: OWN });
    const hidden = await makeTable(ws, 'alice', 'pay_hidden', cols, { memberActions: [] });
    const bound = await makeTable(ws, 'alice', 'pay_bound', [...cols, colReq('long_text', { key: 'notes_col', label: 'notes' }), colReq('number', { key: 'other_num', label: 'o' })]);
    tables = { open: open.id, scoped: scoped.id, hidden: hidden.id, bound: bound.id };
    colIds = Object.fromEntries((bound.columns as { id: string; key: string }[]).map((c) => [c.key, c.id]));
  }, 60_000);

  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('[integrations] requests: list, get and events match the DTOs and carry no payer data, secret or raw payload', async () => {
    const id = await seedRequest({ status: 'paid' });
    await seedEvent(id, { event: 'payment_link.paid', paymentLinkId: 'plink_1', amountPaid: 50_000, utr: 'UTR123' });
    const list = await as('alice').get(`${base()}/requests`);
    expect(list.status).toBe(200);
    const page = PageSchema(PaymentRequestSchema).parse(list.body);
    expect(ids(page)).toContain(id);
    const one = await as('alice').get(`${base()}/requests/${id}`);
    expect(one.status).toBe(200);
    expect(PaymentRequestSchema.parse(one.body)).toMatchObject({ id, connectorId, status: 'paid', amountMinor: 50_000, currency: 'INR', qrUrl: 'upi://pay?pa=x@y', provider: 'razorpay' });
    const ev = await as('alice').get(`${base()}/requests/${id}/events`);
    expect(ev.status).toBe(200);
    const events = z.array(PaymentEventDtoSchema).parse(ev.body);
    expect(events).toHaveLength(1);
    expect(events[0].payload).toMatchObject({ utr: 'UTR123' });
    for (const res of [list, one, ev]) {
      const w = walk(res.body);
      for (const k of FORBIDDEN_KEYS) expect(w.keys).not.toContain(k);
      expect(JSON.stringify(res.body)).not.toContain('asha.pii');
      expect(JSON.stringify(res.body)).not.toContain('9000000014');
      expect(JSON.stringify(res.body)).not.toContain('rzp-api-secret');
    }
  });

  test('[integrations] event payloads are scrubbed again on read (a contact field that slipped into storage is not returned)', async () => {
    const id = await seedRequest();
    await seedEvent(id, { event: 'x', status: 'paid', email: 'leak@example.test', nested: { contact: '+919000000022', vpa: 'a@b', ok: 1 }, notes: { a: 'b' }, card: { last4: '1111' } });
    const ev = await as('alice').get(`${base()}/requests/${id}/events`);
    const s = JSON.stringify(ev.body);
    expect(s).not.toContain('leak@example.test');
    expect(s).not.toContain('+919000000022');
    expect(s).not.toContain('a@b');
    expect(s).not.toContain('1111');
    expect((ev.body as { payload: Record<string, unknown> }[])[0].payload).toMatchObject({ event: 'x', status: 'paid', nested: { ok: 1 } });
  });

  test('[integrations] requests: filters by connector, status and row; bad filters are 422', async () => {
    const row = await makeRow(tables.open, 'alice');
    const a = await seedRequest({ connector: otherConnectorId, status: 'expired', tableId: tables.open, rowId: row });
    const b = await seedRequest({ connector: connectorId, status: 'created', tableId: tables.open, rowId: row });
    const byConn = PageSchema(PaymentRequestSchema).parse((await as('alice').get(`${base()}/requests?connectorId=${otherConnectorId}`)).body);
    expect(ids(byConn)).toContain(a);
    expect(ids(byConn)).not.toContain(b);
    const byStatus = PageSchema(PaymentRequestSchema).parse((await as('alice').get(`${base()}/requests?status=expired&rowId=${row}`)).body);
    expect(ids(byStatus)).toEqual([a]);
    const byRow = PageSchema(PaymentRequestSchema).parse((await as('alice').get(`${base()}/requests?rowId=${row}`)).body);
    expect(ids(byRow).sort()).toEqual([a, b].sort());
    for (const q of ['status=nope', 'connectorId=not-a-uuid', 'rowId=x', 'unknown=1']) {
      const r = await as('alice').get(`${base()}/requests?${q}`);
      expect([q, ...code(r)]).toEqual([q, 422, 'validation_failed']);
    }
  });

  test('[integrations] requests: pagination is newest first, bounded, and a bad cursor or limit is refused', async () => {
    const w = (await makeWorkspace('alice')).id;
    const c = await install(w, 'Pager');
    const made: string[] = [];
    for (let i = 0; i < 7; i++) made.push(await seedRequest({ w, connector: c, createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString() }));
    const url = `/v1/workspaces/${w}/payments/requests`;
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const r = await as('alice').get(`${url}?limit=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      expect(r.status).toBe(200);
      const p = PageSchema(PaymentRequestSchema).parse(r.body);
      expect(p.items.length).toBeLessThanOrEqual(3);
      seen.push(...ids(p));
      cursor = p.nextCursor;
      pages++;
    } while (cursor && pages < 10);
    expect(pages).toBe(3);
    expect(seen).toEqual([...made].reverse());
    expect(new Set(seen).size).toBe(7);
    for (const q of ['limit=0', 'limit=201', 'limit=abc', 'limit=-1']) expect([q, (await as('alice').get(`${url}?${q}`)).status]).toEqual([q, 422]);
    expect(code(await as('alice').get(`${url}?cursor=garbage`))).toEqual([400, 'invalid_cursor']);
    const big = await as('alice').get(`${url}?limit=200`);
    expect(big.status).toBe(200);
    expect((await as('alice').get(url)).body.items.length).toBeLessThanOrEqual(50);
  });

  test('[integrations] requests: a member reads unlinked requests; a non-member and a foreign request id get 404', async () => {
    const id = await seedRequest();
    expect((await as('bob').get(`${base()}/requests/${id}`)).status).toBe(200);
    expect(ids((await as('bob').get(`${base()}/requests`)).body)).toContain(id);
    for (const path of [`${base()}/requests/${id}`, `${base()}/requests/${id}/events`, `${base()}/requests`]) {
      expect((await as('zed').get(path)).status).toBe(404);
    }
    // zed's own workspace: another workspace's id answers 404 and the list does not contain it
    expect(code(await as('zed').get(`/v1/workspaces/${wsB}/payments/requests/${id}`))).toEqual([404, 'not_found']);
    expect(code(await as('zed').get(`/v1/workspaces/${wsB}/payments/requests/${id}/events`))).toEqual([404, 'not_found']);
    expect(ids((await as('zed').get(`/v1/workspaces/${wsB}/payments/requests`)).body)).not.toContain(id);
    expect(code(await as('alice').get(`${base()}/requests/not-a-uuid`))).toEqual([404, 'not_found']);
    expect(code(await as('alice').get(`${base()}/requests/${randomUUID()}/events`))).toEqual([404, 'not_found']);
  });

  test('[integrations] requests follow the table and row access of the caller; revoking or archiving hides them', async () => {
    const aliceRow = await makeRow(tables.scoped, 'alice');
    await setGrant(ws, tables.scoped, 'member', ['view', 'create'], { view: OWN });
    const bobRow = await makeRow(tables.scoped, 'bob');
    await setGrant(ws, tables.scoped, 'member', ['view'], { view: OWN });
    const hiddenRow = await makeRow(tables.hidden, 'alice');
    const rA = await seedRequest({ tableId: tables.scoped, rowId: aliceRow });
    const rB = await seedRequest({ tableId: tables.scoped, rowId: bobRow });
    const rH = await seedRequest({ tableId: tables.hidden, rowId: hiddenRow });
    await seedEvent(rA, { status: 'paid' });
    // bob: only the row he created (scope), nothing of the hidden table; alice (owner): everything
    const bobList = ids((await as('bob').get(`${base()}/requests?limit=200`)).body);
    expect(bobList).toContain(rB);
    expect(bobList).not.toContain(rA);
    expect(bobList).not.toContain(rH);
    expect(ids((await as('alice').get(`${base()}/requests?limit=200`)).body)).toEqual(expect.arrayContaining([rA, rB, rH]));
    for (const id of [rA, rH]) {
      expect(code(await as('bob').get(`${base()}/requests/${id}`))).toEqual([404, 'not_found']);
      expect(code(await as('bob').get(`${base()}/requests/${id}/events`))).toEqual([404, 'not_found']);
    }
    expect((await as('bob').get(`${base()}/requests/${rB}`)).status).toBe(200);
    // filtering by the hidden row does not reveal it either
    expect(ids((await as('bob').get(`${base()}/requests?rowId=${hiddenRow}`)).body)).toEqual([]);
    // revoke: bob loses the scoped table entirely
    await setGrant(ws, tables.scoped, 'member', []);
    expect((await as('bob').get(`${base()}/requests/${rB}`)).status).toBe(404);
    expect(ids((await as('bob').get(`${base()}/requests?limit=200`)).body)).not.toContain(rB);
    await setGrant(ws, tables.scoped, 'member', ['view'], { view: OWN });
    expect((await as('bob').get(`${base()}/requests/${rB}`)).status).toBe(200);
    // archive: nobody sees the table's requests until it is restored
    expect((await as('alice').post(`/v1/tables/${tables.scoped}/archive`)).status).toBeLessThan(300);
    for (const u of ['alice', 'bob'] as const) {
      expect([u, (await as(u).get(`${base()}/requests/${rB}`)).status]).toEqual([u, 404]);
      expect(ids((await as(u).get(`${base()}/requests?limit=200`)).body)).not.toContain(rB);
    }
    await adminSql(`update public.data_tables set archived_at = null where id = $1`, [tables.scoped]);
    expect((await as('alice').get(`${base()}/requests/${rB}`)).status).toBe(200);
  });

  test('[integrations] a page of many requests resolves access once per table, not once per request', async () => {
    const w = (await makeWorkspace('alice', { bob: 'member' })).id;
    const c = await install(w, 'Many');
    const cols = [colReq('text', { key: 'name', label: 'name' })];
    const tabs = [await makeTable(w, 'alice', 'n1', cols), await makeTable(w, 'alice', 'n2', cols)];
    for (const tab of tabs) {
      const row = (await as('alice').post(`/v1/tables/${tab.id}/rows`).send({ values: { name: 'x' } })).body.id as string;
      for (let i = 0; i < 12; i++) await seedRequest({ w, connector: c, tableId: tab.id, rowId: row });
    }
    const access = t.app.get(AccessService);
    const spy = jest.spyOn(access, 'effectiveAccessIn');
    try {
      const r = await as('bob').get(`/v1/workspaces/${w}/payments/requests?limit=200`);
      expect(r.status).toBe(200);
      expect(r.body.items).toHaveLength(24);
      expect(spy.mock.calls.length).toBeLessThanOrEqual(2);
    } finally {
      spy.mockRestore();
    }
  });

  test('[integrations] events: ordered, capped, and only for a visible request of this workspace', async () => {
    const id = await seedRequest();
    const first = await seedEvent(id, { status: 'created' }, 'recorded');
    const second = await seedEvent(id, { status: 'paid' }, 'applied');
    const ev = await as('bob').get(`${base()}/requests/${id}/events`);
    expect(ev.status).toBe(200);
    expect(z.array(PaymentEventDtoSchema).parse(ev.body).map((e) => e.id)).toEqual([first, second]);
  });

  test('[integrations] events: past the cap the newest 200 are kept (oldest first), never the oldest', async () => {
    const id = await seedRequest();
    await adminSql(
      `insert into public.payment_events (workspace_id, connector_id, event_key, request_id, outcome, payload, received_at)
       select $1, $2, 'cap-' || $3 || '-' || i, $3::uuid, 'applied', jsonb_build_object('n', i), '2026-01-01T00:00:00Z'::timestamptz + (i || ' seconds')::interval from generate_series(1, 230) i`,
      [ws, connectorId, id],
    );
    const ev = await as('alice').get(`${base()}/requests/${id}/events`);
    const events = z.array(PaymentEventDtoSchema).parse(ev.body);
    expect(events).toHaveLength(200);
    expect(events.map((e) => (e.payload as { n: number }).n)).toEqual(Array.from({ length: 200 }, (_, i) => i + 31));
  });

  test('[integrations] requests: a short page stopped by the scan cap never hands out a cursor on a request the caller cannot see', async () => {
    const w = (await makeWorkspace('alice', { bob: 'member' })).id;
    const c = await install(w, 'ScanCap');
    const hiddenTab = await makeTable(w, 'alice', 'cap_hidden', [colReq('text', { key: 'name', label: 'name' })], { memberActions: [] });
    const url = `/v1/workspaces/${w}/payments/requests`;
    const flood = (from: string) =>
      adminSql(
        `insert into public.payment_requests (workspace_id, connector_id, reference, provider_reference, amount_minor, table_id, created_at)
         select $1, $2, 'flood-' || i, 'wb_' || md5(i::text || $3), 100, $4, $5::timestamptz + (i || ' seconds')::interval from generate_series(1, 400) i`,
        [w, c, from, hiddenTab.id, from],
      );
    // 400 hidden requests, all NEWER than the one visible (unlinked) request: nothing visible in the scanned window
    await seedRequest({ w, connector: c, createdAt: '2025-01-01T00:00:00Z' });
    await flood('2026-01-01T00:00:00Z');
    const hiddenIds = new Set((await adminSql<{ id: string }>(`select id from public.payment_requests where workspace_id = $1 and table_id = $2`, [w, hiddenTab.id])).map((r) => r.id));
    expect(hiddenIds.size).toBe(400);
    const empty = await as('bob').get(`${url}?limit=1`);
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual({ items: [], nextCursor: null });
    expect(await decodeOrNull(empty.body.nextCursor)).toBeNull();
    // a visible request NEWER than the hidden flood is found; the cursor after it names that request, never a hidden one
    const visibleNew = await seedRequest({ w, connector: c, createdAt: '2027-01-01T00:00:00Z' });
    const page = await as('bob').get(`${url}?limit=5`);
    expect(page.status).toBe(200);
    expect(ids(page.body)).toEqual([visibleNew]);
    const cur = await decodeOrNull(page.body.nextCursor);
    expect(cur).toBe(visibleNew);
    expect(hiddenIds.has(cur as string)).toBe(false);
    // following that cursor: still nothing visible within the cap, so an empty last page with no cursor
    const next = await as('bob').get(`${url}?limit=5&cursor=${encodeURIComponent(page.body.nextCursor)}`);
    expect(next.body).toEqual({ items: [], nextCursor: null });
  });

  // ---- bindings ----------------------------------------------------------------------------------------------------------
  const bindUrl = (tableId: string, connector = connectorId) => `${base()}/connectors/${connector}/bindings/${tableId}`;
  const goodMap = () => ({ status: colIds.pay_status, amountPaid: colIds.paid_amount, paidAt: colIds.paid_on, paymentUrl: colIds.pay_url });

  test('[integrations] binding: PUT stores the mapping, GET lists it, a second PUT replaces it', async () => {
    const put = await as('alice').put(bindUrl(tables.bound)).send({ columnMap: goodMap(), statusMap: { paid: 'paid', expired: 'expired' } });
    expect(put.status).toBe(200);
    expect(PaymentBindingDtoSchema.parse(put.body)).toEqual({ connectorId, tableId: tables.bound, columnMap: goodMap(), statusMap: { paid: 'paid', expired: 'expired' } });
    const list = await as('bob').get(`${base()}/connectors/${connectorId}/bindings`);
    expect(list.status).toBe(200);
    const parsed = z.array(PaymentBindingDtoSchema).parse(list.body);
    expect(parsed.map((b) => b.tableId)).toEqual([tables.bound]);
    const again = await as('alice').put(bindUrl(tables.bound)).send({ columnMap: { paymentUrl: colIds.pay_url }, statusMap: {} });
    expect(PaymentBindingDtoSchema.parse(again.body).columnMap).toEqual({ paymentUrl: colIds.pay_url });
    expect(await adminSql(`select 1 from public.payment_bindings where connector_id = $1 and table_id = $2`, [connectorId, tables.bound])).toHaveLength(1);
    expect((await adminSql<{ action: string }>(`select action from public.audit_log where workspace_id = $1 and action = 'payment_binding.set'`, [ws])).length).toBeGreaterThan(0);
    // other connector sees none
    expect((await as('alice').get(`${base()}/connectors/${otherConnectorId}/bindings`)).body).toEqual([]);
  });

  test('[integrations] binding validates columns: unknown, foreign, deleted-type, workflow-owned status, wrong type, bad statusMap', async () => {
    const put = (body: unknown) => as('alice').put(bindUrl(tables.bound)).send(body as object);
    expect(code(await put({ columnMap: { status: randomUUID() }, statusMap: {} }))).toEqual([422, 'unknown_column']);
    // a column of another table is unknown here
    const otherCols = (await as('alice').get(`/v1/tables/${tables.open}`)).body.columns as { id: string; key: string }[];
    expect(code(await put({ columnMap: { status: otherCols.find((c) => c.key === 'pay_status')!.id }, statusMap: {} }))).toEqual([422, 'unknown_column']);
    // wrong types
    expect(code(await put({ columnMap: { amountPaid: colIds.name }, statusMap: {} }))).toEqual([422, 'type_mismatch']);
    expect(code(await put({ columnMap: { paidAt: colIds.paid_amount }, statusMap: {} }))).toEqual([422, 'type_mismatch']);
    expect(code(await put({ columnMap: { paymentUrl: colIds.paid_amount }, statusMap: {} }))).toEqual([422, 'type_mismatch']);
    // statusMap: a value that is not an option of the status column; a key that is not a payment status; no status column at all
    expect(code(await put({ columnMap: { status: colIds.pay_status }, statusMap: { paid: 'not-an-option' } }))).toEqual([422, 'validation_failed']);
    expect(code(await put({ columnMap: { status: colIds.pay_status }, statusMap: { bogus: 'paid' } }))).toEqual([422, 'validation_failed']);
    expect(code(await put({ columnMap: { paidAt: colIds.paid_on }, statusMap: { paid: 'paid' } }))).toEqual([422, 'validation_failed']);
    // the same column twice
    expect(code(await put({ columnMap: { amountPaid: colIds.paid_amount, paymentUrl: colIds.paid_amount }, statusMap: {} })).at(0)).toBe(422);
    // a text status column accepts any statusMap text
    expect((await put({ columnMap: { status: colIds.name }, statusMap: { paid: 'Paid!' } })).status).toBe(200);
    // body shape
    expect((await put({ columnMap: { nope: colIds.name }, statusMap: {} })).status).toBe(422);
    expect((await put({ columnMap: 'x' })).status).toBe(422);
    // nothing was stored by the refusals except the last good PUT
    expect((await as('alice').get(`${base()}/connectors/${connectorId}/bindings`)).body.find((b: { tableId: string }) => b.tableId === tables.bound).columnMap).toEqual({ status: colIds.name });
  });

  test('[integrations] binding: a workflow-owned status column is 422 status_column', async () => {
    const wf = await as('alice').post(`/v1/tables/${tables.bound}/workflows`).send({ workflowKey: 'pay_wf', workflowName: 'pay wf', statusColumn: { key: 'wf_state', label: 'wf state' }, startPolicy: 'manual', restartPolicy: 'never' });
    expect(wf.status).toBe(201);
    const fresh = (await as('alice').get(`/v1/tables/${tables.bound}`)).body.columns as { id: string; key: string }[];
    const wfCol = fresh.find((c) => c.key === 'wf_state')!.id;
    const r = await as('alice').put(bindUrl(tables.bound)).send({ columnMap: { status: wfCol }, statusMap: {} });
    expect(code(r)).toEqual([422, 'status_column']);
  });

  test('[integrations] binding: needs manage_integrations to write, member to read; the table must be editable by the caller', async () => {
    const body = { columnMap: goodMap(), statusMap: {} };
    expect(code(await as('bob').put(bindUrl(tables.bound)).send(body))).toEqual([403, 'missing_permission']);
    expect((await as('bob').get(`${base()}/connectors/${connectorId}/bindings`)).status).toBe(200);
    // not found: unknown connector, unknown table, malformed ids, a table of another workspace
    expect(code(await as('alice').put(bindUrl(tables.bound, randomUUID())).send(body))).toEqual([404, 'not_found']);
    expect(code(await as('alice').put(bindUrl(randomUUID())).send(body))).toEqual([404, 'not_found']);
    expect(code(await as('alice').put(bindUrl('nope')).send(body))).toEqual([404, 'not_found']);
    expect(code(await as('alice').get(`${base()}/connectors/${randomUUID()}/bindings`))).toEqual([404, 'not_found']);
    const [bTable] = await adminSql<{ id: string }>(`select id from public.data_tables where workspace_id = $1 limit 1`, [wsB]).catch(() => [] as { id: string }[]);
    if (bTable) expect(code(await as('alice').put(bindUrl(bTable.id)).send(body))).toEqual([404, 'not_found']);
    // a table the manager cannot edit is not found (existence is not revealed)
    const roAlice = await makeTable(ws, 'alice', 'pay_ro', [colReq('single_select', { key: 'pay_status', label: 's' })]);
    await adminSql(`update public.workspace_members set role = 'admin' where workspace_id = $1 and user_id = $2`, [ws, SEED.users.carol]);
    await setGrant(ws, roAlice.id, 'admin', ['view']);
    const cols = (roAlice.columns as { id: string; key: string }[]);
    expect(code(await as('carol').put(bindUrl(roAlice.id)).send({ columnMap: { status: cols.find((c) => c.key === 'pay_status')!.id }, statusMap: {} }))).toEqual([404, 'not_found']);
    await adminSql(`update public.workspace_members set role = 'member' where workspace_id = $1 and user_id = $2`, [ws, SEED.users.carol]);
  });

  test('[integrations] bindings list shows only tables the caller can see, and none of an archived table', async () => {
    const tab = await makeTable(ws, 'alice', 'pay_bl', [colReq('text', { key: 'name', label: 'n' })], { memberActions: [] });
    expect((await as('alice').put(bindUrl(tab.id)).send({ columnMap: {}, statusMap: {} })).status).toBe(200);
    const seenBy = async (u: 'alice' | 'bob'): Promise<string[]> => (await as(u).get(`${base()}/connectors/${connectorId}/bindings`)).body.map((b: { tableId: string }) => b.tableId);
    expect(await seenBy('alice')).toContain(tab.id);
    expect(await seenBy('bob')).not.toContain(tab.id);
    await as('alice').post(`/v1/tables/${tab.id}/archive`);
    expect(await seenBy('alice')).not.toContain(tab.id);
  });

  test('[integrations] binding: every bound column needs edit access of the caller (write-back runs as the system actor)', async () => {
    const tab = await makeTable(ws, 'alice', 'pay_colacc', [
      colReq('single_select', { key: 'pay_status', label: 's', options: { choices: ['paid', 'partially_paid', 'expired', 'cancelled'].map((v) => ({ value: v, label: v })) } }),
      colReq('number', { key: 'paid_amount', label: 'p' }),
      colReq('datetime', { key: 'paid_on', label: 'd' }),
      colReq('url', { key: 'pay_url', label: 'u' }),
    ]);
    const c = Object.fromEntries((tab.columns as { id: string; key: string }[]).map((x) => [x.key, x.id]));
    await adminSql(`update public.workspace_members set role = 'admin' where workspace_id = $1 and user_id = $2`, [ws, SEED.users.carol]);
    try {
      await setGrant(ws, tab.id, 'admin', ['view', 'edit']);
      await setColumnLevel(ws, tab.id, 'paid_amount', 'admin', 'read');
      await setColumnLevel(ws, tab.id, 'pay_url', 'admin', 'hidden');
      const put = (body: object) => as('carol').put(bindUrl(tab.id)).send(body);
      expect(code(await put({ columnMap: { amountPaid: c.paid_amount }, statusMap: {} }))).toEqual([403, 'column_read_only']);
      expect(code(await put({ columnMap: { paymentUrl: c.pay_url }, statusMap: {} }))).toEqual([403, 'column_hidden']);
      expect(await adminSql(`select 1 from public.payment_bindings where table_id = $1`, [tab.id])).toHaveLength(0);
      // editable columns bind; the owner (full access) binds all of them
      expect((await put({ columnMap: { status: c.pay_status, paidAt: c.paid_on }, statusMap: {} })).status).toBe(200);
      expect((await as('alice').put(bindUrl(tab.id)).send({ columnMap: { amountPaid: c.paid_amount, paymentUrl: c.pay_url }, statusMap: {} })).status).toBe(200);
      // the list masks the columns the reader cannot see (ids only, as for the owner); read-only ones stay visible
      await adminSql(`update public.payment_bindings set column_map = $1::jsonb, status_map = '{"paid":"paid"}'::jsonb where table_id = $2`, [JSON.stringify({ status: c.pay_status, amountPaid: c.paid_amount, paymentUrl: c.pay_url }), tab.id]);
      const mine = (u: 'alice' | 'carol') => as(u).get(`${base()}/connectors/${connectorId}/bindings`).then((r) => r.body.find((b: { tableId: string }) => b.tableId === tab.id));
      expect((await mine('alice')).columnMap).toEqual({ status: c.pay_status, amountPaid: c.paid_amount, paymentUrl: c.pay_url });
      expect((await mine('carol')).columnMap).toEqual({ status: c.pay_status, amountPaid: c.paid_amount });
      // a hidden status column takes its statusMap with it
      await setColumnLevel(ws, tab.id, 'pay_status', 'admin', 'hidden');
      expect(await mine('carol')).toMatchObject({ columnMap: { amountPaid: c.paid_amount }, statusMap: {} });
      expect((await mine('alice')).statusMap).toEqual({ paid: 'paid' });
    } finally {
      await adminSql(`update public.workspace_members set role = 'member' where workspace_id = $1 and user_id = $2`, [ws, SEED.users.carol]);
    }
  });

  test('[integrations] binding: a single_select status column must take every row-changing status (mapped or already an option)', async () => {
    const tab = await makeTable(ws, 'alice', 'pay_stmap', [
      colReq('single_select', { key: 'st', label: 's', options: { choices: ['Open', 'Paid', 'Part', 'Gone', 'cancelled', 'expired'].map((v) => ({ value: v, label: v })) } }),
      colReq('single_select', { key: 'st_full', label: 'f', options: { choices: ['paid', 'partially_paid', 'expired', 'cancelled'].map((v) => ({ value: v, label: v })) } }),
    ]);
    const c = Object.fromEntries((tab.columns as { id: string; key: string }[]).map((x) => [x.key, x.id]));
    const put = (columnMap: object, statusMap: object) => as('alice').put(bindUrl(tab.id)).send({ columnMap, statusMap });
    // paid and partially_paid are neither mapped nor options
    expect(code(await put({ status: c.st }, {}))).toEqual([422, 'validation_failed']);
    expect(code(await put({ status: c.st }, { paid: 'Paid' }))).toEqual([422, 'validation_failed']);
    expect((await put({ status: c.st }, { paid: 'Paid', partially_paid: 'Part', expired: 'Gone' })).status).toBe(200);
    expect((await put({ status: c.st }, { paid: 'Paid', partially_paid: 'Part' })).status).toBe(200); // expired, cancelled are options already
    expect((await put({ status: c.st_full }, {})).status).toBe(200);
    // a binding without a status column needs none of this
    expect((await put({}, {})).status).toBe(200);
  });

  test('[integrations] a member of two workspaces cannot reach the other workspace through the path of this one', async () => {
    // alice owns ws and is an admin of wsAB (zed's); she names ws's connector, table and request under wsAB's path
    const wsAB = (await makeWorkspace('zed', { alice: 'admin' })).id;
    const reqId = await seedRequest({ tableId: tables.open, rowId: await makeRow(tables.open, 'alice') });
    await seedEvent(reqId, { status: 'paid' });
    const p = `/v1/workspaces/${wsAB}/payments`;
    expect(code(await as('alice').get(`${p}/requests/${reqId}`))).toEqual([404, 'not_found']);
    expect(code(await as('alice').get(`${p}/requests/${reqId}/events`))).toEqual([404, 'not_found']);
    expect(ids((await as('alice').get(`${p}/requests?limit=200`)).body)).toEqual([]);
    expect(ids((await as('alice').get(`${p}/requests?connectorId=${connectorId}&tableId=${tables.open}`)).body)).toEqual([]);
    expect(code(await as('alice').get(`${p}/connectors/${connectorId}/bindings`))).toEqual([404, 'not_found']);
    expect(code(await as('alice').put(`${p}/connectors/${connectorId}/bindings/${tables.open}`).send({ columnMap: {}, statusMap: {} }))).toEqual([404, 'not_found']);
    // wsAB's own connector with ws's table: still not found, and nothing stored
    const own = await as('zed').post(`${p}/connectors`).send({ provider: 'razorpay', environment: 'sandbox', name: 'AB own', keyId: `rzp_test_${hex32().slice(0, 14)}`, secret: 'rzp-api-secret-zzz' });
    expect(own.status).toBe(201);
    expect(code(await as('alice').put(`${p}/connectors/${own.body.id}/bindings/${tables.open}`).send({ columnMap: {}, statusMap: {} }))).toEqual([404, 'not_found']);
    expect(await adminSql(`select 1 from public.payment_bindings where connector_id = $1`, [own.body.id])).toHaveLength(0);
    // the same ids under her own workspace path work
    expect((await as('alice').get(`${base()}/requests/${reqId}`)).status).toBe(200);
  });

  test('[integrations] no response carries payer data even when a binding and an event with PII are seeded here (self-contained walk)', async () => {
    const req = await seedRequest({ status: 'paid' });
    await seedEvent(req, { status: 'paid', email: 'sentinel-payer@example.test', contact: '+919000000077', nested: { vpa: 'sentinel@upi', notes: { a: 'SENTINEL-NOTE' } }, qrImage: 'QR-SENTINEL', amount: 1 });
    const tab = await makeTable(ws, 'alice', 'pay_walk', [colReq('number', { key: 'paid_amount', label: 'p' })]);
    const col = (tab.columns as { id: string; key: string }[]).find((x) => x.key === 'paid_amount')!.id;
    expect((await as('alice').put(bindUrl(tab.id)).send({ columnMap: { amountPaid: col }, statusMap: {} })).status).toBe(200);
    for (const u of ['alice', 'bob'] as const) {
      for (const path of [`${base()}/requests?limit=200`, `${base()}/requests/${req}`, `${base()}/requests/${req}/events`, `${base()}/connectors/${connectorId}/bindings`]) {
        const r = await as(u).get(path);
        expect([u, path, r.status]).toEqual([u, path, 200]);
        const w = walk(r.body);
        for (const k of FORBIDDEN_KEYS) expect([u, path, k, w.keys.includes(k)]).toEqual([u, path, k, false]);
        for (const x of ['sentinel-payer', '9000000077', 'sentinel@upi', 'SENTINEL-NOTE', 'QR-SENTINEL', 'asha.pii', 'rzp-api-secret']) expect([u, path, x, JSON.stringify(r.body).includes(x)]).toEqual([u, path, x, false]);
      }
    }
    expect(((await as('alice').get(`${base()}/requests/${req}/events`)).body as { payload: Record<string, unknown> }[])[0].payload).toEqual({ status: 'paid', amount: 1, nested: {} });
  });

  test('[integrations] purging a table that payment requests still point at is not a server error', async () => {
    const tab = await makeTable(ws, 'alice', 'pay_purge', [colReq('text', { key: 'name', label: 'n' })]);
    const row = await makeRow(tab.id, 'alice');
    const reqId = await seedRequest({ tableId: tab.id, rowId: row });
    expect((await as('alice').post(`/v1/tables/${tab.id}/archive`)).status).toBeLessThan(300);
    const r = await as('alice').post(`/v1/tables/${tab.id}/purge`);
    expect([r.status, r.body.code]).toEqual([204, undefined]);
    const [after] = await adminSql<{ table_id: string | null; row_id: string | null }>(`select table_id, row_id from public.payment_requests where id = $1`, [reqId]);
    expect(after).toEqual({ table_id: null, row_id: null });
  });

  test('[integrations] RLS: the five payment tables are closed to anon and authenticated, and a user of another workspace sees nothing through the API', async () => {
    const rows = await adminSql<{ relname: string; anon: boolean; auth: boolean }>(
      `select c.relname, has_table_privilege('anon', c.oid, 'select') anon, has_table_privilege('authenticated', c.oid, 'select') auth
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relname in ('payment_connectors','payment_terminals','payment_requests','payment_events','payment_bindings')`,
    );
    expect(rows).toHaveLength(5);
    for (const r of rows) expect([r.relname, r.anon, r.auth]).toEqual([r.relname, false, false]);
    const rls = await adminSql<{ relname: string; relrowsecurity: boolean }>(`select relname, relrowsecurity from pg_class where relname in ('payment_connectors','payment_terminals','payment_requests','payment_events','payment_bindings') and relnamespace = 'public'::regnamespace`);
    for (const r of rls) expect([r.relname, r.relrowsecurity]).toEqual([r.relname, true]);
  });
});
