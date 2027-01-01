import { ENV, type Env } from '../../src/config/env';
import { AccessTokenVerifier } from '../../src/modules/auth/access-token.verifier';
import { IdentityService } from '../../src/modules/identity/identity.service';
import { initIdentityKey } from '../../src/modules/identity/key-init';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { forgedEs256Token, mintBetterAuthToken, SEED, signInForToken, testKey } from '../support/tokens';

// A3: JwtGuard verifying real Better Auth tokens (sign-in + GET /token) through A2's identity mount, same stack setup as
// identity.int-spec.ts (login role wb_auth, this track's database).
const AUTH_DB_URL = process.env.AUTH_DB_URL ?? 'postgresql://wb_auth:wb_auth_local@127.0.0.1:55322/postgres';
const SMTP_URL = process.env.SMTP_URL;
// the same secret as the test env (.env.test.local) so every app and the sign-in server read one JWKS
const SECRET = process.env.BETTER_AUTH_SECRET ?? 'wb-test-better-auth-secret-0123456789abcdef';
const PLATFORM = process.env.PLATFORM_PUBLIC_URL ?? 'http://127.0.0.1:3003';

describe('[security] JwtGuard with Better Auth tokens (A3)', () => {
  let t: TestApp;
  let baseUrl: string;

  beforeAll(async () => {
    if (!SMTP_URL) throw new Error('SMTP_URL is not set: start the stack with `node scripts/stack.mjs up <name> <base> --with mail` (Mailpit is opt-in)');
    await adminSql('delete from identity.jwks');
    t = await createTestApp({
      env: { BETTER_AUTH_SECRET: SECRET, AUTH_DB_URL, SMTP_URL, MAIL_FROM: 'no-reply@acme.example.com', SMTP_ALLOW_PLAINTEXT: 'true', AUTH_JWT_ISSUER: `${PLATFORM}/v1/auth` },
    });
    // the key is made at provisioning (IDENTITY_KEY_INIT), never by the verifier
    expect(await initIdentityKey(t.app.get(IdentityService).config!)).toEqual({ created: true, keys: 1 });
    // a real listener so signInForToken (plain fetch, spec 9.10) can be used as the scripts will use it
    if (!t.app.getHttpServer().listening) await t.app.listen(0, '127.0.0.1'); // createTestApp already listens with the local storage backend
    baseUrl = (await t.app.getUrl()).replace('[::1]', '127.0.0.1');
  });
  afterAll(async () => {
    await t?.close();
  });

  const get = (token?: string) => {
    const r = t.http.get('/v1/workspaces');
    return token ? r.auth(token, { type: 'bearer' }) : r;
  };

  test('a token from the real sign-in + /token passes JwtGuard on a protected route', async () => {
    const token = await signInForToken('alice@example.com', 'password123', { baseUrl });
    expect(token.split('.')).toHaveLength(3);
    const res = await get(token);
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).toContain(SEED.ws.acme);
  });

  test('no token, a forged ES256 token and a token signed by a different key are 401', async () => {
    expect((await get()).status).toBe(401);
    expect((await get(forgedEs256Token(SEED.users.alice))).status).toBe(401);
    const real = await signInForToken('alice@example.com', 'password123', { baseUrl });
    const kid = (JSON.parse(Buffer.from(real.split('.')[0], 'base64url').toString()) as { kid: string }).kid;
    const stranger = testKey(kid); // the real kid, someone else's key
    expect((await get(mintBetterAuthToken(stranger, {}, { issuer: `${PLATFORM}/v1/auth` }))).status).toBe(401);
    expect((await get(mintBetterAuthToken(testKey('unknown-kid'), {}, { issuer: `${PLATFORM}/v1/auth` }))).status).toBe(401);
  });

  test('a real token with its payload swapped (other sub) fails the signature check', async () => {
    const real = await signInForToken('alice@example.com', 'password123', { baseUrl });
    const [h, p, s] = real.split('.');
    const claims = { ...JSON.parse(Buffer.from(p, 'base64url').toString()), sub: SEED.users.bob };
    const swapped = `${h}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.${s}`;
    expect((await get(swapped)).status).toBe(401);
  });

  test('with no key provisioned the verifier answers 503 not_ready and does not create one', async () => {
    const identity = t.app.get(IdentityService);
    await adminSql('delete from identity.jwks');
    try {
      const v = new AccessTokenVerifier(t.app.get<Env>(ENV), identity);
      const token = mintBetterAuthToken(testKey('none'), {}, { issuer: `${PLATFORM}/v1/auth` });
      await expect(v.verifyAccessToken(token)).rejects.toMatchObject({ code: 'not_ready' });
      expect(await adminSql('select 1 from identity.jwks')).toHaveLength(0);
    } finally {
      await initIdentityKey(identity.config!);
    }
  });

  test('the verifier reads the same key set the identity mount serves', async () => {
    const jwks = await t.http.get('/v1/auth/jwks');
    expect((await t.app.get(IdentityService).getVerificationJwks()).keys.map((k) => k.kid)).toEqual(jwks.body.keys.map((k: { kid: string }) => k.kid));
  });
});
