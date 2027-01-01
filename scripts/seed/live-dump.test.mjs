import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { checkDir, resolvePgRestore } from '../lib/release-dump.mjs';
import { build, check, recordRestore, recordRestoreArgs, requireShipEnv, ship, shipArgs } from './live-dump.mjs';

const SHA = 'a'.repeat(40);
const ENV = { WB_PREPROD_HOST: 'h', WB_PREPROD_ZONE: 'z', WB_PREPROD_PROJECT: 'p' };

describe('[platform] live dump', () => {
  test('ship refuses when WB_PREPROD_HOST, WB_PREPROD_ZONE or WB_PREPROD_PROJECT is unset', async () => {
    assert.deepEqual(requireShipEnv(ENV), { host: 'h', zone: 'z', project: 'p' });
    for (const k of Object.keys(ENV)) {
      assert.throws(() => requireShipEnv({ ...ENV, [k]: '' }), new RegExp(k));
      const calls = [];
      await assert.rejects(ship(SHA, { env: { ...ENV, [k]: '' }, check: async () => [], run: (a) => { calls.push(a); return 0; } }), new RegExp(k));
      assert.equal(calls.length, 0);
    }
  });

  test('ship runs no gcloud call when the release dump check fails', async () => {
    const calls = [];
    await assert.rejects(ship(SHA, { env: ENV, check: async () => ['db.dump sha256 x differs'], run: (a) => { calls.push(a); return 0; } }), /refusing to ship.*db\.dump sha256/s);
    assert.equal(calls.length, 0);
  });

  test('ship runs mkdir, scp, then the remote sha256sum after a clean check', async () => {
    const calls = [];
    await ship(SHA, { env: ENV, check: async () => [], run: (a) => { calls.push(a); return 0; } });
    assert.equal(calls.length, 3);
    assert.ok(calls.every((a) => a[0] === 'gcloud'));
    assert.match(calls[0].join(' '), /mkdir -p/);
    assert.equal(calls[1][2], 'scp');
    assert.match(calls[2].join(' '), /sha256sum -c/);
  });

  test('shipArgs tunnels through IAP, creates the target dir, copies the files and checks sha256 remotely', () => {
    const [mk, scp, check] = shipArgs({ sha: SHA, dir: '/tmp/rel', host: 'h', zone: 'z', project: 'p' });
    const target = `/srv/wb/dumps/${SHA}`;
    for (const a of [mk, scp, check]) assert.ok(a.includes('--tunnel-through-iap'));
    assert.match(mk.join(' '), new RegExp(`mkdir -p ${target}`));
    assert.ok(scp.includes('/tmp/rel/db.dump') && scp.includes('/tmp/rel/files.tar') && scp.includes('/tmp/rel/manifest.json') && scp.includes('/tmp/rel/SHA256SUMS'));
    assert.equal(scp.at(-1), `h:${target}/`);
    assert.ok(!scp.includes('--recurse'));
    assert.match(check.join(' '), new RegExp(`cd ${target} && sha256sum -c SHA256SUMS`));
  });

  test('build accepts --world sample-ops and refuses an unknown world', async () => {
    let seen;
    await build(SHA, { world: 'sample-ops', steps: { checkout: () => {}, pgRestore: () => '/stub/pg_restore', snapshot: async (_sha, o) => { seen = o.world; } } });
    assert.equal(seen, 'sample-ops');
    await assert.rejects(build(SHA, { world: 'moon', steps: { checkout: () => {}, pgRestore: () => '/stub/pg_restore' } }), /unknown world moon/);
  });

  test('build removes the release dir when a later step throws', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reldump-'));
    process.env.SEED_CACHE_DIR = root;
    try {
      const dir = path.join(root, 'release', SHA);
      await assert.rejects(build(SHA, { world: 'sample-ops', steps: { checkout: () => {}, pgRestore: () => '/stub/pg_restore', snapshot: async () => { fs.mkdirSync(dir, { recursive: true }); throw new Error('boom'); } } }), /boom/);
      assert.ok(!fs.existsSync(dir));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      delete process.env.SEED_CACHE_DIR;
    }
  });

  test('build fails on a missing pg_restore before the world build starts', async () => {
    let built = false;
    const pgRestore = () => resolvePgRestore({ env: { PATH: '/nonexistent' }, home: '/nonexistent', exists: () => false });
    await assert.rejects(build(SHA, { world: 'sample-ops', steps: { checkout: () => {}, pgRestore, snapshot: async () => { built = true; } } }), /pg_restore not found: set PG_RESTORE_BIN/);
    assert.equal(built, false);
  });

  test('pg_restore is found by PG_RESTORE_BIN, then ~/.local/wb-pgclient/bin, then the PATH', () => {
    const has = (...files) => (f) => files.includes(f);
    const home = '/h';
    const local = '/h/.local/wb-pgclient/bin/pg_restore';
    assert.equal(resolvePgRestore({ env: { PG_RESTORE_BIN: '/x/pg_restore', PATH: '/p' }, home, exists: has('/x/pg_restore', local, '/p/pg_restore') }), '/x/pg_restore');
    assert.equal(resolvePgRestore({ env: { PATH: '/p' }, home, exists: has(local, '/p/pg_restore') }), local);
    assert.equal(resolvePgRestore({ env: { PATH: '/a:/p' }, home, exists: has('/p/pg_restore') }), '/p/pg_restore');
    assert.equal(resolvePgRestore({ env: { PG_RESTORE_BIN: 'pg_restore', PATH: '/a:/p' }, home, exists: has('/p/pg_restore') }), '/p/pg_restore');
    assert.throws(() => resolvePgRestore({ env: { PG_RESTORE_BIN: 'pg_restore', PATH: '/a' }, home, exists: has() }), /does not exist/);
    assert.throws(() => resolvePgRestore({ env: { PG_RESTORE_BIN: '/gone', PATH: '/p' }, home, exists: has(local, '/p/pg_restore') }), /PG_RESTORE_BIN names a file that does not exist/);
    assert.throws(() => resolvePgRestore({ env: { PATH: '/p' }, home, exists: has() }), new RegExp(local.replace(/\./g, '\\.')));
  });

  test('check reads LIVE_RESTORE_DUMP_DIR/<sha> when it is set, else the build cache', () => {
    const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'reldump-'));
    try {
      process.env.SEED_CACHE_DIR = cache;
      assert.equal(checkDir(SHA, {}), path.join(cache, 'release', SHA));
      assert.equal(checkDir(SHA, { LIVE_RESTORE_DUMP_DIR: '/srv/wb/dumps' }), `/srv/wb/dumps/${SHA}`);
      assert.throws(() => checkDir('nope', { LIVE_RESTORE_DUMP_DIR: '/srv/wb/dumps' }), /40 lowercase hex/);
    } finally {
      delete process.env.SEED_CACHE_DIR;
      fs.rmSync(cache, { recursive: true, force: true });
    }
  });

  test('check lists the dump with the resolved pg_restore and reads the files from the given dir', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reldump-'));
    try {
      fs.writeFileSync(path.join(dir, 'manifest.json'), '{}');
      fs.writeFileSync(path.join(dir, 'db.dump'), 'fictional');
      fs.writeFileSync(path.join(dir, 'files.tar'), 'fictional');
      const fake = path.join(dir, 'fake-pg-restore');
      fs.writeFileSync(fake, '#!/bin/sh\necho "; fictional list"\n', { mode: 0o755 });
      const problems = await check(SHA, { dir, pgRestore: fake });
      assert.ok(Array.isArray(problems) && problems.length > 0); // the fictional manifest is not a release; it was read from `dir`, not the cache
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('recordRestoreArgs copies restore.json back from the VM dump dir into the release dir over IAP', () => {
    const [scp, ...more] = recordRestoreArgs({ sha: SHA, dir: '/tmp/rel', host: 'h', zone: 'z', project: 'p' });
    assert.equal(more.length, 0);
    assert.deepEqual(scp.slice(0, 3), ['gcloud', 'compute', 'scp']);
    assert.ok(scp.includes('--tunnel-through-iap') && scp.includes('--zone=z') && scp.includes('--project=p'));
    assert.deepEqual(scp.slice(-2), [`h:/srv/wb/dumps/${SHA}/restore.json`, '/tmp/rel/restore.json']);
  });

  test('record-restore refuses without the env, and without a release dir, running nothing', async () => {
    const calls = [];
    const run = (a) => { calls.push(a); return 0; };
    await assert.rejects(recordRestore(SHA, { env: { ...ENV, WB_PREPROD_ZONE: '' }, run }), /WB_PREPROD_ZONE/);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reldump-'));
    process.env.SEED_CACHE_DIR = root;
    try {
      await assert.rejects(recordRestore(SHA, { env: ENV, run }), /no release dir/);
      assert.equal(calls.length, 0);
      fs.mkdirSync(path.join(root, 'release', SHA), { recursive: true });
      await recordRestore(SHA, { env: ENV, run });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].at(-1), path.join(root, 'release', SHA, 'restore.json'));
      await assert.rejects(recordRestore(SHA, { env: ENV, run: () => 1 }), /failed \(exit 1\)/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      delete process.env.SEED_CACHE_DIR;
    }
  });

  test('no live host, zone or project literal appears in the source', () => {
    const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'live-dump.mjs'), 'utf8');
    assert.doesNotMatch(src, new RegExp(`${['car', 'rum'].join('')}|\\b(asia|europe|us)-`, 'i'));
  });
});
