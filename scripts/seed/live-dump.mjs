#!/usr/bin/env node
// Release dump CLI (CLEAN2 Task 1): the box builds T2 at the release commit, exports a schema-checked pg_dump keyed by the release sha
// and ships it to the live VM over IAP SSH. Nothing here touches live except `ship`, and its target comes from the environment.
//
//   node scripts/seed/live-dump.mjs build <sha> --world sample-ops [--base 557]   (run under `heavy-run snapshot -- …`, in a worktree at <sha>)
//   node scripts/seed/live-dump.mjs check <sha>       reads $LIVE_RESTORE_DUMP_DIR/<sha> when set (the VM), else the build cache; pg_restore: PG_RESTORE_BIN, ~/.local/wb-pgclient/bin, PATH
//   node scripts/seed/live-dump.mjs record-restore <sha>   copies restore.json back from the VM; same env as ship
//   node scripts/seed/live-dump.mjs ship <sha>        needs WB_PREPROD_HOST, WB_PREPROD_ZONE and WB_PREPROD_PROJECT
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { assertReleaseCheckout, buildReleaseManifest, checkDir, checkReleaseDump, releaseDir, resolvePgRestore, retainReleases } from '../lib/release-dump.mjs';
import { FINGERPRINT_SQL, fingerprint, fingerprintDiff } from '../lib/schema-fingerprint.mjs';
import { cacheDir, readManifest, writeManifest } from '../lib/snapshot-cache.mjs';
import { snapshotKey, treeIdsAt } from '../lib/snapshot-key.mjs';
import { parseEnv } from '../lib/stack.mjs';
import { WORLD_IMPORT_VERSION } from '../snapshot.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const REMOTE_DIR = '/srv/wb/dumps';
const RELEASE_FILES = ['db.dump', 'files.tar', 'manifest.json', 'SHA256SUMS'];

export function requireShipEnv(env = process.env) {
  const need = ['WB_PREPROD_HOST', 'WB_PREPROD_ZONE', 'WB_PREPROD_PROJECT'];
  const missing = need.filter((k) => !env[k]);
  if (missing.length) throw new Error(`ship: ${missing.join(', ')} must be set in the environment`);
  return { host: env.WB_PREPROD_HOST, zone: env.WB_PREPROD_ZONE, project: env.WB_PREPROD_PROJECT };
}

/** The argv lists (run in order): create the target dir, copy the release files into it, verify the sha256s there. All over IAP. */
export function shipArgs({ sha, dir, host, zone, project }) {
  const target = `${REMOTE_DIR}/${sha}`;
  const common = ['--tunnel-through-iap', `--zone=${zone}`, `--project=${project}`];
  return [
    ['gcloud', 'compute', 'ssh', host, ...common, '--command', `mkdir -p ${target}`],
    ['gcloud', 'compute', 'scp', ...common, ...RELEASE_FILES.map((f) => path.join(dir, f)), `${host}:${target}/`],
    ['gcloud', 'compute', 'ssh', host, ...common, '--command', `cd ${target} && sha256sum -c SHA256SUMS`],
  ];
}

/** The argv (one scp, over IAP) that copies the VM's restore.json back into the release dir. */
export function recordRestoreArgs({ sha, dir, host, zone, project }) {
  const common = ['--tunnel-through-iap', `--zone=${zone}`, `--project=${project}`];
  return [['gcloud', 'compute', 'scp', ...common, `${host}:${REMOTE_DIR}/${sha}/restore.json`, path.join(dir, 'restore.json')]];
}

const sha256File = (file) => new Promise((resolve, reject) => {
  const h = crypto.createHash('sha256');
  fs.createReadStream(file).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
});

/** Copies a file while hashing it, so the sha256 is of the bytes in the release dir. */
const copyHashed = (from, to) => new Promise((resolve, reject) => {
  const h = crypto.createHash('sha256');
  const out = fs.createWriteStream(to, { mode: 0o600 });
  const src = fs.createReadStream(from);
  src.on('data', (d) => h.update(d));
  src.on('error', reject);
  out.on('error', reject);
  out.on('finish', () => resolve(h.digest('hex')));
  src.pipe(out);
});

function dockerArgv() {
  if (process.env.DOCKER) return process.env.DOCKER.split(/\s+/);
  return spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0 ? ['docker'] : ['sudo', '-n', 'docker'];
}

const withDb = (url, db) => { const u = new URL(url); u.pathname = `/${db}`; return u.toString(); };

