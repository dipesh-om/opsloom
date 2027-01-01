import { SmtpSender } from './smtp.sender';
import { ChannelRouter } from './channel-router';
import { type SenderMessage } from './sender.types';
import { LogSender, NoSender } from './sender.port';

const email = (over: Partial<SenderMessage> = {}): SenderMessage => ({ channel: 'email', to: 'a@example.com', subject: 'Hi', body: 'Hello <b>', idempotencyKey: 'k1', ...over });
const transport = (impl: (o: Record<string, unknown>) => Promise<{ messageId: string }>) => ({ sendMail: jest.fn(impl) });

describe('[integrations] SmtpSender', () => {
  test('supports only email', () => {
    const s = new SmtpSender(transport(async () => ({ messageId: 'm' })), 'no-reply@x.test');
    expect([s.supports('email'), s.supports('sms'), s.supports('whatsapp')]).toEqual([true, false, false]);
  });

  test('sends text and escaped html with the from address and an idempotency header', async () => {
    const t = transport(async () => ({ messageId: '<abc@x>' }));
    const r = await new SmtpSender(t, 'no-reply@x.test').send(email());
    expect(r).toEqual({ status: 'sent', providerMessageId: '<abc@x>' });
    const o = t.sendMail.mock.calls[0]![0];
    expect(o).toMatchObject({ from: 'no-reply@x.test', to: { address: 'a@example.com', name: '' }, subject: 'Hi', text: 'Hello <b>' });
    expect(o.html).toContain('Hello &lt;b&gt;');
    expect(o.headers).toMatchObject({ 'X-WB-Idempotency-Key': 'k1' });
  });

  test('an invalid message or another channel never reaches the transport', async () => {
    const t = transport(async () => ({ messageId: 'm' }));
    const s = new SmtpSender(t, 'f@x.test');
    expect(await s.send(email({ subject: '' }))).toMatchObject({ code: 'invalid_message', retryable: false });
    expect(await s.send({ ...email(), channel: 'sms', to: '+919000000008' })).toMatchObject({ code: 'unsupported_channel', retryable: false });
    expect(t.sendMail).not.toHaveBeenCalled();
  });

  test('the same idempotency key sends once, concurrent or repeated; a failed send is retried for real', async () => {
    let n = 0;
    const t = transport(async () => {
      if (++n === 1) throw Object.assign(new Error('x'), { responseCode: 451 });
      return { messageId: `m${n}` };
    });
    const s = new SmtpSender(t, 'f@x.test');
    expect(await s.send(email())).toMatchObject({ status: 'failed', retryable: true });
    const [a, b] = await Promise.all([s.send(email()), s.send(email())]);
    expect(a).toEqual(b);
    expect(await s.send(email())).toEqual(a);
    expect(t.sendMail).toHaveBeenCalledTimes(2);
    await s.send(email({ idempotencyKey: 'k2' }));
    expect(t.sendMail).toHaveBeenCalledTimes(3);
  });

  test('the same key with a different message is refused, not answered with the first result', async () => {
    const t = transport(async () => ({ messageId: 'm' }));
    const s = new SmtpSender(t, 'f@x.test');
    await s.send(email());
    expect(await s.send(email({ to: 'other@example.com' }))).toMatchObject({ status: 'failed', code: 'invalid_message', retryable: false });
    expect(await s.send(email({ body: 'changed' }))).toMatchObject({ code: 'invalid_message' });
    expect(t.sendMail).toHaveBeenCalledTimes(1);
  });

  test('more than 1000 concurrent in-flight sends still dedupe their own key', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const t = transport(async () => { await gate; return { messageId: 'm' }; });
    const s = new SmtpSender(t, 'f@x.test');
    const first = s.send(email({ idempotencyKey: 'k-0' }));
    const rest = Array.from({ length: 1100 }, (_v, i) => s.send(email({ idempotencyKey: `k-${i + 1}` })));
    const again = s.send(email({ idempotencyKey: 'k-0' }));
    release();
    await Promise.all([first, again, ...rest]);
    expect(t.sendMail).toHaveBeenCalledTimes(1101);
  });

  test('fromUrl passes explicit options with timeouts and no URL query passthrough', () => {
    const opts = (url: string, tls: boolean) => ((SmtpSender.fromUrl(url, 'f@x.test', tls) as unknown as { transport: { options: Record<string, unknown> } }).transport.options);
    const o = opts('smtp://u%40x:p%3Aw@mail.example.com:587?tls.rejectUnauthorized=false&host=evil.test', true);
    expect(o).toMatchObject({ host: 'mail.example.com', port: 587, secure: false, requireTLS: true, auth: { user: 'u@x', pass: 'p:w' }, connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 15_000 });
    expect(JSON.stringify(o)).not.toContain('rejectUnauthorized');
    expect(opts('smtps://h', false)).toMatchObject({ port: 465, secure: true });
    expect(opts('smtp://h', false)).toMatchObject({ port: 587, secure: false });
  });

  test('an invalid MAIL_FROM is refused at construction', () => {
    expect(() => new SmtpSender(transport(async () => ({ messageId: 'm' })), 'x\r\nBcc: e@x.test')).toThrow('MAIL_FROM');
    expect(() => new SmtpSender(transport(async () => ({ messageId: 'm' })), 'WB <no-reply@x.test>')).not.toThrow();
    expect(() => new SmtpSender(transport(async () => ({ messageId: 'm' })), 'Acme, Inc <no-reply@x.test>')).toThrow('MAIL_FROM');
  });

  test.each([
    ['a comma list', 'a@x.test,b@x.test'],
    ['an angle form', 'A <a@x.test>'],
    ['a quote', '"a"@x.test'],
    ['a semicolon', 'a@x.test;b@x.test'],
    ['parentheses', 'a(c)@x.test'],
    ['a control character', 'a\u0001@x.test'],
    ['a DEL character', 'a\u007f@x.test'],
  ])('a recipient with %s is refused', async (_n, to) => {
    const t = transport(async () => ({ messageId: 'm' }));
    expect(await new SmtpSender(t, 'f@x.test').send(email({ to }))).toMatchObject({ code: 'invalid_message' });
    expect(t.sendMail).not.toHaveBeenCalled();
  });

  test('control characters in the subject and an oversized body are refused', async () => {
    const t = transport(async () => ({ messageId: 'm' }));
    const s = new SmtpSender(t, 'f@x.test');
    expect(await s.send(email({ subject: 'a\u0000b' }))).toMatchObject({ code: 'invalid_message' });
    expect(await s.send(email({ body: 'x'.repeat(65_537) }))).toMatchObject({ code: 'invalid_message' });
    expect(t.sendMail).not.toHaveBeenCalled();
  });

  test('header injection in the subject or recipient is refused', async () => {
    const t = transport(async () => ({ messageId: 'm' }));
    const s = new SmtpSender(t, 'f@x.test');
    expect(await s.send(email({ subject: 'x\r\nBcc: evil@x.test' }))).toMatchObject({ code: 'invalid_message' });
    expect(await s.send(email({ to: 'a@x.test\r\nBcc: e@x.test' }))).toMatchObject({ code: 'invalid_message' });
    expect(t.sendMail).not.toHaveBeenCalled();
  });

  test.each([
    ['a 4xx reply is retryable', { responseCode: 451 }, true],
    ['a connection error is retryable', { code: 'ECONNECTION' }, true],
    ['a 5xx reply is permanent', { responseCode: 550 }, false],
  ])('%s, and the error text is generic', async (_n, err, retryable) => {
    const t = transport(async () => { throw Object.assign(new Error('boom smtp://user:pass@host'), err); });
    const r = await new SmtpSender(t, 'f@x.test').send(email());
    expect(r).toMatchObject({ status: 'failed', code: 'provider_error', retryable });
    expect(JSON.stringify(r)).not.toContain('pass');
  });
});

describe('[integrations] ChannelRouter', () => {
  test('routes each message to the sender registered for its channel', async () => {
    const mail = new LogSender({ log: () => undefined, retain: true });
    const sms = new LogSender({ log: () => undefined, retain: true });
    const r = new ChannelRouter({ email: mail, sms });
    await r.send(email());
    await r.send({ channel: 'sms', to: '+919000000008', body: 'x', idempotencyKey: 'k2' });
    expect([mail.sent.length, sms.sent.length]).toEqual([1, 1]);
    expect([r.supports('email'), r.supports('sms'), r.supports('whatsapp')]).toEqual([true, true, false]);
  });

  test('a channel with no sender fails closed as unsupported_channel', async () => {
    const r = new ChannelRouter({ email: new NoSender() });
    expect(await r.send({ channel: 'whatsapp', to: '+919000000008', body: 'x', idempotencyKey: 'k' })).toMatchObject({ status: 'failed', code: 'unsupported_channel', retryable: false });
  });
});
