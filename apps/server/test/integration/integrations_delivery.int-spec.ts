import { DeliveryPageSchema, NotificationDeliverySchema } from '@wb/types';
import { DbService } from '../../src/db/db.service';
import { systemContext } from '../../src/common/request-context';
import { CHANNEL_SENDER, type ChannelSender, type SenderMessage, type SendResult } from '../../src/modules/integrations/channels/sender.port';
import { NotificationDeliveryService } from '../../src/modules/integrations/delivery/delivery.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { drainQueue } from '../support/jobs';

/** A scriptable sender: each call takes the next scripted outcome (the last repeats). */
class ScriptedSender implements ChannelSender {
  calls: SenderMessage[] = [];
  script: SendResult[] = [{ status: 'sent', providerMessageId: 'prov-1' }];
  supports(): boolean {
    return true;
  }
  async send(m: SenderMessage): Promise<SendResult> {
    this.calls.push(m);
    return this.script[Math.min(this.calls.length - 1, this.script.length - 1)]!;
  }
}
const RETRY: SendResult = { status: 'failed', code: 'provider_error', error: 'secret text +919000000008', retryable: true };
const PERM: SendResult = { status: 'failed', code: 'invalid_message', error: 'bad 9000000008', retryable: false };

describe('[integrations] delivery status and retries (CE-I1)', () => {
  let t: TestApp;
  let ws: string;
  let other: string;
  const sender = new ScriptedSender();
  beforeAll(async () => {
    t = await createTestApp({ providers: [{ provide: CHANNEL_SENDER, useValue: sender }] });
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    other = (await makeWorkspace('dave')).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });
  beforeEach(() => {
    sender.calls = [];
    sender.script = [{ status: 'sent', providerMessageId: 'prov-1' }];
  });

  const svc = () => t.app.get(NotificationDeliveryService);
  const enqueue = (input: Parameters<NotificationDeliveryService['enqueue']>[2], w = ws) =>
    t.app.get(DbService).withTenant(systemContext(w, 'req-delivery'), (tx) => svc().enqueue(tx, systemContext(w, 'req-delivery'), input));
  const row = async (id: string) => (await adminSql(`select status, attempts, message, finished_at, last_error_code, last_error, provider_message_id from public.notification_deliveries where id = $1`, [id]))[0] as Record<string, unknown>;
  const url = (w = ws) => `/v1/workspaces/${w}/notification-deliveries`;

  test('enqueue → worker sends once → sent; the message is erased, the outcome kept', async () => {
    const d = await enqueue({ channel: 'sms', to: '+919000000008', body: 'code 4821', purpose: 'otp' });
    expect(d).toMatchObject({ status: 'queued', attempts: 0, recipient: expect.not.stringContaining('9000000008') });
    expect((await row(d.id)).message).toMatchObject({ to: '+919000000008', body: 'code 4821' });
    await drainQueue('wb_platform', { ignoreDelay: true });
    expect(sender.calls).toHaveLength(1);
    expect(sender.calls[0]).toMatchObject({ channel: 'sms', to: '+919000000008', body: 'code 4821' });
    const r = await row(d.id);
    expect(r).toMatchObject({ status: 'sent', attempts: 1, message: null, provider_message_id: 'prov-1' });
    expect(r.finished_at).not.toBeNull();
    const got = NotificationDeliverySchema.parse((await as('alice').get(`${url()}/${d.id}`).expect(200)).body);
    expect(got).toMatchObject({ status: 'sent', purpose: 'otp', providerMessageId: 'prov-1' });
    expect(JSON.stringify(got)).not.toContain('4821');
  });

  test('a retryable failure is retried with the same idempotency key, then sent', async () => {
    sender.script = [RETRY, RETRY, { status: 'sent', providerMessageId: 'prov-2' }];
    const d = await enqueue({ channel: 'sms', to: '+919000000008', body: 'again' });
    await drainQueue('wb_platform', { ignoreDelay: true });
    expect(sender.calls).toHaveLength(3);
    expect(new Set(sender.calls.map((c) => c.idempotencyKey)).size).toBe(1);
    expect(await row(d.id)).toMatchObject({ status: 'sent', attempts: 3, message: null, last_error_code: null, last_error: null });
  });

  test('a permanent failure is failed at once; the provider text is never stored', async () => {
    sender.script = [PERM];
    const d = await enqueue({ channel: 'sms', to: '+919000000008', body: 'nope' });
    await drainQueue('wb_platform', { ignoreDelay: true });
    expect(sender.calls).toHaveLength(1);
    const r = await row(d.id);
    expect(r).toMatchObject({ status: 'failed', attempts: 1, message: null, last_error_code: 'invalid_message' });
    expect(String(r.last_error)).not.toMatch(/9000000008/);
  });

  test('retries used up end dead with the message erased', async () => {
    sender.script = [RETRY];
    const d = await enqueue({ channel: 'sms', to: '+919000000008', body: 'never' });
    await drainQueue('wb_platform', { ignoreDelay: true, maxRounds: 100 });
    const r = await row(d.id);
    expect(r).toMatchObject({ status: 'dead', message: null, last_error_code: 'retries_exhausted' });
    expect(r.finished_at).not.toBeNull();
  });

  test('the same idempotency key queues and sends once', async () => {
    const a = await enqueue({ channel: 'sms', to: '+919000000008', body: 'x', idempotencyKey: 'k-1' });
    const b = await enqueue({ channel: 'sms', to: '+919000000008', body: 'x', idempotencyKey: 'k-1' });
    expect(b.id).toBe(a.id);
    await drainQueue('wb_platform', { ignoreDelay: true });
    expect(sender.calls).toHaveLength(1);
  });

  test('a template is rendered and the version recorded; a bad recipient queues nothing', async () => {
    const base = `/v1/workspaces/${ws}/notification-templates`;
    const tpl = (await as('alice').post(base).send({ key: 'otp_d', channel: 'sms', name: 'otp', body: 'Hi {{name}}, code {{code}}' }).expect(201)).body;
    await as('alice').post(`${base}/${tpl.id}/publish`).expect(201);
    const d = await enqueue({ channel: 'sms', to: '+919000000008', template: { key: 'otp_d', variables: { name: 'Ann', code: '77' } } });
    expect(d).toMatchObject({ templateKey: 'otp_d', templateLocale: 'en', templateVersion: 1 });
    await drainQueue('wb_platform', { ignoreDelay: true });
    expect(sender.calls[0]!.body).toBe('Hi Ann, code 77');
    const before = (await adminSql(`select count(*)::int n from public.notification_deliveries where workspace_id = $1`, [ws]))[0] as { n: number };
    await expect(enqueue({ channel: 'sms', to: 'not-a-phone', body: 'x' })).rejects.toMatchObject({ code: 'validation_failed' });
    await expect(enqueue({ channel: 'sms', to: '+919000000008', template: { key: 'otp_d', variables: { name: 'Ann' } } })).rejects.toBeDefined();
    const after = (await adminSql(`select count(*)::int n from public.notification_deliveries where workspace_id = $1`, [ws]))[0] as { n: number };
    expect(after.n).toBe(before.n);
  });

  test('the enqueue rolls back with the caller: nothing is queued or sent', async () => {
    const ctx = systemContext(ws, 'req-rb');
    const n0 = (await adminSql(`select count(*)::int n from public.notification_deliveries where workspace_id = $1`, [ws]))[0] as { n: number };
    await expect(
      t.app.get(DbService).withTenant(ctx, async (tx) => {
        await svc().enqueue(tx, ctx, { channel: 'sms', to: '+919000000008', body: 'ghost' });
        throw new Error('caller failed');
      }),
    ).rejects.toThrow('caller failed');
    await drainQueue('wb_platform', { ignoreDelay: true });
    expect(sender.calls).toHaveLength(0);
    expect(((await adminSql(`select count(*)::int n from public.notification_deliveries where workspace_id = $1`, [ws]))[0] as { n: number }).n).toBe(n0.n);
  });

  test('reads: list filters and pages; members get 403; another workspace sees nothing', async () => {
    sender.script = [PERM];
    const d = await enqueue({ channel: 'email', to: 'a@example.com', subject: 's', body: 'b' });
    await drainQueue('wb_platform', { ignoreDelay: true });
    const page = DeliveryPageSchema.parse((await as('alice').get(`${url()}?status=failed&channel=email&limit=1`).expect(200)).body);
    expect(page.items.map((i) => i.id)).toContain(d.id);
    expect(page.items.every((i) => i.status === 'failed' && i.channel === 'email')).toBe(true);
    expect(JSON.stringify(page)).not.toContain('a@example.com');
    await as('bob').get(url()).expect(403);
    await as('bob').get(`${url()}/${d.id}`).expect(403);
    await as('alice').get(`${url()}?limit=500`).expect(422);
    await as('alice').get(`${url()}/not-a-uuid`).expect(404);
    expect((await as('dave').get(url(other)).expect(200)).body.items).toEqual([]);
    await as('dave').get(`${url(other)}/${d.id}`).expect(404);
    await as('dave').get(url()).expect(404);
  });

  test('a bad purpose or idempotency key is a 422 and queues nothing', async () => {
    await expect(enqueue({ channel: 'sms', to: '+919000000008', body: 'x', purpose: 'Bad Purpose' })).rejects.toMatchObject({ code: 'validation_failed' });
    await expect(enqueue({ channel: 'sms', to: '+919000000008', body: 'x', idempotencyKey: '' })).rejects.toMatchObject({ code: 'validation_failed' });
    await expect(enqueue({ channel: 'sms', to: '+919000000008', body: 'x', idempotencyKey: 'k'.repeat(201) })).rejects.toMatchObject({ code: 'validation_failed' });
  });

  test('an idempotency key reused for a different message is a conflict', async () => {
    await enqueue({ channel: 'sms', to: '+919000000008', body: 'x', purpose: 'otp', idempotencyKey: 'k-mismatch' });
    await expect(enqueue({ channel: 'sms', to: '+919000000023', body: 'x', purpose: 'otp', idempotencyKey: 'k-mismatch' })).rejects.toMatchObject({ code: 'conflict' });
    await expect(enqueue({ channel: 'whatsapp', to: '+919000000008', body: 'x', purpose: 'otp', idempotencyKey: 'k-mismatch' })).rejects.toMatchObject({ code: 'conflict' });
    await expect(enqueue({ channel: 'sms', to: '+919000000008', body: 'x', purpose: 'login', idempotencyKey: 'k-mismatch' })).rejects.toMatchObject({ code: 'conflict' });
  });

  test('two concurrent enqueues of one key make one delivery and one send', async () => {
    const [a, b] = await Promise.all([1, 2].map(() => enqueue({ channel: 'sms', to: '+919000000008', body: 'race', idempotencyKey: 'k-race' })));
    expect(a!.id).toBe(b!.id);
    expect(((await adminSql(`select count(*)::int n from public.notification_deliveries where workspace_id = $1 and idempotency_key = 'k-race'`, [ws]))[0] as { n: number }).n).toBe(1);
    await drainQueue('wb_platform', { ignoreDelay: true });
    expect(sender.calls.filter((c) => c.body === 'race')).toHaveLength(1);
  });

  test('a job redelivered while the delivery is still sending sends it and finishes', async () => {
    const d = await enqueue({ channel: 'sms', to: '+919000000008', body: 'redo' });
    await adminSql(`update public.notification_deliveries set status = 'sending', attempts = 1 where id = $1`, [d.id]);
    await drainQueue('wb_platform', { ignoreDelay: true });
    expect(await row(d.id)).toMatchObject({ status: 'sent', attempts: 2, message: null });
    expect(sender.calls).toHaveLength(1);
  });

  describe('per-role preferences', () => {
    const pbase = () => `/v1/workspaces/${ws}/notification-preferences`;
    const bobId = '22222222-2222-2222-2222-222222222222';
    const pref = (roleKey: string, purpose: string, enabled: boolean | null, channel = 'sms') => ({ roleKey, purpose, channel, enabled });
    const put = (...preferences: ReturnType<typeof pref>[]) => as('alice').put(pbase()).send({ preferences });
    const stored = async () => (await adminSql(`select count(*)::int n from public.notification_preferences where workspace_id = $1`, [ws]))[0] as { n: number };
    beforeEach(async () => {
      await adminSql(`delete from public.notification_preferences where workspace_id = $1`, [ws]);
      await adminSql(`update public.workspace_members set role_keys = '{}' where workspace_id = $1`, [ws]);
    });

    test('members get 403; a bad purpose is 422; put upserts, lists and removes; audited', async () => {
      await as('bob').get(pbase()).expect(403);
      await as('bob').put(pbase()).send({ preferences: [pref('member', 'digest', false)] }).expect(403);
      await put(pref('member', 'Bad Purpose', false)).expect(422);
      const r = await put(pref('member', 'digest', false), pref('admin', 'digest', true)).expect(200);
      expect(r.body).toEqual([pref('admin', 'digest', true), pref('member', 'digest', false)]);
      expect((await as('alice').get(pbase()).expect(200)).body).toHaveLength(2);
      expect((await put(pref('admin', 'digest', null)).expect(200)).body).toHaveLength(1);
      expect(await adminSql(`select 1 from public.audit_log where workspace_id = $1 and action = 'notification_preferences.updated'`, [ws])).toHaveLength(2);
      expect((await as('dave').get(`/v1/workspaces/${other}/notification-preferences`).expect(200)).body).toEqual([]);
    });

    test('an unknown role is 422 (with a non-security purpose, so it is the role check that answers) and writes nothing', async () => {
      await put(pref('nosuchrole', 'digest', false)).expect(422);
      await put(pref('member', 'digest', false), pref('nosuchrole', 'digest', true)).expect(422);
      expect((await stored()).n).toBe(0);
    });

    test.each(['otp', 'login', 'verification', 'password_reset', 'magic_link', 'verify_email', 'email_verification', 'reset_password', 'mfa', 'otp.phone', 'login.magic'])(
      'disabling the security purpose %s is a 422',
      async (purpose) => {
        await put(pref('member', purpose, false)).expect(422);
        expect((await stored()).n).toBe(0);
      },
    );

    test('a batch with one valid entry and one security purpose off is a 422 and writes nothing', async () => {
      await put(pref('member', 'digest', false), pref('member', 'otp', false)).expect(422);
      expect((await as('alice').get(pbase()).expect(200)).body).toEqual([]);
      expect((await stored()).n).toBe(0);
    });

    test('enabling a security purpose is allowed; the database refuses a disabled one even underneath the API', async () => {
      await put(pref('member', 'otp', true)).expect(200);
      await expect(adminSql(`update public.notification_preferences set enabled = false where workspace_id = $1 and purpose = 'otp'`, [ws])).rejects.toThrow(/notification_preferences_security_check/);
    });

    test('enqueue never suppresses a security purpose, even if a disabled row could be forced in (the guard, not the table, holds)', async () => {
      // the CHECK keeps a disabled security row out of the table; drop it for this test to prove enqueue's own guard stands alone
      await adminSql(`alter table public.notification_preferences drop constraint notification_preferences_security_check`);
      try {
        await adminSql(
          `insert into public.notification_preferences (workspace_id, role_key, purpose, channel, enabled) values ($1, 'member', 'otp', 'sms', false), ($1, 'member', 'otp.phone', 'sms', false), ($1, 'member', 'magic_link', 'sms', false)`,
          [ws],
        );
        const ds = [];
        for (const purpose of ['otp', 'otp.phone', 'magic_link']) ds.push(await enqueue({ channel: 'sms', to: '+919000000008', body: `c-${purpose}`, purpose, recipientUserId: bobId }));
        expect(ds.map((d) => d.status)).toEqual(['queued', 'queued', 'queued']);
        await drainQueue('wb_platform', { ignoreDelay: true });
        expect(sender.calls.map((c) => c.body).sort()).toEqual(['c-magic_link', 'c-otp', 'c-otp.phone']);
      } finally {
        await adminSql(`delete from public.notification_preferences where workspace_id = $1`, [ws]);
        await adminSql(
          `alter table public.notification_preferences add constraint notification_preferences_security_check check (enabled or purpose !~ '^(otp|login|verification|password_reset|magic_link|verify_email|email_verification|reset_password|mfa)(\\.|$)')`,
        );
      }
    });

    test('a role that switched a purpose off gets a skipped delivery with no message or recipient; other purposes, channels and non-members still send', async () => {
      await put(pref('member', 'promo', false)).expect(200);
      const s1 = await enqueue({ channel: 'sms', to: '+919000000008', body: 'sale', purpose: 'promo', recipientUserId: bobId });
      expect(s1).toMatchObject({ status: 'skipped', errorCode: 'preference_off', recipient: '***' });
      expect(s1.finishedAt).not.toBeNull();
      expect((await row(s1.id)).message).toBeNull();
      expect(JSON.stringify(await row(s1.id))).not.toContain('9000000008');
      const k1 = await enqueue({ channel: 'sms', to: '+919000000008', body: 'sale', purpose: 'promo', recipientUserId: bobId, idempotencyKey: 'k-skip' });
      expect((await enqueue({ channel: 'sms', to: '+919000000008', body: 'sale', purpose: 'promo', recipientUserId: bobId, idempotencyKey: 'k-skip' })).id).toBe(k1.id);
      await expect(enqueue({ channel: 'sms', to: '+919000000008', body: 'sale', purpose: 'other', recipientUserId: bobId, idempotencyKey: 'k-skip' })).rejects.toMatchObject({ code: 'conflict' });
      await enqueue({ channel: 'sms', to: '+919000000008', body: 'other', purpose: 'otp', recipientUserId: bobId });
      await enqueue({ channel: 'email', to: 'a@example.com', subject: 's', body: 'b', purpose: 'promo', recipientUserId: bobId });
      await enqueue({ channel: 'sms', to: '+919000000008', body: 'nm', purpose: 'promo' });
      await drainQueue('wb_platform', { ignoreDelay: true });
      expect(sender.calls.map((c) => c.body).sort()).toEqual(['b', 'nm', 'other']);
      await put(pref('member', 'promo', null)).expect(200);
      expect((await enqueue({ channel: 'sms', to: '+919000000008', body: 'back', purpose: 'promo', recipientUserId: bobId })).status).toBe('queued');
    });

    test('several roles: skipped only when EVERY role the user holds is disabled; a role without a row, or an enabled one, keeps it on', async () => {
      await adminSql(`insert into public.workspace_roles (workspace_id, key, name, permissions) values ($1, 'sales', 'Sales', '{}') on conflict do nothing`, [ws]);
      await adminSql(`update public.workspace_members set role_keys = '{sales,sales}' where workspace_id = $1 and user_id = $2`, [ws, bobId]);
      const send = (purpose: string) => enqueue({ channel: 'sms', to: '+919000000008', body: purpose, purpose, recipientUserId: bobId });
      // member off, sales has no row: sent
      await put(pref('member', 'p_one', false)).expect(200);
      expect((await send('p_one')).status).toBe('queued');
      // member off, sales on: sent
      await put(pref('member', 'p_two', false), pref('sales', 'p_two', true)).expect(200);
      expect((await send('p_two')).status).toBe('queued');
      // member off, sales off: skipped
      await put(pref('member', 'p_three', false), pref('sales', 'p_three', false)).expect(200);
      expect((await send('p_three')).status).toBe('skipped');
      // only the custom role off, base role without a row: sent
      await put(pref('sales', 'p_four', false)).expect(200);
      expect((await send('p_four')).status).toBe('queued');
    });

    test('deleting a custom role removes its preferences, keeps other roles\', and a recreated key starts clean', async () => {
      await adminSql(`insert into public.workspace_roles (workspace_id, key, name, permissions) values ($1, 'temp_role', 'Temp', '{}'), ($1, 'keep_role', 'Keep', '{}')`, [ws]);
      await put(pref('temp_role', 'promo', false), pref('keep_role', 'promo', false), pref('member', 'promo', false)).expect(200);
      await as('alice').delete(`/v1/workspaces/${ws}/roles/temp_role`).expect(204);
      expect((await as('alice').get(pbase()).expect(200)).body.map((p: { roleKey: string }) => p.roleKey).sort()).toEqual(['keep_role', 'member']);
      await adminSql(`insert into public.workspace_roles (workspace_id, key, name, permissions) values ($1, 'temp_role', 'Temp', '{}')`, [ws]);
      expect((await as('alice').get(pbase()).expect(200)).body.some((p: { roleKey: string }) => p.roleKey === 'temp_role')).toBe(false);
    });

    test('a recipientUserId that is not a user id is a 422', async () => {
      await expect(enqueue({ channel: 'sms', to: '+919000000008', body: 'x', purpose: 'promo', recipientUserId: 'bob' })).rejects.toMatchObject({ code: 'validation_failed' });
    });
  });
});
