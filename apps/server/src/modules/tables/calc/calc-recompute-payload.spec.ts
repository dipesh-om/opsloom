import { parseCalcRecomputePayload, recomputeBaseKey, recomputePageKey, CALC_RECOMPUTE_KIND, lockedRowsNote } from './calc-recompute-payload';

const T = '0199a0b2-7c1e-7d3a-9f00-0000000000aa';
const R = '0199a0b2-7c1e-7d3a-9f00-0000000000bb';

describe('[rules] calc_recompute payload', () => {
  it('the kind is the one RuleRecomputeService enqueues', () => {
    expect(CALC_RECOMPUTE_KIND).toBe('calc_recompute');
  });

  it('accepts the publish payload (Task 30) and lowercases ids', () => {
    const p = parseCalcRecomputePayload({ tableId: T.toUpperCase(), columnKey: 'gross', fromDate: '2026-10-01', ruleKey: 'fuel', versionNo: 2 });
    expect(p).toEqual({ tableId: T, columnKey: 'gross', fromDate: '2026-10-01', ruleKey: 'fuel', versionNo: 2, calcHash: null, afterId: null });
  });

  it('accepts a retype payload: no date, no rule, a calc hash and a cursor', () => {
    const hash = 'a'.repeat(32);
    const p = parseCalcRecomputePayload({ tableId: T, columnKey: 'gross', fromDate: null, calcHash: hash, afterId: R });
    expect(p).toEqual({ tableId: T, columnKey: 'gross', fromDate: null, ruleKey: null, versionNo: null, calcHash: hash, afterId: R });
  });

  it.each([
    ['not an object', 'x'],
    ['null', null],
    ['table id', { tableId: 'nope', columnKey: 'a', fromDate: null }],
    ['column key', { tableId: T, columnKey: '', fromDate: null }],
    ['column key type', { tableId: T, columnKey: 5, fromDate: null }],
    ['date', { tableId: T, columnKey: 'a', fromDate: '2026-13-45' }],
    ['date shape', { tableId: T, columnKey: 'a', fromDate: 'yesterday' }],
    ['version', { tableId: T, columnKey: 'a', fromDate: null, versionNo: 0 }],
    ['hash', { tableId: T, columnKey: 'a', fromDate: null, calcHash: 'zz' }],
    ['cursor', { tableId: T, columnKey: 'a', fromDate: null, afterId: 'x' }],
  ])('drops a malformed payload (%s)', (_name, raw) => {
    expect(parseCalcRecomputePayload(raw)).toBeNull();
  });

  it('page keys hang off the run key and strip back to it', () => {
    const base = `calc_recompute:${T}:gross:rule:2`;
    expect(recomputePageKey(base, null)).toBe(base);
    const next = recomputePageKey(base, R);
    expect(next).toBe(`${base}:after:${R}`);
    expect(recomputeBaseKey(next)).toBe(base);
    expect(recomputeBaseKey(base)).toBe(base);
    // a page of a page is still keyed off the run
    expect(recomputePageKey(recomputeBaseKey(next), T)).toBe(`${base}:after:${T}`);
  });

  it('the note of locked rows names a count and at most 20 ids, never a value', () => {
    const ids = Array.from({ length: 30 }, (_, i) => `0199a0b2-7c1e-7d3a-9f00-${String(i).padStart(12, '0')}`);
    const note = lockedRowsNote({ tableId: T, columnKey: 'gross', ruleKey: 'fuel', versionNo: 2 }, ids);
    expect(note.count).toBe(30);
    expect(note.rowIds).toHaveLength(20);
    expect(note).toMatchObject({ tableId: T, columnKey: 'gross', ruleKey: 'fuel', versionNo: 2, reason: 'state_locked' });
  });
});
