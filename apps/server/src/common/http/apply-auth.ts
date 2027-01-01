// The one place a static credential is put on an outbound request (C9). Integrations stores `api_key_header` /
// `api_key_query` / `bearer` / `basic` (`AuthType`); inflow stores `api_key` (header, or query when `queryParam` is set)
// / `bearer` / `basic` (`InflowAuth`). `toStaticAuth` maps inflow's stored shape onto the integrations vocabulary so
// both paths call `applyAuth`.
import type { AuthType } from '@wb/types';

/** `oauth2_client_credentials` is not static: its bearer token is fetched per call (`client-credentials.ts`). */
export type StaticAuthKind = Exclude<AuthType, 'none' | 'oauth2_client_credentials'>;
export interface StaticAuthConfig {
  /** api_key_header: the header name (default `X-API-Key`). */
  header?: unknown;
  /** api_key_query: the query parameter name (default `api_key`). */
  param?: unknown;
  /** basic: the user name (default empty). */
  username?: unknown;
}

const text = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/** Inflow's stored `{auth, header, queryParam, username}` as `{kind, cfg}`; null for kinds that carry no static secret. */
export function toStaticAuth(stored: Record<string, unknown>): { kind: StaticAuthKind; cfg: StaticAuthConfig } | null {
  const kind = stored.auth;
  if (kind === 'bearer' || kind === 'basic') return { kind, cfg: { username: stored.username } };
  if (kind !== 'api_key') return null;
  const queryParam = text(stored.queryParam);
  return queryParam === null ? { kind: 'api_key_header', cfg: { header: stored.header } } : { kind: 'api_key_query', cfg: { param: queryParam } };
}

/**
 * Puts `secret` on the request. `setHeader` lets the caller own header casing and de-duplication. Returns the query
 * parameter that carries the key (if any), so the caller can scrub it from logged URLs.
 */
export function applyAuth(kind: StaticAuthKind, cfg: StaticAuthConfig, secret: string, url: URL, setHeader: (name: string, value: string) => void): { secretParam: string | null } {
  switch (kind) {
    case 'api_key_header':
      setHeader(text(cfg.header) ?? 'X-API-Key', secret);
      return { secretParam: null };
    case 'api_key_query': {
      const param = text(cfg.param) ?? 'api_key';
      url.searchParams.set(param, secret);
      return { secretParam: param };
    }
    case 'bearer':
      setHeader('Authorization', `Bearer ${secret}`);
      return { secretParam: null };
    case 'basic':
      setHeader('Authorization', `Basic ${Buffer.from(`${typeof cfg.username === 'string' ? cfg.username : ''}:${secret}`).toString('base64')}`);
      return { secretParam: null };
    default: {
      const unreachable: never = kind;
      throw new Error(`Unknown auth kind: ${String(unreachable)}`);
    }
  }
}
