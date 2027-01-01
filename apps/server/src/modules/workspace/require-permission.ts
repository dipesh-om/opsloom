import {
  applyDecorators,
  type CallHandler,
  type ExecutionContext,
  Injectable,
  type NestInterceptor,
  SetMetadata,
  UseInterceptors,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { PermissionKey } from '@wb/types';
import { defer, type Observable, of, switchMap } from 'rxjs';
import { tenantContext } from '../tenant/tenant.guard';
import { PermissionService } from './permission.service';

const REQUIRE_PERMISSION_KEY = 'wb:require-permission';
const REQUIRE_ANY_PERMISSION_KEY = 'wb:require-any-permission';

/**
 * Checks the caller's workspace permission before the handler runs (403 `missing_permission`, `details {permission}`).
 * Tenant routes only (`@TenantWorkspace()` / `@TenantFrom`). Deliberately an interceptor, not a guard: route
 * interceptors run inside the global `AuditDeniedInterceptor`, so a refusal here is audited as `denied.<action>` on
 * routes that also carry `@AuditDenied(action)` (guard errors would bypass it). Modules using it import WorkspaceModule.
 */
export const RequirePermission = (perm: PermissionKey): MethodDecorator & ClassDecorator =>
  applyDecorators(SetMetadata(REQUIRE_PERMISSION_KEY, perm), UseInterceptors(RequirePermissionInterceptor));

/**
 * As `RequirePermission`, but any ONE of `perms` is enough (at least one key). A refusal names the first key in `details.permission`.
 * It only lets the caller reach the handler: a route that takes a weaker key must still narrow what that key may do itself.
 */
export const RequireAnyPermission = (...perms: [PermissionKey, ...PermissionKey[]]): MethodDecorator & ClassDecorator => {
  // the type forbids it, but a spread of an empty array compiles: an empty list would guard nothing, so refuse it at startup
  if (perms.length === 0) throw new Error('RequireAnyPermission needs at least one permission key');
  return applyDecorators(SetMetadata(REQUIRE_ANY_PERMISSION_KEY, perms), UseInterceptors(RequirePermissionInterceptor));
};

@Injectable()
export class RequirePermissionInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly permissions: PermissionService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const targets = [context.getHandler(), context.getClass()];
    const any = this.reflector.getAllAndOverride<PermissionKey[] | undefined>(REQUIRE_ANY_PERMISSION_KEY, targets);
    const perm = this.reflector.getAllAndOverride<PermissionKey | undefined>(REQUIRE_PERMISSION_KEY, targets);
    // both set (a class-level exact key and a method-level any-of): BOTH apply, so the weaker one never replaces the exact key
    const ctx = tenantContext();
    // deferred: a check that is never reached must not start (nor leave a rejection nobody handles)
    const exact: Observable<unknown> = perm ? defer(() => this.permissions.require(ctx, perm)) : of(undefined);
    const either: Observable<unknown> = any ? defer(() => this.permissions.requireAny(ctx, any)) : of(undefined);
    return exact.pipe(switchMap(() => either), switchMap(() => next.handle()));
  }
}
