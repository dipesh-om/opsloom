import { readyToSign, signerIsStarter } from './rule-compare.service';

const diff = (rowId: string, note: string | null) => ({ rowId, stored: 1, computed: 2, difference: 1, suggestedCause: null, note });

describe('[rules] readyToSign', () => {
  const counts = (different: number, errors = 0) => ({ rows: 10, equal: 10 - different - errors, different, errors });
  test('no differences can be signed off', () => expect(readyToSign({ counts: counts(0), differences: [] })).toBe(true));
  test('every difference needs a note', () => {
    expect(readyToSign({ counts: counts(2), differences: [diff('a', 'rounding on the old system'), diff('b', null)] })).toBe(false);
    expect(readyToSign({ counts: counts(2), differences: [diff('a', 'x'), diff('b', '   ')] })).toBe(false);
    expect(readyToSign({ counts: counts(2), differences: [diff('a', 'x'), diff('b', 'y')] })).toBe(true);
  });
  test('errors are differences too, and an overflowing report (not all listed) cannot be signed', () => {
    expect(readyToSign({ counts: counts(1, 1), differences: [diff('a', 'x')] })).toBe(false);
    expect(readyToSign({ counts: counts(1, 1), differences: [diff('a', 'x'), diff('b', 'y')] })).toBe(true);
  });
});

describe('[rules] signerIsStarter (compare four-eyes)', () => {
  test('the starter is the signer', () => expect(signerIsStarter('a', 'a')).toBe(true));
  test('another signer is not', () => expect(signerIsStarter('a', 'b')).toBe(false));
  test('a report from before created_by (null) has no starter to match', () => {
    expect(signerIsStarter(null, 'a')).toBe(false);
    expect(signerIsStarter(null, null)).toBe(false);
    expect(signerIsStarter('a', null)).toBe(false);
  });
});
