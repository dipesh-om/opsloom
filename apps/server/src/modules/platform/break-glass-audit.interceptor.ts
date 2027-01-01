import { type CallHandler, type ExecutionContext, Injectable, type NestInterceptor } from '@nestjs/common';
import type { Request } from 'express';
import { sql } from 'kysely';
import { mergeMap, type Observable } from 'rxjs';
import { tryGetRequestContext } from '../../common/request-context';
import { DbService } from '../../db/db.service';
import { PlatformAuditService } from './platform-audit.service';
import { routeTemplate } from './break-glass';

/**
 * Global interceptor: the per-read audit of break-glass access (D1 "Audit"). A successful request carrying a break-glass actor
 * writes `platform.break_glass.read` (target the grant) in its own `withPlatformWorker` transaction, before the response is
 * sent, so a failed audit write fails the read (fail closed). Table reads are coalesced per grant, route template and
 * minute (`data.count`); report reads (`/v1/reports...`) are NOT coalesced: one row per read, carrying the `reportId`. The
 * first read of a grant also writes `platform.break_glass.used` to the workspace's own `audit_log`, once per grant.
 */
@Injectable()
export class BreakGlassAuditInterceptor implements NestInterceptor {
  constructor(
    private readonly db: DbService,
    private readonly audit: PlatformAuditService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const rc = tryGetRequestContext();
    const bg = rc?.actor?.breakGlass;
    if (!rc || !rc.actor || !bg || !rc.workspaceId) return next.handle();
    const ws = rc.workspaceId;
    const actor = rc.actor;
    const req = context.switchToHttp().getRequest<Request>();
    return next.handle().pipe(
      mergeMap(async (value: unknown) => {
        const route = routeTemplate(req);
        const isReport = /^\/?v1\/reports(\/|$)/.test(String((req.route as { path?: unknown } | undefined)?.path ?? req.path));
        const reportId = isReport ? (typeof req.params?.id === 'string' ? req.params.id : (req.params?.reportId as string | undefined) ?? null) : null;
        const { breakGlass: _bg, ...plain } = actor; // the audit write is a platform write, not part of the read-only view
        const ctx = { actor: plain as typeof actor, requestId: rc.requestId };
        await this.db.withPlatformWorker(ctx, ws, 'platform_admin', async (tx) => {
          // once per grant: the lock serialises two first reads, the existence check makes the second a no-op
          await sql`select pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${'bg_used:' + bg.grantId}, 0))`.execute(tx);
          const used = await sql`
            select 1 from public.audit_log where workspace_id = ${ws}::uuid and action = 'platform.break_glass.used' and target_id = ${bg.grantId}`.execute(tx);
          if (used.rows.length === 0) {
            await this.audit.writeBoth(tx, ctx, ws, {
              action: 'platform.break_glass.used',
              targetType: 'access_grant',
              targetId: bg.grantId,
              data: { grantId: bg.grantId, route },
            });
          }
          await this.audit.write(tx, ctx, {
            action: 'platform.break_glass.read',
            targetType: 'access_grant',
            targetId: bg.grantId,
            workspaceId: ws,
            data: { grantId: bg.grantId, route, ...(reportId ? { reportId } : {}) },
            coalesceKey: isReport ? null : `${bg.grantId}:${route}:${new Date().toISOString().slice(0, 16)}`,
          });
        });
        return value;
      }),
    );
  }
}
