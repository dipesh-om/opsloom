import { randomUUID } from 'node:crypto';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { allowUserCreate } from '../../src/modules/identity/auth';
import { IdentityService } from '../../src/modules/identity/identity.service';
import { initIdentityKey } from '../../src/modules/identity/key-init';
import { InviteMailer } from '../../src/modules/workspace/invite-mailer';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { deleteInvites, seedInvite } from '../support/invite-signup';
import { mailpitMessagesTo } from '../support/mailpit';
import { SEED } from '../support/tokens';

// Better Auth against this stack's database as login role wb_auth (migration 0021, password set by seed.sql) and its
// Mailpit. AUTH_DB_URL and SMTP_URL come from apps/server/.env.test.local (Mailpit's SMTP is a container address).
const AUTH_DB_URL = process.env.AUTH_DB_URL ?? 'postgresql://wb_auth:wb_auth_local@127.0.0.1:55322/postgres';
const SMTP_URL = process.env.SMTP_URL;
// the same secret as the test env (.env.test.local) so every app and the sign-in server read one JWKS
const SECRET = process.env.BETTER_AUTH_SECRET ?? 'wb-test-better-auth-secret-0123456789abcdef';
const ORIGIN = process.env.BUILDER_URL ?? 'http://127.0.0.1:3001';
const PLATFORM = process.env.PLATFORM_PUBLIC_URL ?? 'http://127.0.0.1:3003';
const RUN = randomUUID().slice(0, 8);
/** One fake client address per test: the limiter keys on ip + path, and the test peer (loopback) is a trusted proxy. */
let ipSeq = 10;
const ip = (): string => `203.0.113.${++ipSeq}`;

