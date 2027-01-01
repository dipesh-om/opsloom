import { Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { smtpNeedsTls } from '../../../common/mail/mail-config';
import { NestSender } from './nest.sender';
import { ChannelRouter } from './channel-router';
import { SmtpSender } from './smtp.sender';
import { type ChannelSender, type SenderChannel, type SenderMessage, type SendResult, maskRecipient, validateMessage } from './sender.types';

// CE-I1: the notification channel sender port. One seam for SMS, WhatsApp and email so callers (phone OTP, the notify
// emitter) never know the vendor. Adapters (SMTP, Nest, Chatwoot) implement `ChannelSender`; `LogSender` is the mock that
// records instead of sending. No adapter here holds or logs a credential.

export * from './sender.types';

/** Nest injection token for the active sender. */
export const CHANNEL_SENDER = Symbol('CHANNEL_SENDER');

/** The production default: delivers nothing and says so, so a caller never believes an OTP was sent. */
export class NoSender implements ChannelSender {
  supports(): boolean {
    return false;
  }
  async send(): Promise<SendResult> {
    return { status: 'failed', code: 'not_configured', error: 'no channel sender is configured', retryable: false };
  }
}

export interface LogSenderOptions {
  /** Keep the delivered messages (bodies, so OTP codes) in `sent`. Test only; off by default. */
  retain?: boolean;
  /** Idempotency entries kept (oldest evicted). Default 1000. */
  maxKeys?: number;
  log?: (line: string) => void;
}

/** The log mock: dedupes by key, logs only the channel, a masked recipient and a key hash, never the body. */
export class LogSender implements ChannelSender {
  readonly sent: SenderMessage[] = [];
  readonly #byKey = new Map<string, SendResult>();
  readonly #retain: boolean;
  readonly #maxKeys: number;
  readonly #log: (line: string) => void;
  #n = 0;

  constructor(opts: LogSenderOptions = {}) {
    const logger = new Logger('LogSender');
    this.#retain = opts.retain ?? false;
    this.#maxKeys = opts.maxKeys ?? 1000;
    this.#log = opts.log ?? ((l) => logger.log(l));
  }

  supports(): boolean {
    return true;
  }

  adapter(): 'log' {
    return 'log';
  }

  async send(message: SenderMessage): Promise<SendResult> {
    if (!['sms', 'whatsapp', 'email'].includes(message.channel)) {
      return { status: 'failed', code: 'unsupported_channel', error: 'unsupported channel', retryable: false };
    }
    const invalid = validateMessage(message);
    if (invalid) return { status: 'failed', code: 'invalid_message', error: invalid, retryable: false };
    const prior = this.#byKey.get(message.idempotencyKey);
    if (prior) return prior;
    if (this.#retain) this.sent.push(message);
    const result: SendResult = { status: 'sent', providerMessageId: `log-${++this.#n}` };
    this.#byKey.set(message.idempotencyKey, result);
    if (this.#byKey.size > this.#maxKeys) this.#byKey.delete(this.#byKey.keys().next().value as string);
    const keyHash = createHash('sha256').update(message.idempotencyKey).digest('hex').slice(0, 8);
    this.#log(`sender mock: ${message.channel} to ${maskRecipient(message.to)} (key ${keyHash})`);
    return result;
  }
}

/**
 * The Nest adapter from `NEST_API_BASE` + `NEST_API_KEY`: both or neither (one alone stops the bind; the message names the
 * variable, never a value). In production the base must be https unless it is loopback.
 */
const nestFromEnv = (env: NodeJS.ProcessEnv): NestSender | null => {
  const base = env.NEST_API_BASE || undefined;
  const key = env.NEST_API_KEY || undefined;
  if (!base && !key) return null;
  if (!base) throw new Error('NEST_API_BASE is required when NEST_API_KEY is set');
  if (!key || !/^[\x21-\x7e]+$/.test(key)) throw new Error('NEST_API_KEY must be set (printable characters, no spaces) when NEST_API_BASE is set');
  if (!/^https?:\/\/[^\s/]/.test(base) || !URL.canParse(base)) throw new Error('NEST_API_BASE is not a valid http(s) URL');
  const { protocol, hostname, username, password, search, hash } = new URL(base);
  if (username || password || search || hash) throw new Error('NEST_API_BASE must not carry credentials, a query or a fragment');
  const loopback = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
  if (env.NODE_ENV === 'production' && protocol !== 'https:' && !loopback) throw new Error('NEST_API_BASE must be https in production');
  return new NestSender(base, key);
};

/**
 * Fail closed. Email goes by SMTP when `SMTP_URL` and `MAIL_FROM` are set (STARTTLS required off loopback/Mailpit unless
 * `SMTP_ALLOW_PLAINTEXT=true` outside production; an invalid `MAIL_FROM` throws at bind). SMS and WhatsApp go by Nest when `NEST_API_BASE` and `NEST_API_KEY` are set (email too with `NEST_EMAIL=true`); otherwise they use `LogSender` when
 * `CHANNEL_SENDER=log` is set explicitly and NODE_ENV is not production (it retains messages only under NODE_ENV=test).
 * A channel with no sender fails as `unsupported_channel`; with nothing configured at all the sender is `NoSender`.
 */
export const senderFromEnv = (env: NodeJS.ProcessEnv = process.env): ChannelSender => {
  const byChannel: Partial<Record<SenderChannel, ChannelSender>> = {};
  if (env.SMTP_URL && env.MAIL_FROM) {
    // The plaintext opt-in is the literal "true" and never applies in production (loopback/Mailpit hosts need no TLS anyway).
    const allowPlaintext = env.SMTP_ALLOW_PLAINTEXT === 'true' && env.NODE_ENV !== 'production';
    byChannel.email = SmtpSender.fromUrl(env.SMTP_URL, env.MAIL_FROM, !allowPlaintext && smtpNeedsTls(env.SMTP_URL));
  }
  const nest = nestFromEnv(env);
  if (nest) {
    byChannel.sms = nest;
    byChannel.whatsapp = nest;
    if (env.NEST_EMAIL === 'true') byChannel.email = nest;
  }
  if (env.CHANNEL_SENDER === 'log' && env.NODE_ENV !== 'production') {
    const log = new LogSender({ retain: env.NODE_ENV === 'test' });
    byChannel.sms ??= log;
    byChannel.whatsapp ??= log;
    byChannel.email ??= log;
  }
  return Object.keys(byChannel).length === 0 ? new NoSender() : new ChannelRouter(byChannel);
};

/** The module provider for `CHANNEL_SENDER`; shared so a test can build a real container from the same definition. */
export const CHANNEL_SENDER_PROVIDER = { provide: CHANNEL_SENDER, useFactory: (): ChannelSender => senderFromEnv() };
