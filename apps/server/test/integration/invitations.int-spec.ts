import { createHash, randomUUID } from 'node:crypto';
import type { CreateInvitationResultDTO, InvitationDTO } from '@wb/types';
import { InviteMailer } from '../../src/modules/workspace/invite-mailer';
import { newInviteToken } from '../../src/modules/workspace/invite-token';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { addRole, dropCreatedWorkspaces, grantPermissionRole, makeWorkspace, roleKeysOf, roleOf, suspend } from '../support/factories';
import { as, http } from '../support/http';
import { mailpitMessagesTo } from '../support/mailpit';
import { SEED, type SeedUser } from '../support/tokens';

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');
const tokenOf = (link: string): string => link.split('/').pop() as string;
/** Unique per run: Mailpit keeps earlier runs' messages, and a real magic link creates the auth account. */
const RUN = randomUUID().slice(0, 8);
const fresh = (name: string): string => `${name}.${RUN}@example.com`;

describe('[tenancy] invitations', () => {
  let t: TestApp;
  let mailerSpy: { send: jest.SpyInstance<Promise<boolean>, [string, string]> };
  let realSend: (email: string, link: string) => Promise<boolean>;
  const createdAccounts: string[] = [];
  let bobProfileEmail: string;

  beforeAll(async () => {
    t = await createTestApp();
    const mailer = t.app.get(InviteMailer);
    realSend = mailer.send.bind(mailer);
    [{ email: bobProfileEmail }] = await adminSql<{ email: string }>(`select email from profiles where id=$1`, [SEED.users.bob]);
  });
  beforeEach(() => {
    // Real magic links only where a test asks for one (Auth's email and sign-up rate limits are per hour / 5 min).
    mailerSpy = { send: jest.spyOn(t.app.get(InviteMailer), 'send').mockResolvedValue(true) };
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    await adminSql(`update profiles set email=$2 where id=$1`, [SEED.users.bob, bobProfileEmail]);
    await dropCreatedWorkspaces();
    if (createdAccounts.length) await adminSql(`delete from identity.users where email = any($1::text[])`, [createdAccounts]);
    await t?.close();
  });

  const invite = async (ws: string, user: SeedUser, email: string, extra: Record<string, unknown> = {}): Promise<CreateInvitationResultDTO> => {
    const r = await as(user).post(`/v1/workspaces/${ws}/invitations`).send({ emails: [email], role: 'member', roleKeys: [], attributes: {}, ...extra });
    if (r.status !== 201) throw new Error(`invite answered ${r.status} ${JSON.stringify(r.body)}`);
    return r.body[0];
  };

  /** Clears `user`'s auth email confirmation for `fn` (accept reads identity.users live; the cached token stays valid). */
  const withUnconfirmedEmail = async (user: SeedUser, fn: () => Promise<void>): Promise<void> => {
    const [{ at }] = await adminSql<{ at: boolean }>(`select email_verified as at from identity.users where id=$1`, [SEED.users[user]]);
    await adminSql(`update identity.users set email_verified = false where id=$1`, [SEED.users[user]]);
    try {
      await fn();
    } finally {
      await adminSql(`update identity.users set email_verified = $2 where id=$1`, [SEED.users[user], at]);
    }
  };

  test('create: per-email results with link and emailSent, 7-day expiry, hash stored, audited', async () => {
    mailerSpy.send.mockImplementation(realSend);
    const email = fresh('new.person');
    createdAccounts.push(email);
    const ws = await makeWorkspace('alice');
    const r = await as('alice')
      .post(`/v1/workspaces/${ws.id}/invitations`)
      .send({ emails: [` ${email.replace('new.person', 'New.Person')} `], role: 'member', roleKeys: [], attributes: {} });
    expect(r.status).toBe(201);
    expect(r.body).toHaveLength(1);
    expect(r.body[0]).toMatchObject({ invitation: { email, state: 'pending' }, link: expect.stringMatching(/\/invite\/[0-9a-f]{64}$/), emailSent: true });
    expect(r.body[0].link).toBe(`${process.env.OPS_URL ?? 'http://127.0.0.1:3002'}/invite/${tokenOf(r.body[0].link)}`);
    const token = tokenOf(r.body[0].link);
    const [row] = await adminSql<{ token_hash: string; ttl: unknown }>(
      `select token_hash, expires_at - created_at as ttl from workspace_invitations where id=$1`,
      [r.body[0].invitation.id],
    );
    expect(row.token_hash).toBe(sha256(token));
    expect(row.ttl).toEqual({ days: 7 });
    const audit = await adminSql<{ data: Record<string, unknown>; target_id: string }>(
      `select data, target_id from audit_log where workspace_id=$1 and action='invitation.create'`,
      [ws.id],
    );
    expect(audit).toEqual([{ data: { email, role: 'member', role_keys: [] }, target_id: r.body[0].invitation.id }]);
    expect(JSON.stringify(audit)).not.toContain(token);
    expect(await mailpitMessagesTo(email)).toHaveLength(1);
  });

  test('a failed email does not fail the invite (emailSent false, link returned)', async () => {
    mailerSpy.send.mockResolvedValueOnce(false);
    const r = await as('alice')
      .post(`/v1/workspaces/${(await makeWorkspace('alice')).id}/invitations`)
      .send({ emails: [fresh('x')], role: 'member', roleKeys: [], attributes: {} });
    expect(r.status).toBe(201);
    expect(r.body[0]).toMatchObject({ emailSent: false, link: expect.any(String) });
  });

  test('emails are trimmed, lower-cased and de-duplicated; mails go out after the commit', async () => {
    const ws = await makeWorkspace('alice');
    const r = await as('alice')
      .post(`/v1/workspaces/${ws.id}/invitations`)
      .send({ emails: [fresh('a'), fresh('A').toUpperCase(), ` ${fresh('b')}`], role: 'member', roleKeys: [], attributes: {} });
    expect(r.status).toBe(201);
    expect(r.body.map((x: CreateInvitationResultDTO) => x.invitation.email)).toEqual([fresh('a'), fresh('b')]);
    expect(mailerSpy.send.mock.calls.map((c) => c[0])).toEqual([fresh('a'), fresh('b')]);
    const tooMany = Array.from({ length: 51 }, (_, i) => fresh(`n${i}`));
    expect((await as('alice').post(`/v1/workspaces/${ws.id}/invitations`).send({ emails: tooMany, role: 'member', roleKeys: [], attributes: {} })).body.code).toBe(
      'validation_failed',
    );
  });

  test('one pending per email: a new invite revokes the old one', async () => {
    const ws = await makeWorkspace('alice');
    const first = await invite(ws.id, 'alice', fresh('dup'));
    await invite(ws.id, 'alice', fresh('dup'));
    const list = (await as('alice').get(`/v1/workspaces/${ws.id}/invitations`)).body as InvitationDTO[];
    expect(list.find((i) => i.id === first.invitation.id)?.state).toBe('revoked');
    expect(list.filter((i) => i.state === 'pending')).toHaveLength(1);
  });

  test('refusals: already_member (active or suspended), owner role, admin by non-admin, not grantable keys, bad attributes; all-or-nothing', async () => {
    const ws = await makeWorkspace('alice', { carol: 'member', dave: 'member' });
    await suspend(ws.id, 'dave');
    await grantPermissionRole(ws.id, 'carol', 'inviter', ['invite_members']);
    await addRole(ws.id, 'hr', ['manage_members']);
    const post = (u: SeedUser, b: Record<string, unknown>) =>
      as(u).post(`/v1/workspaces/${ws.id}/invitations`).send({ roleKeys: [], attributes: {}, role: 'member', ...b });
    const dave = await post('alice', { emails: [fresh('ok'), 'Dave@Example.com'] });
    expect(dave.status).toBe(409);
    expect(dave.body).toMatchObject({ code: 'already_member', details: { email: 'dave@example.com' } });
    expect((await post('alice', { emails: ['carol@example.com'] })).body.code).toBe('already_member');
    // all-or-nothing: the valid email of the refused request was not invited
    expect(await adminSql(`select count(*)::int as n from workspace_invitations where workspace_id=$1`, [ws.id])).toEqual([{ n: 0 }]);
    expect((await post('alice', { emails: [fresh('z')], role: 'owner' })).body.code).toBe('owner_role');
    expect((await post('carol', { emails: [fresh('z')], role: 'admin' })).body.code).toBe('forbidden');
    expect((await post('carol', { emails: [fresh('z')], roleKeys: ['hr'] })).body.code).toBe('not_grantable');
    expect((await post('alice', { emails: [fresh('z')], attributes: { ghost: 1 } })).body.code).toBe('bad_attributes');
    expect((await post('erin', { emails: [fresh('z')] })).status).toBe(404);
    // carol may invite members with keys she can hand out
    expect((await post('carol', { emails: [fresh('z')], roleKeys: ['inviter'] })).status).toBe(201);
  });

  test('existing account gets an in-app invitation notification', async () => {
    const ws = await makeWorkspace('zed');
    const { link } = await invite(ws.id, 'zed', 'Carol@Example.com');
    const [{ name }] = await adminSql<{ name: string }>(`select name from workspaces where id=$1`, [ws.id]);
    const [{ inviter }] = await adminSql<{ inviter: string }>(`select coalesce(full_name, email) as inviter from profiles where id=$1`, [SEED.users.zed]);
    expect(await adminSql(`select kind, title, body, link from notifications where workspace_id=$1 and user_id=$2`, [ws.id, SEED.users.carol])).toEqual([
      { kind: 'invitation', title: `You're invited to ${name}`, body: `${inviter} invited you as member.`, link: `/invite/${tokenOf(link)}` },
    ]);
    await invite(ws.id, 'zed', fresh('noaccount'));
    expect(await adminSql(`select count(*)::int as n from notifications where workspace_id=$1`, [ws.id])).toEqual([{ n: 1 }]);
  });

  test('public preview has no ids; bad token 404', async () => {
    const ws = await makeWorkspace('alice');
    await addRole(ws.id, 'hr', []);
    const { link } = await invite(ws.id, 'alice', fresh('p'), { roleKeys: ['hr'] });
    const r = await http().get(`/v1/invitations/${tokenOf(link)}`);
    expect(r.status).toBe(200);
    expect(Object.keys(r.body).sort()).toEqual(['email', 'expiresAt', 'inviterName', 'role', 'roleNames', 'state', 'workspaceName']);
    expect(r.body).toMatchObject({ email: fresh('p'), role: 'member', roleNames: ['hr'], state: 'pending' });
    expect((await http().get(`/v1/invitations/${'0'.repeat(64)}`)).body.code).toBe('not_found');
    expect((await http().get('/v1/invitations/not-a-token')).status).toBe(404);
  });

  test('[security] [access] accepting an invitation to a role that carries unmask_data flags grantsUnmask in the audit (an admin invitation does not: SP-CB-09)', async () => {
    const ws = await makeWorkspace('zed');
    await as('zed').put(`/v1/workspaces/${ws.id}/roles/revealer`).send({ name: 'revealer', permissions: ['unmask_data'] }).expect(200);
    const { link } = await invite(ws.id, 'zed', 'Carol@Example.com', { roleKeys: ['revealer'] });
    expect((await as('carol').post(`/v1/invitations/${tokenOf(link)}/accept`)).status).toBe(200);
    const audit = await adminSql<{ data: Record<string, unknown> }>(`select data from audit_log where workspace_id=$1 and action='invitation.accept'`, [ws.id]);
    expect(audit.map((a) => [a.data.roleKeys, a.data.grantsUnmask])).toEqual([[['revealer'], true]]);
  });

  test('[security] [access] SP-CB-09: accepting as member flags grantsUnmask when the system member role carries it; accepting as admin does not (admins drop that role)', async () => {
    const ws = await makeWorkspace('zed');
    await as('zed').put(`/v1/workspaces/${ws.id}/roles/member`).send({ name: 'member', permissions: ['unmask_data'] }).expect(200);
    const m = await invite(ws.id, 'zed', 'Carol@Example.com');
    const a = await invite(ws.id, 'zed', 'Dave@Example.com', { role: 'admin' });
    expect((await as('carol').post(`/v1/invitations/${tokenOf(m.link)}/accept`)).status).toBe(200);
    expect((await as('dave').post(`/v1/invitations/${tokenOf(a.link)}/accept`)).status).toBe(200);
    const audit = await adminSql<{ data: Record<string, unknown> }>(`select data from audit_log where workspace_id=$1 and action='invitation.accept' order by id`, [ws.id]);
    expect(audit.map((x) => [x.data.role, x.data.grantsUnmask])).toEqual([['member', true], ['admin', false]]);
  });

  test('accept: case-insensitive auth email match, keeps invite role keys or workspace defaults, audited', async () => {
    const ws = await makeWorkspace('zed');
    const { link } = await invite(ws.id, 'zed', 'Carol@Example.com');
    const r = await as('carol').post(`/v1/invitations/${tokenOf(link)}/accept`);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ workspaceId: ws.id, workspaceSlug: expect.any(String), role: 'member' });
    expect(await roleOf(ws.id, 'carol')).toBe('member');
    const [inv] = await adminSql<{ accepted_by: string; accepted: boolean }>(
      `select accepted_by, accepted_at is not null as accepted from workspace_invitations where token_hash=$1`,
      [sha256(tokenOf(link))],
    );
    expect(inv).toEqual({ accepted_by: SEED.users.carol, accepted: true });
    const audit = await adminSql<{ actor_id: string; data: unknown }>(`select actor_id, data from audit_log where workspace_id=$1 and action='invitation.accept'`, [ws.id]);
    expect(audit).toHaveLength(1);
    expect(audit[0].actor_id).toBe(SEED.users.carol);
    expect(JSON.stringify(audit)).not.toContain(tokenOf(link));
  });

  test('accept: role keys of deleted roles are dropped; no keys → workspace defaults; attributes applied', async () => {
    const ws = await makeWorkspace('zed');
    await addRole(ws.id, 'hr', []);
    await addRole(ws.id, 'ops', []);
    await adminSql(`insert into workspace_attributes (workspace_id, key, label, type) values ($1, 'region', 'Region', 'text')`, [ws.id]);
    const a = await invite(ws.id, 'zed', 'carol@example.com', { role: 'admin', roleKeys: ['hr', 'ops'], attributes: { region: 'south' } });
    await adminSql(`delete from workspace_roles where workspace_id=$1 and key='hr'`, [ws.id]);
    expect((await as('carol').post(`/v1/invitations/${tokenOf(a.link)}/accept`)).body.role).toBe('admin');
    expect(await roleKeysOf(ws.id, 'carol')).toEqual(['ops']);
    expect(await adminSql(`select attributes from workspace_members where workspace_id=$1 and user_id=$2`, [ws.id, SEED.users.carol])).toEqual([
      { attributes: { region: 'south' } },
    ]);
    await adminSql(`update workspaces set default_role_keys = '{ops,gone}' where id=$1`, [ws.id]);
    const e = await invite(ws.id, 'zed', 'erin@example.com');
    expect((await as('erin').post(`/v1/invitations/${tokenOf(e.link)}/accept`)).status).toBe(200);
    expect(await roleKeysOf(ws.id, 'erin')).toEqual(['ops']);
  });

  test('accept by an existing active member keeps their role (an owner stays owner) and marks the invite accepted', async () => {
    const ws = await makeWorkspace('zed', { erin: 'admin' });
    // inserted directly: create refuses members
    const tok = newInviteToken();
    await adminSql(
      `insert into workspace_invitations (workspace_id, email, role, token_hash, invited_by) values ($1,'erin@example.com','member',$2,$3)`,
      [ws.id, tok.hash, SEED.users.zed],
    );
    const r = await as('erin').post(`/v1/invitations/${tok.token}/accept`);
    expect(r.status).toBe(200);
    expect(r.body.role).toBe('admin');
    expect(await roleOf(ws.id, 'erin')).toBe('admin');
    expect((await as('erin').post(`/v1/invitations/${tok.token}/accept`)).body.code).toBe('invitation_accepted');
  });

  test('accept errors: email_mismatch (profile email ignored), unconfirmed, accepted, revoked, expired, suspended', async () => {
    const ws = await makeWorkspace('zed', { dave: 'member' });
    await suspend(ws.id, 'dave');
    const tok = async (e: string): Promise<string> => tokenOf((await invite(ws.id, 'zed', e)).link);
    await adminSql(`update profiles set email='other@example.com' where id=$1`, [SEED.users.bob]);
    expect((await as('bob').post(`/v1/invitations/${await tok('other@example.com')}/accept`)).body.code).toBe('email_mismatch');
    await withUnconfirmedEmail('carol', async () => {
      const r = await as('carol').post(`/v1/invitations/${await tok('carol@example.com')}/accept`);
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('email_mismatch');
    });
    const t1 = await tok('erin@example.com');
    expect((await as('erin').post(`/v1/invitations/${t1}/accept`)).status).toBe(200);
    expect((await as('erin').post(`/v1/invitations/${t1}/accept`)).body.code).toBe('invitation_accepted');
    const rv = await invite(ws.id, 'zed', 'alice@example.com');
    expect((await as('zed').post(`/v1/workspaces/${ws.id}/invitations/${rv.invitation.id}/revoke`)).body.state).toBe('revoked');
    expect((await as('alice').post(`/v1/invitations/${tokenOf(rv.link)}/accept`)).body.code).toBe('invitation_revoked');
    const ex = await invite(ws.id, 'zed', 'bob@example.com');
    await adminSql(`update workspace_invitations set expires_at=now()-interval '1 second' where id=$1`, [ex.invitation.id]);
    expect((await as('bob').post(`/v1/invitations/${tokenOf(ex.link)}/accept`)).body.code).toBe('invitation_expired');
    const d = newInviteToken();
    await adminSql(
      `insert into workspace_invitations (workspace_id, email, role, role_keys, attributes, token_hash, invited_by, expires_at)
       values ($1,'dave@example.com','member','{}','{}',$2,$3, now()+interval '7 days')`,
      [ws.id, d.hash, SEED.users.zed],
    );
    expect((await as('dave').post(`/v1/invitations/${d.token}/accept`)).body.code).toBe('suspended');
    expect((await as('dave').post(`/v1/invitations/${'e'.repeat(64)}/accept`)).body.code).toBe('not_found');
    expect((await http().post(`/v1/invitations/${d.token}/accept`)).status).toBe(401);
    expect(await adminSql(`select status from workspace_members where workspace_id=$1 and user_id=$2`, [ws.id, SEED.users.dave])).toEqual([{ status: 'suspended' }]);
  });

  test('double accept in two tabs creates one membership', async () => {
    const ws = await makeWorkspace('zed');
    const tk = tokenOf((await invite(ws.id, 'zed', 'carol@example.com')).link);
    const [a, b] = await Promise.all([as('carol').post(`/v1/invitations/${tk}/accept`), as('carol').post(`/v1/invitations/${tk}/accept`)]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect([a, b].find((x) => x.status === 409)?.body.code).toBe('invitation_accepted');
    expect(await adminSql(`select count(*)::int as n from workspace_members where workspace_id=$1 and user_id=$2`, [ws.id, SEED.users.carol])).toEqual([{ n: 1 }]);
  });

  test('resend rotates the token (old link 404) and resets expiry; revoke/resend need pending', async () => {
    const ws = await makeWorkspace('alice');
    const first = await invite(ws.id, 'alice', fresh('r'));
    await adminSql(`update workspace_invitations set expires_at = now() + interval '1 day' where id=$1`, [first.invitation.id]);
    mailerSpy.send.mockClear();
    const re = await as('alice').post(`/v1/workspaces/${ws.id}/invitations/${first.invitation.id}/resend`);
    expect(re.status).toBe(200);
    expect(re.body).toMatchObject({ invitation: { id: first.invitation.id, state: 'pending' }, emailSent: true });
    expect(re.body.link).not.toBe(first.link);
    expect(mailerSpy.send).toHaveBeenCalledWith(fresh('r'), re.body.link);
    const [{ ttl }] = await adminSql<{ ttl: boolean }>(`select expires_at > now() + interval '6 days 23 hours' as ttl from workspace_invitations where id=$1`, [first.invitation.id]);
    expect(ttl).toBe(true);
    expect((await http().get(`/v1/invitations/${tokenOf(first.link)}`)).status).toBe(404);
    expect((await http().get(`/v1/invitations/${tokenOf(re.body.link)}`)).body.state).toBe('pending');
    expect((await as('alice').post(`/v1/workspaces/${ws.id}/invitations/${first.invitation.id}/revoke`)).status).toBe(200);
    expect((await as('alice').post(`/v1/workspaces/${ws.id}/invitations/${first.invitation.id}/resend`)).body.code).toBe('not_pending');
    expect((await as('alice').post(`/v1/workspaces/${ws.id}/invitations/${first.invitation.id}/revoke`)).body.code).toBe('not_pending');
    expect((await as('alice').post(`/v1/workspaces/${ws.id}/invitations/${randomUUID()}/revoke`)).body.code).toBe('not_found');
    const audit = await adminSql<{ action: string }>(`select action from audit_log where workspace_id=$1 and action like 'invitation.%' order by created_at`, [ws.id]);
    expect(audit.map((x) => x.action)).toEqual(['invitation.create', 'invitation.resend', 'invitation.revoke']);
  });

  test('invitation routes need invite_members (denied and audited)', async () => {
    const ws = await makeWorkspace('alice', { carol: 'member' });
    const r = await as('carol').get(`/v1/workspaces/${ws.id}/invitations`);
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ code: 'missing_permission', details: { permission: 'invite_members' } });
    expect((await as('carol').post(`/v1/workspaces/${ws.id}/invitations`).send({ emails: [fresh('q')], role: 'member', roleKeys: [], attributes: {} })).status).toBe(403);
    expect(await adminSql(`select action from audit_log where workspace_id=$1 and action like 'denied.%'`, [ws.id])).toEqual([{ action: 'denied.invitation.create' }]);
  });

  test.todo('create and resend are rate-limited per caller (pending N RateLimitService)');
});
