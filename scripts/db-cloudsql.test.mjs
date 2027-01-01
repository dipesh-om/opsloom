// [platform] `db.mjs baseline` on Cloud SQL: the `postgres` login is a cloudsqlsuperuser member (CREATEROLE, not a superuser).
// Unit tests with a fake client; the real run (a CREATEROLE non-superuser on a scratch Postgres 17 versus a true superuser) is opt-in:
//   CLOUDSQL_STANDIN_URL=postgresql://<nonsuper createrole createdb login>:<pw>@127.0.0.1:<port>/postgres   (a SCRATCH cluster)
//   CLOUDSQL_SUPER_URL=postgresql://postgres:<pw>@127.0.0.1:<port>/postgres                                 (same cluster)
// The stand-in must have pg_stat_statements marked `trusted = true` in its control file (Cloud SQL allows it for cloudsqlsuperuser).
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { silenceLogging, revokeMigrationSet, withMigrationRevoke, MIGRATION_ROLES } from './lib/db/create.mjs';

const denied = () => Object.assign(new Error('permission denied to set parameter "log_statement"'), { code: '42501' });
const client = (fail) => {
  const log = [];
  return { log, query: async (q) => { log.push(q); if (fail?.(q)) throw fail(q); return { rows: [] }; } };
};

