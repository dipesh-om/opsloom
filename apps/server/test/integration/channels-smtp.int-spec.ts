import { SmtpSender } from '../../src/modules/integrations/channels/smtp.sender';
import { mailpitMessagesTo } from '../support/mailpit';

// CE-I1: a real SMTP send to the stack's Mailpit (SMTP_URL / MAILPIT_URL), and a real connection failure.
const SMTP_URL = process.env.SMTP_URL;

describe('[integrations] SmtpSender against Mailpit', () => {
  test('an email lands in Mailpit with its subject and recipient', async () => {
    if (!SMTP_URL) throw new Error('SMTP_URL is not set: start the stack with `node scripts/stack.mjs up <name> <base> --with mail` (Mailpit is opt-in)');
    const to = `ce-i1-${Date.now()}@example.test`;
    const r = await SmtpSender.fromUrl(SMTP_URL, 'no-reply@wb.test').send({ channel: 'email', to, subject: 'CE-I1 hello', body: 'Your OTP is not here', idempotencyKey: 'ce-i1-1' });
    expect(r.status).toBe('sent');
    const msgs = await mailpitMessagesTo(to, { expectAtLeast: 1 });
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.Subject).toBe('CE-I1 hello');
  });

  test('an unreachable server is a retryable failure with a generic message', async () => {
    const r = await SmtpSender.fromUrl('smtp://127.0.0.1:1', 'no-reply@wb.test').send({ channel: 'email', to: 'a@example.test', subject: 's', body: 'b', idempotencyKey: 'ce-i1-2' });
    expect(r).toEqual({ status: 'failed', code: 'provider_error', error: 'smtp send failed', retryable: true, errorClass: 'unreachable' });
  });
});