async function lines(url) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return (await c.query(FINGERPRINT_SQL)).rows.map((r) => r.line);
  } finally {
    await c.end();
  }
}

/** Restores the dump into a scratch database of the builder stack and fingerprints it, and fingerprints a fresh baseline of this checkout. */
async function schemaCheck(dump, env, name, sha) {
  const admin = env.DATABASE_URL_DIRECT;
  const a = new pg.Client({ connectionString: withDb(admin, 'postgres') });
  await a.connect();
  const container = `${env.STACK_PROJECT ?? `wbs-${name}`}-db-1`;
  const docker = dockerArgv();
  try {
    for (const d of ['release_check', 'release_base']) await a.query(`drop database if exists ${d} with (force)`);
    await a.query('create database release_check');
    const r = spawnSync(docker[0], [...docker.slice(1), 'exec', '-i', container, 'pg_restore', '-U', 'postgres', '-d', 'release_check', '--no-owner'], { input: fs.readFileSync(dump), maxBuffer: 2 ** 28 });
    if (r.status !== 0) throw new Error(`pg_restore into release_check failed: ${String(r.stderr).slice(0, 500)}`);
    const restored = await lines(withDb(admin, 'release_check'));
    const u = new URL(admin);
    execFileSync(process.execPath, ['scripts/db.mjs', 'baseline', `release_base@${u.hostname}:${u.port}`], { cwd: root, stdio: 'inherit', env: { ...process.env, DB_SUPERUSER_URL: withDb(admin, 'postgres') } });
    const base = await lines(withDb(admin, 'release_base'));
    const diff = fingerprintDiff(base, restored);
    if (diff.length) throw new Error(`release dump: schema differs from a fresh baseline of ${sha}:\n${diff.join('\n')}`);
    return { fingerprint: fingerprint(restored), lineCount: restored.length };
  } finally {
    for (const d of ['release_check', 'release_base']) await a.query(`drop database if exists ${d} with (force)`).catch(() => {});
    await a.end();
  }
}

const realCheckout = (sha) => {
  const git = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  assertReleaseCheckout({ head: git(['rev-parse', 'HEAD']), sha, dirty: git(['status', '--porcelain']) !== '' });
};

export async function build(sha, { world = 'sample-ops', base = '557', steps = {} } = {}) {
  (steps.checkout ?? realCheckout)(sha);
  if (!WORLD_IMPORT_VERSION[world]) throw new Error(`release dump: unknown world ${world}`);
  const pgRestore = (steps.pgRestore ?? resolvePgRestore)(); // before the world build: a missing binary must not cost its 21 minutes
  try {
    await (steps.snapshot ?? buildFromSnapshot)(sha, { world, base, pgRestore });
  } catch (e) {
    fs.rmSync(releaseDir(sha), { recursive: true, force: true }); // fail closed: no half-built release dir is left to be shipped
    throw e;
  }
}

async function buildFromSnapshot(sha, { world, base, pgRestore }) {
  const t0 = Date.now();
  const key = snapshotKey({ tier: 't2', treeIds: treeIdsAt('HEAD'), importVersion: WORLD_IMPORT_VERSION[world] });
  const src = cacheDir('t2', key);
  // a cache hit built at another commit (same trees, different head) is not "built from the release commit": rebuild it
  const cached = readManifest(src);
  if (cached && cached.head !== sha) fs.rmSync(src, { recursive: true, force: true });
  const r = spawnSync(process.execPath, ['scripts/snapshot.mjs', 'build', 't2', '--world', world, '--base', String(base)], { cwd: root, stdio: 'inherit' });
  if (r.status !== 0) throw new Error(`snapshot build t2 --world ${world} failed (exit ${r.status})`);
  const snap = readManifest(src);
  if (!snap) throw new Error(`release dump: no t2 manifest for key ${key.slice(0, 12)}`);
  if (snap.head !== sha) throw new Error(`release dump: the t2 snapshot was built at ${snap.head}, not ${sha}`);
  if (!fs.existsSync(path.join(root, '.env.stack'))) throw new Error('release dump: no .env.stack, so the builder stack is not up for the schema check; remove the t2 cache dir and build again');
  const dir = releaseDir(sha);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dumpSha256 = await copyHashed(path.join(src, 'db.dump'), path.join(dir, 'db.dump'));
  const filesSha256 = await copyHashed(path.join(src, 'files.tar'), path.join(dir, 'files.tar'));
  const env = parseEnv(fs.readFileSync(path.join(root, '.env.stack'), 'utf8'));
  const schema = await schemaCheck(path.join(dir, 'db.dump'), env, process.env.STACK_DIR_NAME || path.basename(root), sha);
  const restoreList = execFileSync(pgRestore, ['--list', path.join(dir, 'db.dump')], { encoding: 'utf8', maxBuffer: 2 ** 28 });
  const boxUrls = { platform: `http://127.0.0.1:${env.PORT}`, mocks: env.MOCKS_URL, builder: `http://127.0.0.1:${env.BUILDER_PORT}`, ops: `http://127.0.0.1:${env.OPS_PORT}` };
  const releaseSeconds = Math.round((Date.now() - t0) / 1000);
  const manifest = buildReleaseManifest({ sha, world, snapshot: snap, releaseSeconds, dumpSha256, filesSha256, schema, boxUrls });
  const problems = checkReleaseDump({ manifest, sha, dumpSha256, filesSha256, restoreList });
  if (problems.length) throw new Error(`release dump: ${problems.join('; ')}`);
  fs.writeFileSync(path.join(dir, 'SHA256SUMS'), `${dumpSha256}  db.dump\n${filesSha256}  files.tar\n`, { mode: 0o600 });
  writeManifest(dir, manifest);
  const removed = retainReleases(3);
  console.log(`release ${sha.slice(0, 12)} built in ${releaseSeconds} s, snapshot ${snap.buildSeconds} s (${removed.length} old removed)`);
}

