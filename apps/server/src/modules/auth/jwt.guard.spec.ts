import { createHmac, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { type ExecutionContext, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { INTERNAL_SCOPES_KEY, IS_INTERNAL_KEY, IS_PUBLIC_KEY } from '../../common/decorators';
import { runWithRequestContext, type RequestContext } from '../../common/request-context';
import type { Env } from '../../config/env';
import type { IdentityService } from '../identity/identity.service';
import type { ApiKeyAuthService } from '../api-keys/api-key-auth.service';
import { AccessTokenVerifier } from './access-token.verifier';
import { InternalTokenService } from './internal-token.service';
import { JwtGuard } from './jwt.guard';

const ISSUER = 'http://platform.test/v1/auth';
const SUB = '11111111-1111-1111-1111-111111111111';

function es256(key: KeyObject, payload: Record<string, unknown>, kid = 'k1'): string {
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const input = `${b64({ alg: 'ES256', typ: 'JWT', kid })}.${b64(payload)}`;
  return `${input}.${sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
}

const b64url = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');

/** `alg: none` (unsigned): with an empty signature segment and with a junk one. */
function algNone(payload: Record<string, unknown>): string[] {
  const input = `${b64url({ alg: 'none', typ: 'JWT' })}.${b64url(payload)}`;
  return [`${input}.`, `${input}.e30`];
}

/** Algorithm confusion: HS256 with the ES256 public key (its PEM and its JWK JSON) as the HMAC secret. */
function hs256(secret: string | Buffer, payload: Record<string, unknown>, kid = 'k1'): string {
  const input = `${b64url({ alg: 'HS256', typ: 'JWT', kid })}.${b64url(payload)}`;
  return `${input}.${createHmac('sha256', secret).update(input).digest('base64url')}`;
}

const contextWith = (authorization: string): ExecutionContext =>
  ({
    getHandler: () => function handler() {},
    getClass: () => class Probe {},
    getType: () => 'http', switchToHttp: () => ({ getRequest: () => ({ headers: { authorization } }) }),
  }) as unknown as ExecutionContext;

describe('[platform] JwtGuard', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const other = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
  let jwksStatus = 200;
  const now = () => Math.floor(Date.now() / 1000);
  const claims = (over: Record<string, unknown> = {}) => ({ iss: ISSUER, aud: 'authenticated', sub: SUB, iat: now(), exp: now() + 600, ...over });

  const identity = {
    enabled: true,
    config: { issuer: ISSUER },
    getVerificationJwks: async () => {
      if (jwksStatus !== 200) throw new Error('down');
      return { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'ES256', use: 'sig' }] };
    },
  } as unknown as IdentityService;
  const guardFor = (env: Env) => new JwtGuard(new Reflector(), new InternalTokenService(env), new AccessTokenVerifier(env, identity), { authenticate: async () => { throw new Error('API keys are not under test here'); } } as unknown as ApiKeyAuthService);

  const run = async (token: string): Promise<RequestContext> => {
    const env = { INTERNAL_TOKEN_SECRET: 'x'.repeat(32) } as Env;
    const guard = guardFor(env);
    const ctx: RequestContext = { requestId: 'r', actor: null };
    await runWithRequestContext(ctx, () => guard.canActivate(contextWith(`Bearer ${token}`)));
    return ctx;
  };

  test('a valid ES256 token sets the user actor', async () => {
    jwksStatus = 200;
    const ctx = await run(es256(privateKey, claims()));
    expect(ctx.actor).toEqual({ kind: 'user', userId: SUB, roles: [], attributes: {} });
  });

  test('wrong key, issuer, audience, expired or a non-uuid sub → 401 unauthenticated', async () => {
    jwksStatus = 200;
    for (const token of [
      es256(other, claims()),
      es256(privateKey, claims({ iss: 'http://evil.test/auth/v1' })),
      es256(privateKey, claims({ aud: 'anon' })),
      es256(privateKey, claims({ exp: now() - 60 })),
      es256(privateKey, claims({ sub: 'service_role' })),
    ]) {
      await expect(run(token)).rejects.toMatchObject({ code: 'unauthenticated' });
    }
  });

  test('alg none and HS256 signed with the public key (algorithm confusion) → 401 unauthenticated', async () => {
    jwksStatus = 200;
    const pem = publicKey.export({ format: 'pem', type: 'spki' }) as string;
    const jwkJson = JSON.stringify({ ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'ES256', use: 'sig' });
    for (const token of [...algNone(claims()), hs256(pem, claims()), hs256(jwkJson, claims())]) {
      await expect(run(token)).rejects.toMatchObject({ code: 'unauthenticated' });
    }
  });

  test('an anonymous-user token (is_anonymous: true) → 401 unauthenticated', async () => {
    jwksStatus = 200;
    await expect(run(es256(privateKey, claims({ is_anonymous: true })))).rejects.toMatchObject({ code: 'unauthenticated' });
    const ctx = await run(es256(privateKey, claims({ is_anonymous: false })));
    expect(ctx.actor).toMatchObject({ kind: 'user', userId: SUB });
  });

  test('key set outage → 503 not_ready, not 401', async () => {
    jwksStatus = 503;
    await expect(run(es256(privateKey, claims()))).rejects.toMatchObject({ code: 'not_ready' });
  });

  describe('[security] x-wb-internal (N)', () => {
    const env = { INTERNAL_TOKEN_SECRET: 'x'.repeat(32) } as Env;
    const its = new InternalTokenService(env);
    /** A context whose handler carries `meta` (`@Internal()` / `@Public()` metadata) and the given headers. */
    const contextFor = (meta: Array<string | [string, unknown]>, headers: Record<string, string>): ExecutionContext => {
      const handler = function handler() {};
      for (const m of meta) (typeof m === 'string' ? SetMetadata(m, true) : SetMetadata(m[0], m[1]))(handler);
      return {
        getHandler: () => handler,
        getClass: () => class Probe {},
        getType: () => 'http', switchToHttp: () => ({ getRequest: () => ({ headers }) }),
      } as unknown as ExecutionContext;
    };
    const runOn = async (meta: Array<string | [string, unknown]>, headers: Record<string, string>): Promise<RequestContext> => {
      jwksStatus = 200;
      const guard = guardFor(env);
      const ctx: RequestContext = { requestId: 'r', actor: null };
      await runWithRequestContext(ctx, () => guard.canActivate(contextFor(meta, headers)));
      return ctx;
    };

    test('an internal token as the Bearer of a user route, or beside no Bearer, → 401 (never a system actor)', async () => {
      const internal = await its.sign({ sub: 'worker', scope: 'jobs' });
      await expect(runOn([], { authorization: `Bearer ${internal}` })).rejects.toMatchObject({ code: 'unauthenticated' });
      await expect(runOn([], { 'x-wb-internal': internal })).rejects.toMatchObject({ code: 'unauthenticated' });
      const ctx = await runOn([], { authorization: `Bearer ${es256(privateKey, claims())}`, 'x-wb-internal': internal });
      expect(ctx.actor?.kind).toBe('user');
      expect(ctx.internal).toBeUndefined();
    });

    test('a user ES256 token in x-wb-internal → 401; as Bearer on an @Internal() route → 403', async () => {
      const user = es256(privateKey, claims());
      await expect(runOn([IS_INTERNAL_KEY], { 'x-wb-internal': user })).rejects.toMatchObject({ code: 'unauthenticated' });
      await expect(runOn([IS_INTERNAL_KEY], { authorization: `Bearer ${user}` })).rejects.toMatchObject({ code: 'forbidden' });
    });

    test('@Internal() wins over @Public(): no token is still 401', async () => {
      await expect(runOn([IS_INTERNAL_KEY, IS_PUBLIC_KEY], {})).rejects.toMatchObject({ code: 'unauthenticated' });
      const ctx = await runOn([IS_INTERNAL_KEY, [INTERNAL_SCOPES_KEY, ['jobs']], IS_PUBLIC_KEY], { 'x-wb-internal': await its.sign({ sub: 'worker', scope: 'jobs' }) });
      expect(ctx.actor).toEqual({ kind: 'system', userId: null, roles: [], attributes: {} });
    });

    describe('[security] per-route scope (FF4)', () => {
      const scoped = (...scopes: string[]): Array<string | [string, unknown]> => [IS_INTERNAL_KEY, [INTERNAL_SCOPES_KEY, scopes]];
      const hdr = async (scope: string) => ({ 'x-wb-internal': await its.sign({ sub: 'worker', scope }) });

      test('a token lacking the route scope → 403 forbidden; with it → system actor', async () => {
        await expect(runOn(scoped('rows.write'), await hdr('jobs'))).rejects.toMatchObject({ code: 'forbidden' });
        await expect(runOn(scoped('rows.write'), await hdr('rows'))).rejects.toMatchObject({ code: 'forbidden' });
        const ctx = await runOn(scoped('rows.write'), await hdr('jobs rows.write'));
        expect(ctx.actor?.kind).toBe('system');
        expect(ctx.internal).toMatchObject({ scope: 'jobs rows.write' });
      });

      test('a route declaring several scopes needs all of them', async () => {
        await expect(runOn(scoped('a', 'b'), await hdr('a'))).rejects.toMatchObject({ code: 'forbidden' });
        expect((await runOn(scoped('a', 'b'), await hdr('b a'))).actor?.kind).toBe('system');
      });

      test('an @Internal() route that declares no scope is unreachable by any internal token (deny by default)', async () => {
        for (const scope of ['jobs', 'admin', 'all', 'jobs rows.write']) {
          await expect(runOn([IS_INTERNAL_KEY], await hdr(scope))).rejects.toMatchObject({ code: 'forbidden' });
        }
        await expect(runOn([IS_INTERNAL_KEY, [INTERNAL_SCOPES_KEY, []]], await hdr('jobs'))).rejects.toMatchObject({ code: 'forbidden' });
      });

      test('a bad token is still 401 before any scope decision', async () => {
        await expect(runOn(scoped('jobs'), { 'x-wb-internal': 'garbage' })).rejects.toMatchObject({ code: 'unauthenticated' });
        await expect(runOn(scoped('jobs'), {})).rejects.toMatchObject({ code: 'unauthenticated' });
      });
    });
  });
});
