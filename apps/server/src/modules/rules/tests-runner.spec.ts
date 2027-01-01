import type { RuleTrace } from '@wb/types';
import { MAX_RULE_TESTS_RUN, runRuleTests, valuesEqual } from './tests-runner';

const trace = (value: unknown, errors: { code: string; message?: string }[] = []): RuleTrace =>
  ({ rule: { key: null, versionNo: null, kind: 'expression' }, asOf: '2026-01-01', input: {}, value, errors: errors.map((e) => ({ message: 'm', ...e })), nodes: [], calls: [] }) as unknown as RuleTrace;

const run = (results: Record<string, RuleTrace>) => async (input: Record<string, unknown>) => results[String(input.n)];

describe('[rules] valuesEqual', () => {
  test('numbers compare as decimals, not with ===', () => {
    expect(valuesEqual(0.3, 0.30)).toBe(true);
    expect(valuesEqual(12345678.123456789, 12345678.123456788)).toBe(false); // decimals are exact, not rounded to a double's noise
    expect(valuesEqual(1000, 1000.0)).toBe(true);
    expect(valuesEqual(1000, 1000.01)).toBe(false);
    expect(valuesEqual('1000', 1000)).toBe(false);
  });
  test('lists and records compare deeply, key order does not matter', () => {
    expect(valuesEqual({ a: [1, { b: 2.5 }], c: null }, { c: null, a: [1, { b: 2.50 }] })).toBe(true);
    expect(valuesEqual({ a: 1 }, { a: 1, b: 1 })).toBe(false);
    expect(valuesEqual([1, 2], [2, 1])).toBe(false);
    expect(valuesEqual(null, undefined)).toBe(true);
  });
});

describe('[rules] runRuleTests', () => {
  test('a failing test is reported with its value; a passing one is counted', async () => {
    const r = await runRuleTests(
      run({ 1: trace(1000), 2: trace(900) }),
      [
        { name: 'ok', input: { n: 1 }, expect: 1000 },
        { name: 'bad', input: { n: 2 }, expect: 1000 },
      ],
      '2026-10-02',
    );
    expect(r).toMatchObject({ passed: 1, failed: 1 });
    expect(r.results).toEqual([
      { name: 'ok', ok: true, value: 1000, errors: [] },
      { name: 'bad', ok: false, value: 900, errors: [] },
    ]);
  });
  test('{$error: code} passes on that code only', async () => {
    const r = await runRuleTests(
      run({ 1: trace(null, [{ code: 'division_by_zero' }]), 2: trace(null, [{ code: 'type_mismatch' }]), 3: trace(5) }),
      [
        { name: 'dz', input: { n: 1 }, expect: { $error: 'division_by_zero' } },
        { name: 'wrong code', input: { n: 2 }, expect: { $error: 'division_by_zero' } },
        { name: 'no error', input: { n: 3 }, expect: { $error: 'division_by_zero' } },
      ],
      '2026-10-02',
    );
    expect(r.results.map((x) => x.ok)).toEqual([true, false, false]);
    expect(r.results[1].errors[0].code).toBe('type_mismatch');
  });
  test('an error where a value is expected fails; a null expectation matches null', async () => {
    const r = await runRuleTests(run({ 1: trace(null, [{ code: 'no_match' }]), 2: trace(null) }), [
      { name: 'err', input: { n: 1 }, expect: null },
      { name: 'null', input: { n: 2 }, expect: null },
    ], '2026-10-02');
    expect(r.results.map((x) => x.ok)).toEqual([false, true]);
  });
  test('the test date wins, else the default date', async () => {
    const seen: string[] = [];
    await runRuleTests(async (_i, asOf) => (seen.push(asOf), trace(1)), [{ name: 'a', input: {}, expect: 1 }, { name: 'b', input: {}, asOf: '2026-03-03', expect: 1 }], '2026-10-02');
    expect(seen).toEqual(['2026-10-02', '2026-03-03']);
  });
  test('a runner that throws fails that test only, with a code_error', async () => {
    const r = await runRuleTests(async (i) => { if (i.n === 1) throw new Error('boom'); return trace(1); }, [
      { name: 'x', input: { n: 1 }, expect: 1 },
      { name: 'y', input: { n: 2 }, expect: 1 },
    ], '2026-10-02');
    expect(r.results.map((x) => x.ok)).toEqual([false, true]);
    expect(r.results[0].errors[0]).toMatchObject({ code: 'code_error', message: 'boom' });
  });
  test('only the first tests are run; the rest fail with a limit error and are not run', async () => {
    let calls = 0;
    const tests = Array.from({ length: MAX_RULE_TESTS_RUN + 5 }, (_, i) => ({ name: `t${i}`, input: {}, expect: 1 }));
    const r = await runRuleTests(async () => (calls++, trace(1)), tests, '2026-10-02');
    expect(calls).toBe(MAX_RULE_TESTS_RUN);
    expect(r).toMatchObject({ passed: MAX_RULE_TESTS_RUN, failed: 5 });
    expect(r.results[MAX_RULE_TESTS_RUN].errors[0].code).toBe('limit');
  });
});
