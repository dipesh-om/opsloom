import type { RowCheck } from '@wb/types';
import { evaluateRowChecks, type CheckEvaluation } from './row-checks';

const check = (over: Partial<RowCheck> = {}): RowCheck => ({ key: 'c1', label: 'C1', expression: true, severity: 'block', message: 'No', columns: ['scheme'], ...over });
const AT = '2026-10-02T00:00:00.000Z';
const ev = (m: Record<string, CheckEvaluation | Error>) => async (c: RowCheck): Promise<CheckEvaluation> => {
  const r = m[c.key];
  if (r instanceof Error) throw r;
  return r ?? { value: true, errors: [], reads: [] };
};

describe('[rules] evaluateRowChecks', () => {
  test('a check that returns true passes', async () => {
    const out = await evaluateRowChecks([check()], ev({}), AT);
    expect(out).toEqual({ block: [], issues: [], reads: { c1: [] } });
  });

  test('false fails: block goes to block and to the issues, warn only to the issues, both with the check message', async () => {
    const out = await evaluateRowChecks(
      [check(), check({ key: 'w', severity: 'warn', message: 'Hmm', columns: ['a'] })],
      ev({ c1: { value: false, errors: [], reads: [] }, w: { value: false, errors: [], reads: ['b'] } }),
      AT,
    );
    expect(out.block.map((b) => [b.check.key, b.message])).toEqual([['c1', 'No']]);
    expect(out.issues).toEqual([
      { kind: 'check', key: 'c1', code: 'check_failed', message: 'No', severity: 'block', columns: ['scheme'], at: AT },
      { kind: 'check', key: 'w', code: 'check_failed', message: 'Hmm', severity: 'warn', columns: ['a', 'b'], at: AT },
    ]);
  });

  test('an evaluation error, a null result and a non-boolean result fail closed', async () => {
    const out = await evaluateRowChecks(
      [check({ key: 'a' }), check({ key: 'b' }), check({ key: 'c' })],
      ev({ a: { value: null, errors: [{ code: 'missing_input' }], reads: [] }, b: { value: null, errors: [], reads: [] }, c: { value: 1, errors: [], reads: [] } }),
      AT,
    );
    expect(out.block.map((b) => b.check.key)).toEqual(['a', 'b', 'c']);
  });

  test('a runner that throws propagates: an infrastructure failure is never a pass', async () => {
    await expect(evaluateRowChecks([check()], ev({ c1: new Error('down') }), AT)).rejects.toThrow('down');
  });

  test('[rules] a skipped check is not run: no block, no issue, no failure of its runner, but its reads are still returned', async () => {
    const seen: [string, boolean][] = [];
    const evaluate = async (c: RowCheck, skipped?: boolean): Promise<CheckEvaluation> => {
      seen.push([c.key, skipped === true]);
      if (skipped) return { value: null, errors: [], reads: ['amount'] };
      if (c.key === 'boom') throw new Error('down');
      return { value: false, errors: [], reads: ['remark'] };
    };
    const out = await evaluateRowChecks([check({ key: 'prev' }), check({ key: 'other', severity: 'warn' })], evaluate, AT, new Set(['prev', 'boom']));
    expect(seen).toEqual([['prev', true], ['other', false]]);
    expect(out.block).toEqual([]);
    expect(out.issues.map((i) => i.key)).toEqual(['other']);
    expect(out.reads).toEqual({ prev: ['amount'], other: ['remark'] });
    // a skipped check whose runner would throw does not abort the write
    await expect(evaluateRowChecks([check({ key: 'boom' })], evaluate, AT, new Set(['boom']))).resolves.toMatchObject({ block: [], issues: [] });
  });
  test('[rules] with no skip set every check is evaluated as before', async () => {
    const out = await evaluateRowChecks([check()], async () => ({ value: false, errors: [], reads: [] }), AT);
    expect(out.block).toHaveLength(1);
  });
});
