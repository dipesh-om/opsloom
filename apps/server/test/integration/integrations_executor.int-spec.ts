// Track O Task 14: IntegrationsService.execute against the mock server (scripts/mocks), real Vault, real ledger.
import { randomUUID } from 'node:crypto';
import { ErrorEnvelopeSchema, ExecuteResultSchema, IntegrationCallDTOSchema, type ConnectorInput, type OperationInput, PageSchema } from '@wb/types';
import type { Actor, TenantContext } from '../../src/common/request-context';
import { IntegrationsService } from '../../src/modules/integrations/integrations.service';
import { RATE_LIMIT_CONFIG } from '../../src/modules/ratelimit/ratelimit.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import {
  addRole,
  colReq,
  defineAttr,
  dropCreatedWorkspaces,
  makeCall,
  makeConnector,
  makeModule,
  makeOperation,
  makeRunningRunRaw,
  makeTable,
  makeWorkflowFixture,
  makeWorkspace,
  setColumnLevel,
  setGrant,
  setRoleKeys,
  suspend,
} from '../support/factories';
import { as, http } from '../support/http';
import { type Mocks, startMocks } from '../support/mocks';
import { SEED } from '../support/tokens';

const SECRET = 'sk_live_Zx9+q/w e!';
const user = (name: keyof typeof SEED.users, roles: string[], attributes: Record<string, unknown> = {}): Actor => ({ kind: 'user', userId: SEED.users[name], roles, attributes });
const ctxOf = (ws: string, actor: Actor): TenantContext => ({ workspaceId: ws, actor, requestId: `req-${randomUUID().slice(0, 8)}` });
const MY_REGION = { '==': [{ var: 'row.region' }, { var: 'actor.attributes.region' }] };

const OP_BASE: Partial<OperationInput> = { readOnly: true, inputs: [], outputMapping: {} };

