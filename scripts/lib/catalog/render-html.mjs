// HTML renderer for the test catalog: `docs/testing/catalog/index.html`, one self-contained, searchable page (02 §9, R17).
//
// Everything is inline (CSS with the colour tokens and type of the architecture page, JS, data); the page
// makes no external requests. The data sits in `<script type="application/json" id="catalog-data">` with `<`, `>`,
// `&`, U+2028 and U+2029 written as `\uXXXX`, so no test name can close the element; the page's JS renders the
// test tables from that data with textContent only. The static markup already carries the totals, the result
// sources, every feature heading with its counts and links, and the orphans/warnings, so the page is not blank
// without JS. Like render-md.mjs the output is a pure function of the catalog: the only timestamps are the result
// files' own `lastRun`.

import { countStatuses } from './results.mjs';
import { KINDS } from './scan.mjs';
import { FEATURE_TAGS } from './tags.mjs';
import { formatDuration, sortTests, statusLabel } from './render-md.mjs';

/**
 * @typedef {import('./results.mjs').MergedCatalog} MergedCatalog
 * @typedef {import('./results.mjs').StatusCounts} StatusCounts
 */

const STATUSES = /** @type {const} */ (['passed', 'failed', 'skipped', 'todo', 'not_run']);
const STATUS_TEXT = { passed: 'passed', failed: 'failed', skipped: 'skipped', todo: 'todo', not_run: 'not run' };

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** @param {unknown} s */
function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** JSON that is safe inside a `<script>` element (and in any HTML context). @param {unknown} value */
function jsonIsland(value) {
  return JSON.stringify(value).replace(
    /[<>&\u2028\u2029]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

/**
 * `3 tests · 1 passed · 1 failed · 1 not run` (zero counts other than the total left out, except `not run` when
 * `notRun` is set: the page header always states it, decision J-P3).
 * @param {StatusCounts} c @param {boolean} [notRun]
 */
function countsText(c, notRun = false) {
  const parts = [`${c.total} ${c.total === 1 ? 'test' : 'tests'}`];
  for (const s of STATUSES) if (c[s] || (notRun && s === 'not_run')) parts.push(`${c[s]} ${STATUS_TEXT[s]}`);
  return parts.join(' · ');
}

/** @param {string} file @param {number | null} [line] */
const href = (file, line) => `../../../${encodeURI(file)}${line ? `#L${line}` : ''}`;

/**
 * The page's data: everything the inline JS needs, already labelled and sorted.
 * @param {MergedCatalog} catalog
 */
function pageData(catalog) {
  const tests = sortTests(catalog.tests);
  const kinds = [...new Set(tests.map((t) => t.kind))].sort((a, b) => KINDS.indexOf(a) - KINDS.indexOf(b));
  const bySource = (a, b) => cmp(a.source ?? '', b.source ?? '') || cmp(a.file ?? '', b.file ?? '');
  return {
    totals: countStatuses(tests),
    kinds,
    statuses: [...STATUSES],
    sources: [...catalog.sources]
      .sort((a, b) => cmp(a.source, b.source))
      .map((s) => ({ source: s.source, lastRun: s.lastRun, cases: s.cases, matched: s.matched, orphans: s.orphans })),
    features: FEATURE_TAGS.map((tag) => ({ tag, counts: countStatuses(tests.filter((t) => t.tag === tag)) })),
    files: [...catalog.files]
      .sort((a, b) => cmp(a.file, b.file))
      .map((f) => ({
        file: f.file,
        kind: f.kind,
        tag: f.tag,
        ...(f.description !== undefined ? { description: f.description } : {}),
        ...(f.plan !== undefined ? { plan: f.plan } : {}),
      })),
    tests: tests.map((t) => ({
      tag: t.tag,
      kind: t.kind,
      file: t.file,
      line: t.line,
      name: t.name,
      fullTitle: t.fullTitle,
      status: t.status,
      label: statusLabel(t),
      dur: formatDuration(t.durationMs),
      href: href(t.file, t.line),
      ...(t.message ? { message: t.message } : {}),
    })),
    orphans: [...catalog.orphans]
      .map((o) => ({ source: o.source, file: o.file, fullTitle: o.fullTitle, status: o.status }))
      .sort((a, b) => bySource(a, b) || cmp(a.fullTitle, b.fullTitle)),
    warnings: [...catalog.warnings].sort(bySource),
    errors: [...catalog.errors].sort((a, b) => cmp(a.file, b.file) || a.line - b.line),
  };
}

/** @param {ReturnType<typeof pageData>['warnings'][number]} w */
function warningText(w) {
  if (w.kind === 'undescribed_assertion')
    return `${w.file}: assertion ${w.number ?? '?'} has no description (${w.status}) — not listed as a test`;
  if (w.kind === 'plan_mismatch') return `${w.file}: plan(${w.planned}) but ${w.ran} assertions ran`;
  if (w.kind === 'duplicate_title')
    return `${w.file}: "${w.fullTitle}" is declared ${w.lines.length} times (lines ${w.lines.join(', ')})`;
  return `${w.file ?? w.source}: suite failed to run${w.message ? ` — ${w.message.split('\n')[0]}` : ''}`;
}

/**
 * `docs/testing/catalog/index.html`.
 * @param {MergedCatalog} catalog
 * @returns {string}
 */
export function renderIndexHtml(catalog) {
  const data = pageData(catalog);
  const chip = (attr, value, text) =>
    `<button type="button" class="chip" data-${attr}="${esc(value)}" aria-pressed="false">${esc(text)}</button>`;

  const sources = data.sources.length
    ? `<ul class="sources">${data.sources
        .map(
          (s) =>
            `<li><code>${esc(s.source)}</code> last run <time datetime="${esc(s.lastRun)}">${esc(s.lastRun)}</time>` +
            ` · ${s.cases} cases${s.orphans ? ` · ${s.orphans} orphaned` : ''}</li>`,
        )
        .join('')}</ul>`
    : '<p class="sources">No result files were read: every test is not run.</p>';

  const features = data.features
    .map(
      (f) =>
        `<details class="feature" id="f-${f.tag}"${f.counts.total ? ' open' : ''}>` +
        `<summary><span class="ft">${f.tag}</span> <span class="fc">${esc(countsText(f.counts))}</span>` +
        `<span class="fm"></span>` +
        `<span class="fl"><a href="${f.tag}.md">tests.md</a> <a href="../../reference/features/${f.tag}.md">feature</a></span></summary>` +
        `<div class="body">${f.counts.total ? '' : '<p class="empty">No tests yet.</p>'}</div></details>`,
    )
    .join('\n');

  const issue = (title, items) =>
    items.length
      ? `<details class="issue"><summary>${esc(title)} (${items.length})</summary><ul>${items
          .map((i) => `<li>${esc(i)}</li>`)
          .join('')}</ul></details>`
      : '';
  const issues = [
    issue(
      'Scan errors',
      data.errors.map((e) => `${e.file}:${e.line} ${e.reason}${e.test ? ` ${e.test}` : ''}`),
    ),
    issue(
      'Orphaned results (not counted)',
      data.orphans.map((o) => `${o.source}: ${o.fullTitle || '(no title)'} — ${o.status}${o.file ? ` (${o.file})` : ''}`),
    ),
    issue('Warnings', data.warnings.map(warningText)),
  ].join('');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Test catalog · Opsloom</title>
<style>
${CSS}
</style>
</head>
<body>
<header class="top"><span class="brand">Test catalog</span><span class="meta">Opsloom</span><span class="spacer"></span><a class="meta" href="../../architecture/deep-dives/README.md">Architecture</a></header>
<main>
<section class="hero">
<h1>Test catalog</h1>
<p class="totals" id="totals">${esc(countsText(data.totals, true))}</p>
${sources}
</section>
<div class="controls" role="search">
<label for="q" class="l">Search tests</label>
<input type="search" id="q" placeholder="Name, suite, file or tag — press /" autocomplete="off" spellcheck="false">
<div class="chips" role="group" aria-label="Filter by kind"><span class="l" aria-hidden="true">Kind</span>${data.kinds.map((k) => chip('kind', k, k)).join('')}</div>
<div class="chips" role="group" aria-label="Filter by status"><span class="l" aria-hidden="true">Status</span>${data.statuses.map((s) => chip('status', s, STATUS_TEXT[s])).join('')}</div>
<p id="shown" class="meta" aria-live="polite"></p>
</div>
<div id="features">
${features}
</div>
${issues ? `<section class="issues">${issues}</section>\n` : ''}</main>
<script type="application/json" id="catalog-data">${jsonIsland(data)}</script>
<script>
${JS}
</script>
</body>
</html>
`;
}

const CSS = `:root {
  --bg: #f4f5f8;
  --surface: #ffffff;
  --sunk: #eceef3;
  --ink: #161a24;
  --muted: #586174;
  --faint: #8a93a5;
  --line: #dde1e9;
  --accent: #4f46e5;
  --accent-soft: #e9e8fd;
  --ok: #15803d;
  --ok-soft: #e4f4e9;
  --no: #b42318;
  --no-soft: #fdecea;
  --warn: #c2410c;
  --warn-soft: #fdeee6;
  --code-bg: #f0f1f6;
  --sans: "IBM Plex Sans", system-ui, -apple-system, "Segoe UI", sans-serif;
  --cond: "IBM Plex Sans Condensed", "IBM Plex Sans", system-ui, sans-serif;
  --mono: "IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
@media (prefers-color-scheme: dark) {
  :root {
    color-scheme: dark;
    --bg: #0e1117;
    --surface: #161a23;
    --sunk: #1c212c;
    --ink: #e7eaf0;
    --muted: #a0a8b8;
    --faint: #6f7889;
    --line: #2a303d;
    --accent: #8b87f8;
    --accent-soft: #24234a;
    --ok: #4ade80;
    --ok-soft: #13301f;
    --no: #f87171;
    --no-soft: #3a1717;
    --warn: #f08a58;
    --warn-soft: #3a2218;
    --code-bg: #1b202a;
  }
}
* { box-sizing: border-box; }
body { background: var(--bg); color: var(--ink); font: 15px/1.55 var(--sans); margin: 0; padding: 0 16px 64px; }
a { color: var(--accent); text-underline-offset: 2px; }
code { font-family: var(--mono); font-size: .86em; background: var(--code-bg); padding: .08em .35em; border-radius: 4px; }
h1 { font-family: var(--cond); font-size: clamp(30px, 5vw, 44px); font-weight: 700; letter-spacing: -.02em; line-height: 1.15; margin: 0 0 8px; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 4px; }
main { max-width: 1000px; margin: 0 auto; }
.top { position: sticky; top: 0; z-index: 5; margin: 0 -16px; padding: 10px 16px; display: flex; gap: 12px; align-items: center; background: color-mix(in srgb, var(--bg) 88%, transparent); backdrop-filter: blur(8px); border-bottom: 1px solid var(--line); }
.brand { font-family: var(--cond); font-weight: 700; font-size: 17px; }
.meta { color: var(--muted); font-size: 13px; }
.spacer { flex: 1; }
.hero { padding-top: 28px; }
.totals { font-size: 17px; margin: 0 0 8px; }
.sources { list-style: none; padding: 0; margin: 0 0 20px; font-size: 13px; color: var(--muted); }
.sources li { margin: 2px 0; }
.controls { position: sticky; top: 49px; z-index: 4; background: var(--bg); padding: 10px 0; border-bottom: 1px solid var(--line); display: grid; gap: 8px; margin-bottom: 16px; }
.l { font-size: 11.5px; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); }
input[type="search"] { font: 15px var(--sans); width: 100%; padding: 8px 12px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); color: var(--ink); }
.chips { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.chips .l { min-width: 48px; }
.chip { font: 500 12.5px var(--sans); border: 1px solid var(--line); background: var(--surface); color: var(--ink); border-radius: 999px; padding: 3px 10px; cursor: pointer; }
.chip[aria-pressed="true"] { background: var(--accent); border-color: var(--accent); color: var(--surface); }
#shown { margin: 0; }
.feature { background: var(--surface); border: 1px solid var(--line); border-radius: 10px; margin: 10px 0; }
.feature > summary { cursor: pointer; padding: 10px 14px; display: flex; flex-wrap: wrap; gap: 4px 12px; align-items: baseline; }
.ft { font-family: var(--cond); font-weight: 600; font-size: 17px; }
.fc, .fm { color: var(--muted); font-size: 13px; }
.fm:empty { display: none; }
.fl { margin-left: auto; font-size: 13px; display: flex; gap: 10px; }
.feature .body { padding: 0 14px 12px; }
.empty { color: var(--muted); font-size: 13.5px; margin: 0; }
.tablewrap { overflow-x: auto; border: 1px solid var(--line); border-radius: 8px; }
table { border-collapse: collapse; width: 100%; font-size: 13.5px; }
th, td { text-align: left; padding: 6px 10px; border-bottom: 1px solid var(--line); vertical-align: top; }
thead th { font-weight: 600; font-size: 11.5px; text-transform: uppercase; letter-spacing: .05em; color: var(--muted); background: var(--sunk); }
tr:last-child td { border-bottom: 0; }
tr.file th { font-weight: 500; font-size: 12.5px; background: var(--sunk); word-break: break-all; }
tr.file .kind, .st { font-family: var(--mono); font-size: 11.5px; padding: 1px 6px; border-radius: 4px; white-space: nowrap; }
tr.file .kind { background: var(--accent-soft); color: var(--accent); margin-right: 6px; }
tr.file .about { display: block; color: var(--muted); font-weight: 400; word-break: normal; }
td.name a { color: var(--ink); text-decoration: none; overflow-wrap: anywhere; }
td.name a:hover { color: var(--accent); text-decoration: underline; }
.msg { font-family: var(--mono); font-size: 12px; color: var(--no); white-space: pre-wrap; overflow-wrap: anywhere; margin-top: 4px; }
td.dur { white-space: nowrap; color: var(--muted); text-align: right; }
.st-passed { background: var(--ok-soft); color: var(--ok); }
.st-failed { background: var(--no-soft); color: var(--no); font-weight: 600; }
.st-skipped, .st-todo { background: var(--sunk); color: var(--muted); }
.st-not_run { background: var(--warn-soft); color: var(--warn); }
.issues { margin-top: 24px; font-size: 13.5px; }
.issue { margin: 6px 0; }
.issue summary { cursor: pointer; color: var(--muted); }
.issue ul { margin: 6px 0; padding-left: 20px; overflow-wrap: anywhere; }
@media (max-width: 480px) {
  .fl { margin-left: 0; }
  th, td { padding: 6px 8px; }
}`;

// The page script. Renders only from #catalog-data, with textContent (never innerHTML) for data.
const JS = `(() => {
  'use strict';
  const data = JSON.parse(document.getElementById('catalog-data').textContent);
  const q = document.getElementById('q');
  const shown = document.getElementById('shown');
  const chips = [...document.querySelectorAll('.chip')];
  const files = new Map(data.files.map((f) => [f.file, f]));
  const hay = data.tests.map((t) => [t.fullTitle, t.name, t.file, t.tag, t.kind].join('\\n').toLowerCase());
  const state = { q: '', kind: new Set(), status: new Set() };

  const el = (tag, attrs, ...kids) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) if (v !== null && v !== undefined) e.setAttribute(k, String(v));
    for (const k of kids) if (k !== null && k !== undefined) e.append(k);
    return e;
  };

  const readHash = () => {
    const p = new URLSearchParams(location.hash.slice(1));
    const set = (key) => new Set((p.get(key) || '').split(',').filter(Boolean));
    state.q = p.get('q') || '';
    state.kind = set('kind');
    state.status = set('status');
  };
  const writeHash = () => {
    const p = new URLSearchParams();
    if (state.q) p.set('q', state.q);
    if (state.kind.size) p.set('kind', [...state.kind].join(','));
    if (state.status.size) p.set('status', [...state.status].join(','));
    const h = p.toString();
    history.replaceState(null, '', location.pathname + location.search + (h ? '#' + h : ''));
  };

  const matches = (i) => {
    const t = data.tests[i];
    if (state.kind.size && !state.kind.has(t.kind)) return false;
    if (state.status.size && !state.status.has(t.status)) return false;
    const terms = state.q.toLowerCase().split(/\\s+/).filter(Boolean);
    return terms.every((term) => hay[i].includes(term));
  };

  const table = (list) => {
    const body = el('tbody');
    let current = null;
    for (const t of list) {
      if (t.file !== current) {
        current = t.file;
        const f = files.get(t.file);
        const about = [f && f.description, f && f.plan !== undefined ? 'plan(' + f.plan + ')' : null].filter(Boolean);
        body.append(
          el('tr', { class: 'file' },
            el('th', { colspan: 3, scope: 'colgroup' },
              el('span', { class: 'kind' }, t.kind),
              el('a', { href: '../../../' + encodeURI(t.file) }, t.file),
              about.length ? el('span', { class: 'about' }, about.join(' · ')) : null)));
      }
      const name = el('td', { class: 'name' }, el('a', { href: t.href }, t.fullTitle || t.name));
      if (t.message) name.append(el('div', { class: 'msg' }, t.message));
      body.append(
        el('tr', null, name,
          el('td', null, el('span', { class: 'st st-' + t.status }, t.label)),
          el('td', { class: 'dur' }, t.dur)));
    }
    const head = el('tr', null, el('th', { scope: 'col' }, 'Test'), el('th', { scope: 'col' }, 'Status'),
      el('th', { scope: 'col' }, 'Duration'));
    return el('div', { class: 'tablewrap' }, el('table', null, el('thead', null, head), body));
  };

  const render = () => {
    if (q.value !== state.q) q.value = state.q;
    for (const c of chips) {
      const on = c.dataset.kind ? state.kind.has(c.dataset.kind) : state.status.has(c.dataset.status);
      c.setAttribute('aria-pressed', String(on));
    }
    const filtering = Boolean(state.q || state.kind.size || state.status.size);
    const byTag = new Map(data.features.map((f) => [f.tag, []]));
    let count = 0;
    data.tests.forEach((t, i) => {
      if (!matches(i)) return;
      count++;
      byTag.get(t.tag).push(t);
    });
    for (const f of data.features) {
      const d = document.getElementById('f-' + f.tag);
      const list = byTag.get(f.tag);
      d.querySelector('.body').replaceChildren(
        list.length ? table(list) : el('p', { class: 'empty' }, f.counts.total ? 'No test matches.' : 'No tests yet.'));
      d.querySelector('.fm').textContent = filtering ? list.length + ' shown' : '';
      d.hidden = filtering && !list.length;
      d.open = list.length > 0;
    }
    shown.textContent = filtering
      ? count + ' of ' + data.tests.length + ' tests match'
      : data.tests.length + ' tests in ' + data.features.filter((f) => f.counts.total).length + ' features';
  };

  q.addEventListener('input', () => {
    state.q = q.value;
    writeHash();
    render();
  });
  q.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && q.value) {
      state.q = '';
      writeHash();
      render();
    }
  });
  for (const c of chips) {
    c.addEventListener('click', () => {
      const set = c.dataset.kind ? state.kind : state.status;
      const value = c.dataset.kind || c.dataset.status;
      if (set.has(value)) set.delete(value);
      else set.add(value);
      writeHash();
      render();
    });
  }
  document.addEventListener('keydown', (e) => {
    const t = e.target;
    const typing = t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
    if (e.key === '/' && !typing && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      q.focus();
      q.select();
    }
  });
  window.addEventListener('hashchange', () => {
    readHash();
    render();
  });
  readHash();
  render();
})();`;
