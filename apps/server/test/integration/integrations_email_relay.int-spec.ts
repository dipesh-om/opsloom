import { EmailSettingsSchema, NotificationDeliverySchema } from '@wb/types';
import { SecretBox } from '../../src/common/secrets/secret-box';
import { DbService } from '../../src/db/db.service';
import { DbRelayStore } from '../../src/modules/integrations/channels/db-relay.store';
import { CHANNEL_SENDER, type ChannelSender, type SenderMessage, type SendResult } from '../../src/modules/integrations/channels/sender.port';
import { type ClosableTransport, type RelayConfig, WorkspaceRelaySender } from '../../src/modules/integrations/channels/workspace-relay.sender';
import { createTestApp, type TestApp } from '../support/app';
import { adminSql } from '../support/db';
import { dropCreatedWorkspaces, makeWorkspace } from '../support/factories';
import { as } from '../support/http';
import { drainQueue } from '../support/jobs';

const CANARY = 'canary-relay-pw-9Pz4Qw2-DO-NOT-LEAK';
const body = {
  host: 'smtp.relay-example.com',
  port: 587,
  security: 'starttls',
  username: 'AKIAIOSFODNN7EXAMPLE',
  password: CANARY,
  from: 'Acme <team@acme-example.com>',
};

class Deployment implements ChannelSender {
  calls: SenderMessage[] = [];
  supports(c: string): boolean {
    return c === 'email';
  }
  adapter(): 'smtp' {
    return 'smtp';
  }
  async send(m: SenderMessage): Promise<SendResult> {
    this.calls.push(m);
    return { status: 'sent', providerMessageId: 'deployment-1' };
  }
}

