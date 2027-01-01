import { LogSender } from '../../src/modules/integrations/channels/sender.port';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql, closeAdminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { http } from '../support/http';
import { base, bearer, openBatch, openImport, useWorkspace } from '../support/migration-import';

// MEM-B5: a person the members route made can sign in by phone with a texted code, and a number that was not migrated gets no account.
// `CHANNEL_SENDER=log` is set explicitly: unset does not select it (the sender fails closed).
const AUTH_DB_URL = process.env.AUTH_DB_URL ?? 'postgresql://wb_auth:wb_auth_local@127.0.0.1:55322/postgres';
const SECRET = process.env.BETTER_AUTH_SECRET ?? 'wb-test-better-auth-secret-0123456789abcdef';
const ORIGIN = process.env.BUILDER_URL ?? 'http://127.0.0.1:3001';
const SEND = '/v1/auth/phone-number/send-otp';
const VERIFY = '/v1/auth/phone-number/verify';

jest.setTimeout(300_000);

describe('[security] [migration] a migrated member signs in by phone', () => {
  let t: TestApp;
  let sends: jest.SpyInstance;
  let ws: string;
  const rand = (): string => `+91955501${String(Math.floor(Math.random() * 10_000)).padStart(4, '0')}`;
  const [migrated, stranger] = [rand(), rand()];

  beforeAll(async () => {
    process.env.CHANNEL_SENDER = 'log';
    sends = jest.spyOn(LogSender.prototype, 'send');
    await adminSql('delete from identity.rate_limits');
    t = await createTestApp({ env: { BETTER_AUTH_SECRET: SECRET, AUTH_DB_URL, AUTH_JWT_ISSUER: process.env.AUTH_JWT_ISSUER } });
    ws = (await makeWorkspace('alice')).id;
    useWorkspace(ws);
    await openImport();
  });
  afterAll(async () => {
    sends.mockRestore();
    await dropCreatedWorkspaces();
    const ids = (await adminSql<{ id: string }>('select id from identity.users where phone_number = any($1::text[])', [[migrated, stranger]])).map((r) => r.id);
    if (ids.length) {
      await adminSql('delete from identity.sessions where user_id = any($1::uuid[])', [ids]);
      await adminSql('delete from identity.users where id = any($1::uuid[])', [ids]);
    }
    await adminSql('delete from identity.phone_otps where phone = any($1::text[])', [[migrated, stranger]]);
    await t?.close();
    await closeAdminSql();
    delete process.env.CHANNEL_SENDER;
  });

  const texts = (phone: string): string[] => sends.mock.calls.filter(([m]) => m.to === phone).map(([m]) => m.body as string);
  const codeOf = async (phone: string): Promise<string> => {
    for (let i = 0; i < 80 && texts(phone).length < 1; i++) await new Promise((r) => setTimeout(r, 25));
    return /^(\d{6}) /.exec(texts(phone)[0] ?? '')?.[1] ?? '';
  };

  test('the code is texted, verifies, and the session lists the workspace', async () => {
    const batch = await openBatch('members');
    const r = await http().post(`${base()}/batches/${batch}/members`).set(bearer()).send({ rows: [{ key: `sign-${migrated.slice(-7)}`, phone: migrated, name: 'Signs In' }] });
    expect(r.status).toBe(200);
    expect(r.body.results[0].status).toBe('inserted');

    const ip = '203.0.113.202';
    expect((await t.http.post(SEND).set('Origin', ORIGIN).set('x-forwarded-for', ip).send({ phoneNumber: migrated })).status).toBe(200);
    const code = await codeOf(migrated);
    expect(code).toMatch(/^\d{6}$/);
    const ok = await t.http.post(VERIFY).set('Origin', ORIGIN).set('x-forwarded-for', ip).send({ phoneNumber: migrated, code });
    expect(ok.status).toBe(200);
    const cookie = ((ok.headers['set-cookie'] as unknown as string[]) ?? []).find((c) => c.startsWith('wb.session_token='))?.split(';')[0] ?? '';
    expect(cookie).not.toBe('');
    const token = (await t.http.get('/v1/auth/token').set('Cookie', cookie)).body.token as string;
    expect(token).toEqual(expect.any(String));
    const list = await t.http.get('/v1/workspaces').set('authorization', `Bearer ${token}`);
    expect(list.status).toBe(200);
    expect((list.body as { id: string }[]).map((w) => w.id)).toContain(ws);
  });

  test('a number that was not migrated gets no code and no account', async () => {
    const ip = '203.0.113.203';
    await t.http.post(SEND).set('Origin', ORIGIN).set('x-forwarded-for', ip).send({ phoneNumber: stranger });
    await new Promise((r) => setTimeout(r, 300));
    expect(texts(stranger)).toHaveLength(0);
    expect(await adminSql('select 1 from identity.users where phone_number = $1', [stranger])).toHaveLength(0);
  });
});
