import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createWorkerHost, inProcessHost } from '@wb/functions';
import type { FunctionHost } from '@wb/functions';
import { createNodeFunctionHost } from '@wb/functions/node';
import { LOGIC_OPERATORS_V2 } from '../eval/evaluate.ts';
import { expected, runParityCase, type ParityCase } from './run-case.ts';
import CASES_JSON from './cases.json' with { type: 'json' };

const CASES = CASES_JSON as unknown as ParityCase[];
const kindOf = (c: ParityCase) => (c.rule?.definition as { kind?: string } | undefined)?.kind;

// Test-only: a case that expects an answer runs with a generous cpu limit (and worker hard timeout) so a loaded box cannot turn a
// slow success into code_timeout; the case that expects code_timeout keeps the production limits.
const ROOMY_CPU_MS = 10_000;
// A worker announces ready once its WASM is loaded; at CI load 50-90 that took over the 15 s default and a case that only waited for the
// worker failed as function_error. The wait for ready is long here; each case's own limits start when the worker is ready.
const BOOT_MS = 180_000;
const expectsTimeout = (c: ParityCase) => JSON.stringify(expected(c)).includes('code_timeout');
const withRoomy = (host: { run: FunctionHost['run'] }): FunctionHost['run'] => (req) => host.run({ ...req, limits: { ...req.limits, cpuMs: ROOMY_CPU_MS } });

describe('[rules] parity cases (node)', () => {
  test('at least 200 cases; every operator and kind covered', () => {
    assert.ok(CASES.length >= 200, `${CASES.length} cases`);
    assert.equal(new Set(CASES.map((c) => c.name)).size, CASES.length, 'names are unique');
    for (const op of LOGIC_OPERATORS_V2) {
      const n = CASES.filter((c) => JSON.stringify(c.expr ?? c.rule).includes(`"${op}"`)).length;
      assert.ok(n >= 3, `${op}: ${n} cases`);
    }
    for (const k of ['expression', 'decision_table', 'term_list', 'code']) {
      assert.ok(CASES.filter((c) => kindOf(c) === k).length >= 10, k);
    }
    assert.ok(CASES.some((c) => c.mode === 'legacy') && CASES.some((c) => c.mode === 'strict'));
  });
  test('every case gives its expected answer in Node (code rules in-process)', async () => {
    const strict = inProcessHost();
    const roomy = withRoomy(strict);
    for (const c of CASES) assert.deepEqual(await runParityCase(c, { runner: expectsTimeout(c) ? strict.run : roomy }), expected(c), c.name);
  });
  test('code rules give the same answers through the worker_threads host', async () => {
    const strict = createNodeFunctionHost({ bootTimeoutMs: BOOT_MS });
    const generous = createNodeFunctionHost({ hardTimeoutMs: ROOMY_CPU_MS * 2, bootTimeoutMs: BOOT_MS });
    const roomy = withRoomy(generous);
    try {
      for (const c of CASES.filter((c) => kindOf(c) === 'code')) assert.deepEqual(await runParityCase(c, { runner: expectsTimeout(c) ? strict.run : roomy }), expected(c), c.name);
    } finally {
      await strict.close();
      await generous.close();
    }
  });
  test('the case file is plain JSON a browser can import (no -0, no undefined)', () => {
    assert.deepEqual(JSON.parse(JSON.stringify(CASES)), CASES);
  });
});
