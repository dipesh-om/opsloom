import { type CallHandler, type ExecutionContext, Injectable, type NestInterceptor } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { sql } from 'kysely';
import { type Observable, from, mergeMap } from 'rxjs';
import { tryGetRequestContext } from '../../../common/request-context';
import { assertConfigWritable, configLockedError } from '../../../db/config-lock-check';
import { DbService } from '../../../db/db.service';
import { CONFIG_WRITE_KEY } from './config-write.decorator';

export { configLockedError };

/**
 * Global. A route marked `@ConfigWrite()` is refused with `config_locked` while the workspace is `locked` and no unlock window is open
 * (`config_unlocked_until` null or past). The state is read from the primary at the time of the request (a replica could still show the old mode).
 * Fails closed: a tagged route with no actor or workspace in the request, or a workspace with no row, is refused. This is the early refusal (before body validation); the
 * request is also marked so that every write transaction it opens re-checks inside itself (`DbService`), which is what makes check-and-write atomic against `lock`.
 */
@Injectable()
export class ConfigLockInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly db: DbService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http' || !this.reflector.getAllAndOverride<boolean | undefined>(CONFIG_WRITE_KEY, [context.getHandler(), context.getClass()])) return next.handle();
    return from(this.#assertOpen()).pipe(mergeMap(() => next.handle()));
  }

  async #assertOpen(): Promise<void> {
    const rc = tryGetRequestContext();
    if (!rc?.actor || !rc.workspaceId) throw configLockedError();
    const ctx = { workspaceId: rc.workspaceId, actor: rc.actor, requestId: rc.requestId };
    const row = await this.db.withTenantRead(
      ctx,
      async (tx) => (await sql<{ locked: boolean }>`select (config_mode <> 'open' and (config_unlocked_until is null or config_unlocked_until <= now())) as locked from public.workspaces where id = ${ctx.workspaceId}::uuid`.execute(tx)).rows[0],
      { primary: true },
    );
    if (!row || row.locked) throw configLockedError();
    rc.configWrite = true;
  }
}
