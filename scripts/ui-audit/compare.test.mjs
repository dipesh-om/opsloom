import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import { baselineFileName, pageKey, diffAgainstBaseline, missingSnapshots, normalise, renderMarkdown, smallTargetNames, snapshotIds } from './compare.mjs';

const row = (o = {}) => ({ page: '/w/core/settings/members', viewport: 'phone', pageOverflowX: 0, clipped: [], truncated: 0, overlaps: [], headerCollisions: [], offscreen: [], smallTargets: 0, offScaleFont: {}, tinyFont: 0, ...o });
const clip = (el) => ({ el, w: 100, need: 180 });

describe('[builder-ui] page audit comparison', () => {
  test('normalise: clean page yields no entries; truncated and page context are ignored', () => {
    assert.deepEqual(normalise([row({ truncated: 9, title: 'x', h1: 'y', height: 900 })]), {});
  });

  test('normalise: keys are page|viewport|kind|label and numeric kinds carry counts', () => {
    const e = normalise([row({ pageOverflowX: 37, smallTargets: 4, tinyFont: 2, offScaleFont: { 15: 3 }, clipped: [clip('span "Email"'), clip('span "Email"')], offscreen: ['button "Go"'] })]);
    const p = '/w/core/settings/members|phone|';
    assert.equal(e[`${p}pageOverflowX|page`], 1);
    assert.equal(e[`${p}smallTargets|all`], 4);
    assert.equal(e[`${p}tinyFont|all`], 2);
    assert.equal(e[`${p}offScaleFont|15px`], 3);
    assert.equal(e[`${p}clipped|span "Email"`], 2);
    assert.equal(e[`${p}offscreen|button "Go"`], 1);
  });

  test('normalise: digits in labels collapse so counters and dates do not churn the baseline', () => {
    const a = normalise([row({ clipped: [clip('span "5 minutes ago"')] })]);
    const b = normalise([row({ clipped: [clip('span "12 minutes ago"')] })]);
    assert.deepEqual(a, b);
  });

  test('normalise: key is stable under reordering and for overlap pair order', () => {
    const o1 = { a: 'p "A"', b: 'p "B"', ix: 5, iy: 5 }, o2 = { a: 'p "C"', b: 'p "D"', ix: 9, iy: 9 };
    const x = normalise([row({ overlaps: [o1, o2], clipped: [clip('a'), clip('b')] }), row({ page: '/z', viewport: 'laptop', tinyFont: 1 })]);
    const y = normalise([row({ page: '/z', viewport: 'laptop', tinyFont: 1 }), row({ overlaps: [o2, { ...o1, a: o1.b, b: o1.a }], clipped: [clip('b'), clip('a')] })]);
    assert.deepEqual(Object.entries(x).sort(), Object.entries(y).sort());
    assert.deepEqual(Object.keys(x), Object.keys(x).slice().sort(), 'keys come out sorted');
  });

  test('normalise: an overlap with a table cell is keyed without the cell text, other labels keep theirs', () => {
    const o = (td) => row({ overlaps: [{ a: 'button "Load more"', b: `td "${td}"`, ix: 9, iy: 9 }, { a: 'span "Running"', b: 'button "Load more"', ix: 9, iy: 9 }] });
    const x = normalise([o('Active')]), y = normalise([{ ...o('Reversed'), overlaps: [{ a: 'td "Reversed"', b: 'button "Load more"', ix: 9, iy: 9 }, { a: 'button "Load more"', b: 'span "Running"', ix: 9, iy: 9 }] }]);
    assert.deepEqual(x, y);
    assert.ok(Object.keys(x).includes('/w/core/settings/members|phone|overlaps|button "Load more" x td'));
    assert.ok(Object.keys(x).includes('/w/core/settings/members|phone|overlaps|button "Load more" x span "Running"'));
    assert.ok(normalise([row({ overlaps: [{ a: 'td#c[cell] "x"', b: 'p "B"', ix: 5, iy: 5 }] })])['/w/core/settings/members|phone|overlaps|p "B" x td#c[cell]']);
  });

  test('normalise: dialog pages are separate keys; an evaluate error is a problem', () => {
    const e = normalise([row({ page: '/s#dialog-Invite', error: 'boom' })]);
    assert.equal(e['/s#dialog-Invite|phone|auditError|evaluate'], 1);
  });

  test('normalise: a UUID in the route is keyed as :id so a rebuilt seed does not churn the baseline', () => {
    const r = (id) => normalise([row({ page: `/w/core/tables/${id}#dialog-Add column`, smallTargets: 2 })]);
    assert.deepEqual(r('01a14690-17d3-714c-bd1b-0b2bf7d83d6e'), r('01b00000-aaaa-7bbb-8ccc-0123456789ab'));
    assert.ok(Object.keys(r('01a14690-17d3-714c-bd1b-0b2bf7d83d6e'))[0].startsWith('/w/core/tables/:id#dialog-Add column|'));
  });

  test('normalise: hex id fragments cut by the label limit collapse, ordinary words keep their letters', () => {
    const k = (el) => Object.keys(normalise([row({ clipped: [clip(el)] })]))[0];
    assert.equal(k('key: driver · tableId: 01a14690-17d3-714c-bd1b-'), k('key: driver · tableId: 01b99999-aaaa-7bbb-8ccc-'));
    assert.match(k('add-to-cart'), /add-to-cart$/);
    assert.equal(k('Load older entries x 01a9c3f…'), k('Load older entries x 01b7d20…'));
    assert.match(k('decade 2024'), /decade #$/);
  });

  test('snapshots: a page the run did not audit is reported as missing, a page with no findings still counts', () => {
    const rows = [row({ page: '/a', viewport: 'phone' }), row({ page: '/w/core/tables/01a14690-17d3-714c-bd1b-0b2bf7d83d6e', viewport: 'phone' })];
    const ids = snapshotIds(rows);
    assert.deepEqual(ids, ['/a|phone', '/w/core/tables/:id|phone']);
    assert.deepEqual(missingSnapshots(ids, ['/a|phone', '/b|phone']), ['/b|phone']);
    assert.deepEqual(missingSnapshots(ids, undefined), []);
    assert.match(renderMarkdown(diffAgainstBaseline({}, {}), { missing: ['/b|phone'] }), /FAIL|missing/i);
  });

  test('a new problem fails', () => {
    const d = diffAgainstBaseline({ 'p|d|clipped|x': 1 }, {});
    assert.equal(d.ok, false);
    assert.deepEqual(d.newProblems, [{ key: 'p|d|clipped|x', count: 1, baseline: 0 }]);
  });

  test('equal passes', () => {
    const d = diffAgainstBaseline({ a: 2, b: 1 }, { a: 2, b: 1 });
    assert.equal(d.ok, true);
    assert.deepEqual([d.newProblems, d.improvements, d.stale], [[], [], []]);
  });

  test('improvement passes and is listed', () => {
    const d = diffAgainstBaseline({ a: 1 }, { a: 3 });
    assert.equal(d.ok, true);
    assert.deepEqual(d.improvements, [{ key: 'a', count: 1, baseline: 3 }]);
  });

  test('count increase fails', () => {
    const d = diffAgainstBaseline({ a: 4 }, { a: 3 });
    assert.equal(d.ok, false);
    assert.deepEqual(d.newProblems, [{ key: 'a', count: 4, baseline: 3 }]);
  });

  test('stale baseline entry is reported and does not fail', () => {
    const d = diffAgainstBaseline({}, { gone: 2 });
    assert.equal(d.ok, true);
    assert.deepEqual(d.stale, ['gone']);
  });

  test('renderMarkdown names the verdict and each section', () => {
    const md = renderMarkdown(diffAgainstBaseline({ n: 1, i: 1 }, { i: 2, s: 1 }), { pages: 3 });
    assert.match(md, /FAIL/);
    assert.match(md, /New problems \(1\)/);
    assert.match(md, /Improvements \(1\)/);
    assert.match(md, /Stale baseline entries \(1\)/);
  });
});

describe('[builder-ui] page-audit axe findings', () => {
  test('normalise: axe violations key by rule and target; a failed axe run is an auditError', () => {
    const n = normalise([
      { page: 'p', viewport: 'phone', axe: [{ id: 'label', targets: ['#a', '#b'] }] },
      { page: 'q', viewport: 'phone', axe: null },
    ]);
    assert.equal(n['p|phone|axe|label #a'], 1);
    assert.equal(n['p|phone|axe|label #b'], 1);
    assert.equal(n['q|phone|auditError|axe'], 1);
  });

  test('baselineFileName: T1 (or no tier) is baseline.json, anything else throws', () => {
    assert.equal(baselineFileName(undefined), 'baseline.json');
    assert.equal(baselineFileName(''), 'baseline.json');
    assert.equal(baselineFileName('t1'), 'baseline.json');
    assert.throws(() => baselineFileName('t2'), /unknown tier 't2'/);
    assert.throws(() => baselineFileName('t3'), /unknown tier 't3'/);
  });

  test('pageKey with maskWs replaces the crawled workspace slug as a whole path segment and nothing else', () => {
    const at = (page, ws = 'demo-ws') => pageKey({ page, ws }, true);
    assert.equal(at('builder:/w/demo-ws/tables/01a14690-17d3-714c-bd1b-0b2bf7d83d6e#dialog-Edit'), 'builder:/w/{ws}/tables/:id#dialog-Edit');
    assert.equal(at('ops:/demo-ws/runs'), 'ops:/{ws}/runs');
    assert.equal(at('builder:/w/demo-ws'), 'builder:/w/{ws}');
    assert.equal(at('builder:/w/demo-ws-2/x'), 'builder:/w/demo-ws-2/x'); // a longer slug is another segment
    assert.equal(at('builder:/w/x/demo-ws-notes'), 'builder:/w/x/demo-ws-notes');
    assert.equal(at('admin:/jobs'), 'admin:/jobs');
    assert.equal(at('builder:/w/a.b/x', 'a.b'), 'builder:/w/{ws}/x'); // regex characters in a slug are literal
    assert.equal(pageKey({ page: 'builder:/w/demo-ws/x', ws: 'demo-ws' }), 'builder:/w/demo-ws/x'); // T1: unchanged
    assert.equal(pageKey({ page: 'builder:/w/core/x' }, true), 'builder:/w/core/x'); // no ws on the row: unchanged
  });

  test('normalise and snapshotIds mask the slug only when asked; T1 output is unchanged', () => {
    const r = [row({ page: 'builder:/w/demo-ws/members', ws: 'demo-ws', smallTargets: 3 })];
    assert.deepEqual(Object.keys(normalise(r)), ['builder:/w/demo-ws/members|phone|smallTargets|all']);
    assert.deepEqual(Object.keys(normalise(r, { maskWs: true })), ['builder:/w/{ws}/members|phone|smallTargets|all']);
    assert.deepEqual(snapshotIds(r), ['builder:/w/demo-ws/members|phone']);
    assert.deepEqual(snapshotIds(r, { maskWs: true }), ['builder:/w/{ws}/members|phone']);
    // two runs of the same page under different slugs compare equal once masked
    const other = [row({ page: 'builder:/w/other-ws/members', ws: 'other-ws', smallTargets: 3 })];
    assert.deepEqual(normalise(other, { maskWs: true }), normalise(r, { maskWs: true }));
  });

  test('smallTargetNames: names the elements of the rows whose smallTargets count is a new problem, and only those', () => {
    const rows = [
      row({ page: 'admin:/system', viewport: 'desktop', smallTargets: 1, smallTargetEls: ['a "Jobs" 31x17'] }),
      row({ page: 'admin:/limits', viewport: 'desktop', smallTargets: 1, smallTargetEls: ['a "Old" 20x20'] }),
    ];
    const diff = diffAgainstBaseline(normalise(rows), { 'admin:/limits|desktop|smallTargets|all': 1 });
    assert.deepEqual(smallTargetNames(rows, diff.newProblems), ['admin:/system|desktop|smallTargets|all: a "Jobs" 31x17']);
    assert.deepEqual(smallTargetNames(rows, []), []);
  });

  test('smallTargetNames: a row from an older detector (no names) is skipped, and the baseline keys do not change', () => {
    const rows = [row({ smallTargets: 2 })];
    assert.deepEqual(smallTargetNames(rows, [{ key: `${pageKey(rows[0])}|phone|smallTargets|all` }]), []);
    assert.deepEqual(normalise([row({ smallTargets: 1, smallTargetEls: ['a "Jobs" 31x17'] })]), normalise([row({ smallTargets: 1 })]));
  });
  test('renderMarkdown lists the named small targets of the new problems, so report.md and the job summary carry them', () => {
    const md = renderMarkdown(diffAgainstBaseline({ n: 1 }, {}), { smallTargetNames: ['admin:/system|desktop|smallTargets|all: a "Jobs" 31x17'] });
    assert.match(md, /## Small targets \(1\)\n- `admin:\/system\|desktop\|smallTargets\|all`: `a "Jobs" 31x17`/);
    assert.doesNotMatch(renderMarkdown(diffAgainstBaseline({}, {}), {}), /Small targets/);
  });
  test('renderMarkdown neutralises element names: page content cannot add a link, an image, a mention, html or a table cell to the summary', () => {
    const nasty = ['button "![i](http://evil.example/p.png) @octocat **bold** `tick` a|b </details><h1>x</h1>" 16x16', 'a "[click](http://evil.example)" 16x16'];
    const md = renderMarkdown(diffAgainstBaseline({ n: 1 }, {}), { smallTargetNames: nasty.map((n) => `admin:/x|desktop|smallTargets|all: ${n}`) });
    const section = md.slice(md.indexOf('## Small targets'));
    for (const raw of ['![', '](', '@octocat', '<h1', '</details>', '`tick`']) assert.ok(!section.includes(raw), `raw ${raw} in the summary`);
    for (const line of section.split('\n').filter((l) => l.startsWith('- '))) assert.match(line, /^- `[^`]+`: `[^`]*`$/, 'one code span per name, no stray backtick');
    assert.ok(section.includes('evil.example'), 'the text is still readable');
  });
});
