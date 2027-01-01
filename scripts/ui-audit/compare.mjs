// Pure comparison of page-audit findings against a committed baseline (no Playwright, no I/O).
//
// A finding is keyed `page|viewport|kind|label`; its value is a count. The gate fails on NEW problems only:
// a key absent from the baseline, or a count above the baseline's. Improvements and stale baseline entries are reported, never failing.
//
// Noise rules: `truncated` (ellipsis) is intentional and dropped; page title/h1/height are context only; digits in labels
// collapse to `#` so relative times and counters do not churn keys; overlap pairs are sorted so a/b order is irrelevant;
// an overlap with a table cell is keyed without the cell's text (it depends on which row sits there); labels are already cut at 60 characters by detect.js. detect.js caps its lists at 30-40 entries, so a page with more
// than that saturates (a count can never exceed the cap, which also bounds baseline noise).

// Hex-and-dash runs that contain a digit (UUIDs, also the ones cut short by the 60-character label limit) are ids: they change when the seed is rebuilt.
const ID_RUN = /(?<![0-9a-z])(?=[0-9a-f-]*\d)[0-9a-f]{1,12}(?:-[0-9a-f]{0,12}){2,}(?![0-9a-z])/gi;
// A bare hex token with both a digit and a letter (a UUID cut at the label limit, an id without dashes) is an id too.
const HEX_TOKEN = /(?<![0-9a-z])(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{3,}(?![0-9a-z])/gi;
const squash = (s) => String(s).replace(ID_RUN, '#').replace(HEX_TOKEN, '#').replace(/\d+/g, '#');
// A UUID in a route (table, workflow) changes when the seed is rebuilt: key the page by `:id`.
export const stablePage = (p) => String(p).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':id');
// A table cell's text is whichever row sits under the other element that night: key an overlap by the cell, not its text.
const cellOnly = (label) => String(label).replace(/^((?:td|th)(?:#\S*)?(?:\[[^\]]*\])?) ".*"$/, '$1');
const num = (n) => (Number.isFinite(+n) ? +n : 0);

/**
 * The baseline file the audit is compared against (and that --update rewrites): baseline.json, for the T1 core stack the PR job and the
 * nightly both audit. ci.sh sets E2E_TIER.
 * @param {string | undefined} tier
 */
export function baselineFileName(tier) {
  const t = (tier ?? '').trim().toLowerCase();
  if (t === '' || t === 't1') return 'baseline.json';
  throw new Error(`page audit: unknown tier '${tier}' (expected t1)`);
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/**
 * The page part of a key. With `maskWs`, the workspace slug the audit crawled (`row.ws`, a whole path segment: `/w/<slug>/...`,
 * `<app>:/<slug>/...`) becomes `{ws}`; every other segment stays as it is.
 * @param {Record<string, any>} row
 */
export function pageKey(row, maskWs = false) {
  const p = stablePage(row.page);
  return maskWs && row.ws ? p.replace(new RegExp(`(?<=[:/])${escapeRe(String(row.ws))}(?=[/#]|$)`, 'g'), '{ws}') : p;
}

/** @param {Array<Record<string, any>>} rows one detect.js result per page/viewport (dialog) with `page`, `viewport` and `ws` added */
export function normalise(rows, { maskWs = false } = {}) {
  const counts = new Map();
  const add = (row, kind, label, n = 1) => {
    if (n <= 0) return;
    const key = `${pageKey(row, maskWs)}|${row.viewport}|${kind}|${kind === 'offScaleFont' ? label : squash(label)}`;
    counts.set(key, (counts.get(key) ?? 0) + n);
  };
  for (const row of rows) {
    if (row.error) {
      add(row, 'auditError', 'evaluate');
      continue;
    }
    if (num(row.pageOverflowX) > 0) add(row, 'pageOverflowX', 'page');
    add(row, 'smallTargets', 'all', num(row.smallTargets));
    add(row, 'tinyFont', 'all', num(row.tinyFont));
    for (const [px, n] of Object.entries(row.offScaleFont ?? {})) add(row, 'offScaleFont', `${px}px`, num(n));
    for (const c of row.clipped ?? []) add(row, 'clipped', c.el);
    for (const h of row.headerCollisions ?? []) add(row, 'headerCollisions', h.th);
    for (const o of row.overlaps ?? []) add(row, 'overlaps', [cellOnly(o.a), cellOnly(o.b)].sort().join(' x '));
    for (const l of row.offscreen ?? []) add(row, 'offscreen', l);
    if (row.axe === null) add(row, 'auditError', 'axe');
    for (const v of row.axe ?? []) for (const t of v.targets) add(row, 'axe', `${v.id} ${t}`.slice(0, 120));
  }
  return Object.fromEntries([...counts].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** The page|viewport identifiers audited (including pages with no findings), sorted and unique. @param {Array<Record<string, any>>} rows */
export function snapshotIds(rows, { maskWs = false } = {}) {
  return [...new Set(rows.map((r) => `${pageKey(r, maskWs)}|${r.viewport}`))].sort();
}

/** Snapshots the baseline expects that this run did not produce: a page that vanished must fail, not read as an improvement. */
export function missingSnapshots(currentIds, baselineIds = []) {
  const have = new Set(currentIds);
  return baselineIds.filter((id) => !have.has(id));
}

/** @param {Record<string, number>} current @param {Record<string, number>} baseline */
export function diffAgainstBaseline(current, baseline) {
  const newProblems = [], improvements = [], stale = [];
  for (const [key, count] of Object.entries(current)) {
    const base = baseline[key] ?? 0;
    if (count > base) newProblems.push({ key, count, baseline: base });
    else if (count < base) improvements.push({ key, count, baseline: base });
  }
  for (const key of Object.keys(baseline)) if (!(key in current)) stale.push(key);
  newProblems.sort((a, b) => (a.key < b.key ? -1 : 1));
  improvements.sort((a, b) => (a.key < b.key ? -1 : 1));
  stale.sort();
  return { ok: newProblems.length === 0, newProblems, improvements, stale };
}

/**
 * The small touch targets behind the smallTargets counts that are NEW problems, one line per baseline key, so the CI log names
 * them (the audit's artifact upload can be unavailable). Names are context only: no baseline key or count depends on them.
 */
export function smallTargetNames(rows, newProblems, { maskWs = false } = {}) {
  const failing = new Set(newProblems.map((p) => p.key));
  return rows.flatMap((row) => {
    const key = `${pageKey(row, maskWs)}|${row.viewport}|smallTargets|all`;
    return failing.has(key) && row.smallTargetEls?.length ? [`${key}: ${row.smallTargetEls.join('; ')}`] : [];
  });
}

/** Counts per kind (third key segment), biggest first. */
export function byKind(entries) {
  const out = {};
  for (const [key, n] of Object.entries(entries)) {
    const kind = key.split('|')[2];
    out[kind] = (out[kind] ?? 0) + 1 * (n > 0);
  }
  return out;
}

/**
 * Element names come from the page under audit, so they are untrusted text in a markdown job summary: no stray backtick (it would
 * end the code span), and a zero-width space after the characters that start a link, image, mention or html tag.
 */
function inertText(text) {
  return text.replace(/[`<>\[\]()!@|]/g, (c) => (c === '`' ? "'" : `${c}\u200b`));
}

export function renderMarkdown(diff, meta = {}) {
  const line = (e) => `- \`${e.key}\`: ${e.baseline} -> ${e.count}`;
  const sec = (title, items, f) => `\n## ${title} (${items.length})\n${items.length ? items.map(f).join('\n') : '_none_'}\n`;
  return [
    `# UI page audit: ${diff.ok && !meta.missing?.length ? 'PASS' : 'FAIL'}`,
    meta.pages != null ? `\n${meta.pages} page/viewport/dialog snapshots audited.` : '',
    sec('New problems', diff.newProblems, line),
    sec('Improvements', diff.improvements, line),
    sec('Stale baseline entries', diff.stale, (k) => `- \`${k}\``),
    meta.smallTargetNames?.length ? sec('Small targets', meta.smallTargetNames, (l) => { const i = l.indexOf(': '); return `- \`${l.slice(0, i)}\`: \`${inertText(l.slice(i + 2))}\``; }) : '',
    meta.missing?.length ? sec('Snapshots missing from this run (a page was not audited)', meta.missing, (k) => `- \`${k}\``) : '',
    diff.ok && !meta.missing?.length ? '' : '\nFix the layout problem. Only if the finding is intended, run `npm run audit:ui:update` and review the baseline.json diff in the PR.',
  ].join('\n') + '\n';
}
