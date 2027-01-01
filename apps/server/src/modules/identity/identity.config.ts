import { smtpNeedsTls } from '../../common/mail/mail-config';
import type { Env } from '../../config/env';

export { smtpNeedsTls };

/** Everything `auth.ts` needs, derived from `Env`. Mail settings are absent for the key-init path. */
export interface IdentityConfig {
  secret: string;
  dbUrl: string;
  /** `PLATFORM_PUBLIC_URL` without a trailing slash: Better Auth's `baseURL`. */
  baseURL: string;
  /** `iss` of the JWT (`AUTH_JWT_ISSUER`, default `${PLATFORM_PUBLIC_URL}/v1/auth`). */
  issuer: string;
  trustedOrigins: string[];
  cookieDomain?: string;
  secureCookies: boolean;
  smtpUrl?: string;
  /** Require STARTTLS on `smtp://` (a non-local host, so credentials and links never cross the network in clear). */
  smtpRequireTls?: boolean;
  mailFrom?: string;
  /** `PLATFORM_REQUIRE_AAL2`: platform members must keep a second factor (SP1-01d). */
  platformRequireAal2?: boolean;
}

const stripSlash = (u: string): string => u.replace(/\/+$/, '');

/**
 * The Better Auth config. Env validation guarantees the secret and `AUTH_DB_URL`; SMTP is optional (no mail: the admin
 * shares the link on screen).
 */
export function identityConfig(env: Env): IdentityConfig | null {
  if (!env.BETTER_AUTH_SECRET || !env.AUTH_DB_URL) return null;
  const baseURL = stripSlash(env.PLATFORM_PUBLIC_URL);
  return {
    secret: env.BETTER_AUTH_SECRET,
    dbUrl: env.AUTH_DB_URL,
    baseURL,
    issuer: env.AUTH_JWT_ISSUER ?? `${baseURL}/v1/auth`,
    trustedOrigins: [...new Set([env.BUILDER_URL, env.OPS_URL, env.ADMIN_URL].filter(Boolean).map(stripSlash))],
    cookieDomain: env.NEXT_PUBLIC_COOKIE_DOMAIN,
    secureCookies: baseURL.startsWith('https://'),
    smtpUrl: env.SMTP_URL,
    smtpRequireTls: env.SMTP_URL && !env.SMTP_ALLOW_PLAINTEXT ? smtpNeedsTls(env.SMTP_URL) : false,
    mailFrom: env.MAIL_FROM,
    platformRequireAal2: env.PLATFORM_REQUIRE_AAL2 === true,
  };
}

/** Config for `IDENTITY_KEY_INIT=true`: needs only the secret and the database URL. */
export function identityKeyInitConfig(env: Env): IdentityConfig | null {
  return env.IDENTITY_KEY_INIT ? identityConfig(env) : null;
}
