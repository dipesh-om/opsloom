#!/usr/bin/env node
// Plain dev/agent stack (Supabase reduction D1, §14): Postgres 17 (+ pgTAP) and Redis per worktree, no Supabase CLI.
//
//   node scripts/stack.mjs up <name> <base> [--tier t1|t2] [--world sample-ops] [--with mail,mocks] [--no-dev-seed|--dev-seed]
//                                                start the stack, wait for health, load SQL once, write .env.stack;
//                                                mail (Mailpit) and mocks (MOCKS_URL) are opt-in; --tier t1|t2 restores the snapshot keyed by this checkout
//                                                (roles from db/bootstrap.sql, then pg_restore without the view data, report view refresh,
//                                                files, count check, wb_stack.snapshot); it never builds one;
//                                                --no-dev-seed skips db/seed.dev.sql (its users sign in with a published password: use it for a
//                                                stack anyone else can reach) and records STACK_DEV_SEED=off, which reset keeps; --dev-seed turns it back on
//   node scripts/stack.mjs down <name> [<base>]  remove only this project's containers and volumes (by compose project)
//   node scripts/stack.mjs status <name> [<base>]  state of each container plus RAM
//   node scripts/stack.mjs env <name> [<base>]   print where .env.stack is and which variables it holds (no values)
//   node scripts/stack.mjs reset <name> <base>   down, then up: a fresh volume, bootstrap and migrations reloaded; takes the up flags,
//                                                and without them keeps the stack's --with services and STACK_DEV_SEED
//
// <name> is the worktree name (compose project `wb-<name>`); <base> is a 3-digit port base in 554-650 (580-650 are the CI runners', see docs/guides/run-the-stack-locally.md). Ports:
// <base>01 builder, 02 ops, 03 api, 04 mocks, 22 Postgres, 79 Redis; all on 127.0.0.1. DOCKER overrides the CLI
// (default `docker`, or `sudo -n docker` when the current user cannot reach the daemon).

import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { bootstrapSql } from './lib/db/create.mjs';
import { builtKeys, cacheDir, readManifest } from './lib/snapshot-cache.mjs';
import { COUNTS_SQL, lockHeld } from './lib/snapshot-build.mjs';
import { KEY_PATHS, snapshotKey, treeIdsAt } from './lib/snapshot-key.mjs';
import { matviewDataNames, refreshReportViewsIn, UNPOPULATED_REPORT_VIEWS_SQL, withoutMatviewData } from './lib/report-views.mjs';
import { assertLocalTarget, createRolesSql, markerSql, notReadyMessage, pgRestoreArgs, planRestore, stackUrlRewriteSql, tierEnv, unrefreshedViewsMessage, verifyCounts, workspaceRolesIn } from './lib/snapshot-restore.mjs';
import { WORLD_IMPORT_VERSION } from './snapshot.mjs';
import { portFree, portHolder, startWithPortRetry, waitForFreePorts } from './lib/stack-ports.mjs';
import { checkBase, composeArgs, DEV_SEED_OFF, devSeedFor, loadPlan, migrateUrl, parseEnv, parseUpArgs, portsFor, projectName, renderEnv, retryDeps } from './lib/stack.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envFile = path.join(root, '.env.stack');
const composeFile = path.join(root, 'dev/stack/compose.yml');

function dockerCmd() {
  if (process.env.DOCKER) return process.env.DOCKER.split(/\s+/);
  const ok = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;
  return ok ? ['docker'] : ['sudo', '-n', 'docker'];
}
let [bin, ...pre] = dockerCmd();
// sudo resets the environment (env_reset); pass only the compose variables, by name so the password never lands in argv.
if (bin === 'sudo') pre.splice(pre.indexOf('-n') + 1, 0, '--preserve-env=STACK_PG_PORT,STACK_REDIS_PORT,STACK_SMTP_PORT,STACK_MAIL_PORT,STACK_PG_PASSWORD');
const run = (args, opts = {}) => spawnSync(bin, [...pre, ...args], { encoding: 'utf8', ...opts });
const must = (args, opts) => {
  const r = run(args, opts);
  if (r.status !== 0) throw new Error(`docker ${args.slice(0, 3).join(' ')} failed:\n${(r.stderr || r.stdout || '').trim().slice(-1500)}`);
  return r.stdout;
};

