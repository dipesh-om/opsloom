import type { PaymentProvider } from '@wb/types';
import { type OperationValues } from '../integrations.repo';
import { deriveInputSchema } from '../operation-schema';

const op = (key: string, name: string, method: string, path: string, readOnly: boolean, idempotent: boolean): OperationValues => ({
  key, name, description: null, method, path, query: '{}', headers: '{}', body: null, inputs: '[]', inputSchema: JSON.stringify(deriveInputSchema([])),
  outputMapping: '{}', outputSchema: '{}', successCondition: null, errorMessage: null, readOnly, idempotent,
});

/** The operation rows seeded at install (02 §13.3): descriptive only, the code is a registered native operation. */
export const SEEDED_OPERATIONS: Record<PaymentProvider, OperationValues[]> = {
  razorpay: [
    op('create_payment_link', 'Create payment link', 'POST', '/payment_links', false, true),
    op('create_qr_code', 'Create QR code', 'POST', '/payments/qr_codes', false, true),
    op('fetch_payment_link', 'Fetch payment link', 'GET', '/payment_links/{{inputs.id}}', true, true),
    op('cancel_payment_link', 'Cancel payment link', 'POST', '/payment_links/{{inputs.id}}/cancel', false, true),
    op('resend_notification', 'Resend notification', 'POST', '/payment_links/{{inputs.id}}/notify_by/{{inputs.medium}}', false, false),
    op('find_by_reference', 'Find by reference', 'GET', '/payment_links', true, true),
    op('refund_payment', 'Refund payment', 'POST', '/payments/{{inputs.id}}/refund', false, true),
    op('fetch_payment_refunds', 'Fetch payment refunds', 'GET', '/payments/{{inputs.id}}/refunds', true, true),
  ],
  cashfree: [
    op('create_terminal_qr', 'Create terminal QR', 'POST', '/orders', false, true),
    op('fetch_order', 'Fetch order', 'GET', '/orders/{{inputs.id}}', true, true),
    op('terminate_order', 'Terminate order', 'PATCH', '/orders/{{inputs.id}}', false, true),
  ],
};

/** The `read_only` flag of a seeded row, or undefined when none is seeded for that provider and key. */
export function seededReadOnly(provider: string, key: string): boolean | undefined {
  return (SEEDED_OPERATIONS as Record<string, OperationValues[] | undefined>)[provider]?.find((o) => o.key === key)?.readOnly;
}
