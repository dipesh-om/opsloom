import { All, Controller, Req, Res } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { smsPhone } from '@wb/types';
import type { Request, Response } from 'express';
import { Public } from '../../common/decorators';
import { PlatformError } from '../../common/errors';
import { InvitationsService } from '../workspace/invitations.service';
import { inviteSignUpEmail } from './auth';
import { IdentityService } from './identity.service';
import { isE164, isPhoneEmail, phoneEmail } from './phone';

/** The JWKS is public and cacheable for 10 minutes (spec 9.4). */
const JWKS_PATH = '/v1/auth/jwks';

/**
 * The mount of `/v1/auth/*` (spec 9.1): every method and sub-path goes to Better Auth's Node handler. Public (no
 * `JwtGuard`: Better Auth authenticates itself). Disabled: 404 `not_found`, as before this module existed.
 *
 * Body parsing: `main.ts` runs Nest with `bodyParser: false` and `setup.ts` mounts `json()` for every path, so the
 * stream is already consumed here. Better Auth's Node adapter (better-call `getRequest`) rebuilds the request from the
 * parsed `req.body` when the stream is gone (and reads the raw stream otherwise, e.g. form posts), so a route before
 * the parser is not needed (spec 9.1 assumption, confirmed in A2).
 *
 * `x-forwarded-for` is trusted only from the reverse proxy: Express `trust proxy` (`setup.ts`) resolves the client address
 * into `req.ip`, and the header is replaced by that one address, which Better Auth then keys the rate limit on.
 */
@Controller('v1/auth')
@Public()
export class IdentityController {
  constructor(
    private readonly identity: IdentityService,
    private readonly modules: ModuleRef,
  ) {}

  /**
   * Sign-up is by invitation only: `POST /sign-up/*` needs a pending invitation's token (`x-invite-token`) whose email
   * is the one being registered. Returns that email (the token proves control of it, so the new account is verified).
   */
  async #inviteEmail(req: Request): Promise<string> {
    const refuse = () => new PlatformError('forbidden', 'Sign-up is by invitation only. Ask a workspace admin for an invite link.');
    const raw = req.headers['x-invite-token'];
    const token = Array.isArray(raw) ? raw[0] : raw;
    const email = (req.body as { email?: unknown } | undefined)?.email;
    if (!/^application\/json\b/i.test(String(req.headers['content-type'] ?? '')) || !token || typeof email !== 'string') throw refuse();
    const invite = await this.modules.get(InvitationsService, { strict: false }).preview(token).catch(() => null);
    if (invite?.state !== 'pending' || invite.email.toLowerCase() !== email.trim().toLowerCase() || isPhoneEmail(invite.email)) throw refuse(); // a phone invitation signs up by code only
    return invite.email.toLowerCase();
  }

  /**
   * The invited address of a magic-link verify, or null: the invitation mail's callback is the builder's `/auth/callback?next=<ops
   * /invite/<token>>`, so a pending invitation's token rides in `callbackURL`. A callback with no token, or a token that is unknown,
   * expired, revoked or accepted, gives null (the link then signs an existing account in and never creates one). The create hook
   * compares the address with the one the emailed token proved, so a token for someone else's invitation creates nothing.
   */
  async #magicLinkInviteEmail(req: Request): Promise<string | null> {
    const cb = req.query.callbackURL;
    if (typeof cb !== 'string') return null;
    let token: string | undefined;
    try {
      const next = new URL(cb).searchParams.get('next');
      token = next ? /^\/invite\/([^/]+)\/?$/.exec(new URL(next, 'http://invite.invalid').pathname)?.[1] : undefined;
    } catch {
      return null;
    }
    if (!token) return null;
    const invite = await this.modules.get(InvitationsService, { strict: false }).preview(token).catch(() => null);
    return invite?.state === 'pending' ? invite.email.toLowerCase() : null;
  }

  /**
   * The synthetic address of the number being verified when the request carries a pending invitation's token for exactly that
   * number (`x-invite-token`), else null. Only then may verifying create an account; for an existing account the token is not needed.
   */
  async #phoneInviteEmail(req: Request): Promise<string | null> {
    const raw = req.headers['x-invite-token'];
    const token = Array.isArray(raw) ? raw[0] : raw;
    const phone = (req.body as { phoneNumber?: unknown } | undefined)?.phoneNumber;
    if (!token || !isE164(phone)) return null;
    const invite = await this.modules.get(InvitationsService, { strict: false }).preview(token).catch(() => null);
    return invite?.state === 'pending' && invite.email.toLowerCase() === phoneEmail(phone) ? phoneEmail(phone) : null;
  }

  @All('*path')
  async handle(@Req() req: Request, @Res() res: Response): Promise<void> {
    const cfg = this.identity.config;
    if (!cfg) throw new PlatformError('not_found', 'Not found');
    req.headers['x-forwarded-for'] = (req.ip ?? '').replace(/^::ffff:/i, ''); // IPv4-mapped peers keep the plain IPv4 key
    // the display name of a new magic-link account is never taken from the request (it is the address's local part)
    if (req.method === 'POST' && /^\/v1\/auth\/sign-in\/magic-link\/?$/i.test(req.path)) {
      // only JSON reaches here parsed; a form or multipart body would bypass the strip below (Better Auth parses those itself)
      if (!/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) throw new PlatformError('validation_failed', 'JSON body required');
      if (req.body && typeof req.body === 'object') delete (req.body as Record<string, unknown>).name;
    }
    if (req.method === 'GET' && req.path === JWKS_PATH) res.setHeader('Cache-Control', 'public, max-age=600');
    const handler = await this.identity.handler();
    if (req.method === 'POST' && /^\/v1\/auth\/sign-up(\/|$)/i.test(req.path)) {
      const email = await this.#inviteEmail(req);
      return inviteSignUpEmail.run(email, () => handler(req, res));
    }
    if (req.method === 'POST' && /^\/v1\/auth\/phone-number\/verify\/?$/i.test(req.path)) {
      if (!/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) throw new PlatformError('validation_failed', 'JSON body required');
      // the code was issued, and the account is kept, under the one spelling `send-otp` used
      const b = req.body as { phoneNumber?: unknown } | undefined;
      if (typeof b?.phoneNumber === 'string') b.phoneNumber = smsPhone(b.phoneNumber) ?? b.phoneNumber;
      const invited = await this.#phoneInviteEmail(req);
      if (invited) return inviteSignUpEmail.run(invited, () => handler(req, res));
    }
    if (req.method === 'GET' && /^\/v1\/auth\/magic-link\/verify\/?$/i.test(req.path)) {
      const invited = await this.#magicLinkInviteEmail(req);
      if (invited) return inviteSignUpEmail.run(invited, () => handler(req, res));
    }
    await handler(req, res);
  }
}