function resolve(name, base) {
  const saved = fs.existsSync(envFile) ? parseEnv(fs.readFileSync(envFile, 'utf8')) : {};
  const project = projectName(name);
  if (project !== projectName(process.env.STACK_DIR_NAME || path.basename(root))) throw new Error(`refusing: <name> must be this worktree (${path.basename(root)}), got "${name}"`);
  if (saved.STACK_PROJECT && saved.STACK_PROJECT !== project) throw new Error(`.env.stack belongs to ${saved.STACK_PROJECT}, not ${project}`);
  const b = checkBase(base ?? saved.STACK_BASE);
  if (saved.STACK_BASE && saved.STACK_BASE !== b) throw new Error(`stack ${project} uses port base ${saved.STACK_BASE}, not ${b}; run "down" first`);
  return { project, base: b, ports: portsFor(b), saved };
}

const composeEnv = (s) => ({ ...process.env, STACK_PG_PORT: String(s.ports.pg), STACK_REDIS_PORT: String(s.ports.redis), STACK_SMTP_PORT: String(s.ports.smtp), STACK_MAIL_PORT: String(s.ports.mail), STACK_PG_PASSWORD: s.password ?? 'unused' });
const compose = (s, args, opts) => must(composeArgs(s, composeFile, args), { ...opts, env: composeEnv(s) });

function psql(s, file) {
  let sql = fs.readFileSync(path.join(root, file));
  // bootstrap.sql carries psql variables for the role passwords; a per-worktree stack uses the local ones (same as `db.mjs reset`)
  if (file === 'db/bootstrap.sql') sql = bootstrapSql(sql.toString('utf8'), { wb_owner_password: 'wb_owner_local', wb_service_password: 'wb_service_local', wb_auth_password: 'wb_auth_local' });
  const r = run(['compose', '-p', s.project, '-f', composeFile, 'exec', '-T', 'db', 'psql', '-q', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'postgres'], {
    input: sql, env: { ...process.env, STACK_PG_PORT: String(s.ports.pg), STACK_REDIS_PORT: String(s.ports.redis), STACK_SMTP_PORT: String(s.ports.smtp), STACK_MAIL_PORT: String(s.ports.mail), STACK_PG_PASSWORD: s.password },
  });
  if (r.status !== 0) throw new Error(`${file} failed:\n${(r.stderr || '').trim().slice(-1500)}`);
}

