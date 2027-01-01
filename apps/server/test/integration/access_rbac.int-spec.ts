import { PERMISSION_KEYS, type PermissionInfoDTO } from '@wb/types';
import { createTestApp, type TestApp } from '../support/app';
import { as } from '../support/http';

describe('[access] permission catalog', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(() => t?.close());

  test('GET /v1/permissions lists every permission key in catalog order with labels and groups', async () => {
    const r = await as('carol').get('/v1/permissions');
    expect(r.status).toBe(200);
    expect((r.body as PermissionInfoDTO[]).map((p) => p.key)).toEqual([...PERMISSION_KEYS]);
    expect(r.body[0]).toEqual({
      key: 'manage_workspace',
      label: expect.any(String),
      description: expect.any(String),
      group: expect.any(String),
    });
  });

  test('GET /v1/permissions needs a signed-in user', async () => {
    const r = await t.http.get('/v1/permissions');
    expect(r.status).toBe(401);
    expect(r.body.code).toBe('unauthenticated');
  });
});