describe('[security] Better Auth on identity.* (A2)', () => {
  let t: TestApp;
  const created: string[] = [];

  beforeAll(async () => {
    if (!SMTP_URL) throw new Error('SMTP_URL is not set: start the stack with `node scripts/stack.mjs up <name> <base> --with mail` (Mailpit is opt-in)');
    await adminSql('delete from identity.jwks');
    await adminSql('delete from identity.rate_limits');
    t = await createTestApp({
      env: { BETTER_AUTH_SECRET: SECRET, AUTH_DB_URL, SMTP_URL, MAIL_FROM: 'no-reply@acme.example.com', SMTP_ALLOW_PLAINTEXT: 'true', AUTH_JWT_ISSUER: `${PLATFORM}/v1/auth` },
    });
  });
  afterAll(async () => {
    if (created.length) {
      await adminSql('delete from identity.users where email = any($1::text[])', [created]);
      await deleteInvites(created);
    }
    await t?.close();
  });

  const signIn = (email: string, password: string, forwarded = ip()) =>
    t.http.post('/v1/auth/sign-in/email').set('Origin', ORIGIN).set('x-forwarded-for', forwarded).send({ email, password });
  const cookieOf = (res: { headers: Record<string, unknown> }): string => ((res.headers['set-cookie'] as string[]) ?? []).find((c) => c.startsWith('wb.session_token=')) ?? '';

  test('seeded user signs in (password123, verified): session cookie wb.session_token, HttpOnly, SameSite=Lax', async () => {
    const res = await signIn('alice@example.com', 'password123');
    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ id: SEED.users.alice, email: 'alice@example.com', emailVerified: true });
    const cookie = cookieOf(res);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    expect(cookie).not.toMatch(/;\s*Secure/i); // http base URL
    const session = await t.http.get('/v1/auth/get-session').set('Cookie', cookie.split(';')[0]);
    expect(session.status).toBe(200);
    expect(session.body.user.id).toBe(SEED.users.alice);
    const [row] = await adminSql<{ n: string }>('select count(*) as n from identity.sessions where user_id = $1', [SEED.users.alice]);
    expect(Number(row.n)).toBeGreaterThan(0);
  });

  test('GET /token is an ES256 JWT (sub UUID, role, aud, iss, 15 min) that verifies against GET /jwks', async () => {
    const cookie = cookieOf(await signIn('alice@example.com', 'password123')).split(';')[0];
    const tok = await t.http.get('/v1/auth/token').set('Cookie', cookie);
    expect(tok.status).toBe(200);
    const jwks = await t.http.get('/v1/auth/jwks');
    expect(jwks.status).toBe(200);
    expect(jwks.headers['cache-control']).toBe('public, max-age=600');
    expect(jwks.body.keys).toHaveLength(1);
    expect(jwks.body.keys[0]).toMatchObject({ kty: 'EC', crv: 'P-256', alg: 'ES256' });
    expect(jwks.body.keys[0]).not.toHaveProperty('d');
    const { payload, protectedHeader } = await jwtVerify(tok.body.token as string, createLocalJWKSet(jwks.body), { issuer: `${PLATFORM}/v1/auth`, audience: 'authenticated', algorithms: ['ES256'] });
    expect(protectedHeader.alg).toBe('ES256');
    expect(payload).toMatchObject({ sub: SEED.users.alice, role: 'authenticated', email: 'alice@example.com', aud: 'authenticated' });
    expect(payload).not.toHaveProperty('is_anonymous');
    expect((payload.exp as number) - (payload.iat as number)).toBe(15 * 60);
    // IdentityService.getVerificationJwks() (A3's source) is the same key set
    expect((await t.app.get(IdentityService).getVerificationJwks()).keys.map((k) => k.kid)).toEqual(jwks.body.keys.map((k: { kid: string }) => k.kid));
  });

  test('GET /token without a session is 401', async () => {
    expect((await t.http.get('/v1/auth/token')).status).toBe(401);
  });

  test('a wrong password is rejected, an unknown user too (same status)', async () => {
    expect((await signIn('alice@example.com', 'not-the-password')).status).toBe(401);
    expect((await signIn(`nobody.${RUN}@example.com`, 'password123')).status).toBe(401);
  });

  test('IDENTITY_KEY_INIT path: a second init creates no second key', async () => {
    const cfg = t.app.get(IdentityService).config!;
    const before = await adminSql<{ n: string }>('select count(*) as n from identity.jwks');
    expect(Number(before[0].n)).toBe(1); // made by the token test (or /jwks) above
    expect(await initIdentityKey(cfg)).toEqual({ created: false, keys: 1 });
    await adminSql('delete from identity.jwks');
    expect(await initIdentityKey(cfg)).toEqual({ created: true, keys: 1 });
    expect(await initIdentityKey(cfg)).toEqual({ created: false, keys: 1 });
  });

  async function mailTo(email: string, subject: RegExp): Promise<string> {
    // other mails to the same address may already be there: wait for one with this subject
    let m: { ID: string; Subject: string } | undefined;
    for (let i = 0; i < 40 && !m; i++) {
      m = (await mailpitMessagesTo(email, { expectAtLeast: 1, timeoutMs: 10_000 })).find((x) => subject.test(x.Subject));
      if (!m) await new Promise((r) => setTimeout(r, 250));
    }
    expect(m).toBeDefined();
    const body = (await (await fetch(`${(process.env.MAILPIT_URL ?? '').replace(/\/+$/, '')}/api/v1/message/${m!.ID}`)).json()) as { Text: string };
    const url = /https?:\/\/\S+/.exec(body.Text)?.[0];
    expect(url).toBeDefined();
    return url!;
  }

  test('magic link: the mail lands in Mailpit, verify signs the existing account in and sets the cookie', async () => {
    const email = `magic.${RUN}@example.com`;
    created.push(email);
    // magic links never create accounts (invite-only sign-up): the account exists first (trusted creation)
    const ctx = await (await t.app.get(IdentityService).auth()).$context;
    await allowUserCreate(() => ctx.internalAdapter.createUser({ email, name: 'Magic', emailVerified: true }, { method: 'admin' }));
    const send = await t.http.post('/v1/auth/sign-in/magic-link').set('Origin', ORIGIN).set('x-forwarded-for', ip()).send({ email, callbackURL: `${ORIGIN}/auth/callback?next=%2Finvite%2Ftok` });
    expect(send.status).toBe(200);
    const url = new URL(await mailTo(email, /sign in/i));
    expect(url.origin).toBe(PLATFORM);
    expect(url.pathname).toBe('/v1/auth/magic-link/verify');
    const verify = await t.http.get(url.pathname + url.search).set('x-forwarded-for', ip()).redirects(0);
    expect(verify.status).toBe(302);
    const loc = new URL(verify.headers.location as string);
    expect(loc.origin + loc.pathname).toBe(`${ORIGIN}/auth/callback`);
    expect(loc.searchParams.get('next')).toBe('/invite/tok');
    expect(cookieOf(verify)).toMatch(/^wb\.session_token=.+HttpOnly/i);
    const [u] = await adminSql<{ email_verified: boolean; id: string }>('select id, email_verified from identity.users where email = $1', [email]);
    expect(u.email_verified).toBe(true);
    // the user got a profile through on_identity_user_created
    expect(await adminSql('select 1 from profiles where id = $1', [u.id])).toHaveLength(1);
    // the link works once
    const again = await t.http.get(url.pathname + url.search).set('x-forwarded-for', ip()).redirects(0);
    expect(cookieOf(again)).toBe('');
  });

  test('InviteMailer (identity enabled) sends the invitation magic link through Better Auth and IdentityMailer', async () => {
    const email = `invitee.${RUN}@example.com`;
    created.push(email);
    expect(await t.app.get(InviteMailer).send(email, `${process.env.OPS_URL ?? 'http://127.0.0.1:3002'}/invite/abc`)).toBe(true);
    const url = new URL(await mailTo(email, /sign in/i));
    expect(url.searchParams.get('callbackURL')).toBe(`${ORIGIN}/auth/callback?next=${encodeURIComponent(`${process.env.OPS_URL ?? 'http://127.0.0.1:3002'}/invite/abc`)}`);
  });

  test('rate limit: 10 per minute per IP and path, the 11th is 429 (stored in identity.rate_limits)', async () => {
    const same = ip();
    for (let i = 0; i < 10; i++) expect((await signIn('bob@example.com', 'wrong-password', same)).status).toBe(401);
    const limited = await signIn('bob@example.com', 'wrong-password', same);
    expect(limited.status).toBe(429);
    expect(limited.headers['x-retry-after']).toBeDefined();
    expect(Number((await adminSql<{ n: string }>('select count(*) as n from identity.rate_limits'))[0].n)).toBeGreaterThan(0);
    // another IP is not affected
    expect((await signIn('bob@example.com', 'wrong-password', ip())).status).toBe(401);
  });

  test('the limit is per client address: a limited address does not limit another (loopback is the trusted proxy here)', async () => {
    const a = ip();
    for (let i = 0; i < 10; i++) await signIn('carol@example.com', 'wrong-password', a);
    expect((await signIn('carol@example.com', 'wrong-password', a)).status).toBe(429);
    expect((await signIn('carol@example.com', 'wrong-password', ip())).status).toBe(401);
  });

  test('token reads are not rate limited: /get-session, /token and /jwks from one address never 429 (M1)', async () => {
    const same = ip();
    const cookie = cookieOf(await signIn('alice@example.com', 'password123')).split(';')[0];
    for (let i = 0; i < 15; i++) {
      expect((await t.http.get('/v1/auth/get-session').set('Cookie', cookie).set('x-forwarded-for', same)).status).toBe(200);
      expect((await t.http.get('/v1/auth/token').set('Cookie', cookie).set('x-forwarded-for', same)).status).toBe(200);
      expect((await t.http.get('/v1/auth/jwks').set('x-forwarded-for', same)).status).toBe(200);
    }
  });

  test('private key is encrypted at rest in identity.jwks (no EC private scalar in the column)', async () => {
    await t.http.get('/v1/auth/jwks');
    const [row] = await adminSql<{ public_key: string; private_key: string }>('select public_key, private_key from identity.jwks limit 1');
    expect(JSON.parse(row.public_key)).toMatchObject({ kty: 'EC', crv: 'P-256' });
    expect(row.private_key).not.toMatch(/"kty"|"crv"|"d"\s*:/);
    expect(() => JSON.parse(row.private_key)).not.toThrow(); // Better Auth's {iv, ciphertext} envelope, not a bare JWK
    expect(JSON.parse(row.private_key)).not.toHaveProperty('d');
  });

  test('password sign-up: minimum 10 characters, then an unverified user cannot sign in until the mail link is used', async () => {
    const email = `signup.${RUN}@example.com`;
    created.push(email);
    const invite = await seedInvite(email); // sign-up is by invitation only
    const post = (password: string) => t.http.post('/v1/auth/sign-up/email').set('Origin', ORIGIN).set('x-forwarded-for', ip()).set('x-invite-token', invite).send({ email, password, name: 'Sign Up' });
    expect((await post('123456789')).status).toBe(400); // 9 chars
    expect((await post('x'.repeat(129))).status).toBe(400);
    expect((await post('1234567890')).status).toBe(200); // 10 chars
    const blocked = await signIn(email, '1234567890');
    expect(blocked.status).toBe(403);
    expect(cookieOf(blocked)).toBe('');
    const url = new URL(await mailTo(email, /verify/i));
    const verify = await t.http.get(url.pathname + url.search).set('x-forwarded-for', ip()).redirects(0);
    expect(verify.status).toBe(302);
    expect((await signIn(email, '1234567890')).status).toBe(200);
  });

  test('password reset: mail link, new password works, old password and old sessions stop working (M3)', async () => {
    const email = `reset.${RUN}@example.com`;
    created.push(email);
    await t.http.post('/v1/auth/sign-up/email').set('Origin', ORIGIN).set('x-forwarded-for', ip()).set('x-invite-token', await seedInvite(email)).send({ email, password: 'old-password-1', name: 'Reset' });
    const vurl = new URL(await mailTo(email, /verify/i));
    await t.http.get(vurl.pathname + vurl.search).set('x-forwarded-for', ip()).redirects(0);
    const oldCookie = cookieOf(await signIn(email, 'old-password-1')).split(';')[0];
    expect((await t.http.get('/v1/auth/get-session').set('Cookie', oldCookie)).body?.user?.email).toBe(email);

    const req = await t.http.post('/v1/auth/request-password-reset').set('Origin', ORIGIN).set('x-forwarded-for', ip()).send({ email, redirectTo: `${ORIGIN}/reset` });
    expect(req.status).toBe(200);
    const link = new URL(await mailTo(email, /reset/i));
    const land = await t.http.get(link.pathname + link.search).set('x-forwarded-for', ip()).redirects(0);
    expect(land.status).toBe(302);
    const token = new URL(land.headers.location as string).searchParams.get('token');
    expect(token).toBeTruthy();
    expect((await t.http.post('/v1/auth/reset-password').set('Origin', ORIGIN).set('x-forwarded-for', ip()).send({ newPassword: 'short', token })).status).toBe(400);
    expect((await t.http.post('/v1/auth/reset-password').set('Origin', ORIGIN).set('x-forwarded-for', ip()).send({ newPassword: 'new-password-22', token })).status).toBe(200);
    expect((await signIn(email, 'old-password-1')).status).toBe(401);
    expect((await signIn(email, 'new-password-22')).status).toBe(200);
    expect((await t.http.get('/v1/auth/get-session').set('Cookie', oldCookie)).body).toBeNull(); // sessions revoked on reset
    // the token is single use
    expect((await t.http.post('/v1/auth/reset-password').set('Origin', ORIGIN).set('x-forwarded-for', ip()).send({ newPassword: 'another-pass-33', token })).status).toBe(400);
  });

  test('origin and callbackURL checks: a foreign Origin is refused, an off-site callbackURL cannot be an open redirect', async () => {
    // Better Auth's CSRF check applies to requests that carry a cookie (a cookie-less sign-in is not a CSRF vector)
    const cookie = cookieOf(await signIn('alice@example.com', 'password123')).split(';')[0];
    const evil = await t.http.post('/v1/auth/sign-out').set('Cookie', cookie).set('Origin', 'https://evil.example').set('x-forwarded-for', ip()).send({});
    expect(evil.status).toBe(403);
    expect((await t.http.get('/v1/auth/get-session').set('Cookie', cookie)).body?.user?.email).toBe('alice@example.com'); // still signed in
    const evil2 = await t.http.post('/v1/auth/sign-in/email').set('Cookie', cookie).set('Origin', 'https://evil.example').set('x-forwarded-for', ip()).send({ email: 'alice@example.com', password: 'password123' });
    expect(evil2.status).toBe(403);
    const open = await t.http
      .post('/v1/auth/sign-in/email')
      .set('Origin', ORIGIN)
      .set('x-forwarded-for', ip())
      .send({ email: 'alice@example.com', password: 'password123', callbackURL: 'https://evil.example/steal' });
    expect(open.status).toBe(403);
    const magic = await t.http.post('/v1/auth/sign-in/magic-link').set('Origin', ORIGIN).set('x-forwarded-for', ip()).send({ email: `redir.${RUN}@example.com`, callbackURL: 'https://evil.example/steal' });
    expect(magic.status).toBe(403);
    const reset = await t.http.post('/v1/auth/request-password-reset').set('Origin', ORIGIN).set('x-forwarded-for', ip()).send({ email: 'alice@example.com', redirectTo: 'https://evil.example/' });
    expect(reset.status).toBe(403);
  });

  test('magic link: token stored hashed and valid for an hour; an unknown address creates no account (invite-only sign-up)', async () => {
    const email = `named.${RUN}@example.com`;
    created.push(email);
    const send = await t.http.post('/v1/auth/sign-in/magic-link').set('Origin', ORIGIN).set('x-forwarded-for', ip()).send({ email, name: 'Chosen By Attacker', callbackURL: `${ORIGIN}/auth/callback` });
    expect(send.status).toBe(200);
    const url = new URL(await mailTo(email, /sign in/i));
    const token = url.searchParams.get('token')!;
    const rows = await adminSql<{ identifier: string; expires_at: Date }>('select identifier, expires_at from identity.verifications where value like $1', [`%${email}%`]);
    expect(rows).toHaveLength(1);
    expect(rows[0].identifier).not.toContain(token);
    const ttl = (new Date(rows[0].expires_at).getTime() - Date.now()) / 1000;
    expect(ttl).toBeGreaterThan(3500);
    expect(ttl).toBeLessThanOrEqual(3600);
    const verify = await t.http.get(url.pathname + url.search).set('x-forwarded-for', ip()).redirects(0);
    expect(cookieOf(verify)).toBe('');
    // the create hook refuses it with the plugin's own code: no pending invitation names this address
    expect(String(verify.headers.location)).toContain('new_user_signup_disabled');
    expect(await adminSql('select 1 from identity.users where email = $1', [email])).toHaveLength(0);
  });

  // An invited address that has no account yet: the invitation mail's magic link creates it, and nothing else does.
  describe('magic link for an invited address with no account', () => {
    const inviteCallback = (token: string): string => `${ORIGIN}/auth/callback?next=${encodeURIComponent(`${ORIGIN}/invite/${token}`)}`;
    /** Sends a magic link to `email` whose callback names `inviteToken`, follows it once, returns the verify response. */
    async function verifyLinkFor(email: string, inviteToken: string) {
      const send = await t.http.post('/v1/auth/sign-in/magic-link').set('Origin', ORIGIN).set('x-forwarded-for', ip()).send({ email, callbackURL: inviteCallback(inviteToken) });
      expect(send.status).toBe(200);
      const url = new URL(await mailTo(email, /sign in/i));
      return t.http.get(url.pathname + url.search).set('x-forwarded-for', ip()).redirects(0);
    }
    const noAccount = async (email: string) => expect(await adminSql('select 1 from identity.users where email = $1', [email])).toHaveLength(0);

    test('a pending invitation for exactly that address: the link creates the verified account and sets the session cookie', async () => {
      const email = `Invitee.${RUN}@Example.com`; // case differs from the stored lower-case address
      created.push(email.toLowerCase());
      const token = await seedInvite(email.toLowerCase());
      const verify = await verifyLinkFor(email, token);
      expect(verify.status).toBe(302);
      expect(cookieOf(verify)).toMatch(/^wb\.session_token=.+HttpOnly/i);
      expect(String(verify.headers.location)).not.toContain('error=');
      const [u] = await adminSql<{ email_verified: boolean; id: string }>('select id, email_verified from identity.users where email = $1', [email.toLowerCase()]);
      expect(u.email_verified).toBe(true);
      expect(await adminSql('select 1 from profiles where id = $1', [u.id])).toHaveLength(1);
      // signing up did not accept the invitation: that is the invitee's own POST /v1/invitations/:token/accept
      const [inv] = await adminSql<{ accepted_at: Date | null }>('select accepted_at from public.workspace_invitations where email = $1', [email.toLowerCase()]);
      expect(inv.accepted_at).toBeNull();
    });

    test('an unknown address with no invitation is refused exactly as before (new_user_signup_disabled, no cookie, no account)', async () => {
      const email = `plain.${RUN}@example.com`;
      created.push(email);
      const verify = await verifyLinkFor(email, 'not-a-real-invite-token');
      expect(cookieOf(verify)).toBe('');
      const loc = new URL(String(verify.headers.location));
      expect(loc.searchParams.get('error')).toBe('new_user_signup_disabled');
      expect(loc.searchParams.has('error_description')).toBe(false);
      await noAccount(email);
    });

    test("someone else's pending invitation token does not let another address in", async () => {
      const victim = `victim.${RUN}@example.com`;
      const attacker = `attacker.${RUN}@example.com`;
      created.push(victim, attacker);
      const token = await seedInvite(victim);
      const verify = await verifyLinkFor(attacker, token);
      expect(cookieOf(verify)).toBe('');
      expect(new URL(String(verify.headers.location)).searchParams.get('error')).toBe('new_user_signup_disabled');
      await noAccount(attacker);
      await noAccount(victim);
    });

    test.each([
      ['expired', "update public.workspace_invitations set expires_at = now() - interval '1 minute' where email = $1"],
      ['revoked', 'update public.workspace_invitations set revoked_at = now() where email = $1'],
      ['already accepted', 'update public.workspace_invitations set accepted_at = now() where email = $1'],
    ])('a %s invitation does not create the account', async (_state, update) => {
      const email = `gone.${_state.replace(' ', '')}.${RUN}@example.com`;
      created.push(email);
      const token = await seedInvite(email);
      await adminSql(update, [email]);
      const verify = await verifyLinkFor(email, token);
      expect(cookieOf(verify)).toBe('');
      expect(new URL(String(verify.headers.location)).searchParams.get('error')).toBe('new_user_signup_disabled');
      await noAccount(email);
    });
  });
});

describe('[security] Better Auth unconfigured', () => {
  test('bootstrap rejects: Better Auth is mandatory', async () => {
    await expect(createTestApp({ env: { BETTER_AUTH_SECRET: undefined, IDENTITY_KEY_INIT: undefined } })).rejects.toThrow(/BETTER_AUTH_SECRET/);
  });
});
