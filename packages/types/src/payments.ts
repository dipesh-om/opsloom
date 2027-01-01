import { z } from 'zod';

// Track H Task 3 (02-interfaces.md §13.3, Revision 9): payments names. Amounts are integer paise; Cashfree's rupee
// decimal exists only on the wire (apps/server .../payments/money.ts).

export const PAYMENT_PROVIDERS = ['razorpay', 'cashfree'] as const;
export type PaymentProvider = (typeof PAYMENT_PROVIDERS)[number];

export const PAYMENT_ENVIRONMENTS = ['sandbox', 'live'] as const;
export type PaymentEnvironment = (typeof PAYMENT_ENVIRONMENTS)[number];

export const PAYMENT_STATUSES = ['creating', 'created', 'partially_paid', 'paid', 'expired', 'cancelled', 'error'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const PAYMENT_EVENT_OUTCOMES = ['applied', 'stale', 'unmatched', 'terminal_mismatch', 'underpaid', 'recorded', 'pending', 'ledger_failed'] as const;
export type PaymentEventOutcome = (typeof PAYMENT_EVENT_OUTCOMES)[number];

export const TERMINAL_TYPES = ['AGENT', 'STOREFRONT'] as const;

/** Never carries a secret. `keyIdHint` is the non-secret key id/client id (masked by the server). */
export const PaymentConnectorDtoSchema = z.object({
  id: z.string().uuid(),
  provider: z.enum(PAYMENT_PROVIDERS),
  environment: z.enum(PAYMENT_ENVIRONMENTS),
  name: z.string(),
  keyIdHint: z.string().nullable(),
  webhookUrl: z.string(),
  createdAt: z.string().datetime(),
});
export type PaymentConnectorDto = z.infer<typeof PaymentConnectorDtoSchema>;

export const PaymentTerminalDtoSchema = z.object({
  id: z.string().uuid(),
  connectorId: z.string().uuid(),
  terminalRef: z.string(),
  cfTerminalId: z.string(),
  name: z.string().nullable(),
  phone: z.string().nullable(),
  email: z.string().nullable(),
  type: z.enum(TERMINAL_TYPES).nullable(),
  status: z.string().nullable(),
  vpa: z.string().nullable(),
  tableId: z.string().uuid().nullable(),
  rowId: z.string().uuid().nullable(),
});
export type PaymentTerminalDto = z.infer<typeof PaymentTerminalDtoSchema>;

export const PaymentRequestSchema = z.object({
  id: z.string().uuid(),
  connectorId: z.string().uuid(),
  provider: z.enum(PAYMENT_PROVIDERS),
  reference: z.string(), // the caller's idempotency key
  providerReference: z.string(), // wb_<32hex>
  status: z.enum(PAYMENT_STATUSES),
  amountMinor: z.number().int().positive(),
  amountPaidMinor: z.number().int().nonnegative(),
  allowPartial: z.boolean(),
  currency: z.literal('INR'),
  paymentUrl: z.string().url().nullable(),
  qrUrl: z.string().nullable(), // Cashfree: the upi:// intent; Razorpay QR code: the hosted image URL
  expiresAt: z.string().datetime().nullable(),
  terminalId: z.string().uuid().nullable(),
  tableId: z.string().uuid().nullable(),
  rowId: z.string().uuid().nullable(),
  runId: z.string().uuid().nullable(),
  createdAt: z.string().datetime(),
});
export type PaymentRequestDto = z.infer<typeof PaymentRequestSchema>;

export const PaymentEventDtoSchema = z.object({
  id: z.string().uuid(),
  requestId: z.string().uuid().nullable(),
  eventKey: z.string(),
  outcome: z.enum(PAYMENT_EVENT_OUTCOMES),
  receivedAt: z.string().datetime(),
  payload: z.record(z.string(), z.unknown()), // allowlisted fields only
});
export type PaymentEventDto = z.infer<typeof PaymentEventDtoSchema>;

export const PaymentBindingDtoSchema = z.object({
  connectorId: z.string().uuid(),
  tableId: z.string().uuid(),
  columnMap: z.object({
    status: z.string().uuid().optional(),
    amountPaid: z.string().uuid().optional(),
    paidAt: z.string().uuid().optional(),
    paymentUrl: z.string().uuid().optional(),
  }),
  statusMap: z.partialRecord(z.enum(PAYMENT_STATUSES), z.string()),
});
export type PaymentBindingDto = z.infer<typeof PaymentBindingDtoSchema>;

/** The shape of a provider key id / client id the platform accepts (both providers' ids fit). */
export const PAYMENT_KEY_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export const InstallPaymentConnectorBodySchema = z.object({
  provider: z.enum(PAYMENT_PROVIDERS),
  environment: z.enum(PAYMENT_ENVIRONMENTS),
  name: z.string().min(1),
  /** Razorpay key id or Cashfree client id: trimmed, letters, digits, `_` and `-`, at most 128 characters (it keys a unique index) */
  keyId: z.string().trim().regex(PAYMENT_KEY_ID_RE, 'The key id may only contain letters, digits, _ and - (at most 128 characters)'),
  secret: z.string().min(1),
});
export type InstallPaymentConnectorBody = z.infer<typeof InstallPaymentConnectorBodySchema>;

/** `webhook.url` for both providers; `webhook.secret` only for Razorpay and only once (the install response). */
export type InstallPaymentConnectorResult = PaymentConnectorDto & { webhook?: { url: string; secret?: string } };
