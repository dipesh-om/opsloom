// CE-I4 OCR-3a: installing the OCR vendor connector: gated on manage_integrations, the inv_ key is write-only (Vault),
// the base URL is the one pinned on the server, and a server without OCR_API_BASE refuses the install.
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { readSecret } from '../support/secrets';

const KEY = 'inv_Abcdefgh12345678';
const KEY2 = 'inv_Zyxwvuts98765432';
const BASE = 'http://127.0.0.1:59999';

describe('[integrations] vendor connector install (OCR)', () => {
  let t: TestApp;
  let ws: string;
  const url = () => `/v1/workspaces/${ws}/vendors/connectors`;
  const body = (over: Record<string, unknown> = {}) => ({ provider: 'ocr', environment: 'sandbox', name: 'Odometer OCR', secret: KEY, ...over });

  beforeAll(async () => {
    t = await createTestApp({ env: { OCR_API_BASE: BASE, UBER_API_BASE: `${BASE}/uber` } });
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('installs a pack: pinned base, bearer auth, key in Vault only, a read-only seeded operation, no key in the answer, the list or the audit', async () => {
    const res = await as('alice').post(url()).send(body());
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ provider: 'ocr', environment: 'sandbox', name: 'Odometer OCR', secretHint: 'inv_…5678' });
    expect(JSON.stringify(res.body)).not.toContain(KEY);
    const id = res.body.id as string;
    const [c] = await adminSql<{ base_url: string; auth_type: string; has_secret: boolean }>(`select base_url, auth_type, has_secret from public.connectors where id = $1`, [id]);
    expect(c).toMatchObject({ base_url: BASE, auth_type: 'bearer', has_secret: true });
    expect(await readSecret(`connector:${ws}:${id}`)).toBe(KEY);
    const [vc] = await adminSql<{ provider: string }>(`select provider from public.vendor_connectors where connector_id = $1`, [id]);
    expect(vc.provider).toBe('ocr');
    const ops = await adminSql<{ key: string; read_only: boolean; path: string }>(`select key, read_only, path from public.connector_operations where connector_id = $1`, [id]);
    expect(ops).toEqual([{ key: 'extract_odometer', read_only: true, path: '/api/odometer/extract' }]);
    const list = await as('alice').get(url());
    expect(list.status).toBe(200);
    expect(list.body.map((r: { id: string }) => r.id)).toContain(id);
    expect(JSON.stringify(list.body)).not.toContain(KEY);
    const audit = await adminSql<{ n: number }>(`select count(*)::int n from public.audit_log where workspace_id = $1 and data::text like $2`, [ws, `%${KEY}%`]);
    expect(audit[0].n).toBe(0);
  });

  test('every route needs manage_integrations: a plain member gets 403 and nothing changes', async () => {
    const before = (await adminSql<{ n: number }>(`select count(*)::int n from public.vendor_connectors where workspace_id = $1`, [ws]))[0].n;
    const [{ connector_id: id }] = await adminSql<{ connector_id: string }>(`select connector_id from public.vendor_connectors where workspace_id = $1 limit 1`, [ws]);
    for (const res of [await as('bob').post(url()).send(body()), await as('bob').get(url()), await as('bob').put(`${url()}/${id}/secret`).send({ secret: KEY2 }), await as('bob').delete(`${url()}/${id}`)]) {
      expect(res.status).toBe(403);
    }
    expect((await adminSql<{ n: number }>(`select count(*)::int n from public.vendor_connectors where workspace_id = $1`, [ws]))[0].n).toBe(before);
    expect(await readSecret(`connector:${ws}:${id}`)).toBe(KEY);
  });

  test('a key that is not an inv_ key is refused and nothing is created', async () => {
    const before = (await adminSql<{ n: number }>(`select count(*)::int n from public.connectors where workspace_id = $1`, [ws]))[0].n;
    for (const secret of ['sk_live_whatever', 'inv_short', 'inv_has space here']) {
      const res = await as('alice').post(url()).send(body({ secret }));
      expect([res.status, res.body.code]).toEqual([422, 'invalid_config']);
      expect(JSON.stringify(res.body)).not.toContain(secret);
    }
    expect((await adminSql<{ n: number }>(`select count(*)::int n from public.connectors where workspace_id = $1`, [ws]))[0].n).toBe(before);
  });

  test('another provider is not installable yet, and a malformed body is refused without echoing the key', async () => {
    expect((await as('alice').post(url()).send(body({ provider: 'digio' }))).status).toBe(422);
    expect((await as('alice').post(url()).send(body({ clientId: 'cid' }))).status).toBe(422); // the OCR key has no client id
    const bad = await as('alice').post(url()).send(body({ environment: 'prod' }));
    expect(bad.status).toBe(422);
    expect(JSON.stringify(bad.body)).not.toContain(KEY);
  });

  test('installs an Uber pack: client id + secret, OAuth2 client credentials with the token URL on the pinned base, secret in Vault only, three seeded operations', async () => {
    const SECRET = 'uber-client-secret-1234';
    const res = await as('alice').post(url()).send({ provider: 'uber', environment: 'sandbox', name: 'Uber Fleet', clientId: 'cid-demo', secret: SECRET });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ provider: 'uber', secretHint: '…1234' });
    expect(JSON.stringify(res.body)).not.toContain(SECRET);
    const id = res.body.id as string;
    const [c] = await adminSql<{ base_url: string; auth_type: string; auth_config: { clientId: string; tokenUrl: string } }>(`select base_url, auth_type, auth_config from public.connectors where id = $1`, [id]);
    expect(c).toMatchObject({ base_url: `${BASE}/uber`, auth_type: 'oauth2_client_credentials', auth_config: { clientId: 'cid-demo', tokenUrl: `${BASE}/uber/oauth/token` } });
    expect(await readSecret(`connector:${ws}:${id}`)).toBe(SECRET);
    const ops = await adminSql<{ key: string }>(`select key from public.connector_operations where connector_id = $1 order by key`, [id]);
    expect(ops.map((o) => o.key)).toEqual(['assign_vehicle', 'search_fleet', 'unassign_vehicle']);
    expect((await as('alice').post(url()).send({ provider: 'uber', environment: 'sandbox', name: 'x', secret: SECRET })).status).toBe(422); // no client id
    const audit = await adminSql<{ n: number }>(`select count(*)::int n from public.audit_log where workspace_id = $1 and data::text like $2`, [ws, `%${SECRET}%`]);
    expect(audit[0].n).toBe(0);
  });

  test('a malformed Uber install is a 422 and the answer carries neither the secret nor the client id', async () => {
    const before = (await adminSql<{ n: number }>(`select count(*)::int n from public.connectors where workspace_id = $1`, [ws]))[0].n;
    for (const over of [{ secret: 'short1' }, { secret: 'has a space in it' }, { clientId: 'bad client id' }, { clientId: 'x'.repeat(201) }]) {
      const res = await as('alice').post(url()).send({ provider: 'uber', environment: 'sandbox', name: 'Uber', clientId: 'cid-ok', secret: 'secret-ok-12345', ...over });
      expect(res.status).toBe(422);
      for (const v of Object.values(over)) expect(JSON.stringify(res.body)).not.toContain(v);
    }
    expect((await adminSql<{ n: number }>(`select count(*)::int n from public.connectors where workspace_id = $1`, [ws]))[0].n).toBe(before);
  });

  test('the generic connector routes cannot change the pinned base or the key of a vendor pack, and a malformed id is not found', async () => {
    const [{ connector_id: id }] = await adminSql<{ connector_id: string }>(`select connector_id from public.vendor_connectors where workspace_id = $1 limit 1`, [ws]);
    expect((await as('alice').patch(`/v1/connectors/${id}`).send({ baseUrl: 'https://evil.example.test' })).status).toBe(409);
    const [c] = await adminSql<{ base_url: string }>(`select base_url from public.connectors where id = $1`, [id]);
    expect(c.base_url).toBe(BASE);
    expect((await as('alice').put(`${url()}/not-a-uuid/secret`).send({ secret: KEY })).status).toBe(404);
  });

  test('rotating the key replaces it in Vault and answers only the hint; a connector of another workspace is not found', async () => {
    const [{ connector_id: id }] = await adminSql<{ connector_id: string }>(`select connector_id from public.vendor_connectors where workspace_id = $1 limit 1`, [ws]);
    const res = await as('alice').put(`${url()}/${id}/secret`).send({ secret: KEY2 });
    expect([res.status, res.body]).toEqual([200, { secretHint: 'inv_…5432' }]);
    expect(await readSecret(`connector:${ws}:${id}`)).toBe(KEY2);
    expect((await as('alice').put(`${url()}/${id}/secret`).send({ secret: 'nope' })).status).toBe(422);
    expect(await readSecret(`connector:${ws}:${id}`)).toBe(KEY2);
    const other = (await makeWorkspace('alice')).id;
    expect((await as('alice').put(`/v1/workspaces/${other}/vendors/connectors/${id}/secret`).send({ secret: KEY })).status).toBe(404);
    expect((await as('alice').delete(`/v1/workspaces/${other}/vendors/connectors/${id}`)).status).toBe(404);
  });

  test('removing the connector removes its pack row, operations and Vault secret', async () => {
    const created = await as('alice').post(url()).send(body({ name: 'Second' }));
    const id = created.body.id as string;
    expect((await as('alice').delete(`${url()}/${id}`)).status).toBe(204);
    expect((await adminSql<{ n: number }>(`select count(*)::int n from public.vendor_connectors where connector_id = $1`, [id]))[0].n).toBe(0);
    expect((await adminSql<{ n: number }>(`select count(*)::int n from public.connector_operations where connector_id = $1`, [id]))[0].n).toBe(0);
    expect(await readSecret(`connector:${ws}:${id}`)).toBeNull();
  });
});

describe('[integrations] vendor connector install: OCR not configured on this server', () => {
  let t: TestApp;
  let ws: string;
  beforeAll(async () => {
    t = await createTestApp({ env: {} });
    ws = (await makeWorkspace('alice')).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('with no OCR_API_BASE the install answers 503 not_ready and creates nothing', async () => {
    const res = await as('alice').post(`/v1/workspaces/${ws}/vendors/connectors`).send({ provider: 'ocr', environment: 'sandbox', name: 'x', secret: KEY });
    expect([res.status, res.body.code]).toEqual([503, 'not_ready']);
    expect((await adminSql<{ n: number }>(`select count(*)::int n from public.connectors where workspace_id = $1`, [ws]))[0].n).toBe(0);
  });
});
