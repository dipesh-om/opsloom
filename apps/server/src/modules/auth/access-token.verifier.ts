import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { createLocalJWKSet, errors as joseErrors, jwtVerify, type JSONWebKeySet, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import { PlatformError } from '../../common/errors';
import { ENV, type Env } from '../../config/env';
import { identityConfig } from '../identity/identity.config';
import { IdentityService } from '../identity/identity.service';

/** Better Auth key set: re-read from `identity.jwks` after this long (spec 9.4: the public JWKS is cacheable 10 min). */
export const JWKS_TTL_MS = 10 * 60_000;
/** An unknown `kid` forces a re-read, but at most this often, so forged kids cannot hammer the database. */
export const JWKS_MISS_REFRESH_MS = 60_000;
/** After a failed key set read, no new read for this long. */
export const JWKS_FAILURE_BACKOFF_MS = 5_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The one access-token verifier, shared by `JwtGuard` (HTTP) and `RealtimeGateway` (socket handshake and
 * `auth:refresh`). It verifies Better Auth tokens: the key set is the local `identity.jwks`
 * (`IdentityService.getVerificationJwks()`, no network), cached 10 min and rebuilt on an unknown `kid` at most once a minute;
 * issuer `AUTH_JWT_ISSUER`, audience `authenticated`, ES256, a UUID `sub`, not `is_anonymous`. It resolves `{sub, exp, aal}`
 * or throws a `PlatformError` (`unauthenticated` for a bad token, `not_ready` when the key set is unavailable, so clients
 * retry instead of signing out). Construction fails when the identity service is absent or disabled.
 */
@Injectable()
export class AccessTokenVerifier {
  readonly #logger = new Logger(AccessTokenVerifier.name);
  readonly #identity: IdentityService;
  readonly #issuer: string;
  #local: { getKey: JWTVerifyGetKey; loadedAt: number } | null = null;
  #loading: Promise<{ getKey: JWTVerifyGetKey; loadedAt: number }> | null = null;
  /** Last unknown-kid refresh attempt (success or not): at most one per `JWKS_MISS_REFRESH_MS`. */
  #lastMissRefresh = -Infinity;
  /** Last failed key set read: no new read for `JWKS_FAILURE_BACKOFF_MS`, so a DB outage is not a read per request. */
  #failedAt = -Infinity;

  constructor(
    @Inject(ENV) env: Env,
    // Global IdentityModule; Better Auth must be configured.
    @Optional() identity?: IdentityService,
  ) {
    if (!identity?.enabled) throw new Error('IdentityService is not available: set BETTER_AUTH_SECRET and AUTH_DB_URL');
    this.#identity = identity;
    this.#issuer = (identity.config ?? identityConfig(env)!).issuer;
  }

  /** Clock for the key-set cache; a field (not a constructor parameter) so Nest does not try to inject it. Tests replace it. */
  now: () => number = Date.now;

  async #keys(forceMiss: boolean): Promise<JWTVerifyGetKey> {
    const t = this.now();
    const cur = this.#local;
    if (cur && t - cur.loadedAt < JWKS_TTL_MS && !forceMiss) return cur.getKey;
    if (this.#loading) return (await this.#loading).getKey;
    if (t - this.#failedAt < JWKS_FAILURE_BACKOFF_MS) throw new PlatformError('not_ready', 'Authentication is temporarily unavailable');
    if (forceMiss) this.#lastMissRefresh = t;
    this.#loading = (async () => {
      let set: JSONWebKeySet;
      try {
        set = (await this.#identity.getVerificationJwks()) as unknown as JSONWebKeySet;
      } catch (err) {
        this.#failedAt = this.now();
        this.#logger.warn(`identity key set unavailable: ${(err as Error)?.message}`);
        throw new PlatformError('not_ready', 'Authentication is temporarily unavailable');
      }
      if (!set?.keys?.length) {
        this.#failedAt = this.now();
        this.#logger.warn('identity key set is empty (no key provisioned: run IDENTITY_KEY_INIT)');
        throw new PlatformError('not_ready', 'Authentication is temporarily unavailable');
      }
      const next = { getKey: createLocalJWKSet(set), loadedAt: this.now() };
      this.#local = next;
      return next;
    })().finally(() => {
      this.#loading = null;
    });
    return (await this.#loading).getKey;
  }

  async #verifyBetterAuth(token: string): Promise<JWTPayload> {
    const opts = { issuer: this.#issuer, audience: 'authenticated', algorithms: ['ES256'], requiredClaims: ['exp', 'sub'] };
    try {
      return (await jwtVerify(token, await this.#keys(false), opts)).payload;
    } catch (err) {
      if (!(err instanceof joseErrors.JWKSNoMatchingKey)) throw err;
      // Unknown kid: the key may have rotated in since the last read, so one re-read per minute. Inside the window the
      // answer is 503, not 401: a legitimate new key is retried by the client instead of signing the user out.
      if (this.now() - this.#lastMissRefresh < JWKS_MISS_REFRESH_MS) throw new PlatformError('not_ready', 'Authentication is temporarily unavailable');
      return (await jwtVerify(token, await this.#keys(true), opts)).payload;
    }
  }

  /** Verifies the token; `sub` is the user id, `exp` the expiry in epoch seconds (the gateway's deadline base), `aal` the assurance level (`aal2` only when the claim says so). */
  async verifyAccessToken(token: string): Promise<{ sub: string; exp: number | null; aal: 'aal1' | 'aal2'; sid?: string }> {
    try {
      const payload = await this.#verifyBetterAuth(token);
      if (typeof payload.sub !== 'string' || !UUID_RE.test(payload.sub)) throw new PlatformError('unauthenticated', 'Invalid token');
      // The product has no anonymous users.
      if (payload.is_anonymous === true) throw new PlatformError('unauthenticated', 'Sign in required');
      // SP1-01: a token names the session it came from (`sid`); once that session is revoked or expired the token stops working at the
      // next request, not when it expires (15 minutes). A token minted before `sid` existed has none and lives out its expiry.
      const sid = typeof payload.sid === 'string' && UUID_RE.test(payload.sid) ? payload.sid : undefined;
      if (sid && !(await this.#identity.sessionAlive(sid, payload.sub))) throw new PlatformError('unauthenticated', 'Session ended');
      return { sub: payload.sub, exp: typeof payload.exp === 'number' ? payload.exp : null, aal: payload.aal === 'aal2' ? 'aal2' : 'aal1', ...(sid ? { sid } : {}) };
    } catch (err) {
      if (err instanceof PlatformError) throw err;
      // Key set outage: jose raises the bare JOSEError (ERR_JOSE_GENERIC) and JWKSInvalid only for the key set, never for
      // a bad token, so it is a 503 (clients retry) rather than a 401 (clients sign out).
      if (err instanceof joseErrors.JWKSTimeout || err instanceof joseErrors.JWKSInvalid || (err as { code?: unknown })?.code === 'ERR_JOSE_GENERIC') {
        this.#logger.warn(`JWKS unavailable: ${(err as Error).message}`);
        throw new PlatformError('not_ready', 'Authentication is temporarily unavailable');
      }
      if (err instanceof joseErrors.JOSEError) {
        throw new PlatformError('unauthenticated', err instanceof joseErrors.JWTExpired ? 'Session expired' : 'Invalid token');
      }
      // anything unexpected
      this.#logger.warn(`token verification failed: ${(err as Error)?.message}`);
      throw new PlatformError('not_ready', 'Authentication is temporarily unavailable');
    }
  }
}
