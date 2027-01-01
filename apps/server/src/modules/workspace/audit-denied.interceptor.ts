import { type CallHandler, type ExecutionContext, Injectable, Logger, type NestInterceptor, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ERROR_CODES } from '@wb/types';
import { catchError, from, mergeMap, type Observable, throwError } from 'rxjs';
import { PlatformError } from '../../common/errors';
import { tryGetRequestContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import { AuditService } from './audit.service';

const AUDIT_DENIED_KEY = 'wb:audit-denied';

/**
 * Marks a privileged operation (C5/K-1): when the handler throws a `PlatformError` of family `PT403`, the global
 * `AuditDeniedInterceptor` writes `denied.<action>` in a new transaction (the handler's rolled back) and rethrows.
 * `action` is the spec §5.2 action name, e.g. `@AuditDenied('member.update')`.
 */
export const AuditDenied = (action: string): MethodDecorator & ClassDecorator => SetMetadata(AUDIT_DENIED_KEY, action);

/** The denied row's `target_type`: the action's prefix (`member.update` → `member`). `target_id` is always null. */
export const deniedTargetType = (action: string): string => action.split('.')[0];

const isForbidden = (err: unknown): err is PlatformError => err instanceof PlatformError && ERROR_CODES[err.code].family === 'PT403';

/**
 * Registered as an `APP_INTERCEPTOR` by WorkspaceModule, so it wraps every route (outside route-level interceptors
 * such as `@RequirePermission`'s) and acts only on handlers marked `@AuditDenied`. Guard errors (TenantGuard's
 * `suspended`) happen before interceptors and are not audited. The row is written only when the request resolved a
 * tenant (`workspaceId` + actor); a failing audit write is logged and never replaces the original error.
 */
@Injectable()
export class AuditDeniedInterceptor implements NestInterceptor {
  readonly #log = new Logger(AuditDeniedInterceptor.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly db: DbService,
    private readonly audit: AuditService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const action = this.reflector.getAllAndOverride<string | undefined>(AUDIT_DENIED_KEY, [context.getHandler(), context.getClass()]);
    if (!action) return next.handle();
    return next.handle().pipe(
      catchError((err: unknown) => {
        if (!isForbidden(err)) return throwError(() => err);
        return from(this.#writeDenied(action, err)).pipe(mergeMap(() => throwError(() => err)));
      }),
    );
  }

  async #writeDenied(action: string, err: PlatformError): Promise<void> {
    const rc = tryGetRequestContext();
    if (!rc?.actor || !rc.workspaceId) return;
    const ctx = { workspaceId: rc.workspaceId, actor: rc.actor, requestId: rc.requestId };
    try {
      await this.db.withTenant(ctx, (tx) =>
        this.audit.write(tx, ctx, { action: `denied.${action}`, targetType: deniedTargetType(action), targetId: null, data: { code: err.code } }),
      );
    } catch (e) {
      this.#log.error({ err: e, action }, 'failed to write the denied audit entry');
    }
  }
}
