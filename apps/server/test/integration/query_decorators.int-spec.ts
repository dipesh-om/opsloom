import { Reflector } from '@nestjs/core';
import { CONTRACT_KEY, type ContractSpec } from '../../src/common/contract';
import { RATE_LIMIT_KEY, type RouteRateLimit } from '../../src/common/rate-limit';
import { OpenApiBuilder } from '../../src/modules/health/openapi.builder';
import { QUERY_RATE_LIMITS } from '../../src/modules/rows/query/rate-limits';
import { QueryController } from '../../src/modules/rows/query/query.controller';
import { RateLimitService } from '../../src/modules/ratelimit/ratelimit.service';
import { UserStateController } from '../../src/modules/tables/views/user-state.controller';
import { ViewsController } from '../../src/modules/tables/views/views.controller';
import { createTestApp, type TestApp } from '../support/app';
import { dropCreatedWorkspaces } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';
import { makeQueryFixture, type QueryFixture } from '../support/query-fixture';

// Track B x N: B's routes carry N's `@Contract` (OpenAPI; N's decorator is metadata only, it does not validate
// responses) and `@RateLimit` on the expensive reads (export, global search, facets).

let t: TestApp;
let fx: QueryFixture;
beforeAll(async () => {
  t = await createTestApp();
  fx = await makeQueryFixture();
}, 60_000);
afterAll(async () => {
  await dropCreatedWorkspaces();
  await t?.close();
});

const reflector = new Reflector();
const contractOf = (ctl: object, name: string): ContractSpec | undefined => reflector.get<ContractSpec | undefined>(CONTRACT_KEY, (ctl as Record<string, never>)[name]);
const limitOf = (ctl: object, name: string): RouteRateLimit | undefined => reflector.get<RouteRateLimit | undefined>(RATE_LIMIT_KEY, (ctl as Record<string, never>)[name]);

describe('[query] @Contract on every B route', () => {
  test('no B route is missing a contract', () => {
    const missing = t.app.get(OpenApiBuilder).listRoutesWithoutContract();
    expect(missing.filter((r) => /\/(rows|facets|group-counts|export|search|views|user-state)\b/.test(r))).toEqual([]);
  });

  test('the OpenAPI document names the response schema of each read route', async () => {
    const p = (await t.http.get('/v1/openapi.json')).body.paths;
    const ref = (path: string, method = 'get') => p[path]?.[method]?.responses?.['200']?.content?.['application/json']?.schema?.$ref;
    expect(ref('/v1/tables/{id}/rows')).toBe('#/components/schemas/ListRowsResult');
    expect(ref('/v1/tables/{id}/facets/{columnId}')).toBe('#/components/schemas/FacetResult');
    expect(ref('/v1/tables/{id}/group-counts/{columnId}')).toBe('#/components/schemas/FacetResult');
    expect(p['/v1/tables/{id}/export']?.get).toBeDefined();
    expect(p['/v1/workspaces/{ws}/search']?.get).toBeDefined();
    expect(p['/v1/tables/{id}/views']?.get).toBeDefined();
    expect(p['/v1/tables/{id}/views']?.post?.responses?.['201']).toBeDefined();
    expect(p['/v1/views/{id}']?.delete?.responses?.['204']).toBeDefined();
    expect(p['/v1/tables/{id}/user-state']?.get).toBeDefined();
    expect(p['/v1/tables/{id}/user-state']?.put).toBeDefined();
  });

  test('the GET user-state contract admits the JSON null body', () => {
    expect(contractOf(UserStateController.prototype, 'get')?.response?.safeParse(null).success).toBe(true);
    expect(contractOf(UserStateController.prototype, 'get')?.response?.safeParse({ nope: 1 }).success).toBe(false);
  });

  test('a response that breaks a route contract is detected by its schema', () => {
    const list = contractOf(QueryController.prototype, 'list')!;
    expect(list.response?.safeParse({ rows: [], nextCursor: null, total: 0, totalIsEstimate: false }).success).toBe(true);
    expect(list.response?.safeParse({ rows: 'x' }).success).toBe(false);
    expect(contractOf(ViewsController.prototype, 'remove')).toMatchObject({ response: null, status: 204 });
    expect(contractOf(ViewsController.prototype, 'create')).toMatchObject({ status: 201 });
  });
});

describe('[query] @RateLimit on the expensive reads', () => {
  test('export, global search and facets carry a bucket; plain list does not', () => {
    expect(limitOf(QueryController.prototype, 'exportCsv')).toMatchObject({ bucket: 'query-export', ...QUERY_RATE_LIMITS.export });
    expect(limitOf(QueryController.prototype, 'search')).toMatchObject({ bucket: 'query-search', ...QUERY_RATE_LIMITS.search });
    expect(limitOf(QueryController.prototype, 'facets')).toMatchObject({ bucket: 'query-facets', ...QUERY_RATE_LIMITS.facets });
    expect(limitOf(QueryController.prototype, 'list')).toBeUndefined();
  });

  test('an exhausted export bucket answers 429 rate_limited with Retry-After; other buckets and list still answer', async () => {
    const rl = t.app.get(RateLimitService);
    const { capacity, refillPerMinute } = QUERY_RATE_LIMITS.export;
    for (let i = 0; i < capacity; i++) expect((await rl.take(fx.ws, `route:query-export:user:${SEED.users.alice}`, { capacity, refillPerMinute })).allowed).toBe(true);
    const r = await as('alice').get(`/v1/tables/${fx.itemsId}/export`);
    expect(r.status).toBe(429);
    expect(r.body).toMatchObject({ code: 'rate_limited', details: { retryAfterSeconds: expect.any(Number) } });
    expect(Number(r.headers['retry-after'])).toBeGreaterThan(0);
    expect((await as('alice').get(`/v1/tables/${fx.itemsId}/rows`)).status).toBe(200);
  });
});