function writeEnv(s) {
  const p = s.ports;
  const url = `postgresql://postgres:${s.password}@127.0.0.1:${p.pg}/postgres`;
  const vars = {
    STACK_PROJECT: s.project, STACK_BASE: s.base, STACK_PG_PASSWORD: s.password,
    // The app connects as wb_service, like production: private.is_member lets a worker transaction in only when
    // session_user = 'wb_service', so a superuser DATABASE_URL fails every worker write (rate_buckets RLS). The superuser URL
    // is for tests and tooling only (adminSql reads DATABASE_URL_ADMIN ?? DATABASE_URL_DIRECT).
    DATABASE_URL: `postgresql://wb_service:wb_service_local@127.0.0.1:${p.pg}/postgres`, DATABASE_URL_DIRECT: url,
    PGHOST: '127.0.0.1', PGPORT: String(p.pg), PGUSER: 'postgres', PGPASSWORD: s.password, PGDATABASE: 'postgres',
    REDIS_URL: `redis://127.0.0.1:${p.redis}`,
    // Identity (Better Auth) is required by the server. Dev defaults: the secret is derived from the stack password, and
    // AUTH_DB_URL connects as wb_auth (local bootstrap password; its search_path is identity, extensions), as in prod.
    BETTER_AUTH_SECRET: crypto.createHash('sha256').update(`better-auth:${s.password}`).digest('hex'),
    AUTH_DB_URL: `postgresql://wb_auth:wb_auth_local@127.0.0.1:${p.pg}/postgres`,
    // Integration-test variables (apps/server/.env.example): local stack only, never a production default. DDL runs as wb_service
    // (as in .env.example), the mock-API connectors may call loopback http, and mail is configured so invitations report emailSent.
    PLATFORM_PUBLIC_URL: `http://127.0.0.1:${p.api}`,
    // Where the builder app answers: the server redirects there after OAuth and the int specs compare against it.
    BUILDER_URL: `http://127.0.0.1:${p.builder}`,
    INTEGRATIONS_ALLOW_PRIVATE: 'true',
    DATABASE_URL_DDL: `postgresql://wb_service:wb_service_local@127.0.0.1:${p.pg}/postgres`,
    MAIL_FROM: 'Opsloom <no-reply@example.com>',
    INTERNAL_TOKEN_SECRET: crypto.createHash('sha256').update(`internal-token:${s.password}`).digest('hex'),
    OAUTH_STATE_SECRET: crypto.createHash('sha256').update(`oauth-state:${s.password}`).digest('hex'),
    // Mailpit (opt-in, `--with mail`): the identity mailer's SMTP sink and its HTTP API for the tests.
    ...(s.mail ? { SMTP_URL: `smtp://127.0.0.1:${p.smtp}`, SMTP_ALLOW_PLAINTEXT: 'true', MAILPIT_URL: `http://127.0.0.1:${p.mail}` } : {}),
    // The mock-API server is a separate process (`--with mocks`); this only records where it listens.
    ...(s.restore ? tierEnv(s.restore.tier, s.restore.key) : {}),
    ...(s.mocks ? { MOCKS_URL: `http://127.0.0.1:${p.mocks}` } : {}),
    // a stack without the dev seed says so, so a later `reset` without flags keeps it that way
    ...(s.devSeed ? {} : { STACK_DEV_SEED: DEV_SEED_OFF }),
    STORAGE_DIR: path.join(root, '.stack-storage'),
    PORT: String(p.api), BUILDER_PORT: String(p.builder), OPS_PORT: String(p.ops), MOCKS_PORT: String(p.mocks),
  };
  fs.rmSync(envFile, { force: true });  // so the mode below applies even if an old file was wider
  fs.writeFileSync(envFile, renderEnv(vars), { mode: 0o600 });
  fs.mkdirSync(vars.STORAGE_DIR, { recursive: true });
}

/** Which snapshot this checkout wants; waits (up to 30 min) while a builder holds the tier lock, never builds, never takes a stale key. */
async function restorePlan(tier, world = 'sample-ops') {
  // a t2 key carries the world's import version, as `snapshot.mjs build` computes it; sample-ops is the only t2 world
  const wantKey = snapshotKey({ tier, treeIds: treeIdsAt('HEAD'), ...(tier === 't2' ? { importVersion: WORLD_IMPORT_VERSION[world] } : {}) });
  const dirty = execFileSync('git', ['status', '--porcelain', '--', ...KEY_PATHS], { cwd: root, encoding: 'utf8' }).trim();
  if (dirty) console.warn('note: uncommitted changes under the snapshot key paths are not part of the key (it is computed from HEAD):\n' + dirty.split('\n').slice(0, 5).join('\n'));
  const deadline = Date.now() + 30 * 60_000;
  for (;;) {
    const plan = planRestore({ tier, wantKey, available: builtKeys(tier).filter((k) => readManifest(cacheDir(tier, k))), locked: lockHeld(tier) });
    const bad = notReadyMessage(plan, tier);
    if (bad) throw new Error(bad);
    if (plan.action === 'restore') return { tier, key: plan.key, dir: cacheDir(tier, plan.key) };
    if (Date.now() > deadline) throw new Error(`snapshot ${tier}/${wantKey.slice(0, 12)} is still building (a builder holds ~/seed-cache/${tier}/.lock)`);
    console.log(`snapshot ${tier}/${wantKey.slice(0, 12)} is being built; waiting …`);
    await new Promise((r) => setTimeout(r, 5000));
  }
}

