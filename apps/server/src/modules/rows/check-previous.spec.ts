import type { RowCheck, RuleIssue } from '@wb/types';
import { checkIssuesOf, previousColumnsOf, previousReadsOf, skippedChecks } from './check-previous';

const check = (key: string, inputs: RowCheck['inputs'], over: Partial<RowCheck> = {}): RowCheck => ({ key, label: key, expression: true, inputs, severity: 'warn', message: key, columns: [], ...over });
const issue = (key: string, over: Partial<RuleIssue> = {}): RuleIssue => ({ kind: 'check', key, code: 'check_failed', message: key, severity: 'warn', columns: [], at: '2026-01-01T00:00:00.000Z', ...over });

const amountCheck = check('amount', { was: { previous: 'amount' }, amount: { column: 'amount' }, remark: { column: 'remark' } });
const plain = check('plain', { remark: { column: 'remark' } });
const both = check('both', { a: { previous: 'qty' }, b: { previous: 'price' } });

describe('[rows] previous reads of the row checks', () => {
  test('[rules] only a { previous } source counts: the columns per check, and all of them', () => {
    const r = previousReadsOf([amountCheck, plain, both]);
    expect([...r.keys()]).toEqual(['amount', 'both']);
    expect([...r.get('both')!].sort()).toEqual(['price', 'qty']);
    expect([...previousColumnsOf(r)].sort()).toEqual(['amount', 'price', 'qty']);
    expect(previousReadsOf([plain]).size).toBe(0);
  });
});

describe('[rows] which checks are skipped', () => {
  const reads = previousReadsOf([amountCheck, plain, both]);
  const on = (over: Partial<Parameters<typeof skippedChecks>[0]>) => [...skippedChecks({ reads, mode: 'update', origin: 'user', changed: new Set(), ...over })].sort();

  test('[rules] an insert evaluates every check (previous is empty)', () => {
    expect(on({ mode: 'insert' })).toEqual([]);
  });
  test('[rules] an update that changes a column read through previous evaluates that check; any other update skips it', () => {
    expect(on({ changed: new Set(['amount']) })).toEqual(['both']);
    expect(on({ changed: new Set(['qty']) })).toEqual(['amount']);
    expect(on({ changed: new Set(['remark']) })).toEqual(['amount', 'both']); // the remark is read through column, not previous
    expect(on({ changed: new Set(['amount', 'price']) })).toEqual([]);
  });
  test('[rules] a recompute evaluates no check that reads previous, whatever changed', () => {
    expect(on({ origin: 'recompute', changed: new Set(['amount', 'qty']) })).toEqual(['amount', 'both']);
  });
  test('[rules] a check that does not read previous is never skipped', () => {
    expect(on({ origin: 'recompute' })).not.toContain('plain');
  });
});

describe('[rows] the check issues of a write', () => {
  const checks = [amountCheck, plain, both];
  test('[rules] a skipped check keeps its stored issue as stored (time and columns included), in the order of the table checks', () => {
    const stored = [issue('amount', { at: '2020-01-01T00:00:00.000Z', columns: ['amount', 'remark'] }), issue('plain')];
    const fresh = [issue('plain', { at: '2030-01-01T00:00:00.000Z' })];
    const out = checkIssuesOf(checks, new Set(['amount', 'both']), stored, fresh);
    expect(out.map((i) => i.key)).toEqual(['amount', 'plain']);
    expect(out[0]).toBe(stored[0]); // byte for byte
    expect(out[1]).toBe(stored[1]); // an identical fresh issue keeps the time it was found
  });
  test('[rules] a skipped check with no stored issue adds none; an evaluated check that passes loses its stored issue', () => {
    expect(checkIssuesOf(checks, new Set(['amount']), [], [])).toEqual([]);
    expect(checkIssuesOf(checks, new Set(), [issue('amount'), issue('plain')], [])).toEqual([]);
  });
  test('[rules] the stored issue of a check that no longer exists is dropped', () => {
    expect(checkIssuesOf([plain], new Set(), [issue('gone')], [])).toEqual([]);
    expect(checkIssuesOf([amountCheck], new Set(['amount']), [issue('gone')], [])).toEqual([]);
  });
  test('[rules] a calc issue of the same key is not a check issue', () => {
    expect(checkIssuesOf([amountCheck], new Set(['amount']), [issue('amount', { kind: 'calc' })], [])).toEqual([]);
  });
});
