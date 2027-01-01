#!/usr/bin/env node
// Docker-free database helper for plain Postgres 17 (no Supabase stack needed).
//
//   node scripts/db.mjs migrate            apply pending migrations (db/migrations/*.sql)
//   node scripts/db.mjs test [--tap-out <file>] [file ...]
//                                          run pgTAP files (default: all of the tests dir); with --tap-out,
//                                          also write the combined TAP there (per file: `# file: <name>`,
//                                          `# feature: <tag>`, `# description: <text>`, then the file's TAP lines)
//   node scripts/db.mjs migrate --live <db>@<host>:<port> [--dry-run]
//                                          after the freeze only: checks headers and the lock guard, prints the pending files, then applies each in
//                                          its own transaction with lock_timeout 5s and the header's statement_timeout (--dry-run stops after the listing)
//   node scripts/db.mjs reset              local only: drop and create the database, run db/bootstrap.sql, every
//                                          migration and the seed
//   node scripts/db.mjs baseline <db>@<host>:<port>
//                                          bootstrap.sql + migrations + seed on an EMPTY database (created if missing).
//                                          Exit 0 ok, 1 failed, 2 refused (non-empty database or bad arguments)
//   node scripts/db.mjs bootstrap <db>@<host>:<port>
//                                          bootstrap.sql ONLY (roles, schemas, auth.uid(), grants) on an EMPTY database (created if
//                                          missing): no migration, no seed. For a restore that brings the schema and data itself
//                                          (scripts/seed/live-restore.mjs). Exit 0 ok, 1 failed, 2 refused (non-empty or bad arguments)
//   node scripts/db.mjs purge-live --confirm <db>@<host>:<port>
//                                          reset for a non-local database: drop and create it, then as `baseline`
//   node scripts/db.mjs freeze             writes db/migrations/FROZEN (sha256 of 0001_init.sql, today's UTC date) and copies
//                                          0001_init.sql to db/schema.sql; refuses (exit 2) when FROZEN already exists.
//                                          Until then 0001_init.sql stays editable and nothing keys on FROZEN
//   node scripts/db.mjs sql "<statement>"  run one statement and print rows
//
// DB_URL (the wb_owner login; default the plain-Postgres dev container on 55432) is the migration/test target.
// DB_SUPERUSER_URL (the container's postgres superuser, default postgres:postgres on 55432) is used only to drop,
// create and bootstrap a database. WB_OWNER_PASSWORD, WB_SERVICE_PASSWORD, WB_AUTH_PASSWORD set the bootstrap
// passwords; unset, local `reset` uses the *_local dev values and `baseline`/`purge-live` use random ones nobody
// sees (the flag day rotates wb_service). `reset` refuses non-local hosts and ports 5432/6543/8000.
// A target cluster that has a Supabase admin role is a legacy stack: `reset`/`purge-live` then wipe it in place
// (scripts/lib/db/legacy.mjs, removed with the baseline).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { parsePurgeArgs, checkPurgeConfirm, checkResetTarget, checkPurgeTarget, parseTarget, migrationDrift, missingRoleProblem } from './lib/db/wipe.mjs';
import { preConsolidationProblem, duplicateVersions, formatFrozen, sha256, INIT_FILE, parseHeader, headerProblems, lockGuardProblems, liveSetup, pendingListing, parseLiveArgs, checkLiveTarget, frozenProblems, LOCK_TIMEOUT } from './lib/db/migrations.mjs';
import { expandPsql } from './lib/db/psql-vars.mjs';
import { parseDbTarget, superUrlFor, bootstrapVars, bootstrapSql, silenceLogging, withMigrationRevoke, emptyTargetPlan, recreateDatabase } from './lib/db/create.mjs';
import { legacyWipe, legacyAdminUrl, hasLegacyAdminRole } from './lib/db/legacy.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DB_URL = process.env.DB_URL || 'postgresql://wb_owner:wb_owner_local@127.0.0.1:55432/workflow_builder';
const SUPER_URL = process.env.DB_SUPERUSER_URL || 'postgresql://postgres:postgres@127.0.0.1:55432/postgres';
const LOCAL_PASSWORDS = { wb_owner_password: 'wb_owner_local', wb_service_password: 'wb_service_local', wb_auth_password: 'wb_auth_local' };
// WB_DB_DIR points the baseline at another directory (tests, the generator's scratch output); default db/.
const DB_DIR = process.env.WB_DB_DIR ? path.resolve(process.env.WB_DB_DIR) : path.join(root, 'db');

