import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import pg from 'pg';
import { preConsolidationProblem, sha256, parseFrozen, formatFrozen, frozenProblems, duplicateVersions, historyProblems, referenceFile, parseHeader, headerProblems, splitStatements, lockGuardProblems, parseLiveArgs, checkLiveTarget, liveSetup, pendingListing, rowCountProblems, report } from './lib/db/migrations.mjs';

const old = [['0001', 'baseline'], ['0002', 'tracing'], ['0003', 'tracing_expiry'], ['0031', 'db_roles']].map(([version, name]) => ({ version, name }));

describe('[platform] pre-consolidation detection', () => {
  test('the old applied set against the consolidated files: non-local says re-baseline, local says reset', () => {
    assert.match(preConsolidationProblem(old, { files: ['0001_init.sql'], local: false }), /pre-consolidation[\s\S]*re-baseline/);
    assert.match(preConsolidationProblem(old, { files: ['0001_init.sql'], local: true }), /node scripts\/db\.mjs reset/);
  });
  test('no problem while the old files are still on disk (before CLEAN1-T3 merges)', () => {
    assert.equal(preConsolidationProblem(old, { files: old.map((r) => `${r.version}_${r.name}.sql`), local: false }), null);
  });
  test('a post-freeze 0002_<slug> is not mistaken for the old 0002_tracing (Review Focus #1)', () => {
    assert.equal(preConsolidationProblem([{ version: '0001', name: 'init' }, { version: '0002', name: 'tracing_v2' }], { files: ['0001_init.sql', '0002_tracing_v2.sql'], local: false }), null);
    assert.equal(preConsolidationProblem([], { files: ['0001_init.sql'], local: false }), null);
  });
  test('a post-freeze file that reuses the version 0002 with the old name is still caught only when the old file is gone', () => {
    const applied = [{ version: '0001', name: 'init' }, { version: '0002', name: 'tracing' }];
    assert.equal(preConsolidationProblem(applied, { files: ['0001_init.sql', '0002_tracing.sql'], local: false }), null);
    assert.match(preConsolidationProblem(applied, { files: ['0001_init.sql'], local: false }), /pre-consolidation/);
  });
});

describe('[platform] pre-consolidation detection: edge cases', () => {
  const oldFiles = old.map((r) => `${r.version}_${r.name}.sql`);
  test('the rule is per file: only 0001_baseline applied and its file gone is flagged even if the other old files are present', () => {
    const r = preConsolidationProblem([old[0]], { files: oldFiles.slice(1), local: false });
    assert.match(r, /0001_baseline/);
    assert.doesNotMatch(r, /0002_tracing/);
  });
  test('only the old files that are missing are named, among several applied', () => {
    const r = preConsolidationProblem(old, { files: oldFiles.filter((f) => f !== '0003_tracing_expiry.sql'), local: true });
    assert.match(r, /recorded 0003_tracing_expiry,/);
    assert.doesNotMatch(r, /0001_baseline|0002_tracing,|0031_db_roles/);
  });
  test('the message lists several ids joined by ", "', () => {
    assert.match(preConsolidationProblem(old, { files: ['0001_init.sql'], local: false }), /0001_baseline, 0002_tracing, 0003_tracing_expiry, 0031_db_roles/);
  });
  test('non-.sql entries in files are ignored (a stray 0001_baseline.sql.bak does not count as the file)', () => {
    assert.match(preConsolidationProblem([old[0]], { files: ['0001_baseline.sql.bak', 'README.md', '0001_init.sql'], local: false }), /pre-consolidation/);
  });
  test('a row with a null or missing name does not throw and is not an old id (current behaviour)', () => {
    assert.equal(preConsolidationProblem([{ version: '0001', name: null }, { version: '0002' }], { files: ['0001_init.sql'], local: false }), null);
  });
});

// DB-level: runs `node scripts/db.mjs migrate` against a throwaway database on a local scratch Postgres only.
const superUrl = process.env.DB_SUPERUSER_URL;
const localScratch = (() => {
  if (!superUrl) return false;
  try {
    const u = new URL(superUrl);
    return ['127.0.0.1', 'localhost'].includes(u.hostname) && !['5432', '6543', '8000', '3001', '3002', '3003', '3004', '3005'].includes(u.port);
  } catch { return false; }
})();

