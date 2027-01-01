#!/usr/bin/env node
// The shared snapshot store of the self-hosted runners: $HOME/ci-cache/snapshots/<tier>/<key>/.
//
// Why: every e2e-core shard and the ui-quality page-audit built the same T1 snapshot (about 4 minutes
// each) because each job kept its own checkout-local `.seed-cache`. The key is a hash of git tree ids,
// so it is the same on every runner: one finished build can serve all of them.
//
// Trust rule (the same as the node_modules store): only a push to main (or CI_CACHE_SAVE=1) writes the
// shared store. A pull request reads main's snapshot through a link and builds anything missing into
// its own run directory `run-<run id>`, which the run's shards share (a lock wait, not three builds)
// and which is swept by age. Nothing a PR builds ever lands where another PR or main can find it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// well under the 45 min job timeout: a shard still needs its own test time, and a dead builder is taken over at the next poll anyway (its pid is gone)
const WAIT_MIN = 10;
const KEEP = 10;
const SWEEP_HOURS = 6;
const hasManifest = (dir) => fs.existsSync(path.join(dir, 'manifest.json'));

/** Decide where this job keeps its snapshots. Pure: reads only `env` and `home`. */
export function planStore(env, { home = os.homedir() } = {}) {
  const local = { mode: 'local', seedCacheDir: env.SEED_CACHE_DIR };
  if (env.SNAPSHOT_STORE !== 'shared' || !home || env.RUNNER_ENVIRONMENT === 'github-hosted') return local;
  const root = path.join(home, 'ci-cache', 'snapshots');
  const save = (env.GITHUB_EVENT_NAME === 'push' && env.GITHUB_REF === 'refs/heads/main') || env.CI_CACHE_SAVE === '1';
  if (save) return { mode: 'save', root, seedCacheDir: root, waitMin: WAIT_MIN };
  if (!env.GITHUB_RUN_ID) return local;
  return { mode: 'pr', root, seedCacheDir: path.join(root, `run-${env.GITHUB_RUN_ID}`), waitMin: WAIT_MIN };
}

/** The KEY=value lines a job exports (appended to $GITHUB_ENV, or eval'd by ci.sh). */
export function exportLines(plan) {
  const lines = plan.seedCacheDir ? [`SEED_CACHE_DIR=${plan.seedCacheDir}`] : [];
  if (plan.mode === 'local') return lines;
  return [...lines, `SNAPSHOT_WAIT_MIN=${plan.waitMin}`, 'SNAPSHOT_RETAIN=off', `SNAPSHOT_STORE_LOCK=${path.join(plan.root, '.readers')}`];
}

/**
 * Make the directories; in PR mode link main's finished snapshot (if any) into the run directory.
 * The restore through that link is READ-ONLY (it copies db.dump out and untars files.tar; nothing is written there) and the files are sealed
 * (`sealSnapshot`), so an accident is loud. A PR job runs as the same user as main's jobs and could write the store anyway: the trust level
 * is the same as the node_modules store (wb#750); the link and the seal add no privilege, they only stop mistakes.
 */
export function prepareStore(plan, { tier, key }) {
  if (plan.mode === 'local') return { hit: false };
  fs.mkdirSync(plan.root, { recursive: true });
  if (plan.mode === 'save') return { hit: false };
  const into = path.join(plan.seedCacheDir, tier);
  fs.mkdirSync(into, { recursive: true });
  const link = path.join(into, key);
  if (fs.existsSync(link)) return { hit: hasManifest(link) };
  const shared = path.join(plan.root, tier, key);
  if (!hasManifest(shared)) return { hit: false };
  fs.symlinkSync(shared, link, 'dir');
  return { hit: true };
}

/** Make the files of a finished snapshot read-only (not the directory: a prune must still be able to remove it). */
export function sealSnapshot(dir) {
  for (const f of fs.readdirSync(dir)) {
    const file = path.join(dir, f);
    if (fs.statSync(file).isFile()) fs.chmodSync(file, 0o444);
  }
}

/** Remove the oldest finished builds of a tier beyond `keep`; never `protect`, never an unfinished build. */
export function pruneStore({ root, tier, keep = KEEP, protect = [] }) {
  const dir = path.join(root, tier);
  if (!fs.existsSync(dir)) return [];
  const finished = fs.readdirSync(dir)
    .map((name) => path.join(dir, name))
    .filter((d) => fs.statSync(d).isDirectory() && hasManifest(d))
    .map((d) => ({ d, t: fs.statSync(path.join(d, 'manifest.json')).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  const removed = [];
  for (const { d } of finished.slice(keep)) {
    if (protect.includes(path.basename(d))) continue;
    fs.rmSync(d, { recursive: true, force: true });
    removed.push(d);
  }
  return removed;
}

/** Remove run directories older than `maxAgeH` hours, never this run's own. A link inside goes, its target stays. */
export function sweepRuns({ root, maxAgeH = SWEEP_HOURS, self = '' }) {
  if (!fs.existsSync(root)) return [];
  const removed = [];
  for (const name of fs.readdirSync(root)) {
    if (!name.startsWith('run-') || name === self) continue;
    const d = path.join(root, name);
    if (Date.now() - fs.statSync(d).mtimeMs <= maxAgeH * 3600_000) continue;
    fs.rmSync(d, { recursive: true, force: true });
    removed.push(d);
  }
  return removed;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, tier = 't1', key = ''] = process.argv.slice(2);
  const plan = planStore(process.env);
  if (cmd === 'env') {
    // prints the export lines; also prepares the store (links main's hit when a key is given) and sweeps old runs
    if (plan.mode !== 'local') {
      if (key) prepareStore(plan, { tier, key });
      else fs.mkdirSync(plan.root, { recursive: true });
      sweepRuns({ root: plan.root, self: path.basename(plan.seedCacheDir) });
    }
    console.log(exportLines(plan).join('\n'));
  } else if (cmd === 'seal') {
    // after a build that wrote the shared store (main): the snapshot's files become read-only
    if (plan.mode === 'save' && hasManifest(path.join(plan.root, tier, key))) sealSnapshot(path.join(plan.root, tier, key));
  } else if (cmd === 'prune') {
    if (plan.mode !== 'local') {
      const removed = pruneStore({ root: plan.root, tier, keep: KEEP, protect: key ? key.split(',') : [] });
      console.log(`pruned ${removed.length} old ${tier} snapshot(s) from ${plan.root}`);
    }
  } else {
    console.error('usage: node scripts/ci/snapshot-store.mjs env [tier key] | seal tier key | prune [tier protect-key[,key]]');
    process.exit(2);
  }
}
