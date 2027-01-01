import { ChannelRouter } from './channel-router';
import { Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { NestSender } from './nest.sender';
import { CHANNEL_SENDER, CHANNEL_SENDER_PROVIDER, LogSender, NoSender, maskRecipient, senderFromEnv, type SenderMessage } from './sender.port';
import { IdentityModule } from '../../identity/identity.module';
import { IntegrationsModule } from '../integrations.module';

const msg = (over: Partial<SenderMessage> = {}): SenderMessage => ({
  channel: 'sms',
  to: '+919000000008',
  body: 'Your code is 123456',
  idempotencyKey: 'k1',
  ...over,
});
const quiet = { log: () => undefined };

describe('[integrations] sender port: LogSender', () => {
  test('reports sent with a provider id; retains bodies only when asked', async () => {
    const s = new LogSender({ ...quiet, retain: true });
    const r = await s.send(msg());
    expect(r.status === 'sent' && r.providerMessageId).toMatch(/^log-/);
    expect(s.sent).toHaveLength(1);
    const d = new LogSender(quiet);
    await d.send(msg());
    expect(d.sent).toHaveLength(0);
  });

  test('the same idempotency key is delivered once and returns the first result', async () => {
    const s = new LogSender({ ...quiet, retain: true });
    const a = await s.send(msg());
    expect(await s.send(msg())).toEqual(a);
    await s.send(msg({ idempotencyKey: 'k2' }));
    expect(s.sent).toHaveLength(2);
  });

  test('the idempotency map is capped, oldest evicted', async () => {
    const s = new LogSender({ ...quiet, retain: true, maxKeys: 2 });
    for (const k of ['a', 'b', 'c']) await s.send(msg({ idempotencyKey: k }));
    await s.send(msg({ idempotencyKey: 'a' }));
    expect(s.sent).toHaveLength(4);
  });

  test.each([
    ['empty recipient', { to: '' }],
    ['non-E.164 phone', { to: '9000000008' }],
    ['text to another country', { to: '+14155550123' }],
    ['text to a landline', { to: '+91' + '1123456789' }],
    ['text to a number with the trunk zero', { to: '+91' + '09000000008' }],
    ['empty body', { body: '' }],
    ['empty key', { idempotencyKey: '' }],
    ['email without subject', { channel: 'email' as const, to: 'a@b.co' }],
    ['email to a phone', { channel: 'email' as const, to: '+919000000008', subject: 's' }],
  ])('refuses %s as invalid_message, non-retryable', async (_n, over) => {
    const s = new LogSender({ ...quiet, retain: true });
    expect(await s.send(msg(over))).toMatchObject({ status: 'failed', code: 'invalid_message', retryable: false });
    expect(s.sent).toHaveLength(0);
  });

  test('the country rule is for texts only: WhatsApp takes any E.164 number', async () => {
    expect((await new LogSender(quiet).send(msg({ channel: 'whatsapp', to: '+14155550123' }))).status).toBe('sent');
  });

  test('an unknown channel is unsupported_channel', async () => {
    const r = await new LogSender(quiet).send(msg({ channel: 'pigeon' as never }));
    expect(r).toMatchObject({ status: 'failed', code: 'unsupported_channel' });
  });

  test('the log line masks the recipient, hashes the key and never contains the body', async () => {
    const lines: string[] = [];
    await new LogSender({ log: (l) => lines.push(l) }).send(msg({ idempotencyKey: 'otp-9000000008-123456' }));
    const out = lines.join('\n');
    for (const secret of ['9000000008', '123456', 'otp-']) expect(out).not.toContain(secret);
    expect(out).toMatch(/key [0-9a-f]{8}/);
  });

  test('maskRecipient keeps only a short tail', () => {
    expect(maskRecipient('+919000000008')).toBe('***0008');
    expect(maskRecipient('12')).toBe('***');
  });
});

describe('[integrations] sender port: binding', () => {
  test('NoSender fails closed, supports nothing', async () => {
    const s = new NoSender();
    expect(s.supports()).toBe(false);
    expect(await s.send()).toMatchObject({ status: 'failed', code: 'not_configured', retryable: false });
  });

  test.each([
    ['unset', {}, NoSender],
    ['production, unset', { NODE_ENV: 'production' }, NoSender],
    ['production, log requested', { NODE_ENV: 'production', CHANNEL_SENDER: 'log' }, NoSender],
    ['dev without opt-in', { NODE_ENV: 'development' }, NoSender],
    ['dev with opt-in', { NODE_ENV: 'development', CHANNEL_SENDER: 'log' }, ChannelRouter],
    ['smtp configured', { NODE_ENV: 'production', SMTP_URL: 'smtps://h:465', MAIL_FROM: 'a@x.test' }, ChannelRouter],
    ['smtp without MAIL_FROM', { SMTP_URL: 'smtps://h:465' }, NoSender],
  ])('senderFromEnv: %s', (_n, env, cls) => {
    expect(senderFromEnv(env as NodeJS.ProcessEnv)).toBeInstanceOf(cls);
  });

  test('SMTP carries email only; sms and whatsapp are unsupported without the log opt-in, also in production', async () => {
    const env = { NODE_ENV: 'production', CHANNEL_SENDER: 'log', SMTP_URL: 'smtps://h:465', MAIL_FROM: 'a@x.test' } as NodeJS.ProcessEnv;
    const s = senderFromEnv(env);
    expect([s.supports('email'), s.supports('sms'), s.supports('whatsapp')]).toEqual([true, false, false]);
    expect(await s.send(msg())).toMatchObject({ code: 'unsupported_channel' });
  });

  test.each([
    ['a remote host, plaintext flag, development', { NODE_ENV: 'development', SMTP_ALLOW_PLAINTEXT: 'true' }, undefined],
    ['a remote host, no flag', { NODE_ENV: 'development' }, true],
    ['a remote host, flag is not the literal true', { NODE_ENV: 'development', SMTP_ALLOW_PLAINTEXT: '1' }, true],
    ['a remote host, plaintext flag, production', { NODE_ENV: 'production', SMTP_ALLOW_PLAINTEXT: 'true' }, true],
    ['loopback, production', { NODE_ENV: 'production', SMTP_URL: 'smtp://127.0.0.1:1025' }, undefined],
  ])('SMTP TLS policy: %s', (_n, env, requireTLS) => {
    const router = senderFromEnv({ SMTP_URL: 'smtp://mail.example.com:587', MAIL_FROM: 'a@x.test', ...env } as NodeJS.ProcessEnv) as ChannelRouter;
    const t = router.senderFor('email') as unknown as { transport: { options: { requireTLS?: boolean } } };
    expect(t.transport.options.requireTLS).toBe(requireTLS);
  });

  test('an invalid MAIL_FROM stops the bind', () => {
    expect(() => senderFromEnv({ SMTP_URL: 'smtp://h:25', MAIL_FROM: 'bad\nfrom' } as NodeJS.ProcessEnv)).toThrow('MAIL_FROM');
  });

  test('Nest DI: a built container resolves CHANNEL_SENDER (fail closed by default); IntegrationsModule exports it', async () => {
    @Module({ providers: [CHANNEL_SENDER_PROVIDER], exports: [CHANNEL_SENDER] })
    class M {}
    const ref = await Test.createTestingModule({ imports: [M] }).compile();
    expect(ref.get(CHANNEL_SENDER, { strict: false })).toBeInstanceOf(NoSender);
    expect(Reflect.getMetadata('exports', IntegrationsModule)).toContain(CHANNEL_SENDER);
    // integrations binds the workspace-aware sender (the delivery worker's `sendFor`); identity keeps the deployment-only provider, so
    // a workspace's relay can never carry auth mail (SMS OTP, magic links)
    const provided = (m: unknown) => (Reflect.getMetadata('providers', m as object) as unknown[]).filter((p) => (p as { provide?: unknown }).provide === CHANNEL_SENDER);
    expect(provided(IntegrationsModule)).toHaveLength(1);
    expect(provided(IntegrationsModule)).not.toContain(CHANNEL_SENDER_PROVIDER);
    expect(Reflect.getMetadata('providers', IdentityModule)).toContain(CHANNEL_SENDER_PROVIDER);
    expect(Reflect.getMetadata('exports', IdentityModule)).not.toContain(CHANNEL_SENDER);
  });

  test('LogSender retains bodies under NODE_ENV=test only', async () => {
    const send = async (nodeEnv: string) => {
      const router = senderFromEnv({ CHANNEL_SENDER: 'log', NODE_ENV: nodeEnv } as NodeJS.ProcessEnv) as ChannelRouter;
      await router.send(msg());
      return (router.senderFor('sms') as LogSender).sent.length;
    };
    expect(await send('test')).toBe(1);
    expect(await send('development')).toBe(0);
  });
});

describe('[integrations] sender port: Nest binding (CE-I3 T2)', () => {
  const NEST = { NEST_API_BASE: 'https://nest.vendor.example', NEST_API_KEY: 'sk-nest-secret-123' };
  const bind = (env: Record<string, string | undefined>) => senderFromEnv(env as NodeJS.ProcessEnv) as ChannelRouter;

  test('sms and whatsapp go by Nest; email stays on SMTP; Nest wins over the log opt-in', () => {
    const r = bind({ ...NEST, NODE_ENV: 'production', SMTP_URL: 'smtps://h:465', MAIL_FROM: 'a@x.test', CHANNEL_SENDER: 'log' });
    expect(r.senderFor('sms')).toBeInstanceOf(NestSender);
    expect(r.senderFor('whatsapp')).toBeInstanceOf(NestSender);
    expect(r.adapter('email')).toBe('smtp');
    expect(r.adapter('sms')).toBe('nest');
  });

  test('without SMTP, email is unsupported unless NEST_EMAIL=true', () => {
    expect(bind({ ...NEST }).supports('email')).toBe(false);
    expect(bind({ ...NEST, NEST_EMAIL: 'true' }).adapter('email')).toBe('nest');
    expect(bind({ ...NEST, NEST_EMAIL: '1' }).supports('email')).toBe(false);
    expect(bind({ ...NEST, NEST_EMAIL: 'true', SMTP_URL: 'smtps://h:465', MAIL_FROM: 'a@x.test' }).adapter('email')).toBe('nest');
  });

  test('one of the two variables alone stops the bind, without echoing a value', () => {
    for (const env of [{ NEST_API_BASE: NEST.NEST_API_BASE }, { NEST_API_KEY: NEST.NEST_API_KEY }]) {
      let msg = '';
      try {
        bind(env);
      } catch (e) {
        msg = (e as Error).message;
      }
      expect(msg).toMatch(/NEST_API_(BASE|KEY)/);
      expect(msg).not.toContain(NEST.NEST_API_KEY);
      expect(msg).not.toContain('nest.vendor.example');
    }
  });

  test('a bad base URL stops the bind; production needs https unless loopback', () => {
    expect(() => bind({ ...NEST, NEST_API_BASE: 'nest.vendor.example' })).toThrow('NEST_API_BASE');
    expect(() => bind({ ...NEST, NODE_ENV: 'production', NEST_API_BASE: 'http://nest.vendor.example' })).toThrow('NEST_API_BASE');
    expect(bind({ ...NEST, NODE_ENV: 'production', NEST_API_BASE: 'http://127.0.0.1:56704' }).adapter('sms')).toBe('nest');
    expect(bind({ ...NEST, NODE_ENV: 'development', NEST_API_BASE: 'http://nest.vendor.example' }).adapter('sms')).toBe('nest');
  });

  test('production loopback forms, lookalike hosts, credentials, query and fragment', () => {
    const prod = { ...NEST, NODE_ENV: 'production' };
    expect(bind({ ...prod, NEST_API_BASE: 'http://[::1]:56704' }).adapter('sms')).toBe('nest');
    expect(bind({ ...prod, NEST_API_BASE: 'http://localhost:56704' }).adapter('sms')).toBe('nest');
    expect(() => bind({ ...prod, NEST_API_BASE: 'http://127.0.0.1.evil.com' })).toThrow('NEST_API_BASE');
    for (const base of ['https://u:p@nest.vendor.example', 'https://nest.vendor.example?x=1', 'https://nest.vendor.example#f']) {
      expect(() => bind({ ...NEST, NEST_API_BASE: base })).toThrow('NEST_API_BASE');
    }
    for (const key of ['  ', 'a b', 'bad\nkey', ' lead', 'k\u00e9y']) expect(() => bind({ NEST_API_BASE: NEST.NEST_API_BASE, NEST_API_KEY: key })).toThrow('NEST_API_KEY');
  });

  test('empty values count as unset', () => {
    expect(senderFromEnv({ NEST_API_BASE: '', NEST_API_KEY: '' } as NodeJS.ProcessEnv)).toBeInstanceOf(NoSender);
  });

  test('a send goes to the base URL with the Bearer key', async () => {
    const calls: { url: string; auth: string }[] = [];
    const real = global.fetch;
    global.fetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, auth: (init.headers as Record<string, string>).authorization });
      return { status: 202, json: async () => ({ id: 'NST-00001' }) };
    }) as unknown as typeof fetch;
    try {
      const r = await bind({ ...NEST }).send({ channel: 'sms', to: '+919000000008', body: 'otp', idempotencyKey: 'k' });
      expect(r).toEqual({ status: 'sent', providerMessageId: 'NST-00001' });
      expect(calls).toEqual([{ url: 'https://nest.vendor.example/nest/v1/messages', auth: `Bearer ${NEST.NEST_API_KEY}` }]);
    } finally {
      global.fetch = real;
    }
  });
});
