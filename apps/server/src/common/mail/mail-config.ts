// Shared SMTP settings for every mail sender (identity mail, the CE-I1 channel adapter).

/** Seconds-scale limits so a dead relay cannot hold a request or a job for nodemailer's default minutes. */
export const MAIL_TIMEOUTS = { connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 15_000 } as const;

const hostOf = (u: URL): string => u.hostname.toLowerCase().replace(/^\[|\]$/g, '');

/** localhost, loopback addresses, `mailpit` (the stack's sink). */
export const isLocalMailHost = (host: string): boolean => host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === 'mailpit' || host.endsWith('.localhost');

/** `smtp://` (no implicit TLS) to a host other than loopback or Mailpit must upgrade with STARTTLS. `smtps://` is TLS already. */
export function smtpNeedsTls(smtpUrl: string): boolean {
  const u = new URL(smtpUrl);
  return u.protocol === 'smtp:' && !isLocalMailHost(hostOf(u));
}

/**
 * Explicit nodemailer options from an `smtp(s)://user:pass@host:port` URL. Query parameters are NOT passed through (a
 * URL must not be able to switch on `tls.rejectUnauthorized=false`, a proxy, or a different host).
 */
export function smtpOptionsFromUrl(smtpUrl: string, requireTls: boolean): Record<string, unknown> {
  const u = new URL(smtpUrl);
  if (u.protocol !== 'smtp:' && u.protocol !== 'smtps:') throw new Error('SMTP_URL must be an smtp:// or smtps:// URL');
  const secure = u.protocol === 'smtps:';
  return {
    host: hostOf(u),
    port: u.port ? Number(u.port) : secure ? 465 : 587,
    secure,
    ...(requireTls && !secure ? { requireTLS: true } : {}),
    ...(u.username ? { auth: { user: decodeURIComponent(u.username), pass: decodeURIComponent(u.password) } } : {}),
    ...MAIL_TIMEOUTS,
  };
}

const ADDRESS = /^[^\s@<>(),;:"\\\u0000-\u001f\u007f]+@[^\s@<>(),;:"\\\u0000-\u001f\u007f]+\.[^\s@<>(),;:"\\\u0000-\u001f\u007f]+$/;
const ADDRESS_MAX = 254;

/** A bare mailbox: no whitespace, quotes, brackets, list separators or control characters. */
export const isMailbox = (s: string): boolean => s.length <= ADDRESS_MAX && ADDRESS.test(s);

/** `a@b.co` or `Display Name <a@b.co>`; no control characters, quotes, commas, semicolons or extra brackets in the name. */
export function isFromAddress(s: string): boolean {
  const m = /^([^<>",;\u0000-\u001f\u007f]*)<([^<>]+)>$/.exec(s.trim());
  return m ? isMailbox(m[2]!) : isMailbox(s.trim());
}
