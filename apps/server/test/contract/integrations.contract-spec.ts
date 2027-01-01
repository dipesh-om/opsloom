import { createHmac } from 'node:crypto';
import { PaymentConnectorDtoSchema, PaymentTerminalDtoSchema, ConnectorDTOSchema, ErrorEnvelopeSchema, ExecuteResultSchema, IntegrationCallDTOSchema, IntegrationOperationSchema, PageSchema } from '@wb/types';
import { z } from 'zod';
import { createTestApp, type TestApp } from '../support/app';
import { dropCreatedWorkspaces, makeCall, makeConnector, makeOperation, makeWorkspace } from '../support/factories';
import { as, http } from '../support/http';
import { type Mocks, startMocks } from '../support/mocks';

describe('[integrations] contracts', () => {
  let t: TestApp;
  let ws: string;
  let mocks: Mocks;
  beforeAll(async () => {
    mocks = await startMocks();
    t = await createTestApp({ env: { INTEGRATIONS_ALLOW_PRIVATE: 'true', CASHFREE_SANDBOX_API_BASE: `${mocks.url}/cashfree-sandbox/pg`, BUILDER_URL: 'https://builder.example.test' } });
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
    await mocks?.close();
  });

  test('connector and operation endpoints match ConnectorDTO / IntegrationOperation', async () => {
    const created = await as('alice')
      .post(`/v1/workspaces/${ws}/connectors`)
      .send({ key: 'contract_api', name: 'Contract', description: 'd', baseUrl: 'https://api.contract.test', authType: 'bearer', authConfig: {}, defaultHeaders: {}, timeoutMs: 3000 });
    expect(created.status).toBe(201);
    const c = ConnectorDTOSchema.parse(created.body);

    const list = await as('bob').get(`/v1/workspaces/${ws}/connectors`);
    expect(list.status).toBe(200);
    expect(z.array(ConnectorDTOSchema).parse(list.body).map((x) => x.id)).toContain(c.id);

    const patched = await as('alice').patch(`/v1/connectors/${c.id}`).send({ name: 'Renamed' });
    expect(patched.status).toBe(200);
    expect(ConnectorDTOSchema.parse(patched.body).name).toBe('Renamed');

    expect((await as('alice').put(`/v1/connectors/${c.id}/secret`).send({ secret: 'tok' })).status).toBe(204);
    expect(ConnectorDTOSchema.parse((await as('bob').get(`/v1/connectors/${c.id}`)).body).hasSecret).toBe(true);

    const op = await as('alice').post(`/v1/connectors/${c.id}/operations`).send({
      key: 'ping', name: 'Ping', description: null, method: 'GET', path: '/ping', query: {}, headers: {}, body: null, inputs: [],
      outputMapping: {}, outputSchema: null, successCondition: null, errorMessage: null, readOnly: true, idempotent: false,
    });
    expect(op.status).toBe(201);
    const o = IntegrationOperationSchema.parse(op.body);
    expect(o.idempotent).toBe(true); // readOnly: true implies idempotent: true, even though the request said false
    const ops = await as('bob').get(`/v1/connectors/${c.id}/operations`);
    expect(z.array(IntegrationOperationSchema).parse(ops.body).map((x) => x.id)).toContain(o.id);
    const po = await as('alice').patch(`/v1/operations/${o.id}`).send({ name: 'Ping 2' });
    expect(po.status).toBe(200);
    expect(IntegrationOperationSchema.parse(po.body).name).toBe('Ping 2');

    expect((await as('alice').delete(`/v1/operations/${o.id}`)).status).toBe(204);
    expect((await as('alice').delete(`/v1/connectors/${c.id}/secret`)).status).toBe(204);
    expect((await as('alice').delete(`/v1/connectors/${c.id}`)).status).toBe(204);
  });

  test('integration errors match ErrorEnvelope', async () => {
    const c = await makeConnector(ws);
    for (const r of [
      await as('alice').post(`/v1/workspaces/${ws}/connectors`).send({ key: 'Bad Key' }),
      await as('alice').post(`/v1/workspaces/${ws}/connectors`).send({ key: 'bad_url', name: 'x', description: null, baseUrl: 'ftp://x', authType: 'none', authConfig: {}, defaultHeaders: {}, timeoutMs: 1000 }),
      await as('bob').put(`/v1/connectors/${c.id}/secret`).send({ secret: 'x' }),
      await as('alice').put(`/v1/connectors/${c.id}/secret`).send({ secret: '' }),
      await as('alice').get('/v1/connectors/00000000-0000-0000-0000-000000000000'),
      await as('alice').patch('/v1/operations/00000000-0000-0000-0000-000000000000').send({ name: 'x' }),
    ]) {
      expect(r.status).toBeGreaterThanOrEqual(400);
      expect(() => ErrorEnvelopeSchema.parse(r.body)).not.toThrow();
    }
  });

  test('execute and the calls ledger match ExecuteResult / Page<IntegrationCallDTO>', async () => {
    const c = await makeConnector(ws);
    const op = await makeOperation(c.id, { key: 'ping' });
    const callId = await makeCall(ws, { operation_id: op.id, connector_key: c.key, operation_key: 'ping', actor_id: null });
    const page = await as('alice').get(`/v1/connectors/${c.id}/calls`);
    expect(page.status).toBe(200);
    const parsed = PageSchema(IntegrationCallDTOSchema).parse(page.body);
    expect(parsed.items.map((i) => i.id)).toEqual([callId]);
    // an execute refusal is an ErrorEnvelope; nothing ran, so there is no ExecuteResult to match here (the int suite covers 200s)
    const refused = await as('alice').post('/v1/integrations/execute').send({ workspace_id: ws, operation: `${c.key}.nope`, inputs: {} });
    expect(refused.status).toBe(404);
    expect(() => ErrorEnvelopeSchema.parse(refused.body)).not.toThrow();
    expect(ExecuteResultSchema.safeParse({ call_id: '', ok: false, status: null, output: null, error: 'x' }).success).toBe(true);
    const denied = await as('bob').get(`/v1/connectors/${c.id}/calls`);
    expect(denied.status).toBe(403);
    expect(() => ErrorEnvelopeSchema.parse(denied.body)).not.toThrow();
  });

  test('POST /v1/integrations/webhooks/:connectorId answers {ok: true} (and the standard error envelope otherwise)', async () => {
    const inst = await as('alice').post(`/v1/workspaces/${ws}/payments/connectors`).send({ provider: 'razorpay', environment: 'sandbox', name: 'Contract hook', keyId: 'rzp_test_ContractHook1', secret: 'rzp-secret-1' });
    expect(inst.status).toBe(201);
    const url = `/v1/integrations/webhooks/${inst.body.id}`;
    const body = JSON.stringify({ event: 'payment_link.unknown', payload: {} });
    const sig = createHmac('sha256', inst.body.webhook.secret as string).update(body).digest('hex');
    const ok = await http().post(url).set('content-type', 'application/json').set('x-razorpay-signature', sig).send(body);
    expect([ok.status, z.object({ ok: z.literal(true) }).strict().parse(ok.body)]).toEqual([200, { ok: true }]);
    for (const r of [await http().post(url).set('content-type', 'application/json').send(body), await http().post('/v1/integrations/webhooks/not-a-uuid').send(body)]) {
      expect(() => ErrorEnvelopeSchema.parse(r.body)).not.toThrow();
    }
  });

  test('payment connector endpoints match PaymentConnectorDto and the install result', async () => {
    const t2 = await as('alice')
      .post(`/v1/workspaces/${ws}/payments/connectors`)
      .send({ provider: 'razorpay', environment: 'sandbox', name: 'Contract pay', keyId: 'rzp_test_Contract0001', secret: 'rzp-secret-1' });
    expect(t2.status).toBe(201);
    const installed = PaymentConnectorDtoSchema.extend({ webhook: z.object({ url: z.string(), secret: z.string().optional() }) }).parse(t2.body);
    expect(installed.webhook.secret).toBeDefined();
    const list = await as('alice').get(`/v1/workspaces/${ws}/payments/connectors`);
    expect(z.array(PaymentConnectorDtoSchema).parse(list.body).map((x) => x.id)).toContain(installed.id);
    const rot = await as('alice').post(`/v1/workspaces/${ws}/payments/connectors/${installed.id}/webhook-secret`).send({});
    expect(rot.status).toBe(201);
    expect(z.object({ url: z.string(), secret: z.string() }).parse(rot.body).url).toBe(installed.webhook.url);
    expect((await as('alice').put(`/v1/workspaces/${ws}/payments/connectors/${installed.id}/secret`).send({ secret: 'rzp-secret-2' })).status).toBe(204);
    for (const r of [
      await as('bob').get(`/v1/workspaces/${ws}/payments/connectors`),
      await as('alice').post(`/v1/workspaces/${ws}/payments/connectors`).send({ provider: 'razorpay', environment: 'live', name: 'x', keyId: 'rzp_live_x1234567', secret: 's' }),
      await as('alice').patch(`/v1/connectors/${installed.id}`).send({ name: 'x' }),
      await as('alice').delete(`/v1/workspaces/${ws}/payments/connectors/not-a-uuid`),
    ]) {
      expect(ErrorEnvelopeSchema.safeParse(r.body).success).toBe(true);
    }
    expect((await as('alice').delete(`/v1/workspaces/${ws}/payments/connectors/${installed.id}`)).status).toBe(204);
  });

  test('terminal endpoints match PaymentTerminalDto and the error envelope', async () => {
    const kid = 'CFcontract0001';
    const inst = await as('alice').post(`/v1/workspaces/${ws}/payments/connectors`).send({ provider: 'cashfree', environment: 'sandbox', name: 'CF contract', keyId: kid, secret: 'cf-secret-1' });
    expect(inst.status).toBe(201);
    const T = `/v1/workspaces/${ws}/payments/terminals`;
    await fetch(`${mocks.url}/__mock/cashfree/terminals`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cf_terminal_id: 'cfcontract1', client_id: kid, terminal_status: 'ACTIVE' }) });
    const imported = await as('alice').post(`${T}/import`).send({ connectorId: inst.body.id, cfTerminalId: 'cfcontract1' });
    expect(imported.status).toBe(201);
    const term = PaymentTerminalDtoSchema.parse(imported.body);
    const list = await as('alice').get(T);
    expect(list.status).toBe(200);
    expect(z.array(PaymentTerminalDtoSchema).parse(list.body).map((x) => x.id)).toContain(term.id);
    const synced = await as('alice').post(`${T}/${term.id}/sync`).send({});
    expect(synced.status).toBe(200);
    expect(PaymentTerminalDtoSchema.parse(synced.body).id).toBe(term.id);
    for (const r of [
      await as('bob').get(T),
      await as('alice').post(`${T}/import`).send({ cfTerminalId: 'x' }),
      await as('alice').patch(`${T}/${term.id}`).send({ tableId: 'nope' }),
      await as('alice').patch(`${T}/${term.id}`).send({ tableId: '00000000-0000-4000-8000-000000000001', rowId: '00000000-0000-4000-8000-000000000002' }),
      await as('alice').post(`${T}/00000000-0000-4000-8000-000000000003/sync`).send({}),
    ]) {
      expect(ErrorEnvelopeSchema.safeParse(r.body).success).toBe(true);
    }
    expect((await as('alice').delete(`${T}/${term.id}`)).status).toBe(204);
    expect(ErrorEnvelopeSchema.safeParse((await as('alice').delete(`${T}/${term.id}`)).body).success).toBe(true);
  });
});