describe('[integrations] executor against the mock server', () => {
  let t: TestApp;
  let mocks: Mocks;
  let svc: IntegrationsService;
  let ws: string;
  let tableId: string;
  let southRow: string;
  let northRow: string;
  const alice = () => ctxOf(ws, user('alice', ['owner']));
  const calls = async (): Promise<number> => (await adminSql<{ n: number }>(`select count(*)::int n from public.integration_calls where workspace_id = $1`, [ws]))[0].n;

  async function connectorWith(over: Partial<ConnectorInput>, secret?: string) {
    const c = await makeConnector(ws, { baseUrl: mocks.url, ...over });
    if (secret !== undefined) await as('alice').put(`/v1/connectors/${c.id}/secret`).send({ secret }).expect(204);
    return c;
  }
  const refOf = (c: { key: string }, o: { key: string }) => `${c.key}.${o.key}`;

  beforeAll(async () => {
    mocks = await startMocks();
    t = await createTestApp({ env: { INTEGRATIONS_ALLOW_PRIVATE: 'true' } });
    svc = t.app.get(IntegrationsService);
    ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member', dave: 'member' })).id;
    await defineAttr(ws, 'region', 'text');
    await adminSql(`update public.workspace_members set attributes = $1::jsonb where workspace_id = $2 and user_id = $3`, [JSON.stringify({ region: 'north' }), ws, SEED.users.dave]);
    for (const [role, u] of [['clerk', 'carol'], ['north_clerk', 'dave']] as const) {
      await addRole(ws, role, []);
      await setRoleKeys(ws, u, [role]);
    }
    const moduleId = (await makeModule(ws, 'alice', 'exec_mod')).id;
    const region = { choices: [{ value: 'north', label: 'North' }, { value: 'south', label: 'South' }] };
    const table = await makeTable(ws, 'alice', 'vendors', [colReq('text', { key: 'name' }), colReq('single_select', { key: 'region', options: region })], { moduleId, memberActions: null });
    tableId = table.id;
    await setGrant(ws, tableId, 'member', []);
    await setGrant(ws, tableId, 'clerk', ['view']);
    await setGrant(ws, tableId, 'north_clerk', ['view'], { view: MY_REGION });
    await setColumnLevel(ws, tableId, 'name', 'clerk', 'read');
    const post = async (values: Record<string, unknown>) => (await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values }).expect(201)).body.id as string;
    southRow = await post({ name: 'South Co', region: 'south' });
    northRow = await post({ name: 'North Co', region: 'north' });
  });
  afterEach(() => mocks.reset());
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
    await mocks?.close();
  });

  test('row_ref outside the caller\'s view scope is 404 not_found and not logged; an in-scope row runs', async () => {
    const c = await connectorWith({});
    const o = await makeOperation(c.id, { ...OP_BASE, key: 'reflect', path: '/echo' });
    const north = ctxOf(ws, user('dave', ['member', 'north_clerk'], { region: 'north' }));
    const before = await calls();
    await expect(svc.execute(north, { operation: refOf(c, o), inputs: {}, context: 'form_action', rowRef: { tableId, rowId: southRow } })).rejects.toMatchObject({ code: 'not_found' });
    await expect(svc.execute(ctxOf(ws, user('bob', ['member'])), { operation: refOf(c, o), inputs: {}, context: 'form_action', rowRef: { tableId, rowId: northRow } })).rejects.toMatchObject({ code: 'not_found' });
    await expect(svc.execute(alice(), { operation: refOf(c, o), inputs: {}, context: 'form_action', rowRef: { tableId, rowId: randomUUID() } })).rejects.toMatchObject({ code: 'not_found' });
    expect(await calls()).toBe(before);
    expect(await mocks.requests('/echo')).toHaveLength(0);
    const ok = await svc.execute(north, { operation: refOf(c, o), inputs: {}, context: 'form_action', rowRef: { tableId, rowId: northRow } });
    expect(ok.ok).toBe(true);
    expect(await calls()).toBe(before + 1);
    const [row] = await adminSql<{ row_id: string; table_id: string; actor_id: string; context: string }>(`select row_id, table_id, actor_id, context from public.integration_calls where id = $1`, [ok.call_id]);
    expect(row).toEqual({ row_id: northRow, table_id: tableId, actor_id: SEED.users.dave, context: 'form_action' });
  });

  test('default RunReadAccess: started_by, bound viewable row, or run rights; otherwise 404 and not logged', async () => {
    const c = await connectorWith({});
    const o = await makeOperation(c.id, { ...OP_BASE, key: 'reflect', path: '/echo' });
    const wf = await makeWorkflowFixture(ws, { status: 'published', transitions: [{ key: 'go', allowedRoles: ['member'] }] });
    const plain = await makeRunningRunRaw(ws, wf);
    const bound = await makeRunningRunRaw(ws, wf, { tableId, rowId: northRow });
    const mine = await makeRunningRunRaw(ws, wf);
    await adminSql(`update public.workflow_runs set started_by = $1 where id = $2`, [SEED.users.carol, mine.id]);
    const carol = ctxOf(ws, user('carol', ['member', 'clerk']));
    const north = ctxOf(ws, user('dave', ['member', 'north_clerk'], { region: 'north' }));
    const run = (ctx: TenantContext, runId: string) => svc.execute(ctx, { operation: refOf(c, o), inputs: {}, context: 'pre_call', runId });
    const bob = ctxOf(ws, user('bob', ['member']));
    const before = await calls();
    await expect(run(carol, plain.id)).rejects.toMatchObject({ code: 'not_found' }); // not hers, no row, no run rights
    await expect(run(bob, bound.id)).rejects.toMatchObject({ code: 'not_found' }); // cannot view the bound row
    await expect(run(bob, mine.id)).rejects.toMatchObject({ code: 'not_found' });
    expect(await calls()).toBe(before);
    expect((await run(carol, mine.id)).ok).toBe(true); // started by carol
    expect((await run(carol, bound.id)).ok).toBe(true); // clerk views the bound row
    expect((await run(north, bound.id)).ok).toBe(true);
    expect((await run(alice(), plain.id)).ok).toBe(true); // owner: every run right
    await expect(run(alice(), randomUUID())).rejects.toMatchObject({ code: 'not_found' });
  });

  test('169.254.169.254 is blocked even when private hosts are allowed', async () => {
    const meta = await makeConnector(ws, { baseUrl: 'http://169.254.169.254' });
    const mo = await makeOperation(meta.id, { ...OP_BASE, key: 'latest', path: '/latest/meta-data' });
    const r = await svc.execute(alice(), { operation: refOf(meta, mo), inputs: {}, context: 'test', test: true });
    expect(r).toMatchObject({ ok: false, status: null });
    expect(r.error).toMatch(/blocked|metadata|link-local|not allowed|private/i);
    const [logged] = await adminSql<{ ok: boolean; error: string }>(`select ok, error from public.integration_calls where id = $1`, [r.call_id]);
    expect(logged).toEqual({ ok: false, error: r.error });
  });

  test('[Review Focus 4] HTML 200, empty body, oversize body, cross-host redirect: logged ok=false with readable errors', async () => {
    const c = await connectorWith({});
    const cases: [string, string, RegExp | null][] = [
      ['html', '/echo/html', /isn't JSON/],
      ['empty', '/echo/empty', null],
      ['big', '/echo/big', /larger than 1024 KB/],
      ['other_host', '/echo/redirect-other-host', /redirect/i],
    ];
    for (const [key, path, err] of cases) {
      const o = await makeOperation(c.id, { ...OP_BASE, key, path, outputMapping: key === 'empty' ? {} : { city: '$.city' } });
      const r = await svc.execute(alice(), { operation: refOf(c, o), inputs: {}, context: 'test', test: true });
      expect(typeof r.call_id).toBe('string');
      if (err) {
        expect(r.ok).toBe(false);
        expect(r.error).toMatch(err);
        const [row] = await adminSql<{ ok: boolean }>(`select ok from public.integration_calls where id = $1`, [r.call_id]);
        expect(row.ok).toBe(false);
      }
    }
  });

  test('a secret from the Vault is sent as the api key header and masked everywhere it comes back', async () => {
    const c = await connectorWith({ authType: 'api_key_header', authConfig: { header: 'X-Api-Key' } }, SECRET);
    const o = await makeOperation(c.id, { ...OP_BASE, key: 'reflect', path: '/echo', outputMapping: { key: '$.headers.x-api-key' } });
    const r = await svc.execute(alice(), { operation: refOf(c, o), inputs: {}, context: 'test', test: true });
    expect(r.ok).toBe(true);
    const [sent] = (await mocks.requests('/echo')) as { headers: Record<string, string> }[];
    expect(sent.headers['x-api-key']).toBe(SECRET);
    expect(r.output).toEqual({ key: '•••' });
    expect((r.raw?.body as { headers: Record<string, string> }).headers['x-api-key']).toBe('•••');
    await expectNoSecretAnywhere(r);
  });

  test('api_key_query: the secret is in the request URL only; raw.url, output, error and ledger are scrubbed, also across a same-host redirect', async () => {
    const c = await connectorWith({ authType: 'api_key_query', authConfig: { param: 'key' } }, SECRET);
    const reflect = await makeOperation(c.id, { ...OP_BASE, key: 'reflect', path: '/echo', outputMapping: { key: '$.query.key', url: '$.path' } });
    const redirect = await makeOperation(c.id, { ...OP_BASE, key: 'redirect', path: '/echo/redirect', outputMapping: { key: '$.query.key' } });
    const fail = await makeOperation(c.id, { ...OP_BASE, key: 'fail', path: '/echo/fail', errorMessage: null });
    for (const o of [reflect, redirect]) {
      const r = await svc.execute(alice(), { operation: refOf(c, o), inputs: {}, context: 'test', test: true });
      expect(r.ok).toBe(true);
      expect((r.output as { key: string }).key).toBe('•••');
      expect(r.raw?.url).toContain('key=•••');
      await expectNoSecretAnywhere(r);
    }
    const reqs = (await mocks.requests('/echo')) as { query: Record<string, string> }[];
    expect(reqs.length).toBeGreaterThanOrEqual(2);
    for (const q of reqs) expect(q.query.key).toBe(SECRET);
    const f = await svc.execute(alice(), { operation: refOf(c, fail), inputs: {}, context: 'test', test: true });
    expect(f.ok).toBe(false);
    expect(f.status).toBe(500);
    await expectNoSecretAnywhere(f);
  });

  test('a redirect to another host is refused and the secret is never sent there', async () => {
    const c = await connectorWith({ authType: 'api_key_query', authConfig: { param: 'key' } }, SECRET);
    const o = await makeOperation(c.id, { ...OP_BASE, key: 'hop', path: '/echo/redirect-other-host' });
    const r = await svc.execute(alice(), { operation: refOf(c, o), inputs: {}, context: 'test', test: true });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/redirect/i);
    expect(await mocks.requests('/echo')).toHaveLength(0); // the target was never requested
    await expectNoSecretAnywhere(r);
  });

  test('getCall and findRecentCall read the ledger', async () => {
    const c = await connectorWith({});
    const o = await makeOperation(c.id, {
      ...OP_BASE,
      key: 'reflect',
      path: '/echo',
      query: { q: '{{inputs.q}}' },
      inputs: [{ key: 'q', label: 'Q', type: 'string', required: true }],
      outputMapping: { q: '$.query.q' },
    });
    const ref = refOf(c, o);
    const r = await svc.execute(alice(), { operation: ref, inputs: { q: 'a' }, context: 'pre_call' });
    const rec = await svc.getCall(alice(), r.call_id);
    expect(rec).toMatchObject({ id: r.call_id, workspaceId: ws, connectorKey: c.key, operationKey: o.key, actorId: SEED.users.alice, context: 'pre_call', ok: true, statusCode: 200, output: { q: 'a' }, inputs: { q: 'a' } });
    expect(await svc.getCall(alice(), randomUUID())).toBeNull();
    const q = { operation: ref, inputs: { q: 'a' }, actorId: SEED.users.alice, maxAgeMinutes: 5 };
    expect((await svc.findRecentCall(alice(), q))?.id).toBe(r.call_id);
    expect(await svc.findRecentCall(alice(), { ...q, inputs: { q: 'b' } })).toBeNull();
    expect(await svc.findRecentCall(alice(), { ...q, actorId: SEED.users.bob })).toBeNull();
    await adminSql(`update public.integration_calls set created_at = now() - interval '10 minutes' where id = $1`, [r.call_id]);
    expect(await svc.findRecentCall(alice(), q)).toBeNull();
    // never reusable: a truncated placeholder, a scrubbed output, another context, another actor than the caller
    const base = { operation_id: o.id, connector_key: c.key, operation_key: o.key, actor_id: SEED.users.alice, inputs: { q: 'z' }, context: 'pre_call' };
    const fresh = { operation: ref, inputs: { q: 'z' }, actorId: SEED.users.alice, maxAgeMinutes: 5 };
    await makeCall(ws, { ...base, output: { truncated: true, bytes: 99999 } });
    await makeCall(ws, { ...base, output: { key: '•••' } });
    await makeCall(ws, { ...base, context: 'form_action', output: { q: 'z' } });
    expect(await svc.findRecentCall(alice(), fresh)).toBeNull();
    const good = await makeCall(ws, { ...base, output: { q: 'z' } });
    expect((await svc.findRecentCall(alice(), fresh))?.id).toBe(good);
    expect(await svc.findRecentCall(ctxOf(ws, user('bob', ['member'])), fresh)).toBeNull();
  });

  test('service identities are logged with a null actor', async () => {
    const c = await connectorWith({});
    const o = await makeOperation(c.id, { ...OP_BASE, key: 'reflect', path: '/echo' });
    const r = await svc.execute(ctxOf(ws, { kind: 'workflow', userId: null, roles: [], attributes: {} }), { operation: refOf(c, o), inputs: {}, context: 'post_action', idempotencyKey: 'job-null-actor' });
    const [row] = await adminSql<{ actor_id: string | null }>(`select actor_id from public.integration_calls where id = $1`, [r.call_id]);
    expect(row.actor_id).toBeNull();
  });

  /** The secret (plain, encoded) is nowhere in the result or in any ledger row of the workspace. */
  async function expectNoSecretAnywhere(r: unknown): Promise<void> {
    const form = new URLSearchParams({ s: SECRET }).toString().slice(2);
    const needles = [SECRET, encodeURIComponent(SECRET), form];
    const text = JSON.stringify(r);
    for (const n of needles) expect(text.includes(n)).toBe(false);
    const rows = await adminSql<{ t: string }>(`select integration_calls::text t from public.integration_calls where workspace_id = $1`, [ws]);
    for (const row of rows) for (const n of needles) expect(row.t.includes(n)).toBe(false);
  }
});

