// The perf report sits under docs/operations/perf; the testing README links the
// catalog and the report. Paths are relative to the repo root (npm run test:scripts).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

describe('[testing] perf report and testing README', () => {
  test('the perf report lives under docs/operations/perf', () => {
    assert.ok(existsSync('docs/operations/perf/explain-1m.md'));
  });
  test('docs/testing/README.md links catalog/index.html and ../operations/perf/explain-1m.md', () => {
    const md = readFileSync('docs/testing/README.md', 'utf8');
    for (const l of ['catalog/index.html', '../operations/perf/explain-1m.md']) assert.ok(md.includes(l), l);
  });
});
