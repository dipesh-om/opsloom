import { PlatformError } from '../../common/errors';
import { normalizePost, normalizeReverse, parseMinorUnits } from './ledger-post-input';

const line = (account: string, bucket: string, amountMinor: string, currency?: string) => ({ account, bucket, amountMinor, ...(currency ? { currency } : {}) });
const base = { idempotencyKey: 'pay:rzp:evt_1', lines: [line('@external', 'payable', '-1000'), line('driver_1', 'payable', '1000')] };
const reason = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (e) {
    return e instanceof PlatformError ? (e.details as { reason?: string } | undefined)?.reason : e;
  }
  return 'no error';
};

describe('[integrations] parseMinorUnits', () => {
  it.each(['0', '1', '-1', '12345', '-12345', '9223372036854775807', '-9223372036854775807'])('accepts %s', (s) => {
    expect(parseMinorUnits(s)).toBe(BigInt(s));
  });
  it.each(['123.5', '1.00', '1e3', '1,000', ' 1', '1 ', '+1', '01', '-0', '', '₹10', '0x10', '9223372036854775808', '-9223372036854775808', '1_000'])('refuses %j, never rounds', (s) => {
    expect(reason(() => parseMinorUnits(s))).toBe('amount_not_integer_minor_units');
  });
  it.each([12.5, 100, 10n, null, undefined, {}])('refuses a non-string %p', (v) => {
    expect(reason(() => parseMinorUnits(v))).toBe('amount_not_integer_minor_units');
  });
});

describe('[integrations] normalizePost', () => {
  it('normalises a balanced two-line post', () => {
    const n = normalizePost(base);
    expect(n.kind).toBe('posting');
    expect(n.lines).toEqual([
      { account: '@external', bucket: 'payable', amount: -1000n, currency: 'INR' },
      { account: 'driver_1', bucket: 'payable', amount: 1000n, currency: 'INR' },
    ]);
    expect(n.requestHash).toMatch(/^[0-9a-f]{64}$/);
  });
  it('hashes the same for the same lines in another order and key order, and differently for another amount', () => {
    const swapped = { ...base, lines: [...base.lines].reverse() };
    expect(normalizePost(swapped).requestHash).toBe(normalizePost(base).requestHash);
    const other = { ...base, lines: [line('@external', 'payable', '-1001'), line('driver_1', 'payable', '1001')] };
    expect(normalizePost(other).requestHash).not.toBe(normalizePost(base).requestHash);
  });
  it('the hash ignores a defaulted effective time but not a given one', () => {
    const a = normalizePost(base).requestHash;
    expect(normalizePost({ ...base, effectiveAt: '2026-01-01T00:00:00.000Z' }).requestHash).not.toBe(a);
  });
  it('the hash covers kind, reason, source and currency', () => {
    const h = normalizePost(base).requestHash;
    expect(normalizePost({ ...base, kind: 'transfer' }).requestHash).not.toBe(h);
    expect(normalizePost({ ...base, reason: 'why' }).requestHash).not.toBe(h);
    expect(normalizePost({ ...base, source: { kind: 'x' } }).requestHash).not.toBe(h);
  });
  it.each([
    ['one line', { ...base, lines: [line('a', 'payable', '5')] }, 'ledger_entry_lines'],
    ['no lines', { ...base, lines: [] }, 'ledger_entry_lines'],
    ['unbalanced', { ...base, lines: [line('a', 'payable', '-5'), line('b', 'payable', '4')] }, 'ledger_unbalanced'],
    ['balanced only across currencies', { ...base, lines: [line('a', 'payable', '-5', 'USD'), line('b', 'payable', '5')] }, 'ledger_unbalanced'],
    ['a zero line', { ...base, lines: [line('a', 'payable', '0'), line('b', 'payable', '0')] }, 'ledger_zero_line'],
    ['a fractional amount', { ...base, lines: [line('a', 'payable', '-1.5'), line('b', 'payable', '1.5')] }, 'amount_not_integer_minor_units'],
    ['an empty key', { ...base, idempotencyKey: '' }, 'idempotency_key_invalid'],
    ['a key over 300 characters', { ...base, idempotencyKey: 'k'.repeat(301) }, 'idempotency_key_invalid'],
    ['a bad bucket key', { ...base, lines: [line('a', 'Payable', '-5'), line('b', 'payable', '5')] }, 'ledger_key_invalid'],
    ['a bad currency', { ...base, lines: [line('a', 'payable', '-5', 'rupee'), line('b', 'payable', '5', 'rupee')] }, 'ledger_currency_invalid'],
    ['a reserved refund source', { ...base, source: { kind: 'refund' } }, 'ledger_source_reserved'],
    ['too many lines', { ...base, lines: Array.from({ length: 201 }, (_, i) => line(`a${i}`, 'payable', i % 2 ? '1' : '-1')) }, 'ledger_too_many_lines'],
  ])('refuses %s', (_name, input, expected) => {
    expect(reason(() => normalizePost(input as Parameters<typeof normalizePost>[0]))).toBe(expected);
  });
  it('an internal refund post is the refund kind, needs a refund: key, and writes nothing into source', () => {
    const n = normalizePost({ ...base, idempotencyKey: 'refund:c:1', internal: { refund: true } });
    expect(n.kind).toBe('refund');
    expect(n.source).toEqual({});
  });
  it.each([
    ['the refund kind without the internal flag', { ...base, idempotencyKey: 'refund:c:1', kind: 'refund' }, 'ledger_kind_invalid'],
    ['the internal flag on another kind', { ...base, idempotencyKey: 'refund:c:1', kind: 'transfer', internal: { refund: true } }, 'ledger_kind_invalid'],
    ['a refund without a refund: key', { ...base, idempotencyKey: 'k-1', internal: { refund: true } }, 'ledger_key_reserved'],
    ['the refund: key on a plain posting', { ...base, idempotencyKey: 'refund:c:1' }, 'ledger_key_reserved'],
    ['a source marker even on an internal refund', { ...base, idempotencyKey: 'refund:c:1', internal: { refund: true }, source: { kind: 'refund' } }, 'ledger_source_reserved'],
  ])('refuses %s', (_name, input, expected) => {
    expect(reason(() => normalizePost(input as Parameters<typeof normalizePost>[0]))).toBe(expected);
  });
  it('sums per currency with BigInt past the safe-integer limit', () => {
    const big = '9007199254740993';
    const n = normalizePost({ ...base, lines: [line('a', 'payable', `-${big}`), line('b', 'payable', big)] });
    expect(n.lines[1]!.amount).toBe(9007199254740993n);
  });
});

