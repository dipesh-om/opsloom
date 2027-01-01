import { Inject, Injectable } from '@nestjs/common';
import { jwtVerify, SignJWT } from 'jose';
import { INTERNAL_SCOPE_RE } from '../../common/decorators';
import { PlatformError } from '../../common/errors';
import { ENV, type Env } from '../../config/env';

/** Claims of an internal service token (02 §3 "Internal token"). */
export interface InternalClaims {
  sub: string;
  /** (FF4) space-separated scope names (`INTERNAL_SCOPE_RE`); a route's `@Internal('x')` needs `x` among them */
  scope: string;
  workspaceId?: string;
}

const ISSUER = 'wb-internal';
const AUDIENCE = 'wb-server';
/** Longest lifetime (`exp - iat`) accepted; `sign` refuses longer ttls too. */
const MAX_TTL_SECONDS = 300;
/** Clock skew allowed between the signing and verifying hosts (applies to `exp` and to a future `iat`). */
const CLOCK_TOLERANCE_SECONDS = 5;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Service-to-service token sent as header `x-wb-internal` (spec §2.11 AuthModule): HS256 with `INTERNAL_TOKEN_SECRET` (its own key; the OAuth state uses `OAUTH_STATE_SECRET`),
 * `iss: 'wb-internal'`, `aud: 'wb-server'`, short-lived. Only `@Internal()` routes accept it (JwtGuard).
 */
@Injectable()
export class InternalTokenService {
  readonly #key: Uint8Array;

  constructor(@Inject(ENV) env: Env) {
    this.#key = new TextEncoder().encode(env.INTERNAL_TOKEN_SECRET);
  }

  /** Whether the space-separated `scope` claim holds every one of `required`; nothing required means nothing qualifies (deny by default). */
  static hasScopes(scope: string, required: readonly string[]): boolean {
    if (required.length === 0) return false;
    const have = new Set(scope.split(' '));
    return required.every((r) => have.has(r));
  }

  async sign(claims: InternalClaims, ttlSeconds = 60): Promise<string> {
    if (!validScope(claims.scope)) throw new PlatformError('internal', 'internal token scope must be space-separated lowercase scope names');
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > MAX_TTL_SECONDS) {
      throw new PlatformError('internal', `internal token ttl must be 1..${MAX_TTL_SECONDS} s`);
    }
    const iat = Math.floor(Date.now() / 1000);
    const payload: Record<string, unknown> = { scope: claims.scope };
    if (claims.workspaceId !== undefined) payload.workspaceId = claims.workspaceId;
    return new SignJWT(payload)
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setSubject(claims.sub)
      .setIssuedAt(iat)
      .setExpirationTime(iat + ttlSeconds)
      .sign(this.#key);
  }

  /** The token's claims; any failure (algorithm, signature, issuer, audience, expiry, lifetime, shape) → 401. */
  async verify(token: string): Promise<InternalClaims> {
    let payload: Record<string, unknown>;
    try {
      ({ payload } = await jwtVerify(token, this.#key, {
        algorithms: ['HS256'],
        issuer: ISSUER,
        audience: AUDIENCE,
        requiredClaims: ['sub', 'iat', 'exp'],
        // Also refuses an `iat` in the future: `exp - iat <= 300` alone would let a later-dated window outlive the cap.
        maxTokenAge: MAX_TTL_SECONDS,
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
      }));
    } catch {
      throw invalid();
    }
    const { sub, scope, workspaceId, iat, exp } = payload;
    if (typeof iat !== 'number' || typeof exp !== 'number' || exp - iat > MAX_TTL_SECONDS) throw invalid();
    if (typeof sub !== 'string' || sub === '' || typeof scope !== 'string' || !validScope(scope)) throw invalid();
    if (workspaceId !== undefined && (typeof workspaceId !== 'string' || !UUID_RE.test(workspaceId))) throw invalid();
    return workspaceId === undefined ? { sub, scope } : { sub, scope, workspaceId: workspaceId.toLowerCase() };
  }
}

const validScope = (scope: unknown): scope is string => typeof scope === 'string' && scope.split(' ').every((x) => INTERNAL_SCOPE_RE.test(x));

const invalid = (): PlatformError => new PlatformError('unauthenticated', 'Invalid internal token');
