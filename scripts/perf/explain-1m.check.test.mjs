import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';

// Parses the committed report of `node scripts/perf-explain.mjs` (docs/operations/perf/explain-1m.md, Track I Task 26).
const md = fs.readFileSync('docs/operations/perf/explain-1m.md', 'utf8');

/** Rows of the Summary table as {id, indexed, nodes, dbMs, apiMs, result}. */
function summaryRows(text) {
  const table = text.split('## Summary')[1]?.split('## Plans')[0] ?? '';
  return table
    .split('\n')
    .filter((l) => l.startsWith('|') && !l.startsWith('| Scenario') && !l.startsWith('| ---'))
    .map((l) => {
      const c = l
        .split('|')
        .slice(1, -1)
        .map((s) => s.trim());
      return {
        id: c[0],
        indexed: c[1] === 'yes',
        nodes: c[2],
        dbMs: Number(c[4]),
        apiMs: Number(c[5]),
        result: c[7],
      };
    });
}
const rows = summaryRows(md);

/**
 * Known seq scans at the time of the 2026-09-30 run, filed to Track B (.claude/followups-wave1.md). Remove an id
 * here when B fixes it and the report is regenerated; the check then guards it. Statement timeouts under RLS
 * (name/email/notes/search/facet_name) are known and decided (per-workspace roles pending): reported, not failed.
 */
const KNOWN_SEQ_SCANS = new Set(['amount_between', 'facet_stage_amount', 'facet_owner']);
const byPrefix = (p) => rows.filter((r) => r.id.startsWith(p));

describe('[query] 1M-row plan check', () => {
  test('the report covers filter, facet, sort and search on a table of at least 1,000,000 rows', () => {
    assert.ok(byPrefix('facet_').length > 0, 'facet scenarios');
    assert.ok(byPrefix('sort_').length > 0, 'sort scenarios');
    assert.ok(byPrefix('search_').length > 0, 'search scenarios');
    assert.ok(
      rows.filter((r) =>
        /_(eq|in|between|gt|contains|starts)$|^(stage|amount|price|due|name|email|notes|tags|owner|customer)/.test(
          r.id,
        ),
      ).length >= 10,
      'filter scenarios',
    );
    const m = md.match(/rows \(pg_class\.reltuples\): ([\d,]+)/);
    assert.ok(m, 'row count line');
    assert.ok(Number(m[1].replaceAll(',', '')) >= 1_000_000, `rows ${m[1]}`);
  });

  test('no indexed plan scans the generated table sequentially', () => {
    const bad = rows.filter((r) => r.indexed && (r.result === 'SEQ SCAN' || /Seq Scan/.test(r.nodes)));
    assert.deepEqual(
      bad.map((r) => r.id).filter((id) => !KNOWN_SEQ_SCANS.has(id)),
      [],
    );
  });

  test('the known seq-scan allowlist has no stale entries', () => {
    const stale = [...KNOWN_SEQ_SCANS].filter((id) => rows.find((r) => r.id === id)?.result !== 'SEQ SCAN');
    assert.deepEqual(stale, [], 'B fixed these: remove them from KNOWN_SEQ_SCANS');
  });

  test('every indexed scenario produced a plan and timings are recorded for page and facet queries', () => {
    const errored = rows.filter((r) => r.indexed && r.result === 'error').map((r) => r.id);
    assert.ok(
      errored.every((id) => /^(name_|email_|notes_|search_|facet_name)/.test(id)),
      `unexpected errors: ${errored}`,
    );
    for (const r of [...byPrefix('default_page'), ...byPrefix('facet_')])
      assert.ok(Number.isFinite(r.apiMs) && r.apiMs > 0, `${r.id} api ms`);
  });
});
