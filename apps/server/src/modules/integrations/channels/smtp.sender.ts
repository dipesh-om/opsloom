import { createHash } from 'node:crypto';
import { createTransport } from 'nodemailer';
import { classifyMailError } from '../../../common/mail/error-class';
import { isFromAddress, smtpOptionsFromUrl } from '../../../common/mail/mail-config';
import { type ChannelSender, type SenderChannel, type SenderMessage, type SendResult, validateMessage } from './sender.types';

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** The slice of a nodemailer transport used here. */
export interface MailTransport {
  sendMail(options: Record<string, unknown>): Promise<{ messageId?: string }>;
}

/** Transient: a 4xx reply or a connection-level failure. Everything else (5xx, bad address) will fail again. */
const retryableOf = (err: unknown): boolean => {
  const e = err as { responseCode?: number; code?: string };
  if (typeof e.responseCode === 'number') return e.responseCode >= 400 && e.responseCode < 500;
  return typeof e.code === 'string' && ['ECONNECTION', 'ETIMEDOUT', 'ESOCKET', 'ECONNRESET', 'EDNS', 'ETIMEOUT'].includes(e.code);
};

/** Idempotency keys remembered; the oldest is evicted. */
const MAX_KEYS = 1000;

/**
 * The email adapter (CE-I1): nodemailer over `SMTP_URL`. Email only. The error text is generic: the transport message
 * can carry the SMTP URL with its credentials, so it is never returned or logged.
 *
 * Idempotency: a `sent` result is remembered per key (this process, last 1000), and a call racing an in-flight call with
 * the same key waits for it. A failed send is forgotten so the retry really sends. Not covered: a connection lost AFTER
 * the message was handed over (the retry may deliver twice) and a restart (the memory is not durable); the outbox slice
 * owns durable dedupe.
 */
export class SmtpSender implements ChannelSender {
  readonly #byKey = new Map<string, { fingerprint: string; attempt: Promise<SendResult>; settled: boolean }>();

  constructor(
    private readonly transport: MailTransport,
    private readonly from: string,
  ) {
    if (!isFromAddress(from)) throw new Error('MAIL_FROM is not a valid sender address');
  }

  static fromUrl(smtpUrl: string, from: string, requireTls = false): SmtpSender {
    return new SmtpSender(createTransport(smtpOptionsFromUrl(smtpUrl, requireTls)), from);
  }

  adapter(): 'smtp' {
    return 'smtp';
  }

  supports(channel: SenderChannel): boolean {
    return channel === 'email';
  }

  async send(m: SenderMessage): Promise<SendResult> {
    if (m.channel !== 'email') return { status: 'failed', code: 'unsupported_channel', error: 'smtp sender carries email only', retryable: false };
    const invalid = validateMessage(m);
    if (invalid) return { status: 'failed', code: 'invalid_message', error: invalid, retryable: false };
    const fingerprint = createHash('sha256').update(JSON.stringify([m.to, m.subject, m.body])).digest('hex');
    const prior = this.#byKey.get(m.idempotencyKey);
    if (prior) {
      if (prior.fingerprint !== fingerprint) return { status: 'failed', code: 'invalid_message', error: 'idempotencyKey was already used for a different message', retryable: false };
      return prior.attempt;
    }
    const entry = { fingerprint, attempt: this.#deliver(m), settled: false };
    this.#byKey.set(m.idempotencyKey, entry);
    this.#evict();
    const result = await entry.attempt;
    entry.settled = true;
    if (result.status === 'failed' && this.#byKey.get(m.idempotencyKey) === entry) this.#byKey.delete(m.idempotencyKey);
    return result;
  }

  /** Over the cap, drop the oldest SETTLED entry; an in-flight one is never evicted (its racing callers still dedupe). */
  #evict(): void {
    if (this.#byKey.size <= MAX_KEYS) return;
    for (const [k, e] of this.#byKey) {
      if (e.settled) {
        this.#byKey.delete(k);
        return;
      }
    }
  }

  async #deliver(m: SenderMessage): Promise<SendResult> {
    try {
      const info = await this.transport.sendMail({
        from: this.from,
        // `name: ''` makes nodemailer take the value as one mailbox, never as an address list.
        to: { address: m.to, name: '' },
        subject: m.subject,
        text: m.body,
        html: `<p>${esc(m.body).replace(/\n/g, '<br>')}</p>`,
        headers: { 'X-WB-Idempotency-Key': m.idempotencyKey },
      });
      return { status: 'sent', providerMessageId: info.messageId ?? '' };
    } catch (err) {
      return { status: 'failed', code: 'provider_error', error: 'smtp send failed', retryable: retryableOf(err), errorClass: classifyMailError(err) };
    }
  }
}
