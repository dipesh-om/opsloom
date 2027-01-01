#!/usr/bin/env node
// CI checks for the migration files (cleanup-1 plan, Task 9). Dry until db/migrations/FROZEN exists: problems are printed as
// "dry (would fail)" and the exit code is 0; once FROZEN exists they block (exit 1).
//
//   node scripts/db-migrations-check.mjs static [--base-dir <db dir>]
//       FROZEN sha, duplicate versions, headers and the lock guard of every file above 0001, and (with --base-dir, the merged
//       state of the base branch) the file-history rules: merged files are not edited or deleted, new numbers are above the highest merged one.
//   node scripts/db-migrations-check.mjs upgrade --prev-dir <db dir>
//       Builds the previous release into a scratch database (db.mjs reset), counts rows, `migrate --live`s the pending HEAD files,
//       recounts and runs the pgTAP suites. Needs DB_SUPERUSER_URL on a local scratch Postgres (reset refuses anything else).
//
// WB_DB_DIR is HEAD's db directory (default db/). Before the freeze the previous release is HEAD's own 0001_init.sql.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { INIT_FILE, MIGRATION_FILE, duplicateVersions, formatFrozen, frozenProblems, headerProblems, historyProblems, lockGuardProblems, parseHeader, report, rowCountProblems, sha256 } from './lib/db/migrations.mjs';
import { SCHEMAS } from './lib/db/baseline.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DB_DIR = process.env.WB_DB_DIR ? path.resolve(process.env.WB_DB_DIR) : path.join(root, 'db');
const SUPER_URL = process.env.DB_SUPERUSER_URL || 'postgresql://postgres:postgres@127.0.0.1:55432/postgres';

const filesOf = (dbDir) => {
  const dir = path.join(dbDir, 'migrations');
  const out = new Map();
  if (fs.existsSync(dir)) for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) out.set(f, fs.readFileSync(path.join(dir, f), 'utf8'));
  return out;
};
const frozenText = (dbDir) => {
  const f = path.join(dbDir, 'migrations/FROZEN');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null;
};

export function staticProblems({ dbDir, baseDir = null }) {
  const head = filesOf(dbDir);
  const frozen = frozenText(dbDir);
  const out = [];
  if (frozen !== null) out.push(...frozenProblems({ frozenText: frozen, initSql: head.get(INIT_FILE) ?? '' }));
  for (const v of duplicateVersions([...head.keys()])) out.push(`duplicate migration version ${v} (${[...head.keys()].filter((n) => n.split('_')[0] === v).join(', ')})`);
  if (baseDir) out.push(...historyProblems({ base: filesOf(baseDir), head, frozen: frozen !== null }));
  for (const [name, sql] of head) {
    if (name === INIT_FILE || !MIGRATION_FILE.test(name)) continue;
    const header = parseHeader(sql);
    out.push(...headerProblems(name, header), ...lockGuardProblems(name, sql, header));
  }
  return out;
}

const run = (args, env) => spawnSync(process.execPath, args, { encoding: 'utf8', env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024 });

async function rowCounts(url) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    const { rows } = await c.query(`select schemaname || '.' || relname as t from pg_stat_user_tables where schemaname = any($1) order by 1`, [SCHEMAS]);
    const out = new Map();
    for (const { t } of rows) out.set(t, (await c.query(`select count(*)::int as n from ${t.replace(/[^a-z0-9_.]/g, '')}`)).rows[0].n);
    return out;
  } finally {
    await c.end();
  }
}

const copyDir = (from, to) => fs.cpSync(from, to, { recursive: true, filter: (s) => !s.endsWith('schema.sql') });

async function upgrade({ prevDir }) {
  const headFiles = filesOf(DB_DIR);
  const pending = [...headFiles.keys()].filter((n) => n !== INIT_FILE);
  const frozen = frozenText(DB_DIR) !== null;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-upgrade-'));
  const db = `wb_upgrade_${crypto.randomBytes(4).toString('hex')}`;
  const problems = [];
  try {
    // the previous release: the base branch's db directory, or (before the freeze) HEAD's own init file alone
    let prev = prevDir ? path.resolve(prevDir) : null;
    if (!frozen || !prev) {
      prev = path.join(tmp, 'prev');
      copyDir(DB_DIR, prev);
      for (const f of fs.readdirSync(path.join(prev, 'migrations'))) if (f !== INIT_FILE) fs.rmSync(path.join(prev, 'migrations', f));
      fs.rmSync(path.join(prev, 'migrations/FROZEN'), { force: true });
    }
    const prevHas = new Set(filesOf(prev).keys());
    const newFiles = pending.filter((n) => !prevHas.has(n));
    if (!newFiles.length) {
      console.log('no pending migrations: nothing to upgrade');
      return report([], { frozen });
    }
    const head = path.join(tmp, 'head');
    copyDir(DB_DIR, head);
    const initSql = headFiles.get(INIT_FILE);
    if (frozenText(DB_DIR) === null) fs.writeFileSync(path.join(head, 'migrations/FROZEN'), formatFrozen({ sha256: sha256(initSql), date: new Date().toISOString().slice(0, 10) }));
    const u = new URL(SUPER_URL);
    const target = { host: u.hostname, port: u.port };
    const dbUrl = `postgresql://wb_owner:wb_owner_local@${target.host}:${target.port}/${db}`;
    const env = { DB_URL: dbUrl, DB_SUPERUSER_URL: SUPER_URL };

    const reset = run(['scripts/db.mjs', 'reset'], { ...env, WB_DB_DIR: prev });
    process.stdout.write(reset.stdout);
    if (reset.status !== 0) return report([`building the previous release failed:\n${reset.stderr}`], { frozen });
    const before = await rowCounts(dbUrl);

    const mig = run(['scripts/db.mjs', 'migrate', '--live', `${db}@${target.host}:${target.port}`], { ...env, WB_DB_DIR: head });
    process.stdout.write(mig.stdout);
    if (mig.status !== 0) return report([`migrate --live failed:\n${mig.stderr}`], { frozen });

    const bulky = newFiles.filter((n) => ['small', 'backfill'].includes(parseHeader(headFiles.get(n)).data));
    if (bulky.length) console.log(`row-count check skipped: ${bulky.join(', ')} declare data: small or backfill`);
    else problems.push(...rowCountProblems(before, await rowCounts(dbUrl)));

    const tap = run(['scripts/db.mjs', 'test'], { ...env, WB_DB_DIR: head });
    process.stdout.write(tap.stdout);
    if (tap.status !== 0) problems.push(`the pgTAP suites failed after the upgrade:\n${tap.stdout.split('\n').filter((l) => /^✗|not ok/.test(l)).join('\n')}`);
    return report(problems, { frozen });
  } finally {
    const m = new pg.Client({ connectionString: SUPER_URL });
    await m.connect().then(() => m.query(`drop database if exists ${db} with (force)`)).catch(() => {});
    await m.end().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, ...args] = process.argv.slice(2);
  const opt = (name) => {
    const i = args.indexOf(name);
    return i === -1 ? null : args[i + 1] ?? null;
  };
  try {
    let result;
    if (cmd === 'static') result = report(staticProblems({ dbDir: DB_DIR, baseDir: opt('--base-dir') }), { frozen: frozenText(DB_DIR) !== null });
    else if (cmd === 'upgrade') result = await upgrade({ prevDir: opt('--prev-dir') });
    else {
      console.error('usage: node scripts/db-migrations-check.mjs static [--base-dir <db dir>] | upgrade [--prev-dir <db dir>]');
      process.exit(2);
    }
    for (const l of result.lines) console.log(l);
    process.exit(result.exitCode);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
