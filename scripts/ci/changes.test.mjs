import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { all, jobsFor } from './changes.mjs';

const run = (files) => Object.entries(jobsFor(files)).filter(([, v]) => v).map(([k]) => k);

// db-baseline keeps its own trigger filter; read it from the workflow so the test follows the file
const trigger = fs.readFileSync(path.join(import.meta.dirname, '../../.github/workflows/db-baseline.yml'), 'utf8').match(/paths:\s*\[(.*)\]/)[1].split(',').map((s) => s.trim().replace(/^'|'$/g, ''));
const glob = (g) => new RegExp('^' + g.replace(/[.+^${}()|]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*') + '$');
const dbBaselineRuns = (files) => files.some((f) => trigger.some((g) => glob(g).test(f)));

describe('[builder-ui] ci job selection', () => {
  test('a docs-only change skips every ui-quality job and db-baseline', () => {
    const f = ['docs/README.md', 'README.md', '.claude/inbox/x.md'];
    assert.deepEqual(run(f), []);
    assert.equal(dbBaselineRuns(f), false);
  });
  test('a packages/ui change runs storybook, visual and page-audit', () => {
    assert.deepEqual(run(['packages/ui/src/blocks/toolbar.tsx']), ['storybook', 'visual', 'page_audit', 'unit', 'int', 'e2e_core']);
  });
  test('a db change runs page-audit and db-baseline, not storybook or visual', () => {
    const f = ['db/migrations/0042_x.sql'];
    assert.deepEqual(run(f), ['page_audit', 'int', 'pgtap', 'e2e_core']);
    assert.equal(dbBaselineRuns(f), true);
  });
  test('a server change runs only page-audit; the stack and snapshot scripts too', () => {
    assert.deepEqual(run(['apps/server/src/main.ts']), ['page_audit', 'unit', 'int', 'e2e_core']);
    assert.deepEqual(run(['scripts/stack.mjs']), ['page_audit', 'unit', 'int', 'e2e_core']);
    assert.deepEqual(run(['scripts/lib/stack.mjs']), ['page_audit', 'unit', 'int', 'e2e_core']);
  });
  test('the generated REST reference and its generator run page-audit and e2e_core, which checks them against the server', () => {
    assert.deepEqual(run(['docs/reference/api/README.md']), ['page_audit', 'e2e_core']);
    assert.deepEqual(run(['scripts/docs/reference.mjs']), ['page_audit', 'unit', 'e2e_core']);
  });
  test('the lockfile and the workflow file run everything they feed', () => {
    assert.deepEqual(run(['package-lock.json']), ['storybook', 'visual', 'page_audit', 'unit', 'int', 'pgtap', 'e2e_core']);
    assert.deepEqual(run(['.github/workflows/ui-quality.yml']), ['storybook', 'visual', 'page_audit', 'unit', 'e2e_core']);
    assert.deepEqual(run(['.github/workflows/nightly.yml']), ['unit']); // workflows.test.mjs reads every workflow: wb#1052 skipped it and broke main
    assert.deepEqual(run(['.github/workflows/platform-tests.yml']), ['unit', 'int', 'pgtap', 'e2e_core']);
  });
  test('the shared install action runs every job that installs with it', () => {
    assert.deepEqual(run(['.github/actions/install/action.yml']), ['storybook', 'visual', 'page_audit', 'unit', 'int', 'pgtap', 'e2e_core']);
  });
  test('the install script runs every job that installs with it', () => {
    assert.deepEqual(run(['scripts/ci/install-deps.sh']), ['storybook', 'visual', 'page_audit', 'unit', 'int', 'pgtap', 'e2e_core']);
  });
  test('a db/ change runs pgtap, int and e2e_core', () => {
    const jobs = run(['db/tests/rls.test.sql']);
    for (const j of ['pgtap', 'int', 'e2e_core']) assert.ok(jobs.includes(j), j);
  });
  test('a docs-only change runs none of the platform jobs', () => {
    assert.deepEqual(run(['docs/testing/README.md', 'README.md']).filter((j) => ['unit', 'int', 'pgtap', 'e2e_core'].includes(j)), []);
  });
  test('an e2e spec change runs e2e_core only', () => {
    assert.deepEqual(run(['scripts/e2e/tests/ops-ui/grid-read.e2e.ts']), ['unit', 'e2e_core']);
  });
  test('an unreadable diff fails closed: every job runs', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'changes-'));
    const out = path.join(dir, 'out');
    execFileSync('node', [path.join(import.meta.dirname, 'changes.mjs'), 'nosuchsha', 'nosuchsha'], { cwd: dir, env: { ...process.env, GITHUB_OUTPUT: out }, stdio: 'pipe' });
    assert.equal(fs.readFileSync(out, 'utf8').trim(), Object.keys(all()).map((j) => `${j}=true`).join('\n'));
  });
  test('--all (a run that is not a pull request) runs every job with no diff and no error', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'changes-'));
    const out = path.join(dir, 'out');
    const r = spawnSync('node', [path.join(import.meta.dirname, 'changes.mjs'), '--all'], { cwd: dir, env: { ...process.env, GITHUB_OUTPUT: out }, encoding: 'utf8' });
    assert.equal(r.status, 0);
    assert.equal(r.stderr, '');
    assert.equal(fs.readFileSync(out, 'utf8').trim(), Object.keys(all()).map((j) => `${j}=true`).join('\n'));
  });
});
