import { createHmac } from 'node:crypto';
import { isQrReference, mapQrStatus } from './razorpay.qr';
import { discriminatingKey, equalBytes, headerValue, isObj, pick, PROVIDER_REFERENCE_RE, recordedOnly, sha256Hex, str, type MappedPaymentEvent, type WebhookRequest } from '../webhook-kit';

// Track H Task 7: Razorpay payment-link webhooks.
//   Signature: `X-Razorpay-Signature` = hex HMAC-SHA256 of the RAW body keyed with the platform-generated webhook secret.
//   The header is exactly 64 hex characters (either case: the decoded bytes are what is compared); anything else is invalid.
//   Razorpay documents no timestamp header, so there is no age check; dedupe and the monotonic machine carry replay protection (A10).
// UNVERIFIED (Assumptions table of track-h-saas.md): A10 (`x-razorpay-event-id` is not used: it is outside the HMAC),
// A11 (payload nesting `payload.payment_link.entity.{id,reference_id,status,amount,amount_paid,currency}` and
// `payload.payment.entity.{id,status,method}`), A14 (retry timing).

const SIG_RE = /^[0-9a-fA-F]{64}$/;

/** True when the header could be a signature (cheap, needs no secret). */
export function razorpayWellFormed(req: WebhookRequest): boolean {
  const sig = headerValue(req.headers, 'x-razorpay-signature');
  return sig !== null && SIG_RE.test(sig);
}

/** Constant-time check against the current secret and a still-valid previous one: every secret is always compared. */
export function razorpayVerify(req: WebhookRequest, secrets: readonly string[]): boolean {
  const sig = headerValue(req.headers, 'x-razorpay-signature');
  if (sig === null || !SIG_RE.test(sig)) return false;
  const got = Buffer.from(sig, 'hex');
  let ok = false;
  for (const secret of secrets) {
    if (secret === '') continue;
    const mac = createHmac('sha256', secret).update(req.rawBody).digest();
    if (equalBytes(got, mac)) ok = true; // no early exit: the time does not tell which secret matched
  }
  return ok;
}

const entityOf = (body: Record<string, unknown>, name: string): Record<string, unknown> | null => {
  const payload = body.payload;
  const holder = isObj(payload) ? payload[name] : null;
  const e = isObj(holder) ? holder.entity : null;
  return isObj(e) ? e : null;
};

/**
 * Derived from SIGNED body fields only (the event-id header is outside the HMAC), so a redelivery with another header is still a
 * duplicate. payment_link.* needs the link id; refund.* the refund entity id (+ payment id) and its status; anything else the
 * payment id. A missing required id gives `raw:` + the hash of the signed bytes, never a key shared by different entities.
 */
export function razorpayEventKey(req: WebhookRequest, body: unknown): string {
  if (!isObj(body) || str(body.event) === null) return `raw:${sha256Hex(req.rawBody)}`;
  const event = String(body.event);
  const link = entityOf(body, 'payment_link');
  const pay = entityOf(body, 'payment');
  const refund = entityOf(body, 'refund');
  const qr = entityOf(body, 'qr_code');
  if (event.startsWith('qr_code.')) return discriminatingKey(event, [qr?.id], [pay?.id, qr?.status, qr?.close_reason, qr?.payments_amount_received], req.rawBody);
  if (event.startsWith('refund.')) return discriminatingKey(event, [refund?.id], [refund?.payment_id ?? pay?.id, refund?.status], req.rawBody);
  if (event.startsWith('payment_link.')) return discriminatingKey(event, [link?.id], [pay?.id, link?.status, link?.amount_paid], req.rawBody);
  return discriminatingKey(event, [pay?.id ?? link?.id], [pay?.status, link?.status, link?.amount_paid], req.rawBody);
}

/** the refund events that wake the refund settlement (the body only names the refund; the provider is asked for the truth) */
const REFUND_EVENTS = new Set(['refund.created', 'refund.processed', 'refund.failed']);

const STATUS_OF_EVENT: Record<string, 'paid' | 'partially_paid' | 'cancelled' | 'expired'> = {
  'payment_link.paid': 'paid',
  'payment_link.partially_paid': 'partially_paid',
  'payment_link.cancelled': 'cancelled',
  'payment_link.expired': 'expired',
};

