import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { INTERNAL_SCOPES_KEY, IS_INTERNAL_KEY, IS_PUBLIC_KEY } from '../../common/decorators';
import { PlatformError } from '../../common/errors';
import { getRequestContext } from '../../common/request-context';
import { API_KEY_SCOPE_KEY } from '../api-keys/api-key.decorators';
import { ApiKeyAuthService, type SignedRequest } from '../api-keys/api-key-auth.service';
import { API_KEY_BEARER_RE } from '../api-keys/api-key.format';
import { SIGNATURE_HEADER, TIMESTAMP_HEADER } from '../api-keys/api-key.signature';
import { AccessTokenVerifier } from './access-token.verifier';
import { InternalTokenService } from './internal-token.service';

const BEARER_RE = /^Bearer\s+([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\s*$/i;

const apiKeyOf = (req: Request): string | undefined => {
  const header = req.headers.authorization;
  return typeof header === 'string' ? API_KEY_BEARER_RE.exec(header)?.[1] : undefined;
};

/** The request as the signature covers it. The body is what `setup.ts` captured for key requests (the exact bytes); a body that was sent but not captured stays null and cannot verify. */
function signedRequestOf(req: Request): SignedRequest {
  const captured = (req as Request & { rawBody?: Buffer }).rawBody;
  const sent = req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length'] ?? 0) > 0;
  const header = (name: string): string | undefined => {
    const v = req.headers[name];
    return typeof v === 'string' ? v : undefined;
  };
  return { method: req.method, target: req.originalUrl, body: captured ?? (sent ? null : Buffer.alloc(0)), signature: header(SIGNATURE_HEADER), timestamp: header(TIMESTAMP_HEADER) };
}

/**
 * SP-REQ-5: who a key call acts for. One canonical header and two aliases for existing callers (Frappe, LeadSquared). Each value is printable
 * ASCII, 1 to 120 characters, once; several names may be sent only with the same value. Anything else is a 400 (no value is echoed).
 */
const ON_BEHALF_HEADERS = ['x-on-behalf-of', 'x-frappe-user', 'x-actor'] as const;
/** The key scopes that allow the header. */
const MAY_NAME_A_PERSON = [
  'actor:on_behalf_of',
];
const ON_BEHALF_RE = /^[\x20-\x7e]{1,120}$/;
function onBehalfOfOf(req: Request): string | undefined {
  const sent = ON_BEHALF_HEADERS.filter((h) => req.headers[h] !== undefined);
  if (sent.length === 0) return undefined;
  // a repeated header is ambiguous (Node would join the values with a comma)
  const raw = (req.rawHeaders ?? []).filter((_, i) => i % 2 === 0).map((n) => n.toLowerCase());
  if (sent.some((h) => raw.filter((n) => n === h).length > 1)) throw new PlatformError('bad_request', 'An on-behalf-of header must be sent once');
  const values = sent.map((h) => {
    const v = req.headers[h];
    const t = typeof v === 'string' ? v.trim() : '';
    if (!ON_BEHALF_RE.test(t)) throw new PlatformError('bad_request', 'The on-behalf-of header must be 1 to 120 printable characters');
    return t;
  });
  if (new Set(values).size > 1) throw new PlatformError('bad_request', 'Conflicting on-behalf-of headers');
  return values[0];
}

const bearerOf = (req: Request): string | undefined => {
  const header = req.headers.authorization;
  return typeof header === 'string' ? BEARER_RE.exec(header)?.[1] : undefined;
};

/**
 * Global guard (02 §3 AuthModule): every route needs `Authorization: Bearer <access token>` unless marked
 * `@Public()`. The token is a Better Auth ES256 token verified by `AccessTokenVerifier` (issuer `AUTH_JWT_ISSUER`, audience
 * `authenticated`, a UUID `sub`, not `is_anonymous`). On success the request's actor becomes
 * `{kind: 'user', userId: sub, roles: [], attributes: {}}` (TenantGuard fills roles/attributes on tenant routes).
 *
 * (FF4) A `wb_` bearer is a per-client API key (`ApiKeyAuthService`): invalid, unknown, revoked or expired → one generic 401;
 * then the route must declare `@ApiKeyScope(...)` (none declared → 403, deny by default) and the key must hold every
 * declared scope (else 403). A key may sign its requests with an HMAC (`x-wb-signature`, `x-wb-timestamp`; required when the key
 * says so, verified whenever present) between the key check and the scope check. The actor is `{kind: 'system', userId: null}` with `RequestContext.apiKey`, and
 * `workspaceId` is the key's. `@Internal()` routes never accept a key; `@Public()` routes stay public.
 *
 * (N) `@Internal()` routes take only header `x-wb-internal` (an `InternalTokenService` token; missing or invalid → 401)
 * and set the actor `{kind: 'system', userId: null, roles: [], attributes: {}}` plus `RequestContext.internal`; a
 * valid user JWT there (without `x-wb-internal`) is 403 `forbidden`. Every other route ignores `x-wb-internal`, so an
 * internal token alone is 401 `unauthenticated` there. `@Internal()` wins over `@Public()`.
 */
@Injectable()
export class JwtGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly internalTokens: InternalTokenService,
    // Delegated to `AccessTokenVerifier` (shared with the socket gateway).
    private readonly verifier: AccessTokenVerifier,
    private readonly apiKeys: ApiKeyAuthService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    // Nest 12 runs APP_GUARDs on gateway handlers too; the realtime gateway authenticates in its handshake, so only HTTP is guarded here.
    // Any other context type (a future microservice transport) is refused rather than silently let through.
    const type = context.getType();
    if (type === 'ws') return true;
    if (type !== 'http') return false;
    const targets = [context.getHandler(), context.getClass()];
    const req = context.switchToHttp().getRequest<Request>();
    if (this.reflector.getAllAndOverride<boolean>(IS_INTERNAL_KEY, targets)) return this.internal(req, targets);

    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, targets);
    if (isPublic) return true;

    const apiKey = apiKeyOf(req);
    if (apiKey !== undefined) return this.apiKey(req, apiKey, targets);

    const token = bearerOf(req);
    if (!token) throw new PlatformError('unauthenticated', 'Sign in required');

    const { sub, aal, sid } = await this.verifier.verifyAccessToken(token);
    const rc = getRequestContext();
    rc.actor = { kind: 'user', userId: sub, roles: [], attributes: {} };
    rc.jwt = sid ? { aal, sid } : { aal };
    return true;
  }

  /**
   * Authenticate first (a bad key is 401 on every route, so scopes of routes cannot be probed), then verify the request
   * signature (a required one that is missing, or any present one that is wrong, is the same generic 401; the failure is
   * charged to the address like any other), then the scope check.
   */
  private async apiKey(req: Request, raw: string, targets: (ReturnType<ExecutionContext['getHandler']> | ReturnType<ExecutionContext['getClass']>)[]): Promise<boolean> {
    const rc = getRequestContext();
    // the trusted client address (`req.ip`, which honours the configured trust proxy) feeds the pre-authentication failure limit
    const principal = await this.apiKeys.authenticate(raw, rc.requestId, req.ip ?? req.socket?.remoteAddress, signedRequestOf(req));
    const required = this.reflector.getAllAndOverride<string[] | undefined>(API_KEY_SCOPE_KEY, targets);
    if (!required?.length) throw new PlatformError('forbidden', 'This route is not available to API keys');
    if (!required.every((s) => principal.scopes.includes(s))) throw new PlatformError('forbidden', 'The API key lacks a required scope');
    const onBehalfOf = onBehalfOfOf(req);
    // fail closed: naming a person needs the explicit scope (the compat scope carries it); no silent ignore, and no value in the error
    if (onBehalfOf && !MAY_NAME_A_PERSON.some((s) => principal.scopes.includes(s))) throw new PlatformError('forbidden', 'The API key may not send an on-behalf-of header');
    rc.actor = { kind: 'system', userId: null, roles: [], attributes: {}, apiKeyId: principal.id, ...(onBehalfOf ? { onBehalfOf } : {}) };
    rc.apiKey = principal;
    rc.workspaceId = principal.workspaceId;
    return true;
  }

  private async internal(req: Request, targets: Parameters<Reflector['getAllAndMerge']>[1]): Promise<boolean> {
    const header = req.headers['x-wb-internal'];
    if (typeof header === 'string' && header.trim() !== '') {
      const claims = await this.internalTokens.verify(header.trim());
      // (FF4) per-route scope, after authentication (a bad token stays 401); no declared scope = unreachable
      const required = this.reflector.getAllAndMerge<string[]>(INTERNAL_SCOPES_KEY, targets) ?? [];
      if (!InternalTokenService.hasScopes(claims.scope, required)) throw new PlatformError('forbidden', 'Internal token lacks the scope this route requires');
      const rc = getRequestContext();
      rc.actor = { kind: 'system', userId: null, roles: [], attributes: {} };
      rc.internal = claims;
      return true;
    }
    // A signed-in user reaching a service-only route: authenticate first (a bad token stays 401), then refuse.
    const token = bearerOf(req);
    if (!token) throw new PlatformError('unauthenticated', 'Internal token required');
    await this.verifier.verifyAccessToken(token);
    throw new PlatformError('forbidden', 'This route is for internal service calls only');
  }
}
