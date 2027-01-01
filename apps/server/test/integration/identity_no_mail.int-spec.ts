import { randomUUID } from 'node:crypto';
import { allowUserCreate } from '../../src/modules/identity/auth';
import { IdentityService } from '../../src/modules/identity/identity.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { deleteInvites, seedInvite } from '../support/invite-signup';
import { as } from '../support/http';
import { SEED } from '../support/tokens';

// Sign-in is email + password with no SMTP (human decision): the API boots without SMTP_URL / MAIL_FROM, password
// sign-up and sign-in work with no verification mail, magic-link is not mounted, and an admin gets a one-time reset
// link on screen (instead of a mail) for a person who belongs to this workspace alone.
const AUTH_DB_URL = process.env.AUTH_DB_URL ?? 'postgresql://wb_auth:wb_auth_local@127.0.0.1:55322/postgres';
const SECRET = process.env.BETTER_AUTH_SECRET ?? 'wb-test-better-auth-secret-0123456789abcdef';
const ORIGIN = process.env.BUILDER_URL ?? 'http://127.0.0.1:3001';
// Two workspaces of this file's own (alice owns, bob administers, mohan is a member of the first): the test never writes to the seeded ones
let WS: string;
let WS2: string;
const RUN = randomUUID().slice(0, 8);
let ipSeq = 100;
const ip = (): string => `198.51.100.${++ipSeq}`;

