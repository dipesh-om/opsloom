// Step-by-step migrations on a scratch database (cleanup-1 plan, Task 9). Opt-in: WB_MIGRATIONS_INT=1 with DB_SUPERUSER_URL on a
// local scratch Postgres 17 that has pgTAP (the CI service container; never 5432/6543/8000 on a shared host, see db.mjs reset).
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { formatFrozen, sha256 } from './lib/db/migrations.mjs';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SUPER = process.env.DB_SUPERUSER_URL;
const FIXTURES = path.join(root, 'scripts/lib/db/fixtures');
const BASE_TEST = `-- @feature migrations
-- @description a trivial suite so the upgrade check has something to run
begin;
create extension if not exists pgtap with schema extensions;
select plan(1);
select ok(true, 'the suite runs');
select * from finish();
rollback;
`;

const node = (args, env = {}) => spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024 });

// A db directory: bootstrap, the repository's init file, the named sample migrations, seeds, one pgTAP suite and FROZEN for that init file.
function dbDir(samples) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-mig-int-'));
  fs.mkdirSync(path.join(dir, 'migrations'));
  fs.mkdirSync(path.join(dir, 'tests'));
  const init = fs.readFileSync(path.join(root, 'db/migrations/0001_init.sql'), 'utf8');
  fs.writeFileSync(path.join(dir, 'migrations/0001_init.sql'), init);
  fs.writeFileSync(path.join(dir, 'migrations/FROZEN'), formatFrozen({ sha256: sha256(init), date: '2026-11-03' }));
  for (const f of ['bootstrap.sql', 'seed.sql', 'seed.dev.sql']) fs.copyFileSync(path.join(root, 'db', f), path.join(dir, f));
  for (const f of samples) fs.copyFileSync(path.join(FIXTURES, f), path.join(dir, 'migrations', f));
  fs.writeFileSync(path.join(dir, 'tests/seed_base.test.sql'), BASE_TEST);
  return dir;
}

describe('[platform] step-by-step migrations on a scratch database', { skip: !process.env.WB_MIGRATIONS_INT && 'set WB_MIGRATIONS_INT=1 (needs a scratch Postgres 17 with pgTAP)' }, () => {
  const dirs = [];
  const dbs = [];
  test.after(async () => {
    const m = new pg.Client({ connectionString: SUPER });
    await m.connect();
    for (const d of dbs) await m.query(`drop database if exists ${d} with (force)`);
    await m.end();
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });

  // db.mjs reset of `prev` into a new scratch database
  function scratchFrom(prev) {
    const db = `wb_mig_int_${crypto.randomBytes(4).toString('hex')}`;
    dbs.push(db);
    const u = new URL(SUPER);
    const url = `postgresql://wb_owner:wb_owner_local@${u.hostname}:${u.port}/${db}`;
    const r = node(['scripts/db.mjs', 'reset'], { WB_DB_DIR: prev, DB_URL: url });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return { url, target: `${db}@${u.hostname}:${u.port}` };
  }

  test('init + two sample migrations: fresh build and upgrade pass; an edited applied migration is refused', () => {
    const head = dbDir(['0002_sample_note.sql', '0003_sample_note_idx.sql']);
    const prev = dbDir([]);
    dirs.push(head, prev);
    assert.equal(node(['scripts/db-baseline.mjs'], { WB_DB_DIR: head }).status, 0); // writes head/schema.sql
    const chk = node(['scripts/db-baseline.mjs', '--check'], { WB_DB_DIR: head });
    assert.equal(chk.status, 0, chk.stdout + chk.stderr); // fresh build == generated dump
    const st = node(['scripts/db-migrations-check.mjs', 'static', '--base-dir', prev], { WB_DB_DIR: head });
    assert.equal(st.status, 0, st.stdout + st.stderr);
    const up = node(['scripts/db-migrations-check.mjs', 'upgrade', '--prev-dir', prev], { WB_DB_DIR: head });
    assert.equal(up.status, 0, up.stdout + up.stderr);
    assert.match(up.stdout, /applying 0002_sample_note … ok[\s\S]*applying 0003_sample_note_idx … ok[\s\S]*all \d+ tests passed/);
    const db = scratchFrom(prev);
    assert.equal(node(['scripts/db.mjs', 'migrate', '--live', db.target], { WB_DB_DIR: head, DB_URL: db.url }).status, 0);
    fs.appendFileSync(path.join(head, 'migrations/0002_sample_note.sql'), '-- edited\n'); // FROZEN still matches: only 0001 is hashed
    const r = node(['scripts/db.mjs', 'migrate', '--live', db.target, '--dry-run'], { WB_DB_DIR: head, DB_URL: db.url });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /migration 0002 changed after it was applied/);
  });

  test('a missing header, an unnamed rewrite and an edited merged file are caught by the static check', () => {
    const head = dbDir(['0002_sample_note.sql']);
    dirs.push(head);
    // an unnamed rewrite without a header, and the merged 0002 edited
    const base = dbDir(['0002_sample_note.sql']);
    dirs.push(base);
    fs.writeFileSync(path.join(head, 'migrations/0003_bad.sql'), 'alter table public.workspaces alter column name type varchar(10);\n');
    fs.appendFileSync(path.join(head, 'migrations/0002_sample_note.sql'), '-- edited\n');
    const st = node(['scripts/db-migrations-check.mjs', 'static', '--base-dir', base], { WB_DB_DIR: head });
    assert.equal(st.status, 1, st.stdout + st.stderr);
    assert.match(st.stdout, /0002_sample_note\.sql: edited after it was merged/);
    assert.match(st.stdout, /0003_bad\.sql: needs -- change:/);
    assert.match(st.stdout, /type change on public\.workspaces/);
  });

  test('a migration that deletes rows fails the upgrade check (and passes when it says data: small)', () => {
    const prev = dbDir([]);
    const head = dbDir([]);
    dirs.push(prev, head);
    const del = (data) => `-- change: remove the seeded workspaces\n-- locks: none\n-- data: ${data}\ndelete from public.workspaces;\n`;
    fs.writeFileSync(path.join(head, 'migrations/0002_purge.sql'), del('none'));
    const bad = node(['scripts/db-migrations-check.mjs', 'upgrade', '--prev-dir', prev], { WB_DB_DIR: head });
    assert.equal(bad.status, 1, bad.stdout + bad.stderr);
    assert.match(bad.stdout, /public\.workspaces: \d+ rows before the upgrade, 0 after/);
    fs.writeFileSync(path.join(head, 'migrations/0002_purge.sql'), del('small'));
    const ok = node(['scripts/db-migrations-check.mjs', 'upgrade', '--prev-dir', prev], { WB_DB_DIR: head });
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.match(ok.stdout, /row-count check skipped: 0002_purge\.sql/);
  });
});
