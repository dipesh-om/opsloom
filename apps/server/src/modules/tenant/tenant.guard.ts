import { type CanActivate, type ExecutionContext, Inject, Injectable, Optional } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { sql } from 'kysely';
import { PlatformError } from '../../common/errors';
import { getRequestContext, type RequestContext, type TenantContext } from '../../common/request-context';
import { ENV, type Env } from '../../config/env';
import { DbService } from '../../db/db.service';
import { assertBreakGlassMethodCheck, BREAK_GLASS_METHOD_CHECK, breakGlassHeader, usesRawResponse } from '../platform/break-glass';
import { ALLOW_WHEN_SUSPENDED_KEY, ALLOW_WITHOUT_SECOND_FACTOR_KEY, TENANT_ROUTE_KEY, type TenantRoute } from './tenant.decorators';
import { assertMembership, assertSecondFactor, ENTITY_TABLES, readMembershipIn, requireUserActor, resolveEntityIn, resolveWorkspaceIn } from './tenant.service';

/**
 * Global guard, after JwtGuard. On routes marked `@TenantWorkspace()` / `@TenantFrom(kind, param)` it resolves the
 * workspace, checks the caller's membership and fills the request context: `workspaceId`, `actor.roles`
 * (`[baseRole, ...roleKeys]`) and `actor.attributes`. Unknown, foreign or unreadable → 404 `not_found` (never 403);
 * suspended → 403 `suspended`. Routes without either decorator pass through.
 *
 * Both kinds resolve through security-definer helpers (`private.resolve_workspace`, `private.entity_workspace`) that
 * return the workspace whenever the caller has any membership there, so a suspended member gets `suspended` on every
 * tenant route while RLS still hides that workspace's rows from them.
 *
 * (N) A `system` actor (`x-wb-internal` on an `@Internal()` route) is confined to its token's `workspaceId` instead of a
 * membership; see `system()`. Other non-user actors never arrive over HTTP and stay `unauthenticated`.
 */
