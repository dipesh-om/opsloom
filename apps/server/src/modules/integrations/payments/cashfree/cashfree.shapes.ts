import type { HttpResult } from '../../../../common/http/transport';
import { isObj, parseJson } from '../operation-kit';
import { parseRupeesMinor } from '../money';
import { PAYMENT_ID_RE, type CapturedPayment } from '../payment-ledger';

// PAY-GAP-7: the pure readers of the Cashfree answers money depends on. The shapes are the Payment Gateway reference's ("Get Payments
// for an Order", "Get All Refunds for an Order"; cashfree.shapes.spec.ts has the fixtures and marks the documented fields). They FAIL
// CLOSED: an answer that is not that shape is a `cashfree_shape_drift` refusal with a message, never an empty list or a guessed amount,
// and a currency other than INR is `unsupported_currency`. The caller turns a refusal into a refused operation, so nothing is posted.

export type ShapeRefusal = { kind: 'refused'; code: 'cashfree_shape_drift' | 'unsupported_currency'; message: string };
export type Shaped<T> = { kind: 'ok'; value: T } | ShapeRefusal;

const drift = (what: string): ShapeRefusal => ({ kind: 'refused', code: 'cashfree_shape_drift', message: `cashfree_shape_drift: ${what}` });
const notInr = (what: string): ShapeRefusal => ({ kind: 'refused', code: 'unsupported_currency', message: `unsupported_currency: ${what} is not in INR; only INR is supported` });

/** Cashfree ids are numbers or strings (`cf_payment_id`, `cf_refund_id`): a non-empty string either way, else null. */
export function idOf(v: unknown): string | null {
  if (typeof v === 'string' && v.trim() !== '' && v.length <= 100) return v;
  if (typeof v === 'number' && Number.isSafeInteger(v) && v > 0) return String(v);
  return null;
}

/**
 * The captured payments of a PAID order from the 2xx answer of `GET /orders/{id}/payments`: one `{id, amountMinor}` per SUCCESS and
 * captured payment (`payment_currency` must be INR). `value: []` when nothing postable adds up to the order amount (no SUCCESS item, or SUCCESS
 * payments whose sum differs from the order amount, e.g. a second payment on top of the full one; several that add up exactly are accepted): that is a state, not a drift, and the ledger refuses an empty list for a paid order.
 */
export function parseOrderPayments(res: HttpResult, orderMinor: number): Shaped<CapturedPayment[]> {
  const body = parseJson(res.text);
  if (!Array.isArray(body)) return drift('the payments answer is not a list');
  const out: CapturedPayment[] = [];
  for (const x of body) {
    if (!isObj(x)) return drift('a payments item is not an object');
    if (typeof x.payment_status !== 'string') return drift('a payments item has no payment_status');
    if (x.payment_status !== 'SUCCESS') continue;
    const id = idOf(x.cf_payment_id);
    if (id === null || !PAYMENT_ID_RE.test(id)) return drift('a SUCCESS payment has no usable cf_payment_id');
    const amountMinor = parseRupeesMinor(x.payment_amount);
    if (amountMinor === null) return drift('a SUCCESS payment has no usable payment_amount');
    if (x.payment_currency !== 'INR') return notInr('a SUCCESS payment');
    if (x.is_captured === false) continue;
    const seen = out.find((p) => p.id === id);
    if (seen) {
      if (seen.amountMinor !== amountMinor) return drift('one cf_payment_id is listed with two amounts');
      continue;
    }
    out.push({ id, amountMinor });
  }
  return { kind: 'ok', value: out.reduce((a, p) => a + p.amountMinor, 0) === orderMinor ? out : [] };
}

/** One refund as Cashfree lists it, in paise. `processed` = SUCCESS, `failed` = CANCELLED, `pending` = PENDING or ONHOLD. */
export interface CashfreeRefund {
  id: string;
  merchantRefundId: string | null;
  paymentId: string;
  amountMinor: number;
  status: 'pending' | 'processed' | 'failed';
}

const REFUND_STATUS: Record<string, CashfreeRefund['status']> = { SUCCESS: 'processed', PENDING: 'pending', ONHOLD: 'pending', CANCELLED: 'failed' };

/** The refunds of an order from the 2xx answer of `GET /orders/{id}/refunds`. Any item that is not exactly the documented shape refuses the whole answer. */
export function parseOrderRefunds(res: HttpResult): Shaped<CashfreeRefund[]> {
  const body = parseJson(res.text);
  if (!Array.isArray(body)) return drift('the refunds answer is not a list');
  const out: CashfreeRefund[] = [];
  for (const x of body) {
    if (!isObj(x)) return drift('a refunds item is not an object');
    const id = idOf(x.cf_refund_id);
    const paymentId = idOf(x.cf_payment_id);
    const status = typeof x.refund_status === 'string' ? REFUND_STATUS[x.refund_status] : undefined;
    const amountMinor = parseRupeesMinor(x.refund_amount);
    if (id === null || paymentId === null || status === undefined || amountMinor === null) return drift('a refund has no usable cf_refund_id, cf_payment_id, refund_status or refund_amount');
    if (x.refund_currency !== 'INR') return notInr('a refund');
    out.push({ id, merchantRefundId: typeof x.refund_id === 'string' ? x.refund_id.slice(0, 100) : null, paymentId, amountMinor, status });
  }
  return { kind: 'ok', value: out };
}

/** The refunds a `fetch_order` lookup carried (already normalised by the operation): null when the lookup did not answer with a list. */
export function refundsOfLookup(result: { ok: boolean; output?: unknown }): CashfreeRefund[] | null {
  const o = result.output;
  if (!result.ok || !isObj(o) || o.found !== true || !Array.isArray(o.refunds)) return null;
  const out: CashfreeRefund[] = [];
  for (const x of o.refunds) {
    if (!isObj(x) || typeof x.id !== 'string' || typeof x.paymentId !== 'string') return null;
    if (typeof x.amountMinor !== 'number' || !Number.isSafeInteger(x.amountMinor) || x.amountMinor <= 0) return null;
    if (x.status !== 'pending' && x.status !== 'processed' && x.status !== 'failed') return null;
    out.push({ id: x.id, merchantRefundId: typeof x.merchantRefundId === 'string' ? x.merchantRefundId : null, paymentId: x.paymentId, amountMinor: x.amountMinor, status: x.status });
  }
  return out;
}
