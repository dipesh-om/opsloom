import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { assertDrained, builtKeys, cacheDir, readManifest, retain, writeManifest } from './snapshot-cache.mjs';

const REAL_CACHE = process.env.SEED_CACHE_DIR; // before the hooks below point it at a temp dir
const key = (n) => n.toString(16).padStart(64, '0');
let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'seedcache-')); process.env.SEED_CACHE_DIR = root; });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); delete process.env.SEED_CACHE_DIR; });

/** A finished build whose manifest is `age` seconds old. */
function build(tier, n, age = 0) {
  const dir = cacheDir(tier, key(n));
  writeManifest(dir, { key: key(n), tier });
  const t = new Date(Date.now() - age * 1000);
  fs.utimesSync(path.join(dir, 'manifest.json'), t, t);
  return dir;
}

describe('[platform] snapshot cache', () => {
  test('assertDrained passes on zeros and names the nonzero field', () => {
    const ok = { outboxPending: 0, jobsWaiting: 0, jobsActive: 0, timersDueSoon: 0 };
    assert.doesNotThrow(() => assertDrained(ok));
    for (const f of Object.keys(ok)) assert.throws(() => assertDrained({ ...ok, [f]: 2 }), new RegExp(`not drained: ${f}=2`));
    assert.throws(() => assertDrained({ ...ok, jobsActive: undefined }), /not drained: jobsActive/);
    assert.throws(() => assertDrained(null), /not drained/);
  });

  test('cacheDir validates tier and key and sits under tier/key', () => {
    assert.equal(cacheDir('t2', key(1)), path.join(root, 't2', key(1)));
    assert.throws(() => cacheDir('t0', key(1)), /tier/);
    assert.throws(() => cacheDir('t1', '../x'), /key/);
  });

  test('writeManifest then readManifest round-trips and leaves no temp file', () => {
    const dir = cacheDir('t1', key(1));
    writeManifest(dir, { key: key(1), tier: 't1', rows: { a: 3 } });
    assert.deepEqual(readManifest(dir), { key: key(1), tier: 't1', rows: { a: 3 } });
    assert.deepEqual(fs.readdirSync(dir), ['manifest.json']);
  });

  test('a temp file without the final manifest reads as no manifest', () => {
    const dir = cacheDir('t1', key(2));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'manifest.json.tmp-123'), '{"half":');
    assert.equal(readManifest(dir), null);
    assert.equal(readManifest(path.join(root, 'nope')), null);
    fs.writeFileSync(path.join(dir, 'manifest.json'), '{"half":');
    assert.equal(readManifest(dir), null);
  });

  test('a directory without a manifest is never a built key', () => {
    build('t2', 1, 10);
    fs.mkdirSync(cacheDir('t2', key(2)), { recursive: true });
    assert.deepEqual(builtKeys('t2'), [key(1)]);
  });

  test('retain keeps the current key plus the newest 3 and removes the rest', () => {
    // key 1 is the oldest and is the current origin/main key
    for (let n = 1; n <= 5; n++) build('t2', n, (6 - n) * 100);
    build('t1', 9, 1);
    const removed = retain('t2', new Set([key(1)]));
    assert.deepEqual(removed, [cacheDir('t2', key(2))]);
    assert.deepEqual(builtKeys('t2').sort(), [key(1), key(3), key(4), key(5)].sort());
    assert.deepEqual(builtKeys('t1'), [key(9)], 'other tiers are untouched');
  });

  test('retain leaves an unfinished build directory alone', () => {
    for (let n = 1; n <= 4; n++) build('t2', n, (5 - n) * 100);
    const running = cacheDir('t2', key(8));
    fs.mkdirSync(running, { recursive: true });
    retain('t2', new Set());
    assert.ok(fs.existsSync(running));
    assert.equal(builtKeys('t2').length, 3);
  });

  test('retain rejects a malformed keepKeys entry and handles a missing tier', () => {
    assert.throws(() => retain('t2', new Set(['abc'])), /keepKeys/);
    assert.deepEqual(retain('t1', new Set()), []);
  });

  test('retain with newest 0 keeps only keepKeys; leaves no trash directory', () => {
    for (let n = 1; n <= 3; n++) build('t2', n, (4 - n) * 100);
    retain('t2', new Set([key(3)]), 0);
    assert.deepEqual(builtKeys('t2'), [key(3)]);
    assert.deepEqual(fs.readdirSync(path.join(root, 't2')), [key(3)]);
  });

  test('a manifest that is not a JSON object is not a build; the manifest is 0600', () => {
    const dir = cacheDir('t1', key(4));
    fs.mkdirSync(dir, { recursive: true });
    for (const bad of ['123', '"x"', 'null', '[]']) {
      fs.writeFileSync(path.join(dir, 'manifest.json'), bad);
      assert.equal(readManifest(dir), null, bad);
    }
    writeManifest(dir, { a: 1 });
    assert.equal(fs.statSync(path.join(dir, 'manifest.json')).mode & 0o777, 0o600);
  });
});

// Box check (cleanup-2 Task 11): `heavy-run snapshot -- node scripts/snapshot.mjs build t2 --world sample-ops`, then `T2_TIMING=1 node --test scripts/lib/snapshot-cache.test.mjs`.
describe('[platform] T2 timing', { skip: process.env.T2_TIMING !== '1' }, () => {
  test('T2 sample-ops build reports buildSeconds <= 600', () => {
    if (REAL_CACHE === undefined) delete process.env.SEED_CACHE_DIR;
    else process.env.SEED_CACHE_DIR = REAL_CACHE;
    const ms = builtKeys('t2').map((k) => readManifest(cacheDir('t2', k))).filter((m) => m?.world === 'sample-ops');
    assert.ok(ms.length, 'no t2 sample-ops snapshot is built');
    const newest = ms.sort((a, b) => b.builtAt.localeCompare(a.builtAt))[0];
    assert.ok(newest.buildSeconds <= 600, `buildSeconds ${newest.buildSeconds} > 600`);
  });
});