@Injectable()
export class TenantGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly db: DbService,
    @Optional() @Inject(ENV) private readonly env?: Pick<Env, 'PLATFORM_REQUIRE_AAL2'>,
    @Optional() @Inject(BREAK_GLASS_METHOD_CHECK) private readonly methodCheck: boolean = true,
  ) {
    assertBreakGlassMethodCheck(this.methodCheck, process.env.NODE_ENV);
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    // Nest 12 runs APP_GUARDs on gateway handlers too; the realtime gateway authenticates in its handshake, so only HTTP is guarded here.
    // Any other context type (a future microservice transport) is refused rather than silently let through.
    const type = context.getType();
    if (type === 'ws') return true;
    if (type !== 'http') return false;
    const route = this.reflector.getAllAndOverride<TenantRoute | undefined>(TENANT_ROUTE_KEY, [context.getHandler(), context.getClass()]);
    if (!route) return true;
    const rc = getRequestContext();
    const req = context.switchToHttp().getRequest<Request>();
    const segment: unknown =
      route.from === 'body'
        ? (req.body as Record<string, unknown> | undefined)?.[route.param]
        : route.from === 'query'
          ? (req.query as Record<string, unknown> | undefined)?.[route.param]
          : req.params?.[route.param];
    if (rc.apiKey) return this.apiKey(route, segment, rc);
    if (rc.actor?.kind === 'system' && rc.internal) return this.system(route, segment, rc);
    const actor = requireUserActor();
    const grantId = breakGlassHeader(req);
    if (grantId) return this.breakGlass(grantId, route, segment, context, rc);
    if (typeof segment !== 'string' || segment === '') throw notFound();

    const found = await this.db.withUser(actor, rc.requestId, async (tx) => {
      const ws = route.kind === 'workspace' ? await resolveWorkspaceIn(tx, segment) : await resolveEntityIn(tx, route.kind, segment);
      if (!ws) return null;
      return { ws, membership: await readMembershipIn(tx, ws, actor.userId) };
    });

    if (!found) throw notFound();
    const { ws, membership } = found;
    // (Track X, D4) a workspace being deleted is gone for its members; a suspended one is locked, owners included, except the
    // few routes marked @AllowWhenSuspended
    assertMembership(
      membership,
      ws,
      this.reflector.getAllAndOverride<boolean | undefined>(ALLOW_WHEN_SUSPENDED_KEY, [context.getHandler(), context.getClass()]) === true,
    );

    actor.roles = [membership.role, ...(membership.role_keys ?? [])];
    actor.attributes = membership.attributes ?? {};
    // (SP1-01c) the workspace's second-factor policy, except on the routes that explain it
    if (this.reflector.getAllAndOverride<boolean | undefined>(ALLOW_WITHOUT_SECOND_FACTOR_KEY, [context.getHandler(), context.getClass()]) !== true) {
      await assertSecondFactor(this.db, actor, membership, ws);
    }
    rc.workspaceId = ws;
    return true;
  }

  /**
   * (Track X) `x-wb-break-glass: <grant id>`: a platform admin's read-only view of one workspace. The grant must be the caller's
   * own, live, for a workspace that is not being deleted, and the caller must still be a platform admin; every failure of that
   * lookup is the same 403 `break_glass_expired`. The route's workspace (or entity) must be the grant's workspace (404
   * otherwise, like a foreign id), and the method must be a read. The actor then carries no roles or attributes (`breakGlass`
   * instead), and `DbService` opens its transactions `read only` with the `wb_bg` claim.
   */
  private async breakGlass(grantId: string, route: TenantRoute, segment: unknown, context: ExecutionContext, rc: RequestContext): Promise<boolean> {
    const actor = requireUserActor();
    if (this.env?.PLATFORM_REQUIRE_AAL2 && (rc.jwt?.aal ?? 'aal1') !== 'aal2') {
      throw new PlatformError('mfa_required', 'A second factor is required for break-glass access');
    }
    const grant = await this.db.withUser(actor, rc.requestId, async (tx) => {
      const r = await sql<{ workspace_id: string; slug: string; expires_at: Date | string; include_hidden: boolean; include_hidden_state: 'none' | 'pending' | 'approved' | 'refused' }>`
        select workspace_id, slug, expires_at, include_hidden, include_hidden_state from private.break_glass_grant(${grantId}::uuid)`.execute(tx);
      return r.rows[0];
    });
    if (!grant) throw new PlatformError('break_glass_expired', 'The break-glass grant is not active');
    if (typeof segment !== 'string' || segment === '') throw notFound();

    const probe: TenantContext = {
      workspaceId: grant.workspace_id,
      requestId: rc.requestId,
      actor: {
        ...actor,
        roles: [],
        attributes: {},
        breakGlass: {
          grantId,
          expiresAt: new Date(grant.expires_at).toISOString(),
          includeHidden: grant.include_hidden,
          includeHiddenState: grant.include_hidden_state,
        },
      },
    };
    let inGrantWorkspace: boolean;
    if (route.kind === 'workspace') {
      inGrantWorkspace = segment.toLowerCase() === grant.workspace_id || segment === grant.slug;
    } else if (!UUID_RE.test(segment)) {
      inGrantWorkspace = false;
    } else {
      inGrantWorkspace = await this.db.withTenant(probe, async (tx) => {
        const r = await sql<{ ok: number }>`
          select 1 as ok from ${sql.table(`public.${ENTITY_TABLES[route.kind]}`)}
          where workspace_id = ${grant.workspace_id}::uuid and id = ${segment}::uuid`.execute(tx);
        return r.rows.length > 0;
      });
    }
    if (!inGrantWorkspace) throw notFound();

    const req = context.switchToHttp().getRequest<Request>();
    const readable = ['GET', 'HEAD'].includes(req.method);
    if (this.methodCheck !== false && !readable) throw new PlatformError('break_glass_read_only', 'Break-glass access is read-only');

    // not switchable by the method check: a handler that owns the response cannot be audited fail-closed
    if (usesRawResponse(context.getClass().prototype, context.getHandler().name)) {
      throw new PlatformError('break_glass_read_only', 'Streaming routes are not available under break-glass access');
    }

    actor.roles = [];
    actor.attributes = {};
    actor.breakGlass = probe.actor.breakGlass;
    rc.workspaceId = grant.workspace_id;
    return true;
  }

  /**
   * (FF4) An API key acts in its own workspace only, whatever the route names. A workspace route must name that workspace by id
   * (a slug, another id or nothing is 403 `forbidden`: the key is authenticated, so there is nothing to hide); an entity route
   * must name an entity of it (404 otherwise, like a foreign id). No membership is read: the key's scopes, checked by
   * JwtGuard, are its whole authority. Lookups run with worker claims for the key's workspace.
   */
  private async apiKey(route: TenantRoute, segment: unknown, rc: RequestContext): Promise<boolean> {
    const ws = rc.apiKey?.workspaceId;
    if (!ws) throw new PlatformError('unauthenticated', 'Invalid API key');
    if (route.kind === 'workspace') {
      if (typeof segment !== 'string' || !UUID_RE.test(segment) || segment.toLowerCase() !== ws.toLowerCase()) {
        throw new PlatformError('forbidden', 'This API key cannot act in that workspace');
      }
    } else {
      if (typeof segment !== 'string' || !UUID_RE.test(segment)) throw notFound();
      const found = await this.db.withWorker(ws, rc.requestId, async (tx) => {
        const r = await sql<{ ok: number }>`
          select 1 as ok from ${sql.table(`public.${ENTITY_TABLES[route.kind]}`)}
          where workspace_id = ${ws}::uuid and id = ${segment}::uuid`.execute(tx);
        return r.rows.length > 0;
      });
      if (!found) throw notFound();
    }
    rc.workspaceId = ws;
    return true;
  }

  /**
   * (N) `system` actor from an `x-wb-internal` token (`@Internal()` routes only; JwtGuard never sets it elsewhere). It has
   * no membership, so the token's `workspaceId` is the only workspace it may act in: a workspace route must name that
   * workspace by id (slugs are not resolved), an entity route must name an entity of it, and the workspace must exist;
   * anything else, or a token without `workspaceId`, is 404 `not_found`. The lookup runs with worker claims for that
   * workspace. Roles and attributes stay empty (non-user actors get full access, 02 §4).
   */
  private async system(route: TenantRoute, segment: unknown, rc: RequestContext): Promise<boolean> {
    const ws = rc.internal?.workspaceId;
    if (!ws || typeof segment !== 'string' || !UUID_RE.test(segment)) throw notFound();
    if (route.kind === 'workspace' && segment.toLowerCase() !== ws) throw notFound();
    const found = await this.db.withWorker(ws, rc.requestId, async (tx) => {
      const r =
        route.kind === 'workspace'
          ? await sql<{ ok: number }>`select 1 as ok from public.workspaces where id = ${ws}::uuid`.execute(tx)
          : await sql<{ ok: number }>`
              select 1 as ok from ${sql.table(`public.${ENTITY_TABLES[route.kind]}`)}
              where workspace_id = ${ws}::uuid and id = ${segment}::uuid`.execute(tx);
      return r.rows.length > 0;
    });
    if (!found) throw notFound();
    rc.workspaceId = ws;
    return true;
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const notFound = (): PlatformError => new PlatformError('not_found', 'Not found');

/** The resolved tenant of the current request (routes behind TenantGuard); `internal` when called elsewhere. */
export function tenantContext(): TenantContext {
  const rc = getRequestContext();
  if (!rc.actor || !rc.workspaceId) throw new PlatformError('internal', 'tenantContext() outside a tenant route');
  return { workspaceId: rc.workspaceId, actor: rc.actor, requestId: rc.requestId };
}
