import type { LedgerEntryDTO } from '@wb/types';
import { collapseHidden } from './ledger-read.service';

const entry = (lines: LedgerEntryDTO['lines']): LedgerEntryDTO => ({
  id: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
  seq: '1',
  kind: 'posting',
  idempotencyKey: 'k',
  reverses: null,
  transferGroup: null,
  reason: null,
  source: {},
  postedBy: null,
  approvedBy: null,
  historical: false,
  effectiveAt: '2026-10-30T00:00:00.000000Z',
  createdAt: '2026-10-30T00:00:00.000000Z',
  lines,
});
const l = (account: string, amountMinor: string, currency = 'INR', bucket = 'payable') => ({ account, bucket, amountMinor, currency });
const sums = (e: LedgerEntryDTO) => {
  const by = new Map<string, bigint>();
  for (const x of e.lines) by.set(x.currency, (by.get(x.currency) ?? 0n) + BigInt(x.amountMinor));
  return Object.fromEntries(by);
};

describe('[integrations] collapseHidden (PAY-GAP-8a)', () => {
  test('entry touching a hidden account shows one Other accounts line per currency and sums to zero', () => {
    const e = entry([l('@external', '-1000'), l('a', '600'), l('b', '400'), l('@external', '-5', 'USD', 'usd'), l('b', '5', 'USD', 'usd')]);
    const out = collapseHidden(e, new Set(['a']));
    expect(out.lines).toEqual([
      { account: 'a', bucket: 'payable', amountMinor: '600', currency: 'INR' },
      { account: null, bucket: null, label: 'Other accounts', amountMinor: '-600', currency: 'INR' },
      { account: null, bucket: null, label: 'Other accounts', amountMinor: '0', currency: 'USD' },
    ]);
    expect(sums(out)).toEqual({ INR: 0n, USD: 0n });
    expect(JSON.stringify(out)).not.toMatch(/@external|"b"/);
  });

  test('an entry whose lines are all visible is returned unchanged, and the input is not modified', () => {
    const e = entry([l('a', '-5'), l('b', '5')]);
    const before = structuredClone(e);
    expect(collapseHidden(e, new Set(['a', 'b'])).lines).toEqual(before.lines);
    collapseHidden(e, new Set(['a']));
    expect(e).toEqual(before);
  });

  test('amounts beyond 2^53 are summed exactly', () => {
    const big = '9007199254740993';
    const out = collapseHidden(entry([l('a', `-${big}`), l('x', big)]), new Set(['a']));
    expect(out.lines[1]).toMatchObject({ account: null, amountMinor: big });
  });

  describe('free-text fields (PAY-GAP-8c)', () => {
    const text = { ...entry([]), idempotencyKey: 'k1', reason: 'refund for X', source: { who: 'X' } };
    const withLines = (lines: LedgerEntryDTO['lines']): LedgerEntryDTO => ({ ...text, lines });

    test('owned reader sees no reason/source/idempotencyKey on an entry touching a hidden account', () => {
      const out = collapseHidden(withLines([l('a', '-5'), l('x', '5')]), new Set(['a']), new Set(['@sys']));
      for (const f of ['reason', 'source', 'idempotencyKey']) expect(out).not.toHaveProperty(f);
      expect(JSON.stringify(out)).not.toMatch(/refund|k1/);
      expect(out.id).toBe(text.id);
    });

    test('owned reader keeps them on an entry with only visible and system accounts', () => {
      const out = collapseHidden(withLines([l('a', '-5'), l('@sys', '5')]), new Set(['a']), new Set(['@sys']));
      expect(out).toMatchObject({ idempotencyKey: 'k1', reason: 'refund for X', source: { who: 'X' } });
      expect(collapseHidden(withLines([l('a', '-5'), l('b', '5')]), new Set(['a', 'b'])).reason).toBe('refund for X');
    });

    test('an entry with no visible line at all and a hidden account also loses them', () => {
      const out = collapseHidden(withLines([l('x', '-5'), l('y', '5')]), new Set(), new Set());
      expect(out).not.toHaveProperty('reason');
    });

    test('the input is not changed', () => {
      const e = withLines([l('a', '-5'), l('x', '5')]);
      const before = structuredClone(e);
      collapseHidden(e, new Set(['a']));
      expect(e).toEqual(before);
    });
  });
});
