// PUB-FLAKE-WSKEY: `trackWorkspace` must have the workspace key cached when it returns, because `dataSchemaOf` is sync.
// It used to fire `primeWorkspaceKey` without awaiting it, so on a loaded runner a test that called `dataSchemaOf` right
// after `trackWorkspace` threw "unknown workspace (call primeWorkspaceKey first)". The key lookup is delayed here to
// force that interleaving; the first test fails against the old fire-and-forget version.
import { randomUUID } from 'node:crypto';
import { createTestApp, type TestApp } from '../support/app';
import { dataSchemaOf, dropCreatedWorkspaces, trackWorkspace } from '../support/factories';
import { as } from '../support/http';

jest.mock('../support/db', () => {
  const actual = jest.requireActual('../support/db');
  return {
    ...actual,
    adminSql: async (sql: string, params?: unknown[]) => {
      if (/select key from public\.workspaces/.test(sql)) await new Promise((r) => setTimeout(r, 300)); // a slow runner
      return actual.adminSql(sql, params);
    },
  };
});

describe('[testing] trackWorkspace primes the workspace key', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('dataSchemaOf works as soon as trackWorkspace resolves, even when the key lookup is slow', async () => {
    const r = await as('carol').post('/v1/workspaces').send({ name: `Track ${randomUUID().slice(0, 8)}` });
    expect(r.status).toBe(201);
    await trackWorkspace(r.body.id);
    expect(dataSchemaOf(r.body.id)).toMatch(/^data_[a-z0-9_]+$/);
  });

  test('a failed prime fails the caller instead of being swallowed', async () => {
    await expect(trackWorkspace(randomUUID())).rejects.toThrow(/unknown workspace/);
  });
});
