import { type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Internal, Public } from '../../common/decorators';
import { PlatformError } from '../../common/errors';
import { runWithRequestContext, type RequestContext } from '../../common/request-context';
import type { Env } from '../../config/env';
import { ApiKeyScope } from '../api-keys/api-key.decorators';
import type { ApiKeyAuthService, ApiKeyPrincipal } from '../api-keys/api-key-auth.service';
import { AccessTokenVerifier } from './access-token.verifier';
import { InternalTokenService } from './internal-token.service';
import { JwtGuard } from './jwt.guard';

const WS = 'aaaaaaaa-0000-0000-0000-000000000001';
const KEY = 'wb_test_abcdefghij_' + 'a'.repeat(52);
const principal: ApiKeyPrincipal = { id: 'k1', prefix: 'abcdefghij', workspaceId: WS, name: 'crm', scopes: ['leads:write', 'rows:read'] };

const namer: ApiKeyPrincipal = { ...principal, scopes: [...principal.scopes, 'actor:on_behalf_of'] };

function setup(authenticate: (raw: string) => Promise<ApiKeyPrincipal> = async () => principal) {
  const verify = jest.fn(async () => ({ sub: '11111111-1111-1111-1111-111111111111', aal: 'aal1' as const }));
  const auth = jest.fn(authenticate);
  const guard = new JwtGuard(
    new Reflector(),
    new InternalTokenService({ INTERNAL_TOKEN_SECRET: 'x'.repeat(32) } as Env),
    { verifyAccessToken: verify } as unknown as AccessTokenVerifier,
    { authenticate: auth } as unknown as ApiKeyAuthService,
  );
  const run = async (handler: () => void, authorization: string | undefined, headers: Record<string, string> = {}, rawHeaders?: string[]) => {
    const ctx = { getHandler: () => handler, getClass: () => class Probe {}, getType: () => 'http', switchToHttp: () => ({ getRequest: () => ({ headers: { ...(authorization ? { authorization } : {}), ...headers }, ...(rawHeaders ? { rawHeaders } : {}) }) }) } as unknown as ExecutionContext;
    const rc: RequestContext = { requestId: 'r', actor: null };
    const outcome = await runWithRequestContext(rc, () => guard.canActivate(ctx).then(() => 'ok' as const, (e: PlatformError) => e));
    return { rc, outcome };
  };
  return { run, verify, auth };
}

const routeWith = (...scopes: string[]) => {
  const h = function handler() {};
  (ApiKeyScope as (...s: string[]) => (t: unknown) => void)(...scopes)(h);
  return h;
};

