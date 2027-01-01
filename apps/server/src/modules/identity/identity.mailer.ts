import { Injectable } from '@nestjs/common';
import { MAIL_TIMEOUTS } from '../../common/mail/mail-config';
import { createTransport, type Transporter } from 'nodemailer';

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/**
 * Better Auth's outgoing mail (spec 9.7): nodemailer on `SMTP_URL` (Mailpit in dev, the Google Workspace relay live),
 * sender `MAIL_FROM`. Links are never logged. A transport failure rejects; the callers in `auth.ts` decide whether
 * to swallow it (verification and reset mails do, to give no timing signal; the magic link does not).
 */
@Injectable()
export class IdentityMailer {
  constructor(
    private readonly transport: Pick<Transporter, 'sendMail'>,
    private readonly from: string,
  ) {}

  static fromUrl(smtpUrl: string, from: string, requireTls = false): IdentityMailer {
    return new IdentityMailer(createTransport({ url: smtpUrl, ...(requireTls ? { requireTLS: true } : {}), ...MAIL_TIMEOUTS }), from);
  }

  sendMagicLink(to: string, url: string): Promise<void> {
    return this.#send(to, 'Sign in to Opsloom', 'Use this link to sign in. It works once and expires in 1 hour.', 'Sign in', url);
  }

  sendVerification(to: string, url: string): Promise<void> {
    return this.#send(to, 'Verify your email address', 'Confirm your email address to finish creating your account.', 'Verify email', url);
  }

  sendPasswordReset(to: string, url: string): Promise<void> {
    return this.#send(to, 'Reset your password', 'Use this link to choose a new password. If you did not ask for it, ignore this mail.', 'Reset password', url);
  }

  async #send(to: string, subject: string, intro: string, action: string, url: string): Promise<void> {
    await this.transport.sendMail({
      from: this.from,
      to,
      subject,
      text: `${intro}\n\n${action}: ${url}\n`,
      html: `<p>${esc(intro)}</p><p><a href="${esc(url)}">${esc(action)}</a></p><p>${esc(url)}</p>`,
    });
  }
}
