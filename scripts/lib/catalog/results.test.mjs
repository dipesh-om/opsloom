import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { RESULT_SOURCES, mergeResults, parseJUnit, parseTap, sourceFor } from './results.mjs';
import { scanFile } from './scan.mjs';

// Result fixtures are copies of real runner output (jest-junit with the options of apps/server's Jest configs,
// `node --test --test-reporter=junit`, Playwright's junit reporter, `scripts/db.mjs test --tap-out`), trimmed.
const fx = (name) => readFileSync(fileURLToPath(new URL(`fixtures/results/${name}`, import.meta.url)), 'utf8');

const MTIME = '2026-09-28T05:42:12.000Z';

/** A scanned test with the scanner's defaults; `fullTitle` is `suite › name`. */
function t(fullTitle, over = {}) {
  const parts = fullTitle.split(' › ');
  const file = over.file ?? 'apps/server/src/a.spec.ts';
  return {
    id: `${file}::${fullTitle}`,
    kind: 'server-unit',
    file,
    line: 1,
    tag: 'testing',
    suite: parts.slice(0, -1),
    name: parts.at(-1),
    fullTitle,
    each: false,
    skipped: false,
    todo: false,
    ...over,
  };
}
const eachTest = (fullTitle, over = {}) => t(fullTitle, { each: true, ...over });

/** One run of `source` whose cases are `[fullTitle, status]` pairs (file unknown, as in node --test output). */
function cases(...pairs) {
  return [
    {
      source: 'server-unit.xml',
      mtime: MTIME,
      cases: pairs.map(([fullTitle, status]) => ({
        source: 'server-unit.xml',
        file: null,
        fullTitle,
        status,
        durationMs: 1,
      })),
    },
  ];
}

/** mergeResults over a scan made of `tests` (plus any extra file entries). */
function merge(tests, runs, files = []) {
  const seen = new Set();
  const entries = [];
  for (const x of tests) {
    if (seen.has(x.file)) continue;
    seen.add(x.file);
    entries.push({ file: x.file, kind: x.kind, tag: x.tag });
  }
  return mergeResults({ tests, files: [...entries, ...files], errors: [] }, runs);
}

const pick = (o, ...keys) => Object.fromEntries(keys.map((k) => [k, o[k]]));