/** `dir` is where the release is (default: the build cache; the CLI passes LIVE_RESTORE_DUMP_DIR/<sha> when that is set). */
export async function check(sha, { dir = releaseDir(sha), pgRestore = resolvePgRestore() } = {}) {
  const manifest = readManifest(dir);
  const dumpSha256 = await sha256File(path.join(dir, 'db.dump'));
  const filesSha256 = await sha256File(path.join(dir, 'files.tar'));
  const restoreList = execFileSync(pgRestore, ['--list', path.join(dir, 'db.dump')], { encoding: 'utf8', maxBuffer: 2 ** 28 });
  return checkReleaseDump({ manifest, sha, dumpSha256, filesSha256, restoreList });
}

const runGcloud = (argv) => spawnSync(argv[0], argv.slice(1), { stdio: 'inherit' }).status;

/** Refuses (before any gcloud call) unless the env is set and the dump passes `check`. `check` and `run` are injectable for tests. */
export async function ship(sha, { env = process.env, check: checkFn = check, run = runGcloud } = {}) {
  const { host, zone, project } = requireShipEnv(env);
  const problems = await checkFn(sha);
  if (problems.length) throw new Error(`ship: refusing to ship ${sha}: ${problems.join('; ')}`);
  for (const argv of shipArgs({ sha, dir: releaseDir(sha), host, zone, project })) {
    const status = run(argv);
    if (status !== 0) throw new Error(`ship: ${argv.slice(0, 3).join(' ')} failed (exit ${status})`);
  }
}

/** Copies the VM's restore.json into releaseDir(sha) for the measures (CLEAN2 Task 27). Env only, like ship; `run` is injectable. */
export async function recordRestore(sha, { env = process.env, run = runGcloud } = {}) {
  const { host, zone, project } = requireShipEnv(env);
  const dir = releaseDir(sha);
  if (!fs.existsSync(dir)) throw new Error(`record-restore: no release dir for ${sha} on this box`);
  for (const argv of recordRestoreArgs({ sha, dir, host, zone, project })) {
    const status = run(argv);
    if (status !== 0) throw new Error(`record-restore: ${argv.slice(0, 3).join(' ')} failed (exit ${status})`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, sha, ...rest] = process.argv.slice(2);
  const opt = (name) => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : undefined; };
  try {
    if (cmd === 'build' && sha) await build(sha, { world: opt('--world') ?? 'sample-ops', base: opt('--base') ?? '557' });
    else if (cmd === 'check' && sha) {
      const problems = await check(sha, { dir: checkDir(sha) });
      console.log(problems.length ? problems.join('\n') : 'ok');
      if (problems.length) process.exit(1);
    } else if (cmd === 'ship' && sha) await ship(sha);
    else if (cmd === 'record-restore' && sha) await recordRestore(sha);
    else {
      console.error('usage: node scripts/seed/live-dump.mjs build <sha> --world sample-ops [--base 557] | check <sha> | ship <sha> | record-restore <sha>');
      process.exit(2);
    }
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
