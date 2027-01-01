// CE-I3 T3: a vendor pack connector (a `vendor_connectors` row) is a pack: generic mutations are closed, an operation with no
// code fails closed, and a registered native operation runs against the base pinned from the environment.
import type { ExecuteResult } from '@wb/types';
import { ErrorEnvelopeSchema } from '@wb/types';
import type { HttpResult } from '../../src/common/http/transport';
import { NativeOperationRegistry } from '../../src/modules/integrations/payments/native-operations';
import type { NativeOperation, NativeResult } from '../../src/modules/integrations/native-operation.port';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { type Mocks, startMocks } from '../support/mocks';

describe('[integrations] vendor pack connectors', () => {
  let t: TestApp;
  let mocks: Mocks;
  let ws: string;
  let registry: NativeOperationRegistry;
  let id: string;
  const KEY = 'nest_pack';
  const exec = (op: string) =>
    as('alice')
      .post('/v1/integrations/execute')
      .send({ workspace_id: ws, operation: `${KEY}.${op}`, inputs: {} });

  const echo: NativeOperation = {
    provider: 'nest',
    key: 'ping',
    readOnly: true,
    prepare: async () => ({ state: null }),
    perform: async (_state, http): Promise<NativeResult> => ({
      kind: 'response',
      result: await http.send({
        method: 'GET',
        path: '/echo',
        query: { who: 'vendor' },
      }),
    }),
    finish: async (_tx, _ctx, _state, result): Promise<ExecuteResult> =>
      result.kind === 'response'
        ? {
            call_id: '',
            ok: true,
            status: result.result.status,
            output: JSON.parse((result.result as HttpResult).text),
            error: null,
          }
        : {
            call_id: '',
            ok: false,
            status: null,
            output: null,
            error: result.error,
          },
  };

  beforeAll(async () => {
    mocks = await startMocks();
    // the platform sender binds Nest from the process environment and needs the base and the key together (see senderFromEnv)
    process.env.NEST_API_BASE = mocks.url;
    process.env.NEST_API_KEY = 'nest-int-key';
    t = await createTestApp({
      env: { INTEGRATIONS_ALLOW_PRIVATE: 'true', NEST_API_BASE: mocks.url },
    });
    registry = t.app.get(NativeOperationRegistry);
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    [{ id }] = await adminSql<{ id: string }>(`insert into public.connectors (workspace_id, key, name, base_url) values ($1, $2, 'Nest pack', $3) returning id`, [ws, KEY, mocks.url]);
    await adminSql(`insert into public.vendor_connectors (workspace_id, connector_id, provider) values ($1, $2, 'nest')`, [ws, id]);
    await adminSql(
      `insert into public.connector_operations (workspace_id, connector_id, key, name, method, path, read_only) values ($1, $2, 'ping', 'Ping', 'GET', '/echo', true), ($1, $2, 'orphan', 'Orphan', 'GET', '/echo', true)`,
      [ws, id],
    );
  });
  afterEach(() => mocks.reset());
  afterAll(async () => {
    delete process.env.NEST_API_BASE;
    delete process.env.NEST_API_KEY;
    registry?.unregister('nest', 'ping');
    await dropCreatedWorkspaces();
    await t?.close();
    await mocks?.close();
  });

  test('an operation nobody wrote code for fails closed and reaches no vendor', async () => {
    registry.unregister('nest', 'ping');
    const res = await exec('orphan');
    expect([res.status, res.body.code]).toEqual([503, 'not_ready']);
    expect(await mocks.requests('/echo')).toHaveLength(0);
  });

  test('a vendor with no base URL pinned on this server is not configured: a clean 503, no request', async () => {
    const [c] = await adminSql<{ id: string }>(`insert into public.connectors (workspace_id, key, name, base_url) values ($1, 'digio_pack', 'Digio pack', $2) returning id`, [ws, mocks.url]);
    await adminSql(`insert into public.vendor_connectors (workspace_id, connector_id, provider) values ($1, $2, 'digio')`, [ws, c.id]);
    await adminSql(`insert into public.connector_operations (workspace_id, connector_id, key, name, method, path, read_only) values ($1, $2, 'ping', 'Ping', 'GET', '/echo', true)`, [ws, c.id]);
    // code exists for the operation, so the refusal comes from the empty pinned base and not from the missing-code path
    registry.register({ ...echo, provider: 'digio' });
    try {
      const res = await as('alice').post('/v1/integrations/execute').send({ workspace_id: ws, operation: 'digio_pack.ping', inputs: {} });
      expect([res.status, res.body.code]).toEqual([503, 'not_ready']);
      expect(res.body.message).toMatch(/not configured on this server/);
      expect(await mocks.requests('/echo')).toHaveLength(0);
    } finally {
      registry.unregister('digio', 'ping');
    }
  });

  test('generic mutations of the connector are closed, as for a payment pack', async () => {
    for (const res of [await as('alice').patch(`/v1/connectors/${id}`).send({ baseUrl: 'https://evil.example.test' }), await as('alice').patch(`/v1/connectors/${id}`).send({ authType: 'bearer' })]) {
      expect(res.status).toBe(409);
      expect(ErrorEnvelopeSchema.parse(res.body).code).toBe('conflict');
    }
    const [c] = await adminSql<{ base_url: string }>(`select base_url from public.connectors where id = $1`, [id]);
    expect(c.base_url).toBe(mocks.url);
  });

  test('a registered operation runs against the vendor pack', async () => {
    registry.register(echo);
    const res = await exec('ping');
    expect([res.status, res.body.ok]).toEqual([200, true]);
    expect(await mocks.requests('/echo')).toHaveLength(1);
  });

  test('SP-CB-02c: the console is told a pack connector is managed (list and read), an ordinary one is not, and switching a pack off is a 409', async () => {
    const [plain] = await adminSql<{ id: string }>(`insert into public.connectors (workspace_id, key, name, base_url) values ($1, 'plain_one', 'Plain', $2) returning id`, [ws, mocks.url]);
    const list = (await as('alice').get(`/v1/workspaces/${ws}/connectors`).expect(200)).body as { id: string; managed?: boolean }[];
    expect(list.find((c) => c.id === id)?.managed).toBe(true);
    expect(list.find((c) => c.id === plain.id)?.managed).toBe(false);
    expect((await as('alice').get(`/v1/connectors/${id}`).expect(200)).body.managed).toBe(true);
    expect((await as('alice').get(`/v1/connectors/${plain.id}`).expect(200)).body.managed).toBe(false);
    const off = await as('alice').patch(`/v1/connectors/${id}`).send({ enabled: false });
    expect([off.status, off.body.code]).toEqual([409, 'conflict']);
  });
});
