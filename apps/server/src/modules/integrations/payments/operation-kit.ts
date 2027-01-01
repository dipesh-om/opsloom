import { createHash } from 'node:crypto';
import { isUuid, type ExecuteResult, type PaymentStatus } from '@wb/types';
import type { Transaction } from 'kysely';
import type { HttpResult } from '../../../common/http/transport';
import { PlatformError } from '../../../common/errors';
import type { DB } from '../../../db/schema.generated';
import type { FinishRetry } from '../../jobs/finish-retry';
import { classifyResponse, type ResponseClass } from '../classify';
import type { NativeCallContext, NativeInput, NativeResult } from '../native-operation.port';

// Track H Tasks 5-6: what the Razorpay and Cashfree native operations share. Provider-neutral: input checking, the result
// shapes, the transport-failure mapping, the redaction of provider text, and the one `payment_requests` read (C4).

/** `payment_events.payload.reason` of a create the provider called a duplicate while nothing could be shown. */
export const DUPLICATE_UNRESOLVED = 'duplicate_unresolved';
export const MIN_AMOUNT_MINOR = 100;
export const MIN_EXPIRY_MINUTES = 15;
/** The provider's 15-minute minimum is checked at ITS clock: a fresh create sends an expiry this much later than asked, so a slow call never lands under it. */
export const EXPIRY_MARGIN_SECONDS = 60;

export const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
};
export const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const boundary = (key: string): string => `operation:${key}:input`;
export const bad = (key: string, path: string, message: string): PlatformError =>
  new PlatformError('type_mismatch', `Inputs don't match operation ${key}: ${message}`, { boundary: boundary(key), issues: [{ path, message }] });

/** Refuses an input the operation does not declare. */
export function only(key: string, input: NativeInput, allowed: readonly string[]): void {
  for (const k of Object.keys(input)) if (!allowed.includes(k)) throw bad(key, `/${k}`, `unknown input ${k}`);
}

/** A trimmed, non-empty string of at most `max` characters (`undefined` when absent and not required). */
export function text(key: string, v: unknown, path: string, max: number, required = true): string | undefined {
  if (v === undefined || v === null) {
    if (required) throw bad(key, path, 'is required');
    return undefined;
  }
  if (typeof v !== 'string') throw bad(key, path, 'must be a string');
  const t = v.trim();
  if (t === '') {
    if (required) throw bad(key, path, 'must not be empty');
    return undefined;
  }
  if (t.length > max) throw bad(key, path, `must be at most ${max} characters`);
  return t;
}

export function uuidInput(key: string, v: unknown, path: string, what = 'a payment request id'): string {
  if (typeof v !== 'string' || !isUuid(v)) throw bad(key, path, `must be ${what}`);
  return v;
}

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const CONTACT_RE = /^\+?[0-9][0-9 -]{6,18}[0-9]$/;

export interface Customer {
  /** the provider-side customer id (Cashfree `customer_id`): the caller's own identifier, redacted from provider text */
  id?: string;
  name?: string;
  email?: string;
  contact?: string;
}

export const stableCustomer = (c: Customer): string => JSON.stringify([c.name ?? null, c.email ?? null, c.contact ?? null]);

export const ok = (output: unknown): ExecuteResult => ({ call_id: '', ok: true, status: 200, output, error: null });
export const refuse = (error: string, responseClass: ResponseClass = 'permanent', status: number | null = null): ExecuteResult => ({ call_id: '', ok: false, status, output: null, error, responseClass });

export const is2xx = (res: HttpResult): boolean => res.status >= 200 && res.status < 300;

/** A synthesised answer (an adopted provider duplicate), shaped like the provider's own. */
export function synth(status: number, body: unknown): HttpResult {
  return { status, headers: { 'content-type': 'application/json' }, text: JSON.stringify(body), url: '' };
}

/** Provider text may echo the customer: contact data never reaches the ledger or an answer. */
export function redactProviderText(description: string, customer: Customer): string {
  let out = description.slice(0, 300);
  for (const v of [customer.id, customer.name, customer.email, customer.contact]) if (v && v.length >= 3) out = out.split(v).join('[redacted]');
  return out.replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '[redacted]').replace(/\+?\d[\d -]{6,}\d/g, '[redacted]');
}

/** A transport-level failure of the last exchange: never sent is retryable, blocked is permanent, anything else is unknown. */
export function transportFailure(ctx: NativeCallContext, r: Extract<NativeResult, { kind: 'error' }>): ExecuteResult | FinishRetry {
  const cls: ResponseClass = r.blocked ? 'permanent' : r.sent === false ? 'retryable' : 'unknown';
  if (cls === 'retryable' && ctx.context === 'post_action') return { retryInSeconds: 1 };
  return refuse(r.error, cls);
}

