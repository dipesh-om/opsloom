import { IdentityService } from '../../src/modules/identity/identity.service';
import { initIdentityKey } from '../../src/modules/identity/key-init';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { SEED } from '../support/tokens';
import { codeAt, enrolmentCode } from '../support/totp';

// SP1-01h: a per-USER limit on the SESSION path of verify-totp / verify-backup-code. Better Auth's own lock covers sign-in challenges only;
// with a session cookie (a stolen aal1 session of an enrolled user) these routes were limited per IP alone, so codes could be guessed
// across IPs. Failures there (security_events.session_id set) are counted; sign-in failures (no session) are not.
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

describe('[security] MFA: per-user limit on the session path of code verification (SP1-01h)', () => {
  let t: TestApp;
  let base: string;
  const origin = process.env.BUILDER_URL ?? 'http://127.0.0.1:3001';
  const LIMIT = 10;
  let seq = 0;

  const post = (path: string, body: unknown, cookie = '', ip = '') =>
    fetch(`${base}/v1/auth${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin, ...(cookie ? { cookie } : {}), ...(ip ? { 'x-forwarded-for': ip } : {}) }, body: JSON.stringify(body) });
  const cookieOf = (r: Response): string => (r.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ') + ';';
  const rows = async (userId: string, sessionOnly: boolean): Promise<number> =>
    Number((await adminSql<{ n: string }>(`select count(*) as n from identity.security_events where user_id = $1 and kind = 'mfa_failed'${sessionOnly ? ' and session_id is not null' : ''}`, [userId]))[0]!.n);
  const clearIpLimit = (): Promise<unknown> => adminSql('delete from identity.rate_limits'); // 10/min per IP and path: this spec is about the per-user limit
  /** `n` wrong codes on the session path, each distinct, each from its own IP. */
  const wrongOnSession = async (cookie: string, n: number): Promise<void> => {
    for (let i = 0; i < n; i++) {
      await clearIpLimit();
      expect((await post('/two-factor/verify-totp', { code: String(200001 + seq) }, cookie, `10.9.${Math.floor(seq / 250)}.${(seq++ % 250) + 1}`)).status).toBe(401);
    }
  };
  /** `n` wrong codes at the sign-in step (no session), over fresh challenges. */
  const wrongAtSignIn = async (n: number): Promise<void> => {
    let c = '';
    for (let i = 0; i < n; i++) {
      if (i % 3 === 0) {
        await clearIpLimit();
        const r = await post('/sign-in/email', { email: EMAIL, password: PASSWORD });
        expect(((await r.json()) as { twoFactorRedirect?: boolean }).twoFactorRedirect).toBe(true);
        c = cookieOf(r);
      }
      await clearIpLimit();
      expect((await post('/two-factor/verify-totp', { code: String(300001 + seq++) }, c)).status).toBe(401);
    }
  };
  const cleanup = async () => {
    await clearIpLimit();
    await adminSql('delete from identity.two_factor_used_codes where user_id = $1', [SEED.users.bob]);
    await adminSql('delete from identity.two_factors where user_id = $1', [SEED.users.bob]);
    await adminSql('update identity.users set two_factor_enabled = false where id = $1', [SEED.users.bob]);
    await adminSql('delete from identity.sessions where user_id = $1', [SEED.users.bob]);
    await adminSql('delete from identity.security_events where user_id in ($1, $2)', [SEED.users.bob, SEED.users.carol]);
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

  const enrolled = async (): Promise<{ session: string; secret: string; backupCodes: string[] }> => {
    await cleanup();
    const first = cookieOf(await post('/sign-in/email', { email: EMAIL, password: PASSWORD }));
    const enable = await post('/two-factor/enable', { password: PASSWORD }, first);
    expect(enable.status).toBe(200);
    const { totpURI, backupCodes } = (await enable.json()) as { totpURI: string; backupCodes: string[] };
    const secret = b32(new URL(totpURI).searchParams.get('secret')!);
    const confirm = await post('/two-factor/verify-totp', { code: await enrolmentCode(secret) }, first); // enrolment confirmation
    expect(confirm.status).toBe(200);
    const session = cookieOf(confirm); // confirming replaces the session
    await adminSql('update identity.sessions set aal2 = false where user_id = $1', [SEED.users.bob]); // the thief holds an aal1 session (password-only, magic link, reset)
    await clearIpLimit();
    return { session, secret, backupCodes };
  };

  test(`${LIMIT} wrong codes on a session in 15 minutes lock verify-totp and verify-backup-code for that user, even for right codes; the lock lifts; sign-in failures do not count`, async () => {
    const { session, secret, backupCodes } = await enrolled();

    await wrongOnSession(session, LIMIT);
    expect(await rows(SEED.users.bob, true)).toBe(LIMIT);

    await clearIpLimit();
    const right = await post('/two-factor/verify-totp', { code: await codeAt(secret, 1) }, session, '10.8.0.1');
    expect(right.status).toBe(429);
    expect(JSON.stringify(await right.json())).toContain('ACCOUNT_TEMPORARILY_LOCKED');
    await clearIpLimit();
    const backup = await post('/two-factor/verify-backup-code', { code: backupCodes[0] }, session, '10.8.0.2');
    expect(backup.status).toBe(429);
    expect(JSON.stringify(await backup.json())).toContain('ACCOUNT_TEMPORARILY_LOCKED');
    expect(await rows(SEED.users.bob, true)).toBe(LIMIT); // refused attempts do not extend the lock
    // refused attempts do not burn the code either
    expect(Number((await adminSql<{ n: string }>("select count(*) as n from identity.two_factor_used_codes where user_id = $1 and code_hash = encode(sha256(convert_to('/two-factor/verify-backup-code:' || user_id || ':' || $2, 'UTF8')), 'hex')", [SEED.users.bob, backupCodes[0]]))[0]!.n)).toBe(0);

    // another user is not affected (carol has no second factor: her own session-path verify answers as before, not 429)
    const carol = cookieOf(await post('/sign-in/email', { email: 'carol@example.com', password: PASSWORD }));
    await clearIpLimit();
    expect((await post('/two-factor/verify-totp', { code: '123456' }, carol, '10.8.0.3')).status).not.toBe(429);

    // the sign-in step still works for bob while the session path is locked (the owner is not locked out)
    await clearIpLimit();
    const signIn = await post('/sign-in/email', { email: EMAIL, password: PASSWORD });
    expect(((await signIn.json()) as { twoFactorRedirect?: boolean }).twoFactorRedirect).toBe(true);

    // the window passes
    await adminSql("update identity.security_events set created_at = now() - interval '16 minutes' where user_id = $1 and kind = 'mfa_failed'", [SEED.users.bob]);
    await clearIpLimit();
    expect((await post('/two-factor/verify-totp', { code: await codeAt(secret, 1) }, session, '10.8.0.4')).status).toBe(200);
  });

  test('9 session failures do not lock; failures at the sign-in step are not counted against the session path', async () => {
    const { session, secret } = await enrolled();
    await wrongAtSignIn(4); // below the plugin's own sign-in lock; no session id on these rows
    await wrongOnSession(session, LIMIT - 1);
    await clearIpLimit();
    expect((await post('/two-factor/verify-totp', { code: await codeAt(secret, 1) }, session, '10.8.0.5')).status).toBe(200);
    expect(await rows(SEED.users.bob, false)).toBe(4 + LIMIT - 1);
    // a right code on the session path is not a step-up: no session of bob becomes aal2 (only a sign-in challenge makes one)
    expect(await adminSql('select 1 from identity.sessions where user_id = $1 and aal2', [SEED.users.bob])).toHaveLength(0);
  });
});
