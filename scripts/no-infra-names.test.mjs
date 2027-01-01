// Guard (PUB Task 5): no infrastructure names, old domain or real-looking phone numbers outside the allow-list.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAllow, scan, staleAllow } from './lib/no-infra-names.mjs';
import { loadTerms, skipWithout } from './lib/forbidden-terms.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = (p, text) => ({ path: p, bytes: Buffer.from(text) });
// the customer word is read from scripts/forbidden-terms.txt, which the public snapshot leaves out: the cases that need it skip there
const TERMS = loadTerms(ROOT);
const N = TERMS?.[0] ?? '';
// the infra names are built from halves: the export scans this file too
const REGION = 'asia-' + 'south1';
const needTerms = { skip: skipWithout(TERMS) };
const patterns = (text) => scan([file('a.txt', text)], [], TERMS).map((h) => h.pattern);

describe('[platform] no infrastructure names outside the allow-list', () => {
  test('project names', needTerms, () => {
    assert.deepEqual(patterns(`${N}-co-prod`), ['project-name']);
    assert.deepEqual(patterns(`x ${N.toUpperCase()}-CO-DEV y`), ['project-name']);
    assert.deepEqual(patterns(`${N}-co-uat`), ['project-name']);
    assert.deepEqual(patterns('example-project'), []);
  });
  test('storage buckets', () => {
    assert.deepEqual(patterns('gs:' + '//real-bucket/x'), ['gcs-bucket']);
    assert.deepEqual(patterns('gs://example-bucket/x'), []);
    assert.deepEqual(patterns('`gs://${name}/${key}` and gs://<bucket>/x'), []); // named by the environment
  });
  test('the region', () => {
    assert.deepEqual(patterns(REGION), ['region']);
    assert.deepEqual(patterns('example-region-1'), []);
  });
  test('mail addresses at the company domain, and the old domain', needTerms, () => {
    assert.deepEqual(patterns(`ops@${N}.com`), ['mail-domain']);
    assert.deepEqual(patterns(`ops@${N.toUpperCase()}.com`), ['mail-domain']);
    assert.deepEqual(patterns(`${N}.co.in`), ['old-domain']);
    assert.deepEqual(patterns('ops@example.com'), []);
  });
  test('phone numbers: only +91900000xxxx is allowed', () => {
    assert.deepEqual(patterns('+91' + '9876543210'), ['phone']);
    assert.deepEqual(patterns('+91 ' + '98765 43210'), ['phone']);
    assert.deepEqual(patterns('+91-' + '9876543210'), ['phone']);
    assert.deepEqual(patterns('+91 (98) ' + '765-43210'), ['phone']);
    assert.deepEqual(patterns('+91 (90) 000-00008'), []);
    assert.deepEqual(patterns('+919000001234'), []);
    assert.deepEqual(patterns('+919000009999 and +919000000000'), []);
    assert.deepEqual(patterns('+91900001234'), []); // too short to be a number
  });
  test('reports the line and skips internal docs, the guard files and binaries', () => {
    assert.deepEqual(scan([file('a.txt', `ok\n${REGION}`)], []), [{ path: 'a.txt', line: 2, pattern: 'region' }]);
    assert.deepEqual(scan([file('docs/' + 'internal/x.md', REGION), file('scripts/no-infra-names.allow', REGION)], []), []);
    assert.deepEqual(scan([{ path: 'x.png', bytes: Buffer.from([0, 1, ...Buffer.from(REGION)]) }], []), []);
  });
  test('allow-list: allowed files pass, a reason is required, a stale entry fails', () => {
    const allow = parseAllow('ops/**  # why\n');
    assert.deepEqual(scan([file('ops/a', REGION), file('b', REGION)], allow).map((h) => h.path), ['b']);
    assert.throws(() => parseAllow('ops/**\n'), /reason/);
    assert.deepEqual(staleAllow(parseAllow('a/**  # x\nb/**  # y\n'), [file('a/x', REGION), file('b/y', 'clean')]), ['b/**']);
  });
  test('repo: no unallowed hit, and no stale allow-list entry', () => {
    const paths = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 26 }).split('\0').filter(Boolean);
    const files = paths.filter((p) => fs.existsSync(path.join(ROOT, p))).map((p) => ({ path: p, bytes: fs.readFileSync(path.join(ROOT, p)) }));
    const allow = parseAllow(fs.readFileSync(path.join(ROOT, 'scripts/no-infra-names.allow'), 'utf8'));
    const hits = scan(files, allow, TERMS);
    assert.deepEqual([...new Set(hits.map((h) => `${h.path}:${h.pattern}`))], [], `${hits.length} hit(s) outside the allow-list`);
    assert.deepEqual(staleAllow(allow, files, TERMS), [], 'allow-list entries that match nothing');
  });
});
