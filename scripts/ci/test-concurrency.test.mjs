import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

// The unit job shares a runner with ~12 other jobs (13 jobs on 32 cores): default concurrency (turbo 10 tasks x cores-1 workers) made every job fight for
// every core, and the pool/tests-runner specs timed out on slowness. A FIXED number per job smooths it. These are ceilings: a revert is red.
const root = path.join(import.meta.dirname, '../..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8').replace(/^\s*(\/\/|#).*$/gm, '');

describe('[platform] the unit job has a fixed concurrency', () => {
  test('jest (server unit suite) caps its workers', () => {
    const m = /^\s*maxWorkers: (\d+)/m.exec(read('apps/server/jest.config.ts'));
    assert.ok(m, 'maxWorkers not set');
    assert.ok(Number(m[1]) >= 1 && Number(m[1]) <= 4);
  });

  test('the unit job step sets TURBO_CONCURRENCY (<= 4) on `npm test`', () => {
    const y = read('.github/workflows/platform-tests.yml');
    const step = /- run: npm test\n([^\n]*)\n/.exec(y);
    assert.ok(step, '`npm test` step with env not found');
    const m = /TURBO_CONCURRENCY: '(\d+)'/.exec(step[1]);
    assert.ok(m, 'TURBO_CONCURRENCY not set on the unit step');
    assert.ok(Number(m[1]) >= 1 && Number(m[1]) <= 4);
  });
});
