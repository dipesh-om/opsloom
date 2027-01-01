import { Kysely, PostgresDialect } from 'kysely';
import { Pool } from 'pg';
import type { DB } from '../../src/db/schema.generated';
import { linkOrCreateUser } from '../../src/modules/identity/link-or-create-user';
import { LogSender } from '../../src/modules/integrations/channels/sender.port';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';

// (WXI-H4, open check Q2) A person created by the helper has no password, no verified flag and no invitation. The first sign-in has to
// work through the normal route: a one-time code texted to the phone. If an unverified phone blocked it, the helper would have to create the
// person with phone_number_verified = true.
const AUTH_DB_URL = process.env.AUTH_DB_URL ?? 'postgresql://wb_auth:wb_auth_local@127.0.0.1:55322/postgres';
const SECRET = process.env.BETTER_AUTH_SECRET ?? 'wb-test-better-auth-secret-0123456789abcdef';
const ORIGIN = process.env.BUILDER_URL ?? 'http://127.0.0.1:3001';
const WS = 'acacacac-0000-0000-0000-000000000001';
const SEND = '/v1/auth/phone-number/send-otp';
const VERIFY = '/v1/auth/phone-number/verify';

describe('[security] a person created by link_or_create_user can sign in by code', () => {
  let t: TestApp;
  let sends: jest.SpyInstance;
  let db: Kysely<DB>;
  let pool: Pool;
  const made: string[] = [];
  const phone = `+9197${String(10_000_000 + Math.floor(Math.random() * 89_000_000))}`;

  beforeAll(async () => {
    process.env.CHANNEL_SENDER = 'log';
    sends = jest.spyOn(LogSender.prototype, 'send');
    await adminSql('delete from identity.rate_limits');
    t = await createTestApp({ env: { BETTER_AUTH_SECRET: SECRET, AUTH_DB_URL, AUTH_JWT_ISSUER: process.env.AUTH_JWT_ISSUER } });
    pool = new Pool({ connectionString: process.env.DATABASE_URL_DIRECT, max: 2 });
    db = new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
  });
  afterAll(async () => {
    sends.mockRestore();
    if (made.length) {
      await adminSql('delete from identity.sessions where user_id = any($1::uuid[])', [made]);
      await adminSql('delete from identity.users where id = any($1::uuid[])', [made]);
    }
    await adminSql('delete from identity.phone_otps where phone = $1', [phone]);
    await db?.destroy();
    await t?.close();
    delete process.env.CHANNEL_SENDER;
  });

  const texts = (): string[] => sends.mock.calls.filter(([m]) => m.to === phone).map(([m]) => m.body as string);
  const code = async (): Promise<string> => {
    for (let i = 0; i < 80 && texts().length < 1; i++) await new Promise((r) => setTimeout(r, 25));
    return /^(\d{6}) /.exec(texts()[0] ?? '')?.[1] ?? '';
  };

  it('is texted a code, verifies it with no invitation, and gets a session', async () => {
    const r = await db.transaction().execute((tx) => linkOrCreateUser(tx, WS, { phone, name: 'Created By Gate' }));
    expect(r.outcome).toBe('created');
    if (r.outcome !== 'created') return;
    made.push(r.userId);
    const [before] = await adminSql<{ email_verified: boolean; phone_number_verified: boolean }>('select email_verified, phone_number_verified from identity.users where id = $1', [r.userId]);
    expect(before).toEqual({ email_verified: false, phone_number_verified: false });

    const ip = '203.0.113.201';
    const send = await t.http.post(SEND).set('Origin', ORIGIN).set('x-forwarded-for', ip).send({ phoneNumber: phone });
    expect(send.status).toBe(200);
    const otp = await code();
    expect(otp).toMatch(/^\d{6}$/); // the number has an account, so the code was texted
    const ok = await t.http.post(VERIFY).set('Origin', ORIGIN).set('x-forwarded-for', ip).send({ phoneNumber: phone, code: otp });
    expect(ok.status).toBe(200);
    const cookie = ((ok.headers['set-cookie'] as unknown as string[]) ?? []).find((c) => c.startsWith('wb.session_token='))?.split(';')[0] ?? '';
    expect(cookie).not.toBe('');
    expect((await t.http.get('/v1/auth/token').set('Cookie', cookie)).body.token).toEqual(expect.any(String));
    // the same person, not a second one: the code signed in to the account the helper made
    expect(await adminSql('select 1 from identity.users where phone_number = $1', [phone])).toHaveLength(1);
    expect((await adminSql<{ id: string }>('select user_id as id from identity.sessions where user_id = $1', [r.userId])).length).toBeGreaterThan(0);
  });
});
