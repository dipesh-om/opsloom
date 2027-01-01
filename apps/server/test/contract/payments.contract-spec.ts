// Track H Task 9: the payment read/binding contracts, the openapi listing, and the regression that no payments DTO or response ever
// carries the payer (`customer`), a secret, a raw payload or a QR image.
import { randomUUID } from 'node:crypto';
import {
  ErrorEnvelopeSchema,
  PageSchema,
  PaymentBindingDtoSchema,
  PaymentConnectorDtoSchema,
  PaymentEventDtoSchema,
  PaymentRequestSchema,
  PaymentTerminalDtoSchema,
} from '@wb/types';
import { z } from 'zod';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';

/** field names no payments DTO may declare (the terminal DTO's own contact fields are the manager-only exception, listed below) */
const FORBIDDEN_FIELDS = ['customer', 'secret', 'keySecret', 'webhookSecret', 'secretId', 'secret_id', 'qrImage', 'qr_image', 'rawPayload', 'raw', 'previousReferences', 'providerId', 'notes'];
const SENTINELS = ['payer-sentinel@example.test', '+919000000042', 'rzp-secret-sentinel', 'QRIMAGE-SENTINEL'];

function keysOf(schema: z.ZodType): string[] {
  const out: string[] = [];
  const visit = (s: unknown): void => {
    const def = (s as { _zod?: { def?: Record<string, unknown> } })._zod?.def;
    if (!def) return;
    if (def.shape && typeof def.shape === 'object') {
      for (const [k, v] of Object.entries(def.shape as Record<string, unknown>)) {
        out.push(k);
        visit(v);
      }
    }
    for (const key of ['innerType', 'element', 'valueType']) if (def[key]) visit(def[key]);
  };
  visit(schema);
  return out;
}
function walk(v: unknown, out: { keys: string[]; text: string[] } = { keys: [], text: [] }): { keys: string[]; text: string[] } {
  if (typeof v === 'string') out.text.push(v);
  else if (Array.isArray(v)) for (const x of v) walk(x, out);
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) (out.keys.push(k), walk(x, out));
  return out;
}