// the rows record this text and the old files on disk hold the same, so migrationDrift has nothing to report
const OLD_SQL = '-- old';

describe('[platform] migrate refuses a pre-consolidation database', { skip: !localScratch && 'needs DB_SUPERUSER_URL on a local scratch Postgres (not 5432/6543/8000/3001-3005)' }, () => {
  const withScratch = async (files, fn) => {
    const dbName = `wb_t2_${crypto.randomBytes(5).toString('hex')}`;
    const admin = new pg.Client({ connectionString: superUrl });
    await admin.connect();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-t2-'));
    fs.mkdirSync(path.join(dir, 'migrations'));
    for (const [f, sql] of Object.entries(files)) fs.writeFileSync(path.join(dir, 'migrations', f), sql);
    try {
      await admin.query(`create database ${dbName}`);
      const u = new URL(superUrl);
      u.pathname = `/${dbName}`;
      const c = new pg.Client({ connectionString: u.toString() });
      await c.connect();
      try {
        await c.query(`create schema wb_migrations;
          create table wb_migrations.schema_migrations (version text primary key, statements text[], name text)`);
        for (const r of old) await c.query('insert into wb_migrations.schema_migrations (version, name, statements) values ($1, $2, $3)', [r.version, r.name, [OLD_SQL]]);
        const run = spawnSync(process.execPath, ['scripts/db.mjs', 'migrate'], { env: { ...process.env, DB_URL: u.toString(), WB_DB_DIR: dir }, encoding: 'utf8' });
        await fn(run, c);
      } finally {
        await c.end();
      }
    } finally {
      await admin.query(`drop database if exists ${dbName} with (force)`);
      await admin.end();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  test('old applied set with only 0001_init.sql on disk: exit 2, nothing applied', async () => {
    await withScratch({ '0001_init.sql': 'create table must_not_exist(x int);' }, async (run, c) => {
      assert.equal(run.status, 2, run.stdout + run.stderr);
      assert.match(run.stderr, /pre-consolidation/);
      assert.match(run.stderr, /node scripts\/db\.mjs reset/);
      assert.equal((await c.query("select to_regclass('must_not_exist') as t")).rows[0].t, null);
      assert.equal((await c.query('select count(*)::int as n from wb_migrations.schema_migrations')).rows[0].n, 4);
    });
  });

  test('the four old files still on disk: migrate exits 0', async () => {
    const files = Object.fromEntries(old.map((r) => [`${r.version}_${r.name}.sql`, OLD_SQL]));
    await withScratch(files, async (run) => {
      assert.equal(run.status, 0, run.stdout + run.stderr);
    });
  });
});

describe('[platform] FROZEN and file history', () => {
  test('FROZEN round-trips; malformed text is refused', () => {
    const t = formatFrozen({ sha256: sha256('a'), date: '2026-11-03' });
    assert.equal(t, `sha256=${sha256('a')}\ndate=2026-11-03\n`);
    assert.deepEqual(parseFrozen(t), { sha256: sha256('a'), date: '2026-11-03' });
    assert.throws(() => parseFrozen('sha256=xyz\n'), /FROZEN must be/);
    assert.throws(() => parseFrozen(`sha256=${sha256('a')}\ndate=3 Nov\n`), /FROZEN must be/);
  });
  test('the init file must match the frozen sha', () => {
    const frozenText = formatFrozen({ sha256: sha256('a'), date: '2026-11-03' });
    assert.deepEqual(frozenProblems({ frozenText, initSql: 'a' }), []);
    assert.match(frozenProblems({ frozenText, initSql: 'b' })[0], /0001_init\.sql changed after the freeze/);
    assert.match(frozenProblems({ frozenText: 'junk', initSql: 'a' })[0], /FROZEN must be/);
  });
  test('history: names, duplicates, edits, deletions, and numbers at or below the highest merged one', () => {
    const base = new Map([['0001_init.sql', 'i'], ['0002_a.sql', 'a']]);
    assert.deepEqual(historyProblems({ base, head: new Map([...base, ['0003_b.sql', 'b']]), frozen: true }), []);
    const p = historyProblems({ base, frozen: true, head: new Map([['0001_init.sql', 'i2'], ['0002_c.sql', 'c'], ['0002_A.sql', 'x'], ['0004_d.sql', 'd']]) }).join('\n');
    for (const x of ['0001_init.sql: edited after it was merged', '0002_a.sql: deleted after it was merged', '0002_A.sql: not NNNN_<slug>.sql',
      '0002_c.sql: number 0002 is not above the highest merged 0002; renumber it']) assert.ok(p.includes(x), x);
    assert.ok(!p.includes('0004_d.sql'));
  });
  test('before the freeze 0001_init.sql may change', () => {
    assert.deepEqual(historyProblems({ base: new Map([['0001_init.sql', 'i']]), head: new Map([['0001_init.sql', 'i2']]), frozen: false }), []);
    assert.match(historyProblems({ base: new Map([['0001_init.sql', 'i'], ['0002_a.sql', 'a']]), head: new Map([['0001_init.sql', 'i'], ['0002_a.sql', 'a2']]), frozen: false }).join(), /0002_a\.sql: edited/);
  });
  test('two files with one version are refused at run time, before connecting (Review Focus #2)', () => {
    assert.deepEqual(duplicateVersions(['0001_init.sql', '0002_a.sql', '0002_b.sql']), ['0002']);
    assert.deepEqual(duplicateVersions(['0001_init.sql', '0002_a.sql']), []);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-dup-'));
    try {
      fs.mkdirSync(path.join(dir, 'migrations'));
      for (const f of ['0001_init.sql', '0002_a.sql', '0002_b.sql']) fs.writeFileSync(path.join(dir, 'migrations', f), 'select 1;');
      const r = spawnSync(process.execPath, ['scripts/db.mjs', 'migrate'], { encoding: 'utf8', env: { ...process.env, WB_DB_DIR: dir, DB_URL: 'postgresql://u:p@127.0.0.1:1/x' } });
      assert.equal(r.status, 2);
      assert.match(r.stderr, /duplicate migration version 0002 \(0002_a\.sql, 0002_b\.sql\)/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  test('the generated reference is 0001_init.sql before the freeze and db/schema.sql after', () => {
    assert.equal(referenceFile('/r/db', { frozen: false }), '/r/db/migrations/0001_init.sql');
    assert.equal(referenceFile('/r/db', { frozen: true }), '/r/db/schema.sql');
  });
  test('db.mjs freeze writes FROZEN and schema.sql, and refuses a second time (exit 2)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-freeze-'));
    try {
      fs.mkdirSync(path.join(dir, 'migrations'));
      fs.writeFileSync(path.join(dir, 'migrations', '0001_init.sql'), 'select 1;\n');
      const run = () => spawnSync(process.execPath, ['scripts/db.mjs', 'freeze'], { encoding: 'utf8', env: { ...process.env, WB_DB_DIR: dir } });
      const first = run();
      assert.equal(first.status, 0, first.stderr);
      assert.deepEqual(parseFrozen(fs.readFileSync(path.join(dir, 'migrations/FROZEN'), 'utf8')).sha256, sha256('select 1;\n'));
      assert.equal(fs.readFileSync(path.join(dir, 'schema.sql'), 'utf8'), 'select 1;\n');
      const second = run();
      assert.equal(second.status, 2);
      assert.match(second.stderr, /already frozen/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  test('without FROZEN the freeze switch is absent: migrate on a directory without it behaves as before (no FROZEN file is created)', () => {
    assert.equal(fs.existsSync(path.join(process.cwd(), 'db/migrations/FROZEN')), false);
  });
});

const H = (locks = 'none') => `-- change: add a note\n-- locks: ${locks}\n-- data: none\n`;
describe('[platform] migration header and lock guard', () => {
  test('parseHeader reads change, locks, data and the timeout (default 60s)', () => {
    assert.deepEqual(parseHeader(H('public.jobs, public.events ~5s') + '-- statement_timeout: 10min\nselect 1;'),
      { change: 'add a note', locks: { tables: ['public.jobs', 'public.events'], duration: '5s' }, data: 'none', statementTimeout: '10min' });
    assert.deepEqual(parseHeader(H() + 'select 1;').locks, { tables: [], duration: null });
    assert.equal(parseHeader(H() + 'select 1;').statementTimeout, '60s');
  });
  test('only the leading comment lines are the header', () => {
    assert.equal(parseHeader('select 1;\n-- change: late\n').change, null);
  });
  test('headerProblems: missing lines, a table without a duration, a timeout that is not a duration', () => {
    assert.deepEqual(headerProblems('0002_x.sql', parseHeader('select 1;')),
      ['0002_x.sql: needs -- change:', '0002_x.sql: needs -- locks:', '0002_x.sql: needs -- data: none|small|backfill']);
    assert.match(headerProblems('0002_x.sql', parseHeader(H('public.jobs'))).join(), /locks: .*~<duration>/);
    assert.match(headerProblems('0002_x.sql', parseHeader(H() + "-- statement_timeout: 5s'; drop table t; --\n")).join(), /statement_timeout must be/);
    assert.match(headerProblems('0002_x.sql', parseHeader('-- change: x\n-- locks: none\n-- data: lots\n')).join(), /needs -- data/);
    assert.deepEqual(headerProblems('0002_x.sql', parseHeader(H('public.jobs ~5s'))), []);
  });
  test('splitStatements ignores semicolons in strings, comments and dollar-quoted bodies', () => {
    assert.equal(splitStatements("select ';'; -- a;b\ncreate function f() returns int language sql as $f$ select 1; $f$; select 2;").length, 3);
    assert.equal(splitStatements('select 1; /* a; b */ select "x;y";').length, 2);
  });
  test('the lock guard catches rewrites in any case, spacing or form, and names the table (Review Focus #5)', () => {
    const sql = H() + 'ALTER TABLE ONLY public.jobs\n  ALTER COLUMN kind SET DATA TYPE text;\n'
      + 'alter table events add column k uuid default gen_random_uuid();\nalter table public.runs alter column x set not null;\n'
      + 'alter table public.runs add constraint c check (x > 0);\ncreate index i on public.events (k);\n';
    const p = lockGuardProblems('0002_x.sql', sql, parseHeader(sql));
    assert.equal(p.length, 5);
    for (const x of ['type change on public.jobs', 'volatile default on public.events', 'set not null on public.runs',
      'validated constraint on public.runs', 'index build on public.events']) assert.ok(p.some((y) => y.includes(x)), x);
  });
  test('naming the table clears it; a table made in the same file and NOT VALID are fine (Review Focus #5)', () => {
    const sql = H('public.jobs ~2s') + 'alter table public.jobs alter column kind type text;\ncreate table public.notes (id int);\n'
      + 'create index notes_i on public.notes (id);\nalter table public.runs add constraint c check (x > 0) not valid;\n';
    assert.deepEqual(lockGuardProblems('0002_x.sql', sql, parseHeader(sql)), []);
  });
  test('rewrites by stored generated column, logging change, vacuum full and cluster; text in comments and function bodies is not a statement', () => {
    const sql = H() + 'alter table public.a add column g int generated always as (x + 1) stored;\nalter table public.b set unlogged;\n'
      + 'vacuum full public.c;\ncluster public.d using d_idx;\n-- alter table public.z alter column q set not null;\n'
      + 'create function f() returns void language plpgsql as $$ begin alter table public.y alter column q set not null; end $$;\n';
    const p = lockGuardProblems('0002_x.sql', sql, parseHeader(sql));
    assert.equal(p.length, 4, p.join('\n'));
    assert.ok(!p.join().includes('public.z') && !p.join().includes('public.y'));
  });
  test('no header at all: the guard still runs and treats every table as unnamed', () => {
    const sql = 'alter table public.runs alter column x set not null;';
    assert.equal(lockGuardProblems('0002_x.sql', sql, parseHeader(sql)).length, 1);
  });
});

describe('[platform] migrate --live', () => {
  test('parseLiveArgs', () => {
    assert.deepEqual(parseLiveArgs(['--live', 'workflow_builder@10.2.80.2:5432', '--dry-run']), { target: { db: 'workflow_builder', host: '10.2.80.2', port: '5432' }, dryRun: true });
    assert.deepEqual(parseLiveArgs(['--live', 'a@h:1']).dryRun, false);
    assert.throws(() => parseLiveArgs(['--live']), /expected <db>@<host>:<port>/);
    assert.throws(() => parseLiveArgs(['--live', 'a@h:1', '--force']), /unknown argument --force/);
    assert.throws(() => parseLiveArgs(['--dry-run']), /needs --live/);
  });
  test("checkLiveTarget: the target is DB_URL's database; never 6543 or 8000", () => {
    const url = 'postgresql://wb_owner:x@10.2.80.2:5432/workflow_builder';
    assert.doesNotThrow(() => checkLiveTarget({ db: 'workflow_builder', host: '10.2.80.2', port: '5432' }, url));
    assert.throws(() => checkLiveTarget({ db: 'other', host: '10.2.80.2', port: '5432' }, url), /does not match DB_URL/);
    assert.throws(() => checkLiveTarget({ db: 'workflow_builder', host: '10.2.80.2', port: '6543' }, url.replace('5432', '6543')), /refusing port 6543/);
  });
  test('liveSetup: lock_timeout 5s and the header statement_timeout', () => {
    assert.deepEqual(liveSetup({ statementTimeout: '60s' }), ["set local lock_timeout = '5s'", "set local statement_timeout = '60s'"]);
  });
  test('pendingListing: one line per file with change, locks, data and timeout', () => {
    const header = { change: 'add a note', locks: { tables: ['public.jobs'], duration: '2s' }, data: 'none', statementTimeout: '60s' };
    assert.equal(pendingListing([{ version: '0002', name: 'note', header }]), 'pending (1):\n  0002_note  change: add a note | locks: public.jobs ~2s | data: none | timeout: 60s');
  });
  test('--live refuses (exit 2) while FROZEN is absent, before connecting', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-live-'));
    try {
      fs.mkdirSync(path.join(dir, 'migrations'));
      fs.writeFileSync(path.join(dir, 'migrations/0001_init.sql'), 'select 1;');
      const r = spawnSync(process.execPath, ['scripts/db.mjs', 'migrate', '--live', 'x@127.0.0.1:1', '--dry-run'], { encoding: 'utf8', env: { ...process.env, WB_DB_DIR: dir, DB_URL: 'postgresql://u:p@127.0.0.1:1/x' } });
      assert.equal(r.status, 2);
      assert.match(r.stderr, /not frozen.*purge-live/s);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  test('--live refuses (exit 2) when 0001_init.sql changed after the freeze, before connecting', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-live-'));
    try {
      fs.mkdirSync(path.join(dir, 'migrations'));
      fs.writeFileSync(path.join(dir, 'migrations/0001_init.sql'), 'select 1;');
      fs.writeFileSync(path.join(dir, 'migrations/FROZEN'), formatFrozen({ sha256: sha256('select 2;'), date: '2026-11-03' }));
      const r = spawnSync(process.execPath, ['scripts/db.mjs', 'migrate', '--live', 'x@127.0.0.1:1'], { encoding: 'utf8', env: { ...process.env, WB_DB_DIR: dir, DB_URL: 'postgresql://u:p@127.0.0.1:1/x' } });
      assert.equal(r.status, 2);
      assert.match(r.stderr, /0001_init\.sql changed after the freeze/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  test('--live with a different database than DB_URL names is refused (exit 2)', () => {
    const r = spawnSync(process.execPath, ['scripts/db.mjs', 'migrate', '--live', 'other@127.0.0.1:1'], { encoding: 'utf8', env: { ...process.env, DB_URL: 'postgresql://u:p@127.0.0.1:1/x' } });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /does not match DB_URL/);
  });
});

describe('[platform] migrate --live on a scratch database', { skip: !localScratch && 'needs DB_SUPERUSER_URL on a local scratch Postgres (not 5432/6543/8000/3001-3005)' }, () => {
  const live = async (files, fn) => {
    const dbName = `wb_t8_${crypto.randomBytes(5).toString('hex')}`;
    const admin = new pg.Client({ connectionString: superUrl });
    await admin.connect();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-t8-'));
    fs.mkdirSync(path.join(dir, 'migrations'));
    const init = 'create table public.t8_jobs (id int primary key);\n';
    fs.writeFileSync(path.join(dir, 'migrations/0001_init.sql'), init);
    fs.writeFileSync(path.join(dir, 'migrations/FROZEN'), formatFrozen({ sha256: sha256(init), date: '2026-11-03' }));
    for (const [f, sql] of Object.entries(files)) fs.writeFileSync(path.join(dir, 'migrations', f), sql);
    try {
      await admin.query(`create database ${dbName}`);
      const u = new URL(superUrl);
      u.pathname = `/${dbName}`;
      const c = new pg.Client({ connectionString: u.toString() });
      await c.connect();
      try {
        const run = (...a) => spawnSync(process.execPath, ['scripts/db.mjs', 'migrate', '--live', `${dbName}@${u.hostname}:${u.port}`, ...a], { env: { ...process.env, DB_URL: u.toString(), WB_DB_DIR: dir }, encoding: 'utf8' });
        await fn(run, c, u.toString());
      } finally {
        await c.end();
      }
    } finally {
      await admin.query(`drop database if exists ${dbName} with (force)`);
      await admin.end();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  const GOOD = '-- change: add a note\n-- locks: none\n-- data: none\nalter table public.t8_jobs add column note text;\n';

  test('dry run lists the pending files and applies nothing; the real run applies them in order', async () => {
    await live({ '0002_note.sql': GOOD }, async (run, c) => {
      const dry = run('--dry-run');
      assert.equal(dry.status, 0, dry.stdout + dry.stderr);
      assert.match(dry.stdout, /pending \(2\):[\s\S]*0002_note {2}change: add a note \| locks: none \| data: none \| timeout: 60s/);
      assert.equal((await c.query("select to_regclass('public.t8_jobs') as t")).rows[0].t, null);
      const real = run();
      assert.equal(real.status, 0, real.stdout + real.stderr);
      assert.equal((await c.query("select column_name from information_schema.columns where table_name = 't8_jobs' and column_name = 'note'")).rowCount, 1);
      assert.equal((await c.query('select count(*)::int as n from wb_migrations.schema_migrations')).rows[0].n, 2);
    });
  });
  test('a file without a header, or with an unnamed rewrite, is refused (exit 2) and nothing is applied', async () => {
    await live({ '0002_bare.sql': 'alter table public.t8_jobs alter column id type bigint;\n' }, async (run, c) => {
      const r = run();
      assert.equal(r.status, 2, r.stdout + r.stderr);
      assert.match(r.stderr, /0002_bare\.sql: needs -- change:/);
      assert.match(r.stderr, /type change on public\.t8_jobs/);
      assert.equal((await c.query("select to_regclass('public.t8_jobs') as t")).rows[0].t, null);
    });
  });
  test('lock_timeout: a file that cannot get its lock fails with the retry note and nothing from it is applied', async () => {
    await live({ '0002_note.sql': GOOD }, async (run, c, url) => {
      assert.equal(run().status, 0);
      await c.query('delete from wb_migrations.schema_migrations where version = $1', ['0002']);
      await c.query('alter table public.t8_jobs drop column note');
      const holder = new pg.Client({ connectionString: url });
      await holder.connect();
      try {
        await holder.query('begin');
        await holder.query('lock table public.t8_jobs in access exclusive mode');
        const r = run();
        assert.equal(r.status, 1, r.stdout + r.stderr);
        assert.match(r.stderr, /lock_timeout \(5s\) reached; nothing from this file was applied/);
      } finally {
        await holder.query('rollback');
        await holder.end();
      }
      assert.equal((await c.query("select column_name from information_schema.columns where table_name = 't8_jobs' and column_name = 'note'")).rowCount, 0);
    });
  });
});

describe('[platform] upgrade checks: row counts and the dry report', () => {
  test('rowCountProblems: lost rows or a lost table is a problem; growth is not', () => {
    const before = new Map([['public.a', 3], ['public.b', 2], ['public.c', 1]]);
    assert.deepEqual(rowCountProblems(before, new Map([['public.a', 1], ['public.b', 5]])), ['public.a: 3 rows before the upgrade, 1 after', 'public.c: gone after the upgrade (1 rows before)']);
    assert.deepEqual(rowCountProblems(before, new Map([['public.a', 3], ['public.b', 2], ['public.c', 9], ['public.d', 1]])), []);
  });
  test('report: dry mode prints "dry (would fail)" and exits 0; frozen exits 1', () => {
    assert.deepEqual(report(['x'], { frozen: false }), { lines: ['dry (would fail): x'], exitCode: 0 });
    assert.deepEqual(report(['x'], { frozen: true }), { lines: ['x'], exitCode: 1 });
    assert.deepEqual(report([], { frozen: true }), { lines: ['ok'], exitCode: 0 });
    assert.deepEqual(report([], { frozen: false }), { lines: ['ok'], exitCode: 0 });
  });
});
