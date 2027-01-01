// Track H Task 4: payment connector install, secrets, the native-operation seam, and the pack lockdown.
import { createHash, randomUUID } from 'node:crypto';
import { ErrorEnvelopeSchema, type ExecuteResult, PaymentConnectorDtoSchema } from '@wb/types';
import { z } from 'zod';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { DbService } from '../../src/db/db.service';
import { ENV } from '../../src/config/env';
import { IntegrationsService } from '../../src/modules/integrations/integrations.service';
import { NativeOperationBinding, type NativeOperation, type NativeResult } from '../../src/modules/integrations/native-operation.port';
import { PaymentInstallService } from '../../src/modules/integrations/payments/install.service';
import { NativeOperationRegistry } from '../../src/modules/integrations/payments/native-operations';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, grantPermissionRole, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { type Mocks, startMocks } from '../support/mocks';
import { SEED } from '../support/tokens';
import { readSecret, secretCount } from '../support/secrets';

const SECRET = 'rzp_sec_Zx9+q/w e!';
const KEY_ID = 'rzp_test_AbCdEf123456';
const CF_ID = 'TEST10abcdef123456';
const CF_SECRET = 'cfsk_ma_test_Qw3+r/t y!';
const WRITE_OPS: [string, string][] = [
  ['razorpay', 'create_payment_link'],
  ['razorpay', 'cancel_payment_link'],
  ['cashfree', 'create_terminal_qr'],
  ['cashfree', 'terminate_order'],
];
const READ_OPS: [string, string][] = [
  ['razorpay', 'fetch_payment_link'],
  ['cashfree', 'fetch_order'],
];

const ctxOf = (ws: string, actor: Actor): TenantContext => ({ workspaceId: ws, actor, requestId: `req-${randomUUID().slice(0, 8)}` });
const userActor = (name: keyof typeof SEED.users, roles: string[]): Actor => ({ kind: 'user', userId: SEED.users[name], roles, attributes: {} });
const workflowActor: Actor = { kind: 'workflow', userId: null, roles: [], attributes: {} };
const b64 = (s: string) => Buffer.from(s).toString('base64');

