import { IdentityMailer } from './identity.mailer';

describe('[security] IdentityMailer', () => {
  const sent: Record<string, string>[] = [];
  const transport = { sendMail: jest.fn((m: Record<string, string>) => Promise.resolve(void sent.push(m))) };
  const mailer = new IdentityMailer(transport as never, 'Acme <no-reply@acme.example.com>');
  beforeEach(() => {
    sent.length = 0;
    transport.sendMail.mockClear();
  });

  test.each([
    ['sendMagicLink', 'Sign in'],
    ['sendVerification', 'Verify'],
    ['sendPasswordReset', 'Reset'],
  ] as const)('%s sends one mail from MAIL_FROM carrying the link in text and html', async (method, word) => {
    await mailer[method]('a@example.com', 'https://p.example.com/v1/auth/x?token=t&callbackURL=%2F');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ from: 'Acme <no-reply@acme.example.com>', to: 'a@example.com' });
    expect(sent[0].subject).toContain(word);
    expect(sent[0].text).toContain('https://p.example.com/v1/auth/x?token=t&callbackURL=%2F');
    expect(sent[0].html).toContain('token=t&amp;callbackURL=%2F'); // the href is html-escaped
  });

  test('escapes markup in the link and never logs it', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    await mailer.sendMagicLink('a@example.com', 'https://x/"><script>1</script>');
    expect(sent[0].html).not.toContain('<script>');
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });

  test('a transport failure rejects (callers decide whether to swallow)', async () => {
    transport.sendMail.mockRejectedValueOnce(new Error('smtp down'));
    await expect(mailer.sendMagicLink('a@example.com', 'https://x')).rejects.toThrow('smtp down');
  });

  test('expiry text matches the one hour magic link', async () => {
    await mailer.sendMagicLink('a@example.com', 'https://x');
    expect(sent[0].text).toContain('1 hour');
    expect(sent[0].text).not.toContain('5 minutes');
  });

  test('fromUrl: requireTLS only when asked', () => {
    const opt = (m: IdentityMailer) => (m as unknown as { transport: { options: { requireTLS?: boolean } } }).transport.options.requireTLS;
    expect(opt(IdentityMailer.fromUrl('smtp://mail.example.com:587', 'a@b.c', true))).toBe(true);
    expect(opt(IdentityMailer.fromUrl('smtp://localhost:1025', 'a@b.c'))).toBeFalsy();
  });

  test('fromUrl: connection, greeting and socket timeouts are set', () => {
    const o = (IdentityMailer.fromUrl('smtp://localhost:1025', 'a@b.c') as unknown as { transport: { options: Record<string, number> } }).transport.options;
    expect([o.connectionTimeout, o.greetingTimeout, o.socketTimeout]).toEqual([10_000, 10_000, 15_000]);
  });
});
