// The release dump (CLEAN2 Task 1): ~/seed-cache/release/<sha>/ holding db.dump, files.tar and manifest.json for one release commit.
// Pure helpers; scripts/seed/live-dump.mjs does the building. The live restore refuses a dump these checks do not pass.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cacheRoot, readManifest } from './snapshot-cache.mjs';

const SHA = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const NOT_SAVED = ['identity.sessions', 'public.rate_buckets', 'identity.jwks'];

export function releaseDir(sha) {
  if (typeof sha !== 'string' || !SHA.test(sha)) throw new Error('releaseDir: sha must be 40 lowercase hex characters');
  return path.join(cacheRoot(), 'release', sha);
}

/** Where `check` reads a release: LIVE_RESTORE_DUMP_DIR/<sha> (the variable live-restore uses, e.g. /srv/wb/dumps) when set, else the build cache. */
export function checkDir(sha, env = process.env) {
  if (!env.LIVE_RESTORE_DUMP_DIR) return releaseDir(sha);
  releaseDir(sha); // validates the sha
  return path.join(env.LIVE_RESTORE_DUMP_DIR, sha);
}

/**
 * The pg_restore a build or check runs: PG_RESTORE_BIN, then ~/.local/wb-pgclient/bin/pg_restore, then the PATH. A set PG_RESTORE_BIN that does not
 * exist is an error (it is not silently replaced), and none found throws at once, so a build fails before the world build and not after it.
 */
export function resolvePgRestore({ env = process.env, home = os.homedir(), exists = (f) => fs.existsSync(f) } = {}) {
  const onPath = (name) => (env.PATH || '').split(path.delimiter).filter(Boolean).map((d) => path.join(d, name)).find((f) => exists(f));
  if (env.PG_RESTORE_BIN) {
    // a bare command name is looked up on the PATH (as execFile does); anything with a slash is a path
    const found = env.PG_RESTORE_BIN.includes('/') ? (exists(env.PG_RESTORE_BIN) ? env.PG_RESTORE_BIN : undefined) : onPath(env.PG_RESTORE_BIN);
    if (!found) throw new Error('release dump: PG_RESTORE_BIN names a file that does not exist (or a command that is not on the PATH)');
    return found;
  }
  const local = path.join(home, '.local', 'wb-pgclient', 'bin', 'pg_restore');
  if (exists(local)) return local;
  const found = onPath('pg_restore');
  if (found) return found;
  throw new Error(`release dump: pg_restore not found: set PG_RESTORE_BIN, or install it at ${local}, or put it on the PATH`);
}

/** The builder must sit on the release commit with nothing changed, or the dump would not be of that commit. */
export function assertReleaseCheckout({ head, sha, dirty }) {
  if (head !== sha) throw new Error(`release dump: HEAD is ${head}, not ${sha}`);
  if (dirty) throw new Error('release dump: the worktree has changes');
}

export function buildReleaseManifest({ sha, world, snapshot, releaseSeconds, dumpSha256, filesSha256, schema, boxUrls }) {
  if (!schema?.fingerprint || !HEX64.test(schema.fingerprint)) throw new Error('release dump: the manifest needs a schema fingerprint');
  if (!['demo', 'sample-ops'].includes(world)) throw new Error(`release dump: unknown world ${world}`);
  releaseDir(sha);
  return {
    sha,
    world,
    snapshotKey: snapshot.key,
    head: snapshot.head,
    builtAt: snapshot.builtAt,
    buildSeconds: snapshot.buildSeconds,
    releaseSeconds,
    counts: snapshot.counts,
    dumpSha256,
    filesSha256,
    schema: { fingerprint: schema.fingerprint, lineCount: schema.lineCount },
    boxUrls,
    kek: 'local:dev',
  };
}

/** Problems with a release dump (empty = fine). `sha` is the release the caller wants; the sha256s are those of the files on disk. */
export function checkReleaseDump({ manifest, sha, dumpSha256, filesSha256, restoreList }) {
  if (!manifest) return ['no manifest: the build did not finish'];
  const problems = [];
  if (manifest.sha !== sha) problems.push(`manifest sha ${manifest.sha} is not the release ${sha}`);
  if (manifest.dumpSha256 !== dumpSha256) problems.push(`db.dump sha256 ${dumpSha256} differs from the manifest ${manifest.dumpSha256}`);
  if (manifest.filesSha256 !== filesSha256) problems.push(`files.tar sha256 ${filesSha256} differs from the manifest ${manifest.filesSha256}`);
  if (!manifest.schema?.fingerprint || !HEX64.test(manifest.schema.fingerprint)) problems.push('manifest has no schema fingerprint');
  if (/\bSCHEMA\s+-\s+wb_stack\b/.test(restoreList ?? '')) problems.push('the dump contains schema wb_stack (builder-stack state)');
  for (const t of NOT_SAVED) {
    const n = manifest.counts?.[t];
    if (n === undefined || n === null) problems.push(`${t} count is missing from the manifest; it must be 0`);
    else if (Number(n) !== 0) problems.push(`${t} holds ${n} rows in the manifest; it must be empty`);
  }
  return problems;
}

/** Removes all but the `keep` newest finished releases (by manifest mtime). Unfinished directories are left alone. Returns the removed dirs. */
export function retainReleases(keep = 3) {
  const base = path.join(cacheRoot(), 'release');
  let names = [];
  try { names = fs.readdirSync(base); } catch { return []; }
  const done = names
    .filter((n) => SHA.test(n) && readManifest(path.join(base, n)))
    .flatMap((n) => {
      try { return [{ n, t: fs.statSync(path.join(base, n, 'manifest.json')).mtimeMs }]; } catch { return []; }
    })
    .sort((a, b) => a.t - b.t || (a.n < b.n ? -1 : 1));
  const removed = [];
  for (const { n } of done.slice(0, Math.max(0, done.length - keep))) {
    const dir = path.join(base, n);
    const trash = path.join(base, `.trash-${n}-${crypto.randomUUID()}`);
    fs.renameSync(dir, trash);
    fs.rmSync(trash, { recursive: true, force: true });
    removed.push(dir);
  }
  return removed;
}