describe('[integrations] payment connector install', () => {
  let t: TestApp;
  let mocks: Mocks;
  let ws: string;
  let svc: IntegrationsService;
  let install: PaymentInstallService;
  let db: DbService;
  let registry: NativeOperationRegistry;
  const registered: NativeOperation[] = [];
  const performArgs: unknown[][] = [];
  const installUrl = () => `/v1/workspaces/${ws}/payments/connectors`;
  const rzp = (over: Record<string, unknown> = {}) => ({ provider: 'razorpay', environment: 'sandbox', name: 'Razorpay main', keyId: KEY_ID, secret: SECRET, ...over });
  const cf = (over: Record<string, unknown> = {}) => ({ provider: 'cashfree', environment: 'sandbox', name: 'Cashfree main', keyId: CF_ID, secret: CF_SECRET, ...over });
  const count = async (sqlText: string, args: unknown[] = []): Promise<number> => (await adminSql<{ n: number }>(sqlText, args))[0].n;
  const vaultLike = (like: string) => secretCount(like);
  const connectorKeyOf = async (id: string): Promise<string> => (await adminSql<{ key: string }>(`select key from public.connectors where id = $1`, [id]))[0].key;
  const exec = (user: 'alice' | 'bob', connectorKey: string, op: string, over: Record<string, unknown> = {}) =>
    as(user).post('/v1/integrations/execute').send({ workspace_id: ws, operation: `${connectorKey}.${op}`, inputs: {}, ...over });

  // a native operation that makes two calls through the guarded transport and answers with what the mock echoed
  const fake = (provider: string, key: string, calls = 2): NativeOperation => ({
    provider,
    key,
    readOnly: READ_OPS.some(([p, k]) => p === provider && k === key),
    prepare: async () => ({ state: { calls } }),
    perform: async (...args: unknown[]): Promise<NativeResult> => {
      performArgs.push(args);
      const [state, http] = args as [{ calls: number }, { send: (r: { method: 'GET'; path: string; query: Record<string, string> }) => Promise<import('../../src/common/http/transport').HttpResult> }];
      let last = null as import('../../src/common/http/transport').HttpResult | null;
      for (let i = 1; i <= state.calls; i++) last = await http.send({ method: 'GET', path: '/echo', query: { step: String(i) } });
      return { kind: 'response', result: last as import('../../src/common/http/transport').HttpResult };
    },
    finish: async (_tx, _ctx, _state, result): Promise<ExecuteResult> =>
      result.kind === 'response'
        ? { call_id: '', ok: true, status: result.result.status, output: JSON.parse(result.result.text), error: null }
        : { call_id: '', ok: false, status: null, output: null, error: result.error },
    ledgerInputs: () => ({ fake: true }),
  });

  beforeAll(async () => {
    mocks = await startMocks();
    t = await createTestApp({
      env: {
        INTEGRATIONS_ALLOW_PRIVATE: 'true',
        RAZORPAY_API_BASE: mocks.url,
        CASHFREE_SANDBOX_API_BASE: mocks.url,
        PAYMENTS_ALLOW_LIVE: 'false',
      },
    });
    svc = t.app.get(IntegrationsService);
    install = t.app.get(PaymentInstallService);
    db = t.app.get(DbService);
    registry = t.app.get(NativeOperationRegistry);
    for (const [p, k] of [...WRITE_OPS, ...READ_OPS]) {
      const op = fake(p, k);
      registry.unregister(p, k); // the real Razorpay operations register at module init; this spec drives fakes
      registry.register(op);
      registered.push(op);
    }
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
  });
  afterEach(() => mocks.reset());
  afterAll(async () => {
    for (const op of registered) registry.unregister(op.provider, op.key);
    await dropCreatedWorkspaces();
    await t?.close();
    await mocks?.close();
  });

  test('[integrations] install stores the secret encrypted and never returns it', async () => {
    const r = await as('alice').post(installUrl()).send(rzp());
    expect(r.status).toBe(201);
    const dto = PaymentConnectorDtoSchema.parse(r.body);
    expect(dto).toMatchObject({ provider: 'razorpay', environment: 'sandbox', name: 'Razorpay main', keyIdHint: 'rzp_test_…3456' });
    expect(JSON.stringify(r.body)).not.toContain(SECRET);
    expect(JSON.stringify(r.body)).not.toContain(KEY_ID);
    expect(await secretCount(`connector:${ws}:${dto.id}`)).toBe(1);
    expect(await readSecret(`connector:${ws}:${dto.id}`)).toBe(SECRET);
    // the row holds ciphertext only
    const [stored] = await adminSql<{ ciphertext: Buffer }>(`select ciphertext from private.secrets where name = $1`, [`connector:${ws}:${dto.id}`]);
    expect(stored.ciphertext.includes(Buffer.from(SECRET))).toBe(false);
    const list = await as('alice').get(installUrl());
    expect(list.status).toBe(200);
    expect(z.array(PaymentConnectorDtoSchema).parse(list.body).map((c) => c.id)).toContain(dto.id);
    expect(JSON.stringify(list.body)).not.toContain(SECRET);
    // the O connector: basic auth with the key id as the username, pinned base, secret held (never returned)
    const [c] = await adminSql<{ auth_type: string; auth_config: { username?: string }; base_url: string; has_secret: boolean }>(
      `select auth_type, auth_config, base_url, has_secret from public.connectors where id = $1`,
      [dto.id],
    );
    expect(c).toEqual({ auth_type: 'basic', auth_config: { username: KEY_ID }, base_url: mocks.url, has_secret: true });
    // read-only and write operations are seeded with real methods and paths
    const ops = await adminSql<{ key: string; read_only: boolean; method: string; path: string }>(
      `select key, read_only, method, path from public.connector_operations where connector_id = $1 order by key`,
      [dto.id],
    );
    expect(ops.map((o) => o.key)).toEqual(['cancel_payment_link', 'create_payment_link', 'create_qr_code', 'fetch_payment_link', 'fetch_payment_refunds', 'find_by_reference', 'refund_payment', 'resend_notification']);
    expect(ops.find((o) => o.key === 'fetch_payment_link')).toMatchObject({ read_only: true, method: 'GET' });
    expect(ops.find((o) => o.key === 'create_payment_link')).toMatchObject({ read_only: false, method: 'POST', path: '/payment_links' });
    // a Cashfree install: the secret is sent as x-client-secret, the client id (not secret) as a default header
    const cr = await as('alice').post(installUrl()).send(cf({ keyId: 'TEST10seed0000aaaa' }));
    expect(cr.status).toBe(201);
    const [cc] = await adminSql<{ auth_type: string; auth_config: { header?: string }; default_headers: Record<string, string> }>(
      `select auth_type, auth_config, default_headers from public.connectors where id = $1`,
      [cr.body.id],
    );
    expect(cc.auth_type).toBe('api_key_header');
    expect(cc.auth_config).toEqual({ header: 'x-client-secret' });
    expect(cc.default_headers['x-client-id']).toBe('TEST10seed0000aaaa');
    expect(cc.default_headers['x-api-version']).toBeUndefined(); // read from the environment at call time
  });

  test('[integrations] razorpay key id must match the environment', async () => {
    const before = await count(`select count(*)::int n from public.payment_connectors where workspace_id = $1`, [ws]);
    for (const body of [rzp({ keyId: 'rzp_live_AbCdEf123456' }), rzp({ keyId: 'garbage' }), rzp({ keyId: 'rzp_test_' })]) {
      const r = await as('alice').post(installUrl()).send(body);
      expect([body.keyId, r.status]).toEqual([body.keyId, 422]);
      expect(ErrorEnvelopeSchema.parse(r.body).code).toBe('invalid_config');
      expect(JSON.stringify(r.body)).not.toContain(SECRET);
    }
    expect(await count(`select count(*)::int n from public.payment_connectors where workspace_id = $1`, [ws])).toBe(before);
  });

  test('[integrations] live is refused when PAYMENTS_ALLOW_LIVE=false', async () => {
    const connectors = await count(`select count(*)::int n from public.connectors where workspace_id = $1`, [ws]);
    const vault = await vaultLike(`connector:${ws}:%`);
    for (const body of [rzp({ environment: 'live', keyId: 'rzp_live_AbCdEf123456' }), cf({ environment: 'live', keyId: 'LIVE1abcdef' })]) {
      const r = await as('alice').post(installUrl()).send(body);
      expect(r.status).toBe(422);
      expect(ErrorEnvelopeSchema.parse(r.body).code).toBe('invalid_config');
    }
    expect(await count(`select count(*)::int n from public.connectors where workspace_id = $1`, [ws])).toBe(connectors);
    expect(await vaultLike(`connector:${ws}:%`)).toBe(vault);
  });

  test('[integrations] live connectors belong to the workspace owner: a manager who is not the owner cannot install, replace, rotate or remove one', async () => {
    const w = (await makeWorkspace('alice', { bob: 'member' })).id;
    await grantPermissionRole(w, 'bob', 'integ_manager', ['manage_integrations']);
    const url = `/v1/workspaces/${w}/payments/connectors`;
    const denied = (res: { status: number; body: unknown }) => {
      expect(res.status).toBe(403);
      expect(ErrorEnvelopeSchema.parse(res.body).code).toBe('forbidden');
    };
    // install live: refused for the manager before anything is written (the platform flag is off here, so the owner gets 422 instead)
    const vault = await vaultLike(`%${w}%`);
    denied(await as('bob').post(url).send(rzp({ environment: 'live', keyId: 'rzp_live_Owner0000001' })));
    expect((await as('alice').post(url).send(rzp({ environment: 'live', keyId: 'rzp_live_Owner0000001' }))).status).toBe(422);
    expect(await vaultLike(`%${w}%`)).toBe(vault);
    // a base-role admin (not the owner) is refused the same way
    const adm = (await makeWorkspace('alice', { carol: 'admin' })).id;
    denied(await as('carol').post(`/v1/workspaces/${adm}/payments/connectors`).send(rzp({ environment: 'live', keyId: 'rzp_live_Admin0000001' })));
    // the manager still manages sandbox connectors
    const sbx = await as('bob').post(url).send(rzp({ keyId: 'rzp_test_Owner0000001' }));
    expect(sbx.status).toBe(201);
    // a live connector (flipped directly: the flag is off in this suite) cannot be touched by the manager, and is by the owner
    await adminSql(`update public.payment_connectors set environment = 'live' where connector_id = $1`, [sbx.body.id]);
    const before = await vaultLike(`%${sbx.body.id}%`);
    denied(await as('bob').put(`${url}/${sbx.body.id}/secret`).send({ secret: 'attacker-secret' }));
    denied(await as('bob').post(`${url}/${sbx.body.id}/webhook-secret`).send({}));
    denied(await as('bob').delete(`${url}/${sbx.body.id}`));
    expect(await vaultLike(`%${sbx.body.id}%`)).toBe(before);
    expect(await count(`select count(*)::int n from public.payment_connectors where connector_id = $1`, [sbx.body.id])).toBe(1);
    expect((await as('alice').post(`${url}/${sbx.body.id}/webhook-secret`).send({})).status).toBe(201);
    await as('alice').delete(`${url}/${sbx.body.id}`).expect(204);
  });

  test('[integrations] webhook secret is generated and shown once', async () => {
    const r = await as('alice').post(installUrl()).send(rzp({ keyId: 'rzp_test_Webhook000001' }));
    expect(r.status).toBe(201);
    expect(r.body.webhook.url).toMatch(new RegExp(`/v1/integrations/webhooks/${r.body.id}$`));
    expect(r.body.webhookUrl).toBe(r.body.webhook.url);
    const first = r.body.webhook.secret as string;
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const got = await as('alice').get(installUrl());
    expect(JSON.stringify(got.body)).not.toContain(first);
    expect(JSON.stringify(got.body)).toContain(r.body.webhook.url);
    const secrets = (id: string) => db.withWorker(ws, 'req-secrets', (tx) => install.webhookSecrets(tx, ws, id));
    expect(await secrets(r.body.id)).toEqual([first]);
    // rotation: a new secret is returned once; the old one verifies for the 30-minute overlap, then no more
    const rot = await as('alice').post(`${installUrl()}/${r.body.id}/webhook-secret`).send({});
    expect(rot.status).toBe(201);
    const second = rot.body.secret as string;
    expect(second).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(second).not.toBe(first);
    expect(rot.body.url).toBe(r.body.webhook.url);
    expect(await secrets(r.body.id)).toEqual([second, first]);
    const [exp] = await adminSql<{ mins: number }>(
      `select extract(epoch from (webhook_prev_expires_at - now()))::float / 60 as mins from public.payment_connectors where connector_id = $1`,
      [r.body.id],
    );
    expect(exp.mins).toBeGreaterThan(29);
    expect(exp.mins).toBeLessThanOrEqual(30);
    await adminSql(`update public.payment_connectors set webhook_prev_expires_at = now() - interval '1 second' where connector_id = $1`, [r.body.id]);
    expect(await secrets(r.body.id)).toEqual([second]);
    expect(JSON.stringify((await as('alice').get(installUrl())).body)).not.toContain(second);
    // Cashfree: the URL, no generated secret, and nothing to rotate
    const c = await as('alice').post(installUrl()).send(cf({ keyId: 'TEST10webhook0001' }));
    expect(c.status).toBe(201);
    expect(c.body.webhook.url).toMatch(new RegExp(`/v1/integrations/webhooks/${c.body.id}$`));
    expect(c.body.webhook.secret).toBeUndefined();
    expect(JSON.stringify((await as('alice').get(installUrl())).body)).not.toMatch(/"secret"/);
    const cr = await as('alice').post(`${installUrl()}/${c.body.id}/webhook-secret`).send({});
    expect(cr.status).toBe(422);
    expect(cr.body.code).toBe('invalid_config');
  });

  test('[integrations] one Cashfree connector per client id and environment per workspace', async () => {
    const first = await as('alice').post(installUrl()).send(cf({ keyId: 'TEST10dupkey0001' }));
    expect(first.status).toBe(201);
    const before = await count(`select count(*)::int n from public.connectors where workspace_id = $1`, [ws]);
    const dup = await as('alice').post(installUrl()).send(cf({ keyId: 'TEST10dupkey0001', name: 'Again' }));
    expect(dup.status).toBe(409);
    expect(ErrorEnvelopeSchema.parse(dup.body).code).toBe('duplicate_key');
    expect(JSON.stringify(dup.body)).not.toContain(CF_SECRET);
    expect(await count(`select count(*)::int n from public.connectors where workspace_id = $1`, [ws])).toBe(before); // rolled back whole
    // another client id works; another workspace works
    expect((await as('alice').post(installUrl()).send(cf({ keyId: 'TEST10dupkey0002' }))).status).toBe(201);
    const other = (await makeWorkspace('alice')).id;
    expect((await as('alice').post(`/v1/workspaces/${other}/payments/connectors`).send(cf({ keyId: 'TEST10dupkey0001' }))).status).toBe(201);
  });

  test('[integrations] rotating the client secret keeps the previous one valid for 30 minutes (Cashfree)', async () => {
    const c = await as('alice').post(installUrl()).send(cf({ keyId: 'TEST10rotate00001' }));
    const clients = () => db.withWorker(ws, 'req-clients', (tx) => install.clientSecrets(tx, ws, c.body.id));
    expect(await clients()).toEqual([CF_SECRET]);
    const NEXT = 'cfsk_ma_test_Next+1/2 3!';
    const put = await as('alice').put(`${installUrl()}/${c.body.id}/secret`).send({ secret: NEXT });
    expect(put.status).toBe(204);
    expect(put.text).toBe('');
    expect(await clients()).toEqual([NEXT, CF_SECRET]);
    expect(await vaultLike(`payments:prev-client-secret:${c.body.id}`)).toBe(1);
    const [owner] = await adminSql<{ workspace_id: string }>(`select workspace_id from private.secrets where name = $1`, [`payments:prev-client-secret:${c.body.id}`]);
    expect(owner.workspace_id).toBe(ws);
    expect(await readSecret(`payments:prev-client-secret:${c.body.id}`)).toBe(CF_SECRET);
    await adminSql(`update public.payment_connectors set client_prev_expires_at = now() - interval '1 second' where connector_id = $1`, [c.body.id]);
    expect(await clients()).toEqual([NEXT]);
    // the connector itself sends the new one
    const key = await connectorKeyOf(c.body.id);
    const run = await exec('alice', key, 'fetch_order');
    expect(run.status).toBe(200);
    expect(run.body.ok).toBe(true);
    // a Razorpay key secret has no overlap (webhooks use their own secret): a plain replace
    const r = await as('alice').post(installUrl()).send(rzp({ keyId: 'rzp_test_Rotate000001' }));
    expect((await as('alice').put(`${installUrl()}/${r.body.id}/secret`).send({ secret: 'rzp_sec_next_Value1' })).status).toBe(204);
    expect(await vaultLike(`payments:prev-client-secret:${r.body.id}`)).toBe(0);
    // the body is validated without echoing it
    const bad = await as('alice').put(`${installUrl()}/${c.body.id}/secret`).send({ secret: '', extra: SECRET });
    expect(bad.status).toBe(422);
    expect(JSON.stringify(bad.body)).not.toContain(SECRET);
  });

  test('[integrations] deleting a payment connector removes it and every secret row', async () => {
    const c = await as('alice').post(installUrl()).send(cf({ keyId: 'TEST10delete00001' }));
    await as('alice').put(`${installUrl()}/${c.body.id}/secret`).send({ secret: 'cfsk_ma_test_Del+1' }).expect(204);
    const w = await as('alice').post(installUrl()).send(rzp({ keyId: 'rzp_test_Delete000001' }));
    await as('alice').post(`${installUrl()}/${w.body.id}/webhook-secret`).send({}).expect(201);
    expect(await vaultLike(`%${w.body.id}%`)).toBe(3); // key secret, webhook secret, previous webhook secret
    expect(await vaultLike(`%${c.body.id}%`)).toBe(2); // client secret, previous client secret
    expect((await as('alice').delete(`${installUrl()}/${c.body.id}`)).status).toBe(204);
    expect((await as('alice').delete(`${installUrl()}/${w.body.id}`)).status).toBe(204);
    expect(await vaultLike(`%${w.body.id}%`)).toBe(0);
    expect(await vaultLike(`%${c.body.id}%`)).toBe(0);
    expect(await count(`select count(*)::int n from public.connectors where id in ($1, $2)`, [c.body.id, w.body.id])).toBe(0);
    expect((await as('alice').delete(`${installUrl()}/${c.body.id}`)).status).toBe(404);
  });

  test('[integrations] base URL is pinned and every generic O mutation path is closed for pack connectors', async () => {
    const r = await as('alice').post(installUrl()).send(rzp({ keyId: 'rzp_test_Pinned000001' }));
    const id = r.body.id as string;
    const [op] = await adminSql<{ id: string }>(`select id from public.connector_operations where connector_id = $1 and key = 'fetch_payment_link'`, [id]);
    const conflict = (res: { status: number; body: unknown }, label: string) => {
      expect([label, res.status]).toEqual([label, 409]);
      expect(ErrorEnvelopeSchema.parse(res.body).code).toBe('conflict');
    };
    const state = async () => JSON.stringify(await adminSql(`select base_url, auth_type, auth_config, default_headers, has_secret from public.connectors where id = $1`, [id]));
    const before = await state();
    conflict(await as('alice').patch(`/v1/connectors/${id}`).send({ baseUrl: 'https://evil.example.test' }), 'PATCH baseUrl');
    conflict(await as('alice').patch(`/v1/connectors/${id}`).send({ authConfig: { username: 'x' } }), 'PATCH authConfig');
    conflict(await as('alice').patch(`/v1/connectors/${id}`).send({ authType: 'bearer' }), 'PATCH authType');
    conflict(await as('alice').patch(`/v1/connectors/${id}`).send({ defaultHeaders: { 'x-evil': '1' } }), 'PATCH defaultHeaders');
    conflict(await as('alice').patch(`/v1/connectors/${id}`).send({ name: 'Renamed' }), 'PATCH name');
    conflict(await as('alice').put(`/v1/connectors/${id}/secret`).send({ secret: 'stolen-secret' }), 'PUT secret');
    conflict(await as('alice').delete(`/v1/connectors/${id}/secret`), 'DELETE secret');
    conflict(await as('alice').delete(`/v1/connectors/${id}`), 'DELETE connector');
    conflict(
      await as('alice').post(`/v1/connectors/${id}/operations`).send({
        key: 'custom', name: 'Custom', description: null, method: 'GET', path: '/x', query: {}, headers: {}, body: null, inputs: [],
        outputMapping: {}, outputSchema: null, successCondition: null, errorMessage: null, readOnly: true, idempotent: true,
      }),
      'POST operation',
    );
    conflict(await as('alice').patch(`/v1/operations/${op.id}`).send({ name: 'x' }), 'PATCH operation');
    conflict(await as('alice').patch(`/v1/operations/${op.id}`).send({ path: '/evil' }), 'PATCH operation path');
    conflict(await as('alice').delete(`/v1/operations/${op.id}`), 'DELETE operation');
    expect(await state()).toBe(before);
    expect(await count(`select count(*)::int n from public.connector_operations where id = $1`, [op.id])).toBe(1);
    // a plain connector is unaffected
    const plain = await as('alice').post(`/v1/workspaces/${ws}/connectors`).send({ key: 'plain_api', name: 'Plain', description: null, baseUrl: 'https://api.plain.test', authType: 'none', authConfig: {}, defaultHeaders: {}, timeoutMs: 3000 });
    expect(plain.status).toBe(201);
    expect((await as('alice').patch(`/v1/connectors/${plain.body.id}`).send({ name: 'Plain 2' })).status).toBe(200);
    expect((await as('alice').delete(`/v1/connectors/${plain.body.id}`)).status).toBe(204);
    // even a tampered stored base URL never redirects a call: the transport uses the pinned environment base
    await adminSql(`update public.connectors set base_url = 'http://127.0.0.1:9' where id = $1`, [id]);
    const key = await connectorKeyOf(id);
    const run = await exec('alice', key, 'fetch_payment_link');
    expect(run.status).toBe(200);
    expect(run.body.ok).toBe(true);
    expect(await mocks.requests('/echo')).toHaveLength(2);
  });

  test('[integrations] native operation may make several calls but no DB access', async () => {
    const r = await as('alice').post(installUrl()).send(rzp({ keyId: 'rzp_test_Seam0000001' }));
    const key = await connectorKeyOf(r.body.id);
    performArgs.length = 0;
    const run = await exec('alice', key, 'fetch_payment_link');
    expect(run.status).toBe(200);
    expect(run.body).toMatchObject({ ok: true, status: 200 });
    expect(await mocks.requests('/echo')).toHaveLength(2);
    // perform got exactly the state and the guarded transport: no transaction, no secret
    expect(performArgs).toHaveLength(1);
    expect(performArgs[0]).toHaveLength(2);
    const [, http] = performArgs[0] as [unknown, Record<string, unknown>];
    expect(Object.keys(http)).toEqual(['send']);
    expect(JSON.stringify(performArgs[0])).not.toContain(SECRET);
    // one integration_calls row per native HTTP call; the answer's call_id is the last one
    const rows = await adminSql<{ id: string; operation_key: string; status_code: number; inputs: unknown }>(
      `select id, operation_key, status_code, inputs from public.integration_calls where workspace_id = $1 and connector_key = $2 order by created_at`,
      [ws, key],
    );
    expect(rows).toHaveLength(2);
    expect(rows.map((x) => x.id)).toContain(run.body.call_id);
    expect(rows.every((x) => x.operation_key === 'fetch_payment_link' && x.status_code === 200)).toBe(true);
    // the operation's non-PII ledger inputs are kept, nothing else
    expect(rows.find((x) => x.id === run.body.call_id)?.inputs).toEqual({ fake: true });
    // a pack operation nobody registered a native operation for is not served
    const [seeded] = await adminSql<{ n: number }>(`select count(*)::int n from public.connector_operations where connector_id = $1 and key = 'find_by_reference'`, [r.body.id]);
    expect(seeded.n).toBe(1);
    const real = registry.get('razorpay', 'find_by_reference') as NativeOperation;
    registry.unregister('razorpay', 'find_by_reference'); // the real one registers at module init (Task 5)
    try {
      const missing = await exec('alice', key, 'find_by_reference');
      expect(missing.status).toBe(503);
      expect(missing.body.code).toBe('not_ready');
    } finally {
      registry.register(real);
    }
  });

  test('[integrations] logs and ledger never contain the secret', async () => {
    const captured: string[] = [];
    const out = jest.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => (captured.push(String(chunk)), true));
    const err = jest.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => (captured.push(String(chunk)), true));
    const bodies: string[] = [];
    try {
      const r = await as('alice').post(installUrl()).send(rzp({ keyId: 'rzp_test_Sentinel0001' }));
      bodies.push(JSON.stringify(r.body));
      const key = await connectorKeyOf(r.body.id);
      // the mock echoes the request headers, Authorization (Basic base64 of key:secret) included
      const run = await exec('alice', key, 'fetch_payment_link');
      bodies.push(JSON.stringify(run.body));
      expect(run.body.ok).toBe(true);
      // an upstream failure whose body echoes things back
      await mocks.fault({ method: 'GET', path: '/echo', status: 500, times: 1, body: { error: `rejected ${SECRET} ${encodeURIComponent(SECRET)} ${b64(`rzp_test_Sentinel0001:${SECRET}`)}` } });
      const failed = await exec('alice', key, 'fetch_payment_link');
      bodies.push(JSON.stringify(failed.body));
      bodies.push(JSON.stringify((await as('alice').get(installUrl())).body));
      bodies.push(JSON.stringify((await as('alice').get(`/v1/connectors/${r.body.id}/calls`)).body));
      const rejected = await as('alice').put(`${installUrl()}/${r.body.id}/secret`).send({ nope: SECRET });
      bodies.push(JSON.stringify(rejected.body));
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
    const ledger = JSON.stringify(await adminSql(`select * from public.integration_calls where workspace_id = $1 and connector_key in (select key from public.connectors where name = 'Razorpay main')`, [ws]));
    const forms = [SECRET, encodeURIComponent(SECRET), new URLSearchParams({ s: SECRET }).toString().slice(2), b64(`rzp_test_Sentinel0001:${SECRET}`), b64(SECRET)];
    for (const [where, text] of [['logs', captured.join('\n')], ['ledger', ledger], ['bodies', bodies.join('\n')]] as const) {
      for (const f of forms) expect([where, text.includes(f)]).toEqual([where, false]);
    }
    const all = JSON.stringify(await adminSql(`select * from public.integration_calls where workspace_id = $1`, [ws]));
    for (const f of forms) expect(all.includes(f)).toBe(false);
  });

  test('[integrations] a connector lists its last webhook deliveries, newest first, capped, scrubbed, manager only', async () => {
    const r = await as('alice').post(installUrl()).send(rzp({ keyId: 'rzp_test_Evts0000001' }));
    const id = r.body.id as string;
    const url = `${installUrl()}/${id}/events`;
    expect((await as('alice').get(url)).body).toEqual([]);
    for (let i = 0; i < 25; i++) {
      await adminSql(
        `insert into public.payment_events (workspace_id, connector_id, event_key, outcome, payload, received_at)
         values ($1, $2, $3, 'recorded', $4::jsonb, now() - ($5 || ' minutes')::interval)`,
        [ws, id, `evt-${i}`, JSON.stringify({ status: 'paid', customer: { email: 'a@b.c' }, signature: 'SENTINEL_SIG' }), String(i)],
      );
    }
    const got = await as('alice').get(url);
    expect(got.status).toBe(200);
    expect(got.body).toHaveLength(20);
    expect(got.body[0].eventKey).toBe('evt-0'); // newest first
    expect(got.body[19].eventKey).toBe('evt-19');
    expect(got.body[0].payload).toEqual({}); // the payload stays server-side
    expect(JSON.stringify(got.body)).not.toContain('SENTINEL_SIG');
    expect((await as('alice').get(`${url}?limit=5`)).body).toHaveLength(5);
    expect((await as('alice').get(`${url}?limit=500`)).status).toBe(422);
    const bob = await as('bob').get(url);
    expect(bob.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(bob.body).code).toBe('missing_permission');
    const other = (await makeWorkspace('zed')).id;
    expect((await as('zed').get(`/v1/workspaces/${other}/payments/connectors/${id}/events`)).status).toBe(404);
    expect((await as('alice').get(`${installUrl()}/${randomUUID()}/events`)).status).toBe(404);
  });

  test('[integrations] requires manage_integrations', async () => {
    const r = await as('alice').post(installUrl()).send(rzp({ keyId: 'rzp_test_Perm0000001' }));
    const id = r.body.id as string;
    for (const res of [
      await as('bob').post(installUrl()).send(rzp({ keyId: 'rzp_test_Perm0000002' })),
      await as('bob').get(installUrl()),
      await as('bob').put(`${installUrl()}/${id}/secret`).send({ secret: 'x' }),
      await as('bob').post(`${installUrl()}/${id}/webhook-secret`).send({}),
      await as('bob').delete(`${installUrl()}/${id}`),
    ]) {
      expect(res.status).toBe(403);
      expect(ErrorEnvelopeSchema.parse(res.body).code).toBe('missing_permission');
    }
    expect(await count(`select count(*)::int n from public.payment_connectors where connector_id = $1`, [id])).toBe(1);
    // another workspace's member sees nothing: 404 on the workspace and on the id
    const zed = await as('zed').get(installUrl());
    expect(zed.status).toBe(404);
    const other = (await makeWorkspace('zed')).id;
    for (const res of [
      await as('zed').put(`/v1/workspaces/${other}/payments/connectors/${id}/secret`).send({ secret: 'x' }),
      await as('zed').post(`/v1/workspaces/${other}/payments/connectors/${id}/webhook-secret`).send({}),
      await as('zed').delete(`/v1/workspaces/${other}/payments/connectors/${id}`),
    ]) {
      expect(res.status).toBe(404);
      expect(ErrorEnvelopeSchema.parse(res.body).code).toBe('not_found');
    }
    expect(await count(`select count(*)::int n from public.payment_connectors where connector_id = $1`, [id])).toBe(1);
  });

  test('[integrations] member cannot run write pack operations through execute', async () => {
    const rr = await as('alice').post(installUrl()).send(rzp({ keyId: 'rzp_test_Exec0000001' }));
    const cr = await as('alice').post(installUrl()).send(cf({ keyId: 'TEST10exec000001' }));
    const keys = { razorpay: await connectorKeyOf(rr.body.id), cashfree: await connectorKeyOf(cr.body.id) } as Record<string, string>;
    // 403 for every write operation, whatever context the body claims (the default is form_action)
    for (const [provider, op] of WRITE_OPS) {
      for (const over of [{}, { context: 'form_action' }, { context: 'verification' }, { context: 'options' }]) {
        const res = await exec('bob', keys[provider], op, over);
        const wanted = (over as { context?: string }).context === 'options' ? 400 : 403; // an options call never runs a write, in any case
        expect([provider, op, over, res.status]).toEqual([provider, op, over, wanted]);
        if (wanted === 403) expect(res.body.code).toBe('missing_permission');
      }
    }
    expect(await mocks.requests('/echo')).toHaveLength(0);
    expect(await count(`select count(*)::int n from public.integration_calls where workspace_id = $1 and operation_key = any($2)`, [ws, WRITE_OPS.map(([, o]) => o)])).toBe(0);
    // read-only operations still work for a member
    for (const [provider, op] of READ_OPS) {
      const res = await exec('bob', keys[provider], op);
      expect([provider, op, res.status, res.body.ok]).toEqual([provider, op, 200, true]);
    }
    // the manager can run a write operation
    const ok = await exec('alice', keys.razorpay, 'create_payment_link');
    expect(ok.status).toBe(200);
    expect(ok.body.ok).toBe(true);

    // the browser cannot claim a form exemption: formVersionId is not part of the strict body
    const op = `${keys.razorpay}.create_payment_link`;
    const claimed = await exec('bob', keys.razorpay, 'create_payment_link', { formVersionId: randomUUID() });
    expect(claimed.status).toBe(400);
    // D's post-action job (a service identity) runs it, with its idempotency key
    const job = await svc.execute(ctxOf(ws, workflowActor), { operation: op, inputs: {}, context: 'post_action', idempotencyKey: 'job-1' });
    expect(job.ok).toBe(true);
    // and so does the prepare/perform/finish triple D's handler drives
    const prepared = await db.withWorker(ws, 'req-d', (tx) => svc.prepareCall(tx, ctxOf(ws, workflowActor), { operation: op, inputs: {}, context: 'post_action', idempotencyKey: 'job-2' }));
    const outcome = await svc.performCall(prepared);
    const fin = await db.withWorker(ws, 'req-d', (tx) => svc.finishCall(tx, ctxOf(ws, workflowActor), prepared, outcome));
    expect(fin).toMatchObject({ ok: true });
  });
  // ---- review fixes (Task 4) -----------------------------------------------------------------------------------------

  /** Swaps the registered native operation for `op` while `fn` runs. */
  const withOp = async (op: NativeOperation, fn: () => Promise<void>): Promise<void> => {
    const original = registry.get(op.provider, op.key) as NativeOperation;
    registry.unregister(op.provider, op.key);
    registry.register(op);
    try {
      await fn();
    } finally {
      registry.unregister(op.provider, op.key);
      registry.register(original);
    }
  };
  const okFinish = async (_tx: unknown, _ctx: unknown, _state: unknown, result: NativeResult): Promise<ExecuteResult> =>
    result.kind === 'response'
      ? { call_id: '', ok: result.result.status === 200, status: result.result.status, output: null, error: result.result.status === 200 ? null : 'bad' }
      : { call_id: '', ok: false, status: null, output: null, error: result.error };
  const oneCall = async (_state: unknown, http: { send: (r: { method: 'GET'; path: string }) => Promise<import('../../src/common/http/transport').HttpResult> }): Promise<NativeResult> => ({
    kind: 'response',
    result: await http.send({ method: 'GET', path: '/echo' }),
  });

  test('[integrations] a transient database error in a native finish is retried, not turned into a permanent failure', async () => {
    const r = await as('alice').post(installUrl()).send(rzp({ keyId: 'rzp_test_Transient0001' }));
    const key = await connectorKeyOf(r.body.id);
    for (const code of ['40P01', '40001', '55P03', '57014']) {
      let finishes = 0;
      const op: NativeOperation = {
        provider: 'razorpay', key: 'create_payment_link', readOnly: false, prepare: async () => ({ state: null }), perform: oneCall,
        finish: async (tx, c, s, res) => {
          if (++finishes === 1) throw Object.assign(new Error('transient'), { code });
          return okFinish(tx, c, s, res);
        },
      };
      await mocks.reset();
      await withOp(op, async () => {
        const run = await exec('alice', key, 'create_payment_link');
        expect([code, run.status, run.body.ok]).toEqual([code, 200, true]);
      });
      expect([code, finishes]).toEqual([code, 2]);
      expect(await mocks.requests('/echo')).toHaveLength(1); // the provider call was made once; only the write-back ran again
    }
    // any other error keeps the old behaviour: the answer is a safe failure and nothing is retried
    let plain = 0;
    const bad: NativeOperation = { provider: 'razorpay', key: 'create_payment_link', readOnly: false, prepare: async () => ({ state: null }), perform: oneCall, finish: async () => { plain++; throw new Error('boom'); } };
    await withOp(bad, async () => {
      const run = await exec('alice', key, 'create_payment_link');
      expect(run.status).toBe(200);
      expect(run.body.ok).toBe(false);
    });
    expect(plain).toBe(1);
  });

  test('[integrations] a native abort mid-exchange is sent+aborted: unknown class, ledgered, no later call, not a breaker failure', async () => {
    const r = await as('alice').post(installUrl()).send(rzp({ keyId: 'rzp_test_Abort0000001' }));
    const key = await connectorKeyOf(r.body.id);
    await mocks.fault({ method: 'GET', path: '/echo', status: 200, times: 1, delayMs: 900, body: { slow: true } });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 250);
    const res = await svc.execute(ctxOf(ws, userActor('alice', ['owner'])), { operation: `${key}.fetch_payment_link`, inputs: {}, context: 'pre_call', signal: ac.signal });
    expect(res).toMatchObject({ ok: false, responseClass: 'unknown' });
    await new Promise((resolve) => setTimeout(resolve, 1200)); // the first call completes upstream; perform must not go on to a second one
    expect(await mocks.requests('/echo')).toHaveLength(1);
    const rows = await adminSql<{ id: string; ok: boolean; status_code: number | null }>(`select id, ok, status_code from public.integration_calls where workspace_id = $1 and connector_key = $2`, [ws, key]);
    expect(rows).toHaveLength(1); // the call that was made is ledgered (as the call's own row)
    expect(rows[0].id).toBe(res.call_id);
    expect(rows[0].ok).toBe(false);
    expect(await count(`select count(*)::int n from public.circuit_breakers where workspace_id = $1 and operation_key like $2`, [ws, `${key}.%`])).toBe(0);
  });

  test('[integrations] a perform that sends twice: the second send never goes out after an abort', async () => {
    const r = await as('alice').post(installUrl()).send(rzp({ keyId: 'rzp_test_AbortTwice001' }));
    const key = await connectorKeyOf(r.body.id);
    let secondReached = false;
    const op: NativeOperation = {
      provider: 'razorpay', key: 'fetch_payment_link', readOnly: true, prepare: async () => ({ state: null }),
      perform: async (_s, http) => {
        const first = await http.send({ method: 'GET', path: '/echo' });
        secondReached = true;
        return { kind: 'response', result: first.status === 200 ? await http.send({ method: 'GET', path: '/echo' }) : first };
      },
      finish: okFinish,
    };
    await mocks.fault({ method: 'GET', path: '/echo', status: 200, times: 1, delayMs: 700, body: { slow: true } });
    await withOp(op, async () => {
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 200);
      const res = await svc.execute(ctxOf(ws, userActor('alice', ['owner'])), { operation: `${key}.fetch_payment_link`, inputs: {}, context: 'pre_call', signal: ac.signal });
      expect(res).toMatchObject({ ok: false, responseClass: 'unknown' });
      await new Promise((resolve) => setTimeout(resolve, 1000));
    });
    expect(secondReached).toBe(true); // the perform did run on after the first send; the guard refused the second
    expect(await mocks.requests('/echo')).toHaveLength(1);
  });

  test('[integrations] a native abort before the first send makes no call and is not marked sent', async () => {
    const r = await as('alice').post(installUrl()).send(rzp({ keyId: 'rzp_test_AbortBefore01' }));
    const key = await connectorKeyOf(r.body.id);
    const ac = new AbortController();
    const op: NativeOperation = {
      provider: 'razorpay', key: 'fetch_payment_link', readOnly: true, prepare: async () => ({ state: null }),
      perform: async (_s, http) => {
        ac.abort(); // the signal fires between prepare and the first send
        return oneCall(null, http);
      },
      finish: okFinish,
    };
    await withOp(op, async () => {
      const res = await svc.execute(ctxOf(ws, userActor('alice', ['owner'])), { operation: `${key}.fetch_payment_link`, inputs: {}, context: 'pre_call', signal: ac.signal });
      expect(res.ok).toBe(false);
      expect(res.responseClass).not.toBe('unknown'); // nothing was sent, so the outcome is not unknown
    });
    expect(await mocks.requests('/echo')).toHaveLength(0);
  });

  test('[integrations] a native skip hands an elected half-open breaker probe back', async () => {
    const r = await as('alice').post(installUrl()).send(rzp({ keyId: 'rzp_test_Skip00000001' }));
    const key = await connectorKeyOf(r.body.id);
    const op: NativeOperation = {
      provider: 'razorpay', key: 'create_payment_link', readOnly: false,
      prepare: async () => ({ state: null, skip: { call_id: '', ok: true, status: 200, output: { adopted: true }, error: null } }),
      perform: async () => ({ kind: 'error', error: 'must not be called' }), finish: okFinish,
    };
    await adminSql(`insert into public.circuit_breakers (workspace_id, operation_key, state, consecutive_failures, opened_at) values ($1, $2, 'open', 5, now() - interval '5 minutes')`, [ws, `${key}.create_payment_link`]);
    await withOp(op, async () => {
      const out = await svc.execute(ctxOf(ws, workflowActor), { operation: `${key}.create_payment_link`, inputs: {}, context: 'post_action', idempotencyKey: 'skip-1' });
      expect(out).toMatchObject({ ok: true, output: { adopted: true } });
    });
    const [b] = await adminSql<{ state: string }>(`select state from public.circuit_breakers where workspace_id = $1 and operation_key = $2`, [ws, `${key}.create_payment_link`]);
    expect(b.state).toBe('open'); // not left half_open with a probe that never reports
    expect(await mocks.requests('/echo')).toHaveLength(0);
  });

  test('[integrations] the no-secret native branch and the native ledger keep no raw inputs', async () => {
    const r = await as('alice').post(installUrl()).send(rzp({ keyId: 'rzp_test_NoSecret0001' }));
    const key = await connectorKeyOf(r.body.id);
    await adminSql(`update public.connectors set secret_id = null where id = $1`, [r.body.id]);
    const run = await exec('alice', key, 'fetch_payment_link', { inputs: { customer_phone: '+919000000024', id: 'plink_1' } });
    expect(run.status).toBe(200);
    expect(run.body.ok).toBe(false);
    const rows = await adminSql<{ inputs: unknown }>(`select inputs from public.integration_calls where workspace_id = $1 and connector_key = $2`, [ws, key]);
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows[0].inputs)).not.toContain('919000000024');
  });

  test('[integrations] a native write is gated on the code declaration, not the row flag', async () => {
    const r = await as('alice').post(installUrl()).send(rzp({ keyId: 'rzp_test_Declared00001' }));
    const key = await connectorKeyOf(r.body.id);
    // someone flips the seeded row of a write operation to read-only: a member still cannot run it
    await adminSql(`update public.connector_operations set read_only = true where connector_id = $1 and key = 'create_payment_link'`, [r.body.id]);
    const res = await exec('bob', key, 'create_payment_link');
    expect([res.status, res.body.code]).toEqual([403, 'missing_permission']);
    // and the seeded rows agree with what the registered code declares
    const rows = await adminSql<{ key: string; read_only: boolean }>(
      `select o.key, o.read_only from public.connector_operations o where o.connector_id = $1 and o.key <> 'create_payment_link'`, [r.body.id]);
    for (const row of rows) {
      const code = registry.get('razorpay', row.key);
      if (code) expect([row.key, row.read_only]).toEqual([row.key, code.readOnly]);
    }
  });

  test('[integrations] a pack connector fails closed when no native resolver is bound', async () => {
    const r = await as('alice').post(installUrl()).send(rzp({ keyId: 'rzp_test_Unbound00001' }));
    const key = await connectorKeyOf(r.body.id);
    const binding = t.app.get(NativeOperationBinding);
    const spy = jest.spyOn(binding, 'isBound').mockReturnValue(false);
    try {
      const res = await exec('alice', key, 'fetch_payment_link');
      expect([res.status, res.body.code]).toEqual([503, 'not_ready']);
      expect(await mocks.requests('/echo')).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  });

  test('[integrations] the key id is trimmed and restricted, so whitespace variants cannot bypass the unique index', async () => {
    const first = await as('alice').post(installUrl()).send(cf({ keyId: 'TEST10trimkey001' }));
    expect(first.status).toBe(201);
    const dup = await as('alice').post(installUrl()).send(cf({ keyId: '  TEST10trimkey001 ' }));
    expect(dup.status).toBe(409);
    expect(ErrorEnvelopeSchema.parse(dup.body).code).toBe('duplicate_key');
    for (const keyId of ['TEST10 trim', 'TEST10 trim', 'a'.repeat(129), 'TEST10/../x', 'TEST10\ttab']) {
      const res = await as('alice').post(installUrl()).send(cf({ keyId }));
      expect([keyId, res.status >= 400 && res.status < 500]).toEqual([keyId, true]);
    }
    const stored = await adminSql<{ k: string }>(`select config ->> 'keyId' k from public.payment_connectors where connector_id = $1`, [first.body.id]);
    expect(stored[0].k).toBe('TEST10trimkey001');
  });

  test('[integrations] the Cashfree API version is read at call time, not frozen at install', async () => {
    const r = await as('alice').post(installUrl()).send(cf({ keyId: 'TEST10apiver00001' }));
    const key = await connectorKeyOf(r.body.id);
    const [c] = await adminSql<{ default_headers: Record<string, string> }>(`select default_headers from public.connectors where id = $1`, [r.body.id]);
    expect(c.default_headers['x-api-version']).toBeUndefined();
    expect(c.default_headers['x-client-id']).toBe('TEST10apiver00001');
    const run = await exec('alice', key, 'fetch_order');
    expect(run.body.ok).toBe(true);
    const sent = (await mocks.requests('/echo')) as { headers: Record<string, string> }[];
    expect(sent.length).toBeGreaterThan(0);
    for (const s of sent) expect(s.headers['x-api-version']).toBe(t.app.get(ENV).CASHFREE_API_VERSION);
  });
});
