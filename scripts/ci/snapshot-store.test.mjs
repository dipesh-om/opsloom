import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { exportLines, planStore, prepareStore, pruneStore, sealSnapshot, sweepRuns } from './snapshot-store.mjs';

const key = (n) => n.toString(16).padStart(64, '0');
const HOME = '/home/ghrunner';
const MAIN = { SNAPSHOT_STORE: 'shared', GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main', GITHUB_RUN_ID: '100' };
const PR = { SNAPSHOT_STORE: 'shared', GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/9/merge', GITHUB_RUN_ID: '101' };

let tmp;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'snapstore-')); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

/** A finished build in a store root; `age` seconds old. */
function built(root, tier, n, age = 0) {
  const dir = path.join(root, tier, key(n));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), '{}');
  fs.writeFileSync(path.join(dir, 'db.dump'), 'x');
  const t = new Date(Date.now() - age * 1000);
  fs.utimesSync(path.join(dir, 'manifest.json'), t, t);
  return dir;
}

describe('[testing] snapshot store: which directory a job uses', () => {
  test('without SNAPSHOT_STORE=shared the job keeps its own SEED_CACHE_DIR (a local run, today\'s behaviour)', () => {
    const p = planStore({ SEED_CACHE_DIR: '/w/.seed-cache' }, { home: HOME });
    assert.deepEqual(p, { mode: 'local', seedCacheDir: '/w/.seed-cache' });
  });

  test('a GitHub-hosted runner or a missing HOME gets no shared store', () => {
    assert.equal(planStore({ ...MAIN, SEED_CACHE_DIR: '/w/.s', RUNNER_ENVIRONMENT: 'github-hosted' }, { home: HOME }).mode, 'local');
    assert.equal(planStore({ ...MAIN, SEED_CACHE_DIR: '/w/.s' }, { home: '' }).mode, 'local');
  });

  test('a push to main writes the shared store itself and waits for a sibling shard\'s build', () => {
    const p = planStore({ ...MAIN, SEED_CACHE_DIR: '/w/.s' }, { home: HOME });
    assert.equal(p.mode, 'save');
    assert.equal(p.seedCacheDir, `${HOME}/ci-cache/snapshots`);
    assert.equal(p.root, `${HOME}/ci-cache/snapshots`);
    assert.equal(p.waitMin, 10); // well under the 45 min job timeout: a stuck builder must not eat the shard's test time
  });

  test('CI_CACHE_SAVE=1 on a PR run is also a save (the same switch as the node_modules store)', () => {
    assert.equal(planStore({ ...PR, CI_CACHE_SAVE: '1' }, { home: HOME }).mode, 'save');
  });

  test('a pull request builds into its own run directory and never into the shared store', () => {
    const p = planStore(PR, { home: HOME });
    assert.equal(p.mode, 'pr');
    assert.equal(p.root, `${HOME}/ci-cache/snapshots`);
    assert.equal(p.seedCacheDir, `${HOME}/ci-cache/snapshots/run-101`);
    assert.notEqual(p.seedCacheDir, p.root);
  });

  test('the directory depends on the run, never on the runner name or the work directory', () => {
    const a = planStore({ ...PR, RUNNER_NAME: 'wb-box-2', GITHUB_WORKSPACE: '/a' }, { home: HOME });
    const b = planStore({ ...PR, RUNNER_NAME: 'wb-box-7', GITHUB_WORKSPACE: '/b' }, { home: HOME });
    assert.equal(a.seedCacheDir, b.seedCacheDir);
  });

  test('a PR run without a run id falls back to local (no shared name to agree on)', () => {
    const { GITHUB_RUN_ID: _x, ...noRun } = PR;
    assert.equal(planStore(noRun, { home: HOME }).mode, 'local');
  });

  test('the exports tell the build to wait, not to prune, and which lock files to hold', () => {
    const lines = exportLines(planStore(PR, { home: HOME }));
    assert.ok(lines.includes(`SEED_CACHE_DIR=${HOME}/ci-cache/snapshots/run-101`));
    assert.ok(lines.includes('SNAPSHOT_WAIT_MIN=10'));
    assert.ok(lines.includes('SNAPSHOT_RETAIN=off'));
    assert.ok(lines.includes(`SNAPSHOT_STORE_LOCK=${HOME}/ci-cache/snapshots/.readers`));
    assert.deepEqual(exportLines({ mode: 'local', seedCacheDir: '/w/.s' }), ['SEED_CACHE_DIR=/w/.s']);
  });
});

