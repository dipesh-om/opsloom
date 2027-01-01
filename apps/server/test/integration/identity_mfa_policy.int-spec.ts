import { IdentityService } from '../../src/modules/identity/identity.service';
import { initIdentityKey } from '../../src/modules/identity/key-init';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeTable, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { SEED } from '../support/tokens';
import { codeAt, enrolmentCode } from '../support/totp';

// SP1-01c: the workspace second-factor policy (`settings.mfaRequiredRoles`): covered members act only on an aal2 session.
const AUTH_DB_URL = process.env.AUTH_DB_URL ?? 'postgresql://wb_auth:wb_auth_local@127.0.0.1:55322/postgres';
const SMTP_URL = process.env.SMTP_URL;
const SECRET = process.env.BETTER_AUTH_SECRET ?? 'wb-test-better-auth-secret-0123456789abcdef';
const PLATFORM = process.env.PLATFORM_PUBLIC_URL ?? 'http://127.0.0.1:3003';
const EMAIL = 'bob@example.com';
const PASSWORD = 'password123';
const BOB = SEED.users.bob;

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


describe('[security] workspace second-factor policy (SP1-01c)', () => {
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

  /** An enrolled user's session that is aal1: a magic link or a reset gives one; here an aal2 session is put back to aal1, as the FF5 spec does. */
  const aal1Session = async (secret: string): Promise<{ cookie: string; token: string }> => {
    const cookie = cookieOf(await post('/two-factor/verify-totp', { code: await codeAt(secret, 0) }, await challenge()));
    await adminSql('update identity.sessions set aal2 = false where id = $1', [claimsOf(await tokenOf(cookie)).sid]);
    const token = await tokenOf(cookie);
    expect(claimsOf(token).aal).toBe('aal1');
    return { cookie, token };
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
  afterEach(cleanup);
  afterAll(async () => {
    await cleanup();
    await dropCreatedWorkspaces();
    await t?.close();
  });


  const policy = (ws: string, roles: string[]) => adminSql(`update public.workspaces set settings = settings || jsonb_build_object('mfaRequiredRoles', $2::jsonb) where id = $1`, [ws, JSON.stringify(roles)]);
  const get = (token: string, path: string) => api('GET', path, token);
  const code = async (r: Response) => ((await r.json()) as { code?: string; details?: { reason?: string } });
  let ws: string;
  // a policy left on an earlier test's workspace would cover bob there
  afterEach(() => adminSql(`update public.workspaces set settings = settings - 'mfaRequiredRoles' where settings ? 'mfaRequiredRoles'`));
  beforeEach(async () => {
    ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member', dave: 'admin' })).id;
  });

  test('[security] a covered member without a second factor is held at enrol; enrolled at aal1 is held at verify; aal2 is let in', async () => {
    await policy(ws, ['member']);
    const a = await signIn();
    const denied = await get(a.token, `/v1/workspaces/${ws}/members`);
    expect([denied.status, await code(denied)]).toEqual([403, expect.objectContaining({ code: 'mfa_required', details: expect.objectContaining({ reason: 'enrol' }) })]);
    const { secret } = await enrol(a.cookie);
    const aal1 = await aal1Session(secret);
    const verify = await get(aal1.token, `/v1/workspaces/${ws}/members`);
    expect([verify.status, (await code(verify)).details?.reason]).toEqual([403, 'verify']);
    const up = cookieOf(await post('/two-factor/verify-totp', { code: await codeAt(secret, 1) }, await challenge()));
    expect((await get(await tokenOf(up), `/v1/workspaces/${ws}/members`)).status).toBe(200);
  });

  test('[security] only listed roles are held: other roles, other workspaces and an empty policy are untouched', async () => {
    const a = await signIn();
    await policy(ws, ['admin']);
    expect((await get(a.token, `/v1/workspaces/${ws}/members`)).status).toBe(200); // bob is a member, the policy lists admin
    expect((await as('dave').get(`/v1/workspaces/${ws}/members`)).status).toBe(403); // dave (admin, no second factor, aal1 test token) is held
    expect((await as('alice').get(`/v1/workspaces/${ws}/members`)).status).toBe(200); // the owner is not listed
    await policy(ws, ['member']);
    const other = (await makeWorkspace('alice', { bob: 'member' })).id;
    expect((await get(a.token, `/v1/workspaces/${other}/members`)).status).toBe(200); // another workspace has no policy
    await policy(ws, []);
    expect((await get(a.token, `/v1/workspaces/${ws}/members`)).status).toBe(200);
  });

  test('[security] a member holding any listed role is covered, including a custom role key', async () => {
    await adminSql(`insert into public.workspace_roles (workspace_id, key, name, permissions) values ($1, 'auditor', 'auditor', '{}')`, [ws]);
    await adminSql(`update public.workspace_members set role_keys = '{auditor}' where workspace_id = $1 and user_id = $2`, [ws, BOB]);
    await policy(ws, ['auditor']);
    const a = await signIn();
    expect((await get(a.token, `/v1/workspaces/${ws}/members`)).status).toBe(403);
    expect((await get(a.token, `/v1/workspaces/${ws}/me`)).status).toBe(200);
  });

  test('[security] the sign-in surfaces stay reachable under the policy: /me, the workspace list, the security routes', async () => {
    await policy(ws, ['member']);
    const a = await signIn();
    const me = await get(a.token, `/v1/workspaces/${ws}/me`);
    expect(me.status).toBe(200);
    expect((await get(a.token, '/v1/workspaces')).status).toBe(200);
    expect((await get(a.token, '/v1/me/security')).status).toBe(200);
    expect((await get(a.token, `/v1/workspaces/${ws}/roles`)).status).toBe(403);
  });

  test('[security] the policy also holds on an entity route (@TenantFrom) and on POST /v1/integrations/execute', async () => {
    const tbl = await makeTable(ws, 'alice', `mp${Date.now()}`, []);
    const a = await signIn();
    expect((await get(a.token, `/v1/tables/${tbl.id}`)).status).not.toBe(403);
    await adminSql(`update public.workspace_members set role_keys = '{}' where workspace_id = $1`, [ws]);
    const exec = () => api('POST', '/v1/integrations/execute', a.token, { workspace_id: ws, operation: 'nope.nope', inputs: {} });
    expect((await code(await exec())).code).not.toBe('mfa_required');
    await policy(ws, ['member']);
    const t1 = await get(a.token, `/v1/tables/${tbl.id}`);
    expect([t1.status, (await code(t1)).code]).toEqual([403, 'mfa_required']);
    const t2 = await exec();
    expect([t2.status, (await code(t2)).code]).toEqual([403, 'mfa_required']);
  });

  test('[security] a covered member can still reach the routes that sign them in or let them join', async () => {
    await policy(ws, ['member']);
    const a = await signIn();
    expect((await get(a.token, '/v1/workspaces/joinable')).status).toBe(200);
    expect((await get(a.token, '/v1/me/sessions')).status).toBe(200);
  });

  test('[security] deleting a role takes its key out of the policy (audited); dropping only stale keys is audited too', async () => {
    await adminSql(`insert into public.workspace_roles (workspace_id, key, name, permissions) values ($1, 'temp', 'temp', '{}')`, [ws]);
    await policy(ws, ['temp', 'admin']);
    expect((await as('alice').delete(`/v1/workspaces/${ws}/roles/temp`)).status).toBe(204);
    expect((await as('alice').get(`/v1/workspaces/${ws}/mfa-policy`)).body.requiredRoles).toEqual(['admin']);
    expect(await adminSql(`select data from audit_log where workspace_id = $1 and action = 'workspace.mfa_policy_changed'`, [ws])).toEqual([{ data: { before: ['temp', 'admin'], after: ['admin'], reason: 'role_deleted' } }]);
    await adminSql(`update public.workspaces set settings = settings || '{"mfaRequiredRoles":["ghost","admin"]}' where id = $1`, [ws]);
    expect((await as('alice').patch(`/v1/workspaces/${ws}`).send({ settings: { mfaRequiredRoles: ['ghost', 'admin'] } })).status).toBe(200);
    expect((await adminSql(`select data from audit_log where workspace_id = $1 and action = 'workspace.mfa_policy_changed' order by created_at desc limit 1`, [ws]))[0]).toEqual({ data: { before: ['ghost', 'admin'], after: ['admin'] } });
  });

  test('[security] the status says whether a policy requires the second factor (a boolean only), and switching it off is then refused', async () => {
    const a = await signIn();
    const flag = async (token: string) => ((await (await get(token, '/v1/me/security')).json()) as { mfaRequiredByPolicy: boolean }).mfaRequiredByPolicy;
    expect(await flag(a.token)).toBe(false);
    await policy(ws, ['admin']);
    expect(await flag(a.token)).toBe(false); // bob is a member; the policy lists admin
    const { secret } = await enrol(a.cookie);
    const up = cookieOf(await post('/two-factor/verify-totp', { code: await codeAt(secret, 1) }, await challenge()));
    const aal2 = await tokenOf(up);
    await policy(ws, ['member']);
    const st = await (await get(aal2, '/v1/me/security')).text();
    expect(JSON.parse(st)).toMatchObject({ mfaRequiredByPolicy: true });
    expect(Object.keys(JSON.parse(st)).sort()).toEqual(['aal', 'mfaRequiredByPolicy', 'recoveryCodesLeft', 'sessionCount', 'twoFactorEnabled']);
    const off = await post('/two-factor/disable', { password: PASSWORD }, up);
    expect([off.status, JSON.stringify(await off.json())]).toEqual([403, expect.stringContaining('mfa_required_by_policy')]);
    expect((await adminSql<{ on: boolean }>('select two_factor_enabled as on from identity.users where id = $1', [BOB]))[0].on).toBe(true);
    // a suspended membership no longer requires it, so the factor may go
    await adminSql(`update public.workspace_members set status = 'suspended' where workspace_id = $1 and user_id = $2`, [ws, BOB]);
    expect(await flag(aal2)).toBe(false);
    expect((await post('/two-factor/disable', { password: PASSWORD }, up)).status).toBe(200);
  });

  test('[security] changing the policy needs an aal2 session; unknown roles are refused; a change is audited', async () => {
    await policy(ws, []);
    const a = await signIn(); // bob, member: no manage_workspace; make him admin
    await adminSql(`update public.workspace_members set role = 'admin' where workspace_id = $1 and user_id = $2`, [ws, BOB]);
    const noFactor = await api('PATCH', `/v1/workspaces/${ws}`, a.token, { settings: { mfaRequiredRoles: ['member'] } });
    expect([noFactor.status, (await code(noFactor)).details?.reason]).toEqual([403, 'enrol']);
    const { secret } = await enrol(a.cookie);
    const aal1 = await aal1Session(secret);
    const stepUp = await api('PATCH', `/v1/workspaces/${ws}`, aal1.token, { settings: { mfaRequiredRoles: ['member'] } });
    expect([stepUp.status, (await code(stepUp)).details?.reason]).toEqual([403, 'verify']);
    const aal2 = await tokenOf(cookieOf(await post('/two-factor/verify-totp', { code: await codeAt(secret, 1) }, await challenge())));
    const bad = await api('PATCH', `/v1/workspaces/${ws}`, aal2, { settings: { mfaRequiredRoles: ['nope'] } });
    expect(bad.status).toBe(422);
    // the owner (alice) has no second factor, so the policy may not list owner
    const lock = await api('PATCH', `/v1/workspaces/${ws}`, aal2, { settings: { mfaRequiredRoles: ['owner'] } });
    expect([lock.status, (await code(lock)).details?.reason]).toEqual([422, 'would_lock_out_owner']);
    const ok = await api('PATCH', `/v1/workspaces/${ws}`, aal2, { settings: { mfaRequiredRoles: ['member', 'member'] } });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { settings: { mfaRequiredRoles: string[] } }).settings.mfaRequiredRoles).toEqual(['member']);
    expect(await adminSql(`select data from audit_log where workspace_id = $1 and action = 'workspace.mfa_policy_changed'`, [ws])).toEqual([{ data: { before: [], after: ['member'] } }]);
  });

  test('[security] a change that would lock the caller out is refused (a second factor switched off under a live aal2 token)', async () => {
    await adminSql(`update public.workspace_members set role = 'admin' where workspace_id = $1 and user_id = $2`, [ws, BOB]);
    const a = await signIn();
    const { secret } = await enrol(a.cookie);
    const aal2 = await tokenOf(cookieOf(await post('/two-factor/verify-totp', { code: await codeAt(secret, 1) }, await challenge())));
    await adminSql('update identity.users set two_factor_enabled = false where id = $1', [BOB]);
    const r = await api('PATCH', `/v1/workspaces/${ws}`, aal2, { settings: { mfaRequiredRoles: ['admin'] } });
    expect([r.status, (await code(r)).details?.reason]).toEqual([422, 'would_lock_out_caller']);
  });

  test('[security] the pending list and the per-member flag are for managers only, and never leave the workspace', async () => {
    await policy(ws, ['member']);
    const owner = await as('alice').get(`/v1/workspaces/${ws}/mfa-policy`);
    expect([owner.status, owner.body]).toEqual([200, { requiredRoles: ['member'], memberCount: 2, enrolledCount: 0, pending: expect.arrayContaining([{ userId: BOB, role: 'member' }]) }]);
    const list = await as('alice').get(`/v1/workspaces/${ws}/members`);
    expect((list.body as { userId: string; twoFactorEnabled?: boolean }[]).every((m) => m.twoFactorEnabled === false)).toBe(true);
    await adminSql('update identity.users set two_factor_enabled = true where id = $1', [BOB]);
    expect((await as('alice').get(`/v1/workspaces/${ws}/mfa-policy`)).body).toMatchObject({ memberCount: 2, enrolledCount: 1 });
    // suspended members are not pending
    await adminSql(`update public.workspace_members set status = 'suspended' where workspace_id = $1 and user_id = $2`, [ws, SEED.users.carol]);
    expect((await as('alice').get(`/v1/workspaces/${ws}/mfa-policy`)).body).toMatchObject({ memberCount: 1, pending: [] });
    // a plain member sees neither: held by the policy itself when covered, refused for lack of permission when not
    const asDave = await as('dave').get(`/v1/workspaces/${ws}/mfa-policy`);
    expect(asDave.status).toBe(200); // dave is an admin, not covered by 'member'
    await policy(ws, ['admin']);
    await adminSql(`update public.workspace_members set role = 'member' where workspace_id = $1 and user_id = $2`, [ws, SEED.users.dave]);
    const plain = await as('dave').get(`/v1/workspaces/${ws}/mfa-policy`);
    expect([plain.status, plain.body.code]).toEqual([403, 'missing_permission']);
    expect(((await as('dave').get(`/v1/workspaces/${ws}/members`)).body as { twoFactorEnabled?: boolean }[]).every((m) => m.twoFactorEnabled === undefined)).toBe(true);
  });
});
