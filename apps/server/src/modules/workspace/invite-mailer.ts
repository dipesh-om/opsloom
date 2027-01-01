import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ENV, type Env } from '../../config/env';
import { IdentityService } from '../identity/identity.service';
import { isPhoneEmail } from '../identity/phone';

/**
 * Invitation magic-link email: Better Auth's server-side `signInMagicLink` and `IdentityMailer` (an unknown email gets a
 * verified account when the link is clicked), returning through the builder's auth callback to the ops app's
 * `/invite/<token>`. Called after the invitation's transaction commits (never inside one). A failure never fails the invite.
 */
@Injectable()
export class InviteMailer {
  readonly #log = new Logger(InviteMailer.name);

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Optional() private readonly identity?: IdentityService,
  ) {}

  /** Sends the magic link for `link` to `email`; `false` on any error (never throws). The link is never logged. */
  async send(email: string, link: string): Promise<boolean> {
    try {
      // `!identity?.enabled` is unreachable in a running server (the verifier refuses to start without identity); kept so a bare `new InviteMailer(env)` never throws.
      if (this.identity && isPhoneEmail(email)) return await this.identity.sendSms(`+${email.slice(1, email.indexOf('@'))}`, `You are invited to an Opsloom workspace: ${link}`, createHash('sha256').update(`invite\n${link}`).digest('hex'));
      if (!this.identity?.enabled || !this.identity.mailEnabled) return false; // no SMTP: the admin shares the link on screen
      return await this.sendViaIdentity(this.identity, email, link);
    } catch (e) {
      this.#log.warn(`Invitation email not sent (${(e as Error)?.message ?? 'error'})`);
      return false;
    }
  }

  private async sendViaIdentity(identity: IdentityService, email: string, link: string): Promise<boolean> {
    const callbackURL = `${this.env.BUILDER_URL.replace(/\/+$/, '')}/auth/callback?next=${encodeURIComponent(link)}`;
    await identity.signInMagicLink(email, callbackURL);
    return true;
  }
}
