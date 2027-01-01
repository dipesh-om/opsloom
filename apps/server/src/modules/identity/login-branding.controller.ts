import { Controller, Get, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { type LoginBrandingDTO, LoginBrandingDTOSchema, normalizeHost } from '@wb/types';
import { sql } from 'kysely';
import { z } from 'zod';
import { Contract } from '../../common/contract';
import { Public } from '../../common/decorators';
import { notFound, PlatformError } from '../../common/errors';
import { getRequestContext } from '../../common/request-context';
import { ZodValidationPipe } from '../../common/zod.pipe';
import { DbService } from '../../db/db.service';
import { LoginBrandingLimiter } from './login-branding.limiter';

const NO_WORKSPACE = '00000000-0000-0000-0000-000000000000';

/** Exactly one of `slug` or `host` (a DNS name, matched case-insensitively against `settings.branding.host`). */
const LoginBrandingQuerySchema = z
  .strictObject({
    slug: z.string().min(1).max(48).regex(/^[a-z0-9-]+$/).optional(),
    host: z.string().min(1).max(254).regex(/^[a-zA-Z0-9.-]+$/).optional(), // as `location.hostname`; case and one trailing dot are ignored
  })
  .refine((q) => (q.slug === undefined) !== (q.host === undefined), 'Give either slug or host');
type LoginBrandingQuery = z.infer<typeof LoginBrandingQuerySchema>;

/**
 * `GET /v1/branding/login?slug=|host=` (public, CE-A2): what a branded login page paints for a workspace. The reply is the
 * display name, slug, logo URL and primary colour and nothing else (no id, owner, domains or tiles). Only an `active`
 * workspace answers (a host lookup also needs the host verified: unverified hosts are inert); unknown, suspended and deleting all give the same `not_found`, so the route is no workspace probe
 * beyond "this slug is a login page" (the slug is already public in every invite link). Read through a definer function
 * that selects those four values, so no table policy is widened.
 */
@Controller('v1/branding')
@Public()
export class LoginBrandingController {
  constructor(
    private readonly db: DbService,
    private readonly limiter: LoginBrandingLimiter,
  ) {}

  @Get('login')
  @Contract({ query: LoginBrandingQuerySchema, response: LoginBrandingDTOSchema })
  async login(@Req() req: Request, @Res({ passthrough: true }) res: Response, @Query(new ZodValidationPipe(LoginBrandingQuerySchema)) q: LoginBrandingQuery): Promise<LoginBrandingDTO> {
    const wait = this.limiter.take(req.ip ?? req.socket.remoteAddress ?? 'unknown'); // before any database access
    if (wait !== null) throw new PlatformError('rate_limited', 'Too many requests', { retryAfterSeconds: wait });
    const row = await this.db.withWorker(NO_WORKSPACE, getRequestContext().requestId, async (tx) => {
      const r = await sql<{ name: string; slug: string; logoUrl: string | null; primaryColor: string | null }>`
        select name, slug, logo_url as "logoUrl", primary_color as "primaryColor"
        from private.workspace_login_branding(${q.slug ?? null}::text, ${q.host ? normalizeHost(q.host) : null}::text)`.execute(tx);
      return r.rows[0];
    });
    if (!row) throw notFound();
    res.setHeader('Cache-Control', 'public, max-age=60'); // success only: a 404, 422 or 429 must not be cached by a shared proxy
    return row;
  }
}
