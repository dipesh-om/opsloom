import { createHash, timingSafeEqual } from 'node:crypto';
import type { PaymentEventOutcome, PaymentStatus } from '@wb/types';

// Track H Task 7: what the two providers' webhook files share. Pure, no I/O.

/** A provider event reduced to what the status machine and the write-back need (no PII; the allowlist is applied by `mapEvent`). */
export interface MappedPaymentEvent {
  /** the `provider_reference` (`wb_<32hex>`) the event is about, when it carries one */
  providerReference: string | null;
  /** the provider's own id of the request (Razorpay payment link id), the fallback match when the reference does not find a row */
  providerId?: string | null;
  /** the status the event asks for; null for events that are recorded only (failed attempts, refunds, disputes) */
  status: PaymentStatus | null;
  /** the CUMULATIVE amount paid in paise (Razorpay `amount_paid`), never one payment's amount; 0 when the event reports none */
  paidMinor: number;
  /** the Cashfree terminal the event names (`cf_terminal_id`), when present */
  terminalId: string | null;
  /** the terminal phone the event names (digits only), when present */
  terminalPhone: string | null;
  /** Cashfree (A13): the signed `data.order.order_amount` in paise; null when missing or unparseable. The service requires it to equal the stored amount. */
  orderMinor?: number | null;
  /** how a no-status event is recorded */
  outcome?: Extract<PaymentEventOutcome, 'recorded'>;
  /** CE-L5c: a refund event names the refund it is about (the ids only; the amounts and the status come from the provider, never from the body) */
  refund?: { providerRefundId: string | null; paymentId: string | null; wbRefund: string | null };
  /** allowlisted payload stored in `payment_events.payload` */
  payload: Record<string, unknown>;
}

export interface WebhookRequest {
  /** the raw body bytes, exactly as received */
  rawBody: Buffer;
  headers: Record<string, string | string[] | undefined>;
}

export interface VerifyOptions {
  /** Cashfree: the widest accepted age of the signed timestamp (`PAYMENTS_WEBHOOK_MAX_AGE_SECONDS`) */
  maxAgeSeconds: number;
}

export const PROVIDER_REFERENCE_RE = /^wb_[0-9a-f]{32}$/;

export const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The one value of a header, or null when it is absent or repeated as an array. (Node joins repeats of a custom header with ", ", which no strict format accepts.) */
export function headerValue(headers: WebhookRequest['headers'], name: string): string | null {
  const v = headers[name];
  return typeof v === 'string' ? v : null;
}

/** Constant-time equality of two buffers; false (without comparing) when the lengths differ. */
export function equalBytes(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

export const sha256Hex = (raw: Buffer): string => createHash('sha256').update(raw).digest('hex');

/** Primitive, short, and only what the allowlist names: nothing else of a provider body ever reaches `payment_events.payload`. */
export function pick(source: unknown, fields: Record<string, string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!isObj(source)) return out;
  for (const [from, to] of Object.entries(fields)) {
    const v = source[from];
    if (typeof v === 'string') out[to] = v.slice(0, 200);
    else if (typeof v === 'number' && Number.isFinite(v)) out[to] = v;
  }
  return out;
}

export const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

export const recordedOnly = (over: Partial<MappedPaymentEvent> = {}): MappedPaymentEvent => ({
  providerReference: null,
  status: null,
  paidMinor: 0,
  terminalId: null,
  terminalPhone: null,
  outcome: 'recorded',
  payload: {},
  ...over,
});

/**
 * An event key from the ids an event actually carries. `required` are the ids that must ALL be present for the key to
 * discriminate (a key that omits one could be shared by different orders); when one is missing the key is the hash of the raw
 * signed bytes, which only a true byte-identical replay shares. `optional` ids and the status join the key when present.
 */
export function discriminatingKey(type: string, required: readonly unknown[], optional: readonly unknown[], raw: Buffer): string {
  const clip = (v: unknown): string => (typeof v === 'string' || typeof v === 'number' ? String(v).slice(0, 80) : '');
  const req = required.map(clip);
  if (req.length === 0 || req.some((x) => x === '')) return `raw:${sha256Hex(raw)}`;
  return [clip(type), ...req, ...optional.map(clip)].join(':');
}
