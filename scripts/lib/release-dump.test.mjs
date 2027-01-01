import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { assertReleaseCheckout, buildReleaseManifest, checkReleaseDump, releaseDir, retainReleases } from './release-dump.mjs';

const SHA = 'a'.repeat(40);
const H64 = 'b'.repeat(64);
const F64 = 'c'.repeat(64);
const manifest = () => buildReleaseManifest({
  sha: SHA,
  world: 'demo',
  snapshot: { key: 'd'.repeat(64), builtAt: '2026-10-21T00:00:00.000Z', buildSeconds: 420, counts: { 'public.workspaces': 2, 'identity.sessions': 0, 'public.rate_buckets': 0, 'identity.jwks': 0 } },
  dumpSha256: H64,
  filesSha256: F64,
  schema: { fingerprint: 'e'.repeat(64), lineCount: 1200 },
  boxUrls: { platform: 'http://127.0.0.1:55703', mocks: 'http://127.0.0.1:55704', builder: 'http://127.0.0.1:55701', ops: 'http://127.0.0.1:55702' },
});
const good = (over = {}) => ({ manifest: manifest(), sha: SHA, dumpSha256: H64, filesSha256: F64, restoreList: '; Archive\n1234; 2615 2200 SCHEMA - public owner\n', ...over });

let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'relcache-')); process.env.SEED_CACHE_DIR = root; });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); delete process.env.SEED_CACHE_DIR; });

describe('[platform] release dump', () => {
  test('releaseDir refuses a short or uppercase sha', () => {
    assert.equal(releaseDir(SHA), path.join(root, 'release', SHA));
    assert.throws(() => releaseDir('abc123'), /40 lowercase hex/);
    assert.throws(() => releaseDir('A'.repeat(40)), /40 lowercase hex/);
    assert.throws(() => releaseDir('../'.padEnd(40, 'a')), /40 lowercase hex/);
  });

  test('assertReleaseCheckout refuses a dirty tree and a head that is not the sha', () => {
    assert.doesNotThrow(() => assertReleaseCheckout({ head: SHA, sha: SHA, dirty: false }));
    assert.throws(() => assertReleaseCheckout({ head: 'f'.repeat(40), sha: SHA, dirty: false }), new RegExp(`release dump: HEAD is ${'f'.repeat(40)}, not ${SHA}`));
    assert.throws(() => assertReleaseCheckout({ head: SHA, sha: SHA, dirty: true }), /release dump: the worktree has changes/);
  });

  test('checkReleaseDump is empty for a matching manifest', () => {
    assert.deepEqual(checkReleaseDump(good()), []);
  });

  test('checkReleaseDump names a sha mismatch, a dump sha256 mismatch and a files sha256 mismatch', () => {
    const problems = checkReleaseDump(good({ sha: 'f'.repeat(40), dumpSha256: '0'.repeat(64), filesSha256: '1'.repeat(64) }));
    assert.equal(problems.length, 3);
    assert.ok(problems.some((p) => /^manifest sha a+ is not the release f+$/.test(p)));
    assert.ok(problems.some((p) => /^db\.dump sha256 0+ differs from the manifest/.test(p)));
    assert.ok(problems.some((p) => /^files\.tar sha256 1+ differs from the manifest/.test(p)));
  });

  test('checkReleaseDump refuses a dump listing schema wb_stack', () => {
    const problems = checkReleaseDump(good({ restoreList: '1; 2615 2200 SCHEMA - wb_stack postgres\n' }));
    assert.equal(problems.length, 1);
    assert.match(problems[0], /wb_stack/);
  });

  test('checkReleaseDump refuses nonzero counts for identity.sessions, public.rate_buckets or identity.jwks', () => {
    for (const t of ['identity.sessions', 'public.rate_buckets', 'identity.jwks']) {
      const m = manifest();
      m.counts[t] = 3;
      const problems = checkReleaseDump(good({ manifest: m }));
      assert.equal(problems.length, 1);
      assert.match(problems[0], new RegExp(t.replace('.', '\\.')));
    }
  });

  test('checkReleaseDump fails closed on missing counts or a missing table key', () => {
    const noCounts = manifest();
    delete noCounts.counts;
    assert.match(checkReleaseDump(good({ manifest: noCounts })).join('\n'), /identity\.sessions .*missing/);
    const noKey = manifest();
    delete noKey.counts['identity.jwks'];
    const problems = checkReleaseDump(good({ manifest: noKey }));
    assert.equal(problems.length, 1);
    assert.match(problems[0], /identity\.jwks .*missing/);
  });

  test('the release manifest carries the snapshot head and build seconds and its own releaseSeconds', () => {
    const m = buildReleaseManifest({ sha: SHA, world: 'demo', snapshot: { key: 'd'.repeat(64), builtAt: 'x', buildSeconds: 420, head: SHA, counts: {} }, releaseSeconds: 700, dumpSha256: H64, filesSha256: F64, schema: { fingerprint: 'e'.repeat(64), lineCount: 1 }, boxUrls: {} });
    assert.equal(m.head, SHA);
    assert.equal(m.buildSeconds, 420);
    assert.equal(m.releaseSeconds, 700);
  });

  test('manifest without schema fingerprint is refused', () => {
    const m = manifest();
    delete m.schema;
    assert.match(checkReleaseDump(good({ manifest: m })).join('\n'), /schema fingerprint/);
    assert.match(checkReleaseDump(good({ manifest: null })).join('\n'), /no manifest/);
    assert.throws(() => buildReleaseManifest({ ...{ sha: SHA, world: 'demo', snapshot: {}, dumpSha256: H64, filesSha256: F64, boxUrls: {} } }), /schema/);
  });

  test('retainReleases keeps the newest finished releases and leaves unfinished ones', () => {
    const mk = (n, age, done = true) => {
      const sha = n.toString(16).padStart(40, '0');
      const dir = releaseDir(sha);
      fs.mkdirSync(dir, { recursive: true });
      if (done) {
        fs.writeFileSync(path.join(dir, 'manifest.json'), '{}');
        const t = new Date(Date.now() - age * 1000);
        fs.utimesSync(path.join(dir, 'manifest.json'), t, t);
      }
      return dir;
    };
    const dirs = [mk(1, 400), mk(2, 300), mk(3, 200), mk(4, 100)];
    const unfinished = mk(5, 0, false);
    assert.deepEqual(retainReleases(3), [dirs[0]]);
    assert.ok(!fs.existsSync(dirs[0]) && fs.existsSync(dirs[1]) && fs.existsSync(unfinished));
  });

  // Needs a built release on this box; run once per release and record the output in the PR.
  test('manifest fingerprint equals a fresh baseline of the same checkout', { skip: !process.env.RELEASE_DUMP_SHA && 'RELEASE_DUMP_SHA is unset' }, async () => {
    const { default: pg } = await import('pg');
    const { readManifest } = await import('./snapshot-cache.mjs');
    const { FINGERPRINT_SQL, fingerprint } = await import('./schema-fingerprint.mjs');
    const m = readManifest(releaseDir(process.env.RELEASE_DUMP_SHA));
    assert.ok(m?.schema?.fingerprint, 'the release manifest has a schema fingerprint');
    const c = new pg.Client({ connectionString: process.env.RELEASE_BASELINE_URL ?? process.env.DATABASE_URL_DIRECT });
    await c.connect();
    try {
      const lines = (await c.query(FINGERPRINT_SQL)).rows.map((r) => r.line);
      assert.equal(fingerprint(lines), m.schema.fingerprint);
    } finally {
      await c.end();
    }
  });
});
