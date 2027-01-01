import type { PaymentProvider } from '@wb/types';
import { cashfreeEventKey, cashfreeMapEvent, cashfreeVerify, cashfreeWellFormed } from './cashfree/cashfree.webhook';
import { razorpayEventKey, razorpayMapEvent, razorpayVerify, razorpayWellFormed } from './razorpay/razorpay.webhook';
import type { MappedPaymentEvent, VerifyOptions, WebhookRequest } from './webhook-kit';

export type { MappedPaymentEvent, VerifyOptions, WebhookRequest };

// Track H Task 3: the provider registry. Tasks 5-7 fill each entry (operations, signature check, event key, event mapping).
// Anything a provider's webhook file does not recognise is recorded, never applied.

export interface PaymentProviderEntry {
  key: PaymentProvider;
  /** native operation keys this provider serves (02 §13.3); filled by Tasks 5-6 */
  operations: readonly string[];
  /** constant-time signature check on the raw bytes; never parses. `secrets` is the current secret, then a still-valid previous one. */
  verifyWebhook(req: WebhookRequest, secrets: readonly string[], now: Date, opts: VerifyOptions): boolean;
  /** cheap header-shape check (no secret): a request failing it is invalid without any secret read */
  wellFormed(req: WebhookRequest): boolean;
  /** the dedupe key (`payment_events.event_key`) */
  eventKey(req: WebhookRequest, body: unknown): string;
  mapEvent(body: unknown): MappedPaymentEvent;
}

/** Task 5: the Razorpay operation keys (02 §13.3); the code is `razorpay/razorpay.operations.ts`. */
export const RAZORPAY_OPERATION_KEYS = ['create_payment_link', 'create_qr_code', 'fetch_payment_link', 'cancel_payment_link', 'resend_notification', 'find_by_reference', 'refund_payment', 'fetch_payment_refunds'] as const;

/** Task 6: the Cashfree operation keys (02 §13.3); the code is `cashfree/cashfree.operations.ts`. */
export const CASHFREE_OPERATION_KEYS = ['create_terminal_qr', 'fetch_order', 'terminate_order'] as const;

export const PAYMENT_PROVIDER_REGISTRY: Readonly<Record<PaymentProvider, PaymentProviderEntry>> = {
  razorpay: {
    key: 'razorpay',
    operations: RAZORPAY_OPERATION_KEYS,
    verifyWebhook: (req, secrets) => razorpayVerify(req, secrets),
    wellFormed: razorpayWellFormed,
    eventKey: razorpayEventKey,
    mapEvent: razorpayMapEvent,
  },
  cashfree: {
    key: 'cashfree',
    operations: CASHFREE_OPERATION_KEYS,
    verifyWebhook: cashfreeVerify,
    wellFormed: cashfreeWellFormed,
    eventKey: cashfreeEventKey,
    mapEvent: cashfreeMapEvent,
  },
};

export const getPaymentProvider = (provider: PaymentProvider): PaymentProviderEntry => PAYMENT_PROVIDER_REGISTRY[provider];
