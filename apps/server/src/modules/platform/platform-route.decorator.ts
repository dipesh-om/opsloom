import { SetMetadata } from '@nestjs/common';
import type { PlatformPermissionKey } from '@wb/types';

export const PLATFORM_ROUTE_KEY = 'wb:platform-route';
export const PLATFORM_AUDIT_DENIED_KEY = 'wb:platform-audit-denied';

export interface PlatformRouteMeta {
  /** The platform permission the caller must hold, or `'signed_in'` (any signed-in user; only `GET /v1/platform/me`). */
  permission: PlatformPermissionKey | 'signed_in';
  /** Name used in `denied.platform.<action>` rows, e.g. `workspaces.list`; derived from the route when absent. */
  action?: string;
}

/**
 * Marks a route as a platform-administration route (02 §12.4). `PlatformGuard` acts only on these. Routes under
 * `/v1/platform` must carry it, and it never goes together with a tenant decorator (`assertPlatformRoutes` fails the boot).
 */
export const PlatformRoute = (permission: PlatformRouteMeta['permission'], opts: { action?: string } = {}): MethodDecorator & ClassDecorator =>
  SetMetadata(PLATFORM_ROUTE_KEY, { permission, ...(opts.action ? { action: opts.action } : {}) } satisfies PlatformRouteMeta);

/**
 * On a handler that can answer a 403 from inside its service (for example `missing_permission` raised by a SQL helper): the
 * interceptor writes `denied.platform.<action>` (coalesced per actor, action and minute). Guard refusals are written by
 * `PlatformGuard` itself.
 */
export const PlatformAuditDenied = (action: string): MethodDecorator => SetMetadata(PLATFORM_AUDIT_DENIED_KEY, action);
