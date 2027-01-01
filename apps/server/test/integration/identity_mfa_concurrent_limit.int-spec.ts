import { IdentityService } from '../../src/modules/identity/identity.service';
import { initIdentityKey } from '../../src/modules/identity/key-init';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { SEED } from '../support/tokens';
import { codeAt, enrolmentCode } from '../support/totp';

// SP1-01i: the 10-failure locks of verify-totp / verify-backup-code hold under CONCURRENT attempts. Both locks read a count, check a code, then write the
// failure afterwards (the plugin's counter at sign-in, our security_events count on the session path), so N requests in flight at the same moment all
// read the same count and every one of them is checked: the budget of 10 became 'ten per batch'. The attempts of one user are now serialised.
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

describe('[security] MFA: the 10-failure locks hold under concurrent attempts (SP1-01i)', () => {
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

  const BURST = 30;
  /** `BURST` wrong codes fired at the same moment, each from its own IP (the per-IP limit is not what is tested). */
  const burst = async (cookie: string, n = BURST): Promise<{ statuses: number[]; busy: number }> => {
    await clearIpLimit();
    const res = await Promise.all(Array.from({ length: n }, (_, i) => post('/two-factor/verify-totp', { code: String(500001 + i) }, cookie, `10.7.0.${i + 1}`)));
    const bodies = await Promise.all(res.map((r) => r.text()));
    return { statuses: res.map((r) => r.status), busy: bodies.filter((b) => b.includes('MFA_VERIFY_BUSY')).length };
  };

  test('session path: a burst of concurrent wrong codes is checked at most 10 times; the rest are refused as locked', async () => {
    const { session, secret } = await enrolled();
    const { statuses } = await burst(session);
    expect(statuses.every((s) => s === 401 || s === 429)).toBe(true);
    // On a loaded box a waiter's 3 s queue (VERIFY_QUEUE_MS) can run out and answer MFA_VERIFY_BUSY (a 429): that is the product refusing, not a bug, so the
    // count of those is not asserted. What must hold: never MORE than the budget was checked (the race this spec is about) ...
    const checked = statuses.filter((s) => s === 401).length;
    expect(checked).toBeLessThanOrEqual(LIMIT);
    expect(await rows(SEED.users.bob, true)).toBe(checked);
    // ... and the lock is not leaked: serial attempts take the budget up to exactly LIMIT (each one is checked, 401, never busy), and then it holds
    await wrongOnSession(session, LIMIT - checked);
    expect(await rows(SEED.users.bob, true)).toBe(LIMIT);
    await clearIpLimit();
    expect((await post('/two-factor/verify-totp', { code: await codeAt(secret, 1) }, session, '10.8.1.1')).status).toBe(429); // and the lock holds
  });

  test('sign-in step: wrong codes fired at the same moment over many challenges are checked at most 10 times; a right code is then refused', async () => {
    const { secret } = await enrolled();
    const challenges: string[] = [];
    for (let i = 0; i < BURST; i++) {
      await clearIpLimit();
      const r = await post('/sign-in/email', { email: EMAIL, password: PASSWORD });
      expect(((await r.json()) as { twoFactorRedirect?: boolean }).twoFactorRedirect).toBe(true);
      challenges.push(cookieOf(r));
    }
    await clearIpLimit();
    const statuses = (await Promise.all(challenges.map((c, i) => post('/two-factor/verify-totp', { code: String(600001 + i) }, c, `10.7.1.${i + 1}`)))).map((r) => r.status);
    expect(statuses.every((s) => s === 401 || s === 429)).toBe(true);
    // as on the session path: a slow box may answer MFA_VERIFY_BUSY (429) to waiters, so only 'never more than the budget' is fixed here, and the lock is
    // shown not to be leaked by serial attempts taking the budget to exactly LIMIT
    const checked = statuses.filter((s) => s === 401).length;
    expect(checked).toBeLessThanOrEqual(LIMIT);
    const failures = async (): Promise<number> => Number((await adminSql<{ n: number }>('select failed_verification_count as n from identity.two_factors where user_id = $1', [SEED.users.bob]))[0]!.n);
    expect(await failures()).toBe(checked);
    await wrongAtSignIn(LIMIT - checked);
    expect(await failures()).toBe(LIMIT);
    expect(await rows(SEED.users.bob, false)).toBe(LIMIT);
    await clearIpLimit();
    expect((await post('/two-factor/verify-totp', { code: await codeAt(secret, 1) }, challenges[0]!, '10.8.1.2')).status).toBe(429); // the right code is refused while locked
  });

  test('below the budget nothing is refused as busy and the lock is released: 8 simultaneous wrong codes are all checked, then a right code passes', async () => {
    const { session, secret } = await enrolled();
    const { statuses, busy } = await burst(session, 8);
    expect(statuses).toEqual(Array(8).fill(401));
    expect(busy).toBe(0);
    expect(await rows(SEED.users.bob, true)).toBe(8);
    await clearIpLimit();
    const t0 = Date.now();
    expect((await post('/two-factor/verify-totp', { code: await codeAt(secret, 1) }, session, '10.8.2.1')).status).toBe(200);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  test('more users than the auth pool (12 > 10) verifying at the same moment: none waits on another, none is refused busy, none gets a server error', async () => {
    const names = ['alice', 'bob', 'carol', 'dave', 'erin', 'frank', 'gita', 'hari', 'isha', 'jaya', 'kiran', 'leela'];
    await cleanup();
    const sessions: string[] = [];
    for (const n of names) {
      await clearIpLimit();
      const r = await post('/sign-in/email', { email: `${n}@example.com`, password: PASSWORD }, '', `10.6.0.${sessions.length + 1}`);
      expect(r.status).toBe(200);
      sessions.push(cookieOf(r));
    }
    await clearIpLimit();
    const t0 = Date.now();
    const res = await Promise.all(sessions.map((c, i) => post('/two-factor/verify-totp', { code: String(700001 + i) }, c, `10.6.1.${i + 1}`)));
    const bodies = await Promise.all(res.map((r) => r.text()));
    expect(res.filter((r) => r.status >= 500)).toHaveLength(0);
    expect(bodies.filter((b) => b.includes('MFA_VERIFY_BUSY'))).toHaveLength(0);
    expect(Date.now() - t0).toBeLessThan(2000);
    await adminSql('delete from identity.sessions where user_id <> $1', [SEED.users.alice]); // leave the other specs' users as they were
    await adminSql('delete from identity.security_events where kind = $1', ['mfa_failed']);
  });
});
