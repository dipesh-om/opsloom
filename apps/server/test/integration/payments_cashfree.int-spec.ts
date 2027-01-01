// Track H Task 6: Cashfree terminal import, the terminal REST endpoints and the terminal QR operations, against
// scripts/mocks/routes/cashfree.mjs. Provider shapes marked UNVERIFIED in the source (A4-A8, A16, A17) are exercised
// against the mock's reading of the documented scheme only; sandbox credentials are needed to confirm them.
import { randomUUID } from 'node:crypto';
import type { ExecuteResult } from '@wb/types';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { IntegrationsService } from '../../src/modules/integrations/integrations.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, grantPermissionRole, makeTable, setGrant, setRoleKeys, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';
import { type Mocks, startMocks } from '../support/mocks';

const SECRET = 'cf_sec_Zx9+q/w e!SENTINEL';
const svcActor: Actor = { kind: 'workflow', userId: null, roles: [], attributes: {} };
const svcCtx = (ws: string): TenantContext => ({ workspaceId: ws, actor: svcActor, requestId: `req-${randomUUID().slice(0, 8)}` });
const SBX = '/cashfree-sandbox/pg';
const LIVE = '/cashfree/pg';

interface Recorded {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
}
type Term = { id: string; connectorId: string; cfTerminalId: string; terminalRef: string; status: string | null; type: string | null; tableId: string | null; rowId: string | null };

