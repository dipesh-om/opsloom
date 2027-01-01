import { randomUUID } from 'node:crypto';
import { parseEnv } from '../../src/config/env';
import { createVerifiedUser } from '../../src/modules/identity/create-user';
import { identityKeyInitConfig, type IdentityConfig } from '../../src/modules/identity/identity.config';
import { createTestApp, type TestApp } from '../support/app';
import { adminClient, adminSql } from '../support/db';

// The first-admin operator tool (createVerifiedUser behind src/cli/create-user.ts): one verified email + password account
// with no invitation and no mail, only against a local database, and the password never comes back.
const AUTH_DB_URL = process.env.AUTH_DB_URL ?? 'postgresql://wb_auth:wb_auth_local@127.0.0.1:55322/postgres';
const SECRET = process.env.BETTER_AUTH_SECRET ?? 'wb-test-better-auth-secret-0123456789abcdef';
const ORIGIN = process.env.BUILDER_URL ?? 'http://127.0.0.1:3001';
const RUN = randomUUID().slice(0, 8);
const PASSWORD = 'first-admin-pass-1';

describe('[security] first-admin operator tool', () => {
  let t: TestApp;
  let cfg: IdentityConfig;
  const email = `first.admin.${RUN}@example.com`;

  beforeAll(async () => {
    await adminSql('delete from identity.rate_limits');
    const env = { BETTER_AUTH_SECRET: SECRET, AUTH_DB_URL, SMTP_URL: undefined, MAIL_FROM: undefined, SMTP_ALLOW_PLAINTEXT: undefined, AUTH_JWT_ISSUER: process.env.AUTH_JWT_ISSUER };
    t = await createTestApp({ env });
    cfg = identityKeyInitConfig(parseEnv({ ...process.env, BETTER_AUTH_SECRET: SECRET, AUTH_DB_URL, IDENTITY_KEY_INIT: 'true' }))!;
  });
  afterAll(async () => {
    await adminSql('delete from identity.users where email = $1', [email]);
    await t?.close();
  });

  test('refuses a database that is not local, a short password and a bad address, and creates nothing', async () => {
    const remote = await createVerifiedUser({ ...cfg, dbUrl: 'postgresql://wb_auth:secret@db.example.com:5432/postgres' }, { email, name: 'A', password: PASSWORD });
    expect(remote).toMatchObject({ code: 1, message: expect.stringContaining('not a local database') });
    expect(JSON.stringify(remote)).not.toContain('secret');
    expect(await createVerifiedUser(cfg, { email, name: 'A', password: 'short' })).toMatchObject({ code: 1 });
    expect(await createVerifiedUser(cfg, { email: 'nope', name: 'A', password: PASSWORD })).toMatchObject({ code: 1 });
    expect(await adminSql('select 1 from identity.users where email = $1', [email])).toHaveLength(0);
  });

  test('creates a verified account that signs in with the password, with a profile; the password is never returned', async () => {
    const r = await createVerifiedUser(cfg, { email: email.toUpperCase(), name: 'First Admin', password: PASSWORD });
    expect(r.code).toBe(0);
    expect(JSON.stringify(r)).not.toContain(PASSWORD);
    const [u] = await adminSql<{ id: string; email_verified: boolean }>('select id, email_verified from identity.users where email = $1', [email]);
    expect(u.email_verified).toBe(true);
    expect(await adminSql('select 1 from public.profiles where id = $1', [u.id])).toHaveLength(1);
    const inn = await t.http.post('/v1/auth/sign-in/email').set('Origin', ORIGIN).set('x-forwarded-for', '198.51.100.201').send({ email, password: PASSWORD });
    expect(inn.status).toBe(200);
    // the password is stored hashed
    const [a] = await adminSql<{ password: string }>(`select password from identity.accounts where user_id = $1 and provider_id = 'credential'`, [u.id]);
    expect(a.password).not.toContain(PASSWORD);
  });

  test('an address that already has an account: exit 3, or 0 with --if-missing when it is verified (a rerun is safe)', async () => {
    expect(await createVerifiedUser(cfg, { email, name: 'Again', password: PASSWORD })).toMatchObject({ code: 3, message: expect.stringContaining('already exists') });
    expect(await createVerifiedUser(cfg, { email, name: 'Again', password: 'another-pass-99', ifMissing: true })).toMatchObject({ code: 0 });
    expect(await adminSql('select 1 from identity.users where email = $1', [email])).toHaveLength(1);
    // the rerun did not change the password
    expect((await t.http.post('/v1/auth/sign-in/email').set('Origin', ORIGIN).set('x-forwarded-for', '198.51.100.202').send({ email, password: PASSWORD })).status).toBe(200);
    // an unverified account is not "already provisioned"
    await adminSql('update identity.users set email_verified = false where email = $1', [email]);
    expect(await createVerifiedUser(cfg, { email, name: 'Again', password: PASSWORD, ifMissing: true })).toMatchObject({ code: 1 });
  });

  test('a database that stops answering ends as a refusal naming the step, inside the deadline (it never waits for the runner timeout)', async () => {
    const lock = await adminClient();
    try {
      await lock.query('begin');
      await lock.query('lock table identity.users in access exclusive mode');
      const started = Date.now();
      const r = await createVerifiedUser(cfg, { email: `stalled.${RUN}@example.com`, name: 'S', password: PASSWORD }, process.env, { deadlineMs: 2_000 });
      expect(r).toMatchObject({ code: 1, message: expect.stringMatching(/did not answer within 2 s \(while .+\)/) });
      expect(Date.now() - started).toBeLessThan(15_000);
    } finally {
      await lock.query('rollback').catch(() => undefined);
      lock.release();
    }
    expect(await adminSql('select 1 from identity.users where email = $1', [`stalled.${RUN}@example.com`])).toHaveLength(0);
  });

  test('refuses a connection that is a superuser or not wb_auth, and creates nothing', async () => {
    const other = `refused.${RUN}@example.com`;
    const admin = new URL(cfg.dbUrl);
    admin.username = 'postgres';
    admin.password = 'postgres';
    const service = new URL(cfg.dbUrl);
    service.username = 'wb_service';
    service.password = 'wb_service_local';
    for (const url of [admin.toString(), service.toString()]) {
      const r = await createVerifiedUser({ ...cfg, dbUrl: url }, { email: other, name: 'X', password: PASSWORD });
      expect(r).toMatchObject({ code: 1 });
      expect(r.message).not.toContain('postgres:postgres');
    }
    expect(await adminSql('select 1 from identity.users where email = $1', [other])).toHaveLength(0);
  });
});