describe('[testing] snapshot store: a pull request reads main\'s snapshot, never writes it', () => {
  test('a hit in the shared store is linked into the run directory (read only: the link, not a copy)', () => {
    const root = path.join(tmp, 'snapshots');
    const src = built(root, 't1', 1);
    const plan = { mode: 'pr', root, seedCacheDir: path.join(root, 'run-101') };
    const r = prepareStore(plan, { tier: 't1', key: key(1) });
    assert.equal(r.hit, true);
    const link = path.join(plan.seedCacheDir, 't1', key(1));
    assert.equal(fs.realpathSync(link), fs.realpathSync(src));
    assert.ok(fs.existsSync(path.join(link, 'manifest.json')));
  });

  test('a miss leaves the run directory empty for the first shard to build into', () => {
    const root = path.join(tmp, 'snapshots');
    built(root, 't1', 2);
    const plan = { mode: 'pr', root, seedCacheDir: path.join(root, 'run-101') };
    const r = prepareStore(plan, { tier: 't1', key: key(1) });
    assert.equal(r.hit, false);
    assert.equal(fs.existsSync(path.join(plan.seedCacheDir, 't1', key(1))), false);
  });

  test('an unfinished build (no manifest) in the shared store is not a hit', () => {
    const root = path.join(tmp, 'snapshots');
    fs.mkdirSync(path.join(root, 't1', key(1)), { recursive: true });
    fs.writeFileSync(path.join(root, 't1', key(1), 'db.dump'), 'half');
    const r = prepareStore({ mode: 'pr', root, seedCacheDir: path.join(root, 'run-101') }, { tier: 't1', key: key(1) });
    assert.equal(r.hit, false);
  });

  test('a second shard preparing the same run keeps the first one\'s link and build', () => {
    const root = path.join(tmp, 'snapshots');
    built(root, 't1', 1);
    const plan = { mode: 'pr', root, seedCacheDir: path.join(root, 'run-101') };
    prepareStore(plan, { tier: 't1', key: key(1) });
    assert.equal(prepareStore(plan, { tier: 't1', key: key(1) }).hit, true);
    built(plan.seedCacheDir, 't1', 5); // a build of another key by shard 1
    prepareStore(plan, { tier: 't1', key: key(5) });
    assert.ok(fs.existsSync(path.join(plan.seedCacheDir, 't1', key(5), 'manifest.json')));
  });

  test('save mode and local mode prepare nothing', () => {
    const root = path.join(tmp, 'snapshots');
    assert.equal(prepareStore({ mode: 'save', root, seedCacheDir: root }, { tier: 't1', key: key(1) }).hit, false);
    assert.equal(fs.existsSync(root), true); // the store root exists for the lock file
    assert.equal(prepareStore({ mode: 'local', seedCacheDir: path.join(tmp, 'x') }, { tier: 't1', key: key(1) }).hit, false);
    assert.equal(fs.existsSync(path.join(tmp, 'x')), false);
  });
});

