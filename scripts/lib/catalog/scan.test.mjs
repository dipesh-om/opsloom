import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { KINDS, SUITE_GLOBS, scanFile, scanRepo } from './scan.mjs';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

// Fixtures keep the name of the suite they imitate plus a `.fixture` suffix. `node --test` has no exclude/negation
// for its file globs, so `fixtures/bad-tag.test.ts` or `fixtures/builder-unit.test.ts` would otherwise run as script
// tests under `scripts/**/*.test.{mjs,ts}` (and fail: their `describe`/`test` calls are only there to be parsed).
const FIX = (name) => `scripts/lib/catalog/fixtures/${name}.fixture`;

/** Scans one fixture as the given kind; `files` holds the file entry scanRepo would list. */
function scanFixture(name, kind) {
  return scanFile(FIX(name), readFileSync(`${ROOT}${FIX(name)}`, 'utf8'), kind);
}

describe('[testing] test scanner', () => {
  test('KINDS and SUITE_GLOBS cover every 02 §9 location', () => {
    assert.deepEqual(KINDS, [
      'pgtap',
      'server-unit',
      'server-int',
      'contract',
      'package-unit',
      'app-unit',
      'scripts',
      'e2e',
    ]);
    assert.deepEqual(Object.keys(SUITE_GLOBS), KINDS);
    assert.deepEqual(SUITE_GLOBS['app-unit'], ['apps/builder/src/**/*.test.ts']);
    assert.deepEqual(SUITE_GLOBS.scripts, ['scripts/**/*.test.{mjs,ts}']);
  });

  test('reads describe tags, nesting and names', () => {
    const { tests, errors } = scanFixture('nested.int-spec.ts', 'server-int');
    assert.deepEqual(errors, []);
    // The inner [security] describe wins over the outer [rows] one.
    assert.deepEqual(
      tests.map((t) => [t.tag, t.fullTitle]),
      [
        ['rows', 'RowWriter › insert assigns ids'],
        ['security', 'RowWriter › isolation › zed gets 404'],
      ],
    );
    assert.deepEqual(tests[1], {
      id: `${FIX('nested.int-spec.ts')}::RowWriter › isolation › zed gets 404`,
      kind: 'server-int',
      file: FIX('nested.int-spec.ts'),
      line: 13,
      tag: 'security',
      suite: ['RowWriter', 'isolation'],
      name: 'zed gets 404',
      fullTitle: 'RowWriter › isolation › zed gets 404',
      each: false,
      skipped: false,
      todo: false,
    });
  });

  test('a test outside any tagged describe is untagged, with file and line', () => {
    const { tests, errors } = scanFixture('untagged.spec.ts', 'server-unit');
    assert.deepEqual(
      errors.map((e) => [e.reason, e.line, e.test]),
      [['untagged', 3, 'does something']],
    );
    assert.equal(errors[0].file, FIX('untagged.spec.ts'));
    assert.equal(tests.length, 0);
  });

  test('a test inside an untagged describe is untagged too', () => {
    const src = "describe('RowWriter', () => {\n  it('inserts', () => {});\n});\n";
    const { errors } = scanFile('apps/server/src/x.spec.ts', src, 'server-unit');
    assert.deepEqual(errors, [
      {
        file: 'apps/server/src/x.spec.ts',
        line: 2,
        test: 'RowWriter › inserts',
        reason: 'untagged',
      },
    ]);
  });

  test('an unknown tag is an error, not a new feature', () => {
    const r = scanFixture('bad-tag.test.ts', 'package-unit');
    assert.equal(r.errors[0].reason, 'unknown_tag');
    assert.equal(r.errors[0].line, 5);
    assert.equal(r.tests.length, 0);
    assert.equal(r.files[0].tag, null);
  });

  test('test.each and template titles are marked each', () => {
    const [t, tmpl] = scanFixture('each.contract-spec.ts', 'contract').tests;
    assert.equal(t.each, true);
    assert.equal(t.name, '$method $path from another workspace → 404');
    assert.equal(t.line, 2);
    assert.equal(tmpl.each, true);
    assert.equal(tmpl.name, 'rejects code … with 400');
    assert.equal(tmpl.fullTitle, 'cross-workspace access › rejects code … with 400');
  });

  test('skip and todo are recorded, still need a tag', () => {
    const { tests, errors } = scanFixture('tagged.spec.ts', 'server-unit');
    assert.deepEqual(errors, []);
    assert.deepEqual(
      tests.map((t) => [t.name, t.tag, t.skipped, t.todo]),
      [
        ['creates a table', 'tables', false, false],
        ['drops a table', 'tables', true, false],
        ['renames a table', 'tables', false, true],
        ['lists tables', 'tables', false, false],
        ['counts tables', 'tables', false, false],
        ['archives a table', 'tables', true, false],
        ['options skip', 'tables', true, false],
        ['options todo', 'tables', false, true],
        ['is skipped by its suite', 'tables', true, false],
      ],
    );
    const untaggedSkip = scanFile(
      'scripts/x.test.mjs',
      "test.skip('later', () => {});\ntest.todo('someday');\n",
      'scripts',
    );
    assert.deepEqual(
      untaggedSkip.errors.map((e) => [e.reason, e.line]),
      [
        ['untagged', 1],
        ['untagged', 2],
      ],
    );
  });

  test('an aliased suite (`const d = cond ? describe : describe.skip`) is still a suite', () => {
    const src = [
      'const describeSession = process.env.URL ? describe : describe.skip;',
      'const skipped = describe.skip;',
      "describeSession('[platform] session', () => {",
      "  test('shares one backend', () => {});",
      '});',
      "skipped('[rows] later', () => {",
      "  test('not yet', () => {});",
      '});',
    ].join('\n');
    const { tests, errors } = scanFile('apps/server/test/integration/x.int-spec.ts', src, 'server-int');
    assert.deepEqual(errors, []);
    assert.deepEqual(
      tests.map((t) => [t.tag, t.fullTitle, t.line, t.skipped]),
      [
        ['platform', 'session › shares one backend', 4, false],
        ['rows', 'later › not yet', 7, true],
      ],
    );
  });

  test('Playwright test.describe is a suite; annotations and steps are not tests', () => {
    const { tests, errors } = scanFixture('shell.e2e.ts', 'e2e');
    assert.deepEqual(errors, []);
    assert.deepEqual(
      tests.map((t) => [t.tag, t.fullTitle, t.line]),
      [['platform', 'app shells › carol lands in the Acme shell', 10]],
    );
  });

  test('app-unit (builder) files are parsed like package units', () => {
    const { tests, files } = scanFixture('builder-unit.test.ts', 'app-unit');
    assert.deepEqual(
      tests.map((t) => [t.kind, t.tag, t.fullTitle]),
      [['app-unit', 'builder-ui', 'canvas layout › snaps nodes to the grid']],
    );
    assert.deepEqual(files, [{ file: FIX('builder-unit.test.ts'), kind: 'app-unit', tag: 'builder-ui' }]);
  });

  test('pgTAP headers: feature, description and plan', () => {
    assert.deepEqual(scanFixture('good.test.sql', 'pgtap').files[0], {
      file: FIX('good.test.sql'),
      kind: 'pgtap',
      tag: 'data-model',
      description: 'every tenant table is workspace-scoped',
      plan: 9,
    });
    assert.deepEqual(
      scanFixture('no-feature.test.sql', 'pgtap').errors.map((e) => e.reason),
      ['untagged'],
    );
  });

  test('pgTAP: a bad tag, a missing description, and headers past line 5', () => {
    const bad = scanFile('db/tests/x.test.sql', '-- @feature Rows\n-- @description d\n', 'pgtap');
    assert.deepEqual(bad.errors, [
      { file: 'db/tests/x.test.sql', line: 1, test: null, reason: 'unknown_tag' },
    ]);
    const noDesc = scanFile('db/tests/y.test.sql', '-- @feature rows\nselect plan(2);\n', 'pgtap');
    assert.deepEqual(
      noDesc.errors.map((e) => e.reason),
      ['missing_description'],
    );
    assert.deepEqual(noDesc.files[0], {
      file: 'db/tests/y.test.sql',
      kind: 'pgtap',
      tag: 'rows',
      plan: 2,
    });
    const late = scanFile(
      'db/tests/z.test.sql',
      '\n\n\n\n\n-- @feature rows\n-- @description d\n',
      'pgtap',
    );
    assert.deepEqual(
      late.errors.map((e) => e.reason),
      ['untagged', 'missing_description'],
    );
  });

  test('scanRepo skips fixtures and node_modules', async () => {
    const r = await scanRepo(ROOT);
    assert.ok(r.files.length > 0);
    assert.ok(!r.files.some((f) => f.file.includes('/fixtures/') || f.file.includes('node_modules')));
    assert.ok(r.files.every((f) => !f.file.startsWith('/') && !f.file.includes('\\')));
    // This file is found as a `scripts` suite with its own [testing] tag.
    const self = r.tests.filter((t) => t.file === 'scripts/lib/catalog/scan.test.mjs');
    assert.ok(self.length > 0 && self.every((t) => t.kind === 'scripts' && t.tag === 'testing'));
  });
});
