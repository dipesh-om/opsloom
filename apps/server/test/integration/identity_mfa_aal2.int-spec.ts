import { IdentityService } from '../../src/modules/identity/identity.service';
import { initIdentityKey } from '../../src/modules/identity/key-init';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { SEED } from '../support/tokens';
import { codeAt, enrolmentCode } from '../support/totp';

// FF5: the access token carries `aal: 'aal2'` only for a session created by a second-factor verification. Before the fix
// no token ever carried it, so PLATFORM_REQUIRE_AAL2 could not be turned on.
const AUTH_DB_URL = process.env.AUTH_DB_URL ?? 'postgresql://wb_auth:wb_auth_local@127.0.0.1:55322/postgres';
const SMTP_URL = process.env.SMTP_URL;
const SECRET = process.env.BETTER_AUTH_SECRET ?? 'wb-test-better-auth-secret-0123456789abcdef';
const PLATFORM = process.env.PLATFORM_PUBLIC_URL ?? 'http://127.0.0.1:3003';
const EMAIL = 'bob@example.com';
const PASSWORD = 'password123';

const b32 = (s: string): string => {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let val = 0;
  const out: number[] = [];
  for (const c of s.replace(/=+$/, '')) {
    val = (val << 5) | A.indexOf(c);
    bits += 5;
    if (bits >= 8) {
      out.push((val >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out).toString('utf8');
};

describe('[security] MFA: aal2 tokens (FF5)', () => {
  let t: TestApp;
  let base: string;
  const origin = process.env.BUILDER_URL ?? 'http://127.0.0.1:3001';

  const post = (path: string, body: unknown, cookie = '') =>
    fetch(`${base}/v1/auth${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin, ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
  const cookieOf = (r: Response): string => (r.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ') + ';';
  const claims = async (cookie: string): Promise<Record<string, unknown>> => {
    const r = await fetch(`${base}/v1/auth/token`, { headers: { cookie } });
    const { token } = (await r.json()) as { token: string };
    return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) as Record<string, unknown>;
  };
  // the code `offset` 30 s steps from now (the plugin accepts one step of drift each way): lets a test use distinct codes
  /** Password sign-in, enable and confirm with the code one step back; returns the TOTP secret and the backup codes. */
  const enrol = async (): Promise<{ secret: string; backupCodes: string[]; enrolCode: string }> => {
    const plain = cookieOf(await post('/sign-in/email', { email: EMAIL, password: PASSWORD }));
    const enable = await post('/two-factor/enable', { password: PASSWORD }, plain);
    expect(enable.status).toBe(200);
    const { totpURI, backupCodes } = (await enable.json()) as { totpURI: string; backupCodes: string[] };
    const secret = b32(new URL(totpURI).searchParams.get('secret')!);
    const enrolCode = await enrolmentCode(secret);
    expect((await post('/two-factor/verify-totp', { code: enrolCode }, plain)).status).toBe(200);
    return { secret, backupCodes, enrolCode };
  };
  const challenge = async (): Promise<string> => {
    const r = await post('/sign-in/email', { email: EMAIL, password: PASSWORD });
    expect(((await r.json()) as { twoFactorRedirect?: boolean }).twoFactorRedirect).toBe(true);
    return cookieOf(r);
  };
  const cleanup = async () => {
    await adminSql('delete from identity.rate_limits'); // 10/min on the credential routes; each test makes several calls
    await adminSql('delete from identity.two_factor_used_codes where user_id = $1', [SEED.users.bob]);
    await adminSql('delete from identity.two_factors where user_id = $1', [SEED.users.bob]);
    await adminSql('update identity.users set two_factor_enabled = false where id = $1', [SEED.users.bob]);
  };

  beforeAll(async () => {
    if (!SMTP_URL) throw new Error('SMTP_URL is not set: start the stack with `node scripts/stack.mjs up <name> <base> --with mail` (Mailpit is opt-in)');
    await adminSql('delete from identity.jwks');
    await adminSql('delete from identity.rate_limits');
    t = await createTestApp({
      env: { BETTER_AUTH_SECRET: SECRET, AUTH_DB_URL, SMTP_URL, MAIL_FROM: 'no-reply@acme.example.com', SMTP_ALLOW_PLAINTEXT: 'true', AUTH_JWT_ISSUER: `${PLATFORM}/v1/auth` },
    });
    await initIdentityKey(t.app.get(IdentityService).config!);
    if (!t.app.getHttpServer().listening) await t.app.listen(0, '127.0.0.1');
    base = (await t.app.getUrl()).replace('[::1]', '127.0.0.1');
    await cleanup();
  });
  afterAll(async () => {
    await cleanup();
    await t?.close();
  });

  test('a password session is aal1; after enrolling, only a TOTP-verified sign-in is aal2', async () => {
    // password only, no second factor yet
    const plain = await post('/sign-in/email', { email: EMAIL, password: PASSWORD });
    expect(plain.status).toBe(200);
    const plainCookie = cookieOf(plain);
    expect((await claims(plainCookie)).aal).toBe('aal1');

    // enrol: enable returns the TOTP secret, verifying a code switches it on
    const enable = await post('/two-factor/enable', { password: PASSWORD }, plainCookie);
    expect(enable.status).toBe(200);
    const { totpURI, backupCodes } = (await enable.json()) as { totpURI: string; backupCodes: string[] };
    expect(backupCodes.length).toBeGreaterThan(0);
    const secret = b32(new URL(totpURI).searchParams.get('secret')!);
    const code = () => codeAt(secret, 0);
    const verifyEnrol = await post('/two-factor/verify-totp', { code: await enrolmentCode(secret) }, plainCookie);
    expect(verifyEnrol.status).toBe(200);

    // a new password sign-in is now a challenge: no session cookie, no token
    const challenge = await post('/sign-in/email', { email: EMAIL, password: PASSWORD });
    const body = (await challenge.json()) as { twoFactorRedirect?: boolean };
    expect(body.twoFactorRedirect).toBe(true);
    const challengeCookie = cookieOf(challenge);
    expect(challengeCookie).toMatch(/session_token=(;|$)/);
    expect((await fetch(`${base}/v1/auth/token`, { headers: { cookie: challengeCookie } })).status).toBe(401);

    // a wrong code gives no session; the right code gives an aal2 token
    expect((await post('/two-factor/verify-totp', { code: '000000' }, challengeCookie)).status).toBe(401);
    const ok = await post('/two-factor/verify-totp', { code: await code() }, challengeCookie);
    expect(ok.status).toBe(200);
    const aal2Cookie = cookieOf(ok);
    expect((await claims(aal2Cookie)).aal).toBe('aal2');

    // with two-factor on, an aal1 session (a magic link or a password reset gives one) cannot switch it off or mint backup codes;
    // an aal2 session can. The session row is set back to aal1 to stand in for such a session.
    await adminSql('update identity.sessions set aal2 = false where user_id = $1', [SEED.users.bob]);
    expect((await post('/two-factor/disable', { password: PASSWORD }, aal2Cookie)).status).toBe(403);
    expect((await post('/two-factor/generate-backup-codes', { password: PASSWORD }, aal2Cookie)).status).toBe(403);
    await adminSql('update identity.sessions set aal2 = true where user_id = $1', [SEED.users.bob]);
    expect((await post('/two-factor/generate-backup-codes', { password: PASSWORD }, aal2Cookie)).status).toBe(200);
  });

  test('a TOTP code works once: replaying it, even in its own window, is refused (the enrolment code too)', async () => {
    await cleanup();
    const { secret, enrolCode } = await enrol();
    // each code is computed once: a recomputation could straddle a 30 s step and differ
    const [c0, c1] = [await codeAt(secret, 0), await codeAt(secret, 1)];
    const first = await post('/two-factor/verify-totp', { code: c0 }, await challenge());
    expect(first.status).toBe(200);
    // the same code on a fresh challenge: valid for the plugin, refused here
    const replay = await post('/two-factor/verify-totp', { code: c0 }, await challenge());
    expect(replay.status).toBe(401);
    expect(JSON.stringify(await replay.json())).toContain('totp_reused');
    // the code that confirmed the enrolment is spent as well
    expect((await post('/two-factor/verify-totp', { code: enrolCode }, await challenge())).status).toBe(401);
    // a different code of the window still signs in
    expect((await post('/two-factor/verify-totp', { code: c1 }, await challenge())).status).toBe(200);
  });

  test('two submissions of one code at the same moment: exactly one wins', async () => {
    await cleanup();
    const { secret } = await enrol();
    const code = await codeAt(secret, 0);
    const [ca, cb] = [await challenge(), await challenge()];
    const results = await Promise.all([post('/two-factor/verify-totp', { code }, ca), post('/two-factor/verify-totp', { code }, cb)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
  });

  test('the level cannot be raised or lost by the client: aal1 stays aal1, a client aal2 is ignored, refresh and backup codes keep aal2', async () => {
    await cleanup();
    // a client that sends aal2 on a password sign-in (no second factor yet) still gets an aal1 token
    const forged = await post('/sign-in/email', { email: EMAIL, password: PASSWORD, aal2: true });
    expect(forged.status).toBe(200);
    expect((await claims(cookieOf(forged))).aal).toBe('aal1');

    const { secret, backupCodes } = await enrol();
    // an aal1 session that posts a valid code is not upgraded
    const aal1 = cookieOf(await post('/two-factor/verify-totp', { code: await codeAt(secret, 0) }, await challenge()));
    await adminSql('update identity.sessions set aal2 = false where user_id = $1', [SEED.users.bob]);
    expect((await claims(aal1)).aal).toBe('aal1');
    expect((await post('/two-factor/verify-totp', { code: await codeAt(secret, 1) }, aal1)).status).toBe(200);
    expect((await claims(aal1)).aal).toBe('aal1');

    // a backup code is a second factor: its sign-in is aal2, and fetching the token again keeps the level
    const viaBackup = await post('/two-factor/verify-backup-code', { code: backupCodes[0] }, await challenge());
    expect(viaBackup.status).toBe(200);
    const backupCookie = cookieOf(viaBackup);
    expect((await claims(backupCookie)).aal).toBe('aal2');
    expect((await claims(backupCookie)).aal).toBe('aal2');
  });
});
