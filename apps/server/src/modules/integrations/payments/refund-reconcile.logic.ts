import type { ProviderRefund, RefundAction } from './refund-settle';

// CE-L5c: the pure decisions of the refund part of the reconcile job (no I/O; unit tested in refund-reconcile.spec.ts).

/** A refund the provider does not list this long after our call is taken as never sent, and releases its amount (a refund call is synchronous at the provider). */
export const REFUND_NONE_GRACE_SECONDS = 3600;

export interface RefundRowFacts {
  id: string;
  status: string;
  ledgerState: string;
  providerRefundId: string | null;
  /** seconds since the row last changed (a creating/unknown row's call has had this long to show up at the provider) */
  idleSeconds: number;
}

/** What a row needs: a look at the provider, only the ledger, a reversal in the ledger, or nothing. */
export function refundNeed(r: Pick<RefundRowFacts, 'status' | 'ledgerState' | 'providerRefundId'>): 'lookup' | 'ledger' | 'reverse' | null {
  if (r.status === 'creating' || r.status === 'unknown' || r.status === 'pending') return 'lookup';
  if (r.status === 'processed' && (r.ledgerState === 'none' || r.ledgerState === 'failed')) return 'ledger';
  if (r.status === 'failed' && r.providerRefundId !== null && r.ledgerState === 'posted') return 'reverse';
  return null;
}

/** What the provider said about one payment's refunds, in the job's terms. */
export type RefundLookup = { kind: 'found'; refunds: ProviderRefund[]; full: boolean } | { kind: 'failed' } | { kind: 'throttled' } | { kind: 'skipped' };

export type RefundDecision = { do: 'settle'; action: RefundAction } | { do: 'retry' } | { do: 'defer' } | { do: 'skip' };

/** The provider's refund that is OUR row: by our row id (the receipt / note) or by the provider id the row already has. */
export function matchRefund(row: Pick<RefundRowFacts, 'id' | 'providerRefundId'>, refunds: readonly ProviderRefund[]): ProviderRefund | undefined {
  return refunds.find((x) => x.wbRefund === row.id) ?? (row.providerRefundId !== null ? refunds.find((x) => x.id === row.providerRefundId) : undefined);
}

export function decideRefund(row: RefundRowFacts, lookup: RefundLookup | null): RefundDecision {
  const need = refundNeed(row);
  if (need === null) return { do: 'skip' };
  if (need === 'ledger') return { do: 'settle', action: { kind: 'ledger' } };
  if (need === 'reverse') return { do: 'settle', action: { kind: 'reverse' } };
  if (lookup === null || lookup.kind === 'skipped') return { do: 'skip' };
  if (lookup.kind === 'throttled') return { do: 'defer' };
  if (lookup.kind === 'failed') return { do: 'retry' };
  // our own row id comes back as the receipt / note; a row that already has its provider id is matched by that too
  const match = matchRefund(row, lookup.refunds);
  if (match) return { do: 'settle', action: { kind: 'report', report: match } };
  // a full page may hide ours (the list is not paged): that proves nothing
  if (lookup.full) return { do: 'retry' };
  // not listed: for a row whose call may never have reached the provider, long enough after it to be sure; else look again later
  if ((row.status === 'creating' || row.status === 'unknown') && row.providerRefundId === null && row.idleSeconds >= REFUND_NONE_GRACE_SECONDS) return { do: 'settle', action: { kind: 'none' } };
  return { do: 'retry' };
}

/** An `ExecuteResult` of `fetch_payment_refunds` to a lookup. Anything unreadable proves nothing: `failed`. */
export function parseRefundList(result: { ok: boolean; output?: unknown; status?: number | null }): RefundLookup {
  if (!result.ok) return result.status === 429 ? { kind: 'throttled' } : { kind: 'failed' };
  const o = result.output;
  if (typeof o !== 'object' || o === null || !Array.isArray((o as { refunds?: unknown }).refunds)) return { kind: 'failed' };
  const refunds: ProviderRefund[] = [];
  for (const x of (o as { refunds: unknown[] }).refunds) {
    const r = x as Record<string, unknown> | null;
    // an item that cannot be read could be ours: the list proves nothing
    if (!r || typeof r.id !== 'string' || typeof r.paymentId !== 'string' || typeof r.amountMinor !== 'number') return { kind: 'failed' };
    if (r.status !== 'pending' && r.status !== 'processed' && r.status !== 'failed') return { kind: 'failed' };
    refunds.push({ id: r.id, paymentId: r.paymentId, amountMinor: r.amountMinor, status: r.status, wbRefund: typeof r.wbRefund === 'string' ? r.wbRefund : null });
  }
  // `full` is absent from an answer of an older shape: treated as full (nothing may be released from it)
  return { kind: 'found', refunds, full: (o as { full?: unknown }).full !== false };
}
