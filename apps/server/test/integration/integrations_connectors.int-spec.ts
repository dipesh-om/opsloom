import { ConnectorDTOSchema, type ConnectorInput, IntegrationOperationSchema, type OperationInput, type TypeSchema } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeConnector, makeOperation, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { secretCount } from '../support/secrets';

const CONNECTOR: ConnectorInput = {
  key: 'pincode_api',
  name: 'Pincode API',
  description: null,
  baseUrl: 'https://api.postalpincode.test/v1',
  authType: 'api_key_header',
  authConfig: { header: 'X-Api-Key' },
  defaultHeaders: { accept: 'application/json' },
  timeoutMs: 5000,
};

const PINCODE_OP: OperationInput = {
  key: 'lookup',
  name: 'Lookup pincode',
  description: null,
  method: 'GET',
  path: '/pincode/{{pin}}',
  query: {},
  headers: {},
  body: null,
  inputs: [
    { key: 'pin', label: 'Pincode', type: 'string', required: true },
    { key: 'limit', label: 'Limit', type: 'number', required: false },
    { key: 'extra', label: 'Anything', type: 'any', required: false },
  ],
  outputMapping: { city: '$.data.city' },
  outputSchema: null,
  successCondition: null,
  errorMessage: null,
  readOnly: true,
  idempotent: false,
};

const schemaWith = (keys: string[]): TypeSchema => ({
  type: 'object',
  'x-wb-type': 'object',
  properties: Object.fromEntries(keys.map((k) => [k, { type: 'string', 'x-wb-type': 'text' } as TypeSchema])),
});

const SECRET = 'sk_live_abcdef';

