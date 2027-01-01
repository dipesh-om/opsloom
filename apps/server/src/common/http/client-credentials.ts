// OAuth2 client-credentials tokens (C9): the one place a token is requested, cached and dropped. Inflow's `rest`
// connector and the integrations executor both use it; each supplies its own `exchange` (its guarded transport) and
// decides what a missing credential or a failed exchange means for its callers.
import { createHash } from 'node:crypto';

export interface ClientCredentialsParams {
  tokenUrl: string;
  clientId: string;
  scope?: string;
  secret: string;
}

/** POSTs the form (`application/x-www-form-urlencoded`) to the token URL and returns the parsed JSON answer. */
export type TokenExchange = (req: { url: string; headers: Record<string, string>; body: string }) => Promise<unknown>;

/** The token endpoint answered without an `access_token`. */
export class TokenResponseError extends Error {
  readonly code = 'invalid_token_response';
  constructor() {
    super('The token endpoint did not return an access_token.');
  }
}

/** A token is not reused within this long of its expiry. */
const TOKEN_SAFETY_MS = 60_000;
const DEFAULT_TOKEN_TTL_SEC = 3600;
const MAX_CACHED_TOKENS = 1000;
/** RFC 6750 b64token, and no more than this long: the token goes into a header. */
const MAX_TOKEN_LENGTH = 8192;
const TOKEN_CHARS = /^[A-Za-z0-9\-._~+/]+=*$/;
const MAX_TOKEN_TTL_SEC = 86_400;

interface CachedToken {
  fingerprint: string;
  token: string;
  expiresAt: number;
}

/** Tokens by caller key (a connection or connector id), in memory, until 60 s before they expire. */
export class ClientCredentialsCache {
  readonly #tokens = new Map<string, CachedToken>();
  readonly #inflight = new Map<string, Promise<{ token: string; cached: boolean }>>();
  readonly #maxTokens: number;

  constructor(opts: { maxTokens?: number } = {}) {
    this.#maxTokens = opts.maxTokens ?? MAX_CACHED_TOKENS;
  }

  /**
   * The cached token for `key` while it is fresh and was issued for these exact credentials (a changed URL, client id,
   * scope or secret refetches); else a new one from `exchange`.
   */
  async token(key: string, p: ClientCredentialsParams, exchange: TokenExchange): Promise<{ token: string; cached: boolean }> {
    const fingerprint = createHash('sha256').update(JSON.stringify([p.tokenUrl, p.clientId, p.scope ?? '', p.secret])).digest('hex');
    const cached = this.#tokens.get(key);
    if (cached && cached.expiresAt <= Date.now()) this.#tokens.delete(key);
    else if (cached && cached.fingerprint === fingerprint) return { token: cached.token, cached: true };

    // concurrent callers with the same credentials share one exchange
    const flightKey = `${key}\0${fingerprint}`;
    const running = this.#inflight.get(flightKey);
    if (running) return running.then((r) => ({ token: r.token, cached: true }));
    const flight = this.#fetch(key, fingerprint, p, exchange);
    this.#inflight.set(flightKey, flight);
    try {
      return await flight;
    } finally {
      this.#inflight.delete(flightKey);
    }
  }

  async #fetch(key: string, fingerprint: string, p: ClientCredentialsParams, exchange: TokenExchange): Promise<{ token: string; cached: boolean }> {
    const form = new URLSearchParams({ grant_type: 'client_credentials', client_id: p.clientId, client_secret: p.secret });
    if (p.scope) form.set('scope', p.scope);
    const json = await exchange({ url: p.tokenUrl, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form.toString() });
    const body = (json ?? {}) as { access_token?: unknown; expires_in?: unknown };
    if (typeof body.access_token !== 'string' || body.access_token === '' || body.access_token.length > MAX_TOKEN_LENGTH || !TOKEN_CHARS.test(body.access_token)) throw new TokenResponseError();
    const ttlSec = typeof body.expires_in === 'number' && Number.isFinite(body.expires_in) ? Math.min(Math.max(body.expires_in, 0), MAX_TOKEN_TTL_SEC) : DEFAULT_TOKEN_TTL_SEC;
    const now = Date.now();
    for (const [id, t] of this.#tokens) if (t.expiresAt <= now) this.#tokens.delete(id);
    this.#tokens.delete(key);
    while (this.#tokens.size >= this.#maxTokens) this.#tokens.delete(this.#tokens.keys().next().value as string); // oldest first
    this.#tokens.set(key, { fingerprint, token: body.access_token, expiresAt: now + ttlSec * 1000 - TOKEN_SAFETY_MS });
    return { token: body.access_token, cached: false };
  }

  /** Drops the token for `key` (it was revoked or rejected); with `token`, only if that is still the cached one, so a late 401 cannot drop a newer token. */
  invalidate(key: string, token?: string): void {
    if (token === undefined || this.#tokens.get(key)?.token === token) this.#tokens.delete(key);
  }
}
