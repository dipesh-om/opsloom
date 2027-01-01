import { AccessGrantDTOSchema, PageSchema } from '@wb/types';
import { PlatformModule } from '../../src/modules/platform/platform.module';
import { isPlatformPath } from '../../src/modules/platform/platform-routes.check';
import { createTestApp, type TestApp } from '../support/app';
import { dropAccessGrants, dropCreatedWorkspaces, makeAccessGrant, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { cleanPlatformFixtures, hasCaseEnrichment, PLATFORM_GATE_CASES, resolveCase } from '../support/platform-gate-cases';

jest.setTimeout(60_000);

describe('[platform-admin] platform contracts', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterEach(async () => {
    await dropAccessGrants();
    await cleanPlatformFixtures();
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test.each(PLATFORM_GATE_CASES)('$method $template: the success response parses with its DTO schema', async (c) => {
    expect(hasCaseEnrichment(c)).toBe(true);
    expect(c.response).not.toBeUndefined();
    const req = await resolveCase(c);
    const r = await as(c.caller ?? 'pat')[c.method](req.path).send(req.body ?? {});
    expect([r.status, r.body]).toEqual([expect.any(Number), r.body]);
    expect(r.status).toBeLessThan(300);
    if (c.response === null) {
      expect(r.status).toBe(204);
      expect(r.text).toBe('');
    } else {
      const parsed = (c.response as NonNullable<typeof c.response>).parse(r.body);
      expect(parsed).toBeDefined();
    }
  });

  test('the workspace-facing platform-access routes parse with AccessGrantDTO / Page<AccessGrantDTO>', async () => {
    const ws = (await makeWorkspace('zed')).id;
    const grant = await makeAccessGrant('quinn', ws);
    const list = await as('zed').get(`/v1/workspaces/${ws}/platform-access`);
    expect(list.status).toBe(200);
    const page = PageSchema(AccessGrantDTOSchema).parse(list.body);
    expect(page.items.map((g) => g.id)).toEqual([grant.id]);
    const revoked = await as('zed').post(`/v1/workspaces/${ws}/platform-access/${grant.id}/revoke`).send({});
    expect(revoked.status).toBe(200);
    expect(AccessGrantDTOSchema.parse(revoked.body)).toMatchObject({ id: grant.id });
    const pending = await makeAccessGrant('quinn', ws, { includeHidden: 'pending' });
    const decided = await as('zed').post(`/v1/workspaces/${ws}/platform-access/${pending.id}/hidden-columns`).send({ decision: 'refuse', reason: 'not needed' });
    expect([decided.status, decided.body]).toEqual([200, decided.body]);
    expect(AccessGrantDTOSchema.parse(decided.body)).toMatchObject({ id: pending.id });
  });

  test('every platform route is in /v1/openapi.json', async () => {
    const paths = (await t.http.get('/v1/openapi.json')).body.paths as Record<string, Record<string, { responses: Record<string, unknown> }>>;
    const toOpenApi = (p: string): string => p.replace(/:(\w+)/g, '{$1}');
    const routes = t.app
      .get(PlatformModule, { strict: false })
      .routes()
      .filter((r) => isPlatformPath(r.path));
    expect(routes.length).toBeGreaterThan(PLATFORM_GATE_CASES.length);
    for (const r of routes) {
      const op = paths[toOpenApi(r.path)]?.[r.method as string];
      expect([r.method, r.path, op !== undefined]).toEqual([r.method, r.path, true]);
    }
    for (const c of PLATFORM_GATE_CASES) {
      const op = paths[toOpenApi(c.template)]?.[c.method];
      expect(Object.keys(op.responses)).toContain(c.response === null ? '204' : '200');
    }
  });
});
