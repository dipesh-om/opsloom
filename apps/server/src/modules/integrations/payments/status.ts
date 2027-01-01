import type { PaymentStatus } from '@wb/types';

// Track H Task 3: the monotonic payment status machine (Review Focus 4). Pure; the caller persists the result.
//   paid is terminal. expired/cancelled apply only from a non-final state (creating, created, partially_paid, error).
//   paid with less than the full amount is partially_paid when the request allows partials, else `underpaid` (no change).
//   an event that reports no money (paidMinor not > 0, NaN included) never changes the status.
//   Money that moved wins over expired/cancelled: a full payment after them moves to paid (intended); a partial one does not.
//   created only follows creating. A webhook may move creating or error to paid/partially_paid (the money moved).
// `partially_paid -> partially_paid` is `changed:false`: the status is the same, and the paid amount only ever grows
// (the write-back keeps the larger of the stored and the reported amount).

export interface StatusResult {
  status: PaymentStatus;
  changed: boolean;
  underpaid?: boolean;
}

const FINAL: ReadonlySet<PaymentStatus> = new Set(['paid', 'expired', 'cancelled']);

export function applyStatus(cur: PaymentStatus, next: PaymentStatus, paidMinor: number, amountMinor: number, allowPartial: boolean): StatusResult {
  const keep: StatusResult = { status: cur, changed: false };
  if (cur === 'paid') return keep;
  switch (next) {
    case 'paid':
    case 'partially_paid': {
      // nothing (or NaN) was paid: neither `paid` nor `partially_paid` may change anything
      if (!(paidMinor > 0)) return keep;
      if (paidMinor >= amountMinor) return { status: 'paid', changed: true };
      if (!allowPartial) return { status: cur, changed: false, underpaid: true };
      // a partial payment never undoes a final state it cannot reach (expired/cancelled stay as they are)
      if (cur === 'partially_paid' || FINAL.has(cur)) return keep;
      return { status: 'partially_paid', changed: true };
    }
    case 'expired':
    case 'cancelled':
      return FINAL.has(cur) ? keep : { status: next, changed: true };
    case 'created':
      return cur === 'creating' ? { status: 'created', changed: true } : keep;
    case 'error':
      return cur === 'creating' ? { status: 'error', changed: true } : keep;
    default:
      return keep;
  }
}
