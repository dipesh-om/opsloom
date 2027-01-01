import { createHash } from 'node:crypto';
import { type ChannelSender, type SenderChannel, type SenderMessage, type SendResult, validateMessage } from './sender.types';

/** Idempotency keys remembered; the oldest is evicted. */
const MAX_KEYS = 1000;
const TIMEOUT_MS = 10_000;
const CHANNELS: readonly SenderChannel[] = ['sms', 'whatsapp', 'email'];

type Fetch = (url: string, init: RequestInit) => Promise<Pick<Response, 'status' | 'json'>>;

const failed = (code: 'invalid_message' | 'provider_error', error: string, retryable: boolean): SendResult => ({ status: 'failed', code, error, retryable });

/**
 * The Nest adapter (CE-I3): SMS, WhatsApp and email over the vendor's HTTP API. The error text is generic: the base URL
 * and the API key are never returned or logged, and neither is the vendor's response body.
 *
 * Idempotency: the key is sent as `Idempotency-Key` (the vendor dedupes too) and the attempt is remembered per key (this process, last 1000):
 * racing calls share one attempt, a key reused for a different message is refused. A failed send is forgotten so the retry really sends. A restart loses the memory; the outbox
 * slice owns durable dedupe.
 */
export class NestSender implements ChannelSender {
  // private fields: a debug dump of the sender (or of a router holding it) cannot print the key
  readonly #baseUrl: string;
  readonly #apiKey: string;
  readonly #fetch: Fetch;
  readonly #byKey = new Map<string, { fingerprint: string; attempt: Promise<SendResult>; settled: boolean }>();

  constructor(
    baseUrl: string,
    apiKey: string,
    fetchImpl: Fetch = fetch,
  ) {
    this.#baseUrl = baseUrl.replace(/\/+$/, '');
    this.#apiKey = apiKey;
    this.#fetch = fetchImpl;
    if (!/^https?:\/\/\S+$/.test(baseUrl)) throw new Error('NEST_API_BASE is not a valid URL');
    const u = URL.canParse(baseUrl) ? new URL(baseUrl) : null;
    if (!u || u.username || u.password || u.search || u.hash) throw new Error('NEST_API_BASE must be a plain http(s) URL');
    if (!apiKey.trim()) throw new Error('NEST_API_KEY is empty');
  }

  adapter(): 'nest' {
    return 'nest';
  }

  supports(channel: SenderChannel): boolean {
    return CHANNELS.includes(channel);
  }

  async send(m: SenderMessage): Promise<SendResult> {
    if (!this.supports(m.channel)) return { status: 'failed', code: 'unsupported_channel', error: 'nest sender does not carry this channel', retryable: false };
    const invalid = validateMessage(m);
    if (invalid) return failed('invalid_message', invalid, false);
    const fingerprint = createHash('sha256').update(JSON.stringify([m.channel, m.to, m.subject, m.body])).digest('hex');
    const prior = this.#byKey.get(m.idempotencyKey);
    if (prior) {
      if (prior.fingerprint !== fingerprint) return failed('invalid_message', 'idempotencyKey was already used for a different message', false);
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
      const res = await this.#fetch(`${this.#baseUrl}/nest/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.#apiKey}`, 'idempotency-key': m.idempotencyKey },
        body: JSON.stringify({ channel: m.channel, to: m.to, body: m.body, ...(m.channel === 'email' ? { subject: m.subject } : {}) }),
        // a redirect would re-send the recipient and message text to another host and could fake a success
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.status >= 200 && res.status < 300) {
        const json = ((await res.json().catch(() => null)) ?? {}) as { id?: unknown };
        return { status: 'sent', providerMessageId: typeof json.id === 'string' ? json.id : '' };
      }
      if (res.status === 400) return failed('invalid_message', 'nest rejected the message', false);
      if (res.status >= 400 && res.status < 500) return failed('provider_error', 'nest send failed', res.status === 429 || res.status === 408);
      return failed('provider_error', 'nest send failed', true);
    } catch {
      // Network error or timeout: the cause can carry the URL, so it is dropped.
      return failed('provider_error', 'nest send failed', true);
    }
  }
}