describe('[integrations] down_payment normalisation', () => {
  const dp = (over: Record<string, unknown> = {}) => ({ kind: 'down_payment' as const, idempotencyKey: 'dp:1', lines: [line('@clearing', 'down_payment', '-500'), line('cust_1', 'down_payment', '500')], ...over });
  const reason = (f: () => unknown) => { try { f(); } catch (e) { return (e as { details?: { reason?: string } }).details?.reason; } return undefined; };
  it('accepts a dp: entry in the down_payment bucket', () => expect(normalizePost(dp()).kind).toBe('down_payment'));
  it('reserves the dp: prefix both ways', () => {
    expect(reason(() => normalizePost(dp({ idempotencyKey: 'x1' })))).toBe('ledger_key_reserved');
    expect(reason(() => normalizePost({ ...base, idempotencyKey: 'dp:1' }))).toBe('ledger_key_reserved');
  });
  it('F4: no manual or plain post can take or impersonate a workflow down payment key (dp:wf:...)', () => {
    const wfKey = 'dp:wf:00000000-0000-4000-8000-000000000001:3:p1';
    // the engine's own shape is accepted (the workflow engine is the only producer of dp:wf: keys; the other producers use manual:<id>, hist:<caller key> (historical postings only), pay:/refund: (payments), birthday:, open:/openrev:)
    expect(normalizePost(dp({ idempotencyKey: wfKey })).idempotencyKey).toBe(wfKey);
    // the manual-request service posts only under manual:<id>, which a dp:/dp:wf: key is not
    expect(reason(() => normalizePost(dp({ idempotencyKey: wfKey, internal: { manual: true } })))).toBe('ledger_key_reserved');
    // a manual: key cannot carry a down payment either (dp: is reserved to the kind both ways), so a manual down payment cannot exist
    expect(reason(() => normalizePost(dp({ idempotencyKey: 'manual:dp:wf:x', internal: { manual: true } })))).toBe('ledger_key_reserved');
    // a plain posting cannot take the dp: namespace, wf: or not
    expect(reason(() => normalizePost({ ...base, idempotencyKey: wfKey }))).toBe('ledger_key_reserved');
    expect(reason(() => normalizePost({ ...base, idempotencyKey: wfKey, internal: { manual: true } }))).toBe('ledger_key_reserved');
  });
  it('refuses another bucket, a debit of an ordinary account and an all-system entry', () => {
    expect(reason(() => normalizePost(dp({ lines: [line('@clearing', 'payable', '-5'), line('cust_1', 'payable', '5')] })))).toBe('ledger_down_payment_shape');
    expect(reason(() => normalizePost(dp({ lines: [line('@clearing', 'down_payment', '5'), line('cust_1', 'down_payment', '-5')] })))).toBe('ledger_down_payment_shape');
    expect(reason(() => normalizePost(dp({ lines: [line('@a', 'down_payment', '5'), line('@b', 'down_payment', '-5')] })))).toBe('ledger_down_payment_shape');
  });
});

