import { type CallHandler, type ExecutionContext, Injectable, Logger, type NestInterceptor } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { catchError, from, mergeMap, type Observable, throwError } from 'rxjs';
import { sql } from 'kysely';
import { PlatformError } from '../../common/errors';
import { tryGetRequestContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import { isPgError, mapPgError } from '../../db/pg-errors';
import { deniedCoalesceKey } from './platform-denied-key';
import { PLATFORM_AUDIT_DENIED_KEY } from './platform-route.decorator';

/**
 * Covers the 403s a platform handler raises itself (`PT403` or `42501 platform_forbidden` from a `private.platform_*` helper, or a `PlatformError`
 * `missing_permission` / `forbidden` / `mfa_required`): writes `denied.platform.<action>`, coalesced per actor, action and minute, for routes
 * marked `@PlatformAuditDenied(action)`. Guard refusals never reach it: `PlatformGuard` audits those itself. The write never
 * changes the response.
 */
@Injectable()
export class PlatformAuditDeniedInterceptor implements NestInterceptor {
  readonly #logger = new Logger(PlatformAuditDeniedInterceptor.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly db: DbService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const action = this.reflector.get<string | undefined>(PLATFORM_AUDIT_DENIED_KEY, context.getHandler());
    if (!action) return next.handle();
    return next.handle().pipe(
      catchError((err: unknown) => {
        const denied = deniedCode(err);
        if (!denied) return throwError(() => err);
        return from(this.#write(action, denied)).pipe(mergeMap(() => throwError(() => err)));
      }),
    );
  }

  async #write(action: string, code: string): Promise<void> {
    const rc = tryGetRequestContext();
    const actor = rc?.actor;
    if (!rc || actor?.kind !== 'user' || !actor.userId) return;
    try {
      await this.db.withPlatform({ actor, requestId: rc.requestId }, (tx) =>
        sql`select private.platform_audit(${`denied.platform.${action}`}, 'platform_route', null, null::uuid, null, ${JSON.stringify({ code })}::jsonb, ${rc.requestId}, ${deniedCoalesceKey(code)}, false)`.execute(tx),
      );
    } catch (e) {
      this.#logger.warn(`denied audit write failed: ${(e as Error).message}`);
    }
  }
}

/** The error code when `err` is a 403-family refusal, else null. */
function deniedCode(err: unknown): string | null {
  const e = isPgError(err) ? mapPgError(err) : err;
  if (e instanceof PlatformError && ['forbidden', 'missing_permission', 'not_platform_member', 'mfa_required'].includes(e.code)) return e.code;
  return null;
}
