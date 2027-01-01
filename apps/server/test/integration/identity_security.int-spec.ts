import { IdentityService } from '../../src/modules/identity/identity.service';
import { initIdentityKey } from '../../src/modules/identity/key-init';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { colReq, dropCreatedWorkspaces, grantPermissionRole, makeTable, makeWorkspace, setColumnLevel, setGrant } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';
import { codeAt, enrolmentCode } from '../support/totp';

// SP1-01: the user's own security surface: sessions without tokens, revoke that takes effect on the next request, recovery codes
// that work once, the step-up from aal1 to aal2 and the user's security trail.
const AUTH_DB_URL = process.env.AUTH_DB_URL ?? 'postgresql://wb_auth:wb_auth_local@127.0.0.1:55322/postgres';
const SMTP_URL = process.env.SMTP_URL;
const SECRET = process.env.BETTER_AUTH_SECRET ?? 'wb-test-better-auth-secret-0123456789abcdef';
const PLATFORM = process.env.PLATFORM_PUBLIC_URL ?? 'http://127.0.0.1:3003';
const EMAIL = 'bob@example.com';
const PASSWORD = 'password123';
const BOB = SEED.users.bob;
const REASON = 'Customer asked us to verify the record on a call';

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

describe('[security] user security surface (SP1-01)', () => {
  jest.setTimeout(300_000);
  let t: TestApp;
  let base: string;
  const origin = process.env.BUILDER_URL ?? 'http://127.0.0.1:3001';

  const post = (path: string, body: unknown, cookie = '') =>
    fetch(`${base}/v1/auth${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin, ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
  const cookieOf = (r: Response): string => (r.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ') + ';';
  const tokenOf = async (cookie: string): Promise<string> => ((await (await fetch(`${base}/v1/auth/token`, { headers: { cookie } })).json()) as { token: string }).token;
  const claimsOf = (token: string): Record<string, unknown> => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) as Record<string, unknown>;
  const api = (method: string, path: string, token: string, body?: unknown) =>
    fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', origin }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

  /** A password sign-in: its cookie and a fresh access token. */
  const signIn = async (): Promise<{ cookie: string; token: string }> => {
    await adminSql('delete from identity.rate_limits');
    const r = await post('/sign-in/email', { email: EMAIL, password: PASSWORD });
    expect(r.status).toBe(200);
    const cookie = cookieOf(r);
    return { cookie, token: await tokenOf(cookie) };
  };
  /** Enrol bob; returns the TOTP secret and the recovery codes. */
  const enrol = async (cookie: string): Promise<{ secret: string; backupCodes: string[] }> => {
    const enable = await post('/two-factor/enable', { password: PASSWORD }, cookie);
    expect(enable.status).toBe(200);
    const { totpURI, backupCodes } = (await enable.json()) as { totpURI: string; backupCodes: string[] };
    const secret = b32(new URL(totpURI).searchParams.get('secret')!);
    expect((await post('/two-factor/verify-totp', { code: await enrolmentCode(secret) }, cookie)).status).toBe(200);
    return { secret, backupCodes };
  };
  const challenge = async (): Promise<string> => {
    await adminSql('delete from identity.rate_limits');
    const r = await post('/sign-in/email', { email: EMAIL, password: PASSWORD });
    expect(((await r.json()) as { twoFactorRedirect?: boolean }).twoFactorRedirect).toBe(true);
    return cookieOf(r);
  };
  const cleanup = async () => {
    await adminSql('delete from identity.rate_limits');
    await adminSql('delete from identity.two_factor_used_codes where user_id = $1', [BOB]);
    await adminSql('delete from identity.two_factors where user_id = $1', [BOB]);
    await adminSql('update identity.users set two_factor_enabled = false where id = $1', [BOB]);
    await adminSql('delete from identity.sessions where user_id = $1', [BOB]);
    await adminSql('delete from identity.security_events where user_id = $1', [BOB]);
  };

  beforeAll(async () => {
    if (!SMTP_URL) throw new Error('SMTP_URL (Mailpit SMTP of this stack) is not set; see apps/server/.env.test.local');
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
  afterEach(cleanup);
  afterAll(async () => {
    await cleanup();
    await dropCreatedWorkspaces();
    await t?.close();
  });

  test('the token names its session (sid), and the session list never carries a token', async () => {
    const a = await signIn();
    const b = await signIn();
    const sidA = claimsOf(a.token).sid as string;
    expect(sidA).toMatch(/^[0-9a-f-]{36}$/);
    const r = await api('GET', '/v1/me/sessions', a.token);
    expect(r.status).toBe(200);
    const text = await r.text();
    const list = JSON.parse(text) as { id: string; current: boolean; aal2: boolean }[];
    expect(list).toHaveLength(2);
    expect(list.filter((s) => s.current).map((s) => s.id)).toEqual([sidA]);
    // the session tokens are the cookie values; neither appears anywhere in the answer
    for (const c of [a.cookie, b.cookie]) for (const part of c.split(';').filter(Boolean)) expect(text).not.toContain(decodeURIComponent(part.split('=')[1]).split('.')[0]);
    expect(Object.keys(JSON.parse(text)[0]).sort()).toEqual(['aal2', 'createdAt', 'current', 'expiresAt', 'id', 'ipAddress', 'lastSeenAt', 'userAgent']);
  });

  test('[security] revoking a session ends it at its next request, not when its token expires; the cookie mints no new token', async () => {
    const a = await signIn();
    const b = await signIn();
    expect((await api('GET', '/v1/me/security', b.token)).status).toBe(200);
    const sidB = claimsOf(b.token).sid as string;
    const del = await api('DELETE', `/v1/me/sessions/${sidB}`, a.token);
    expect(del.status).toBe(204);
    const after = await api('GET', '/v1/me/security', b.token);
    expect(after.status).toBe(401);
    expect((await fetch(`${base}/v1/auth/token`, { headers: { cookie: b.cookie } })).status).toBe(401);
    expect((await api('GET', '/v1/me/security', a.token)).status).toBe(200);
  });

  test('[security] revoke-others ends every session but this one; another user\'s session id is a plain 404', async () => {
    const a = await signIn();
    const b = await signIn();
    const c = await signIn();
    const r = await api('POST', '/v1/me/sessions/revoke-others', a.token);
    expect([r.status, await r.json()]).toEqual([200, { revoked: 2 }]);
    expect((await api('GET', '/v1/me/security', b.token)).status).toBe(401);
    expect((await api('GET', '/v1/me/security', c.token)).status).toBe(401);
    expect((await api('GET', '/v1/me/security', a.token)).status).toBe(200);
    const other = (await adminSql<{ id: string }>(`insert into identity.sessions (user_id, token, expires_at) values ($1, 'x-other-token', now() + interval '1 day') returning id`, [SEED.users.carol]))[0].id;
    expect((await api('DELETE', `/v1/me/sessions/${other}`, a.token)).status).toBe(404);
    expect((await api('DELETE', `/v1/me/sessions/not-a-uuid`, a.token)).status).toBe(404);
    expect(await adminSql('select 1 from identity.sessions where id = $1', [other])).toHaveLength(1);
    await adminSql('delete from identity.sessions where id = $1', [other]);
  });

  /** An enrolled user's session that is aal1: a magic link or a reset gives one; here an aal2 session is put back to aal1, as the FF5 spec does. */
  const aal1Session = async (secret: string): Promise<{ cookie: string; token: string }> => {
    const cookie = cookieOf(await post('/two-factor/verify-totp', { code: await codeAt(secret, 0) }, await challenge()));
    await adminSql('update identity.sessions set aal2 = false where id = $1', [claimsOf(await tokenOf(cookie)).sid]);
    const token = await tokenOf(cookie);
    expect(claimsOf(token).aal).toBe('aal1');
    return { cookie, token };
  };

  test('[security] an enrolled user needs a session that passed the second factor to revoke; a sign-in with a code gives one', async () => {
    const a = await signIn();
    const { secret } = await enrol(a.cookie);
    const victim = await adminSql<{ id: string }>(`insert into identity.sessions (user_id, token, expires_at) values ($1, 'x-victim', now() + interval '1 day') returning id`, [BOB]);
    const aal1 = (await aal1Session(secret)).token;
    const denied = await api('DELETE', `/v1/me/sessions/${victim[0].id}`, aal1);
    expect([denied.status, ((await denied.json()) as { code: string }).code]).toEqual([403, 'mfa_required']);
    expect((await api('POST', '/v1/me/sessions/revoke-others', aal1)).status).toBe(403);
    expect(await adminSql('select 1 from identity.sessions where id = $1', [victim[0].id])).toHaveLength(1);
    // the second step of a sign-in is the way to aal2
    const aal2 = await tokenOf(cookieOf(await post('/two-factor/verify-totp', { code: await codeAt(secret, 1) }, await challenge())));
    expect(claimsOf(aal2).aal).toBe('aal2');
    expect((await api('DELETE', `/v1/me/sessions/${victim[0].id}`, aal2)).status).toBe(204);
  });

  test('[security] Better Auth\'s core session routes answer 404 for everyone, enrolled or not: no tokens listed, no revoke around the aal2 rule', async () => {
    const a = await signIn();
    const other = (await adminSql<{ id: string }>(`insert into identity.sessions (user_id, token, expires_at) values ($1, 'x-core-other', now() + interval '1 day') returning id`, [BOB]))[0].id;
    const core = async (cookie: string) => {
      const get = await fetch(`${base}/v1/auth/list-sessions`, { headers: { cookie } });
      const body = (path: string, b: unknown) => post(path, b, cookie);
      return [get.status, (await body('/revoke-session', { token: 'x-core-other' })).status, (await body('/revoke-sessions', {})).status, (await body('/revoke-other-sessions', {})).status];
    };
    expect(await core(a.cookie)).toEqual([404, 404, 404, 404]);
    const { secret } = await enrol(a.cookie);
    const aal1 = await aal1Session(secret);
    expect(await core(aal1.cookie)).toEqual([404, 404, 404, 404]);
    // nothing was revoked by any of them, and no trail entry was written
    expect(await adminSql('select 1 from identity.sessions where id = $1', [other])).toHaveLength(1);
    expect(await adminSql(`select 1 from identity.security_events where user_id = $1 and kind like '%revoked'`, [BOB])).toHaveLength(0);
  });

  test('[security] switching the second factor off ends every other session at once; the one that did it stays, and the trail says so', async () => {
    const a = await signIn();
    const { secret } = await enrol(a.cookie);
    const up = cookieOf(await post('/two-factor/verify-totp', { code: await codeAt(secret, 0) }, await challenge()));
    const other = cookieOf(await post('/two-factor/verify-totp', { code: await codeAt(secret, 1) }, await challenge()));
    const otherToken = await tokenOf(other);
    expect((await api('GET', '/v1/me/security', otherToken)).status).toBe(200); // cached as alive
    const off = await post('/two-factor/disable', { password: PASSWORD }, up);
    expect(off.status).toBe(200);
    const kept = cookieOf(off); // the plugin replaces the calling session with a new one
    // the other session's token stops working at its next request, not after the cache or the token expire
    expect((await api('GET', '/v1/me/security', otherToken)).status).toBe(401);
    expect((await fetch(`${base}/v1/auth/token`, { headers: { cookie: other } })).status).toBe(401);
    expect((await api('GET', '/v1/me/security', await tokenOf(kept))).status).toBe(200);
    expect(await adminSql('select 1 from identity.sessions where user_id = $1', [BOB])).toHaveLength(1);
    const kinds = (await adminSql<{ kind: string }>('select kind from identity.security_events where user_id = $1', [BOB])).map((e) => e.kind);
    expect(kinds).toEqual(expect.arrayContaining(['mfa_disabled', 'other_sessions_revoked']));
  });

  test('a refused disable (aal1 session) ends nothing', async () => {
    const a = await signIn();
    const { secret } = await enrol(a.cookie);
    const aal1 = await aal1Session(secret);
    const other = cookieOf(await post('/two-factor/verify-totp', { code: await codeAt(secret, 1) }, await challenge()));
    expect((await post('/two-factor/disable', { password: PASSWORD }, aal1.cookie)).status).toBe(403);
    expect((await fetch(`${base}/v1/auth/token`, { headers: { cookie: other } })).status).toBe(200);
  });

  test('[security] a recovery code signs in once: the second use is refused, and two at the same moment give exactly one session', async () => {
    const a = await signIn();
    const { backupCodes } = await enrol(a.cookie);
    const first = await post('/two-factor/verify-backup-code', { code: backupCodes[0] }, await challenge());
    expect(first.status).toBe(200);
    expect(claimsOf(await tokenOf(cookieOf(first))).aal).toBe('aal2');
    expect((await post('/two-factor/verify-backup-code', { code: backupCodes[0] }, await challenge())).status).toBe(401);
    const [c1, c2] = [await challenge(), await challenge()];
    const both = await Promise.all([post('/two-factor/verify-backup-code', { code: backupCodes[1] }, c1), post('/two-factor/verify-backup-code', { code: backupCodes[1] }, c2)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 401]);
  });

  test('status counts the recovery codes left (a number, never the codes); events record the enrolment, a failure and a recovery sign-in', async () => {
    const a = await signIn();
    expect(await (await api('GET', '/v1/me/security', a.token)).json()).toMatchObject({ twoFactorEnabled: false, aal: 'aal1', recoveryCodesLeft: 0, sessionCount: 1 });
    const { backupCodes } = await enrol(a.cookie);
    const ch = await challenge();
    expect((await post('/two-factor/verify-totp', { code: '000000' }, ch)).status).toBe(401);
    const used = await post('/two-factor/verify-backup-code', { code: backupCodes[2] }, ch);
    expect(used.status).toBe(200);
    const cookie2 = cookieOf(used);
    const st = await api('GET', '/v1/me/security', await tokenOf(cookie2));
    const stText = await st.text();
    expect(JSON.parse(stText)).toMatchObject({ twoFactorEnabled: true, aal: 'aal2', recoveryCodesLeft: backupCodes.length - 1 });
    for (const code of backupCodes) expect(stText).not.toContain(code);
    const events = (await (await api('GET', '/v1/me/security-events', await tokenOf(cookie2))).json()) as { kind: string }[];
    const kinds = events.map((e) => e.kind);
    expect(kinds).toEqual(expect.arrayContaining(['mfa_enabled', 'mfa_failed', 'recovery_code_used']));
    expect(JSON.stringify(events)).not.toContain(backupCodes[2]);
  });

  test('HYG-F3: a burst of failed second-factor attempts cannot flush older events out of the last-50 view', async () => {
    const a = await signIn();
    await adminSql('delete from identity.security_events where user_id = $1', [BOB]);
    await adminSql(`insert into identity.security_events (user_id, kind, created_at) values ($1, 'recovery_codes_regenerated', now() - interval '2 days')`, [BOB]);
    await adminSql(`insert into identity.security_events (user_id, kind, created_at) select $1, 'mfa_failed', now() - (g || ' seconds')::interval from generate_series(1, 80) g`, [BOB]);
    const events = (await (await api('GET', '/v1/me/security-events', a.token)).json()) as { kind: string }[];
    expect(events.length).toBeLessThanOrEqual(50);
    expect(events.map((e) => e.kind)).toContain('recovery_codes_regenerated');
    expect(events.filter((e) => e.kind === 'mfa_failed').length).toBeLessThanOrEqual(10);
    await adminSql('delete from identity.security_events where user_id = $1', [BOB]);
  });

  test('regenerating recovery codes and revoking sessions are in the trail; disable is too', async () => {
    const a = await signIn();
    const { secret } = await enrol(a.cookie);
    const up = cookieOf(await post('/two-factor/verify-totp', { code: await codeAt(secret, 0) }, await challenge()));
    expect((await post('/two-factor/generate-backup-codes', { password: PASSWORD }, up)).status).toBe(200);
    const aal2 = await tokenOf(up);
    expect((await api('POST', '/v1/me/sessions/revoke-others', aal2)).status).toBe(200);
    const extra = (await adminSql<{ id: string }>(`insert into identity.sessions (user_id, token, expires_at) values ($1, 'x-extra', now() + interval '1 day') returning id`, [BOB]))[0].id;
    expect((await api('DELETE', `/v1/me/sessions/${extra}`, aal2)).status).toBe(204);
    expect((await post('/two-factor/disable', { password: PASSWORD }, up)).status).toBe(200);
    const events = (await adminSql<{ kind: string }>('select kind from identity.security_events where user_id = $1', [BOB])).map((e) => e.kind);
    expect(events).toEqual(expect.arrayContaining(['mfa_enabled', 'recovery_codes_regenerated', 'session_revoked', 'mfa_disabled']));
  });

  describe('unmask interplay (CE-A3 A3.3b): the second factor and aal2', () => {
    let ws: string;
    beforeAll(async () => {
      ws = (await makeWorkspace('alice', { bob: 'member' })).id;
      await grantPermissionRole(ws, 'bob', 'revealer', ['unmask_data']);
    });
    const fresh = async () => {
      const tbl = await makeTable(ws, 'alice', `sp${Date.now()}`, [colReq('text', { key: 'name' }), colReq('text', { key: 'ssn' })]);
      await setGrant(ws, tbl.id, 'member', ['view']);
      const c = await as('alice').post(`/v1/tables/${tbl.id}/rows`).send({ values: { name: 'visible', ssn: 'Q7-ALPHA-90210' } });
      expect(c.status).toBe(201);
      await setColumnLevel(ws, tbl.id, 'ssn', 'member', 'masked');
      return `/v1/tables/${tbl.id}/rows/${c.body.id}/columns/ssn/unmask`;
    };

    test('[security] without a second factor an aal1 session reveals; once enrolled, aal1 is mfa_required until a code steps it up', async () => {
      const path = await fresh();
      const a = await signIn();
      expect((await api('POST', path, a.token, { reason: REASON })).status).toBe(200);
      const { secret } = await enrol(a.cookie);
      const aal1 = (await aal1Session(secret)).token;
      const denied = await api('POST', path, aal1, { reason: REASON });
      expect([denied.status, JSON.stringify(await denied.json())]).toEqual([403, expect.stringContaining('mfa_required')]);
      // the second step of a sign-in gives an aal2 session
      const up = cookieOf(await post('/two-factor/verify-totp', { code: await codeAt(secret, 1) }, await challenge()));
      const ok = await api('POST', path, await tokenOf(up), { reason: REASON });
      expect([ok.status, await ok.json()]).toEqual([200, { value: 'Q7-ALPHA-90210' }]);
    });
  });
});
