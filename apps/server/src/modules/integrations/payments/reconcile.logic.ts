import type { PaymentProvider, PaymentStatus } from '@wb/types';
import { PAYMENT_ID_RE, type CapturedPayment } from './payment-ledger';
import { EXPIRY_GRACE_SECONDS } from './reconcile.constants';

// Track H Task 8: the pure decisions of the reconcile job (no I/O, unit tested in reconcile.spec.ts).

export interface ReconcileRow {
  status: PaymentStatus;
  providerId: string | null;
  expiresAt: Date | null;
  /** an `error` request with a `create:duplicate_unresolved:<id>` event */
  duplicateUnresolved: boolean;
}

/** What the provider said, in the job's terms. */
export type Lookup =
  | { kind: 'found'; status: PaymentStatus; paidMinor: number; providerId: string | null; paymentUrl: string | null; expiresAt: Date | null; payments: CapturedPayment[] }
  | { kind: 'none' }
  /** the provider answered but told nothing (5xx, timeout, unreadable): an attempt is counted */
  | { kind: 'failed' }
  /** the provider throttled the call (HTTP 429): not an attempt; the row and the rest of the batch for the operation wait */
  | { kind: 'throttled' }
  | { kind: 'skipped' };

/** The lookup operation of a row: a request whose link may not exist yet is looked up by reference, an open one by id. */
export function lookupOperation(provider: PaymentProvider, row: ReconcileRow): { op: string; byReference: boolean } {
  if (provider === 'cashfree') return { op: 'fetch_order', byReference: false };
  const byReference = row.status === 'creating' || row.duplicateUnresolved;
  return { op: byReference ? 'find_by_reference' : 'fetch_payment_link', byReference };
}

const STATUSES: ReadonlySet<string> = new Set(['creating', 'created', 'partially_paid', 'paid', 'expired', 'cancelled', 'error']);

/** An `ExecuteResult` of a lookup operation to a `Lookup`. Anything unreadable is `failed`: it proves nothing. */
export function parseLookup(result: { ok: boolean; output?: unknown; status?: number | null; responseClass?: string }): Lookup {
  // `ExecuteResult` carries no Retry-After, only the provider's HTTP status: a 429 is a throttle, handled with a fixed backoff
  if (!result.ok) return result.status === 429 ? { kind: 'throttled' } : { kind: 'failed' };
  const o = result.output;
  if (typeof o !== 'object' || o === null) return { kind: 'failed' };
  const r = o as Record<string, unknown>;
  if (r.found === false) return { kind: 'none' };
  if (typeof r.status !== 'string' || !STATUSES.has(r.status)) return { kind: 'failed' };
  const paid = typeof r.amountPaidMinor === 'number' && Number.isFinite(r.amountPaidMinor) && r.amountPaidMinor >= 0 ? Math.floor(r.amountPaidMinor) : 0;
  const when = typeof r.expiresAt === 'string' ? new Date(r.expiresAt) : null;
  const payments: CapturedPayment[] = [];
  if (Array.isArray(r.payments)) {
    for (const x of r.payments as { id?: unknown; amountMinor?: unknown }[]) {
      if (typeof x?.id === 'string' && PAYMENT_ID_RE.test(x.id) && typeof x.amountMinor === 'number' && Number.isSafeInteger(x.amountMinor) && x.amountMinor > 0) payments.push({ id: x.id, amountMinor: x.amountMinor });
    }
  }
  return {
    kind: 'found',
    payments,
    status: r.status as PaymentStatus,
    paidMinor: paid,
    providerId: typeof r.providerId === 'string' ? r.providerId : null,
    paymentUrl: typeof r.paymentUrl === 'string' ? r.paymentUrl : null,
    expiresAt: when !== null && !Number.isNaN(when.getTime()) ? when : null,
  };
}

export type Decision =
  | { do: 'skip' }
  /** the lookup told nothing: attempts + 1, backoff */
  | { do: 'retry' }
  /** the provider throttled: no attempt counted, a short wait (the row is re-looked-up later) */
  | { do: 'defer' }
  /** a definitive "no such link or order" for a `creating` request that never had a provider id: given up as `error`; nothing is ever re-created */
  | { do: 'give_up' }
  /** apply the provider's state (adopting the link first for a `creating` / unresolved request) */
  | { do: 'apply'; adopt: boolean; status: PaymentStatus; paidMinor: number };

/**
 * What to do with a row given the lookup, from the row as re-read under its lock. Terminal rows are skipped (a webhook may have
 * finished them since `prepare`). A `created` request past its expiry that the provider still shows open is expired (the sweep).
 */
export function decide(provider: PaymentProvider, row: ReconcileRow, lookup: Lookup, now: Date): Decision {
  if (row.status === 'paid' || row.status === 'expired' || row.status === 'cancelled') return { do: 'skip' };
  if (row.status === 'error' && !row.duplicateUnresolved) return { do: 'skip' };
  if (lookup.kind === 'skipped') return { do: 'skip' };
  if (lookup.kind === 'throttled') return { do: 'defer' };
  if (lookup.kind === 'failed') return { do: 'retry' };
  // unresolved: its link may not be recorded (a `creating` request, or an `error` one with a duplicate_unresolved event)
  const unresolved = row.status === 'creating' || row.status === 'error';
  // "none" gives up only a `creating` request that never had a provider id. One whose id WE stored saw the order exist: it keeps being asked.
  if (lookup.kind === 'none') return row.status === 'creating' && row.providerId === null ? { do: 'give_up' } : { do: 'retry' };
  // Cashfree: an order that is still active for an unresolved request has no QR yet (a request made `error` by a duplicate that
  // could not be shown included). The create call (a retry by the caller) resumes step 2; reconcile only records the order id and
  // keeps asking, so it never leaves a `created` request without a QR.
  if (provider === 'cashfree' && unresolved && lookup.status === 'created') return { do: 'apply', adopt: true, status: 'creating', paidMinor: lookup.paidMinor };
  let status = lookup.status;
  // past its expiry by OUR clock (what we stored when we created it) or by the one the provider reports, with a grace
  const late = (d: Date | null): boolean => d !== null && d.getTime() + EXPIRY_GRACE_SECONDS * 1000 < now.getTime();
  if (!unresolved && row.status === 'created' && status === 'created' && (late(row.expiresAt) || late(lookup.expiresAt))) status = 'expired';
  return { do: 'apply', adopt: unresolved, status, paidMinor: lookup.paidMinor };
}
