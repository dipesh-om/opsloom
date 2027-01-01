import type { PaymentStatus } from '@wb/types';
import { isObj } from '../operation-kit';
import { createHash, randomBytes } from 'node:crypto';

// CE-L5e: Razorpay QR codes ride the payment-request spine. These are the pure parts: the id test, the state mapping and
// the create body. The wire shape is an ASSUMPTION (docs/architecture/design/ce-l5-razorpay-qr.md) until checked against the provider.

/** A QR code id (`qr_...`), as against a payment link id (`plink_...`). */
export const isQrId = (v: unknown): v is string => typeof v === 'string' && /^qr_[A-Za-z0-9]{1,60}$/.test(v);

interface RazorpayQr {
  id?: unknown;
  status?: unknown;
  close_reason?: unknown;
  close_by?: unknown;
  payment_amount?: unknown;
  payments_amount_received?: unknown;
  notes?: unknown;
}

const PAID_GRACE_S = 24 * 3600;

const posInt = (v: unknown): number => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : 0);

/**
 * The status of a single-use QR: the money first (captured, when the caller has read the payments), then the close reason. Null for a state we do not know (never guessed).
 * Razorpay documents `close_reason` as `on_demand` (closed by API or Dashboard), `paid` (a single-use code closed by its payment) and
 * null while open (docs/architecture/design/ce-l5-razorpay-qr.md, "Close reasons"). It documents no reason for an expiry, so a closed code is
 * expired when it closed at or after `close_by`, or has no known reason and `close_by` has passed; `on_demand_expired` is what our
 * mock once used and is still read as expired. Closed with no way to tell is null (a soft, retryable answer), never cancelled.
 */
export function mapQrStatus(q: RazorpayQr & { closed_at?: unknown }, received: number = posInt(q.payments_amount_received), nowS: number = Math.floor(Date.now() / 1000)): PaymentStatus | null {
  const amount = posInt(q.payment_amount);
  if (amount > 0 && received >= amount) return 'paid';
  if (q.status === 'active') return received > 0 ? 'partially_paid' : 'created';
  if (q.status !== 'closed') return null;
  const closeBy = posInt(q.close_by);
  const closedAt = posInt(q.closed_at);
  switch (q.close_reason) {
    case 'paid':
      // the reason alone is not money: with no captured payment covering the amount (authorized only) this is unknown, a retry settles it;
      // a day past close_by an authorization that never captured (failed, auto-refunded) is an expired code, so the request does not wait forever
      return closeBy > 0 && nowS >= closeBy + PAID_GRACE_S ? 'expired' : null;
    case 'on_demand':
      return closeBy > 0 && closedAt >= closeBy ? 'expired' : 'cancelled';
    case 'on_demand_expired':
      return 'expired';
    default:
      return closeBy > 0 && (closedAt >= closeBy || nowS >= closeBy) ? 'expired' : null;
  }
}

/**
 * A QR (with its payments) in the shape of a payment link, so `capturedPayments`, `paidMinorOf` and the lookup facts apply unchanged.
 * With `full` (the payments list was read) the money, and so the status, come from the captured payments, so status and paid agree;
 * otherwise from `payments_amount_received`. A upi_qr is INR only: a QR or payment that says another currency is carried as it said.
 */
export function qrAsLink(q: RazorpayQr & { closed_at?: unknown; currency?: unknown }, payments: unknown[], full = false): { id: unknown; short_url: null; status: PaymentStatus | null; expire_by: number | null; amount: unknown; amount_paid: number; payments: unknown[]; currency: string } {
  const currency = typeof q.currency === 'string' ? q.currency : 'INR';
  const rows = payments.map((p) => (isObj(p) && typeof p.currency === 'string' && p.currency !== currency ? { ...p, status: 'foreign_currency' } : p));
  const captured = rows.reduce<number>((a, p) => (isObj(p) && p.status === 'captured' ? a + posInt(p.amount) : a), 0);
  const received = full ? captured : posInt(q.payments_amount_received);
  return {
    id: q.id,
    short_url: null,
    status: mapQrStatus(q, received),
    expire_by: posInt(q.close_by) > 0 ? posInt(q.close_by) : null,
    amount: q.payment_amount,
    amount_paid: received,
    payments: rows,
    currency,
  };
}

/** The `notes.wb_ref` we put on a QR: the only handle to find it again, since a QR has no unique reference. */
export const qrNotesRef = (q: RazorpayQr): string | null => (isObj(q.notes) && typeof q.notes.wb_ref === 'string' ? q.notes.wb_ref : null);

/** The create body: a single-use UPI QR for a fixed amount that closes at `closeBy` (fixed at the first attempt, so a retry sends the same). */
export function qrCreateBody(i: { amountMinor: number; description: string; name: string }, ref: string, closeBy: number): Record<string, unknown> {
  return { type: 'upi_qr', name: i.name, usage: 'single_use', fixed_amount: true, payment_amount: i.amountMinor, description: i.description, close_by: closeBy, notes: { wb_ref: ref } };
}

const qrTag = (head: string): string => createHash('sha256').update(`qr:${head}`).digest('hex').slice(0, 16);

/**
 * The reference we keep on a QR (`notes.wb_ref`) and in `provider_reference`. The column only takes `wb_` + 32 hex (a CHECK we may not
 * change here), so a QR is marked inside the hex: 16 random digits, then 16 digits derived from them. A link reference is random, so it
 * passes `isQrReference` with a chance of 2^-64; a QR row is therefore known as one before the provider has given an id.
 */
export const newQrReference = (): string => {
  const head = randomBytes(8).toString('hex');
  return `wb_${head}${qrTag(head)}`;
};
export const isQrReference = (v: unknown): v is string => typeof v === 'string' && /^wb_[0-9a-f]{32}$/.test(v) && v.slice(19) === qrTag(v.slice(3, 19));
