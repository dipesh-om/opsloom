import { IdentityService } from '../../src/modules/identity/identity.service';
import { initIdentityKey } from '../../src/modules/identity/key-init';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { SEED } from '../support/tokens';
import { codeAt, enrolmentCode } from '../support/totp';

// SP1-01g: pins the per-USER lockout on second-factor code checks (Better Auth two-factor `accountLockout`: 10 consecutive failures,
// 15 minutes, across sign-in challenges and factors; NOT the session path, see the PR). The per-IP limit and the challenge's own cap alone would let an attacker who knows the
// password rotate IPs and challenges to brute-force a 6-digit code; this guards against an upgrade or config change dropping the lock.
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

describe('[security] MFA: per-user limit on code verification (SP1-01g, pins the plugin lockout)', () => {
  let t: TestApp;
  let base: string;
  const origin = process.env.BUILDER_URL ?? 'http://127.0.0.1:3001';
  const LIMIT = 10;

  const post = (path: string, body: unknown, cookie = '') =>
    fetch(`${base}/v1/auth${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin, ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
  const cookieOf = (r: Response): string => (r.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ') + ';';
  const failedCount = async (userId: string): Promise<number> =>
    Number((await adminSql<{ n: string }>("select count(*) as n from identity.security_events where user_id = $1 and kind = 'mfa_failed'", [userId]))[0]!.n);
  const challenge = async (): Promise<string> => {
    await adminSql('delete from identity.rate_limits'); // 10/min per IP and path: this spec is about the per-user limit
    const r = await post('/sign-in/email', { email: EMAIL, password: PASSWORD });
    expect(((await r.json()) as { twoFactorRedirect?: boolean }).twoFactorRedirect).toBe(true);
    return cookieOf(r);
  };
  /** `n` wrong codes, each distinct (a repeated wrong code is refused as reused, which is a different path), spread over fresh challenges. */
  let wrongSeq = 0;
  const wrongCodes = async (n: number): Promise<void> => {
    let cookie = await challenge();
    for (let i = 0; i < n; i++) {
      if (i > 0 && i % 3 === 0) cookie = await challenge(); // a challenge dies after a few wrong tries
      await adminSql('delete from identity.rate_limits');
      expect((await post('/two-factor/verify-totp', { code: String(100001 + wrongSeq++) }, cookie)).status).toBe(401);
    }
  };
  const cleanup = async () => {
    await adminSql('delete from identity.rate_limits');
    await adminSql('delete from identity.two_factor_used_codes where user_id = $1', [SEED.users.bob]);
    await adminSql('delete from identity.two_factors where user_id = $1', [SEED.users.bob]);
    await adminSql('update identity.users set two_factor_enabled = false where id = $1', [SEED.users.bob]);
    await adminSql('delete from identity.sessions where user_id = $1', [SEED.users.bob]);
    await adminSql("delete from identity.security_events where user_id in ($1, $2)", [SEED.users.bob, SEED.users.carol]);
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

  test(`after ${LIMIT} wrong codes in the window the user is locked out of code checks: even the right code, a recovery code, and a new challenge; it lifts`, async () => {
    await cleanup();
    const plain = cookieOf(await post('/sign-in/email', { email: EMAIL, password: PASSWORD }));
    const enable = await post('/two-factor/enable', { password: PASSWORD }, plain);
    expect(enable.status).toBe(200);
    const { totpURI, backupCodes } = (await enable.json()) as { totpURI: string; backupCodes: string[] };
    const secret = b32(new URL(totpURI).searchParams.get('secret')!);
    expect((await post('/two-factor/verify-totp', { code: await enrolmentCode(secret) }, plain)).status).toBe(200);
    expect(await failedCount(SEED.users.bob)).toBe(0);

    await wrongCodes(LIMIT - 1);
    // one short of the limit: a right code still signs in (and resets the count), so the limit is exactly LIMIT, not lower
    await adminSql('delete from identity.rate_limits');
    // the challenge first, then the code: under load the challenge can take long enough for a code taken before it to leave the accepted steps
    const fresh = await challenge();
    await adminSql('delete from identity.rate_limits');
    expect((await post('/two-factor/verify-totp', { code: await codeAt(secret, 1) }, fresh)).status).toBe(200);
    const [{ t: beforeLock }] = await adminSql<{ t: string }>('select now()::text as t'); // DB time before the failures that lock: the pin below does not move with the run's length
    await wrongCodes(LIMIT);
    expect(await failedCount(SEED.users.bob)).toBe(2 * LIMIT - 1);

    // locked: a new challenge (password step still works) cannot be completed, with the right code or a recovery code
    const locked = await challenge();
    await adminSql('delete from identity.rate_limits');
    const right = await post('/two-factor/verify-totp', { code: await codeAt(secret, 0) }, locked);
    const rightBody = JSON.stringify(await right.json());
    expect(right.status).toBe(429);
    expect(rightBody).toContain('ACCOUNT_TEMPORARILY_LOCKED');
    expect(cookieOf(right)).not.toMatch(/session_token=[^;]/);
    await adminSql('delete from identity.rate_limits');
    const backup = await post('/two-factor/verify-backup-code', { code: backupCodes[0] }, locked);
    expect(backup.status).toBe(429);
    expect(JSON.stringify(await backup.json())).toContain('ACCOUNT_TEMPORARILY_LOCKED');

    // the lock ends: an unspent recovery code signs in (the TOTP steps in reach are recorded as used)
    const [lock] = await adminSql<{ locked: boolean }>('select locked_until > $2::timestamptz + interval \'10 minutes\' as locked from identity.two_factors where user_id = $1', [SEED.users.bob, beforeLock]);
    expect(lock!.locked).toBe(true); // the lock lasts the plugin's ~15 minutes from the failure: more than 10 from before them, however long the run took
    await adminSql("update identity.two_factors set locked_until = now() - interval '1 second' where user_id = $1", [SEED.users.bob]);
    await adminSql('delete from identity.rate_limits');
    const ok = await post('/two-factor/verify-backup-code', { code: backupCodes[1] }, await challenge());
    expect(ok.status).toBe(200);
  });
});
