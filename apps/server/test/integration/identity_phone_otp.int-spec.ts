import { randomInt } from 'node:crypto';
import { LogSender } from '../../src/modules/integrations/channels/sender.port';
import { phoneEmail } from '../../src/modules/identity/phone';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { as } from '../support/http';
import { deleteInvites, seedInvite } from '../support/invite-signup';

// CE-A1: phone + OTP sign-in through the channel sender port (CHANNEL_SENDER=log, the mock). The code is read from the message the
// mock was handed (the database only holds an HMAC of it).
const AUTH_DB_URL = process.env.AUTH_DB_URL ?? 'postgresql://wb_auth:wb_auth_local@127.0.0.1:55322/postgres';
const SECRET = process.env.BETTER_AUTH_SECRET ?? 'wb-test-better-auth-secret-0123456789abcdef';
const ORIGIN = process.env.BUILDER_URL ?? 'http://127.0.0.1:3001';
const WS = 'acacacac-0000-0000-0000-000000000001';
let ipSeq = 40;
const ip = (): string => `203.0.113.${++ipSeq}`;
const newPhone = (): string => `+9198${randomInt(10_000_000, 99_999_999)}`;
const VERIFY = '/v1/auth/phone-number/verify';
const SEND = '/v1/auth/phone-number/send-otp';

