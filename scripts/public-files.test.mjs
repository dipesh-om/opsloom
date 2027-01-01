// The files that make the public copy a repository of its own (public/**, copied to the root of the snapshot by scripts/public/export.mjs):
// the licence, the CI on GitHub-hosted runners, and the licence field of the package manifests that go into the snapshot.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

const root = path.join(import.meta.dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
// in the private repository the files live under public/; in the snapshot the export has moved them to the root
const pub = (p) => (fs.existsSync(path.join(root, 'public', p)) ? `public/${p}` : p);

describe('[platform] public repository files', () => {
  test('public/LICENSE is the Apache-2.0 text, unmodified', () => {
    const t = read(pub('LICENSE'));
    assert.match(t, /^\s*Apache License\s*\n\s*Version 2\.0, January 2004/);
    assert.match(t, /TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION/);
    assert.match(t, /END OF TERMS AND CONDITIONS/);
    // the official text ends with the appendix template, its placeholders untouched
    assert.match(t, /Copyright \[yyyy\] \[name of copyright owner\]/);
  });

  const ci = read(pub('.github/workflows/ci.yml'));
  test('ci.yml has the jobs lint, typecheck and unit', () => {
    for (const j of ['lint', 'typecheck', 'unit']) assert.match(ci, new RegExp(`^  ${j}:\\s*$`, 'm'), j);
  });
  test('ci.yml runs on GitHub-hosted runners only', () => {
    const runs = [...ci.matchAll(/^\s*runs-on:\s*(.+)$/gm)].map((m) => m[1].trim());
    assert.ok(runs.length >= 3);
    for (const r of runs) assert.equal(r, 'ubuntu-latest');
    assert.doesNotMatch(ci, /self-hosted|wb-box|wb-gate|vars\./);
  });
  test('ci.yml reads the repository and uses no secret', () => {
    assert.match(ci, /^permissions:\n {2}contents: read\n/m);
    assert.doesNotMatch(ci, /secrets\./);
    assert.doesNotMatch(ci, /pull_request_target/);
    assert.doesNotMatch(ci, /docker (run|login)/);
  });

  test('every package manifest of the snapshot says Apache-2.0', () => {
    const files = execFileSync('git', ['ls-files', 'package.json', '**/package.json'], { cwd: root, encoding: 'utf8' })
      .split('\n')
      .filter((f) => f && !f.includes('node_modules'));
    assert.ok(files.length >= 18, `found ${files.length} manifests`);
    for (const f of files) assert.equal(JSON.parse(read(f)).license, 'Apache-2.0', f);
  });

  test('the third-party notices carry the OFL text for the inlined JetBrains Mono, and every bundled font has its licence', () => {
    const t = read(pub('THIRD_PARTY_NOTICES.md'));
    assert.match(t, /JetBrains Mono Project Authors/);
    assert.match(t, /SIL OPEN FONT LICENSE Version 1\.1/);
    for (const f of fs.readdirSync(path.join(root, 'packages/ui/fonts')).filter((n) => n.endsWith('.woff2'))) {
      assert.ok(fs.existsSync(path.join(root, 'packages/ui/fonts', `OFL-${f.replace('-latin.woff2', '')}.txt`)), f);
    }
  });

  test('the public script-test runner skips only test files that exist', async () => {
    const { NEEDS_PRIVATE_FILES } = await import(path.join(root, pub('scripts/run-script-tests.mjs')));
    assert.ok(NEEDS_PRIVATE_FILES.length > 0);
    for (const f of NEEDS_PRIVATE_FILES) assert.ok(fs.existsSync(path.join(root, f)), `${f} is listed but missing: drop it from the list`);
  });
  test('ci.yml runs the package tests and the script runner, not npm test', () => {
    assert.match(ci, /run: npx turbo run test\n/);
    assert.match(ci, /run: node scripts\/run-script-tests\.mjs\n/);
    assert.doesNotMatch(ci, /run: npm test/);
  });

  test('ci.yml installs chromium before the tests that launch it', () => {
    assert.ok(ci.indexOf('npx playwright install --with-deps chromium') > 0);
    assert.ok(ci.indexOf('npx playwright install') < ci.indexOf('npx turbo run test'));
  });
  test('snapshot-check runs the exported tree like a GitHub runner: CI set, empty home and browser cache, nothing else of this machine', async () => {
    const file = path.join(root, 'scripts/public/snapshot-check.mjs');
    if (!fs.existsSync(file)) return; // the file is private-side: the snapshot does not ship it
    const { runnerEnv, parseArgs, STEPS } = await import(file);
    // its steps are the ci.yml unit job's, in the same order (ci.yml adds --with-deps, which needs root)
    const unit = ci.slice(ci.indexOf('\n  unit:'));
    const runs = [...unit.matchAll(/^\s*- run: (.+)$/gm)].map((m) => m[1].replace(' --with-deps', ''));
    assert.ok(STEPS.some((st) => st.join(' ') === 'npx playwright install chromium'), 'the chromium install must be a step');
    assert.ok(STEPS.some((st) => st.join(' ') === 'node scripts/run-script-tests.mjs'), 'the script runner must be a step');
    const pos = STEPS.map((st) => runs.indexOf(st.join(' ')));
    assert.ok(pos.every((i) => i >= 0), `steps ${JSON.stringify(STEPS)} not all in ci.yml unit job ${JSON.stringify(runs)}`);
    assert.deepEqual([...pos].sort((a, b) => a - b), pos);
    const env = runnerEnv('/tmp/h');
    assert.equal(env.CI, 'true');
    assert.equal(env.HOME, '/tmp/h');
    assert.equal(env.PLAYWRIGHT_BROWSERS_PATH, '/tmp/h/browsers');
    process.env.WB_SNAPSHOT_PROBE = 'x';
    assert.equal(runnerEnv('/tmp/h').WB_SNAPSHOT_PROBE, undefined);
    assert.throws(() => parseArgs([]), /usage/);
    assert.equal(parseArgs(['--ref', 'abc']).publicUrl, 'https://github.com/dipesh-om/opsloom');
  });

  test('SECURITY.md names no contact address and points at private vulnerability reporting', () => {
    const t = read('SECURITY.md');
    assert.doesNotMatch(t, /[\w.+-]+@[\w-]+\.[\w.]+/);
    assert.match(t, /private vulnerability reporting/i);
  });
  test('README gives the public repository URL', () => {
    assert.match(read('README.md'), /https:\/\/github\.com\/dipesh-om\/opsloom/);
  });
});
