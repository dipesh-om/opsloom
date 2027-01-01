// An oauth2 connector's `clientId` may link to a named secret ({secret: NAME}), but only a config apply (behind manage_workspace) may set one:
// the REST routes need only manage_integrations, and the link's value is sent to the connector's token URL. Fictional data only.
import { type ConnectorInput } from '@wb/types';
import { DbService } from '../../src/db/db.service';
import type { TenantContext } from '../../src/common/request-context';
import { SecretsService } from '../../src/modules/integrations/secrets.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, grantPermissionRole, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

jest.setTimeout(120_000);

const TOKEN_URL = 'https://auth.example.test/token';
const LINK = { secret: 'PAY_CLIENT_ID' };
const OAUTH: ConnectorInput = {
  key: 'pay_api', name: 'Pay API', description: null, baseUrl: 'https://pay.example.test/v1', authType: 'oauth2_client_credentials',
  authConfig: { tokenUrl: TOKEN_URL, clientId: 'public-client-id' }, defaultHeaders: {}, timeoutMs: 5000,
};

describe('[integrations] [security] a clientId link to a named secret', () => {
  let t: TestApp;
  let ws: string;
  let other: string;
  beforeAll(async () => {
    t = await createTestApp();
    // carol holds manage_integrations and nothing else (no manage_workspace): the case the named secrets' gate must still hold against
    ws = (await makeWorkspace('alice', { carol: 'member' })).id;
    other = (await makeWorkspace('alice')).id;
    await grantPermissionRole(ws, 'carol', 'integrator', ['manage_integrations']);
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });
  const ctxFor = (inWs: string): TenantContext => ({ workspaceId: inWs, actor: { kind: 'user', userId: SEED.users.alice, roles: [], attributes: {} }, requestId: 'req-clientid-link' });
  const create = (who: 'alice' | 'carol', over: Partial<ConnectorInput>) => as(who).post(`/v1/workspaces/${ws}/connectors`).send({ ...OAUTH, ...over });
  const stored = async (id: string) => (await adminSql<{ auth_config: Record<string, unknown> }>(`select auth_config from public.connectors where id = $1`, [id]))[0]!.auth_config;

  test('create with a link is refused with 422, for an integrations-only member and for the owner', async () => {
    for (const who of ['carol', 'alice'] as const) {
      const r = await create(who, { key: `pay_${who}`, authConfig: { tokenUrl: TOKEN_URL, clientId: LINK } });
      expect(r.status).toBe(422);
      expect(r.body.code).toBe('validation_failed');
    }
    expect(await adminSql(`select 1 from public.connectors where workspace_id = $1 and key like 'pay_%'`, [ws])).toHaveLength(0);
  });

  test('patch that adds a link is refused with 422 and leaves the connector as it was', async () => {
    const id = (await create('carol', {}).expect(201)).body.id as string;
    const r = await as('carol').patch(`/v1/connectors/${id}`).send({ authConfig: { tokenUrl: TOKEN_URL, clientId: LINK } });
    expect(r.status).toBe(422);
    expect(await stored(id)).toEqual(OAUTH.authConfig);
  });

  test('a stored link survives an edit of another field, but never moves to another token URL, and a plain clientId replaces it', async () => {
    const id = (await create('carol', { key: 'pay_linked' }).expect(201)).body.id as string;
    // a link as a config apply leaves it
    await adminSql(`update public.connectors set auth_config = $2::jsonb where id = $1`, [id, JSON.stringify({ tokenUrl: TOKEN_URL, clientId: LINK })]);
    await as('carol').patch(`/v1/connectors/${id}`).send({ name: 'Renamed' }).expect(200);
    await as('carol').patch(`/v1/connectors/${id}`).send({ authConfig: { tokenUrl: TOKEN_URL, clientId: LINK } }).expect(200);
    expect(await stored(id)).toEqual({ tokenUrl: TOKEN_URL, clientId: LINK });
    // the same link pointed at a host of the member's own
    const moved = await as('carol').patch(`/v1/connectors/${id}`).send({ authConfig: { tokenUrl: 'https://attacker.example.test/token', clientId: LINK } });
    expect(moved.status).toBe(422);
    expect(await stored(id)).toEqual({ tokenUrl: TOKEN_URL, clientId: LINK });
    // another link is refused as a new one
    expect((await as('carol').patch(`/v1/connectors/${id}`).send({ authConfig: { tokenUrl: TOKEN_URL, clientId: { secret: 'PAY_SECRET_KEY' } } })).status).toBe(422);
    // text replaces the link
    await as('carol').patch(`/v1/connectors/${id}`).send({ authConfig: { tokenUrl: 'https://auth2.example.test/token', clientId: 'public-id-2' } }).expect(200);
    expect(await stored(id)).toEqual({ tokenUrl: 'https://auth2.example.test/token', clientId: 'public-id-2' });
  });

  test('a named secret set only in another workspace does not resolve here', async () => {
    const secrets = t.app.get(SecretsService);
    const db = t.app.get(DbService);
    const named = t.app.get((await import('../../src/modules/config/secrets/named-secrets.service')).NamedSecretsService);
    await named.set(ctxFor(other), 'PAY_CLIENT_ID', 'fictional-client-id-value');
    expect(await db.withTenant(ctxFor(other), (tx) => secrets.namedValue(tx, other, 'PAY_CLIENT_ID'))).toBe('fictional-client-id-value');
    expect(await db.withTenant(ctxFor(ws), (tx) => secrets.namedValue(tx, ws, 'PAY_CLIENT_ID'))).toBeNull();
  });
});