describe('[integrations] workspace relay: delivery worker, fallback and lastTest (A7 part 2)', () => {
  let t: TestApp;
  let ws: string;
  let other: string;
  const deployment = new Deployment();
  const made: {
    ws: string;
    cfg: RelayConfig;
    sent: Record<string, unknown>[];
    closed: boolean;
    outcome: () => Error | null;
  }[] = [];
  let outcome: Error | null = null;
  let savedFlag: string | undefined;

  beforeAll(async () => {
    savedFlag = process.env.SMTP_ALLOW_PLAINTEXT;
    delete process.env.SMTP_ALLOW_PLAINTEXT;
    t = await createTestApp({
      providers: [
        {
          provide: CHANNEL_SENDER,
          // the real store (database + sealed secret), resolved lazily because providers here are values
          useValue: new WorkspaceRelaySender(
            deployment,
            {
              load: (w, need) => new DbRelayStore(t.app.get(DbService), t.app.get(SecretBox)).load(w, need),
            },
            {
              guard: { allowPrivate: false },
              transportFactory: (cfg, w): ClosableTransport => {
                const rec = {
                  ws: w,
                  cfg,
                  sent: [] as Record<string, unknown>[],
                  closed: false,
                  outcome: () => outcome,
                };
                made.push(rec);
                return {
                  async sendMail(o) {
                    if (outcome) throw outcome;
                    rec.sent.push(o);
                    return { messageId: 'relay-1' };
                  },
                  close() {
                    rec.closed = true;
                  },
                };
              },
            },
          ),
        },
      ],
    });
    other = (await makeWorkspace('dave')).id;
  });
  beforeEach(async () => {
    ws = (await makeWorkspace('alice', { bob: 'member' })).id;
    made.length = 0;
    deployment.calls = [];
    outcome = null;
  });
  afterAll(async () => {
    if (savedFlag !== undefined) process.env.SMTP_ALLOW_PLAINTEXT = savedFlag;
    await dropCreatedWorkspaces();
    await t?.close();
  });

  const settings = (w = ws) => `/v1/workspaces/${w}/email-settings`;
  const testMail = () => as('alice').post(`${settings()}/test`).send();
  const lastTest = async () => EmailSettingsSchema.parse((await as('alice').get(settings()).expect(200)).body).lastTest;
  const everything = async () =>
    JSON.stringify([
      await adminSql(`select * from public.workspace_email_settings where workspace_id = $1`, [ws]),
      await adminSql(`select data from audit_log where workspace_id = $1`, [ws]),
      await adminSql(`select last_error_code, last_error, message from public.notification_deliveries where workspace_id = $1`, [ws]),
    ]);

  test('with no relay saved the test mail goes through the deployment sender; no lastTest, nothing to record', async () => {
    const res = await testMail().expect(201);
    NotificationDeliverySchema.parse(res.body);
    await drainQueue('wb_platform', { ignoreDelay: true });
    expect(deployment.calls).toHaveLength(1);
    expect(made).toHaveLength(0);
    expect(await lastTest()).toBeNull();
  });

  test('with a relay saved the worker sends through it (msg.workspaceId), with the stored settings and the decrypted password; lastTest is ok', async () => {
    await as('alice').put(settings()).send(body).expect(200);
    await testMail().expect(201);
    await drainQueue('wb_platform', { ignoreDelay: true });
    expect(deployment.calls).toHaveLength(0);
    expect(made).toHaveLength(1);
    expect(made[0]!.ws).toBe(ws);
    expect(made[0]!.cfg).toMatchObject({
      host: body.host,
      port: 587,
      security: 'starttls',
      username: body.username,
      from: body.from,
      password: CANARY,
    });
    expect(made[0]!.sent[0]).toMatchObject({ from: body.from });
    expect(await lastTest()).toMatchObject({ ok: true, errorClass: 'ok' });
  });

  test('another workspace is not affected by this one’s relay', async () => {
    await as('alice').put(settings()).send(body).expect(200);
    const o = await adminSql(`select 1 from public.workspace_email_settings where workspace_id = $1`, [other]);
    expect(o).toHaveLength(0);
    const sender = t.app.get<WorkspaceRelaySender>(CHANNEL_SENDER);
    const r = await sender.sendFor(other, {
      channel: 'email',
      to: 'dave@example.com',
      subject: 's',
      body: 'b',
      idempotencyKey: 'k-other',
    });
    expect(r).toMatchObject({
      status: 'sent',
      providerMessageId: 'deployment-1',
    });
  });

  test.each([
    [
      'auth_failed',
      Object.assign(new Error('535 bad creds'), {
        code: 'EAUTH',
        responseCode: 535,
      }),
    ],
    [
      'unreachable',
      Object.assign(new Error('connect ECONNREFUSED 1.2.3.4:587'), {
        code: 'ECONNECTION',
      }),
    ],
    ['rejected', Object.assign(new Error('550 relay denied'), { responseCode: 550 })],
  ])('a failing relay records the class %s only: no transport text, no password, anywhere', async (cls, err) => {
    await as('alice').put(settings()).send(body).expect(200);
    outcome = err;
    await testMail().expect(201);
    await drainQueue('wb_platform', { ignoreDelay: true });
    expect(await lastTest()).toMatchObject({ ok: false, errorClass: cls });
    const dump = await everything();
    for (const leak of [CANARY, '535 bad creds', 'ECONNREFUSED', '1.2.3.4', '550 relay denied']) expect(dump).not.toContain(leak);
  });

  test('both test routes share one implementation: one per-caller bucket (5 per hour) and the same delivery log', async () => {
    await as('alice').put(settings()).send(body).expect(200);
    for (let i = 0; i < 3; i++) await testMail().expect(201);
    for (let i = 0; i < 2; i++) await as('alice').post(`/v1/workspaces/${ws}/notification-channels/email/test`).send().expect(201);
    await testMail().expect(429); // the sixth, over either route
    await as('alice').post(`/v1/workspaces/${ws}/notification-channels/email/test`).send().expect(429);
  });

  test('a member without manage_integrations cannot run the test', async () => {
    await as('bob').post(`${settings()}/test`).send().expect(403);
  });

  test('a changed revision is picked up by the next send (the transport is rebuilt, the old one closed)', async () => {
    await as('alice').put(settings()).send(body).expect(200);
    await testMail().expect(201);
    await drainQueue('wb_platform', { ignoreDelay: true });
    await as('alice')
      .put(settings())
      .send({ ...body, host: 'smtp.other-example.com', password: CANARY })
      .expect(200);
    await testMail().expect(201);
    await drainQueue('wb_platform', { ignoreDelay: true });
    expect(made.filter((m) => m.ws === ws).map((m) => m.cfg.host)).toEqual([body.host, 'smtp.other-example.com']);
    expect(made.find((m) => m.ws === ws)!.closed).toBe(true);
  });

  test('DELETE returns the workspace to the deployment sender', async () => {
    await as('alice').put(settings()).send(body).expect(200);
    await as('alice').delete(settings()).expect(200);
    await testMail().expect(201);
    await drainQueue('wb_platform', { ignoreDelay: true });
    expect(deployment.calls).toHaveLength(1);
  });

  test('DELETE then a new PUT that ends at the same settings shape never reuses the old transport (revisions never repeat)', async () => {
    await as('alice').put(settings()).send(body).expect(200);
    await testMail().expect(201);
    await drainQueue('wb_platform', { ignoreDelay: true });
    await as('alice').delete(settings()).expect(200);
    await as('alice')
      .put(settings())
      .send({ ...body, host: 'smtp.second-example.com', password: 'canary-second-pw-1Zt' })
      .expect(200);
    await testMail().expect(201);
    await drainQueue('wb_platform', { ignoreDelay: true });
    const mine = made.filter((m) => m.ws === ws);
    expect(mine.map((m) => m.cfg.host)).toEqual([body.host, 'smtp.second-example.com']);
    expect(mine[1]!.cfg.password).toBe('canary-second-pw-1Zt');
  });

  test('two workspaces with relays never share a transport', async () => {
    const w2 = (await makeWorkspace('alice')).id;
    await as('alice').put(settings()).send(body).expect(200);
    await as('alice')
      .put(settings(w2))
      .send({ ...body, host: 'smtp.w2-example.com', password: 'canary-w2-pw-8Lk' })
      .expect(200);
    const sender = t.app.get<WorkspaceRelaySender>(CHANNEL_SENDER);
    const m = (k: string): SenderMessage => ({ channel: 'email', to: 'x@example.com', subject: 's', body: 'b', idempotencyKey: k });
    await sender.sendFor(ws, m('k-a'));
    await sender.sendFor(w2, m('k-b'));
    expect(made.map((x) => [x.ws, x.cfg.host])).toEqual([
      [ws, body.host],
      [w2, 'smtp.w2-example.com'],
    ]);
  });
});
