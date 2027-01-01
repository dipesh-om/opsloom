// The seed snapshot store (design §4): ~/seed-cache/<tier>/<key>/ holding db.dump, files.tar and manifest.json.
// The manifest is written last and atomically, so a directory without one is an unfinished build and is never restored.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TIER = /^t[12]$/;
const KEY = /^[0-9a-f]{64}$/;

/** SEED_CACHE_DIR overrides the root (tests, an unusual home); the default is ~/seed-cache. */
export const cacheRoot = () => process.env.SEED_CACHE_DIR || path.join(os.homedir(), 'seed-cache');

export function cacheDir(tier, key) {
  if (!TIER.test(tier)) throw new Error(`cacheDir: tier must be t1 or t2, got ${tier}`);
  if (!KEY.test(key)) throw new Error('cacheDir: key must be 64 lowercase hex characters');
  return path.join(cacheRoot(), tier, key);
}

const MANIFEST = 'manifest.json';

/** The manifest of a finished build, or null (no directory, no manifest, or unreadable: never restore from it). */
export function readManifest(dir) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST), 'utf8'));
    return m && typeof m === 'object' && !Array.isArray(m) ? m : null;
  } catch {
    return null;
  }
}

/** Atomic: write a temp file, then rename, so a crash leaves either the whole manifest or none. */
export function writeManifest(dir, manifest) {
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `${MANIFEST}.tmp-${crypto.randomUUID()}`);
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, path.join(dir, MANIFEST));
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/** The keys of a tier with a finished build, oldest first (by manifest mtime). */
export function builtKeys(tier) {
  const base = path.join(cacheRoot(), tier);
  let names = [];
  try { names = fs.readdirSync(base); } catch { return []; }
  return names
    .filter((n) => KEY.test(n) && readManifest(path.join(base, n)))
    .flatMap((n) => {
      try { return [{ n, t: fs.statSync(path.join(base, n, MANIFEST)).mtimeMs }]; } catch { return []; }  // removed meanwhile
    })
    .sort((a, b) => a.t - b.t || (a.n < b.n ? -1 : 1))
    .map((x) => x.n);
}

/**
 * Removes the cache of a tier except `keepKeys` (what the current origin/main needs) and the `newest` most recent finished
 * builds. Unfinished directories (no manifest) are left alone: a build may be running. Returns the removed dirs.
 * Callers hold the per-tier lock (the builder calls it after writing its own manifest; a restorer holds the same lock while it
 * reads), so nothing is removed under a reader. A removed directory is renamed to `.trash-*` first, so no reader sees it half-deleted.
 */
export function retain(tier, keepKeys, newest = 3) {
  for (const k of keepKeys) if (!KEY.test(k)) throw new Error('retain: keepKeys must be 64-hex snapshot keys');
  const keys = builtKeys(tier);
  const keep = new Set([...keepKeys, ...keys.slice(Math.max(0, keys.length - newest))]);
  const removed = [];
  for (const k of keys) {
    if (keep.has(k)) continue;
    const dir = cacheDir(tier, k);
    const trash = path.join(path.dirname(dir), `.trash-${k}-${crypto.randomUUID()}`);
    fs.renameSync(dir, trash);
    fs.rmSync(trash, { recursive: true, force: true });
    removed.push(dir);
  }
  return removed;
}

/** A build is only saved when nothing is still in flight: queued work would mutate the restored data after the dump. */
export function assertDrained(counts) {
  if (!counts || typeof counts !== 'object') throw new Error('not drained: counts missing');
  for (const f of ['outboxPending', 'jobsWaiting', 'jobsActive', 'timersDueSoon']) {
    const n = counts[f];
    if (n !== 0) throw new Error(`not drained: ${f}=${n}`);
  }
}
