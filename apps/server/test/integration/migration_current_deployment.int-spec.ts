import { uuidv7 } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { as, http } from '../support/http';
import { SEED } from '../support/tokens';

// The migration key reads the id of its own workspace's latest deployment while the migration window is open, and nothing else. Tags `[security]`, `[access]`.

jest.setTimeout(60_000);

let t: TestApp;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
  await closeAdminSql();
});

const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
const path = (ws: string) => `/v1/workspaces/${ws}/migration/current-deployment`;
const mint = async (ws: string, scopes: string[]): Promise<{ id: string; key: string }> => {
  const r = await as('alice').post(`/v1/workspaces/${ws}/api-keys`).send({ name: 'k', scopes });
  if (r.status !== 201) throw new Error(`mint failed: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as { id: string; key: string };
};
const openWindow = async (ws: string): Promise<void> => {
  await as('alice').post(`/v1/workspaces/${ws}/migration/window`).send({ hours: 1 }).expect(201);
};
const deploy = async (ws: string): Promise<string> => {
  const id = uuidv7();
  await adminSql(`insert into public.config_deployments (workspace_id, id, environment, actor_kind, actor_id, finished_at, result) values ($1, $2, 'local', 'user', $3, now(), 'applied')`, [ws, id, SEED.users.alice]);
  return id;
};
const count = async (ws: string): Promise<number> => Number((await adminSql<{ n: string }>(`select count(*)::text n from public.config_deployments where workspace_id = $1`, [ws]))[0]!.n);

describe('[security] [access] GET migration/current-deployment', () => {
  test('answers the latest deployment of the key\'s own workspace, with its id and the workspace id only, while the window is open', async () => {
    const ws = (await makeWorkspace('alice')).id;
    const other = (await makeWorkspace('alice')).id;
    const key = await mint(ws, ['migration:write']);
    // a closed window answers nothing
    const closed = await http().get(path(ws)).set(bearer(key.key));
    expect(closed.status).toBe(403);
    expect(JSON.stringify(closed.body)).not.toContain('deploymentId');
    await openWindow(ws);
    // none yet
    const none = await http().get(path(ws)).set(bearer(key.key));
    expect([none.status, none.body]).toEqual([200, { workspaceId: ws, deploymentId: null }]);
    await deploy(ws);
    const latest = await deploy(ws);
    // a newer deployment of another workspace is never answered
    await deploy(other);
    const before = { mine: await count(ws), other: await count(other) };
    const r = await http().get(path(ws)).set(bearer(key.key));
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ workspaceId: ws, deploymentId: latest });
    expect(Object.keys(r.body).sort()).toEqual(['deploymentId', 'workspaceId']);
    expect({ mine: await count(ws), other: await count(other) }).toEqual(before);
  });

  test('a failed later deployment attempt is the current deployment: the latest attempt is answered, whatever its result', async () => {
    const ws = (await makeWorkspace('alice')).id;
    const key = await mint(ws, ['migration:write']);
    await openWindow(ws);
    const applied = await deploy(ws);
    expect((await http().get(path(ws)).set(bearer(key.key))).body).toEqual({ workspaceId: ws, deploymentId: applied });
    // a failed attempt is recorded as its own deployment row (result 'failed'), started after the applied one
    const failed = uuidv7();
    await adminSql(`insert into public.config_deployments (workspace_id, id, environment, actor_kind, actor_id, started_at, finished_at, result) values ($1, $2, 'local', 'user', $3, now() + interval '1 second', now() + interval '1 second', 'failed')`, [ws, failed, SEED.users.alice]);
    const r = await http().get(path(ws)).set(bearer(key.key));
    expect([r.status, r.body]).toEqual([200, { workspaceId: ws, deploymentId: failed }]);
  });

  test('a closed window answers 403 forbidden, with the code and message only', async () => {
    const ws = (await makeWorkspace('alice')).id;
    const key = await mint(ws, ['migration:write']);
    await deploy(ws);
    const r = await http().get(path(ws)).set(bearer(key.key));
    expect([r.status, r.body]).toEqual([403, { code: 'forbidden', message: 'The migration window is closed' }]);
  });

  test('a key of another workspace is refused, and answers nothing about either workspace', async () => {
    const ws = (await makeWorkspace('alice')).id;
    const other = (await makeWorkspace('alice')).id;
    const otherKey = await mint(other, ['migration:write']);
    await openWindow(ws);
    await openWindow(other);
    await deploy(ws);
    const r = await http().get(path(ws)).set(bearer(otherKey.key));
    expect([401, 403, 404]).toContain(r.status);
    expect(JSON.stringify(r.body)).not.toContain(ws);
  });

  test('a key without the migration scope, a session, no credential and a revoked migration key are all refused', async () => {
    const ws = (await makeWorkspace('alice')).id;
    await deploy(ws);
    await openWindow(ws);
    const reader = await mint(ws, ['config:read']);
    expect((await http().get(path(ws)).set(bearer(reader.key))).status).toBe(403);
    expect((await as('alice').get(path(ws))).status).toBe(403);
    expect((await http().get(path(ws))).status).toBe(401);
    const key = await mint(ws, ['migration:write']);
    expect((await http().get(path(ws)).set(bearer(key.key))).status).toBe(200);
    await as('alice').delete(`/v1/workspaces/${ws}/migration/window`).expect(200);
    expect((await http().get(path(ws)).set(bearer(key.key))).status).toBe(403); // the window was closed again
    await openWindow(ws);
    await as('alice').post(`/v1/workspaces/${ws}/api-keys/${key.id}/revoke`).send({ reason: 'test' }).expect(200);
    expect((await http().get(path(ws)).set(bearer(key.key))).status).toBe(401);
  });

  test('a migration key cannot hold another scope, so the route adds no scope to it', async () => {
    const ws = (await makeWorkspace('alice')).id;
    const r = await as('alice').post(`/v1/workspaces/${ws}/api-keys`).send({ name: 'k', scopes: ['migration:write', 'config:read'] });
    expect(r.status).toBe(422);
  });

  test('the route is a read: the other verbs on it are not routes', async () => {
    const ws = (await makeWorkspace('alice')).id;
    const key = await mint(ws, ['migration:write']);
    for (const verb of ['post', 'put', 'patch', 'delete'] as const) expect([verb, (await http()[verb](path(ws)).set(bearer(key.key))).status]).toEqual([verb, 404]);
  });
});
