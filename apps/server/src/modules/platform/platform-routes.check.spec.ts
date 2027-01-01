import { assertPlatformRoutes, type DiscoveredRoute } from './platform-routes.check';

const routes = (r: DiscoveredRoute[]): DiscoveredRoute[] => r;

describe('[security] platform route boot check', () => {
  test('a /v1/platform route without @PlatformRoute fails the boot', () =>
    expect(() => assertPlatformRoutes(routes([{ path: '/v1/platform/x', meta: {} }]))).toThrow('invalid_platform_route: /v1/platform/x'));
  test('a /v1/platform route with a tenant decorator fails the boot', () =>
    expect(() => assertPlatformRoutes(routes([{ path: '/v1/platform/x', meta: { platform: { permission: 'view_platform' }, tenant: { kind: 'workspace', param: 'ws' } } }]))).toThrow('invalid_platform_route'));
  test('a tenant route carrying @PlatformRoute fails the boot', () =>
    expect(() => assertPlatformRoutes(routes([{ path: '/v1/platform/me', meta: { platform: { permission: 'signed_in' } } }, { path: '/v1/workspaces/:ws/x', meta: { platform: { permission: 'view_platform' } } }]))).toThrow('invalid_platform_route: /v1/workspaces/:ws/x'));
  test('a /v1/platform route that accepts the internal token or is public fails the boot', () => {
    expect(() => assertPlatformRoutes(routes([{ path: '/v1/platform/x', meta: { platform: { permission: 'view_platform' }, internal: true } }]))).toThrow('invalid_platform_route');
    expect(() => assertPlatformRoutes(routes([{ path: '/v1/platform/x', meta: { platform: { permission: 'view_platform' }, public: true } }]))).toThrow('invalid_platform_route');
  });
  test('a /v1/platform route with @PlatformRoute and nothing else passes; other routes are ignored; every offender is named', () => {
    expect(() => assertPlatformRoutes(routes([{ path: '/v1/platform/me', meta: { platform: { permission: 'signed_in' } } }, { path: '/v1/workspaces', meta: {} }]))).not.toThrow();
    expect(() => assertPlatformRoutes(routes([{ path: '/v1/platform/a', meta: {} }, { path: '/v1/platform/b', meta: {} }]))).toThrow(/\/v1\/platform\/a.*\/v1\/platform\/b/);
  });
  test('a path that merely starts with the platform prefix (/v1/platformx) is not a platform route', () =>
    expect(() => assertPlatformRoutes(routes([{ path: '/v1/platform/me', meta: { platform: { permission: 'signed_in' } } }, { path: '/v1/platformx', meta: {} }]))).not.toThrow());
  test('GET /v1/platform/deployment is the one public route under the prefix', () => {
    const me = { path: '/v1/platform/me', meta: { platform: { permission: 'signed_in' as const } } };
    const dep = (over: Partial<DiscoveredRoute> = {}): DiscoveredRoute => ({ path: '/v1/platform/deployment', method: 'get', meta: { public: true }, ...over });
    expect(() => assertPlatformRoutes(routes([me, dep()]))).not.toThrow();
    expect(() => assertPlatformRoutes(routes([me, dep({ method: 'post' })]))).toThrow('invalid_platform_route: /v1/platform/deployment');
    expect(() => assertPlatformRoutes(routes([me, dep({ meta: {} })]))).toThrow('invalid_platform_route');
    expect(() => assertPlatformRoutes(routes([me, dep({ meta: { public: true, platform: { permission: 'view_platform' } } })]))).toThrow('invalid_platform_route');
    expect(() => assertPlatformRoutes(routes([me, dep({ meta: { public: true, internal: true } })]))).toThrow('invalid_platform_route');
    expect(() => assertPlatformRoutes(routes([me, dep({ path: '/v1/platform/deployment/x' })]))).toThrow('invalid_platform_route');
  });
  test('an aliased (array) path carries the same check: a public alias under /v1/platform is rejected', () => {
    const me = { path: '/v1/platform/me', meta: { platform: { permission: 'signed_in' as const } } };
    // discovery reports each base x sub combination as its own route, so an alias is a route of its own with the same metadata
    expect(() => assertPlatformRoutes(routes([me, { path: '/v1/platform/deployment', method: 'get', meta: { public: true } }, { path: '/v1/platform/deployment-alias', method: 'get', meta: { public: true } }]))).toThrow('invalid_platform_route: /v1/platform/deployment-alias');
    expect(() => assertPlatformRoutes(routes([me, { path: '/v1/platform/other/deployment', method: 'get', meta: { public: true } }]))).toThrow('invalid_platform_route');
  });
  test('a class-level @Public() on a platform controller is rejected (every handler inherits it)', () => {
    // routes() resolves metadata with getAllAndOverride([handler, class]), so a class-level @Public() shows as public on each handler
    expect(() => assertPlatformRoutes(routes([{ path: '/v1/platform/me', method: 'get', meta: { platform: { permission: 'signed_in' }, public: true } }]))).toThrow('invalid_platform_route: /v1/platform/me');
    expect(() => assertPlatformRoutes(routes([{ path: '/v1/platform/members', method: 'get', meta: { platform: { permission: 'view_platform' }, public: true } }, { path: '/v1/platform/me', meta: { platform: { permission: 'signed_in' } } }]))).toThrow('invalid_platform_route: /v1/platform/members');
  });
  test('discovery that finds no /v1/platform route at all fails the boot (a broken scan must not pass silently)', () => {
    expect(() => assertPlatformRoutes([])).toThrow('invalid_platform_route');
    expect(() => assertPlatformRoutes(routes([{ path: '/v1/workspaces', meta: {} }]))).toThrow('invalid_platform_route');
  });
});