describe('[security] Better Auth without SMTP', () => {
  let t: TestApp;
  const created: string[] = [];

  beforeAll(async () => {
    await adminSql('delete from identity.rate_limits');
    t = await createTestApp({
      env: { BETTER_AUTH_SECRET: SECRET, AUTH_DB_URL, SMTP_URL: undefined, MAIL_FROM: undefined, SMTP_ALLOW_PLAINTEXT: undefined, AUTH_JWT_ISSUER: process.env.AUTH_JWT_ISSUER },
    });
    WS = (await makeWorkspace('alice', { bob: 'admin', mohan: 'member' })).id;
    WS2 = (await makeWorkspace('alice')).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces(); // before the users: their memberships go with the workspaces
    if (created.length) {
      await adminSql('delete from public.workspace_members where user_id in (select id from identity.users where email = any($1::text[]))', [created]);
      await adminSql('delete from identity.users where email = any($1::text[])', [created]);
      await deleteInvites(created);
    }
    await t?.close();
  });

  const post = (path: string, body: object) => t.http.post(path).set('Origin', ORIGIN).set('x-forwarded-for', ip()).send(body);
  /** An invited sign-up: sign-up is by invitation only, the token proves the address. */
  const signUp = async (email: string, password: string, name: string) =>
    t.http.post('/v1/auth/sign-up/email').set('Origin', ORIGIN).set('x-forwarded-for', ip()).set('x-invite-token', await seedInvite(email)).send({ email, password, name });

  test('boots without SMTP; a seeded user signs in with a password', async () => {
    const res = await post('/v1/auth/sign-in/email', { email: 'alice@example.com', password: 'password123' });
    expect(res.status).toBe(200);
  });

  test('the admin console origin is trusted: sign-in from it is not "Invalid origin"; an unknown origin is refused', async () => {
    const body = { email: 'alice@example.com', password: 'password123' };
    const from = (origin: string) => t.http.post('/v1/auth/sign-in/email').set('Origin', origin).set('x-forwarded-for', ip()).send(body);
    expect((await from(process.env.ADMIN_URL ?? 'http://127.0.0.1:3005')).status).toBe(200);
    expect((await from('https://evil.example.com')).status).toBe(403);
  });

  test('sign-up needs no verification mail: the new account signs in at once, with a token', async () => {
    const email = `nomail.${RUN}@example.com`;
    created.push(email);
    const up = await signUp(email, 'a-long-password-1', 'No Mail');
    expect(up.status).toBe(200);
    const inn = await post('/v1/auth/sign-in/email', { email, password: 'a-long-password-1' });
    expect(inn.status).toBe(200);
    const cookie = ((inn.headers['set-cookie'] as unknown as string[]) ?? []).find((c) => c.startsWith('wb.session_token='))?.split(';')[0] ?? '';
    expect((await t.http.get('/v1/auth/token').set('Cookie', cookie)).body.token).toEqual(expect.any(String));
  });

  test('direct sign-up is refused: no invite, a wrong token, another address, a spent invite', async () => {
    const email = `direct.${RUN}@example.com`;
    created.push(email);
    const body = { email, password: 'a-long-password-1', name: 'Direct' };
    const up = (token?: string) => {
      const r = t.http.post('/v1/auth/sign-up/email').set('Origin', ORIGIN).set('x-forwarded-for', ip());
      return (token ? r.set('x-invite-token', token) : r).send(body);
    };
    expect((await up()).status).toBe(403);
    expect((await up('a'.repeat(64))).status).toBe(403);
    const other = await seedInvite(`someone.else.${RUN}@example.com`);
    created.push(`someone.else.${RUN}@example.com`);
    expect((await up(other)).status).toBe(403); // an invitation for another address
    const mine = await seedInvite(email);
    await adminSql(`update public.workspace_invitations set revoked_at = now() where email = $1`, [email]);
    expect((await up(mine)).status).toBe(403); // revoked
    expect(await adminSql('select 1 from identity.users where email = $1', [email])).toHaveLength(0);
    // with a pending invitation it works, and the account is verified (the token proved the address)
    await deleteInvites([email]);
    const ok = await t.http.post('/v1/auth/sign-up/email').set('Origin', ORIGIN).set('x-forwarded-for', ip()).set('x-invite-token', await seedInvite(email)).send(body);
    expect(ok.status).toBe(200);
    const [u] = await adminSql<{ email_verified: boolean }>('select email_verified from identity.users where email = $1', [email]);
    expect(u.email_verified).toBe(true);
  });

  test('the user-create hook refuses a user made outside an invite (a path variant of sign-up, anything else); a trusted context still creates', async () => {
    const email = `variant.${RUN}@example.com`;
    created.push(email);
    const body = { email, password: 'a-long-password-1', name: 'Variant' };
    for (const path of ['/v1/auth//sign-up/email', '/v1/auth/sign-up/email/', '/v1/auth/%73ign-up/email', '/v1/auth/sign-up%2Femail']) {
      const res = await t.http.post(path).set('Origin', ORIGIN).set('x-forwarded-for', ip()).send(body);
      expect(res.status).toBeGreaterThanOrEqual(400);
    }
    // no invite context: refused at the hook itself (the route gate is bypassed by calling the API directly)
    const ctx = (await t.app.get(IdentityService).auth()).$context;
    expect(await (await ctx).internalAdapter.createUser({ email, name: 'Variant', emailVerified: false }, { method: 'admin' }).catch(() => null)).toBeFalsy();
    expect(await adminSql('select 1 from identity.users where email = $1', [email])).toHaveLength(0);
    // a trusted context (platform admin, workspace bootstrap) creates the user
    const made = await allowUserCreate(async () => (await ctx).internalAdapter.createUser({ email, name: 'Variant', emailVerified: false }, { method: 'admin' }));
    expect(made.email).toBe(email);
    expect(await adminSql('select 1 from identity.users where email = $1', [email])).toHaveLength(1);
  });

  test('magic link is off: the route is not mounted', async () => {
    const res = await post('/v1/auth/sign-in/magic-link', { email: `ml.${RUN}@example.com`, callbackURL: `${ORIGIN}/` });
    expect(res.status).toBe(404);
  });

  test('admin password-reset link: one-time link on screen for a one-workspace member, then the new password works', async () => {
    const email = `reset.${RUN}@example.com`;
    created.push(email);
    const up = await signUp(email, 'old-password-123', 'Reset Me');
    const userId = up.body.user.id as string;
    await adminSql(`insert into public.workspace_members (workspace_id, user_id, role, role_keys) values ($1, $2, 'member', '{}')`, [WS, userId]);

    const res = await as('alice').post(`/v1/workspaces/${WS}/members/${userId}/password-reset-link`).send({});
    expect(res.status).toBe(200);
    const link = new URL(res.body.link as string);
    expect(link.pathname).toMatch(/\/v1\/auth\/reset-password\//);
    const token = link.pathname.split('/').pop() as string;
    const reset = await post('/v1/auth/reset-password', { newPassword: 'new-password-456', token });
    expect(reset.status).toBe(200);
    expect((await post('/v1/auth/sign-in/email', { email, password: 'old-password-123' })).status).toBe(401);
    expect((await post('/v1/auth/sign-in/email', { email, password: 'new-password-456' })).status).toBe(200);
    // audited, without the link
    const [row] = await adminSql<{ n: string }>(`select count(*) as n from public.audit_log where workspace_id = $1 and action = 'member.password_reset_link' and target_id = $2::text`, [WS, userId]);
    expect(Number(row.n)).toBe(1);
  });

  test('SP-CB-05: a manager scoped to their team cannot reset the password of a member outside it, and the refusal is audited', async () => {
    const email = `scoped.${RUN}@example.com`;
    created.push(email);
    const up = await signUp(email, 'old-password-123', 'Outside Team');
    const userId = up.body.user.id as string;
    await adminSql(`insert into public.workspace_members (workspace_id, user_id, role, role_keys) values ($1, $2, 'member', '{}')`, [WS, userId]);
    await adminSql(`insert into public.workspace_attributes (workspace_id, key, label, type, options, position) values ($1, 'reports_to', 'reports_to', 'member', '[]'::jsonb, 0) on conflict do nothing`, [WS]);
    await adminSql(`insert into public.workspace_roles (workspace_id, key, name, permissions, position, member_scope) values ($1, 'scoped_hr', 'scoped_hr', '{manage_members}', 900, 'reports_to') on conflict do nothing`, [WS]);
    await adminSql(`update public.workspace_members set role_keys = array_append(role_keys, 'scoped_hr') where workspace_id = $1 and user_id = $2`, [WS, SEED.users.mohan]);
    try {
      const res = await as('mohan').post(`/v1/workspaces/${WS}/members/${userId}/password-reset-link`).send({});
      expect(res.status).toBe(403);
      expect(res.body.details).toMatchObject({ reason: 'target_outside_scope' });
      const [row] = await adminSql<{ n: string }>(`select count(*) as n from public.audit_log where workspace_id = $1 and action = 'denied.member.password_reset_link'`, [WS]);
      expect(Number(row.n)).toBe(1); // this file's own workspace: exactly the one refusal
    } finally {
      // the workspace is shared with the other tests of this file: put the role, attribute and mohan's keys back
      await adminSql(`update public.workspace_members set role_keys = array_remove(role_keys, 'scoped_hr') where workspace_id = $1 and user_id = $2`, [WS, SEED.users.mohan]);
      await adminSql(`delete from public.workspace_roles where workspace_id = $1 and key = 'scoped_hr'`, [WS]);
      await adminSql(`delete from public.workspace_attributes where workspace_id = $1 and key = 'reports_to'`, [WS]);
    }
  });

  test('refused for the owner, for a member of another workspace too, and without manage_members', async () => {
    const owner = await as('bob').post(`/v1/workspaces/${WS}/members/${SEED.users.alice}/password-reset-link`).send({});
    expect(owner.status).toBe(403);
    const email = `two.${RUN}@example.com`;
    created.push(email);
    const up = await signUp(email, 'old-password-123', 'Two WS');
    const userId = up.body.user.id as string;
    await adminSql(`insert into public.workspace_members (workspace_id, user_id, role, role_keys) values ($1, $2, 'member', '{}'), ($3, $2, 'member', '{}')`, [WS, userId, WS2]);
    expect((await as('alice').post(`/v1/workspaces/${WS}/members/${userId}/password-reset-link`).send({})).status).toBe(403);
    expect((await as('mohan').post(`/v1/workspaces/${WS}/members/${userId}/password-reset-link`).send({})).status).toBe(403);
    // a suspended membership elsewhere still counts
    await adminSql(`update public.workspace_members set status = 'suspended' where workspace_id = $2 and user_id = $1`, [userId, WS2]);
    expect((await as('alice').post(`/v1/workspaces/${WS}/members/${userId}/password-reset-link`).send({})).status).toBe(403);
    // a refused request leaves no audit row
    const [row] = await adminSql<{ n: string }>(`select count(*) as n from public.audit_log where action = 'member.password_reset_link' and target_id = $1::text`, [userId]);
    expect(Number(row.n)).toBe(0);
  });
});
