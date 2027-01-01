import { ChannelStatusListSchema, NotificationDeliverySchema } from '@wb/types';
import { CHANNEL_SENDER, NoSender, type ChannelSender, type SenderMessage, type SendResult } from '../../src/modules/integrations/channels/sender.port';
import { SEED } from '../support/tokens';
import { RateLimitService } from '../../src/modules/ratelimit/ratelimit.service';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { drainQueue } from '../support/jobs';

/** An email-only sender that records and can be told to fail. */
class EmailSender implements ChannelSender {
  calls: SenderMessage[] = [];
  next: SendResult = { status: 'sent', providerMessageId: 'prov-t' };
  supports(c: string): boolean {
    return c === 'email';
  }
  adapter(): 'smtp' {
    return 'smtp';
  }
  async send(m: SenderMessage): Promise<SendResult> {
    this.calls.push(m);
    return this.next;
  }
}

describe('[integrations] channel status and the test send (SP1-06b)', () => {
  let t: TestApp;
  let ws: string;
  const sender = new EmailSender();
  beforeAll(async () => {
    t = await createTestApp({ providers: [{ provide: CHANNEL_SENDER, useValue: sender }] });
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
  });
  afterAll(async () => {
    await dropCreatedWorkspaces();
    await t?.close();
  });
  beforeEach(() => {
    sender.calls = [];
    sender.next = { status: 'sent', providerMessageId: 'prov-t' };
  });
  const url = (p: string) => `/v1/workspaces/${ws}/notification-channels${p}`;
  // the verified sign-in address (identity.users), which is what the test send mails
  const emailOf = async (userId: string) => ((await adminSql(`select email from identity.users where id = $1`, [userId]))[0] as { email: string }).email;

  test('the status says which channels can send and through what, and nothing else', async () => {
    const res = await as('alice').get(url('')).expect(200);
    const list = ChannelStatusListSchema.parse(res.body);
    expect(list).toEqual([
      { channel: 'email', configured: true, adapter: 'smtp' },
      { channel: 'sms', configured: false, adapter: null },
      { channel: 'whatsapp', configured: false, adapter: null },
    ]);
    expect(Object.keys(res.body[0]).sort()).toEqual(['adapter', 'channel', 'configured']);
    await as('bob').get(url('')).expect(403);
  });

  test('the test send queues a fixed message to the caller, goes out through the outbox and is audited', async () => {
    const res = await as('alice').post(url('/email/test')).expect(201);
    const d = NotificationDeliverySchema.parse(res.body);
    expect(d).toMatchObject({ channel: 'email', purpose: 'channel.test', status: 'queued' });
    await drainQueue('wb_platform', { ignoreDelay: true });
    expect(sender.calls).toHaveLength(1);
    const to = sender.calls[0]!.to;
    expect(to).toBe(await emailOf(SEED.users.alice));
    expect(JSON.stringify(res.body)).not.toContain(to);
    const got = NotificationDeliverySchema.parse((await as('alice').get(`/v1/workspaces/${ws}/notification-deliveries/${d.id}`).expect(200)).body);
    expect(got.status).toBe('sent');
    const audit = await adminSql(`select data from audit_log where workspace_id = $1 and action = 'notification_channel.test_sent'`, [ws]);
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit)).not.toContain(to);
  });

  test('a failing provider shows in the log as an error without the provider text', async () => {
    sender.next = { status: 'failed', code: 'provider_error', error: 'relay denied for secret@example.com', retryable: false };
    const d = NotificationDeliverySchema.parse((await as('alice').post(url('/email/test')).expect(201)).body);
    await drainQueue('wb_platform', { ignoreDelay: true });
    const got = NotificationDeliverySchema.parse((await as('alice').get(`/v1/workspaces/${ws}/notification-deliveries/${d.id}`).expect(200)).body);
    expect(got).toMatchObject({ status: 'failed', errorCode: 'provider_error' });
    expect(JSON.stringify(got)).not.toContain('secret@example.com');
  });

  test('a member without manage_integrations cannot send a test; another workspace is not found', async () => {
    await as('bob').post(url('/email/test')).expect(403);
    await as('dave').post(url('/email/test')).expect(404);
    expect(sender.calls).toHaveLength(0);
  });

  test('the test goes to the verified identity address, never the user-writable profile email', async () => {
    const id = SEED.users.alice;
    const verified = await emailOf(id);
    const [{ email: before }] = (await adminSql(`select email from public.profiles where id = $1`, [id])) as { email: string }[];
    await adminSql(`update public.profiles set email = 'attacker@evil.test' where id = $1`, [id]);
    try {
      await as('alice').post(url('/email/test')).expect(201);
      await drainQueue('wb_platform', { ignoreDelay: true });
      expect(sender.calls.map((c) => c.to)).toEqual([verified]);
    } finally {
      await adminSql(`update public.profiles set email = $2 where id = $1`, [id, before]);
    }
  });

  test('no verified address (unverified, or a phone-only placeholder) is refused and nothing is queued', async () => {
    const wsCarol = (await makeWorkspace('carol')).id;
    const id = SEED.users.carol;
    const [{ email, email_verified }] = (await adminSql(`select email, email_verified from identity.users where id = $1`, [id])) as { email: string; email_verified: boolean }[];
    const post = () => as('carol').post(`/v1/workspaces/${wsCarol}/notification-channels/email/test`);
    try {
      await adminSql(`update identity.users set email_verified = false where id = $1`, [id]);
      expect((await post()).status).toBe(422);
      await adminSql(`update identity.users set email_verified = true, email = '+919000000022@phone.invalid' where id = $1`, [id]);
      expect((await post()).status).toBe(422);
    } finally {
      await adminSql(`update identity.users set email = $2, email_verified = $3 where id = $1`, [id, email, email_verified]);
    }
    const rows = await adminSql(`select 1 from public.notification_deliveries where workspace_id = $1`, [wsCarol]);
    expect(rows).toHaveLength(0);
    expect(sender.calls).toHaveLength(0);
  });

  test('the test send is rate limited per caller', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 7; i++) codes.push((await as('alice').post(url('/email/test'))).status);
    expect(codes.filter((c) => c === 429).length).toBeGreaterThan(0);
  });

  test('and per workspace: a drained workspace budget refuses even a fresh caller', async () => {
    const w = (await makeWorkspace('frank')).id;
    expect((await t.app.get(RateLimitService).take(w, 'route:channel-test-ws', { capacity: 20, refillPerMinute: 20 / 60, cost: 20 })).allowed).toBe(true);
    const r = await as('frank').post(`/v1/workspaces/${w}/notification-channels/email/test`);
    expect(r.status).toBe(429);
    expect(r.body.message).toMatch(/this workspace/);
  });

  // last: it boots a second app, which takes over the shared HTTP binding while it lives
  test('email not configured on the deployment is 503 not_ready and nothing is queued', async () => {
    const bare = await createTestApp({ providers: [{ provide: CHANNEL_SENDER, useValue: new NoSender() }] });
    try {
      const w = (await makeWorkspace('erin')).id;
      const list = (await as('erin').get(`/v1/workspaces/${w}/notification-channels`).expect(200)).body as { configured: boolean }[];
      expect(list.every((c) => !c.configured)).toBe(true);
      const r = await as('erin').post(`/v1/workspaces/${w}/notification-channels/email/test`);
      expect(r.status).toBe(503);
      expect(r.body.code).toBe('not_ready');
    } finally {
      await bare.close();
    }
  });
});
