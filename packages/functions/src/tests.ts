// Track L Task 6 (R24, R26), moved from the server so `wb test` runs the same code: runs a version's `FunctionTestCase[]` through the sandbox with fixtures standing in for
// binding values, and reports pass/fail with a diff path for the first failing test case.
import { executeFunction } from './execute.ts';
import type { FunctionTestCase, FunctionTestReport, FunctionVersion, RunFunctionResult } from '@wb/types';
import type { FunctionHost } from './protocol.ts';

type TestResult = FunctionTestReport['results'][number];

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

type ErrorCode = NonNullable<RunFunctionResult['error']>['code'];

/** `expect: {$error: code}` — the only key is `$error`, a known sandbox/type error code. */
function errorExpectation(expect: unknown): ErrorCode | undefined {
  if (isPlainObject(expect) && Object.keys(expect).length === 1 && typeof expect.$error === 'string') {
    return expect.$error as ErrorCode;
  }
  return undefined;
}

/**
 * The first dot path (`score`, `a.b.0`) at which `actual` and `expected` differ; `undefined` when they deep-equal.
 * The root of a total mismatch (e.g. different JSON kinds) is the empty path `''`.
 */
export function firstDiff(actual: unknown, expected: unknown, path = ''): string | undefined {
  if (Object.is(actual, expected)) return undefined;
  if (Array.isArray(expected) && Array.isArray(actual)) {
    const len = Math.max(actual.length, expected.length);
    for (let i = 0; i < len; i++) {
      const d = firstDiff(actual[i], expected[i], path === '' ? String(i) : `${path}.${i}`);
      if (d !== undefined) return d;
    }
    return undefined;
  }
  if (isPlainObject(expected) && isPlainObject(actual)) {
    const keys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
    for (const key of keys) {
      const d = firstDiff(actual[key], expected[key], path === '' ? key : `${path}.${key}`);
      if (d !== undefined) return d;
    }
    return undefined;
  }
  return path;
}

function evaluate(tc: FunctionTestCase, r: RunFunctionResult): TestResult {
  const expectedErrorCode = errorExpectation(tc.expect);
  if (expectedErrorCode !== undefined) {
    if (!r.ok && r.error?.code === expectedErrorCode) return { name: tc.name, ok: true, error: r.error, durationMs: r.durationMs };
    // Expected an error that didn't happen (or a different one): no value to diff against, just report what happened.
    return {
      name: tc.name,
      ok: false,
      output: r.ok ? r.output : undefined,
      error: r.ok ? undefined : r.error,
      durationMs: r.durationMs,
    };
  }
  if (!r.ok) return { name: tc.name, ok: false, error: r.error, durationMs: r.durationMs };
  const diff = firstDiff(r.output, tc.expect);
  return { name: tc.name, ok: diff === undefined, output: r.output, diff, durationMs: r.durationMs };
}

/**
 * Runs every `version.tests` case through the sandbox (`host` — a server `FunctionPool` or any other `FunctionHost`, via
 * `executeFunction`), input = `{...case.input, ...case.fixtures}` (fixtures stand in for binding values). A case
 * passes when the output deep-equals `expect`, or when `expect` is `{$error: code}` and that error occurs.
 */
export async function runTests(version: Pick<FunctionVersion, 'functionId' | 'code' | 'inputSchema' | 'outputSchema' | 'tests'>, host: FunctionHost, now: string): Promise<FunctionTestReport> {
  const results = await Promise.all(
    version.tests.map(async (tc) => {
      const input: Record<string, unknown> = { ...(isPlainObject(tc.input) ? tc.input : {}), ...(tc.fixtures ?? {}) };
      const r = await executeFunction(
        { functionKey: version.functionId, code: version.code, input, inputSchema: version.inputSchema, outputSchema: version.outputSchema, now },
        host,
      );
      return evaluate(tc, r);
    }),
  );
  return { ok: results.every((r) => r.ok), results };
}
