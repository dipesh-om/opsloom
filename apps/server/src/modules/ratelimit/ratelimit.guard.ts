import { type CanActivate, type ExecutionContext, Inject, Injectable, Optional } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Response } from 'express';
import { PlatformError } from '../../common/errors';
import { RATE_LIMIT_KEY, type RouteRateLimit } from '../../common/rate-limit';
import { getRequestContext, type RequestContext } from '../../common/request-context';
import { API_KEY_RATE_LIMIT_CONFIG, DEFAULT_API_KEY_RATE_LIMIT_CONFIG, DEFAULT_USER_RATE_LIMIT_CONFIG, RATE_LIMIT_CONFIG, RATE_LIMIT_EXEMPT, type RateLimitConfig, type RateLimitOpts, RateLimitService, USER_RATE_LIMIT_CONFIG } from './ratelimit.service';

/** Who a per-caller bucket belongs to: the user, else the workflow / sync / internal service; never shared across kinds. */
function callerKey(rc: Pick<RequestContext, 'actor' | 'internal' | 'apiKey'>): string {
  const a = rc.actor;
  if (rc.apiKey) return `apikey:${rc.apiKey.id}`;
  if (a?.userId) return `user:${a.userId}`;
  if (a?.workflowId) return `workflow:${a.workflowId}`;
  if (a?.syncId) return `inflow:${a.syncId}`;
  if (rc.internal?.sub) return `internal:${rc.internal.sub}`;
  return `${a?.kind ?? 'anonymous'}`;
}

/**
 * Global guard, after TenantGuard (N-3). For every request whose workspace TenantGuard resolved, it takes the global
 * `api` bucket (`RATE_LIMIT_CONFIG`, default 600 / 600 per minute) and then the route's `@RateLimit` bucket
 * `route:<bucket>`; an API-key request (FF4) first takes the per-key bucket `apikey:<id>` (`API_KEY_RATE_LIMIT_CONFIG`, default
 * 300 / 300 per minute), before the workspace bucket, so a throttled key cannot drain the workspace allowance; a signed-in user
 * (PROD1) likewise takes `user:<id>` (`USER_RATE_LIMIT_CONFIG`, default 300 / 300) first, so one client (a seed script, a runaway tab) cannot starve the
 * other members. Denial → 429 `rate_limited` with details `{retryAfterSeconds}` and header `Retry-After`. Requests
 * without a workspace (signed-in "my workspaces", public routes) pass untouched.
 */
@Injectable()
export class RateLimitGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly limits: RateLimitService,
    @Inject(RATE_LIMIT_CONFIG) private readonly api: RateLimitConfig,
    @Optional() @Inject(API_KEY_RATE_LIMIT_CONFIG) private readonly perKey: RateLimitConfig = DEFAULT_API_KEY_RATE_LIMIT_CONFIG,
    @Optional() @Inject(USER_RATE_LIMIT_CONFIG) private readonly perUser: RateLimitConfig = DEFAULT_USER_RATE_LIMIT_CONFIG,
    @Optional() @Inject(RATE_LIMIT_EXEMPT) private readonly exempt: boolean = false,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    // Nest 12 runs APP_GUARDs on gateway handlers too; the realtime gateway authenticates in its handshake, so only HTTP is guarded here.
    // Any other context type (a future microservice transport) is refused rather than silently let through.
    const type = context.getType();
    if (type === 'ws') return true;
    if (type !== 'http') return false;
    // dev-only snapshot builds (RATE_LIMIT_SEED_EXEMPT); env parsing refuses the flag in production, and this allowlist repeats that (an unset NODE_ENV does not exempt)
    if (this.exempt && (process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test')) return true;
    const rc = getRequestContext();
    const ws = rc.workspaceId;
    if (!ws) return true;
    // (FF4) every API key has its own bucket, taken BEFORE the shared workspace one: a key already over its limit is refused
    // here and spends no workspace tokens, so one noisy client cannot use up the workspace's allowance
    if (rc.apiKey) await this.#take(context, ws, `apikey:${rc.apiKey.id}`, this.perKey);
    // (PROD1) same for a signed-in user: their own bucket first, refused here without spending workspace tokens
    else if (rc.actor?.userId) await this.#take(context, ws, `user:${rc.actor.userId}`, this.perUser);
    await this.#take(context, ws, 'api', this.api);
    const route = this.reflector.getAllAndOverride<RouteRateLimit | undefined>(RATE_LIMIT_KEY, [context.getHandler(), context.getClass()]);
    if (route) await this.#take(context, ws, route.perCaller ? `route:${route.bucket}:${callerKey(getRequestContext())}` : `route:${route.bucket}`, { capacity: route.capacity, refillPerMinute: route.refillPerMinute });
    return true;
  }

  async #take(context: ExecutionContext, ws: string, key: string, opts: RateLimitOpts): Promise<void> {
    const r = await this.limits.take(ws, key, opts);
    if (r.allowed) return;
    context.switchToHttp().getResponse<Response>().setHeader('Retry-After', String(r.retryAfterSeconds));
    throw new PlatformError('rate_limited', 'Too many requests', { retryAfterSeconds: r.retryAfterSeconds });
  }
}