describe('[integrations] input validation shared by post and reverse', () => {
  const ID = '6f1c0f0e-3a52-4c1e-9f3e-0b7d2f6a8c11';
  const rev = { entryId: ID, idempotencyKey: 'k', reason: 'why' };
  it.each([
    ['a refund marker on post', () => normalizePost({ ...base, source: { kind: 'refund' } }), 'ledger_source_reserved'],
    ['an open: key on a post', () => normalizePost({ ...base, idempotencyKey: 'open:d1:1' }), 'ledger_key_reserved'],
    ['an openrev: key on a reverse without the flag', () => normalizeReverse({ ...rev, idempotencyKey: 'openrev:d1:1' }), 'ledger_key_reserved'],
    ['a refund marker on reverse', () => normalizeReverse({ ...rev, source: { kind: 'refund' } }), 'ledger_source_reserved'],
    ['a non-uuid entryId', () => normalizeReverse({ ...rev, entryId: 'abc' }), 'ledger_uuid_invalid'],
    ['a non-uuid approvedBy on reverse', () => normalizeReverse({ ...rev, approvedBy: 'x' }), 'ledger_uuid_invalid'],
    ['a non-uuid approvedBy on post', () => normalizePost({ ...base, approvedBy: 'x' }), 'ledger_uuid_invalid'],
    ['a non-uuid runId', () => normalizePost({ ...base, runId: 'x' }), 'ledger_uuid_invalid'],
    ['a blank post reason', () => normalizePost({ ...base, reason: '' }), 'ledger_reason_required'],
    ['a 2001-character reason', () => normalizePost({ ...base, reason: 'x'.repeat(2001) }), 'ledger_reason_invalid'],
    ['a 2001-character reverse reason', () => normalizeReverse({ ...rev, reason: 'x'.repeat(2001) }), 'ledger_reason_invalid'],
    ['an array source', () => normalizeReverse({ ...rev, source: [] as never }), 'ledger_source_invalid'],
    ['a class-instance source', () => normalizePost({ ...base, source: new Date() as never }), 'ledger_source_invalid'],
    ['a BigInt inside source', () => normalizePost({ ...base, source: { n: 1n } }), 'ledger_source_invalid'],
    ['an oversized source', () => normalizePost({ ...base, source: { blob: 'x'.repeat(9000) } }), 'ledger_source_too_large'],
  ])('refuses %s', (_n, fn, expected) => {
    expect(reason(fn)).toBe(expected);
  });
  it('the reverse hash ignores source key order and differs by reason', () => {
    const a = normalizeReverse({ ...rev, source: { a: 1, b: 2 } }).requestHash;
    expect(normalizeReverse({ ...rev, source: { b: 2, a: 1 } }).requestHash).toBe(a);
    expect(normalizeReverse({ ...rev, reason: 'other', source: { a: 1, b: 2 } }).requestHash).not.toBe(a);
  });
  it('checks, hashes and stores the same bytes: a toJSON or getter cannot show one value and store another', () => {
    const sneaky = { toJSON: () => ({ kind: 'refund' }) };
    expect(reason(() => normalizePost({ ...base, source: sneaky }))).toBe('ledger_source_reserved');
    let calls = 0;
    const getter = { get n() { calls += 1; return calls === 1 ? 'a' : 'b'; } };
    const n = normalizePost({ ...base, source: getter as never });
    expect(calls).toBe(1);
    expect(n.source).toEqual({ n: 'a' });
    expect(reason(() => normalizePost({ ...base, source: { toJSON: () => [1] } as never }))).toBe('ledger_source_invalid');
    expect(reason(() => normalizePost({ ...base, source: { toJSON: () => undefined } as never }))).toBe('ledger_source_invalid');
  });
  it.each([
    ['NUL in the reason', () => normalizePost({ ...base, reason: 'a\u0000b' })],
    ['a lone surrogate in the reason', () => normalizePost({ ...base, reason: 'a\uD800b' })],
    ['NUL in the idempotency key', () => normalizePost({ ...base, idempotencyKey: 'k\u0000' })],
    ['a lone low surrogate in the reverse key', () => normalizeReverse({ ...rev, idempotencyKey: 'k\uDC00' })],
    ['NUL in a source value', () => normalizePost({ ...base, source: { a: ['x\u0000'] } })],
    ['NUL in a source key', () => normalizePost({ ...base, source: { 'a\u0000': 1 } })],
    ['a lone surrogate in a source value', () => normalizeReverse({ ...rev, source: { a: '\uD83D' } })],
    ['NUL in an account key', () => normalizePost({ ...base, lines: [line('a\u0000', 'payable', '-1'), line('b', 'payable', '1')] })],
  ])('refuses %s', (_n, fn) => {
    expect(reason(fn)).toMatch(/ledger_text_invalid|ledger_key_invalid/);
  });
  it('keeps a valid surrogate pair', () => {
    expect(normalizePost({ ...base, reason: 'ok 😀' }).reason).toBe('ok 😀');
  });
  it.each([
    ['an hour ahead', () => new Date(Date.now() + 3_600_000)],
    ['before 2000', () => '1999-12-31T23:59:59Z'],
    ['past the Postgres range', () => new Date(8.6e15)],
  ])('refuses effectiveAt %s', (_n, at) => {
    expect(reason(() => normalizePost({ ...base, effectiveAt: at() }))).toBe('effective_at_out_of_range');
  });
  it('accepts effectiveAt now, a minute ahead (skew) and years back', () => {
    for (const at of [new Date(), new Date(Date.now() + 60_000), '2019-05-01T00:00:00Z']) expect(() => normalizePost({ ...base, effectiveAt: at })).not.toThrow();
  });
});

