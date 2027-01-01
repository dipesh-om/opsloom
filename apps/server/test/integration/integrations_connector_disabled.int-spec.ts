// SP-CB-02: a connector can be created switched off (`enabled: false`) and switched on later; a switched-off connector runs nothing.
import { randomUUID } from 'node:crypto';
import { ConnectorDTOSchema, type ConnectorInput } from '@wb/types';
import type { TenantContext } from '../../src/common/request-context';
import { IntegrationsService } from '../../src/modules/integrations/integrations.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeOperation, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { type Mocks, startMocks } from '../support/mocks';

const svcCtx = (ws: string): TenantContext => ({ workspaceId: ws, actor: { kind: 'workflow', userId: null, roles: [], attributes: {} }, requestId: `req-${randomUUID().slice(0, 8)}` });

describe('[integrations] a connector can be switched off (SP-CB-02)', () => {
  let t: TestApp;
  let mocks: Mocks;
  let svc: IntegrationsService;
  let ws: string;
  const input = (key: string, extra: Partial<ConnectorInput> = {}): ConnectorInput => ({ key, name: key, description: null, baseUrl: mocks.url, authType: 'none', authConfig: {}, defaultHeaders: {}, timeoutMs: 5000, ...extra });
  const create = async (key: string, extra: Partial<ConnectorInput> = {}) => ConnectorDTOSchema.parse((await as('alice').post(`/v1/workspaces/${ws}/connectors`).send(input(key, extra)).expect(201)).body);
  const withOperation = async (connectorId: string) => makeOperation(connectorId, { key: 'pin', path: '/pincode', readOnly: true, inputs: [], outputMapping: {} });
  const call = (ref: string) => svc.execute(svcCtx(ws), { operation: ref, inputs: {}, context: 'pre_call' });
  const calls = async () => (await adminSql<{ n: number }>('select count(*)::int n from public.integration_calls where workspace_id = $1', [ws]))[0]!.n;
  const audit = (action: string, id: string) => adminSql<{ data: Record<string, unknown> }>('select data from public.audit_log where workspace_id = $1 and action = $2 and target_id = $3', [ws, action, id]);

  beforeAll(async () => {
    mocks = await startMocks();
    t = await createTestApp({ env: { INTEGRATIONS_ALLOW_PRIVATE: 'true' } });
    svc = t.app.get(IntegrationsService);
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
    await mocks?.close();
  });

  test('a connector is on unless created off; the flag is in the list and the read', async () => {
    const on = await create('on_by_default');
    expect(on.enabled).toBe(true);
    const off = await create('made_off', { enabled: false });
    expect(off.enabled).toBe(false);
    expect(ConnectorDTOSchema.parse((await as('alice').get(`/v1/connectors/${off.id}`).expect(200)).body).enabled).toBe(false);
    const list = (await as('alice').get(`/v1/workspaces/${ws}/connectors`).expect(200)).body as { key: string; enabled: boolean }[];
    expect(list.filter((c) => ['on_by_default', 'made_off'].includes(c.key)).map((c) => [c.key, c.enabled]).sort()).toEqual([['made_off', false], ['on_by_default', true]]);
    expect((await audit('connector.created', off.id))[0]!.data).toMatchObject({ key: 'made_off', enabled: false });
  });

  test('a switched-off connector runs nothing: refused 409 before any request, no call row; switching it on lets the same call through', async () => {
    const c = await create('gated', { enabled: false });
    const op = await withOperation(c.id);
    const ref = `${c.key}.${op.key}`;
    await mocks.reset();
    await expect(call(ref)).rejects.toMatchObject({ code: 'conflict', details: { reason: 'connector_disabled' } });
    expect(await mocks.requests('/pincode')).toHaveLength(0);
    expect(await calls()).toBe(0);

    await as('alice').patch(`/v1/connectors/${c.id}`).send({ enabled: true }).expect(200);
    await call(ref);
    expect(await mocks.requests('/pincode')).toHaveLength(1);

    await as('alice').patch(`/v1/connectors/${c.id}`).send({ enabled: false }).expect(200);
    await expect(call(ref)).rejects.toMatchObject({ code: 'conflict' });
    expect(await mocks.requests('/pincode')).toHaveLength(1);
    expect((await audit('connector.enabled', c.id)).length).toBe(1);
    expect((await audit('connector.disabled', c.id)).length).toBe(1);
  });

  test('toggling needs manage_integrations; other edits keep the state; the secret is not touched by a toggle', async () => {
    const c = await create('keeps_state', { enabled: false, authType: 'bearer' });
    await as('alice').put(`/v1/connectors/${c.id}/secret`).send({ secret: 'sk_test_fictional_1' }).expect(204);
    await as('bob').patch(`/v1/connectors/${c.id}`).send({ enabled: true }).expect(403);
    expect(ConnectorDTOSchema.parse((await as('alice').get(`/v1/connectors/${c.id}`).expect(200)).body).enabled).toBe(false);
    const renamed = ConnectorDTOSchema.parse((await as('alice').patch(`/v1/connectors/${c.id}`).send({ name: 'Renamed' }).expect(200)).body);
    expect([renamed.enabled, renamed.hasSecret]).toEqual([false, true]);
    const on = ConnectorDTOSchema.parse((await as('alice').patch(`/v1/connectors/${c.id}`).send({ enabled: true }).expect(200)).body);
    expect([on.enabled, on.hasSecret]).toEqual([true, true]);
  });

  test('a non-boolean flag is a 422', async () => {
    await as('alice').post(`/v1/workspaces/${ws}/connectors`).send(input('bad_flag', { enabled: 'no' as never })).expect(422);
  });

  test('the browser contexts (test panel, option lists, form actions) are refused too, with the reason, and nothing is logged', async () => {
    const c = await create('off_http', { enabled: false });
    const o = await withOperation(c.id);
    const ref = `${c.key}.${o.key}`;
    const before = await calls();
    for (const context of ['test', 'options', 'form_action'] as const) {
      const mode = context === 'test' ? { test: true } : { context };
      const r = await as('alice').post('/v1/integrations/execute').send({ workspace_id: ws, operation: ref, inputs: {}, ...mode });
      expect([context, r.status, r.body.code, r.body.details?.reason]).toEqual([context, 409, 'conflict', 'connector_disabled']);
    }
    expect(await calls()).toBe(before);
  });
});
