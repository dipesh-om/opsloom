import { createHash, randomBytes } from 'node:crypto';

// Track H Task 3: ids sent to providers.

/** Razorpay `reference_id` / Cashfree `order_id`: `wb_` + 32 hex = 35 chars (limits 40 and 45; `[A-Za-z0-9_-]`). */
export const newProviderReference = (): string => `wb_${randomBytes(16).toString('hex')}`;

/** Fixed v5 namespace for Cashfree idempotency keys (a constant of this platform, not a secret). */
const NAMESPACE = '6f1d0e2a-7b3c-5c1e-9a4d-0b5f8c2e7a11';

/** RFC 4122 UUIDv5 (SHA-1) of `name` under `namespace`. */
function uuidV5(name: string, namespace: string): string {
  const ns = Buffer.from(namespace.replace(/-/g, ''), 'hex');
  const h = createHash('sha1').update(ns).update(name, 'utf8').digest();
  h[6] = (h[6]! & 0x0f) | 0x50;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

/** Cashfree `x-idempotency-key` (must be a UUID): deterministic per (payment request id, step), so every attempt sends the same key. */
export const cashfreeIdempotencyKey = (requestId: string, step: string): string => uuidV5(`${requestId}:${step}`, NAMESPACE);
