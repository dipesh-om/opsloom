import type { EmailSettingsPut } from '@wb/types';
import { PlatformError } from '../errors';
import { BlockedRequestError, checkUrl } from '../http/ssrf';
import { isFromAddress } from './mail-config';

/** `MAIL_RESERVED_BRAND_TOKENS`: a comma list of names that only the platform may put in a From address, trimmed and lowercased; empty by default. The deployment's own MAIL_FROM domain is added at run time. */
export const parseBrandTokens = (v: string | undefined): string[] => (v ?? '').split(',').map((t) => t.trim().toLowerCase()).filter((t) => t !== '');

export interface RelayRules {
  production: boolean;
  /** Not production AND the explicit dev flag (`SMTP_ALLOW_PLAINTEXT=true`): plain SMTP and private/loopback relays (a dev sink) are allowed. Never decided by a host's name. */
  devRelay: boolean;
  /** `MAIL_FROM` of the deployment: its domain cannot be used in a workspace's From. */
  deploymentFrom?: string | undefined;
  /** `MAIL_RESERVED_BRAND_TOKENS`: names no workspace From address or display name may carry. */
  reservedBrandTokens: string[];
}

export const relayRulesFromEnv = (env: { NODE_ENV?: string | undefined; SMTP_ALLOW_PLAINTEXT?: string | undefined; MAIL_FROM?: string | undefined; MAIL_RESERVED_BRAND_TOKENS?: string | undefined }): RelayRules => ({
  production: env.NODE_ENV === 'production',
  devRelay: env.NODE_ENV !== 'production' && env.SMTP_ALLOW_PLAINTEXT === 'true',
  deploymentFrom: env.MAIL_FROM,
  reservedBrandTokens: parseBrandTokens(env.MAIL_RESERVED_BRAND_TOKENS),
});

const displayNameOf = (from: string): string => {
  const m = /^([^<]*)<[^<>]+>\s*$/.exec(from.trim());
  return (m ? m[1]! : '').replace(/["']/g, '').trim().toLowerCase();
};

const invalid = (field: string, message: string): PlatformError => new PlatformError('validation_failed', message, { field });

const domainOf = (from: string): string => {
  const m = /<([^<>]+)>\s*$/.exec(from.trim());
  const addr = (m ? m[1]! : from).trim();
  return addr.slice(addr.lastIndexOf('@') + 1).toLowerCase();
};

/**
 * What a workspace may save as its relay (static checks only: a save never connects; the SSRF check runs again on every connect, with the
 * resolved address). Throws 422 `validation_failed` with the field. Returns the normalised host.
 * - the host is a plain DNS name or IPv4 address that is not private, loopback, link-local, metadata or `.internal`/`.localhost` (inet_aton
 *   forms, IPv6 and mapped addresses, trailing dots included: the connector SSRF guard), unless `devRelay`;
 * - `plain-local` only with `devRelay`; production accepts `tls` and `starttls` only, to public hosts, whatever the host is called;
 * - `from` is a valid mailbox and not the deployment's domain or a platform brand.
 */
export function validateRelay(body: EmailSettingsPut, rules: RelayRules): string {
  const host = body.host.trim().toLowerCase();
  if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(host) || host.includes('..')) throw invalid('host', 'The host must be a plain host name or IPv4 address');
  if (body.security === 'plain-local' && !rules.devRelay) throw invalid('security', 'Plain SMTP is not allowed: use tls or starttls');
  if (!rules.devRelay) {
    if (!host.includes('.')) throw invalid('host', 'The host must be a public name');
    try {
      checkUrl(`https://${host}/`, { allowPrivate: false });
    } catch (e) {
      if (e instanceof BlockedRequestError) throw invalid('host', 'The host is not allowed: it must be a public address');
      throw e;
    }
  }
  if (!isFromAddress(body.from)) throw invalid('from', 'The From address is not valid');
  const domain = domainOf(body.from);
  const name = displayNameOf(body.from);
  const deployment = rules.deploymentFrom && isFromAddress(rules.deploymentFrom) ? domainOf(rules.deploymentFrom) : null;
  // without the deployment's own domain to compare against, production cannot tell what is the platform's: refuse rather than skip the check
  if (deployment === null && rules.production) throw new PlatformError('not_ready', 'The deployment sender is not configured: a From address cannot be checked');
  const label = deployment?.split('.').slice(-2, -1)[0] ?? '';
  const brands = [...rules.reservedBrandTokens, ...(label.length >= 4 ? [label] : [])];
  const compactName = name.replace(/[^a-z0-9]/g, '');
  const related = (a: string, b: string): boolean => a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`); // the domain, a subdomain of it, or its parent
  if (
    (deployment !== null && (related(domain, deployment) || name.includes(deployment))) ||
    rules.reservedBrandTokens.some((t) => domain.includes(t)) ||
    brands.some((t) => compactName.includes(t))
  ) {
    throw invalid('from', 'This From address belongs to the platform: use your own domain and name');
  }
  return host;
}

/** `AK•••`: the first two characters of a longer name and a fixed tail, so the length is not given away. */
export const maskUsername = (u: string | null): string | null => (u === null ? null : `${u.length > 4 ? u.slice(0, 2) : ''}•••`);