describe('[security] JwtGuard API-key path (FF4)', () => {
  test('a wb_ bearer is chosen before JWT verification: the key actor is non-user and confined to the key workspace', async () => {
    const t = setup();
    const { rc, outcome } = await t.run(routeWith('leads:write'), `Bearer ${KEY}`);
    expect(outcome).toBe('ok');
    expect(t.verify).not.toHaveBeenCalled();
    expect(rc.actor).toEqual({ kind: 'system', userId: null, roles: [], attributes: {}, apiKeyId: 'k1' });
    expect(rc.apiKey).toEqual(principal);
    expect(rc.workspaceId).toBe(WS);
    expect(rc.internal).toBeUndefined();
  });

  test('the Bearer scheme is case-insensitive', async () => {
    const t = setup();
    expect((await t.run(routeWith('leads:write'), `bearer ${KEY}`)).outcome).toBe('ok');
  });

  test('a route that declares no scope is not reachable by API keys (deny by default)', async () => {
    const t = setup();
    const { outcome, rc } = await t.run(function undeclared() {}, `Bearer ${KEY}`);
    expect(outcome).toMatchObject({ code: 'forbidden' });
    expect(rc.actor).toBeNull();
  });

  test('a missing scope is 403; every declared scope is required', async () => {
    const t = setup();
    expect((await t.run(routeWith('payments:ops'), `Bearer ${KEY}`)).outcome).toMatchObject({ code: 'forbidden' });
    expect((await t.run(routeWith('leads:write', 'payments:ops'), `Bearer ${KEY}`)).outcome).toMatchObject({ code: 'forbidden' });
    expect((await t.run(routeWith('leads:write', 'rows:read'), `Bearer ${KEY}`)).outcome).toBe('ok');
  });

  test('a bad key is 401 on every route, scoped or not: authentication answers before the scope check', async () => {
    const t = setup(async () => { throw new PlatformError('unauthenticated', 'Invalid API key'); });
    for (const h of [routeWith('leads:write'), function undeclared() {}]) {
      expect((await t.run(h, `Bearer ${KEY}`)).outcome).toMatchObject({ code: 'unauthenticated', message: 'Invalid API key' });
    }
    expect((await t.run(routeWith('leads:write'), 'Bearer wb_')).outcome).toMatchObject({ code: 'unauthenticated' });
  });

  test('CE-I6: X-Frappe-User names the person behind a key call (attribution only: the actor and its access are unchanged)', async () => {
    const t = setup(async () => namer);
    const plain = await t.run(routeWith('leads:write'), `Bearer ${KEY}`);
    const named = await t.run(routeWith('leads:write'), `Bearer ${KEY}`, { 'x-frappe-user': '  asha@example.test ' });
    expect(named.outcome).toBe('ok');
    expect(named.rc.actor).toEqual({ ...plain.rc.actor, onBehalfOf: 'asha@example.test' });
    expect(plain.rc.actor).not.toHaveProperty('onBehalfOf');
  });

  test.each([['empty', ' '], ['too long', 'a'.repeat(121)], ['a control character', 'a\u0001b'], ['a line break', 'a\nb'], ['non-ASCII', 'asha\u00e9']])('CE-I6: a malformed X-Frappe-User (%s) is a 400 and nothing is authenticated', async (_n, value) => {
    const t = setup(async () => namer);
    const { outcome, rc } = await t.run(routeWith('leads:write'), `Bearer ${KEY}`, { 'x-frappe-user': value });
    expect(outcome).toMatchObject({ code: 'bad_request' });
    expect(JSON.stringify(outcome)).not.toContain(value.trim() || 'never');
    expect(rc.actor).toBeNull();
  });

  test.each([['x-on-behalf-of'], ['x-frappe-user'], ['x-actor']])('SP-REQ-5: %s names the person behind a key call', async (name) => {
    const t = setup(async () => namer);
    const { outcome, rc } = await t.run(routeWith('leads:write'), `Bearer ${KEY}`, { [name]: ' asha@example.test ' });
    expect(outcome).toBe('ok');
    expect(rc.actor).toMatchObject({ kind: 'system', userId: null, apiKeyId: 'k1', onBehalfOf: 'asha@example.test' });
  });

  test('SP-REQ-5: several names pass when every value is the same and are a 400 when two differ (nothing echoed)', async () => {
    const t = setup(async () => namer);
    const same = await t.run(routeWith('leads:write'), `Bearer ${KEY}`, { 'x-actor': 'asha@example.test', 'x-frappe-user': ' asha@example.test' });
    expect(same.rc.actor).toMatchObject({ onBehalfOf: 'asha@example.test' });
    const clash = await t.run(routeWith('leads:write'), `Bearer ${KEY}`, { 'x-actor': 'asha@example.test', 'x-frappe-user': 'ravi@example.test' });
    expect(clash.outcome).toMatchObject({ code: 'bad_request' });
    expect(JSON.stringify(clash.outcome)).not.toMatch(/asha|ravi/);
    expect(clash.rc.actor).toBeNull();
  });

  test('SP-REQ-5: a header sent twice is a 400, even with the same value', async () => {
    const t = setup(async () => namer);
    const { outcome } = await t.run(routeWith('leads:write'), `Bearer ${KEY}`, { 'x-actor': 'asha@example.test, asha@example.test' }, ['X-Actor', 'asha@example.test', 'x-actor', 'asha@example.test']);
    expect(outcome).toMatchObject({ code: 'bad_request' });
  });

  test.each([['x-actor'], ['x-on-behalf-of']])('SP-REQ-5: a malformed %s is a 400', async (name) => {
    const t = setup(async () => namer);
    expect((await t.run(routeWith('leads:write'), `Bearer ${KEY}`, { [name]: 'a\nb' })).outcome).toMatchObject({ code: 'bad_request' });
  });

  test('SP-REQ-5: a key without actor:on_behalf_of that sends any of the three headers is a 403 (no silent ignore, nothing echoed, no actor set)', async () => {
    for (const name of ['x-on-behalf-of', 'x-frappe-user', 'x-actor']) {
      const t = setup();
      const { outcome, rc } = await t.run(routeWith('leads:write'), `Bearer ${KEY}`, { [name]: 'asha@example.test' });
      expect(outcome).toMatchObject({ code: 'forbidden' });
      expect(JSON.stringify(outcome)).not.toContain('asha');
      expect(rc.actor).toBeNull();
    }
  });

  test('SP-REQ-5: the header is not needed: a key without the scope that sends none is unchanged', async () => {
    expect((await setup().run(routeWith('leads:write'), `Bearer ${KEY}`)).outcome).toBe('ok');
  });

  test('SP-REQ-5: an array value (a header the parser delivers as a list) is a 400 and nothing is echoed', async () => {
    const t = setup(async () => namer);
    const { outcome } = await t.run(routeWith('leads:write'), `Bearer ${KEY}`, { 'x-actor': ['asha@example.test', 'ravi@example.test'] as unknown as string });
    expect(outcome).toMatchObject({ code: 'bad_request' });
    expect(JSON.stringify(outcome)).not.toMatch(/asha|ravi/);
  });

  test('CE-I6: the header is ignored on a user (JWT) request and on a rejected key', async () => {
    const t = setup();
    const jwt = await t.run(function h() {}, 'Bearer eyJhbGciOi.payload.sig', { 'x-frappe-user': 'asha@example.test' });
    expect(jwt.outcome).toBe('ok');
    expect(jwt.rc.actor).toEqual({ kind: 'user', userId: '11111111-1111-1111-1111-111111111111', roles: [], attributes: {} });
    const bad = setup(async () => { throw new PlatformError('unauthenticated', 'Invalid API key'); });
    expect((await bad.run(routeWith('leads:write'), `Bearer ${KEY}`, { 'x-frappe-user': 'a'.repeat(500) })).outcome).toMatchObject({ code: 'unauthenticated' });
  });

  test('@Public() routes stay public and @Internal() routes never accept an API key', async () => {
    const t = setup();
    const pub = function pub() {};
    Public()(pub as never);
    expect((await t.run(pub, undefined)).outcome).toBe('ok');
    const internal = function internal() {};
    Internal()(internal as never);
    expect((await t.run(internal, `Bearer ${KEY}`)).outcome).toMatchObject({ code: 'unauthenticated' });
    expect(t.auth).not.toHaveBeenCalled();
  });

  test('a JWT bearer still takes the JWT path and never reaches the key service', async () => {
    const t = setup();
    const { rc, outcome } = await t.run(routeWith('leads:write'), 'Bearer aaa.bbb.ccc');
    expect(outcome).toBe('ok');
    expect(t.auth).not.toHaveBeenCalled();
    expect(rc.actor?.kind).toBe('user');
    expect(rc.apiKey).toBeUndefined();
  });
});
