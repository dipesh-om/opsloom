// pg-health.mjs: unit tests (fake client) plus an opt-in real run on a scratch PG17 container (PG_HEALTH_DOCKER_TEST=1 creates and removes it).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before, describe } from 'node:test';
import pg from 'pg';
import { SECTIONS, buildReport, renderTable, run } from './pg-health.mjs';

describe('[platform] pg-health unit', () => {
  test('renderTable escapes pipes and flattens newlines; empty is _none_', () => {
    assert.equal(renderTable([]), '_none_');
    const t = renderTable([{ q: 'a | b\nc', n: 1, d: null }]);
    assert.match(t, /a \\\| b c/);
    assert.equal(t.split('\n').length, 3);
  });
  test('every query is a single select with no write or maintenance keyword', () => {
    for (const s of SECTIONS) {
      const sql = typeof s.sql === 'function' ? s.sql('x.pg_stat_statements') : s.sql;
      assert.match(sql.trim(), /^select\b/i, s.title);
      // string literals (the DML filter names the statement kinds it lets through) are not statements
      assert.doesNotMatch(sql.replace(/'[^']*'/g, "''"), /\b(insert|update|delete|drop|alter|create|truncate|vacuum|analyze|reset)\b/i, s.title);
    }
  });
  test('a remote host without verified TLS is refused before connecting, and the URL is never printed', async () => {
    let connected = false;
    const r = await run({ url: 'postgresql://wb_owner:s3cret@10.2.80.6/db', top: 5, newClient: () => ({ connect: async () => { connected = true; }, end: async () => {} }) });
    assert.equal(r.code, 1);
    assert.match(r.message, /verified TLS/);
    assert.ok(!r.message.includes('10.2.80.6') && !r.message.includes('s3cret'));
    assert.equal(connected, false);
  });
  test('a connection error prints the SQLSTATE only, not the message (which can carry the host)', async () => {
    const r = await run({ url: 'postgresql://u:pw@127.0.0.1/db', top: 5, newClient: () => ({ connect: async () => { throw Object.assign(new Error('password authentication failed for user "u" at 127.0.0.1'), { code: '28P01' }); }, end: async () => {} }) });
    assert.deepEqual(r, { code: 1, message: 'pg-health failed (28P01)' });
  });
  test('the report runs in a read only transaction that is always rolled back; the vacuum section is skipped on a standby', async () => {
    const log = [];
    const client = { query: async (sql) => {
      log.push(sql.replace(/\s+/g, ' ').trim());
      if (/version\(\)/.test(sql)) return { rows: [{ version: 'PostgreSQL 17.2 on x', recovery: true, db: 'd', size: '1 MB', role: 'wb_owner' }] };
      if (/pg_extension/.test(sql)) return { rows: [] };
      return { rows: [] };
    } };
    const md = await buildReport(client, { top: 3, now: new Date('2026-10-06T00:00:00Z') });
    assert.equal(log[0], 'begin read only');
    assert.equal(log.at(-1), 'rollback');
    assert.match(md, /^# Postgres health report \(REPLICA\)/);
    assert.match(md, /ran on: REPLICA/);
    assert.match(md, /Skipped: run on primary/);
    assert.ok(log.includes(`set local lock_timeout = '2s'`));
    assert.match(md, /pg_stat_statements is not installed/);
    assert.ok(!log.some((q) => /n_dead_tup/.test(q)), 'the dead-tuple query is not sent to a standby');
  });
  test('a failing section is skipped with its SQLSTATE inside a savepoint; the other sections still print', async () => {
    const log = [];
    const client = { query: async (sql) => {
      log.push(sql.replace(/\s+/g, ' ').trim());
      if (/version\(\)/.test(sql)) return { rows: [{ version: 'PostgreSQL 17.2 on x', recovery: false, db: 'd', size: '1 MB', role: 'wb_owner' }] };
      if (/pg_extension/.test(sql)) return { rows: [{ schema: 'extensions' }] };
      if (/pg_stat_statements/.test(sql) && /order by total_exec_time/.test(sql)) throw Object.assign(new Error('permission denied for schema extensions'), { code: '42501' });
      if (/pg_stat_user_indexes/.test(sql)) throw Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
      return { rows: [{ x: 1 }] };
    } };
    const md = await buildReport(client, { top: 3 });
    assert.match(md, /^# Postgres health report \(PRIMARY\)/);
    assert.match(md, /Top queries by total time\n[\s\S]*_Skipped \(42501: missing privilege\)\._/);
    assert.match(md, /Unused indexes[\s\S]*_Skipped \(55P03: timed out or locked\)\._[\s\S]*## Duplicate indexes[\s\S]*\| x \|/);
    assert.match(md, /Dead tuples[\s\S]*\| x \|/);
    assert.ok(!md.includes('permission denied'), 'only the SQLSTATE is shown');
    assert.equal(log.filter((q) => q === 'rollback to savepoint pgh_section').length, 2);
    assert.equal(log.at(-1), 'rollback');
  });
  test('the pgss sections show queryid and only DML text; the unused-index section excludes constraint and FK indexes and shows last_idx_scan', () => {
    for (const t of ['Top queries by total time', 'Top queries by mean time (5+ calls)']) {
      const sql = SECTIONS.find((s) => s.title === t).sql('x.pg_stat_statements');
      assert.match(sql, /^\s*select queryid,/);
      assert.match(sql, /<utility statement>/);
      assert.match(sql, /\(select\|insert\|update\|delete\|merge\|with\)/);
      assert.match(sql, /left\(regexp_replace\(query[^)]*\), 200\)/);
    }
    const u = SECTIONS.find((s) => s.title.startsWith('Unused indexes')).sql;
    for (const frag of ['indisvalid', 'not i.indisunique', 'not i.indisprimary', 'not i.indisexclusion', 'k.conindid = s.indexrelid', `k.contype = 'f'`, 'last_idx_scan']) assert.ok(u.includes(frag), frag);
    const d = SECTIONS.find((s) => s.title === 'Duplicate indexes').sql;
    for (const frag of ['i.indcollation::text', 'i.indisvalid', '(unique)', '(primary key)']) assert.ok(d.includes(frag), frag);
  });
});

const docker = process.env.PG_HEALTH_DOCKER_TEST === '1';
describe('[platform] pg-health on a scratch PG17 container', { skip: !docker }, () => {
  const name = `pg-health-test-${process.pid}`;
  let url, dir;
  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'pgh-'));
    execFileSync('docker', ['run', '-d', '--rm', '--name', name, '-e', 'POSTGRES_PASSWORD=test', '-p', '127.0.0.1::5432', 'postgres:17', '-c', 'shared_preload_libraries=pg_stat_statements'], { stdio: 'ignore' });
    const port = execFileSync('docker', ['port', name, '5432/tcp'], { encoding: 'utf8' }).trim().split(':').pop();
    url = `postgresql://postgres:test@127.0.0.1:${port}/postgres`;
    for (let i = 0; ; i++) {
      try { const c = new pg.Client(url); await c.connect(); await c.end(); break; } catch (e) { if (i > 60) throw e; await new Promise((r) => setTimeout(r, 1000)); }
    }
    const c = new pg.Client(url);
    await c.connect();
    await c.query(`create extension pg_stat_statements;
      create table big as select g as id, g % 100 as k, md5(g::text) as m from generate_series(1, 30000) g;
      alter table big add primary key (id);
      create index big_k_a on big (k); create index big_k_b on big (k); create index big_m_used on big (m); create index big_expr_unused on big ((k * 2), m);
      create table child as select g as id, g % 30000 + 1 as big_id, md5(g::text) as pad from generate_series(1, 200000) g;
      alter table child add foreign key (big_id) references big (id);
      create index child_big_fk on child (big_id); create index child_pad_unused on child (pad);
      create table seqt as select g as id, g % 1000 as v from generate_series(1, 100000) g;
      analyze big; analyze child; analyze seqt;`);
    for (let i = 0; i < 120; i++) await c.query('select count(*) from big where m = $1', [`x${i}`]);
    for (let i = 0; i < 120; i++) await c.query('select count(*) from seqt where v = $1', [i]);
    for (let i = 0; i < 6; i++) await c.query('select pg_sleep($1)', [0.05]);
    await c.query('delete from big where id % 2 = 0 and id not in (select big_id from child)');
    await c.end();
  });
  after(() => {
    spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore' });
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  const section = (md, title) => md.split(/^## /m).find((x) => x.startsWith(title)) ?? assert.fail(`no section ${title}`);
  test('every section holds what it should (checked inside its own slice), and the database is left unchanged', async () => {
    const r = await run({ url, top: 100 });
    assert.equal(r.code, 0, r.message);
    const md = r.message;
    for (const s of SECTIONS) assert.match(md, new RegExp(`## ${s.title.replace(/[()+]/g, '\\$&')}`));
    assert.match(md, /^# Postgres health report \(PRIMARY\)/);
    assert.match(md, /ran on: PRIMARY/);
    // missing-index candidates: the seq-scanned table, not the indexed one
    const missing = section(md, 'Missing-index candidates');
    assert.match(missing, /public\.seqt/);
    assert.doesNotMatch(missing, /public\.big\b/);
    // unused indexes: unscanned and big enough; not the scanned, the FK-supporting, the PK or the small ones
    const unused = section(md, 'Unused indexes');
    assert.match(unused, /big_expr_unused/);
    assert.match(unused, /child_pad_unused/);
    assert.doesNotMatch(unused, /child_big_fk|big_pkey|child_pkey|big_m_used|big_k_a/);
    assert.match(unused, /last_idx_scan/);
    // duplicates
    assert.match(section(md, 'Duplicate indexes'), /big_k_a, big_k_b/);
    // top queries: queryid first, DML text, ordering by total (seq scans) vs by mean (the sleep)
    const total = section(md, 'Top queries by total time');
    const mean = section(md, 'Top queries by mean time');
    assert.match(total, /\| queryid \| calls \|/);
    assert.match(total, /select count\(\*\) from big where m = \$1/);
    assert.ok(total.indexOf('from seqt where v = $1') < total.indexOf('pg_sleep($1)'), 'by total time: 120 seq scans before 6 sleeps');
    assert.ok(mean.indexOf('pg_sleep($1)') < mean.indexOf('from seqt where v = $1'), 'by mean time: the 50 ms sleep before the seq scan');
    assert.doesNotMatch(md, /create extension/i);
    const c = new pg.Client(url); await c.connect();
    assert.equal((await c.query('select count(*)::int as n from child')).rows[0].n, 200000);
    await c.end();
  });
  test('utility statements are not shown (a role password never reaches the report)', async () => {
    const c = new pg.Client(url); await c.connect();
    await c.query(`create role pgh_probe login password 'pw-secret-literal'`);
    await c.query(`drop role pgh_probe`);
    await c.end();
    const r = await run({ url, top: 100 });
    assert.equal(r.code, 0, r.message);
    assert.ok(!r.message.includes('pw-secret-literal') && !/pgh_probe/.test(r.message));
    assert.match(r.message, /<utility statement>/);
  });
  test('the CLI prints the report, writes --out with mode 0600 and never prints the URL', () => {
    const out = join(dir, 'r.md');
    const r = spawnSync('node', ['scripts/ops/pg-health.mjs', '--out', out, '--top', '5'], { env: { ...process.env, PG_HEALTH_DATABASE_URL: url }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!r.stdout.includes(':test@') && !r.stderr.includes(':test@'));
    assert.match(readFileSync(out, 'utf8'), /^# Postgres health report/);
    assert.equal(statSync(out).mode & 0o777, 0o600);
    // an existing, too-open file is chmod-ed, not just truncated
    writeFileSync(out, 'old');
    chmodSync(out, 0o644);
    assert.equal(spawnSync('node', ['scripts/ops/pg-health.mjs', '--out', out, '--top', '5'], { env: { ...process.env, PG_HEALTH_DATABASE_URL: url } }).status, 0);
    assert.equal(statSync(out).mode & 0o777, 0o600);
    assert.match(readFileSync(out, 'utf8'), /^# Postgres health report/);
    // an unwritable --out ends with a plain message and exit 1, no stack
    const bad = spawnSync('node', ['scripts/ops/pg-health.mjs', '--out', join(dir, 'nodir', 'r.md')], { env: { ...process.env, PG_HEALTH_DATABASE_URL: url }, encoding: 'utf8' });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /could not write --out \(ENOENT\)/);
    assert.equal(spawnSync('node', ['scripts/ops/pg-health.mjs'], { env: { ...process.env, PG_HEALTH_DATABASE_URL: '' }, encoding: 'utf8' }).status, 2);
  });
});
