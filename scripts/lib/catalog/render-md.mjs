// Markdown renderer for the test catalog: one `docs/testing/catalog/<tag>.md` per feature tag (02-interfaces §9).
//
// Output is a pure function of the MergedCatalog (results.mjs): no clock, no environment. The only timestamps are
// the `lastRun` of the result files that contributed to the tag, so regenerating with the same inputs is
// byte-identical. Files are sorted by path, tests within a file by line (pgTAP assertions, which have no line, keep
// their TAP order), so the order the catalog lists them in does not matter.
//
// Format decisions:
//   - Status labels: `passed`, `FAILED`, `skipped`, `todo`, `not run`. A row that stands for several result cases
//     (an `each` template, or a pgTAP description asserted more than once) adds its counts: `passed (12/12)`
//     (cases that did not fail / cases), `FAILED (1/12 failed)`, `skipped (12)`.
//   - The counts table keeps the six columns `Kind | Tests | Passed | Failed | Skipped | Not run`. A `todo` test is
//     counted under Skipped (it is declared but not written, and runners report it as skipped), so the columns add
//     up to Tests; a note under the table says how many of the skipped are todo. It is never counted as not run.

import { KINDS } from './scan.mjs';

/**
 * @typedef {import('./results.mjs').MergedCatalog} MergedCatalog
 * @typedef {import('./results.mjs').MergedTest} MergedTest
 * @typedef {import('./results.mjs').StatusCounts} StatusCounts
 */

const LABELS = { passed: 'passed', failed: 'FAILED', skipped: 'skipped', todo: 'todo', not_run: 'not run' };

/**
 * The status as shown in the catalog (Markdown and HTML).
 * @param {MergedTest} t
 * @returns {string}
 */
export function statusLabel(t) {
  const label = LABELS[t.status];
  if (!(t.each || t.count > 1) || t.count === 0) return label;
  if (t.status === 'passed') return `${label} (${t.count - t.failed}/${t.count})`;
  if (t.status === 'failed') return `${label} (${t.failed}/${t.count} failed)`;
  if (t.status === 'skipped') return `${label} (${t.count})`;
  return label;
}

/**
 * `—` when unknown; `0.4 ms` under 10 ms, `12 ms` under a second, else `1.23 s`.
 * @param {number | null} ms
 */
export function formatDuration(ms) {
  if (ms === null || ms === undefined) return '—';
  if (ms < 10) return `${Math.round(ms * 10) / 10} ms`;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Tests sorted by file path, then line (stable: pgTAP rows keep their TAP order).
 * @param {MergedTest[]} tests
 * @returns {MergedTest[]}
 */
export function sortTests(tests) {
  return tests
    .map((t, i) => ({ t, i }))
    .sort((a, b) => cmp(a.t.file, b.t.file) || (a.t.line ?? 0) - (b.t.line ?? 0) || a.i - b.i)
    .map((x) => x.t);
}

/**
 * Counts in the table's columns (todo folded into skipped).
 * @param {MergedTest[]} tests
 */
function tableCounts(tests) {
  const c = { total: tests.length, passed: 0, failed: 0, skipped: 0, not_run: 0, todo: 0 };
  for (const t of tests) {
    if (t.status === 'todo') {
      c.todo++;
      c.skipped++;
    } else c[t.status]++;
  }
  return c;
}

/**
 * Text safe for a Markdown table cell or list item: one line, pipes and inline markup escaped, `<` as `&lt;`.
 * @param {string} s
 */
export function mdText(s) {
  return String(s)
    .replace(/\r\n?|\n|\u2028|\u2029/g, ' ')
    .replace(/[\\`*[\]|]/g, '\\$&')
    .replace(/</g, '&lt;');
}

/** @param {string} file */
const fileHref = (file) => `../../../${encodeURI(file).replace(/[()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;

/**
 * `docs/testing/catalog/<tag>.md`.
 * @param {string} tag
 * @param {MergedCatalog} catalog
 * @returns {string}
 */
export function renderFeatureMd(tag, catalog) {
  const tests = sortTests(catalog.tests.filter((t) => t.tag === tag));
  const out = [
    `# Tests: ${tag}`,
    '',
    `Feature: [${tag}](../../reference/features/${tag}.md) · All features: [index](index.html)`,
    '',
  ];
  if (!tests.length) {
    out.push('No tests yet.');
    return `${out.join('\n')}\n`;
  }

  const used = new Set(tests.map((t) => t.source).filter(Boolean));
  const sources = [...catalog.sources].filter((s) => used.has(s.source)).sort((a, b) => cmp(a.source, b.source));
  out.push(
    sources.length
      ? `Results: ${sources.map((s) => `\`${s.source}\` (last run ${s.lastRun})`).join(', ')}.`
      : 'Results: none read; every test is not run.',
    '',
  );

  out.push('| Kind | Tests | Passed | Failed | Skipped | Not run |', '| --- | ---: | ---: | ---: | ---: | ---: |');
  const row = (label, c) => `| ${label} | ${c.total} | ${c.passed} | ${c.failed} | ${c.skipped} | ${c.not_run} |`;
  const kinds = [...new Set(tests.map((t) => t.kind))].sort((a, b) => KINDS.indexOf(a) - KINDS.indexOf(b));
  for (const kind of kinds) out.push(row(kind, tableCounts(tests.filter((t) => t.kind === kind))));
  const total = tableCounts(tests);
  out.push(row('**Total**', total));
  if (total.todo) out.push('', `Skipped includes ${total.todo} todo.`);

  const meta = new Map(catalog.files.map((f) => [f.file, f]));
  const files = [...new Set(tests.map((t) => t.file))];
  for (const file of files) {
    const rows = tests.filter((t) => t.file === file);
    out.push('', `## ${rows[0].kind} · [${mdText(file)}](${fileHref(file)})`, '');
    const f = meta.get(file);
    const about = [f?.description ? mdText(f.description) : null, f?.plan !== undefined ? `\`plan(${f.plan})\`` : null];
    if (about.some(Boolean)) out.push(about.filter(Boolean).join(' · '), '');
    out.push('| Test | Status | Duration |', '| --- | --- | ---: |');
    for (const t of rows) out.push(`| ${mdText(t.fullTitle || t.name)} | ${statusLabel(t)} | ${formatDuration(t.durationMs)} |`);
    const failures = rows.filter((t) => t.status === 'failed' && t.message);
    if (failures.length) {
      out.push('', 'Failures:', '');
      for (const t of failures) out.push(`- ${mdText(t.fullTitle || t.name)}: ${mdText(clip(t.message))}`);
    }
  }
  return `${out.join('\n')}\n`;
}

/** First 300 characters of a failure message. @param {string} s */
function clip(s) {
  return s.length > 300 ? `${s.slice(0, 300)}…` : s;
}
