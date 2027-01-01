import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path, { join } from 'node:path';
import { run } from '../../test-catalog.mjs';
import { FEATURE_TAGS } from './tags.mjs';

/** Result-file mtimes are the only timestamps in the output; fixed so the output is reproducible. */
const MTIME = new Date('2026-09-28T05:42:12.000Z');

const TAGGED = {
  'apps/server/src/rows.service.spec.ts': [
    "describe('[rows] RowsService', () => {",
    "  test('inserts a row', () => {});",
    "  test('rejects a stale version', () => {});",
    '});',
  ].join('\n'),
  'packages/core/src/urls.test.ts': [
    "describe('[platform] urls', () => {",
    "  test('joins paths', () => {});",
    '});',
  ].join('\n'),
  'db/tests/rows_rls.test.sql': [
    '-- @feature rows',
    '-- @description rows are workspace-scoped',
    'begin;',
    'select plan(1);',
    "select pass('member reads rows');",
    'select * from finish();',
    'rollback;',
  ].join('\n'),
};

const SERVER_UNIT_XML = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="jest tests" tests="2" failures="1">
  <testsuite name="src/rows.service.spec.ts" tests="2" failures="1">
    <testcase classname="[rows] RowsService" name="inserts a row" time="0.012" file="src/rows.service.spec.ts"></testcase>
    <testcase classname="[rows] RowsService" name="rejects a stale version" time="0.020" file="src/rows.service.spec.ts">
      <failure>Error: expected 409</failure>
    </testcase>
    <testcase classname="[rows] RowsService" name="a test that was deleted" time="0.001" file="src/rows.service.spec.ts"></testcase>
  </testsuite>
