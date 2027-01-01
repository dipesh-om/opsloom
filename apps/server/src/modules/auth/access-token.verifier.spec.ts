import { createHmac } from 'node:crypto';
import type { Env } from '../../config/env';
import type { IdentityService } from '../identity/identity.service';
import { SEED, forgedEs256Token, mintBetterAuthToken, testKey } from '../../../test/support/tokens';
import { AccessTokenVerifier, JWKS_FAILURE_BACKOFF_MS, JWKS_MISS_REFRESH_MS, JWKS_TTL_MS } from './access-token.verifier';

const ISSUER = 'http://platform.test/v1/auth';
const SUB = SEED.users.alice;
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
const nowSec = () => Math.floor(Date.now() / 1000);

describe('[platform] AccessTokenVerifier, Better Auth', () => {
  const key = testKey('k1');
  let clock = 1_000_000_000_000;
  let getJwks: jest.Mock;

  const make = (over: Partial<IdentityService> = {}) => {
    const identity = { enabled: true, config: { issuer: ISSUER }, getVerificationJwks: getJwks, ...over } as unknown as IdentityService;
    const v = new AccessTokenVerifier({} as Env, identity);
    v.now = () => clock;
    return v;
  };
  const mint = (claims: Record<string, unknown> = {}, k = key, opts: { issuer?: string; header?: Record<string, unknown> } = {}) =>
    mintBetterAuthToken(k, claims, { issuer: ISSUER, ...opts });

  beforeEach(() => {
    clock = 1_000_000_000_000;
    getJwks = jest.fn(async () => ({ keys: [key.jwk] }));
  });

  test('a valid token resolves {sub, exp}; no is_anonymous claim is needed', async () => {
    const exp = nowSec() + 900;
    await expect(make().verifyAccessToken(mint({ exp }))).resolves.toEqual({ sub: SUB, exp, aal: 'aal1' });
  });

  test('[security] a token with a sid is checked against its session: a revoked session is 401 at once, a live one resolves with its sid', async () => {
    const SID = '11111111-2222-4333-8444-555555555555';
    const alive = jest.fn(async () => true);
    const exp = nowSec() + 900;
    await expect(make({ sessionAlive: alive } as never).verifyAccessToken(mint({ exp, sid: SID }))).resolves.toEqual({ sub: SUB, exp, aal: 'aal1', sid: SID });
    expect(alive).toHaveBeenCalledWith(SID, SUB);
    const gone = jest.fn(async () => false);
    await expect(make({ sessionAlive: gone } as never).verifyAccessToken(mint({ exp, sid: SID }))).rejects.toMatchObject({ code: 'unauthenticated', message: 'Session ended' });
  });

  test('a token without a sid (minted before sid existed) is not checked against a session, and a malformed sid is ignored', async () => {
    const alive = jest.fn(async () => false);
    const v = make({ sessionAlive: alive } as never);
    await expect(v.verifyAccessToken(mint({}))).resolves.toMatchObject({ sub: SUB });
    await expect(v.verifyAccessToken(mint({ sid: 'not-a-uuid' }))).resolves.toMatchObject({ sub: SUB });
    expect(alive).not.toHaveBeenCalled();
  });

  test('is_anonymous: true is still rejected', async () => {
    await expect(make().verifyAccessToken(mint({ is_anonymous: true }))).rejects.toMatchObject({ code: 'unauthenticated' });
  });

  test('wrong iss, wrong aud, bad sub, tampered signature, other key → 401 unauthenticated', async () => {
    const v = make();
    const good = mint();
    const [h, p, s] = good.split('.');
    const tamperedPayload = `${h}.${b64({ ...JSON.parse(Buffer.from(p, 'base64url').toString()), sub: SEED.users.bob })}.${s}`;
    // flip one bit of a middle byte of the decoded signature (the trailing base64url chars carry spare bits, so editing
    // them can leave the decoded signature unchanged and the token valid)
    const sig = Buffer.from(s, 'base64url');
    sig[10] ^= 1;
    expect(sig.equals(Buffer.from(s, 'base64url'))).toBe(false);
    const flipped = `${h}.${p}.${sig.toString('base64url')}`;
    expect(flipped).not.toBe(good);
    for (const token of [
      mint({}, key, { issuer: 'http://evil.test/v1/auth' }),
      mint({ aud: 'anon' }),
      mint({ aud: undefined }),
      mint({ sub: 'service_role' }),
      mint({ sub: undefined }),
      tamperedPayload,
      flipped,
      mint({}, testKey('k1')), // same kid, a different key
      forgedEs256Token(SUB),
    ]) {
      await expect(v.verifyAccessToken(token)).rejects.toMatchObject({ code: 'unauthenticated' });
    }
  });

  test('expired → "Session expired"', async () => {
    await expect(make().verifyAccessToken(mint({ exp: nowSec() - 60 }))).rejects.toMatchObject({ code: 'unauthenticated', message: 'Session expired' });
  });

  test('wrong alg: HS256 (with the public key as secret), none, RS256 → 401', async () => {
    const v = make();
    const claims = { iss: ISSUER, aud: 'authenticated', sub: SUB, exp: nowSec() + 600 };
    const input = (alg: string) => `${b64({ alg, typ: 'JWT', kid: 'k1' })}.${b64(claims)}`;
    const hs = `${input('HS256')}.${createHmac('sha256', JSON.stringify(key.jwk)).update(input('HS256')).digest('base64url')}`;
    for (const token of [hs, `${input('none')}.`, `${input('RS256')}.${Buffer.from('x'.repeat(256)).toString('base64url')}`]) {
      await expect(v.verifyAccessToken(token)).rejects.toMatchObject({ code: 'unauthenticated' });
    }
  });

  test('a GoTrue-issued token (other issuer) is not accepted while identity is on', async () => {
    await expect(make().verifyAccessToken(mint({}, key, { issuer: 'http://127.0.0.1:55321/auth/v1' }))).rejects.toMatchObject({ code: 'unauthenticated' });
  });

  test('the key set is cached for 10 minutes, then re-read', async () => {
    const v = make();
    await v.verifyAccessToken(mint());
    await v.verifyAccessToken(mint());
    expect(getJwks).toHaveBeenCalledTimes(1);
    clock += JWKS_TTL_MS + 1;
    await v.verifyAccessToken(mint());
    expect(getJwks).toHaveBeenCalledTimes(2);
  });

  test('unknown kid: one refresh (then 401); inside the next minute the answer is 503 not_ready with no further read', async () => {
    const v = make();
    const stranger = testKey('rotated');
    await v.verifyAccessToken(mint());
    expect(getJwks).toHaveBeenCalledTimes(1);
    clock += 5_000;
    await expect(v.verifyAccessToken(mint({}, stranger))).rejects.toMatchObject({ code: 'unauthenticated' });
    expect(getJwks).toHaveBeenCalledTimes(2); // refreshed once for the miss
    await expect(v.verifyAccessToken(mint({}, stranger))).rejects.toMatchObject({ code: 'not_ready' });
    expect(getJwks).toHaveBeenCalledTimes(2); // rate limited
    clock += JWKS_MISS_REFRESH_MS;
    await expect(v.verifyAccessToken(mint({}, stranger))).rejects.toMatchObject({ code: 'unauthenticated' });
    expect(getJwks).toHaveBeenCalledTimes(3);
  });

  test('an attacker burns the miss budget; a legit rotated-in key then gets 503, and verifies once the window passes', async () => {
    const v = make();
    await v.verifyAccessToken(mint());
    clock += 1_000;
    await expect(v.verifyAccessToken(mint({}, testKey('attacker')))).rejects.toMatchObject({ code: 'unauthenticated' });
    const fresh = testKey('k2');
    getJwks.mockResolvedValue({ keys: [key.jwk, fresh.jwk] });
    const calls = getJwks.mock.calls.length;
    await expect(v.verifyAccessToken(mint({}, fresh))).rejects.toMatchObject({ code: 'not_ready' });
    expect(getJwks).toHaveBeenCalledTimes(calls);
    clock += JWKS_MISS_REFRESH_MS;
    await expect(v.verifyAccessToken(mint({}, fresh))).resolves.toMatchObject({ sub: SUB });
  });

  test('a burst of unknown-kid tokens shares one load', async () => {
    const v = make();
    await v.verifyAccessToken(mint());
    clock += JWKS_MISS_REFRESH_MS;
    await Promise.allSettled([1, 2, 3, 4].map((i) => v.verifyAccessToken(mint({}, testKey(`x${i}`)))));
    expect(getJwks).toHaveBeenCalledTimes(2);
  });

  test('a rotated-in key is picked up by the miss refresh', async () => {
    const v = make();
    await v.verifyAccessToken(mint());
    const fresh = testKey('k2');
    getJwks.mockResolvedValue({ keys: [key.jwk, fresh.jwk] });
    clock += JWKS_MISS_REFRESH_MS;
    await expect(v.verifyAccessToken(mint({}, fresh))).resolves.toMatchObject({ sub: SUB });
  });

  test('a removed key stops verifying once the cache expires', async () => {
    const v = make();
    const k2 = testKey('k2');
    getJwks.mockResolvedValue({ keys: [key.jwk, k2.jwk] });
    await v.verifyAccessToken(mint({}, k2));
    getJwks.mockResolvedValue({ keys: [key.jwk] });
    await expect(v.verifyAccessToken(mint({}, k2))).resolves.toBeDefined(); // still cached
    clock += JWKS_TTL_MS + 1;
    await expect(v.verifyAccessToken(mint({}, k2))).rejects.toMatchObject({ code: 'unauthenticated' });
  });

  test('a failed read backs off: DB downtime is not a read per request (expired TTL and unknown kids)', async () => {
    const v = make();
    await v.verifyAccessToken(mint());
    clock += JWKS_TTL_MS + 1;
    getJwks.mockRejectedValue(new Error('down'));
    const before = getJwks.mock.calls.length;
    for (let i = 0; i < 5; i++) await expect(v.verifyAccessToken(mint())).rejects.toMatchObject({ code: 'not_ready' });
    expect(getJwks).toHaveBeenCalledTimes(before + 1);
    clock += JWKS_FAILURE_BACKOFF_MS;
    getJwks.mockResolvedValue({ keys: [key.jwk] });
    await expect(v.verifyAccessToken(mint())).resolves.toMatchObject({ sub: SUB });
  });

  test('exp is required: a token without exp is rejected; a future nbf is rejected', async () => {
    const v = make();
    await expect(v.verifyAccessToken(mint({ exp: undefined }))).rejects.toMatchObject({ code: 'unauthenticated' });
    await expect(v.verifyAccessToken(mint({ nbf: nowSec() + 3600 }))).rejects.toMatchObject({ code: 'unauthenticated' });
  });

  test('a JWK whose alg or crv does not match is never used', async () => {
    for (const bad of [{ ...key.jwk, alg: 'ES384' }, { ...key.jwk, crv: 'P-384' }]) {
      getJwks.mockResolvedValue({ keys: [bad] });
      await expect(make().verifyAccessToken(mint())).rejects.toMatchObject({ code: expect.stringMatching(/unauthenticated|not_ready/) });
    }
  });

  test('identity absent or disabled: construction fails (no GoTrue fallback)', () => {
    expect(() => new AccessTokenVerifier({} as Env)).toThrow(/BETTER_AUTH_SECRET/);
    expect(() => new AccessTokenVerifier({} as Env, { enabled: false } as unknown as IdentityService)).toThrow(/BETTER_AUTH_SECRET/);
  });

  test('key set failure (throws, or no keys) → 503 not_ready, never 401', async () => {
    getJwks.mockRejectedValue(new Error('connection refused'));
    await expect(make().verifyAccessToken(mint())).rejects.toMatchObject({ code: 'not_ready' });
    getJwks.mockResolvedValue({ keys: [] });
    await expect(make().verifyAccessToken(mint())).rejects.toMatchObject({ code: 'not_ready' });
  });

  test('a key set failure heals: the next call after the DB is back succeeds', async () => {
    const v = make();
    getJwks.mockRejectedValueOnce(new Error('down'));
    await expect(v.verifyAccessToken(mint())).rejects.toMatchObject({ code: 'not_ready' });
    clock += JWKS_FAILURE_BACKOFF_MS;
    await expect(v.verifyAccessToken(mint())).resolves.toMatchObject({ sub: SUB });
  });

  test('concurrent first calls share one key set read', async () => {
    const v = make();
    await Promise.all([v.verifyAccessToken(mint()), v.verifyAccessToken(mint()), v.verifyAccessToken(mint())]);
    expect(getJwks).toHaveBeenCalledTimes(1);
  });
});