describe('[integrations] executor with private hosts not allowed', () => {
  let t: TestApp;
  let ws: string;
  beforeAll(async () => {
    t = await createTestApp({ env: { INTEGRATIONS_ALLOW_PRIVATE: 'false' } });
    ws = (await makeWorkspace('alice')).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('127.0.0.1 is blocked and logged ok=false with the guard message; nothing is requested', async () => {
    const mocks = await startMocks();
    try {
      for (const baseUrl of [mocks.url.replace('http:', 'https:'), 'https://10.0.0.1', 'https://[::1]:9', mocks.url]) {
        const c = await makeConnector(ws, { baseUrl });
        const o = await makeOperation(c.id, { ...OP_BASE, key: 'reflect', path: '/echo' });
        const r = await t.app.get(IntegrationsService).execute(ctxOf(ws, user('alice', ['owner'])), { operation: `${c.key}.${o.key}`, inputs: {}, context: 'test', test: true });
        expect(r).toMatchObject({ ok: false, status: null });
        // https targets reach the private-range check; the plain-http one is refused by the scheme check
        expect(r.error).toMatch(baseUrl.startsWith('https:') ? /^Blocked (private|loopback|unique-local|link-local|unspecified) address / : /^Only https/);
        const [row] = await adminSql<{ ok: boolean; error: string }>(`select ok, error from public.integration_calls where id = $1`, [r.call_id]);
        expect(row).toEqual({ ok: false, error: r.error });
      }
      expect(await mocks.requests('/echo')).toHaveLength(0);
    } finally {
      await mocks.close();
    }
  });
});

// Track O Task 16: POST /v1/integrations/execute and GET /v1/connectors/:id/calls over HTTP.
describe('[integrations] execute endpoint', () => {
  let t: TestApp;
  let mocks: Mocks;
  let ws: string;
  let connectorId: string;
  let connectorKey: string;
  let EXEC: { workspace_id: string; operation: string; inputs: Record<string, unknown> };
  const E = '/v1/integrations/execute';
  const expectError = (r: { status: number; body: unknown }, status: number, code: string) => {
    expect(r.status).toBe(status);
    expect(ErrorEnvelopeSchema.parse(r.body).code).toBe(code);
  };

  beforeAll(async () => {
    mocks = await startMocks();
    t = await createTestApp({ env: { INTEGRATIONS_ALLOW_PRIVATE: 'true' } });
    ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member' })).id;
    await addRole(ws, 'monitor', ['monitor_runs']);
    await setRoleKeys(ws, 'carol', ['monitor']);
    const c = await makeConnector(ws, { baseUrl: mocks.url, authType: 'api_key_query', authConfig: { param: 'api_key' } });
    await as('alice').put(`/v1/connectors/${c.id}/secret`).send({ secret: 'k3y-http-secret' }).expect(204);
    connectorId = c.id;
    connectorKey = c.key;
    const ping = await makeOperation(c.id, { ...OP_BASE, key: 'ping', path: '/echo', inputs: [{ key: 'pin', label: 'Pin', type: 'string', required: true }], query: { pin: '{{inputs.pin}}' }, outputMapping: { q: '$.query.pin' } });
    await makeOperation(c.id, { ...OP_BASE, key: 'fail', path: '/echo/fail' });
    EXEC = { workspace_id: ws, operation: `${c.key}.${ping.key}`, inputs: { pin: '560001' } };
  });
  afterEach(() => mocks.reset());
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
    await mocks?.close();
  });

  test('HTTP codes', async () => {
    expectError(await as('alice').post(E).set('content-type', 'text/plain').send('{}'), 415, 'unsupported_media_type');
    expectError(await as('alice').post(E).set('content-type', 'application/x-www-form-urlencoded').send('a=1'), 415, 'unsupported_media_type');
    expectError(await as('alice').post(E).send([1]), 400, 'bad_request');
    expectError(await as('alice').post(E).send({ ...EXEC, extra: 1 }), 400, 'bad_request');
    expectError(await as('alice').post(E).send({ workspace_id: ws }), 400, 'bad_request');
    expectError(await as('alice').post(E).set('content-type', 'application/json').send('{nope'), 400, 'bad_request');
    expectError(await http().post(E).send(EXEC), 401, 'unauthenticated');
    expectError(await as('zed').post(E).send(EXEC), 404, 'not_found'); // zed is not in this workspace: no existence leak
    expectError(await as('alice').post(E).send({ ...EXEC, workspace_id: '00000000-0000-0000-0000-000000000000' }), 404, 'not_found');
    expectError(await as('bob').post(E).send({ ...EXEC, test: true }), 403, 'missing_permission');
    expectError(await as('alice').post(E).send({ ...EXEC, operation: 'mock.nope' }), 404, 'not_found');
    expectError(await as('alice').post(E).send({ ...EXEC, inputs: { pin: 5 } }), 422, 'type_mismatch');
  });

  test('a charset parameter on application/json is accepted; a member runs a non-test call, logged as form_action', async () => {
    const r = await as('bob').post(E).set('content-type', 'application/json; charset=utf-8').send(JSON.stringify(EXEC)).expect(200);
    const body = ExecuteResultSchema.parse(r.body);
    expect(body).toMatchObject({ ok: true, status: 200, output: { q: '560001' } });
    expect(body.raw).toBeUndefined();
    const [row] = await adminSql<{ context: string; actor_id: string }>(`select context, actor_id from public.integration_calls where id = $1`, [body.call_id]);
    expect(row).toEqual({ context: 'form_action', actor_id: SEED.users.bob });
  });

  test('context, row_ref and run_id are mapped; test: true forces the test context', async () => {
    const v = await as('alice').post(E).send({ ...EXEC, context: 'verification' }).expect(200);
    const t1 = await as('alice').post(E).send({ ...EXEC, context: 'verification', test: true }).expect(200);
    const ctxOf2 = async (id: string) => (await adminSql<{ context: string }>(`select context from public.integration_calls where id = $1`, [id]))[0].context;
    expect(await ctxOf2(v.body.call_id)).toBe('verification');
    expect(await ctxOf2(t1.body.call_id)).toBe('test');
    expectError(await as('alice').post(E).send({ ...EXEC, run_id: '00000000-0000-0000-0000-000000000000' }), 404, 'not_found');
    expectError(await as('alice').post(E).send({ ...EXEC, row_ref: { table_id: '00000000-0000-0000-0000-000000000000', row_id: '00000000-0000-0000-0000-000000000000' } }), 404, 'not_found');
  });

  test('upstream failure still answers 200 with ok false', async () => {
    const r = await as('alice').post(E).send({ ...EXEC, operation: `${connectorKey}.fail`, inputs: {} }).expect(200);
    const body = ExecuteResultSchema.parse(r.body);
    expect(body.ok).toBe(false);
    expect(body.status).toBe(500);
    expect(JSON.stringify(body)).not.toContain('k3y-http-secret');
  });

  test('an options call runs only read-only operations; other contexts still run a write operation', async () => {
    await makeOperation(connectorId, { ...OP_BASE, key: 'writer', path: '/echo', readOnly: false, method: 'POST' });
    const write = { ...EXEC, operation: `${connectorKey}.writer`, inputs: {} };
    expectError(await as('alice').post(E).send({ ...write, context: 'options' }), 400, 'bad_request');
    expect(await mocks.requests()).toHaveLength(0); // refused before anything was sent
    expect(ExecuteResultSchema.parse((await as('alice').post(E).send({ ...write, context: 'form_action' })).body).ok).toBe(true);
    expect(ExecuteResultSchema.parse((await as('alice').post(E).send({ ...EXEC, context: 'options' }).expect(200)).body).ok).toBe(true);
  });

  test('raw only for test: true, with the api key masked in the URL', async () => {
    const plain = ExecuteResultSchema.parse((await as('alice').post(E).send(EXEC).expect(200)).body);
    expect(plain.raw).toBeUndefined();
    const tested = ExecuteResultSchema.parse((await as('alice').post(E).send({ ...EXEC, test: true }).expect(200)).body);
    expect(tested.raw?.url).toContain('api_key=•••');
    expect(tested.raw?.url).not.toContain('k3y-http-secret');
    expect(JSON.stringify(tested)).not.toContain('k3y-http-secret');
  });

  test('the ledger lists this connector\'s calls newest first, pages with before/limit; bob (no permission) is 403', async () => {
    const other = await makeConnector(ws, { baseUrl: mocks.url });
    await makeOperation(other.id, { ...OP_BASE, key: 'other_op', path: '/echo' });
    await as('alice').post(E).send({ ...EXEC, operation: `${other.key}.other_op`, inputs: {} }).expect(200);
    await adminSql(`delete from public.integration_calls where workspace_id = $1 and connector_key = $2`, [ws, connectorKey]);
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push(ExecuteResultSchema.parse((await as('alice').post(E).send(EXEC).expect(200)).body).call_id);
    const url = `/v1/connectors/${connectorId}/calls`;
    const all = PageSchema(IntegrationCallDTOSchema).parse((await as('alice').get(url).expect(200)).body);
    expect(all.items.map((i) => i.id)).toEqual([...ids].reverse());
    expect(all.nextCursor).toBeNull();
    expect(all.items.every((i) => i.connectorKey === connectorKey)).toBe(true);
    const p1 = PageSchema(IntegrationCallDTOSchema).parse((await as('alice').get(url).query({ limit: 2 }).expect(200)).body);
    expect(p1.items).toHaveLength(2);
    expect(p1.nextCursor).not.toBeNull();
    const p2 = PageSchema(IntegrationCallDTOSchema).parse((await as('alice').get(url).query({ limit: 2, before: p1.nextCursor! }).expect(200)).body);
    expect([...p1.items, ...p2.items].map((i) => i.id)).toEqual([...ids].reverse());
    expect(p2.nextCursor).toBeNull();
    // other LedgerQuery fields are accepted and ignored
    expect((await as('alice').get(url).query({ status: 'failed', kind: 'x', run: 'y' }).expect(200)).body.items).toHaveLength(3);
    // monitor_runs alone is enough; a plain member is refused
    await as('carol').get(url).expect(200);
    expectError(await as('bob').get(url), 403, 'missing_permission');
    expectError(await as('alice').get(url).query({ limit: 201 }), 422, 'validation_failed');
    expectError(await as('alice').get(url).query({ before: 'garbage' }), 400, 'invalid_cursor');
    expectError(await as('zed').get(url), 404, 'not_found');
  });
});

