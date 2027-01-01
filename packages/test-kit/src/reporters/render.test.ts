import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { TestCase, TestResult } from '@playwright/test/reporter';
import { KitAssertionError } from '../redact.ts';
import { renderJunit, renderSummary, toCaseResult, type CaseResult } from './render.ts';

const VALUE = 'Asha Testcase 9000';
const fakeTest = (outcome: 'expected' | 'unexpected' | 'flaky' | 'skipped'): TestCase =>
  ({ outcome: () => outcome, location: { file: `${process.cwd()}/t/a.e2e.ts` }, titlePath: () => ['', 'proj', 'a.e2e.ts', 'suite', 'case'], retries: 0 }) as unknown as TestCase;

function failing(): TestResult {
  const err = new KitAssertionError('field_mismatch', { column: 'customer_name' }, new Error(`expected ${VALUE}`));
  return {
    status: 'failed',
    duration: 12,
    retry: 0,
    error: { message: err.message, stack: `${err.stack}\nCaused by: ${VALUE}`, cause: { message: VALUE }, snippet: VALUE },
    errors: [{ message: VALUE }],
    stdout: [VALUE],
    stderr: [VALUE],
    attachments: [{ name: 'x', contentType: 'text/plain', body: Buffer.from(VALUE) }],
  } as unknown as TestResult;
}

describe('[testing] test-kit reporters', () => {
  test('junit and summary never contain a field value, nor an error cause', () => {
    const c = toCaseResult(fakeTest('unexpected'), failing());
    assert.equal(c.code, 'field_mismatch');
    const junit = renderJunit([c], 'suite');
    const s = renderSummary([c]);
    for (const out of [junit, s.md, JSON.stringify(s.json), JSON.stringify(c)]) assert.ok(!out.includes(VALUE) && !out.includes('Asha'));
    assert.match(junit, /<failure message="field_mismatch"\/>/);
    assert.ok(!/system-out|attachment/.test(junit));
  });

  test('an unknown error becomes code "error" without its text', () => {
    const r = { ...failing(), error: { message: `boom ${VALUE}` } } as unknown as TestResult;
    const c = toCaseResult(fakeTest('unexpected'), r);
    assert.equal(c.code, 'error');
    assert.ok(!renderJunit([c], 's').includes(VALUE));
  });

  test('renderSummary counts by status and by file', () => {
    const mk = (file: string, status: CaseResult['status'], t: string): CaseResult => ({ file, title: [t], status, durationMs: 1, code: status === 'failed' ? 'not_masked' : null });
    const { json } = renderSummary([mk('a', 'passed', '1'), mk('a', 'failed', '2'), mk('b', 'flaky', '3'), mk('b', 'skipped', '4')]);
    assert.deepEqual({ ...json, failedTitles: undefined }, {
      total: 4, passed: 1, failed: 1, skipped: 1, flaky: 1, byFile: { a: { passed: 1, failed: 1 }, b: { passed: 1, failed: 0 } }, failedTitles: undefined,
    });
    assert.deepEqual(json.failedTitles, ['2 [not_masked]']);
  });
});
