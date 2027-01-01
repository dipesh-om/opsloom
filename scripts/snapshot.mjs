#!/usr/bin/env node
// Seed snapshot cache CLI (design §4).
//
//   node scripts/snapshot.mjs list                list the finished snapshots (tier, key, build time, size)
//   node scripts/snapshot.mjs key <t1|t2> [ref]   print the snapshot key of a tier at a git ref (default HEAD)
//
//   node scripts/snapshot.mjs build t1 [--base <3 digits>] [--verify]   build the tier's snapshot in THIS worktree's stack (run it through
//                                                 `heavy-run snapshot -- …`). Uses mocks and a server on the stack's ports.
//   node scripts/snapshot.mjs build t2 --world sample-ops [--base <3 digits>]   t2 of the sample-ops world (scripts/seed/sample-ops.mjs --tier t2, the import path), with mail and mocks, drain up to 15 min;
//                                                 the release dump (scripts/seed/live-dump.mjs) is built from it.

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import pg from 'pg';
import { builtKeys, cacheDir, readManifest, retain, writeManifest } from './lib/snapshot-cache.mjs';
import { COUNTS_SQL, DRAIN_SQL, SCRUB_SQL, acquireLock, assertOwnProcess, jobFields, waitDrained, waitForBuild } from './lib/snapshot-build.mjs';
import { snapshotKey, treeIdsAt } from './lib/snapshot-key.mjs';
import { parseEnv } from './lib/stack.mjs';
import { KNOWN_QUEUES, QUEUE_PREFIX } from './lib/queues.mjs';
import { IMPORT_VERSION as SAMPLE_OPS_IMPORT_VERSION } from './seed/sample-ops/rows.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function dirSize(dir) {
  try {
    return fs.readdirSync(dir).reduce((n, f) => { try { return n + fs.statSync(path.join(dir, f)).size; } catch { return n; } }, 0);
  } catch {
    return 0;
  }
}

export function listLines() {
  const lines = [];
  for (const tier of ['t1', 't2']) {
    for (const key of builtKeys(tier).reverse()) {
      const dir = cacheDir(tier, key);
      const m = readManifest(dir);
      lines.push(`${tier} ${key.slice(0, 12)} built ${m?.builtAt ?? '?'} in ${m?.buildSeconds ?? '?'}s, ${(dirSize(dir) / 1048576).toFixed(1)} MiB`);
    }
  }
  return lines.length ? lines : ['no snapshots'];
}