// Track O Task 16 review fixes: api rate bucket, suspended members, contexts, row/run pass-through, ledger scoping.
describe('[integrations] execute endpoint review fixes', () => {
  let t: TestApp;
  let mocks: Mocks;
  let ws: string;
  let tableId: string;
  let rowId: string;
  let ref: string;
  let connectorKey: string;
  const E = '/v1/integrations/execute';
  const ledger = async (w = ws) => (await adminSql<{ n: number }>(`select count(*)::int n from public.integration_calls where workspace_id = $1`, [w]))[0].n;

  beforeAll(async () => {
    mocks = await startMocks();
    t = await createTestApp({ env: { INTEGRATIONS_ALLOW_PRIVATE: 'true' }, providers: [{ provide: RATE_LIMIT_CONFIG, useValue: { capacity: 600, refillPerMinute: 600 } }] });
    ws = (await makeWorkspace('alice', { bob: 'member', erin: 'member' })).id;
    const c = await makeConnector(ws, { baseUrl: mocks.url });
    const o = await makeOperation(c.id, { ...OP_BASE, key: 'reflect', path: '/echo' });
    connectorKey = c.key;
    ref = `${c.key}.${o.key}`;
    const moduleId = (await makeModule(ws, 'alice', 'fix_mod')).id;
    tableId = (await makeTable(ws, 'alice', 'fixvendors', [colReq('text', { key: 'name' })], { moduleId, memberActions: null })).id;
    await setGrant(ws, tableId, 'member', []);
    rowId = (await as('alice').post(`/v1/tables/${tableId}/rows`).send({ values: { name: 'A' } }).expect(201)).body.id as string;
  });
  afterEach(() => mocks.reset());
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
    await mocks?.close();
  });

  test('the global api bucket applies: an exhausted bucket answers 429 rate_limited with Retry-After', async () => {
    await t.close();
    t = await createTestApp({ env: { INTEGRATIONS_ALLOW_PRIVATE: 'true' }, providers: [{ provide: RATE_LIMIT_CONFIG, useValue: { capacity: 3, refillPerMinute: 1 } }] });
    const w = (await makeWorkspace('alice')).id;
    const c = await makeConnector(w, { baseUrl: mocks.url });
    const o = await makeOperation(c.id, { ...OP_BASE, key: 'reflect', path: '/echo' });
    const body = { workspace_id: w, operation: `${c.key}.${o.key}`, inputs: {} };
    for (let i = 0; i < 3; i++) await as('alice').post(E).send(body).expect(200);
    const r = await as('alice').post(E).send(body);
    expect(r.status).toBe(429);
    expect(r.body.code).toBe('rate_limited');
    expect(r.body.details.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(Number(r.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    // restore the default-limit app for the remaining tests
    await t.close();
    t = await createTestApp({ env: { INTEGRATIONS_ALLOW_PRIVATE: 'true' } });
  });

  test('a suspended member is 403 suspended', async () => {
    await suspend(ws, 'erin');
    const r = await as('erin').post(E).send({ workspace_id: ws, operation: ref, inputs: {} });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('suspended');
  });

  test('pre_call, post_action and test are not browser contexts: 400 bad_request', async () => {
    for (const context of ['pre_call', 'post_action', 'test']) {
      const r = await as('alice').post(E).send({ workspace_id: ws, operation: ref, inputs: {}, context });
      expect(r.status).toBe(400);
      expect(r.body.code).toBe('bad_request');
    }
  });

  test('a real row the caller cannot view is 404 and not logged; a viewable row and a run pass through to the ledger', async () => {
    const before = await ledger();
    const hidden = await as('bob').post(E).send({ workspace_id: ws, operation: ref, inputs: {}, row_ref: { table_id: tableId, row_id: rowId } });
    expect(hidden.status).toBe(404);
    expect(hidden.body.code).toBe('not_found');
    expect(await ledger()).toBe(before);
    const shown = await as('alice').post(E).send({ workspace_id: ws, operation: ref, inputs: {}, row_ref: { table_id: tableId, row_id: rowId } }).expect(200);
    const [row] = await adminSql<{ table_id: string; row_id: string }>(`select table_id, row_id from public.integration_calls where id = $1`, [shown.body.call_id]);
    expect(row).toEqual({ table_id: tableId, row_id: rowId });
    const wf = await makeWorkflowFixture(ws, { status: 'published', transitions: [{ key: 'go', allowedRoles: ['member'] }] });
    const run = await makeRunningRunRaw(ws, wf);
    const withRun = await as('alice').post(E).send({ workspace_id: ws, operation: ref, inputs: {}, run_id: run.id }).expect(200);
    const [r2] = await adminSql<{ run_id: string }>(`select run_id from public.integration_calls where id = $1`, [withRun.body.call_id]);
    expect(r2.run_id).toBe(run.id);
  });

  test('the calls ledger follows the connector, not its key: a renamed key and a new connector with the old key see only their own calls', async () => {
    const oldKey = `${connectorKey}`;
    const a = await makeConnector(ws, { baseUrl: mocks.url, key: 'scope_a' });
    await makeOperation(a.id, { ...OP_BASE, key: 'reflect', path: '/echo' });
    await as('alice').post(E).send({ workspace_id: ws, operation: 'scope_a.reflect', inputs: {} }).expect(200);
    await as('alice').patch(`/v1/connectors/${a.id}`).send({ key: 'scope_a2' }).expect(200);
    await as('alice').post(E).send({ workspace_id: ws, operation: 'scope_a2.reflect', inputs: {} }).expect(200);
    const b = await makeConnector(ws, { baseUrl: mocks.url, key: 'scope_a' });
    await makeOperation(b.id, { ...OP_BASE, key: 'reflect', path: '/echo' });
    await as('alice').post(E).send({ workspace_id: ws, operation: 'scope_a.reflect', inputs: {} }).expect(200);
    const listA = (await as('alice').get(`/v1/connectors/${a.id}/calls`).expect(200)).body.items as { connectorKey: string }[];
    const listB = (await as('alice').get(`/v1/connectors/${b.id}/calls`).expect(200)).body.items as { connectorKey: string }[];
    expect(listA.map((i) => i.connectorKey).sort()).toEqual(['scope_a', 'scope_a2']);
    expect(listB.map((i) => i.connectorKey)).toEqual(['scope_a']);
    expect(oldKey).toBeTruthy();
  });
});
