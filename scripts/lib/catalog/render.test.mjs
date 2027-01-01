import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeResults, parseTap } from './results.mjs';
import { scanFile } from './scan.mjs';
import { FEATURE_TAGS } from './tags.mjs';
import { renderFeatureMd } from './render-md.mjs';
import { renderIndexHtml } from './render-html.mjs';

const MTIME_INT = '2026-09-28T05:42:12.000Z';
const MTIME_UNIT = '2026-09-28T05:40:01.000Z';
const MTIME_TAP = '2026-09-27T21:03:44.000Z';

const INT = 'apps/server/test/integration/rows_write.int-spec.ts';
const CONTRACT = 'apps/server/test/contract/isolation.contract-spec.ts';
const UNIT = 'apps/server/src/modules/rows/rows.service.spec.ts';
const SQL = 'db/tests/rows_rls.test.sql';

/**
 * A real MergedCatalog: a small scan made by scanFile over inline sources, merged with hand-made runs by
 * mergeResults, so the shapes follow results.mjs. `over.name` renames the first integration test.
 * @param {{name?: string}} [over]
 */
function sample(over = {}) {
  const first = over.name ?? 'inserts a row';
  const sources = [
    [
      CONTRACT,
      'contract',
      [
        "describe('[rows] isolation', () => {",
        '  test.each(ROUTES)(`$method $path ${suffix}`, async () => {});',
        '});',
        "describe('[rows] codes', () => {",
        '  test.each(CODES)(`rejects $code ${suffix}`, async () => {});',
        '});',
      ].join('\n'),
    ],
    [
      INT,
      'server-int',
      [
        "describe('[rows] RowWriter', () => {",
        `  test(${JSON.stringify(first)}, async () => {});`,
        "  test('version conflict', async () => {});",
        "  test('bulk update', async () => {});",
        '});',
      ].join('\n'),
    ],
    [
      UNIT,
      'server-unit',
      [
        "describe('[rows] RowsService', () => {",
        "  test('splits a | b\\nacross lines', () => {});",
        "  test.todo('pages by keyset');",
        "  test.skip('slow path', () => {});",
        '});',
        "describe('[testing] helpers', () => {",
        "  test('is tagged elsewhere', () => {});",
        '});',
      ].join('\n'),
    ],
    [
      SQL,
      'pgtap',
      [
        '-- @feature rows',
        '-- @description row policies follow table grants',
        'begin;',
        'select plan(3);',
        'rollback;',
      ].join('\n'),
    ],
  ];
  const scan = { tests: [], files: [], errors: [] };
  for (const [file, kind, source] of sources) {
    const r = scanFile(file, source, kind);
    scan.tests.push(...r.tests);
    scan.files.push(...r.files);
    scan.errors.push(...r.errors);
  }
  scan.files.sort((a, b) => (a.file < b.file ? -1 : 1));

  const c = (source, file, fullTitle, status, durationMs = 5, message) => ({
    source,
    file,
    fullTitle,
    status,
    durationMs,
    ...(message ? { message } : {}),
  });
  const routes = Array.from({ length: 12 }, (_, i) => `isolation › GET /v1/r${i} from another workspace`);
  const codes = Array.from({ length: 12 }, (_, i) => `codes › rejects ${400 + i} with a reason`);
  const runs = [
    {
      source: 'server-int.xml',
      mtime: MTIME_INT,
      cases: [
        c('server-int.xml', INT, `RowWriter › ${first}`, 'passed', 12.5),
        c('server-int.xml', INT, 'RowWriter › version conflict', 'failed', 40, 'expected 409 | got 200\nsecond line'),
        ...routes.map((t) => c('server-int.xml', CONTRACT, t, 'passed', 1)),
        ...codes.map((t, i) => c('server-int.xml', CONTRACT, t, i === 3 ? 'failed' : 'passed', 1)),
        c('server-int.xml', INT, 'RowWriter › was deleted', 'passed', 1),
      ],
    },
    {
      source: 'server-unit.xml',
      mtime: MTIME_UNIT,
      cases: [
        c('server-unit.xml', UNIT, 'RowsService › splits a | b\nacross lines', 'passed', 0.4),
        c('server-unit.xml', UNIT, 'RowsService › slow path', 'skipped', 0),
        c('server-unit.xml', UNIT, 'helpers › is tagged elsewhere', 'passed', 2),
      ],
    },
    {
      source: 'pgtap.tap',
      mtime: MTIME_TAP,
      cases: parseTap(
        [
          '# file: rows_rls.test.sql',
          '1..3',
          'ok 1 - members read rows',
          'ok 2 - outsiders read nothing',
          'ok 3',
        ].join('\n'),
      ),
    },
  ];
  return mergeResults(scan, runs);
}

