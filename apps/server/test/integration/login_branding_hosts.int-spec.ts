// CE-A2: the platform-host denylist over real HTTP, with non-loopback platform URLs.
import { randomUUID } from 'node:crypto';
import { createTestApp, type TestApp } from '../support/app';
import { dropCreatedWorkspaces, trackWorkspace } from '../support/factories';
import { as } from '../support/http';

describe('[security] login branding platform hosts', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp({
      env: {
        BUILDER_URL: 'https://builder.flow.example.com',
        OPS_URL: 'https://ops.flow.example.com',
        ADMIN_URL: 'https://admin.flow.example.com',
        STORAGE_PUBLIC_URL: 'https://files.cdn-flow.example.net',
      },
    });
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('platform hosts, their parent domain, its subdomains and the storage host are refused; a customer domain is accepted', async () => {
    const r = await as('carol').post('/v1/workspaces').send({ name: `hosts ${randomUUID().slice(0, 8)}` });
    expect(r.status).toBe(201);
    await trackWorkspace(r.body.id);
    const set = (host: string) => as('carol').patch(`/v1/workspaces/${r.body.id}`).send({ settings: { branding: { host } } });
    for (const h of ['builder.flow.example.com', 'OPS.flow.example.com', 'admin.flow.example.com', 'flow.example.com', 'login.flow.example.com', 'files.cdn-flow.example.net', 'x.cdn-flow.example.net']) {
      const res = await set(h);
      expect([h, res.status]).toEqual([h, 422]);
    }
    expect((await set('login.acme.example')).status).toBe(200);
  });
});
