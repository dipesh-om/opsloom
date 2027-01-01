#!/usr/bin/env node
// Generates db/migrations/0001_init.sql from the migration files themselves, and checks it.
//
//   node scripts/db-baseline.mjs [--out <file>] [--allow-legacy]   apply db/migrations/*.sql to a scratch database, dump, lay out, write
//   node scripts/db-baseline.mjs --check [--allow-legacy] [--legacy-stubs]   generate the same way and require the result to equal --out
//   node scripts/db-baseline.mjs --dump <url>                      print the generated text for any (already migrated) database
//
// WB_DB_DIR points at another db directory (default db/); the default --out is <db dir>/migrations/0001_init.sql, or <db dir>/schema.sql once db/migrations/FROZEN exists.
// The scratch database lives on a plain Postgres 17 (DB_SUPERUSER_URL, default postgres:postgres@127.0.0.1:55432) and is dropped
// afterwards. pg_dump runs from $PG_DUMP (a command line, default `docker run --rm --network host -i postgres:17 pg_dump`); it
// must be version 17 or newer. Strict by default: fails when the text still mentions vault, pgmq, pg_cron, storage, realtime or
// auth.users; --allow-legacy only warns.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { buildBaseline, scanLegacy, firstDifference, SCHEMAS, SEED_TABLES } from './lib/db/baseline.mjs';
import { superUrlFor } from './lib/db/create.mjs';
import { referenceFile } from './lib/db/migrations.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DB_DIR = process.env.WB_DB_DIR ? path.resolve(process.env.WB_DB_DIR) : path.join(root, 'db');
const SUPER_URL = process.env.DB_SUPERUSER_URL || 'postgresql://postgres:postgres@127.0.0.1:55432/postgres';

function parseArgs(argv) {
  const o = { dump: undefined, out: referenceFile(DB_DIR, { frozen: fs.existsSync(path.join(DB_DIR, 'migrations/FROZEN')) }), check: false, strict: true, stubs: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dump') o.dump = argv[++i] ?? '';
    else if (a === '--out') o.out = path.resolve(argv[++i]);
    else if (a === '--check') o.check = true;
    else if (a === '--strict') o.strict = true;
    else if (a === '--allow-legacy') o.strict = false;
    else if (a === '--legacy-stubs') o.stubs = true;
    else throw new Error(`unknown argument ${a}`);
  }
  if (o.dump !== undefined && !/^postgres(ql)?:\/\//.test(o.dump)) throw new Error('--dump needs a database URL');
  return o;
}

function pgDump(url, args) {
  const [cmd, ...pre] = (process.env.PG_DUMP || 'docker run --rm --network host -i postgres:17 pg_dump').split(/\s+/);
  const r = spawnSync(cmd, [...pre, '--dbname', url, '--no-owner', '--no-comments', ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`pg_dump failed: ${(r.stderr || '').split('\n').slice(0, 5).join(' ')}`);
  return r.stdout;
}

// Objects of the dumped schemas that a plain `pg_dump --no-owner` would hand to wb_owner but that another role owns.
export async function sourceOwners(url) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    await c.query("set search_path = ''");
    const { rows } = await c.query(`
      select case c.relkind when 'S' then 'SEQUENCE' when 'v' then 'VIEW' when 'm' then 'MATERIALIZED VIEW' else 'TABLE' end as kind,
             c.oid::regclass::text as identity, n.nspname as schema, pg_get_userbyid(c.relowner) as owner
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = any($1) and c.relkind in ('r','p','v','m','S','f') and pg_get_userbyid(c.relowner) not in ('postgres', 'wb_owner')
         and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype in ('e', 'a'))
      union all
      select case p.prokind when 'p' then 'PROCEDURE' else 'FUNCTION' end, p.oid::regprocedure::text, n.nspname, pg_get_userbyid(p.proowner)
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = any($1) and pg_get_userbyid(p.proowner) not in ('postgres', 'wb_owner')
         and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')`, [SCHEMAS]);
    return rows;
  } finally {
    await c.end();
  }
}

