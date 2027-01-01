import { OpenApiBuilder } from '../../src/modules/health/openapi.builder';
import { createTestApp, type TestApp } from '../support/app';

describe('[platform] /v1/openapi.json', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(() => t?.close());

  test('is public and OpenAPI 3.1', async () => {
    const r = await t.http.get('/v1/openapi.json');
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/application\/json/);
    expect(r.body.openapi).toBe('3.1.0');
  });

  test('lists the workspace routes and health', async () => {
    const p = (await t.http.get('/v1/openapi.json')).body.paths;
    expect(Object.keys(p)).toEqual(expect.arrayContaining(['/v1/workspaces', '/v1/workspaces/{ws}/me', '/health', '/health/ready', '/v1/openapi.json']));
    expect(p['/v1/workspaces/{ws}/me'].get.responses['200'].content['application/json'].schema).toEqual({ $ref: '#/components/schemas/MeDTO' });
    expect(p['/v1/workspaces/{ws}/me'].get.security).toEqual([{ bearer: [] }]);
    expect(p['/health'].get.security).toEqual([]);
  });

  test('every $ref resolves to a component', async () => {
    const doc = (await t.http.get('/v1/openapi.json')).body;
    const refs = new Set<string>();
    const walk = (v: unknown): void => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === 'object') {
        for (const [k, x] of Object.entries(v)) {
          if (k === '$ref' && typeof x === 'string') refs.add(x);
          else walk(x);
        }
      }
    };
    walk(doc);
    for (const ref of refs) expect(doc.components.schemas[ref.replace('#/components/schemas/', '')]).toBeDefined();
  });

  test('every /v1 route declares a @Contract', () => {
    expect(t.app.get(OpenApiBuilder).listRoutesWithoutContract()).toEqual([]);
  });
});