describe('[integrations] connectors', () => {
  let t: TestApp;
  let ws: string;
  beforeAll(async () => {
    t = await createTestApp();
    // bob is a plain member: no role grants manage_integrations
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const audit = (action: string, targetId: string) =>
    adminSql<{ data: Record<string, unknown> }>(`select data from public.audit_log where workspace_id = $1 and action = $2 and target_id = $3`, [ws, action, targetId]);
  const vaultCount = async (connectorId: string): Promise<number> =>
    secretCount(`connector:${ws}:${connectorId}`);

  test('create + read: hasSecret false, secret id never in the body', async () => {
    const r = await as('alice').post(`/v1/workspaces/${ws}/connectors`).send(CONNECTOR).expect(201);
    expect(ConnectorDTOSchema.parse(r.body).hasSecret).toBe(false);
    expect(JSON.stringify(r.body)).not.toContain('secret_id');
    const g = await as('alice').get(`/v1/connectors/${r.body.id}`).expect(200);
    expect(g.body).toEqual(r.body);
    expect(await audit('connector.created', r.body.id)).toHaveLength(1);
  });

  test('set secret → hasSecret true; value never returned or audited', async () => {
    const c = await makeConnector(ws);
    await as('alice').put(`/v1/connectors/${c.id}/secret`).send({ secret: SECRET }).expect(204);
    const got = await as('alice').get(`/v1/connectors/${c.id}`);
    expect(got.body.hasSecret).toBe(true);
    expect(JSON.stringify(got.body)).not.toContain(SECRET);
    expect((await adminSql<{ n: number }>(`select count(*)::int n from audit_log where data::text like '%sk_live_abcdef%'`))[0].n).toBe(0);
    const logged = await audit('connector.secret_set', c.id);
    expect(logged).toHaveLength(1);
    expect(JSON.stringify(logged)).not.toMatch(/secret_id|sk_live/);
    expect((await as('bob').get(`/v1/workspaces/${ws}/connectors`).expect(200)).body.find((x: { id: string }) => x.id === c.id).hasSecret).toBe(true);
    // the list and read never carry the value, whichever caller
    expect(JSON.stringify((await as('bob').get(`/v1/workspaces/${ws}/connectors`)).body)).not.toContain(SECRET);
  });

  test('a rejected secret request does not echo the value', async () => {
    const c = await makeConnector(ws);
    for (const body of [{ secret: SECRET, extra: 1 }, { secret: '' }, { secret: 7 }, { [SECRET]: SECRET }]) {
      const r = await as('alice').put(`/v1/connectors/${c.id}/secret`).send(body);
      expect(r.status).toBe(422);
      expect(JSON.stringify(r.body)).not.toContain(SECRET);
    }
    expect(await vaultCount(c.id)).toBe(0);
  });

  test('setting twice updates in place and parallel sets leave exactly one secret', async () => {
    const c = await makeConnector(ws);
    const rs = await Promise.all([1, 2, 3, 4].map((i) => as('alice').put(`/v1/connectors/${c.id}/secret`).send({ secret: `${SECRET}_${i}` })));
    expect(rs.map((r) => r.status)).toEqual([204, 204, 204, 204]);
    expect(await vaultCount(c.id)).toBe(1);
    await as('alice').put(`/v1/connectors/${c.id}/secret`).send({ secret: 'rotated' }).expect(204);
    expect(await vaultCount(c.id)).toBe(1);
  });

  test('DELETE secret clears it (audited); a second clear is a no-op', async () => {
    const c = await makeConnector(ws);
    await as('alice').put(`/v1/connectors/${c.id}/secret`).send({ secret: SECRET }).expect(204);
    await as('alice').delete(`/v1/connectors/${c.id}/secret`).expect(204);
    expect((await as('alice').get(`/v1/connectors/${c.id}`)).body.hasSecret).toBe(false);
    expect(await vaultCount(c.id)).toBe(0);
    await as('alice').delete(`/v1/connectors/${c.id}/secret`).expect(204);
    expect(await audit('connector.secret_cleared', c.id)).toHaveLength(1);
  });

  test('origin change drops the secret; path change keeps it', async () => {
    const c = await makeConnector(ws, { baseUrl: 'https://api.one.test/v1' });
    await as('alice').put(`/v1/connectors/${c.id}/secret`).send({ secret: SECRET }).expect(204);
    const same = await as('alice').patch(`/v1/connectors/${c.id}`).send({ baseUrl: 'https://api.one.test/v2' }).expect(200);
    expect(same.body).toMatchObject({ baseUrl: 'https://api.one.test/v2', hasSecret: true });
    expect(await audit('connector.secret_cleared', c.id)).toHaveLength(0);
    const moved = await as('alice').patch(`/v1/connectors/${c.id}`).send({ baseUrl: 'https://api.two.test/v2' }).expect(200);
    expect(moved.body).toMatchObject({ baseUrl: 'https://api.two.test/v2', hasSecret: false });
    expect(await vaultCount(c.id)).toBe(0);
    const cleared = await audit('connector.secret_cleared', c.id);
    expect(cleared.map((a) => a.data)).toEqual([{ reason: 'base_url_changed' }]);
    // a scheme change is an origin change too
    await as('alice').put(`/v1/connectors/${c.id}/secret`).send({ secret: SECRET }).expect(204);
    expect((await as('alice').patch(`/v1/connectors/${c.id}`).send({ baseUrl: 'http://api.two.test/v2' }).expect(200)).body.hasSecret).toBe(false);
  });

  test('a port-only change drops the secret', async () => {
    const c = await makeConnector(ws, { baseUrl: 'https://api.port.test/v1' });
    await as('alice').put(`/v1/connectors/${c.id}/secret`).send({ secret: SECRET }).expect(204);
    const r = await as('alice').patch(`/v1/connectors/${c.id}`).send({ baseUrl: 'https://api.port.test:8443/v1' }).expect(200);
    expect(r.body.hasSecret).toBe(false);
    expect((await audit('connector.secret_cleared', c.id)).map((a) => a.data)).toEqual([{ reason: 'base_url_changed' }]);
  });

  test('changing authType or authConfig drops the secret; name, path and identical auth keep it', async () => {
    const c = await makeConnector(ws, { authType: 'api_key_header', authConfig: { header: 'X-Key' } });
    await as('alice').put(`/v1/connectors/${c.id}/secret`).send({ secret: SECRET }).expect(204);
    const same = await as('alice').patch(`/v1/connectors/${c.id}`).send({ name: 'Renamed', authType: 'api_key_header', authConfig: { header: 'X-Key' } }).expect(200);
    expect(same.body.hasSecret).toBe(true);
    const cfg = await as('alice').patch(`/v1/connectors/${c.id}`).send({ authConfig: { header: 'X-Other' } }).expect(200);
    expect(cfg.body.hasSecret).toBe(false);
    await as('alice').put(`/v1/connectors/${c.id}/secret`).send({ secret: SECRET }).expect(204);
    const typ = await as('alice').patch(`/v1/connectors/${c.id}`).send({ authType: 'bearer' }).expect(200);
    expect(typ.body.hasSecret).toBe(false);
    expect((await audit('connector.secret_cleared', c.id)).map((a) => a.data)).toEqual([{ reason: 'auth_changed' }, { reason: 'auth_changed' }]);
    expect(await vaultCount(c.id)).toBe(0);
  });

  test('a stored base url that no longer validates is treated as an origin change, not a 422', async () => {
    const c = await makeConnector(ws);
    await as('alice').put(`/v1/connectors/${c.id}/secret`).send({ secret: SECRET }).expect(204);
    await adminSql(`update public.connectors set base_url = 'https://old.test/a b' where id = $1`, [c.id]);
    const r = await as('alice').patch(`/v1/connectors/${c.id}`).send({ name: 'Still patchable' }).expect(200);
    expect(r.body.hasSecret).toBe(false);
    expect(await vaultCount(c.id)).toBe(0);
  });

  test('credential-like default headers and header line breaks → 422', async () => {
    const bad: Record<string, string>[] = [{ Authorization: 'Bearer x' }, { 'proxy-authorization': 'x' }, { Cookie: 'a=b' }, { 'X-API-Key': 'k' }, { 'X-Custom': 'a\r\nInjected: 1' }, { 'Bad Name': 'v' }];
    for (const defaultHeaders of bad) {
      const r = await as('alice').post(`/v1/workspaces/${ws}/connectors`).send({ ...CONNECTOR, key: 'hdr_bad', defaultHeaders });
      expect([JSON.stringify(defaultHeaders), r.status, r.body.code]).toEqual([JSON.stringify(defaultHeaders), 422, 'validation_failed']);
    }
    // the header authConfig names is a credential too
    const named = await as('alice').post(`/v1/workspaces/${ws}/connectors`).send({ ...CONNECTOR, key: 'hdr_named', authConfig: { header: 'X-Token-Id' }, defaultHeaders: { 'x-token-id': 'v' } });
    expect(named.status).toBe(422);
    const c = await makeConnector(ws);
    expect((await as('alice').patch(`/v1/connectors/${c.id}`).send({ defaultHeaders: { Authorization: 'x' } })).status).toBe(422);
    await as('alice').post(`/v1/workspaces/${ws}/connectors`).send({ ...CONNECTOR, key: 'hdr_ok', defaultHeaders: { accept: 'application/json' } }).expect(201);
  });

  test('invalid base url → 422 invalid_url', async () => {
    for (const baseUrl of ['https://u:p@x.test', 'https://@x.test', 'ftp://x.test', 'javascript:alert(1)', 'https://', 'not a url', 'HTTPS://x.test', 'https://x.test\n.evil']) {
      const r = await as('alice').post(`/v1/workspaces/${ws}/connectors`).send({ ...CONNECTOR, key: 'bad_url', baseUrl });
      expect([baseUrl, r.status, r.body.code]).toEqual([baseUrl, 422, 'invalid_url']);
    }
    const c = await makeConnector(ws);
    const p = await as('alice').patch(`/v1/connectors/${c.id}`).send({ baseUrl: 'https://u:p@x.test' });
    expect([p.status, p.body.code]).toEqual([422, 'invalid_url']);
  });

  test('member reads metadata, bob cannot write', async () => {
    const c = await makeConnector(ws);
    await as('bob').get(`/v1/workspaces/${ws}/connectors`).expect(200);
    await as('bob').get(`/v1/connectors/${c.id}`).expect(200);
    const denied = [
      await as('bob').post(`/v1/workspaces/${ws}/connectors`).send(CONNECTOR),
      await as('bob').patch(`/v1/connectors/${c.id}`).send({ name: 'x' }),
      await as('bob').delete(`/v1/connectors/${c.id}`),
      await as('bob').put(`/v1/connectors/${c.id}/secret`).send({ secret: SECRET }),
      await as('bob').delete(`/v1/connectors/${c.id}/secret`),
      await as('bob').post(`/v1/connectors/${c.id}/operations`).send(PINCODE_OP),
    ];
    for (const r of denied) expect([r.status, r.body.code, r.body.details]).toEqual([403, 'missing_permission', { permission: 'manage_integrations' }]);
    expect(await vaultCount(c.id)).toBe(0);
  });

  test('a duplicate connector key → 409 duplicate_key', async () => {
    await makeConnector(ws, { key: 'taken_key' });
    const r = await as('alice').post(`/v1/workspaces/${ws}/connectors`).send({ ...CONNECTOR, key: 'taken_key' });
    expect([r.status, r.body.code]).toEqual([409, 'duplicate_key']);
  });

  test('a malformed key or unknown field → 422 validation_failed', async () => {
    expect((await as('alice').post(`/v1/workspaces/${ws}/connectors`).send({ ...CONNECTOR, key: 'Bad Key' })).body.code).toBe('validation_failed');
    expect((await as('alice').post(`/v1/workspaces/${ws}/connectors`).send({ ...CONNECTOR, key: 'extra_field', secretId: 'x' })).status).toBe(422);
  });

  test("a connector id of another workspace is 404, secret included", async () => {
    const other = await makeWorkspace('zed');
    const foreign = await makeConnector(other.id);
    for (const r of [
      await as('alice').get(`/v1/connectors/${foreign.id}`),
      await as('alice').put(`/v1/connectors/${foreign.id}/secret`).send({ secret: SECRET }),
      await as('alice').delete(`/v1/connectors/${foreign.id}/secret`),
    ]) {
      expect([r.status, r.body.code]).toEqual([404, 'not_found']);
      expect(JSON.stringify(r.body)).not.toContain(SECRET);
    }
    expect((await secretCount(`connector:${other.id}:%`))).toBe(0);
  });

  test('delete cascades the operations and the secret', async () => {
    const c = await makeConnector(ws);
    const op = await makeOperation(c.id);
    await as('alice').put(`/v1/connectors/${c.id}/secret`).send({ secret: SECRET }).expect(204);
    expect(await vaultCount(c.id)).toBe(1);
    await as('alice').delete(`/v1/connectors/${c.id}`).expect(204);
    expect(await vaultCount(c.id)).toBe(0);
    expect((await adminSql<{ n: number }>(`select count(*)::int n from public.connector_operations where id = $1`, [op.id]))[0].n).toBe(0);
    expect((await as('alice').get(`/v1/connectors/${c.id}`)).status).toBe(404);
    expect(await audit('connector.deleted', c.id)).toHaveLength(1);
  });
});

describe('[integrations] operations', () => {
  let t: TestApp;
  let ws: string;
  let c: { id: string };
  beforeAll(async () => {
    t = await createTestApp();
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    c = await makeConnector(ws);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('input_schema derived from inputs', async () => {
    const r = await as('alice').post(`/v1/connectors/${c.id}/operations`).send(PINCODE_OP).expect(201);
    const op = IntegrationOperationSchema.parse(r.body);
    expect(op.inputSchema.required).toEqual(['pin']);
    expect(op.inputSchema.properties?.pin?.['x-wb-type']).toBe('text');
    expect(op.inputSchema.properties?.limit).toMatchObject({ type: 'number', 'x-wb-type': 'number' });
    expect(op.inputSchema.properties).not.toHaveProperty('extra'); // `any` is unconstrained
    expect(op.outputSchema).toBeNull();
    const list = await as('bob').get(`/v1/connectors/${c.id}/operations`).expect(200);
    expect(list.body.map((o: { key: string }) => o.key)).toContain('lookup');
  });

  test('every input type maps to its schema type', async () => {
    const inputs = (['string', 'number', 'boolean', 'object', 'array'] as const).map((type) => ({ key: `i_${type}`, label: type, type, required: false }));
    const r = await as('alice').post(`/v1/connectors/${c.id}/operations`).send({ ...PINCODE_OP, key: 'types', inputs, outputMapping: {} }).expect(201);
    const p = r.body.inputSchema.properties;
    expect([p.i_string['x-wb-type'], p.i_number['x-wb-type'], p.i_boolean['x-wb-type'], p.i_object['x-wb-type'], p.i_array['x-wb-type']]).toEqual(['text', 'number', 'boolean', 'object', 'list']);
    expect(p.i_array.type).toBe('array');
    expect(r.body.inputSchema.required ?? []).toEqual([]);
  });

  test('idempotent round-trips; readOnly forces idempotent true; the change is audited', async () => {
    const plain = await as('alice').post(`/v1/connectors/${c.id}/operations`).send({ ...PINCODE_OP, key: 'idem_a', readOnly: false, idempotent: false }).expect(201);
    expect(IntegrationOperationSchema.parse(plain.body).idempotent).toBe(false);
    const on = await as('alice').post(`/v1/connectors/${c.id}/operations`).send({ ...PINCODE_OP, key: 'idem_b', readOnly: false, idempotent: true }).expect(201);
    expect(on.body.idempotent).toBe(true);
    // readOnly implies idempotent: saving readOnly true with idempotent false stores true
    const ro = await as('alice').post(`/v1/connectors/${c.id}/operations`).send({ ...PINCODE_OP, key: 'idem_c', readOnly: true, idempotent: false }).expect(201);
    expect([ro.body.readOnly, ro.body.idempotent]).toEqual([true, true]);
    expect((await adminSql<{ idempotent: boolean }>(`select idempotent from public.connector_operations where id = $1`, [ro.body.id]))[0].idempotent).toBe(true);
    const list = await as('bob').get(`/v1/connectors/${c.id}/operations`).expect(200);
    expect(Object.fromEntries(list.body.filter((o: { key: string }) => o.key.startsWith('idem_')).map((o: { key: string; idempotent: boolean }) => [o.key, o.idempotent]))).toEqual({ idem_a: false, idem_b: true, idem_c: true });

    // PATCH: turning readOnly on a non-idempotent operation flips idempotent and the audit records it
    const p1 = await as('alice').patch(`/v1/operations/${plain.body.id}`).send({ readOnly: true }).expect(200);
    expect([p1.body.readOnly, p1.body.idempotent]).toEqual([true, true]);
    const a1 = await adminSql<{ data: Record<string, unknown> }>(`select data from public.audit_log where workspace_id = $1 and action = 'connector_operation.updated' and target_id = $2`, [ws, plain.body.id]);
    expect(a1[0].data.idempotent).toEqual({ from: false, to: true });
    // an explicit idempotent toggle on a writable operation, then turned off again
    const p2 = await as('alice').patch(`/v1/operations/${on.body.id}`).send({ idempotent: false }).expect(200);
    expect(p2.body.idempotent).toBe(false);
    // a readOnly operation cannot be made non-idempotent
    const p3 = await as('alice').patch(`/v1/operations/${ro.body.id}`).send({ idempotent: false }).expect(200);
    expect(p3.body.idempotent).toBe(true);
    // an unrelated patch does not claim an idempotent change
    await as('alice').patch(`/v1/operations/${on.body.id}`).send({ name: 'Renamed' }).expect(200);
    const a2 = await adminSql<{ data: Record<string, unknown> }>(`select data from public.audit_log where workspace_id = $1 and action = 'connector_operation.updated' and target_id = $2 order by created_at desc limit 1`, [ws, on.body.id]);
    expect(a2[0].data.idempotent).toBeUndefined();
  });

  test('PATCH readOnly true -> false does not leave a sticky idempotent the user never set; an explicit value wins; audited', async () => {
    const ro = await as('alice').post(`/v1/connectors/${c.id}/operations`).send({ ...PINCODE_OP, key: 'sticky_a', readOnly: true, idempotent: false }).expect(201);
    expect(ro.body.idempotent).toBe(true);
    const off = await as('alice').patch(`/v1/operations/${ro.body.id}`).send({ readOnly: false }).expect(200);
    expect([off.body.readOnly, off.body.idempotent]).toEqual([false, false]);
    const a = await adminSql<{ data: Record<string, unknown> }>(`select data from public.audit_log where workspace_id = $1 and action = 'connector_operation.updated' and target_id = $2 order by created_at desc limit 1`, [ws, ro.body.id]);
    expect(a[0].data.idempotent).toEqual({ from: true, to: false });
    // explicit idempotent in the same patch wins
    const ro2 = await as('alice').post(`/v1/connectors/${c.id}/operations`).send({ ...PINCODE_OP, key: 'sticky_b', readOnly: true, idempotent: false }).expect(201);
    const keep = await as('alice').patch(`/v1/operations/${ro2.body.id}`).send({ readOnly: false, idempotent: true }).expect(200);
    expect([keep.body.readOnly, keep.body.idempotent]).toEqual([false, true]);
    // a writable, explicitly idempotent operation stays idempotent through an unrelated patch
    const same = await as('alice').patch(`/v1/operations/${ro2.body.id}`).send({ name: 'n' }).expect(200);
    expect(same.body.idempotent).toBe(true);
  });

  test('PATCH re-derives input_schema', async () => {
    const op = await makeOperation(c.id, { key: 'patched', inputs: [] });
    const r = await as('alice').patch(`/v1/operations/${op.id}`).send({ inputs: [{ key: 'qq', label: 'Q', type: 'boolean', required: true }] }).expect(200);
    expect(r.body.inputSchema.required).toEqual(['qq']);
    expect(r.body.inputSchema.properties.qq['x-wb-type']).toBe('boolean');
  });

  test('output_mapping keys must match output_schema → 422 type_mismatch', async () => {
    const r = await as('alice').post(`/v1/connectors/${c.id}/operations`).send({ ...PINCODE_OP, key: 'p2', outputSchema: schemaWith(['town']) });
    expect([r.status, r.body.code, r.body.details.boundary]).toEqual([422, 'type_mismatch', 'operation.output_schema']);
    expect(r.body.details.issues.length).toBeGreaterThan(0);
    await as('alice').post(`/v1/connectors/${c.id}/operations`).send({ ...PINCODE_OP, key: 'p3', outputSchema: schemaWith(['city']) }).expect(201);
    const bad = await as('alice').post(`/v1/connectors/${c.id}/operations`).send({ ...PINCODE_OP, key: 'p4', outputSchema: { type: 'nonsense' } });
    expect(bad.status).toBe(422);
  });

  test('duplicate operation key → 409 duplicate_key', async () => {
    await as('alice').post(`/v1/connectors/${c.id}/operations`).send({ ...PINCODE_OP, key: 'dup' }).expect(201);
    const r = await as('alice').post(`/v1/connectors/${c.id}/operations`).send({ ...PINCODE_OP, key: 'dup' });
    expect([r.status, r.body.code]).toEqual([409, 'duplicate_key']);
  });

  test('credential-like operation headers and line breaks → 422; unsafe input keys are refused', async () => {
    const conn = await makeConnector(ws, { authType: 'api_key_header', authConfig: { header: 'X-Key' } });
    for (const headers of [{ Authorization: 'x' }, { 'x-key': 'v' }, { 'X-A': 'a\nb' }]) {
      const r = await as('alice').post(`/v1/connectors/${conn.id}/operations`).send({ ...PINCODE_OP, key: 'hdr_op', headers });
      expect([JSON.stringify(headers), r.status]).toEqual([JSON.stringify(headers), 422]);
    }
    for (const key of ['__proto__', 'Pin', 'a']) {
      const r = await as('alice').post(`/v1/connectors/${c.id}/operations`).send({ ...PINCODE_OP, key: 'bad_input', inputs: [{ key, label: 'x', type: 'string', required: true }] });
      expect([key, r.status]).toEqual([key, 422]);
    }
  });

  test('an unsafe path is refused; bob cannot write; delete is audited', async () => {
    for (const path of ['//evil.test', '/\\evil.test', 'no-slash', '/\t/evil.test', '/\n/evil.test', '/a\\b', '/a b']) {
      const r = await as('alice').post(`/v1/connectors/${c.id}/operations`).send({ ...PINCODE_OP, key: 'bad_path', path });
      expect([path, r.status]).toEqual([path, 422]);
    }
    const op = await makeOperation(c.id);
    const denied = [await as('bob').patch(`/v1/operations/${op.id}`).send({ name: 'x' }), await as('bob').delete(`/v1/operations/${op.id}`)];
    for (const r of denied) expect([r.status, r.body.code]).toEqual([403, 'missing_permission']);
    await as('alice').delete(`/v1/operations/${op.id}`).expect(204);
    expect((await as('alice').patch(`/v1/operations/${op.id}`).send({ name: 'x' })).status).toBe(404);
    const a = await adminSql(`select 1 from public.audit_log where workspace_id = $1 and action = 'connector_operation.deleted' and target_id = $2`, [ws, op.id]);
    expect(a).toHaveLength(1);
  });

  test('operations of a missing or foreign connector are 404', async () => {
    const other = await makeWorkspace('zed');
    const foreign = await makeConnector(other.id);
    expect((await as('alice').post(`/v1/connectors/${foreign.id}/operations`).send(PINCODE_OP)).status).toBe(404);
    expect((await as('alice').get(`/v1/connectors/${foreign.id}/operations`)).status).toBe(404);
  });
});
