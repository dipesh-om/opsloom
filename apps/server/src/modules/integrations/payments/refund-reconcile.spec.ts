import { decideRefund, parseRefundList, REFUND_NONE_GRACE_SECONDS, refundNeed, type RefundLookup, type RefundRowFacts } from './refund-reconcile.logic';

const row = (o: Partial<RefundRowFacts> = {}): RefundRowFacts => ({ id: 'r1', status: 'unknown', ledgerState: 'none', providerRefundId: null, idleSeconds: 0, ...o });
const pr = (o: Record<string, unknown> = {}) => ({ id: 'rfnd_1', paymentId: 'pay_1', amountMinor: 100, status: 'processed' as const, wbRefund: 'r1', ...o });

describe('[integrations] refund reconcile decisions (CE-L5c)', () => {
  test('refundNeed: what each row state needs', () => {
    expect(refundNeed({ status: 'creating', ledgerState: 'none', providerRefundId: null })).toBe('lookup');
    expect(refundNeed({ status: 'unknown', ledgerState: 'none', providerRefundId: null })).toBe('lookup');
    expect(refundNeed({ status: 'pending', ledgerState: 'none', providerRefundId: 'x' })).toBe('lookup');
    expect(refundNeed({ status: 'processed', ledgerState: 'failed', providerRefundId: 'x' })).toBe('ledger');
    expect(refundNeed({ status: 'processed', ledgerState: 'none', providerRefundId: 'x' })).toBe('ledger');
    expect(refundNeed({ status: 'processed', ledgerState: 'posted', providerRefundId: 'x' })).toBeNull();
    expect(refundNeed({ status: 'failed', ledgerState: 'posted', providerRefundId: 'x' })).toBe('reverse');
    expect(refundNeed({ status: 'failed', ledgerState: 'reversed', providerRefundId: 'x' })).toBeNull();
    expect(refundNeed({ status: 'failed', ledgerState: 'none', providerRefundId: null })).toBeNull();
  });

  test('a refund listed by its receipt is settled from the provider report', () => {
    const d = decideRefund(row(), { kind: 'found', refunds: [pr({ id: 'other', wbRefund: 'zz' }), pr()], full: false });
    expect(d).toEqual({ do: 'settle', action: { kind: 'report', report: pr() } });
  });

  test('a row with a provider id is matched by it when the receipt is absent', () => {
    const r = pr({ wbRefund: null });
    expect(decideRefund(row({ status: 'pending', providerRefundId: 'rfnd_1' }), { kind: 'found', refunds: [r], full: false })).toEqual({ do: 'settle', action: { kind: 'report', report: r } });
  });

  test('not listed: released only for a row without a provider id, idle for the whole grace', () => {
    const none: RefundLookup = { kind: 'found', refunds: [], full: false };
    expect(decideRefund(row({ idleSeconds: REFUND_NONE_GRACE_SECONDS - 1 }), none)).toEqual({ do: 'retry' });
    expect(decideRefund(row({ idleSeconds: REFUND_NONE_GRACE_SECONDS }), none)).toEqual({ do: 'settle', action: { kind: 'none' } });
    expect(decideRefund(row({ status: 'pending', providerRefundId: 'rfnd_1', idleSeconds: 999_999 }), none)).toEqual({ do: 'retry' });
    expect(decideRefund(row({ providerRefundId: 'rfnd_1', idleSeconds: 999_999 }), none)).toEqual({ do: 'retry' });
  });

  test('a full page that does not list ours proves nothing: never released', () => {
    const full: RefundLookup = { kind: 'found', refunds: [], full: true };
    expect(decideRefund(row({ idleSeconds: 999_999 }), full)).toEqual({ do: 'retry' });
    expect(decideRefund(row(), { kind: 'found', refunds: [pr()], full: true })).toMatchObject({ do: 'settle' });
  });

  test('a failed, throttled or skipped lookup never releases anything', () => {
    expect(decideRefund(row({ idleSeconds: 999_999 }), { kind: 'failed' })).toEqual({ do: 'retry' });
    expect(decideRefund(row({ idleSeconds: 999_999 }), { kind: 'throttled' })).toEqual({ do: 'defer' });
    expect(decideRefund(row({ idleSeconds: 999_999 }), { kind: 'skipped' })).toEqual({ do: 'skip' });
    expect(decideRefund(row({ idleSeconds: 999_999 }), null)).toEqual({ do: 'skip' });
  });

  test('ledger-only and reversal needs need no lookup', () => {
    expect(decideRefund(row({ status: 'processed', ledgerState: 'failed', providerRefundId: 'x' }), null)).toEqual({ do: 'settle', action: { kind: 'ledger' } });
    expect(decideRefund(row({ status: 'failed', ledgerState: 'posted', providerRefundId: 'x' }), null)).toEqual({ do: 'settle', action: { kind: 'reverse' } });
    expect(decideRefund(row({ status: 'processed', ledgerState: 'posted', providerRefundId: 'x' }), null)).toEqual({ do: 'skip' });
  });

  test('parseRefundList: unreadable answers prove nothing', () => {
    expect(parseRefundList({ ok: false, status: 429 })).toEqual({ kind: 'throttled' });
    expect(parseRefundList({ ok: false, status: 500 })).toEqual({ kind: 'failed' });
    expect(parseRefundList({ ok: true, output: null })).toEqual({ kind: 'failed' });
    expect(parseRefundList({ ok: true, output: { refunds: 'x' } })).toEqual({ kind: 'failed' });
    expect(parseRefundList({ ok: true, output: { refunds: [pr(), { id: 'a' }] } })).toEqual({ kind: 'failed' });
    expect(parseRefundList({ ok: true, output: { refunds: [pr(), { ...pr(), status: 'weird' }] } })).toEqual({ kind: 'failed' });
    expect(parseRefundList({ ok: true, output: { refunds: [pr({ wbRefund: 5 })], full: false } })).toEqual({ kind: 'found', refunds: [pr({ wbRefund: null })], full: false });
    expect(parseRefundList({ ok: true, output: { refunds: [] } })).toEqual({ kind: 'found', refunds: [], full: true });
  });
});
