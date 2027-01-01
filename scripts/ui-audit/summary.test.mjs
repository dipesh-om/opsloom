import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { LOG_CAP, capLines, crawlFailureSummary, totalsLine } from './summary.mjs';

describe('[platform] page audit log summary', () => {
  test('capLines keeps short text and cuts a long one to the cap, saying how many lines it left out', () => {
    assert.equal(capLines('a\nb', 5), 'a\nb');
    const long = Array.from({ length: 100 }, (_, i) => `line ${i}`).join('\n');
    const cut = capLines(long).split('\n');
    assert.equal(cut.length, LOG_CAP);
    assert.equal(cut[0], 'line 0');
    assert.match(cut.at(-1), /^\.\.\. 41 more lines/);
  });

  test('the totals line carries the four numbers, retries default to 0', () => {
    assert.equal(totalsLine({ pages: 372, newProblems: 2, missing: 0, retries: 1 }), 'page audit totals: 372 pages audited, 2 new problems, 0 snapshots missing, 1 retried after a 5xx or 429');
    assert.match(totalsLine({ pages: 1, newProblems: 0, missing: 0 }), /0 retried/);
  });

  test('a crawl failure names the app, the snapshots taken, the last page and viewport, and the log folder', () => {
    const text = crawlFailureSummary({ retries: 2, apps: { builder: { snapshots: 40, last: { page: 'builder:/account/security', viewport: 'phone' } }, ops: { snapshots: 0, last: null } } }, '.test-results/ui-audit');
    assert.match(text, /builder: 40 snapshots taken, last page builder:\/account\/security at phone/);
    assert.match(text, /ops: 0 snapshots taken, last page none/);
    assert.match(text, /2 pages retried/);
    assert.match(text, /service logs: \.test-results\/ui-audit/);
  });

  test('a missing progress file says no page was reached and still ends with the retries line', () => {
    for (const p of [null, {}, { apps: {} }]) assert.match(crawlFailureSummary(p), /no page was reached[\s\S]*0 pages retried/);
  });

  test('a long app list is capped', () => {
    const apps = Object.fromEntries(Array.from({ length: 90 }, (_, i) => [`a${i}`, { snapshots: i, last: null }]));
    assert.equal(crawlFailureSummary({ apps }).split('\n').length, LOG_CAP);
  });
});