describe('[testing] result collection', () => {
  test('RESULT_SOURCES follow 02 §9, and <pkg>.xml resolves to packages/<pkg>', () => {
    assert.deepEqual(
      RESULT_SOURCES.map((s) => [s.file, s.kind, s.root]),
      [
        ['pgtap.tap', 'pgtap', 'db/tests'],
        ['server-unit.xml', 'server-unit', 'apps/server/src'],
        ['server-int.xml', ['server-int', 'contract'], 'apps/server/test'],
        ['<pkg>.xml', 'package-unit', 'packages/<pkg>'],
        ['builder.xml', 'app-unit', 'apps/builder/src'],
        ['e2e.xml', 'e2e', 'scripts/e2e'],
        ['scripts.xml', 'scripts', 'scripts'],
      ],
    );
    assert.deepEqual(pick(sourceFor('types.xml'), 'file', 'kind', 'root'), {
      file: 'types.xml',
      kind: 'package-unit',
      root: 'packages/types',
    });
    assert.equal(sourceFor('scripts.xml').root, 'scripts');
    assert.equal(sourceFor('notes.txt'), null);
  });

  test('jest-junit cases map back to scanned tests by full title', () => {
    const cs = parseJUnit(fx('server-int.xml'), 'server-int.xml');
    assert.deepEqual(cs[0], {
      source: 'server-int.xml',
      file: 'apps/server/test/integration/rows_write.int-spec.ts',
      fullTitle: 'RowWriter › insert assigns ids',
      status: 'passed',
      durationMs: 41,
    });
    // The classname holds the describe chain (ancestorSeparator ' › '); each part loses its `[tag] ` prefix.
    assert.deepEqual(
      cs.slice(1, 3).map((c) => [c.fullTitle, c.status]),
      [
        ['RowWriter › rejects a stale version', 'skipped'],
        ['RowWriter › isolation › zed gets 404', 'passed'],
      ],
    );
    const failed = cs.find((c) => c.status === 'failed' && !c.suiteError);
    assert.equal(failed.file, 'apps/server/test/contract/tables.contract-spec.ts');
    assert.equal(
      failed.message,
      'Error: expect(received).toBe(expected) // Object.is equality\n\nExpected: 404\nReceived: 200',
    );
    const broken = cs.find((c) => c.suiteError);
    assert.equal(broken.file, 'apps/server/test/integration/broken.int-spec.ts');
    assert.equal(broken.status, 'failed');
    assert.match(broken.message, /Cannot find module '..\/support\/missing'/);

    const file = 'apps/server/test/integration/rows_write.int-spec.ts';
    const src = `describe('[rows] RowWriter', () => {
      it('insert assigns ids', () => {});
      it.skip('rejects a stale version', () => {});
      describe('[security] isolation', () => { test('zed gets 404', () => {}); });
    });`;
    const scan = scanFile(file, src, 'server-int');
    const m = mergeResults(scan, [{ source: 'server-int.xml', mtime: MTIME, cases: cs }]);
    assert.deepEqual(
      m.tests.map((x) => [x.fullTitle, x.status, x.durationMs]),
      [
        ['RowWriter › insert assigns ids', 'passed', 41],
        ['RowWriter › rejects a stale version', 'skipped', 0],
        ['RowWriter › isolation › zed gets 404', 'passed', 18],
      ],
    );
    // A suite that failed to run is a warning (its tests are simply not run), not an orphan.
    assert.deepEqual(
      m.warnings.filter((w) => w.kind === 'suite_error').map((w) => w.file),
      ['apps/server/test/integration/broken.int-spec.ts'],
    );
    assert.ok(!m.orphans.some((o) => o.file.endsWith('broken.int-spec.ts')));
  });

  test('only suite titles lose a [tag] prefix; a test title starting with brackets is kept', () => {
    const xml =
      '<testsuites><testsuite name="apps/server/src/a.spec.ts">' +
      '<testcase classname="[rows] RowWriter" name="[wip] keeps ids" file="src/a.spec.ts" time="0.001"/>' +
      '</testsuite></testsuites>';
    const [c] = parseJUnit(xml, 'server-unit.xml');
    assert.equal(c.fullTitle, 'RowWriter › [wip] keeps ids');
    const src = "describe('[rows] RowWriter', () => { it('[wip] keeps ids', () => {}); });";
    const scan = scanFile('apps/server/src/a.spec.ts', src, 'server-unit');
    const m = mergeResults(scan, [{ source: 'server-unit.xml', mtime: MTIME, cases: [c] }]);
    assert.equal(m.tests[0].status, 'passed');
  });

  test('node --test junit nested suites and a failure message', () => {
    const cs = parseJUnit(fx('types.xml'), 'types.xml');
    assert.deepEqual(
      cs.map((c) => [c.file, c.fullTitle, c.status]),
      [
        [null, 'filter and cursor serialization › filters round-trip through base64url', 'passed'],
        [null, 'filter and cursor serialization › decodeFilters & <limits> › rejects more than 50 clauses', 'failed'],
        // node double-escapes `"` in names (&amp;quot;); the reader undoes it
        [null, 'filter and cursor serialization › decodeFilters & <limits> › rejects "garbage" and unknown ops', 'passed'],
        [null, 'filter and cursor serialization › sort encodes as key:dir', 'skipped'],
        [null, 'filter and cursor serialization › cursor rejects a cursor from another sort', 'skipped'],
        [null, 'top-level check', 'passed'],
      ],
    );
    assert.equal(cs[1].message, 'Expected values to be strictly equal:1 !== 2');
    assert.equal(cs[1].durationMs, 3.344);
    assert.equal('message' in cs[0], false);
  });

  test('Playwright "describe › title" names are split into suite and name', () => {
    const cs = parseJUnit(fx('e2e.xml'), 'e2e.xml');
    assert.deepEqual(
      cs.map((c) => [c.file, c.fullTitle, c.status]),
      [
        [
          'scripts/e2e/tests/platform/shell.e2e.ts',
          'app shells on v3 › carol signs in on ops and lands in the Acme shell (one workspace skips the picker)',
          'passed',
        ],
        [
          'scripts/e2e/tests/platform/shell.e2e.ts',
          'app shells on v3 › one sign-in covers both apps (shared cookie on 127.0.0.1)',
          'failed',
        ],
        [
          'scripts/e2e/tests/platform/shell.e2e.ts',
          'app shells on v3 › the public invite page renders without a session',
          'skipped',
        ],
      ],
    );
    assert.equal(cs[1].message, 'shell.e2e.ts:14:7 one sign-in covers both apps (shared cookie on 127.0.0.1)');
    assert.equal(cs[0].durationMs, 4512);

    const file = 'scripts/e2e/tests/platform/shell.e2e.ts';
    const src = `import { test } from '@playwright/test';
      test.describe('[platform] app shells on v3', () => {
        test('one sign-in covers both apps (shared cookie on 127.0.0.1)', async () => {});
      });`;
    const m = mergeResults(scanFile(file, src, 'e2e'), [{ source: 'e2e.xml', mtime: MTIME, cases: cs }]);
    const [only] = m.tests;
    assert.deepEqual([only.suite, only.name, only.status], [
      ['app shells on v3'],
      'one sign-in covers both apps (shared cookie on 127.0.0.1)',
      'failed',
    ]);
    assert.equal(m.orphans.length, 2);
  });

  test('TAP groups by # file and keeps descriptions; SKIP is skipped', () => {
    const cs = parseTap(fx('pgtap.tap'));
    assert.deepEqual(
      cs.slice(0, 2).map((c) => [c.file, c.fullTitle, c.status]),
      [
        ['db/tests/schema_lint.test.sql', 'tenant tables have workspace_id', 'passed'],
        ['db/tests/schema_lint.test.sql', 'PK starts with workspace_id', 'failed'],
      ],
    );
    assert.equal(cs[1].message, 'Failed test 2: "PK starts with workspace_id"\n      have: {data.rows}\n      want: {}');
    assert.deepEqual(pick(cs[2], 'fullTitle', 'status'), {
      fullTitle: 'rls enabled on storage.objects',
      status: 'skipped',
    });
    assert.deepEqual(pick(cs[3], 'fullTitle', 'number'), { fullTitle: '', number: 4 });
    assert.deepEqual(
      cs.slice(5).map((c) => [c.file, c.fullTitle, c.status]),
      [
        ['db/tests/client_grants.test.sql', 'authenticated cannot insert into workspace_members', 'passed'],
        [
          'db/tests/client_grants.test.sql',
          'aborted: relation "public.notifications" does not exist (line 31)',
          'failed',
        ],
      ],
    );
    assert.ok(cs.every((c) => c.source === 'pgtap.tap' && c.durationMs === null));
  });

  test('pgTAP assertions become tests under the file tag; undescribed ones are warnings', () => {
    const scan = {
      tests: [],
      errors: [],
      files: [
        {
          file: 'db/tests/schema_lint.test.sql',
          kind: 'pgtap',
          tag: 'data-model',
          description: 'every tenant table is workspace-scoped',
          plan: 5,
        },
        { file: 'db/tests/client_grants.test.sql', kind: 'pgtap', tag: 'security', plan: 7 },
        { file: 'db/tests/storage_policies.test.sql', kind: 'pgtap', tag: 'security', plan: 3 },
      ],
    };
    const m = mergeResults(scan, [{ source: 'pgtap.tap', mtime: MTIME, cases: parseTap(fx('pgtap.tap')) }]);
    assert.deepEqual(
      m.tests.map((x) => [x.file.split('/').at(-1), x.tag, x.kind, x.line, x.fullTitle, x.status, x.count]),
      [
        ['schema_lint.test.sql', 'data-model', 'pgtap', null, 'tenant tables have workspace_id', 'passed', 2],
        ['schema_lint.test.sql', 'data-model', 'pgtap', null, 'PK starts with workspace_id', 'failed', 1],
        ['schema_lint.test.sql', 'data-model', 'pgtap', null, 'rls enabled on storage.objects', 'skipped', 1],
        ['client_grants.test.sql', 'security', 'pgtap', null, 'authenticated cannot insert into workspace_members', 'passed', 1],
        [
          'client_grants.test.sql',
          'security',
          'pgtap',
          null,
          'aborted: relation "public.notifications" does not exist (line 31)',
          'failed',
          1,
        ],
        // a pgTAP file without any TAP output still shows up, as one not-run entry
        ['storage_policies.test.sql', 'security', 'pgtap', null, '', 'not_run', 0],
      ],
    );
    assert.equal(m.tests[0].id, 'db/tests/schema_lint.test.sql::tenant tables have workspace_id');
    assert.deepEqual(m.warnings, [
      {
        kind: 'undescribed_assertion',
        source: 'pgtap.tap',
        file: 'db/tests/schema_lint.test.sql',
        number: 4,
        status: 'passed',
      },
      {
        kind: 'plan_mismatch',
        source: 'pgtap.tap',
        file: 'db/tests/client_grants.test.sql',
        planned: 7,
        ran: 2,
      },
    ]);
    assert.deepEqual(m.orphans, []);
  });

  test('test.each templates aggregate their expanded results', () => {
    const m = merge(
      [eachTest('$method $path from another workspace → 404')],
      cases(
        ['get /v1/tables/1 from another workspace → 404', 'passed'],
        ['post /v1/tables/1/rows from another workspace → 404', 'failed'],
      ),
    );
    assert.deepEqual(pick(m.tests[0], 'status', 'count', 'failed'), { status: 'failed', count: 2, failed: 1 });

    // printf placeholders, `…` for `${}` in template literals, and a describe.each suite title
    const m2 = merge(
      [eachTest('limits › rejects code … with 400'), eachTest('%s rows › page %d is %p'), t('rejects code a with 400')],
      cases(
        ['limits › rejects code a with 400', 'passed'],
        ['limits › rejects code b with 400', 'passed'],
        ['1000 rows › page 2 is "full"', 'passed'],
        ['rejects code a with 400', 'passed'],
      ),
    );
    assert.deepEqual(
      m2.tests.map((x) => pick(x, 'status', 'count', 'failed')),
      [
        { status: 'passed', count: 2, failed: 0 },
        { status: 'passed', count: 1, failed: 0 },
        { status: 'passed', count: 1, failed: 0 },
      ],
    );
    assert.deepEqual(m2.orphans, []);

    // regex metacharacters in the static text are literal
    const m3 = merge([eachTest('GET /v1/(x)+ $name')], cases(['GET /v1/xx a', 'passed']));
    assert.equal(m3.tests[0].status, 'not_run');
  });

  test('overlapping templates claim each case once, most specific first', () => {
    // `$method $path → 404` and a fully dynamic `…` title both match every case; the case goes to one of them only.
    const specific = eachTest('isolation › $method $path → 404', { line: 5 });
    const dynamic = eachTest('isolation › …', { line: 2 });
    const broad = eachTest('isolation › $what', { line: 9 });
    const m = merge(
      [dynamic, specific, broad],
      cases(
        ['isolation › get /v1/tables/1 → 404', 'passed'],
        ['isolation › post /v1/tables/1/rows → 404', 'failed'],
        ['isolation › lists nothing', 'passed'],
      ),
    );
    assert.deepEqual(
      m.tests.map((x) => [x.fullTitle, x.count, x.failed]),
      [
        ['isolation › …', 1, 0], // same static text as `$what`: the earlier one in the file wins
        ['isolation › $method $path → 404', 2, 1],
        ['isolation › $what', 0, 0],
      ],
    );
    assert.equal(m.tests.reduce((n, x) => n + x.count, 0), 3);
    assert.deepEqual(m.orphans, []);
  });

  test('the same title twice in one file is a duplicate_title warning', () => {
    const copies = [t('x › y', { line: 3 }), t('x › y', { line: 7 })];
    const m = merge(copies, cases(['x › y', 'passed'], ['x › y', 'failed']));
    assert.deepEqual(
      m.warnings.filter((w) => w.kind === 'duplicate_title'),
      [{ kind: 'duplicate_title', source: null, file: 'apps/server/src/a.spec.ts', fullTitle: 'x › y', lines: [3, 7] }],
    );
    // the copies share the cases out in result order instead of each counting both
    assert.deepEqual(
      m.tests.map((x) => [x.line, x.status, x.count]),
      [
        [3, 'passed', 1],
        [7, 'failed', 1],
      ],
    );
    assert.deepEqual(m.orphans, []);
    // one case for two copies: the second copy is not run, never passed
    const one = merge(copies, cases(['x › y', 'passed']));
    assert.deepEqual(
      one.tests.map((x) => [x.status, x.count]),
      [
        ['passed', 1],
        ['not_run', 0],
      ],
    );
    // distinct titles, or the same title in different files, are not duplicates
    const ok = merge([t('x › y'), t('x › z'), t('x › y', { file: 'apps/server/src/b.spec.ts' })], []);
    assert.deepEqual(ok.warnings, []);
  });

  test('tests without results are not run; orphaned results are listed, not counted', () => {
    const m = merge([t('a'), t('b')], cases(['a', 'passed'], ['gone', 'passed']));
    assert.deepEqual(
      m.tests.map((x) => x.status),
      ['passed', 'not_run'],
    );
    assert.deepEqual(
      m.orphans.map((o) => o.fullTitle),
      ['gone'],
    );
    assert.deepEqual(pick(m.tests[1], 'count', 'failed', 'durationMs', 'source'), {
      count: 0,
      failed: 0,
      durationMs: null,
      source: null,
    });
    assert.deepEqual(m.counts, { total: 2, passed: 1, failed: 0, skipped: 0, todo: 0, not_run: 1 });
    assert.deepEqual(pick(m.sources[0], 'cases', 'matched', 'orphans'), { cases: 2, matched: 1, orphans: 1 });

    // no result file at all: everything is not run, never passed
    const none = merge([t('a'), t('b')], []);
    assert.deepEqual(none.counts, { total: 2, passed: 0, failed: 0, skipped: 0, todo: 0, not_run: 2 });

    // todo stays todo whatever the runner reported, and its result is not an orphan
    const todo = merge([t('later', { todo: true })], cases(['later', 'skipped']));
    assert.deepEqual([todo.tests[0].status, todo.orphans.length], ['todo', 0]);
  });

  test('same full title in two packages matches only within its result source root', () => {
    const core = t('ids › uuidv7 is ordered', { kind: 'package-unit', file: 'packages/core/src/ids.test.ts' });
    const forms = t('ids › uuidv7 is ordered', { kind: 'package-unit', file: 'packages/forms/src/ids.test.ts' });
    const run = (source, status) => ({
      source,
      mtime: MTIME,
      cases: [{ source, file: null, fullTitle: 'ids › uuidv7 is ordered', status, durationMs: 2 }],
    });
    const m = merge([core, forms], [run('core.xml', 'passed'), run('forms.xml', 'failed')]);
    assert.deepEqual(
      m.tests.map((x) => [x.file, x.status, x.source]),
      [
        ['packages/core/src/ids.test.ts', 'passed', 'core.xml'],
        ['packages/forms/src/ids.test.ts', 'failed', 'forms.xml'],
      ],
    );

    // the root contains scripts/e2e, but scripts.xml only speaks for kind `scripts`
    const e2e = t('shell › loads', { kind: 'e2e', file: 'scripts/e2e/tests/platform/shell.e2e.ts' });
    const m2 = merge([e2e], [run('scripts.xml', 'passed')]);
    assert.deepEqual([m2.tests[0].status, m2.orphans.length], ['not_run', 1]);

    // a case that carries a file only matches the test in that file
    const a = t('x › y', { file: 'apps/server/src/a.spec.ts' });
    const b = t('x › y', { file: 'apps/server/src/b.spec.ts' });
    const m3 = merge(
      [a, b],
      [
        {
          source: 'server-unit.xml',
          mtime: MTIME,
          cases: [
            { source: 'server-unit.xml', file: 'apps/server/src/b.spec.ts', fullTitle: 'x › y', status: 'failed', durationMs: 1 },
          ],
        },
      ],
    );
    assert.deepEqual(
      m3.tests.map((x) => x.status),
      ['not_run', 'failed'],
    );
  });

  test('lastRun is the result file mtime', () => {
    const runs = cases(['a', 'passed']);
    const m = merge([t('a')], runs);
    assert.deepEqual(m.sources, [
      {
        source: 'server-unit.xml',
        kind: 'server-unit',
        root: 'apps/server/src',
        lastRun: MTIME,
        cases: 1,
        matched: 1,
        orphans: 0,
      },
    ]);
  });

  test('a failed test carries its first failure message and summed duration', () => {
    const run = {
      source: 'server-unit.xml',
      mtime: MTIME,
      cases: [
        { source: 'server-unit.xml', file: null, fullTitle: 'x › 1', status: 'passed', durationMs: 2 },
        { source: 'server-unit.xml', file: null, fullTitle: 'x › 2', status: 'failed', durationMs: 3, message: 'boom' },
      ],
    };
    const [x] = merge([eachTest('x › %i')], [run]).tests;
    assert.deepEqual(pick(x, 'status', 'count', 'failed', 'durationMs', 'message', 'source'), {
      status: 'failed',
      count: 2,
      failed: 1,
      durationMs: 5,
      message: 'boom',
      source: 'server-unit.xml',
    });
  });
});
