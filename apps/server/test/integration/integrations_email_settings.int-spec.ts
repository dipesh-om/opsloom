import { EmailSettingsSchema } from '@wb/types';
import { CHANNEL_SENDER, type ChannelSender, type SenderMessage, type SendResult } from '../../src/modules/integrations/channels/sender.port';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { as } from '../support/http';

class EmailSender implements ChannelSender {
  supports(c: string): boolean {
    return c === 'email';
  }
  adapter(): 'smtp' {
    return 'smtp';
  }
  async send(_m: SenderMessage): Promise<SendResult> {
    return { status: 'sent', providerMessageId: 'p' };
  }
}

const CANARY = 'canary-pw-7Hq2Zx9-DO-NOT-LEAK';
const CANARY2 = 'canary-pw-second-4Kd8Lm1';
const put = { host: 'smtp.relay-example.com', port: 587, security: 'starttls', username: 'AKIAIOSFODNN7EXAMPLE', password: CANARY, from: 'Acme <team@acme-example.com>' };

describe('[integrations] workspace email settings (A7)', () => {
  let t: TestApp;
  let ws: string;
  let other: string;
  let savedFlag: string | undefined;
  beforeAll(async () => {
    savedFlag = process.env.SMTP_ALLOW_PLAINTEXT;
    delete process.env.SMTP_ALLOW_PLAINTEXT; // the dev-relay flag must be off for these checks
    t = await createTestApp({ providers: [{ provide: CHANNEL_SENDER, useValue: new EmailSender() }] });
    other = (await makeWorkspace('dave')).id;
  });
  // a fresh workspace per test: the write bucket is per workspace and caller (10 per hour)
  beforeEach(async () => {
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
  });
  afterAll(async () => {
    if (savedFlag !== undefined) process.env.SMTP_ALLOW_PLAINTEXT = savedFlag;
    await dropCreatedWorkspaces();
    await t?.close();
  });
  const url = (w = ws) => `/v1/workspaces/${w}/email-settings`;
  const secretRows = async (w = ws) => adminSql(`select id from private.secrets where workspace_id = $1 and name = $2`, [w, `email-smtp:${w}`]);
  const everywhere = async (w = ws) =>
    JSON.stringify([
      await adminSql(`select * from public.workspace_email_settings where workspace_id = $1`, [w]),
      await adminSql(`select data from audit_log where workspace_id = $1`, [w]),
      await adminSql(`select encode(ciphertext, 'escape') as c, encode(nonce, 'escape') as n from private.secrets where workspace_id = $1`, [w]),
    ]);

  test('with nothing saved the deployment sender is reported, with no host', async () => {
    const res = await as('alice').get(url()).expect(200);
    expect(EmailSettingsSchema.parse(res.body)).toMatchObject({ configured: true, source: 'deployment', host: null, hasPassword: false, lastTest: null });
  });

  test('a save round-trips; the username is masked and the password is nowhere: response, audit, row, ciphertext', async () => {
    const res = await as('alice').put(url()).send(put).expect(200);
    const got = EmailSettingsSchema.parse(res.body);
    expect(got).toMatchObject({ configured: true, source: 'workspace', host: 'smtp.relay-example.com', port: 587, security: 'starttls', username: 'AK•••', from: 'Acme <team@acme-example.com>', hasPassword: true, lastTest: null });
    expect(await secretRows()).toHaveLength(1);
    const again = await as('alice').get(url()).expect(200);
    expect(again.body).toEqual(res.body);
    for (const text of [JSON.stringify(res.body), JSON.stringify(again.body), await everywhere()]) expect(text).not.toContain(CANARY);
    // the username is configuration (stored as given) but never shown whole or audited
    for (const text of [JSON.stringify(res.body), JSON.stringify(again.body), JSON.stringify(await adminSql(`select data from audit_log where workspace_id = $1`, [ws]))]) expect(text).not.toContain('AKIAIOSFODNN7EXAMPLE');
    const audit = await adminSql(`select data from audit_log where workspace_id = $1 and action = 'email_settings.updated'`, [ws]);
    expect(audit).toHaveLength(1);
    expect((audit[0] as { data: Record<string, unknown> }).data).toEqual({ host: 'smtp.relay-example.com', port: 587, security: 'starttls', from: 'Acme <team@acme-example.com>', credentialChanged: true });
  });

  test('keep: no password with the same connection keeps it; a changed host or username needs the password again (422)', async () => {
    const before = EmailSettingsSchema.parse((await as('alice').put(url()).send(put).expect(200)).body);
    const { password: _p, ...noPw } = put;
    const same = EmailSettingsSchema.parse((await as('alice').put(url()).send({ ...noPw, username: undefined, from: 'Acme Ops <ops@acme-example.com>' }).expect(200)).body);
    expect(same).toMatchObject({ hasPassword: true, from: 'Acme Ops <ops@acme-example.com>', username: 'AK•••' });
    expect(same.revision).toBeGreaterThan(before.revision!);
    for (const change of [{ host: 'smtp.other-example.com' }, { port: 465 }, { security: 'tls' }, { username: 'someone-else' }]) {
      const res = await as('alice').put(url()).send({ ...noPw, ...change }).expect(422);
      expect(res.body.details).toMatchObject({ field: 'password', reason: 'password_required' });
    }
    const still = EmailSettingsSchema.parse((await as('alice').get(url()).expect(200)).body);
    expect(still).toMatchObject({ host: 'smtp.relay-example.com', port: 587, hasPassword: true, revision: same.revision });
    // a new host WITH a password is fine, and the new password replaces the old
    const moved = EmailSettingsSchema.parse((await as('alice').put(url()).send({ ...put, host: 'smtp.other-example.com', password: CANARY2 }).expect(200)).body);
    expect(moved).toMatchObject({ host: 'smtp.other-example.com', hasPassword: true });
    expect(await secretRows()).toHaveLength(1);
    expect(await everywhere()).not.toContain(CANARY2);
  });

  test('null clears the password; the row stays', async () => {
    await as('alice').put(url()).send(put).expect(200);
    const { password: _p, ...noPw } = put;
    const res = await as('alice').put(url()).send({ ...noPw, password: null }).expect(200);
    expect(EmailSettingsSchema.parse(res.body)).toMatchObject({ hasPassword: false, source: 'workspace' });
    expect(await secretRows()).toHaveLength(0);
  });

  test('a relay that is private, loopback, plain or a platform address is refused (422), and nothing is saved', async () => {
    const before = (await as('alice').get(url()).expect(200)).body;
    const bad: Record<string, unknown>[] = [{ host: '127.0.0.1' }, { host: 'localhost' }, { host: 'mailpit' }, { host: '10.1.2.3' }, { host: '169.254.169.254' }, { host: '2130706433' }, { host: 'metadata.google.internal' }];
    for (const b of bad) await as('alice').put(url()).send({ ...put, ...b }).expect(422);
    expect((await as('alice').get(url()).expect(200)).body).toEqual(before);
  });

  test('plain SMTP, the dev sink by name and platform From addresses are refused (422)', async () => {
    const bad: Record<string, unknown>[] = [{ security: 'plain-local' }, { host: 'mailpit', security: 'plain-local', port: 2525 }, { from: 'billing@acme.example.com' }, { from: 'x\r\nBcc: y@z.com' }];
    for (const b of bad) await as('alice').put(url()).send({ ...put, ...b }).expect(422);
    expect((await as('alice').get(url()).expect(200)).body).toMatchObject({ source: 'deployment', host: null });
  });

  test('a malformed body is a 422 that never echoes the password: unknown key, bad port, tls options from input, empty password', async () => {
    for (const b of [{ ...put, extra: 1 }, { ...put, port: 22 }, { ...put, tls: { rejectUnauthorized: false } }, { ...put, host: 'a'.repeat(300) + '.example.com' }, { ...put, password: '' }, { host: 'x', password: CANARY }]) {
      const res = await as('alice').put(url()).send(b).expect(422);
      expect(JSON.stringify(res.body)).not.toContain(CANARY);
    }
  });

  test('a member without manage_integrations gets 403 on everything; another workspace is not found', async () => {
    await as('bob').get(url()).expect(403);
    await as('bob').put(url()).send(put).expect(403);
    await as('bob').put(url()).send({ ...put, host: '127.0.0.1' }).expect(403); // permission before validation
    await as('bob').delete(url()).expect(403);
    await as('dave').get(url()).expect(404);
    await as('dave').put(url()).send(put).expect(404);
  });

  test('workspaces are isolated', async () => {
    await as('alice').put(url()).send(put).expect(200);
    await as('dave').put(url(other)).send({ ...put, host: 'smtp.dave-example.com', password: CANARY2 }).expect(200);
    expect(EmailSettingsSchema.parse((await as('alice').get(url()).expect(200)).body).host).toBe('smtp.relay-example.com');
    expect(EmailSettingsSchema.parse((await as('dave').get(url(other)).expect(200)).body).host).toBe('smtp.dave-example.com');
    expect(await secretRows(other)).toHaveLength(1);
  });

  test('DELETE goes back to the deployment sender, removes the sealed password with the row and is audited', async () => {
    await as('alice').put(url()).send({ ...put, password: CANARY }).expect(200);
    expect(await secretRows()).toHaveLength(1);
    const res = await as('alice').delete(url()).expect(200);
    expect(EmailSettingsSchema.parse(res.body)).toMatchObject({ source: 'deployment', host: null, hasPassword: false });
    expect(await secretRows()).toHaveLength(0);
    expect(await adminSql(`select 1 from public.workspace_email_settings where workspace_id = $1`, [ws])).toHaveLength(0);
    expect(await adminSql(`select 1 from audit_log where workspace_id = $1 and action = 'email_settings.cleared'`, [ws])).toHaveLength(1);
    await as('alice').delete(url()).expect(200); // idempotent, no second audit row
    expect(await adminSql(`select 1 from audit_log where workspace_id = $1 and action = 'email_settings.cleared'`, [ws])).toHaveLength(1);
  });
});
