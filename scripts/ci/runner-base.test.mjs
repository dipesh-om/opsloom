import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, test } from 'node:test';

const script = path.join(import.meta.dirname, 'runner-base.sh');
const run = (name, env = {}) => spawnSync('bash', [script], { encoding: 'utf8', env: { PATH: process.env.PATH, RUNNER_NAME: name, ...env } });

describe('[platform] runner port base is computed from the runner name', () => {
  test('wb-box is 580 and wb-box-N is 579+N, the same as the old fixed list for 2..26', () => {
    assert.equal(run('wb-box').stdout.trim(), '580');
    for (let n = 2; n <= 26; n++) assert.equal(run(`wb-box-${n}`).stdout.trim(), String(579 + n), `wb-box-${n}`);
    assert.equal(run('wb-box-17').stdout.trim(), '596');
    assert.equal(run('wb-box-26').stdout.trim(), '605');
  });

  test('names up to wb-box-71 (650) work; beyond that, and wb-box-1, fail loudly', () => {
    assert.equal(run('wb-box-71').stdout.trim(), '650');
    for (const n of ['wb-box-72', 'wb-box-100', 'wb-box-1', 'wb-box-0', 'wb-box-', 'wb-box-x', 'wb-box-2x', 'foo', 'xwb-box-3', 'wb-box-3-extra', '']) {
      const r = run(n);
      assert.equal(r.status, 1, `"${n}" fails`);
      assert.equal(r.stdout, '', n);
      assert.match(r.stderr, /::error::no reserved port base for runner/, n);
    }
  });

  test('a GitHub-hosted runner gets 571; a self-hosted unknown name still fails', () => {
    assert.equal(run('GitHub Actions 7', { RUNNER_ENVIRONMENT: 'github-hosted' }).stdout.trim(), '571');
    assert.equal(run('foo', { RUNNER_ENVIRONMENT: 'self-hosted' }).status, 1);
  });
});