describe('[integrations] payments read contracts', () => {
  let t: TestApp;
  let ws: string;
  let connectorId: string;
  let tableId: string;
  let requestId: string;
  let columns: Record<string, string>;
  const base = () => `/v1/workspaces/${ws}/payments`;

  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    const inst = await as('alice').post(`${base()}/connectors`).send({ provider: 'razorpay', environment: 'sandbox', name: 'Contract reads', keyId: `rzp_test_${randomUUID().replace(/-/g, '').slice(0, 14)}`, secret: 'rzp-secret-sentinel' });
    expect(inst.status).toBe(201);
    connectorId = inst.body.id as string;
    const table = await makeTable(ws, 'alice', 'pay_contract', [colReq('single_select', { key: 'pay_status', label: 's', options: { choices: ['paid', 'partially_paid', 'expired', 'cancelled'].map((v) => ({ value: v, label: v })) } }), colReq('number', { key: 'paid', label: 'p' })]);
    tableId = table.id;
    columns = Object.fromEntries((table.columns as { id: string; key: string }[]).map((c) => [c.key, c.id]));
    const [r] = await adminSql<{ id: string }>(
      `insert into public.payment_requests (workspace_id, connector_id, reference, provider_reference, status, amount_minor, table_id, customer, qr_url)
       values ($1, $2, 'contract-ref', 'wb_' || replace(gen_random_uuid()::text, '-', ''), 'created', 99900, $3, $4::jsonb, 'upi://pay?pa=a@b') returning id`,
      [ws, connectorId, tableId, JSON.stringify({ email: 'payer-sentinel@example.test', contact: '+919000000042', qr: 'QRIMAGE-SENTINEL' })],
    );
    requestId = r.id;
    await adminSql(`insert into public.payment_events (workspace_id, connector_id, event_key, request_id, outcome, payload) values ($1, $2, 'contract-evt', $3, 'applied', '{"status":"created","amount":99900}')`, [ws, connectorId, requestId]);
  }, 60_000);

  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('[integrations] contract: the request, event, connector and binding DTO schemas declare no secret, payer, payload or QR image field', () => {
    for (const schema of [PaymentRequestSchema, PaymentEventDtoSchema, PaymentConnectorDtoSchema, PaymentBindingDtoSchema]) {
      const keys = keysOf(schema);
      expect(keys.length).toBeGreaterThan(3);
      for (const bad of FORBIDDEN_FIELDS) expect([bad, keys.includes(bad)]).toEqual([bad, false]);
    }
    // events expose the redacted payload only: the key is `payload`, never a raw one; the terminal DTO is the manager-only list with contacts
    expect(keysOf(PaymentEventDtoSchema)).toEqual(expect.arrayContaining(['id', 'requestId', 'eventKey', 'outcome', 'receivedAt', 'payload']));
    expect(keysOf(PaymentTerminalDtoSchema)).not.toContain('secret');
    expect(keysOf(PaymentRequestSchema)).toEqual(
      expect.arrayContaining(['id', 'connectorId', 'provider', 'reference', 'providerReference', 'status', 'amountMinor', 'amountPaidMinor', 'allowPartial', 'currency', 'paymentUrl', 'qrUrl', 'expiresAt', 'terminalId', 'tableId', 'rowId', 'runId', 'createdAt']),
    );
  });

  test('[integrations] contract: PaymentRequestDto, PaymentEventDto and PaymentBindingDto responses parse, and the list is a Page', async () => {
    const list = await as('bob').get(`${base()}/requests`);
    expect(list.status).toBe(200);
    expect(PageSchema(PaymentRequestSchema).parse(list.body).items.map((i) => i.id)).toContain(requestId);
    expect(PaymentRequestSchema.parse((await as('bob').get(`${base()}/requests/${requestId}`)).body).tableId).toBe(tableId);
    expect(z.array(PaymentEventDtoSchema).parse((await as('bob').get(`${base()}/requests/${requestId}/events`)).body)).toHaveLength(1);
    const put = await as('alice').put(`${base()}/connectors/${connectorId}/bindings/${tableId}`).send({ columnMap: { status: columns.pay_status, amountPaid: columns.paid }, statusMap: {} });
    expect(put.status).toBe(200);
    expect(PaymentBindingDtoSchema.parse(put.body).tableId).toBe(tableId);
    expect(z.array(PaymentBindingDtoSchema).parse((await as('bob').get(`${base()}/connectors/${connectorId}/bindings`)).body)).toHaveLength(1);
    for (const bad of [await as('bob').get(`${base()}/requests/${randomUUID()}`), await as('bob').get(`${base()}/requests?limit=0`), await as('alice').put(`${base()}/connectors/${connectorId}/bindings/${tableId}`).send({ columnMap: { status: randomUUID() }, statusMap: {} }), await as('bob').put(`${base()}/connectors/${connectorId}/bindings/${tableId}`).send({ columnMap: {}, statusMap: {} })]) {
      expect(bad.status).toBeGreaterThanOrEqual(400);
      expect(() => ErrorEnvelopeSchema.parse(bad.body)).not.toThrow();
    }
  });

  test('[integrations] no payments response, for any role, carries the customer, a secret, a raw payload or a QR image', async () => {
    const paths = [
      `${base()}/requests?limit=200`,
      `${base()}/requests/${requestId}`,
      `${base()}/requests/${requestId}/events`,
      `${base()}/connectors/${connectorId}/bindings`,
      `${base()}/connectors`,
    ];
    for (const user of ['alice', 'bob'] as const) {
      for (const path of paths) {
        const r = await as(user).get(path);
        const w = walk(r.body);
        for (const bad of FORBIDDEN_FIELDS) expect([user, path, bad, w.keys.includes(bad)]).toEqual([user, path, bad, false]);
        for (const s of SENTINELS) expect([user, path, s, JSON.stringify(r.body).includes(s)]).toEqual([user, path, s, false]);
      }
    }
    // the install and rotate answers show the Razorpay webhook secret ONCE and never the API secret, and the later reads never repeat it
    const rot = await as('alice').post(`${base()}/connectors/${connectorId}/webhook-secret`).send({});
    expect(rot.status).toBe(201);
    const shown = rot.body.secret as string;
    expect(JSON.stringify(rot.body)).not.toContain('rzp-secret-sentinel');
    for (const path of paths) expect(JSON.stringify((await as('alice').get(path)).body)).not.toContain(shown);
  });

  test('[integrations] openapi lists the payment read and binding routes with their methods', async () => {
    const doc = (await as('bob').get('/v1/openapi.json').expect(200)).body as { paths: Record<string, Record<string, unknown>> };
    const P = '/v1/workspaces/{ws}/payments';
    expect(Object.keys(doc.paths[`${P}/requests`] ?? {})).toEqual(['get']);
    expect(Object.keys(doc.paths[`${P}/requests/{id}`] ?? {})).toEqual(['get']);
    expect(Object.keys(doc.paths[`${P}/requests/{id}/events`] ?? {})).toEqual(['get']);
    expect(Object.keys(doc.paths[`${P}/connectors/{id}/bindings`] ?? {})).toEqual(['get']);
    expect(Object.keys(doc.paths[`${P}/connectors/{id}/bindings/{tableId}`] ?? {})).toEqual(['put']);
    const params = (doc.paths[`${P}/requests`].get as { parameters?: { name: string }[] }).parameters?.map((p) => p.name) ?? [];
    expect(params).toEqual(expect.arrayContaining(['connectorId', 'status', 'rowId', 'cursor', 'limit']));
  });
});