const sh = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { cwd: root, stdio: 'inherit', ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args.slice(0, 3).join(' ')} failed (exit ${r.status})`);
};

function dockerArgv() {
  if (process.env.DOCKER) return process.env.DOCKER.split(/\s+/);
  return spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0 ? ['docker'] : ['sudo', '-n', 'docker'];
}

async function waitUp(url, what, ms = 180_000) {
  const end = Date.now() + ms;
  for (;;) {
    try {
      await fetch(url);
      return;
    } catch {
      if (Date.now() > end) throw new Error(`${what} did not answer at ${url} within ${ms / 1000} s`);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

/** Starts a long-running child in its own process group, logging to a file in .test-results (never to the terminal: env holds secrets). */
function start(label, cmd, args, cwd, env) {
  fs.mkdirSync(path.join(root, '.test-results'), { recursive: true });
  const out = fs.openSync(path.join(root, '.test-results', `snapshot-${label}.log`), 'w');
  const child = spawn(cmd, args, { cwd, env, detached: true, stdio: ['ignore', out, out] });
  child.unref();
  return child.pid;
}

const groupAlive = (pgid) => {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};

/**
 * Stops a process group this build started, after checking the leader's cwd is inside this worktree (never by name pattern), and
 * waits until the group is gone (SIGKILL after 15 s), so nothing writes to the database after this returns.
 */
async function stop(pid) {
  if (!pid) return;
  try {
    assertOwnProcess(pid, root);
    process.kill(-pid, 'SIGTERM');
  } catch (e) {
    if (e.code === 'ESRCH') return;
    if (e.code === 'ENOENT') {
      if (groupAlive(pid)) console.error(`pid ${pid} is gone but its process group is not: stop it by hand (cwd cannot be checked)`);
      return;
    }
    console.error(`not stopping pid ${pid}: ${e.message}`);
    return;
  }
  for (let i = 0; i < 30 && groupAlive(pid); i++) await new Promise((r) => setTimeout(r, 500));
  if (groupAlive(pid)) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      /* gone */
    }
    for (let i = 0; i < 10 && groupAlive(pid); i++) await new Promise((r) => setTimeout(r, 200));
  }
}

/** The import-mode version of each T2 world: a change to how the world is loaded makes a new key. */
export const WORLD_IMPORT_VERSION = Object.freeze({ 'sample-ops': SAMPLE_OPS_IMPORT_VERSION });

/** The seed scripts a tier runs, in order. T1: the core workspace, then Sample Ops. */
export const seedScripts = (tier) => (tier === 't2' ? [['scripts/seed/core.mjs'], ['scripts/seed/sample-ops.mjs', '--tier', 't2']] : [['scripts/seed/core.mjs'], ['scripts/seed/sample-ops.mjs', '--tier', 't1']]);

export async function build(tier, { base, verify = false, world } = {}) {
  if (tier !== 't1' && tier !== 't2') throw new Error(`build: tier must be t1 or t2, got ${tier}`);
  if (tier === 't2' && !WORLD_IMPORT_VERSION[world]) throw new Error(`build: t2 needs --world ${Object.keys(WORLD_IMPORT_VERSION).join('|')}`);
  if (tier === 't1' && world) throw new Error('build: --world is only for t2');
  const key = tier === 't2' ? snapshotKey({ tier, treeIds: treeIdsAt('HEAD'), importVersion: WORLD_IMPORT_VERSION[world] }) : snapshotKey({ tier, treeIds: treeIdsAt('HEAD') });
  const dir = cacheDir(tier, key);
  if (readManifest(dir)) return console.log(`${tier} ${key.slice(0, 12)} is up to date`);
  // SNAPSHOT_WAIT_MIN (CI, scripts/ci/snapshot-store.mjs): shards of one run share a store, the first builds and the others wait for it; unset = refuse at once
  const got = await waitForBuild({ tryLock: () => acquireLock(tier), built: () => readManifest(dir) !== null, timeoutMs: Number(process.env.SNAPSHOT_WAIT_MIN || 0) * 60_000, tier });
  if (got.built) return console.log(`${tier} ${key.slice(0, 12)} was built by another job`);
  const lock = got.lock;
  const t0 = Date.now();
  const pids = [];
  try {
    if (readManifest(dir)) return console.log(`${tier} ${key.slice(0, 12)} was built meanwhile`);
    fs.rmSync(dir, { recursive: true, force: true }); // an unfinished earlier build
    const name = process.env.STACK_DIR_NAME || path.basename(root);
    const saved = fs.existsSync(path.join(root, '.env.stack')) ? parseEnv(fs.readFileSync(path.join(root, '.env.stack'), 'utf8')) : {};
    const b = base ?? saved.STACK_BASE;
    if (!b) throw new Error('build: no stack port base (pass --base <3 digits> or run stack.mjs up first)');
    sh(process.execPath, ['scripts/stack.mjs', 'reset', name, String(b), '--with', tier === 't2' ? 'mail,mocks' : 'mocks']);
    const env = parseEnv(fs.readFileSync(path.join(root, '.env.stack'), 'utf8'));
    // the server trusts these origins for sign-in and the seed sends BUILDER_URL as its Origin: both must name THIS stack, not an old .env.seed
    const urls = { BUILDER_URL: `http://127.0.0.1:${env.BUILDER_PORT}`, OPS_URL: `http://127.0.0.1:${env.OPS_PORT}`, PLATFORM_URL: `http://127.0.0.1:${env.PORT}` };
    const appEnv = { ...process.env, ...env, ...urls, NODE_ENV: 'development', RATE_LIMIT_SEED_EXEMPT: '1', ENABLE_MOCK_APIS: 'true', SNAPSHOT_BUILD: '1' };
    pids.push(start('mocks', process.execPath, ['scripts/mocks/server.mjs'], root, appEnv));
    pids.push(start('server', 'npx', ['nest', 'start'], path.join(root, 'apps/server'), appEnv));
    await waitUp(`http://127.0.0.1:${env.PORT}/health`, 'the server');
    await waitUp(env.MOCKS_URL, 'the mocks');
    for (const script of seedScripts(tier)) sh(process.execPath, script, { env: appEnv });

    const client = new pg.Client({ connectionString: env.DATABASE_URL_DIRECT });
    await client.connect();
    let counts;
    try {
      const { default: IORedis } = await import('ioredis');
      const { Queue } = await import('bullmq');
      const connection = new IORedis(env.REDIS_URL, { maxRetriesPerRequest: null });
      const queues = KNOWN_QUEUES.map((n) => new Queue(n, { connection, prefix: QUEUE_PREFIX }));
      try {
        await waitDrained({
          timeoutMs: tier === 't2' ? 900_000 : 120_000, // t1 settles in seconds, a longer wait only holds the slot; the t2 world drains for minutes
          read: async () => {
            const sql = (await client.query(DRAIN_SQL)).rows[0];
            const per = Object.fromEntries(await Promise.all(queues.map(async (q) => [q.name, await q.getJobCounts('waiting', 'active', 'delayed', 'prioritized')])));
            return { ...sql, ...jobFields(per) };
          },
        });
      } finally {
        await Promise.all(queues.map((q) => q.close()));
        connection.disconnect();
      }
      await stop(pids.pop()); // the server: nothing may write after the scrub and the dump
      await stop(pids.pop());
      for (const q of SCRUB_SQL) await client.query(q);
      await client.query('analyze');
      counts = Object.fromEntries((await client.query(COUNTS_SQL)).rows.map((r) => [r.t, Number(r.n)]));
    } finally {
      await client.end();
    }

    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const docker = dockerArgv();
    const dump = execFileSync(docker[0], [...docker.slice(1), 'exec', '-i', `${env.STACK_PROJECT ?? `wbs-${name}`}-db-1`, 'pg_dump', '-Fc', '-U', 'postgres', '-d', 'postgres', '--exclude-schema=wb_stack'], { maxBuffer: 2 ** 31 - 1 });
    fs.writeFileSync(path.join(dir, 'db.dump'), dump, { mode: 0o600 });
    sh('tar', ['-C', env.STORAGE_DIR, '-cf', path.join(dir, 'files.tar'), '.']);
    const buildSeconds = Math.round((Date.now() - t0) / 1000);
    const manifest = { tier, key, ...(world ? { world } : {}), builtAt: new Date().toISOString(), buildSeconds, counts, head: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim() };
    if (verify) {
     try {
      // idempotence: run the seed again on the stack it just built (server and mocks back up), it must send no write and change no count
      pids.push(start('mocks2', process.execPath, ['scripts/mocks/server.mjs'], root, appEnv));
      pids.push(start('server2', 'npx', ['nest', 'start'], path.join(root, 'apps/server'), appEnv));
      await waitUp(`http://127.0.0.1:${env.PORT}/health`, 'the server');
      await waitUp(env.MOCKS_URL, 'the mocks');
      const t1 = Date.now();
      for (const script of seedScripts(tier)) sh(process.execPath, script, { env: appEnv });
      const again = new pg.Client({ connectionString: env.DATABASE_URL_DIRECT });
      await again.connect();
      let after;
      try {
        after = Object.fromEntries((await again.query(COUNTS_SQL)).rows.map((r) => [r.t, Number(r.n)]));
      } finally {
        await again.end();
      }
      // not seed state: sessions/throttle/outbox/audit are written by the server itself, and scheduler_runs gets one row per scheduler when a server starts
      const diff = Object.keys(counts).filter((t) => counts[t] !== after[t] && !/^(identity\.(sessions|verifications|jwks)|public\.(rate_buckets|queue_outbox|audit_log|scheduler_runs))$/.test(t));
      if (diff.length) {
        throw new Error(`the seed is not idempotent, snapshot discarded: ${diff.map((t) => `${t} ${counts[t]} -> ${after[t]}`).join(', ')}`);
      }
      console.log(`idempotent re-run ok in ${((Date.now() - t1) / 1000).toFixed(1)} s`);
     } catch (e) {
      fs.rmSync(dir, { recursive: true, force: true }); // an unverified snapshot is not published
      throw e;
     }
    }
    writeManifest(dir, manifest);
    const removed = process.env.SNAPSHOT_RETAIN === 'off' ? [] : retain(tier, new Set([key])); // off: a shared store is pruned by scripts/ci/snapshot-store.mjs, under its own lock
    console.log(`${tier} ${key.slice(0, 12)} built in ${buildSeconds} s (${Object.keys(counts).length} tables counted, ${removed.length} old removed)`);
  } finally {
    for (const pid of pids.reverse()) await stop(pid);
    lock.release();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, ...rest] = process.argv.slice(2);
  try {
    if (cmd === 'list') console.log(listLines().join('\n'));
    else if (cmd === 'key') {
      const [tier, ref = 'HEAD'] = rest;
      console.log(snapshotKey({ tier, treeIds: treeIdsAt(ref) }));
    } else if (cmd === 'build') {
      const bi = rest.indexOf('--base');
      await build(rest[0], { base: bi >= 0 ? rest[bi + 1] : undefined, verify: rest.includes('--verify'), world: rest.includes('--world') ? rest[rest.indexOf('--world') + 1] : undefined });
    } else {
      console.error('usage: node scripts/snapshot.mjs list | key <t1|t2> [ref] | build t1 [--base <3 digits>] [--verify] | build t2 --world sample-ops [--base <3 digits>]');
      process.exit(2);
    }
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