describe('[platform] baseline on Cloud SQL', () => {
  test('a superuser sets both logging parameters and nothing is warned', async () => {
    const c = client(); const warns = [];
    assert.deepEqual(await silenceLogging(c, (m) => warns.push(m)), []);
    assert.deepEqual(c.log, ["set log_statement = 'none'", "set log_min_error_statement = 'panic'"]);
    assert.equal(warns.length, 0);
  });
  test('a login that may not set them (42501) is warned, once, and the run goes on; other errors still fail', async () => {
    const warns = []; const c = client(() => denied());
    assert.deepEqual(await silenceLogging(c, (m) => warns.push(m)), ['log_statement', 'log_min_error_statement']);
    assert.equal(warns.length, 1); assert.match(warns[0], /log_statement and log_min_error_statement/); assert.match(warns[0], /Rotate wb_owner/);
    const half = client((q) => (q.includes('log_min_error') ? denied() : null)); const w2 = [];
    assert.deepEqual(await silenceLogging(half, (m) => w2.push(m)), ['log_min_error_statement']);
    await assert.rejects(() => silenceLogging(client(() => Object.assign(new Error('boom'), { code: '08006' })), () => {}), /boom/);
  });
  test('the SET grants are revoked after the migrations for a non-superuser only', async () => {
    const calls = []; const mk = (rolsuper, v) => ({ query: async (q) => { calls.push(q); return { rows: [{ rolsuper, v }] }; } });
    assert.equal(await revokeMigrationSet(mk(true, 170000)), false); assert.equal(calls.length, 1, 'a superuser: only the lookup');
    calls.length = 0; assert.equal(await revokeMigrationSet(mk(false, 150000)), false); assert.equal(calls.length, 1, 'before PG16: bootstrap.sql grants nothing');
    calls.length = 0; assert.equal(await revokeMigrationSet(mk(false, 170000)), true);
    assert.equal(calls[1], `revoke ${MIGRATION_ROLES.join(', ')} from session_user`);
    assert.deepEqual(MIGRATION_ROLES, ['wb_owner', 'wb_app', 'wb_ddl', 'wb_role_admin']);
  });
  test('the revoke runs when the step fails, never hides that error, and a superuser gets no revoke', async () => {
    const mk = (rolsuper, failRevoke) => { const log = []; return { log, query: async (q) => {
      log.push(q); if (failRevoke && q.startsWith('revoke')) throw new Error('revoke refused'); return { rows: [{ rolsuper, v: 170000 }] }; } }; };
    const a = mk(false);
    await assert.rejects(() => withMigrationRevoke(a, async () => { throw new Error('migration 0007 failed'); }), /migration 0007 failed/);
    assert.deepEqual(a.log.filter((q) => /^(reset role|revoke)/.test(q)), ['reset role', `revoke ${MIGRATION_ROLES.join(', ')} from session_user`]);
    const warns = []; const b = mk(false, true);
    await assert.rejects(() => withMigrationRevoke(b, async () => { throw new Error('seed failed'); }, (m) => warns.push(m)), /seed failed/);
    assert.equal(warns.length, 1); assert.match(warns[0], /A failed baseline/);
    await assert.rejects(() => withMigrationRevoke(mk(false, true), async () => 1), /revoke refused/);
    const ok = mk(false); assert.equal(await withMigrationRevoke(ok, async () => 'done'), 'done'); assert.ok(ok.log.some((q) => q.startsWith('revoke')));
    const su = mk(true); await withMigrationRevoke(su, async () => 1);
    assert.ok(!su.log.some((q) => q.startsWith('revoke')), 'a superuser: no revoke, same path as before');
  });
  test('bootstrap.sql: the grant to the caller is for non-superusers on PG16+ only, and ownership moves last', () => {
    const sql = fs.readFileSync('db/bootstrap.sql', 'utf8');
    assert.match(sql, /not \(select rolsuper from pg_roles where rolname = current_user\) and current_setting\('server_version_num'\)::int >= 160000/);
    assert.match(sql, /grant wb_owner, wb_app, wb_ddl, wb_role_admin to %I with set true, inherit false/);
    const at = (re) => sql.search(re);
    assert.ok(at(/create function auth\.uid/) < at(/alter function auth\.uid\(\) owner to wb_owner/));
    assert.ok(at(/alter schema auth owner to wb_owner/) < at(/alter database %I owner to wb_owner/), 'the database last');
    assert.ok(at(/create extension if not exists pg_stat_statements/) < at(/alter schema extensions owner to wb_owner/), 'the caller still owns the schemas while it creates things in them');
    assert.doesNotMatch(sql, /create schema \w+ authorization wb_owner/);
  });

  const real = process.env.CLOUDSQL_STANDIN_URL && process.env.CLOUDSQL_SUPER_URL;
  test('real run: a CREATEROLE non-superuser builds the same database as a superuser (schema dump, memberships) and keeps no SET on wb_role_admin', { skip: !real }, async () => {
    const pg = (await import('pg')).default;
    const run = (url, db) => spawnSync('node', ['scripts/db.mjs', 'baseline', `${db}@127.0.0.1:${new URL(url).port}`], { env: { ...process.env, DB_SUPERUSER_URL: url }, encoding: 'utf8' });
    const stand = process.env.CLOUDSQL_STANDIN_URL; const sup = process.env.CLOUDSQL_SUPER_URL;
    const adm = new pg.Client(sup); await adm.connect();
    try {
    for (const d of ['cs_stand', 'cs_super']) await adm.query(`drop database if exists ${d} with (force)`);
    const a = run(stand, 'cs_stand'); assert.equal(a.status, 0, a.stdout + a.stderr); assert.match(a.stderr, /may not set log_statement/);
    const b = run(sup, 'cs_super'); assert.equal(b.status, 0, b.stdout + b.stderr); assert.doesNotMatch(b.stderr, /warning/);
    const snap = async (d) => {
      const c = new pg.Client(sup.replace(/\/[^/]*$/, `/${d}`)); await c.connect();
      const q = async (s) => (await c.query(s)).rows.map((r) => Object.values(r).join('|'));
      const out = {
        schemas: await q("select nspname, pg_get_userbyid(nspowner), nspacl::text from pg_namespace where nspname in ('public','extensions','private','auth','identity') order by 1"),
        funcs: await q("select p.oid::regprocedure::text, pg_get_userbyid(proowner), proacl::text from pg_proc p where pronamespace = 'auth'::regnamespace order by 1"),
        // the stand-in login's own CONNECT (granted by wb_owner) is the one intended difference: compare the wb_* entries, then check it
        dbacl: await q("select pg_get_userbyid(datdba), (select string_agg(a::text, ',') from unnest(datacl) a where a::text like 'wb\\_%') from pg_database where datname = current_database()"),
        login: await q("select count(*) from pg_database d, aclexplode(d.datacl) x where d.datname = current_database() and x.privilege_type = 'CONNECT' and pg_get_userbyid(x.grantee) !~ '^wb_'"),
        tables: await q("select count(*), count(distinct relowner::regrole::text) from pg_class where relnamespace::regnamespace::text !~ '^(pg_|information_schema)' and relkind = 'r'"),
        owner: await q("select pg_get_userbyid(relowner), count(*) from pg_class where relnamespace::regnamespace::text !~ '^(pg_|information_schema)' group by 1 order by 1"),
      };
      await c.end(); return out;
    };
    const [s1, s2] = [await snap('cs_stand'), await snap('cs_super')];
    assert.deepEqual(s1.login, ['1'], 'the stand-in login can connect to the database it built'); assert.deepEqual(s2.login, ['0'], 'a superuser needs no grant');
    for (const k of Object.keys(s1).filter((k) => k !== 'login')) assert.deepEqual(s1[k], s2[k], k);
    const mem = await adm.query("select distinct m.rolname from pg_auth_members am join pg_roles r on r.oid = am.roleid join pg_roles m on m.oid = am.member where r.rolname = 'wb_role_admin' and am.set_option");
    assert.deepEqual(mem.rows.map((r) => r.rolname), ['wb_owner']);
    } finally {
      for (const d of ['cs_stand', 'cs_super']) await adm.query(`drop database if exists ${d} with (force)`).catch(() => {});
      await adm.end();
    }
  });
});