export async function dumpBaseline(url, name) {
  const schemaDump = pgDump(url, ['--schema-only', ...SCHEMAS.flatMap((s) => ['--schema', s])]);
  const dataDump = pgDump(url, ['--data-only', '--column-inserts', '--rows-per-insert=1', ...SEED_TABLES.flatMap((t) => ['--table', t])]);
  return buildBaseline({ schemaDump, dataDump, owners: await sourceOwners(url), ...(name ? { name } : {}) });
}

// Applies db/bootstrap.sql and every db/migrations/*.sql to a scratch database through `node scripts/db.mjs baseline`, runs `fn(url)`, drops it.
export async function withScratchFromFiles(dbDir, { stubs = false } = {}, fn) {
  const t = new URL(SUPER_URL);
  const host = t.hostname;
  const port = t.port;
  const db = `wb_baseline_check_${crypto.randomBytes(4).toString('hex')}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-baseline-'));
  fs.mkdirSync(path.join(dir, 'migrations'));
  // --legacy-stubs: until the identity migration repoints auth.users readers, the scratch database gets an empty stub
  fs.writeFileSync(path.join(dir, 'bootstrap.sql'), fs.readFileSync(path.join(dbDir, 'bootstrap.sql'), 'utf8') +
    (stubs ? '\ncreate table auth.users (id uuid primary key, email text, raw_user_meta_data jsonb, raw_app_meta_data jsonb, email_confirmed_at timestamptz, created_at timestamptz);\nalter table auth.users owner to wb_owner;\n' : ''));
  for (const f of fs.readdirSync(path.join(dbDir, 'migrations')).filter((x) => x.endsWith('.sql'))) fs.copyFileSync(path.join(dbDir, 'migrations', f), path.join(dir, 'migrations', f));
  fs.writeFileSync(path.join(dir, 'seed.sql'), '-- none\n');
  const run = spawnSync(process.execPath, [path.join(root, 'scripts/db.mjs'), 'baseline', `${db}@${host}:${port}`], {
    encoding: 'utf8', env: { ...process.env, WB_DB_DIR: dir },
  });
  const m = new pg.Client({ connectionString: superUrlFor(SUPER_URL, { db: 'postgres', host, port }) });
  try {
    if (run.status !== 0) throw new Error(`applying the migration files to an empty database failed:\n${run.stdout}${run.stderr}`);
    return await fn(superUrlFor(SUPER_URL, { db, host, port }));
  } finally {
    await m.connect();
    await m.query(`drop database if exists "${db}" with (force)`).catch(() => {});
    await m.end();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  try {
    const o = parseArgs(process.argv.slice(2));
    const baseline = o.dump !== undefined ? await dumpBaseline(o.dump, path.basename(o.out, '.sql')) : await withScratchFromFiles(DB_DIR, { stubs: o.stubs }, (u) => dumpBaseline(u, path.basename(o.out, '.sql')));
    const hits = scanLegacy(baseline);
    const legacy = Object.entries(hits).map(([k, n]) => `${k}: ${n}`).join(', ');
    if (legacy) console.log(`${o.strict ? 'ERROR' : 'warning'}: Supabase references remain (${legacy})`);
    if (legacy && o.strict) process.exit(1);
    if (o.dump !== undefined) process.stdout.write(baseline);
    else if (o.check) {
      const diff = firstDifference(fs.existsSync(o.out) ? fs.readFileSync(o.out, 'utf8') : '', baseline);
      if (diff) throw new Error(`${path.relative(root, o.out)} differs from what the migration files generate; run \`node scripts/db-baseline.mjs\` and commit it. ${diff}`);
      console.log('baseline check ok: the generated init file equals the committed one');
    } else {
      fs.mkdirSync(path.dirname(o.out), { recursive: true });
      fs.writeFileSync(o.out, baseline);
      console.log(`wrote ${path.relative(root, o.out)} (${baseline.split('\n').length} lines)`);
    }
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
