import { SetMetadata } from '@nestjs/common';
import type { TenantEntity } from './tenant.service';

export const TENANT_ROUTE_KEY = 'wb:tenant-route';

/** How TenantGuard finds the route's workspace: the entity kind and the route param that holds its id (or slug). */
export interface TenantRoute {
  kind: TenantEntity;
  param: string;
  /** Where `param` is read from: the route params (default), a top-level field of the JSON body, or a query parameter. */
  from?: 'params' | 'body' | 'query';
}

/** Workspace route: `:ws` (id or slug) names the workspace. TenantGuard resolves it and checks membership. */
export const TenantWorkspace = (param = 'ws'): MethodDecorator & ClassDecorator =>
  SetMetadata(TENANT_ROUTE_KEY, { kind: 'workspace', param } satisfies TenantRoute);

/** Entity route: the workspace is the one owning entity `kind` whose id is in route param `param` (404 otherwise). */
export const TenantFrom = (kind: TenantEntity, param: string): MethodDecorator & ClassDecorator =>
  SetMetadata(TENANT_ROUTE_KEY, { kind, param } satisfies TenantRoute);

/**
 * Like `TenantFrom`, for the few routes that name their entity in the JSON body (`POST /v1/inflow/csv/upload-url {syncId}`).
 * A missing or non-string field is `404 not_found`, exactly like an unknown id.
 */
export const TenantFromBody = (kind: TenantEntity, field: string): MethodDecorator & ClassDecorator =>
  SetMetadata(TENANT_ROUTE_KEY, { kind, param: field, from: 'body' } satisfies TenantRoute);

/** Like `TenantFrom`, for routes that name their entity in the query string (`GET /v1/inflow/oauth/:provider/start?connectionId=`). A missing or non-string value is `404 not_found`. */
export const TenantFromQuery = (kind: TenantEntity, field: string): MethodDecorator & ClassDecorator =>
  SetMetadata(TENANT_ROUTE_KEY, { kind, param: field, from: 'query' } satisfies TenantRoute);

export const ALLOW_WHEN_SUSPENDED_KEY = 'wb:allow-when-suspended';

/**
 * (Track X, D4) Lets an active member through TenantGuard while the workspace is `suspended` (`/me`, the platform-access
 * list, revoke and the hidden-columns decision). Every other tenant route answers `403 workspace_suspended`.
 */
export const AllowWhenSuspended = (): MethodDecorator & ClassDecorator => SetMetadata(ALLOW_WHEN_SUSPENDED_KEY, true);

export const ALLOW_WITHOUT_SECOND_FACTOR_KEY = 'wb:allow-without-second-factor';

/**
 * (SP1-01c) Lets a member through TenantGuard while the workspace's second-factor policy covers them and their session is
 * still `aal1`. Only the routes the sign-in UI needs to learn *why* it is blocked (`/me`).
 */
export const AllowWithoutSecondFactor = (): MethodDecorator & ClassDecorator => SetMetadata(ALLOW_WITHOUT_SECOND_FACTOR_KEY, true);
