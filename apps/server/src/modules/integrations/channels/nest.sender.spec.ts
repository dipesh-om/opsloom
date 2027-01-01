import { NestSender } from './nest.sender';
import { type SenderMessage } from './sender.types';

const KEY = 'sk-nest-secret-123';
const BASE = 'https://nest.vendor.example/';
const msg = (over: Partial<SenderMessage> = {}): SenderMessage => ({ channel: 'sms', to: '+919000000008', body: 'hello', idempotencyKey: 'k1', ...over });
const fake = (status: number, json: unknown = { id: 'n-1' }) => jest.fn(async (_u: string, _i: RequestInit) => ({ status, json: async () => json }));
const make = (f: ReturnType<typeof fake>) => new NestSender(BASE, KEY, f);

describe('[integrations] NestSender', () => {
  test('supports sms, whatsapp and email; adapter is nest', () => {
    const s = make(fake(202));
    expect([s.supports('sms'), s.supports('whatsapp'), s.supports('email')]).toEqual([true, true, true]);
    expect(s.adapter()).toBe('nest');
  });

  test.each([
    ['sms', { to: '+919000000008' }, { channel: 'sms', to: '+919000000008', body: 'hello' }],
    ['whatsapp', { to: '+919000000008' }, { channel: 'whatsapp', to: '+919000000008', body: 'hello' }],
    ['email', { to: 'a@example.com', subject: 'Hi' }, { channel: 'email', to: 'a@example.com', body: 'hello', subject: 'Hi' }],
  ] as const)('sends %s with the right URL, headers and body; 202 is sent', async (channel, over, body) => {
    const f = fake(202);
    const r = await make(f).send(msg({ channel, ...over }));
    expect(r).toEqual({ status: 'sent', providerMessageId: 'n-1' });
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe('https://nest.vendor.example/nest/v1/messages');
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({ authorization: `Bearer ${KEY}`, 'idempotency-key': 'k1' });
    expect(JSON.parse(init.body as string)).toEqual(body);
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  test('200 is sent too', async () => {
    expect(await make(fake(200, { id: 'x' })).send(msg())).toEqual({ status: 'sent', providerMessageId: 'x' });
  });

  test('the same key sends once; a failed send is retried for real', async () => {
    const f = fake(202);
    const s = make(f);
    await s.send(msg());
    expect(await s.send(msg())).toEqual({ status: 'sent', providerMessageId: 'n-1' });
    expect(f).toHaveBeenCalledTimes(1);
    const g = jest.fn().mockResolvedValueOnce({ status: 503, json: async () => ({}) }).mockResolvedValueOnce({ status: 202, json: async () => ({ id: 'n-2' }) });
    const t = new NestSender(BASE, KEY, g);
    expect(await t.send(msg())).toMatchObject({ status: 'failed', retryable: true });
    expect(await t.send(msg())).toEqual({ status: 'sent', providerMessageId: 'n-2' });
    expect(g).toHaveBeenCalledTimes(2);
  });

  test.each([
    [400, 'invalid_message', false],
    [401, 'provider_error', false],
    [404, 'provider_error', false],
    [408, 'provider_error', true],
    [429, 'provider_error', true],
    [503, 'provider_error', true],
  ])('status %i maps to %s retryable=%s', async (status, code, retryable) => {
    expect(await make(fake(status)).send(msg())).toMatchObject({ status: 'failed', code, retryable });
  });

  test('a network error or timeout is a retryable provider_error', async () => {
    for (const err of [new TypeError('fetch failed'), Object.assign(new Error('timed out'), { name: 'TimeoutError' })]) {
      const f = jest.fn().mockRejectedValue(err);
      expect(await new NestSender(BASE, KEY, f).send(msg())).toMatchObject({ status: 'failed', code: 'provider_error', retryable: true });
    }
  });

  test('an invalid message or unsupported channel never reaches fetch', async () => {
    const f = fake(202);
    const s = make(f);
    expect(await s.send(msg({ to: 'nope' }))).toMatchObject({ code: 'invalid_message', retryable: false });
    expect(await s.send(msg({ channel: 'email', to: 'a@example.com' }))).toMatchObject({ code: 'invalid_message' });
    expect(await s.send({ ...msg(), channel: 'fax' as never })).toMatchObject({ code: 'unsupported_channel', retryable: false });
    expect(f).not.toHaveBeenCalled();
  });

  afterEach(() => jest.restoreAllMocks());

  test('the key and base URL never appear in results or logs', async () => {
    const spies = (['log', 'warn', 'error', 'debug'] as const).map((k) => jest.spyOn(console, k).mockImplementation(() => undefined));
    const results = [];
    for (const f of [fake(202), fake(400), fake(401), fake(503), jest.fn().mockRejectedValue(new Error(`boom ${BASE} ${KEY}`))]) {
      results.push(await new NestSender(BASE, KEY, f).send(msg()));
    }
    const out = JSON.stringify(results) + JSON.stringify(spies.flatMap((s) => s.mock.calls));
    expect(out).not.toContain(KEY);
    expect(out).not.toContain('nest.vendor.example');
  });

  test('concurrent sends with one key hit the vendor once; a different message under that key is refused', async () => {
    const f = fake(202);
    const s = make(f);
    const [a, b] = await Promise.all([s.send(msg()), s.send(msg())]);
    expect(a).toEqual(b);
    expect(f).toHaveBeenCalledTimes(1);
    expect(await s.send(msg({ body: 'other' }))).toMatchObject({ status: 'failed', code: 'invalid_message', retryable: false });
    expect(f).toHaveBeenCalledTimes(1);
  });

  test('any 2xx is sent (no duplicate from a 201 or 204)', async () => {
    expect(await make(fake(201)).send(msg())).toMatchObject({ status: 'sent' });
    expect(await make(fake(204, null)).send(msg({ idempotencyKey: 'k2' }))).toMatchObject({ status: 'sent', providerMessageId: '' });
  });

  test('a response body that echoes the key never reaches the result', async () => {
    const r = await make(fake(500, { error: `bad key ${KEY} at ${BASE}` })).send(msg());
    expect(JSON.stringify(r)).not.toContain(KEY);
    expect(JSON.stringify(r)).not.toContain('nest.vendor.example');
  });

  test('refuses an empty key or a bad base URL at construction', () => {
    expect(() => new NestSender(BASE, '', fake(202))).toThrow();
    expect(() => new NestSender('nest.vendor.example', KEY, fake(202))).toThrow();
    expect(() => new NestSender('https://u:p@nest.vendor.example', KEY, fake(202))).toThrow();
    expect(() => new NestSender('https://nest.vendor.example/?q=1', KEY, fake(202))).toThrow();
  });

  test('never follows a redirect, and the key is not an enumerable property', async () => {
    const f = fake(202);
    const s = make(f);
    await s.send(msg());
    expect(f.mock.calls[0]![1].redirect).toBe('error');
    expect(JSON.stringify(s)).not.toContain(KEY);
    expect(require('node:util').inspect(s, { showHidden: true })).not.toContain(KEY);
  });

  test('a whitespace key is refused at construction', () => {
    expect(() => new NestSender(BASE, '   ', fake(202))).toThrow();
  });
});
