import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { diffFlags, flagsFromDescribe, formatDiff, loadManifest, parseArgs, patchArgs, planPatch, standbyProblems } from '../ops/cloudsql/flags.mjs';

const fl = (o) => Object.entries(o).map(([name, value]) => ({ name, value }));

describe('[platform] Cloud SQL flags as code', () => {
test('the checked-in manifest is valid, records the live flags, and keeps the replica >= the primary', () => {
  const m = loadManifest(undefined, { CLOUDSQL_PROJECT: 'example-project' });
  assert.equal(m.project, 'example-project');
  for (const i of ['wb-pg', 'wb-pg-replica']) {
    const f = m.instances[i].flags;
    assert.equal(f.max_locks_per_transaction, '256');
    assert.equal(f.max_connections, '200');
    assert.equal(f.random_page_cost, '1.1');
    assert.equal(f.effective_io_concurrency, '200');
    assert.equal(f.work_mem, '16MB');
    assert.equal(f.maintenance_work_mem, '512MB');
    assert.equal(f.log_min_duration_statement, '500');
    assert.ok(!('cloudsql.enable_pg_cron' in f));
  }
  assert.equal(m.instances['wb-pg-replica'].replicaOf, 'wb-pg');
  assert.deepEqual(standbyProblems(m), []);
});

test('flagsFromDescribe reads settings.databaseFlags, none set is empty', () => {
  assert.deepEqual(flagsFromDescribe({ settings: { databaseFlags: [{ name: 'a', value: '1' }] } }), { a: '1' });
  assert.deepEqual(flagsFromDescribe({ settings: {} }), {});
});

test('diffFlags reports missing, changed and extra', () => {
  const d = diffFlags({ a: '1', b: '2', c: '3' }, { a: '1', b: '9', z: 'x' });
  assert.deepEqual(d.missing, [{ flag: 'c', desired: '3' }]);
  assert.deepEqual(d.changed, [{ flag: 'b', desired: '2', live: '9' }]);
  assert.deepEqual(d.extra, [{ flag: 'z', live: 'x' }]);
  assert.equal(d.drift, true);
  assert.equal(diffFlags({ a: '1' }, { a: '1' }).drift, false);
  assert.match(formatDiff('wb-pg', d), /missing {2}c[\s\S]*changed {2}b[\s\S]*extra {4}z/);
});

test('patchArgs carries every flag as separate argv entries, has no --quiet, and refuses an empty set', () => {
  const a = patchArgs('p', 'wb-pg', { x: '1', 'y.z': 'off' });
  assert.deepEqual(a, ['sql', 'instances', 'patch', 'wb-pg', '--project=p', '--database-flags=x=1,y.z=off']);
  assert.ok(!a.includes('--quiet'));
  assert.throws(() => patchArgs('p', 'wb-pg', {}));
});

test('the project comes from CLOUDSQL_PROJECT, which has no default: unset is an error, a bad value too', () => {
  assert.throws(() => loadManifest(undefined, {}), /CLOUDSQL_PROJECT is required/);
  assert.throws(() => loadManifest(undefined, { CLOUDSQL_PROJECT: '' }), /CLOUDSQL_PROJECT is required/);
  assert.throws(() => loadManifest(undefined, { CLOUDSQL_PROJECT: 'Bad Project; rm' }), /malformed/);
  assert.equal(loadManifest(undefined, { CLOUDSQL_PROJECT: 'example-project' }).project, 'example-project');
});

test('a manifest with an injectable value or name, or a bad replicaOf, is refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'csql-'));
  try {
    for (const bad of [
      { project: 'p', instances: { 'wb-pg': { flags: { a: '1,b=2' } } } },
      { project: 'p', instances: { 'wb pg; rm': { flags: {} } } },
      { project: 'p', instances: { 'wb-pg': { flags: { 'a b': '1' } } } },
      { project: 'p', instances: { 'wb-pg': { flags: { a: 1 } } } },
      { project: 'p', instances: { 'wb-pg': { replicaOf: 'nope', flags: {} } } },
    ]) {
      const f = join(dir, 'm.json');
      writeFileSync(f, JSON.stringify(bad));
      assert.throws(() => loadManifest(f));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('standbyProblems flags a replica below its primary or unset (M2/H2 manifest check)', () => {
  const mk = (p, r) => ({ instances: { a: { flags: p }, b: { replicaOf: 'a', flags: r } } });
  assert.deepEqual(standbyProblems(mk({ max_connections: '200' }, { max_connections: '200' })), []);
  assert.equal(standbyProblems(mk({ max_connections: '300' }, { max_connections: '200' })).length, 1);
  assert.equal(standbyProblems(mk({ max_locks_per_transaction: '256' }, {})).length, 1);
});

test('parseArgs rejects unknown options, missing values and repeats', () => {
  const spec = { bool: ['apply'], value: ['manifest'], multi: ['confirm'] };
  assert.deepEqual(parseArgs(['--apply', '--manifest=m', '--confirm', 'a', '--confirm=b', 'x'], spec), { opts: { apply: true, manifest: 'm', confirm: ['a', 'b'] }, names: ['x'] });
  assert.throws(() => parseArgs(['--bogus'], spec), /unknown/);
  assert.throws(() => parseArgs(['--manifest'], spec), /needs a value/);
  assert.throws(() => parseArgs(['--manifest', '--apply'], spec), /needs a value/);
  assert.throws(() => parseArgs(['--manifest=a', '--manifest=b'], spec), /twice/);
});

test('planPatch: extras are refused unless named in --remove (H1)', () => {
  const base = { instance: 'a', desired: { x: '1' }, live: { x: '1', keep: 'y' } };
  assert.match(planPatch(base).refusals.join('\n'), /DELETED: keep/);
  assert.deepEqual(planPatch({ ...base, remove: ['keep'] }).refusals, []);
  assert.match(planPatch({ ...base, remove: ['nope'] }).refusals.join('\n'), /--remove nope/);
});

test('planPatch: an empty manifest set is refused (never a clear)', () => {
  assert.match(planPatch({ instance: 'a', desired: {}, live: { x: '1' }, remove: ['x'] }).refusals.join('\n'), /empty set/);
});

test('planPatch: a restart flag needs --allow-restart, a non-restart flag does not (H2)', () => {
  const r = planPatch({ instance: 'a', desired: { max_connections: '300' }, live: { max_connections: '200' } });
  assert.deepEqual(r.restart, ['max_connections']);
  assert.match(r.refusals.join('\n'), /RESTART REQUIRED/);
  assert.deepEqual(planPatch({ instance: 'a', desired: { max_connections: '300' }, live: { max_connections: '200' }, allowRestart: true }).refusals, []);
  assert.deepEqual(planPatch({ instance: 'a', desired: { work_mem: '32MB' }, live: { work_mem: '16MB' } }).refusals, []);
});

test('planPatch: replica first for increases, primary first for decreases (H2)', () => {
  const up = { instance: 'p', desired: { max_connections: '300' }, live: { max_connections: '200' }, allowRestart: true };
  assert.match(planPatch({ ...up, peerLive: { max_connections: '200' }, peerIsPrimary: false }).refusals.join('\n'), /apply the replica first/);
  assert.deepEqual(planPatch({ ...up, peerLive: { max_connections: '300' }, peerIsPrimary: false }).refusals, []);
  const repl = { instance: 'r', desired: { max_connections: '150' }, live: { max_connections: '200' }, allowRestart: true };
  assert.match(planPatch({ ...repl, peerLive: { max_connections: '200' }, peerIsPrimary: true }).refusals.join('\n'), /replica would be 150 < the live primary 200/);
  assert.deepEqual(planPatch({ ...repl, peerLive: { max_connections: '100' }, peerIsPrimary: true }).refusals, []);
});

// End to end with a fake gcloud first on PATH: describe returns canned per-instance flags (or fails), patch is recorded.
function withFakeGcloud({ live, fail = [], instances }, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'csql-'));
  try {
    const log = join(dir, 'calls.log');
    const bin = join(dir, 'gcloud');
    for (const [name, flags] of Object.entries(live)) writeFileSync(join(dir, `live-${name}.json`), JSON.stringify({ settings: { databaseFlags: fl(flags) } }));
    writeFileSync(bin, `#!/usr/bin/env bash
echo "$*" >> "${log}"
if [[ "$3" == describe ]]; then
  case " ${fail.join(' ')} " in *" $4 "*) echo "ERROR: (gcloud.sql.instances.describe) HTTPError 403: denied for $4" >&2; echo "second line" >&2; exit 1;; esac
  cat "${dir}/live-$4.json"
fi
`);
    chmodSync(bin, 0o755);
    const manifest = join(dir, 'm.json');
    writeFileSync(manifest, JSON.stringify({ project: 'p', instances }));
    return fn({ env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, log, manifest });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const script = (n) => new URL(`../ops/cloudsql/${n}`, import.meta.url).pathname;
const calls = (log) => { try { return readFileSync(log, 'utf8'); } catch { return ''; } };
const patches = (log) => calls(log).split('\n').filter((l) => l.includes(' patch '));
const node = (args, env) => spawnSync('node', args, { env, encoding: 'utf8' });
const single = { 'wb-pg': { flags: { a: '1' } } };
const pair = (p, r) => ({ 'wb-pg': { flags: p }, 'wb-pg-replica': { replicaOf: 'wb-pg', flags: r } });

test('drift-check: exit 0 in sync, 1 on drift', () => {
  withFakeGcloud({ live: { 'wb-pg': { a: '1' } }, instances: single }, ({ env, manifest }) => {
    assert.equal(node([script('drift-check.mjs'), '--manifest', manifest], env).status, 0);
  });
  withFakeGcloud({ live: { 'wb-pg': { a: '2' } }, instances: single }, ({ env, manifest }) => {
    const r = node([script('drift-check.mjs'), '--manifest', manifest], env);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /changed {2}a/);
  });
});

test('drift-check: unknown option or instance exits 2 (M2)', () => {
  withFakeGcloud({ live: { 'wb-pg': { a: '1' } }, instances: single }, ({ env, manifest, log }) => {
    assert.equal(node([script('drift-check.mjs'), '--manifest', manifest, '--bogus'], env).status, 2);
    const r = node([script('drift-check.mjs'), '--manifest', manifest, 'wb-typo'], env);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /wb-typo is not in the manifest/);
    assert.equal(node([script('drift-check.mjs'), '--manifest'], env).status, 2);
    assert.equal(calls(log), '');
  });
});

test('drift-check: a failing instance does not hide the others; exit 2 wins and gcloud\'s reason shows (L1)', () => {
  const live = { 'wb-pg': { a: '1' }, 'wb-pg-replica': { a: '9' } };
  withFakeGcloud({ live, fail: ['wb-pg'], instances: pair({ a: '1' }, { a: '1' }) }, ({ env, manifest }) => {
    const r = node([script('drift-check.mjs'), '--manifest', manifest], env);
    assert.equal(r.status, 2);
    assert.match(r.stdout, /wb-pg: could not check \(ERROR: \(gcloud\.sql\.instances\.describe\) HTTPError 403/);
    assert.doesNotMatch(r.stdout, /second line/);
    assert.match(r.stdout, /wb-pg-replica: DRIFT/);
  });
});

test('apply-flags: dry run by default never patches, prints the full resulting set; instance is required', () => {
  withFakeGcloud({ live: { 'wb-pg': {} }, instances: single }, ({ env, log, manifest }) => {
    const dry = node([script('apply-flags.mjs'), '--manifest', manifest, 'wb-pg'], env);
    assert.equal(dry.status, 0);
    assert.match(dry.stdout, /dry run/);
    assert.match(dry.stdout, /resulting flags: a=1/);
    assert.equal(patches(log).length, 0);
    assert.equal(node([script('apply-flags.mjs'), '--manifest', manifest], env).status, 2);
    assert.equal(node([script('apply-flags.mjs'), '--manifest', manifest, 'wb-typo'], env).status, 2);
    assert.equal(node([script('apply-flags.mjs'), '--manifest', manifest, '--bogus', 'wb-pg'], env).status, 2);
    assert.equal(node([script('apply-flags.mjs'), '--manifest'], env).status, 2);
  });
});

test('apply-flags: --apply needs --confirm=<instance>, then patches once with no --quiet', () => {
  withFakeGcloud({ live: { 'wb-pg': {} }, instances: single }, ({ env, log, manifest }) => {
    const no = node([script('apply-flags.mjs'), '--apply', '--manifest', manifest, 'wb-pg'], env);
    assert.equal(no.status, 2);
    assert.match(no.stderr, /--confirm=wb-pg/);
    assert.equal(patches(log).length, 0);
    assert.equal(node([script('apply-flags.mjs'), '--apply', '--confirm=other', '--manifest', manifest, 'wb-pg'], env).status, 2);
    assert.equal(node([script('apply-flags.mjs'), '--confirm=wb-pg', '--manifest', manifest, 'wb-pg'], env).status, 2);
    const ok = node([script('apply-flags.mjs'), '--apply', '--confirm=wb-pg', '--manifest', manifest, 'wb-pg'], env);
    assert.equal(ok.status, 0);
    assert.equal(patches(log).length, 1);
    assert.match(patches(log)[0], /--database-flags=a=1$/);
    assert.doesNotMatch(calls(log), /--quiet|--clear-database-flags/);
  });
});

test('apply-flags: in sync patches nothing', () => {
  withFakeGcloud({ live: { 'wb-pg': { a: '1' } }, instances: single }, ({ env, log, manifest }) => {
    assert.equal(node([script('apply-flags.mjs'), '--apply', '--confirm=wb-pg', '--manifest', manifest, 'wb-pg'], env).status, 0);
    assert.equal(patches(log).length, 0);
  });
});

test('apply-flags: live extras block the patch until named in --remove (H1)', () => {
  withFakeGcloud({ live: { 'wb-pg': { a: '1', keep: 'y', b: 'z' } }, instances: { 'wb-pg': { flags: { a: '2' } } } }, ({ env, log, manifest }) => {
    const args = ['--apply', '--confirm=wb-pg', '--manifest', manifest];
    const r = node([script('apply-flags.mjs'), ...args, 'wb-pg'], env);
    assert.equal(r.status, 2);
    assert.match(r.stdout, /REFUSED: live flags not in the manifest would be DELETED: keep, b/);
    assert.equal(patches(log).length, 0);
    assert.equal(node([script('apply-flags.mjs'), ...args, '--remove', 'keep', 'wb-pg'], env).status, 2);
    assert.equal(node([script('apply-flags.mjs'), ...args, '--remove=keep,b', 'wb-pg'], env).status, 0);
    assert.equal(patches(log).length, 1);
    assert.match(patches(log)[0], /--database-flags=a=2$/);
  });
});

test('apply-flags: an empty manifest never clears the live flags (H1)', () => {
  withFakeGcloud({ live: { 'wb-pg': { a: '1' } }, instances: { 'wb-pg': { flags: {} } } }, ({ env, log, manifest }) => {
    const r = node([script('apply-flags.mjs'), '--apply', '--confirm=wb-pg', '--remove=a', '--manifest', manifest, 'wb-pg'], env);
    assert.equal(r.status, 2);
    assert.match(r.stdout, /empty set/);
    assert.equal(patches(log).length, 0);
    assert.doesNotMatch(calls(log), /clear-database-flags/);
  });
});

test('apply-flags: restart flags need --allow-restart (H2)', () => {
  const instances = { 'wb-pg': { flags: { max_connections: '300' } } };
  withFakeGcloud({ live: { 'wb-pg': { max_connections: '200' } }, instances }, ({ env, log, manifest }) => {
    const args = ['--apply', '--confirm=wb-pg', '--manifest', manifest, 'wb-pg'];
    const r = node([script('apply-flags.mjs'), ...args], env);
    assert.equal(r.status, 2);
    assert.match(r.stdout, /RESTART REQUIRED/);
    assert.equal(patches(log).length, 0);
    assert.equal(node([script('apply-flags.mjs'), '--allow-restart', ...args], env).status, 0);
    assert.equal(patches(log).length, 1);
  });
});

test('apply-flags: primary is refused until the replica is raised; the replica goes first (H2)', () => {
  const instances = pair({ max_connections: '300' }, { max_connections: '300' });
  withFakeGcloud({ live: { 'wb-pg': { max_connections: '200' }, 'wb-pg-replica': { max_connections: '200' } }, instances }, ({ env, log, manifest }) => {
    const common = ['--apply', '--allow-restart', '--manifest', manifest];
    const p = node([script('apply-flags.mjs'), ...common, '--confirm=wb-pg', 'wb-pg'], env);
    assert.equal(p.status, 2);
    assert.match(p.stdout, /apply the replica first/);
    assert.equal(patches(log).length, 0);
    assert.equal(node([script('apply-flags.mjs'), ...common, '--confirm=wb-pg-replica', 'wb-pg-replica'], env).status, 0);
    assert.equal(patches(log).length, 1);
    assert.match(patches(log)[0], /patch wb-pg-replica /);
  });
});

test('apply-flags: a manifest whose replica is below the primary is refused outright', () => {
  withFakeGcloud({ live: { 'wb-pg': {}, 'wb-pg-replica': {} }, instances: pair({ max_connections: '300' }, { max_connections: '200' }) }, ({ env, log, manifest }) => {
    const r = node([script('apply-flags.mjs'), '--apply', '--allow-restart', '--confirm=wb-pg-replica', '--manifest', manifest, 'wb-pg-replica'], env);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /must be >=/);
    assert.equal(patches(log).length, 0);
  });
});
});