async function connect(url = DB_URL) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  return c;
}

function layout() {
  return {
    migrations: path.join(DB_DIR, 'migrations'),
    tests: path.join(DB_DIR, 'tests'),
    // seed.sql is safe on live; seed.dev.sql (known user passwords, demo workspaces) only for a local reset
    seed: fs.existsSync(path.join(DB_DIR, 'seed.sql')) ? path.join(DB_DIR, 'seed.sql') : null,
    seedDev: fs.existsSync(path.join(DB_DIR, 'seed.dev.sql')) ? path.join(DB_DIR, 'seed.dev.sql') : null,
    table: 'wb_migrations.schema_migrations',
    schema: 'wb_migrations',
  };
}

function migrationFiles() {
  const dir = layout().migrations;
  const names = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  for (const v of duplicateVersions(names)) throw new Refusal(`duplicate migration version ${v} (${names.filter((n) => n.split('_')[0] === v).join(', ')})`);
  return names.map((f) => ({
    file: path.join(dir, f),
    version: f.split('_')[0],
    name: f.replace(/^\d+_/, '').replace(/\.sql$/, ''),
  }));
}

async function migrate(c, { live = null } = {}) {
  const { table, schema } = layout();
  await c.query(`create schema if not exists ${schema}`);
  await c.query(`create table if not exists ${table}
    (version text primary key, statements text[], name text)`);
  const { rows } = await c.query(`select version, name, statements from ${table}`);
  const done = new Set(rows.map((r) => r.version));
  const local = ['127.0.0.1', 'localhost', '::1'].includes(c.host);
  const preProblem = preConsolidationProblem(rows, { files: migrationFiles().map((m) => path.basename(m.file)), local });
  if (preProblem) throw new Refusal(preProblem);
  const drift = migrationDrift(rows, migrationFiles().map((m) => ({ version: m.version, sql: fs.readFileSync(m.file, 'utf8') })));
  if (drift.length) {
    throw new Error(`migration ${drift.join(', ')} changed after it was applied; the database no longer matches the file. Run: node scripts/db.mjs reset`);
  }
  // --live: every pending file above the init file needs a header and must pass the lock guard; the plan is printed first
  const pending = migrationFiles().filter((m) => !done.has(m.version));
  if (live) {
    const problems = [];
    const listed = pending.map((m) => {
      const sql = fs.readFileSync(m.file, 'utf8');
      const header = parseHeader(sql);
      if (m.version !== '0001') {
        const f = `${m.version}_${m.name}.sql`;
        problems.push(...headerProblems(f, header), ...lockGuardProblems(f, sql, header));
      }
      return { version: m.version, name: m.name, header };
    });
    if (problems.length) throw new Refusal(`refusing to migrate live:\n  ${problems.join('\n  ')}`);
    console.log(pendingListing(listed));
    if (live.dryRun) return;
  }
  let applied = 0;
  // `raise notice` in a migration (report-only checks, e.g. 0027's r_ table keys) is printed, not swallowed.
  const onNotice = (n) => { if (n.where) console.log(`\n  notice: ${n.message}`); }; // PL/pgSQL raises only, not DDL "skipping" noise
  c.on('notice', onNotice);
  for (const m of migrationFiles()) {
    if (done.has(m.version)) continue;
    const sql = fs.readFileSync(m.file, 'utf8');
    // A database bootstrapped before the role existed fails 0001_init with an error that says little about the cure.
    const roleProblem = await missingRoleProblem(m, sql, async (r) => (await c.query('select 1 from pg_roles where rolname = $1', [r])).rowCount > 0);
    if (roleProblem) throw new Refusal(roleProblem);
    process.stdout.write(`applying ${m.version}_${m.name} … `);
    try {
      await c.query('begin');
      if (live) for (const q of liveSetup(parseHeader(sql))) await c.query(q);
      await c.query(sql);
      await c.query(`insert into ${table} (version, name, statements) values ($1, $2, $3)`, [m.version, m.name, [sql]]);
      await c.query('commit');
      console.log('ok');
      applied++;
    } catch (e) {
      await c.query('rollback');
      console.log('FAILED');
      if (e.code === '55P03') e.message += `\n  lock_timeout (${LOCK_TIMEOUT}) reached; nothing from this file was applied; retry when traffic is low`;
      throw annotate(e, sql);
    }
  }
  c.off('notice', onNotice);
  if (!applied) console.log('migrations: up to date');
}

