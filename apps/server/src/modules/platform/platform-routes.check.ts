import type { PlatformRouteMeta } from './platform-route.decorator';

const PLATFORM_PATH_PREFIX = '/v1/platform';

/** A route as discovered from Nest's metadata: its full path and the metadata the guards read. */
export interface DiscoveredRoute {
  path: string;
  /** Lower-case HTTP method (`get`, `post` ...), when the discovery reports it. */
  method?: string;
  meta: { platform?: Pick<PlatformRouteMeta, 'permission'> & Partial<PlatformRouteMeta>; tenant?: unknown; internal?: boolean; public?: boolean };
}

/** The one route under `/v1/platform` that is public (no sign-in): MIG1-T8's deployment role. Exact method and path; nothing else may be public there. */
const PUBLIC_PLATFORM_ROUTE = { method: 'get', path: '/v1/platform/deployment' } as const;
const isPublicPlatformRoute = (r: DiscoveredRoute): boolean => r.path === PUBLIC_PLATFORM_ROUTE.path && r.method?.toLowerCase() === PUBLIC_PLATFORM_ROUTE.method;

export const isPlatformPath = (path: string): boolean => path === PLATFORM_PATH_PREFIX || path.startsWith(`${PLATFORM_PATH_PREFIX}/`);

/**
 * Review Focus 1: a `/v1/platform` route without `@PlatformRoute` would be open to every signed-in user. Fails the boot when discovery finds no `/v1/platform` route at all, and
 * (`invalid_platform_route: <path>[, <path>…]`) when
 *  - `GET /v1/platform/deployment` is the one public route there: it must be `@Public()` and carry nothing else;
 *  - a route under `/v1/platform` lacks `@PlatformRoute`, or also carries a tenant decorator, `@Internal()` or `@Public()`;
 *  - a route outside `/v1/platform` carries `@PlatformRoute`, or carries both it and a tenant decorator.
 */
export function assertPlatformRoutes(routes: DiscoveredRoute[]): void {
  // discovery that finds nothing is a broken scan, not a clean app: GET /v1/platform/me always exists
  if (!routes.some((r) => isPlatformPath(r.path))) throw new Error('invalid_platform_route: discovery found no /v1/platform routes');
  const bad = routes
    .filter((r) => {
      const m = r.meta;
      // the public route must be public, with no platform, tenant or internal marker; any other route in the prefix is as before
      if (isPublicPlatformRoute(r)) return m.public !== true || m.platform !== undefined || m.tenant !== undefined || m.internal === true;
      if (isPlatformPath(r.path)) return !m.platform || m.tenant !== undefined || m.internal === true || m.public === true;
      return m.platform !== undefined;
    })
    .map((r) => r.path);
  if (bad.length > 0) throw new Error(`invalid_platform_route: ${[...new Set(bad)].join(', ')}`);
}