describe('[testing] snapshot store: prune and sweep', () => {
  test('keeps the newest N finished builds and the protected key, removes older ones', () => {
    const root = path.join(tmp, 'snapshots');
    for (let n = 1; n <= 5; n++) built(root, 't1', n, (6 - n) * 100); // 1 oldest .. 5 newest
    const removed = pruneStore({ root, tier: 't1', keep: 2, protect: [key(1)] });
    assert.deepEqual(removed.map((d) => path.basename(d)).sort(), [key(2), key(3)]);
    assert.deepEqual(fs.readdirSync(path.join(root, 't1')).sort(), [key(1), key(4), key(5)]);
  });

  test('never removes the protected key even when it is the oldest of many, never an unfinished build, never a run directory', () => {
    const root = path.join(tmp, 'snapshots');
    for (let n = 1; n <= 4; n++) built(root, 't1', n, (5 - n) * 100);
    fs.mkdirSync(path.join(root, 't1', key(9)), { recursive: true }); // someone is building it
    fs.mkdirSync(path.join(root, 'run-7', 't1'), { recursive: true });
    pruneStore({ root, tier: 't1', keep: 1, protect: [key(1)] });
    assert.ok(fs.existsSync(path.join(root, 't1', key(1))));
    assert.ok(fs.existsSync(path.join(root, 't1', key(9))));
    assert.ok(fs.existsSync(path.join(root, 'run-7')));
    assert.ok(fs.existsSync(path.join(root, 't1', key(4))));
  });

  test('a missing store is a no-op, not an error', () => {
    assert.deepEqual(pruneStore({ root: path.join(tmp, 'none'), tier: 't1', keep: 2, protect: [] }), []);
  });

  test('sweep removes run directories older than the age, never this run\'s and never the shared tier directories', () => {
    const root = path.join(tmp, 'snapshots');
    const mk = (name, ageH) => {
      const d = path.join(root, name);
      fs.mkdirSync(d, { recursive: true });
      const t = new Date(Date.now() - ageH * 3600_000);
      fs.utimesSync(d, t, t);
    };
    mk('run-1', 30); mk('run-2', 2); mk('run-101', 30); mk('t1', 99);
    const removed = sweepRuns({ root, maxAgeH: 6, self: 'run-101' });
    assert.deepEqual(removed.map((d) => path.basename(d)), ['run-1']);
    assert.deepEqual(fs.readdirSync(root).sort(), ['run-101', 'run-2', 't1']);
  });

  test('a link in a swept run directory removes the link, not main\'s snapshot', () => {
    const root = path.join(tmp, 'snapshots');
    const src = built(root, 't1', 1);
    const plan = { mode: 'pr', root, seedCacheDir: path.join(root, 'run-1') };
    prepareStore(plan, { tier: 't1', key: key(1) });
    const old = new Date(Date.now() - 40 * 3600_000);
    fs.utimesSync(plan.seedCacheDir, old, old);
    sweepRuns({ root, maxAgeH: 6, self: 'run-2' });
    assert.equal(fs.existsSync(plan.seedCacheDir), false);
    assert.ok(fs.existsSync(path.join(src, 'manifest.json')));
  });
});

describe('[testing] snapshot store: main\'s snapshot is read-only', () => {
  test('a sealed snapshot refuses a write to its files (an accident is loud), is still readable, and can still be pruned', () => {
    const root = path.join(tmp, 'snapshots');
    const dir = built(root, 't1', 1, 500);
    built(root, 't1', 2);
    sealSnapshot(dir);
    assert.throws(() => fs.appendFileSync(path.join(dir, 'db.dump'), 'more'), { code: 'EACCES' });
    assert.throws(() => fs.writeFileSync(path.join(dir, 'manifest.json'), '{"x":1}'), { code: 'EACCES' });
    assert.equal(fs.readFileSync(path.join(dir, 'db.dump'), 'utf8'), 'x');
    assert.equal(pruneStore({ root, tier: 't1', keep: 1, protect: [] }).length, 1);
    assert.equal(fs.existsSync(dir), false);
  });

  test('a pull request that restores through the link reads it without changing a byte or a mode of the linked snapshot', () => {
    const root = path.join(tmp, 'snapshots');
    const dir = built(root, 't1', 1);
    sealSnapshot(dir);
    const snap = () => fs.readdirSync(dir).map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8'), fs.statSync(path.join(dir, f)).mode]);
    const before = snap();
    const plan = { mode: 'pr', root, seedCacheDir: path.join(root, 'run-101') };
    prepareStore(plan, { tier: 't1', key: key(1) });
    const linked = path.join(plan.seedCacheDir, 't1', key(1));
    for (const f of fs.readdirSync(linked)) fs.readFileSync(path.join(linked, f)); // what restore does: read the dump and the manifest
    assert.deepEqual(snap(), before);
  });
});