const island = (html) =>
  JSON.parse(html.match(/<script type="application\/json" id="catalog-data">([\s\S]*?)<\/script>/)[1]);

/** The page's own (non-JSON) inline scripts. */
const pageScripts = (html) =>
  [...html.matchAll(/<script(?![^>]*type="application\/json")[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);

describe('[testing] catalog renderers', () => {
  test('feature markdown has counts, file sections and statuses', () => {
    const md = renderFeatureMd('rows', sample());
    assert.match(md, /^# Tests: rows\n/);
    assert.match(md, /\| server-int \| 3 \| 1 \| 1 \| 0 \| 1 \|/);
    assert.match(
      md,
      /## server-int · \[apps\/server\/test\/integration\/rows_write\.int-spec\.ts\]\(\.\.\/\.\.\/\.\.\/apps\/server\/test\/integration\/rows_write\.int-spec\.ts\)/,
    );
    assert.match(md, /\| RowWriter › version conflict \| FAILED \|/);
    assert.match(md, /\| isolation › \$method \$path … \| passed \(12\/12\) \|/);
  });

  test('an empty feature says so', () => assert.match(renderFeatureMd('inflow', sample()), /No tests yet\./));

  test('the HTML page embeds the data, every feature tag and no external URLs', () => {
    const html = renderIndexHtml(sample());
    const data = island(html);
    assert.equal(data.features.length, FEATURE_TAGS.length);
    assert.ok(html.includes('type="search"'));
    assert.doesNotMatch(html, /(src|href)="https?:\/\//);
  });

  test('test names are HTML-escaped in data and markup', () =>
    assert.ok(!renderIndexHtml(sample({ name: '<img onerror=x>' })).includes('<img onerror')));

  test('markdown links the feature doc and the index, and lists each contributing source with its lastRun', () => {
    const md = renderFeatureMd('rows', sample());
    assert.ok(md.includes('](../../reference/features/rows.md)'));
    assert.ok(md.includes('](index.html)'));
    for (const [src, at] of [
      ['server-int.xml', MTIME_INT],
      ['server-unit.xml', MTIME_UNIT],
      ['pgtap.tap', MTIME_TAP],
    ]) {
      assert.ok(md.includes(`\`${src}\` (last run ${at})`), src);
    }
    // No timestamps besides the sources' own.
    const stamps = md.match(/\d{4}-\d\d-\d\dT[\d:.]+Z/g) ?? [];
    assert.deepEqual([...new Set(stamps)].sort(), [MTIME_INT, MTIME_TAP, MTIME_UNIT].sort());
  });

  test('the counts table has one row per kind and a total; todo is counted under Skipped', () => {
    const md = renderFeatureMd('rows', sample());
    assert.match(md, /\| Kind \| Tests \| Passed \| Failed \| Skipped \| Not run \|\n\|[-| :]+\|\n/);
    assert.match(md, /\| pgtap \| 2 \| 2 \| 0 \| 0 \| 0 \|/);
    assert.match(md, /\| contract \| 2 \| 1 \| 1 \| 0 \| 0 \|/);
    assert.match(md, /\| server-unit \| 3 \| 1 \| 0 \| 2 \| 0 \|/);
    assert.match(md, /\| \*\*Total\*\* \| 10 \| 5 \| 2 \| 2 \| 1 \|/);
    assert.match(md, /Skipped includes 1 todo\./);
    // Kinds follow KINDS order.
    assert.ok(md.indexOf('| pgtap |') < md.indexOf('| server-unit |'));
    assert.ok(md.indexOf('| server-int |') < md.indexOf('| contract |'));
  });

  test('every status renders, with counts for each rows', () => {
    const md = renderFeatureMd('rows', sample());
    assert.match(md, /\| RowWriter › inserts a row \| passed \| 13 ms \|/);
    assert.match(md, /\| RowWriter › bulk update \| not run \| — \|/);
    assert.match(md, /\| codes › rejects \$code … \| FAILED \(1\/12 failed\) \| 12 ms \|/);
    assert.match(md, /\| RowsService › pages by keyset \| todo \| — \|/);
    assert.match(md, /\| RowsService › slow path \| skipped \| 0 ms \|/);
    // Other tags' tests stay out.
    assert.ok(!md.includes('is tagged elsewhere'));
  });

  test('file sections are sorted by path, tests in source order, failures listed with their message', () => {
    const md = renderFeatureMd('rows', sample());
    const heads = [...md.matchAll(/^## (\S+) · \[([^\]]+)\]/gm)].map((m) => m[2]);
    assert.deepEqual(heads, [CONTRACT, INT, UNIT, SQL].sort());
    assert.ok(md.indexOf('inserts a row') < md.indexOf('version conflict'));
    assert.ok(md.indexOf('version conflict') < md.indexOf('bulk update'));
    assert.match(md, /- RowWriter › version conflict: expected 409 \\\| got 200 second line/);
  });

  test('the pgTAP section shows the file @description and plan(n)', () => {
    const md = renderFeatureMd('rows', sample());
    const at = md.indexOf(`## pgtap · [${SQL}](../../../${SQL})`);
    assert.ok(at >= 0);
    const end = md.indexOf('\n## ', at + 1);
    const section = md.slice(at, end < 0 ? undefined : end);
    assert.match(section, /row policies follow table grants · `plan\(3\)`/);
    assert.match(section, /\| members read rows \| passed \| — \|/);
    assert.match(section, /\| outsiders read nothing \| passed \| — \|/);
  });

  test('markdown table cells escape pipes and newlines', () => {
    const md = renderFeatureMd('rows', sample());
    assert.match(md, /\| RowsService › splits a \\\| b across lines \| passed \| 0\.4 ms \|/);
    const md2 = renderFeatureMd('rows', sample({ name: '<b>x</b> `y` *z*' }));
    assert.ok(md2.includes('| RowWriter › &lt;b>x&lt;/b> \\`y\\` \\*z\\* | passed |'));
  });

  test('output is deterministic and independent of file order and of the order of line-numbered tests', () => {
    const a = sample();
    const b = sample();
    // pgTAP assertions have no line, so their TAP order is their order; everything else is reversed.
    b.tests = [...b.tests.filter((t) => t.kind !== 'pgtap').reverse(), ...b.tests.filter((t) => t.kind === 'pgtap')];
    b.files.reverse();
    b.sources.reverse();
    for (const tag of FEATURE_TAGS) {
      const md = renderFeatureMd(tag, a);
      assert.equal(md, renderFeatureMd(tag, a), tag);
      assert.equal(md, renderFeatureMd(tag, b), tag);
      assert.match(md, /[^\n]\n$/, `${tag} ends with exactly one newline`);
    }
    assert.equal(renderIndexHtml(a), renderIndexHtml(a));
    assert.equal(renderIndexHtml(a), renderIndexHtml(b));
    assert.match(renderIndexHtml(a), /[^\n]\n$/);
  });

  test('the JSON island cannot be broken out of and round-trips the data', () => {
    const name = '</script><script>alert(1)</script> & \u2028\u2029 > <!--';
    const html = renderIndexHtml(sample({ name }));
    const raw = html.match(/<script type="application\/json" id="catalog-data">([\s\S]*?)<\/script>/)[1];
    assert.doesNotMatch(raw, /[<>&\u2028\u2029]/);
    assert.ok(!html.includes('<script>alert(1)'));
    const data = island(html);
    assert.ok(data.tests.some((t) => t.name === name));
  });

  test('the page data carries links, labels, counts, sources, orphans and warnings', () => {
    const data = island(renderIndexHtml(sample()));
    assert.deepEqual(
      data.features.map((f) => f.tag),
      [...FEATURE_TAGS],
    );
    const rows = data.features.find((f) => f.tag === 'rows');
    assert.equal(rows.counts.total, 10);
    assert.equal(rows.counts.not_run, 1);
    assert.equal(data.features.find((f) => f.tag === 'inflow').counts.total, 0);
    assert.equal(data.totals.total, 11);
    assert.equal(data.totals.not_run, 1);
    const conflict = data.tests.find((t) => t.name === 'version conflict');
    assert.equal(conflict.href, `../../../${INT}#L3`);
    assert.equal(conflict.label, 'FAILED');
    assert.equal(conflict.message, 'expected 409 | got 200\nsecond line');
    const pg = data.tests.find((t) => t.name === 'members read rows');
    assert.equal(pg.href, `../../../${SQL}`);
    assert.equal(data.tests.find((t) => t.name === '$method $path …').label, 'passed (12/12)');
    assert.deepEqual(
      data.sources.map((s) => [s.source, s.lastRun]),
      [
        ['pgtap.tap', MTIME_TAP],
        ['server-int.xml', MTIME_INT],
        ['server-unit.xml', MTIME_UNIT],
      ],
    );
    assert.deepEqual(
      data.orphans.map((o) => o.fullTitle),
      ['RowWriter › was deleted'],
    );
    assert.deepEqual(
      data.warnings.map((w) => w.kind),
      ['undescribed_assertion'],
    );
  });

  test('a duplicate_title warning is listed on the page, escaped', () => {
    const catalog = sample();
    catalog.warnings = [
      ...catalog.warnings,
      { kind: 'duplicate_title', source: null, file: INT, fullTitle: 'RowWriter › <b>twice</b>', lines: [3, 9] },
    ];
    const html = renderIndexHtml(catalog);
    assert.ok(html.includes('&#34;RowWriter › &#60;b&#62;twice&#60;/b&#62;&#34; is declared 2 times (lines 3, 9)'));
    assert.ok(!html.includes('<b>twice'));
  });

  test('the page has totals, sources, features, search, chips and dark mode in its static markup', () => {
    const html = renderIndexHtml(sample());
    assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
    assert.match(html, /prefers-color-scheme: dark/);
    assert.match(html, /:root \{[^}]*--bg:/);
    assert.match(html, /<label[^>]*for="q"/);
    assert.match(html, /<input type="search" id="q"/);
    assert.match(html, /1 not run/);
    assert.ok(html.includes(MTIME_INT) && html.includes(MTIME_UNIT) && html.includes(MTIME_TAP));
    for (const tag of FEATURE_TAGS) {
      assert.ok(html.includes(`href="${tag}.md"`), tag);
      assert.ok(html.includes(`href="../../reference/features/${tag}.md"`), tag);
    }
    assert.match(html, /aria-pressed="false"/);
    assert.match(html, /location\.hash/);
    assert.match(html, /key === '\/'/);
  });

  test("the page's inline script is valid JavaScript", () => {
    const scripts = pageScripts(renderIndexHtml(sample()));
    assert.equal(scripts.length, 1);
    assert.doesNotThrow(() => new Function(scripts[0]));
  });
});
