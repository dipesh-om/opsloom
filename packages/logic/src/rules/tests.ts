import { Dec } from '../decimal.ts';
import type { RuleEvalError, RuleTest, RuleTestsRunDTO, RuleTrace } from '@wb/types';
import { isRecord } from '@wb/types';

// Moved from the server so `wb test` runs the same code.
/** At most this many tests of a version are run (the validator looks at the same number); the rest fail without running. */
export const MAX_RULE_TESTS_RUN = 200;

/** Runs a rule on `input` as of a date: `RuleRunner.run` bound to a version and a transaction. */
export type TestRun = (input: Record<string, unknown>, asOf: string) => Promise<RuleTrace>;


/**
 * Do two JSON values mean the same? Numbers compare as decimals (`Dec.eq`, so `0.1 + 0.2` equals `0.3`), lists in order,
 * records without regard to key order; empty (`null`, missing) equals empty. Iterative over the expected value's own
 * depth only after the schema bounded it, so recursion is safe for a draft (depth is capped at save).
 */
export function valuesEqual(a: unknown, b: unknown): boolean {
  if ((a === null || a === undefined) && (b === null || b === undefined)) return true;
  if (typeof a === 'number' && typeof b === 'number') {
    try {
      return Dec.from(a).eq(Dec.from(b));
    } catch {
      return a === b;
    }
  }
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => valuesEqual(x, b[i]));
  if (isRecord(a) && isRecord(b)) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && valuesEqual(a[k], b[k]));
  }
  return a === b;
}

const errorExpected = (expect: unknown): string | null => {
  if (!isRecord(expect)) return null;
  const keys = Object.keys(expect);
  return keys.length === 1 && keys[0] === '$error' && typeof expect.$error === 'string' ? expect.$error : null;
};

/**
 * Runs a version's tests one after the other (the code runner is a pool; no test starts before the previous ended).
 * `expect: {$error: code}` passes when the run reports that error code; any other `expect` passes when the run has no
 * errors and its value equals it. A test date defaults to `defaultAsOf`. Never throws: a runner that throws fails
 * its test with `code_error`.
 */
export async function runRuleTests(run: TestRun, tests: readonly RuleTest[], defaultAsOf: string): Promise<RuleTestsRunDTO> {
  const results: RuleTestsRunDTO['results'] = [];
  for (const [i, test] of tests.entries()) {
    if (i >= MAX_RULE_TESTS_RUN) {
      const e: RuleEvalError = { code: 'limit', message: `Only the first ${MAX_RULE_TESTS_RUN} tests are run; this one was not.` };
      results.push({ name: test.name, ok: false, value: null, errors: [e] });
      continue;
    }
    let trace: RuleTrace;
    try {
      trace = await run(test.input, test.asOf ?? defaultAsOf);
    } catch (e) {
      const err: RuleEvalError = { code: 'code_error', message: e instanceof Error ? e.message : 'The test could not be run.' };
      results.push({ name: test.name, ok: false, value: null, errors: [err] });
      continue;
    }
    const wanted = errorExpected(test.expect);
    const ok = wanted !== null ? trace.errors.some((e) => e.code === wanted) : trace.errors.length === 0 && valuesEqual(trace.value, test.expect);
    results.push({ name: test.name, ok, value: trace.value ?? null, errors: trace.errors });
  }
  const passed = results.filter((r) => r.ok).length;
  return { passed, failed: results.length - passed, results };
}