</testsuites>
`;

const PGTAP_TAP = ['# file: rows_rls.test.sql', '# feature: rows', '1..1', 'ok 1 - member reads rows', ''].join('\n');

const TAGGED_WITH_RESULTS = {
  ...TAGGED,
  '.test-results/server-unit.xml': SERVER_UNIT_XML,
  '.test-results/pgtap.tap': PGTAP_TAP,
};

/** @type {string[]} */
const dirs = [];
/** @type {string[]} */
let logs = [];

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  logs = [];
});

/**
 * A minimal repo in os.tmpdir(): `files` maps repo-relative paths to contents. Files under `.test-results/` get
 * the fixed MTIME.
 * @param {Record<string, string>} files
 */
function tmpRepo(files) {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'wb-catalog-'));
  dirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
    if (rel.startsWith('.test-results/')) fs.utimesSync(abs, MTIME, MTIME);
  }
  return dir;
}

/** @param {string} dir */
const io = (dir) => ({
  root: dir,
  out: join(dir, 'docs/testing/catalog'),
  log: (/** @type {string} */ s) => logs.push(s),
});

/** Every file under `<dir>/docs/testing/catalog` (and nothing else) with its bytes. @param {string} dir */
function snapshot(dir) {
  const out = join(dir, 'docs/testing/catalog');
  return Object.fromEntries(
    readdirSync(out)
      .sort()
      .map((f) => [f, readFileSync(join(out, f)).toString('base64')]),
  );
}

/** The Status column of every per-file test table in a feature page. @param {string} md */
function testStatuses(md) {
  const out = [];
  let inTable = false;
  for (const line of md.split('\n')) {
    if (line === '| Test | Status | Duration |') inTable = true;
    else if (!line.startsWith('|')) inTable = false;
    else if (inTable && !line.startsWith('| ---')) out.push(line.split(' | ')[1]);
  }
  return out;
}

describe('[testing] test-catalog CLI', () => {
  test('exits 1 and writes nothing when a test is untagged', async () => {
    const dir = tmpRepo({
      ...TAGGED,
      'apps/server/src/x.spec.ts': "test('no tag', () => {})",
    });
    assert.equal(await run([], io(dir)), 1);
    assert.equal(existsSync(join(dir, 'docs/testing/catalog/index.html')), false);
    assert.equal(existsSync(join(dir, 'docs/testing/catalog')), false);
    assert.match(logs.join('\n'), /apps\/server\/src\/x\.spec\.ts:1\s+untagged\s+no tag/);
    assert.match(logs.join('\n'), /^1 untagged test\(s\)$/m);
  });

  test('--check exits 1 on an unknown tag and writes nothing', async () => {
    const dir = tmpRepo({
      ...TAGGED,
      'apps/server/src/y.spec.ts': "describe('[row] typo', () => { test('t', () => {}); });",
    });
    assert.equal(await run(['--check'], io(dir)), 1);
    assert.equal(existsSync(join(dir, 'docs/testing/catalog')), false);
    assert.match(logs.join('\n'), /apps\/server\/src\/y\.spec\.ts:1\s+unknown_tag\s+/);
  });

  test('--check exits 0 on a tagged repo and writes nothing', async () => {
    const dir = tmpRepo(TAGGED_WITH_RESULTS);
    assert.equal(await run(['--check'], io(dir)), 0);
    assert.equal(existsSync(join(dir, 'docs/testing/catalog')), false);
    // 4 tests: 2 server-unit, 1 package-unit, 1 pgTAP assertion (from the TAP); only urls.test.ts has no result.
    assert.deepEqual(logs, ['0 untagged tests · 4 tests in 3 files · 1 not run']);
  });

  test('--check --no-results counts every test as not run', async () => {
    const dir = tmpRepo(TAGGED_WITH_RESULTS);
    assert.equal(await run(['--check', '--no-results'], io(dir)), 0);
    // Without the TAP a pgTAP file is one not-run entry (its assertions only exist in the TAP output).
    assert.deepEqual(logs, ['0 untagged tests · 4 tests in 3 files · 4 not run']);
  });

  test('writes one markdown per feature tag plus index.html', async () => {
    const dir = tmpRepo(TAGGED);
    assert.equal(await run([], io(dir)), 0);
    assert.deepEqual(
      readdirSync(join(dir, 'docs/testing/catalog')).sort(),
      [...FEATURE_TAGS.map((t) => `${t}.md`), 'index.html'].sort(),
    );
  });

  test('merges results, prints totals, not run and orphans', async () => {
    const dir = tmpRepo(TAGGED_WITH_RESULTS);
    assert.equal(await run([], io(dir)), 0);
    const rows = readFileSync(join(dir, 'docs/testing/catalog/rows.md'), 'utf8');
    assert.match(rows, /RowsService › inserts a row \| passed/);
    assert.match(rows, /RowsService › rejects a stale version \| FAILED/);
    assert.match(rows, /member reads rows \| passed/);
    assert.match(rows, /last run 2026-09-28T05:42:12\.000Z/);
    const text = logs.join('\n');
    assert.match(text, /4 tests · 2 passed · 1 failed · 0 skipped · 1 not run/);
    assert.match(text, /1 orphaned result/);
    assert.match(text, /server-unit\.xml.*a test that was deleted/);
  });

  test('regeneration with the same inputs is byte-identical', async () => {
    const dir = tmpRepo(TAGGED_WITH_RESULTS);
    assert.equal(await run([], io(dir)), 0);
    const a = snapshot(dir);
    assert.equal(await run([], io(dir)), 0);
    assert.deepEqual(snapshot(dir), a);
    // A second repo with the same inputs produces the same bytes too (nothing depends on the path or the clock).
    const other = tmpRepo(TAGGED_WITH_RESULTS);
    assert.equal(await run([], io(other)), 0);
    assert.deepEqual(snapshot(other), a);
  });

  test('--no-results marks every test not run', async () => {
    const dir = tmpRepo(TAGGED_WITH_RESULTS);
    assert.equal(await run(['--no-results'], io(dir)), 0);
    const rows = readFileSync(join(dir, 'docs/testing/catalog/rows.md'), 'utf8');
    assert.deepEqual(testStatuses(rows), ['not run', 'not run', 'not run']);
    assert.doesNotMatch(rows, /passed \||FAILED/);
    assert.match(rows, /Results: none read/);
  });

  test('removes stale feature pages and leaves other files alone', async () => {
    const dir = tmpRepo({
      ...TAGGED,
      'docs/testing/catalog/row.md': '# Tests: row\n\nNo tests yet.\n',
      'docs/testing/catalog/notes.md': '# Notes kept by hand\n',
      'docs/testing/catalog/README.txt': 'keep',
    });
    assert.equal(await run([], io(dir)), 0);
    assert.equal(existsSync(join(dir, 'docs/testing/catalog/row.md')), false);
    assert.match(logs.join('\n'), /removed row\.md\)/);
    assert.equal(readFileSync(join(dir, 'docs/testing/catalog/notes.md'), 'utf8'), '# Notes kept by hand\n');
    assert.equal(readFileSync(join(dir, 'docs/testing/catalog/README.txt'), 'utf8'), 'keep');
  });

  test('never overwrites a page it did not generate (e.g. --out docs/reference/features)', async () => {
    const dir = tmpRepo({
      ...TAGGED,
      'docs/reference/features/rows.md': '# Rows\n',
      'docs/reference/features/overview.md': '# Overview\n',
    });
    assert.equal(await run(['--out', 'docs/reference/features'], io(dir)), 2);
    assert.match(logs.join('\n'), /refusing to overwrite .*docs\/reference\/features: rows\.md/);
    assert.deepEqual(readdirSync(join(dir, 'docs/reference/features')).sort(), ['overview.md', 'rows.md']);
    assert.equal(readFileSync(join(dir, 'docs/reference/features/rows.md'), 'utf8'), '# Rows\n');
  });

  test('test-catalog: default --out is docs/testing/catalog', async () => {
    const dir = tmpRepo(TAGGED);
    const elsewhere = tmpRepo({});
    assert.equal(await run(['--root', dir], io(elsewhere)), 0);
    assert.ok(existsSync(join(dir, 'docs/testing/catalog/index.html')));
    assert.equal(existsSync(join(dir, 'docs/tests')), false);
  });

  test('--root and --out select the repo and the output directory (out relative to root)', async () => {
    const dir = tmpRepo(TAGGED);
    const elsewhere = tmpRepo({});
    assert.equal(await run(['--root', dir, '--out', 'build/catalog'], io(elsewhere)), 0);
    assert.ok(existsSync(join(dir, 'build/catalog/index.html')));
    assert.equal(existsSync(join(elsewhere, 'docs/testing/catalog')), false);
  });

  test('--out outside the repo or at its root is refused before anything is written or removed', async () => {
    const dir = tmpRepo({ ...TAGGED, 'README.md': 'keep' });
    for (const out of ['.', '..', os.tmpdir()]) {
      assert.equal(await run(['--out', out], io(dir)), 2);
    }
    assert.equal(readFileSync(join(dir, 'README.md'), 'utf8'), 'keep');
    assert.equal(existsSync(join(dir, 'index.html')), false);
  });

  test('a result file with no test cases is warned about and its tests stay not run', async () => {
    const dir = tmpRepo({
      ...TAGGED,
      '.test-results/server-unit.xml': '<testsuites><testsuite name="trunc',
    });
    assert.equal(await run(['--check'], io(dir)), 0);
    assert.match(logs.join('\n'), /warning: \.test-results\/server-unit\.xml has no test cases/);
    assert.match(logs.at(-1) ?? '', / 4 not run$/);
  });

  test('an unknown flag prints usage and exits 2', async () => {
    const dir = tmpRepo(TAGGED);
    assert.equal(await run(['--chek'], io(dir)), 2);
    assert.match(logs.join('\n'), /usage: node scripts\/test-catalog\.mjs/i);
    assert.equal(existsSync(join(dir, 'docs/testing/catalog')), false);
  });
});