export function razorpayMapEvent(body: unknown): MappedPaymentEvent {
  const mapped = isObj(body) && str(body.event)?.startsWith('qr_code.') ? mapQrEvent(body) : mapLinkEvent(body);
  const event = isObj(body) ? str(body.event) : null;
  const refundEntity = isObj(body) && event !== null && REFUND_EVENTS.has(event) ? entityOf(body, 'refund') : null;
  if (refundEntity === null) return mapped;
  const notes = isObj(refundEntity.notes) ? refundEntity.notes : null;
  const wbRefund = str(notes?.wb_refund) ?? str(refundEntity.receipt);
  return {
    ...mapped,
    status: null,
    payload: { ...mapped.payload, ...pick(refundEntity, { id: 'refundId', payment_id: 'paymentId', status: 'refundStatus', amount: 'refundAmount' }) },
    refund: { providerRefundId: str(refundEntity.id)?.slice(0, 80) ?? null, paymentId: str(refundEntity.payment_id)?.slice(0, 80) ?? null, wbRefund: wbRefund?.slice(0, 80) ?? null },
  };
}

function mapLinkEvent(body: unknown): MappedPaymentEvent {
  if (!isObj(body)) return recordedOnly();
  const event = str(body.event);
  const link = entityOf(body, 'payment_link');
  const pay = entityOf(body, 'payment');
  const ref = str(link?.reference_id);
  const payload: Record<string, unknown> = {
    ...(event ? { event: event.slice(0, 80) } : {}),
    ...pick(link, { id: 'linkId', reference_id: 'referenceId', status: 'linkStatus', amount: 'amount', amount_paid: 'amountPaid', currency: 'currency' }),
    ...pick(pay, { id: 'paymentId', status: 'paymentStatus', method: 'method' }),
  };
  const providerReference = ref !== null && PROVIDER_REFERENCE_RE.test(ref) ? ref : null;
  const linkId = str(link?.id)?.slice(0, 80) ?? null;
  const status = event ? STATUS_OF_EVENT[event] : undefined;
  // only the four payment-link events change a request; refunds, disputes and anything else are recorded
  if (!status || link === null) return recordedOnly({ providerReference, providerId: linkId, payload });
  // a currency that is not INR can never be the platform's money
  if (str(link.currency) !== null && link.currency !== 'INR') return recordedOnly({ providerReference, providerId: linkId, payload });
  const paid = link.amount_paid;
  const paidMinor = typeof paid === 'number' && Number.isSafeInteger(paid) && paid > 0 ? paid : 0;
  return { providerReference, providerId: linkId, status, paidMinor, terminalId: null, terminalPhone: null, payload };
}

/**
 * CE-L5e: `qr_code.credited` (a payment arrived) and `qr_code.closed` (paid, expired or closed by us). The body NAMES the QR (our QR
 * reference in `notes.wb_ref`, the QR id) and hints at a status; for money the platform asks the provider (`fetch_payment_link` follows a QR),
 * so the amounts here are only what the stored event shows. `qr_code.created` and anything else is recorded.
 */
function mapQrEvent(body: Record<string, unknown>): MappedPaymentEvent {
  const event = str(body.event);
  const qr = entityOf(body, 'qr_code');
  const pay = entityOf(body, 'payment');
  const notes = qr !== null && isObj(qr.notes) ? qr.notes : null;
  const ref = str(notes?.wb_ref);
  const providerReference = isQrReference(ref) ? ref : null;
  const providerId = str(qr?.id)?.slice(0, 80) ?? null;
  const payload: Record<string, unknown> = {
    ...(event ? { event: event.slice(0, 80) } : {}),
    ...pick(qr, { id: 'qrId', status: 'qrStatus', close_reason: 'closeReason', payment_amount: 'amount', payments_amount_received: 'amountPaid' }),
    ...pick(pay, { id: 'paymentId', status: 'paymentStatus', method: 'method' }),
  };
  if (qr === null || (event !== 'qr_code.credited' && event !== 'qr_code.closed')) return recordedOnly({ providerReference, providerId, payload });
  const paid = qr.payments_amount_received;
  const paidMinor = typeof paid === 'number' && Number.isSafeInteger(paid) && paid > 0 ? paid : 0;
  const mappedStatus = mapQrStatus(qr);
  // credited: a payment came, so at least partially paid (the provider's own read settles which); closed: only a close we can name moves the request
  const status = event === 'qr_code.credited' ? (mappedStatus === 'paid' ? 'paid' : 'partially_paid') : mappedStatus === 'cancelled' || mappedStatus === 'expired' || mappedStatus === 'paid' ? mappedStatus : null;
  if (status === null || (event === 'qr_code.credited' && paidMinor === 0 && pay === null)) return recordedOnly({ providerReference, providerId, payload });
  return { providerReference, providerId, status, paidMinor, terminalId: null, terminalPhone: null, payload };
}
