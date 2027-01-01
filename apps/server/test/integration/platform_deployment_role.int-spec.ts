import { DeploymentLimiter } from '../../src/modules/platform/deployment.limiter';
import { createTestApp } from '../support/app';

/** MIG1-T8: GET /v1/platform/deployment says which deployment this server is. No auth, one field, and a bad value stops the boot (fail closed). */
describe('[platform] deployment role', () => {
  const roleOf = async (value: string | undefined) => {
    const t = await createTestApp({ env: { WB_DEPLOYMENT_ROLE: value } });
    try {
      return await t.http.get('/v1/platform/deployment'); // no Authorization header
    } finally {
      await t.close();
    }
  };

  test.each(['production', 'staging', 'dev'] as const)('reports %s without a sign-in', async (role) => {
    const r = await roleOf(role);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ role });
  });

  test('role_defaults_to_dev', async () => {
    const r = await roleOf(undefined);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ role: 'dev' });
    expect((await roleOf('')).body).toEqual({ role: 'dev' }); // an empty value counts as unset, like every other variable
  });

  test('an unrecognised value refuses to boot and never reports staging', async () => {
    for (const bad of ['prod', 'Staging', 'STAGING', 'stagingx', ' staging', 'true', '1']) {
      await expect(createTestApp({ env: { WB_DEPLOYMENT_ROLE: bad } })).rejects.toThrow(/WB_DEPLOYMENT_ROLE/);
    }
  });

  test('exposes nothing but the role', async () => {
    const r = await roleOf('staging');
    expect(Object.keys(r.body)).toEqual(['role']);
  });

  test('answers 429 rate_limited beyond the per-address limit', async () => {
    const t = await createTestApp({ providers: [{ provide: DeploymentLimiter, useValue: new DeploymentLimiter({ perIp: 2 }) }] });
    try {
      expect((await t.http.get('/v1/platform/deployment')).status).toBe(200);
      expect((await t.http.get('/v1/platform/deployment')).status).toBe(200);
      const r = await t.http.get('/v1/platform/deployment');
      expect(r.status).toBe(429);
      expect(r.body.code).toBe('rate_limited');
    } finally {
      await t.close();
    }
  });
});
