import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';

// The test catalog (docs/testing/catalog/*) and the coverage map (docs/testing/coverage.md) are GENERATED from the tests.
// They are not committed: a committed copy conflicted on every merge to main. They are built where they are read.
const root = path.join(import.meta.dirname, '../..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const git = (...a) => spawnSync('git', a, { cwd: root, encoding: 'utf8' }).stdout;
const GENERATED = ['docs/testing/catalog/', 'docs/testing/coverage.md'];
const HAND_WRITTEN = ['docs/testing/README.md', 'docs/testing/platform-test-layers.md', 'docs/testing/workspace-tests.md'];

describe('[testing] generated test catalog is not committed', () => {
  test('.gitignore names the generated catalog and coverage map', () => {
    const ignore = read('.gitignore').split('\n');
    for (const g of GENERATED) assert.ok(ignore.includes('/' + g), g);
  });

  test('no generated file is tracked, and the hand-written testing docs still are', () => {
    const tracked = git('ls-files', 'docs/testing').split('\n').filter(Boolean);
    for (const t of tracked) for (const g of GENERATED) assert.ok(!(t === g || t.startsWith(g)), `${t} is generated: do not commit it`);
    for (const h of HAND_WRITTEN) assert.ok(tracked.includes(h), h);
  });

  test('npm run catalog:build builds both generated outputs without test results; catalog:check stays', () => {
    const pkg = JSON.parse(read('package.json')).scripts;
    assert.equal(pkg['catalog:build'], 'node scripts/test-catalog.mjs --no-results && node scripts/coverage-map.mjs');
    assert.equal(pkg['catalog:check'], 'node scripts/test-catalog.mjs --check');
  });

  test('the docs site builds the catalog first (predev and prebuild), so a fresh clone builds', () => {
    const s = JSON.parse(read('apps/docs/package.json')).scripts;
    for (const k of ['predev', 'prebuild']) assert.ok(s[k].startsWith('node ../../scripts/test-catalog.mjs --no-results && node ../../scripts/coverage-map.mjs && '), k);
  });

  test('every docs.yml job that checks docs builds the catalog before the check, and --check for untagged tests stays', () => {
    const src = read('.github/workflows/docs.yml');
    for (const job of ['docs', 'docs-weekly']) {
      const body = src.split(new RegExp(`^  ${job}:\\n`, 'm'))[1].split(/^  [a-z-]+:\n/m)[0];
      const build = body.indexOf('npm run catalog:build');
      assert.ok(build > 0, `${job}: builds the catalog`);
      assert.ok(build < body.indexOf('scripts/docs/check.mjs'), `${job}: before check.mjs`);
      assert.ok(body.includes('node scripts/test-catalog.mjs --check'), `${job}: untagged tests still fail`);
    }
    assert.ok(!/coverage-map\.mjs --check/.test(src), 'no stale-copy check: nothing is committed to be stale');
  });

  test('a fresh clone (git archive of HEAD) builds every generated file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-fresh-'));
    try {
      const tar = spawnSync('sh', ['-c', `git archive HEAD | tar -x -C ${dir}`], { cwd: root });
      assert.equal(tar.status, 0);
      fs.symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules')); // CI has run npm ci by then
      for (const g of GENERATED) assert.ok(!fs.existsSync(path.join(dir, g)), `${g} is not in a fresh clone`);
      const b = spawnSync('sh', ['-c', 'node scripts/test-catalog.mjs --no-results && node scripts/coverage-map.mjs'], { cwd: dir, encoding: 'utf8' });
      assert.equal(b.status, 0, b.stderr);
      for (const f of ['index.html', 'testing.md', 'builder-ui.md', 'access.md']) assert.ok(fs.existsSync(path.join(dir, 'docs/testing/catalog', f)), f);
      assert.ok(fs.existsSync(path.join(dir, 'docs/testing/coverage.md')));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Any command that reads the docs reads docs/testing/catalog (links, code-refs): it must build the catalog first, or it fails on a clean checkout.
  const CHECKER = /docs-check\.ts|docs[/]check\.mjs/;
  const BUILDS = /catalog:build|test-catalog\.mjs --no-results/;
  const callers = () => {
    const out = [];
    const tracked = git('ls-files', '-z', '--', '*package.json', '.github/workflows/*.yml', '*.sh').split('\0').filter(Boolean);
    for (const f of tracked) {
      const src = read(f);
      if (f.endsWith('package.json')) {
        for (const [name, cmd] of Object.entries(JSON.parse(src).scripts ?? {})) if (CHECKER.test(cmd)) out.push({ where: `${f} script ${name}`, before: cmd.slice(0, cmd.search(CHECKER)) });
      } else {
        const lines = src.split('\n');
        lines.forEach((l, n) => { if (CHECKER.test(l) && !l.trim().startsWith('#')) out.push({ where: `${f}:${n + 1}`, before: lines.slice(0, n).join('\n') + '\n' + l.slice(0, l.search(CHECKER)) }); });
      }
    }
    return out;
  };

  test('every package.json script, workflow step and shell script that runs a docs checker builds the catalog first', () => {
    const found = callers();
    assert.ok(found.length >= 6, `callers found: ${found.map((c) => c.where)}`); // docs:check, docs:check:api, check:terms, docs.yml x4
    for (const c of found) assert.match(c.before, BUILDS, `${c.where} reads the docs but does not run catalog:build before it`);
  });

  test('the e2e and page-audit docs step (scripts/ui-audit/ci.sh) goes through a package script that builds the catalog', () => {
    assert.match(read('scripts/ui-audit/ci.sh'), /npm run docs:check:api/);
    assert.match(JSON.parse(read('package.json')).scripts['docs:check:api'], /^npm run catalog:build && /);
  });
});
