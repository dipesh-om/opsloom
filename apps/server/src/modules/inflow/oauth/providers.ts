import type { Env } from '../../../config/env';

/** One OAuth 2.0 authorization-code provider. The table below is keyed by `key`, so a later provider is one more entry. */
export interface OAuthProvider {
  key: 'google';
  connectorKey: 'google_sheets';
  authorizeUrl: string;
  tokenUrl: string;
  scopes: string[];
  clientId: string;
  clientSecret: string;
  extraAuthorizeParams: Record<string, string>;
}

export const OAUTH_PROVIDER_KEYS = ['google'] as const;

type ProviderEnv = Pick<Env, 'GOOGLE_CLIENT_ID' | 'GOOGLE_CLIENT_SECRET' | 'GOOGLE_OAUTH_BASE'>;

const trimSlash = (u: string): string => u.replace(/\/+$/, '');

/**
 * The provider for `key`, built from env at call time; undefined for an unknown key. A known provider without a client
 * id and secret has empty credentials: `start` refuses it with `invalid_config` (the deployment is not set up for it).
 * Google: with `GOOGLE_OAUTH_BASE` (tests: the mock) both endpoints live under it; without, authorize is on accounts.google.com
 * and the token call on oauth2.googleapis.com. `access_type=offline&prompt=consent` makes Google return a refresh token
 * every time, also when the user connects a second time.
 */
export function oauthProvider(key: string, env: ProviderEnv): OAuthProvider | undefined {
  if (key !== 'google') return undefined;
  const base = env.GOOGLE_OAUTH_BASE ? trimSlash(env.GOOGLE_OAUTH_BASE) : null;
  return {
    key: 'google',
    connectorKey: 'google_sheets',
    authorizeUrl: base ? `${base}/o/oauth2/v2/auth` : 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: base ? `${base}/token` : 'https://oauth2.googleapis.com/token',
    scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'],
    clientId: env.GOOGLE_CLIENT_ID ?? '',
    clientSecret: env.GOOGLE_CLIENT_SECRET ?? '',
    extraAuthorizeParams: { access_type: 'offline', prompt: 'consent' },
  };
}