function annotate(e, sql) {
  if (e.position) {
    const upto = sql.slice(0, Number(e.position));
    const line = upto.split('\n').length;
    e.message += `\n  at line ${line}: ${sql.split('\n')[line - 1]?.trim()}`;
  }
  if (e.where) e.message += `\n  where: ${e.where}`;
  if (e.detail) e.message += `\n  detail: ${e.detail}`;
  return e;
}

// `-- @feature <tag>` / `-- @description <text>` header comments of a pgTAP file (02-interfaces §9).
function headerTag(source, name) {
  return source.match(new RegExp(`^--\\s*@${name}\\s+(.+?)\\s*$`, 'm'))?.[1] ?? null;
}

// pgTAP and dblink are untrusted extensions: only the superuser can create them, and the test files run as wb_owner.
// Create them once in `extensions` as the superuser (the test files' `create extension if not exists` then no-ops).
async function ensureTestExtensions() {
  const u = new URL(DB_URL);
  const c = await connect(superUrlFor(SUPER_URL, { db: u.pathname.slice(1), host: u.hostname, port: u.port }));
  try {
    for (const ext of ['pgtap', 'dblink']) await c.query(`create extension if not exists ${ext} with schema extensions`);
    // The suites SET ROLE into these; wb_owner is NOINHERIT and holds none of them. Test databases only.
    await c.query('grant anon, authenticated, service_role, wb_auth, wb_service to wb_owner');
    // dblink second connections that need `set session authorization wb_service` must log in as a superuser (the suites'
    // old supabase_admin). A throwaway local-only one: never created against a non-loopback host.
    if (['127.0.0.1', 'localhost', '::1'].includes(u.hostname)) {
      await c.query(`do $$ begin if not exists (select 1 from pg_roles where rolname = 'wb_test_admin') then
        create role wb_test_admin login superuser password 'wb_test_local'; end if; end $$`);
    }
    // Fixtures read and create objects in the data_<ws> schemas that wb_ddl/wb_app own; a superuser did that before.
    await c.query('grant wb_ddl, wb_app to wb_owner with inherit true');
    // Database-level, so `reset search_path` inside a test returns to a path that still sees pgTAP.
    await c.query(`alter database ${JSON.stringify(u.pathname.slice(1))} set search_path = "$user", public, extensions`);
  } finally {
    await c.end();
  }
}