describe('[security] phone + OTP sign-in', () => {
  let t: TestApp;
  let sends: jest.SpyInstance;
  const phones: string[] = [];

  beforeAll(async () => {
    process.env.CHANNEL_SENDER = 'log';
    sends = jest.spyOn(LogSender.prototype, 'send');
    await adminSql('delete from identity.rate_limits');
    await adminSql(`delete from public.audit_log where action in ('invitation.create', 'invitation.resend') and data ->> 'email' like '***%'`); // earlier runs' texts count towards the hourly budget
    t = await createTestApp({ env: { BETTER_AUTH_SECRET: SECRET, AUTH_DB_URL, AUTH_JWT_ISSUER: process.env.AUTH_JWT_ISSUER } });
  });
  afterAll(async () => {
    sends.mockRestore();
    await adminSql(`delete from public.audit_log where action in ('invitation.create', 'invitation.resend') and data ->> 'email' like '***%'`);
    await adminSql(`delete from public.workspace_invitations where email like 'p%@phone.invalid'`);
    if (phones.length) {
      await adminSql('delete from public.workspace_members where user_id in (select id from identity.users where phone_number = any($1::text[]))', [phones]);
      await adminSql('delete from identity.users where phone_number = any($1::text[])', [phones]);
      await adminSql('delete from identity.phone_otps where phone = any($1::text[])', [phones]);
    }
    await t?.close();
    delete process.env.CHANNEL_SENDER;
  });

  const post = (path: string, body: object, headers: Record<string, string> = {}, from = ip()) =>
    t.http.post(path).set('Origin', ORIGIN).set('x-forwarded-for', from).set(headers).send(body);
  /** The texts handed to the sender for `phone`, oldest first (delivery runs after the reply, so wait for the one we expect). */
  const texts = (phone: string): string[] => sends.mock.calls.filter(([m]) => m.to === phone).map(([m]) => m.body as string);
  const codeOf = async (phone: string, nth = 1): Promise<string> => {
    for (let i = 0; i < 80 && texts(phone).length < nth; i++) await new Promise((r) => setTimeout(r, 25));
    return /^(\d{6}) /.exec(texts(phone)[nth - 1] ?? '')?.[1] ?? '';
  };
  const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 200)); // send-otp does its work after the reply
  const wrongOf = (code: string): string => (code === '000000' ? '111111' : '000000');
  const invitePhone = async (): Promise<{ phone: string; token: string }> => {
    const phone = newPhone();
    phones.push(phone);
    return { phone, token: await seedInvite(phoneEmail(phone)) };
  };
  const signIn = async (phone: string, token?: string) => {
    const before = texts(phone).length;
    await post(SEND, { phoneNumber: phone });
    return post(VERIFY, { phoneNumber: phone, code: await codeOf(phone, before + 1) }, token ? { 'x-invite-token': token } : {});
  };

  test('an invited number: code texted, wrong code refused, the right one signs in and creates a verified phone-only account', async () => {
    const { phone, token } = await invitePhone();
    expect((await post(SEND, { phoneNumber: phone })).status).toBe(200);
    const code = await codeOf(phone);
    expect(code).toMatch(/^\d{6}$/);
    expect((await post(VERIFY, { phoneNumber: phone, code: wrongOf(code) }, { 'x-invite-token': token })).status).toBe(400);
    const ok = await post(VERIFY, { phoneNumber: phone, code }, { 'x-invite-token': token });
    expect(ok.status).toBe(200);
    const [u] = await adminSql<{ email: string; email_verified: boolean; phone_number_verified: boolean }>(
      'select email, email_verified, phone_number_verified from identity.users where phone_number = $1',
      [phone],
    );
    expect(u).toEqual({ email: phoneEmail(phone), email_verified: true, phone_number_verified: true });
    const cookie = ((ok.headers['set-cookie'] as unknown as string[]) ?? []).find((c) => c.startsWith('wb.session_token='))?.split(';')[0] ?? '';
    expect((await t.http.get('/v1/auth/token').set('Cookie', cookie)).body.token).toEqual(expect.any(String));
  });

  test('the code is never stored in clear text, and the plugin\'s own code table is not used', async () => {
    const { phone, token } = await invitePhone();
    await post(SEND, { phoneNumber: phone });
    const code = await codeOf(phone);
    const [row] = await adminSql<Record<string, unknown>>('select * from identity.phone_otps where phone = $1', [phone]);
    expect(JSON.stringify(row)).not.toContain(code);
    expect(row.code_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(await adminSql('select 1 from identity.verifications where identifier = $1', [phone])).toHaveLength(0);
    expect((await post(VERIFY, { phoneNumber: phone, code }, { 'x-invite-token': token })).status).toBe(200);
    const [spent] = await adminSql<{ code_hash: string | null }>('select code_hash from identity.phone_otps where phone = $1', [phone]);
    expect(spent.code_hash).toBeNull();
  });

  test('a code is single-use, and two concurrent verifies of it let exactly one through', async () => {
    const { phone, token } = await invitePhone();
    await post(SEND, { phoneNumber: phone });
    const code = await codeOf(phone);
    const both = await Promise.all([1, 2].map(() => post(VERIFY, { phoneNumber: phone, code }, { 'x-invite-token': token })));
    expect(both.map((r) => r.status).sort()).toEqual([200, 400]);
    expect((await post(VERIFY, { phoneNumber: phone, code }, { 'x-invite-token': token })).status).toBe(400); // replay
  });

  test('an existing account signs in again without any invite token', async () => {
    const { phone, token } = await invitePhone();
    expect((await signIn(phone, token)).status).toBe(200);
    expect((await signIn(phone)).status).toBe(200);
  });

  test('verify gives one answer for a known and an unknown number, a wrong, an expired and a missing code', async () => {
    const known = await invitePhone();
    const unknown = newPhone();
    await post(SEND, { phoneNumber: known.phone });
    const code = await codeOf(known.phone);
    const a = await post(VERIFY, { phoneNumber: known.phone, code: wrongOf(code) }, { 'x-invite-token': known.token });
    const b = await post(VERIFY, { phoneNumber: unknown, code: '123456' });
    expect(a.status).toBe(400);
    expect({ status: b.status, body: b.body }).toEqual({ status: a.status, body: a.body });
    await adminSql(`update identity.phone_otps set expires_at = now() - interval '1 second' where phone = $1`, [known.phone]);
    const c = await post(VERIFY, { phoneNumber: known.phone, code }, { 'x-invite-token': known.token });
    expect({ status: c.status, body: c.body }).toEqual({ status: a.status, body: a.body });
  });

  test('a number nobody invited gets the same send answer as an invited one, and nothing is stored or texted', async () => {
    const phone = newPhone();
    phones.push(phone);
    const res = await post(SEND, { phoneNumber: phone });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ message: 'code sent' });
    await settle();
    expect(await adminSql('select 1 from identity.phone_otps where phone = $1', [phone])).toHaveLength(0);
    expect(texts(phone)).toHaveLength(0);
  });

  test('a malformed number is refused before anything is stored', async () => {
    for (const bad of ['9000000008', '+0123456789', '+91 90000 0008', '+12']) expect((await post(SEND, { phoneNumber: bad })).status).toBe(400);
  });

  test('the plugin\'s password-reset and phone-password routes are closed: no silent code guessing', async () => {
    const { phone } = await invitePhone();
    for (const [path, body] of [
      ['/v1/auth/phone-number/request-password-reset', { phoneNumber: phone }],
      ['/v1/auth/phone-number/reset-password', { phoneNumber: phone, otp: '123456', newPassword: 'a-long-password-1' }],
      ['/v1/auth/sign-in/phone-number', { phoneNumber: phone, password: 'a-long-password-1' }],
    ] as const) {
      expect((await post(path, body)).status).toBe(404);
    }
    for (const path of ['/v1/auth/phone-number/request-password-reset/', '/v1/auth/Phone-Number/Request-Password-Reset', '/v1/auth//phone-number/reset-password', '/v1/auth/sign-in/phone-number/', '/v1/auth/phone-number/request-password-reset?x=1']) {
      const r = await post(path, { phoneNumber: phone, password: 'a-long-password-1', otp: '123456', newPassword: 'a-long-password-1' });
      expect([404, 400]).toContain(r.status);
    }
    await settle();
    expect(await adminSql('select 1 from identity.phone_otps where phone = $1', [phone])).toHaveLength(0);
    expect((await post(VERIFY, { phoneNumber: phone, code: '123456', updatePhoneNumber: true })).status).toBe(400);
    expect((await post(VERIFY, { phoneNumber: phone, code: '123456', disableSession: true })).status).toBe(400);
  });

  test('three wrong tries kill the code, even for the right one after', async () => {
    const { phone, token } = await invitePhone();
    await post(SEND, { phoneNumber: phone });
    const code = await codeOf(phone);
    for (let i = 0; i < 3; i++) await post(VERIFY, { phoneNumber: phone, code: wrongOf(code) }, { 'x-invite-token': token });
    expect((await post(VERIFY, { phoneNumber: phone, code }, { 'x-invite-token': token })).status).toBe(400);
    expect(await adminSql('select 1 from identity.users where phone_number = $1', [phone])).toHaveLength(0);
  });

  test('guessing across new codes and client addresses locks the number; sends are capped per number', async () => {
    const { phone, token } = await invitePhone();
    await post(SEND, { phoneNumber: phone });
    const first = await codeOf(phone, 1);
    for (let i = 0; i < 3; i++) await post(VERIFY, { phoneNumber: phone, code: wrongOf(first) }, { 'x-invite-token': token });
    await post(SEND, { phoneNumber: phone }); // a new code with a new try budget, from another address
    const second = await codeOf(phone, 2);
    for (let i = 0; i < 2; i++) await post(VERIFY, { phoneNumber: phone, code: wrongOf(second) }, { 'x-invite-token': token }); // 5th failure: locked
    expect((await post(VERIFY, { phoneNumber: phone, code: second }, { 'x-invite-token': token })).status).toBe(400); // even the right code
    for (let i = 0; i < 3; i++) await post(SEND, { phoneNumber: phone });
    await settle();
    expect(texts(phone)).toHaveLength(2); // the locked number is texted no more
    expect(await adminSql('select 1 from identity.users where phone_number = $1', [phone])).toHaveLength(0);
  });

  test('a number can be sent at most 3 codes per window, whatever the client address', async () => {
    const { phone } = await invitePhone();
    for (let i = 0; i < 5; i++) expect((await post(SEND, { phoneNumber: phone })).body).toEqual({ message: 'code sent' });
    await codeOf(phone, 3);
    await new Promise((r) => setTimeout(r, 100));
    expect(texts(phone)).toHaveLength(3);
  });

  test('no account is made without the number\'s own invitation: no token, a token for another number, a revoked one', async () => {
    const { phone, token } = await invitePhone();
    const other = await invitePhone();
    await post(SEND, { phoneNumber: phone });
    const code = await codeOf(phone);
    expect((await post(VERIFY, { phoneNumber: phone, code })).status).not.toBe(200);
    await post(SEND, { phoneNumber: phone });
    const again = await codeOf(phone, 2);
    expect((await post(VERIFY, { phoneNumber: phone, code: again }, { 'x-invite-token': other.token })).status).not.toBe(200);
    await adminSql('update public.workspace_invitations set revoked_at = now() where email = $1', [phoneEmail(phone)]);
    expect((await post(VERIFY, { phoneNumber: phone, code: again }, { 'x-invite-token': token })).status).not.toBe(200);
    expect(await adminSql('select 1 from identity.users where phone_number = $1', [phone])).toHaveLength(0);
  });

  test('send-otp is rate limited per client', async () => {
    const from = ip();
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) statuses.push((await post(SEND, { phoneNumber: newPhone() }, {}, from)).status);
    expect(statuses.slice(0, 10).every((s) => s === 200)).toBe(true);
    expect(statuses).toContain(429);
  });

  test('a phone-shaped email cannot be invited or signed up by email', async () => {
    const addr = phoneEmail(newPhone());
    const r = await as('carol').post(`/v1/workspaces/${WS}/invitations`).send({ emails: [addr], role: 'member', roleKeys: [], attributes: {} });
    expect(r.status).toBe(422);
    const token = await seedInvite(addr);
    const up = await post('/v1/auth/sign-up/email', { email: addr, password: 'a-long-password-1', name: 'x' }, { 'x-invite-token': token });
    expect(up.status).toBe(403);
    expect(await adminSql('select 1 from identity.users where email = $1', [addr])).toHaveLength(0);
  });

  test('a phone-only member can be invited by number: stored under the synthetic address, the link is texted, the audit names only the last 4 digits', async () => {
    const phone = newPhone();
    phones.push(phone);
    const r = await as('carol').post(`/v1/workspaces/${WS}/invitations`).send({ phones: [phone], role: 'member', roleKeys: [], attributes: {} });
    expect(r.status).toBe(201);
    expect(r.body[0].invitation.email).toBe(phoneEmail(phone));
    expect(r.body[0].emailSent).toBe(true); // texted through the mock sender
    expect(texts(phone)[0]).toContain('/invite/');
    const audit = await adminSql<{ data: { email: string } }>(`select data from public.audit_log where target_id = $1 and action = 'invitation.create'`, [r.body[0].invitation.id]);
    expect(audit[0].data.email).toBe(`***${phone.slice(-4)}`);
    const token = (r.body[0].link as string).split('/').pop() as string;
    expect((await signIn(phone, token)).status).toBe(200);
    // neither list given: refused
    expect((await as('carol').post(`/v1/workspaces/${WS}/invitations`).send({ role: 'member', roleKeys: [], attributes: {} })).status).toBe(422);
  });

  describe('one number, and only Indian mobiles (wb#32)', () => {
    const typed = (p: string): string => `+91 0${p.slice(3, 8)}-${p.slice(8)}`; // +91 098xxx-xxxxx: the same number as people write it

    test('a number typed with a trunk zero and separators is the same account and the same code budget', async () => {
      const { phone, token } = await invitePhone();
      for (const p of [phone, typed(phone), `+910${phone.slice(3)}`, typed(phone)]) expect((await post(SEND, { phoneNumber: p })).body).toEqual({ message: 'code sent' });
      const code = await codeOf(phone, 3);
      await settle();
      expect(texts(phone)).toHaveLength(3); // the fourth is over the one budget
      expect((await post(VERIFY, { phoneNumber: typed(phone), code }, { 'x-invite-token': token })).status).toBe(200);
      expect(await adminSql('select email from identity.users where phone_number = $1', [phone])).toEqual([{ email: phoneEmail(phone) }]);
    });

    test('a number of another country or a landline is refused before anything is looked up or texted', async () => {
      const before = sends.mock.calls.length;
      for (const p of ['+14155550123', '+91' + '1123456789']) {
        const r = await post(SEND, { phoneNumber: p });
        expect([r.status, r.body.message]).toEqual([400, 'invalid_phone_number']);
      }
      await settle();
      expect(sends.mock.calls.length).toBe(before);
    });

    test('an invitation: two spellings of one number are one invitation and one text; another country is a 422', async () => {
      const phone = newPhone();
      phones.push(phone);
      const invite = (list: string[]) => as('carol').post(`/v1/workspaces/${WS}/invitations`).send({ phones: list, role: 'member', roleKeys: [], attributes: {} });
      const r = await invite([phone, typed(phone)]);
      expect([r.status, r.body.length, r.body[0]?.invitation.email]).toEqual([201, 1, phoneEmail(phone)]);
      expect(texts(phone)).toHaveLength(1);
      expect((await invite(['+14155550123'])).status).toBe(422);
    });
  });

  describe('SMS budget of phone invitations', () => {
    const reset = () => adminSql(`delete from public.audit_log where action in ('invitation.create', 'invitation.resend') and data ->> 'email' like '***%'`);
    const invite = (user: 'carol' | 'alice', list: string[]) =>
      as(user).post(`/v1/workspaces/${WS}/invitations`).send({ phones: list, role: 'member', roleKeys: [], attributes: {} });
    const batch = (n: number): string[] => {
      const list = Array.from({ length: n }, newPhone);
      phones.push(...list);
      return list;
    };
    beforeEach(async () => {
      await adminSql(`delete from public.workspace_invitations where email like 'p%@phone.invalid'`);
      await reset();
    });

    test('more than 20 an hour per inviter is refused, and a resend within 10 minutes too', async () => {
      const ok = await invite('carol', batch(20));
      expect(ok.status).toBe(201);
      expect((await invite('carol', batch(1))).status).toBe(429);
      expect((await as('carol').post(`/v1/workspaces/${WS}/invitations/${ok.body[0].invitation.id}/resend`).send({})).status).toBe(429);
    });

    test('resends count in the same hourly budget', async () => {
      const ok = await invite('carol', batch(19));
      expect(ok.status).toBe(201);
      const id = ok.body[0].invitation.id as string;
      const past = () => adminSql(`update public.workspace_invitations set expires_at = now() + interval '6 days' where id = $1`, [id]);
      await past();
      expect((await as('carol').post(`/v1/workspaces/${WS}/invitations/${id}/resend`).send({})).status).toBe(200); // the 20th text
      await past();
      const over = await as('carol').post(`/v1/workspaces/${WS}/invitations/${id}/resend`).send({});
      expect(over.status).toBe(429);
      expect(over.body.message).toContain('hour');
    });

    test('parallel creates cannot each spend the whole budget', async () => {
      const results = await Promise.all([0, 1, 2, 3, 4].map(() => invite('carol', batch(10))));
      expect(results.map((r) => r.status).sort()).toEqual([201, 201, 429, 429, 429]);
      const [{ n }] = await adminSql<{ n: string }>(`select count(*) as n from public.audit_log where action = 'invitation.create' and data ->> 'email' like '***%'`);
      expect(Number(n)).toBe(20);
    });

    test('the workspace as a whole is capped at 50 an hour', async () => {
      await adminSql(
        `insert into public.audit_log (workspace_id, actor_id, action, data) select $1, null, 'invitation.create', '{"email":"***0000"}'::jsonb from generate_series(1, 45)`,
        [WS],
      );
      expect((await invite('carol', batch(10))).status).toBe(429); // 45 + 10 > 50, though carol herself is far under 20
      expect((await invite('carol', batch(5))).status).toBe(201);
    });

    test('email invitations do not use the SMS budget', async () => {
      await invite('carol', batch(20));
      const r = await as('carol').post(`/v1/workspaces/${WS}/invitations`).send({ emails: [`budget.${Date.now()}@example.com`], role: 'member', roleKeys: [], attributes: {} });
      expect(r.status).toBe(201);
      await adminSql(`delete from public.workspace_invitations where email like 'budget.%@example.com'`);
    });
  });
});

describe('[security] phone + OTP without an SMS sender', () => {
  let t: TestApp;
  beforeAll(async () => {
    delete process.env.CHANNEL_SENDER;
    t = await createTestApp({ env: { BETTER_AUTH_SECRET: SECRET, AUTH_DB_URL, AUTH_JWT_ISSUER: process.env.AUTH_JWT_ISSUER } });
  });
  afterAll(async () => t?.close());

  test('fails closed: 503 for every number, nothing stored (a caller never believes a code was sent)', async () => {
    const phone = newPhone();
    const res = await t.http.post(SEND).set('Origin', ORIGIN).set('x-forwarded-for', ip()).send({ phoneNumber: phone });
    expect(res.status).toBe(503);
    expect(await adminSql('select 1 from identity.phone_otps where phone = $1', [phone])).toHaveLength(0);
  });
});
