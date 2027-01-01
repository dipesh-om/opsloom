import { createHmac } from 'node:crypto';
import { parseRupeesMinor as rupeesToMinor } from '../money';
import { idOf } from './cashfree.shapes';
import { discriminatingKey, equalBytes, headerValue, isObj, pick, PROVIDER_REFERENCE_RE, recordedOnly, sha256Hex, str, type MappedPaymentEvent, type VerifyOptions, type WebhookRequest } from '../webhook-kit';

// Track H Task 7: Cashfree terminal (softPOS) order webhooks.
//   Signature: `x-webhook-signature` = base64 HMAC-SHA256 of (`x-webhook-timestamp` + RAW body) keyed with the connector's CLIENT secret.
// UNVERIFIED (Assumptions table of track-h-saas.md), built against the documented PG scheme:
//   A9  : Cashfree documents this scheme for its Payment Gateway and other products, NOT for softPOS/terminal webhooks.
//   A15 : the timestamp unit is assumed to be epoch MILLISECONDS; `parseTimestampMs` is the one place to change if it is seconds.
//   A11 : payload field paths (`data.order.order_id`, `data.payment.*`, `data.terminal_details.cf_terminal_id`).
//   A12 : no event id is documented, so the key is `<type>:<cf_payment_id>:<payment_status>`.

const SIG_RE = /^[A-Za-z0-9+/]{43}=$/;
const MAX_FUTURE_MS = 5 * 60 * 1000;

/** A15: digits only, epoch milliseconds. Null for anything else. */
export function parseTimestampMs(v: string): number | null {
  if (!/^[0-9]{1,16}$/.test(v)) return null;
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : null;
}

export function cashfreeWellFormed(req: WebhookRequest): boolean {
  const sig = headerValue(req.headers, 'x-webhook-signature');
  const ts = headerValue(req.headers, 'x-webhook-timestamp');
  return sig !== null && SIG_RE.test(sig) && ts !== null && parseTimestampMs(ts) !== null;
}

/** Constant-time check against the current client secret and a still-valid previous one: every secret is always compared. */
export function cashfreeVerify(req: WebhookRequest, secrets: readonly string[], now: Date, opts: VerifyOptions): boolean {
  const sig = headerValue(req.headers, 'x-webhook-signature');
  const ts = headerValue(req.headers, 'x-webhook-timestamp');
  if (sig === null || ts === null || !SIG_RE.test(sig)) return false;
  const tsMs = parseTimestampMs(ts);
  if (tsMs === null) return false;
  const age = now.getTime() - tsMs;
  if (age > opts.maxAgeSeconds * 1000 || -age > MAX_FUTURE_MS) return false;
  const got = Buffer.from(sig, 'base64');
  let ok = false;
  for (const secret of secrets) {
    if (secret === '') continue;
    // signed over the exact header string, then the raw bytes: never a re-formatted number or a re-serialised body
    const mac = createHmac('sha256', secret).update(ts, 'utf8').update(req.rawBody).digest();
    if (equalBytes(got, mac)) ok = true;
  }
  return ok;
}

/**
 * A12: no event id is documented, so the key is built from the type, the entity ids the event really carries and the status:
 * a payment event needs order_id + cf_payment_id, a refund event (`data.refund`) its refund id (+ order id), a dispute event
 * (`data.dispute`) its dispute id. When a required id is missing the key is `raw:` + the hash of the signed bytes.
 */
export function cashfreeEventKey(req: WebhookRequest, body: unknown): string {
  if (!isObj(body) || str(body.type) === null) return `raw:${sha256Hex(req.rawBody)}`;
  const type = String(body.type);
  const data = isObj(body.data) ? body.data : {};
  const order = isObj(data.order) ? data.order : {};
  const pay = isObj(data.payment) ? data.payment : {};
  const refund = isObj(data.refund) ? data.refund : {};
  const dispute = isObj(data.dispute) ? data.dispute : {};
  const orderId = order.order_id ?? refund.order_id ?? dispute.order_id;
  const upper = type.toUpperCase();
  if (upper.includes('REFUND')) {
    return discriminatingKey(type, [refund.cf_refund_id ?? refund.refund_id, orderId], [pay.cf_payment_id ?? refund.cf_payment_id, refund.refund_status], req.rawBody);
  }
  if (upper.includes('DISPUTE')) {
    return discriminatingKey(type, [dispute.dispute_id ?? dispute.cf_dispute_id], [orderId, dispute.dispute_status], req.rawBody);
  }
  return discriminatingKey(type, [orderId, pay.cf_payment_id], [pay.payment_status], req.rawBody);
}

const digits = (v: unknown): string | null => {
  const s = typeof v === 'string' || typeof v === 'number' ? String(v).replace(/\D/g, '') : '';
  return s === '' ? null : s.slice(-15);
};

export function cashfreeMapEvent(body: unknown): MappedPaymentEvent {
  if (!isObj(body)) return recordedOnly();
  const type = str(body.type);
  const data = isObj(body.data) ? body.data : {};
  const order = isObj(data.order) ? data.order : {};
  const pay = isObj(data.payment) ? data.payment : {};
  const refund = isObj(data.refund) ? data.refund : {};
  const dispute = isObj(data.dispute) ? data.dispute : {};
  const term = isObj(data.terminal_details) ? data.terminal_details : isObj(data.terminal) ? data.terminal : {};
  const ref = str(order.order_id) ?? str(refund.order_id) ?? str(dispute.order_id);
  const providerReference = ref !== null && PROVIDER_REFERENCE_RE.test(ref) ? ref : null;
  const terminalId = typeof term.cf_terminal_id === 'string' || typeof term.cf_terminal_id === 'number' ? String(term.cf_terminal_id).slice(0, 80) : null;
  const terminalPhone = digits(term.terminal_phone_no ?? term.terminal_phone);
  const payload: Record<string, unknown> = {
    ...(type ? { type: type.slice(0, 80) } : {}),
    ...pick(order, { order_id: 'orderId', order_amount: 'orderAmount', order_currency: 'currency' }),
    ...pick(pay, { cf_payment_id: 'cfPaymentId', payment_status: 'paymentStatus', payment_amount: 'paymentAmount', payment_group: 'method', payment_utr: 'utr' }),
    ...pick(refund, { cf_refund_id: 'cfRefundId', refund_status: 'refundStatus', refund_amount: 'refundAmount', refund_currency: 'currency' }),
    ...(terminalId ? { cfTerminalId: terminalId } : {}),
  };
  // A13: the signed order amount, checked by the service against the stored request amount before anything is applied
  const orderMinor = rupeesToMinor(order.order_amount);
  const base = { providerReference, terminalId, terminalPhone, payload, orderMinor };
  if (type === 'REFUND_STATUS_WEBHOOK') {
    // PAY-GAP-7: the body only NAMES the refund (its id and the payment); the status and the amount come from the provider's list
    const refundId = idOf(refund.cf_refund_id);
    const paymentId = idOf(refund.cf_payment_id ?? pay.cf_payment_id);
    return recordedOnly(refundId !== null && paymentId !== null ? { ...base, refund: { providerRefundId: refundId, paymentId, wbRefund: null } } : base);
  }
  if (type !== 'PAYMENT_SUCCESS_WEBHOOK') return recordedOnly(base); // failed, dropped, refunds, disputes and anything new: recorded only
  const cur = pay.payment_currency ?? order.order_currency;
  const paidMinor = rupeesToMinor(pay.payment_amount);
  if ((cur !== undefined && cur !== 'INR') || paidMinor === null) return recordedOnly(base);
  return { ...base, status: 'paid', paidMinor };
}
