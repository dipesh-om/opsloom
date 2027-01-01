import { type CanActivate, type ExecutionContext, Inject, Injectable, Logger } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { platformPermissionsFor, PlatformRoleEnum, type PlatformRole } from '@wb/types';
import type { Request } from 'express';
import { sql } from 'kysely';
import { PlatformError } from '../../common/errors';
import { getRequestContext, type Actor } from '../../common/request-context';
import { ENV, type Env } from '../../config/env';
import { DbService } from '../../db/db.service';
import { deniedCoalesceKey } from './platform-denied-key';
import { PLATFORM_ROUTE_KEY, type PlatformRouteMeta } from './platform-route.decorator';

export const BREAK_GLASS_HEADER = 'x-wb-break-glass';

/**
 * Global guard, after JwtGuard and TenantGuard (02 §12.4 "Guard contract"). Acts only on `@PlatformRoute` routes:
 *  - the actor must be a signed-in user, and never an internal token (`forbidden`);
 *  - a break-glass header is never valid here (`bad_request`): break-glass opens tenant routes, not platform ones;
 *  - the platform role is read from `platform_members` on every request (`private.platform_role()`, no cache), so a grant,
 *    demotion or removal takes effect on the next request;
 *  - no role → `not_platform_member`; a role without the route's permission → `missing_permission {permission}`;
 *    `aal2` required (`mfa_required`) when `PLATFORM_REQUIRE_AAL2`, except on `signed_in` routes (`/me`).
 * It never sets `RequestContext.workspaceId`: platform admins have no implicit access to workspace data (D2).
 *
 * Nest runs guards before interceptors, so the guard writes the `denied.platform.<action>` row itself, coalesced per
 * actor and action by `private.platform_audit` (per minute; `not_platform_member` per hour). A failure of that write never changes the refusal.
 */
@Injectable()
export class PlatformGuard implements CanActivate {
  readonly #logger = new Logger(PlatformGuard.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly db: DbService,
    @Inject(ENV) private readonly env: Pick<Env, 'PLATFORM_REQUIRE_AAL2'>,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    // Nest 12 runs APP_GUARDs on gateway handlers too; the realtime gateway authenticates in its handshake, so only HTTP is guarded here.
    // Any other context type (a future microservice transport) is refused rather than silently let through.
    const type = context.getType();
    if (type === 'ws') return true;
    if (type !== 'http') return false;
    const route = this.reflector.getAllAndOverride<PlatformRouteMeta | undefined>(PLATFORM_ROUTE_KEY, [context.getHandler(), context.getClass()]);
    if (!route) return true;
    const rc = getRequestContext();
    const req = context.switchToHttp().getRequest<Request>();

    if (!rc.actor) throw new PlatformError('unauthenticated', 'Sign in required');
    if (rc.actor.kind !== 'user' || !rc.actor.userId || rc.internal || rc.apiKey) throw new PlatformError('forbidden', 'Platform routes are for signed-in users only');
    const actor: Actor = rc.actor;
    if (req.headers?.[BREAK_GLASS_HEADER] !== undefined) throw new PlatformError('bad_request', 'Break-glass access does not apply to platform routes');

    const role = await this.#readRole(actor, rc.requestId);
    const permissions = platformPermissionsFor(role);
    const aal = rc.jwt?.aal ?? 'aal1';
    const deny = async (error: PlatformError, data: Record<string, unknown>): Promise<never> => {
      await this.#denied(actor, rc.requestId, req, route, role, { code: error.code, ...data });
      throw error;
    };

    if (route.permission !== 'signed_in') {
      if (role === null) return deny(new PlatformError('not_platform_member', 'Not a platform member'), {});
      if (!permissions.includes(route.permission)) {
        return deny(new PlatformError('missing_permission', 'Missing platform permission', { permission: route.permission }), { permission: route.permission });
      }
      if (this.env.PLATFORM_REQUIRE_AAL2 && aal !== 'aal2') {
        return deny(new PlatformError('mfa_required', 'A second factor is required for platform administration'), { permission: route.permission });
      }
    }
    rc.platform = { role, permissions, aal };
    return true;
  }

  async #readRole(actor: Actor, requestId: string): Promise<PlatformRole | null> {
    const row = await this.db.withPlatform({ actor, requestId }, async (tx) => (await sql<{ role: string | null }>`select private.platform_role() as role`.execute(tx)).rows[0]);
    const parsed = PlatformRoleEnum.safeParse(row?.role);
    return parsed.success ? parsed.data : null;
  }

  async #denied(actor: Actor, requestId: string, req: Request, route: PlatformRouteMeta, role: PlatformRole | null, data: Record<string, unknown>): Promise<void> {
    const action = `denied.platform.${route.action ?? deriveAction(req)}`;
    const key = deniedCoalesceKey(String(data.code));
    try {
      await this.db.withPlatform({ actor, requestId }, (tx) =>
        sql`select private.platform_audit(${action}, 'platform_route', null, null::uuid, null, ${JSON.stringify({ role, method: req.method, ...data })}::jsonb, ${requestId}, ${key}, false)`.execute(tx),
      );
    } catch (err) {
      this.#logger.warn(`denied audit write failed: ${(err as Error).message}`);
    }
  }
}

/** `GET /v1/platform/workspaces/:id` → `get.workspaces.id`, when a route gives no explicit `action`. */
function deriveAction(req: Request): string {
  const path = (req.route as { path?: unknown } | undefined)?.path;
  const template = typeof path === 'string' ? path : '';
  const rest = template.replace(/^\/?v1\/platform\/?/, '').replace(/[:*]/g, '').split('/').filter(Boolean).join('.');
  return `${req.method.toLowerCase()}.${rest || 'root'}`;
}
