import { type CallHandler, Controller, type ExecutionContext, Get, Injectable, type NestInterceptor, Param, Query, Redirect, Req, Res, UseInterceptors } from '@nestjs/common';
import { Inject } from '@nestjs/common';
import { ENV, type Env } from '../../../config/env';
import type { Request, Response } from 'express';
import { type OAuthStartDTO, OAuthStartDTOSchema, type OAuthStartQuery, OAuthStartQuerySchema } from '@wb/types';
import { Contract } from '../../../common/contract';
import { Public } from '../../../common/decorators';
import { ZodValidationPipe } from '../../../common/zod.pipe';
import { TenantFromQuery } from '../../tenant/tenant.decorators';
import { tenantContext } from '../../tenant/tenant.guard';
import { AuditDenied } from '../../workspace/audit-denied.interceptor';
import { RequirePermission } from '../../workspace/require-permission';
import { PlatformError } from '../../../common/errors';
import { InflowOAuthService, oauthCookieName } from './oauth.service';
import { STATE_TTL_SECONDS } from './state';
import { OAUTH_PROVIDER_KEYS } from './providers';

/** Unknown provider → 404 before the permission check (spec), even for a caller without `manage_inflow`. */
@Injectable()
class KnownProviderInterceptor implements NestInterceptor {
  intercept(ctx: ExecutionContext, next: CallHandler): ReturnType<CallHandler['handle']> {
    const provider = ctx.switchToHttp().getRequest<Request>().params.provider;
    if (!(OAUTH_PROVIDER_KEYS as readonly string[]).includes(String(provider))) throw new PlatformError('not_found', 'Not found');
    return next.handle();
  }
}

const cookieOf = (req: Request, name: string): string | undefined => {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
};

const first = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** 02 §3 InflowModule: OAuth authorization-code flow (Track H Task 1). */
@Controller('v1/inflow/oauth')
export class InflowOAuthController {
  constructor(private readonly oauth: InflowOAuthService, @Inject(ENV) private readonly env: Env) {}

  #cookiePath = (provider: string): string => `/v1/inflow/oauth/${provider}/callback`;

  /**
   * GET /v1/inflow/oauth/:provider/start?connectionId=: `manage_inflow` → `{url}`, a signed launch URL that lives 120 s; 404
   * `not_found` (unknown provider, foreign or missing connection), 422 `invalid_config`. The builder calls this cross-origin,
   * so no cookie can be set here: the browser navigates (top level) to `url`, which is `launch` below.
   */
  @Get(':provider/start')
  @Contract({ query: OAuthStartQuerySchema, response: OAuthStartDTOSchema })
  @TenantFromQuery('inflow_connection', 'connectionId')
  @AuditDenied('inflow_oauth.start')
  @RequirePermission('manage_inflow')
  @UseInterceptors(KnownProviderInterceptor)
  async start(@Param('provider') provider: string, @Query(new ZodValidationPipe(OAuthStartQuerySchema)) q: OAuthStartQuery): Promise<OAuthStartDTO> {
    return this.oauth.start(tenantContext(), provider, q.connectionId);
  }

  /**
   * GET /v1/inflow/oauth/:provider/launch?t=: public (signed, short-lived). First-party in the browser, so it can set the
   * httpOnly cookie that binds the flow to this browser (login-CSRF defence, checked at the callback), then 302s to the
   * provider. A forged or expired token sets no cookie and goes to the builder with `oauth=error&reason=invalid_state`.
   */
  @Get(':provider/launch')
  @Contract({ response: null, status: 302 })
  @Public()
  @Redirect()
  launch(@Param('provider') provider: string, @Query() q: Record<string, unknown>, @Res({ passthrough: true }) res: Response): { url: string; statusCode: number } {
    const l = this.oauth.launch(provider, first(q.t));
    if (!l) return { url: this.oauth.failureRedirect(), statusCode: 302 };
    res.cookie(oauthCookieName(provider), l.binding, {
      httpOnly: true,
      sameSite: 'lax',
      secure: this.env.PLATFORM_PUBLIC_URL.startsWith('https:'),
      path: this.#cookiePath(provider),
      maxAge: STATE_TTL_SECONDS * 1000,
    });
    res.setHeader('Cache-Control', 'no-store');
    return { url: l.to, statusCode: 302 };
  }

  /**
   * GET /v1/inflow/oauth/:provider/callback?code&state: public (signed `state`). Never a JSON error: every outcome is a
   * 302 to the builder with `oauth=connected` or `oauth=error&reason=<code>`.
   */
  @Get(':provider/callback')
  @Contract({ response: null, status: 302 })
  @Public()
  @Redirect()
  async callback(
    @Param('provider') provider: string,
    @Query() q: Record<string, unknown>,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ url: string; statusCode: number }> {
    const { redirect } = await this.oauth.callback(provider, first(q.code), first(q.state), first(q.error), cookieOf(req, oauthCookieName(provider)));
    res.clearCookie(oauthCookieName(provider), { httpOnly: true, sameSite: 'lax', secure: this.env.PLATFORM_PUBLIC_URL.startsWith('https:'), path: this.#cookiePath(provider) });
    return { url: redirect, statusCode: 302 };
  }
}
