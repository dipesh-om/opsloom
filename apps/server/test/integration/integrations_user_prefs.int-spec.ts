import { UserNotificationPreferencesSchema } from '@wb/types';
import { DbService } from '../../src/db/db.service';
import { systemContext } from '../../src/common/request-context';
import { CHANNEL_SENDER, type ChannelSender, type SenderMessage } from '../../src/modules/integrations/channels/sender.port';
import { NotificationDeliveryService } from '../../src/modules/integrations/delivery/delivery.service';
import { RateLimitService } from '../../src/modules/ratelimit/ratelimit.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { drainQueue } from '../support/jobs';
import { SEED } from '../support/tokens';

class RecordingSender implements ChannelSender {
  calls: SenderMessage[] = [];
  supports(): boolean {
    return true;
  }
  async send(m: SenderMessage) {
    this.calls.push(m);
    return { status: 'sent' as const, providerMessageId: 'p' };
  }
}

describe('[integrations] a member\'s own notification opt-outs (SP1-06c)', () => {
  let t: TestApp;
  let ws: string;
  let other: string;
  const sender = new RecordingSender();
  const bobId = SEED.users.bob;
  const url = (w = ws) => `/v1/workspaces/${w}/me/notification-preferences`;
  const off = (purpose: string, channel = 'sms') => ({ purpose, channel, enabled: false });
  const enqueue = (purpose: string, channel: 'sms' | 'email' = 'sms', recipientUserId = bobId) => {
    const ctx = systemContext(ws, 'req-user-prefs');
    return t.app.get(DbService).withTenant(ctx, (tx) =>
      t.app.get(NotificationDeliveryService).enqueue(tx, ctx, channel === 'sms' ? { channel, to: '+919000000008', body: purpose, purpose, recipientUserId } : { channel, to: 'b@example.com', subject: 's', body: purpose, purpose, recipientUserId }),
    );
  };

  beforeAll(async () => {
    t = await createTestApp({ providers: [{ provide: CHANNEL_SENDER, useValue: sender }] });
    ws = (await makeWorkspace('alice', { bob: 'member', carol: 'member' })).id;
    other = (await makeWorkspace('dave')).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });
  beforeEach(async () => {
    sender.calls = [];
    await adminSql(`delete from public.notification_user_preferences where workspace_id = $1`, [ws]);
  });

  test('a member opts out and back in; the list is theirs only and nobody else sees it', async () => {
    const put = await as('bob').put(url()).send({ preferences: [off('promo'), off('digest', 'email')] }).expect(200);
    expect(UserNotificationPreferencesSchema.parse(put.body).preferences).toEqual([off('digest', 'email'), off('promo')]);
    expect((await as('bob').get(url()).expect(200)).body.preferences).toHaveLength(2);
    expect((await as('carol').get(url()).expect(200)).body.preferences).toEqual([]);
    expect((await as('bob').put(url()).send({ preferences: [{ purpose: 'promo', channel: 'sms', enabled: null }, { purpose: 'digest', channel: 'email', enabled: true }] }).expect(200)).body.preferences).toEqual([]);
  });

  test('an opt-out gives a skipped delivery with no message or recipient; other purposes, channels and members still send', async () => {
    await as('bob').put(url()).send({ preferences: [off('promo')] }).expect(200);
    const d = await enqueue('promo');
    expect(d).toMatchObject({ status: 'skipped', errorCode: 'preference_off', recipient: '***' });
    expect((await adminSql(`select last_error from public.notification_deliveries where id = $1`, [d.id]))[0]).toEqual({ last_error: 'switched off by the recipient' });
    expect((await adminSql(`select message from public.notification_deliveries where id = $1`, [d.id]))[0]).toEqual({ message: null });
    await enqueue('promo', 'email');
    await enqueue('news');
    await enqueue('promo', 'sms', SEED.users.carol);
    await drainQueue('wb_platform', { ignoreDelay: true });
    expect(sender.calls.map((c) => c.body).sort()).toEqual(['news', 'promo', 'promo']);
  });

  test('a security purpose cannot be switched off: 422, and the table refuses it underneath', async () => {
    for (const purpose of ['otp', 'login.magic', 'password_reset']) {
      expect((await as('bob').put(url()).send({ preferences: [off(purpose)] })).status).toBe(422);
    }
    expect((await adminSql(`select 1 from public.notification_user_preferences where workspace_id = $1`, [ws])).length).toBe(0);
    await expect(adminSql(`insert into public.notification_user_preferences (workspace_id, user_id, purpose, channel, enabled) values ($1, $2, 'otp.phone', 'sms', false)`, [ws, bobId])).rejects.toThrow();
    await as('bob').put(url()).send({ preferences: [off('promo')] }).expect(200);
    const d = await enqueue('otp');
    expect(d.status).toBe('queued');
  });

  test('a member cannot turn on what a role default switched off', async () => {
    await as('alice').put(`/v1/workspaces/${ws}/notification-preferences`).send({ preferences: [{ roleKey: 'member', purpose: 'promo', channel: 'sms', enabled: false }] }).expect(200);
    await as('bob').put(url()).send({ preferences: [{ purpose: 'promo', channel: 'sms', enabled: true }] }).expect(200);
    const d = await enqueue('promo');
    expect(d.status).toBe('skipped');
    expect((await adminSql(`select last_error from public.notification_deliveries where id = $1`, [d.id]))[0]).toEqual({ last_error: 'switched off by a role preference' });
    await as('alice').put(`/v1/workspaces/${ws}/notification-preferences`).send({ preferences: [{ roleKey: 'member', purpose: 'promo', channel: 'sms', enabled: null }] }).expect(200);
  });

  test('another workspace is not found, a bad body is 422, an outsider has nothing; the audit records a count and no purpose text', async () => {
    expect((await as('bob').get(url(other))).status).toBe(404);
    expect((await as('bob').put(url()).send({ preferences: [{ purpose: 'Bad Purpose', channel: 'sms', enabled: false }] })).status).toBe(422);
    expect((await as('bob').put(url()).send({ preferences: [] })).status).toBe(422);
    expect((await as('bob').put(url()).send({ preferences: [{ purpose: 'x', channel: 'sms', enabled: false, extra: 1 }] })).status).toBe(422);
    await as('bob').put(url()).send({ preferences: [off('promo')] }).expect(200);
    const a = (await adminSql(`select data from public.audit_log where workspace_id = $1 and action = 'notification_user_preferences.updated' order by created_at desc limit 1`, [ws]))[0] as { data: unknown };
    expect(a.data).toEqual({ entries: 1 });
  });

  test('every read and write is filtered to the caller: one member\'s change never touches another member\'s rows', async () => {
    await as('bob').put(url()).send({ preferences: [off('promo')] }).expect(200);
    expect((await as('carol').get(url()).expect(200)).body.preferences).toEqual([]);
    await as('carol').put(url()).send({ preferences: [{ purpose: 'promo', channel: 'sms', enabled: true }, off('news')] }).expect(200);
    expect((await as('bob').get(url()).expect(200)).body.preferences).toEqual([off('promo')]);
    expect((await as('carol').get(url()).expect(200)).body.preferences).toEqual([off('news')]);
    expect((await enqueue('promo')).status).toBe('skipped');
  });

  test('the catalog lists the non-security purposes this workspace has sent, with their channels, and never a security or test purpose', async () => {
    const w = (await makeWorkspace('gita', { hari: 'member' })).id;
    const ctx = systemContext(w, 'req-catalog');
    const send = (purpose: string, channel: 'sms' | 'email') =>
      t.app.get(DbService).withTenant(ctx, (tx) => t.app.get(NotificationDeliveryService).enqueue(tx, ctx, channel === 'sms' ? { channel, to: '+919000000008', body: 'b', purpose } : { channel, to: 'b@example.com', subject: 's', body: 'b', purpose }));
    await send('promo', 'sms');
    await send('promo', 'email');
    await send('otp', 'sms');
    await send('channel.test', 'email');
    const body = UserNotificationPreferencesSchema.parse((await as('hari').get(url(w)).expect(200)).body);
    expect(body.catalog).toEqual([{ purpose: 'promo', channels: ['email', 'sms'] }]);
    expect(JSON.stringify(body)).not.toMatch(/9000000008|example\.com/);
    await as('hari').put(url(w)).send({ preferences: [off('later')] }).expect(200);
    expect((await as('hari').get(url(w)).expect(200)).body.catalog.map((c: { purpose: string }) => c.purpose)).toEqual(['later', 'promo']);
  });

  test('the catalog only looks at the newest deliveries: a purpose sent before the window is not listed', async () => {
    const w = (await makeWorkspace('isha', { jaya: 'member' })).id;
    const ctx = systemContext(w, 'req-window');
    await t.app.get(DbService).withTenant(ctx, (tx) => t.app.get(NotificationDeliveryService).enqueue(tx, ctx, { channel: 'sms', to: '+919000000008', body: 'b', purpose: 'ancient' }));
    // 1000 newer rows (the window), none of them 'ancient'
    await adminSql(
      `insert into public.notification_deliveries (workspace_id, channel, recipient_masked, purpose, status, finished_at)
       select $1, 'sms', '***', 'recent', 'skipped', now() from generate_series(1, 1000)`,
      [w],
    );
    const body = UserNotificationPreferencesSchema.parse((await as('jaya').get(url(w)).expect(200)).body);
    expect(body.catalog.map((c) => c.purpose)).toEqual(['recent']);
  });

  test('changes are limited to 30 requests per hour per member, and the budget refills', async () => {
    const w = (await makeWorkspace('erin', { frank: 'member' })).id;
    const key = `route:user-notification-prefs:${SEED.users.frank}`;
    expect((await t.app.get(RateLimitService).take(w, key, { capacity: 30, refillPerMinute: 30 / 60, cost: 30 })).allowed).toBe(true);
    const r = await as('frank').put(url(w)).send({ preferences: [off('promo')] });
    expect(r.status).toBe(429);
    await adminSql(`update public.rate_buckets set updated_at = now() - interval '2 hours' where workspace_id = $1 and bucket_key = $2`, [w, key]);
    await as('frank').put(url(w)).send({ preferences: [off('promo')] }).expect(200);
  });
});