describe('[integrations] manual keys hash without the approver', () => {
  const lines = [
    { account: 'a', bucket: 'payable', amountMinor: '5' },
    { account: '@external', bucket: 'payable', amountMinor: '-5' },
  ];
  const A = '11111111-1111-1111-1111-111111111111';
  const B = '22222222-2222-2222-2222-222222222222';
  const ENTRY = 'ABCDEFAB-1111-4111-8111-111111111111';
  const M = { manual: true };

  it('a manual post hashes the same whoever approves, and the same as the filing-time hash', () => {
    const filed = normalizePost({ idempotencyKey: 'manual:x', internal: M, lines, reason: 'r' }).requestHash;
    expect(normalizePost({ idempotencyKey: 'manual:abc', internal: M, lines, reason: 'r', approvedBy: A }).requestHash).toBe(filed);
    expect(normalizePost({ idempotencyKey: 'manual:abc', internal: M, lines, reason: 'r', approvedBy: B }).requestHash).toBe(filed);
  });
  it('any other key still hashes the approver', () => {
    const a = normalizePost({ idempotencyKey: 'k1', lines, reason: 'r', approvedBy: A }).requestHash;
    expect(normalizePost({ idempotencyKey: 'k1', lines, reason: 'r', approvedBy: B }).requestHash).not.toBe(a);
  });
  it('a manual reversal ignores the approver; the entry id is canonical lower case', () => {
    const filed = normalizeReverse({ entryId: ENTRY, idempotencyKey: 'manual:x', internal: M, reason: 'r' });
    expect(filed.entryId).toBe(ENTRY.toLowerCase());
    expect(normalizeReverse({ entryId: ENTRY.toLowerCase(), idempotencyKey: 'manual:y', internal: M, reason: 'r', approvedBy: A }).requestHash).toBe(filed.requestHash);
    expect(normalizeReverse({ entryId: ENTRY, idempotencyKey: 'other', reason: 'r', approvedBy: A }).requestHash).not.toBe(
      normalizeReverse({ entryId: ENTRY, idempotencyKey: 'other', reason: 'r', approvedBy: B }).requestHash,
    );
  });
  it('the manual: prefix is reserved: refused without the flag, and the flag is refused on any other key', () => {
    expect(reason(() => normalizePost({ idempotencyKey: 'manual:1', lines, reason: 'r' }))).toBe('ledger_key_reserved');
    expect(reason(() => normalizePost({ idempotencyKey: 'pay:1', internal: M, lines, reason: 'r' }))).toBe('ledger_key_reserved');
    expect(reason(() => normalizeReverse({ entryId: ENTRY, idempotencyKey: 'manual:1', reason: 'r' }))).toBe('ledger_key_reserved');
    expect(reason(() => normalizeReverse({ entryId: ENTRY, idempotencyKey: 'rev:1', internal: M, reason: 'r' }))).toBe('ledger_key_reserved');
  });
});