async function test(args) {
  // The harness creates a known-password superuser: refuse live (5432) and non-local targets before touching anything.
  checkResetTarget({ dbUrl: DB_URL, adminUrl: legacyAdminUrl(DB_URL) });
  const files = [];
  let tapOut = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--tap-out') {
      tapOut = args[++i];
      if (!tapOut) throw new Error('--tap-out needs a file path');
    } else files.push(args[i]);
  }
  const dir = layout().tests;
  await ensureTestExtensions();
  const list = files.length ? files : fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  let failedFiles = 0;
  let total = 0;
  const combined = [];
  for (const f of list) {
    const file = fs.existsSync(f) ? f : path.join(dir, f);
    const source = fs.readFileSync(file, 'utf8');
    const sql = expandPsql(source);
    const c = await connect();
    const tap = [];
    c.on('notice', (n) => tap.push(`# ${n.message}`));
    try {
      const results = [].concat(await c.query(sql));
      for (const r of results) for (const row of r.rows ?? []) for (const v of Object.values(row)) if (typeof v === 'string') tap.push(...v.split('\n'));
    } catch (e) {
      tap.push(`not ok - aborted: ${annotate(e, sql).message}`);
      await c.query('rollback').catch(() => {});
    }
    await c.end();
    const failures = tap.filter((l) => /^not ok/.test(l) || /^# Looks like you (failed|planned)/.test(l));
    const oks = tap.filter((l) => /^ok /.test(l)).length;
    total += oks;
    const name = path.basename(file);
    const feature = headerTag(source, 'feature');
    const description = headerTag(source, 'description');
    if (!feature) console.log(`! ${name}: no \`-- @feature <tag>\` line`);
    combined.push(`# file: ${name}`);
    if (feature) combined.push(`# feature: ${feature}`);
    if (description) combined.push(`# description: ${description}`);
    // other text values the file selects (ids, setup results) become TAP comments so the stream stays parseable
    combined.push(...tap.map((l) => (/^(ok |not ok |1\.\.\d|#|\s)/.test(l) || l === '' ? l : `# ${l}`)));
    if (failures.length) {
      failedFiles++;
      console.log(`✗ ${name}: ${oks} ok, ${failures.length} problem(s)`);
      const lines = tap.filter((l) => !/^ok /.test(l));
      console.log(lines.map((l) => '    ' + l).join('\n'));
    } else {
      console.log(`✓ ${name}: ${oks} ok`);
    }
  }
  if (tapOut) {
    const out = path.resolve(tapOut);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, combined.join('\n') + '\n');
  }
  console.log(failedFiles ? `\n${failedFiles} file(s) failed` : `\nall ${total} tests passed`);
  if (failedFiles) process.exitCode = 1;
}

async function seed(c, { dev = false } = {}) {
  process.stdout.write(dev ? 'seeding dev data … ' : 'seeding … ');
  const file = dev ? layout().seedDev : layout().seed;
  if (!file || !fs.existsSync(file)) {
    console.log('no seed file, skipped');
    return;
  }
  const sql = fs.readFileSync(file, 'utf8');
  try {
    await c.query(sql);
  } catch (e) {
    console.log('FAILED');
    throw annotate(e, sql);
  }
  console.log('ok');
}

async function migrateAndSeed() {
  const c = await connect();
  await migrate(c);
  await seed(c);
  await c.end();
}

const show = (url) => { const t = parseTarget(url); return `${t.db}@${t.host}:${t.port}`; };

// A refusal (exit 2): the caller asked for something this command must never do.
class Refusal extends Error {}

// Runs bootstrap.sql, every migration and the seed on a database that is already created and empty, as the
// superuser connection `c` acting as wb_owner (so every object is owned by it, as the migration role would own it).
// setPasswords (local reset only): roles are cluster-wide, so an earlier database may have left them other passwords
async function bootstrapAndApply(c, vars, { setPasswords = false, dev = false, bootstrapOnly = false } = {}) {
  console.log('bootstrapping roles, schemas and auth.uid() …');
  // the file carries the role passwords as literals: keep them out of the server log (statement and error logging)
  await silenceLogging(c);
  // a CREATEROLE non-superuser (Cloud SQL) holds SET grants during this; they go again even if a step fails (see create.mjs)
  await withMigrationRevoke(c, async () => {
    try {
      await c.query(bootstrapSql(fs.readFileSync(path.join(DB_DIR, 'bootstrap.sql'), 'utf8'), vars));
      if (setPasswords) {
        for (const [role, v] of [['wb_owner', 'wb_owner_password'], ['wb_service', 'wb_service_password'], ['wb_auth', 'wb_auth_password']]) {
          await c.query(`alter role ${role} password '${vars[v].replace(/'/g, "''")}'`);
        }
      }
    } finally {
      await c.query('reset log_statement; reset log_min_error_statement').catch(() => {});
    }
    if (bootstrapOnly) return;
    await c.query('set role wb_owner');
    try {
      await migrate(c);
      await seed(c);
      if (dev) await seed(c, { dev: true });
    } finally {
      await c.query('reset role').catch(() => {});
    }
  });
}

// Drop and create `db` on the superuser's host, then bootstrap and apply. The superuser connection to the
// maintenance database comes first; the target database gets its own connection.
async function createFresh({ db, host, port }, vars, opts) {
  const m = await connect(superUrlFor(SUPER_URL, { db: 'postgres', host, port }));
  try {
    await recreateDatabase(m, db);
  } finally {
    await m.end();
  }
  const c = await connect(superUrlFor(SUPER_URL, { db, host, port }));
  try {
    await bootstrapAndApply(c, vars, opts);
  } finally {
    await c.end();
  }
}

async function isLegacyStack() {
  let c;
  try {
    c = await connect();
  } catch (e) {
    if (e.code === '3D000' || e.code === '28000') return false; // no such database or login yet: a plain-Postgres target about to be created
    throw e; // wrong password or unreachable: never guess
  }
  try {
    return await hasLegacyAdminRole(c);
  } finally {
    await c.end();
  }
}

async function legacyReset({ purge }) {
  const adminUrl = legacyAdminUrl(DB_URL);
  const a = await connect(adminUrl);
  if (!purge) console.log('wiping app schemas (legacy Supabase stack) …');
  await legacyWipe(a);
  await a.end();
  await migrateAndSeed();
}

async function reset() {
  const t = checkResetTarget({ dbUrl: DB_URL, adminUrl: legacyAdminUrl(DB_URL) });
  if (await isLegacyStack()) return legacyReset({ purge: false });
  console.log(`resetting ${t.db}@${t.host}:${t.port} (drop and create) …`);
  await createFresh(t, bootstrapVars(process.env, LOCAL_PASSWORDS), { setPasswords: true, dev: true });
}

// Live purge: any host (5432 allowed, never the 6543 pooler or 8000), but only the database the caller names as
// <db>@<host>:<port>. Drops and recreates it; it does NOT run the demo seeder (the runbook runs it separately).
// Roles are cluster-wide and keep their passwords.
async function purgeLive(argv) {
  const { confirm } = parsePurgeArgs(argv);
  const t = checkPurgeTarget({ dbUrl: DB_URL, adminUrl: legacyAdminUrl(DB_URL) });
  checkPurgeConfirm({ confirm, dbName: t.db, host: t.host, port: t.port, tty: Boolean(process.stdin.isTTY), env: process.env });
  console.log(`PURGE-LIVE: dropping and recreating ${show(DB_URL)} in 10 s (Ctrl-C to abort) …`);
  await new Promise((r) => setTimeout(r, 10_000));
  if (await isLegacyStack()) return legacyReset({ purge: true });
  await createFresh(t, bootstrapVars(process.env));
}

// FLAG_DAY_BASELINE_CMD: bootstrap + baseline + seed on an EMPTY database. Refuses (exit 2) a non-empty one,
// never drops anything. The database is created when missing.
// Shared by `baseline` and `bootstrap`: the target must be empty (or missing, then it is created); never drops anything.
async function emptyTarget(args, usage, { needBaselineFile }) {
  if (args.length !== 1) throw new Refusal(`usage: ${usage}`);
  let t;
  try {
    t = parseDbTarget(args[0]);
  } catch (e) {
    throw new Refusal(e.message);
  }
  if (['6543', '8000'].includes(t.port)) throw new Refusal(`refusing port ${t.port} (pooler/gateway, not a direct session connection)`);
  if (needBaselineFile && !fs.existsSync(path.join(layout().migrations, INIT_FILE))) throw new Refusal(`db/migrations/${INIT_FILE} does not exist; refusing`);
  const m = await connect(superUrlFor(SUPER_URL, { db: 'postgres', host: t.host, port: t.port }));
  try {
    const plan = await emptyTargetPlan({ m, t, connectTo: () => connect(superUrlFor(SUPER_URL, { ...t })) });
    if (plan.problem) throw new Refusal(plan.problem);
    if (plan.create) await m.query(`create database "${t.db.replace(/"/g, '""')}"`);
  } finally {
    await m.end();
  }
  return t;
}

async function baseline(args) {
  const t = await emptyTarget(args, 'node scripts/db.mjs baseline <db>@<host>:<port>', { needBaselineFile: true });
  const c = await connect(superUrlFor(SUPER_URL, { ...t }));
  try {
    await bootstrapAndApply(c, bootstrapVars(process.env));
  } finally {
    await c.end();
  }
  console.log(`baseline applied to ${t.db}@${t.host}:${t.port}`);
}

// bootstrap.sql only: the restore brings the schema, the migration history and the data itself.
async function bootstrapOnly(args) {
  const t = await emptyTarget(args, 'node scripts/db.mjs bootstrap <db>@<host>:<port>', { needBaselineFile: false });
  const c = await connect(superUrlFor(SUPER_URL, { ...t }));
  try {
    await bootstrapAndApply(c, bootstrapVars(process.env), { bootstrapOnly: true });
  } finally {
    await c.end();
  }
  console.log(`bootstrap applied to ${t.db}@${t.host}:${t.port}`);
}

// The checks before a live migrate connects: the target is DB_URL's database, the repository is frozen, and the init file still matches FROZEN.
function liveMigrateChecks(args) {
  let live;
  try {
    live = parseLiveArgs(args);
    checkLiveTarget(live.target, DB_URL);
  } catch (e) {
    throw new Refusal(e.message);
  }
  const frozen = path.join(layout().migrations, 'FROZEN');
  if (!fs.existsSync(frozen)) throw new Refusal('not frozen: until the freeze, live releases use purge-live + baseline (docs/operations/runbooks/migrations-freeze.md)');
  const problems = frozenProblems({ frozenText: fs.readFileSync(frozen, 'utf8'), initSql: fs.readFileSync(path.join(layout().migrations, INIT_FILE), 'utf8') });
  if (problems.length) throw new Refusal(problems.join('\n'));
  return { dryRun: live.dryRun };
}

function freeze() {
  const { migrations } = layout();
  const frozen = path.join(migrations, 'FROZEN');
  if (fs.existsSync(frozen)) throw new Refusal('already frozen: db/migrations/FROZEN exists');
  const init = path.join(migrations, INIT_FILE);
  if (!fs.existsSync(init)) throw new Refusal(`db/migrations/${INIT_FILE} does not exist; refusing`);
  const sql = fs.readFileSync(init, 'utf8');
  fs.writeFileSync(frozen, formatFrozen({ sha256: sha256(sql), date: new Date().toISOString().slice(0, 10) }));
  fs.writeFileSync(path.join(DB_DIR, 'schema.sql'), sql);
  console.log(`frozen: ${INIT_FILE} sha256 ${sha256(sql)}; wrote db/migrations/FROZEN and db/schema.sql`);
}

const [cmd, ...args] = process.argv.slice(2);
try {
  if (cmd === 'migrate') {
    migrationFiles(); // refuses duplicate versions before any connection
    const live = args.length ? liveMigrateChecks(args) : null;
    const c = await connect();
    await migrate(c, { live });
    await c.end();
  } else if (cmd === 'test') await test(args);
  else if (cmd === 'reset') await reset();
  else if (cmd === 'freeze') freeze();
  else if (cmd === 'baseline') await baseline(args);
  else if (cmd === 'bootstrap') await bootstrapOnly(args);
  else if (cmd === 'purge-live') await purgeLive([cmd, ...args]);
  else if (cmd === 'sql') {
    const c = await connect();
    const r = [].concat(await c.query(args.join(' ')));
    for (const res of r) for (const row of res.rows ?? []) console.log(JSON.stringify(row));
    await c.end();
  } else {
    console.log('usage: node scripts/db.mjs migrate [--live <db>@<host>:<port> [--dry-run]] | test [--tap-out <file>] [files…] | reset | baseline <db>@<host>:<port> | bootstrap <db>@<host>:<port> | purge-live --confirm <db>@<host>:<port> | freeze | sql "<statement>"');
    process.exitCode = 2;
  }
} catch (e) {
  console.error(`\n${e.message}`);
  process.exitCode = e instanceof Refusal || /^refusing |needs --confirm|--confirm /.test(e.message) ? 2 : 1;
}
// Open connections would otherwise keep the process alive after an error.
process.exit(process.exitCode ?? 0);