describe('[integrations] cashfree terminals and terminal QR', () => {
  let t: TestApp;
  let mocks: Mocks;
  let ws: string;
  let otherWs: string;
  let key: string;
  let connectorId: string;
  let keyId: string;
  let svc: IntegrationsService;
  let db: DbService;
  const E = '/v1/integrations/execute';
  const T = (w = ws) => `/v1/workspaces/${w}/payments/terminals`;
  const uid = () => randomUUID().replace(/-/g, '').slice(0, 10);
  const admin = (path: string, body?: unknown, method = 'POST') =>
    fetch(`${mocks.url}${path}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const seed = async (over: Record<string, unknown> = {}, client = keyId) => {
    const cf = `cf${uid()}`;
    const r = await admin('/__mock/cashfree/terminals', { cf_terminal_id: cf, client_id: client, ...over });
    expect(r.status).toBe(201);
    return cf;
  };
  const activate = (cf: string) => admin(`/__mock/cashfree/activate/${cf}`);
  const imp = (cf: string, over: Record<string, unknown> = {}, user: 'alice' | 'bob' = 'alice', w = ws) =>
    as(user).post(`${T(w)}/import`).send({ connectorId, cfTerminalId: cf, ...over });
  const importOk = async (cf: string) => {
    const r = await imp(cf);
    expect(r.status).toBe(201);
    return r.body as Term;
  };
  const activeTerminal = async () => {
    const cf = await seed({ terminal_status: 'ACTIVE' });
    return importOk(cf);
  };
  const state = async () => (await (await fetch(`${mocks.url}/__mock/cashfree/state`)).json()) as { terminals: unknown[]; orders: { order_id: string; order_amount: number; order_status: string; cf_order_id: string }[] };
  const calls = async (path: string, method?: string) => ((await mocks.requests(path)) as Recorded[]).filter((r) => method === undefined || r.method === method);
  const all = async () => (await mocks.requests()) as Recorded[];
  const run = (op: string, inputs: Record<string, unknown>, over: Record<string, unknown> = {}, user: 'alice' | 'bob' = 'alice', k = key, w = ws) =>
    as(user).post(E).send({ workspace_id: w, operation: `${k}.${op}`, inputs, ...over });
  const qrIn = (terminalId: string, over: Record<string, unknown> = {}) => ({
    reference: `ref-${randomUUID()}`,
    terminalId,
    amountMinor: 12_345,
    customer: { id: 'cust_1', phone: '9000000019', name: 'Asha Rao', email: 'asha@example.test' },
    note: 'Trip fare 42',
    ...over,
  });
  const outOf = (r: ExecuteResult) => r.output as { requestId: string; status: string; qrUrl: string | null; paymentUrl: string | null; expiresAt: string | null };
  const qr = async (terminalId: string, over: Record<string, unknown> = {}) => {
    const input = qrIn(terminalId, over);
    const r = await run('create_terminal_qr', input);
    return { r, input, body: r.body as ExecuteResult };
  };
  const requestRow = async (id: string) =>
    (await adminSql<{ status: string; qr_url: string | null; payment_url: string | null; provider_id: string | null; provider_reference: string; amount_minor: string; terminal_id: string | null; request_body: unknown }>(
      `select * from public.payment_requests where id = $1`,
      [id],
    ))[0];
  const requestCount = async () => (await adminSql<{ n: number }>(`select count(*)::int n from public.payment_requests where workspace_id = $1`, [ws]))[0].n;
  const install = async (w: string, kid: string, environment: 'sandbox' | 'live' = 'sandbox') => {
    const r = await as('alice').post(`/v1/workspaces/${w}/payments/connectors`).send({ provider: 'cashfree', environment, name: `CF ${kid}`, keyId: kid, secret: SECRET });
    expect(r.status).toBe(201);
    const [c] = await adminSql<{ key: string }>(`select key from public.connectors where id = $1`, [r.body.id]);
    return { id: r.body.id as string, key: c.key };
  };
  const postAction = async (op: string, inputs: Record<string, unknown>, idem = randomUUID()) => {
    const ctx = svcCtx(ws);
    const call = { operation: `${key}.${op}`, inputs, context: 'post_action' as const, idempotencyKey: idem };
    const prepared = await db.withWorker(ws, ctx.requestId, (tx) => svc.prepareCall(tx, ctx, call));
    const outcome = await svc.performCall(prepared, {});
    return db.withWorker(ws, ctx.requestId, (tx) => svc.finishCall(tx, ctx, prepared, outcome));
  };
  const driverRow = async (w = ws, bind = true) => {
    const table = await makeTable(w, 'alice', `drv_${uid()}`, [colReq('text', { key: 'name', label: 'name' })]);
    const r = await as('alice').post(`/v1/tables/${table.id}/rows`).send({ values: { name: 'Driver' } });
    expect(r.status).toBeLessThan(300);
    if (bind) await adminSql(`insert into public.payment_bindings (workspace_id, connector_id, table_id) values ($1, $2, $3) on conflict do nothing`, [w, connectorId, table.id]);
    return { tableId: table.id as string, rowId: r.body.id as string };
  };

  beforeAll(async () => {
    mocks = await startMocks();
    t = await createTestApp({
      env: {
        INTEGRATIONS_ALLOW_PRIVATE: 'true',
        CASHFREE_API_BASE: `${mocks.url}${LIVE}`,
        CASHFREE_SANDBOX_API_BASE: `${mocks.url}${SBX}`,
        RAZORPAY_API_BASE: `${mocks.url}/razorpay/v1`,
        PAYMENTS_ALLOW_LIVE: 'true',
        BUILDER_URL: 'https://builder.example.test',
      },
    });
    svc = t.app.get(IntegrationsService);
    db = t.app.get(DbService);
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    otherWs = (await makeWorkspace('alice')).id;
    keyId = `CF${uid()}`;
    const c = await install(ws, keyId);
    key = c.key;
    connectorId = c.id;
  });
  afterEach(async () => {
    await mocks.reset();
    // the limiter is 60 calls a minute per user and operation: each test starts with a fresh window
    await adminSql(`delete from public.integration_rate where workspace_id = any($1::uuid[])`, [[ws, otherWs]]);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
    await mocks?.close();
  });

  describe('terminal import', () => {
    test('[integrations] import confirms the terminal with the connector credentials and stores it', async () => {
      const cf = await seed({ terminal_status: 'ACTIVE', terminal_vpa: 'drv@cashfree' });
      const term = await importOk(cf);
      expect(term).toMatchObject({ connectorId, cfTerminalId: cf, type: 'AGENT', status: 'ACTIVE', tableId: null, rowId: null });
      const [req] = await calls(`${SBX}/terminal/${cf}`);
      expect(req.method).toBe('GET');
      expect(req.headers['x-client-id']).toBe(keyId);
      expect(req.headers['x-client-secret']).toBe(SECRET);
      expect(req.headers['x-api-version']).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      const list = await as('alice').get(T());
      expect(list.status).toBe(200);
      expect((list.body as Term[]).map((x) => x.id)).toContain(term.id);
      expect(JSON.stringify(list.body)).not.toContain(SECRET);
    });

    test('[integrations] re-import is idempotent', async () => {
      const cf = await seed();
      const a = await importOk(cf);
      const b = await importOk(cf);
      expect(b.id).toBe(a.id);
      const [n] = await adminSql<{ n: number }>(`select count(*)::int n from public.payment_terminals where workspace_id = $1 and cf_terminal_id = $2`, [ws, cf]);
      expect(n.n).toBe(1);
    });

    test('[integrations] a STOREFRONT terminal is 422 and nothing is written', async () => {
      const cf = await seed({ terminal_type: 'STOREFRONT' });
      const r = await imp(cf);
      expect([r.status, r.body.code]).toEqual([422, 'invalid_config']);
      const [n] = await adminSql<{ n: number }>(`select count(*)::int n from public.payment_terminals where workspace_id = $1 and cf_terminal_id = $2`, [ws, cf]);
      expect(n.n).toBe(0);
    });

    test('[integrations] an unknown terminal is 404 and nothing is written', async () => {
      const before = (await adminSql<{ n: number }>(`select count(*)::int n from public.payment_terminals where workspace_id = $1`, [ws]))[0].n;
      const r = await imp(`nope${uid()}`);
      expect(r.status).toBe(404);
      expect((await adminSql<{ n: number }>(`select count(*)::int n from public.payment_terminals where workspace_id = $1`, [ws]))[0].n).toBe(before);
    });

    test('[integrations] a terminal of another Cashfree account is not found with this connector', async () => {
      const other = `CF${uid()}`;
      const c2 = await install(ws, other);
      const cf = await seed({}, other);
      expect((await imp(cf)).status).toBe(404); // connector 1's credentials cannot see it
      const r = await imp(cf, { connectorId: c2.id });
      expect(r.status).toBe(201);
      expect(r.body.connectorId).toBe(c2.id);
    });

    test('[integrations] the qrcodes fallback confirms a terminal the primary lookup does not know', async () => {
      const cf = await seed({ terminal_status: 'ACTIVE' });
      await admin('/__mock/cashfree/lookup-mode', { mode: 'qrcodes-only' });
      const r = await imp(cf);
      expect(r.status).toBe(201);
      const fb = await calls(`${SBX}/terminal/qrcodes`);
      expect(fb).toHaveLength(1);
      expect(fb[0].query.cf_terminal_id).toBe(cf);
      // the fallback carries no type or status: nothing is guessed (never labelled AGENT)
      expect(r.body).toMatchObject({ type: null, status: null });
    });

    test('[integrations] a terminal imported through the fallback cannot take a QR until a sync that carries type and status confirms it', async () => {
      const cf = await seed({ terminal_status: 'ACTIVE' });
      await admin('/__mock/cashfree/lookup-mode', { mode: 'qrcodes-only' });
      const term = (await imp(cf)).body as Term;
      const seen = (await all()).length;
      const before = await requestCount();
      const refused = await qr(term.id);
      expect([refused.r.status, refused.r.body.code]).toEqual([422, 'invalid_config']);
      expect((await all()).length).toBe(seen);
      expect(await requestCount()).toBe(before);
      // a sync through the fallback learns neither: still unconfirmed
      const same = await as('alice').post(`${T()}/${term.id}/sync`).send({});
      expect(same.body).toMatchObject({ type: null, status: null });
      expect((await qr(term.id)).r.status).toBe(422);
      // the primary lookup works again: the sync confirms AGENT and ACTIVE
      await admin('/__mock/cashfree/lookup-mode', { mode: 'normal' });
      const synced = await as('alice').post(`${T()}/${term.id}/sync`).send({});
      expect(synced.body).toMatchObject({ type: 'AGENT', status: 'ACTIVE' });
      expect((await qr(term.id)).body.ok).toBe(true);
    });

    test('[integrations] a STOREFRONT terminal synced after import cannot take a QR; an unknown type is refused on import', async () => {
      const store = await importOk(await seed({ terminal_status: 'ACTIVE' }));
      await admin('/__mock/cashfree/terminals', { cf_terminal_id: store.cfTerminalId, client_id: keyId, terminal_type: 'STOREFRONT', terminal_status: 'ACTIVE' });
      expect((await as('alice').post(`${T()}/${store.id}/sync`).send({})).body.type).toBe('STOREFRONT');
      expect((await qr(store.id)).r.status).toBe(422);
      const pos = await seed({ terminal_type: 'POS' });
      const r = await imp(pos);
      expect([r.status, r.body.code]).toEqual([422, 'invalid_config']);
      expect((await adminSql<{ n: number }>(`select count(*)::int n from public.payment_terminals where workspace_id = $1 and cf_terminal_id = $2`, [ws, pos]))[0].n).toBe(0);
    });

    test('[integrations] an answer that does not name the requested terminal confirms nothing; reserved and unsafe ids are refused', async () => {
      const cf = `cf${uid()}`;
      // the primary lookup answers 200 {} (names no terminal) and the fallback has none: 404, nothing written
      await mocks.fault({ method: 'GET', path: `${SBX}/terminal/${cf}`, status: 200, body: {}, times: 1 });
      const r = await imp(cf);
      expect(r.status).toBe(404);
      // an answer that names ANOTHER terminal
      await mocks.fault({ method: 'GET', path: `${SBX}/terminal/${cf}`, status: 200, body: { cf_terminal_id: 'other', terminal_type: 'AGENT', terminal_status: 'ACTIVE' }, times: 1 });
      expect((await imp(cf)).status).toBe(404);
      expect((await adminSql<{ n: number }>(`select count(*)::int n from public.payment_terminals where workspace_id = $1 and cf_terminal_id = $2`, [ws, cf]))[0].n).toBe(0);
      const seen = (await all()).length;
      for (const bad of ['qrcodes', 'QRCodes', 'transactions', '.', '..', 'a/b', 'a b', '%2e%2e']) {
        const x = await imp(bad);
        expect([bad, x.status]).toEqual([bad, 422]);
      }
      expect((await all()).length).toBe(seen);
    });

    test('[integrations] rejected credentials are 422, an outage is retryable, and no secret leaks', async () => {
      const cf = await seed();
      await mocks.fault({ method: 'GET', path: `${SBX}/terminal/${cf}`, status: 401, times: 1 });
      const bad = await imp(cf);
      expect([bad.status, bad.body.code]).toEqual([422, 'invalid_config']);
      await mocks.fault({ method: 'GET', path: `${SBX}/terminal/${cf}`, status: 503, times: 1 });
      const down = await imp(cf);
      expect(down.body.code).toBe('not_ready');
      for (const r of [bad, down]) expect(JSON.stringify(r.body)).not.toContain('SENTINEL');
    });

    test('[integrations] a connector of another workspace is 404', async () => {
      const cf = await seed();
      const r = await imp(cf, {}, 'alice', otherWs);
      expect(r.status).toBe(404);
    });

    test('[integrations] every terminal endpoint needs manage_integrations', async () => {
      const cf = await seed();
      const term = await importOk(cf);
      const rs = [
        await as('bob').get(T()),
        await imp(cf, {}, 'bob'),
        await as('bob').post(`${T()}/${term.id}/sync`).send({}),
        await as('bob').patch(`${T()}/${term.id}`).send({ tableId: randomUUID(), rowId: randomUUID() }),
        await as('bob').delete(`${T()}/${term.id}`),
      ];
      expect(rs.map((r) => r.status)).toEqual([403, 403, 403, 403, 403]);
    });

    test('[integrations] sync re-reads the status, and 404s for a terminal of another workspace', async () => {
      const cf = await seed();
      const term = await importOk(cf);
      expect(term.status).toBe('PENDING');
      await activate(cf);
      const r = await as('alice').post(`${T()}/${term.id}/sync`).send({});
      expect(r.status).toBe(200);
      expect(r.body.status).toBe('ACTIVE');
      expect((await as('alice').post(`${T(otherWs)}/${term.id}/sync`).send({})).status).toBe(404);
    });
  });

  describe('terminal link and delete', () => {
    test('[integrations] link ties a terminal to a driver row, once per row workspace-wide', async () => {
      const row = await driverRow();
      const a = await importOk(await seed());
      const b = await importOk(await seed());
      const linked = await as('alice').patch(`${T()}/${a.id}`).send(row);
      expect(linked.status).toBe(200);
      expect(linked.body).toMatchObject({ tableId: row.tableId, rowId: row.rowId });
      const dup = await as('alice').patch(`${T()}/${b.id}`).send(row);
      expect([dup.status, dup.body.code]).toEqual([409, 'duplicate_key']);
      // a second connector's terminal cannot take the same row either
      const c2 = await install(ws, `CF${uid()}`);
      await adminSql(`insert into public.payment_bindings (workspace_id, connector_id, table_id) values ($1, $2, $3) on conflict do nothing`, [ws, c2.id, row.tableId]);
      const other = await as('alice').post(`${T()}/import`).send({ connectorId: c2.id, cfTerminalId: await seed({}, (await adminSql<{ k: string }>(`select config->>'keyId' k from public.payment_connectors where connector_id = $1`, [c2.id]))[0].k) });
      expect(other.status).toBe(201);
      const dup2 = await as('alice').patch(`${T()}/${other.body.id}`).send(row);
      expect([dup2.status, dup2.body.code]).toEqual([409, 'duplicate_key']);
      // relinking the same terminal to the same row is fine
      expect((await as('alice').patch(`${T()}/${a.id}`).send(row)).status).toBe(200);
    });

    test('[integrations] link is 404 for an unknown table, an archived row, another workspace and a caller without t:edit', async () => {
      const term = await importOk(await seed());
      const row = await driverRow();
      expect((await as('alice').patch(`${T()}/${term.id}`).send({ tableId: randomUUID(), rowId: row.rowId })).status).toBe(404);
      expect((await as('alice').patch(`${T()}/${term.id}`).send({ tableId: row.tableId, rowId: randomUUID() })).status).toBe(404);
      // archived
      const arch = await driverRow();
      expect((await as('alice').post(`/v1/tables/${arch.tableId}/rows/${arch.rowId}/archive`).send({})).status).toBeLessThan(300);
      expect((await as('alice').patch(`${T()}/${term.id}`).send(arch)).status).toBe(404);
      // a table of another workspace
      const foreign = await driverRow(otherWs, false);
      expect((await as('alice').patch(`${T()}/${term.id}`).send(foreign)).status).toBe(404);
      // a manager who cannot edit that table
      await grantPermissionRole(ws, 'bob', `payadm_${uid()}`, ['manage_integrations']);
      const ro = await makeTable(ws, 'alice', `ro_${uid()}`, [colReq('text', { key: 'name', label: 'name' })], { memberActions: null });
      const rr = await as('alice').post(`/v1/tables/${ro.id}/rows`).send({ values: { name: 'R' } });
      await adminSql(`insert into public.payment_bindings (workspace_id, connector_id, table_id) values ($1, $2, $3)`, [ws, connectorId, ro.id]);
      expect((await as('bob').patch(`${T()}/${term.id}`).send({ tableId: ro.id, rowId: rr.body.id })).status).toBe(404);
      const [n] = await adminSql<{ n: number }>(`select count(*)::int n from public.payment_terminals where id = $1 and table_id is not null`, [term.id]);
      expect(n.n).toBe(0);
    });

    test('[integrations] link without a payment binding is 422 invalid_config', async () => {
      const term = await importOk(await seed());
      const row = await driverRow(ws, false);
      const r = await as('alice').patch(`${T()}/${term.id}`).send(row);
      expect([r.status, r.body.code]).toEqual([422, 'invalid_config']);
    });

    test('[integrations] delete is refused with payment requests and succeeds otherwise', async () => {
      const term = await activeTerminal();
      const { body } = await qr(term.id);
      expect(body.ok).toBe(true);
      const refused = await as('alice').delete(`${T()}/${term.id}`);
      expect([refused.status, refused.body.code]).toEqual([409, 'conflict']);
      const free = await importOk(await seed());
      expect((await as('alice').delete(`${T()}/${free.id}`)).status).toBe(204);
      expect((await as('alice').delete(`${T()}/${free.id}`)).status).toBe(404);
      expect((await as('alice').delete(`${T(otherWs)}/${term.id}`)).status).toBe(404);
    });
  });

  describe('create_terminal_qr', () => {
    test('[integrations] an order in rupees, then a QR; the base64 image is never stored', async () => {
      const term = await activeTerminal();
      const { body, input } = await qr(term.id);
      expect(body).toMatchObject({ ok: true, status: 200 });
      const out = outOf(body);
      expect(out.status).toBe('created');
      expect(out.qrUrl).toMatch(/^upi:\/\//);
      const [order] = await calls(`${SBX}/orders`, 'POST');
      expect(order.headers['x-idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
      expect(order.body).toMatchObject({ order_amount: 123.45, order_currency: 'INR', terminal: { cf_terminal_id: term.cfTerminalId } });
      expect(order.body?.order_id).toMatch(/^wb_[0-9a-f]{32}$/);
      const [tx] = await calls(`${SBX}/terminal/transactions`, 'POST');
      expect(tx.body).toMatchObject({ cf_terminal_id: term.cfTerminalId, payment_method: 'QR_CODE' });
      expect(tx.headers['x-idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
      expect(tx.headers['x-idempotency-key']).not.toBe(order.headers['x-idempotency-key']);
      const row = await requestRow(out.requestId);
      expect(row).toMatchObject({ status: 'created', amount_minor: '12345', provider_reference: order.body?.order_id, terminal_id: term.id });
      expect(row.qr_url).toBe(out.qrUrl);
      // no stored column, call row or response carries the image
      const png = 'iVBORw0KGgo';
      const dump = JSON.stringify(await adminSql(`select * from public.payment_requests where id = $1`, [out.requestId])) +
        JSON.stringify(await adminSql(`select inputs, output, error from public.integration_calls where id = $1`, [body.call_id]));
      expect(dump).not.toContain(png);
      expect(JSON.stringify(body)).not.toContain(png);
      expect(JSON.stringify(body)).not.toContain(SECRET);
      expect(input.reference).toBeTruthy();
    });

    test('[integrations] a terminal that is not ACTIVE is 409 terminal_not_active before any provider call or insert', async () => {
      const term = await importOk(await seed()); // PENDING
      const before = await requestCount();
      const seen = (await all()).length;
      const { r } = await qr(term.id);
      expect([r.status, r.body.code]).toEqual([409, 'terminal_not_active']);
      expect(await all()).toHaveLength(seen);
      expect(await requestCount()).toBe(before);
    });

    test('[integrations] non-INR and out-of-range input are rejected before any call', async () => {
      const term = await activeTerminal();
      const seen = (await all()).length;
      expect((await qr(term.id, { currency: 'USD' })).r.body.code).toBe('unsupported_currency');
      for (const amountMinor of [99, 0, -1, 10.5, '500']) expect((await qr(term.id, { amountMinor })).r.status).toBe(422);
      for (const expiresInMinutes of [5, 2000]) expect((await qr(term.id, { expiresInMinutes })).r.status).toBe(422);
      expect(await all()).toHaveLength(seen);
    });

    test('[integrations] the same reference makes one order and one QR', async () => {
      const term = await activeTerminal();
      const input = qrIn(term.id);
      const a = await run('create_terminal_qr', input);
      const b = await run('create_terminal_qr', input);
      expect(b.body.ok).toBe(true);
      expect(outOf(b.body).requestId).toBe(outOf(a.body).requestId);
      expect(outOf(b.body).qrUrl).toBe(outOf(a.body).qrUrl);
      expect(await calls(`${SBX}/orders`, 'POST')).toHaveLength(1);
      expect(await calls(`${SBX}/terminal/transactions`, 'POST')).toHaveLength(1);
      expect((await state()).orders).toHaveLength(1);
    });

    test('[integrations] the same reference with another amount or terminal is 409 payment_reference_conflict', async () => {
      const term = await activeTerminal();
      const other = await activeTerminal();
      const input = qrIn(term.id);
      expect((await run('create_terminal_qr', input)).body.ok).toBe(true);
      const seen = (await all()).length;
      for (const v of [{ ...input, amountMinor: 20_000 }, { ...input, terminalId: other.id }]) {
        const r = await run('create_terminal_qr', v);
        expect([r.status, r.body.code]).toEqual([409, 'payment_reference_conflict']);
      }
      expect((await all()).length).toBe(seen);
    });

    test('[integrations] a failed QR step resumes without a second order', async () => {
      const term = await activeTerminal();
      const input = qrIn(term.id);
      await mocks.fault({ method: 'POST', path: `${SBX}/terminal/transactions`, status: 500, times: 1 });
      const first = await run('create_terminal_qr', input);
      expect(first.body.ok).toBe(false);
      const [pending] = await adminSql<{ id: string; status: string; provider_id: string | null }>(`select id, status, provider_id from public.payment_requests where workspace_id = $1 and reference = $2`, [ws, input.reference]);
      expect(pending.status).toBe('creating');
      expect(pending.provider_id).toBeTruthy();
      const second = await run('create_terminal_qr', input);
      expect(second.body.ok).toBe(true);
      expect(outOf(second.body)).toMatchObject({ requestId: pending.id, status: 'created' });
      expect(await calls(`${SBX}/orders`, 'POST')).toHaveLength(1);
      expect((await state()).orders).toHaveLength(1);
    });

    test('[integrations] a lost order answer is unknown; the retry adopts the order, never duplicates', async () => {
      const term = await activeTerminal();
      const input = qrIn(term.id);
      await mocks.fault({ method: 'POST', path: `${SBX}/orders`, drop: true, times: 1 });
      const first = await run('create_terminal_qr', input);
      expect(first.body).toMatchObject({ ok: false, responseClass: 'unknown' });
      expect((await state()).orders).toHaveLength(1); // created server-side, the answer was lost
      const second = await run('create_terminal_qr', input);
      expect(second.body.ok).toBe(true);
      expect((await state()).orders).toHaveLength(1);
      // the retry looked the order up BEFORE posting: no second POST at all
      const get = await calls(`${SBX}/orders/${(await state()).orders[0].order_id}`, 'GET');
      expect(get).toHaveLength(1);
      expect(await calls(`${SBX}/orders`, 'POST')).toHaveLength(1);
    });

    test('[integrations] a retry replays the stored request body verbatim', async () => {
      const term = await activeTerminal();
      const input = qrIn(term.id);
      await mocks.fault({ method: 'POST', path: `${SBX}/orders`, status: 504, times: 1 });
      const first = await run('create_terminal_qr', input);
      expect(first.body.ok).toBe(false);
      await new Promise((r) => setTimeout(r, 2100)); // a recomputed expiry would differ by seconds
      expect((await run('create_terminal_qr', input)).body.ok).toBe(true);
      const posts = await calls(`${SBX}/orders`, 'POST');
      expect(posts).toHaveLength(2);
      expect(JSON.stringify(posts[1].body)).toBe(JSON.stringify(posts[0].body));
      expect(posts[1].headers['x-idempotency-key']).toBe(posts[0].headers['x-idempotency-key']);
    }, 30_000);

    test('[integrations] 502/504 on create is unknown with no retry; a 502 on fetch is retryable', async () => {
      const term = await activeTerminal();
      for (const status of [502, 504]) {
        await mocks.fault({ method: 'POST', path: `${SBX}/orders`, status, times: 1 });
        const r = await postAction('create_terminal_qr', qrIn(term.id));
        expect(r).toMatchObject({ ok: false, responseClass: 'unknown' });
        expect(r).not.toHaveProperty('retryInSeconds');
      }
      const { body } = await qr(term.id);
      await mocks.fault({ method: 'GET', path: `${SBX}/orders/${(await state()).orders.slice(-1)[0].order_id}`, status: 502, times: 1 });
      expect(await postAction('fetch_order', { requestId: outOf(body).requestId })).toMatchObject({ retryInSeconds: expect.any(Number) });
    });

    test('[integrations] a 429 honours x-ratelimit-retry', async () => {
      const term = await activeTerminal();
      const { body } = await qr(term.id);
      await admin('/__mock/cashfree/rate-limit', { pathIncludes: '/orders/', times: 1, retry: 90 });
      const limited = (await postAction('fetch_order', { requestId: outOf(body).requestId })) as { retryInSeconds?: number };
      expect(limited.retryInSeconds).toBeGreaterThanOrEqual(90);
    });

    test('[integrations] a terminal of another workspace or connector is 404', async () => {
      const term = await activeTerminal();
      expect((await run('create_terminal_qr', qrIn(term.id), {}, 'alice', key, ws)).body.ok).toBe(true);
      const c2 = await install(otherWs, keyId);
      const r = await run('create_terminal_qr', qrIn(term.id), {}, 'alice', c2.key, otherWs);
      expect(r.status).toBe(404);
      expect(await calls(`${SBX}/orders`, 'POST')).toHaveLength(1);
    });

    test('[integrations] a live connector calls the production base path', async () => {
      const liveKey = `CF${uid()}`;
      const live = await install(ws, liveKey, 'live');
      const cf = await seed({ terminal_status: 'ACTIVE' }, liveKey);
      const imported = await as('alice').post(`${T()}/import`).send({ connectorId: live.id, cfTerminalId: cf });
      expect(imported.status).toBe(201);
      const r = await run('create_terminal_qr', qrIn(imported.body.id), {}, 'alice', live.key);
      expect(r.body.ok).toBe(true);
      expect(await calls(`${LIVE}/orders`, 'POST')).toHaveLength(1);
      expect(await calls(`${SBX}/orders`, 'POST')).toHaveLength(0);
    });

    test('[integrations] fetch_order and terminate_order map the order status', async () => {
      const term = await activeTerminal();
      const a = outOf((await qr(term.id)).body);
      const f = await run('fetch_order', { requestId: a.requestId });
      expect(f.body.ok).toBe(true);
      expect(outOf(f.body).status).toBe('created');
      const orderId = (await state()).orders[0].order_id;
      // an underpayment leaves the order ACTIVE
      await admin(`/__mock/cashfree/pay/${orderId}`, { amount: 10, utr: 'UTR1' });
      expect(outOf((await run('fetch_order', { requestId: a.requestId })).body).status).toBe('created');
      await admin(`/__mock/cashfree/pay/${orderId}`, { amount: 123.45, utr: 'UTR2' });
      expect(outOf((await run('fetch_order', { requestId: a.requestId })).body).status).toBe('paid');
      const b = outOf((await qr(term.id)).body);
      const stop = await run('terminate_order', { requestId: b.requestId });
      expect(stop.body.ok).toBe(true);
      expect(outOf(stop.body).status).toBe('cancelled');
      expect((await requestRow(b.requestId)).status).toBe('cancelled');
      const patch = await calls(`${SBX}/orders/${(await state()).orders[1].order_id}`, 'PATCH');
      expect(patch[0].body).toEqual({ order_status: 'TERMINATED' });
    });

    test('[integrations] no HTTP exchange holds a transaction open', async () => {
      const term = await activeTerminal();
      await mocks.fault({ method: 'POST', path: `${SBX}/orders`, status: 200, delayMs: 1500, times: 1, body: undefined });
      const pending = qr(term.id);
      let idle = 0;
      for (let i = 0; i < 6; i++) {
        await new Promise((r) => setTimeout(r, 200));
        idle = Math.max(idle, (await adminSql<{ n: number }>(`select count(*)::int n from pg_stat_activity where datname = current_database() and state = 'idle in transaction' and pid <> pg_backend_pid()`))[0].n);
      }
      await pending;
      expect(idle).toBe(0);
    }, 30_000);

    test('[integrations] the secret never reaches logs, the ledger or errors', async () => {
      const term = await activeTerminal();
      await mocks.fault({ method: 'POST', path: `${SBX}/orders`, status: 400, times: 1, body: { message: `bad ${SECRET}`, code: 'x' } });
      const r = await qr(term.id);
      const ledger = JSON.stringify(await adminSql(`select inputs, output, error from public.integration_calls where workspace_id = $1`, [ws]));
      const rows = JSON.stringify(await adminSql(`select * from public.payment_requests where workspace_id = $1`, [ws]));
      for (const s of [JSON.stringify(r.body), ledger, rows]) expect(s).not.toContain('SENTINEL');
    });

    test('[integrations] the ledger is free of customer PII', async () => {
      const term = await activeTerminal();
      const { body } = await qr(term.id, { customer: { id: 'cust_pii', phone: '9000000014', name: 'Zed Qwerty', email: 'zed.qwerty@example.test' } });
      expect(body.ok).toBe(true);
      const ledger = JSON.stringify(await adminSql(`select inputs, output, error from public.integration_calls where id = $1`, [body.call_id]));
      for (const pii of ['Zed Qwerty', 'zed.qwerty', '9000000014']) expect(ledger).not.toContain(pii);
    });

    test('[integrations] writes need manage_integrations', async () => {
      const term = await activeTerminal();
      await setRoleKeys(ws, 'bob', []);
      const r = await run('create_terminal_qr', qrIn(term.id), {}, 'bob');
      expect([r.status, r.body.code]).toEqual([403, 'missing_permission']);
    });


    // ---- the review fixes ---------------------------------------------------------------------------------------------
    const reqOf = async (reference: string) =>
      (await adminSql<{ id: string; status: string; provider_id: string | null; provider_reference: string; expires_at: string }>(`select id, status, provider_id, provider_reference, expires_at from public.payment_requests where connector_id = $1 and reference = $2`, [connectorId, reference]))[0];
    const recordedReasons = async (requestId: string) => (await adminSql<{ payload: { reason: string } }>(`select payload from public.payment_events where request_id = $1 and outcome = 'recorded'`, [requestId])).map((e) => e.payload.reason);
    const lookupFault = (providerReference: string, over: Record<string, unknown>) => mocks.fault({ method: 'GET', path: `${SBX}/orders/${providerReference}`, ...over } as never);
    const NOT_FOUND = { code: 'order_not_found', message: 'Order does not exist', type: 'invalid_request_error' };
    // an earlier attempt whose answer was lost: the order exists at the provider and the row is `creating` with no order id
    const lostOrder = async (over: Record<string, unknown> = {}) => {
      const term = await activeTerminal();
      const input = qrIn(term.id, over);
      await mocks.fault({ method: 'POST', path: `${SBX}/orders`, drop: true, times: 1 });
      await run('create_terminal_qr', input);
      const row = await reqOf(input.reference);
      expect(row).toMatchObject({ status: 'creating', provider_id: null });
      return { term, input, row };
    };

    test('[integrations] a duplicate order whose lookup FAILS leaves the request creating (unknown, 429 retryable) and a later retry adopts it', async () => {
      const { input, row } = await lostOrder();
      await admin('/__mock/cashfree/forget-idempotency'); // the repeat POST meets the 409 duplicate
      await lookupFault(row.provider_reference, { status: 500, times: 2 }); // the lookup before the POST, then the one after the 409
      const r = await run('create_terminal_qr', input);
      expect(r.body).toMatchObject({ ok: false, responseClass: 'unknown' });
      expect((await reqOf(input.reference)).status).toBe('creating'); // never `error`: the order exists
      expect(await recordedReasons(row.id)).toEqual(['duplicate_unresolved']);
      await lookupFault(row.provider_reference, { status: 429, times: 2 });
      expect((await run('create_terminal_qr', input)).body).toMatchObject({ ok: false, responseClass: 'retryable' });
      expect((await reqOf(input.reference)).status).toBe('creating');
      const done = await run('create_terminal_qr', input);
      expect(done.body.ok).toBe(true);
      expect(await reqOf(input.reference)).toMatchObject({ status: 'created', provider_id: (await state()).orders[0].cf_order_id });
      expect((await state()).orders).toHaveLength(1);
    });

    test('[integrations] a duplicate order answered 404 order_not_found by the lookup marks the request error for a person; any other 404 does not', async () => {
      const { input, row } = await lostOrder();
      await admin('/__mock/cashfree/forget-idempotency');
      await lookupFault(row.provider_reference, { status: 404, body: { code: 'something_else', message: 'x' }, times: 2 }); // not a definitive "no such order"
      expect((await run('create_terminal_qr', input)).body).toMatchObject({ ok: false, responseClass: 'unknown' });
      expect((await reqOf(input.reference)).status).toBe('creating');
      await lookupFault(row.provider_reference, { status: 404, body: NOT_FOUND, times: 2 });
      const r = await run('create_terminal_qr', input);
      expect(r.body).toMatchObject({ ok: false, responseClass: 'permanent' });
      expect((await reqOf(input.reference)).status).toBe('error');
      expect(await recordedReasons(row.id)).toEqual(['duplicate_unresolved']); // one event, however often it was seen
      const before = (await all()).length;
      expect((await run('create_terminal_qr', input)).body.ok).toBe(false); // final: no call
      expect((await all()).length).toBe(before);
    });

    test('[integrations] a retry looks the order up before it POSTs, so a non-duplicate 400 (expiry checked first) cannot mark error', async () => {
      const { input, row } = await lostOrder();
      await adminSql(`update public.payment_requests set expires_at = now() - interval '1 minute' where id = $1`, [row.id]);
      expect((await run('create_terminal_qr', input)).body.ok).toBe(true); // adopted by the lookup alone
      expect(await calls(`${SBX}/orders`, 'POST')).toHaveLength(1);
      // the lookup before the POST fails: the POST gets the expiry 400, and the lookup after a 400 on a repeat adopts
      const second = await lostOrder();
      await adminSql(`update public.payment_requests set expires_at = now() - interval '1 minute' where id = $1`, [second.row.id]);
      await lookupFault(second.row.provider_reference, { status: 500, times: 1 });
      expect((await run('create_terminal_qr', second.input)).body.ok).toBe(true);
      expect((await reqOf(second.input.reference)).status).toBe('created');
      // both lookups fail: nothing is known, the request stays creating
      const third = await lostOrder();
      await adminSql(`update public.payment_requests set expires_at = now() - interval '1 minute' where id = $1`, [third.row.id]);
      await lookupFault(third.row.provider_reference, { status: 500, times: 2 });
      expect((await run('create_terminal_qr', third.input)).body).toMatchObject({ ok: false, responseClass: 'unknown' });
      expect((await reqOf(third.input.reference)).status).toBe('creating');
    });

    test('[integrations] a retry after a long delay with no order at the provider is a real rejection (expiry): error', async () => {
      const term = await activeTerminal();
      const input = qrIn(term.id);
      await mocks.fault({ method: 'POST', path: `${SBX}/orders`, status: 504, times: 1 }); // refused before the provider applied it
      expect((await run('create_terminal_qr', input)).body.ok).toBe(false);
      const row = await reqOf(input.reference);
      expect(row.status).toBe('creating');
      await adminSql(`update public.payment_requests set expires_at = now() - interval '1 minute' where id = $1`, [row.id]);
      const r = await run('create_terminal_qr', input);
      expect(r.body).toMatchObject({ ok: false, responseClass: 'permanent' });
      expect((await reqOf(input.reference)).status).toBe('error'); // looked up (none), then a definitive refusal
    });

    test('[integrations] a twin that marked the request error does not stop the winner finishing it as created', async () => {
      const term = await activeTerminal();
      const input = qrIn(term.id);
      const ctx = svcCtx(ws);
      const call = { operation: `${key}.create_terminal_qr`, inputs: input, context: 'post_action' as const, idempotencyKey: randomUUID() };
      const prepared = await db.withWorker(ws, ctx.requestId, (tx) => svc.prepareCall(tx, ctx, call));
      await adminSql(`update public.payment_requests set status = 'error' where connector_id = $1 and reference = $2`, [connectorId, input.reference]);
      const outcome = await svc.performCall(prepared, {});
      const res = await db.withWorker(ws, ctx.requestId, (tx) => svc.finishCall(tx, ctx, prepared, outcome));
      expect(res).toMatchObject({ ok: true });
      expect((await reqOf(input.reference)).status).toBe('created');
      expect((await state()).orders).toHaveLength(1);
    });

    test('[integrations] a fresh create sends order_expiry_time with a margin over the 15-minute minimum', async () => {
      const term = await activeTerminal();
      expect((await qr(term.id, { expiresInMinutes: 15 })).body.ok).toBe(true);
      const [req] = await calls(`${SBX}/orders`, 'POST');
      const sent = new Date(req.body?.order_expiry_time as string).getTime();
      expect(sent).toBeGreaterThanOrEqual(Date.now() - 5_000 + 15 * 60_000 + 55_000);
      expect(sent).toBeLessThanOrEqual(Date.now() + 15 * 60_000 + 61_000);
      expect((await qr(term.id, { expiresInMinutes: 24 * 60 })).body.ok).toBe(true);
      const [, max] = await calls(`${SBX}/orders`, 'POST');
      expect(new Date(max.body?.order_expiry_time as string).getTime()).toBeLessThanOrEqual(Date.now() + 24 * 3600_000);
    });

    test('[integrations] a sync that changes the terminal between attempts does not change the body a retry sends', async () => {
      const cf = await seed({ terminal_status: 'ACTIVE', terminal_phone_no: '9000000019' });
      const term = await importOk(cf);
      const input = qrIn(term.id);
      await mocks.fault({ method: 'POST', path: `${SBX}/orders`, status: 504, times: 1 });
      expect((await run('create_terminal_qr', input)).body.ok).toBe(false);
      // the terminal changes at Cashfree and in our table (a sync, and a re-import of its reference)
      await admin('/__mock/cashfree/terminals', { cf_terminal_id: cf, client_id: keyId, terminal_status: 'ACTIVE', terminal_phone_no: '9000000001' });
      const synced = await as('alice').post(`${T()}/${term.id}/sync`).send({});
      expect(synced.status).toBe(200);
      expect((await adminSql<{ phone: string }>(`select phone from public.payment_terminals where id = $1`, [term.id]))[0].phone).toBe('9000000001');
      await adminSql(`update public.payment_terminals set terminal_ref = 'T_renamed' where id = $1`, [term.id]);
      expect((await run('create_terminal_qr', input)).body.ok).toBe(true);
      const posts = await calls(`${SBX}/orders`, 'POST');
      expect(posts).toHaveLength(2);
      expect(JSON.stringify(posts[1].body)).toBe(JSON.stringify(posts[0].body));
      expect(posts[0].body).toMatchObject({ terminal: { terminal_phone_no: '9000000019', terminal_id: `T_${cf}` } });
    });

    test('[integrations] terminate_order closes a creating request that already has its order (step 2 failed)', async () => {
      const term = await activeTerminal();
      const input = qrIn(term.id);
      await mocks.fault({ method: 'POST', path: `${SBX}/terminal/transactions`, status: 500, times: 1 });
      expect((await run('create_terminal_qr', input)).body.ok).toBe(false);
      const row = await reqOf(input.reference);
      expect(row).toMatchObject({ status: 'creating', provider_id: expect.any(String) });
      const r = await run('terminate_order', { requestId: row.id });
      expect(r.body).toMatchObject({ ok: true, output: { status: 'cancelled' } });
      expect((await reqOf(input.reference)).status).toBe('cancelled');
      expect((await state()).orders[0].order_status).toBe('TERMINATED');
      // a creating request with no order yet is not terminable
      const { row: bare } = await lostOrder();
      const refused = await run('terminate_order', { requestId: bare.id });
      expect([refused.status, refused.body.code]).toEqual([409, 'conflict']);
    });

    test('[integrations] the ledger keeps a reference fingerprint, and the customer id never comes back in provider text', async () => {
      const term = await activeTerminal();
      const input = qrIn(term.id, { customer: { id: 'cust_SENTINELID', phone: '9000000019' } });
      await mocks.fault({ method: 'POST', path: `${SBX}/orders`, status: 400, times: 1, body: { message: 'customer cust_SENTINELID is blocked', code: 'x' } });
      const r = await run('create_terminal_qr', input);
      expect(r.body.ok).toBe(false);
      const ledger = JSON.stringify(await adminSql(`select inputs, output, error from public.integration_calls where workspace_id = $1`, [ws]));
      for (const s of [JSON.stringify(r.body), ledger]) expect(s).not.toContain('SENTINELID');
      expect(ledger).not.toContain(input.reference);
      expect(ledger).toMatch(/sha256:[0-9a-f]{16}/);
    });

    test('[integrations] a native retryable failure backs off by attempt (like a template call), merged with x-ratelimit-retry', async () => {
      const term = await activeTerminal();
      const { body } = await qr(term.id);
      const rnd = jest.spyOn(Math, 'random').mockReturnValue(0.99);
      try {
        await mocks.fault({ method: 'GET', path: `${SBX}/orders/${(await state()).orders[0].order_id}`, status: 502, times: 1 });
        const ctx = svcCtx(ws);
        const call = { operation: `${key}.fetch_order`, inputs: { requestId: outOf(body).requestId }, context: 'post_action' as const, idempotencyKey: randomUUID(), attempt: 3 };
        const prepared = await db.withWorker(ws, ctx.requestId, (tx) => svc.prepareCall(tx, ctx, call));
        const outcome = await svc.performCall(prepared, {});
        const res = (await db.withWorker(ws, ctx.requestId, (tx) => svc.finishCall(tx, ctx, prepared, outcome))) as { retryInSeconds: number };
        expect(res.retryInSeconds).toBeGreaterThanOrEqual(30); // floor(0.99 * 5 * 2^3) = 39, not the fixed 1 s
      } finally {
        rnd.mockRestore();
      }
    });

    describe('row linkage', () => {
      const userCtx = (user: 'alice' | 'bob', roles: string[]): TenantContext => ({ workspaceId: ws, actor: { kind: 'user', userId: SEED.users[user], roles, attributes: {} }, requestId: `req-${uid()}` });
      const execQr = (ctx: TenantContext, term: Term, rowRef: { tableId: string; rowId: string }, over: Record<string, unknown> = {}) =>
        svc.execute(ctx, { operation: `${key}.create_terminal_qr`, inputs: qrIn(term.id, over), context: 'pre_call', rowRef });

      test('[integrations] the row must be live and inside the actor edit scope; no request holds two connections', async () => {
        const term = await activeTerminal();
        const row = await driverRow();
        // an archived row is not found, before any provider call
        const arch = await driverRow();
        expect((await as('alice').post(`/v1/tables/${arch.tableId}/rows/${arch.rowId}/archive`).send({})).status).toBeLessThan(300);
        const seen = (await all()).length;
        await expect(execQr(userCtx('alice', ['owner']), term, arch)).rejects.toMatchObject({ code: 'not_found' });
        await expect(execQr(userCtx('alice', ['owner']), term, { tableId: row.tableId, rowId: randomUUID() })).rejects.toMatchObject({ code: 'not_found' });
        expect((await all()).length).toBe(seen);
        // a row outside the edit scope: not found (existence hidden), nothing sent
        const mgr = `payadm_${uid()}`;
        await grantPermissionRole(ws, 'bob', mgr, ['manage_integrations']);
        await setGrant(ws, row.tableId, 'member', ['view', 'edit'], { edit: { '==': [{ var: 'row.created_by' }, { var: 'actor.id' }] } });
        await expect(execQr(userCtx('bob', ['member', mgr]), term, row)).rejects.toMatchObject({ code: expect.stringMatching(/not_found|forbidden/) });
        expect((await all()).length).toBe(seen);
        // the owner of the row can
        let open = 0;
        let deepest = 0;
        const wrap = <K extends 'withTenant' | 'withWorker'>(name: K) => {
          const orig = db[name].bind(db) as (...a: unknown[]) => Promise<unknown>;
          return jest.spyOn(db, name).mockImplementation(((...a: unknown[]) => {
            open += 1;
            deepest = Math.max(deepest, open);
            return orig(...a).finally(() => (open -= 1));
          }) as never);
        };
        const spies = [wrap('withTenant'), wrap('withWorker')];
        let ok: ExecuteResult;
        const input = { reference: `ref-${randomUUID()}` };
        try {
          ok = (await svc.execute(userCtx('alice', ['owner']), { operation: `${key}.create_terminal_qr`, inputs: qrIn(term.id, input), context: 'pre_call', rowRef: row })) as ExecuteResult;
        } finally {
          for (const sp of spies) sp.mockRestore();
        }
        expect(deepest).toBe(1);
        expect(ok.ok).toBe(true);
        expect(await requestRow(outOf(ok).requestId)).toMatchObject({ status: 'created' });
        // the same reference from another row is a different payment
        const row2 = await driverRow();
        await expect(execQr(userCtx('alice', ['owner']), term, row2, input)).rejects.toMatchObject({ code: expect.stringMatching(/payment_reference_conflict|not_found/) });
      });

      test('[integrations] link holds no second connection while it holds the terminal row lock', async () => {
        const term = await importOk(await seed());
        const row = await driverRow();
        let open = 0;
        let deepest = 0;
        const orig = db.withTenant.bind(db) as (...a: unknown[]) => Promise<unknown>;
        const spy = jest.spyOn(db, 'withTenant').mockImplementation(((...a: unknown[]) => {
          open += 1;
          deepest = Math.max(deepest, open);
          return orig(...a).finally(() => (open -= 1));
        }) as never);
        try {
          expect((await as('alice').patch(`${T()}/${term.id}`).send(row)).status).toBe(200);
        } finally {
          spy.mockRestore();
        }
        expect(deepest).toBe(1);
      });
    });

  });
});