/** A caller reference is free text and may be a phone number: the ledger keeps this fingerprint, which still correlates calls. */
export const refFingerprint = (reference: unknown): string | null =>
  typeof reference === 'string' ? `sha256:${createHash('sha256').update(reference.trim()).digest('hex').slice(0, 16)}` : null;

export const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

/** A `payment_requests` row as the native operations read it (the columns of both providers; a provider ignores the ones it has no use for). */
export interface StoredPaymentRequest<C extends Customer = Customer> {
  id: string;
  provider_id: string | null;
  provider_reference: string;
  status: PaymentStatus;
  amount_minor: number;
  amount_paid_minor: number;
  allow_partial: boolean;
  payment_url: string | null;
  qr_url: string | null;
  expires_at: Date | null;
  created_at: Date;
  terminal_id: string | null;
  table_id: string | null;
  row_id: string | null;
  customer: C;
}

/** A request of one connector and workspace, by id or caller reference (`lock`: `for update`). */
export async function loadPaymentRequest<C extends Customer = Customer>(
  tx: Transaction<DB>,
  ws: string,
  connectorId: string,
  by: { reference: string } | { id: string },
  lock = false,
): Promise<StoredPaymentRequest<C> | null> {
  let q = tx
    .selectFrom('payment_requests')
    .select(['id', 'provider_id', 'provider_reference', 'status', 'amount_minor', 'amount_paid_minor', 'allow_partial', 'payment_url', 'qr_url', 'expires_at', 'created_at', 'terminal_id', 'table_id', 'row_id', 'customer'])
    .where('workspace_id', '=', ws)
    .where('connector_id', '=', connectorId);
  q = 'id' in by ? q.where('id', '=', by.id) : q.where('reference', '=', by.reference);
  if (lock) q = q.forUpdate();
  const r = await q.executeTakeFirst();
  if (!r) return null;
  return {
    id: r.id,
    provider_id: r.provider_id,
    provider_reference: r.provider_reference,
    status: r.status as PaymentStatus,
    amount_minor: Number(r.amount_minor),
    amount_paid_minor: Number(r.amount_paid_minor),
    allow_partial: r.allow_partial,
    payment_url: r.payment_url,
    qr_url: r.qr_url,
    expires_at: r.expires_at ? new Date(r.expires_at as unknown as string | Date) : null,
    created_at: new Date(r.created_at as unknown as string | Date),
    terminal_id: r.terminal_id,
    table_id: r.table_id,
    row_id: r.row_id,
    customer: (r.customer ?? {}) as C,
  };
}

/** A request of THIS connector and workspace, by id; anything else (another tenant, another connector, a malformed id) is 404. */
export async function requireRequest<C extends Customer = Customer>(tx: Transaction<DB>, ctx: NativeCallContext, key: string, id: unknown): Promise<StoredPaymentRequest<C>> {
  const rid = uuidInput(key, id, '/requestId');
  const r = await loadPaymentRequest<C>(tx, ctx.tenant.workspaceId, ctx.connector.id, { id: rid });
  if (!r) throw new PlatformError('not_found', 'Not found');
  return r;
}

/**
 * How a failed exchange is answered: its class (a 502/504 on a call that may already have been applied is `unknown`, never
 * auto-retried), a provider message without contact data. `describe` is the provider's error text.
 */
export function providerFailure(
  label: string,
  describe: (res: HttpResult) => string | null | undefined,
  ctx: NativeCallContext,
  res: HttpResult,
  wireIdempotent: boolean,
  customer: Customer = {},
): ExecuteResult | FinishRetry {
  let cls = classifyResponse(res, true);
  if (!wireIdempotent && (res.status === 502 || res.status === 504)) cls = 'unknown';
  // a 429 is retryable either way (the provider did not process it); the wait comes from the provider's retry header, which the
  // executor merges into this retry (performCall's retryAfterSeconds), so the delay below is only the floor
  if (cls === 'retryable' && ctx.context === 'post_action') return { retryInSeconds: 1 };
  const d = describe(res);
  const message = res.status === 401 ? `${label} rejected the credentials (HTTP 401)` : d ? `${label}: ${redactProviderText(d, customer)} (HTTP ${res.status})` : `${label} answered HTTP ${res.status}`;
  return refuse(message, cls as ResponseClass, res.status);
}
