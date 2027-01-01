// Speed guard (spec §12.5): the server's `invoice_due` over 5,000 rows of whole-paise money. CPU time, not wall-clock, and a
// loose bound: it catches an order-of-magnitude regression, not a few percent. `INVOICE_BENCH=1` prints the median of 5.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { RuleDefinition } from '@wb/types';
import { evaluateRule } from './evaluate-rule.ts';

const TERMS: [string, 1 | -1][] = [
  ['paid_cash', -1], ['tip', -1], ['paid_online', -1], ['expenses', -1], ['labour', 1], ['parts', 1],
  ['received', -1], ['call_out_fee', 1], ['extra_mileage', 1], ['late_fee', 1], ['storage_fee', 1], ['old_balance', 1], ['discount', -1],
];
const INVOICE_DUE = {
  key: 'invoice_due',
  versionNo: null,
  definition: {
    kind: 'term_list',
    inputs: Object.fromEntries(TERMS.map(([k]) => [k, { type: 'currency', required: false, default: 0 }])),
    params: {},
    body: { lines: TERMS.map(([, sign], i) => ({ sign, source: { var: TERMS[i][0] } })), round: 2 },
    output: { type: { record: { total: 'currency', lines: { list: { record: { index: 'number', amount: 'currency', skipped: 'boolean' } } } } } },
    tests: [],
  } as unknown as RuleDefinition,
};

/** Deterministic whole-paise rows (a small LCG; no randomness between runs). */
function rows(n: number): Record<string, number>[] {
  let x = 12345;
  const next = () => (x = (x * 1103515245 + 12345) % 2147483648);
  return Array.from({ length: n }, () => Object.fromEntries(TERMS.map(([k]) => [k, (next() % 10_000_000) / 100])));
}

const cpuMs = (fn: () => void) => {
  const t = process.cpuUsage();
  fn();
  const d = process.cpuUsage(t);
  return (d.user + d.system) / 1000;
};
const median = (a: number[]) => [...a].sort((p, q) => p - q)[Math.floor(a.length / 2)];

describe('[rules] invoice_due over 5,000 rows (spec §12.5 speed)', () => {
  test('is correct and well inside a loose CPU budget', () => {
    const data = rows(5000);
    const run = () => {
      let sum = 0;
      for (const r of data) {
        const t = evaluateRule(INVOICE_DUE, r, { asOf: '2026-10-02' });
        assert.deepEqual(t.errors, []);
        sum += (t.value as { total: number }).total;
      }
      return sum;
    };
    run(); // warm-up
    const times: number[] = [];
    let total = 0;
    for (let i = 0; i < (process.env.INVOICE_BENCH ? 5 : 3); i++) times.push(cpuMs(() => (total = run())));
    if (process.env.INVOICE_BENCH) console.log(`invoice_due x5000 cpu ms: ${times.map((t) => t.toFixed(0)).join(' ')} median ${median(times).toFixed(0)} (sum ${total.toFixed(2)})`);
    // The spec budget is 250 ms. The guard is the best run against 8x that: CPU time still swells on a loaded or
    // instrumented (Stryker) machine, and this only has to catch an order-of-magnitude regression.
    assert.ok(Math.min(...times) < 2000, `best of ${times.length}: ${Math.min(...times).toFixed(0)} ms CPU for 5,000 rows`);
  });
});