/** Restores the snapshot into a stack that has had only db/bootstrap.sql: database, files, row counts against the manifest, then the markers. */
async function restoreSnapshot(s) {
  const { tier, key, dir } = s.restore;
  assertLocalTarget(`postgresql://127.0.0.1:${s.ports.pg}/postgres`);
  const t0 = Date.now();
  const manifest = readManifest(dir);
  const dump = path.join(dir, 'db.dump');
  compose(s, ['cp', dump, 'db:/tmp/db.dump']);
  // per-workspace roles are cluster-wide, so the dump only refers to them: create the ones it names before its grants run
  const roles = workspaceRolesIn(must(['compose', '-p', s.project, '-f', composeFile, 'exec', '-T', 'db', 'pg_restore', '-f', '-', '/tmp/db.dump'], { maxBuffer: 2 ** 30, env: composeEnv(s) }));
  if (roles.length) compose(s, ['exec', '-T', 'db', 'psql', '-q', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'postgres', '-c', createRolesSql(roles)]);
  // the dump's MATERIALIZED VIEW DATA entries would refresh each populated report view as its owner under row security, which fails
  // (lib/report-views.mjs): restore everything else from a filtered list, then refresh those views below, as the live restore does
  const list = must(['compose', '-p', s.project, '-f', composeFile, 'exec', '-T', 'db', 'pg_restore', '--list', '/tmp/db.dump'], { maxBuffer: 2 ** 28, env: composeEnv(s) });
  const populated = matviewDataNames(list);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stack-restore-'));
  try {
    fs.writeFileSync(path.join(tmp, 'db.list'), withoutMatviewData(list), { mode: 0o600 });
    compose(s, ['cp', path.join(tmp, 'db.list'), 'db:/tmp/db.list']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  const r = run(['compose', '-p', s.project, '-f', composeFile, 'exec', '-T', 'db', ...pgRestoreArgs()], { env: composeEnv(s) });
  compose(s, ['exec', '-T', 'db', 'rm', '-f', '/tmp/db.dump', '/tmp/db.list']);
  if (r.status !== 0) throw new Error(`pg_restore failed (exit ${r.status}):\n${(r.stderr || '').trim().slice(-1500)}`);
  const storage = path.join(root, '.stack-storage');
  fs.mkdirSync(storage, { recursive: true });
  const tar = spawnSync('tar', ['-C', storage, '-xf', path.join(dir, 'files.tar')], { stdio: 'inherit' });
  if (tar.status !== 0) throw new Error('untar of files.tar failed');
  const target = `postgresql://postgres:${s.password}@127.0.0.1:${s.ports.pg}/postgres`;
  assertLocalTarget(target);
  const client = new pg.Client({ connectionString: target });
  await client.connect();
  try {
    if (populated.length) {
      const want = new Set(populated);
      const views = (await client.query(UNPOPULATED_REPORT_VIEWS_SQL)).rows.filter((x) => want.has(`${x.s}.${x.v}`));
      await client.query('set role wb_ddl');
      await refreshReportViewsIn(client, views);
      await client.query('reset role');
      // every view the dump held populated must be populated again, report view or not: the e2e reads them
      const empty = (await client.query("select schemaname || '.' || matviewname as n from pg_matviews where not ispopulated")).rows.map((x) => x.n).filter((n) => want.has(n)).sort();
      const bad = unrefreshedViewsMessage(empty);
      if (bad) throw new Error(bad);
    }
    const restored = Object.fromEntries((await client.query(COUNTS_SQL)).rows.map((x) => [x.t, Number(x.n)]));
    const diff = verifyCounts(manifest.counts, restored);
    if (diff.length) throw new Error(`restored ${tier}/${key.slice(0, 12)} does not match its manifest:\n${diff.slice(0, 20).join('\n')}`);
    // the dump holds the builder stack's loopback URLs (the mocks in connectors and inflow connections): point them at this stack's ports
    await client.query(`begin;\n${stackUrlRewriteSql(s.base)};\ncommit`);
    await client.query(markerSql(tier, key));
  } finally {
    await client.end();
  }
  console.log(`restored ${tier}/${key.slice(0, 12)} in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
}

/** The host ports compose publishes for this stack (the mail ports only with the mail profile). */
const hostPorts = (s) => ({ db: s.ports.pg, redis: s.ports.redis, ...(s.mail ? { smtp: s.ports.smtp, mailpit: s.ports.mail } : {}) });

/** Who holds a host port: `ss` (the process, only for the same user or root) and the docker container publishing it (`ss` shows no PID for docker-proxy to a non-root runner). */
const holderOf = (port) => `${portHolder(port)}; docker containers publishing it: ${run(['ps', '--filter', `publish=${port}`, '--format', '{{.Names}}']).stdout.trim().split('\n').join(', ') || 'none'}`;

async function up(name, base, opts = {}) {
  const s = { ...resolve(name, base), mail: !!opts.with?.has('mail'), mocks: !!opts.with?.has('mocks') };
  if (!s.mail) compose({ ...s, mail: true }, ['rm', '-sf', 'mailpit']);  // an earlier `--with mail` container must not outlive the env that describes the stack
  s.devSeed = devSeedFor({ flag: opts.devSeed ?? null, saved: s.saved, tier: opts.tier ?? null });
  if (opts.tier && opts.tier !== 't0') s.restore = opts.plan ?? (await restorePlan(opts.tier, opts.world ?? undefined));
  s.password = s.saved.STACK_PG_PASSWORD || crypto.randomBytes(18).toString('hex');
  if (!s.saved.STACK_PG_PASSWORD) {
    const have = run(['volume', 'ls', '-q', '--filter', `label=com.docker.compose.project=${s.project}`, '--filter', 'label=com.docker.compose.volume=pgdata']).stdout.trim();
    if (have) throw new Error(`${s.project} has a database volume but .env.stack (its password) is gone; run "reset" for a fresh stack`);
  }
  writeEnv(s);  // first, so a failed or repeated up keeps the password the data directory was initialised with
  const t0 = Date.now();
  // the previous job's stack on this runner can still hold its published ports for a moment: take down what started, wait for the ports, try once more
  await startWithPortRetry(retryDeps(s, { compose, hostPorts, wait: (ports, o) => waitForFreePorts(ports, { holder: holderOf, ...o }),
    holders: async (ports) => (await Promise.all(Object.entries(ports).map(async ([n, p]) => ((await portFree(p)) ? '' : `${n} ${p} (${holderOf(p)})`)))).filter(Boolean).join('; ') }));
  const tUp = Date.now();
  const marked = compose(s, ['exec', '-T', 'db', 'psql', '-U', 'postgres', '-d', 'postgres', '-Atc', "select to_regclass('wb_stack.loaded') is not null"]).trim() === 't';
  if (marked) {
    console.log('SQL already loaded (run "reset" for a fresh database)');
    if (opts.devSeed != null && opts.devSeed !== devSeedFor({ flag: null, saved: s.saved })) console.warn(`note: ${opts.devSeed ? '--dev-seed' : '--no-dev-seed'} applies when SQL loads; this database was loaded earlier, so it takes effect on the next "reset" (recorded in .env.stack)`);
  }
  else {
    for (const step of s.restore ? loadPlan().filter((x) => !x.migrate) : loadPlan()) { // a restore brings the migrated schema itself
      if (step.migrate) {
        // the same apply path as `db.mjs migrate`: every migration after bootstrap, sorted, recorded, drift-checked, as wb_owner
        console.log('applying migrations (db.mjs migrate) …');
        const r = spawnSync(process.execPath, [path.join(root, 'scripts/db.mjs'), 'migrate'], { env: { ...process.env, DB_URL: migrateUrl(s.ports.pg) }, stdio: 'inherit' });
        if (r.status !== 0) throw new Error('db.mjs migrate failed on the stack (output above)');
        continue;
      }
      process.stdout.write(`loading ${step.file} … `);
      psql(s, step.file);
      console.log('ok');
    }
    if (s.restore) {
      try {
        await restoreSnapshot(s);
      } catch (e) {
        throw new Error(`${e.message}\nthe stack is half restored: run "reset ${name} ${s.base} --tier ${s.restore.tier}" for a clean one`);
      }
    }
    const seed = s.restore ? null : ['db/seed.sql'].find((f) => fs.existsSync(path.join(root, f)));
    if (seed) { process.stdout.write(`loading ${seed} … `); psql(s, seed); console.log('ok'); }
    // by default the dev seed (seed users and their password hashes) loads too, like `db.mjs reset`, for local and CI stacks;
    // --no-dev-seed leaves it out, for a stack other people can reach (those users all share a password published in the repo)
    if (!s.restore && !s.devSeed) console.log('skipping db/seed.dev.sql (--no-dev-seed: STACK_DEV_SEED=off in .env.stack)');
    else if (!s.restore && fs.existsSync(path.join(root, 'db/seed.dev.sql'))) { process.stdout.write('loading db/seed.dev.sql … '); psql(s, 'db/seed.dev.sql'); console.log('ok'); }
    if (!s.restore) compose(s, ['exec', '-T', 'db', 'psql', '-U', 'postgres', '-d', 'postgres', '-c', 'create schema wb_stack; create table wb_stack.loaded (at timestamptz default now()); insert into wb_stack.loaded default values']);
  }
  const sec = (ms) => (ms / 1000).toFixed(1);
  console.log(`${s.project} up: db 127.0.0.1:${s.ports.pg}, redis 127.0.0.1:${s.ports.redis}; containers ${sec(tUp - t0)}s, load ${sec(Date.now() - tUp)}s; env in .env.stack`);
}

function down(name, base) {
  const s = { ...resolve(name, base), mail: true };  // include the opt-in profile so a mailpit container is removed too
  compose(s, ['down', '--volumes']);
  fs.rmSync(envFile, { force: true });
  fs.rmSync(path.join(root, '.stack-storage'), { recursive: true, force: true });
  console.log(`${s.project} down`);
}

function status(name, base) {
  const s = { ...resolve(name, base), mail: true };
  const ps = JSON.parse(`[${compose(s, ['ps', '-a', '--format', 'json']).trim().split('\n').filter(Boolean).join(',')}]`);
  if (!ps.length) return console.log(`${s.project}: absent`);
  for (const c of ps) {
    const mem = run(['stats', '--no-stream', '--format', '{{.MemUsage}}', c.ID]).stdout.trim();
    console.log(`${c.Service.padEnd(6)} ${c.State.padEnd(8)} ${c.Health || '-'}  ${mem}`);
  }
}

function env(name, base) {
  resolve(name, base);
  if (!fs.existsSync(envFile)) return console.log('no .env.stack (run "up")');
  console.log(`${envFile}\n${Object.keys(parseEnv(fs.readFileSync(envFile, 'utf8'))).join('\n')}`);
}

const [cmd, name, base] = process.argv.slice(2);
const cmds = { up: async (n, b) => { const a = parseUpArgs(['up', n, ...process.argv.slice(4)]); await up(n, a.base, a); }, down, status, env, reset: async (n) => {
    const a = parseUpArgs(['up', n, ...process.argv.slice(4)]);
    const s = resolve(n, a.base);
    // no flags given: keep what the stack had (the env file is removed by down)
    if (!a.with.size) for (const [k, svc] of [['SMTP_URL', 'mail'], ['MOCKS_URL', 'mocks']]) if (s.saved[k]) a.with.add(svc);
    a.devSeed = devSeedFor({ flag: a.devSeed, saved: s.saved, tier: a.tier }); // before down, like the snapshot check below
    if (a.tier && a.tier !== 't0') a.plan = await restorePlan(a.tier, a.world ?? undefined); // before down: a missing snapshot must not destroy the stack first
    down(n, s.base);
    await waitForFreePorts(hostPorts({ ...s, mail: a.with.has('mail') }), { holder: holderOf }); // down has returned, but docker may still be tearing the published ports down
    return up(n, s.base, a);
  } };
if (!cmds[cmd] || !name) {
  console.error('usage: node scripts/stack.mjs up|down|status|env|reset <name> [<base>] (up, reset: [--tier t1|t2] [--world sample-ops] [--with mail,mocks] [--no-dev-seed|--dev-seed])');
  process.exit(2);
}
try { await cmds[cmd](name, base); } catch (e) { console.error(e.message); process.exit(1); }
